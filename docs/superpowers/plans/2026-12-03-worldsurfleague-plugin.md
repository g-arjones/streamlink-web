# World Surf League Streamlink Plugin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a standalone-compatible Streamlink 8.x plugin for `worldsurfleague.com` (VOD posts, `/videoembed`, homepage, and best-effort live events) and wire automatic + configurable plugin directory loading into `streamlink-web`.

**Architecture:** `RealStreamlinkClient._create_session()` loads bundled plugins from `src/streamlink_web/plugins/` followed by any user-configured `AppConfig.plugin_dirs` via `session.plugins.load_path(...)`. Inside `src/streamlink_web/plugins/worldsurfleague.py`, a pure Streamlink plugin (zero `streamlink_web` imports) parses WSL pages for `video-item-player` or YouTube embeds, fetches `/videoembed` to read `var config = {...}`, resolves `publishPointUrl` (`aws`, `neulion`, or direct HLS with DAI/MediaTailor rewriting), and returns `HLSStream` variants plus Streamlink metadata.

**Tech Stack:** Python 3.12+, Streamlink 8.6.3 (`Plugin`, `@pluginmatcher`, `validate.Schema`, `HLSStream`), Pydantic v2 / `pydantic-settings`, `pytest`, `ruff`.

**Spec:** [docs/superpowers/specs/2026-12-03-worldsurfleague-plugin-design.md](file:///home/arjones/dev/streamlink-web/docs/superpowers/specs/2026-12-03-worldsurfleague-plugin-design.md)

## Global Constraints

- Pure Streamlink 8.x plugin in `src/streamlink_web/plugins/worldsurfleague.py` with **zero imports from `streamlink_web`** (must work identically if copied into `~/.local/share/streamlink/plugins`).
- `streamlink-web` requires Python `>=3.12`, passes `uv run pytest -v` and `uv run ruff check src tests` (`line-length = 100`, rules `E, F, I, UP, B, SIM`).
- Bundled plugins live under `src/streamlink_web/plugins/` so Hatchling packages them automatically via `packages = ["src/streamlink_web"]`.
- Offline pages, missing players, or empty publish points must cleanly return no streams (`None` / `{}`), never crash with unhandled `KeyError`/`TypeError`.
- Existing unit tests passing minimal `FakeSession` objects without `.plugins` must remain passing without modification to existing tests.

## Review Focus

1. **Unresolved ad placeholders (`_APS_`) in live `daiQuery` / `mediatailorQuery`:** Live `/videoembed` configs may include `_APS_` tokens when client-side ad prebid did not run; strip/omit placeholder query strings and cleanly remove `mediatailor=1` without leaving broken `?`/`&` separators. *(Pinned in Task 2)*
2. **Non-variant single-rendition HLS playlist:** If `HLSStream.parse_variant_playlist()` returns `{}` for a direct media `.m3u8` URL, fall back to `{"live" if is_live else "vod": HLSStream(self.session, hls_url)}` rather than reporting offline. *(Pinned in Task 2)*
3. **Malformed/missing `var config` or empty `videoPublishPoints`:** Unavailable or region-restricted videos must cleanly return `None` instead of raising unhandled `KeyError`, `ValueError`, or `TypeError`. *(Pinned in Task 2)*
4. **Invalid or tilde-prefixed `plugin_dirs` entries:** Non-existent paths or files in `AppConfig.plugin_dirs` must log a warning and be skipped without breaking session creation; `~` paths must expand via `Path.expanduser()`. *(Pinned in Task 1)*
5. **User plugin override precedence & non-matching WSL routes:** Configured `plugin_dirs` must load *after* `BUNDLED_PLUGINS_DIR` so user plugins override bundled ones; non-video WSL routes (`/athletes/...`, `/rankings/...`) must not match, and offline `/events/...` pages must cleanly yield no streams. *(Pinned in Tasks 1 & 2)*

---

### Task 1: Configurable Plugin Directory Sideloading

**Files:**
- Create: `src/streamlink_web/plugins/__init__.py`
- Modify: `src/streamlink_web/config.py:11-48`
- Modify: `src/streamlink_web/streamlink_client.py:1-100`
- Modify: `README.md:56-75`
- Test: `tests/test_config_and_store.py`
- Test: `tests/test_streamlink_client.py`

**Interfaces:**
- Consumes: `streamlink.session.plugins.StreamlinkPlugins.load_path(path: str | Path) -> bool`
- Produces:
  - `src/streamlink_web/plugins/` package directory (bundled Streamlink plugins)
  - `AppConfig.plugin_dirs: list[Path]` (default `[]`, configurable via `config.json` and `STREAMLINK_WEB_PLUGIN_DIRS`)
  - `BUNDLED_PLUGINS_DIR: Path` in `streamlink_web.streamlink_client`
  - `RealStreamlinkClient._create_session()` loading `BUNDLED_PLUGINS_DIR` first, then each valid directory in `config.plugin_dirs` in order

- [ ] **Step 1: Write failing config and plugin-loading tests**

Add to `tests/test_config_and_store.py`:
```python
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
```

Add to `tests/test_streamlink_client.py`:
```python
def test_create_session_loads_bundled_and_configured_plugin_dirs_with_override_order(
    tmp_path, caplog
) -> None:
    override_dir = tmp_path / "custom_plugins"
    override_dir.mkdir()
    missing_dir = tmp_path / "does_not_exist"
    not_a_dir = tmp_path / "plain_file.txt"
    not_a_dir.write_text("x", encoding="utf-8")

    # Write a minimal Streamlink plugin to override_dir and verify real Streamlink loading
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

    # Also verify against a real Streamlink() session that override_dir plugin resolves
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `uv run pytest tests/test_config_and_store.py tests/test_streamlink_client.py -v`
Expected: FAIL (`AttributeError: 'AppConfig' object has no attribute 'plugin_dirs'`, `ImportError: cannot import name 'BUNDLED_PLUGINS_DIR'`).

- [ ] **Step 3: Implement bundled plugin package, `AppConfig.plugin_dirs`, and `RealStreamlinkClient` sideloading**

- Create `src/streamlink_web/plugins/__init__.py` with a one-line docstring (`"""Bundled Streamlink plugins shipped with streamlink-web."""`).
- In `src/streamlink_web/config.py`, add `plugin_dirs: list[Path] = Field(default_factory=list)` to `AppConfig`.
- In `src/streamlink_web/streamlink_client.py`:
  - Define module-level `logger = logging.getLogger(__name__)` and `BUNDLED_PLUGINS_DIR = Path(__file__).parent / "plugins"`.
  - Add helper `_load_plugin_dirs(self, session: Any) -> None` called from `_create_session()`:
    - Retrieve `plugins_mgr = getattr(session, "plugins", None)` and `load_path = getattr(plugins_mgr, "load_path", None)`. If not callable, return immediately (keeps minimal test fakes working).
    - Build ordered candidate directories: `BUNDLED_PLUGINS_DIR` (if `.is_dir()`), followed by `[p.expanduser() for p in self._config.plugin_dirs]`.
    - For each configured path that does not exist or is not a directory, emit `logger.warning("Skipping invalid Streamlink plugin directory: %s", path)` and continue.
    - For each valid directory, call `load_path(path)`.
- Update `README.md` Configuration table with `plugin_dirs` / `STREAMLINK_WEB_PLUGIN_DIRS` (default `[]`) and a short note mentioning bundled custom Streamlink plugins (`worldsurfleague.com`) and how extra plugin directories override bundled plugins.

- [ ] **Step 4: Run tests and lint to verify Task 1 passes**

Run: `uv run pytest tests/test_config_and_store.py tests/test_streamlink_client.py -v && uv run ruff check src tests`
Expected: All tests PASS and ruff reports 0 issues.

- [ ] **Step 5: Commit Task 1**

```bash
git add src/streamlink_web/plugins/__init__.py src/streamlink_web/config.py src/streamlink_web/streamlink_client.py README.md tests/test_config_and_store.py tests/test_streamlink_client.py
git commit -m "feat: sideload bundled and configured Streamlink plugin directories"
```

---

### Task 2: World Surf League Streamlink Plugin & Verification

**Files:**
- Create: `src/streamlink_web/plugins/worldsurfleague.py`
- Create: `tests/test_worldsurfleague_plugin.py`

**Interfaces:**
- Consumes: Streamlink 8.6.3 APIs (`Plugin`, `pluginmatcher`, `validate`, `HLSStream`, `getLogger`) — no `streamlink_web` imports; loaded automatically by Task 1's `BUNDLED_PLUGINS_DIR`.
- Produces: `WorldSurfLeague(Plugin)` exported as `__plugin__ = WorldSurfLeague` in `src/streamlink_web/plugins/worldsurfleague.py`, matching `worldsurfleague.com` `/videoembed`, `/posts/<id>...`, `/events/...`, and `/`, populating `id`, `author`, `category`, `title`.

- [ ] **Step 1: Write failing unit tests in `tests/test_worldsurfleague_plugin.py`**

Write offline unit tests (mocking `session.http.get` and `HLSStream.parse_variant_playlist` / `session.streams`) covering every flow and Review Focus case:
- `test_plugin_has_no_streamlink_web_imports`: parse `src/streamlink_web/plugins/worldsurfleague.py` via `ast` and assert no `Import` or `ImportFrom` references `streamlink_web`.
- `test_url_matchers_accept_and_reject`: verify `Streamlink` with `BUNDLED_PLUGINS_DIR` loaded resolves:
  - Matches:
    - `https://www.worldsurfleague.com/posts/562658/philippines-pro-mens-final-heat-1-full-heat-replay?roundId=27105` (`post`, `content_id == "562658"`)
    - `https://worldsurfleague.com/posts/461442/wsl_vault_ep39-2012-gold-coast` (`post`)
    - `https://www.worldsurfleague.com/videoembed?contentId=562658&providerCode=aws&providerVideoId=14b0bf8a-8c25-4def-ba64-62dc8bc6c998` (`embed`)
    - `https://www.worldsurfleague.com/events/2026/ct/543/philippines-pro/main` (`event`)
    - `https://www.worldsurfleague.com/` and `https://worldsurfleague.com` (`home`)
  - Rejects (`NoPluginError` or non-`worldsurfleague` match):
    - `https://www.worldsurfleague.com/athletes/1085/gabriel-medina`
    - `https://www.worldsurfleague.com/rankings/ct/men`
    - `https://example.com/posts/562658/foo`
- `test_post_page_aws_vod_resolves_hls_and_metadata`: HTML with `<div class="video-item-player" data-content-id="562658" data-provider-code="aws" data-provider-video-id="uuid-1" data-embed-url="/videoembed?contentId=562658&amp;providerCode=aws&amp;providerVideoId=uuid-1" data-video-title="Philippines Pro - Men's Final heat 1">` + `dataLayer` containing `"event_names":"Philippines Pro"` → `/videoembed` HTML with `var config = {...};` → `publishpoint` JSON `{"videoPublishPoints":{"aws":{"uuid-1":"https://cdn.example/master.m3u8"}}}` → asserts `HLSStream.parse_variant_playlist` called with `"https://cdn.example/master.m3u8"`, and metadata `id == "562658"`, `author == "World Surf League"`, `title == "Philippines Pro - Men's Final heat 1"`, `category == "Philippines Pro"`.
- `test_post_page_category_falls_back_to_surfing_when_event_missing`: same flow without `event_names` asserts `category == "Surfing"`.
- `test_direct_videoembed_url_resolves_and_extracts_metadata`: `/videoembed?...` URL directly parses `var config = {...};` and `VideoTracking.init({...})`, resolving HLS and setting `id`, `author`, `title`, `category`.
- `test_aws_live_dfpkey_rewrites_to_dai_and_skips_aps_placeholder`:
  - `publishpoint` URL `https://cdn.example/live.m3u8?dfpkey=ASSET123` with `daiQuery="foo=1&_APS_"` (unresolved placeholder) → resolves to `"https://pubads.g.doubleclick.net/ssai/event/ASSET123/master.m3u8"` (no broken `_APS_` query).
  - With clean `daiQuery="cust_params=tour%3Dct"` → resolves to `"https://pubads.g.doubleclick.net/ssai/event/ASSET123/master.m3u8?cust_params=tour%3Dct"`.
- `test_aws_mediatailor_strips_flag_and_handles_clean_vs_placeholder_query`:
  - `https://mt.example/master.m3u8?mediatailor=1&foo=bar` with `mediatailorQuery="_APS_"` → `"https://mt.example/master.m3u8?foo=bar"`.
  - `https://mt.example/master.m3u8?mediatailor=1` with `mediatailorQuery="ads.tour=ct"` → `"https://mt.example/master.m3u8?ads.tour=ct"`.
- `test_non_variant_hls_falls_back_to_single_hls_stream`: when `HLSStream.parse_variant_playlist` returns `{}`, asserts `{"live": HLSStream}` when `isLive=True` and `{"vod": HLSStream}` when `isLive=False`.
- `test_neulion_jsonp_and_direct_publishpoint_fallbacks`:
  - `publishPointType="neulion"` returning `callbackName({"path": "https://cdn.example/nl.m3u8"})` → parses and resolves `https://cdn.example/nl.m3u8`.
  - `publishPointType="direct"` with `publishPointUrl="https://cdn.example/direct.m3u8"` → resolves directly.
- `test_youtube_provider_and_iframe_delegation`:
  - `video-item-player` with `data-provider-code="youtube"` and `data-provider-video-id="dQw4w9WgXcQ"` calls `session.streams("https://www.youtube.com/watch?v=dQw4w9WgXcQ")`.
  - Page without `video-item-player` containing `<iframe src="https://www.youtube.com/embed/abc123XYZ09?autoplay=1">` calls `session.streams("https://www.youtube.com/embed/abc123XYZ09?autoplay=1")`.
- `test_offline_event_and_malformed_responses_return_no_streams`:
  - Event page with no `video-item-player` and no YouTube iframe → `plugin.streams() == {}`.
  - `/videoembed` missing `var config` → `plugin.streams() == {}`.
  - `publishpoint` returning `{}` or missing `providerVideoId` → `plugin.streams() == {}`.
- `test_real_streamlink_client_discovers_bundled_wsl_plugin`: `RealStreamlinkClient(AppConfig())._create_session().resolve_url("https://www.worldsurfleague.com/posts/562658/sample")` returns `plugin_name == "worldsurfleague"`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `uv run pytest tests/test_worldsurfleague_plugin.py -v`
Expected: FAIL (`FileNotFoundError` / `NoPluginError`).

- [ ] **Step 3: Implement `src/streamlink_web/plugins/worldsurfleague.py`**

Implement `WorldSurfLeague(Plugin)` using standard Streamlink 8.x conventions (modeled after `streamlink/plugins/kick.py` and `developing.html#plugins`):
- Top-level Streamlink metadata docstring (`$description`, `$url worldsurfleague.com`, `$type live, vod`, `$metadata id`, `$metadata author`, `$metadata category`, `$metadata title`).
- Four `@pluginmatcher` decorators (`embed`, `post`, `event`, `home`) matching the exact patterns pinned in Step 1.
- Class attributes/helpers:
  - `_AUTHOR = "World Surf League"`, `_DEFAULT_CATEGORY = "Surfing"`
  - `_RE_EMBED_CONFIG`: extracts JSON object assigned to `var config = {...};` inside `/videoembed` script tags.
  - `_RE_VIDEO_TRACKING`: extracts JSON object passed to `VideoTracking.init({...})` for fallback metadata on direct `/videoembed` URLs.
  - `_RE_EVENT_NAME`: extracts `"event_names":"..."` from page `dataLayer` JSON when non-empty.
  - `_RE_JSONP`: unwraps `callbackName({...})` for `neulion` responses.
  - `_clean_ad_query(raw_query: str) -> str`: returns `""` if blank or containing unresolved placeholders (`_APS_` or `{{`); otherwise strips leading `?`/`&`.
  - `_rewrite_aws_url(video_url: str, dai_query: str, mediatailor_query: str) -> str`: parses URL query params with `urlsplit`/`parse_qsl`/`urlencode`:
    - If `dfpkey` param is present → builds `https://pubads.g.doubleclick.net/ssai/event/{dfpkey}/master.m3u8`, appending cleaned `dai_query` with `?` if non-empty.
    - Else if `mediatailor` param is present → removes `mediatailor` query pair(s), rebuilds clean URL, and appends cleaned `mediatailor_query` (joining with `&` if query params remain, else `?`) if non-empty.
    - Else returns `video_url` unchanged.
  - `_resolve_hls(hls_url: str, *, is_live: bool)`: calls `HLSStream.parse_variant_playlist(self.session, hls_url)`; if empty and `hls_url` is a valid HTTP(S) URL, returns `{"live" if is_live else "vod": HLSStream(self.session, hls_url)}`.
  - `_resolve_embed(embed_url: str)`: fetches `embed_url`, extracts `var config` JSON (and optional `VideoTracking` metadata), sets missing `self.id`/`self.title`/`self.category`/`self.author`, resolves `publishPointUrl` per `publishPointType` (`aws`, `neulion`, or direct URL), and delegates to `_resolve_hls(...)`.
  - `_get_streams()`: sets `self.author = self._AUTHOR`, routes `embed` directly to `_resolve_embed(self.url)`, otherwise fetches page HTML, extracts `video-item-player` attributes + page metadata (`og:title`, `event_names`), delegates YouTube provider or YouTube `<iframe>` fallback via `self.session.streams(...)`, or resolves `data-embed-url` (or synthesized `/videoembed?providerCode=...&providerVideoId=...` if `data-embed-url` is absent) via `_resolve_embed(...)`. Returns `None` cleanly when offline or missing playable video data.
- Export `__plugin__ = WorldSurfLeague`.

- [ ] **Step 4: Run full unit test suite and linter**

Run: `uv run pytest -v && uv run ruff check src tests`
Expected: All backend tests PASS and ruff reports 0 issues.

- [ ] **Step 5: Run live end-to-end verification against the real sample WSL URL**

Run a one-shot verification command (requires network access) probing `https://www.worldsurfleague.com/posts/562658/philippines-pro-mens-final-heat-1-full-heat-replay?roundId=27105` through `RealStreamlinkClient.probe(...)` and opening `best` via `RealStreamlinkClient.open_stream(...)` + `MpegTsAligner.feed(...)`, confirming:
- `metadata.plugin == "worldsurfleague"`
- `metadata.id == "562658"`
- `metadata.author == "World Surf League"`
- `metadata.category == "Philippines Pro"`
- `metadata.title` contains `"Philippines Pro"`
- Multiple qualities returned (including `720p` and `best`)
- `open_stream(..., "best")` yields non-empty 188-byte aligned MPEG-TS packets starting with `0x47`, and closes cleanly.

- [ ] **Step 6: Commit Task 2**

```bash
git add src/streamlink_web/plugins/worldsurfleague.py tests/test_worldsurfleague_plugin.py
git commit -m "feat: add World Surf League Streamlink plugin"
```
