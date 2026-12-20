"""Tests for WebSocket ConnectionManager and stateless per-viewer StreamManager."""

import asyncio
import json
import threading
from datetime import datetime

import pytest
from starlette.websockets import WebSocketState

from streamlink_web.config import AppConfig
from streamlink_web.manager import StreamManager
from streamlink_web.models import (
    CreateStreamRequest,
    QuickPlayRequest,
    StreamMetadata,
    UpdateStreamRequest,
)
from streamlink_web.store import StateStore
from streamlink_web.streamlink_client import (
    OpenedStream,
    QualityNotAvailableError,
    StreamOfflineError,
)
from streamlink_web.ws import ConnectionManager


class _TrackedIO:
    """In-memory TS stream double tracking read/close calls and optional blocking."""

    def __init__(self, *, blocking: bool = False) -> None:
        self._blocking = blocking
        self._reads = 0
        self.closed_event = threading.Event()
        self.close_calls = 0

    def read(self, size: int = 65536) -> bytes:
        if self.closed_event.is_set():
            return b""
        self._reads += 1
        pkt = bytes([0x47]) + bytes([self._reads % 250]) * 187
        if self._reads == 1:
            return pkt * 2
        if not self._blocking:
            return b""
        self.closed_event.wait(timeout=2.0)
        return b""

    def close(self) -> None:
        self.close_calls += 1
        self.closed_event.set()


class FakeClient:
    """Scriptable StreamlinkClient test double."""

    def __init__(
        self,
        *,
        offline_urls: set[str] | None = None,
        qualities: list[str] | None = None,
        author: str | None = "demo",
        title: str | None = "Live",
        probe_delay: float = 0.0,
        blocking_io: bool = False,
    ) -> None:
        self.offline_urls = set(offline_urls or [])
        self.qualities = qualities if qualities is not None else ["1080p60", "720p", "best"]
        self.author = author
        self.title = title
        self.probe_delay = probe_delay
        self.blocking_io = blocking_io
        self.probe_calls: list[str] = []
        self.open_calls = 0
        self.open_requests: list[tuple[str, str]] = []
        self.opened_ios: list[_TrackedIO] = []
        self.open_error: Exception | None = None
        self.open_entered: threading.Event | None = None
        self.open_gate: threading.Event | None = None

    async def probe(self, url: str) -> StreamMetadata:
        self.probe_calls.append(url)
        if self.probe_delay > 0:
            await asyncio.sleep(self.probe_delay)
        if url in self.offline_urls:
            raise StreamOfflineError("Channel offline")
        return StreamMetadata(
            plugin="twitch",
            author=self.author,
            title=self.title,
            available_qualities=list(self.qualities),
        )

    def open_stream(self, url: str, quality: str) -> OpenedStream:
        self.open_calls += 1
        self.open_requests.append((url, quality))
        if self.open_entered is not None:
            self.open_entered.set()
        if self.open_gate is not None:
            self.open_gate.wait(timeout=5.0)
        if self.open_error is not None:
            raise self.open_error
        if url in self.offline_urls:
            raise StreamOfflineError("Channel offline")
        io_obj = _TrackedIO(blocking=self.blocking_io)
        self.opened_ios.append(io_obj)
        return OpenedStream(
            io_obj,
            StreamMetadata(
                plugin="twitch",
                author=self.author,
                title=self.title,
                available_qualities=list(self.qualities),
            ),
            quality,
        )


class RecordingWs(ConnectionManager):
    """ConnectionManager double that records broadcast payloads and validates JSON safety."""

    def __init__(self) -> None:
        super().__init__()
        self.events: list[dict] = []

    async def broadcast(self, payload: dict) -> None:
        json.dumps(payload)
        self.events.append(payload)


class FakeWebSocket:
    """Minimal WebSocket test double supporting accept, send_json, and failure injection."""

    def __init__(
        self,
        *,
        fail_send: bool = False,
        application_state: WebSocketState = WebSocketState.CONNECTING,
    ) -> None:
        self.accepted = 0
        self.sent: list[dict] = []
        self.fail_send = fail_send
        self.application_state = application_state

    async def accept(self) -> None:
        self.accepted += 1
        self.application_state = WebSocketState.CONNECTED

    async def send_json(self, payload: dict) -> None:
        if self.fail_send:
            raise RuntimeError("socket closed")
        self.sent.append(payload)


@pytest.mark.asyncio
async def test_connection_manager_connect_broadcast_prune_and_disconnect() -> None:
    hub = ConnectionManager()
    ws_ok = FakeWebSocket()
    ws_already_accepted = FakeWebSocket(application_state=WebSocketState.CONNECTED)
    ws_broken = FakeWebSocket(fail_send=True)

    await hub.connect(ws_ok)
    await hub.connect(ws_already_accepted)
    await hub.connect(ws_broken)

    assert ws_ok.accepted == 1
    assert ws_already_accepted.accepted == 0
    assert ws_broken.accepted == 1

    await hub.broadcast({"type": "ping", "n": 1})
    assert ws_ok.sent == [{"type": "ping", "n": 1}]
    assert ws_already_accepted.sent == [{"type": "ping", "n": 1}]

    # Broken socket was pruned; second broadcast still succeeds cleanly
    await hub.broadcast({"type": "ping", "n": 2})
    assert len(ws_ok.sent) == 2

    hub.disconnect(ws_ok)
    hub.disconnect(ws_ok)  # idempotent
    await hub.broadcast({"type": "ping", "n": 3})
    assert len(ws_ok.sent) == 2
    assert len(ws_already_accepted.sent) == 3


