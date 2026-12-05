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
