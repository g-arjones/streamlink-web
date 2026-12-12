# Automatic Cross-Platform Remuxing & Playback Selection Design

**Date:** 2026-12-12
**Status:** Approved

---

## 1. Intent & Why

Live streams in `streamlink-web` currently behave inconsistently across devices and require manual knowledge of playback modes:

- **LG webOS 5.6 TV (Chromium 68):** `mpegts.js` suffers A/V desync over Chromium 68 MSE + main-thread JS demuxing. Native `<video>` never desyncs on webOS 5.6, but raw Streamlink MPEG-TS fails on **YouTube** (which emits `pcr_pid=0x1FFF`, i.e., no PCR clock) and repeatedly rebuffers on **World Surf League / Google DAI** (which emits ~1.87s non-interleaved audio/video blocks plus `scte_35`/`timed_id3` PIDs).
- **iOS (iPhone / iPad Safari & WebKit):** Neither `mpegts.js` (flaky/unavailable MSE; `mpegts.js` 1.8 also probes `ManagedMediaSource` where iOS playback still fails) nor progressive `video/mp2t` works — iOS requires native HLS (`.m3u8` + `.ts` segments).
- **Desktop (Chrome / Firefox / Edge):** Desktop Chromium does not reliably play native MPEG-TS or `.ts`-backed native HLS, whereas `mpegts.js` plays cleanly with low latency.
- **UX friction:** Users should not have to understand or pick pipelines or `MPEG-TS` vs. `Native` modes per device. Opening any stream on TV, iOS, or Desktop should "just work" automatically, like `kick.com` or `twitch.tv`.

A live LAN POC verified against Kick, Twitch, YouTube (`@Gaules/live`), and WSL confirmed that zero-reencode **`ffmpeg -c copy`** remuxing fixes all of the above without video transcoding:
- `ffmpeg -c copy -f mpegts` gives YouTube a valid `pcr_pid=256`, re-interleaves WSL from `1.873s` down to `0.077s` A/V skew, and plays on LG webOS 5.6 Native `<video>` with lower latency and zero A/V desync.
- `ffmpeg -c copy -f hls` plays cleanly and natively on iOS Safari.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Automatic per-device playback:** Every stream plays automatically with the optimal transport and engine on LG webOS 5.6 TV, iOS/iPadOS, and Desktop browsers with zero user configuration.
- **Zero video transcoding:** All server-side processing uses `ffmpeg -c copy` (remuxing only) to preserve original quality and keep server CPU negligible.
- **Low latency without jitter fragility:** Keep progressive remuxed TS (~0.3s extra latency) for LG webOS TV and Desktop; keep tuned standard HLS (not LL-HLS) with a generous sliding window and `#EXT-X-START` offset for iOS.
- **Clean, simplified UI:** Remove the `Pipeline` field from `FavoriteModal`, drop the `mpegts` badge on `StreamCard`, and remove the manual `MPEG-TS / Native` toggle from `PlayerOsd`.
- **Zero idle bandwidth & leak-free cleanup:** Consume 0 upstream bytes and run 0 `ffmpeg`/Streamlink processes when no viewers are watching; guarantee deterministic cleanup of `OpenedStream`, `ffmpeg` subprocesses, and HLS temp directories on disconnect, idle timeout, stream deletion, URL change, and shutdown.
- **Backward compatibility:** Existing `data/state.json` (`pipeline: "direct_ts"`) and `data/config.json` (`default_pipeline: "direct_ts"`) continue loading and automatically benefit from remuxed TS without manual migration.

### Non-Goals
- Video/audio transcoding, resolution downscaling, or bitrate ladder generation.
- LL-HLS (`EXT-X-PART` / blocking playlist reloads) or aggressive live latency chasing.
- Adding `hls.js` to the frontend bundle.
- Manual in-player engine/transport override controls in the OSD.
- Replacing Streamlink or proxying/rewriting upstream HLS playlists directly.

