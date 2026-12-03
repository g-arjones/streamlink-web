"""Tests for lazy 1-to-N StreamBroadcaster."""

import asyncio
import io
import threading
from collections.abc import AsyncIterator, Callable
from contextlib import aclosing

import pytest

from streamlink_web.broadcaster import StreamBroadcaster
from streamlink_web.models import PlayerMode, StreamMetadata
from streamlink_web.pipelines.direct_ts import DirectMpegTsPipeline
from streamlink_web.streamlink_client import (
    NoPluginFoundError,
    OpenedStream,
    QualityNotAvailableError,
    StreamOfflineError,
)


def make_ts_packet(fill: int) -> bytes:
    """Create a 188-byte synthetic MPEG-TS packet starting with sync byte 0x47."""
    return bytes([0x47]) + bytes([fill]) * 187


class FakePipeline:
    """Scriptable fake StreamPipeline for unit testing StreamBroadcaster."""

    name = "direct_ts"
    content_type = "video/mp2t"
    player_mode: PlayerMode = "mpegts"

    def __init__(
        self,
        script_fn: Callable[[int, threading.Event], AsyncIterator[bytes]],
    ) -> None:
        self.script_fn = script_fn
        self.open_count = 0
        self.stop_events: list[threading.Event] = []

    async def stream_chunks(
        self,
        open_fn: Callable[[], OpenedStream],
        stop_event: threading.Event,
    ) -> AsyncIterator[bytes]:
        self.open_count += 1
        self.stop_events.append(stop_event)
        async for chunk in self.script_fn(self.open_count, stop_event):
            yield chunk


def _unused_open() -> OpenedStream:
    raise AssertionError("open_fn should not be called by FakePipeline")


