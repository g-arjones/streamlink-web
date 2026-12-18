"""Tests for the Streamlink Python API adapter."""

import io
import threading
from pathlib import Path

import pytest
from streamlink.exceptions import NoPluginError, PluginError, StreamError

from streamlink_web.config import AppConfig
from streamlink_web.streamlink_client import (
    BUNDLED_PLUGINS_DIR,
    NoPluginFoundError,
    QualityNotAvailableError,
    RealStreamlinkClient,
    StreamOfflineError,
    StreamProbeError,
)


class FakeStream:
    def __init__(self, payload: bytes = b"data", open_error: Exception | None = None) -> None:
        self.payload = payload
        self.open_error = open_error
        self.closed = False
        self.close_count = 0

    def open(self) -> io.BytesIO:
        if self.open_error is not None:
            raise self.open_error
        buf = io.BytesIO(self.payload)
        orig_close = buf.close

        def tracked_close() -> None:
            self.closed = True
            self.close_count += 1
            orig_close()

        buf.close = tracked_close  # type: ignore[method-assign]
        return buf


class FakePlugin:
    def __init__(self, session, url, streams_map=None, error=None) -> None:
        self.id = "123"
        self.author = "streamer"
        self.title = "Live Show"
        self.category = "Gaming"
        self._streams = (
            streams_map
            if streams_map is not None
            else {"1080p60": FakeStream(), "best": FakeStream()}
        )
        self._error = error

    def streams(self):
        if self._error:
            raise self._error
        return self._streams


class FakeSession:
    def __init__(self, plugin_factory=None, resolve_error=None) -> None:
        self.options: dict[str, object] = {}
        self._plugin_factory = plugin_factory or (lambda s, u: FakePlugin(s, u))
        self._resolve_error = resolve_error

    def set_option(self, key: str, value: object) -> None:
        self.options[key] = value

    def resolve_url(self, url: str):
        if self._resolve_error:
            raise self._resolve_error
        return ("twitch", self._plugin_factory, url)


@pytest.mark.asyncio
async def test_probe_extracts_metadata_and_applies_options() -> None:
    created_sessions: list[FakeSession] = []

    def factory() -> FakeSession:
        s = FakeSession()
        created_sessions.append(s)
        return s

    cfg = AppConfig(streamlink_options={"hls-live-edge": 4})
    client = RealStreamlinkClient(cfg, session_factory=factory)
    meta = await client.probe("https://twitch.tv/streamer")
    assert meta.plugin == "twitch"
    assert meta.id == "123"
    assert meta.author == "streamer"
    assert meta.title == "Live Show"
    assert meta.category == "Gaming"
    assert meta.available_qualities == ["1080p60", "best"]
    assert created_sessions[0].options == {"hls-live-edge": 4}


@pytest.mark.asyncio
async def test_probe_maps_no_plugin_offline_and_plugin_error() -> None:
    c1 = RealStreamlinkClient(
        AppConfig(),
        session_factory=lambda: FakeSession(resolve_error=NoPluginError()),
    )
    with pytest.raises(NoPluginFoundError):
        await c1.probe("https://example.com/none")

    c2 = RealStreamlinkClient(
        AppConfig(),
        session_factory=lambda: FakeSession(
            plugin_factory=lambda s, u: FakePlugin(s, u, streams_map={})
        ),
    )
    with pytest.raises(StreamOfflineError):
        await c2.probe("https://twitch.tv/offline")

    c3 = RealStreamlinkClient(
        AppConfig(),
        session_factory=lambda: FakeSession(
            plugin_factory=lambda s, u: FakePlugin(s, u, error=PluginError("boom"))
        ),
    )
    with pytest.raises(StreamProbeError):
        await c3.probe("https://twitch.tv/broken")


@pytest.mark.asyncio
async def test_probe_timeout_maps_to_stream_probe_error() -> None:
    gate = threading.Event()

    class SlowSession(FakeSession):
        def resolve_url(self, url: str):
            gate.wait(timeout=2.0)
            return super().resolve_url(url)

    client = RealStreamlinkClient(
        AppConfig(probe_timeout_seconds=0.05),
        session_factory=SlowSession,
    )
    try:
        with pytest.raises(StreamProbeError, match="timed out"):
            await client.probe("https://twitch.tv/slow")
    finally:
        gate.set()


