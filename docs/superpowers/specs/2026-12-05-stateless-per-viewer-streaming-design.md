# Stateless Per-Viewer Streaming — Design Document

**Date:** 2026-12-05  
**Size:** Project  
**Status:** Approved

## 1. Intent & Why

Today, `streamlink-web` models every favorite and Quick Play entry as a server-managed session with `desired_state` (`running` / `stopped`), `runtime_state` (`stopped` / `starting` / `running` / `error`), and a 1-to-N `StreamBroadcaster` hub. Because `StreamBroadcaster` is already lazy, clicking **Start** consumes no bandwidth and simply gates **Watch** behind a second click—adding friction on an LG webOS TV remote, forcing all viewers of a channel onto one shared quality, requiring startup restore probing, and carrying ~411 lines of delicate broadcaster concurrency (bounded subscriber queues, slow-consumer eviction, idle grace timers, and `stale_subscribers` reset logic to avoid splicing discontinuous MPEG-TS timestamps).

Since `streamlink-web` is a personal LAN application where multiple devices rarely watch the exact same stream simultaneously, removing both the started/stopped session lifecycle and `StreamBroadcaster` in favor of opening a dedicated Streamlink session per HTTP media viewer simplifies the entire stack, enables per-viewer quality selection inside `VideoPlayer`, and ties upstream resource lifetime 1:1 to HTTP request lifetime.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Eliminate started/stopped sessions and `StreamBroadcaster`:** Remove `broadcaster.py`, `DesiredState`, `RuntimeState`, `error_message`, `/start`, `/stop`, and startup restore probing. Any favorite or Quick Play entry can be watched directly in one click.
- **Stateless per-viewer streaming:** Each `GET /streams/{stream_id}/stream.ts?quality=...` request opens its own Streamlink stream via `StreamPipeline` and tears it down (`OpenedStream.close()`) immediately when the HTTP response ends, errors, or the app shuts down.
- **Per-viewer quality selection inside `VideoPlayer`:** Each viewer starts with the stream's saved default quality (or an explicit `?quality=` query param) and can switch quality directly inside `VideoPlayer`'s bottom controls bar without mutating the saved favorite or disrupting other viewers.
- **Keep phone-to-TV Quick Play handoff:** Retain ephemeral, in-memory-only Quick Play entries broadcast over WebSocket to the Dashboard with **Watch**, **Save as Favorite**, and **Remove** (replacing **Stop**).
- **Keep live `viewer_count` on Dashboard cards:** Track active HTTP media connections per stream and broadcast `viewer_count` updates over WebSocket.
- **Reliable offline detection & no infinite retry loops:** Open Streamlink before sending HTTP response headers, return unambiguous semantic HTTP status codes for terminal failures (`410` offline, `422` unavailable quality, `400` no plugin / invalid input, `404` removed stream), stop `VideoPlayer` auto-reconnecting immediately on terminal errors, and enforce a hard retry cap for transient failures.
- **Opportunistic metadata refresh:** Whenever `open_stream()` resolves a stream (including on `QualityNotAvailableError`), refresh `entry.last_metadata` (and broadcast via WebSocket) with zero extra Streamlink requests so the in-player quality picker and Dashboard stay up to date.
- **Backward-compatible config/state loading:** Existing `data/config.json` and `data/state.json` files containing removed fields (`desired_state`, `idle_disconnect_grace_seconds`, etc.) must load cleanly without data loss or corruption backups.

### Non-Goals
- 1-to-N upstream stream deduplication or sharing across concurrent viewers (can be added later transparently keyed by `(stream_id, quality)` without re-introducing Start/Stop sessions).
- Server-side `ffmpeg` transcoding or HLS segmentation (preserve the `StreamPipeline` abstraction boundary without implementing new pipelines).
- Background polling of favorites to show online/offline badges on the Dashboard.
- User authentication or a runtime Settings UI.

