"""Tests for HlsRemuxManager, #EXT-X-START injection, concurrency, and cleanup."""

from __future__ import annotations

import asyncio
import io
import json
import re
import shutil
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

import pytest

from streamlink_web.models import StreamMetadata
from streamlink_web.pipelines._ffmpeg import terminate_and_reap_process
from streamlink_web.pipelines.hls_remux import (
    HlsRemuxManager,
    HlsRemuxUnavailableError,
    HlsStartupError,
    HlsStartupTimeoutError,
    inject_ext_x_start,
)
from streamlink_web.streamlink_client import OpenedStream

_SESSION_URI_RE = re.compile(r"hls/([a-f0-9]+)/seg_\d+\.m4s")


def _require_ffmpeg() -> str:
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        pytest.skip("ffmpeg binary not available on PATH")
    return ffmpeg


def _generate_mpegts_sample(
    ffmpeg: str,
    *,
    include_video: bool,
    audio_codec: str = "aac",
    duration_seconds: int = 6,
) -> bytes:
    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error"]
    if include_video:
        cmd.extend(["-f", "lavfi", "-i", "testsrc=size=160x90:rate=15"])
    cmd.extend(["-f", "lavfi", "-i", "sine=frequency=440", "-t", str(duration_seconds)])
    if include_video:
        cmd.extend(["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "30"])
    cmd.extend(["-c:a", audio_codec, "-f", "mpegts", "pipe:1"])
    result = subprocess.run(cmd, check=True, capture_output=True)
    return result.stdout


def _probe_fragment(path: Path) -> dict[str, object]:
    ffprobe = shutil.which("ffprobe")
    if ffprobe is None:
        pytest.skip("ffprobe binary not available on PATH")
    result = subprocess.run(
        [
            ffprobe,
            "-hide_banner",
            "-loglevel",
            "error",
            "-print_format",
            "json",
            "-show_streams",
            "pipe:0",
        ],
        input=(path.parent / "init.mp4").read_bytes() + path.read_bytes(),
        check=True,
        capture_output=True,
    )
    return json.loads(result.stdout.decode("utf-8"))


class _TrackingBytesIO(io.BytesIO):
    def __init__(self, initial_bytes: bytes = b"") -> None:
        super().__init__(initial_bytes)
        self.closed_event = threading.Event()

    def close(self) -> None:
        self.closed_event.set()
        super().close()


class _BlockingEmptyReader(io.RawIOBase):
    """Reader that blocks on read until closed, emitting no TS segments."""

    def __init__(self) -> None:
        self._closed_evt = threading.Event()

    def read(self, size: int = -1) -> bytes:
        self._closed_evt.wait(timeout=10.0)
        return b""

    def close(self) -> None:
        self._closed_evt.set()
        super().close()


class _PipeReaderWrapper:
    def __init__(self, pipe) -> None:
        self._pipe = pipe
        self.closed_event = threading.Event()

    def read(self, size: int = 65536) -> bytes:
        return self._pipe.read(size)

    def close(self) -> None:
        self.closed_event.set()
        self._pipe.close()


@dataclass
class _FakeViewerSession:
    opened: OpenedStream
    stop_event: threading.Event = field(default_factory=threading.Event)
    closed: bool = False
    aclose_calls: int = 0

    async def aclose(self) -> None:
        self.aclose_calls += 1
        if not self.closed:
            self.closed = True
            self.stop_event.set()
            await asyncio.to_thread(self.opened.close)


def _spawn_live_mpegts_source(ffmpeg: str) -> subprocess.Popen[bytes]:
    return subprocess.Popen(
        [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-re",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=160x90:rate=15",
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
            "30",
            "-c:a",
            "aac",
            "-f",
            "mpegts",
            "pipe:1",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )


def test_inject_ext_x_start_scales_with_target_duration() -> None:
    playlist_2s = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:3\n"
        "#EXT-X-TARGETDURATION:2\n"
        "#EXTINF:2.0,\n"
        "hls/abc/seg_00000.m4s\n"
    )
    assert "TIME-OFFSET=-3.25," in inject_ext_x_start(playlist_2s, 3.25)
    injected_2s = inject_ext_x_start(playlist_2s)
    lines_2s = injected_2s.splitlines()
    assert lines_2s[0] == "#EXTM3U"
    assert lines_2s[1] == "#EXT-X-START:TIME-OFFSET=-4.0,PRECISE=NO"
    assert inject_ext_x_start(injected_2s) == injected_2s

    playlist_5s = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:3\n"
        "#EXT-X-TARGETDURATION:5\n"
        "#EXTINF:5.0,\n"
        "hls/abc/seg_00000.m4s\n"
    )
    injected_5s = inject_ext_x_start(playlist_5s)
    lines_5s = injected_5s.splitlines()
    assert lines_5s[0] == "#EXTM3U"
    assert lines_5s[1] == "#EXT-X-START:TIME-OFFSET=-7.5,PRECISE=NO"
    assert inject_ext_x_start(injected_5s) == injected_5s


@pytest.mark.asyncio
async def test_hls_manager_produces_playlist_segments_and_rejects_traversal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ffmpeg = _require_ffmpeg()
    sample = _generate_mpegts_sample(ffmpeg, include_video=True, duration_seconds=6)

    created_dirs: list[Path] = []
    real_mkdtemp = tempfile.mkdtemp

    def tracking_mkdtemp(*args, **kwargs) -> str:
        path = real_mkdtemp(*args, **kwargs)
        created_dirs.append(Path(path))
        return path

    monkeypatch.setattr(tempfile, "mkdtemp", tracking_mkdtemp)

    viewers: list[_FakeViewerSession] = []

    async def open_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        fd = _TrackingBytesIO(sample)
        opened = OpenedStream(
            fd,
            StreamMetadata(plugin="test", available_qualities=["1080p60"]),
            quality or "best",
        )
        viewer = _FakeViewerSession(opened=opened)
        viewers.append(viewer)
        return viewer

    mgr = HlsRemuxManager(open_viewer, ffmpeg_path=ffmpeg)
    try:
        playlist = await mgr.get_playlist("s1", "1080p60", client_id="c1")
        assert playlist is not None
        assert "#EXT-X-START:" in playlist
        assert playlist.count("#EXTINF:") >= 2

        match = _SESSION_URI_RE.search(playlist)
        assert match is not None
        session_id = match.group(1)
        assert f"hls/{session_id}/seg_00000.m4s" in playlist

        seg_path = mgr.get_segment_path("s1", session_id, "seg_00000.m4s")
        assert seg_path is not None
        assert seg_path.is_file()
        assert f'#EXT-X-MAP:URI="hls/{session_id}/init.mp4"' in playlist
        init = mgr.get_segment_path("s1", session_id, "init.mp4")
        assert init is not None and init.read_bytes()[4:8] == b"ftyp"
        assert {s["codec_name"] for s in _probe_fragment(seg_path)["streams"]} == {"h264", "aac"}
        assert mgr.get_segment_path("s1", session_id, "../init.mp4") is None

        assert mgr.get_segment_path("s1", session_id, "../index.m3u8") is None
        assert mgr.get_segment_path("s1", session_id, "seg_00000.txt") is None
        assert mgr.get_segment_path("s1", session_id, "seg_00000.m4s\n") is None
        assert mgr.get_segment_path("s1", "unknown_session", "seg_00000.m4s") is None
        assert mgr.get_segment_path("other_stream", session_id, "seg_00000.m4s") is None
    finally:
        await mgr.shutdown()

    assert len(viewers) == 1
    assert viewers[0].closed is True
    assert len(created_dirs) == 1
    assert not created_dirs[0].exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("codec", ["aac", "mp3"])
async def test_hls_manager_handles_audio_only_stream(codec: str) -> None:
    ffmpeg = _require_ffmpeg()
    sample = _generate_mpegts_sample(ffmpeg, include_video=False, audio_codec=codec)

    async def open_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        fd = _TrackingBytesIO(sample)
        opened = OpenedStream(
            fd,
            StreamMetadata(plugin="test", available_qualities=["audio_only"]),
            quality or "audio_only",
        )
        return _FakeViewerSession(opened=opened)

    mgr = HlsRemuxManager(open_viewer, ffmpeg_path=ffmpeg)
    try:
        playlist = await mgr.get_playlist("s1", "audio_only", client_id="ios-1")
        assert playlist is not None
        assert "#EXT-X-START:" in playlist
        assert playlist.count("#EXTINF:") >= 2

        match = _SESSION_URI_RE.search(playlist)
        assert match is not None
        session_id = match.group(1)
        seg_path = mgr.get_segment_path("s1", session_id, "seg_00000.m4s")
        assert seg_path is not None
        assert seg_path.is_file()

        probed = _probe_fragment(seg_path)
        codecs = {stream.get("codec_name") for stream in probed.get("streams", [])}
        assert codec in codecs
    finally:
        await mgr.shutdown()


@pytest.mark.asyncio
async def test_hls_manager_deduplicates_concurrent_startup() -> None:
    ffmpeg = _require_ffmpeg()
    sample = _generate_mpegts_sample(ffmpeg, include_video=True, duration_seconds=6)

    open_calls = 0

    async def open_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        nonlocal open_calls
        open_calls += 1
        await asyncio.sleep(0.05)
        fd = _TrackingBytesIO(sample)
        opened = OpenedStream(
            fd,
            StreamMetadata(plugin="test", available_qualities=["1080p60"]),
            quality or "1080p60",
        )
        return _FakeViewerSession(opened=opened)

    mgr = HlsRemuxManager(open_viewer, ffmpeg_path=ffmpeg)
    try:
        p1, p2 = await asyncio.gather(
            mgr.get_playlist("s1", "1080p60", client_id="a"),
            mgr.get_playlist("s1", "1080p60", client_id="b"),
        )
        assert open_calls == 1
        assert p1 is not None and p2 is not None
        m1 = _SESSION_URI_RE.search(p1)
        m2 = _SESSION_URI_RE.search(p2)
        assert m1 is not None and m2 is not None
        assert m1.group(1) == m2.group(1)
    finally:
        await mgr.shutdown()


@pytest.mark.asyncio
async def test_hls_manager_concurrent_startup_survives_single_caller_disconnect() -> None:
    ffmpeg = _require_ffmpeg()
    source = _spawn_live_mpegts_source(ffmpeg)
    assert source.stdout is not None

    open_calls = 0
    viewers: list[_FakeViewerSession] = []

    async def open_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        nonlocal open_calls
        open_calls += 1
        opened = OpenedStream(
            _PipeReaderWrapper(source.stdout),  # type: ignore[arg-type]
            StreamMetadata(plugin="test", available_qualities=["1080p60"]),
            quality or "1080p60",
        )
        viewer = _FakeViewerSession(opened=opened)
        viewers.append(viewer)
        return viewer

    disconnect_a = False

    async def is_disconnected_a() -> bool:
        return disconnect_a

    async def is_disconnected_b() -> bool:
        return False

    async def trigger_disconnect_a() -> None:
        nonlocal disconnect_a
        await asyncio.sleep(0.15)
        disconnect_a = True

    mgr = HlsRemuxManager(open_viewer, ffmpeg_path=ffmpeg)
    try:
        task_a = asyncio.create_task(
            mgr.get_playlist(
                "s1",
                "1080p60",
                client_id="a",
                is_disconnected=is_disconnected_a,
            )
        )
        task_b = asyncio.create_task(
            mgr.get_playlist(
                "s1",
                "1080p60",
                client_id="b",
                is_disconnected=is_disconnected_b,
            )
        )
        task_disc = asyncio.create_task(trigger_disconnect_a())

        res_a, res_b, _ = await asyncio.gather(task_a, task_b, task_disc)
        assert open_calls == 1
        assert res_a is None
        assert res_b is not None
        assert "#EXT-X-START:" in res_b
        assert viewers[0].closed is False

        # Only client "b" received the playlist, so releasing "b" closes immediately
        await mgr.release_client("s1", "1080p60", client_id="b")
        assert viewers[0].closed is True
    finally:
        await mgr.shutdown()
        terminate_and_reap_process(source, terminate_timeout=1.0, kill_timeout=1.0)
        if source.stderr is not None:
            source.stderr.close()


@pytest.mark.asyncio
async def test_hls_manager_multi_client_release_and_fast_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ffmpeg = _require_ffmpeg()
    source = _spawn_live_mpegts_source(ffmpeg)
    assert source.stdout is not None

    real_popen = subprocess.Popen
    spawned_procs: list[subprocess.Popen[bytes]] = []

    def tracking_popen(*args, **kwargs):
        proc = real_popen(*args, **kwargs)
        spawned_procs.append(proc)
        return proc

    monkeypatch.setattr(subprocess, "Popen", tracking_popen)

    created_dirs: list[Path] = []
    real_mkdtemp = tempfile.mkdtemp

    def tracking_mkdtemp(*args, **kwargs) -> str:
        path = real_mkdtemp(*args, **kwargs)
        created_dirs.append(Path(path))
        return path

    monkeypatch.setattr(tempfile, "mkdtemp", tracking_mkdtemp)

    viewers: list[_FakeViewerSession] = []

    async def open_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        opened = OpenedStream(
            _PipeReaderWrapper(source.stdout),  # type: ignore[arg-type]
            StreamMetadata(plugin="test", available_qualities=["1080p60"]),
            quality or "1080p60",
        )
        viewer = _FakeViewerSession(opened=opened)
        viewers.append(viewer)
        return viewer

    mgr = HlsRemuxManager(open_viewer, ffmpeg_path=ffmpeg)
    try:
        p1, p2 = await asyncio.gather(
            mgr.get_playlist("s1", "1080p60", client_id="a"),
            mgr.get_playlist("s1", "1080p60", client_id="b"),
        )
        assert p1 is not None and p2 is not None
        match = _SESSION_URI_RE.search(p1)
        assert match is not None
        session_id = match.group(1)

        await mgr.release_client("s1", "1080p60", client_id="a")
        assert viewers[0].closed is False
        assert mgr.get_segment_path("s1", session_id, "seg_00000.m4s") is not None

        await mgr.release_client("s1", "1080p60", client_id="b")
        assert viewers[0].closed is True
        assert viewers[0].aclose_calls == 1
        assert len(spawned_procs) == 1
        assert spawned_procs[0].poll() is not None
        assert len(created_dirs) == 1
        assert not created_dirs[0].exists()
        assert mgr.get_segment_path("s1", session_id, "seg_00000.m4s") is None
    finally:
        await mgr.shutdown()
        terminate_and_reap_process(source, terminate_timeout=1.0, kill_timeout=1.0)
        if source.stderr is not None:
            source.stderr.close()


@pytest.mark.asyncio
async def test_hls_manager_fails_fast_when_ffmpeg_exits_early(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ffmpeg = _require_ffmpeg()

    created_dirs: list[Path] = []
    real_mkdtemp = tempfile.mkdtemp

    def tracking_mkdtemp(*args, **kwargs) -> str:
        path = real_mkdtemp(*args, **kwargs)
        created_dirs.append(Path(path))
        return path

    monkeypatch.setattr(tempfile, "mkdtemp", tracking_mkdtemp)

    viewers: list[_FakeViewerSession] = []

    async def open_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        fd = _TrackingBytesIO(b"corrupt-non-mpegts-bytes" * 32)
        opened = OpenedStream(
            fd,
            StreamMetadata(plugin="test", available_qualities=["best"]),
            quality or "best",
        )
        viewer = _FakeViewerSession(opened=opened)
        viewers.append(viewer)
        return viewer

    mgr = HlsRemuxManager(
        open_viewer,
        ffmpeg_path=ffmpeg,
        startup_timeout_seconds=10.0,
    )
    try:
        started = time.monotonic()
        with pytest.raises(HlsStartupError):
            await mgr.get_playlist("s1", "best", client_id="c1")
        elapsed = time.monotonic() - started

        assert elapsed < 2.0
        assert len(viewers) == 1
        assert viewers[0].closed is True
        assert len(created_dirs) == 1
        assert not created_dirs[0].exists()
    finally:
        await mgr.shutdown()


@pytest.mark.asyncio
async def test_hls_manager_startup_timeout_cleans_up_resources(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ffmpeg = _require_ffmpeg()

    created_dirs: list[Path] = []
    real_mkdtemp = tempfile.mkdtemp

    def tracking_mkdtemp(*args, **kwargs) -> str:
        path = real_mkdtemp(*args, **kwargs)
        created_dirs.append(Path(path))
        return path

    monkeypatch.setattr(tempfile, "mkdtemp", tracking_mkdtemp)

    viewers: list[_FakeViewerSession] = []

    async def open_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        fd = _BlockingEmptyReader()
        opened = OpenedStream(
            fd,  # type: ignore[arg-type]
            StreamMetadata(plugin="test", available_qualities=["best"]),
            quality or "best",
        )
        viewer = _FakeViewerSession(opened=opened)
        viewers.append(viewer)
        return viewer

    mgr = HlsRemuxManager(
        open_viewer,
        ffmpeg_path=ffmpeg,
        startup_timeout_seconds=0.25,
    )
    try:
        with pytest.raises(HlsStartupTimeoutError):
            await mgr.get_playlist("s1", "best", client_id="c1")
        assert len(viewers) == 1
        assert viewers[0].closed is True
        assert len(created_dirs) == 1
        assert not created_dirs[0].exists()
    finally:
        await mgr.shutdown()


@pytest.mark.asyncio
async def test_hls_manager_idle_reaper_and_close_stream_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ffmpeg = _require_ffmpeg()

    created_dirs: list[Path] = []
    real_mkdtemp = tempfile.mkdtemp

    def tracking_mkdtemp(*args, **kwargs) -> str:
        path = real_mkdtemp(*args, **kwargs)
        created_dirs.append(Path(path))
        return path

    monkeypatch.setattr(tempfile, "mkdtemp", tracking_mkdtemp)

    # Part 1: Idle reaper closes expired session cleanly
    source_idle = _spawn_live_mpegts_source(ffmpeg)
    assert source_idle.stdout is not None
    idle_viewers: list[_FakeViewerSession] = []

    async def open_idle_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        opened = OpenedStream(
            _PipeReaderWrapper(source_idle.stdout),  # type: ignore[arg-type]
            StreamMetadata(plugin="test", available_qualities=["best"]),
            quality or "best",
        )
        viewer = _FakeViewerSession(opened=opened)
        idle_viewers.append(viewer)
        return viewer

    mgr_idle = HlsRemuxManager(
        open_idle_viewer,
        ffmpeg_path=ffmpeg,
        idle_timeout_seconds=0.2,
        reaper_interval_seconds=0.05,
    )
    await mgr_idle.startup()
    try:
        playlist = await mgr_idle.get_playlist("s1", "best", client_id="c1")
        assert playlist is not None
        assert idle_viewers[0].closed is False
        assert created_dirs[0].exists()

        deadline = time.monotonic() + 3.0
        while (not idle_viewers[0].closed or created_dirs[0].exists()) and (
            time.monotonic() < deadline
        ):
            await asyncio.sleep(0.05)

        assert idle_viewers[0].closed is True
        assert not created_dirs[0].exists()
    finally:
        await mgr_idle.shutdown()
        terminate_and_reap_process(source_idle, terminate_timeout=1.0, kill_timeout=1.0)
        if source_idle.stderr is not None:
            source_idle.stderr.close()

    # Part 2: close_stream("s1") closes only "s1" while leaving "s2" intact
    sample = _generate_mpegts_sample(ffmpeg, include_video=True, duration_seconds=6)
    viewers_by_stream: dict[str, _FakeViewerSession] = {}

    async def open_multi_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        opened = OpenedStream(
            _TrackingBytesIO(sample),
            StreamMetadata(plugin="test", available_qualities=["best"]),
            quality or "best",
        )
        viewer = _FakeViewerSession(opened=opened)
        viewers_by_stream[stream_id] = viewer
        return viewer

    mgr_close = HlsRemuxManager(open_multi_viewer, ffmpeg_path=ffmpeg)
    try:
        p1 = await mgr_close.get_playlist("s1", "best", client_id="c1")
        p2 = await mgr_close.get_playlist("s2", "best", client_id="c2")
        assert p1 is not None and p2 is not None
        m2 = _SESSION_URI_RE.search(p2)
        assert m2 is not None
        s2_session_id = m2.group(1)

        await mgr_close.close_stream("s1")
        assert viewers_by_stream["s1"].closed is True
        assert viewers_by_stream["s2"].closed is False
        assert mgr_close.get_segment_path("s2", s2_session_id, "seg_00000.m4s") is not None
    finally:
        await mgr_close.shutdown()


@pytest.mark.asyncio
async def test_hls_manager_raises_unavailable_when_ffmpeg_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "streamlink_web.pipelines.hls_remux.resolve_ffmpeg_binary",
        lambda ffmpeg_path=None: None,
    )
    open_called = False

    async def open_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        nonlocal open_called
        open_called = True
        raise AssertionError("open_viewer should not be called when ffmpeg is missing")

    mgr = HlsRemuxManager(open_viewer)
    with pytest.raises(HlsRemuxUnavailableError):
        await mgr.get_playlist("s1", "best", client_id="c1")
    assert open_called is False


@pytest.mark.asyncio
async def test_hls_manager_anonymous_client_tracking_and_release() -> None:
    ffmpeg = _require_ffmpeg()
    sample = _generate_mpegts_sample(ffmpeg, include_video=True, duration_seconds=6)

    viewers: list[_FakeViewerSession] = []

    async def open_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        opened = OpenedStream(
            _TrackingBytesIO(sample),
            StreamMetadata(plugin="test", available_qualities=["best"]),
            quality or "best",
        )
        viewer = _FakeViewerSession(opened=opened)
        viewers.append(viewer)
        return viewer

    mgr = HlsRemuxManager(open_viewer, ffmpeg_path=ffmpeg)
    try:
        # Anonymous client + tracked client share session; releasing tracked keeps alive
        p_anon = await mgr.get_playlist("s1", "best", client_id=None)
        p_tracked = await mgr.get_playlist("s1", "best", client_id="c1")
        assert p_anon is not None and p_tracked is not None

        await mgr.release_client("s1", "best", client_id="c1")
        assert viewers[0].closed is False

        # Releasing anonymous client closes immediately
        await mgr.release_client("s1", "best", client_id=None)
        assert viewers[0].closed is True
    finally:
        await mgr.shutdown()


@pytest.mark.asyncio
async def test_hls_manager_close_stream_before_startup_task_starts_wakes_waiter(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ffmpeg = _require_ffmpeg()
    sample = _generate_mpegts_sample(ffmpeg, include_video=True, duration_seconds=6)

    viewers: list[_FakeViewerSession] = []
    open_calls = 0
    close_task: asyncio.Task[None] | None = None
    startup_monitor_entries = 0

    real_run_startup_monitor = HlsRemuxManager._run_startup_monitor

    async def spy_run_startup_monitor(self: HlsRemuxManager, session) -> None:
        nonlocal startup_monitor_entries
        startup_monitor_entries += 1
        await real_run_startup_monitor(self, session)

    monkeypatch.setattr(HlsRemuxManager, "_run_startup_monitor", spy_run_startup_monitor)

    async def open_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        nonlocal open_calls, close_task
        open_calls += 1
        if open_calls == 1:
            # Schedule close_stream before _create_session creates startup_task so
            # close_stream runs and cancels startup_task before its first step.
            close_task = asyncio.create_task(mgr.close_stream(stream_id))
            fd: io.RawIOBase | io.BytesIO = _BlockingEmptyReader()
        else:
            fd = _TrackingBytesIO(sample)
        opened = OpenedStream(
            fd,  # type: ignore[arg-type]
            StreamMetadata(plugin="test", available_qualities=["best"]),
            quality or "best",
        )
        viewer = _FakeViewerSession(opened=opened)
        viewers.append(viewer)
        return viewer

    mgr = HlsRemuxManager(
        open_viewer,
        ffmpeg_path=ffmpeg,
        startup_timeout_seconds=10.0,
    )
    try:
        playlist = await asyncio.wait_for(
            mgr.get_playlist("s1", "best", client_id="c1"),
            timeout=5.0,
        )
        assert close_task is not None
        await close_task

        assert playlist is not None
        assert "#EXT-X-START:" in playlist
        assert open_calls == 2
        assert startup_monitor_entries == 1
        assert viewers[0].closed is True
        assert viewers[1].closed is False
    finally:
        await mgr.shutdown()


@pytest.mark.asyncio
async def test_hls_manager_shutdown_before_startup_task_starts_raises_promptly(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ffmpeg = _require_ffmpeg()

    viewers: list[_FakeViewerSession] = []
    open_calls = 0
    shutdown_task: asyncio.Task[None] | None = None
    startup_monitor_entries = 0

    real_run_startup_monitor = HlsRemuxManager._run_startup_monitor

    async def spy_run_startup_monitor(self: HlsRemuxManager, session) -> None:
        nonlocal startup_monitor_entries
        startup_monitor_entries += 1
        await real_run_startup_monitor(self, session)

    monkeypatch.setattr(HlsRemuxManager, "_run_startup_monitor", spy_run_startup_monitor)

    async def open_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        nonlocal open_calls, shutdown_task
        open_calls += 1
        shutdown_task = asyncio.create_task(mgr.shutdown())
        opened = OpenedStream(
            _BlockingEmptyReader(),  # type: ignore[arg-type]
            StreamMetadata(plugin="test", available_qualities=["best"]),
            quality or "best",
        )
        viewer = _FakeViewerSession(opened=opened)
        viewers.append(viewer)
        return viewer

    mgr = HlsRemuxManager(
        open_viewer,
        ffmpeg_path=ffmpeg,
        startup_timeout_seconds=10.0,
    )
    try:
        with pytest.raises(RuntimeError, match="HlsRemuxManager is shutting down"):
            await asyncio.wait_for(
                mgr.get_playlist("s1", "best", client_id="c1"),
                timeout=3.0,
            )
        assert shutdown_task is not None
        await shutdown_task

        assert open_calls == 1
        assert startup_monitor_entries == 0
        assert viewers[0].closed is True
        assert mgr._key_locks == {}
    finally:
        await mgr.shutdown()


@pytest.mark.asyncio
async def test_hls_manager_shutdown_while_waiting_does_not_repopulate_key_locks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ffmpeg = _require_ffmpeg()

    viewers: list[_FakeViewerSession] = []
    once_calls = 0
    real_get_playlist_once = HlsRemuxManager._get_playlist_once

    async def spy_get_playlist_once(self: HlsRemuxManager, **kwargs):
        nonlocal once_calls
        once_calls += 1
        return await real_get_playlist_once(self, **kwargs)

    monkeypatch.setattr(HlsRemuxManager, "_get_playlist_once", spy_get_playlist_once)

    async def open_viewer(stream_id: str, quality: str | None) -> _FakeViewerSession:
        opened = OpenedStream(
            _BlockingEmptyReader(),  # type: ignore[arg-type]
            StreamMetadata(plugin="test", available_qualities=["best"]),
            quality or "best",
        )
        viewer = _FakeViewerSession(opened=opened)
        viewers.append(viewer)
        return viewer

    entered_wait_loop = asyncio.Event()
    release_is_disconnected = asyncio.Event()
    disconnected_calls = 0

    async def is_disconnected() -> bool:
        nonlocal disconnected_calls
        disconnected_calls += 1
        if disconnected_calls == 2:
            entered_wait_loop.set()
            await release_is_disconnected.wait()
        return False

    mgr = HlsRemuxManager(
        open_viewer,
        ffmpeg_path=ffmpeg,
        startup_timeout_seconds=10.0,
    )
    try:
        playlist_task = asyncio.create_task(
            mgr.get_playlist(
                "s1",
                "best",
                client_id="c1",
                is_disconnected=is_disconnected,
            )
        )
        await asyncio.wait_for(entered_wait_loop.wait(), timeout=3.0)

        await asyncio.wait_for(mgr.shutdown(), timeout=3.0)
        assert mgr._key_locks == {}

        release_is_disconnected.set()
        with pytest.raises(RuntimeError, match="HlsRemuxManager is shutting down"):
            await asyncio.wait_for(playlist_task, timeout=3.0)

        assert mgr._key_locks == {}
        assert once_calls == 1
        assert len(viewers) == 1
        assert viewers[0].closed is True
    finally:
        release_is_disconnected.set()
        await mgr.shutdown()


