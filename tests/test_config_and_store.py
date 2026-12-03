import json

import pytest
from pydantic import ValidationError

from streamlink_web.config import AppConfig, load_config
from streamlink_web.models import (
    AppState,
    CreateStreamRequest,
    HealthResponse,
    PersistedStream,
    ProbeRequest,
    QuickPlayRequest,
    StartStreamRequest,
    StreamMetadata,
    StreamView,
    UpdateStreamRequest,
    WsSnapshotEvent,
    WsStreamDeletedEvent,
    WsStreamUpdatedEvent,
)
from streamlink_web.store import StateStore


def test_load_config_creates_default_file_and_applies_env_override(tmp_path, monkeypatch):
    cfg = load_config(data_dir=tmp_path)
    assert isinstance(cfg, AppConfig)
    assert (tmp_path / "config.json").exists()
    assert cfg.port == 8000
    assert cfg.default_pipeline == "direct_ts"
    assert cfg.idle_disconnect_grace_seconds == 10.0
    assert cfg.subscriber_queue_size == 256
    assert cfg.midstream_retry_attempts == 2
    assert cfg.midstream_retry_delay_seconds == 1.0

    (tmp_path / "config.json").write_text(json.dumps({"port": 9000, "default_quality": "720p"}))
    monkeypatch.setenv("STREAMLINK_WEB_PORT", "9123")
    cfg2 = load_config(data_dir=tmp_path)
    assert cfg2.port == 9123  # env wins over file
    assert cfg2.default_quality == "720p"  # file wins over default


def test_load_config_uses_env_data_dir_when_argument_omitted(tmp_path, monkeypatch):
    env_dir = tmp_path / "env_data"
    monkeypatch.setenv("STREAMLINK_WEB_DATA_DIR", str(env_dir))
    cfg = load_config()
    assert cfg.data_dir == env_dir
    assert (env_dir / "config.json").exists()


def test_load_config_does_not_persist_env_override_into_new_config_file(tmp_path, monkeypatch):
    monkeypatch.setenv("STREAMLINK_WEB_PORT", "9123")
    cfg = load_config(data_dir=tmp_path)
    assert cfg.port == 9123

    written = json.loads((tmp_path / "config.json").read_text(encoding="utf-8"))
    assert written["port"] == 8000

    monkeypatch.delenv("STREAMLINK_WEB_PORT")
    cfg_after = load_config(data_dir=tmp_path)
    assert cfg_after.port == 8000


def test_load_config_plugin_dirs_from_file_and_env(tmp_path, monkeypatch):
    cfg = load_config(data_dir=tmp_path)
    assert cfg.plugin_dirs == []

    dir_a = tmp_path / "plugins_a"
    dir_b = tmp_path / "plugins_b"
    (tmp_path / "config.json").write_text(json.dumps({"plugin_dirs": [str(dir_a)]}))
    cfg_file = load_config(data_dir=tmp_path)
    assert cfg_file.plugin_dirs == [dir_a]

    monkeypatch.setenv("STREAMLINK_WEB_PLUGIN_DIRS", json.dumps([str(dir_b)]))
    cfg_env = load_config(data_dir=tmp_path)
    assert cfg_env.plugin_dirs == [dir_b]


def test_load_config_resilience_overrides_and_validation(tmp_path, monkeypatch):
    (tmp_path / "config.json").write_text(
        json.dumps(
            {
                "idle_disconnect_grace_seconds": 12.5,
                "subscriber_queue_size": 512,
                "midstream_retry_attempts": 4,
                "midstream_retry_delay_seconds": 0.5,
            }
        )
    )
    cfg_file = load_config(data_dir=tmp_path)
    assert cfg_file.idle_disconnect_grace_seconds == 12.5
    assert cfg_file.subscriber_queue_size == 512
    assert cfg_file.midstream_retry_attempts == 4
    assert cfg_file.midstream_retry_delay_seconds == 0.5

    monkeypatch.setenv("STREAMLINK_WEB_SUBSCRIBER_QUEUE_SIZE", "128")
    monkeypatch.setenv("STREAMLINK_WEB_MIDSTREAM_RETRY_ATTEMPTS", "1")
    monkeypatch.setenv("STREAMLINK_WEB_MIDSTREAM_RETRY_DELAY_SECONDS", "2.5")
    cfg_env = load_config(data_dir=tmp_path)
    assert cfg_env.subscriber_queue_size == 128
    assert cfg_env.midstream_retry_attempts == 1
    assert cfg_env.midstream_retry_delay_seconds == 2.5

    with pytest.raises(ValidationError):
        AppConfig(subscriber_queue_size=0)
    with pytest.raises(ValidationError):
        AppConfig(midstream_retry_attempts=-1)
    with pytest.raises(ValidationError):
        AppConfig(midstream_retry_delay_seconds=-0.5)
    with pytest.raises(ValidationError):
        AppConfig(idle_disconnect_grace_seconds=-1.0)