### Anti-Goals (Failure even if it technically works)
- **Leaking Streamlink FDs, worker threads, or `ffmpeg` muxing subprocesses:** Every opened `OpenedStream` MUST be closed (`fd.close()`) on viewer disconnect, client disconnect during `open_stream()`, timeout during `open_stream()`, ASGI exit before streaming starts, stream deletion, mid-stream error, or server shutdown.
- **Infinite reconnect loops in `VideoPlayer`:** An offline stream, unsupported URL, unavailable quality, or persistent network failure must never spin indefinitely hammering upstream providers.
- **Double-probing Streamlink on every Watch or reconnect:** The normal watch path must resolve Streamlink once per connection, not once via `/probe` and again via `/stream.ts`.
- **Breaking LG webOS 5 / Chromium 68 compatibility:** Keep `target: "chrome68"`, existing `mpegts.js` tuning (`liveBufferLatencyChasing: false`, `autoCleanupSourceBuffer: true`), and bottom-docked controls/banners (`bottom >= 88px`, `left/right >= 32px`, never anchored to `top: 0`).
- **Disrupting active viewers on metadata/default-quality edits:** Editing a favorite's name or default quality must not reset or disconnect currently watching viewers.

## 3. Constraints

- **Installed `mpegts.js` error reporting:** Verified in `frontend/node_modules/mpegts.js/src/io/fetch-stream-loader.js`: non-2xx responses emit `mpegts.Events.ERROR` with `errorDetail === "HttpStatusCodeInvalid"` and `info = { code: res.status, msg: res.statusText }`. The JSON response body is **not** exposed to the error listener.
- **Native `<video>` mode limitation:** `<video src="...">` fires generic `MediaError` events without exposing HTTP status codes.
- **Target browsers:** Desktop browsers + LG webOS 5 (Chromium 68) with TV remote navigation (Magic Remote / D-pad, `Enter`, `Escape`, `MediaPlay`/`MediaPause`/`MediaPlayPause`/`MediaStop`).
- **Thread/async boundary:** Streamlink's `resolve_url()`, `plugin.streams()`, and `stream.open()` are synchronous/blocking and must execute off the FastAPI event loop with `probe_timeout_seconds` enforcement and cancellation-safe cleanup.
- **Existing persistence files:** `data/state.json` currently contains `"desired_state"` per stream, and `data/config.json` contains `"idle_disconnect_grace_seconds"` (and potentially `subscriber_queue_size`, `midstream_retry_attempts`, `midstream_retry_delay_seconds`).

## 4. Approaches Considered (Offline Detection & Retry Control)

1. **Open-before-headers + semantic HTTP status codes + hard retry cap *(Selected)*:**
   Open Streamlink before returning `StreamingResponse`, map domain errors to unambiguous HTTP codes (`410` offline, `422` unavailable quality, `400` bad/no plugin, `404` unknown stream, `502`/`504` transient), stop `VideoPlayer` immediately on terminal codes in `mpegts.js` mode, cap transient retries at 5 attempts (`1s → 2s → 4s → 8s → 15s`), and run a single `/probe` check only on first failure in native `<video>` mode.
   *Trade-offs:* Single Streamlink resolve on the happy path (fast startup, no extra scrapes), instant offline detection in `mpegts.js`, and bounded retries everywhere. Relies on clean status-code-to-message mapping in `mpegts.js` mode rather than raw server JSON error strings.
2. **Pre-flight `POST /api/streams/{id}/probe` before every watch and reconnect *(Rejected)*:**
   Probe before creating `mpegts.js` or `<video>` on every watch/reconnect so both modes get exact JSON error details.
   *Trade-offs:* Doubles Streamlink resolutions on every watch and reconnect, noticeably slowing multi-hop plugins (`worldsurfleague.py`) and doubling scrape traffic against Cloudflare/Twitch.
3. **Immediate `200 OK` + server-pushed error events over WebSocket *(Rejected)*:**
   Start `StreamingResponse` immediately and notify the player via WebSocket when opening/reading fails.
   *Trade-offs:* Re-introduces cross-channel per-viewer correlation IDs and HTTP-EOF vs WebSocket ordering races, undermining the stateless simplification.

## 5. Architecture & Technical Design

### 5.1 Backend Configuration & Models (`config.py`, `models.py`, `store.py`)

- **`AppConfig` (`src/streamlink_web/config.py`):**
  - Remove `idle_disconnect_grace_seconds`, `subscriber_queue_size`, `midstream_retry_attempts`, `midstream_retry_delay_seconds`.
  - Keep `host`, `port`, `data_dir`, `default_pipeline`, `default_quality`, `probe_timeout_seconds`, `streamlink_options`, `plugin_dirs`.
  - Retain `extra="ignore"` on `SettingsConfigDict` so legacy `config.json` files load cleanly.