@pytest.mark.asyncio
async def test_startup_loads_favorites_without_probing_and_persists_crud(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient()
    ws = RecordingWs()

    mgr = StreamManager(cfg, store, client, ws)
    await mgr.startup()
    assert client.probe_calls == []
    assert client.open_calls == 0

    created = await mgr.create_favorite(
        CreateStreamRequest(url="https://twitch.tv/live1", quality="1080p60")
    )
    assert created.name == "twitch.tv"
    assert created.is_favorite is True
    assert created.viewer_count == 0
    assert created.hls_url == f"/streams/{created.id}/index.m3u8"
    assert client.probe_calls == []
    assert client.open_calls == 0
    assert ws.events[-1]["type"] == "stream_updated"
    assert ws.events[-1]["stream"]["id"] == created.id

    persisted = await store.load()
    assert len(persisted.streams) == 1
    assert persisted.streams[0].id == created.id
    assert persisted.streams[0].quality == "1080p60"

    # Restart manager: startup() loads persisted favorite without probing or opening
    await mgr.shutdown()
    client2 = FakeClient(offline_urls={"https://twitch.tv/live1"})
    ws2 = RecordingWs()
    mgr2 = StreamManager(cfg, store, client2, ws2)
    await mgr2.startup()
    assert client2.probe_calls == []
    assert client2.open_calls == 0

    loaded_view = mgr2.get_stream(created.id)
    assert loaded_view is not None
    assert loaded_view.name == "twitch.tv"
    assert loaded_view.is_favorite is True
    assert loaded_view.viewer_count == 0

    # Update name and quality; blank name preserves existing name
    preserved = await mgr2.update_stream(created.id, UpdateStreamRequest(name="   "))
    assert preserved.name == "twitch.tv"

    updated = await mgr2.update_stream(
        created.id,
        UpdateStreamRequest(name="Live One", quality="720p"),
    )
    assert updated.name == "Live One"
    assert updated.quality == "720p"
    assert ws2.events[-1]["type"] == "stream_updated"
    assert ws2.events[-1]["stream"]["name"] == "Live One"
    assert (await store.load()).streams[0].name == "Live One"

    # Probe stream updates metadata and persists with ISO probed_at over WS
    client2.offline_urls.clear()
    probed = await mgr2.probe_stream(created.id)
    assert probed.last_metadata is not None
    assert isinstance(probed.last_metadata.probed_at, datetime)
    assert isinstance(ws2.events[-1]["stream"]["last_metadata"]["probed_at"], str)
    assert (await store.load()).streams[0].last_metadata is not None

    # Delete persists removal and broadcasts stream_deleted
    await mgr2.delete_stream(created.id)
    assert mgr2.get_stream(created.id) is None
    assert mgr2.list_streams() == []
    assert (await store.load()).streams == []
    assert ws2.events[-1] == {"type": "stream_deleted", "stream_id": created.id}
    with pytest.raises(KeyError):
        await mgr2.delete_stream(created.id)

    await mgr2.shutdown()


@pytest.mark.asyncio
async def test_quick_play_is_ephemeral_skips_probe_and_promotes_or_deletes(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient()
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, client, ws)
    await mgr.startup()

    qp = await mgr.quick_play(QuickPlayRequest(url="https://twitch.tv/temp"))
    assert client.probe_calls == []
    assert client.open_calls == 0
    assert qp.is_favorite is False
    assert qp.name == "twitch.tv"
    assert qp.quality == cfg.default_quality
    assert (await store.load()).streams == []
    assert ws.events[-1]["type"] == "stream_updated"
    assert ws.events[-1]["stream"]["id"] == qp.id

    # Explicit name is preserved when provided on QuickPlayRequest
    qp_named = await mgr.quick_play(
        QuickPlayRequest(url="https://twitch.tv/temp2", quality="720p", name="Explicit QP")
    )
    assert client.probe_calls == []
    assert qp_named.is_favorite is False
    assert qp_named.name == "Explicit QP"
    assert qp_named.quality == "720p"

    # Promote first quick-play entry to a persisted favorite
    promoted = await mgr.update_stream(qp.id, UpdateStreamRequest(is_favorite=True, name="Saved"))
    assert promoted.is_favorite is True
    assert promoted.name == "Saved"
    saved = await store.load()
    assert [s.id for s in saved.streams] == [qp.id]

    # Delete second quick-play entry and verify stream_deleted broadcast
    await mgr.delete_stream(qp_named.id)
    assert mgr.get_stream(qp_named.id) is None
    assert any(e == {"type": "stream_deleted", "stream_id": qp_named.id} for e in ws.events)
    assert [s.id for s in (await store.load()).streams] == [qp.id]
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_open_viewer_stream_tracks_concurrent_different_qualities_and_refreshes_metadata(
    tmp_path,
) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient(author="streamer_one", title="Championship", blocking_io=True)
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, client, ws)
    await mgr.startup()

    fav = await mgr.create_favorite(
        CreateStreamRequest(name="Main", url="https://twitch.tv/main", quality="best")
    )

    # Omitting quality (None) or passing blank falls back to stream default "best"
    v_default = await mgr.open_viewer_stream(fav.id)
    assert client.open_requests[-1] == ("https://twitch.tv/main", "best")
    assert v_default.opened.resolved_quality == "best"
    await v_default.aclose()
    assert mgr.get_stream(fav.id).viewer_count == 0

    # Concurrent viewers with explicit different qualities "1080p60" and "720p"
    v1 = await mgr.open_viewer_stream(fav.id, quality="1080p60")
    assert client.open_requests[-1] == ("https://twitch.tv/main", "1080p60")
    assert v1.opened.resolved_quality == "1080p60"
    assert not v1.stop_event.is_set()

    view1 = mgr.get_stream(fav.id)
    assert view1 is not None
    assert view1.viewer_count == 1
    assert view1.last_metadata is not None
    assert view1.last_metadata.author == "streamer_one"
    assert view1.last_metadata.title == "Championship"
    assert (await store.load()).streams[0].last_metadata is not None
    assert ws.events[-1]["type"] == "stream_updated"
    assert ws.events[-1]["stream"]["viewer_count"] == 1

    v2 = await mgr.open_viewer_stream(fav.id, quality="720p")
    assert client.open_requests[-1] == ("https://twitch.tv/main", "720p")
    assert v2.opened.resolved_quality == "720p"

    view2 = mgr.get_stream(fav.id)
    assert view2 is not None
    assert view2.viewer_count == 2
    assert view2.quality == "best"  # default favorite quality is not overwritten
    assert ws.events[-1]["stream"]["viewer_count"] == 2

    # Closing v1 is idempotent and decrements viewer_count to 1 once
    events_before_close = len(ws.events)
    await v1.aclose()
    await v1.aclose()
    assert v1.stop_event.is_set()
    assert client.opened_ios[1].closed_event.is_set()
    assert client.opened_ios[1].close_calls == 1
    assert mgr.get_stream(fav.id).viewer_count == 1
    close1_events = ws.events[events_before_close:]
    assert [e["stream"]["viewer_count"] for e in close1_events] == [1]

    # Closing v2 decrements viewer_count to 0
    await v2.aclose()
    assert v2.stop_event.is_set()
    assert client.opened_ios[2].closed_event.is_set()
    assert mgr.get_stream(fav.id).viewer_count == 0
    assert ws.events[-1]["stream"]["viewer_count"] == 0

    # Ephemeral quick-play with auto-generated hostname updates name from opened.metadata.author
    client.author = "ephemeral_author"
    qp = await mgr.quick_play(QuickPlayRequest(url="https://twitch.tv/ephem"))
    assert qp.name == "twitch.tv"
    qp_viewer = await mgr.open_viewer_stream(qp.id)
    qp_view = mgr.get_stream(qp.id)
    assert qp_view is not None
    assert qp_view.name == "ephemeral_author"
    assert qp_view.viewer_count == 1
    assert qp_view.last_metadata is not None
    await qp_viewer.aclose()
    assert mgr.get_stream(qp.id).viewer_count == 0

    # Explicit quick-play name is preserved when opened.metadata.author differs
    qp_named = await mgr.quick_play(
        QuickPlayRequest(url="https://twitch.tv/named", name="Explicit Name")
    )
    qp_named_viewer = await mgr.open_viewer_stream(qp_named.id)
    assert mgr.get_stream(qp_named.id).name == "Explicit Name"
    await qp_named_viewer.aclose()
    assert len((await store.load()).streams) == 1  # quick-play still not persisted

    await mgr.shutdown()


