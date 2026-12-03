# Streamlink Web — Design Document

**Date:** 2026-12-03  
**Status:** Ready for Approval

## 1. Intent & Why

Watching live streams powered by Streamlink on an LG webOS TV (and desktop/mobile browsers on the same LAN) is awkward today: Streamlink's CLI HTTP mode lacks CORS headers, sends `Content-Type: video/unknown`, binds locally by default, serves only one HTTP client at a time, and requires terminal commands to switch channels or change quality.

A throwaway POC verified that serving Streamlink's MPEG-TS output with `Content-Type: video/mp2t` + CORS headers into `mpegts.js` plays 1080p60 (`avc1.64002a` + `mp4a.40.2`) smoothly on both desktop browsers and an LG webOS TV (Chrome 120) with zero `ffmpeg` transcoding.

`streamlink-web` turns that proven foundation into a lean, self-hosted web application for managing favorite public streams, controlling active streams with persistent state across restarts, and watching streams on any browser on the LAN—especially an LG webOS TV.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- Manage a list of favorite public streams (add, edit, delete) and also support quick-playing an ad-hoc URL without bookmarking it.
- Inspect live stream metadata (`plugin`, `author`, `title`, `category`) and available qualities via the **Streamlink Python API** (`streamlink` declared as a `uv`-managed dependency—no external system binary required).
- Start and stop managed streams with selectable quality, using lazy on-demand stream opening so **zero upstream bandwidth is consumed when 0 viewers are connected**.
- Persist backend configuration (`config.json` + env var overrides) and stream state (`state.json`) via Pydantic so restarting the app automatically restores streams whose `desired_state == "running"`.
- Support multiple simultaneous viewers watching the same active stream (1-to-N fan-out).
- Keep direct MPEG-TS pass-through streaming for v1 while putting a clean `StreamPipeline` abstraction in place so server-side remuxing/transcoding (e.g. `ffmpeg` HLS/fMP4) can be added later without redesigning stream management, persistence, or the dashboard UI.
- Sync stream status, metadata, viewer counts, and errors in real time across devices via WebSockets (e.g., start a stream from a phone/laptop and click Watch on the TV).
- Keep the repository cleanly structured for simple containerization: Python project (`pyproject.toml`) at the repo root managed by `uv`, `frontend/` inside the repo, building static assets directly into the Python module's `static/` directory.