- **`models.py` (`src/streamlink_web/models.py`):**
  - Remove `DesiredState`, `RuntimeState`, and `StartStreamRequest`.
  - **`PersistedStream`:** `id`, `name`, `url`, `quality = "best"` (default quality for new viewers), `pipeline = "direct_ts"`, `last_metadata: StreamMetadata | None = None`. (Pydantic's default `extra="ignore"` ignores legacy `desired_state` on load; subsequent saves omit it.)
  - **`StreamView`:** `id`, `name`, `url`, `quality`, `pipeline`, `is_favorite`, `viewer_count`, `stream_url` (`/streams/{id}/stream.ts`), `player_mode`, `last_metadata`. Remove `desired_state`, `runtime_state`, `error_message`.
  - **`CreateStreamRequest`:** `name`, `url`, `quality`, `pipeline` (remove `start: bool`).
  - **`UpdateStreamRequest`:** `name`, `url`, `quality`, `pipeline`, `is_favorite` (unchanged).
  - **`QuickPlayRequest`:** `url`, `quality: str | None = None`, `name: OptionalNameStr = None` *(my call: optional `name` lets `QuickPlayBar` carry over a probed author/title when the user clicked Inspect before Quick Play, without probing again)*.
  - WebSocket event envelopes (`WsSnapshotEvent`, `WsStreamUpdatedEvent`, `WsStreamDeletedEvent`) remain structurally unchanged with the simplified `StreamView`.

### 5.2 Streamlink Client & Pipeline (`streamlink_client.py`, `pipelines/`)

- **`QualityNotAvailableError` (`src/streamlink_web/streamlink_client.py`):**
  - Accept optional `metadata: StreamMetadata | None = None` (default `None`) and store `self.metadata = metadata`.
  - In `RealStreamlinkClient.open_stream()`, when `quality not in streams`, pass `metadata=metadata` to `QualityNotAvailableError` so `StreamManager` can still refresh `last_metadata` and broadcast fresh `available_qualities` even on a `422` failure.
- **`StreamPipeline` & `DirectMpegTsPipeline` (`src/streamlink_web/pipelines/base.py`, `direct_ts.py`):**
  - Change `StreamPipeline.stream_chunks` signature from `(open_fn: Callable[[], OpenedStream], stop_event: threading.Event)` to `(opened: OpenedStream, stop_event: threading.Event) -> AsyncIterator[bytes]`.
  - Because `OpenedStream` is opened before `StreamingResponse` starts, `DirectMpegTsPipeline` no longer opens the stream inside its worker thread—it starts reading directly from `opened`, aligns chunks to 188-byte `0x47` MPEG-TS boundaries via `MpegTsAligner`, enforces `max_queued_chunks` backpressure against the HTTP consumer, and deterministically calls `opened.close()` in its `finally` block (also unblocking any blocked `read()` on cancellation).

### 5.3 `StreamManager` & Active Viewer Lifecycle (`manager.py`)

- **Delete `src/streamlink_web/broadcaster.py`** and `tests/test_broadcaster.py`.
- **`_StreamEntry`:** Holds `id`, `name`, `url`, `quality`, `pipeline`, `is_favorite`, `last_metadata`, `name_is_auto: bool` *(for ephemeral entries whose name fell back to URL host)*, `lock: asyncio.Lock`, and `active_viewers: set[ViewerSession]`.
- **`ViewerSession`:** Represents one active HTTP viewer connection (`opened: OpenedStream`, `pipeline: StreamPipeline`, `stop_event: threading.Event`, plus an idempotent async `aclose()` method).
  - `aclose()` sets `stop_event`, unregisters itself from `entry.active_viewers`, closes `opened` off the event loop (`asyncio.to_thread(opened.close)`), and broadcasts the updated `StreamView` (`viewer_count`) over WebSocket (shielded against cancellation so disconnect cleanup always finishes).
- **`startup()`:** Loads favorites from `StateStore` into `self._entries`. Performs **no** Streamlink probing on boot.
- **`shutdown()`:** Sets `self._shutting_down = True` and concurrently calls `aclose()` on every active `ViewerSession` across all entries (without modifying `state.json`).
- **`create_favorite(req)`:** Validates pipeline, normalizes quality, creates persisted favorite (`is_favorite=True`), saves `state.json`, and broadcasts `stream_updated`. Does not probe or start anything.
- **`update_stream(stream_id, req)`:** Updates fields on `_StreamEntry` under `entry.lock`, clears `last_metadata` if `url` changed, persists if `was_favorite or entry.is_favorite`, and broadcasts `stream_updated`. Does **not** disconnect existing `active_viewers` *(my call: editing a favorite's name or default quality shouldn't kick active viewers; changing `url` applies to subsequent connections)*.
- **`delete_stream(stream_id)`:** Removes entry from `self._entries`, closes all `entry.active_viewers` (disconnecting any viewers watching the deleted favorite or removed Quick Play item), persists if `was_favorite`, and broadcasts `stream_deleted`.
- **`quick_play(req)`:** Creates an in-memory-only entry (`is_favorite=False`) without calling `probe()` *(my call: avoids double-resolving Streamlink when Quick Play immediately navigates to `/watch/:id`; uses `req.name` if provided, otherwise `_default_name(req.url)` with `name_is_auto=True`)*, broadcasts `stream_updated` so the Dashboard's Quick Play strip updates across LAN devices, and returns `StreamView`.
- **`open_viewer_stream(stream_id: str, quality: str | None = None) -> ViewerSession`:**
  1. Look up `entry` (`KeyError` if missing) and resolve `target_quality = _normalize_quality(quality, entry.quality)` and `pipeline = self._require_pipeline(entry.pipeline)`. Reject if `self._shutting_down`.
  2. Open stream in a worker thread bounded by `self._config.probe_timeout_seconds` using a `cancel_flag = threading.Event()`:
     - Inside the worker thread, run `opened = self._client.open_stream(url, target_quality)`. If `cancel_flag.is_set()` when it returns, immediately call `opened.close()` and return `None`.
     - If `asyncio.wait_for` raises `TimeoutError` or the coroutine is cancelled (`CancelledError` from client disconnect mid-open), set `cancel_flag.set()` before re-raising so a late-finishing worker thread never leaks `OpenedStream`.
  3. If `open_stream()` raises `QualityNotAvailableError` with `exc.metadata is not None`: under `entry.lock` (if entry still exists and not shutting down), update `entry.last_metadata = exc.metadata`, persist if favorite, and broadcast `stream_updated` before re-raising.
  4. On success, under `entry.lock`:
     - If `self._shutting_down` or `self._entries.get(stream_id) is not entry`, close `opened` immediately (off-loop) and raise `RuntimeError` / `KeyError`.
     - Update `entry.last_metadata = opened.metadata` (and if `entry.name_is_auto` and `opened.metadata.author`, update `entry.name` and clear `name_is_auto`).
     - Create `ViewerSession`, add it to `entry.active_viewers`, persist if favorite (cleaning up `ViewerSession` if persist fails), broadcast `stream_updated`, and return `ViewerSession`.

### 5.4 HTTP Routes (`routes/api.py`, `routes/media.py`)

- **REST API (`routes/api.py`):**
  - **Remove** `POST /api/streams/{stream_id}/start` and `POST /api/streams/{stream_id}/stop`.
  - **Keep:** `GET /api/health`, `POST /api/probe`, `GET /api/streams`, `POST /api/streams`, `PATCH /api/streams/{stream_id}`, `DELETE /api/streams/{stream_id}`, `POST /api/streams/{stream_id}/probe`, `POST /api/quick-play`.
  - Keep existing `_ApiErrorRoute` exception mappings (`404`, `400`, `503` for `/probe` offline, `502` for probe errors).
- **Media Delivery (`routes/media.py`):**
  - `GET /streams/{stream_id}/stream.ts` accepts optional query parameter `quality: str | None = None`.
  - Calls `viewer = await manager.open_viewer_stream(stream_id, quality=quality)` **before** returning `StreamingResponse`, mapping errors as:
    | Exception | HTTP Status | Client Behavior (`mpegts.js`) |
    | --- | --- | --- |
    | `KeyError` | `404 Not Found` | Terminal — stream removed |
    | `NoPluginFoundError`, `ValueError` | `400 Bad Request` | Terminal — unsupported URL / invalid input |
    | `StreamOfflineError` | `410 Gone` | Terminal — stream is offline |
    | `QualityNotAvailableError` | `422 Unprocessable Entity` | Terminal — requested quality unavailable |
    | `TimeoutError` | `504 Gateway Timeout` | Retryable (bounded) |
    | `StreamProbeError` | `502 Bad Gateway` | Retryable (bounded) |
    | `RuntimeError` (shutting down) | `503 Service Unavailable` | Retryable (bounded) |
  - Check `await request.is_disconnected()` immediately after `open_viewer_stream()` returns; if already disconnected, `await viewer.aclose()` and return `204`.
  - Return a `_ManagedStreamingResponse(StreamingResponse)` subclass whose `__call__` wraps `await super().__call__(scope, receive, send)` in `try ... finally: await viewer.aclose()`. This guarantees `viewer.aclose()` (and `OpenedStream.close()` + `viewer_count` decrement) runs **even if Starlette aborts before iterating the body generator**.
  - Inside `chunk_generator()`, iterate `viewer.pipeline.stream_chunks(viewer.opened, viewer.stop_event)` with `contextlib.aclosing(...)`; catch mid-stream upstream exceptions gracefully (log and return to end the HTTP chunked response cleanly rather than emitting noisy ASGI errors).
  - Keep `OPTIONS /streams/{stream_id}/stream.ts` and existing media CORS/no-cache headers.

### 5.5 Frontend UX & Player Recovery (`frontend/src/`)

#### Dashboard (`Dashboard.tsx`, `StreamCard.tsx`, `FavoriteModal.tsx`, `QuickPlayBar.tsx`)
```text
Favorite Card:
+----------------------------------+
| Channel A             2 watching |
| "Live match title..."            |
| author • category • plugin       |
| Default: [1080p60 v]        [↻]  |
| [   Watch   ]      [Edit] [Del]  |
+----------------------------------+

Quick Play Strip (ephemeral in-memory items):
+----------------------------------------------------------------------+
| Channel X   [best] [1 watching]                                      |
| https://twitch.tv/channelx                                           |
| [ Watch ]  [ Save as Favorite ]  [ Remove ]                          |
+----------------------------------------------------------------------+
```
- **`StreamCard.tsx`:** Remove Start/Stop buttons, `runtime_state` badge, and `stream.error_message` alert. Show **Watch** as the primary action on every favorite, keep live `viewer_count` badge (highlighted when `> 0`), `player_mode` badge, default quality `<Select>` + Refresh (`↻`) probe button, Edit, and Delete.
- **`Dashboard.tsx`:** Rename *"Active Quick Play"* to *"Quick Play"* (shown whenever `!stream.is_favorite` entries exist). Replace **Stop** / **Restart** with **Watch**, **Save as Favorite**, and **Remove** (`DELETE /api/streams/{id}`).
- **`FavoriteModal.tsx`:** Remove *"Start stream immediately"* checkbox. Keep URL + Probe, Name, Default Quality, Pipeline.
- **`QuickPlayBar.tsx`:** On submit, call `POST /api/quick-play` (passing probed `author`/`title` as `name` if Inspect was used) and navigate to `/watch/:id`.

#### VideoPlayer (`VideoPlayer.tsx`, `playerRecovery.ts`, `App.tsx`)
```text
Bottom-Docked Player Controls (bottom: 88px, left/right: 32px):
+----------------------------------------------------------------------------------+
| [← Back] Channel A | 1920x1080 • buf 4.2s [1080p60 v] [MPEG-TS v] [↻] [FS] [Hide] |
+----------------------------------------------------------------------------------+

Centered Terminal Overlay (offline / quality unavailable / retries exhausted):
+-----------------------------------------------------+
|                     Channel A                       |
|                 Stream is offline                   |
|   [ Alert: detailed reason / status message ]       |
|   [ Optional Quality <Select> on 422 / offline ]    |
|          [ Retry ]     [ Back to Dashboard ]        |
+-----------------------------------------------------+
```
- **Per-viewer quality selection:**
  - Local `selectedQuality` state initialized from `?quality=` URL query param if present, otherwise `stream.quality`. Resets only when `stream.id` changes (editing a favorite's default quality from another device does **not** interrupt or reset an active viewer).
  - Media request URL: `${stream.stream_url}?quality=${encodeURIComponent(selectedQuality)}`.
  - Quality `<Select>` placed in the bottom `player-controls` bar next to `MPEG-TS` / `Native`, populated by `buildQualityOptions(stream.last_metadata?.available_qualities, selectedQuality)`. Shares the TV-remote dropdown-open guard (`Escape` / `Enter` handling).
  - Changing `selectedQuality` clears any `terminalError`, resets reconnect attempts to `0`, and cleanly opens a new stream at the chosen quality.
- **Offline detection & bounded retry (`playerRecovery.ts` + `VideoPlayer.tsx`):**
  - Keep existing exponential backoff (`1s → 2s → 4s → 8s → 15s`), `10s` healthy playback attempt reset, stall watchdog (`20s` startup / `10s` active), forward MSE gap jump, Play-key/native-Play recovery, and `window` `"online"` retry.
  - Add **`MAX_RECONNECT_ATTEMPTS = 5`** *(my call: ~30s total retry window before stopping cleanly)*.
  - Add `classifyMpegtsError(errorType, errorDetail, info, selectedQuality)` in `playerRecovery.ts`:
    - Inspects `info.code` when `errorDetail === "HttpStatusCodeInvalid"` (or HTTP 4xx status):
      - `410` → terminal `offline` (*"Stream is offline"*)
      - `422` → terminal `quality_unavailable` (*"Quality '<q>' is not available"*)
      - `400` → terminal `unsupported` (*"Unsupported stream URL"*)
      - `404` → terminal `not_found` (*"Stream not found"*)
      - Any other status (`502`, `503`, `504`, `code <= 0`) → retryable.
  - **Terminal error handling:** Immediately cancels pending timers, destroys `mpegtsPlayer` / clears `<video>`, sets `terminalError`, and shows the centered overlay with **Retry**, **Back to Dashboard**, and (for `422` quality unavailable) an inline Quality `<Select>` pre-populated with the refreshed `stream.last_metadata.available_qualities` so TV viewers can switch quality in one click.
  - **Retry cap handling:** If a retryable error/EOF/stall occurs after `MAX_RECONNECT_ATTEMPTS` attempts have already been tried, transition to `terminalError` (`retry_exhausted`, *"Could not connect to stream"*, showing the last failure reason) instead of scheduling another timer. If `navigator.onLine === false`, note offline network state and still allow `window` `"online"` to auto-retry once connectivity returns.
  - **Native `<video>` mode offline probe:** On the **first** native `<video>` error (attempt 0, guarded against unmount and repeated probes), call `POST /api/streams/{id}/probe`:
    - `404` → terminal `not_found`; `400` → terminal `unsupported`; `503` / `410` → terminal `offline`.
    - `200` where `selectedQuality` is not `"best"`/`"worst"` and absent from `available_qualities` → terminal `quality_unavailable`.
    - Otherwise (valid stream or transient probe error) → proceed with the 5-attempt capped backoff reconnect.
  - **Stream deleted while watching:** Handled by `App.tsx` when `stream_deleted` removes the entry from `streams` (unmounts `VideoPlayer`, aborts HTTP request, shows *"Stream not found"* + *"Back to Dashboard"*).

### 5.6 Testing & Documentation Updates
- **Delete:** `tests/test_broadcaster.py`.
- **Update backend tests:** `tests/test_config_and_store.py` (including legacy `state.json` with `desired_state` and legacy `config.json` with removed keys), `tests/test_streamlink_client.py` (`QualityNotAvailableError.metadata`), `tests/test_pipelines.py` (pre-opened `OpenedStream` contract), `tests/test_manager.py` (bookmarks, Quick Play, viewer tracking, opportunistic metadata refresh, timeout/cancel cleanup, shutdown cleanup), `tests/test_api_and_ws.py` (removed `/start` & `/stop`, semantic HTTP codes `400`/`404`/`410`/`422`/`502`/`504` on `/stream.ts`, `?quality=`, `_ManagedStreamingResponse` cleanup), and `tests/e2e_server.py`.
- **Update frontend tests & E2E:** `client.test.ts`, `useStreamsSocket.test.tsx`, `Dashboard.test.tsx`, `playerRecovery.test.ts`, `VideoPlayer.test.tsx` (per-viewer quality switching, terminal `410`/`422`/`400`/`404` immediate stop, mid-stream EOF → `410` stop, 5-attempt cap, native `<video>` single probe), `App.test.tsx`, and `frontend/e2e/app.spec.ts` (direct Watch, multi-viewer different qualities, Quick Play Remove, offline handling).
- **Update `README.md`:** Remove obsolete config keys and Start/Stop API docs; document `?quality=` and stateless per-viewer streaming.

## 6. What's Left to the Builder

- Exact copy/wording for terminal error alerts and Mantine badge color tweaks (e.g. `viewer_count > 0` badge color).
- Exact internal helper names for `_ManagedStreamingResponse` and cancellation-safe thread opener.
- Whether `QuickPlayBar` navigates to `/watch/:id` or `/watch/:id?quality=...` (note: since Quick Play stores `req.quality` on the ephemeral entry, `/watch/:id` already picks it up cleanly).
- Updating local gitignored `data/config.json` / `data/state.json` if needed and rebuilding `src/streamlink_web/static/` during verification.
