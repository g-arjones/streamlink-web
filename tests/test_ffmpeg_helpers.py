import io
import subprocess
import sys
import threading
from pathlib import Path

from streamlink_web.models import StreamMetadata
from streamlink_web.pipelines._ffmpeg import (
    drain_stderr,
    feed_opened_to_stdin,
    resolve_ffmpeg_binary,
    terminate_and_reap_process,
)
from streamlink_web.streamlink_client import OpenedStream


class _ChunkedReader(io.RawIOBase):
    def __init__(self, chunks: list[bytes]) -> None:
        self._chunks = list(chunks)
        self.closed_flag = False

    def read(self, size: int = -1) -> bytes:
        if not self._chunks:
            return b""
        return self._chunks.pop(0)

    def close(self) -> None:
        self.closed_flag = True
        super().close()


def _make_ts_packet(payload_byte: int) -> bytes:
    return bytes([0x47]) + bytes([payload_byte]) * 187


def test_resolve_ffmpeg_binary_explicit_and_missing(monkeypatch, tmp_path: Path) -> None:
    explicit_bin = tmp_path / "ffmpeg-custom"
    explicit_bin.write_text("#!/bin/sh\n", encoding="utf-8")

    assert resolve_ffmpeg_binary(str(explicit_bin)) == str(explicit_bin)

    monkeypatch.setattr("streamlink_web.pipelines._ffmpeg.shutil.which", lambda name: None)
    assert resolve_ffmpeg_binary(None) is None
    assert resolve_ffmpeg_binary(str(tmp_path / "missing-ffmpeg")) is None

    monkeypatch.setattr(
        "streamlink_web.pipelines._ffmpeg.shutil.which",
        lambda name: f"/usr/bin/{name}",
    )
    assert resolve_ffmpeg_binary(None) == "/usr/bin/ffmpeg"


def test_feed_opened_to_stdin_aligns_packets_and_closes_opened() -> None:
    pkt1 = _make_ts_packet(1)
    pkt2 = _make_ts_packet(2)
    pkt3 = _make_ts_packet(3)
    stream_bytes = b"NOISE_PREFIX" + pkt1 + pkt2 + pkt3
    split_chunks = [stream_bytes[:30], stream_bytes[30:220], stream_bytes[220:]]

    reader = _ChunkedReader(split_chunks)
    opened = OpenedStream(
        fd=reader,  # type: ignore[arg-type]
        metadata=StreamMetadata(plugin="test"),
        resolved_quality="best",
    )

    proc = subprocess.Popen(
        [
            sys.executable,
            "-c",
            (
                "import sys; "
                "sys.stdout.buffer.write(sys.stdin.buffer.read()); "
                "sys.stdout.buffer.flush()"
            ),
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    stop_event = threading.Event()
    feed_opened_to_stdin(opened, proc, stop_event, chunk_size=256, label="test")

    assert proc.stdin is not None
    assert proc.stdin.closed
    assert reader.closed_flag

    stdout_data, _ = proc.communicate(timeout=2.0)
    assert stdout_data == pkt1 + pkt2 + pkt3
    assert len(stdout_data) % 188 == 0
    assert stdout_data[0] == 0x47


def test_terminate_and_reap_process_reaps_stubborn_process() -> None:
    proc = subprocess.Popen(
        [
            sys.executable,
            "-c",
            (
                "import signal, sys, time; "
                "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                "sys.stdout.write('ready\\n'); sys.stdout.flush(); "
                "time.sleep(30)"
            ),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    assert proc.stdout is not None
    assert proc.stdout.readline() == b"ready\n"

    terminate_and_reap_process(proc, terminate_timeout=0.1, kill_timeout=1.0)
    assert proc.poll() is not None


def test_drain_stderr_captures_bounded_tail() -> None:
    proc = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import sys\nfor i in range(30):\n    sys.stderr.write(f'line-{i}\\n')\n",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    lines = drain_stderr(proc, label="test-ffmpeg", max_lines=10)
    proc.wait(timeout=2.0)

    assert len(lines) == 10
    assert lines == [f"line-{i}" for i in range(20, 30)]


def test_feed_opened_to_stdin_stops_on_stop_event_and_broken_pipe() -> None:
    pkt = _make_ts_packet(4)
    reader = _ChunkedReader([pkt + pkt, pkt + pkt])
    opened = OpenedStream(
        fd=reader,  # type: ignore[arg-type]
        metadata=StreamMetadata(plugin="test"),
        resolved_quality="best",
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", "import sys; sys.exit(0)"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    proc.wait(timeout=2.0)

    stop_event = threading.Event()
    feed_opened_to_stdin(opened, proc, stop_event, chunk_size=256, label="test")
    assert proc.stdin is not None
    assert proc.stdin.closed
    assert reader.closed_flag

    terminate_and_reap_process(proc)
    assert proc.poll() == 0
