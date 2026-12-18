"""On-demand local HLS remux manager with #EXT-X-START injection and idle reaping."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

from streamlink_web.config import DEFAULT_HLS_LIVE_SYNC_SECONDS
from streamlink_web.pipelines._ffmpeg import (
    drain_stderr,
    feed_opened_to_stdin,
    resolve_ffmpeg_binary,
    terminate_and_reap_process,
)
from streamlink_web.streamlink_client import OpenedStream

logger = logging.getLogger(__name__)

_SEG_RE = re.compile(r"^(?:init\.mp4|seg_\d+\.m4s)\Z")
_TARGET_DUR_RE = re.compile(r"#EXT-X-TARGETDURATION:(\d+)")
_SAFE_PREFIX_RE = re.compile(r"[^A-Za-z0-9_-]+")
_STARTUP_POLL_INTERVAL_SECONDS = 0.1


class HlsRemuxUnavailableError(RuntimeError):
    """Raised when ``ffmpeg`` is unavailable and local HLS remuxing cannot start."""


class HlsStartupError(RuntimeError):
    """Raised when ``ffmpeg`` exits before the HLS playlist becomes ready."""


class _NonAacAudio(HlsStartupError):
    """FFmpeg rejected the ADTS filter for the selected audio codec."""


class HlsStartupTimeoutError(TimeoutError):
    """Raised when waiting for initial HLS segments exceeds the startup timeout."""


class ViewerSessionLike(Protocol):
    """Structural interface satisfied by ``streamlink_web.manager.ViewerSession``."""

    opened: OpenedStream
    stop_event: threading.Event

    async def aclose(self) -> None:
        """Stop streaming and close the underlying upstream descriptor."""
        ...


def inject_ext_x_start(playlist_text: str, live_sync_seconds: float | None = None) -> str:
    """Insert the configured live offset or derive it from the target duration."""
    if "#EXT-X-START:" in playlist_text:
        return playlist_text

    match = _TARGET_DUR_RE.search(playlist_text)
    target_duration = int(match.group(1)) if match else 2
    offset = live_sync_seconds or max(4.0, target_duration * 1.5)
    start_tag = f"#EXT-X-START:TIME-OFFSET=-{offset},PRECISE=NO"

    lines = playlist_text.splitlines(keepends=True)
    for idx, line in enumerate(lines):
        if line.strip() == "#EXTM3U":
            newline = "\r\n" if line.endswith("\r\n") else "\n"
            if not line.endswith(("\n", "\r")):
                lines[idx] = line + newline
            lines.insert(idx + 1, f"{start_tag}{newline}")
            return "".join(lines)

    return f"{start_tag}\n{playlist_text}"


def _normalize_client_id(client_id: str | None) -> str | None:
    if client_id is None:
        return None
    cleaned = client_id.strip()
    return cleaned or None


def _read_ready_playlist(playlist_path: Path) -> str | None:
    try:
        text = playlist_path.read_text(encoding="utf-8")
    except (FileNotFoundError, OSError):
        return None
    if text.count("#EXTINF:") >= 2:
        return text
    return None


@dataclass(slots=True, eq=False)
class HlsSession:
    """Active on-demand local HLS remuxing session for a ``(stream_id, quality)`` pair."""

    session_id: str
    stream_id: str
    effective_quality: str
    temp_dir: Path
    playlist_path: Path
    viewer: ViewerSessionLike
    proc: subprocess.Popen[bytes]
    stop_event: threading.Event
    feeder_thread: threading.Thread
    stderr_thread: threading.Thread
    stderr_tail: list[str] = field(default_factory=list)
    active_clients: dict[str, float] = field(default_factory=dict)
    has_untracked_client_at: float | None = None
    last_access: float = field(default_factory=time.monotonic)
    ready_event: asyncio.Event = field(default_factory=asyncio.Event)
    startup_task: asyncio.Task[None] | None = None
    startup_waiters: int = 0
    is_ready: bool = False
    startup_error: HlsStartupError | HlsStartupTimeoutError | None = None
    closed: bool = False
    close_task: asyncio.Task[None] | None = None

    @property
    def key(self) -> tuple[str, str]:
        """Return the ``(stream_id, effective_quality)`` lookup key."""
        return (self.stream_id, self.effective_quality)

    def touch_client(self, client_id: str | None, now: float) -> None:
        """Record playlist access for ``client_id`` or an anonymous client."""
        self.last_access = now
        if client_id is not None:
            self.active_clients[client_id] = now
        else:
            self.has_untracked_client_at = now

    def prune_stale_clients(self, now: float, idle_timeout_seconds: float) -> None:
        """Evict tracked and anonymous client markers older than ``idle_timeout_seconds``."""
        stale = [
            cid
            for cid, seen_at in self.active_clients.items()
            if (now - seen_at) > idle_timeout_seconds
        ]
        for cid in stale:
            self.active_clients.pop(cid, None)
        if (
            self.has_untracked_client_at is not None
            and (now - self.has_untracked_client_at) > idle_timeout_seconds
        ):
            self.has_untracked_client_at = None


class HlsRemuxManager:
    """Manages shared on-demand ``ffmpeg -c copy -f hls`` sessions across clients."""

    def __init__(
        self,
        open_viewer: Callable[[str, str | None], Awaitable[ViewerSessionLike]],
        *,
        ffmpeg_path: str | None = None,
        live_sync_seconds: float = DEFAULT_HLS_LIVE_SYNC_SECONDS,
        idle_timeout_seconds: float = 25.0,
        startup_timeout_seconds: float = 20.0,
        reaper_interval_seconds: float = 5.0,
    ) -> None:
        if idle_timeout_seconds <= 0:
            raise ValueError("idle_timeout_seconds must be positive")
        if startup_timeout_seconds <= 0:
            raise ValueError("startup_timeout_seconds must be positive")
        if reaper_interval_seconds <= 0:
            raise ValueError("reaper_interval_seconds must be positive")

        self._open_viewer = open_viewer
        self._ffmpeg_path = ffmpeg_path
        self._live_sync_seconds = live_sync_seconds
        self._idle_timeout_seconds = idle_timeout_seconds
        self._startup_timeout_seconds = startup_timeout_seconds
        self._reaper_interval_seconds = reaper_interval_seconds

        self._sessions: dict[tuple[str, str], HlsSession] = {}
        self._sessions_by_id: dict[str, HlsSession] = {}
        self._key_locks: dict[tuple[str, str], asyncio.Lock] = {}
        self._pending_callers: dict[tuple[str, str], int] = {}
        self._stream_epochs: dict[str, int] = {}
        self._closing_tasks: set[asyncio.Task[None]] = set()
        self._reaper_task: asyncio.Task[None] | None = None
        self._shutting_down = False

    async def startup(self) -> None:
        """Start the background idle/dead HLS session reaper loop."""
        self._shutting_down = False
        if self._reaper_task is None or self._reaper_task.done():
            self._reaper_task = asyncio.create_task(self._reaper_loop(), name="hls-reaper")

    async def shutdown(self) -> None:
        """Stop the reaper loop and tear down all active HLS sessions and temp directories."""
        self._shutting_down = True
        reaper = self._reaper_task
        self._reaper_task = None
        if reaper is not None and not reaper.done():
            reaper.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await reaper

        sessions = list(self._sessions_by_id.values())
        for session in sessions:
            self._detach_session(session)
            if session.startup_task is not None and not session.startup_task.done():
                session.startup_task.cancel()

        if sessions:
            results = await asyncio.gather(
                *(self._close_session(session) for session in sessions),
                return_exceptions=True,
            )
            for result in results:
                if isinstance(result, BaseException) and not isinstance(
                    result, asyncio.CancelledError
                ):
                    logger.warning("Error closing HLS session during shutdown: %s", result)

        while self._closing_tasks:
            pending = list(self._closing_tasks)
            await asyncio.gather(*pending, return_exceptions=True)

        self._key_locks.clear()

    async def get_playlist(
        self,
        stream_id: str,
        effective_quality: str,
        *,
        client_id: str | None = None,
        is_disconnected: Callable[[], Awaitable[bool]] | None = None,
    ) -> str | None:
        """Return ``#EXT-X-START``-annotated playlist text, or ``None`` if caller disconnected."""
        if self._shutting_down:
            raise RuntimeError("HlsRemuxManager is shutting down")
        if is_disconnected is not None and await is_disconnected():
            return None

        cleaned_client = _normalize_client_id(client_id)
        key = (stream_id, effective_quality)

        # The HLS muxer needs an explicit ADTS filter on AAC. Streamlink
        # does not supply the codec, so only retry for a confirmed mismatch.
        convert_aac = True
        for attempt in range(2):
            try:
                result = await self._get_playlist_once(
                    stream_id=stream_id,
                    effective_quality=effective_quality,
                    key=key,
                    client_id=cleaned_client,
                    is_disconnected=is_disconnected,
                    convert_aac=convert_aac,
                )
            except _NonAacAudio:
                if attempt > 0:
                    raise
                if is_disconnected is not None and await is_disconnected():
                    return None
                convert_aac = False
                continue
            if result is not _RETRY_CLOSED_SESSION:
                return result

        raise HlsStartupError(f"HLS session for '{stream_id}' closed repeatedly during startup")

    async def _get_playlist_once(
        self,
        *,
        stream_id: str,
        effective_quality: str,
        key: tuple[str, str],
        convert_aac: bool,
        client_id: str | None,
        is_disconnected: Callable[[], Awaitable[bool]] | None,
    ) -> str | None | object:
        self._pending_callers[key] = self._pending_callers.get(key, 0) + 1
        pending_registered = True
        session: HlsSession | None = None
        waiter_registered = False

        try:
            key_lock = self._key_locks.setdefault(key, asyncio.Lock())
            async with key_lock:
                if self._shutting_down:
                    raise RuntimeError("HlsRemuxManager is shutting down")

                existing = self._sessions.get(key)
                if existing is not None and (
                    existing.closed
                    or existing.startup_error is not None
                    or (existing.is_ready and existing.proc.poll() not in (None, 0))
                ):
                    self._detach_session(existing)
                    await self._close_session(existing)
                    existing = None

                if existing is None:
                    ffmpeg_binary = resolve_ffmpeg_binary(self._ffmpeg_path)
                    if ffmpeg_binary is None:
                        raise HlsRemuxUnavailableError(
                            "ffmpeg binary not found; local HLS remuxing is unavailable"
                        )

                    epoch = self._stream_epochs.get(stream_id, 0)
                    viewer = await self._open_viewer(stream_id, effective_quality)
                    if self._shutting_down or self._stream_epochs.get(stream_id, 0) != epoch:
                        await self._safe_close_viewer(viewer)
                        raise RuntimeError(
                            f"HLS stream '{stream_id}' was invalidated while opening"
                        )

                    try:
                        session = self._create_session(
                            stream_id=stream_id,
                            effective_quality=effective_quality,
                            ffmpeg_binary=ffmpeg_binary,
                            viewer=viewer,
                            convert_aac=convert_aac,
                        )
                    except BaseException:
                        await self._safe_close_viewer(viewer)
                        raise

                    self._sessions[key] = session
                    self._sessions_by_id[session.session_id] = session
                else:
                    session = existing

                session.startup_waiters += 1
                waiter_registered = True
                self._decrement_pending(key)
                pending_registered = False

            while (
                not session.ready_event.is_set()
                and not session.closed
                and not self._shutting_down
            ):
                if is_disconnected is not None and await is_disconnected():
                    session.startup_waiters -= 1
                    waiter_registered = False
                    await self._close_if_abandoned(session, key)
                    return None
                try:
                    await asyncio.wait_for(
                        session.ready_event.wait(),
                        timeout=_STARTUP_POLL_INTERVAL_SECONDS,
                    )
                except TimeoutError:
                    continue

            if self._shutting_down:
                raise RuntimeError("HlsRemuxManager is shutting down")

            if session.startup_error is not None:
                if session.close_task is not None and not session.close_task.done():
                    await asyncio.shield(session.close_task)
                raise type(session.startup_error)(str(session.startup_error))

            if session.closed:
                return _RETRY_CLOSED_SESSION

            if is_disconnected is not None and await is_disconnected():
                session.startup_waiters -= 1
                waiter_registered = False
                await self._close_if_abandoned(session, key)
                return None

            playlist_text = _read_ready_playlist(session.playlist_path)
            if playlist_text is None:
                if session.closed:
                    return _RETRY_CLOSED_SESSION
                raise HlsStartupError(
                    f"HLS playlist missing or incomplete for '{stream_id}'"
                )

            session.touch_client(client_id, time.monotonic())
            # FFmpeg applies hls_base_url to media fragments only. The init
            # file must resolve in the same per-session directory.
            playlist_text = playlist_text.replace(
                '#EXT-X-MAP:URI="init.mp4"',
                f'#EXT-X-MAP:URI="hls/{session.session_id}/init.mp4"',
            )
            return inject_ext_x_start(playlist_text, self._live_sync_seconds)
        except BaseException as exc:
            if waiter_registered and session is not None:
                session.startup_waiters -= 1
                waiter_registered = False
                if isinstance(exc, asyncio.CancelledError):
                    await asyncio.shield(self._close_if_abandoned(session, key))
            raise
        finally:
            if pending_registered:
                self._decrement_pending(key)
            if waiter_registered and session is not None:
                session.startup_waiters -= 1

    def get_segment_path(self, stream_id: str, session_id: str, filename: str) -> Path | None:
        """Validate ``filename`` and ``session_id`` and return the active fMP4 resource."""
        if not _SEG_RE.match(filename):
            return None

        session = self._sessions_by_id.get(session_id)
        if session is None or session.closed or session.stream_id != stream_id:
            return None

        segment_path = session.temp_dir / filename
        if segment_path.parent != session.temp_dir or not segment_path.is_file():
            return None

        session.last_access = time.monotonic()
        return segment_path

    async def release_client(
        self,
        stream_id: str,
        effective_quality: str,
        *,
        client_id: str | None = None,
    ) -> None:
        """Release ``client_id`` and close the session immediately if no active viewers remain."""
        key = (stream_id, effective_quality)
        key_lock = self._key_locks.setdefault(key, asyncio.Lock())
        cleaned_client = _normalize_client_id(client_id)

        async with key_lock:
            session = self._sessions.get(key)
            if session is None or session.closed:
                return

            now = time.monotonic()
            if cleaned_client is not None:
                session.active_clients.pop(cleaned_client, None)
            else:
                session.has_untracked_client_at = None

            session.prune_stale_clients(now, self._idle_timeout_seconds)

            if (
                not session.active_clients
                and session.has_untracked_client_at is None
                and session.startup_waiters == 0
                and self._pending_callers.get(key, 0) == 0
            ):
                self._detach_session(session)
                await self._close_session(session)

    async def close_stream(self, stream_id: str) -> None:
        """Immediately close all active HLS sessions belonging to ``stream_id``."""
        self._stream_epochs[stream_id] = self._stream_epochs.get(stream_id, 0) + 1
        targets = [
            session
            for session in list(self._sessions_by_id.values())
            if session.stream_id == stream_id
        ]
        for session in targets:
            self._detach_session(session)
            if session.startup_task is not None and not session.startup_task.done():
                session.startup_task.cancel()

        if targets:
            await asyncio.gather(
                *(self._close_session(session) for session in targets),
                return_exceptions=True,
            )

        self._prune_unused_locks(stream_id=stream_id)

    def _create_session(
        self,
        *,
        stream_id: str,
        effective_quality: str,
        ffmpeg_binary: str,
        viewer: ViewerSessionLike,
        convert_aac: bool,
    ) -> HlsSession:
        session_id = uuid.uuid4().hex[:12]
        safe_prefix = _SAFE_PREFIX_RE.sub("", stream_id)[:16] or "stream"
        temp_dir = Path(tempfile.mkdtemp(prefix=f"slw_hls_{safe_prefix}_"))
        playlist_path = temp_dir / "index.m3u8"
        label = f"hls-{stream_id}-{session_id}"
        stderr_tail: list[str] = []
        proc: subprocess.Popen[bytes] | None = None

        try:
            cmd = self._build_command(
                ffmpeg_binary=ffmpeg_binary,
                session_id=session_id,
                temp_dir=temp_dir,
                convert_aac=convert_aac,
            )
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )

            feeder_thread = threading.Thread(
                target=feed_opened_to_stdin,
                args=(viewer.opened, proc, viewer.stop_event),
                kwargs={"label": label},
                name=f"ffmpeg-hls-stdin-{session_id}",
                daemon=True,
            )
            stderr_thread = threading.Thread(
                target=self._run_stderr_drain,
                args=(proc, stderr_tail, label),
                name=f"ffmpeg-hls-stderr-{session_id}",
                daemon=True,
            )
            feeder_thread.start()
            stderr_thread.start()
        except BaseException as exc:
            if proc is not None:
                with contextlib.suppress(Exception):
                    terminate_and_reap_process(proc)
            shutil.rmtree(temp_dir, ignore_errors=True)
            if isinstance(exc, OSError):
                raise HlsStartupError(f"Failed to start ffmpeg HLS remux: {exc}") from exc
            raise

        session = HlsSession(
            session_id=session_id,
            stream_id=stream_id,
            effective_quality=effective_quality,
            temp_dir=temp_dir,
            playlist_path=playlist_path,
            viewer=viewer,
            proc=proc,
            stop_event=viewer.stop_event,
            feeder_thread=feeder_thread,
            stderr_thread=stderr_thread,
            stderr_tail=stderr_tail,
        )
        session.startup_task = asyncio.create_task(
            self._run_startup_monitor(session),
            name=f"hls-startup-{session_id}",
        )
        return session

    @staticmethod
    def _run_stderr_drain(
        proc: subprocess.Popen[bytes],
        stderr_tail: list[str],
        label: str,
    ) -> None:
        stderr_tail[:] = drain_stderr(proc, label=label)

    @staticmethod
    def _build_command(
        *,
        ffmpeg_binary: str,
        session_id: str,
        temp_dir: Path,
        convert_aac: bool,
    ) -> list[str]:
        return [
            ffmpeg_binary,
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
            *(["-bsf:a", "aac_adtstoasc"] if convert_aac else []),
            "-f",
            "hls",
            "-hls_segment_type",
            "fmp4",
            "-hls_time",
            "2",
            # Keep about one minute of history for deliberate pauses.
            "-hls_list_size",
            "30",
            "-hls_delete_threshold",
            "2",
            "-hls_flags",
            "delete_segments+independent_segments+temp_file",
            "-hls_base_url",
            f"hls/{session_id}/",
            "-hls_segment_filename",
            str(temp_dir / "seg_%05d.m4s"),
            str(temp_dir / "index.m3u8"),
        ]

    async def _run_startup_monitor(self, session: HlsSession) -> None:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + self._startup_timeout_seconds
        try:
            while not session.closed and not self._shutting_down:
                if _read_ready_playlist(session.playlist_path) is not None:
                    session.is_ready = True
                    return

                returncode = session.proc.poll()
                if returncode is not None:
                    await asyncio.to_thread(session.stderr_thread.join, 0.5)
                    if any(
                        "is not supported by the bitstream filter 'aac_adtstoasc'" in line
                        for line in session.stderr_tail
                    ):
                        raise _NonAacAudio("Cannot apply the ADTS filter to non-AAC audio")
                    tail = (
                        " | ".join(session.stderr_tail[-5:])
                        if session.stderr_tail
                        else "no stderr output"
                    )
                    raise HlsStartupError(
                        f"ffmpeg HLS remux exited with code {returncode} "
                        f"before playlist readiness: {tail}"
                    )

                remaining = deadline - loop.time()
                if remaining <= 0:
                    raise HlsStartupTimeoutError(
                        f"Timed out waiting for HLS playlist readiness for '{session.stream_id}' "
                        f"after {self._startup_timeout_seconds}s"
                    )

                await asyncio.sleep(min(_STARTUP_POLL_INTERVAL_SECONDS, remaining))
        except (HlsStartupError, HlsStartupTimeoutError) as exc:
            session.startup_error = exc
            session.startup_task = None
            self._detach_session(session)
            await self._close_session(session)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            session.startup_error = HlsStartupError(f"HLS startup failed unexpectedly: {exc}")
            session.startup_task = None
            self._detach_session(session)
            await self._close_session(session)
        finally:
            session.ready_event.set()

    async def _reaper_loop(self) -> None:
        while not self._shutting_down:
            await asyncio.sleep(self._reaper_interval_seconds)
            if self._shutting_down:
                break
            try:
                await self._reap_expired_sessions()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning("Unexpected error in HLS session reaper", exc_info=True)

    async def _reap_expired_sessions(self) -> None:
        now = time.monotonic()
        expired: list[HlsSession] = []
        for session in list(self._sessions_by_id.values()):
            if session.closed or not session.is_ready or session.startup_waiters > 0:
                continue
            idle_expired = (now - session.last_access) > self._idle_timeout_seconds
            process_exited = session.proc.poll() is not None
            if idle_expired or process_exited:
                self._detach_session(session)
                expired.append(session)

        if expired:
            await asyncio.gather(
                *(self._close_session(session) for session in expired),
                return_exceptions=True,
            )
        self._prune_unused_locks()

    async def _close_if_abandoned(self, session: HlsSession, key: tuple[str, str]) -> None:
        if (
            not session.closed
            and session.startup_waiters == 0
            and self._pending_callers.get(key, 0) == 0
            and not session.active_clients
            and session.has_untracked_client_at is None
        ):
            self._detach_session(session)
            if session.startup_task is not None and not session.startup_task.done():
                session.startup_task.cancel()
            await self._close_session(session)

    def _detach_session(self, session: HlsSession) -> None:
        if self._sessions.get(session.key) is session:
            self._sessions.pop(session.key, None)
        if self._sessions_by_id.get(session.session_id) is session:
            self._sessions_by_id.pop(session.session_id, None)

    def _decrement_pending(self, key: tuple[str, str]) -> None:
        remaining = self._pending_callers.get(key, 0) - 1
        if remaining <= 0:
            self._pending_callers.pop(key, None)
        else:
            self._pending_callers[key] = remaining

    def _prune_unused_locks(self, *, stream_id: str | None = None) -> None:
        for key, lock in list(self._key_locks.items()):
            if stream_id is not None and key[0] != stream_id:
                continue
            if (
                not lock.locked()
                and key not in self._sessions
                and self._pending_callers.get(key, 0) == 0
            ):
                self._key_locks.pop(key, None)

    def _ensure_close_task(self, session: HlsSession) -> asyncio.Task[None]:
        if session.close_task is None:
            session.closed = True
            self._detach_session(session)
            task = asyncio.create_task(
                self._close_session_impl(session),
                name=f"hls-close-{session.session_id}",
            )
            session.close_task = task
            self._closing_tasks.add(task)
            task.add_done_callback(self._closing_tasks.discard)
        return session.close_task

    async def _close_session(self, session: HlsSession) -> None:
        task = self._ensure_close_task(session)
        await asyncio.shield(task)

    async def _close_session_impl(self, session: HlsSession) -> None:
        session.closed = True
        session.ready_event.set()
        session.stop_event.set()
        if session.startup_task is not None and not session.startup_task.done():
            current = asyncio.current_task()
            if session.startup_task is not current:
                session.startup_task.cancel()

        def _cleanup_subprocess_and_files() -> None:
            try:
                terminate_and_reap_process(session.proc)
            except Exception:
                logger.debug("Ignoring error terminating ffmpeg HLS process", exc_info=True)
            for thread in (session.feeder_thread, session.stderr_thread):
                thread.join(timeout=2.0)
            for pipe in (session.proc.stdin, session.proc.stderr):
                if pipe is not None and not pipe.closed:
                    with contextlib.suppress(OSError, ValueError):
                        pipe.close()
            shutil.rmtree(session.temp_dir, ignore_errors=True)

        results = await asyncio.gather(
            self._safe_close_viewer(session.viewer),
            asyncio.to_thread(_cleanup_subprocess_and_files),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, BaseException) and not isinstance(result, asyncio.CancelledError):
                logger.warning(
                    "Error closing HLS session %s (%s): %s",
                    session.session_id,
                    session.stream_id,
                    result,
                )

    @staticmethod
    async def _safe_close_viewer(viewer: ViewerSessionLike) -> None:
        try:
            await viewer.aclose()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.debug("Ignoring error while closing HLS viewer session", exc_info=True)


_RETRY_CLOSED_SESSION = object()
