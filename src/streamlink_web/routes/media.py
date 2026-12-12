"""Media streaming endpoints for per-viewer MPEG-TS and on-demand HLS playback."""

import asyncio
import contextlib
import logging
from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response, status
from fastapi.responses import FileResponse, StreamingResponse
from starlette.types import Receive, Scope, Send

from streamlink_web.manager import StreamManager, ViewerSession
from streamlink_web.pipelines.hls_remux import (
    HlsRemuxManager,
    HlsRemuxUnavailableError,
    HlsStartupError,
    HlsStartupTimeoutError,
)
from streamlink_web.streamlink_client import (
    NoPluginFoundError,
    QualityNotAvailableError,
    StreamOfflineError,
    StreamProbeError,
)

logger = logging.getLogger(__name__)

router = APIRouter()

_CORS_PREFLIGHT_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Cache-Control": "no-cache, no-store",
}

_HLS_RELEASE_PREFLIGHT_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Cache-Control": "no-cache, no-store",
}

_HLS_RELEASE_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-cache, no-store",
}

_MEDIA_STREAM_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-cache, no-store",
    "X-Content-Type-Options": "nosniff",
}

_MEDIA_ERROR_TYPES = (
    KeyError,
    ValueError,
    NoPluginFoundError,
    StreamOfflineError,
    QualityNotAvailableError,
    HlsStartupTimeoutError,
    TimeoutError,
    StreamProbeError,
    HlsStartupError,
    HlsRemuxUnavailableError,
    RuntimeError,
)


def _translate_media_exception(exc: Exception, stream_id: str) -> HTTPException:
    """Translate domain and HLS remux exceptions into semantic HTTP errors."""
    if isinstance(exc, KeyError):
        return HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Stream '{stream_id}' not found",
        )
    if isinstance(exc, (ValueError, NoPluginFoundError)):
        return HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        )
    if isinstance(exc, StreamOfflineError):
        return HTTPException(
            status_code=status.HTTP_410_GONE,
            detail=str(exc),
        )
    if isinstance(exc, QualityNotAvailableError):
        return HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        )
    if isinstance(exc, (HlsStartupTimeoutError, TimeoutError)):
        return HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail=str(exc) or "Timed out opening upstream stream",
        )
    if isinstance(exc, (StreamProbeError, HlsStartupError)):
        return HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        )
    if isinstance(exc, (HlsRemuxUnavailableError, RuntimeError)):
        return HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        )
    return HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail=str(exc),
    )


