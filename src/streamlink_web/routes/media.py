"""Media streaming endpoint serving live broadcaster output over HTTP."""

import contextlib
from collections.abc import AsyncIterator

from fastapi import APIRouter, HTTPException, Request, Response, status
from fastapi.responses import StreamingResponse

from streamlink_web.manager import StreamManager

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


@router.options("/streams/{stream_id}/stream.ts")
async def stream_options(stream_id: str) -> Response:
    """Respond to CORS preflight requests for media playback."""
    return Response(
        status_code=status.HTTP_204_NO_CONTENT,
        headers=_CORS_PREFLIGHT_HEADERS,
    )


@router.get("/streams/{stream_id}/stream.ts")
async def stream_media(stream_id: str, request: Request) -> StreamingResponse:
    """Stream live media bytes from the stream's active broadcaster."""
    manager: StreamManager = request.app.state.manager
    try:
        broadcaster, pipeline = manager.get_broadcaster(stream_id)
    except KeyError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Stream '{stream_id}' not found",
        ) from exc
    except RuntimeError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(exc),
        ) from exc

    async def chunk_generator() -> AsyncIterator[bytes]:
        async with contextlib.aclosing(broadcaster.subscribe()) as chunks:
            async for chunk in chunks:
                yield chunk

    return StreamingResponse(
        chunk_generator(),
        media_type=pipeline.content_type,
        headers=_MEDIA_STREAM_HEADERS,
    )