def test_open_stream_validates_quality_and_closes_idempotently() -> None:
    fake = FakeStream(b"hello")
    client = RealStreamlinkClient(
        AppConfig(),
        session_factory=lambda: FakeSession(
            plugin_factory=lambda s, u: FakePlugin(s, u, streams_map={"720p": fake, "best": fake})
        ),
    )
    with pytest.raises(QualityNotAvailableError) as exc:
        client.open_stream("https://twitch.tv/s", "4k")
    assert exc.value.requested == "4k"
    assert exc.value.available == ["720p", "best"]
    assert exc.value.metadata is not None
    assert exc.value.metadata.plugin == "twitch"
    assert exc.value.metadata.available_qualities == ["720p", "best"]

    opened = client.open_stream("https://twitch.tv/s", "720p")
    assert opened.resolved_quality == "720p"
    assert opened.metadata.plugin == "twitch"
    assert opened.read(16) == b"hello"
    opened.close()
    opened.close()  # idempotent
    assert fake.closed is True
    assert fake.close_count == 1


def test_open_stream_maps_open_error_and_is_thread_safe_on_close() -> None:
    broken = FakeStream(open_error=StreamError("cannot open"))
    c_err = RealStreamlinkClient(
        AppConfig(),
        session_factory=lambda: FakeSession(
            plugin_factory=lambda s, u: FakePlugin(s, u, streams_map={"best": broken})
        ),
    )
    with pytest.raises(StreamProbeError):
        c_err.open_stream("https://twitch.tv/s", "best")

    good = FakeStream(b"bytes")
    c_ok = RealStreamlinkClient(
        AppConfig(),
        session_factory=lambda: FakeSession(
            plugin_factory=lambda s, u: FakePlugin(s, u, streams_map={"best": good})
        ),
    )
    opened = c_ok.open_stream("https://twitch.tv/s", "best")

    barrier = threading.Barrier(4)
    threads = []
    for _ in range(4):
        def _close() -> None:
            barrier.wait()
            opened.close()

        t = threading.Thread(target=_close)
        t.start()
        threads.append(t)
    for t in threads:
        t.join(timeout=2.0)

    assert good.closed is True
    assert good.close_count == 1


@pytest.mark.asyncio
async def test_probe_invokes_get_metadata_for_lazy_metadata_plugins() -> None:
    class LazyMetadataPlugin:
        def __init__(self, session, url) -> None:
            self.id = None
            self.author = None
            self.title = None
            self.category = None
            self.metadata_calls = 0

        def streams(self):
            return {"1080p60": FakeStream(), "best": FakeStream()}

        def get_metadata(self):
            self.metadata_calls += 1
            self.id = "98765"
            self.author = "LazyChannel"
            self.title = "Streamlink 8.x Lazy Title"
            self.category = "Software and Game Development"
            return {
                "id": self.id,
                "author": self.author,
                "title": self.title,
                "category": self.category,
            }

    plugins: list[LazyMetadataPlugin] = []

    def plugin_factory(session, url):
        plugin = LazyMetadataPlugin(session, url)
        plugins.append(plugin)
        return plugin

    client = RealStreamlinkClient(
        AppConfig(),
        session_factory=lambda: FakeSession(plugin_factory=plugin_factory),
    )
    meta = await client.probe("https://twitch.tv/lazychannel")

    assert len(plugins) == 1
    assert plugins[0].metadata_calls == 1
    assert meta.id == "98765"
    assert meta.author == "LazyChannel"
    assert meta.title == "Streamlink 8.x Lazy Title"
    assert meta.category == "Software and Game Development"
    assert meta.available_qualities == ["1080p60", "best"]


@pytest.mark.asyncio
async def test_probe_and_open_map_plugin_init_and_metadata_errors() -> None:
    def failing_init_plugin(session, url):
        raise PluginError("The input URL did not match any of this plugin's matchers")

    c_init = RealStreamlinkClient(
        AppConfig(),
        session_factory=lambda: FakeSession(plugin_factory=failing_init_plugin),
    )
    with pytest.raises(StreamProbeError, match="Failed to fetch streams"):
        await c_init.probe("https://twitch.tv/bad-match")
    with pytest.raises(StreamProbeError, match="Failed to fetch streams"):
        c_init.open_stream("https://twitch.tv/bad-match", "best")

    class BrokenMetaPlugin(FakePlugin):
        def get_metadata(self):
            raise PluginError("metadata API failed")

    c_meta = RealStreamlinkClient(
        AppConfig(),
        session_factory=lambda: FakeSession(plugin_factory=lambda s, u: BrokenMetaPlugin(s, u)),
    )
    with pytest.raises(StreamProbeError, match="Failed to fetch metadata"):
        await c_meta.probe("https://twitch.tv/broken-meta")