@pytest.mark.asyncio
async def test_open_viewer_stream_updates_metadata_on_quality_not_available(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    refreshed_meta = StreamMetadata(
        plugin="twitch",
        author="streamer_two",
        title="Updated Stream",
        available_qualities=["720p", "best"],
    )
    client = FakeClient()
    client.open_error = QualityNotAvailableError("4k", ["720p", "best"], metadata=refreshed_meta)
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, client, ws)
    await mgr.startup()

    fav = await mgr.create_favorite(
        CreateStreamRequest(name="QFail", url="https://twitch.tv/qfail", quality="4k")
    )
    events_before = len(ws.events)

    with pytest.raises(QualityNotAvailableError):
        await mgr.open_viewer_stream(fav.id, quality="4k")

    view = mgr.get_stream(fav.id)
    assert view is not None
    assert view.viewer_count == 0
    assert view.last_metadata == refreshed_meta
    assert (await store.load()).streams[0].last_metadata == refreshed_meta

    new_events = ws.events[events_before:]
    assert len(new_events) == 1
    assert new_events[0]["type"] == "stream_updated"
    assert new_events[0]["stream"]["viewer_count"] == 0
    assert new_events[0]["stream"]["last_metadata"]["available_qualities"] == ["720p", "best"]
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_open_viewer_stream_timeout_and_cancel_close_late_opened_stream(tmp_path) -> None:
    # (a) Timeout closes late-returning OpenedStream
    cfg_timeout = AppConfig(data_dir=tmp_path / "t", probe_timeout_seconds=0.05)
    client_timeout = FakeClient(blocking_io=True)
    client_timeout.open_entered = threading.Event()
    client_timeout.open_gate = threading.Event()
    mgr_timeout = StreamManager(
        cfg_timeout,
        StateStore(tmp_path / "t" / "state.json"),
        client_timeout,
        RecordingWs(),
    )
    await mgr_timeout.startup()
    s1 = await mgr_timeout.create_favorite(
        CreateStreamRequest(name="SlowOpen", url="https://twitch.tv/slow")
    )

    with pytest.raises(TimeoutError):
        await mgr_timeout.open_viewer_stream(s1.id)
    assert mgr_timeout.get_stream(s1.id).viewer_count == 0

    client_timeout.open_gate.set()
    while not client_timeout.opened_ios:
        await asyncio.sleep(0.005)
    closed_ok = await asyncio.to_thread(client_timeout.opened_ios[0].closed_event.wait, 1.0)
    assert closed_ok is True
    assert mgr_timeout.get_stream(s1.id).viewer_count == 0
    await mgr_timeout.shutdown()

    # (b) Task cancellation closes late-returning OpenedStream
    cfg_cancel = AppConfig(data_dir=tmp_path / "c", probe_timeout_seconds=5.0)
    client_cancel = FakeClient(blocking_io=True)
    client_cancel.open_entered = threading.Event()
    client_cancel.open_gate = threading.Event()
    mgr_cancel = StreamManager(
        cfg_cancel,
        StateStore(tmp_path / "c" / "state.json"),
        client_cancel,
        RecordingWs(),
    )
    await mgr_cancel.startup()
    s2 = await mgr_cancel.create_favorite(
        CreateStreamRequest(name="CancelOpen", url="https://twitch.tv/cancel")
    )

    open_task = asyncio.create_task(mgr_cancel.open_viewer_stream(s2.id))
    assert await asyncio.to_thread(client_cancel.open_entered.wait, 1.0) is True
    open_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await open_task

    client_cancel.open_gate.set()
    while not client_cancel.opened_ios:
        await asyncio.sleep(0.005)
    closed_cancel_ok = await asyncio.to_thread(client_cancel.opened_ios[0].closed_event.wait, 1.0)
    assert closed_cancel_ok is True
    assert mgr_cancel.get_stream(s2.id).viewer_count == 0
    await mgr_cancel.shutdown()


