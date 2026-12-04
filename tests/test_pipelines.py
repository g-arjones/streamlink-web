"""Tests for StreamPipeline, PipelineRegistry, MpegTsAligner, and DirectMpegTsPipeline."""

import asyncio
import io
import threading

import pytest

from streamlink_web.models import PlayerMode, StreamMetadata
from streamlink_web.pipelines.base import (
    PipelineRegistry,
    StreamPipeline,
    create_default_registry,
)
from streamlink_web.pipelines.direct_ts import DirectMpegTsPipeline, MpegTsAligner
from streamlink_web.streamlink_client import OpenedStream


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


@pytest.mark.asyncio
async def test_direct_mpegts_pipeline_streams_and_closes_on_cancel() -> None:
    packets = b"".join(make_ts_packet(i % 250) for i in range(20))
    closed = threading.Event()

    class BlockingThenCloseIO:
        def __init__(self) -> None:
            self.buf = io.BytesIO(packets)

        def read(self, size: int = 65536) -> bytes:
            data = self.buf.read(188 * 2)
            if data:
                return data
            closed.wait(timeout=2.0)
            return b""

        def close(self) -> None:
            closed.set()

    meta = StreamMetadata(plugin="test", available_qualities=["best"])
    opened = OpenedStream(BlockingThenCloseIO(), meta, "best")
    pipeline = DirectMpegTsPipeline(chunk_size=188 * 2)
    stop_event = threading.Event()

    received = bytearray()
    gen = pipeline.stream_chunks(lambda: opened, stop_event)
    async for chunk in gen:
        assert chunk[0] == 0x47
        assert len(chunk) % 188 == 0
        received.extend(chunk)
        if len(received) >= 188 * 4:
            stop_event.set()
            await gen.aclose()
            break

    assert closed.is_set()
    assert len(received) >= 188 * 4


@pytest.mark.asyncio
async def test_direct_mpegts_pipeline_streams_to_eof_and_drops_trailing_fragment() -> None:
    packets = b"".join(make_ts_packet(i) for i in range(5))
    trailing = b"\x47\x99\x99"  # incomplete fragment < 188 bytes
    noise = b"\xff\x00\x47\x01"
    closed = threading.Event()

    class FiniteIO:
        def __init__(self) -> None:
            self.buf = io.BytesIO(noise + packets + trailing)

        def read(self, size: int = 65536) -> bytes:
            return self.buf.read(size)

        def close(self) -> None:
            closed.set()

    meta = StreamMetadata(plugin="test", available_qualities=["best"])
    opened = OpenedStream(FiniteIO(), meta, "best")
    pipeline = DirectMpegTsPipeline(chunk_size=123)
    stop_event = threading.Event()

    chunks = [chunk async for chunk in pipeline.stream_chunks(lambda: opened, stop_event)]
    combined = b"".join(chunks)
    assert combined == packets
    assert len(combined) % 188 == 0
    assert closed.is_set()


@pytest.mark.asyncio
async def test_direct_mpegts_pipeline_propagates_open_and_read_errors() -> None:
    pipeline = DirectMpegTsPipeline(chunk_size=188)

    def failing_open() -> OpenedStream:
        raise RuntimeError("connect failed")

    with pytest.raises(RuntimeError, match="connect failed"):
        async for _ in pipeline.stream_chunks(failing_open, threading.Event()):
            pass

    closed = threading.Event()

    class ErrorMidStreamIO:
        def __init__(self) -> None:
            self.calls = 0

        def read(self, size: int = 65536) -> bytes:
            self.calls += 1
            if self.calls == 1:
                return make_ts_packet(1) + make_ts_packet(2)
            raise OSError("upstream reset")

        def close(self) -> None:
            closed.set()

    meta = StreamMetadata(plugin="test", available_qualities=["best"])
    opened = OpenedStream(ErrorMidStreamIO(), meta, "best")

    received: list[bytes] = []
    with pytest.raises(OSError, match="upstream reset"):
        async for chunk in pipeline.stream_chunks(lambda: opened, threading.Event()):
            received.append(chunk)

    assert b"".join(received) == make_ts_packet(1) + make_ts_packet(2)
    assert closed.is_set()


@pytest.mark.asyncio
async def test_direct_mpegts_pipeline_closes_late_open_after_cancel() -> None:
    open_started = threading.Event()
    allow_open_finish = threading.Event()
    closed = threading.Event()

    class SimpleIO:
        def read(self, size: int = 65536) -> bytes:
            return b""

        def close(self) -> None:
            closed.set()

    meta = StreamMetadata(plugin="test", available_qualities=["best"])
    opened = OpenedStream(SimpleIO(), meta, "best")

    def slow_open() -> OpenedStream:
        open_started.set()
        allow_open_finish.wait(timeout=2.0)
        return opened

    pipeline = DirectMpegTsPipeline()
    stop_event = threading.Event()
    gen = pipeline.stream_chunks(slow_open, stop_event)

    task = asyncio.create_task(gen.__anext__())
    while not open_started.is_set():
        await asyncio.sleep(0.005)

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await gen.aclose()

    assert stop_event.is_set()
    allow_open_finish.set()

    for _ in range(100):
        if closed.is_set():
            break
        await asyncio.sleep(0.01)
    assert closed.is_set()