def test_create_session_loads_bundled_and_configured_plugin_dirs_with_override_order(
    tmp_path, caplog
) -> None:
    override_dir = tmp_path / "custom_plugins"
    override_dir.mkdir()
    missing_dir = tmp_path / "does_not_exist"
    not_a_dir = tmp_path / "plain_file.txt"
    not_a_dir.write_text("x", encoding="utf-8")

    plugin_file = override_dir / "example_override.py"
    plugin_file.write_text(
        "import re\n"
        "from streamlink.plugin import Plugin, pluginmatcher\n"
        "@pluginmatcher(re.compile(r'https?://example\\.invalid/test'))\n"
        "class ExampleOverride(Plugin):\n"
        "    def _get_streams(self):\n"
        "        return {}\n"
        "__plugin__ = ExampleOverride\n",
        encoding="utf-8",
    )

    loaded_paths: list[Path] = []

    class RecordingPlugins:
        def load_path(self, path: Path) -> bool:
            loaded_paths.append(Path(path))
            return True

    class RecordingSession(FakeSession):
        def __init__(self) -> None:
            super().__init__()
            self.plugins = RecordingPlugins()

    cfg = AppConfig(plugin_dirs=[override_dir, missing_dir, not_a_dir])
    client = RealStreamlinkClient(cfg, session_factory=RecordingSession)
    with caplog.at_level("WARNING"):
        client._create_session()

    assert loaded_paths == [BUNDLED_PLUGINS_DIR, override_dir]
    assert str(missing_dir) in caplog.text
    assert str(not_a_dir) in caplog.text

    real_client = RealStreamlinkClient(AppConfig(plugin_dirs=[override_dir]))
    real_session = real_client._create_session()
    name, _cls, _resolved = real_session.resolve_url("https://example.invalid/test")
    assert name == "example_override"