@pytest.mark.asyncio
async def test_open_viewer_stream_closes_opened_if_deleted_or_shutdown_mid_open(tmp_path) -> None:
    # (a) Stream deleted while open_stream() is in flight
    cfg = AppConfig(data_dir=tmp_path, probe_timeout_seconds=5.0)
    client_del = FakeClient(blocking_io=True)
    client_del.open_entered = threading.Event()
    client_del.open_gate = threading.Event()
    mgr_del = StreamManager(
        cfg,
        StateStore(tmp_path / "state_del.json"),
        client_del,
        RecordingWs(),
    )
    await mgr_del.startup()
    s_del = await mgr_del.create_favorite(
        CreateStreamRequest(name="MidDelete", url="https://twitch.tv/mid_del")
    )

    del_open_task = asyncio.create_task(mgr_del.open_viewer_stream(s_del.id))
    assert await asyncio.to_thread(client_del.open_entered.wait, 1.0) is True
    await mgr_del.delete_stream(s_del.id)
    client_del.open_gate.set()

    with pytest.raises(KeyError):
        await del_open_task
    assert len(client_del.opened_ios) == 1
    assert await asyncio.to_thread(client_del.opened_ios[0].closed_event.wait, 1.0) is True
    assert mgr_del.get_stream(s_del.id) is None
    await mgr_del.shutdown()

    # (b) Manager shut down while open_stream() is in flight
    client_sd = FakeClient(blocking_io=True)
    client_sd.open_entered = threading.Event()
    client_sd.open_gate = threading.Event()
    mgr_sd = StreamManager(
        cfg,
        StateStore(tmp_path / "state_sd.json"),
        client_sd,
        RecordingWs(),
    )
    await mgr_sd.startup()
    s_sd = await mgr_sd.create_favorite(
        CreateStreamRequest(name="MidShutdown", url="https://twitch.tv/mid_sd")
    )

    sd_open_task = asyncio.create_task(mgr_sd.open_viewer_stream(s_sd.id))
    assert await asyncio.to_thread(client_sd.open_entered.wait, 1.0) is True
    await mgr_sd.shutdown()
    client_sd.open_gate.set()

    with pytest.raises(RuntimeError, match="shutting down"):
        await sd_open_task
    assert len(client_sd.opened_ios) == 1
    assert await asyncio.to_thread(client_sd.opened_ios[0].closed_event.wait, 1.0) is True
    assert mgr_sd.get_stream(s_sd.id).viewer_count == 0


@pytest.mark.asyncio
async def test_update_stream_does_not_disconnect_active_viewers_while_delete_and_shutdown_do(
    tmp_path,
) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient(blocking_io=True)
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, client, ws)
    await mgr.startup()

    s1 = await mgr.create_favorite(
        CreateStreamRequest(name="One", url="https://twitch.tv/one", quality="1080p60")
    )
    s2 = await mgr.create_favorite(
        CreateStreamRequest(name="Two", url="https://twitch.tv/two", quality="best")
    )

    v1 = await mgr.open_viewer_stream(s1.id)
    v2 = await mgr.open_viewer_stream(s2.id)
    assert mgr.get_stream(s1.id).last_metadata is not None

    # Updating name, quality, and url leaves active viewer v1 open
    updated = await mgr.update_stream(
        s1.id,
        UpdateStreamRequest(
            name="Renamed",
            quality="720p",
            url="https://twitch.tv/one_new",
        ),
    )
    assert updated.name == "Renamed"
    assert updated.quality == "720p"
    assert updated.viewer_count == 1
    assert updated.last_metadata is None  # cleared because url changed
    assert not v1.stop_event.is_set()
    assert not client.opened_ios[0].closed_event.is_set()

    # Deleting s1 immediately closes active viewer v1 and emits stream_deleted without extra update
    events_before_del = len(ws.events)
    await mgr.delete_stream(s1.id)
    assert v1.stop_event.is_set()
    assert client.opened_ios[0].closed_event.is_set()
    assert mgr.get_stream(s1.id) is None
    assert ws.events[events_before_del:] == [{"type": "stream_deleted", "stream_id": s1.id}]

    # Shutdown immediately closes remaining active viewer v2 without deleting persisted favorite s2
    await mgr.shutdown()
    assert v2.stop_event.is_set()
    assert client.opened_ios[1].closed_event.is_set()
    assert mgr.get_stream(s2.id).viewer_count == 0
    assert [s.id for s in (await store.load()).streams] == [s2.id]


