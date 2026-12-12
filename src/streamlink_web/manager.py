"""StreamManager lifecycle, quick-play, and per-viewer session management."""

from __future__ import annotations

import asyncio
import logging
import threading
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from urllib.parse import urlsplit

from streamlink_web.config import AppConfig
from streamlink_web.models import (
    MAX_CHANNEL,
    AppState,
    CreateStreamRequest,
    PersistedStream,
    PlayerMode,
    QuickPlayRequest,
    StreamMetadata,
    StreamView,
    UpdateStreamRequest,
    WsSnapshotEvent,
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
    channel_number: int | None = None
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

        # Keep explicit assignments, filling legacy gaps in original file order.
        reserved = {s.channel_number for s in state.streams if s.channel_number is not None}
        available = (n for n in range(1, MAX_CHANNEL + 1) if n not in reserved)
        used: set[int] = set()
        migrated = False
        for persisted in state.streams:
            number = persisted.channel_number
            if number is None or number in used:
                number = next(available, None)
                if number is None:
                    raise ValueError("Too many favorites for the available channel numbers")
                migrated = True
            used.add(number)
            entry = _StreamEntry(
                id=persisted.id,
                channel_number=number,
                name=persisted.name,
                url=persisted.url,
                quality=persisted.quality,
                pipeline=persisted.pipeline,
                is_favorite=True,
                is_offline=persisted.is_offline,
                last_metadata=persisted.last_metadata,
            )
            self._entries[entry.id] = entry
        if migrated:
            await self._persist()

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
        return sorted(
            (self._build_view(entry) for entry in self._entries.values()),
            key=lambda view: view.channel_number or 0,
        )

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
            async with self._persist_lock:
                channels = self._plan_channels(entry, req.channel_number)
                entry.channel_number = channels[entry.id]
                if len(channels) > 1:
                    # Publish the incoming owner together with the shifted entries.
                    await self._save_locked(channels, entry)
                    self._entries[entry.id] = entry
                else:
                    self._entries[entry.id] = entry
                    try:
                        await self._save_locked(channels)
                    except BaseException:
                        self._entries.pop(entry.id, None)
                        raise

            return await self._broadcast_entry(entry, snapshot=len(channels) > 1)

    def _plan_channels(
        self, entry: _StreamEntry, requested: int | None
    ) -> dict[str, int]:
        """Plan a single contiguous shift, treating the edited slot as vacant."""
        occupied = {
            other.channel_number: other.id
            for other in self._entries.values()
            if other is not entry and other.channel_number is not None
        }
        if requested is None:
            requested = max(occupied, default=0) + 1
            if requested > MAX_CHANNEL:
                requested = next((n for n in range(1, MAX_CHANNEL + 1) if n not in occupied), 0)
                if not requested:
                    raise ValueError("All channel numbers are in use")
        changes = {entry.id: requested}
        while requested in occupied:
            if requested == MAX_CHANNEL:
                raise ValueError("Cannot shift channels past 9999. Choose another number.")
            changes[occupied[requested]] = requested + 1
            requested += 1
        return changes

    async def update_stream(self, stream_id: str, req: UpdateStreamRequest) -> StreamView:
        """Update stream settings without disconnecting active viewer sessions."""
        entry = self._require_entry(stream_id)
        async with entry.lock:
            if self._shutting_down:
                raise RuntimeError("StreamManager is shutting down")
            if self._entries.get(stream_id) is not entry:
                raise KeyError(stream_id)

            pipeline = req.pipeline if req.pipeline is not None else entry.pipeline
            self._require_pipeline(pipeline)
            favorite = req.is_favorite if req.is_favorite is not None else entry.is_favorite
            if not favorite and req.channel_number is not None:
                raise ValueError("Only favorites can have a channel number")

            url_changed = req.url is not None and req.url != entry.url
            async with self._persist_lock:
                renumber = favorite and (
                    not entry.is_favorite
                    or (
                        req.channel_number is not None
                        and req.channel_number != entry.channel_number
                    )
                )
                channels = self._plan_channels(entry, req.channel_number) if renumber else {}
                # Stage settings alongside the entire shift. Retain the live entry's
                # identity, lock and viewers, and publish only after the atomic save.
                updated = replace(
                    entry,
                    name=req.name if req.name is not None else entry.name,
                    name_is_auto=entry.name_is_auto and req.name is None,
                    url=req.url if req.url is not None else entry.url,
                    quality=_normalize_quality(req.quality, entry.quality),
                    pipeline=pipeline,
                    is_favorite=favorite,
                    channel_number=channels.get(entry.id, entry.channel_number)
                    if favorite
                    else None,
                    is_offline=False if url_changed else entry.is_offline,
                    last_metadata=None if url_changed else entry.last_metadata,
                )
                if favorite or entry.is_favorite:
                    await self._save_locked(channels, updated)
                entry.name = updated.name
                entry.name_is_auto = updated.name_is_auto
                entry.url = updated.url
                entry.quality = updated.quality
                entry.pipeline = updated.pipeline
                entry.is_favorite = updated.is_favorite
                entry.channel_number = updated.channel_number
                entry.is_offline = updated.is_offline
                entry.last_metadata = updated.last_metadata

            if url_changed and self._on_stream_invalidated is not None:
                await self._on_stream_invalidated(stream_id)

            return await self._broadcast_entry(entry, snapshot=renumber)

    async def delete_stream(self, stream_id: str) -> None:
        """Close all active viewer sessions and remove the stream permanently."""
        entry = self._require_entry(stream_id)
        async with entry.lock:
            if self._entries.get(stream_id) is not entry:
                raise KeyError(stream_id)

            async with self._persist_lock:
                self._entries.pop(stream_id)
                if entry.is_favorite:
                    try:
                        await self._save_locked({})
                    except BaseException:
                        self._entries[stream_id] = entry
                        raise
            viewers = list(entry.active_viewers)

            if self._on_stream_invalidated is not None:
                await self._on_stream_invalidated(stream_id)

            if viewers:
                await asyncio.gather(
                    *(viewer.aclose() for viewer in viewers),
                    return_exceptions=True,
                )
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
            channel_number=entry.channel_number,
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
            await self._save_locked({})

    async def _save_locked(
        self, channels: dict[str, int], updated: _StreamEntry | None = None
    ) -> None:
        entries = self._entries if updated is None else self._entries | {updated.id: updated}
        streams = []
        for entry in entries.values():
            if entry.is_favorite:
                saved = PersistedStream.model_validate(entry, from_attributes=True)
                saved.channel_number = channels.get(entry.id, entry.channel_number)
                streams.append(saved)
        streams.sort(key=lambda stream: stream.channel_number or 0)
        await self._store.save(AppState(streams=streams))
        for stream_id, number in channels.items():
            entries[stream_id].channel_number = number

    async def _broadcast_entry(
        self, entry: _StreamEntry, *, snapshot: bool = False
    ) -> StreamView:
        async with self._broadcast_lock:
            view = self._build_view(entry)
            if not self._shutting_down and self._entries.get(entry.id) is entry:
                event = (
                    WsSnapshotEvent(streams=self.list_streams())
                    if snapshot
                    else WsStreamUpdatedEvent(stream=view)
                )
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
