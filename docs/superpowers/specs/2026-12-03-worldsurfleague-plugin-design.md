# World Surf League Streamlink Plugin — Design Document

**Date:** 2026-12-03  
**Size:** Small change (short design)  
**Status:** Draft — Ready for Approval

## Intent & Why

Allow watching World Surf League (`worldsurfleague.com`) surfing championships—both full heat replays/VOD posts and live event broadcasts—directly inside `streamlink-web` (the personal TV app), since Streamlink does not include a built-in WSL plugin and `streamlink-web` currently only loads Streamlink's built-in plugins.

## Goals, Non-Goals, and Anti-Goals

- **Goals:**
  - Support `worldsurfleague.com` URLs across `/posts/...`, `/videoembed?...`, `/events/...`, and the homepage `/` whenever a playable video or broadcast is present.
  - Populate Streamlink metadata (`id`, `author`, `category`, `title`) so `streamlink-web` cards and the player show meaningful titles and event info.
  - Ship the plugin inside `streamlink-web` and auto-load it (plus optional user-configured extra plugin directories) in `RealStreamlinkClient`, while keeping the plugin file 100% standalone Streamlink 8.x code usable with the `streamlink` CLI.
- **Non-Goals:**
  - Frontend UI changes, channel browsing/search on WSL, or authenticated/geoblocked account login flows.
  - Hardcoding or guaranteeing untested live-event DOM quirks before a live event airs (best-effort live handling will be verified together once a live event is active).
- **Anti-Goals:**
  - Coupling the plugin to `streamlink_web` internals (breaking standalone Streamlink compatibility).
  - Crashing or raising hard errors when an event page is simply offline / has no active broadcast (must cleanly report no streams).

## Constraints

- **Streamlink 8.6.3 Python API:** `Streamlink()` only loads built-in plugins; custom directories must be loaded explicitly via `session.plugins.load_path(path)`.
- **WSL video delivery (verified live against `/posts/562658/...`, `/posts/461442/...`, `/posts/563853/...`, `/`):**
  - Pages render `<div class="video-item-player">` with `data-content-id`, `data-provider-code`, `data-provider-video-id`, `data-video-title`, and `data-embed-url` (`/videoembed?...`).
  - `/videoembed` embeds `var config = {...};` containing `publishPointUrl`, `publishPointType` (`aws`, `neulion`, or direct URL), `providerVideoId`, `isLive`, `daiQuery`, `mediatailorQuery`, and `playerConfig.title`.
  - The `aws` publish-point API (`api.worldsurfleague.com/v1/video/publishpoint?...`) returns public JSON containing a CloudFront HLS `.m3u8` master playlist with muxed H.264/AAC MPEG-TS variants—directly compatible with `streamlink-web`'s `direct_ts` pipeline without auth, cookies, or JS challenges.
  - WSL's player script rewrites `aws` URLs containing `dfpkey` (Google DAI SSAI) or `mediatailor` query params, and some pages/events may embed YouTube.
- **Packaging:** `pyproject.toml` packages `src/streamlink_web`, so placing bundled plugins under `src/streamlink_web/plugins/` ensures wheels and Docker images include them automatically.

## Approaches Considered

1. **Bundled standalone-compatible plugin + `/videoembed` resolution *(Selected)*:**
   Place a pure Streamlink 8.x plugin at `src/streamlink_web/plugins/worldsurfleague.py`, have `RealStreamlinkClient` sideload bundled `plugins/` plus optional `config.plugin_dirs`, and follow WSL's page → `/videoembed` `config` → `publishPointUrl` → HLS flow (with YouTube delegation and `dfpkey`/`mediatailor`/`neulion` support).
   *Trade-offs:* One extra cached GET (`/videoembed`) per probe/open on post/event pages, in exchange for zero hardcoded `appKey`/API URLs, automatic live DAI/MediaTailor config discovery, and zero-config portability.