@pytest.mark.asyncio
async def test_create_favorite_rolls_back_on_persist_failure_and_serializes_delete(
    tmp_path,
) -> None:
    class FailingStore(StateStore):
        def __init__(self, path) -> None:
            super().__init__(path)
            self.fail_save = True
            self.save_started = asyncio.Event()
            self.allow_save = asyncio.Event()

        async def save(self, state) -> None:
            self.save_started.set()
            await self.allow_save.wait()
            if self.fail_save:
                raise OSError("disk full")
            await super().save(state)

    class GatedWs(RecordingWs):
        def __init__(self) -> None:
            super().__init__()
            self.started = asyncio.Event()
            self.release = asyncio.Event()

        async def broadcast(self, payload: dict) -> None:
            self.started.set()
            await self.release.wait()
            await super().broadcast(payload)

    cfg = AppConfig(data_dir=tmp_path)
    store = FailingStore(tmp_path / "state.json")
    client = FakeClient(blocking_io=True)
    ws = GatedWs()
    mgr = StreamManager(cfg, store, client, ws)
    await mgr.startup()

    # A reconnect during a failed write must see the last committed snapshot.
    fail_task = asyncio.create_task(
        mgr.create_favorite(CreateStreamRequest(name="FailSave", url="https://twitch.tv/fail"))
    )
    await store.save_started.wait()
    during_failure = mgr.list_streams()
    store.allow_save.set()
    with pytest.raises(OSError, match="disk full"):
        await fail_task
    assert during_failure == []
    assert mgr.list_streams() == []
    assert ws.events == []

    # The first time a client can learn the new ID is after the save. Hold
    # delivery there and race deletion against the in-flight creation event.
    store.fail_save = False
    create_task = asyncio.create_task(
        mgr.create_favorite(CreateStreamRequest(name="RaceSave", url="https://twitch.tv/race"))
    )
    await asyncio.wait_for(ws.started.wait(), timeout=2)
    views = mgr.list_streams()
    assert len(views) == 1
    sid = views[0].id
    delete_task = asyncio.create_task(mgr.delete_stream(sid))
    await asyncio.sleep(0)
    assert mgr.get_stream(sid) == views[0]
    ws.release.set()
    created, _ = await asyncio.gather(create_task, delete_task)
    assert created.id == sid
    assert mgr.get_stream(sid) is None
    assert (await store.load()).streams == []
    assert [e["type"] for e in ws.events] == ["stream_updated", "stream_deleted"]

    # Persist failure inside open_viewer_stream(), probe_stream(), and QualityNotAvailableError
    # rolls back last_metadata/name/name_is_auto, closes OpenedStream, and emits no WS events
    qp_promo = await mgr.quick_play(QuickPlayRequest(url="https://twitch.tv/openfail"))
    promoted = await mgr.update_stream(qp_promo.id, UpdateStreamRequest(is_favorite=True))
    assert promoted.name == "twitch.tv"
    assert promoted.last_metadata is None

    store.fail_save = True
    events_before_fail = len(ws.events)

    with pytest.raises(OSError, match="disk full"):
        await mgr.open_viewer_stream(qp_promo.id)
    assert len(client.opened_ios) == 1
    assert await asyncio.to_thread(client.opened_ios[0].closed_event.wait, 1.0) is True
    after_open_fail = mgr.get_stream(qp_promo.id)
    assert after_open_fail is not None
    assert after_open_fail.viewer_count == 0
    assert after_open_fail.last_metadata is None
    assert after_open_fail.name == "twitch.tv"
    assert ws.events[events_before_fail:] == []

    with pytest.raises(OSError, match="disk full"):
        await mgr.probe_stream(qp_promo.id)
    after_probe_fail = mgr.get_stream(qp_promo.id)
    assert after_probe_fail is not None
    assert after_probe_fail.last_metadata is None
    assert after_probe_fail.name == "twitch.tv"
    assert ws.events[events_before_fail:] == []

    client.open_error = QualityNotAvailableError(
        "4k",
        ["720p"],
        metadata=StreamMetadata(plugin="twitch", author="demo", available_qualities=["720p"]),
    )
    with pytest.raises(QualityNotAvailableError):
        await mgr.open_viewer_stream(qp_promo.id, quality="4k")
    after_q_fail = mgr.get_stream(qp_promo.id)
    assert after_q_fail is not None
    assert after_q_fail.last_metadata is None
    assert after_q_fail.name == "twitch.tv"
    assert ws.events[events_before_fail:] == []

    # name_is_auto was also restored, so a subsequent successful persist updates name to author
    client.open_error = None
    store.fail_save = False
    v_ok = await mgr.open_viewer_stream(qp_promo.id)
    after_ok = mgr.get_stream(qp_promo.id)
    assert after_ok is not None
    assert after_ok.name == "demo"
    assert after_ok.last_metadata is not None
    assert after_ok.viewer_count == 1
    await v_ok.aclose()

    await mgr.shutdown()


