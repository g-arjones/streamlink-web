# Playback & Stream Resilience Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Eliminate manual Back → Watch recovery during LAN/Wi-Fi and transient upstream instabilities by tuning server buffering/grace, adding bounded mid-stream upstream recovery with clean viewer timeline resets, and adding automatic backoff reconnect, stall/gap recovery, and reload UX in `VideoPlayer`.

**Architecture:** Backend resilience lives in `StreamBroadcaster` (bounded mid-stream retries with permanent-error fail-fast and pre-retry subscriber disconnect before broadcasting recovered TS chunks so `mpegts.js` never receives spliced DTS timelines) wired through `AppConfig` and `StreamManager`. Frontend resilience lives in a pure `playerRecovery.ts` helper module consumed by `VideoPlayer.tsx` for backoff scheduling, `LOADING_COMPLETE`/`ERROR`/`ended` auto-reconnect, stall/MSE-gap recovery, `online` immediate retry, Play-on-dead-session interception, and a manual Reload control.

**Tech Stack:** Python 3.12 (`uv`, FastAPI, Pydantic v2, `pytest`, `pytest-asyncio`, `ruff`), TypeScript / React 19 / Mantine 8 / `mpegts.js` 1.8 (`vitest`, Testing Library, `oxlint`, `oxfmt`, Vite targeting `chrome68`).