def test_create_session_expands_tilde_in_plugin_dirs(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    tilde_dir = tmp_path / "my_plugins"
    tilde_dir.mkdir()

    loaded_paths: list[Path] = []

    class RecordingPlugins:
        def load_path(self, path: Path) -> bool:
            loaded_paths.append(Path(path))
            return True

    class RecordingSession(FakeSession):
        def __init__(self) -> None:
            super().__init__()
            self.plugins = RecordingPlugins()

    client = RealStreamlinkClient(
        AppConfig(plugin_dirs=[Path("~/my_plugins")]),
        session_factory=RecordingSession,
    )
    client._create_session()
    assert loaded_paths == [BUNDLED_PLUGINS_DIR, tilde_dir]


@pytest.mark.parametrize(
    ("options", "low_latency", "live_edge"),
    [(None, False, 3), ({"kick-low-latency": True, "hls-live-edge": "1"}, True, 1)],
)
def test_real_kick_plugin_passes_hls_options_to_worker(options, low_latency, live_edge) -> None:
    import json

    from requests import Response
    from streamlink import Streamlink

    def make_response(url: str, body: str, status_code: int = 200) -> Response:
        raw_bytes = body.encode("utf-8")
        resp = Response()
        resp.status_code = status_code
        resp.url = url
        resp._content = raw_bytes
        resp.raw = io.BytesIO(raw_bytes)
        resp.encoding = "utf-8"
        return resp

    def session_factory() -> Streamlink:
        session = Streamlink()

        def fake_get(url: str, *_args, **_kwargs) -> Response:
            if "kick.com/api/v2/channels/testchannel/livestream" in url:
                payload = {
                    "data": {
                        "playback_url": "https://cdn.kick.com/master.m3u8",
                        "id": 42,
                        "category": {"name": "Gaming"},
                        "session_title": "Low Latency Stream",
                    }
                }
                return make_response(url, json.dumps(payload))
            if url == "https://cdn.kick.com/master.m3u8":
                playlist = (
                    "#EXTM3U\n"
                    "#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\n"
                    "https://cdn.kick.com/1080p.m3u8\n"
                )
                return make_response(url, playlist)
            raise AssertionError(f"Unexpected HTTP GET: {url}")

        session.http.get = fake_get  # type: ignore[method-assign]
        return session

    cfg = AppConfig() if options is None else AppConfig(streamlink_options=options)
    client = RealStreamlinkClient(cfg, session_factory=session_factory)
    meta, streams = client._resolve_streams("https://kick.com/testchannel")

    assert meta.plugin == "kick"
    assert meta.author == "testchannel"
    assert meta.title == "Low Latency Stream"

    stream = streams["1080p"]
    assert type(stream).__name__ == "KickHLSStream"
    assert stream.low_latency is low_latency
    assert stream.session.get_option("hls-live-edge") == live_edge
    assert isinstance(stream.session.get_option("hls-live-edge"), int)
    assert "kick-low-latency" not in stream.session.options

    reader = stream.__reader__(stream)
    try:
        if low_latency:
            assert reader.worker.reload_time == "segment"
        assert reader.worker.live_edge == live_edge
        assert reader.writer.stream_data is True
        assert stream.session.get_option("hls-segment-stream-data") is True
    finally:
        reader.writer.close()


def test_plugin_options_apply_defaults_custom_argument_names_and_coercions(
    tmp_path, caplog
) -> None:
    from streamlink import Streamlink
    from streamlink.plugins.kick import Kick
    from streamlink.plugins.nicolive import NicoLive
    from streamlink.plugins.twitch import Twitch

    # 1. Application defaults are applied to the session and plugins
    default_client = RealStreamlinkClient(AppConfig())
    default_session = default_client._create_session()
    twitch_default_opts = default_client._build_plugin_options("twitch", Twitch)
    assert twitch_default_opts is not None
    assert twitch_default_opts.get("supported-codecs") == ["h264"]
    assert twitch_default_opts.get("low-latency") is False
    # Mutating returned default list does not mutate class-level argument default
    twitch_default_opts.get("supported-codecs").append("av1")
    fresh_twitch_opts = default_client._build_plugin_options("twitch", Twitch)
    assert fresh_twitch_opts is not None
    assert fresh_twitch_opts.get("supported-codecs") == ["h264"]
    assert default_session.get_option("hls-live-edge") == 3

    # 2. Custom argument_name (niconico-*), HMS coercion, comma_list_filter, keyvalue append,
    #    underscore & leading-dash key variants, and string bool coercion
    configured = RealStreamlinkClient(
        AppConfig(
            streamlink_options={
                "kick_low_latency": "yes",
                "--twitch-low-latency": True,
                "twitch-supported-codecs": "h264,h265,bogus",
                "twitch-api-header": {"Authorization": "OAuth secret", "X-Test": "1"},
                "twitch-access-token-param": ["playerType=site", "platform=web"],
                "niconico-email": "user@example.com",
                "niconico-timeshift-offset": "00:01:30",
            }
        )
    )
    kick_opts = configured._build_plugin_options("kick", Kick)
    assert kick_opts is not None
    assert kick_opts.get("low-latency") is True

    twitch_opts = configured._build_plugin_options("twitch", Twitch)
    assert twitch_opts is not None
    assert twitch_opts.get("low-latency") is True
    assert twitch_opts.get("supported-codecs") == ["h264", "h265"]
    assert twitch_opts.get("api-header") == [("Authorization", "OAuth secret"), ("X-Test", "1")]
    assert twitch_opts.get("access-token-param") == [("playerType", "site"), ("platform", "web")]

    nico_opts = configured._build_plugin_options("nicolive", NicoLive)
    assert nico_opts is not None
    assert nico_opts.get("email") == "user@example.com"
    assert nico_opts.get("timeshift-offset") == 90

    # List input for comma_list_filter, empty list/string handling,
    # and single string for append+keyvalue
    alt_client = RealStreamlinkClient(
        AppConfig(
            streamlink_options={
                "twitch-supported-codecs": ["av1", "h264"],
                "twitch-api-header": "Authorization=OAuth single",
            }
        )
    )
    alt_twitch_opts = alt_client._build_plugin_options("twitch", Twitch)
    assert alt_twitch_opts is not None
    assert alt_twitch_opts.get("supported-codecs") == ["av1", "h264"]
    assert alt_twitch_opts.get("api-header") == [("Authorization", "OAuth single")]

    # Empty list for comma_list argument must stay [] rather than [""]
    from streamlink.plugin import Plugin, pluginargument

    @pluginargument("tags", type="comma_list")
    class CommaListPlugin(Plugin):
        def _get_streams(self):
            return {}

    empty_comma_opts = RealStreamlinkClient(
        AppConfig(streamlink_options={"commalist-tags": []})
    )._build_plugin_options("commalist", CommaListPlugin)
    assert empty_comma_opts is not None
    assert empty_comma_opts.get("tags") == []

    blank_comma_opts = RealStreamlinkClient(
        AppConfig(streamlink_options={"commalist-tags": "   "})
    )._build_plugin_options("commalist", CommaListPlugin)
    assert blank_comma_opts is not None
    assert blank_comma_opts.get("tags") == []

    # 3. Sideloaded custom plugin with @pluginargument receives options through _resolve_streams
    custom_dir = tmp_path / "custom_plugins"
    custom_dir.mkdir()
    (custom_dir / "customopt.py").write_text(
        "import re\n"
        "from streamlink.plugin import Plugin, pluginargument, pluginmatcher\n"
        "from streamlink.stream.http import HTTPStream\n"
        "@pluginmatcher(re.compile(r'https?://customopt\\.invalid/(?P<ch>\\w+)'))\n"
        "@pluginargument('mode', choices=['fast', 'slow'], default='slow')\n"
        "@pluginargument('retries', type='int', default=2)\n"
        "@pluginargument('turbo', action='store_true')\n"
        "class CustomOptPlugin(Plugin):\n"
        "    def _get_streams(self):\n"
        "        vals = (\n"
        "            self.get_option('mode'),\n"
        "            self.get_option('retries'),\n"
        "            self.get_option('turbo'),\n"
        "        )\n"
        "        self.title = ':'.join(str(v) for v in vals)\n"
        "        return {'best': HTTPStream(self.session, 'https://customopt.invalid/stream.ts')}\n"
        "__plugin__ = CustomOptPlugin\n",
        encoding="utf-8",
    )

    custom_client = RealStreamlinkClient(
        AppConfig(
            plugin_dirs=[custom_dir],
            streamlink_options={
                "customopt-mode": "fast",
                "customopt-retries": "5",
                "customopt-turbo": True,
            },
        ),
        session_factory=Streamlink,
    )
    custom_session = custom_client._create_session()
    assert "customopt-mode" not in custom_session.options
    assert "customopt-retries" not in custom_session.options
    assert "customopt-turbo" not in custom_session.options

    custom_meta, _ = custom_client._resolve_streams("https://customopt.invalid/live")
    assert custom_meta.plugin == "customopt"
    assert custom_meta.title == "fast:5:True"

    # 4. Invalid plugin option values log a warning and fall back to defaults
    invalid_client = RealStreamlinkClient(
        AppConfig(
            plugin_dirs=[custom_dir],
            streamlink_options={
                "customopt-mode": "invalid-choice",
                "customopt-retries": "not-an-int",
                "customopt-turbo": "not-a-bool",
            },
        ),
        session_factory=Streamlink,
    )
    with caplog.at_level("WARNING"):
        fallback_meta, _ = invalid_client._resolve_streams("https://customopt.invalid/live")
    assert fallback_meta.title == "slow:2:False"
    assert "customopt-mode" in caplog.text
    assert "customopt-retries" in caplog.text
    assert "customopt-turbo" in caplog.text


def test_session_options_coerce_string_and_collection_types_and_skip_invalid(caplog) -> None:
    cfg = AppConfig(
        streamlink_options={
            "hls-live-edge": "1",
            "ringbuffer-size": "8M",
            "hls-segment-stream-data": "true",
            "http-ssl-verify": "false",
            "http-timeout": "12.5",
            "hls-start-offset": "1m30s",
            "hls-audio-select": "en,de",
            "hls-segment-ignore-names": "",
            "http-headers": ["X-Test=abc", "X-Second=def"],
            "webbrowser-cdp-port": "9222",
            "stream-segment-threads": "not-an-int",
            "dash-manifest-reload-attempts": True,
        }
    )
    client = RealStreamlinkClient(cfg)
    with caplog.at_level("WARNING"):
        session = client._create_session()

    assert session.get_option("hls-live-edge") == 1
    assert isinstance(session.get_option("hls-live-edge"), int)
    assert session.get_option("ringbuffer-size") == 8 * 1024 * 1024
    assert session.get_option("hls-segment-stream-data") is True
    assert session.get_option("http-ssl-verify") is False
    assert session.get_option("http-timeout") == 12.5
    assert session.get_option("hls-start-offset") == 90.0
    assert session.get_option("hls-audio-select") == ["en", "de"]
    assert session.get_option("hls-segment-ignore-names") == []
    assert session.http.headers["X-Test"] == "abc"
    assert session.http.headers["X-Second"] == "def"
    assert session.get_option("webbrowser-cdp-port") == 9222

    # Dict http-headers and list hls-segment-ignore-names also pass through cleanly
    dict_session = RealStreamlinkClient(
        AppConfig(
            streamlink_options={
                "http-headers": {"X-Dict": "1"},
                "hls-segment-ignore-names": ["000", "001"],
            }
        )
    )._create_session()
    assert dict_session.http.headers["X-Dict"] == "1"
    assert dict_session.get_option("hls-segment-ignore-names") == ["000", "001"]

    # Invalid values skipped with warnings, preserving Streamlink defaults
    assert session.get_option("stream-segment-threads") == 1
    assert session.get_option("dash-manifest-reload-attempts") == 3
    assert "stream-segment-threads" in caplog.text
    assert "dash-manifest-reload-attempts" in caplog.text