@pytest.mark.asyncio
async def test_concurrent_favorite_persistence_does_not_lose_updates(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient()
    mgr = StreamManager(cfg, store, client, RecordingWs())
    await mgr.startup()

    created = await asyncio.gather(
        *(
            mgr.create_favorite(
                CreateStreamRequest(
                    name=f"Stream-{i}",
                    url=f"https://twitch.tv/s{i}",
                )
            )
            for i in range(6)
        )
    )
    assert len(created) == 6
    saved = await store.load()
    assert {s.id for s in saved.streams} == {c.id for c in created}
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_open_viewer_stream_validation_url_race_and_lock_cancel_cleanup(tmp_path) -> None:
    class GatedProbeAndOpenClient(FakeClient):
        def __init__(self) -> None:
            super().__init__(blocking_io=True)
            self.probe_entered = asyncio.Event()
            self.probe_gate = asyncio.Event()
            self.gate_probe = False

        async def probe(self, url: str) -> StreamMetadata:
            if self.gate_probe:
                self.probe_entered.set()
                await self.probe_gate.wait()
            return await super().probe(url)

    cfg = AppConfig(data_dir=tmp_path, probe_timeout_seconds=5.0)
    store = StateStore(tmp_path / "state.json")
    client = GatedProbeAndOpenClient()
    mgr = StreamManager(cfg, store, client, RecordingWs())
    await mgr.startup()

    # Unknown stream validation
    with pytest.raises(KeyError):
        await mgr.open_viewer_stream("missing-id")
    fav = await mgr.create_favorite(CreateStreamRequest(name="Race", url="https://twitch.tv/old"))
    # Changing URL while open_stream() is in flight must not overwrite cleared last_metadata
    client.open_entered = threading.Event()
    client.open_gate = threading.Event()
    open_task = asyncio.create_task(mgr.open_viewer_stream(fav.id))
    assert await asyncio.to_thread(client.open_entered.wait, 1.0) is True
    await mgr.update_stream(fav.id, UpdateStreamRequest(url="https://twitch.tv/new"))
    client.open_gate.set()
    viewer = await open_task
    assert mgr.get_stream(fav.id).last_metadata is None
    await asyncio.gather(viewer.aclose(), viewer.aclose())
    assert client.opened_ios[0].close_calls == 1

    # Cancelling open_viewer_stream while blocked on entry.lock still closes OpenedStream
    client.open_entered = None
    client.open_gate = None
    client.gate_probe = True
    probe_task = asyncio.create_task(mgr.probe_stream(fav.id))
    await client.probe_entered.wait()

    locked_open_task = asyncio.create_task(mgr.open_viewer_stream(fav.id))
    while len(client.opened_ios) < 2:
        await asyncio.sleep(0.005)
    locked_open_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await locked_open_task

    assert await asyncio.to_thread(client.opened_ios[1].closed_event.wait, 1.0) is True
    client.probe_gate.set()
    await probe_task
    assert mgr.get_stream(fav.id).viewer_count == 0

    await mgr.shutdown()
    with pytest.raises(RuntimeError, match="shutting down"):
        await mgr.open_viewer_stream(fav.id)


@pytest.mark.asyncio
async def test_offline_state_persists_across_restart_and_clears_on_playback_probe_or_url_change(
    tmp_path,
) -> None:
    url = "https://twitch.tv/offline_fav"
    cfg = AppConfig(data_dir=tmp_path, probe_timeout_seconds=5.0)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient(offline_urls={url})
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, client, ws)
    await mgr.startup()

    fav = await mgr.create_favorite(CreateStreamRequest(name="Offline Fav", url=url))
    assert fav.is_offline is False
    ws.events.clear()

    # Probe offline -> persists is_offline=True and broadcasts stream_updated
    with pytest.raises(StreamOfflineError):
        await mgr.probe_stream(fav.id)

    current = mgr.get_stream(fav.id)
    assert current is not None
    assert current.is_offline is True
    assert any(
        ev["type"] == "stream_updated"
        and ev["stream"]["id"] == fav.id
        and ev["stream"]["is_offline"] is True
        for ev in ws.events
    )
    raw_state = json.loads((tmp_path / "state.json").read_text(encoding="utf-8"))
    assert raw_state["streams"][0]["is_offline"] is True
    await mgr.shutdown()

    # Restart StreamManager against the same state.json -> is_offline stays True
    ws2 = RecordingWs()
    mgr2 = StreamManager(cfg, store, client, ws2)
    await mgr2.startup()
    reloaded = mgr2.get_stream(fav.id)
    assert reloaded is not None
    assert reloaded.is_offline is True

    # Stream comes back online and opens -> clears is_offline=False, persists & broadcasts
    client.offline_urls.clear()
    viewer = await mgr2.open_viewer_stream(fav.id)
    assert mgr2.get_stream(fav.id) is not None
    assert mgr2.get_stream(fav.id).is_offline is False  # type: ignore[union-attr]
    assert any(
        ev["type"] == "stream_updated"
        and ev["stream"]["id"] == fav.id
        and ev["stream"]["is_offline"] is False
        for ev in ws2.events
    )
    raw_state = json.loads((tmp_path / "state.json").read_text(encoding="utf-8"))
    assert raw_state["streams"][0]["is_offline"] is False
    await viewer.aclose()

    # open_viewer_stream failing with StreamOfflineError marks offline, persists & broadcasts
    ws2.events.clear()
    client.offline_urls.add(url)
    with pytest.raises(StreamOfflineError):
        await mgr2.open_viewer_stream(fav.id)
    assert mgr2.get_stream(fav.id).is_offline is True  # type: ignore[union-attr]
    assert any(
        ev["type"] == "stream_updated"
        and ev["stream"]["id"] == fav.id
        and ev["stream"]["is_offline"] is True
        for ev in ws2.events
    )
    raw_state = json.loads((tmp_path / "state.json").read_text(encoding="utf-8"))
    assert raw_state["streams"][0]["is_offline"] is True

    # QualityNotAvailableError proves stream is live -> clears is_offline=False
    client.offline_urls.clear()
    client.open_error = QualityNotAvailableError("4k", ["1080p60", "best"], metadata=None)
    with pytest.raises(QualityNotAvailableError):
        await mgr2.open_viewer_stream(fav.id)
    assert mgr2.get_stream(fav.id).is_offline is False  # type: ignore[union-attr]
    client.open_error = None

    # Re-mark offline via probe, then editing URL resets is_offline=False
    client.offline_urls.add(url)
    with pytest.raises(StreamOfflineError):
        await mgr2.probe_stream(fav.id)
    assert mgr2.get_stream(fav.id).is_offline is True  # type: ignore[union-attr]

    updated = await mgr2.update_stream(
        fav.id, UpdateStreamRequest(url="https://twitch.tv/another_channel")
    )
    assert updated.is_offline is False
    raw_state = json.loads((tmp_path / "state.json").read_text(encoding="utf-8"))
    assert raw_state["streams"][0]["is_offline"] is False

    await mgr2.shutdown()


