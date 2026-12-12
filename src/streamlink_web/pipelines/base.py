"""Pluggable stream pipeline protocol and registry."""

import logging
import threading
from collections.abc import AsyncIterator
from typing import Protocol, runtime_checkable

from streamlink_web.models import PlayerMode
from streamlink_web.streamlink_client import OpenedStream

logger = logging.getLogger(__name__)


@runtime_checkable
class StreamPipeline(Protocol):
    """Protocol for stream processing pipelines (e.g., direct MPEG-TS or future transcoders)."""

    name: str
    content_type: str
    player_mode: PlayerMode

    def stream_chunks(
        self,
        opened: OpenedStream,
        stop_event: threading.Event,
    ) -> AsyncIterator[bytes]:
        """Yield framed media chunks until EOF, cancellation, or error."""
        ...


class PipelineRegistry:
    """Registry mapping pipeline names to ``StreamPipeline`` implementations."""

    def __init__(self) -> None:
        self._pipelines: dict[str, StreamPipeline] = {}

    def register(self, pipeline: StreamPipeline) -> None:
        """Register a pipeline by its ``name``."""
        if not pipeline.name:
            raise ValueError("Pipeline name must not be empty")
        self._pipelines[pipeline.name] = pipeline

    def get(self, name: str) -> StreamPipeline:
        """Look up a registered pipeline by name, raising ``KeyError`` if missing."""
        return self._pipelines[name]

    def list_names(self) -> list[str]:
        """Return registered pipeline names in insertion order."""
        return list(self._pipelines.keys())


def create_default_registry(ffmpeg_path: str | None = None) -> PipelineRegistry:
    """Create a ``PipelineRegistry`` populated with the built-in pipelines."""
    from streamlink_web.pipelines._ffmpeg import resolve_ffmpeg_binary
    from streamlink_web.pipelines.direct_ts import DirectMpegTsPipeline
    from streamlink_web.pipelines.remux_ts import FfmpegTsRemuxPipeline

    registry = PipelineRegistry()
    resolved_ffmpeg = resolve_ffmpeg_binary(ffmpeg_path)
    if resolved_ffmpeg is not None:
        registry.register(FfmpegTsRemuxPipeline(resolved_ffmpeg))
    else:
        logger.warning(
            "ffmpeg binary not found; falling back to raw DirectMpegTsPipeline for direct_ts"
        )
        registry.register(DirectMpegTsPipeline())
    return registry