@pytest.mark.asyncio
async def test_direct_mpegts_pipeline_bounds_queue_and_unblocks_on_cancel() -> None:
    closed = threading.Event()
    read_count = 0
    read_lock = threading.Lock()

    class InfiniteIO:
        def read(self, size: int = 65536) -> bytes:
            nonlocal read_count
            if closed.is_set():
                return b""
            with read_lock:
                read_count += 1
            return make_ts_packet(1) + make_ts_packet(2)

        def close(self) -> None:
            closed.set()

    meta = StreamMetadata(plugin="test", available_qualities=["best"])
    opened = OpenedStream(InfiniteIO(), meta, "best")
    pipeline = DirectMpegTsPipeline(chunk_size=188 * 2, max_queued_chunks=2)
    stop_event = threading.Event()

    gen = pipeline.stream_chunks(lambda: opened, stop_event)
    first = await gen.__anext__()
    assert len(first) == 188 * 2

    # Give worker thread a moment to fill the bounded queue (maxsize=2 + 1 read in-flight)
    await asyncio.sleep(0.05)
    with read_lock:
        snapshot = read_count
    assert snapshot <= 5  # Bounded, never spirals unboundedly

    await gen.aclose()
    assert stop_event.is_set()
    assert closed.is_set()


def test_pipeline_registry_supports_custom_pipelines() -> None:
    reg = create_default_registry()
    assert reg.list_names() == ["direct_ts"]
    default_pipe = reg.get("direct_ts")
    assert default_pipe.content_type == "video/mp2t"
    assert default_pipe.player_mode == "mpegts"
    assert isinstance(default_pipe, StreamPipeline)

    class CustomFfmpegPipeline:
        name = "ffmpeg_remux"
        content_type = "video/mp4"
        player_mode: PlayerMode = "native"

        async def stream_chunks(self, open_fn, stop_event):
            yield b""

    custom = CustomFfmpegPipeline()
    reg.register(custom)
    assert isinstance(custom, StreamPipeline)
    assert reg.list_names() == ["direct_ts", "ffmpeg_remux"]
    assert reg.get("ffmpeg_remux") is custom

    with pytest.raises(KeyError):
        reg.get("nonexistent")

    empty_reg = PipelineRegistry()
    assert empty_reg.list_names() == []
    with pytest.raises(ValueError, match="must not be empty"):
        custom.name = ""
        empty_reg.register(custom)


@pytest.mark.asyncio
async def test_direct_mpegts_pipeline_closes_opened_off_event_loop_thread() -> None:
    loop_thread_id = threading.get_ident()
    close_thread_id: int | None = None
    close_entered = threading.Event()
    allow_close_finish = threading.Event()
    closed = threading.Event()

    class BlockingCloseIO:
        def __init__(self) -> None:
            self._sent_first = False

        def read(self, size: int = 65536) -> bytes:
            if not self._sent_first:
                self._sent_first = True
                return make_ts_packet(4) * 2
            closed.wait(timeout=2.0)
            return b""

        def close(self) -> None:
            nonlocal close_thread_id
            close_thread_id = threading.get_ident()
            close_entered.set()
            allow_close_finish.wait(timeout=2.0)
            closed.set()

    meta = StreamMetadata(plugin="test", available_qualities=["best"])
    opened = OpenedStream(BlockingCloseIO(), meta, "best")
    pipeline = DirectMpegTsPipeline(chunk_size=188 * 2)
    stop_event = threading.Event()
    gen = pipeline.stream_chunks(lambda: opened, stop_event)

    first = await gen.__anext__()
    assert first == make_ts_packet(4) * 2

    aclose_task = asyncio.create_task(gen.aclose())
    while not close_entered.is_set():
        await asyncio.sleep(0.005)

    # Event loop remains responsive while opened.close() blocks in worker thread.
    ticks = 0

    async def tick() -> None:
        nonlocal ticks
        for _ in range(3):
            await asyncio.sleep(0.005)
            ticks += 1

    await tick()
    assert ticks == 3
    assert not aclose_task.done()

    # Secondary cancellation interrupts awaiting close, yet shielded close still finishes.
    aclose_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await aclose_task

    allow_close_finish.set()
    for _ in range(100):
        if closed.is_set():
            break
        await asyncio.sleep(0.01)

    assert closed.is_set()
    assert close_thread_id is not None
    assert close_thread_id != loop_thread_id


@pytest.mark.asyncio
async def test_direct_mpegts_pipeline_aclose_waits_for_in_progress_worker_close() -> None:
    close_entered = threading.Event()
    allow_close_finish = threading.Event()
    closed = threading.Event()

    class EofThenSlowCloseIO:
        def __init__(self) -> None:
            self._sent_first = False

        def read(self, size: int = 65536) -> bytes:
            if not self._sent_first:
                self._sent_first = True
                return make_ts_packet(5) * 2
            return b""

        def close(self) -> None:
            close_entered.set()
            allow_close_finish.wait(timeout=2.0)
            closed.set()

    meta = StreamMetadata(plugin="test", available_qualities=["best"])
    opened = OpenedStream(EofThenSlowCloseIO(), meta, "best")
    pipeline = DirectMpegTsPipeline(chunk_size=188 * 2)
    stop_event = threading.Event()
    gen = pipeline.stream_chunks(lambda: opened, stop_event)

    first = await gen.__anext__()
    assert first == make_ts_packet(5) * 2

    # Wait until reader_worker has hit EOF and entered opened.close() before calling aclose().
    while not close_entered.is_set():
        await asyncio.sleep(0.005)

    aclose_task = asyncio.create_task(gen.aclose())
    await asyncio.sleep(0.02)
    assert not aclose_task.done()

    allow_close_finish.set()
    await asyncio.wait_for(aclose_task, timeout=1.0)
    assert closed.is_set()
