"""StreamManager lifecycle, quick-play, and per-viewer session management."""

from __future__ import annotations

import asyncio
import logging
import threading
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from streamlink_web.config import AppConfig
from streamlink_web.models import (
    AppState,
    CreateStreamRequest,
    PersistedStream,
    PlayerMode,
    QuickPlayRequest,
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
    StreamOfflineError,
)
from streamlink_web.ws import ConnectionManager

logger = logging.getLogger(__name__)


def _close_opened_safely(opened: OpenedStream) -> None:
    try:
        opened.close()
    except Exception:
        logger.debug("Ignoring error while closing stream descriptor", exc_info=True)


@dataclass(slots=True, eq=False)
class ViewerSession:
    """Active per-viewer Streamlink session and its lifecycle cleanup handle."""

    opened: OpenedStream
    pipeline: StreamPipeline
    stop_event: threading.Event
    _entry: _StreamEntry
    _manager: StreamManager
    _closed: bool = False
    _close_task: asyncio.Task[None] | None = None

    async def _close_and_broadcast(self) -> None:
        try:
            await asyncio.to_thread(_close_opened_safely, self.opened)
        finally:
            await self._manager._broadcast_entry_if_present(self._entry)

    async def aclose(self) -> None:
        """Idempotently stop streaming, close ``OpenedStream`` off-loop, and broadcast count."""
        if not self._closed:
            self._closed = True
            self.stop_event.set()
            self._entry.active_viewers.discard(self)
            task = asyncio.create_task(self._close_and_broadcast())
            self._close_task = task
            self._manager._track_closing_task(task)

        if self._close_task is not None:
            await asyncio.shield(self._close_task)


@dataclass(slots=True)
class _StreamEntry:
    """In-memory runtime and persisted state for a favorite or ephemeral stream."""

    id: str
    name: str
    url: str
    quality: str
    pipeline: str
    is_favorite: bool = True
    is_offline: bool = False
    last_metadata: StreamMetadata | None = None
    name_is_auto: bool = False
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    active_viewers: set[ViewerSession] = field(default_factory=set)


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


