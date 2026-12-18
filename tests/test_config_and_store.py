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
    options = {
        "kick-low-latency": False,
        "twitch-low-latency": False,
        "hls-segment-stream-data": True,
        "hls-live-edge": 3,
    }
    assert cfg.probe_timeout_seconds == 10
    assert cfg.hls_live_sync_seconds == 7.5
    assert cfg.streamlink_options == options
    written = json.loads((tmp_path / "config.json").read_text())
    assert written["probe_timeout_seconds"] == 10
    assert written["hls_live_sync_seconds"] == 7.5
    assert written["streamlink_options"] == options

    (tmp_path / "config.json").write_text(json.dumps({"port": 9000, "default_quality": "720p"}))
    monkeypatch.setenv("STREAMLINK_WEB_PORT", "9123")
    monkeypatch.setenv("STREAMLINK_WEB_HLS_LIVE_SYNC_SECONDS", "3.5")
    cfg2 = load_config(data_dir=tmp_path)
    assert cfg2.hls_live_sync_seconds == 3.5
    assert cfg2.streamlink_options == options
    assert cfg2.port == 9123  # env wins over file
    assert cfg2.default_quality == "720p"  # file wins over default


def test_partial_config_preserves_explicit_values_and_empty_options(tmp_path):
    path = tmp_path / "config.json"
    overrides = {"probe_timeout_seconds": 12, "streamlink_options": {}}
    path.write_text(json.dumps(overrides))
    cfg = load_config(data_dir=tmp_path)
    assert cfg.probe_timeout_seconds == 12
    assert cfg.streamlink_options == {}
    assert cfg.hls_live_sync_seconds == 7.5
    assert json.loads(path.read_text()) == overrides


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


def test_load_config_streamlink_options_accepts_scalars_lists_and_dicts(tmp_path, monkeypatch):
    file_opts = {
        "kick-low-latency": True,
        "hls-live-edge": "1",
        "twitch-supported-codecs": ["h264", "h265"],
        "twitch-api-header": {"Authorization": "OAuth token"},
    }
    (tmp_path / "config.json").write_text(json.dumps({"streamlink_options": file_opts}))
    cfg_file = load_config(data_dir=tmp_path)
    assert cfg_file.streamlink_options == file_opts

    env_opts = {
        "http-headers": {"User-Agent": "CustomAgent"},
        "hls-audio-select": ["en", "de"],
    }
    monkeypatch.setenv("STREAMLINK_WEB_STREAMLINK_OPTIONS", json.dumps(env_opts))
    cfg_env = load_config(data_dir=tmp_path)
    assert cfg_env.streamlink_options == env_opts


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

    upd = UpdateStreamRequest(quality="720p")
    assert upd.url is None

    qp = QuickPlayRequest(url=" https://twitch.tv/a ", name="  Chan  ")
    assert qp.url == "https://twitch.tv/a"
    assert qp.name == "Chan"
    qp_blank = QuickPlayRequest(url="https://twitch.tv/a", name="   ")
    assert qp_blank.name is None

    meta = StreamMetadata(plugin="twitch", author="chan", available_qualities=["best"])
    view = StreamView(
        id="abc123",
        name="chan",
        url="https://twitch.tv/chan",
        quality="best",
        is_favorite=True,
        viewer_count=1,
        last_metadata=meta,
    )
    assert view.hls_url == "/streams/abc123/index.m3u8"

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
            )
        ]
    )
    await store.save(state)
    loaded = await store.load()
    assert len(loaded.streams) == 1
    assert loaded.streams[0].quality == "1080p60"
    assert list(tmp_path.glob("*.tmp")) == []


@pytest.mark.asyncio
async def test_legacy_config_and_state_files_load_cleanly_ignoring_removed_fields(tmp_path):
    (tmp_path / "config.json").write_text(
        json.dumps(
            {
                "port": 8081,
                "idle_disconnect_grace_seconds": 10.0,
                "subscriber_queue_size": 256,
                "midstream_retry_attempts": 2,
                "midstream_retry_delay_seconds": 1.0,
            }
        ),
        encoding="utf-8",
    )
    cfg = load_config(data_dir=tmp_path)
    assert cfg.port == 8081
    assert not hasattr(cfg, "idle_disconnect_grace_seconds")
    assert not hasattr(cfg, "subscriber_queue_size")
    assert not hasattr(cfg, "midstream_retry_attempts")
    assert not hasattr(cfg, "midstream_retry_delay_seconds")

    state_path = tmp_path / "state.json"
    state_path.write_text(
        json.dumps(
            {
                "version": 1,
                "streams": [
                    {
                        "id": "s1",
                        "name": "Legacy",
                        "url": "https://twitch.tv/legacy",
                        "quality": "1080p60",
                        "pipeline": "direct_ts",
                        "desired_state": "running",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    store = StateStore(state_path)
    loaded = await store.load()
    assert len(loaded.streams) == 1
    assert loaded.streams[0].id == "s1"
    assert not hasattr(loaded.streams[0], "desired_state")
    assert list(tmp_path.glob("state.json.corrupt.*")) == []

    # Re-saving drops legacy desired_state cleanly
    await store.save(loaded)
    resaved = json.loads(state_path.read_text(encoding="utf-8"))
    assert "desired_state" not in resaved["streams"][0]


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


def test_config_remux_and_hls_defaults(tmp_path):
    cfg = load_config(data_dir=tmp_path)
    assert cfg.ffmpeg_path is None
    assert cfg.hls_idle_timeout_seconds == 25.0
    assert cfg.hls_startup_timeout_seconds == 20.0


@pytest.mark.parametrize(
    "field_name",
    ["hls_idle_timeout_seconds", "hls_startup_timeout_seconds"],
)
@pytest.mark.parametrize("bad_value", [0.0, -1.0])
def test_config_hls_timeouts_reject_non_positive(field_name, bad_value):
    with pytest.raises(ValidationError):
        AppConfig(**{field_name: bad_value})


def test_stream_view_populates_hls_url():
    view = StreamView(
        id="abc123",
        name="Test",
        url="https://example.com/live",
        quality="best",
        is_favorite=True,
        viewer_count=0,
    )
    assert view.hls_url == "/streams/abc123/index.m3u8"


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


@pytest.mark.parametrize("target", [0, -1, float("nan"), float("inf")])
def test_hls_sync_target_must_be_positive_and_finite(target):
    with pytest.raises(ValidationError):
        AppConfig(hls_live_sync_seconds=target)