### Anti-Goals (Failure even if technically working)
- **Leaking `ffmpeg` subprocesses, Streamlink threads/FDs, or `/tmp` segment directories** on client disconnect, channel switch, HLS idle expiry, startup timeout, stream deletion, or server shutdown.
- **Breaking existing LG webOS 5 / Chromium 68 compatibility** (`target: "chrome68"`, CSS compat, TV remote navigation, bottom-docked controls).
- **Breaking `audio_only` streams** (mapping `-map 0:v:0` strictly without `?` would crash `ffmpeg` on Twitch `audio_only`).
- **Failing on WSL's ~1 MB initial video-only block** (setting `-probesize` / `-analyzeduration` too small causes `ffmpeg` to fail audio detection on WSL).
- **Double-probing offline streams** or causing infinite reconnect loops on terminal HTTP errors (`410`, `422`, `400`, `404`).
- **Breaking Playwright E2E tests** where desktop Chromium spoofs a webOS User-Agent (desktop Chromium cannot play native `video/mp2t`).

---

## 3. Constraints

- **Runtime dependency:** `ffmpeg` is already installed in [`Dockerfile`](file:///home/arjones/dev/streamlink-web/Dockerfile#L26) (`apk add --no-cache ffmpeg`). If `ffmpeg` is absent in a local dev environment, `/stream.ts` falls back to raw `DirectMpegTsPipeline` with a logged warning, and `/index.m3u8` returns `503 Service Unavailable` with a clear message.
- **Target browsers:** LG webOS 5.6 (Chromium 68), iOS / iPadOS Safari & WebKit browsers, Desktop Chrome / Firefox / Edge / Safari.
- **iOS `ManagedMediaSource` quirk:** Bundled `mpegts.js` 1.8.2 checks `self.ManagedMediaSource` in `features.js`, so `mseLivePlayback` can report `true` on iOS 17.1+ even though `mpegts.js` playback fails on iOS. iOS detection must run *before* `mseLivePlayback` checks.
- **Stateless per-viewer semantics:** Preserve semantic HTTP status codes (`404`, `400`, `410`, `422`, `504`, `502`, `503`), `viewer_count` broadcasts over WebSocket, automatic `is_offline` / metadata refresh on open, and per-viewer `?quality=` overrides.
- **Testability:** Existing backend API tests (`tests/test_api_and_ws.py`) inject fake `StreamlinkClient`s emitting synthetic 188-byte packets (`0x47` + fill bytes) that are not valid H.264/AAC for real `ffmpeg`. `create_app()` must accept injectable `pipelines` (and `hls_manager`) so synthetic-byte tests remain fast and deterministic while dedicated remux tests and Playwright E2E exercise real `ffmpeg`.

---

## 4. Approaches Considered

*(Dropped upfront: raw pass-through TS only — breaks iOS, YouTube on webOS Native, and WSL interleaving; full video transcoding — unnecessary server CPU/quality loss since native hardware decode on webOS 5.6 has zero desync.)*

### Approach 1: Dual On-Demand `ffmpeg -c copy` Transports (`/stream.ts` + `/index.m3u8`) with Client Auto-Selection *(Selected)*
- **How it works:** Keep per-viewer `GET /streams/{id}/stream.ts?quality=...` upgraded to `Streamlink → MpegTsAligner → ffmpeg -c copy -f mpegts`, and add on-demand `GET /streams/{id}/index.m3u8?quality=...` + segment serving backed by `HlsRemuxManager` (`ffmpeg -c copy -f hls`). `VideoPlayer` auto-selects Native TS on LG webOS, Native HLS on iOS/iPadOS, and `mpegts.js` on Desktop.
- **Trade-offs:** Best real-world latency and playback quality on every platform (~0.3s extra latency on TV and Desktop, native HLS on iOS, instant disconnect cleanup on TV/Desktop, zero new npm dependencies). Costs maintaining two backend delivery paths and a small client capability selector.
- **Why selected:** Matches the verified POC results (Remux TS gave noticeably lower latency and zero desync on webOS 5.6, while Local HLS worked cleanly on iPhone) without sacrificing TV latency for iOS compatibility.

### Approach 2: Local HLS Everywhere (`/index.m3u8` via Native on TV & iOS, `hls.js` on Desktop)
- **How it works:** Serve a single on-demand `ffmpeg -c copy -f hls` pipeline to all devices; use Native `<video>` on webOS 5.6 and iOS/Safari, and replace `mpegts.js` with `hls.js` on Desktop.
- **Trade-offs:** Single backend format and no webOS-specific routing. Gives up Remux TS's lower latency on LG webOS (~4–6s extra on 2s GOPs, ~8–10s on YouTube's 5s GOP), adds `hls.js` as a frontend dependency requiring Chrome 68 compatibility verification, and relies on HLS polling + idle timeout for disconnect cleanup on every platform.

