"""Lazy 1-to-N stream broadcaster with retry, slow-viewer eviction, and grace shutdown."""

import asyncio
import logging
import threading
from collections.abc import AsyncIterator, Awaitable, Callable, Iterable
from contextlib import suppress

from streamlink_web.pipelines.base import StreamPipeline
from streamlink_web.streamlink_client import (
    NoPluginFoundError,
    OpenedStream,
    QualityNotAvailableError,
    StreamOfflineError,
)

logger = logging.getLogger(__name__)

_NON_RETRYABLE_ERRORS = (
    StreamOfflineError,
    NoPluginFoundError,
    QualityNotAvailableError,
)
_MAX_MIDSTREAM_RETRY_DELAY_SECONDS = 15.0


def _push_terminal_sentinel(
    queue: asyncio.Queue[bytes | None],
    *,
    drain: bool = False,
) -> None:
    """Enqueue ``None`` without blocking, optionally draining buffered items first."""
    if drain:
        while not queue.empty():
            with suppress(asyncio.QueueEmpty):
                queue.get_nowait()
    try:
        queue.put_nowait(None)
    except asyncio.QueueFull:
        with suppress(asyncio.QueueEmpty):
            queue.get_nowait()
        with suppress(asyncio.QueueFull):
            queue.put_nowait(None)