@pytest.mark.parametrize(
    "bad_url",
    ["file:///etc/passwd", "javascript:alert(1)", "   ", "ftp://host/s", "https://"],
)
def test_stream_url_rejects_non_http_schemes(bad_url):
    with pytest.raises(ValidationError):
        CreateStreamRequest(name="Bad", url=bad_url)
    with pytest.raises(ValidationError):
        UpdateStreamRequest(url=bad_url)
    with pytest.raises(ValidationError):
        ProbeRequest(url=bad_url)
    with pytest.raises(ValidationError):
        QuickPlayRequest(url=bad_url)


def test_models_trim_urls_and_compute_stream_view_defaults():
    req = CreateStreamRequest(url="  https://twitch.tv/chan  ")
    assert req.url == "https://twitch.tv/chan"
    assert req.name is None
    assert req.quality == "best"
    assert req.pipeline == "direct_ts"
    assert req.start is False

    upd = UpdateStreamRequest(quality="720p")
    assert upd.url is None

    start_req = StartStreamRequest()
    assert start_req.quality is None

    meta = StreamMetadata(plugin="twitch", author="chan", available_qualities=["best"])
    view = StreamView(
        id="abc123",
        name="chan",
        url="https://twitch.tv/chan",
        quality="best",
        pipeline="direct_ts",
        desired_state="running",
        runtime_state="running",
        is_favorite=True,
        viewer_count=1,
        player_mode="mpegts",
        last_metadata=meta,
    )
    assert view.stream_url == "/streams/abc123/stream.ts"

    health = HealthResponse(lan_urls=["http://192.168.1.10:8000"])
    assert health.status == "ok"

    snap = WsSnapshotEvent(streams=[view])
    updated = WsStreamUpdatedEvent(stream=view)
    deleted = WsStreamDeletedEvent(stream_id="abc123")
    assert snap.type == "snapshot"
    assert updated.type == "stream_updated"
    assert deleted.type == "stream_deleted"


@pytest.mark.asyncio
async def test_state_store_round_trip_and_atomic_write(tmp_path):
    store = StateStore(tmp_path / "state.json")
    assert (await store.load()).streams == []

    state = AppState(
        streams=[
            PersistedStream(
                id="s1",
                name="Chan",
                url="https://twitch.tv/chan",
                quality="1080p60",
                desired_state="running",
            )
        ]
    )
    await store.save(state)
    loaded = await store.load()
    assert len(loaded.streams) == 1
    assert loaded.streams[0].desired_state == "running"
    assert list(tmp_path.glob("*.tmp")) == []


@pytest.mark.asyncio
async def test_state_store_backs_up_corrupt_json_and_recovers(tmp_path):
    path = tmp_path / "state.json"
    path.write_text("{corrupt json")
    store = StateStore(path)
    loaded = await store.load()
    assert loaded.streams == []
    backups = list(tmp_path.glob("state.json.corrupt.*"))
    assert len(backups) == 1
    assert backups[0].read_text() == "{corrupt json"
    assert not path.exists()


@pytest.mark.asyncio
async def test_state_store_backs_up_schema_invalid_json_and_recovers(tmp_path):
    path = tmp_path / "state.json"
    bad_payload = json.dumps({"streams": [{"id": "s1", "url": "ftp://bad"}]})
    path.write_text(bad_payload)
    store = StateStore(path)
    loaded = await store.load()
    assert loaded.streams == []
    backups = list(tmp_path.glob("state.json.corrupt.*"))
    assert len(backups) == 1
    assert backups[0].read_text() == bad_payload
