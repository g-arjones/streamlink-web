"""StreamManager lifecycle, state restoration, quick-play, and broadcaster orchestration."""

import asyncio
import logging
import uuid
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from streamlink_web.broadcaster import StreamBroadcaster
from streamlink_web.config import AppConfig
from streamlink_web.models import (
    AppState,
    CreateStreamRequest,
    DesiredState,
    PersistedStream,
    PlayerMode,
    QuickPlayRequest,
    RuntimeState,
    StreamMetadata,
    StreamView,
    UpdateStreamRequest,
    WsStreamDeletedEvent,
    WsStreamUpdatedEvent,
)
from streamlink_web.pipelines.base import PipelineRegistry, StreamPipeline
from streamlink_web.store import StateStore
from streamlink_web.streamlink_client import (
    OpenedStream,
    QualityNotAvailableError,
    StreamlinkClient,
)
from streamlink_web.ws import ConnectionManager

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class _StreamEntry:
    """In-memory runtime and persisted state for a managed or ephemeral stream."""

    id: str
    name: str
    url: str
    quality: str
    pipeline: str
    desired_state: DesiredState = "stopped"
    runtime_state: RuntimeState = "stopped"
    is_favorite: bool = True
    error_message: str | None = None
    last_metadata: StreamMetadata | None = None
    broadcaster: StreamBroadcaster | None = None
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


def _default_name(url: str, metadata: StreamMetadata | None = None) -> str:
    """Resolve a human-readable default name from probed author or URL host/path."""
    if metadata is not None and metadata.author:
        author = metadata.author.strip()
        if author:
            return author
    parsed = urlsplit(url)
    if parsed.hostname:
        return parsed.hostname
    path = parsed.path.strip("/")
    return path or url


def _normalize_quality(quality: str | None, fallback: str) -> str:
    """Return stripped quality or ``fallback`` if ``None`` or blank."""
    if quality is None:
        return fallback
    cleaned = quality.strip()
    return cleaned or fallback


def _validate_quality(quality: str, available_qualities: list[str]) -> None:
    """Validate requested quality against probed qualities, always allowing best/worst."""
    if quality in {"best", "worst"} or quality in available_qualities:
        return
    raise QualityNotAvailableError(quality, available_qualities)