---

## 5. Detailed Design

### 5.1 Backend: Remuxed Progressive TS (`FfmpegTsRemuxPipeline`)

Create [`src/streamlink_web/pipelines/remux_ts.py`](file:///home/arjones/dev/streamlink-web/src/streamlink_web/pipelines/remux_ts.py) implementing `StreamPipeline`:

- **Identity & Backward Compatibility *(my call)*:**
  - `name = "direct_ts"`, `content_type = "video/mp2t"`, `player_mode = "mpegts"`.
  - Keep raw `DirectMpegTsPipeline` and `MpegTsAligner` in `pipelines/direct_ts.py`.
  - `create_default_registry(ffmpeg_path: str | None = None)` resolves `ffmpeg` via `ffmpeg_path or shutil.which("ffmpeg")`. When available, it registers `FfmpegTsRemuxPipeline` under `"direct_ts"` so all existing `state.json` favorites and `config.json` defaults automatically receive remuxed TS without migration. When unavailable, it logs a warning and registers raw `DirectMpegTsPipeline`.
- **FFmpeg command:**
  ```
  ffmpeg -hide_banner -loglevel warning
    -fflags +discardcorrupt
    -analyzeduration 4000000 -probesize 4000000
    -f mpegts -i pipe:0
    -map 0:v:0? -map 0:a:0?
    -c copy
    -muxdelay 0 -muxpreload 0
    -f mpegts pipe:1
  ```
  - `-analyzeduration 4000000 -probesize 4000000`: accommodates WSL's ~1 MB initial video-only block while still probing Twitch/YouTube quickly once both tracks appear.
  - `-map 0:v:0? -map 0:a:0?`: keeps video and audio when present (supporting A/V, video-only, and `audio_only` streams) while stripping `scte_35`/`timed_id3` data tracks.
  - Emits valid `pcr_pid=256` and tight A/V interleaving (~60–100 ms skew).
- **Concurrency, Backpressure & Cleanup:**
  - Spawns `ffmpeg` with `stdin=PIPE, stdout=PIPE, stderr=PIPE`.
  - **Feeder thread:** Reads `opened.read(chunk_size)` → `MpegTsAligner.feed()` → writes aligned bytes to `proc.stdin`. Closes `proc.stdin` and `opened` in `finally`.
  - **Stderr thread:** Drains `proc.stderr` to Python `logger` (`DEBUG`/`WARNING`) so the pipe can never fill and block `ffmpeg`.
  - **Output reader thread:** Reads `proc.stdout` in chunks (`32768` bytes) and pushes into a bounded `asyncio.Queue` (`max_queued_chunks=32`) with a `threading.Condition` (matching `DirectMpegTsPipeline`'s backpressure design).
  - **Deterministic cleanup:** On generator exit, cancellation, client disconnect, or error, `finally` sets `stop_event`, wakes condition waiters, closes `opened` off the event loop (unblocking any blocked `read()`), terminates → waits (`2s`) → kills & reaps `ffmpeg` off-loop under `asyncio.shield(...)`.
  - If `stop_event` is already set on entry, closes `opened` off-loop without spawning `ffmpeg`.

### 5.2 Backend: On-Demand Local HLS (`HlsRemuxManager`)

Create [`src/streamlink_web/pipelines/hls_remux.py`](file:///home/arjones/dev/streamlink-web/src/streamlink_web/pipelines/hls_remux.py) managed by `app.state.hls_manager` (wired in `main.py` lifespan alongside `StreamManager`):

- **Endpoints (`src/streamlink_web/routes/media.py`):**
  - `OPTIONS /streams/{stream_id}/index.m3u8` → `204` CORS preflight.
  - `GET /streams/{stream_id}/index.m3u8?quality=<opt>&client=<opt>` → `application/vnd.apple.mpegurl`, `Cache-Control: no-cache, no-store`, `Access-Control-Allow-Origin: *`.
  - `GET /streams/{stream_id}/hls/{session_id}/{filename}` → `video/mp2t`, `FileResponse` (supports `Range` requests / `206` for iOS AVFoundation), `Cache-Control: no-cache`, `Access-Control-Allow-Origin: *`. Validates `filename` against `^seg_\d+\.ts$` and `session_id` against active session IDs (no path traversal).
  - `POST /streams/{stream_id}/hls/release?quality=<opt>&client=<opt>` → `204 No Content`, CORS-enabled; best-effort fast cleanup when a client leaves `/watch/:id` or switches quality.
- **Session Keying & Sharing *(my call)*:**
  - Key active `HlsSession`s by `(stream_id, target_quality)` (using the stream's normalized effective quality).
  - Each `HlsSession` gets a random `session_id` (`uuid4().hex[:12]`) and its own temp directory (`tempfile.mkdtemp(prefix=f"slw_hls_{stream_id}_")`).
  - Uses `ffmpeg` flag `-hls_base_url hls/{session_id}/` so segment URIs in `index.m3u8` resolve cleanly to `/streams/{stream_id}/hls/{session_id}/seg_00000.ts`, isolating qualities and preventing stale segment collisions across restarts.
  - Tracks `active_clients: dict[str, float]` (`client_id -> last_seen`) when `?client=` is provided, plus overall `last_access`.
    - `POST /hls/release?client=<id>` removes `<id>` from `active_clients`. If `active_clients` had tracked clients and is now empty (and no untracked client requested within the idle window), the session closes immediately instead of waiting for the idle reaper.
    - If another viewer is still watching the same `(stream_id, quality)` with a different `client` ID, the session stays alive for them.
- **FFmpeg HLS Command:**
  ```
  ffmpeg -hide_banner -loglevel warning
    -fflags +discardcorrupt
    -analyzeduration 4000000 -probesize 4000000
    -f mpegts -i pipe:0
    -map 0:v:0? -map 0:a:0?
    -c copy
    -f hls
    -hls_time 2
    -hls_list_size 6
    -hls_delete_threshold 2
    -hls_flags delete_segments+independent_segments+temp_file
    -hls_base_url hls/<session_id>/
    -hls_segment_filename <temp_dir>/seg_%05d.ts
    <temp_dir>/index.m3u8
  ```
  - `+temp_file` writes atomically so clients never read partial playlists.
  - `-hls_list_size 6 -hls_delete_threshold 2` gives a 12s+ sliding window plus 2-segment eviction grace so Wi-Fi/WAN jitter does not trigger spurious 404s.
- **Playlist Readiness & `#EXT-X-START`:**
  - On session startup, `GET /index.m3u8` first opens the upstream stream via `StreamManager.open_viewer_stream(stream_id, quality=quality)` — reusing all existing domain error handling (`404`/`400`/`410`/`422`/`504`/`502`/`503`), metadata refresh, `is_offline` tracking, and `viewer_count` WebSocket broadcasts.
  - Then waits up to `hls_startup_timeout_seconds` (default `20.0s`) for `index.m3u8` to contain at least 2 `#EXTINF:` entries.
    - If `ffmpeg` exits early before readiness → closes session and returns `502 Bad Gateway`.
    - If request disconnects before readiness and no other client is waiting → closes session cleanly and returns `204`.
    - If startup times out → closes session and returns `504 Gateway Timeout`.
  - Injects `#EXT-X-START:TIME-OFFSET=-{offset:.1f},PRECISE=NO` after `#EXTM3U`, where `offset = max(4.0, target_duration * 1.5)` (~4.0s on 2s Twitch/WSL GOPs, ~7.5s on YouTube's 5s GOP), keeping startup close to live without shrinking the 6-segment jitter window.
- **Lifecycle & Reaper:**
  - Background `asyncio` task runs every 5s and closes any `HlsSession` whose `last_access` exceeds `hls_idle_timeout_seconds` (default `25.0s`) or whose `ffmpeg` process has exited.
  - Closing an `HlsSession` idempotently terminates/reaps `ffmpeg`, calls `await viewer.aclose()` (closing `OpenedStream` and updating `viewer_count`), and deletes `temp_dir` via `shutil.rmtree(..., ignore_errors=True)`.
  - `StreamManager` notifies/invokes HLS cleanup on `delete_stream()`, `update_stream()` when `url` changes, and `shutdown()`.

### 5.3 Backend Models & Configuration

- **`models.py` (`StreamView`):**
  - Add `hls_url: str = ""` auto-populated to `f"/streams/{self.id}/index.m3u8"` alongside `stream_url: f"/streams/{self.id}/stream.ts"`.
  - Keep `pipeline: str` and `player_mode: PlayerMode` fields intact for API / `state.json` backward compatibility.
- **`config.py` (`AppConfig`):**
  - Add optional settings with defaults *(my call)*:
    - `ffmpeg_path: str | None = None`
    - `hls_idle_timeout_seconds: float = 25.0`
    - `hls_startup_timeout_seconds: float = 20.0`
  - Keep `default_pipeline: str = "direct_ts"` backward-compatible.

### 5.4 Frontend: Automatic Playback Engine Selection

Create [`frontend/src/playback/selectPlayback.ts`](file:///home/arjones/dev/streamlink-web/frontend/src/playback/selectPlayback.ts) exporting a pure, deterministic selector:

```ts
export type PlaybackEngine = "native_ts" | "native_hls" | "mpegts";

export interface PlaybackCapabilities {
  userAgent: string;
  maxTouchPoints: number;
  mseLivePlayback: boolean;
  canPlayNativeTs: boolean;
  canPlayNativeHls: boolean;
}
```

Selection order:
1. **iOS / iPadOS** (`isIosDevice(userAgent, maxTouchPoints)` — matches `iPhone|iPad|iPod` or desktop-mode iPad `Macintosh` with `maxTouchPoints > 1`) **and** `canPlayNativeHls` → `"native_hls"`.
2. **LG webOS** (`isWebOsUserAgent(userAgent)` — matches `web0s|webos|netcast`) **and** `(canPlayNativeTs || canPlayNativeHls)` → `"native_ts"`.
   *(Checking `canPlayNativeTs || canPlayNativeHls` ensures real LG webOS 5.6 selects Native TS even if firmware only advertises HLS via `canPlayType`, while desktop Chromium spoofing a webOS UA in Playwright E2E cleanly falls through to `mpegts`.)*
3. **MSE-capable browsers** (`mseLivePlayback`) → `"mpegts"`.
4. **Other native-HLS-only browsers** (`canPlayNativeHls`) → `"native_hls"`.
5. **Fallback** → `"native_ts"`.

Runtime behavior in [`VideoPlayer.tsx`](file:///home/arjones/dev/streamlink-web/frontend/src/components/VideoPlayer.tsx):
- Calls `selectPlaybackEngine(...)` using the `<video>` element's `canPlayType("video/mp2t")` and `canPlayType("application/vnd.apple.mpegurl")`, `mpegts.getFeatureList()?.mseLivePlayback`, `navigator.userAgent`, and `navigator.maxTouchPoints`.
- **`"mpegts"`:** Existing `mpegts.js` configuration (`enableWorker: false`, `enableStashBuffer: true`, `stashInitialSize: 384 * 1024`, `liveBufferLatencyChasing: false`, `autoCleanupSourceBuffer: true`, `30s`/`15s`) against `${stream.stream_url}?quality=${selectedQuality}`.
- **`"native_ts"`:** Sets `video.src = ${stream.stream_url}?quality=${selectedQuality}`, `video.load()`, `video.play()`. Keeps existing single-probe error classification (`410`/`422`/`400`/`404`) and stall watchdog.
- **`"native_hls"`:**
  - Generates a per-mount `clientId` string (e.g., random hex/UUID).
  - Sets `video.src = ${stream.hls_url}?quality=${selectedQuality}&client=${clientId}`, `video.load()`, `video.play()`.
  - On cleanup/unmount/quality change/stream switch/`pagehide`, fires a best-effort `navigator.sendBeacon` (or `fetch(..., { method: "POST", keepalive: true })` fallback) to `/streams/${stream.id}/hls/release?quality=${selectedQuality}&client=${clientId}` so upstream resources free immediately.
  - Uses the same single-probe error classification (`410`/`422`/`400`/`404`), bounded retry backoff (`MAX_RECONNECT_ATTEMPTS = 5`), and stall watchdog (with `STARTUP_STALL_TIMEOUT_MS = 20000` matching `hls_startup_timeout_seconds`, bumped to `25000` in `"native_hls"` mode *(my call)* so YouTube's 5s GOP startup has comfortable headroom before the frontend watchdog fires).

### 5.5 Frontend: UI Simplification

Per user decision, remove all manual pipeline and playback mode controls from the UI:
- **`PlayerOsd.tsx`:** Remove the `MPEG-TS / Native` button, `mode`, and `onToggleMode` props; adjust `OsdButtonKey` and D-pad focus index math cleanly (TV remote `Left`/`Right` flows seamlessly from `Quality` to `Channels`/`Fullscreen`).
- **`FavoriteModal.tsx`:** Remove the `Pipeline` row in both TV Mode (`PillSelector`) and Standard Mode (`<select>`). Update `ModalRow` and `TV_ROW_ORDER` to `["url", "name", "quality", "actions"]`. Requests omit `pipeline` on create (using server default) and leave existing `pipeline` untouched on edit.
- **`StreamCard.tsx`:** Remove the `stream.player_mode` (`mpegts`) badge from the card badges row (keep `viewer_count` badge).
- **`types.ts`:** Add `hls_url: string` to `StreamView` (keep `pipeline` and `player_mode` typed for API compatibility).

---

## 6. Verification & Testing Strategy

- **Backend unit & integration tests (`uv run pytest -v`, `uv run ruff check src tests`):**
  - `FfmpegTsRemuxPipeline`: real `ffmpeg` test feeding valid MPEG-TS (including a no-PCR synthetic/ffmpeg TS and checking output `pcr_pid` + clean process reaping on cancel/EOF/error), `stop_event` pre-set no-spawn check, `audio_only` stream check, missing `ffmpeg` fallback check.
  - `HlsRemuxManager` & HLS routes: playlist readiness (`>= 2` `#EXTINF`), `#EXT-X-START` injection, segment serving (`200`/`206`) & path-traversal rejection (`404`), semantic error codes (`404`/`410`/`422`/`400`/`502`/`504`), multi-client sharing + `?client=` release behavior, idle reaper cleanup & temp-dir removal, cleanup on `delete_stream`/`update_stream(url=...)`/`shutdown()`.
  - Existing `test_api_and_ws.py`: inject raw `DirectMpegTsPipeline` registry where synthetic non-H.264 bytes are used, keeping all existing route/WS/lifecycle assertions green.
- **Frontend unit tests (`npm --prefix frontend run typecheck`, `lint`, `format:check`, `test`, `build`):**
  - `selectPlayback.test.ts`: exhaustive matrix covering iPhone Safari, iPad desktop-mode Safari, iOS 17+ with `ManagedMediaSource` (`mseLivePlayback: true`), real LG webOS 5.6 (both `canPlayNativeTs=true` and `canPlayNativeHls=true` only), desktop Chromium spoofing webOS UA (`canPlayNativeTs=false, canPlayNativeHls=false` → `mpegts`), Desktop Chrome/Firefox, and fallback cases.
  - Update `VideoPlayer.test.tsx`, `FavoriteModal.test.tsx`, `StandardDashboard.test.tsx`, `App.test.tsx` for removed manual mode/pipeline controls and new `native_hls` (`hls_url` + release beacon) and `native_ts` paths.
- **Playwright E2E (`npm --prefix frontend run test:e2e`):**
  - Update `app.spec.ts` to verify real `FfmpegTsRemuxPipeline` playback through `e2e_server.py`, verify `/streams/{id}/index.m3u8` + segment delivery + release cleanup end-to-end, and confirm zero leaked `ffmpeg` processes after playback stops.

---

## 7. What's Left to the Builder

- Exact `ffmpeg` stderr log level / line truncation formatting and helper module decomposition between `remux_ts.py` and `hls_remux.py` (shared `ffmpeg` spawn/reap/feeder helpers are encouraged to avoid duplicating subprocess cleanup logic).
- Whether `StreamManager` exposes a small callback hook or holds a reference to `HlsRemuxManager` for `delete_stream`/`update_stream`/`shutdown` invalidation.
- Updating `README.md` to document the automatic cross-platform playback behavior and `ffmpeg` runtime note.