class StreamManager:
    """Orchestrates stream bookmarks, quick-play entries, viewer sessions, and WebSocket events."""

    def __init__(
        self,
        config: AppConfig,
        store: StateStore,
        client: StreamlinkClient,
        pipelines: PipelineRegistry,
        ws_manager: ConnectionManager,
        on_stream_invalidated: Callable[[str], Awaitable[None]] | None = None,
    ) -> None:
        self._config = config
        self._store = store
        self._client = client
        self._pipelines = pipelines
        self._ws_manager = ws_manager
        self._on_stream_invalidated = on_stream_invalidated

        self._entries: dict[str, _StreamEntry] = {}
        self._persist_lock = asyncio.Lock()
        self._broadcast_lock = asyncio.Lock()
        self._shutting_down = False
        self._closing_tasks: set[asyncio.Task[None]] = set()

    def set_stream_invalidated_hook(
        self,
        hook: Callable[[str], Awaitable[None]] | None,
    ) -> None:
        """Set or replace the async callback invoked when a stream is deleted or its URL changes."""
        self._on_stream_invalidated = hook

    def resolve_effective_quality(self, stream_id: str, quality: str | None = None) -> str:
        """Resolve the effective quality for ``stream_id``, raising ``KeyError`` if missing."""
        entry = self._require_entry(stream_id)
        return _normalize_quality(quality, entry.quality)

    async def startup(self) -> None:
        """Load persisted favorite streams without probing upstream URLs."""
        self._shutting_down = False
        state = await self._store.load()
        self._entries.clear()

        for persisted in state.streams:
            entry = _StreamEntry(
                id=persisted.id,
                name=persisted.name,
                url=persisted.url,
                quality=persisted.quality,
                pipeline=persisted.pipeline,
                is_favorite=True,
                is_offline=persisted.is_offline,
                last_metadata=persisted.last_metadata,
            )
            self._entries[entry.id] = entry

    async def shutdown(self) -> None:
        """Close all active viewer sessions cleanly without modifying persisted favorites."""
        self._shutting_down = True
        viewers: list[ViewerSession] = []
        for entry in list(self._entries.values()):
            viewers.extend(list(entry.active_viewers))

        if viewers:
            results = await asyncio.gather(
                *(viewer.aclose() for viewer in viewers),
                return_exceptions=True,
            )
            for result in results:
                if isinstance(result, BaseException) and not isinstance(
                    result, asyncio.CancelledError
                ):
                    logger.warning("Error closing viewer session during shutdown: %s", result)

        while self._closing_tasks:
            pending = list(self._closing_tasks)
            await asyncio.gather(*pending, return_exceptions=True)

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
            probed_url = entry.url
            try:
                metadata = await self._client.probe(probed_url)
            except StreamOfflineError:
                await self._mark_offline_locked(
                    stream_id,
                    entry,
                    probed_url,
                    log_persist_error=True,
                )
                raise
            if self._shutting_down or self._entries.get(stream_id) is not entry:
                if self._shutting_down:
                    raise RuntimeError("StreamManager is shutting down")
                raise KeyError(stream_id)
            await self._apply_and_persist_metadata(entry, metadata)
            return await self._broadcast_entry(entry)

    async def create_favorite(self, req: CreateStreamRequest) -> StreamView:
        """Create a persisted favorite stream without probing upstream."""
        if self._shutting_down:
            raise RuntimeError("StreamManager is shutting down")

        pipeline_name = (
            req.pipeline
            if "pipeline" in req.model_fields_set
            else self._config.default_pipeline
        )
        self._require_pipeline(pipeline_name)
        raw_quality = (
            req.quality
            if "quality" in req.model_fields_set
            else self._config.default_quality
        )
        quality = _normalize_quality(raw_quality, self._config.default_quality)

        entry = _StreamEntry(
            id=self._generate_id(),
            name=req.name or _default_name(req.url),
            url=req.url,
            quality=quality,
            pipeline=pipeline_name,
            is_favorite=True,
        )
        async with entry.lock:
            if self._shutting_down:
                raise RuntimeError("StreamManager is shutting down")
            self._entries[entry.id] = entry
            try:
                await self._persist()
            except BaseException:
                self._entries.pop(entry.id, None)
                raise

            return await self._broadcast_entry(entry)

    async def update_stream(self, stream_id: str, req: UpdateStreamRequest) -> StreamView:
        """Update stream settings without disconnecting active viewer sessions."""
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

            self._require_pipeline(new_pipeline)

            url_changed = new_url != entry.url
            was_favorite = entry.is_favorite

            prev_name = entry.name
            prev_name_is_auto = entry.name_is_auto
            prev_url = entry.url
            prev_quality = entry.quality
            prev_pipeline = entry.pipeline
            prev_is_favorite = entry.is_favorite
            prev_is_offline = entry.is_offline
            prev_last_metadata = entry.last_metadata

            entry.name = new_name
            if req.name is not None:
                entry.name_is_auto = False
            entry.url = new_url
            entry.quality = new_quality
            entry.pipeline = new_pipeline
            entry.is_favorite = new_is_favorite
            if url_changed:
                entry.is_offline = False
                entry.last_metadata = None

            if was_favorite or entry.is_favorite:
                try:
                    await self._persist()
                except BaseException:
                    entry.name = prev_name
                    entry.name_is_auto = prev_name_is_auto
                    entry.url = prev_url
                    entry.quality = prev_quality
                    entry.pipeline = prev_pipeline
                    entry.is_favorite = prev_is_favorite
                    entry.is_offline = prev_is_offline
                    entry.last_metadata = prev_last_metadata
                    raise

            if url_changed and self._on_stream_invalidated is not None:
                await self._on_stream_invalidated(stream_id)

            return await self._broadcast_entry(entry)

    async def delete_stream(self, stream_id: str) -> None:
        """Close all active viewer sessions and remove the stream permanently."""
        entry = self._require_entry(stream_id)
        async with entry.lock:
            if self._entries.get(stream_id) is not entry:
                raise KeyError(stream_id)

            was_favorite = entry.is_favorite
            self._entries.pop(stream_id, None)
            viewers = list(entry.active_viewers)

            if self._on_stream_invalidated is not None:
                await self._on_stream_invalidated(stream_id)

            if viewers:
                await asyncio.gather(
                    *(viewer.aclose() for viewer in viewers),
                    return_exceptions=True,
                )
            if was_favorite:
                await self._persist()
            await self._broadcast_deleted(stream_id)

    async def quick_play(self, req: QuickPlayRequest) -> StreamView:
        """Create an ephemeral non-persisted stream without probing upstream."""
        if self._shutting_down:
            raise RuntimeError("StreamManager is shutting down")
        pipeline_name = self._config.default_pipeline
        self._require_pipeline(pipeline_name)
        quality = _normalize_quality(req.quality, self._config.default_quality)

        name_is_auto = req.name is None
        name = req.name if req.name is not None else _default_name(req.url)

        entry = _StreamEntry(
            id=self._generate_id(),
            name=name,
            url=req.url,
            quality=quality,
            pipeline=pipeline_name,
            is_favorite=False,
            name_is_auto=name_is_auto,
        )
        async with entry.lock:
            if self._shutting_down:
                raise RuntimeError("StreamManager is shutting down")
            self._entries[entry.id] = entry
            return await self._broadcast_entry(entry)

    async def open_viewer_stream(
        self,
        stream_id: str,
        quality: str | None = None,
    ) -> ViewerSession:
        """Open a dedicated Streamlink session for a single HTTP viewer."""
        if self._shutting_down:
            raise RuntimeError("StreamManager is shutting down")
        entry = self._require_entry(stream_id)
        url = entry.url
        target_quality = _normalize_quality(quality, entry.quality)
        pipeline = self._require_pipeline(entry.pipeline)

        try:
            opened = await self._open_stream_with_cancel(url, target_quality)
        except StreamOfflineError:
            await self._mark_offline(stream_id, entry, url)
            raise
        except QualityNotAvailableError as exc:
            await self._refresh_metadata_on_quality_error(stream_id, entry, url, exc.metadata)
            raise

        viewer_created = False
        try:
            async with entry.lock:
                if self._shutting_down:
                    raise RuntimeError("StreamManager is shutting down")
                if self._entries.get(stream_id) is not entry:
                    raise KeyError(stream_id)

                if entry.url == url:
                    await self._apply_and_persist_metadata(entry, opened.metadata)
                if self._shutting_down:
                    raise RuntimeError("StreamManager is shutting down")
                if self._entries.get(stream_id) is not entry:
                    raise KeyError(stream_id)

                viewer = ViewerSession(
                    opened=opened,
                    pipeline=pipeline,
                    stop_event=threading.Event(),
                    _entry=entry,
                    _manager=self,
                )
                viewer_created = True
                entry.active_viewers.add(viewer)
                try:
                    await self._broadcast_entry(entry)
                except BaseException:
                    await viewer.aclose()
                    raise
                return viewer
        except BaseException:
            if not viewer_created:
                await self._close_opened_off_loop(opened)
            raise

    async def _open_stream_with_cancel(self, url: str, target_quality: str) -> OpenedStream:
        cancel_flag = threading.Event()
        state_lock = threading.Lock()
        late_stream: list[OpenedStream] = []

        def _open_with_cancel() -> OpenedStream | None:
            stream = self._client.open_stream(url, target_quality)
            with state_lock:
                if cancel_flag.is_set():
                    should_close = True
                else:
                    late_stream.append(stream)
                    should_close = False
            if should_close:
                _close_opened_safely(stream)
                return None
            return stream

        try:
            opened = await asyncio.wait_for(
                asyncio.to_thread(_open_with_cancel),
                timeout=self._config.probe_timeout_seconds,
            )
        except (TimeoutError, asyncio.CancelledError):
            to_close: OpenedStream | None = None
            with state_lock:
                cancel_flag.set()
                if late_stream:
                    to_close = late_stream.pop()
            if to_close is not None:
                self._schedule_close_opened(to_close)
            raise

        if opened is None:
            raise RuntimeError("Stream open was cancelled")
        return opened

    async def _mark_offline(
        self,
        stream_id: str,
        entry: _StreamEntry,
        expected_url: str,
    ) -> None:
        async with entry.lock:
            await self._mark_offline_locked(
                stream_id,
                entry,
                expected_url,
                log_persist_error=True,
            )

    async def _mark_offline_locked(
        self,
        stream_id: str,
        entry: _StreamEntry,
        expected_url: str,
        *,
        log_persist_error: bool = False,
    ) -> None:
        if (
            self._shutting_down
            or self._entries.get(stream_id) is not entry
            or entry.url != expected_url
        ):
            return
        if entry.is_offline:
            return
        entry.is_offline = True
        if entry.is_favorite:
            try:
                await self._persist()
            except Exception:
                entry.is_offline = False
                if log_persist_error:
                    logger.warning(
                        "Failed to persist offline state for stream %s",
                        stream_id,
                        exc_info=True,
                    )
                    return
                raise
        if self._shutting_down or self._entries.get(stream_id) is not entry:
            return
        await self._broadcast_entry(entry)

    async def _refresh_metadata_on_quality_error(
        self,
        stream_id: str,
        entry: _StreamEntry,
        opened_url: str,
        metadata: StreamMetadata | None,
    ) -> None:
        async with entry.lock:
            if (
                self._shutting_down
                or self._entries.get(stream_id) is not entry
                or entry.url != opened_url
            ):
                return
            if metadata is not None:
                try:
                    await self._apply_and_persist_metadata(entry, metadata)
                except Exception:
                    logger.warning(
                        "Failed to persist metadata refresh for stream %s",
                        stream_id,
                        exc_info=True,
                    )
                    return
            elif entry.is_offline:
                entry.is_offline = False
                if entry.is_favorite:
                    try:
                        await self._persist()
                    except Exception:
                        entry.is_offline = True
                        logger.warning(
                            "Failed to persist online state for stream %s",
                            stream_id,
                            exc_info=True,
                        )
                        return
            else:
                return
            if self._shutting_down or self._entries.get(stream_id) is not entry:
                return
            await self._broadcast_entry(entry)

    def _track_closing_task(self, task: asyncio.Task[None]) -> None:
        self._closing_tasks.add(task)
        task.add_done_callback(self._closing_tasks.discard)

    def _schedule_close_opened(self, opened: OpenedStream) -> asyncio.Task[None]:
        task = asyncio.create_task(asyncio.to_thread(_close_opened_safely, opened))
        self._track_closing_task(task)
        return task

    async def _close_opened_off_loop(self, opened: OpenedStream) -> None:
        await asyncio.shield(self._schedule_close_opened(opened))

    async def _apply_and_persist_metadata(
        self,
        entry: _StreamEntry,
        metadata: StreamMetadata,
    ) -> None:
        prev_name = entry.name
        prev_name_is_auto = entry.name_is_auto
        prev_is_offline = entry.is_offline
        prev_last_metadata = entry.last_metadata

        self._apply_metadata(entry, metadata)
        entry.is_offline = False
        if entry.is_favorite:
            try:
                await self._persist()
            except BaseException:
                entry.name = prev_name
                entry.name_is_auto = prev_name_is_auto
                entry.is_offline = prev_is_offline
                entry.last_metadata = prev_last_metadata
                raise

    def _apply_metadata(self, entry: _StreamEntry, metadata: StreamMetadata) -> None:
        entry.last_metadata = metadata
        if entry.name_is_auto and metadata.author:
            author = metadata.author.strip()
            if author:
                entry.name = author
                entry.name_is_auto = False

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
        return StreamView(
            id=entry.id,
            name=entry.name,
            url=entry.url,
            quality=entry.quality,
            pipeline=entry.pipeline,
            is_favorite=entry.is_favorite,
            viewer_count=len(entry.active_viewers),
            player_mode=self._resolve_player_mode(entry.pipeline),
            is_offline=entry.is_offline,
            last_metadata=entry.last_metadata,
        )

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
                        is_offline=entry.is_offline,
                        last_metadata=entry.last_metadata,
                    )
                    for entry in self._entries.values()
                    if entry.is_favorite
                ]
            )
            await self._store.save(state)

    async def _broadcast_entry(self, entry: _StreamEntry) -> StreamView:
        async with self._broadcast_lock:
            view = self._build_view(entry)
            if not self._shutting_down and self._entries.get(entry.id) is entry:
                event = WsStreamUpdatedEvent(stream=view)
                await self._ws_manager.broadcast(event.model_dump(mode="json"))
            return view

    async def _broadcast_entry_if_present(self, entry: _StreamEntry) -> None:
        try:
            await self._broadcast_entry(entry)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning(
                "Error broadcasting viewer count update for stream %s",
                entry.id,
                exc_info=True,
            )

    async def _broadcast_deleted(self, stream_id: str) -> None:
        async with self._broadcast_lock:
            if self._shutting_down:
                return
            event = WsStreamDeletedEvent(stream_id=stream_id)
            await self._ws_manager.broadcast(event.model_dump(mode="json"))