class StreamBroadcaster:
    """Broadcast chunks from a lazily opened ``StreamPipeline`` to N subscribers."""

    def __init__(
        self,
        pipeline: StreamPipeline,
        open_fn: Callable[[], OpenedStream],
        idle_grace_seconds: float = 10.0,
        subscriber_queue_size: int = 256,
        midstream_retry_attempts: int = 2,
        midstream_retry_delay_seconds: float = 1.0,
        midstream_healthy_reset_seconds: float = 30.0,
        on_viewer_count_change: Callable[[int], Awaitable[None]] | None = None,
        on_stream_error: Callable[[str], Awaitable[None]] | None = None,
    ) -> None:
        if idle_grace_seconds < 0:
            raise ValueError("idle_grace_seconds must be non-negative")
        if subscriber_queue_size <= 0:
            raise ValueError("subscriber_queue_size must be positive")
        if midstream_retry_attempts < 0:
            raise ValueError("midstream_retry_attempts must be non-negative")
        if midstream_retry_delay_seconds < 0:
            raise ValueError("midstream_retry_delay_seconds must be non-negative")
        if midstream_healthy_reset_seconds < 0:
            raise ValueError("midstream_healthy_reset_seconds must be non-negative")

        self._pipeline = pipeline
        self._open_fn = open_fn
        self._idle_grace_seconds = idle_grace_seconds
        self._subscriber_queue_size = subscriber_queue_size
        self._midstream_retry_attempts = midstream_retry_attempts
        self._midstream_retry_delay_seconds = midstream_retry_delay_seconds
        self._midstream_healthy_reset_seconds = midstream_healthy_reset_seconds
        self._on_viewer_count_change = on_viewer_count_change
        self._on_stream_error = on_stream_error

        self._subscribers: set[asyncio.Queue[bytes | None]] = set()
        self._reader_task: asyncio.Task[None] | None = None
        self._grace_task: asyncio.Task[None] | None = None
        self._stop_event: threading.Event | None = None
        self._run_abort: asyncio.Event | None = None
        self._closing_tasks: set[asyncio.Task[None]] = set()
        self._notification_tasks: set[asyncio.Task[None]] = set()
        self._awaiting_reconnecting_viewers = False
        self._closed = False

    @property
    def viewer_count(self) -> int:
        """Number of currently subscribed active viewers."""
        return len(self._subscribers)

    @property
    def is_active(self) -> bool:
        """Return whether an upstream reader task is currently running."""
        return self._reader_task is not None and not self._reader_task.done()

    async def subscribe(self) -> AsyncIterator[bytes]:
        """Subscribe to stream chunks, lazily starting upstream on the first viewer."""
        if self._closed:
            return

        self._cancel_grace_task()
        self._awaiting_reconnecting_viewers = False
        queue: asyncio.Queue[bytes | None] = asyncio.Queue(
            maxsize=self._subscriber_queue_size,
        )
        self._subscribers.add(queue)
        self._ensure_reader_started()

        try:
            await self._notify_viewer_count()
            if self._closed:
                return

            while True:
                if self._closed:
                    break
                chunk = await queue.get()
                if chunk is None or self._closed:
                    break
                yield chunk
        finally:
            was_present = queue in self._subscribers
            self._subscribers.discard(queue)
            if was_present:
                if not self._closed and not self._subscribers and self.is_active:
                    self._schedule_grace_disconnect()
                await self._notify_viewer_count_shielded()

    async def close(self) -> None:
        """Idempotently stop upstream reading, wake all subscribers, and await cleanup."""
        self._closed = True
        self._cancel_grace_task()

        had_subscribers = self._disconnect_subscribers(drain=True)
        self._begin_stop_reader()
        await self._await_closing_tasks()

        if had_subscribers:
            await self._notify_viewer_count()
        await self._await_notification_tasks()

    def _ensure_reader_started(self) -> None:
        if self._reader_task is None or self._reader_task.done():
            run_abort = asyncio.Event()
            self._run_abort = run_abort
            self._reader_task = asyncio.create_task(self._reader_loop(run_abort))

    def _cancel_grace_task(self) -> None:
        if self._grace_task is not None:
            self._grace_task.cancel()
            self._grace_task = None

    def _schedule_grace_disconnect(self) -> None:
        self._cancel_grace_task()
        self._grace_task = asyncio.create_task(self._idle_grace_shutdown())

    async def _idle_grace_shutdown(self) -> None:
        current = asyncio.current_task()
        try:
            await asyncio.sleep(self._idle_grace_seconds)
            if self._closed or self._subscribers:
                return
            # Clear _grace_task before awaiting _stop_reader so a late subscribe()
            # does not cancel the shutdown mid-await.
            if self._grace_task is current:
                self._grace_task = None
            await self._stop_reader()
        except asyncio.CancelledError:
            return
        finally:
            if self._grace_task is current:
                self._grace_task = None

    def _begin_stop_reader(self) -> None:
        if self._run_abort is not None:
            self._run_abort.set()
            self._run_abort = None
        if self._stop_event is not None:
            self._stop_event.set()
            self._stop_event = None
        task = self._reader_task
        self._reader_task = None
        if task is not None and not task.done():
            self._closing_tasks.add(task)
            task.add_done_callback(self._closing_tasks.discard)
            task.cancel()

    async def _await_closing_tasks(self) -> None:
        current = asyncio.current_task()
        while self._closing_tasks:
            pending = [task for task in self._closing_tasks if task is not current]
            if not pending:
                break
            await asyncio.gather(*pending, return_exceptions=True)

    async def _stop_reader(self) -> None:
        self._begin_stop_reader()
        await self._await_closing_tasks()

    def _disconnect_subscribers(
        self,
        targets: Iterable[asyncio.Queue[bytes | None]] | None = None,
        *,
        drain: bool = False,
    ) -> bool:
        candidates = list(self._subscribers) if targets is None else list(targets)
        disconnected = False
        for queue in candidates:
            if queue in self._subscribers:
                self._subscribers.discard(queue)
                _push_terminal_sentinel(queue, drain=drain)
                disconnected = True
        return disconnected

    def _clear_active_reader(self, task: asyncio.Task[None] | None) -> None:
        if task is not None and self._reader_task is task:
            self._cancel_grace_task()
            self._reader_task = None
            self._stop_event = None
            self._run_abort = None
            self._awaiting_reconnecting_viewers = False

    async def _invoke_callback[T](
        self,
        callback: Callable[[T], Awaitable[None]] | None,
        arg: T,
        name: str,
    ) -> None:
        if callback is None:
            return
        try:
            await callback(arg)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("%s callback failed", name)

    async def _await_notification_tasks(self) -> None:
        current = asyncio.current_task()
        while self._notification_tasks:
            pending = [task for task in self._notification_tasks if task is not current]
            if not pending:
                break
            await asyncio.gather(*pending, return_exceptions=True)

    async def _notify_viewer_count_shielded(self) -> None:
        if self._on_viewer_count_change is None:
            return
        task = asyncio.create_task(self._notify_viewer_count())
        self._notification_tasks.add(task)
        task.add_done_callback(self._notification_tasks.discard)
        with suppress(asyncio.CancelledError):
            await asyncio.shield(task)

    async def _notify_viewer_count(self) -> None:
        await self._invoke_callback(
            self._on_viewer_count_change,
            len(self._subscribers),
            "on_viewer_count_change",
        )

    async def _notify_stream_error(self, message: str) -> None:
        await self._invoke_callback(self._on_stream_error, message, "on_stream_error")

    async def _broadcast_chunk(self, chunk: bytes, run_abort: asyncio.Event) -> None:
        evicted = False
        for queue in list(self._subscribers):
            try:
                queue.put_nowait(chunk)
            except asyncio.QueueFull:
                self._subscribers.discard(queue)
                _push_terminal_sentinel(queue)
                evicted = True

        if evicted:
            if not self._closed and not run_abort.is_set() and not self._subscribers:
                self._schedule_grace_disconnect()
            await self._notify_viewer_count()

    async def _reader_loop(self, run_abort: asyncio.Event) -> None:
        current_task = asyncio.current_task()
        await self._await_closing_tasks()

        loop = asyncio.get_running_loop()
        error_msg: str | None = None
        initial_retries_used = 0
        has_ever_yielded = False
        midstream_retries_used = 0
        stale_subscribers: set[asyncio.Queue[bytes | None]] = set()
        try:
            while True:
                if self._closed or run_abort.is_set():
                    return

                # Each attempt needs a fresh stop_event because DirectMpegTsPipeline
                # sets stop_event in its finally block on any exit.
                stop_event = threading.Event()
                self._stop_event = stop_event
                attempt_yielded = False
                attempt_started_at: float | None = None
                attempt_error: Exception | None = None

                stream_iter = self._pipeline.stream_chunks(self._open_fn, stop_event)
                try:
                    async for chunk in stream_iter:
                        if self._closed or run_abort.is_set():
                            return
                        if not chunk:
                            continue
                        if not attempt_yielded:
                            attempt_yielded = True
                            has_ever_yielded = True
                            attempt_started_at = loop.time()
                            if stale_subscribers:
                                to_reset = list(stale_subscribers)
                                stale_subscribers.clear()
                                if self._disconnect_subscribers(to_reset):
                                    if (
                                        not self._closed
                                        and not run_abort.is_set()
                                        and not self._subscribers
                                    ):
                                        self._awaiting_reconnecting_viewers = True
                                        self._schedule_grace_disconnect()
                                    await self._notify_viewer_count()
                                    if self._closed or run_abort.is_set():
                                        return
                        await self._broadcast_chunk(chunk, run_abort)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    attempt_error = exc
                finally:
                    stop_event.set()
                    aclose = getattr(stream_iter, "aclose", None)
                    if callable(aclose):
                        try:
                            await aclose()
                        except asyncio.CancelledError:
                            raise
                        except Exception:
                            logger.debug("Ignoring error closing stream iterator", exc_info=True)

                if self._closed or run_abort.is_set():
                    return

                if attempt_error is not None:
                    error_msg = str(attempt_error) or type(attempt_error).__name__
                else:
                    error_msg = (
                        "Upstream stream ended"
                        if has_ever_yielded
                        else "Upstream stream closed without playable MPEG-TS data"
                    )

                if isinstance(attempt_error, _NON_RETRYABLE_ERRORS):
                    break

                if not has_ever_yielded:
                    if initial_retries_used < 1 and self._subscribers:
                        initial_retries_used += 1
                        continue
                    break

                if (
                    attempt_yielded
                    and attempt_started_at is not None
                    and (loop.time() - attempt_started_at) >= self._midstream_healthy_reset_seconds
                ):
                    midstream_retries_used = 0

                if not self._subscribers and not self._awaiting_reconnecting_viewers:
                    return

                if midstream_retries_used >= self._midstream_retry_attempts:
                    break

                if attempt_yielded:
                    stale_subscribers.update(self._subscribers)

                delay = min(
                    self._midstream_retry_delay_seconds * (2**midstream_retries_used),
                    _MAX_MIDSTREAM_RETRY_DELAY_SECONDS,
                )
                midstream_retries_used += 1
                if delay > 0:
                    with suppress(TimeoutError):
                        await asyncio.wait_for(run_abort.wait(), timeout=delay)

                if (
                    self._closed
                    or run_abort.is_set()
                    or (not self._subscribers and not self._awaiting_reconnecting_viewers)
                ):
                    return

            self._clear_active_reader(current_task)

            remaining_subscribers = list(self._subscribers)
            if error_msg is not None and not self._closed and not run_abort.is_set():
                await self._notify_stream_error(error_msg)
            if self._disconnect_subscribers(remaining_subscribers, drain=self._closed):
                await self._notify_viewer_count()
        finally:
            self._clear_active_reader(current_task)
