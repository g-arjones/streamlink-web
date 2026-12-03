# streamlink-web

Self-hosted web interface for managing and watching live streams via [Streamlink](https://streamlink.github.io/) across desktop browsers and smart TVs (including LG webOS).

## Features

- **Favorites & Persistence:** Save channels, probe available qualities, choose preferred quality/pipeline, and persist state in `state.json` so streams marked as running automatically restore on server restart.
- **Quick Play:** Start ephemeral, non-persisted streams immediately and optionally promote them to favorites.
- **Lazy 1-to-N Fan-Out:** Opens a single upstream Streamlink connection when the first viewer connects, broadcasts 188-byte aligned MPEG-TS packets to all concurrent viewers, and disconnects after an idle grace period when the last viewer leaves.
- **Real-Time Sync:** Dashboard and player state stay synchronized across all connected clients over WebSocket (`/ws`).
- **Browser & TV Player:** Plays live MPEG-TS streams in-browser via `mpegts.js` (MSE) with automatic muted-autoplay fallback and a switch to native `<video>` playback, plus TV-safe control positioning and media remote shortcuts.

## Prerequisites

- Python `>=3.12` and [`uv`](https://docs.astral.sh/uv/)
- Node.js and `npm`
- `ffmpeg` (only required for running the Playwright E2E test server)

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

A multi-stage Alpine image (Vite frontend build + Python venv → slim non-root runtime with `ffmpeg` for muxed Streamlink sources) and a `docker-compose.yml` that auto-builds it are included:

```bash
docker compose up -d          # builds the image and serves on :8000
```

Configuration (`config.json`) and stream state (`state.json`) persist in the `streamlink-data` named volume mounted at `/data` (via `STREAMLINK_WEB_DATA_DIR=/data`), so restarts preserve your favorites and running streams. For accurate **TV / LAN URL** auto-detection instead of the Docker bridge IP, switch the service to host networking — see the commented `network_mode: host` note in `docker-compose.yml`.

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
| `default_pipeline` | `STREAMLINK_WEB_DEFAULT_PIPELINE` | `"direct_ts"` | Default media pipeline for new streams and Quick Play. |
| `default_quality` | `STREAMLINK_WEB_DEFAULT_QUALITY` | `"best"` | Default quality key when none is specified. |
| `idle_disconnect_grace_seconds` | `STREAMLINK_WEB_IDLE_DISCONNECT_GRACE_SECONDS` | `10.0` | Delay before closing an upstream stream after the last viewer disconnects. |
| `subscriber_queue_size` | `STREAMLINK_WEB_SUBSCRIBER_QUEUE_SIZE` | `256` | Per-viewer MPEG-TS chunk queue capacity (~16 MB at 64 KB chunks) before evicting a slow consumer. |
| `midstream_retry_attempts` | `STREAMLINK_WEB_MIDSTREAM_RETRY_ATTEMPTS` | `2` | Maximum bounded upstream reopen attempts after a transient mid-stream failure. |
| `midstream_retry_delay_seconds` | `STREAMLINK_WEB_MIDSTREAM_RETRY_DELAY_SECONDS` | `1.0` | Base exponential backoff delay in seconds between mid-stream upstream retry attempts. |
| `probe_timeout_seconds` | `STREAMLINK_WEB_PROBE_TIMEOUT_SECONDS` | `15.0` | Timeout in seconds for probing stream metadata. |
| `streamlink_options` | `STREAMLINK_WEB_STREAMLINK_OPTIONS` | `{}` | Mapping of Streamlink session options (e.g. `{"twitch-disable-ads": true}`). |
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

## Player Shortcuts

- `H` or `Esc`: Show/hide the player controls bar
- `F`: Toggle fullscreen
- `Space`: Play/pause (when focus is not on a button or input)
- TV remote media keys: `MediaPlay`, `MediaPause`, `MediaPlayPause`, and `MediaStop` (returns to dashboard)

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

# End-to-end tests (real FastAPI + WebSocket + ffmpeg MPEG-TS + multi-viewer Chromium MSE)
npm --prefix frontend run test:e2e
```
