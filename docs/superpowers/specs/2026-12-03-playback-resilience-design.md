# Playback & Stream Resilience — Design Document

**Date:** 2026-12-03  
**Size:** Small change (short design)  
**Status:** Approved

## Intent & Why

During LAN/Wi-Fi or transient upstream network instabilities, viewers watching live streams in `streamlink-web` currently hit a dead state once the MSE buffer drains: `StreamBroadcaster` evicts slow consumers with a clean HTTP EOF (`subscriber_queue_size=64`, ~4–5s at 1080p60), `mpegts.js` treats that clean live EOF as `LOADING_COMPLETE` (`mediaSource.endOfStream()`) and disables live auto-reconnect on `EARLY_EOF`, and `VideoPlayer` neither listens to `LOADING_COMPLETE`/`ended`/stalls nor auto-reconnects on errors. Clicking Play only replays the last remaining 15–30s chunk in the `SourceBuffer`, forcing the user to navigate back to the Dashboard and click **Watch** again.

This change eliminates manual Back → Watch recovery across both LAN and brief upstream instabilities while keeping LG webOS 5 / Chromium 68 compatibility and zero idle bandwidth guarantees.

## Goals, Non-Goals, and Anti-Goals

- **Goals:**
  - Absorb brief LAN/Wi-Fi hiccups and HLS segment bursts on the server without prematurely evicting viewers.
  - Keep upstream Streamlink sessions warm briefly across client auto-reconnects while guaranteeing clean Streamlink teardown (`fd.close()`) once idle.
  - Recover cleanly from transient mid-stream upstream drops without splicing discontinuous MPEG-TS timelines into an active MSE session, and fail fast immediately when a stream genuinely goes offline.
  - Automatically recover in `VideoPlayer` from clean live EOF (`LOADING_COMPLETE` / `ended`), playback/network errors, silent stalls, and MSE timestamp gaps, and make manual Play / a Reload control recover dead sessions in place.
- **Non-Goals:**
  - Changing stream-end logical state semantics: confirmed offline streams or exhausted mid-stream retries continue to stop Streamlink, set `runtime_state = "error"` with `error_message`, and preserve `desired_state = "running"`.
  - Server-side `ffmpeg` remuxing/HLS segmentation or background polling of 0-viewer streams.