@pytest.mark.asyncio
async def test_lazy_connect_multi_viewer_fanout_and_idle_grace_disconnect() -> None:
    chunks_sent = [b"A" * 188, b"B" * 188, b"C" * 188]
    release = asyncio.Event()

    async def script(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        await release.wait()
        for chunk in chunks_sent:
            if stop_event.is_set():
                return
            yield chunk
            await asyncio.sleep(0.01)
        while not stop_event.is_set():
            await asyncio.sleep(0.01)

    counts: list[int] = []

    async def on_count(n: int) -> None:
        counts.append(n)

    pipe = FakePipeline(script)
    bc = StreamBroadcaster(
        pipe,
        _unused_open,
        idle_grace_seconds=0.1,
        on_viewer_count_change=on_count,
    )
    assert pipe.open_count == 0  # lazy: 0 upstream opens before any viewer
    assert bc.is_active is False

    async def consume(n_chunks: int) -> list[bytes]:
        got: list[bytes] = []
        async with aclosing(bc.subscribe()) as chunks:
            async for chunk in chunks:
                got.append(chunk)
                if len(got) >= n_chunks:
                    break
        return got

    t1 = asyncio.create_task(consume(3))
    t2 = asyncio.create_task(consume(3))
    await asyncio.sleep(0.02)
    assert pipe.open_count == 1
    assert bc.viewer_count == 2
    assert bc.is_active is True
    release.set()

    r1, r2 = await asyncio.gather(t1, t2)
    assert r1 == chunks_sent
    assert r2 == chunks_sent
    assert bc.viewer_count == 0
    assert counts[0] == 1
    assert 2 in counts
    assert counts[-1] == 0

    await asyncio.sleep(0.18)
    assert bc.is_active is False


@pytest.mark.asyncio
async def test_grace_timer_cancelled_when_viewer_reconnects_within_window() -> None:
    async def script(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        while not stop_event.is_set():
            yield b"X" * 188
            await asyncio.sleep(0.02)

    pipe = FakePipeline(script)
    bc = StreamBroadcaster(pipe, _unused_open, idle_grace_seconds=0.15)

    async for _ in bc.subscribe():
        break  # disconnect viewer 1 -> starts 150ms grace timer

    await asyncio.sleep(0.05)  # reconnect before grace expires
    got: list[bytes] = []
    async for chunk in bc.subscribe():
        got.append(chunk)
        if len(got) >= 8:  # spans well past original 150ms timer
            break

    assert pipe.open_count == 1  # reused without killing viewer 2
    assert len(got) == 8
    await bc.close()
    assert bc.is_active is False


@pytest.mark.asyncio
async def test_one_shot_connect_retry_and_midstream_fail_fast() -> None:
    errors: list[str] = []

    async def on_err(msg: str) -> None:
        errors.append(msg)

    async def retry_then_fail_midstream(
        attempt: int,
        stop_event: threading.Event,
    ) -> AsyncIterator[bytes]:
        if attempt == 1:
            raise RuntimeError("stale token")
        yield b"OK" * 94
        raise RuntimeError("channel went offline")

    pipe = FakePipeline(retry_then_fail_midstream)
    bc = StreamBroadcaster(
        pipe,
        _unused_open,
        idle_grace_seconds=0.05,
        midstream_retry_attempts=0,
        on_stream_error=on_err,
    )

    got = [chunk async for chunk in bc.subscribe()]
    assert got == [b"OK" * 94]
    # 1 initial fail -> 1 transparent retry -> mid-stream fail-fast (no 3rd attempt)
    assert pipe.open_count == 2
    assert len(pipe.stop_events) == 2
    assert pipe.stop_events[0] is not pipe.stop_events[1]
    assert len(errors) == 1
    assert "channel went offline" in errors[0]
    assert bc.viewer_count == 0
    assert bc.is_active is False


@pytest.mark.asyncio
async def test_slow_consumer_evicted_without_stalling_fast_viewer() -> None:
    async def script(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        for i in range(10):
            yield bytes([i]) * 188
            await asyncio.sleep(0.005)

    pipe = FakePipeline(script)
    bc = StreamBroadcaster(
        pipe,
        _unused_open,
        subscriber_queue_size=2,
        idle_grace_seconds=0.05,
    )

    async def slow_viewer() -> list[bytes]:
        got: list[bytes] = []
        async for chunk in bc.subscribe():
            got.append(chunk)
            await asyncio.sleep(0.2)
        return got

    async def fast_viewer() -> list[bytes]:
        return [chunk async for chunk in bc.subscribe()]

    slow_task = asyncio.create_task(slow_viewer())
    fast_task = asyncio.create_task(fast_viewer())
    fast_res = await fast_task
    slow_res = await slow_task
    assert len(fast_res) == 10
    assert len(slow_res) < 10
    assert bc.viewer_count == 0


@pytest.mark.asyncio
async def test_close_wakes_subscribers_is_idempotent_and_unblocks_direct_pipeline() -> None:
    closed = threading.Event()
    first_chunk_sent = threading.Event()

    class BlockingStreamIO:
        def read(self, size: int = 65536) -> bytes:
            if not first_chunk_sent.is_set():
                first_chunk_sent.set()
                return make_ts_packet(7) * 2
            closed.wait(timeout=2.0)
            return b""

        def close(self) -> None:
            closed.set()

    meta = StreamMetadata(plugin="test", available_qualities=["best"])
    bc = StreamBroadcaster(
        DirectMpegTsPipeline(chunk_size=188 * 2),
        lambda: OpenedStream(BlockingStreamIO(), meta, "best"),
        idle_grace_seconds=1.0,
    )

    async def consume_until_end() -> list[bytes]:
        return [chunk async for chunk in bc.subscribe()]

    viewer_task = asyncio.create_task(consume_until_end())
    while not first_chunk_sent.is_set():
        await asyncio.sleep(0.005)
    await asyncio.sleep(0.02)

    await asyncio.gather(bc.close(), bc.close())
    chunks = await asyncio.wait_for(viewer_task, timeout=1.0)
    assert b"".join(chunks) == make_ts_packet(7) * 2
    assert closed.is_set()
    assert bc.is_active is False
    assert bc.viewer_count == 0

    # Subscribing after close returns immediately without opening upstream
    after_close = [chunk async for chunk in bc.subscribe()]
    assert after_close == []


@pytest.mark.asyncio
async def test_fresh_stop_event_on_retry_and_resubscribe_after_idle_with_direct_pipeline() -> None:
    open_calls = 0
    closed_events: list[threading.Event] = []

    def open_fn() -> OpenedStream:
        nonlocal open_calls
        open_calls += 1
        closed_evt = threading.Event()
        closed_events.append(closed_evt)

        if open_calls == 1:
            raise RuntimeError("expired redirect")

        payload = make_ts_packet(open_calls) * 3

        class FiniteStreamIO:
            def __init__(self) -> None:
                self._buf = io.BytesIO(payload)

            def read(self, size: int = 65536) -> bytes:
                data = self._buf.read(size)
                if data:
                    return data
                closed_evt.wait(timeout=2.0)
                return b""

            def close(self) -> None:
                closed_evt.set()

        meta = StreamMetadata(plugin="test", available_qualities=["best"])
        return OpenedStream(FiniteStreamIO(), meta, "best")

    bc = StreamBroadcaster(
        DirectMpegTsPipeline(chunk_size=188 * 3),
        open_fn,
        idle_grace_seconds=0.05,
    )

    # First viewer triggers attempt 1 (fails) -> transparent retry attempt 2 (succeeds)
    got1: list[bytes] = []
    async for chunk in bc.subscribe():
        got1.append(chunk)
        break
    assert b"".join(got1) == make_ts_packet(2) * 3
    assert open_calls == 2

    # Wait past idle grace -> closes attempt 2's OpenedStream
    await asyncio.sleep(0.12)
    assert bc.is_active is False
    assert closed_events[1].is_set()

    # Second viewer later lazily opens attempt 3 with a fresh stop_event
    got2: list[bytes] = []
    async for chunk in bc.subscribe():
        got2.append(chunk)
        break
    assert b"".join(got2) == make_ts_packet(3) * 3
    assert open_calls == 3

    await bc.close()
    assert closed_events[2].is_set()


@pytest.mark.asyncio
async def test_empty_eof_retries_once_and_callback_errors_do_not_break_cleanup() -> None:
    async def empty_then_ok(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        if attempt == 1:
            return
            yield b""  # make async generator
        yield make_ts_packet(9)
        raise RuntimeError("boom")

    async def bad_count_cb(_: int) -> None:
        raise ValueError("ws failed")

    async def bad_error_cb(_: str) -> None:
        raise ValueError("error handler failed")

    pipe = FakePipeline(empty_then_ok)
    bc = StreamBroadcaster(
        pipe,
        _unused_open,
        idle_grace_seconds=0.05,
        midstream_retry_attempts=0,
        on_viewer_count_change=bad_count_cb,
        on_stream_error=bad_error_cb,
    )

    got = [chunk async for chunk in bc.subscribe()]
    assert got == [make_ts_packet(9)]
    assert pipe.open_count == 2
    assert bc.viewer_count == 0
    assert bc.is_active is False


@pytest.mark.asyncio
async def test_sole_slow_viewer_eviction_schedules_idle_grace() -> None:
    async def fast_infinite(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        i = 0
        while not stop_event.is_set():
            yield bytes([i % 250]) * 188
            i += 1
            await asyncio.sleep(0.002)

    counts: list[int] = []

    async def on_count(n: int) -> None:
        counts.append(n)

    pipe = FakePipeline(fast_infinite)
    bc = StreamBroadcaster(
        pipe,
        _unused_open,
        idle_grace_seconds=0.06,
        subscriber_queue_size=2,
        on_viewer_count_change=on_count,
    )

    got: list[bytes] = []
    async for chunk in bc.subscribe():
        got.append(chunk)
        await asyncio.sleep(0.15)

    assert len(got) <= 3
    assert bc.viewer_count == 0
    assert counts == [1, 0]
    await asyncio.sleep(0.1)
    assert bc.is_active is False


@pytest.mark.asyncio
async def test_reentrant_close_inside_on_stream_error_does_not_deadlock() -> None:
    errors: list[str] = []
    bc_ref: list[StreamBroadcaster] = []
    first_consumed = asyncio.Event()

    async def fail_script(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        yield make_ts_packet(1)
        await first_consumed.wait()
        raise RuntimeError("upstream reset")

    async def on_err_closing(msg: str) -> None:
        errors.append(msg)
        await bc_ref[0].close()

    bc = StreamBroadcaster(
        FakePipeline(fail_script),
        _unused_open,
        midstream_retry_attempts=0,
        on_stream_error=on_err_closing,
    )
    bc_ref.append(bc)

    got: list[bytes] = []
    async for chunk in bc.subscribe():
        got.append(chunk)
        first_consumed.set()

    assert got == [make_ts_packet(1)]
    assert errors == ["upstream reset"]
    assert bc.is_active is False


@pytest.mark.asyncio
async def test_stream_error_fires_before_subscribers_disconnected_or_viewer_count_zero() -> None:
    events: list[tuple[str, object]] = []
    viewer_exited = asyncio.Event()
    first_consumed = asyncio.Event()

    async def fail_script(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        yield make_ts_packet(3)
        await first_consumed.wait()
        raise RuntimeError("midstream boom")

    bc_ref: list[StreamBroadcaster] = []

    async def on_count(n: int) -> None:
        events.append(("count", n))
        if n == 0:
            await asyncio.sleep(0)

    async def on_err(msg: str) -> None:
        assert not viewer_exited.is_set()
        assert bc_ref[0].viewer_count == 1
        assert bc_ref[0].is_active is False
        events.append(("error", msg))
        # Even if on_stream_error yields, subscribers stay connected until it completes
        await asyncio.sleep(0.02)
        assert not viewer_exited.is_set()

    bc = StreamBroadcaster(
        FakePipeline(fail_script),
        _unused_open,
        midstream_retry_attempts=0,
        on_viewer_count_change=on_count,
        on_stream_error=on_err,
    )
    bc_ref.append(bc)

    got: list[bytes] = []
    async for chunk in bc.subscribe():
        got.append(chunk)
        first_consumed.set()
    viewer_exited.set()

    assert got == [make_ts_packet(3)]
    assert events == [
        ("count", 1),
        ("error", "midstream boom"),
        ("count", 0),
    ]


@pytest.mark.asyncio
async def test_close_terminates_buffered_subscriber_immediately_while_eof_drains() -> None:
    chunks = [make_ts_packet(i) for i in range(6)]
    emitted_all = asyncio.Event()
    resume_consumer = asyncio.Event()

    async def burst_script(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        for chunk in chunks:
            yield chunk
        emitted_all.set()
        while not stop_event.is_set():
            await asyncio.sleep(0.01)

    bc = StreamBroadcaster(
        FakePipeline(burst_script),
        _unused_open,
        subscriber_queue_size=16,
    )

    got_on_close: list[bytes] = []

    async def buffered_consumer() -> None:
        async for chunk in bc.subscribe():
            got_on_close.append(chunk)
            if len(got_on_close) == 1:
                await resume_consumer.wait()

    consumer_task = asyncio.create_task(buffered_consumer())
    await emitted_all.wait()
    await asyncio.sleep(0.01)  # allow remaining 5 chunks to buffer in subscriber queue

    await bc.close()
    resume_consumer.set()
    await asyncio.wait_for(consumer_task, timeout=1.0)
    assert got_on_close == [chunks[0]]

    # Non-closed EOF still drains all buffered chunks cleanly
    eof_emitted = asyncio.Event()
    resume_eof_consumer = asyncio.Event()

    async def eof_burst_script(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        for chunk in chunks:
            yield chunk
        eof_emitted.set()

    bc_eof = StreamBroadcaster(
        FakePipeline(eof_burst_script),
        _unused_open,
        subscriber_queue_size=16,
        midstream_retry_attempts=0,
    )

    got_on_eof: list[bytes] = []

    async def eof_consumer() -> None:
        async for chunk in bc_eof.subscribe():
            got_on_eof.append(chunk)
            if len(got_on_eof) == 1:
                await resume_eof_consumer.wait()

    eof_task = asyncio.create_task(eof_consumer())
    await eof_emitted.wait()
    await asyncio.sleep(0.01)
    resume_eof_consumer.set()
    await asyncio.wait_for(eof_task, timeout=1.0)
    assert got_on_eof == chunks


def test_broadcaster_validates_arguments() -> None:
    async def noop(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        if False:
            yield b""

    with pytest.raises(ValueError, match="idle_grace_seconds"):
        StreamBroadcaster(FakePipeline(noop), _unused_open, idle_grace_seconds=-0.1)

    with pytest.raises(ValueError, match="subscriber_queue_size"):
        StreamBroadcaster(FakePipeline(noop), _unused_open, subscriber_queue_size=0)


@pytest.mark.asyncio
async def test_unexpected_eof_and_zero_byte_eof_trigger_on_stream_error() -> None:
    midstream_errors: list[str] = []

    async def on_midstream_err(msg: str) -> None:
        midstream_errors.append(msg)

    async def midstream_eof(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        yield make_ts_packet(5)

    pipe_mid = FakePipeline(midstream_eof)
    bc_mid = StreamBroadcaster(
        pipe_mid,
        _unused_open,
        midstream_retry_attempts=0,
        on_stream_error=on_midstream_err,
    )
    got = [chunk async for chunk in bc_mid.subscribe()]
    assert got == [make_ts_packet(5)]
    assert pipe_mid.open_count == 1
    assert midstream_errors == ["Upstream stream ended"]
    assert bc_mid.is_active is False

    zero_byte_errors: list[str] = []

    async def on_zero_err(msg: str) -> None:
        zero_byte_errors.append(msg)

    async def zero_byte_eof(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        if False:
            yield b""

    pipe_zero = FakePipeline(zero_byte_eof)
    bc_zero = StreamBroadcaster(
        pipe_zero,
        _unused_open,
        midstream_retry_attempts=0,
        on_stream_error=on_zero_err,
    )
    got_zero = [chunk async for chunk in bc_zero.subscribe()]
    assert got_zero == []
    assert pipe_zero.open_count == 2
    assert zero_byte_errors == ["Upstream stream closed without playable MPEG-TS data"]
    assert bc_zero.is_active is False


@pytest.mark.asyncio
async def test_close_awaits_pending_shielded_viewer_count_notification() -> None:
    counts: list[int] = []
    zero_started = asyncio.Event()
    allow_zero_finish = asyncio.Event()

    async def on_count(n: int) -> None:
        if n == 0:
            zero_started.set()
            await allow_zero_finish.wait()
        counts.append(n)

    async def infinite_script(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        while not stop_event.is_set():
            yield make_ts_packet(8)
            await asyncio.sleep(0.01)

    bc = StreamBroadcaster(
        FakePipeline(infinite_script),
        _unused_open,
        idle_grace_seconds=5.0,
        on_viewer_count_change=on_count,
    )

    async def consume_one() -> None:
        async with aclosing(bc.subscribe()) as chunks:
            async for _ in chunks:
                break

    viewer_task = asyncio.create_task(consume_one())
    await zero_started.wait()
    close_task = asyncio.create_task(bc.close())
    await asyncio.sleep(0.02)
    assert not close_task.done()

    allow_zero_finish.set()
    await asyncio.gather(viewer_task, close_task)
    assert counts == [1, 0]


def test_broadcaster_defaults_and_resilience_arg_validation() -> None:
    async def noop(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        if False:
            yield b""

    bc = StreamBroadcaster(FakePipeline(noop), _unused_open)
    assert bc._idle_grace_seconds == 10.0
    assert bc._subscriber_queue_size == 256
    assert bc._midstream_retry_attempts == 2
    assert bc._midstream_retry_delay_seconds == 1.0
    assert bc._midstream_healthy_reset_seconds == 30.0

    with pytest.raises(ValueError, match="midstream_retry_attempts"):
        StreamBroadcaster(FakePipeline(noop), _unused_open, midstream_retry_attempts=-1)

    with pytest.raises(ValueError, match="midstream_retry_delay_seconds"):
        StreamBroadcaster(FakePipeline(noop), _unused_open, midstream_retry_delay_seconds=-0.1)

    with pytest.raises(ValueError, match="midstream_healthy_reset_seconds"):
        StreamBroadcaster(FakePipeline(noop), _unused_open, midstream_healthy_reset_seconds=-0.1)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "exc",
    [
        StreamOfflineError("channel offline"),
        NoPluginFoundError("no plugin"),
        QualityNotAvailableError("4k", ["1080p60"]),
    ],
)
async def test_permanent_stream_errors_fail_fast_without_retry(exc: Exception) -> None:
    initial_errors: list[str] = []

    async def on_initial_err(msg: str) -> None:
        initial_errors.append(msg)

    async def fail_initial(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        raise exc
        yield b""

    pipe_initial = FakePipeline(fail_initial)
    bc_initial = StreamBroadcaster(
        pipe_initial,
        _unused_open,
        midstream_retry_attempts=2,
        midstream_retry_delay_seconds=0.0,
        on_stream_error=on_initial_err,
    )
    got_initial = [chunk async for chunk in bc_initial.subscribe()]
    assert got_initial == []
    assert pipe_initial.open_count == 1
    assert len(initial_errors) == 1

    # Mid-stream EOF followed by permanent error on retry 1 must fail fast with no retry 2
    events: list[tuple[str, object]] = []
    viewer_exited = asyncio.Event()
    bc_mid_ref: list[StreamBroadcaster] = []

    async def on_mid_err(msg: str) -> None:
        assert not viewer_exited.is_set()
        assert bc_mid_ref[0].viewer_count == 1
        events.append(("error", msg))

    async def eof_then_permanent(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        if attempt == 1:
            yield make_ts_packet(1)
            return
        raise exc

    pipe_mid = FakePipeline(eof_then_permanent)
    bc_mid = StreamBroadcaster(
        pipe_mid,
        _unused_open,
        midstream_retry_attempts=2,
        midstream_retry_delay_seconds=0.0,
        on_stream_error=on_mid_err,
    )
    bc_mid_ref.append(bc_mid)
    got_mid = [chunk async for chunk in bc_mid.subscribe()]
    viewer_exited.set()
    assert got_mid == [make_ts_packet(1)]
    assert pipe_mid.open_count == 2
    assert len(events) == 1


@pytest.mark.asyncio
async def test_midstream_recovery_resets_stale_subscribers_and_serves_new_viewer() -> None:
    attempt1_failed = asyncio.Event()
    allow_attempt2_chunk = asyncio.Event()
    errors: list[str] = []

    async def on_err(msg: str) -> None:
        errors.append(msg)

    async def blip_script(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        if attempt == 1:
            yield make_ts_packet(1)
            attempt1_failed.set()
            raise RuntimeError("isp blip")
        await allow_attempt2_chunk.wait()
        yield make_ts_packet(2)
        while not stop_event.is_set():
            await asyncio.sleep(0.01)

    pipe = FakePipeline(blip_script)
    bc = StreamBroadcaster(
        pipe,
        _unused_open,
        idle_grace_seconds=0.06,
        midstream_retry_attempts=2,
        midstream_retry_delay_seconds=0.02,
        on_stream_error=on_err,
    )

    viewer_a_chunks: list[bytes] = []

    async def viewer_a() -> None:
        async for chunk in bc.subscribe():
            viewer_a_chunks.append(chunk)

    task_a = asyncio.create_task(viewer_a())
    await attempt1_failed.wait()
    await asyncio.sleep(0.005)
    # Viewer A stays connected while broadcaster retries
    assert not task_a.done()
    assert bc.viewer_count == 1

    # Viewer B joins during recovery before attempt 2 yields
    viewer_b_chunks: list[bytes] = []

    async def viewer_b() -> None:
        async with aclosing(bc.subscribe()) as chunks:
            async for chunk in chunks:
                viewer_b_chunks.append(chunk)
                break

    task_b = asyncio.create_task(viewer_b())
    await asyncio.sleep(0.03)
    allow_attempt2_chunk.set()

    await asyncio.wait_for(asyncio.gather(task_a, task_b), timeout=1.0)
    # Viewer A got only attempt 1's packet (no splicing); Viewer B got attempt 2's packet
    assert viewer_a_chunks == [make_ts_packet(1)]
    assert viewer_b_chunks == [make_ts_packet(2)]
    assert pipe.open_count == 2
    assert errors == []

    # After both viewers finish, idle grace closes attempt 2 cleanly
    await asyncio.sleep(0.12)
    assert bc.is_active is False

    # Also verify sole viewer recovery schedules idle grace if nobody reconnects
    solo_attempt2_yielded = asyncio.Event()

    async def solo_blip(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        if attempt == 1:
            yield make_ts_packet(3)
            raise RuntimeError("transient drop")
        yield make_ts_packet(4)
        solo_attempt2_yielded.set()
        while not stop_event.is_set():
            await asyncio.sleep(0.01)

    bc_solo = StreamBroadcaster(
        FakePipeline(solo_blip),
        _unused_open,
        idle_grace_seconds=0.06,
        midstream_retry_attempts=2,
        midstream_retry_delay_seconds=0.01,
        on_stream_error=on_err,
    )
    got_solo = [chunk async for chunk in bc_solo.subscribe()]
    await asyncio.wait_for(solo_attempt2_yielded.wait(), timeout=1.0)
    assert got_solo == [make_ts_packet(3)]
    assert errors == []
    await asyncio.sleep(0.12)
    assert bc_solo.is_active is False


@pytest.mark.asyncio
async def test_midstream_retry_exhaustion_and_healthy_reset() -> None:
    # 1. Short-lived runs exhaust retry budget and fire on_stream_error before disconnecting
    errors: list[str] = []
    viewer_exited = asyncio.Event()
    bc_ref: list[StreamBroadcaster] = []

    async def on_err(msg: str) -> None:
        assert not viewer_exited.is_set()
        assert bc_ref[0].viewer_count == 1
        errors.append(msg)

    async def always_fail(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        if attempt == 1:
            yield make_ts_packet(1)
        raise RuntimeError(f"blip-{attempt}")

    pipe = FakePipeline(always_fail)
    bc = StreamBroadcaster(
        pipe,
        _unused_open,
        midstream_retry_attempts=2,
        midstream_retry_delay_seconds=0.0,
        midstream_healthy_reset_seconds=30.0,
        on_stream_error=on_err,
    )
    bc_ref.append(bc)

    got = [chunk async for chunk in bc.subscribe()]
    viewer_exited.set()
    assert got == [make_ts_packet(1)]
    assert pipe.open_count == 3  # initial + 2 retries
    assert errors == ["blip-3"]
    assert bc.is_active is False

    # 2. A healthy run lasting >= midstream_healthy_reset_seconds resets the retry budget
    healthy_errors: list[str] = []
    attempt2_ready = asyncio.Event()
    attempt3_ready = asyncio.Event()

    async def on_healthy_err(msg: str) -> None:
        healthy_errors.append(msg)

    async def healthy_then_blip(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        if attempt == 1:
            yield make_ts_packet(1)
            raise RuntimeError("first blip")
        if attempt == 2:
            yield make_ts_packet(2)
            attempt2_ready.set()
            await asyncio.sleep(0.05)  # stays healthy >= 0.03s
            raise RuntimeError("second blip after healthy run")
        yield make_ts_packet(3)
        attempt3_ready.set()
        while not stop_event.is_set():
            await asyncio.sleep(0.01)

    pipe_healthy = FakePipeline(healthy_then_blip)
    bc_healthy = StreamBroadcaster(
        pipe_healthy,
        _unused_open,
        idle_grace_seconds=0.08,
        midstream_retry_attempts=1,
        midstream_retry_delay_seconds=0.01,
        midstream_healthy_reset_seconds=0.03,
        on_stream_error=on_healthy_err,
    )

    # Viewer 1 watches attempt 1 -> disconnected on attempt 2's first chunk
    got_v1 = [chunk async for chunk in bc_healthy.subscribe()]
    assert got_v1 == [make_ts_packet(1)]
    await asyncio.wait_for(attempt2_ready.wait(), timeout=1.0)

    # Viewer 2 reconnects during attempt 2's healthy window and witnesses second blip -> attempt 3
    async def viewer2() -> list[bytes]:
        return [chunk async for chunk in bc_healthy.subscribe()]

    t_v2 = asyncio.create_task(viewer2())
    await asyncio.wait_for(attempt3_ready.wait(), timeout=1.0)
    await asyncio.wait_for(t_v2, timeout=1.0)
    assert pipe_healthy.open_count == 3  # reset budget allowed retry #2!
    assert healthy_errors == []
    await bc_healthy.close()


@pytest.mark.asyncio
async def test_midstream_retry_aborts_cleanly_when_all_viewers_disconnect_during_backoff() -> None:
    attempt1_failed = asyncio.Event()
    errors: list[str] = []

    async def on_err(msg: str) -> None:
        errors.append(msg)

    async def drop_then_wait(attempt: int, stop_event: threading.Event) -> AsyncIterator[bytes]:
        if attempt == 1:
            yield make_ts_packet(1)
            attempt1_failed.set()
            raise RuntimeError("transient drop")
        yield make_ts_packet(2)

    pipe = FakePipeline(drop_then_wait)
    bc = StreamBroadcaster(
        pipe,
        _unused_open,
        idle_grace_seconds=0.5,
        midstream_retry_attempts=2,
        midstream_retry_delay_seconds=0.06,
        on_stream_error=on_err,
    )

    async def leaving_viewer() -> None:
        async with aclosing(bc.subscribe()) as chunks:
            async for _ in chunks:
                await attempt1_failed.wait()
                await asyncio.sleep(0.01)  # leave during the 60ms retry backoff
                break

    await leaving_viewer()
    await asyncio.sleep(0.1)
    assert pipe.open_count == 1
    assert errors == []
    assert bc.is_active is False


@pytest.mark.asyncio
async def test_flapping_upstream_after_stale_reset_still_exhausts_retries_and_errors() -> None:
    errors: list[str] = []
    error_fired = asyncio.Event()

    async def on_err(msg: str) -> None:
        errors.append(msg)
        error_fired.set()

    async def immediate_eof_every_attempt(
        attempt: int,
        stop_event: threading.Event,
    ) -> AsyncIterator[bytes]:
        yield make_ts_packet(attempt)

    pipe = FakePipeline(immediate_eof_every_attempt)
    bc = StreamBroadcaster(
        pipe,
        _unused_open,
        idle_grace_seconds=1.0,
        midstream_retry_attempts=2,
        midstream_retry_delay_seconds=0.0,
        on_stream_error=on_err,
    )

    got = [chunk async for chunk in bc.subscribe()]
    await asyncio.wait_for(error_fired.wait(), timeout=1.0)
    assert got == [make_ts_packet(1)]
    assert pipe.open_count == 3
    assert errors == ["Upstream stream ended"]
    assert bc.is_active is False
