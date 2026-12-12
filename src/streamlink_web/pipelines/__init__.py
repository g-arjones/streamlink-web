"""Stream pipeline abstractions and built-in implementations."""

from streamlink_web.pipelines.base import (
    PipelineRegistry,
    StreamPipeline,
    create_default_registry,
)
from streamlink_web.pipelines.direct_ts import DirectMpegTsPipeline, MpegTsAligner
from streamlink_web.pipelines.hls_remux import (
    HlsRemuxManager,
    HlsRemuxUnavailableError,
    HlsStartupError,
    HlsStartupTimeoutError,
)
from streamlink_web.pipelines.remux_ts import FfmpegTsRemuxPipeline

__all__ = [
    "DirectMpegTsPipeline",
    "FfmpegTsRemuxPipeline",
    "HlsRemuxManager",
    "HlsRemuxUnavailableError",
    "HlsStartupError",
    "HlsStartupTimeoutError",
    "MpegTsAligner",
    "PipelineRegistry",
    "StreamPipeline",
    "create_default_registry",
]