@pytest.mark.asyncio
async def test_legacy_state_without_is_offline_loads_as_false(tmp_path) -> None:
    state_path = tmp_path / "state.json"
    state_path.write_text(
        json.dumps(
            {
                "version": 1,
                "streams": [
                    {
                        "id": "legacy1",
                        "name": "Legacy Channel",
                        "url": "https://twitch.tv/legacy",
                        "quality": "best",
                        "pipeline": "direct_ts",
                        "last_metadata": None,
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    cfg = AppConfig(data_dir=tmp_path)
    mgr = StreamManager(cfg, StateStore(state_path), FakeClient(), RecordingWs())
    await mgr.startup()

    loaded = mgr.get_stream("legacy1")
    assert loaded is not None
    assert loaded.is_offline is False
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_stale_open_offline_error_does_not_mark_updated_url_offline(tmp_path) -> None:
    old_url = "https://twitch.tv/old_offline"
    new_url = "https://twitch.tv/new_online"
    cfg = AppConfig(data_dir=tmp_path, probe_timeout_seconds=5.0)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient(offline_urls={old_url})
    mgr = StreamManager(cfg, store, client, RecordingWs())
    await mgr.startup()

    fav = await mgr.create_favorite(CreateStreamRequest(name="Race", url=old_url))
    client.open_entered = threading.Event()
    client.open_gate = threading.Event()

    open_task = asyncio.create_task(mgr.open_viewer_stream(fav.id))
    assert await asyncio.to_thread(client.open_entered.wait, 1.0) is True
    await mgr.update_stream(fav.id, UpdateStreamRequest(url=new_url))
    client.open_gate.set()

    with pytest.raises(StreamOfflineError):
        await open_task

    current = mgr.get_stream(fav.id)
    assert current is not None
    assert current.url == new_url
    assert current.is_offline is False
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_channel_migration_gaps_promotion_and_restart(tmp_path) -> None:
    path = tmp_path / "state.json"
    url = "https://twitch.tv/example"
    path.write_text(
        json.dumps({"streams": [{"id": key, "name": key, "url": url} for key in ("z", "a", "p")]})
    )
    store = StateStore(path)
    mgr = StreamManager(AppConfig(data_dir=tmp_path), store, FakeClient(), RecordingWs())
    await mgr.startup()
    assert [(s.id, s.channel_number) for s in (await store.load()).streams] == [
        ("z", 1),
        ("a", 2),
        ("p", 3),
    ]
    await mgr.update_stream("z", UpdateStreamRequest(channel_number=100))
    await mgr.delete_stream("a")
    quick = await mgr.quick_play(QuickPlayRequest(url=url))
    assert quick.channel_number is None
    with pytest.raises(ValueError, match="Only favorites"):
        await mgr.update_stream(quick.id, UpdateStreamRequest(channel_number=12))
    promoted = await mgr.update_stream(quick.id, UpdateStreamRequest(is_favorite=True))
    assert promoted.channel_number == 101
    await mgr.update_stream("p", UpdateStreamRequest(channel_number=9999))
    auto = await mgr.create_favorite(CreateStreamRequest(url=url))
    assert auto.channel_number == 1
    with pytest.raises(ValueError, match="9999"):
        await mgr.update_stream("z", UpdateStreamRequest(channel_number=9999))
    await mgr.shutdown()
    await mgr.startup()
    assert [(s.id, s.channel_number) for s in mgr.list_streams()] == [
        (auto.id, 1),
        ("z", 100),
        (quick.id, 101),
        ("p", 9999),
    ]
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_concurrent_channel_changes_and_save_failure(tmp_path, monkeypatch) -> None:
    store = StateStore(tmp_path / "state.json")
    ws = RecordingWs()
    mgr = StreamManager(AppConfig(data_dir=tmp_path), store, FakeClient(), ws)
    await mgr.startup()
    original_save = store.save

    async def delayed_save(state):
        await asyncio.sleep(0)
        await original_save(state)

    monkeypatch.setattr(store, "save", delayed_save)
    created = await asyncio.gather(
        *(
            mgr.create_favorite(
                CreateStreamRequest(url=f"https://twitch.tv/{i}", channel_number=200)
            )
            for i in range(4)
        )
    )
    await asyncio.gather(
        *(mgr.update_stream(s.id, UpdateStreamRequest(channel_number=100)) for s in created)
    )
    before = mgr.list_streams()
    assert [s.channel_number for s in before] == [100, 101, 102, 103]
    assert [(s.id, s.channel_number) for s in (await store.load()).streams] == [
        (s.id, s.channel_number) for s in before
    ]
    events = len(ws.events)

    async def fail_save(state):
        raise OSError("disk full")

    monkeypatch.setattr(store, "save", fail_save)
    with pytest.raises(OSError, match="disk full"):
        await mgr.update_stream(before[-1].id, UpdateStreamRequest(name="New", channel_number=100))
    with pytest.raises(OSError, match="disk full"):
        await mgr.create_favorite(
            CreateStreamRequest(url="https://twitch.tv/a", channel_number=100)
        )
    assert mgr.list_streams() == before
    assert len(ws.events) == events
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_channel_migration_reserves_explicit_numbers_before_filling_gaps(tmp_path) -> None:
    path = tmp_path / "state.json"
    rows = [
        {"id": key, "name": key, "url": f"https://twitch.tv/{key}"}
        for key in ("legacy", "first", "duplicate", "offline")
    ]
    rows[1].update(channel_number=1)
    rows[2].update(channel_number=1)
    rows[3].update(channel_number=3, is_offline=True)
    path.write_text(json.dumps({"streams": rows}))
    store = StateStore(path)
    mgr = StreamManager(AppConfig(data_dir=tmp_path), store, FakeClient(), RecordingWs())
    await mgr.startup()
    saved = {s.id: s for s in (await store.load()).streams}
    assert [saved[row["id"]].channel_number for row in rows] == [2, 1, 4, 3]
    assert saved["offline"].is_offline
    demoted = await mgr.update_stream("first", UpdateStreamRequest(is_favorite=False))
    assert demoted.channel_number is None
    assert [s.channel_number for s in (await store.load()).streams] == [2, 3, 4]
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_colliding_channel_create_publishes_only_after_save(tmp_path, monkeypatch) -> None:
    store = StateStore(tmp_path / "state.json")
    ws = RecordingWs()
    mgr = StreamManager(AppConfig(data_dir=tmp_path), store, FakeClient(), ws)
    await mgr.startup()
    for n in (200, 201):
        await mgr.create_favorite(
            CreateStreamRequest(url=f"https://twitch.tv/{n}", channel_number=n)
        )
    original_save = store.save
    during = []

    async def observe_save(state):
        await asyncio.sleep(0)
        during.append([s.channel_number for s in mgr.list_streams()])
        await original_save(state)

    monkeypatch.setattr(store, "save", observe_save)
    meta = StreamMetadata(plugin="twitch", title="Preview")
    created = await mgr.create_favorite(
        CreateStreamRequest(url="https://twitch.tv/new", channel_number=200, last_metadata=meta)
    )
    assert during == [[200, 201]]
    assert [s.channel_number for s in mgr.list_streams()] == [200, 201, 202]
    assert ws.events[-1]["streams"][0]["id"] == created.id
    assert ws.events[-1]["streams"][0]["last_metadata"] == meta.model_dump(mode="json")
    assert (await store.load()).streams[0].last_metadata == meta
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_failed_channel_delete_keeps_the_last_committed_snapshot(tmp_path, monkeypatch):
    store = StateStore(tmp_path / "state.json")
    ws = RecordingWs()
    mgr = StreamManager(AppConfig(data_dir=tmp_path), store, FakeClient(), ws)
    await mgr.startup()
    stream = await mgr.create_favorite(CreateStreamRequest(url="https://twitch.tv/news"))
    before = list(ws.events)
    during = []

    async def fail_save(state):
        await asyncio.sleep(0)
        during.extend(mgr.list_streams())
        raise OSError("disk full")

    monkeypatch.setattr(store, "save", fail_save)
    with pytest.raises(OSError, match="disk full"):
        await mgr.delete_stream(stream.id)
    assert during == [stream]
    assert mgr.list_streams() == [stream]
    assert ws.events == before
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_create_probe_metadata_restart(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient()
    mgr = StreamManager(cfg, store, client, RecordingWs())
    await mgr.startup()
    meta = StreamMetadata(
        plugin="twitch", id="source", title="Preview", category="News", available_qualities=["best"]
    )
    created = await mgr.create_favorite(
        CreateStreamRequest(url="https://twitch.tv/alice", last_metadata=meta)
    )
    assert created.id != meta.id
    assert (await store.load()).streams[0].last_metadata == meta
    await mgr.shutdown()

    client2 = FakeClient()
    mgr2 = StreamManager(cfg, store, client2, RecordingWs())
    await mgr2.startup()
    assert mgr2.get_stream(created.id).last_metadata == meta
    assert client.probe_calls == client2.probe_calls == []
    assert client.open_calls == client2.open_calls == 0
    renamed = await mgr2.update_stream(created.id, UpdateStreamRequest(name="Mine"))
    assert renamed.last_metadata == meta
    fresh = await mgr2.probe_stream(created.id)
    assert fresh.last_metadata is not None and fresh.last_metadata != meta
    assert (await store.load()).streams[0].last_metadata == fresh.last_metadata
    changed = await mgr2.update_stream(created.id, UpdateStreamRequest(url="https://twitch.tv/bob"))
    assert changed.last_metadata is None
    await mgr2.shutdown()
