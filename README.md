# streamlink-web

Self-hosted web interface for managing and watching live streams via [Streamlink](https://streamlink.github.io/) across desktop browsers and smart TVs (including LG webOS).

## Features

- **TV-First Cinema Spotlight UI & Standard Mode:** Automatically launches the 10-foot **TV Mode** (Cinema Spotlight Hero, top Quick Play strip, Favorites rail, and deterministic 5-way D-pad navigation) on Smart TV User-Agents (`web0S`, `webOS`, `Tizen`, `Android TV`, etc.), or **Standard Mode** for desktop/mobile stream management—with a manual **TV Mode** toggle persisted to `localStorage`.
- **Favorites & Persistence:** Save channels, probe available qualities, choose a default quality, and persist favorites in `state.json` for one-click **Watch** with active session counts.
- **On-demand HLS:** FFmpeg packages Streamlink output as fragmented MP4 without re-encoding. Viewers watching the same channel and quality share one upstream session. The player releases its client on exit. The server also reaps idle sessions.
- **Cross-platform playback:** Desktop, LG webOS and iOS use hls.js where supported and native HLS otherwise. Selection uses browser capabilities.
- **Per-Viewer Quality Switching:** Viewers start at the stream's default quality (or an explicit `?quality=` query parameter) and can switch quality directly inside the player's inline Quality pill bar without interrupting other viewers or mutating saved favorites.
- **Quick Play Handoff:** Launch ephemeral, non-persisted streams immediately from any device—synced over WebSocket to Standard Mode's Quick Play strip and spotlighted automatically at the top of TV Home with **Watch**, **Save as Favorite**, and **Remove**.
- **Real-Time Sync:** Favorites, Quick Play entries, refreshed metadata, and active upstream session counts (`viewer_count`) stay synchronized across all connected clients over WebSocket (`/ws`).
- **Cinema Player OSD, Channel Strip & Chrome 68 / LG webOS 5 Support:** Custom zero-Mantine Cinema Player OSD with LG webOS top-bar safe clearance, slide-up **Quick-Switch Channel Strip** for zapping between channels over live playback, automatic muted-autoplay prompt, immediate offline/unavailable-quality detection (`410`/`422`), bounded reconnect backoff, and Chrome 68 / LG webOS 5 ES/CSS build transpilation.

## Prerequisites

- Python `>=3.12` and [`uv`](https://docs.astral.sh/uv/)
- Node.js and `npm`
- `ffmpeg` (required for playback, included in the Docker image). Restart the server after installing FFmpeg or changing its path.

## Setup

```bash
uv sync --dev
npm --prefix frontend ci
```

## Development

Run the FastAPI backend and the Vite dev server in separate terminals:

```bash
# Terminal 1: FastAPI backend (default http://0.0.0.0:8000)
uv run streamlink-web

# Terminal 2: Vite dev server (proxies /api, /streams, and /ws to 127.0.0.1:8000)
npm --prefix frontend run dev
```

## Production Build & Run

Build the frontend bundle into `src/streamlink_web/static/` and serve both the SPA and API/media endpoints from `streamlink-web`:

```bash
npm --prefix frontend run build && uv run streamlink-web
```

On startup, `streamlink-web` prints both its **Local URL** and any detected **TV / LAN URL** addresses for opening the dashboard on other devices on your network.

## Docker

A multi-stage Alpine image (Vite frontend build + Python venv → slim non-root runtime with `ffmpeg` for muxed Streamlink sources and local HLS packaging) and a `docker-compose.yml` that auto-builds it are included:

```bash
docker compose up -d          # builds the image and serves on :8000
```

Configuration (`config.json`) and stream state (`state.json`) persist in the `streamlink-data` named volume mounted at `/data` (via `STREAMLINK_WEB_DATA_DIR=/data`), so restarts preserve your configuration and saved favorites. For accurate **TV / LAN URL** auto-detection instead of the Docker bridge IP, switch the service to host networking — see the commented `network_mode: host` note in `docker-compose.yml`.

## Configuration

Settings are resolved in precedence order:

1. `STREAMLINK_WEB_*` environment variables
2. `<data_dir>/config.json` (auto-created with defaults on first run if missing)
3. Built-in defaults

| `config.json` key | Environment variable | Default | Description |
| --- | --- | --- | --- |
| — | `STREAMLINK_WEB_DATA_DIR` | `./data` | Directory containing `config.json` and `state.json`. |
| `host` | `STREAMLINK_WEB_HOST` | `"0.0.0.0"` | Bind address for `uvicorn`. |
| `port` | `STREAMLINK_WEB_PORT` | `8000` | HTTP/WebSocket listening port. |
| `hls_live_sync_seconds` | `STREAMLINK_WEB_HLS_LIVE_SYNC_SECONDS` | `7.5` | Target delay in seconds behind the local HLS live edge. Accepts positive decimal numbers. |
| `default_quality` | `STREAMLINK_WEB_DEFAULT_QUALITY` | `"best"` | Default quality key when none is specified. |
| `probe_timeout_seconds` | `STREAMLINK_WEB_PROBE_TIMEOUT_SECONDS` | `10.0` | Timeout in seconds for probing metadata and opening upstream streams. |
| `ffmpeg_path` | `STREAMLINK_WEB_FFMPEG_PATH` | `null` | Optional explicit path to the `ffmpeg` binary (defaults to searching `PATH`). |
| `hls_idle_timeout_seconds` | `STREAMLINK_WEB_HLS_IDLE_TIMEOUT_SECONDS` | `25.0` | Seconds before an idle on-demand local HLS session with no active clients is closed. |
| `hls_startup_timeout_seconds` | `STREAMLINK_WEB_HLS_STARTUP_TIMEOUT_SECONDS` | `20.0` | Seconds to wait for `ffmpeg` to produce the initial local HLS segments before timing out. |
| `streamlink_options` | `STREAMLINK_WEB_STREAMLINK_OPTIONS` | `{"kick-low-latency": false, "twitch-low-latency": false, "hls-segment-stream-data": true, "hls-live-edge": 3}` | Streamlink session and plugin options. An explicit mapping replaces all defaults, including when set to `{}`. |
| `plugin_dirs` | `STREAMLINK_WEB_PLUGIN_DIRS` | `[]` | Extra directories of custom Streamlink plugins loaded after bundled plugins (user plugins override bundled ones). |

`streamlink-web` automatically loads bundled custom Streamlink plugins from `src/streamlink_web/plugins/` (including `worldsurfleague.com`), followed by any directories configured via `plugin_dirs`.

Example `STREAMLINK_WEB_STREAMLINK_OPTIONS` and `STREAMLINK_WEB_PLUGIN_DIRS`:

```bash
STREAMLINK_WEB_PORT=8080 \
STREAMLINK_WEB_DATA_DIR=/var/lib/streamlink-web \
STREAMLINK_WEB_STREAMLINK_OPTIONS='{"twitch-disable-ads": true}' \
STREAMLINK_WEB_PLUGIN_DIRS='["~/.local/share/streamlink/plugins"]' \
uv run streamlink-web
```

## Channel numbers

Choose **Add Favorite** or **Edit** to assign a number from 1 to 9999. Leave the field blank on creation to get the next number after the highest favorite. If 9999 is taken, automatic assignment uses the first available gap. Quick Play streams receive a number only when saved as favorites.

Numbers can have gaps. Changing 100 to 200 when 200, 201 and 205 are taken moves 200 to 201 and 201 to 202. The shift stops at the first gap, so 205 stays in place. The editor previews how many channels will move and rejects shifts past 9999. Deleting a favorite leaves its number free. Offline channels retain their numbers.

On the first startup after upgrading, existing favorites receive numbers starting at 1 in their saved order. The server persists `channel_number` in `state.json`. Edits update all connected clients without changing the stream being watched.

## Live delay and pauses

The default target is **7.5 seconds** behind the local stream. To try **3.5 seconds**, set `"hls_live_sync_seconds": 3.5` in `config.json` or start the server with `STREAMLINK_WEB_HLS_LIVE_SYNC_SECONDS=3.5`. Restart after changing the setting. Source and Streamlink delay add to the local delay. FFmpeg cuts segments at keyframes, so long keyframe intervals or network jitter can cause more stalls at smaller targets.

With hls.js, the OSD shows estimated local **delay** and the amount of video buffered ahead (**buf**). During live playback the player can speed up to 1.1×. If delay exceeds the target by more than 4 seconds, it can seek forward without reconnecting.

- **Pause** suspends catch-up. **Play** resumes where you paused at 1× and the OSD shows **DELAYED**.
- Select **Go Live** with the remote or pointer to resume automatic catch-up. **Reload** opens a new connection.
- The playlist retains 30 segments, usually about a minute. A pause can last longer if the browser still has enough buffered video to bridge to that playlist. If the paused content expires, Play returns to live.
- Native HLS browsers manage their own latency and pauses. The app's catch-up controls require hls.js.

### Upgrading from MPEG-TS playback

Existing favorites and configuration still load. The server ignores the old `pipeline` and `default_pipeline` settings. External players should use `/streams/{id}/index.m3u8?quality=best` in place of `/streams/{id}/stream.ts`. API clients should use `hls_url`. The old `stream_url`, `pipeline` and `player_mode` fields have been removed.

## Player & Remote Shortcuts

### TV Remote & D-Pad

- `ArrowUp` / `ArrowDown` / `ArrowLeft` / `ArrowRight`: Navigate TV Home zones, modals, pill selectors, and Cinema Player OSD controls; in the player, `ArrowDown` opens the **Quick-Switch Channel Strip** and `ArrowUp` wakes hidden controls (or focuses **Reconnect now** when shown)
- `Enter` / `OK` / `Select`: Activate the focused control, unmute an autoplay-muted stream, select a quality pill, or switch to the highlighted channel in the Channel Strip
- `Back` / webOS `461` / `Esc`: Close open Quality pills or the Channel Strip, hide the visible Cinema Player OSD, and return to Home on the next press (or close dialogs/terminal overlays)
- `MediaPlay` / `MediaPause` / `MediaPlayPause` / `MediaStop`: Transport playback control (`MediaStop` immediately returns to Home)
- `CH+` / `CH-` (`PageUp` / `PageDown`, webOS `427` / `428`): Step forward or backward through the channel strip with wrap-around, skipping gaps
- In **TV Mode**, enter a favorite’s number on TV Home or during playback. A unique complete number tunes immediately. Press `OK` or wait 1.5 seconds when a longer number is possible. Press `Back` to cancel entry.
- Press `0` by itself to recall the previously watched stream.

### Desktop Keyboard

- `Space`: Play/pause (when focus is not on a button, slider, or input)
- `F`: Toggle fullscreen
- `H`: Show/hide the Cinema Player OSD

## Testing, Linting, and Verification

Install Playwright's Chromium browser once before running E2E tests:

```bash
npx --prefix frontend playwright install chromium
```

Run the full check suite:

```bash
# Backend unit & integration tests + lint
uv run pytest -v
uv run ruff check src tests

# Frontend typecheck, lint, format check, unit tests, and production build
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run format:check
npm --prefix frontend test
npm --prefix frontend run build

# End-to-end tests (real FastAPI + WebSocket + FFmpeg test source + fragmented MP4 HLS + multi-viewer Chromium)
npm --prefix frontend run test:e2e
```