- **Anti-Goals:**
  - Splicing a reopened Streamlink MPEG-TS session into an existing viewer HTTP response (causes `mpegts.js`'s `mp4-remuxer` to drop all audio on DTS reset or synthesize thousands of silent AAC frames on forward DTS jump).
  - Infinite retry loops against stopped/offline streams or retrying upstream when 0 viewers remain.
  - Breaking LG webOS 5 / Chromium 68 compatibility or anchoring controls/banners to `top: 0`.
  - Reloading the player while the user intentionally paused playback or while autoplay is blocked awaiting unmute.

## Constraints

- **Target browsers:** Desktop browsers + LG webOS 5 (Chromium 68, `target: "chrome68"` in `vite.config.ts`). All player overlays/alerts stay bottom-docked (`bottom >= 88px`, `left/right >= 32px`).
- **Existing `mpegts.js` tuning:** Keep `liveBufferLatencyChasing: false` and `autoCleanupSourceBuffer: true` (`30s` max / `15s` min backward buffer).
- **Resource safety:** `OpenedStream.close()` (`fd.close()`) must always execute on EOF, error, idle grace expiry, stop, delete, or shutdown; `on_stream_error` must continue firing before disconnecting subscribers when a stream fails terminally.

## Approaches Considered

1. **Clean viewer reset + bounded server mid-stream retry + automatic frontend reconnect *(Selected)*:**
   Tune server per-viewer queue (`256` chunks) and idle grace (`10s`), perform bounded mid-stream upstream retries in `StreamBroadcaster` (holding subscribers during retries, failing fast on offline/permanent errors, and cleanly disconnecting pre-retry subscribers right before broadcasting a recovered upstream run so each client starts a fresh `mpegts.js` demuxer), and add automatic backoff reconnect + stall watchdog + gap-jump + Reload control in `VideoPlayer`.
   *Trade-offs:* Brief ~1s clean player reload on mid-stream upstream recovery in exchange for clean MPEG-TS/MSE timelines, instant offline detection, and full recovery from both LAN and transient upstream hiccups.
2. **Splice reopened upstream MPEG-TS bytes directly into existing viewer HTTP connections *(Rejected)*:**
   Keep the HTTP connection open across upstream reopens and push the new stream's packets to existing viewers.
   *Trade-offs:* Avoids a client reconnect, but `mpegts.js`'s `mp4-remuxer` locks `_dtsBase` once and breaks audio/MSE on timestamp resets or large forward jumps.
3. **Frontend-only reconnect without backend queue/grace/mid-stream retry changes *(Rejected)*:**
   Only add auto-reconnect in `VideoPlayer`.
   *Trade-offs:* Simpler backend, but viewers still get evicted on ~4s LAN bursts, cold-reopen Streamlink after 3s, and get kicked to the error overlay on brief upstream drops.

## Decided Design

- **Backend configuration ([config.py](file:///home/arjones/dev/streamlink-web/src/streamlink_web/config.py)):**
  - Raise `idle_disconnect_grace_seconds` default from `3.0` to `10.0`.
  - Add `subscriber_queue_size: int = 256` (~16 MB ≈ ~15–20s at 1080p60; must be `> 0`).
  - Add `midstream_retry_attempts: int = 2` (must be `>= 0`).
  - Add `midstream_retry_delay_seconds: float = 1.0` (must be `>= 0`; exponential backoff `min(delay * 2**retry_idx, 15.0)`).
  - Forward all four settings from `StreamManager` ([manager.py](file:///home/arjones/dev/streamlink-web/src/streamlink_web/manager.py)) into `StreamBroadcaster`, and document them in `README.md`.
- **Backend broadcaster recovery ([broadcaster.py](file:///home/arjones/dev/streamlink-web/src/streamlink_web/broadcaster.py)):**
  - Fail fast without retrying (initial or mid-stream) on permanent domain errors: `StreamOfflineError`, `NoPluginFoundError`, `QualityNotAvailableError`.
  - Retain the 1-shot transparent retry on transient initial-connect failure (`not yielded_any`).
  - On mid-stream EOF or transient error after data was yielded:
    - Keep current subscribers attached while attempting up to `midstream_retry_attempts` reopens (exponential backoff).
    - Stop retrying immediately without calling `on_stream_error` if all viewers disconnect (`not self._subscribers`) or broadcaster closes/aborts.
    - If a retry opens and yields its first chunk, disconnect any still-present pre-retry subscribers cleanly (and schedule idle grace if none remain) *before* broadcasting the new run's first chunk so no viewer receives spliced TS timelines, while newly joined subscribers receive the fresh stream immediately.
    - Reset the consecutive mid-stream retry counter only after a recovered upstream run stays healthy for `>= midstream_healthy_reset_seconds` (default `30.0s`).
    - If a permanent error occurs or retries are exhausted, fire `on_stream_error` before disconnecting subscribers (preserving existing WS-before-EOF ordering and stream-end state 1).
- **Frontend automatic player recovery ([VideoPlayer.tsx](file:///home/arjones/dev/streamlink-web/frontend/src/components/VideoPlayer.tsx) + helper module `playerRecovery.ts`):**
  - Maintain reconnect backoff attempt count in a ref across `reloadNonce` increments: `1s → 2s → 4s → 8s → 15s` cap (`Math.min(1000 * 2 ** attempt, 15000)`), resetting on stream/mode/state changes, manual reconnect/reload, or after `10s` of healthy advancing playback.
  - Auto-reconnect while `stream.runtime_state === "running"` on `mpegts.Events.LOADING_COMPLETE`, `mpegts.Events.ERROR`, `<video>` `ended`, and native `<video>` `error`.
  - Add a 1s stall watchdog (only while `runtime_state === "running"`, `!video.paused`, `!video.ended`): `20s` grace before first playback progress, `10s` stall threshold once playing. On active stall, first jump over a forward MSE buffer gap (`buffered.start(i) > currentTime + 0.1` with range `>= 0.5s`, guarded against re-jumping the same start); otherwise trigger backoff reconnect.
  - Intercept Play actions (native `<video>` `play` event, Space, MediaPlay, MediaPlayPause) when the current session is ended/disconnected/pending-reconnect to trigger an immediate fresh reload instead of replaying the dead tail buffer.
  - Listen to `window` `"online"` to retry immediately when connectivity returns.
  - Show a bottom-docked (`bottom: 168px`, `left: 32px`, `right: 32px`) reconnecting banner (`"Reconnecting (attempt N)..."` + reason + **"Reconnect now"**) and add a **Reload** button in the bottom `player-controls` bar.
  - Cancel all reconnect timers immediately if WebSocket updates report `runtime_state !== "running"`.

## Left to the Builder

- Exact helper module function naming and test fixture structuring inside `frontend/src/components/playerRecovery.ts` and test suites.
- Updating local gitignored `data/config.json` and rebuilding `src/streamlink_web/static/` during final verification.
