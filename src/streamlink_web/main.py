"""FastAPI application factory, lifespan wiring, and static SPA serving."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Response, status
from fastapi.responses import FileResponse

from streamlink_web.config import AppConfig, load_config
from streamlink_web.manager import StreamManager
from streamlink_web.pipelines.base import PipelineRegistry, create_default_registry
from streamlink_web.pipelines.hls_remux import HlsRemuxManager
from streamlink_web.routes.api import router as api_router
from streamlink_web.routes.media import router as media_router
from streamlink_web.routes.ws import router as ws_router
from streamlink_web.store import StateStore
from streamlink_web.streamlink_client import RealStreamlinkClient, StreamlinkClient
from streamlink_web.ws import ConnectionManager

_RESERVED_PREFIXES = ("api/", "streams/", "ws/")
_RESERVED_EXACT = {"api", "streams", "ws"}


def create_app(
    config: AppConfig | None = None,
    streamlink_client: StreamlinkClient | None = None,
    static_dir: Path | None = None,
    pipelines: PipelineRegistry | None = None,
    hls_manager: HlsRemuxManager | None = None,
) -> FastAPI:
    """Create and wire the FastAPI application instance."""
    resolved_config = config or load_config()
    resolved_client = streamlink_client or RealStreamlinkClient(resolved_config)
    resolved_static_dir = (static_dir or (Path(__file__).parent / "static")).resolve()

    store = StateStore(resolved_config.data_dir / "state.json")
    resolved_pipelines = (
        pipelines
        if pipelines is not None
        else create_default_registry(ffmpeg_path=resolved_config.ffmpeg_path)
    )
    ws_manager = ConnectionManager()
    manager = StreamManager(
        config=resolved_config,
        store=store,
        client=resolved_client,
        pipelines=resolved_pipelines,
        ws_manager=ws_manager,
    )
    resolved_hls_manager = (
        hls_manager
        if hls_manager is not None
        else HlsRemuxManager(
            manager.open_viewer_stream,
            ffmpeg_path=resolved_config.ffmpeg_path,
            live_sync_seconds=resolved_config.hls_live_sync_seconds,
            idle_timeout_seconds=resolved_config.hls_idle_timeout_seconds,
            startup_timeout_seconds=resolved_config.hls_startup_timeout_seconds,
        )
    )
    manager.set_stream_invalidated_hook(resolved_hls_manager.close_stream)

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        await manager.startup()
        await resolved_hls_manager.startup()
        try:
            yield
        finally:
            try:
                await resolved_hls_manager.shutdown()
            finally:
                await manager.shutdown()

    app = FastAPI(title="streamlink-web", lifespan=lifespan)
    app.state.config = resolved_config
    app.state.manager = manager
    app.state.ws_manager = ws_manager
    app.state.pipelines = resolved_pipelines
    app.state.hls_manager = resolved_hls_manager

    app.include_router(api_router)
    app.include_router(media_router)
    app.include_router(ws_router)

    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_spa(full_path: str) -> Response:
        normalized = full_path.lstrip("/")
        if normalized in _RESERVED_EXACT or normalized.startswith(_RESERVED_PREFIXES):
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not Found")

        if normalized:
            candidate = (resolved_static_dir / normalized).resolve()
            if not candidate.is_relative_to(resolved_static_dir):
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not Found")
            if candidate != resolved_static_dir and candidate.is_file():
                return FileResponse(candidate)

        index_file = resolved_static_dir / "index.html"
        if index_file.is_file():
            return FileResponse(index_file)
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not Found")

    return app
