"""Runnable FastAPI server for Playwright E2E tests using a real ffmpeg MPEG-TS source."""

from __future__ import annotations

import argparse
import atexit
import shutil
import subprocess
import threading
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path
from typing import BinaryIO, cast
from urllib.parse import urlsplit

import uvicorn
from fastapi import FastAPI

from streamlink_web.config import AppConfig
from streamlink_web.main import create_app
from streamlink_web.models import StreamMetadata
from streamlink_web.streamlink_client import (
    OpenedStream,
    QualityNotAvailableError,
    StreamOfflineError,
    StreamProbeError,
)

E2E_QUALITIES = ["1080p60", "720p60", "best"]


def _extract_channel_name(url: str) -> str:
    parsed = urlsplit(url)
    path_parts = [part for part in parsed.path.split("/") if part]
    if path_parts:
        return path_parts[-1]
    return parsed.hostname or "e2e"


class FfmpegOpenedStream(OpenedStream):
    """OpenedStream backed by an ffmpeg subprocess producing live MPEG-TS bytes."""

    def __init__(
        self,
        proc: subprocess.Popen[bytes],
        metadata: StreamMetadata,
        resolved_quality: str,
        on_close: Callable[[FfmpegOpenedStream], None] | None = None,
    ) -> None:
        if proc.stdout is None:
            raise StreamProbeError("ffmpeg subprocess started without stdout pipe")
        super().__init__(
            fd=cast(BinaryIO, proc.stdout),
            metadata=metadata,
            resolved_quality=resolved_quality,
        )
        self._proc = proc
        self._on_close = on_close
        self._io_cond = threading.Condition()
        self._active_reads = 0

    def read(self, size: int = 65536) -> bytes:
        """Read available MPEG-TS bytes from the ffmpeg stdout pipe."""
        with self._io_cond:
            if self._closed:
                return b""
            self._active_reads += 1
        try:
            return self.fd.read(size)
        except (OSError, ValueError):
            return b""
        finally:
            with self._io_cond:
                self._active_reads -= 1
                if self._active_reads == 0:
                    self._io_cond.notify_all()

    def close(self) -> None:
        """Terminate and reap the ffmpeg subprocess cleanly, then close the pipe."""
        with self._lock:
            if self._closed:
                return
            self._closed = True

        try:
            if self._proc.poll() is None:
                self._proc.terminate()
                try:
                    self._proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    self._proc.kill()
                    self._proc.wait(timeout=2.0)
            else:
                self._proc.wait()
        finally:
            with self._io_cond:
                self._io_cond.wait_for(lambda: self._active_reads == 0, timeout=1.0)
            with suppress(OSError):
                self.fd.close()
            if self._on_close is not None:
                self._on_close(self)


class FfmpegMockStreamlinkClient:
    """Mock StreamlinkClient that probes deterministic qualities and streams via ffmpeg."""

    def __init__(self, ffmpeg_path: str | None = None) -> None:
        self._ffmpeg_path = ffmpeg_path
        self._lock = threading.Lock()
        self._open_count = 0
        self._active_streams: set[FfmpegOpenedStream] = set()

    @property
    def open_count(self) -> int:
        """Total number of upstream ffmpeg processes opened."""
        with self._lock:
            return self._open_count

    @property
    def active_processes(self) -> int:
        """Number of currently open ffmpeg stream instances."""
        with self._lock:
            return len(self._active_streams)

    @property
    def open_qualities(self) -> list[str]:
        """Sorted qualities of currently open ffmpeg stream instances."""
        with self._lock:
            return sorted(stream.resolved_quality for stream in self._active_streams)

    def _build_metadata(self, url: str) -> StreamMetadata:
        channel = _extract_channel_name(url)
        return StreamMetadata(
            plugin="twitch",
            id=f"e2e-{channel}",
            author=channel,
            title="E2E Live Test Stream",
            category="Testing",
            available_qualities=list(E2E_QUALITIES),
        )

    async def probe(self, url: str) -> StreamMetadata:
        """Return deterministic StreamMetadata with E2E test qualities."""
        if "/offline" in url:
            raise StreamOfflineError("Stream is offline")
        return self._build_metadata(url)

    def open_stream(self, url: str, quality: str) -> OpenedStream:
        """Spawn a real-time ffmpeg MPEG-TS generator with a 1-second IDR keyframe interval."""
        if "/offline" in url:
            raise StreamOfflineError("Stream is offline")
        if quality not in {*E2E_QUALITIES, "worst"}:
            raise QualityNotAvailableError(
                quality,
                list(E2E_QUALITIES),
                metadata=self._build_metadata(url),
            )

        ffmpeg_bin = self._ffmpeg_path or shutil.which("ffmpeg")
        if not ffmpeg_bin:
            raise StreamProbeError("ffmpeg executable was not found in PATH")

        cmd = [
            ffmpeg_bin,
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-re",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=320x180:rate=15",
            "-re",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-tune",
            "zerolatency",
            "-pix_fmt",
            "yuv420p",
            "-g",
            "15",
            "-keyint_min",
            "15",
            "-c:a",
            "aac",
            "-f",
            "mpegts",
            "pipe:1",
        ]
        try:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                bufsize=0,
            )
        except OSError as exc:
            raise StreamProbeError(f"Failed to spawn ffmpeg: {exc}") from exc

        stream = FfmpegOpenedStream(
            proc=proc,
            metadata=self._build_metadata(url),
            resolved_quality=quality,
            on_close=self._handle_stream_closed,
        )
        with self._lock:
            self._open_count += 1
            self._active_streams.add(stream)
        return stream

    def _handle_stream_closed(self, stream: FfmpegOpenedStream) -> None:
        with self._lock:
            self._active_streams.discard(stream)

    def close_all(self) -> None:
        """Close any remaining ffmpeg stream processes."""
        with self._lock:
            remaining = list(self._active_streams)
        for stream in remaining:
            stream.close()


def create_e2e_app(
    *,
    host: str,
    port: int,
    data_dir: Path,
    client: FfmpegMockStreamlinkClient | None = None,
) -> FastAPI:
    """Build the FastAPI app with FfmpegMockStreamlinkClient and an E2E stats endpoint."""
    data_dir.mkdir(parents=True, exist_ok=True)
    mock_client = client or FfmpegMockStreamlinkClient()
    app = create_app(
        config=AppConfig(host=host, port=port, data_dir=data_dir),
        streamlink_client=mock_client,
    )

    def e2e_stats() -> dict[str, int | list[str]]:
        return {
            "open_count": mock_client.open_count,
            "active_processes": mock_client.active_processes,
            "open_qualities": mock_client.open_qualities,
        }

    # Register before the catch-all SPA fallback route so /api/e2e/stats is reachable.
    app.add_api_route("/api/e2e/stats", e2e_stats, methods=["GET"], include_in_schema=False)
    stats_route = app.router.routes.pop()
    app.router.routes.insert(0, stats_route)
    return app


def main() -> None:
    """Parse CLI args and run uvicorn for Playwright E2E tests."""
    parser = argparse.ArgumentParser(description="Run streamlink-web E2E server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, required=True, help="Bind port")
    parser.add_argument("--data-dir", type=Path, required=True, help="Persistent state directory")
    args = parser.parse_args()

    client = FfmpegMockStreamlinkClient()
    atexit.register(client.close_all)
    app = create_e2e_app(host=args.host, port=args.port, data_dir=args.data_dir, client=client)

    uvicorn.run(
        app,
        host=args.host,
        port=args.port,
        timeout_keep_alive=30,
        timeout_graceful_shutdown=3,
        log_level="warning",
    )


if __name__ == "__main__":
    main()
