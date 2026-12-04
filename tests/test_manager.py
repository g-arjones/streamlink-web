"""Tests for WebSocket ConnectionManager and StreamManager lifecycle."""

import asyncio
import io
import json
import threading
from contextlib import aclosing
from datetime import datetime

import pytest
from starlette.websockets import WebSocketState

from streamlink_web.config import AppConfig
from streamlink_web.manager import StreamManager
from streamlink_web.models import (
    CreateStreamRequest,
    PlayerMode,
    QuickPlayRequest,
    StreamMetadata,
    UpdateStreamRequest,
)
from streamlink_web.pipelines.base import PipelineRegistry, create_default_registry
from streamlink_web.pipelines.direct_ts import DirectMpegTsPipeline
from streamlink_web.store import StateStore
from streamlink_web.streamlink_client import (
    OpenedStream,
    QualityNotAvailableError,
    StreamOfflineError,
)
from streamlink_web.ws import ConnectionManager


class FakeClient:
    """Scriptable StreamlinkClient test double."""

    def __init__(
        self,
        offline_urls: set[str] | None = None,
        qualities: list[str] | None = None,
        author: str | None = "demo",
        probe_delay: float = 0.0,
    ) -> None:
        self.offline_urls = set(offline_urls or [])
        self.qualities = qualities if qualities is not None else ["1080p60", "720p", "best"]
        self.author = author
        self.probe_delay = probe_delay
        self.probe_calls: list[str] = []
        self.open_calls = 0
        self.open_requests: list[tuple[str, str]] = []

    async def probe(self, url: str) -> StreamMetadata:
        self.probe_calls.append(url)
        if self.probe_delay > 0:
            await asyncio.sleep(self.probe_delay)
        if url in self.offline_urls:
            raise StreamOfflineError("Channel offline")
        return StreamMetadata(
            plugin="twitch",
            author=self.author,
            title="Live",
            available_qualities=list(self.qualities),
        )

    def open_stream(self, url: str, quality: str) -> OpenedStream:
        self.open_calls += 1
        self.open_requests.append((url, quality))
        pkt = bytes([0x47]) + bytes(187)
        return OpenedStream(
            io.BytesIO(pkt * 10),
            StreamMetadata(plugin="twitch", available_qualities=list(self.qualities)),
            quality,
        )


class RecordingWs(ConnectionManager):
    """ConnectionManager double that records broadcast payloads and validates JSON safety."""

    def __init__(self) -> None:
        super().__init__()
        self.events: list[dict] = []

    async def broadcast(self, payload: dict) -> None:
        # Ensure payload is strictly JSON-serializable (e.g., datetimes serialized to ISO strings)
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


