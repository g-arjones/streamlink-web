"""Shared ffmpeg binary resolution, stream feeding, and subprocess cleanup helpers."""

import contextlib
import logging
import shutil
import subprocess
import threading
from collections import deque
from pathlib import Path

from streamlink_web.pipelines._ts_alignment import MpegTsAligner
from streamlink_web.streamlink_client import OpenedStream

logger = logging.getLogger(__name__)


def resolve_ffmpeg_binary(ffmpeg_path: str | None = None) -> str | None:
    """Resolve an explicit ffmpeg binary path or locate ``ffmpeg`` on ``PATH``."""
    if ffmpeg_path is not None and ffmpeg_path.strip():
        cleaned = ffmpeg_path.strip()
        candidate = Path(cleaned)
        if candidate.is_file():
            return str(candidate)
        return shutil.which(cleaned)
    return shutil.which("ffmpeg")


def feed_opened_to_stdin(
    opened: OpenedStream,
    proc: subprocess.Popen[bytes],
    stop_event: threading.Event,
    *,
    chunk_size: int = 65536,
    label: str = "ffmpeg",
) -> None:
    """Align MPEG-TS packets from ``opened`` and write them into ``proc.stdin``."""
    aligner = MpegTsAligner()
    stdin = proc.stdin
    try:
        if stdin is None:
            return
        while not stop_event.is_set():
            if proc.poll() is not None:
                break
            raw = opened.read(chunk_size)
            if not raw:
                break
            aligned = aligner.feed(raw)
            if not aligned:
                continue
            if stop_event.is_set() or proc.poll() is not None:
                break
            stdin.write(aligned)
            stdin.flush()
    except (BrokenPipeError, OSError, ValueError):
        logger.debug("[%s] Stdin feeder stopped", label, exc_info=True)
    except Exception:
        if not stop_event.is_set():
            logger.warning("[%s] Unexpected error feeding stdin", label, exc_info=True)
    finally:
        if stdin is not None:
            try:
                stdin.close()
            except (BrokenPipeError, OSError, ValueError):
                logger.debug("[%s] Ignoring error closing stdin", label, exc_info=True)
        try:
            opened.close()
        except Exception:
            logger.debug("[%s] Ignoring error closing opened stream", label, exc_info=True)


def drain_stderr(
    proc: subprocess.Popen[bytes],
    *,
    label: str = "ffmpeg",
    max_lines: int = 20,
) -> list[str]:
    """Drain ``proc.stderr`` to EOF, log lines at DEBUG, and return the bounded tail."""
    stderr = proc.stderr
    if stderr is None:
        return []

    tail: deque[str] = deque(maxlen=max(0, max_lines))
    try:
        for raw_line in stderr:
            text = (
                raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                if isinstance(raw_line, bytes)
                else raw_line.rstrip("\r\n")
            )
            logger.debug("[%s] %s", label, text)
            tail.append(text)
    except (OSError, ValueError):
        logger.debug("[%s] Stderr reader stopped", label, exc_info=True)
    finally:
        with contextlib.suppress(OSError, ValueError):
            stderr.close()
    return list(tail)


def terminate_and_reap_process(
    proc: subprocess.Popen[bytes],
    *,
    terminate_timeout: float = 2.0,
    kill_timeout: float = 2.0,
) -> None:
    """Terminate ``proc`` gracefully, escalate to SIGKILL on timeout, and reap it."""
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=terminate_timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=kill_timeout)
    else:
        proc.wait()