**Spec:** [2026-12-03-playback-resilience-design.md](file:///home/arjones/dev/streamlink-web/docs/superpowers/specs/2026-12-03-playback-resilience-design.md)

## Global Constraints

- Frontend builds with `target: 'chrome68'` and `cssTarget: 'chrome68'` (LG webOS 5 / Chromium 68): use only ES/DOM APIs supported in Chromium 68 (no `AbortSignal.timeout`, no `Promise.any`, no unsupported CSS).
- All interactive player overlays/alerts stay bottom-docked (`bottom >= 88px`, `left/right >= 32px`) and never anchored to `top: 0`.
- Keep `mpegts.js` config `liveBufferLatencyChasing: false` and `autoCleanupSourceBuffer: true` (`30s` max / `15s` min backward buffer).
- Stream-end semantics remain unchanged: confirmed offline streams and exhausted retries close Streamlink immediately, set `runtime_state = "error"` with `error_message`, and keep `desired_state = "running"`.
- Zero idle bandwidth: never open or retry upstream when 0 viewers remain, and always close `OpenedStream` (`fd.close()`) on EOF, error, idle grace expiry, stop, delete, or shutdown.
- `on_stream_error` must fire before disconnecting subscribers on terminal stream failure.

## Review Focus

1. **No spliced MPEG-TS timelines across upstream recovery:** Pre-retry viewers that already received chunks from run 1 must be cleanly disconnected before run 2's first chunk broadcasts, while a new viewer joining during recovery receives run 2 cleanly; if 0 viewers remain after disconnecting stale viewers, idle grace must still shut down the recovered reader. (Pinned in Task 1)
2. **Bounded retry budget with healthy-run reset:** Repeated short-lived upstream runs (`< midstream_healthy_reset_seconds`) must exhaust `midstream_retry_attempts` instead of looping forever, while a recovered run lasting `>= midstream_healthy_reset_seconds` resets the retry counter. (Pinned in Task 1)
3. **Permanent error fail-fast & 0-viewer abort during retry:** `StreamOfflineError`, `NoPluginFoundError`, and `QualityNotAvailableError` must fail fast with zero retries (both initial and mid-stream), and if all viewers disconnect while waiting to retry, `_reader_loop` must exit cleanly without calling `open_fn()` again or firing `on_stream_error`. (Pinned in Task 1)
4. **No false stall reloads on pause/autoplay-block & immediate cancel on non-running WS state:** The stall watchdog must never fire while `video.paused` is `true`, and transitioning `stream.runtime_state` away from `"running"` while a reconnect timer is pending must cancel the timer immediately. (Pinned in Task 4)
5. **True backoff escalation across remounts & single-jump guard for MSE gaps:** Backoff delay must escalate (`1s → 2s → 4s → 8s → 15s`) across consecutive `reloadNonce` attempts rather than resetting to `1s` on each effect run, reset after `10s` of healthy advancing playback or manual reconnect, and guard against repeatedly seeking to the same unplayable MSE gap start. (Pinned in Task 4)

---

### File Structure

- Modify: `src/streamlink_web/broadcaster.py` — bounded mid-stream retry loop, permanent error fail-fast, pre-retry subscriber disconnect on recovery, healthy-run retry reset, updated defaults (`idle_grace_seconds=10.0`, `subscriber_queue_size=256`).
- Modify: `tests/test_broadcaster.py` — unit tests for mid-stream recovery, timeline isolation, retry exhaustion, healthy reset, permanent fail-fast, 0-viewer retry abort, and argument validation.
- Modify: `src/streamlink_web/config.py` — `idle_disconnect_grace_seconds=10.0`, new `subscriber_queue_size=256`, `midstream_retry_attempts=2`, `midstream_retry_delay_seconds=1.0`.
- Modify: `src/streamlink_web/manager.py` — pass new resilience config fields to `StreamBroadcaster`.
- Modify: `README.md` — document updated defaults and new configuration keys.
- Modify: `tests/test_config_and_store.py`, `tests/test_manager.py`, `tests/test_api_and_ws.py` — config defaults/validation/overrides, manager wiring & transient recovery, and fast EOF WS error test.
- Create: `frontend/src/components/playerRecovery.ts` — pure backoff calculation, MSE buffered-gap lookup, MPEG-TS error formatting, and timing constants.
- Create: `frontend/src/test/playerRecovery.test.ts` — unit tests for `playerRecovery.ts`.
- Modify: `frontend/src/components/VideoPlayer.tsx` — auto-reconnect on `LOADING_COMPLETE`/`ERROR`/`ended`/native `error`, stall watchdog + gap jump, Play-on-dead-session reconnect, `window` `"online"` immediate retry, reconnecting status alert, and bottom-bar Reload button.
- Modify: `frontend/src/test/VideoPlayer.test.tsx` — comprehensive Vitest tests covering all recovery paths, backoff escalation/reset, stall/gap/pause guards, Play interception, `online`, Reload button, and WS cancellation.

---

### Task 1: Backend `StreamBroadcaster` Resilience & Bounded Mid-Stream Recovery

**Files:**
- Modify: `src/streamlink_web/broadcaster.py`
- Test: `tests/test_broadcaster.py`

**Interfaces:**
- Consumes: `NoPluginFoundError`, `QualityNotAvailableError`, `StreamOfflineError` from `streamlink_web.streamlink_client`.
- Produces:
  ```python
  class StreamBroadcaster:
      def __init__(
          self,
          pipeline: StreamPipeline,
          open_fn: Callable[[], OpenedStream],
          idle_grace_seconds: float = 10.0,
          subscriber_queue_size: int = 256,
          midstream_retry_attempts: int = 2,
          midstream_retry_delay_seconds: float = 1.0,
          midstream_healthy_reset_seconds: float = 30.0,
          on_viewer_count_change: Callable[[int], Awaitable[None]] | None = None,
          on_stream_error: Callable[[str], Awaitable[None]] | None = None,
      ) -> None: ...
  ```

- [ ] **Step 1: Write failing tests in `tests/test_broadcaster.py`**

Update existing tests that depend on zero-retry mid-stream behavior (`test_one_shot_connect_retry_and_midstream_fail_fast`, `test_empty_eof_retries_once_and_callback_errors_do_not_break_cleanup`, `test_reentrant_close_inside_on_stream_error_does_not_deadlock`, `test_stream_error_fires_before_subscribers_disconnected_or_viewer_count_zero`, `test_unexpected_eof_and_zero_byte_eof_trigger_on_stream_error`) to pass explicit `midstream_retry_attempts=0` where testing fail-fast, and add new tests:
- `test_broadcaster_defaults_and_resilience_arg_validation`: asserts defaults (`idle_grace_seconds == 10.0`, `subscriber_queue_size == 256`, `midstream_retry_attempts == 2`, `midstream_retry_delay_seconds == 1.0`, `midstream_healthy_reset_seconds == 30.0`) and `ValueError` for negative `midstream_retry_attempts`, `midstream_retry_delay_seconds`, and `midstream_healthy_reset_seconds`.
- `test_permanent_stream_errors_fail_fast_without_retry`: verifies `StreamOfflineError`, `NoPluginFoundError`, and `QualityNotAvailableError` fail immediately with `open_count == 1` on initial connect, and mid-stream EOF followed by `StreamOfflineError` on retry 1 fails immediately with `open_count == 2` and fires `on_stream_error` before disconnecting subscribers.
- `test_midstream_recovery_resets_stale_subscribers_without_splicing_and_serves_new_viewer`:
  - Attempt 1 yields `make_ts_packet(1)` to viewer A, then raises `RuntimeError("isp blip")`.
  - Viewer A stays connected during retry backoff until attempt 2 yields `make_ts_packet(2)` (confirming viewer A receives ONLY `[make_ts_packet(1)]` and exits cleanly with zero spliced chunks from attempt 2).
  - Viewer B subscribing *during* the retry backoff receives `[make_ts_packet(2)]` without being disconnected.
  - `on_stream_error` is NOT called; if no viewer remains after viewer A is disconnected, idle grace shuts down attempt 2 cleanly.
- `test_midstream_retry_exhaustion_fires_error_before_disconnect_and_respects_healthy_reset`:
  - Short-lived attempts (`< midstream_healthy_reset_seconds`) exhaust `midstream_retry_attempts=2` (`open_count == 3`), invoke `on_stream_error` while subscriber is still connected, then disconnect subscriber.
  - When a recovered attempt runs `>= midstream_healthy_reset_seconds` (e.g. `0.03s` in test) before failing again, the retry counter resets and allows another full `midstream_retry_attempts` budget.
- `test_midstream_retry_aborts_cleanly_when_all_viewers_disconnect_during_backoff`:
  - Viewer A consumes 1 chunk, attempt 1 drops, viewer A disconnects during `midstream_retry_delay_seconds=0.05` backoff.
  - Asserts `open_count == 1` (no attempt 2 opened), `errors == []`, `bc.is_active is False`.

- [ ] **Step 2: Run broadcaster tests to verify new tests fail**

Run: `uv run pytest tests/test_broadcaster.py -v`
Expected: FAIL (`TypeError: unexpected keyword argument 'midstream_retry_attempts'`).

- [ ] **Step 3: Implement resilience & bounded mid-stream recovery in `src/streamlink_web/broadcaster.py`**

Implement the updated `StreamBroadcaster.__init__` signature and `_reader_loop`:
- Import `_NON_RETRYABLE_ERRORS = (StreamOfflineError, NoPluginFoundError, QualityNotAvailableError)` from `streamlink_web.streamlink_client`.
- Validate all numeric args (`idle_grace_seconds >= 0`, `subscriber_queue_size > 0`, `midstream_retry_attempts >= 0`, `midstream_retry_delay_seconds >= 0`, `midstream_healthy_reset_seconds >= 0`).
- In `_reader_loop(self, run_abort: asyncio.Event)`:
  - Maintain `initial_retries_used = 0`, `has_ever_yielded = False`, `midstream_retries_used = 0`, `stale_subscribers: set[asyncio.Queue[bytes | None]] = set()`, `last_error_msg: str | None = None`.
  - On each attempt:
    - Create fresh `stop_event = threading.Event()`, set `self._stop_event = stop_event`.
    - Track `attempt_yielded = False`, `attempt_started_at: float | None = None`, `attempt_error: Exception | None = None`.
    - Iterate `async for chunk in stream_iter`:
      - On first non-empty chunk of the attempt:
        - Set `attempt_yielded = True`, `has_ever_yielded = True`, `attempt_started_at = loop.time()`.
        - If `stale_subscribers` is non-empty:
          - Disconnect `stale_subscribers` via `self._disconnect_subscribers(stale_subscribers)` and clear `stale_subscribers`.
          - Notify viewer count (`await self._notify_viewer_count()`).
          - If `not self._subscribers` and `not self._closed` and `not run_abort.is_set()`: call `self._schedule_grace_disconnect()` so an unattached recovered upstream shuts down cleanly if nobody reconnects.
      - Broadcast `chunk` to remaining `self._subscribers`.
    - In `finally`, always set `stop_event.set()` and `await aclose()` on `stream_iter`.
    - If `self._closed or run_abort.is_set()`: return immediately.
    - If `isinstance(attempt_error, _NON_RETRYABLE_ERRORS)`: set `last_error_msg` and break (fail fast).
    - Compute `last_error_msg`: `str(attempt_error) or type(attempt_error).__name__` if `attempt_error` else (`"Upstream stream ended"` if `has_ever_yielded` else `"Upstream stream closed without playable MPEG-TS data"`).
    - **Before first byte ever yielded (`not has_ever_yielded`):**
      - If `initial_retries_used < 1` and `self._subscribers`: increment `initial_retries_used` and `continue` (1-shot transparent connect retry).
      - Otherwise break.
    - **After data was yielded (`has_ever_yielded`):**
      - If `attempt_yielded` and `attempt_started_at is not None` and `(loop.time() - attempt_started_at) >= self._midstream_healthy_reset_seconds`: reset `midstream_retries_used = 0`.
      - If `not self._subscribers`: exit cleanly (`self._clear_active_reader(current_task); return`) — no viewers left, do NOT call `on_stream_error`.
      - If `midstream_retries_used >= self._midstream_retry_attempts`: break (retries exhausted).
      - Record `stale_subscribers.update(self._subscribers)` only when `attempt_yielded` is `True` (so newly arrived subscribers during consecutive retry failures are not prematurely marked stale before receiving any chunks!).
      - Compute `delay = min(self._midstream_retry_delay_seconds * (2 ** midstream_retries_used), 15.0)`, increment `midstream_retries_used += 1`.
      - If `delay > 0`: sleep `delay` while waking immediately if `run_abort` is set (e.g. `with suppress(TimeoutError): await asyncio.wait_for(run_abort.wait(), timeout=delay)`).
      - After wake, if `self._closed or run_abort.is_set() or not self._subscribers`: return cleanly without calling `open_fn()` or `on_stream_error`.
      - Loop to next retry attempt!
  - On terminal loop exit:
    - `self._clear_active_reader(current_task)`
    - Snapshot `remaining = list(self._subscribers)`
    - If `last_error_msg is not None and not self._closed and not run_abort.is_set()`: `await self._notify_stream_error(last_error_msg)`
    - If `self._disconnect_subscribers(remaining, drain=self._closed)`: `await self._notify_viewer_count()`

- [ ] **Step 4: Run broadcaster tests and ruff to verify**

Run: `uv run pytest tests/test_broadcaster.py -v && uv run ruff check src/streamlink_web/broadcaster.py tests/test_broadcaster.py`
Expected: All tests in `tests/test_broadcaster.py` PASS, ruff clean.

- [ ] **Step 5: Commit Task 1**

```bash
git add src/streamlink_web/broadcaster.py tests/test_broadcaster.py
git commit -m "feat: add bounded mid-stream retry and timeline reset to StreamBroadcaster"
```

---

### Task 2: Backend Resilience Config Defaults, Manager Wiring & Docs

**Files:**
- Modify: `src/streamlink_web/config.py`
- Modify: `src/streamlink_web/manager.py`
- Modify: `README.md`
- Test: `tests/test_config_and_store.py`, `tests/test_manager.py`, `tests/test_api_and_ws.py`

**Interfaces:**
- Consumes: Task 1's `StreamBroadcaster(..., idle_grace_seconds, subscriber_queue_size, midstream_retry_attempts, midstream_retry_delay_seconds, ...)`.
- Produces: `AppConfig` fields:
  - `idle_disconnect_grace_seconds: float = Field(default=10.0, ge=0.0)`
  - `subscriber_queue_size: int = Field(default=256, gt=0)`
  - `midstream_retry_attempts: int = Field(default=2, ge=0)`
  - `midstream_retry_delay_seconds: float = Field(default=1.0, ge=0.0)`

- [ ] **Step 1: Write failing tests in `tests/test_config_and_store.py`, `tests/test_manager.py`, and `tests/test_api_and_ws.py`**

- In `tests/test_config_and_store.py`:
  - Update `test_load_config_creates_default_file_and_applies_env_override` to assert `cfg.idle_disconnect_grace_seconds == 10.0`, `cfg.subscriber_queue_size == 256`, `cfg.midstream_retry_attempts == 2`, `cfg.midstream_retry_delay_seconds == 1.0`.
  - Add `test_load_config_resilience_overrides_and_validation` asserting JSON & `STREAMLINK_WEB_*` env overrides for `subscriber_queue_size`, `midstream_retry_attempts`, `midstream_retry_delay_seconds`, and `ValidationError` on `subscriber_queue_size=0`, `midstream_retry_attempts=-1`, `midstream_retry_delay_seconds=-0.5`, `idle_disconnect_grace_seconds=-1.0`.
- In `tests/test_manager.py`:
  - Update `test_probe_stream_and_midstream_error_and_ws_serialization` to set `midstream_retry_delay_seconds=0.0` (so retries exhaust without sleeping).
  - Add `test_manager_wires_resilience_config_and_recovers_from_transient_drop`: creates `StreamManager` with custom `subscriber_queue_size=128`, `idle_disconnect_grace_seconds=0.2`, `midstream_retry_attempts=2`, `midstream_retry_delay_seconds=0.0`, verifies `bc._subscriber_queue_size == 128` and `bc._midstream_retry_attempts == 2`, verifies transient 1st-open drop recovers without setting `runtime_state = "error"`, and verifies `StreamOfflineError` transitions immediately to `runtime_state = "error"`.
- In `tests/test_api_and_ws.py`:
  - Update `test_unexpected_upstream_eof_transitions_stream_to_error_over_ws` to pass `midstream_retry_delay_seconds=0.0` on `AppConfig` so the integration test runs quickly and still asserts `("error", "Upstream stream ended")`.

- [ ] **Step 2: Run backend test suite to verify new tests fail**

Run: `uv run pytest tests/test_config_and_store.py tests/test_manager.py tests/test_api_and_ws.py -v`
Expected: FAIL on missing `AppConfig` fields and default `10.0`.

- [ ] **Step 3: Update `src/streamlink_web/config.py`, `src/streamlink_web/manager.py`, and `README.md`**

- In `src/streamlink_web/config.py`: add the 4 validated `Field(...)` declarations to `AppConfig`.
- In `src/streamlink_web/manager.py`: forward `subscriber_queue_size=self._config.subscriber_queue_size`, `midstream_retry_attempts=self._config.midstream_retry_attempts`, and `midstream_retry_delay_seconds=self._config.midstream_retry_delay_seconds` into `StreamBroadcaster(...)` inside `_create_broadcaster`.
- In `README.md`: update the Configuration table (`idle_disconnect_grace_seconds` default `10.0`, plus rows for `subscriber_queue_size`, `midstream_retry_attempts`, and `midstream_retry_delay_seconds`).

- [ ] **Step 4: Run full backend test suite and ruff**

Run: `uv run pytest -v && uv run ruff check src tests`
Expected: All backend tests PASS, ruff clean.

- [ ] **Step 5: Commit Task 2**

```bash
git add src/streamlink_web/config.py src/streamlink_web/manager.py README.md tests/test_config_and_store.py tests/test_manager.py tests/test_api_and_ws.py
git commit -m "feat: expose playback resilience config defaults and wire into StreamManager"
```

---

### Task 3: Frontend Recovery Policy Helper (`playerRecovery.ts`)

**Files:**
- Create: `frontend/src/components/playerRecovery.ts`
- Create: `frontend/src/test/playerRecovery.test.ts`

**Interfaces:**
- Produces (exported from `frontend/src/components/playerRecovery.ts`):
  - `INITIAL_RECONNECT_DELAY_MS = 1000`
  - `MAX_RECONNECT_DELAY_MS = 15000`
  - `HEALTHY_PLAYBACK_RESET_MS = 10000`
  - `STARTUP_STALL_TIMEOUT_MS = 20000`
  - `ACTIVE_STALL_TIMEOUT_MS = 10000`
  - `computeReconnectDelayMs(attempt: number): number`
  - `findNextBufferedRangeStart(buffered: TimeRanges | null | undefined, currentTime: number, minGapSeconds?: number, minRangeSeconds?: number): number | null`
  - `formatMpegtsError(errorType: unknown, errorDetail: unknown, info: unknown): string`

- [ ] **Step 1: Write failing tests in `frontend/src/test/playerRecovery.test.ts`**

Test:
- `computeReconnectDelayMs`: maps attempts `0, 1, 2, 3, 4, 5, -1` to `1000, 2000, 4000, 8000, 15000, 15000, 1000`.
- `findNextBufferedRangeStart`:
  - Returns `null` when `buffered` is `null`, empty, or all ranges end before or contain `currentTime`.
  - Returns earliest `start` when a future range satisfies `start > currentTime + 0.1` and `end - start >= 0.5` (e.g. `[[0, 10], [12, 20]]` at `currentTime = 10` → `12`).
  - Ignores tiny future fragments (`end - start < 0.5`) and picks the next valid range (or `null`).
- `formatMpegtsError`: formats `("NetworkError", "NetworkUnrecoverableEarlyEof", { msg: "Fetch stream meet Early-EOF" })` as `"NetworkError — NetworkUnrecoverableEarlyEof — Fetch stream meet Early-EOF"`, and falls back to `"Playback error"` when fields are empty.

- [ ] **Step 2: Run frontend test to verify it fails**

Run: `npm --prefix frontend test -- src/test/playerRecovery.test.ts`
Expected: FAIL (cannot resolve `../components/playerRecovery`).

- [ ] **Step 3: Implement `frontend/src/components/playerRecovery.ts`**

Implement the constants and three pure helper functions using only Chromium 68-compatible TypeScript/JS (plain `for` loops, `Math.min`, `Math.pow` / `**`).

- [ ] **Step 4: Run tests, typecheck, lint, and format check**

Run: `npm --prefix frontend test -- src/test/playerRecovery.test.ts && npm --prefix frontend run typecheck && npm --prefix frontend run lint`
Expected: PASS.

- [ ] **Step 5: Commit Task 3**

```bash
git add frontend/src/components/playerRecovery.ts frontend/src/test/playerRecovery.test.ts
git commit -m "feat: add pure player recovery backoff and MSE gap helpers"
```

---

### Task 4: Frontend Automatic Recovery, Stall Watchdog & Reload UX (`VideoPlayer.tsx`)

**Files:**
- Modify: `frontend/src/components/VideoPlayer.tsx`
- Modify: `frontend/src/test/VideoPlayer.test.tsx`

**Interfaces:**
- Consumes: `INITIAL_RECONNECT_DELAY_MS`, `MAX_RECONNECT_DELAY_MS`, `HEALTHY_PLAYBACK_RESET_MS`, `STARTUP_STALL_TIMEOUT_MS`, `ACTIVE_STALL_TIMEOUT_MS`, `computeReconnectDelayMs`, `findNextBufferedRangeStart`, `formatMpegtsError` from `./playerRecovery`.
- Produces: Updated `VideoPlayer` component with unchanged `VideoPlayerProps` (`{ stream: StreamView; onBack: () => void }`).

- [ ] **Step 1: Write failing tests in `frontend/src/test/VideoPlayer.test.tsx`**

Update the `mpegts.js` mock `Events` to include `LOADING_COMPLETE: "loading_complete"` alongside `ERROR` and `STATISTICS_INFO`, and add tests using Vitest fake timers (`vi.useFakeTimers()` where testing timeouts/intervals, carefully restoring real timers in `afterEach`):
1. `auto-reconnects with escalating backoff on mpegts LOADING_COMPLETE and resets backoff after healthy playback`:
   - Emits `loading_complete` → shows reconnecting banner (`attempt 1`), recreates player after `1000ms` (not before).
   - Emits `loading_complete` again before healthy playback → shows `attempt 2`, recreates player after `2000ms` (verifying backoff escalates across `reloadNonce` remounts!).
   - Simulates `currentTime` advancing across `10000ms` (`timeupdate` ticks) → clears reconnecting banner; next `loading_complete` starts back at `1000ms` (`attempt 1`).
2. `auto-reconnects on mpegts ERROR and native video error/ended and retries immediately on window online`:
   - Emits `error` → shows error + reconnecting status (`Reconnect now` button visible), schedules `1000ms` reload.
   - Fires `window` `"online"` before timer expires → immediately reloads player without waiting for backoff timer.
   - Switches to Native mode (`mseLivePlayback: false`), fires `video` `ended` → schedules reconnect and reloads `video.src`.
3. `stall watchdog jumps MSE buffer gap once, then reconnects if still stalled, and ignores paused state`:
   - Simulates initial playback (`currentTime` advances from `0` to `5`, `video.paused = false`), then stops advancing for `10s` while `video.buffered` has a future range `[7, 15]` → seeks `video.currentTime` to `7.05` without destroying `mpegtsPlayer`.
   - Keeps `currentTime` stuck at `7.05` for another `10s` with the same range `[7, 15]` (or no future range) → triggers reconnect (`createPlayerMock` called again).
   - When `video.paused = true` for `30s`, watchdog does NOT reload player.
4. `intercepts Play / MediaPlay / Space on ended or dead session and supports manual Reload button`:
   - Emits `loading_complete` (dead session), then fires native `<video>` `play` event → immediately reloads player (`createPlayerMock` called again) instead of replaying stale buffer.
   - Emits `loading_complete`, presses `MediaPlay` (415) → immediately reloads player.
   - Clicks bottom-bar **Reload** button → resets backoff and reloads player immediately.
5. `cancels pending reconnect timer immediately when WebSocket reports stream stopped or error`:
   - Emits `loading_complete` (pending `1000ms` timer), then rerenders with `runtime_state: "stopped"` (and also tests `"error"`), advances timers by `30000ms` → `createPlayerMock` is NOT called again and stopped/error overlay renders cleanly.

- [ ] **Step 2: Run frontend VideoPlayer tests to verify new tests fail**

Run: `npm --prefix frontend test -- src/test/VideoPlayer.test.tsx`
Expected: FAIL (no `LOADING_COMPLETE` handler, no auto-reconnect, no Reload button, no stall watchdog).

- [ ] **Step 3: Implement automatic recovery, stall watchdog, and Reload UX in `frontend/src/components/VideoPlayer.tsx`**

Key implementation details:
- Persist recovery refs across `reloadNonce` increments:
  - `reconnectAttemptRef = useRef(0)`
  - `reconnectTimerRef = useRef<number | null>(null)`
  - `sessionDeadRef = useRef(false)`
- Add `reconnectState: { attempt: number; reason: string | null } | null` state.
- Reset `reconnectAttemptRef.current = 0`, clear `reconnectTimerRef`, clear `reconnectState` / `playerError` in a dedicated `useEffect` keyed on `[stream.id, stream.quality, stream.pipeline, stream.stream_url, stream.runtime_state, mode]`.
- Provide `triggerImmediateReconnect = useCallback(...)` that clears any pending `reconnectTimerRef`, sets `reconnectAttemptRef.current = 0`, sets `sessionDeadRef.current = false`, clears `playerError` and `reconnectState`, and increments `reloadNonce`.
- Inside the playback `useEffect`:
  - `scheduleReconnect(reason: string, fatalErrorMessage?: string)`:
    - Idempotent per dead session (no-op if `disposed`, `stream.runtime_state !== "running"`, or `reconnectTimerRef.current !== null`).
    - Marks `sessionDeadRef.current = true`.
    - Sets `playerError` if `fatalErrorMessage` provided.
    - Computes `delay = computeReconnectDelayMs(reconnectAttemptRef.current)`, increments `reconnectAttemptRef.current`, sets `reconnectState({ attempt: reconnectAttemptRef.current, reason })`.
    - Schedules `reconnectTimerRef.current = window.setTimeout(() => { reconnectTimerRef.current = null; if (!disposed) setReloadNonce((n) => n + 1); }, delay)`.
  - Listen to `mpegts.Events.LOADING_COMPLETE` → `scheduleReconnect("Stream connection closed")`.
  - Listen to `mpegts.Events.ERROR` → `scheduleReconnect("Playback error", formatMpegtsError(errorType, errorDetail, info))`.
  - Listen to `video` `ended` → `scheduleReconnect("Stream ended unexpectedly")`.
  - Listen to `video` `error` (when `!canUseMpegts`) → `scheduleReconnect("Playback error", nativeErrorMsg)`.
  - Listen to `video` `play` → if `sessionDeadRef.current || video.ended || reconnectTimerRef.current !== null`, call `triggerImmediateReconnect()`.
  - Track playback health on `playing` / `timeupdate` and in the `1000ms` interval:
    - Update `hasPlayed`, `lastTime`, `lastProgressAt`, and `healthySince`.
    - When `healthySince !== null && Date.now() - healthySince >= HEALTHY_PLAYBACK_RESET_MS`: reset `reconnectAttemptRef.current = 0`, `setReconnectState(null)`, `setPlayerError(null)`.
    - When `!sessionDeadRef.current && !video.paused && !video.ended`:
      - If `!hasPlayed` and `Date.now() - startedAt >= STARTUP_STALL_TIMEOUT_MS` → `scheduleReconnect("Stream startup timed out")`.
      - If `hasPlayed` and `Date.now() - lastProgressAt >= ACTIVE_STALL_TIMEOUT_MS`:
        - Check `const nextStart = findNextBufferedRangeStart(video.buffered, video.currentTime)`.
        - If `nextStart !== null && lastGapJumpStart !== nextStart`: set `lastGapJumpStart = nextStart`, `video.currentTime = nextStart + 0.05`, `lastProgressAt = Date.now()`.
        - Else: `scheduleReconnect("Playback stalled")`.
  - Listen to `window` `"online"` → if `sessionDeadRef.current || reconnectTimerRef.current !== null`, call `triggerImmediateReconnect()`.
  - Cleanup always clears `statsTimer` and `reconnectTimerRef.current` (if set during this effect) and removes all listeners.
- Update keyboard handler (`MediaPlay`, `MediaPlayPause` when paused, `Space` when paused): if `sessionDeadRef.current || video.ended || reconnectTimerRef.current !== null`, call `triggerImmediateReconnect()`.
- Update bottom-docked banner (`bottom: 168`, `left: 32`, `right: 32`): render whenever `isRunning && (playerError || reconnectState)`, showing `playerError ?? reconnectState.reason`, `Reconnecting (attempt N)...` when `reconnectState` is active, and a **"Reconnect now"** (or **"Reconnect"**) button wired to `triggerImmediateReconnect`.
- Add a **Reload** button (`leftSection={<RotateCw size={18} />}`) in the bottom `player-controls` bar wired to `triggerImmediateReconnect`.

- [ ] **Step 4: Run full frontend checks & production build, plus local `data/config.json` update and full repo verification**

Run:
```bash
npm --prefix frontend run format:check
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend test
npm --prefix frontend run build
uv run pytest -v
uv run ruff check src tests
npm --prefix frontend run test:e2e
```
Also update gitignored local `data/config.json` `idle_disconnect_grace_seconds` from `3.0` to `10.0`.
Expected: All backend unit/integration tests, frontend unit tests, linters, typecheck, format check, Vite `chrome68` production build, and Playwright E2E suite PASS cleanly.

- [ ] **Step 5: Commit Task 4**

```bash
git add frontend/src/components/VideoPlayer.tsx frontend/src/test/VideoPlayer.test.tsx
git commit -m "feat: add automatic player recovery, stall watchdog, and reload controls"
```
