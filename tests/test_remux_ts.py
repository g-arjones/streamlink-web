"""Tests for FfmpegTsRemuxPipeline and default registry auto-upgrade."""

import io
import json
import shutil
import subprocess
import threading

import pytest

from streamlink_web.models import StreamMetadata
from streamlink_web.pipelines import DirectMpegTsPipeline, FfmpegTsRemuxPipeline
from streamlink_web.pipelines.base import create_default_registry
from streamlink_web.streamlink_client import OpenedStream


def _require_ffmpeg() -> str:
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        pytest.skip("ffmpeg binary not available on PATH")
    return ffmpeg


def _generate_mpegts_sample(ffmpeg: str, *, include_video: bool) -> bytes:
    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error"]
    if include_video:
        cmd.extend(["-f", "lavfi", "-i", "testsrc=size=160x90:rate=15"])
    cmd.extend(["-f", "lavfi", "-i", "sine=frequency=440", "-t", "2"])
    if include_video:
        cmd.extend(["-c:v", "libx264", "-pix_fmt", "yuv420p"])
    cmd.extend(["-c:a", "aac", "-f", "mpegts", "pipe:1"])
    result = subprocess.run(cmd, check=True, capture_output=True)
    return result.stdout


def _probe_mpegts(data: bytes) -> dict[str, object]:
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
            "-show_programs",
            "-show_streams",
            "-f",
            "mpegts",
            "-i",
            "pipe:0",
        ],
        input=data,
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


@pytest.mark.asyncio
async def test_remux_ts_generates_valid_pcr_and_interleaved_packets() -> None:
    ffmpeg = _require_ffmpeg()
    sample = _generate_mpegts_sample(ffmpeg, include_video=True)

    fd = _TrackingBytesIO(sample)
    opened = OpenedStream(fd, StreamMetadata(plugin="test", available_qualities=["best"]), "best")
    pipeline = FfmpegTsRemuxPipeline(ffmpeg)
    stop_event = threading.Event()

    chunks = [chunk async for chunk in pipeline.stream_chunks(opened, stop_event)]
    output = b"".join(chunks)

    assert output
    assert output[0] == 0x47
    assert len(output) % 188 == 0
    assert fd.closed_event.is_set()

    probed = _probe_mpegts(output)
    programs = probed.get("programs", [])
    assert programs
    assert any(program.get("pcr_pid") == 256 for program in programs)
    codec_names = {stream.get("codec_name") for stream in probed.get("streams", [])}
    assert {"h264", "aac"}.issubset(codec_names)


@pytest.mark.asyncio
async def test_remux_ts_handles_audio_only_stream() -> None:
    ffmpeg = _require_ffmpeg()
    sample = _generate_mpegts_sample(ffmpeg, include_video=False)

    fd = _TrackingBytesIO(sample)
    opened = OpenedStream(fd, StreamMetadata(plugin="test", available_qualities=["audio"]), "audio")
    pipeline = FfmpegTsRemuxPipeline(ffmpeg)
    stop_event = threading.Event()

    chunks = [chunk async for chunk in pipeline.stream_chunks(opened, stop_event)]
    output = b"".join(chunks)

    assert output
    assert output[0] == 0x47
    assert len(output) % 188 == 0
    assert fd.closed_event.is_set()

    probed = _probe_mpegts(output)
    codec_names = {stream.get("codec_name") for stream in probed.get("streams", [])}
    assert "aac" in codec_names


@pytest.mark.asyncio
async def test_remux_ts_closes_opened_and_reaps_ffmpeg_on_cancel(monkeypatch) -> None:
    ffmpeg = _require_ffmpeg()
    source_proc = subprocess.Popen(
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
            "-c:a",
            "aac",
            "-f",
            "mpegts",
            "pipe:1",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    assert source_proc.stdout is not None

    real_popen = subprocess.Popen
    spawned_procs: list[subprocess.Popen[bytes]] = []

    def tracking_popen(*args, **kwargs):
        proc = real_popen(*args, **kwargs)
        spawned_procs.append(proc)
        return proc

    monkeypatch.setattr(subprocess, "Popen", tracking_popen)

    close_event = threading.Event()

    class _WrappedSourcePipe:
        def __init__(self, pipe) -> None:
            self._pipe = pipe

        def read(self, size: int = 65536) -> bytes:
            return self._pipe.read(size)

        def close(self) -> None:
            close_event.set()
            self._pipe.close()

    opened = OpenedStream(
        _WrappedSourcePipe(source_proc.stdout),  # type: ignore[arg-type]
        StreamMetadata(plugin="test", available_qualities=["best"]),
        "best",
    )
    pipeline = FfmpegTsRemuxPipeline(ffmpeg, read_chunk_size=4096)
    stop_event = threading.Event()

    gen = pipeline.stream_chunks(opened, stop_event)
    received: list[bytes] = []
    try:
        async for chunk in gen:
            received.append(chunk)
            if len(received) >= 2:
                await gen.aclose()
                break

        assert len(received) >= 2
        assert close_event.is_set()
        assert len(spawned_procs) == 1
        assert spawned_procs[0].poll() is not None
    finally:
        await gen.aclose()
        if source_proc.poll() is None:
            source_proc.terminate()
            try:
                source_proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                source_proc.kill()
                source_proc.wait(timeout=2.0)
        else:
            source_proc.wait()
        if source_proc.stderr is not None:
            source_proc.stderr.close()


@pytest.mark.asyncio
async def test_remux_ts_preset_stop_event_closes_opened_without_spawning(monkeypatch) -> None:
    def fail_popen(*args, **kwargs):
        raise AssertionError("subprocess.Popen should not be called when stop_event is already set")

    monkeypatch.setattr(subprocess, "Popen", fail_popen)

    fd = _TrackingBytesIO(b"\x47" + b"\x00" * 187)
    opened = OpenedStream(fd, StreamMetadata(plugin="test", available_qualities=["best"]), "best")
    pipeline = FfmpegTsRemuxPipeline("ffmpeg")
    stop_event = threading.Event()
    stop_event.set()

    chunks = [chunk async for chunk in pipeline.stream_chunks(opened, stop_event)]
    assert chunks == []
    assert fd.closed_event.is_set()


def test_create_default_registry_prefers_remux_and_falls_back(monkeypatch) -> None:
    monkeypatch.setattr(
        "streamlink_web.pipelines._ffmpeg.resolve_ffmpeg_binary",
        lambda ffmpeg_path=None: "/usr/bin/ffmpeg",
    )
    remux_registry = create_default_registry()
    remux_pipe = remux_registry.get("direct_ts")
    assert isinstance(remux_pipe, FfmpegTsRemuxPipeline)
    assert remux_pipe.name == "direct_ts"
    assert remux_pipe.content_type == "video/mp2t"
    assert remux_pipe.player_mode == "mpegts"

    monkeypatch.setattr(
        "streamlink_web.pipelines._ffmpeg.resolve_ffmpeg_binary",
        lambda ffmpeg_path=None: None,
    )
    fallback_registry = create_default_registry()
    fallback_pipe = fallback_registry.get("direct_ts")
    assert isinstance(fallback_pipe, DirectMpegTsPipeline)