class _ManagedStreamingResponse(StreamingResponse):
    """StreamingResponse that guarantees per-viewer cleanup on any ASGI exit path."""

    def __init__(self, viewer: ViewerSession, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._viewer = viewer

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            try:
                await self._viewer.aclose()
            finally:
                body_aclose = getattr(self.body_iterator, "aclose", None)
                if callable(body_aclose):
                    await body_aclose()


@router.options("/streams/{stream_id}/stream.ts")
async def stream_options(stream_id: str) -> Response:
    """Respond to CORS preflight requests for media playback."""
    return Response(
        status_code=status.HTTP_204_NO_CONTENT,
        headers=_CORS_PREFLIGHT_HEADERS,
    )


@router.get("/streams/{stream_id}/stream.ts")
async def stream_media(
    stream_id: str,
    request: Request,
    quality: str | None = None,
) -> Response:
    """Open a per-viewer Streamlink session and stream live media bytes over HTTP."""
    manager: StreamManager = request.app.state.manager
    try:
        viewer = await manager.open_viewer_stream(stream_id, quality=quality)
    except _MEDIA_ERROR_TYPES as exc:
        raise _translate_media_exception(exc, stream_id) from exc

    try:
        if await request.is_disconnected():
            await viewer.aclose()
            return Response(status_code=status.HTTP_204_NO_CONTENT)

        async def chunk_generator() -> AsyncIterator[bytes]:
            try:
                async with contextlib.aclosing(
                    viewer.pipeline.stream_chunks(viewer.opened, viewer.stop_event)
                ) as chunks:
                    async for chunk in chunks:
                        yield chunk
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.warning(
                    "Stream %s ended with upstream error",
                    stream_id,
                    exc_info=True,
                )

        return _ManagedStreamingResponse(
            viewer,
            chunk_generator(),
            media_type=viewer.pipeline.content_type,
            headers=_MEDIA_STREAM_HEADERS,
        )
    except BaseException:
        await viewer.aclose()
        raise


@router.options("/streams/{stream_id}/index.m3u8")
async def hls_playlist_options(stream_id: str) -> Response:
    """Respond to CORS preflight requests for HLS playlists."""
    return Response(
        status_code=status.HTTP_204_NO_CONTENT,
        headers=_CORS_PREFLIGHT_HEADERS,
    )


@router.get("/streams/{stream_id}/index.m3u8")
async def hls_playlist(
    stream_id: str,
    request: Request,
    quality: str | None = None,
    client: str | None = None,
) -> Response:
    """Start or reuse an on-demand local HLS remux session and return its media playlist."""
    manager: StreamManager = request.app.state.manager
    hls_manager: HlsRemuxManager = request.app.state.hls_manager
    try:
        effective_quality = manager.resolve_effective_quality(stream_id, quality=quality)
        playlist = await hls_manager.get_playlist(
            stream_id,
            effective_quality,
            client_id=client,
            is_disconnected=request.is_disconnected,
        )
    except _MEDIA_ERROR_TYPES as exc:
        raise _translate_media_exception(exc, stream_id) from exc

    if playlist is None:
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    return Response(
        content=playlist,
        media_type="application/vnd.apple.mpegurl",
        headers=_MEDIA_STREAM_HEADERS,
    )


@router.options("/streams/{stream_id}/hls/{session_id}/{filename}")
async def hls_segment_options(stream_id: str, session_id: str, filename: str) -> Response:
    """Respond to CORS preflight requests for HLS MPEG-TS segments."""
    return Response(
        status_code=status.HTTP_204_NO_CONTENT,
        headers=_CORS_PREFLIGHT_HEADERS,
    )


@router.get("/streams/{stream_id}/hls/{session_id}/{filename}")
async def hls_segment(
    stream_id: str,
    session_id: str,
    filename: str,
    request: Request,
) -> Response:
    """Serve an individual MPEG-TS segment from an active HLS remux session."""
    hls_manager: HlsRemuxManager = request.app.state.hls_manager
    segment_path = hls_manager.get_segment_path(stream_id, session_id, filename)
    if segment_path is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="HLS segment not found",
        )
    try:
        stat_result = await asyncio.to_thread(segment_path.stat)
    except FileNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="HLS segment not found",
        ) from exc

    return FileResponse(
        segment_path,
        media_type="video/mp2t",
        headers=_MEDIA_STREAM_HEADERS,
        stat_result=stat_result,
    )


@router.options("/streams/{stream_id}/hls/release")
async def hls_release_options(stream_id: str) -> Response:
    """Respond to CORS preflight requests for HLS client release."""
    return Response(
        status_code=status.HTTP_204_NO_CONTENT,
        headers=_HLS_RELEASE_PREFLIGHT_HEADERS,
    )


@router.post("/streams/{stream_id}/hls/release")
async def hls_release(
    stream_id: str,
    request: Request,
    quality: str | None = None,
    client: str | None = None,
) -> Response:
    """Release an HLS viewer client so idle sessions close immediately when no viewers remain."""
    manager: StreamManager = request.app.state.manager
    hls_manager: HlsRemuxManager = request.app.state.hls_manager
    try:
        effective_quality = manager.resolve_effective_quality(stream_id, quality=quality)
    except KeyError:
        return Response(
            status_code=status.HTTP_204_NO_CONTENT,
            headers=_HLS_RELEASE_HEADERS,
        )

    await hls_manager.release_client(stream_id, effective_quality, client_id=client)
    return Response(
        status_code=status.HTTP_204_NO_CONTENT,
        headers=_HLS_RELEASE_HEADERS,
    )
