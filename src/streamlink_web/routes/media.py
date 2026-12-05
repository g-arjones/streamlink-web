"""Media streaming endpoint opening a dedicated Streamlink session per HTTP viewer."""

import asyncio
import contextlib
import logging
from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response, status
from fastapi.responses import StreamingResponse
from starlette.types import Receive, Scope, Send

from streamlink_web.manager import StreamManager, ViewerSession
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

_MEDIA_STREAM_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-cache, no-store",
    "X-Content-Type-Options": "nosniff",
}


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
    except KeyError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Stream '{stream_id}' not found",
        ) from exc
    except (ValueError, NoPluginFoundError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    except StreamOfflineError as exc:
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail=str(exc),
        ) from exc
    except QualityNotAvailableError as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail=str(exc),
        ) from exc
    except TimeoutError as exc:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail=str(exc) or "Timed out opening upstream stream",
        ) from exc
    except StreamProbeError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc
    except RuntimeError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(exc),
        ) from exc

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
