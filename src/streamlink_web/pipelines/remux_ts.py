"""FFmpeg zero-transcoding MPEG-TS remux streaming pipeline."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import subprocess
import threading
from collections.abc import AsyncIterator

from streamlink_web.models import PlayerMode
from streamlink_web.pipelines._ffmpeg import (
    drain_stderr,
    feed_opened_to_stdin,
    terminate_and_reap_process,
)
from streamlink_web.pipelines.direct_ts import MpegTsAligner
from streamlink_web.streamlink_client import OpenedStream

logger = logging.getLogger(__name__)


class _StreamError:
    """Internal queue sentinel carrying an upstream worker exception."""

    __slots__ = ("exc",)

    def __init__(self, exc: Exception) -> None:
        self.exc = exc


class FfmpegTsRemuxPipeline:
    """Remux Streamlink MPEG-TS output through ``ffmpeg -c copy`` for browser compatibility."""

    name: str = "direct_ts"
    content_type: str = "video/mp2t"
    player_mode: PlayerMode = "mpegts"

    def __init__(
        self,
        ffmpeg_path: str,
        *,
        chunk_size: int = 65536,
        read_chunk_size: int = 32768,
        max_queued_chunks: int = 32,
    ) -> None:
        if not ffmpeg_path or not ffmpeg_path.strip():
            raise ValueError("ffmpeg_path must not be empty")
        if chunk_size <= 0:
            raise ValueError("chunk_size must be positive")
        if read_chunk_size <= 0:
            raise ValueError("read_chunk_size must be positive")
        if max_queued_chunks <= 0:
            raise ValueError("max_queued_chunks must be positive")
        self._ffmpeg_path = ffmpeg_path.strip()
        self._chunk_size = chunk_size
        self._read_chunk_size = read_chunk_size
        self._max_queued_chunks = max_queued_chunks

    def _build_command(self) -> list[str]:
        """Build the ffmpeg command line for zero-transcoding MPEG-TS remuxing."""
        return [
            self._ffmpeg_path,
            "-hide_banner",
            "-loglevel",
            "warning",
            "-fflags",
            "+discardcorrupt",
            "-analyzeduration",
            "4000000",
            "-probesize",
            "4000000",
            "-f",
            "mpegts",
            "-i",
            "pipe:0",
            "-map",
            "0:v:0?",
            "-map",
            "0:a:0?",
            "-c",
            "copy",
            "-muxdelay",
            "0",
            "-muxpreload",
            "0",
            "-f",
            "mpegts",
            "pipe:1",
        ]

    async def stream_chunks(
        self,
        opened: OpenedStream,
        stop_event: threading.Event,
    ) -> AsyncIterator[bytes]:
        """Remux ``opened`` via an ``ffmpeg`` subprocess and yield aligned MPEG-TS chunks.

        Sets ``stop_event``, closes ``opened``, and terminates/reaps the ``ffmpeg``
        process off the event loop inside ``asyncio.shield`` on exit or cancellation.
        """
        opened_lock = threading.Lock()
        close_called = False
        close_done = threading.Event()

        def close_opened(*, wait: bool = False) -> None:
            nonlocal close_called
            with opened_lock:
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

        if stop_event.is_set():
            await asyncio.shield(asyncio.create_task(asyncio.to_thread(close_opened)))
            return

        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[bytes | _StreamError | None] = asyncio.Queue()
        cond = threading.Condition()
        in_flight = 0
        proc: subprocess.Popen[bytes] | None = None
        stderr_tail: list[str] = []
        started_threads: list[threading.Thread] = []

        def enqueue_item(item: bytes | _StreamError | None) -> bool:
            try:
                loop.call_soon_threadsafe(queue.put_nowait, item)
                return True
            except RuntimeError:
                return False

        def feeder_worker(process: subprocess.Popen[bytes]) -> None:
            try:
                feed_opened_to_stdin(
                    opened,
                    process,
                    stop_event,
                    chunk_size=self._chunk_size,
                    label=self.name,
                )
            finally:
                close_opened()

        def stderr_worker(process: subprocess.Popen[bytes]) -> None:
            stderr_tail[:] = drain_stderr(process, label=self.name)

        def stdout_worker(
            process: subprocess.Popen[bytes],
            stderr_thread: threading.Thread,
        ) -> None:
            nonlocal in_flight
            aligner = MpegTsAligner()
            sent_terminal = False
            stdout = process.stdout
            try:
                if stdout is None:
                    return
                read_fn = getattr(stdout, "read1", stdout.read)
                while not stop_event.is_set():
                    raw = read_fn(self._read_chunk_size)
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
                if stdout is not None:
                    with contextlib.suppress(OSError, ValueError):
                        stdout.close()
                if not sent_terminal and not stop_event.is_set():
                    stderr_thread.join(timeout=2.0)
                    returncode = process.poll()
                    if returncode is None:
                        try:
                            returncode = process.wait(timeout=2.0)
                        except subprocess.TimeoutExpired:
                            returncode = None
                    if returncode is not None and returncode != 0:
                        tail = " | ".join(stderr_tail[-5:]) if stderr_tail else "no stderr output"
                        sent_terminal = True
                        enqueue_item(
                            _StreamError(
                                RuntimeError(
                                    f"ffmpeg remux exited with code {returncode}: {tail}"
                                )
                            )
                        )
                if not sent_terminal:
                    enqueue_item(None)

        def cleanup() -> None:
            close_opened(wait=True)
            if proc is not None:
                terminate_and_reap_process(proc)
            for thread in started_threads:
                thread.join(timeout=2.0)
            if proc is not None:
                for pipe in (proc.stdin, proc.stdout, proc.stderr):
                    if pipe is not None and not pipe.closed:
                        with contextlib.suppress(OSError, ValueError):
                            pipe.close()

        try:
            proc = subprocess.Popen(
                self._build_command(),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            feeder_thread = threading.Thread(
                target=feeder_worker,
                args=(proc,),
                name=f"ffmpeg-stdin-{self.name}",
                daemon=True,
            )
            stderr_thread = threading.Thread(
                target=stderr_worker,
                args=(proc,),
                name=f"ffmpeg-stderr-{self.name}",
                daemon=True,
            )
            stdout_thread = threading.Thread(
                target=stdout_worker,
                args=(proc, stderr_thread),
                name=f"ffmpeg-stdout-{self.name}",
                daemon=True,
            )

            for thread in (feeder_thread, stderr_thread, stdout_thread):
                thread.start()
                started_threads.append(thread)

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
            cleanup_task = asyncio.create_task(asyncio.to_thread(cleanup))
            await asyncio.shield(cleanup_task)