class StreamManager:
    """Orchestrates stream state, persistence, lazy broadcasters, and WebSocket events."""

    def __init__(
        self,
        config: AppConfig,
        store: StateStore,
        client: StreamlinkClient,
        pipelines: PipelineRegistry,
        ws_manager: ConnectionManager,
    ) -> None:
        self._config = config
        self._store = store
        self._client = client
        self._pipelines = pipelines
        self._ws_manager = ws_manager

        self._entries: dict[str, _StreamEntry] = {}
        self._persist_lock = asyncio.Lock()
        self._broadcast_lock = asyncio.Lock()
        self._shutting_down = False

    async def startup(self) -> None:
        """Load persisted favorites and restore streams with ``desired_state == 'running'``."""
        self._shutting_down = False
        state = await self._store.load()
        self._entries.clear()

        to_restore: list[_StreamEntry] = []
        for persisted in state.streams:
            entry = _StreamEntry(
                id=persisted.id,
                name=persisted.name,
                url=persisted.url,
                quality=persisted.quality,
                pipeline=persisted.pipeline,
                desired_state=persisted.desired_state,
                runtime_state="stopped",
                is_favorite=True,
                last_metadata=persisted.last_metadata,
            )
            self._entries[entry.id] = entry
            if entry.desired_state == "running":
                to_restore.append(entry)

        if to_restore:
            results = await asyncio.gather(*(self._restore_entry(entry) for entry in to_restore))
            if not self._shutting_down and any(results):
                await self._persist()

    async def shutdown(self) -> None:
        """Close all active broadcasters cleanly without modifying persisted ``desired_state``."""
        self._shutting_down = True
        broadcasters: list[StreamBroadcaster] = []
        for entry in list(self._entries.values()):
            if entry.broadcaster is not None:
                broadcasters.append(entry.broadcaster)
                entry.broadcaster = None

        if broadcasters:
            results = await asyncio.gather(
                *(bc.close() for bc in broadcasters),
                return_exceptions=True,
            )
            for result in results:
                if isinstance(result, BaseException) and not isinstance(
                    result, asyncio.CancelledError
                ):
                    logger.warning("Error closing broadcaster during shutdown: %s", result)

    def list_streams(self) -> list[StreamView]:
        """Return ``StreamView`` snapshots for all favorites and active quick-play streams."""
        return [self._build_view(entry) for entry in self._entries.values()]

    def get_stream(self, stream_id: str) -> StreamView | None:
        """Return a ``StreamView`` for ``stream_id``, or ``None`` if not found."""
        entry = self._entries.get(stream_id)
        return self._build_view(entry) if entry is not None else None

    async def probe_url(self, url: str) -> StreamMetadata:
        """Probe an arbitrary stream URL via ``StreamlinkClient``."""
        return await self._client.probe(url)

    async def probe_stream(self, stream_id: str) -> StreamView:
        """Refresh cached metadata and available qualities for a managed stream."""
        entry = self._require_entry(stream_id)
        async with entry.lock:
            if self._shutting_down:
                raise RuntimeError("StreamManager is shutting down")
            if self._entries.get(stream_id) is not entry:
                raise KeyError(stream_id)
            metadata = await self._client.probe(entry.url)
            if self._shutting_down or self._entries.get(stream_id) is not entry:
                if self._shutting_down:
                    raise RuntimeError("StreamManager is shutting down")
                raise KeyError(stream_id)
            entry.last_metadata = metadata
            if entry.is_favorite:
                await self._persist()
            view = self._build_view(entry)
            await self._broadcast_view(view)
            return view

    async def create_favorite(self, req: CreateStreamRequest) -> StreamView:
        """Create a persisted favorite stream, optionally probing and starting it immediately."""
        if self._shutting_down:
            raise RuntimeError("StreamManager is shutting down")

        pipeline_name = (
            req.pipeline
            if "pipeline" in req.model_fields_set
            else self._config.default_pipeline
        )
        pipeline = self._require_pipeline(pipeline_name)
        raw_quality = (
            req.quality
            if "quality" in req.model_fields_set
            else self._config.default_quality
        )
        quality = _normalize_quality(raw_quality, self._config.default_quality)

        metadata: StreamMetadata | None = None
        if req.start:
            metadata = await self._client.probe(req.url)
            _validate_quality(quality, metadata.available_qualities)

        if self._shutting_down:
            raise RuntimeError("StreamManager is shutting down")

        entry = _StreamEntry(
            id=self._generate_id(),
            name=req.name or _default_name(req.url, metadata),
            url=req.url,
            quality=quality,
            pipeline=pipeline_name,
            desired_state="running" if req.start else "stopped",
            runtime_state="running" if req.start else "stopped",
            is_favorite=True,
            last_metadata=metadata,
        )
        async with entry.lock:
            if self._shutting_down:
                raise RuntimeError("StreamManager is shutting down")
            if req.start:
                entry.broadcaster = self._create_broadcaster(entry, pipeline)

            self._entries[entry.id] = entry
            try:
                await self._persist()
            except BaseException:
                bc = entry.broadcaster
                entry.broadcaster = None
                self._entries.pop(entry.id, None)
                if bc is not None:
                    await bc.close()
                raise

            view = self._build_view(entry)
            await self._broadcast_view(view)
            return view

    async def update_stream(self, stream_id: str, req: UpdateStreamRequest) -> StreamView:
        """Update stream settings, resetting active broadcasters when transport fields change."""
        entry = self._require_entry(stream_id)
        async with entry.lock:
            if self._shutting_down:
                raise RuntimeError("StreamManager is shutting down")
            if self._entries.get(stream_id) is not entry:
                raise KeyError(stream_id)

            new_name = req.name if req.name is not None else entry.name
            new_url = req.url if req.url is not None else entry.url
            new_quality = _normalize_quality(req.quality, entry.quality)
            new_pipeline = req.pipeline if req.pipeline is not None else entry.pipeline
            new_is_favorite = (
                req.is_favorite if req.is_favorite is not None else entry.is_favorite
            )

            pipeline_obj = self._require_pipeline(new_pipeline)

            url_changed = new_url != entry.url
            quality_changed = new_quality != entry.quality
            pipeline_changed = new_pipeline != entry.pipeline
            transport_changed = url_changed or quality_changed or pipeline_changed
            is_running = entry.runtime_state == "running" and entry.broadcaster is not None

            metadata: StreamMetadata | None = None
            if is_running and transport_changed:
                if url_changed or quality_changed:
                    metadata = await self._client.probe(new_url)
                    if self._shutting_down:
                        raise RuntimeError("StreamManager is shutting down")
                    _validate_quality(new_quality, metadata.available_qualities)

                old_bc = entry.broadcaster
                entry.broadcaster = None
                if old_bc is not None:
                    await old_bc.close()
                if self._shutting_down:
                    raise RuntimeError("StreamManager is shutting down")

            was_favorite = entry.is_favorite
            entry.name = new_name
            entry.url = new_url
            entry.quality = new_quality
            entry.pipeline = new_pipeline
            entry.is_favorite = new_is_favorite

            if is_running and transport_changed:
                if metadata is not None:
                    entry.last_metadata = metadata
                entry.error_message = None
                entry.broadcaster = self._create_broadcaster(entry, pipeline_obj)
            elif url_changed:
                entry.last_metadata = None
                entry.error_message = None

            if was_favorite or entry.is_favorite:
                await self._persist()

            view = self._build_view(entry)
            await self._broadcast_view(view)
            return view

    async def delete_stream(self, stream_id: str) -> None:
        """Stop any active broadcaster and remove the stream permanently."""
        entry = self._require_entry(stream_id)
        async with entry.lock:
            if self._entries.get(stream_id) is not entry:
                raise KeyError(stream_id)

            was_favorite = entry.is_favorite
            bc = entry.broadcaster
            entry.broadcaster = None
            self._entries.pop(stream_id, None)

            if bc is not None:
                await bc.close()
            if was_favorite:
                await self._persist()
            await self._broadcast_deleted(stream_id)

    async def start_stream(self, stream_id: str, quality: str | None = None) -> StreamView:
        """Probe a stream, validate quality, and arm a lazy ``StreamBroadcaster``."""
        entry = self._require_entry(stream_id)
        async with entry.lock:
            if self._shutting_down:
                raise RuntimeError("StreamManager is shutting down")
            if self._entries.get(stream_id) is not entry:
                raise KeyError(stream_id)

            target_quality = _normalize_quality(quality, entry.quality)
            if (
                entry.runtime_state == "running"
                and entry.broadcaster is not None
                and target_quality == entry.quality
            ):
                return self._build_view(entry)

            pipeline = self._require_pipeline(entry.pipeline)
            prev_runtime = entry.runtime_state
            prev_error = entry.error_message
            entry.runtime_state = "starting"
            entry.error_message = None
            try:
                metadata = await self._client.probe(entry.url)
                if self._shutting_down:
                    raise RuntimeError("StreamManager is shutting down")
                _validate_quality(target_quality, metadata.available_qualities)
            except Exception:
                entry.runtime_state = prev_runtime
                entry.error_message = prev_error
                raise

            old_bc = entry.broadcaster
            entry.broadcaster = None
            if old_bc is not None:
                await old_bc.close()
            if self._shutting_down:
                entry.runtime_state = prev_runtime
                entry.error_message = prev_error
                raise RuntimeError("StreamManager is shutting down")

            entry.quality = target_quality
            entry.desired_state = "running"
            entry.runtime_state = "running"
            entry.error_message = None
            entry.last_metadata = metadata
            entry.broadcaster = self._create_broadcaster(entry, pipeline)

            if entry.is_favorite:
                await self._persist()

            view = self._build_view(entry)
            await self._broadcast_view(view)
            return view

    async def stop_stream(self, stream_id: str) -> StreamView | None:
        """Stop a stream, closing its broadcaster and removing ephemeral quick-play entries."""
        entry = self._require_entry(stream_id)
        async with entry.lock:
            if self._entries.get(stream_id) is not entry:
                raise KeyError(stream_id)

            bc = entry.broadcaster
            entry.broadcaster = None

            if not entry.is_favorite:
                self._entries.pop(stream_id, None)
                if bc is not None:
                    await bc.close()
                await self._broadcast_deleted(stream_id)
                return None

            entry.desired_state = "stopped"
            entry.runtime_state = "stopped"
            entry.error_message = None
            if bc is not None:
                await bc.close()

            await self._persist()
            view = self._build_view(entry)
            await self._broadcast_view(view)
            return view

    async def quick_play(self, req: QuickPlayRequest) -> StreamView:
        """Start an ephemeral non-persisted stream for immediate playback."""
        if self._shutting_down:
            raise RuntimeError("StreamManager is shutting down")
        pipeline_name = self._config.default_pipeline
        pipeline = self._require_pipeline(pipeline_name)
        quality = _normalize_quality(req.quality, self._config.default_quality)

        metadata = await self._client.probe(req.url)
        _validate_quality(quality, metadata.available_qualities)
        if self._shutting_down:
            raise RuntimeError("StreamManager is shutting down")

        entry = _StreamEntry(
            id=self._generate_id(),
            name=_default_name(req.url, metadata),
            url=req.url,
            quality=quality,
            pipeline=pipeline_name,
            desired_state="running",
            runtime_state="running",
            is_favorite=False,
            last_metadata=metadata,
        )
        async with entry.lock:
            if self._shutting_down:
                raise RuntimeError("StreamManager is shutting down")
            entry.broadcaster = self._create_broadcaster(entry, pipeline)
            self._entries[entry.id] = entry
            view = self._build_view(entry)
            await self._broadcast_view(view)
            return view

    def get_broadcaster(self, stream_id: str) -> tuple[StreamBroadcaster, StreamPipeline]:
        """Return the active broadcaster and pipeline for a running stream."""
        entry = self._require_entry(stream_id)
        if entry.runtime_state != "running" or entry.broadcaster is None:
            raise RuntimeError(
                f"Stream '{stream_id}' is not running (state: {entry.runtime_state})"
            )
        return entry.broadcaster, self._pipelines.get(entry.pipeline)

    def _require_entry(self, stream_id: str) -> _StreamEntry:
        entry = self._entries.get(stream_id)
        if entry is None:
            raise KeyError(stream_id)
        return entry

    def _require_pipeline(self, name: str) -> StreamPipeline:
        try:
            return self._pipelines.get(name)
        except KeyError as exc:
            raise ValueError(f"Unknown pipeline: {name}") from exc

    def _resolve_player_mode(self, pipeline_name: str) -> PlayerMode:
        try:
            return self._pipelines.get(pipeline_name).player_mode
        except KeyError:
            return "mpegts"

    def _generate_id(self) -> str:
        stream_id = uuid.uuid4().hex[:12]
        while stream_id in self._entries:
            stream_id = uuid.uuid4().hex[:12]
        return stream_id

    def _build_view(self, entry: _StreamEntry) -> StreamView:
        viewer_count = entry.broadcaster.viewer_count if entry.broadcaster is not None else 0
        return StreamView(
            id=entry.id,
            name=entry.name,
            url=entry.url,
            quality=entry.quality,
            pipeline=entry.pipeline,
            desired_state=entry.desired_state,
            runtime_state=entry.runtime_state,
            is_favorite=entry.is_favorite,
            viewer_count=viewer_count,
            error_message=entry.error_message,
            player_mode=self._resolve_player_mode(entry.pipeline),
            last_metadata=entry.last_metadata,
        )

    def _create_broadcaster(
        self,
        entry: _StreamEntry,
        pipeline: StreamPipeline,
    ) -> StreamBroadcaster:
        url = entry.url
        quality = entry.quality

        def open_fn() -> OpenedStream:
            return self._client.open_stream(url, quality)

        broadcaster_ref: list[StreamBroadcaster] = []

        async def on_viewer_count_change(_count: int) -> None:
            if self._shutting_down or not broadcaster_ref:
                return
            bc = broadcaster_ref[0]
            async with self._broadcast_lock:
                if (
                    self._shutting_down
                    or self._entries.get(entry.id) is not entry
                    or entry.broadcaster is not bc
                ):
                    return
                event = WsStreamUpdatedEvent(stream=self._build_view(entry))
                await self._ws_manager.broadcast(event.model_dump(mode="json"))

        async def on_stream_error(message: str) -> None:
            if self._shutting_down or not broadcaster_ref:
                return
            bc = broadcaster_ref[0]
            async with entry.lock:
                if (
                    self._shutting_down
                    or self._entries.get(entry.id) is not entry
                    or entry.broadcaster is not bc
                ):
                    return
                entry.broadcaster = None
                entry.runtime_state = "error"
                entry.error_message = message
                await bc.close()
                await self._broadcast_view(self._build_view(entry))

        bc = StreamBroadcaster(
            pipeline=pipeline,
            open_fn=open_fn,
            idle_grace_seconds=self._config.idle_disconnect_grace_seconds,
            subscriber_queue_size=self._config.subscriber_queue_size,
            midstream_retry_attempts=self._config.midstream_retry_attempts,
            midstream_retry_delay_seconds=self._config.midstream_retry_delay_seconds,
            on_viewer_count_change=on_viewer_count_change,
            on_stream_error=on_stream_error,
        )
        broadcaster_ref.append(bc)
        return bc

    async def _restore_entry(self, entry: _StreamEntry) -> bool:
        async with entry.lock:
            if self._shutting_down or self._entries.get(entry.id) is not entry:
                return False
            entry.runtime_state = "starting"
            try:
                pipeline = self._require_pipeline(entry.pipeline)
                metadata = await self._client.probe(entry.url)
                if self._shutting_down or self._entries.get(entry.id) is not entry:
                    entry.runtime_state = "stopped"
                    entry.broadcaster = None
                    return False
                _validate_quality(entry.quality, metadata.available_qualities)
            except Exception as exc:
                if self._shutting_down or self._entries.get(entry.id) is not entry:
                    entry.runtime_state = "stopped"
                    entry.broadcaster = None
                    return False
                entry.runtime_state = "error"
                entry.error_message = str(exc) or type(exc).__name__
                entry.broadcaster = None
                return False

            entry.last_metadata = metadata
            entry.runtime_state = "running"
            entry.error_message = None
            entry.broadcaster = self._create_broadcaster(entry, pipeline)
            return True

    async def _persist(self) -> None:
        async with self._persist_lock:
            state = AppState(
                streams=[
                    PersistedStream(
                        id=entry.id,
                        name=entry.name,
                        url=entry.url,
                        quality=entry.quality,
                        pipeline=entry.pipeline,
                        desired_state=entry.desired_state,
                        last_metadata=entry.last_metadata,
                    )
                    for entry in self._entries.values()
                    if entry.is_favorite
                ]
            )
            await self._store.save(state)

    async def _broadcast_view(self, view: StreamView) -> None:
        async with self._broadcast_lock:
            if self._shutting_down:
                return
            event = WsStreamUpdatedEvent(stream=view)
            await self._ws_manager.broadcast(event.model_dump(mode="json"))

    async def _broadcast_deleted(self, stream_id: str) -> None:
        async with self._broadcast_lock:
            if self._shutting_down:
                return
            event = WsStreamDeletedEvent(stream_id=stream_id)
            await self._ws_manager.broadcast(event.model_dump(mode="json"))
