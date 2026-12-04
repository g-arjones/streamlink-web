"""MPEG-TS packet aligner and direct pass-through streaming pipeline."""

import asyncio
import logging
import threading
from collections.abc import AsyncIterator, Callable

from streamlink_web.models import PlayerMode
from streamlink_web.streamlink_client import OpenedStream

logger = logging.getLogger(__name__)


class _StreamError:
    """Internal queue sentinel carrying an upstream worker exception."""

    __slots__ = ("exc",)

    def __init__(self, exc: Exception) -> None:
        self.exc = exc


class MpegTsAligner:
    """Frame arbitrary byte chunks onto 188-byte MPEG-TS ``0x47`` packet boundaries."""

    PACKET_SIZE = 188
    SYNC_BYTE = 0x47

    def __init__(self) -> None:
        self._buf = bytearray()
        self._synced = False

    def reset(self) -> None:
        """Discard any buffered bytes and return to the unsynced search state."""
        self._buf.clear()
        self._synced = False

    def _find_sync_index(self) -> int | None:
        """Find the first index where ``0x47`` repeats at stride 188."""
        limit = len(self._buf) - self.PACKET_SIZE
        if limit <= 0:
            return None
        buf = self._buf
        idx = 0
        while idx < limit:
            pos = buf.find(self.SYNC_BYTE, idx, limit)
            if pos == -1:
                return None
            if buf[pos + self.PACKET_SIZE] == self.SYNC_BYTE:
                return pos
            idx = pos + 1
        return None

    def _trim_unsynced_tail(self) -> None:
        """Bound unsynced buffer size while retaining any candidate tail sync byte."""
        if len(self._buf) > self.PACKET_SIZE:
            del self._buf[: -self.PACKET_SIZE]
        first_sync = self._buf.find(self.SYNC_BYTE)
        if first_sync == -1:
            self._buf.clear()
        elif first_sync > 0:
            del self._buf[:first_sync]

    def feed(self, data: bytes) -> bytes:
        """Append ``data`` and return complete aligned 188-byte packet multiples."""
        if data:
            self._buf.extend(data)
        if not self._buf:
            return b""

        out = bytearray()
        while self._buf:
            if not self._synced:
                sync_idx = self._find_sync_index()
                if sync_idx is None:
                    self._trim_unsynced_tail()
                    break
                if sync_idx > 0:
                    del self._buf[:sync_idx]
                self._synced = True

            if self._buf[0] != self.SYNC_BYTE:
                self._synced = False
                continue

            if len(self._buf) < self.PACKET_SIZE:
                break

            consumed = 0
            while (
                consumed + self.PACKET_SIZE <= len(self._buf)
                and self._buf[consumed] == self.SYNC_BYTE
            ):
                consumed += self.PACKET_SIZE

            if consumed > 0:
                out.extend(self._buf[:consumed])
                del self._buf[:consumed]

            if self._buf and self._buf[0] != self.SYNC_BYTE:
                self._synced = False
            else:
                break

        return bytes(out)


class DirectMpegTsPipeline:
    """Pass-through Streamlink pipeline emitting aligned 188-byte MPEG-TS packets."""

    name: str = "direct_ts"
    content_type: str = "video/mp2t"
    player_mode: PlayerMode = "mpegts"

    def __init__(self, chunk_size: int = 65536, max_queued_chunks: int = 32) -> None:
        if chunk_size <= 0:
            raise ValueError("chunk_size must be positive")
        if max_queued_chunks <= 0:
            raise ValueError("max_queued_chunks must be positive")
        self._chunk_size = chunk_size
        self._max_queued_chunks = max_queued_chunks

    async def stream_chunks(
        self,
        open_fn: Callable[[], OpenedStream],
        stop_event: threading.Event,
    ) -> AsyncIterator[bytes]:
        """Open ``open_fn`` in a daemon thread and yield aligned MPEG-TS chunks.

        Sets ``stop_event`` and closes the ``OpenedStream`` in ``finally`` so any blocked
        ``read()`` unblocks immediately on cancellation or exit. Callers that perform retries
        should pass a fresh ``threading.Event`` per attempt.
        """
        if stop_event.is_set():
            return

        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[bytes | _StreamError | None] = asyncio.Queue()
        cond = threading.Condition()
        in_flight = 0

        opened_lock = threading.Lock()
        opened: OpenedStream | None = None
        close_called = False
        close_done = threading.Event()

        def close_opened(*, wait: bool = False) -> None:
            nonlocal close_called
            with opened_lock:
                if opened is None:
                    return
                if close_called:
                    target = None
                else:
                    close_called = True
                    target = opened
            if target is None:
                if wait:
                    close_done.wait()
                return
            try:
                target.close()
            except Exception:
                logger.debug("Ignoring error while closing stream descriptor", exc_info=True)
            finally:
                close_done.set()

        def enqueue_item(item: bytes | _StreamError | None) -> bool:
            try:
                loop.call_soon_threadsafe(queue.put_nowait, item)
                return True
            except RuntimeError:
                return False

        def reader_worker() -> None:
            nonlocal opened, in_flight
            aligner = MpegTsAligner()
            sent_terminal = False
            try:
                if stop_event.is_set():
                    return

                stream = open_fn()
                with opened_lock:
                    opened = stream
                    should_abort = stop_event.is_set()
                if should_abort:
                    return

                while not stop_event.is_set():
                    raw = stream.read(self._chunk_size)
                    if not raw:
                        break
                    aligned = aligner.feed(raw)
                    if not aligned:
                        continue

                    with cond:
                        while in_flight >= self._max_queued_chunks and not stop_event.is_set():
                            cond.wait(timeout=0.05)
                        if stop_event.is_set():
                            break
                        in_flight += 1

                    if not enqueue_item(aligned):
                        with cond:
                            in_flight -= 1
                            cond.notify_all()
                        break
            except Exception as exc:
                if not stop_event.is_set():
                    sent_terminal = True
                    enqueue_item(_StreamError(exc))
            finally:
                close_opened()
                if not sent_terminal:
                    enqueue_item(None)

        thread = threading.Thread(
            target=reader_worker,
            name=f"stream-reader-{self.name}",
            daemon=True,
        )
        thread.start()

        try:
            while not stop_event.is_set():
                item = await queue.get()
                if item is None:
                    break
                if isinstance(item, _StreamError):
                    raise item.exc

                with cond:
                    in_flight -= 1
                    cond.notify_all()

                if stop_event.is_set():
                    break
                yield item
        finally:
            stop_event.set()
            with cond:
                cond.notify_all()
            with opened_lock:
                needs_wait = opened is not None and not close_done.is_set()
            if needs_wait:
                close_task = asyncio.create_task(asyncio.to_thread(close_opened, wait=True))
                await asyncio.shield(close_task)