2. **Bundled plugin + direct `publishpoint` API shortcut *(Rejected)*:**
   Skip `/videoembed` on post/event pages by calling hardcoded `api.worldsurfleague.com/v1/video/publishpoint?appKey=fmproduction...`.
   *Trade-offs:* Saves one HTTP round-trip on posts, but hardcodes `appKey`/endpoint and misses `/videoembed`'s live `daiQuery`/`mediatailorQuery` and non-`aws` config.
3. **External user-plugin directory only *(Rejected)*:**
   Keep the plugin outside the package in `~/.local/share/streamlink/plugins` and load Streamlink's user plugin dir.
   *Trade-offs:* Keeps package site-agnostic and shares directly with the CLI, but breaks zero-config portability in fresh environments and containers.

**Why Option 1 was chosen:** Zero-config out of the box in `streamlink-web` without sacrificing standalone Streamlink compatibility, and resilient to WSL `appKey`/provider/live-broadcast variations.

## Decided Design

- **Plugin module (`src/streamlink_web/plugins/worldsurfleague.py`):**
  - Pure Streamlink 8.x plugin (`@pluginmatcher`, `validate.Schema`, `HLSStream`, `__plugin__ = WorldSurfLeague`) with standard Streamlink metadata docstring (`$description`, `$url`, `$type`, `$metadata`).
  - Matchers for `worldsurfleague.com`:
    - `embed`: `/videoembed`
    - `post`: `/posts/<id>...`
    - `event`: `/events/...`
    - `home`: `/`
  - Resolution:
    - Direct `/videoembed` URLs go straight to embed config parsing.
    - Page URLs parse HTML for `video-item-player` (`data-embed-url`, `data-provider-code`, `data-provider-video-id`, `data-content-id`, `data-video-title`) and page metadata (`og:title`, `event_names`).
    - If `data-provider-code == "youtube"` or a fallback YouTube `<iframe>` is found when no WSL player exists, delegate via `self.session.streams(youtube_url)`.
    - Otherwise fetch `/videoembed`, extract `var config = {...};` JSON, resolve `publishPointUrl` by `publishPointType` (`aws` JSON with `dfpkey`/DAI and `mediatailor` handling, `neulion` JSONP fallback, or direct URL), and return `HLSStream.parse_variant_playlist(...)` (with single-playlist `HLSStream` fallback if needed).
    - If no player or playable stream is found (e.g., offline event), return `None` cleanly.
  - Metadata mapping: `id` = content ID (or provider video ID), `author` = `"World Surf League"`, `title` = video title (`data-video-title` / `playerConfig.title` / `og:title`), `category` = event name (e.g., `"Philippines Pro"`) if present, else `"Surfing"`.
- **Plugin loading in `streamlink-web`:**
  - Add `plugin_dirs: list[Path] = Field(default_factory=list)` to `AppConfig` in `src/streamlink_web/config.py` (configurable via `config.json` and `STREAMLINK_WEB_PLUGIN_DIRS`).
  - In `RealStreamlinkClient._create_session()` (`src/streamlink_web/streamlink_client.py`), load bundled `src/streamlink_web/plugins/` first, then each existing directory in `config.plugin_dirs` (so user overrides take precedence), logging a warning for missing configured paths and safely skipping sessions without `.plugins.load_path` (preserving test fakes).
  - Document `plugin_dirs` and the bundled WSL plugin in `README.md`.

## Left to the Builder

- Exact regex/XPath/JSON schema validation details and error-logging granularity inside `worldsurfleague.py`.
- Stripping unresolved ad-bid placeholders (such as `_APS_`) if present in `daiQuery` / `mediatailorQuery` on live broadcasts.
- Comprehensive offline unit tests (URL matchers, `aws` VOD, `dfpkey` DAI, `mediatailor`, `neulion` JSONP, YouTube delegation, direct `/videoembed`, offline page, metadata extraction, and `RealStreamlinkClient`/`AppConfig` plugin loading) plus live smoke verification against the user's sample WSL URL.