### Non-Goals
- User authentication / multi-tenant accounts (trusted-LAN personal app).
- Runtime Settings UI or `/api/config` editing endpoints in v1 (server config is startup-only via `config.json` + env vars).
- Recording/DVR, chat overlays, or channel directory browsing/search across platforms.
- Server-side `ffmpeg` transcoding or HLS segmentation in v1 (only the abstraction boundary for it).
- Packaging a native LG webOS `.ipk` app (runs in the TV's built-in web browser).

### Anti-Goals (Failure even if it technically works)
- **Wasting bandwidth when idle:** Starting or restoring a stream must not download video continuously while zero browsers are watching it.
- **Leaking Streamlink threads/FDs:** Failing to close `StreamIO` descriptors (`fd.close()`) on viewer disconnect, error, or shutdown leaks Streamlink's internal HLS worker threads and muxed subprocesses.
- **TV UI blocked by webOS chrome:** Anchoring interactive controls to `top: 0` gets covered by LG webOS's top address bar whenever the pointer moves near the top edge.
- **Playback stuttering on HLS bursts:** Enabling `mpegts.js` latency chasing (`liveBufferLatencyChasing: true`) trims buffer down to ~1.5s and causes constant rebuffering on Streamlink's ~6s HLS segment bursts.
- **Bloat:** Adding heavy databases, message brokers, or redundant UI chrome/icon libraries for a lean LAN tool.

## 3. Proven Constraints (from POC & Recon)

- **Environment:** `uv 0.13.5`, Python `3.12`, Node `22` / `npm 10.9`, `git 2.45`.
- **Streamlink Python API (`streamlink` package):**
  - `session = streamlink.Streamlink()` creates a configurable session (supports `session.set_option(...)` for custom Streamlink/plugin options).
  - `plugin_name, plugin_class, resolved_url = session.resolve_url(url)` resolves the matching plugin.
  - `plugin = plugin_class(session, resolved_url)` and `streams = plugin.streams()` return quality-keyed `Stream` objects (`1080p60`, `720p60`, `audio_only`, `best`, `worst`, etc.) and populate plugin metadata attributes (`plugin.id`, `plugin.author`, `plugin.title`, `plugin.category`).
  - `fd = streams[quality].open()` returns a blocking file-like `StreamIO` whose `fd.read(size)` yields raw stream bytes (including transparent `MuxedStream` handling when `ffmpeg` is installed). Calling `fd.close()` closes Streamlink's `RingBuffer` and signals background worker/writer threads to exit immediately.
  - Because `resolve_url` + `streams()` + `open()` are synchronous/blocking, they must run off the FastAPI asyncio event loop (in worker threads) with `fd.close()` guaranteed in `finally` blocks.
- **LG webOS TV browser behavior (verified on Chrome 120 / `1536x856` CSS viewport, `1920x1080` screen):**
  - `mpegts.js` plays 1080p60 H.264+AAC MPEG-TS smoothly when `liveBufferLatencyChasing: false` and `autoCleanupSourceBuffer: true` (`30s` max / `15s` min backward buffer).
  - The browser's top navigation bar overlaps `top: 0` whenever triggered. Interactive player controls must stay centered (when idle) or bottom-docked above the native `<video>` bar (when playing), with generous side margins (`>= 32px`).
  - `mpegts.js` is bundled by Vite into the frontend build rather than loaded from an external CDN.

## 4. Approaches Considered

### Approach 1: Lazy 1-to-N `StreamPipeline` Hub via Streamlink Python API *(Selected)*
- `StreamManager` manages logical stream state (`desired_state` / `runtime_state`) and uses the Streamlink Python API directly (no external `streamlink` binary, no `--player-external-http` subprocesses, no ephemeral port management, no loopback HTTP proxy hop).
- Clicking **Start** probes the URL via the Streamlink API (verifying the stream is live and caching metadata/qualities), marks it `"running"` in `state.json`, and makes `/streams/{id}/stream.ts` watchable while consuming **0 bytes / 0 threads** until a viewer connects.
- Behind a `StreamPipeline` abstraction (`DirectMpegTsPipeline` in v1), a per-stream `StreamBroadcaster` connects **lazily** when the first viewer subscribes—resolving a fresh stream token via Streamlink API and opening `StreamIO` in a dedicated reader thread—aligns chunks to 188-byte MPEG-TS sync boundaries (`0x47`), fans out via bounded per-viewer async queues (dropping stalled slow consumers instead of blocking healthy viewers), and closes `StreamIO` (`fd.close()`) when the last viewer leaves (after a short grace window).
- **Trade-offs:** Zero idle bandwidth, zero stale-token buildup during long idle periods, no subprocess/port bookkeeping, and a clean `StreamPipeline` boundary for adding `ffmpeg` remuxing/transcoding later. First viewer to join an idle stream sees ~1–2s cold-start delay while Streamlink resolves and fetches the first segment.

### Approach 2: Always-Hot Ring-Buffer `StreamPipeline` Hub *(Rejected)*
- Immediately opens `StreamIO` on Start/restore and continuously pumps chunks into an in-memory ~10–15s ring buffer even with 0 viewers.
- **Trade-offs:** Instant channel switching on TV, but continuously burns download bandwidth and RAM while nobody is watching. Rejected because zero idle traffic is required.

## 5. Architecture & Technical Design

### 5.1 Repository & Packaging Layout
Python project (`pyproject.toml`) at the repo root managed by `uv`, `frontend/` inside the repo root, and Vite compiling straight into the Python package's `static/` directory so FastAPI serves it directly and containerization stays single-stage/simple. The throwaway POC files (`server.mjs`, `index.html`, `README.md`) are replaced when initializing the real repo.

```text
streamlink-web/
├── pyproject.toml                  # uv project (FastAPI, Pydantic, pydantic-settings, uvicorn, websockets, streamlink, dev tools)
├── uv.lock
├── .gitignore
├── README.md
├── docs/superpowers/specs/         # Design docs
├── src/
│   └── streamlink_web/
│       ├── __init__.py
│       ├── __main__.py             # CLI entrypoint (`uv run streamlink-web` / `python -m streamlink_web`)
│       ├── main.py                 # FastAPI app factory, lifespan (state restore + shutdown), static serving
│       ├── config.py               # Pydantic AppConfig (`config.json` + `STREAMLINK_WEB_*` env overrides)
│       ├── models.py               # Pydantic schemas: PersistedStream, StreamMetadata, StreamView, WS events, API DTOs
│       ├── store.py                # Atomic Pydantic JSON persistence for state.json (favorites + desired_state)
│       ├── streamlink_client.py    # Streamlink Python API adapter (probe metadata/qualities + open StreamIO safely)
│       ├── pipelines/
│       │   ├── __init__.py
│       │   ├── base.py             # StreamPipeline Protocol & PipelineDescriptor (abstraction for future transcode/HLS)
│       │   └── direct_ts.py        # DirectMpegTsPipeline (threaded StreamIO reader + 188-byte 0x47 TS alignment)
│       ├── broadcaster.py          # Lazy 1-to-N StreamBroadcaster (bounded viewer queues, grace-period idle disconnect, 1-shot connect retry)
│       ├── manager.py              # StreamManager (orchestrates store, streamlink client, pipelines, broadcasters, WS callbacks)
│       ├── ws.py                   # WebSocket ConnectionManager broadcasting state snapshots & incremental updates
│       ├── routes/
│       │   ├── api.py              # REST API routes (/api/...)
│       │   ├── media.py            # Stream delivery routes (/streams/{stream_id}/stream.ts)
│       │   └── ws.py               # WebSocket route (/ws)
│       └── static/                 # Built frontend assets output by Vite (gitignored except .gitkeep)
├── tests/                          # pytest backend test suite (unit + FastAPI/WS integration with fake Streamlink client)
└── frontend/
    ├── package.json
    ├── tsconfig.json
    ├── vite.config.ts              # Builds to ../src/streamlink_web/static, proxies /api, /ws, /streams in dev
    ├── vitest.config.ts            # Vitest + jsdom + React Testing Library
    ├── playwright.config.ts        # Playwright E2E config
    ├── .oxlintrc.json              # oxlint config (+ oxfmt scripts)
    ├── index.html
    ├── src/
    │   ├── main.tsx                # MantineProvider (dark theme default) + App
    │   ├── App.tsx                 # Dashboard / Player view routing & WebSocket state provider
    │   ├── api/                    # Typed REST client & WebSocket hook
    │   ├── components/             # StreamCard, FavoriteModal, QualityPicker, QuickPlayBar, VideoPlayer
    │   └── test/                   # Vitest unit/component tests
    └── e2e/                        # Playwright end-to-end tests
```

*(My calls: `src/streamlink_web/` package layout so `static/` packages cleanly in wheels and Docker; `lucide-react` selected as the single icon library to avoid redundant icon packs.)*

### 5.2 Backend Configuration & State Persistence (`config.py`, `models.py`, `store.py`)
All configuration and state are validated using Pydantic v2:

- **Startup Server Config (`AppConfig`, no Settings UI/API in v1):**
  - Stored in `<data_dir>/config.json` (auto-written with defaults on first boot if missing) and overridable via `STREAMLINK_WEB_*` environment variables (env vars take precedence over `config.json`, which takes precedence over code defaults).
  - Fields:
    - `host: str = "0.0.0.0"`
    - `port: int = 8000`
    - `data_dir: Path = Path("./data")`
    - `default_pipeline: str = "direct_ts"`
    - `default_quality: str = "best"`
    - `idle_disconnect_grace_seconds: float = 3.0` (briefly keeps upstream open across page refresh/mode switch before closing `StreamIO` at 0 viewers)
    - `probe_timeout_seconds: float = 15.0`
    - `streamlink_options: dict[str, str | int | float | bool] = {}` (forwarded to `session.set_option(...)` for optional plugin/session tuning)
- **Persisted Stream State (`AppState` in `<data_dir>/state.json`):**
  - `version: int = 1`
  - `streams: list[PersistedStream]` (favorites only—ephemeral Quick-Play streams live in memory only)
  - `PersistedStream`:
    - `id: str` (stable short UUID)
    - `name: str` (user label, defaults to author or URL host if blank)
    - `url: str` (public stream URL, e.g. `https://twitch.tv/channel`)
    - `quality: str` (selected quality, e.g. `"best"`, `"1080p60"`)
    - `pipeline: str = "direct_ts"`
    - `desired_state: Literal["running", "stopped"] = "stopped"`
    - `last_metadata: StreamMetadata | None = None` (`plugin`, `author`, `title`, `category`, `available_qualities: list[str]`, `probed_at`)
  - Written atomically (temp file in same directory + `os.replace`) under an async lock so crashes never corrupt `state.json`.
- **Restart Recovery & Shutdown Semantics:**
  - Runtime state (`stopped | starting | running | error`) is maintained in memory alongside persisted fields and exposed via API/WS as `StreamView` (adding `is_favorite`, `runtime_state`, `viewer_count`, `error_message`, `stream_url`, `player_mode`).
  - **On app startup (FastAPI lifespan):** Load `state.json`. For each favorite with `desired_state == "running"`, asynchronously probe it via `StreamlinkClient` to verify availability and refresh metadata/qualities. If online, set `runtime_state = "running"` (armed and ready, 0 bandwidth until a viewer connects). If offline or unreachable, set `runtime_state = "error"` with the reason while leaving `desired_state = "running"` visible with a manual Retry/Stop action (never crashing startup or infinite-looping).
  - **On graceful shutdown (`SIGTERM`/`SIGINT`):** Close all active `StreamBroadcaster` instances (calling `fd.close()` on every open `StreamIO`) **without** altering `desired_state` in `state.json`, so the next startup restores the exact set of streams that were running.

### 5.3 Streamlink Python API Adapter (`streamlink_client.py`)
Encapsulates all interaction with the `streamlink` library behind a clean injectable `StreamlinkClient` interface (making unit tests and Playwright E2E fixtures straightforward without hitting Twitch/YouTube):

- **`probe(url: str) -> ProbeResult`:**
  - Runs in a worker thread (`asyncio.to_thread`) with timeout `probe_timeout_seconds`.
  - Instantiates a fresh `streamlink.Streamlink()`, applies `config.streamlink_options`, calls `plugin_name, plugin_class, resolved_url = session.resolve_url(url)`, instantiates `plugin = plugin_class(session, resolved_url)`, and calls `streams = plugin.streams()`.
  - Returns `StreamMetadata(plugin=plugin_name, author=plugin.author, title=plugin.title, category=plugin.category, available_qualities=list(streams.keys()), probed_at=...)`.
  - Raises typed domain errors (`NoPluginFoundError`, `StreamOfflineError`, `StreamProbeError`) when no plugin matches, `streams` is empty, or Streamlink raises `PluginError`.
- **`open_stream(url: str, quality: str) -> OpenedStream`:**
  - Runs fresh `resolve_url` → `plugin.streams()` → selects requested `quality` (falling back cleanly with a clear error if the chosen quality isn't offered) → calls `stream.open()`.
  - Returns an `OpenedStream(fd, metadata, resolved_quality)` wrapper whose `.close()` is idempotent and guaranteed to invoke `fd.close()`.

### 5.4 Pluggable Stream Pipeline & Lazy Fan-Out (`pipelines/`, `broadcaster.py`)
To make future server-side transcoding/remuxing (`ffmpeg` HLS, fMP4, bitrate limits) drop-in without changing `StreamManager`, persistence, or the dashboard:

- **`StreamPipeline` Protocol (`pipelines/base.py`):**
  - `name: str` (e.g. `"direct_ts"`)
  - `content_type: str` (e.g. `"video/mp2t"`)
  - `player_mode: Literal["mpegts", "native", "hls"]` (tells the frontend which player engine to pick automatically)
  - `stream_chunks(open_fn: Callable[[], OpenedStream], stop_event: threading.Event) -> AsyncIterator[bytes]` — owns reading from the opened `StreamIO` and yielding viewer-ready media chunks. A future `FfmpegTranscodePipeline` implements the same interface by piping `StreamIO` reads into `ffmpeg`'s stdin and yielding remuxed/transcoded stdout chunks (or registering its own HLS playlist/segment endpoints via `PipelineRegistry`).
- **`DirectMpegTsPipeline` (`pipelines/direct_ts.py`):**
  - Runs a dedicated reader thread that opens `StreamIO` via `open_fn()`, reads `65536`-byte chunks, aligns chunks to 188-byte MPEG-TS packet boundaries starting with sync byte `0x47` so late-joining viewers lock onto valid TS packets cleanly, and pushes aligned chunks into the asyncio loop.
  - On stop/cancellation, sets `stop_event` AND calls `opened.close()` (`fd.close()`) from the cancelling coroutine so a blocked `fd.read()` unblocks immediately and Streamlink's internal threads shut down cleanly.
- **`StreamBroadcaster` (`broadcaster.py`) & Recovery Policy:**
  - Maintains subscriber `asyncio.Queue[bytes | None]` instances (bounded, e.g. `maxsize=64`).
  - **Lazy connect:** Starts the pipeline reader task when the 1st viewer subscribes.
  - **Transparent 1-shot connect retry:** Because each lazy connect calls `open_stream()` fresh, idle streams never suffer from stale tokens. If the initial `open_stream()` or first read fails immediately (transient upstream hiccup or expired playlist redirect), `StreamBroadcaster` transparently retries `open_stream()` **once** before failing.
  - **Mid-stream failure (fail-fast):** If an already-streaming `StreamIO` hits EOF or an error mid-playback (e.g., broadcaster went offline), `StreamBroadcaster` closes all subscriber queues cleanly and notifies `StreamManager` to set `runtime_state = "error"` with the reason (manual Retry in UI—no infinite retry loop).
  - **Fan-out & slow consumers:** Sends each aligned chunk to all connected viewer queues; if a viewer's queue is full (stalled tab/TV), drops that viewer cleanly so healthy viewers never stall.
  - **Lazy disconnect:** When `viewer_count` drops to 0, waits `idle_disconnect_grace_seconds` (default 3s). If still 0 viewers, cancels the reader task and closes `StreamIO`, returning bandwidth and Streamlink threads to 0 while the stream remains in `runtime_state = "running"`.

### 5.5 Quick-Play Lifecycle *(My Call)*
- Ephemeral non-favorite streams (`is_favorite = False`) live **in memory only** (never written to `state.json`, so they do not clutter favorites or persist across restarts).
- Submitting a URL in the Quick-Play bar immediately creates the ephemeral stream with `default_quality` (or a probed quality if the user clicked Probe first), starts it (`runtime_state = "running"`), broadcasts it over WebSocket to an **Active Quick Play** strip on the Dashboard (so you can launch from your phone and tap Watch on your TV), and navigates the submitting browser to `/watch/:id`.
- Quick-Play cards include **Watch**, **Stop** (removes the ephemeral item), and **Save as Favorite** (promotes it to `is_favorite = True` and persists it to `state.json`).

### 5.6 HTTP API & WebSocket Protocol
- **REST API (`/api/...`):**
  - `GET /api/streams` — List all favorites + active ephemeral Quick-Play `StreamView` items.
  - `POST /api/streams` — Create favorite (`name`, `url`, `quality`, optional `start: bool`).
  - `PATCH /api/streams/{id}` — Update favorite (`name`, `url`, `quality`, `pipeline`, or promote `is_favorite: true`). If `url`/`quality`/`pipeline` changes while running, resets the active broadcaster so viewers reconnect cleanly with the new quality/source.
  - `DELETE /api/streams/{id}` — Stop (closing any active broadcaster) and delete stream.
  - `POST /api/streams/{id}/start` — Probe via Streamlink API, set `desired_state = "running"` and `runtime_state = "running"` (optionally accepting `{ "quality": "..." }` to override quality on start).
  - `POST /api/streams/{id}/stop` — Close any active broadcaster/viewers, set `desired_state = "stopped"` and `runtime_state = "stopped"` (and remove if ephemeral).
  - `POST /api/streams/{id}/probe` — Run `StreamlinkClient.probe(url)` to refresh cached metadata and `available_qualities`.
  - `POST /api/probe` — Probe an arbitrary URL (`{ "url": "..." }`) before saving (used by Add Favorite modal & Quick Play).
  - `POST /api/quick-play` — Create/start an ephemeral stream (`url`, optional `quality`) and return its `StreamView`.
  - `GET /api/health` — Health status + local LAN IPv4 addresses (so the Dashboard can display the TV URL, e.g. `http://192.168.0.24:8000`).
- **Media Delivery:**
  - `GET /streams/{id}/stream.ts` — Subscribes to the stream's `StreamBroadcaster` and streams chunks via `StreamingResponse` with `Content-Type: video/mp2t`, `Cache-Control: no-cache, no-store`, and `Access-Control-Allow-Origin: *`. Returns `409 Conflict` if stopped or `404` if unknown.
- **WebSocket (`/ws`):**
  - On connect, immediately sends `{ "type": "snapshot", "streams": [...] }`.
  - Broadcasts `{ "type": "stream_updated", "stream": {...} }` and `{ "type": "stream_deleted", "stream_id": "..." }` whenever a stream starts, stops, errors, updates metadata/quality, or changes `viewer_count`.
- **Static Frontend Serving:**
  - Mounted from `Path(__file__).parent / "static"`. Serves `/assets/*` and falls back to `index.html` for client-side routes (never intercepting `/api/*`, `/streams/*`, `/ws`).

### 5.7 Frontend UX & TV-Safe Layout (`frontend/`)
Built with React, TypeScript, Mantine (dark theme default), `lucide-react`, and bundled `mpegts.js`.

#### Dashboard View (`/`)
```text
+-----------------------------------------------------------------------+
|  [TV-safe padding: top 24px+]  Streamlink Web     [LAN: 192.168.0.24] |
|  +-------------------------------------------+ +-------+ +----------+ |
|  | Quick Play: paste any stream URL...       | | Probe | |QuickPlay | |
|  +-------------------------------------------+ +-------+ +----------+ |
|                                                                       |
|  Favorites                                           [+ Add Favorite] |
|  +-----------------------------+  +-----------------------------+     |
|  | [LIVE] Channel A    2 views |  | [STOPPED] Channel B         |     |
|  | "Live match title..."       |  | twitch · default: best      |     |
|  | Quality: [1080p60 v] [↻]    |  | Quality: [best v] [↻]       |     |
|  | [ Watch ] [ Stop ] [ Edit ] |  | [ Start ] [ Edit ] [ Del ]  |     |
|  +-----------------------------+  +-----------------------------+     |
+-----------------------------------------------------------------------+
```
- **TV & Desktop ergonomics:** Large, high-contrast Mantine cards and buttons with strong focus rings for LG Magic Remote / D-pad navigation; generous top/side padding so the webOS browser address bar does not cover primary controls.
- **Quality picker:** Populated from `available_qualities` returned by Streamlink (always offering `best` / `worst` fallback if unprobed), with an inline Refresh (`↻`) button to re-probe live metadata & qualities.
- **Real-time sync:** Starting a stream from a laptop or phone immediately flips its card to `LIVE` with a prominent **Watch** button on the TV without refreshing.

#### Player View (`/watch/:streamId`)
```text
+-----------------------------------------------------------------------+
|                                                                       |
|                         100vw x 100vh <video>                         |
|                  (mpegts.js: liveBufferLatencyChasing=false,          |
|                   autoCleanupSourceBuffer=true)                       |
|                                                                       |
|  +-----------------------------------------------------------------+  |
|  | ← Back | Channel A (1080p60) | [MPEG-TS v] [FS] [Hide]  buf 4.2s|  |
|  +-----------------------------------------------------------------+  |
|  [native <video> scrub/volume bar]                                    |
+-----------------------------------------------------------------------+
```
- Carries over every POC finding verified on LG webOS:
  - Controls docked near the bottom (`bottom: 88px`) with `>= 32px` side margins—never anchored to `top: 0`.
  - When controls are hidden (`Hide` / `H` / `Esc`), a subtle **Controls** button stays at bottom-right (never top).
  - Handles browser autoplay restrictions with a centered "Click / Press OK to Unmute" banner.
  - Supports mode toggle (`MPEG-TS (mpegts.js)` default vs `Native <video>`) and TV remote media keys (`Play`/`Pause`/`Stop`).
  - Reacts to WebSocket events in real time: shows a clear "Stream stopped / offline" overlay with a quick Restart/Back action, or reconnects cleanly if quality was switched from another device.

### 5.8 Tooling, Linting & Testing Strategy
- **Python (`uv`):**
  - Runtime deps: `fastapi`, `pydantic`, `pydantic-settings`, `uvicorn[standard]`, `websockets`, `streamlink`.
  - Dev deps: `pytest`, `pytest-asyncio`, `httpx` (for FastAPI ASGI `TestClient`/async tests), `ruff`.
  - Tests cover: Pydantic config/env precedence & atomic `state.json` persistence, restart restoration (online + offline handling + shutdown preserving `desired_state`), `StreamlinkClient` adapter (mocked Streamlink session/plugin/StreamIO), 188-byte TS alignment + lazy 1-to-N `StreamBroadcaster` (multi-viewer fan-out, slow-consumer drop, idle grace disconnect, 1-shot connect retry, `fd.close()` guarantee), REST API + WebSocket broadcast integration tests.
- **Frontend (`frontend/`):**
  - Runtime deps: `react`, `react-dom`, `@mantine/core`, `@mantine/hooks`, `@mantine/notifications`, `lucide-react`, `mpegts.js`.
  - Dev deps: `typescript`, `vite`, `@vitejs/plugin-react`, `vitest`, `jsdom`, `@testing-library/react`, `@testing-library/user-event`, `@testing-library/jest-dom`, `@playwright/test`, `oxlint`, `oxfmt`.
  - Tests cover: Vitest + RTL component & hook tests (Dashboard, FavoriteModal, QualityPicker, QuickPlayBar, VideoPlayer state transitions, WS updates); Playwright E2E test launching the real FastAPI app with an injected fake `StreamlinkClient` serving real `ffmpeg` MPEG-TS bytes to verify add-favorite → start → multi-viewer watch → restart/restore state end-to-end.

## 6. What's Left to the Builder
- Exact Mantine styling tokens, responsive grid breakpoints, and toast notification phrasing.
- Exact `oxlint` / `oxfmt` / `ruff` rule presets (sensible strict defaults).
- Exact FastAPI static-files / SPA catch-all ordering so `/api`, `/ws`, and `/streams` never fall through to `index.html`.
- Exact test fixture helper for injecting the fake `StreamlinkClient` during Playwright E2E runs (e.g. env hook or dedicated test entrypoint).