class BlockingInfiniteClient(FakeClient):
    """FakeClient whose OpenedStream stays open until closed, optionally failing mid-stream."""

    def __init__(
        self,
        *,
        fail_after_packets: int | None = None,
        fail_gate: threading.Event | None = None,
    ) -> None:
        super().__init__()
        self.fail_after_packets = fail_after_packets
        self.fail_gate = fail_gate
        self.closed_events: list[threading.Event] = []
        self.first_read_events: list[threading.Event] = []

    def open_stream(self, url: str, quality: str) -> OpenedStream:
        self.open_calls += 1
        self.open_requests.append((url, quality))
        closed = threading.Event()
        first_read = threading.Event()
        self.closed_events.append(closed)
        self.first_read_events.append(first_read)
        fail_after = self.fail_after_packets
        fail_gate = self.fail_gate

        class InfiniteIO:
            def __init__(self) -> None:
                self._reads = 0

            def read(self, size: int = 65536) -> bytes:
                if closed.is_set():
                    return b""
                if fail_after is not None and self._reads >= fail_after:
                    if fail_gate is not None:
                        while not fail_gate.is_set() and not closed.is_set():
                            fail_gate.wait(timeout=0.05)
                        if closed.is_set():
                            return b""
                    raise RuntimeError("upstream connection dropped")
                self._reads += 1
                first_read.set()
                pkt = bytes([0x47]) + bytes([self._reads % 250]) * 187
                if self._reads == 1:
                    return pkt * 2
                closed.wait(timeout=0.05)
                if closed.is_set():
                    return b""
                return pkt

            def close(self) -> None:
                closed.set()

        return OpenedStream(
            InfiniteIO(),
            StreamMetadata(plugin="twitch", available_qualities=list(self.qualities)),
            quality,
        )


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
async def test_favorites_start_stop_and_restart_restoration(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient()
    ws = RecordingWs()

    mgr = StreamManager(cfg, store, client, create_default_registry(), ws)
    await mgr.startup()
    s1 = await mgr.create_favorite(
        CreateStreamRequest(
            name="LiveOne",
            url="https://twitch.tv/live1",
            quality="1080p60",
            start=True,
        )
    )
    s2 = await mgr.create_favorite(
        CreateStreamRequest(
            name="OfflineSoon",
            url="https://twitch.tv/off2",
            quality="best",
            start=True,
        )
    )
    assert s1.runtime_state == "running"
    assert client.open_calls == 0  # zero traffic when 0 viewers

    # Graceful shutdown preserves desired_state="running"
    await mgr.shutdown()

    # Restart: off2 went offline while app was down
    client2 = FakeClient(offline_urls={"https://twitch.tv/off2"})
    mgr2 = StreamManager(cfg, store, client2, create_default_registry(), RecordingWs())
    await mgr2.startup()
    views = {v.id: v for v in mgr2.list_streams()}
    assert views[s1.id].desired_state == "running"
    assert views[s1.id].runtime_state == "running"
    assert views[s2.id].desired_state == "running"
    assert views[s2.id].runtime_state == "error"
    assert views[s2.id].error_message is not None
    assert client2.open_calls == 0

    # Stopping an errored favorite clears error_message and sets stopped
    stopped_s2 = await mgr2.stop_stream(s2.id)
    assert stopped_s2 is not None
    assert stopped_s2.desired_state == "stopped"
    assert stopped_s2.runtime_state == "stopped"
    assert stopped_s2.error_message is None
    await mgr2.shutdown()


@pytest.mark.asyncio
async def test_quick_play_is_ephemeral_and_promotable_to_favorite(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, FakeClient(), create_default_registry(), ws)
    await mgr.startup()

    qp = await mgr.quick_play(QuickPlayRequest(url="https://twitch.tv/temp"))
    assert qp.is_favorite is False
    assert qp.runtime_state == "running"
    assert qp.name == "demo"  # defaulted to probed author
    assert (await store.load()).streams == []  # not persisted

    # Promote to favorite
    promoted = await mgr.update_stream(qp.id, UpdateStreamRequest(is_favorite=True, name="Saved"))
    assert promoted.is_favorite is True
    assert promoted.name == "Saved"
    assert len((await store.load()).streams) == 1

    # Another quick-play removed on stop
    qp2 = await mgr.quick_play(QuickPlayRequest(url="https://twitch.tv/temp2"))
    res = await mgr.stop_stream(qp2.id)
    assert res is None
    assert mgr.get_stream(qp2.id) is None
    assert any(e["type"] == "stream_deleted" and e["stream_id"] == qp2.id for e in ws.events)
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_delete_running_stream_closes_active_broadcaster(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    ws = RecordingWs()
    client = BlockingInfiniteClient()
    mgr = StreamManager(cfg, store, client, create_default_registry(), ws)
    await mgr.startup()

    s = await mgr.create_favorite(
        CreateStreamRequest(name="DelMe", url="https://twitch.tv/del", start=True)
    )
    bc, _ = mgr.get_broadcaster(s.id)

    async def consume_one() -> list[bytes]:
        got: list[bytes] = []
        async for chunk in bc.subscribe():
            got.append(chunk)
        return got

    viewer_task = asyncio.create_task(consume_one())
    while not client.first_read_events or not client.first_read_events[0].is_set():
        await asyncio.sleep(0.005)
    await asyncio.sleep(0.02)
    assert bc.is_active is True

    await mgr.delete_stream(s.id)
    chunks = await asyncio.wait_for(viewer_task, timeout=1.0)
    assert len(chunks) >= 1
    assert mgr.get_stream(s.id) is None
    assert any(e["type"] == "stream_deleted" and e["stream_id"] == s.id for e in ws.events)
    assert bc.is_active is False
    assert client.closed_events[0].is_set()
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_default_name_and_update_name_preservation(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient(author=None)
    mgr = StreamManager(cfg, store, client, create_default_registry(), RecordingWs())
    await mgr.startup()

    # Stopped favorite without name falls back to hostname without probing
    fav = await mgr.create_favorite(CreateStreamRequest(url="https://twitch.tv/chan1", start=False))
    assert fav.name == "twitch.tv"
    assert client.probe_calls == []

    # Blank name in UpdateStreamRequest (coerced to None) preserves existing name
    updated = await mgr.update_stream(fav.id, UpdateStreamRequest(name="   "))
    assert updated.name == "twitch.tv"

    # Explicit non-empty name updates
    renamed = await mgr.update_stream(fav.id, UpdateStreamRequest(name="Channel One"))
    assert renamed.name == "Channel One"
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_quality_validation_and_get_broadcaster_errors(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient(qualities=["1080p60", "720p"])  # intentionally omits "best"/"worst"
    mgr = StreamManager(cfg, store, client, create_default_registry(), RecordingWs())
    await mgr.startup()

    with pytest.raises(KeyError):
        mgr.get_broadcaster("missing-id")

    stopped = await mgr.create_favorite(
        CreateStreamRequest(name="QTest", url="https://twitch.tv/qtest", start=False)
    )
    with pytest.raises(RuntimeError):
        mgr.get_broadcaster(stopped.id)

    # Invalid quality rejected on start without changing stream to running
    with pytest.raises(QualityNotAvailableError):
        await mgr.start_stream(stopped.id, quality="4k")
    assert mgr.get_stream(stopped.id).runtime_state == "stopped"

    # "best" and "worst" are always allowed even if absent from probed list
    started_best = await mgr.start_stream(stopped.id, quality="best")
    assert started_best.runtime_state == "running"
    assert started_best.quality == "best"

    started_worst = await mgr.start_stream(stopped.id, quality="worst")
    assert started_worst.runtime_state == "running"
    assert started_worst.quality == "worst"

    # Invalid quality also rejected on quick_play and create_favorite(start=True)
    with pytest.raises(QualityNotAvailableError):
        await mgr.quick_play(QuickPlayRequest(url="https://twitch.tv/qp", quality="480p"))
    with pytest.raises(QualityNotAvailableError):
        await mgr.create_favorite(
            CreateStreamRequest(url="https://twitch.tv/f2", quality="480p", start=True)
        )
    assert len(mgr.list_streams()) == 1
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_update_running_stream_recreates_broadcaster_and_closes_old(tmp_path) -> None:
    class AltPipeline(DirectMpegTsPipeline):
        name = "alt_ts"
        player_mode: PlayerMode = "native"

    registry: PipelineRegistry = create_default_registry()
    registry.register(AltPipeline())

    cfg = AppConfig(data_dir=tmp_path, idle_disconnect_grace_seconds=0.05)
    store = StateStore(tmp_path / "state.json")
    client = BlockingInfiniteClient()
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, client, registry, ws)
    await mgr.startup()

    s = await mgr.create_favorite(
        CreateStreamRequest(
            name="Chan",
            url="https://twitch.tv/chan",
            quality="1080p60",
            start=True,
        )
    )
    old_bc, old_pipe = mgr.get_broadcaster(s.id)
    assert old_pipe.name == "direct_ts"

    async def consume() -> list[bytes]:
        return [c async for c in old_bc.subscribe()]

    viewer_task = asyncio.create_task(consume())
    while not client.first_read_events or not client.first_read_events[0].is_set():
        await asyncio.sleep(0.005)
    await asyncio.sleep(0.02)

    # Change quality + pipeline while running
    updated = await mgr.update_stream(
        s.id,
        UpdateStreamRequest(quality="720p", pipeline="alt_ts"),
    )
    assert updated.quality == "720p"
    assert updated.pipeline == "alt_ts"
    assert updated.player_mode == "native"
    assert updated.runtime_state == "running"

    await asyncio.wait_for(viewer_task, timeout=1.0)
    assert old_bc.is_active is False
    assert client.closed_events[0].is_set()

    new_bc, new_pipe = mgr.get_broadcaster(s.id)
    assert new_bc is not old_bc
    assert new_pipe.name == "alt_ts"

    # New viewer opens stream with updated quality
    async with aclosing(new_bc.subscribe()) as chunks:
        async for _chunk in chunks:
            break
    assert client.open_requests[-1] == ("https://twitch.tv/chan", "720p")

    await mgr.shutdown()
    assert client.closed_events[1].is_set()


@pytest.mark.asyncio
async def test_probe_stream_and_midstream_error_and_ws_serialization(tmp_path) -> None:
    cfg = AppConfig(
        data_dir=tmp_path,
        idle_disconnect_grace_seconds=0.05,
        midstream_retry_attempts=0,
        midstream_retry_delay_seconds=0.0,
    )
    store = StateStore(tmp_path / "state.json")
    first_consumed = threading.Event()
    client = BlockingInfiniteClient(fail_after_packets=1, fail_gate=first_consumed)
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, client, create_default_registry(), ws)
    await mgr.startup()

    fav = await mgr.create_favorite(
        CreateStreamRequest(name="ErrChan", url="https://twitch.tv/err", start=False)
    )
    probed = await mgr.probe_stream(fav.id)
    assert probed.last_metadata is not None
    assert probed.last_metadata.author == "demo"
    assert isinstance(probed.last_metadata.probed_at, datetime)

    # Broadcast event serialized probed_at as JSON string
    probe_event = ws.events[-1]
    assert probe_event["type"] == "stream_updated"
    assert isinstance(probe_event["stream"]["last_metadata"]["probed_at"], str)

    await mgr.start_stream(fav.id)
    bc, _ = mgr.get_broadcaster(fav.id)
    got: list[bytes] = []
    async for chunk in bc.subscribe():
        got.append(chunk)
        first_consumed.set()
    assert len(got) == 1

    # Broadcaster mid-stream error transitions stream to error while keeping desired_state="running"
    view = mgr.get_stream(fav.id)
    assert view is not None
    assert view.runtime_state == "error"
    assert view.desired_state == "running"
    assert view.viewer_count == 0
    assert view.error_message is not None and "upstream connection dropped" in view.error_message

    # Persisted state still keeps desired_state="running"
    persisted = await store.load()
    assert persisted.streams[0].desired_state == "running"
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_shutdown_closes_active_viewers_without_clearing_desired_state(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = BlockingInfiniteClient()
    mgr = StreamManager(cfg, store, client, create_default_registry(), RecordingWs())
    await mgr.startup()

    s = await mgr.create_favorite(
        CreateStreamRequest(name="KeepAlive", url="https://twitch.tv/keep", start=True)
    )
    bc, _ = mgr.get_broadcaster(s.id)

    async def consume() -> list[bytes]:
        return [c async for c in bc.subscribe()]

    viewer_task = asyncio.create_task(consume())
    while not client.first_read_events or not client.first_read_events[0].is_set():
        await asyncio.sleep(0.005)
    await asyncio.sleep(0.02)

    await mgr.shutdown()
    await asyncio.wait_for(viewer_task, timeout=1.0)
    assert client.closed_events[0].is_set()
    assert bc.is_active is False

    # State file must still have desired_state="running"
    saved = await store.load()
    assert len(saved.streams) == 1
    assert saved.streams[0].desired_state == "running"


@pytest.mark.asyncio
async def test_concurrent_favorite_persistence_does_not_lose_updates(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient(probe_delay=0.02)
    mgr = StreamManager(cfg, store, client, create_default_registry(), RecordingWs())
    await mgr.startup()

    created = await asyncio.gather(
        *(
            mgr.create_favorite(
                CreateStreamRequest(
                    name=f"Stream-{i}",
                    url=f"https://twitch.tv/s{i}",
                    start=(i % 2 == 0),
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
async def test_update_name_preserves_viewer_and_invalid_quality_keeps_running(tmp_path) -> None:
    cfg = AppConfig(data_dir=tmp_path, idle_disconnect_grace_seconds=0.05)
    store = StateStore(tmp_path / "state.json")
    client = BlockingInfiniteClient()
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, client, create_default_registry(), ws)
    await mgr.startup()

    probed = await mgr.probe_url("https://twitch.tv/probeonly")
    assert probed.plugin == "twitch"

    s = await mgr.create_favorite(
        CreateStreamRequest(
            name="Original",
            url="https://twitch.tv/live",
            quality="1080p60",
            start=True,
        )
    )
    bc, _ = mgr.get_broadcaster(s.id)

    got: list[bytes] = []

    async def watch_two_chunks() -> None:
        async with aclosing(bc.subscribe()) as chunks:
            async for chunk in chunks:
                got.append(chunk)
                if len(got) >= 2:
                    break

    watch_task = asyncio.create_task(watch_two_chunks())
    while not client.first_read_events or not client.first_read_events[0].is_set():
        await asyncio.sleep(0.005)
    await asyncio.sleep(0.02)

    # Renaming does NOT reset active broadcaster or disconnect viewer
    renamed = await mgr.update_stream(s.id, UpdateStreamRequest(name="Renamed"))
    assert renamed.name == "Renamed"
    same_bc, _ = mgr.get_broadcaster(s.id)
    assert same_bc is bc

    # Invalid quality update fails atomically without breaking running broadcaster
    with pytest.raises(QualityNotAvailableError):
        await mgr.update_stream(s.id, UpdateStreamRequest(quality="4k"))
    still_bc, _ = mgr.get_broadcaster(s.id)
    assert still_bc is bc

    await asyncio.wait_for(watch_task, timeout=1.0)
    assert len(got) >= 2

    # Viewer count WS updates recorded 1 and 0
    viewer_counts = [
        e["stream"]["viewer_count"]
        for e in ws.events
        if e["type"] == "stream_updated" and e["stream"]["id"] == s.id
    ]
    assert 1 in viewer_counts
    assert viewer_counts[-1] == 0

    await mgr.shutdown()


@pytest.mark.asyncio
async def test_stale_broadcaster_error_does_not_clobber_replacement_and_restore_bad_quality(
    tmp_path,
) -> None:
    cfg = AppConfig(data_dir=tmp_path, idle_disconnect_grace_seconds=0.05)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient(qualities=["1080p60", "720p"])
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, client, create_default_registry(), ws)
    await mgr.startup()

    s = await mgr.create_favorite(
        CreateStreamRequest(
            name="Swap",
            url="https://twitch.tv/swap",
            quality="1080p60",
            start=True,
        )
    )
    old_bc, _ = mgr.get_broadcaster(s.id)

    # Replace broadcaster via quality update
    await mgr.update_stream(s.id, UpdateStreamRequest(quality="720p"))
    new_bc, _ = mgr.get_broadcaster(s.id)
    assert new_bc is not old_bc

    # Firing old broadcaster's error callback must be ignored
    assert old_bc._on_stream_error is not None
    await old_bc._on_stream_error("stale failure")
    current = mgr.get_stream(s.id)
    assert current is not None
    assert current.runtime_state == "running"
    assert current.error_message is None
    assert mgr.get_broadcaster(s.id)[0] is new_bc
    await mgr.shutdown()

    # Restart when previously selected quality ("720p") is no longer offered
    client_missing_q = FakeClient(qualities=["480p"])
    mgr2 = StreamManager(cfg, store, client_missing_q, create_default_registry(), RecordingWs())
    await mgr2.startup()
    restored = mgr2.get_stream(s.id)
    assert restored is not None
    assert restored.desired_state == "running"
    assert restored.runtime_state == "error"
    assert restored.error_message is not None and "720p" in restored.error_message
    await mgr2.shutdown()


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

    cfg = AppConfig(data_dir=tmp_path)
    store = FailingStore(tmp_path / "state.json")
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, FakeClient(), create_default_registry(), ws)
    await mgr.startup()

    # Rollback on persist error removes entry, closes its broadcaster, and emits no WS events
    fail_task = asyncio.create_task(
        mgr.create_favorite(
            CreateStreamRequest(name="FailSave", url="https://twitch.tv/fail", start=True)
        )
    )
    await store.save_started.wait()
    failing_views = mgr.list_streams()
    assert len(failing_views) == 1
    rolled_back_bc, _ = mgr.get_broadcaster(failing_views[0].id)
    store.allow_save.set()
    with pytest.raises(OSError, match="disk full"):
        await fail_task
    assert rolled_back_bc._closed is True
    assert mgr.list_streams() == []
    assert ws.events == []

    # Concurrent delete_stream while create_favorite is persisting cannot invert WS event order
    store.fail_save = False
    store.save_started.clear()
    store.allow_save.clear()

    create_task = asyncio.create_task(
        mgr.create_favorite(
            CreateStreamRequest(name="RaceSave", url="https://twitch.tv/race", start=True)
        )
    )
    await store.save_started.wait()

    views = mgr.list_streams()
    assert len(views) == 1
    sid = views[0].id
    delete_task = asyncio.create_task(mgr.delete_stream(sid))
    await asyncio.sleep(0.01)

    store.allow_save.set()
    created, _ = await asyncio.gather(create_task, delete_task)
    assert created.id == sid
    assert mgr.get_stream(sid) is None
    assert (await store.load()).streams == []
    event_types = [e["type"] for e in ws.events]
    assert event_types == ["stream_updated", "stream_deleted"]
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_concurrent_shutdown_during_probe_in_update_and_restore(tmp_path) -> None:
    class GatedProbeClient(BlockingInfiniteClient):
        def __init__(self) -> None:
            super().__init__()
            self.gate_probe = False
            self.probe_entered = asyncio.Event()
            self.allow_probe_exit = asyncio.Event()

        async def probe(self, url: str) -> StreamMetadata:
            self.probe_calls.append(url)
            if self.gate_probe:
                self.probe_entered.set()
                await self.allow_probe_exit.wait()
            return await super().probe(url)

    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = GatedProbeClient()
    mgr = StreamManager(cfg, store, client, create_default_registry(), RecordingWs())
    await mgr.startup()

    s = await mgr.create_favorite(
        CreateStreamRequest(
            name="GateChan",
            url="https://twitch.tv/gate",
            quality="1080p60",
            start=True,
        )
    )
    old_bc, _ = mgr.get_broadcaster(s.id)

    # 1. Concurrent shutdown while update_stream is awaiting probe()
    client.gate_probe = True
    update_task = asyncio.create_task(
        mgr.update_stream(s.id, UpdateStreamRequest(quality="720p"))
    )
    await client.probe_entered.wait()
    await mgr.shutdown()
    assert old_bc._closed is True

    client.allow_probe_exit.set()
    with pytest.raises(RuntimeError, match="shutting down"):
        await update_task
    assert mgr._entries[s.id].broadcaster is None
    with pytest.raises(RuntimeError):
        mgr.get_broadcaster(s.id)

    # 2. Concurrent shutdown while startup() is restoring a desired_state=="running" favorite
    client2 = GatedProbeClient()
    client2.gate_probe = True
    mgr2 = StreamManager(cfg, store, client2, create_default_registry(), RecordingWs())
    startup_task = asyncio.create_task(mgr2.startup())
    await client2.probe_entered.wait()
    await mgr2.shutdown()
    client2.allow_probe_exit.set()
    await startup_task

    restored = mgr2.get_stream(s.id)
    assert restored is not None
    assert restored.runtime_state == "stopped"
    assert restored.desired_state == "running"
    assert mgr2._entries[s.id].broadcaster is None
    assert (await store.load()).streams[0].desired_state == "running"


@pytest.mark.asyncio
async def test_manager_wires_resilience_config_and_recovers_from_transient_drop(tmp_path) -> None:
    attempt2_ready = threading.Event()
    attempt2_closed = threading.Event()

    class TransientThenOfflineClient(FakeClient):
        def __init__(self, *, mode: str) -> None:
            super().__init__()
            self._mode = mode

        def open_stream(self, url: str, quality: str) -> OpenedStream:
            self.open_calls += 1
            self.open_requests.append((url, quality))
            pkt = bytes([0x47]) + bytes([self.open_calls]) * 187

            if self._mode == "transient":
                if self.open_calls == 1:
                    return OpenedStream(
                        io.BytesIO(pkt * 2),
                        StreamMetadata(plugin="twitch", available_qualities=list(self.qualities)),
                        quality,
                    )

                class LiveAfterRecoveryIO:
                    def __init__(self) -> None:
                        self._sent = False

                    def read(self, size: int = 65536) -> bytes:
                        if not self._sent:
                            self._sent = True
                            attempt2_ready.set()
                            return pkt * 2
                        attempt2_closed.wait(timeout=2.0)
                        return b""

                    def close(self) -> None:
                        attempt2_closed.set()

                return OpenedStream(
                    LiveAfterRecoveryIO(),
                    StreamMetadata(plugin="twitch", available_qualities=list(self.qualities)),
                    quality,
                )

            if self.open_calls == 1:
                return OpenedStream(
                    io.BytesIO(pkt * 2),
                    StreamMetadata(plugin="twitch", available_qualities=list(self.qualities)),
                    quality,
                )
            raise StreamOfflineError("Channel ended")

    cfg = AppConfig(
        data_dir=tmp_path,
        idle_disconnect_grace_seconds=0.2,
        subscriber_queue_size=128,
        midstream_retry_attempts=2,
        midstream_retry_delay_seconds=0.0,
    )
    store = StateStore(tmp_path / "state.json")
    client = TransientThenOfflineClient(mode="transient")
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, client, create_default_registry(), ws)
    await mgr.startup()

    s = await mgr.create_favorite(
        CreateStreamRequest(name="Resilient", url="https://twitch.tv/resilient", start=True)
    )
    bc, _ = mgr.get_broadcaster(s.id)
    assert bc._subscriber_queue_size == 128
    assert bc._midstream_retry_attempts == 2
    assert bc._midstream_retry_delay_seconds == 0.0
    assert bc._idle_grace_seconds == 0.2

    # First viewer gets attempt 1's chunks; attempt 2 recovers cleanly without runtime_state="error"
    got1 = [chunk async for chunk in bc.subscribe()]
    assert len(got1) >= 1
    assert attempt2_ready.wait(timeout=1.0)
    view_after_recovery = mgr.get_stream(s.id)
    assert view_after_recovery is not None
    assert view_after_recovery.runtime_state == "running"
    assert client.open_calls == 2
    await mgr.shutdown()

    # Permanent StreamOfflineError on mid-stream retry fails fast to runtime_state="error"
    offline_client = TransientThenOfflineClient(mode="offline")
    mgr2 = StreamManager(
        cfg,
        StateStore(tmp_path / "state2.json"),
        offline_client,
        create_default_registry(),
        RecordingWs(),
    )
    await mgr2.startup()
    s2 = await mgr2.create_favorite(
        CreateStreamRequest(name="Ending", url="https://twitch.tv/ending", start=True)
    )
    bc2, _ = mgr2.get_broadcaster(s2.id)
    got2 = [chunk async for chunk in bc2.subscribe()]
    assert len(got2) >= 1
    assert offline_client.open_calls == 2
    ended_view = mgr2.get_stream(s2.id)
    assert ended_view is not None
    assert ended_view.runtime_state == "error"
    assert ended_view.error_message is not None and "Channel ended" in ended_view.error_message
    await mgr2.shutdown()
