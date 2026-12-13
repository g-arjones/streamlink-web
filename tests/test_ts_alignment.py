from streamlink_web.pipelines._ts_alignment import MpegTsAligner


def make_ts_packet(fill: int) -> bytes:
    """Create a 188-byte synthetic MPEG-TS packet starting with sync byte 0x47."""
    return bytes([0x47]) + bytes([fill]) * 187


def test_mpegts_aligner_skips_noise_and_false_sync_and_handles_split_packets() -> None:
    aligner = MpegTsAligner()
    p1 = make_ts_packet(1)
    p2 = make_ts_packet(2)
    p3 = make_ts_packet(3)
    # Leading noise containing a false 0x47 byte 10 bytes before real sync
    noise = b"\x00\x01\x47" + b"\x02" * 9
    raw = noise + p1 + p2 + p3

    out1 = aligner.feed(raw[:50])
    out2 = aligner.feed(raw[50:300])
    out3 = aligner.feed(raw[300:])
    combined = out1 + out2 + out3
    assert combined == p1 + p2 + p3
    assert len(combined) % 188 == 0


def test_mpegts_aligner_resyncs_midstream_and_resets() -> None:
    aligner = MpegTsAligner()
    p1 = make_ts_packet(10)
    p2 = make_ts_packet(11)
    p3 = make_ts_packet(12)
    p4 = make_ts_packet(13)

    # Initial sync + emission
    assert aligner.feed(p1 + p2) == p1 + p2

    # Mid-stream corruption with stray 0x47 followed by valid packets across split feeds
    corrupt = b"\x00\x47\x05\x06"
    out_a = aligner.feed(corrupt + p3[:40])
    out_b = aligner.feed(p3[40:] + p4)
    assert out_a + out_b == p3 + p4

    # reset() clears partial remainder and requires fresh 188-byte stride sync
    partial = make_ts_packet(20)[:50]
    assert aligner.feed(partial) == b""
    aligner.reset()
    assert aligner.feed(p1 + p2) == p1 + p2


def test_mpegts_aligner_handles_large_noise_and_byte_by_byte_splits() -> None:
    aligner = MpegTsAligner()
    p1 = make_ts_packet(31)
    p2 = make_ts_packet(32)
    # 500 bytes of noise with stray 0x47s that do not align at stride 188
    noise = bytearray(500)
    noise[10] = 0x47
    noise[197] = 0x47  # 187 bytes after index 10 (not 188)
    noise[400] = 0x47
    raw = bytes(noise) + p1 + p2

    out = bytearray()
    for idx in range(0, len(raw), 7):
        chunk = aligner.feed(raw[idx : idx + 7])
        if chunk:
            assert chunk[0] == 0x47
            assert len(chunk) % 188 == 0
            out.extend(chunk)
    assert bytes(out) == p1 + p2
