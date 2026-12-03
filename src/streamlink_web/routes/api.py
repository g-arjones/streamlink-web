"""REST API routes and LAN URL discovery helpers."""

import ipaddress
import socket
from collections.abc import Callable, Coroutine
from contextlib import suppress
from typing import Any

from fastapi import APIRouter, HTTPException, Request, Response, status
from fastapi.routing import APIRoute

from streamlink_web.config import AppConfig
from streamlink_web.manager import StreamManager
from streamlink_web.models import (
    CreateStreamRequest,
    HealthResponse,
    ProbeRequest,
    QuickPlayRequest,
    StartStreamRequest,
    StreamMetadata,
    StreamView,
    UpdateStreamRequest,
)
from streamlink_web.streamlink_client import (
    NoPluginFoundError,
    QualityNotAvailableError,
    StreamOfflineError,
    StreamProbeError,
)


def _format_host_for_url(host: str) -> str:
    if ":" in host and not host.startswith("["):
        return f"[{host}]"
    return host


def _is_usable_lan_ip(raw_ip: str) -> bool:
    try:
        addr = ipaddress.ip_address(raw_ip)
    except ValueError:
        return False
    return not (addr.is_loopback or addr.is_unspecified or addr.is_multicast or addr.is_link_local)


def get_lan_urls(port: int, host: str = "0.0.0.0") -> list[str]:
    """Discover non-loopback LAN URLs where the server can be reached."""
    if host not in {"0.0.0.0", "::", "", "127.0.0.1", "localhost", "::1"}:
        return [f"http://{_format_host_for_url(host)}:{port}"]

    candidates: list[str] = []

    for probe_target in (("10.255.255.255", 1), ("192.0.2.1", 80)):
        with suppress(OSError), socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(probe_target)
            ip = sock.getsockname()[0]
            if _is_usable_lan_ip(ip):
                candidates.append(ip)

    with suppress(OSError):
        for info in socket.getaddrinfo(socket.gethostname(), None, family=socket.AF_INET):
            ip = str(info[4][0])
            if _is_usable_lan_ip(ip):
                candidates.append(ip)

    seen: set[str] = set()
    urls: list[str] = []
    for ip in candidates:
        if ip not in seen:
            seen.add(ip)
            urls.append(f"http://{_format_host_for_url(ip)}:{port}")
    return urls


class _ApiErrorRoute(APIRoute):
    """Translate StreamManager and Streamlink domain exceptions to HTTP responses."""

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        original_handler = super().get_route_handler()

        async def handler(request: Request) -> Response:
            try:
                return await original_handler(request)
            except KeyError as exc:
                stream_id = exc.args[0] if exc.args else str(exc)
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Stream '{stream_id}' not found",
                ) from exc
            except (ValueError, NoPluginFoundError, QualityNotAvailableError) as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=str(exc),
                ) from exc
            except StreamOfflineError as exc:
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail=str(exc),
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

        return handler


router = APIRouter(prefix="/api", route_class=_ApiErrorRoute)


def _get_manager(request: Request) -> StreamManager:
    return request.app.state.manager


def _get_config(request: Request) -> AppConfig:
    return request.app.state.config


@router.get("/health", response_model=HealthResponse)
async def health(request: Request) -> HealthResponse:
    """Return server health and discoverable LAN URLs."""
    config = _get_config(request)
    return HealthResponse(status="ok", lan_urls=get_lan_urls(config.port, config.host))


@router.post("/probe", response_model=StreamMetadata)
async def probe_url(req: ProbeRequest, request: Request) -> StreamMetadata:
    """Probe an arbitrary stream URL without creating a managed stream."""
    return await _get_manager(request).probe_url(req.url)


@router.get("/streams", response_model=list[StreamView])
async def list_streams(request: Request) -> list[StreamView]:
    """List all persisted favorite streams and active quick-play streams."""
    return _get_manager(request).list_streams()


@router.post("/streams", response_model=StreamView, status_code=status.HTTP_201_CREATED)
async def create_stream(req: CreateStreamRequest, request: Request) -> StreamView:
    """Create a persisted favorite stream and optionally start it immediately."""
    return await _get_manager(request).create_favorite(req)


@router.patch("/streams/{stream_id}", response_model=StreamView)
async def update_stream(
    stream_id: str,
    req: UpdateStreamRequest,
    request: Request,
) -> StreamView:
    """Update settings for a managed stream."""
    return await _get_manager(request).update_stream(stream_id, req)


@router.delete("/streams/{stream_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_stream(stream_id: str, request: Request) -> Response:
    """Stop and permanently delete a managed stream."""
    await _get_manager(request).delete_stream(stream_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/streams/{stream_id}/start", response_model=StreamView)
async def start_stream(
    stream_id: str,
    request: Request,
    req: StartStreamRequest | None = None,
) -> StreamView:
    """Start a managed stream, optionally overriding quality."""
    quality = req.quality if req is not None else None
    return await _get_manager(request).start_stream(stream_id, quality=quality)


@router.post("/streams/{stream_id}/stop", response_model=StreamView)
async def stop_stream(stream_id: str, request: Request) -> StreamView | Response:
    """Stop a managed stream; returns 204 when an ephemeral quick-play stream is removed."""
    view = await _get_manager(request).stop_stream(stream_id)
    if view is None:
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    return view


@router.post("/streams/{stream_id}/probe", response_model=StreamView)
async def probe_stream(stream_id: str, request: Request) -> StreamView:
    """Refresh metadata and available qualities for a managed stream."""
    return await _get_manager(request).probe_stream(stream_id)


@router.post("/quick-play", response_model=StreamView)
async def quick_play(req: QuickPlayRequest, request: Request) -> StreamView:
    """Start an ephemeral non-persisted stream for immediate playback."""
    return await _get_manager(request).quick_play(req)
