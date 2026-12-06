# TV & Standard UI Quality-of-Life Improvements Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add persisted stream offline state (backend + TV Home spotlight + Standard card + player channel switcher), hero Refresh busy feedback, non-overlapping relative player reconnect banner with matching button typography, spacing polish across modal/player/Standard Dashboard cards, and History API TV remote Back dismissal for modals.

**Architecture:** Persist `is_offline: bool = False` directly on `PersistedStream` (`state.json`) and broadcast via `StreamView` WebSocket events so TV and desktop/mobile views stay synced across restarts. Group the video player's reconnect/error banner and OSD dock inside a shared fixed `.cinema-bottom-stack` flex column, fix `margin: 0` specificity overrides that clobber `> * + *` spacing, and introduce a small `useModalBackHistory` hook (`pushState` + `popstate`) used by `FavoriteModal` and `ConfirmDialog` so LG webOS's browser-level Back button closes modals instead of navigating away.

**Tech Stack:** Python 3.13, FastAPI, Pydantic v2, pytest, React 19, TypeScript 5.8, Vite 6 (`chrome68` target), Vitest, `@testing-library/react`, PostCSS, Playwright.

**Spec:** [2026-12-06-tv-ui-qol-tweaks-design.md](file:///home/arjones/dev/streamlink-web/docs/superpowers/specs/2026-12-06-tv-ui-qol-tweaks-design.md)

## Global Constraints

- Target browsers include modern desktop/mobile browsers **and** LG webOS 5.6 (Chromium 68); all stylesheets must continue passing `frontend/src/test/chrome68Css.test.ts` (no `:focus-visible`, `aspect-ratio`, `backdrop-filter`, `color-mix()`, `:where()`, `:has()`, logical inset/padding/margin, dynamic `vh`, unprefixed flex `gap`, or visible `outline` focus rings).
- No offline badge on TV Home favorite cards — offline status on TV Home appears only in the spotlight banner when that offline stream is selected.
- Offline banner copy is concise: `"Stream is offline"`.
- Keep `Reconnect now` button's immediate-hide behavior on click (do not disable in-flight).
- All user-visible spacing and layout changes must be visually verified in the internal browser after rebuilding (`npm run build`).

## Review Focus

1. **Legacy `state.json` without `is_offline`:** Loading an existing `state.json` lacking `is_offline` must succeed and default `is_offline` to `False` (pinned in Task 1).
2. **Stale URL race during `open_viewer_stream` offline failure:** If a stream's URL is edited while an older `open_viewer_stream` fails with `StreamOfflineError`, `StreamManager` must not mark the updated stream offline (pinned in Task 1).
3. **TV focus recovery after hero `Refresh` disables itself:** Setting `disabled` on a focused `<button>` blurs it; when probing completes (even on failure without a stream list update), DOM focus must return to the `Refresh` button (pinned in Task 2).
4. **LG webOS firing both `keydown(461)` and native `popstate` on Back:** Closing a modal via a non-Escape hardware Back key must defer synthetic `history.back()` cleanup so if webOS also triggers native `popstate`, the app does not double-navigate past `/` (pinned in Task 5).
5. **Back pressed while modal is saving or deleting (`canClose === false`):** `popstate` while `saving`/`busy` is true must keep the modal open and re-push its sentinel history state rather than closing prematurely or leaving the page (pinned in Task 5).

---

### Task 1: Backend Persisted `is_offline` State

**Files:**
- Modify: `src/streamlink_web/models.py:51-88`
- Modify: `src/streamlink_web/manager.py:76-91,136-153,189-204,243-297,344-397,435-503,527-557`
- Test: `tests/test_manager.py`, `tests/test_api_and_ws.py`

**Interfaces:**
- Produces:
  - `PersistedStream.is_offline: bool = False`
  - `StreamView.is_offline: bool = False`
  - `StreamManager` sets/persists/broadcasts `is_offline=True` on `StreamOfflineError` in `probe_stream` and `open_viewer_stream`, clears `is_offline=False` on successful `probe_stream`, successful `open_viewer_stream`, `QualityNotAvailableError` in `open_viewer_stream`, and URL change in `update_stream`.

- [ ] **Step 1: Write failing backend unit and API/WS tests**

Add tests to `tests/test_manager.py`:
- `test_offline_state_persists_across_restart_and_clears_on_playback_probe_or_url_change`:
  - Create a favorite, probe while URL is in `client.offline_urls` -> raises `StreamOfflineError`, `manager.get_stream(id).is_offline is True`, `state.json` persists `"is_offline": true`, WS broadcasts `stream_updated` with `is_offline: True`.
  - Restart a fresh `StreamManager` against the same `StateStore` -> loaded stream still has `is_offline is True`.
  - Remove URL from `offline_urls`, call `open_viewer_stream` -> stream opens, `is_offline` becomes `False`, persisted to `state.json`, broadcast via WS; close viewer.
  - Re-mark offline via `open_viewer_stream` failing with `StreamOfflineError` -> `is_offline is True` persisted + broadcast.
  - Trigger `QualityNotAvailableError` on `open_viewer_stream` -> `is_offline` clears to `False` even when `metadata` is refreshed.
  - Re-mark offline, then `update_stream` with a new URL -> `is_offline` resets to `False`.
- `test_legacy_state_without_is_offline_loads_as_false`: write a v1 `state.json` omitting `is_offline`, run `manager.startup()`, assert `is_offline is False`.
- `test_stale_open_offline_error_does_not_mark_updated_url_offline`: use `FakeClient.open_entered` / `open_gate` to hold `open_viewer_stream` on URL A, update stream to URL B, then release URL A with `StreamOfflineError`; assert `get_stream(id).is_offline is False`.

Add integration test to `tests/test_api_and_ws.py`:
- `test_offline_state_rest_and_ws_lifecycle`: create favorite via `POST /api/streams` (`is_offline is False`), connect WS, `POST /api/streams/{id}/probe` returning 503 -> WS receives `stream_updated` with `is_offline: True` and `GET /api/streams` reports `is_offline: True`; clear error on fake client, `GET /streams/{id}/stream.ts` returns 200 -> WS receives `stream_updated` with `is_offline: False`.

- [ ] **Step 2: Run backend tests to verify they fail**

Run: `uv run pytest tests/test_manager.py tests/test_api_and_ws.py -k "offline"`
Expected: FAIL (`AttributeError` / `AssertionError` because `is_offline` does not exist yet).

- [ ] **Step 3: Implement `is_offline` persistence and transitions in `models.py` and `manager.py`**

- In `src/streamlink_web/models.py`: add `is_offline: bool = False` to `PersistedStream` and `StreamView`.
- In `src/streamlink_web/manager.py`:
  - Add `is_offline: bool = False` to `_StreamEntry`; copy from `persisted.is_offline` in `startup()`; include in `_build_view()` and `_persist()`.
  - Import `StreamOfflineError` from `streamlink_web.streamlink_client`.
  - Add helper `async def _mark_offline(self, stream_id: str, entry: _StreamEntry, expected_url: str, *, log_persist_error: bool = False) -> None` that (inside or under `entry.lock`) checks `not self._shutting_down`, `self._entries.get(stream_id) is entry`, `entry.url == expected_url`, sets `entry.is_offline = True` (rolling back on `_persist()` failure), persists when `entry.is_favorite`, and broadcasts via `_broadcast_entry(entry)`.
  - In `probe_stream`: wrap `await self._client.probe(entry.url)` in `try ... except StreamOfflineError:` to set `entry.is_offline = True`, persist (if favorite), broadcast, and re-raise.
  - In `open_viewer_stream`: catch `StreamOfflineError` from `_open_stream_with_cancel`, call `_mark_offline(stream_id, entry, url, log_persist_error=True)`, and re-raise.
  - In `_apply_and_persist_metadata`: also save `prev_is_offline = entry.is_offline`, clear `entry.is_offline = False`, and restore `prev_is_offline` on `_persist()` rollback.
  - In `_refresh_metadata_on_quality_error`: if `metadata is not None`, `_apply_and_persist_metadata` clears `is_offline`; if `metadata is None` and `entry.is_offline`, clear `entry.is_offline = False`, persist if favorite, and broadcast.
  - In `update_stream`: save `prev_is_offline = entry.is_offline`, reset `entry.is_offline = False` when `url_changed`, and restore on `_persist()` rollback.

- [ ] **Step 4: Run full backend test suite**

Run: `uv run pytest`
Expected: PASS (all existing + new backend tests pass, 0 failures).

- [ ] **Step 5: Commit Task 1**

```bash
git add src/streamlink_web/models.py src/streamlink_web/manager.py tests/test_manager.py tests/test_api_and_ws.py
git commit -m "feat(backend): persist and broadcast stream offline state"
```

---

### Task 2: Frontend `is_offline` Type + TV Home Hero Refresh Busy State & Spotlight Offline Banner

**Files:**
- Modify: `frontend/src/api/types.ts:13-24`
- Modify: `frontend/src/components/streamHelpers.ts`
- Modify: `frontend/src/components/TvHome.tsx:140,314-320,584-597,830-842,954-959`
- Modify: `frontend/src/test/App.test.tsx`, `frontend/src/test/FavoriteModal.test.tsx`, `frontend/src/test/StandardDashboard.test.tsx`, `frontend/src/test/TvHome.test.tsx`, `frontend/src/test/VideoPlayer.test.tsx`, `frontend/src/test/client.test.ts`, `frontend/src/test/useStreamsSocket.test.tsx`

**Interfaces:**
- Consumes: `StreamView.is_offline: boolean` from Task 1 REST/WS payloads.
- Produces:
  - `StreamView.is_offline: boolean` in `frontend/src/api/types.ts`
  - `isOfflineApiError(error: unknown): boolean` and `getProbeErrorMessage(error: unknown, fallback?: string): string` in `frontend/src/components/streamHelpers.ts` (returns `"Stream is offline"` for HTTP 410/503 non-shutdown errors, otherwise `getErrorMessage(error, fallback)`).

- [ ] **Step 1: Write failing TV Home tests in `frontend/src/test/TvHome.test.tsx`**

Add tests:
- `disables hero Refresh while probing and restores focus to Refresh when done`:
  - Navigate to hero `Refresh`, press `Enter` with a deferred `probeStream` promise -> assert `Refresh` button has `disabled` and `aria-busy="true"`.
  - Resolve (or reject) `probeStream` -> assert `Refresh` is re-enabled and has DOM focus (`expect(refreshBtn).toHaveFocus()`).
- `shows concise offline banner only when an offline stream is spotlighted and adds no offline badge on TV favorite cards`:
  - Render `[favOffline (is_offline: true), favOnline (is_offline: false)]`.
  - Assert `role="alert"` displays `"Stream is offline"` while `favOffline` is spotlighted, and `favOffline` button in favorites rail does NOT contain `"Offline"`.
  - Press `ArrowRight` to spotlight `favOnline` -> assert `role="alert"` disappears.
  - Press `ArrowLeft` back to `favOffline` -> assert `"Stream is offline"` reappears.
  - Rerender with `favOffline` updated to `is_offline: false` -> assert banner disappears.
- `clears transient non-offline actionError when switching spotlighted stream`:
  - Reject `probeStream` with `new Error("Probe timed out")` on stream 1 -> assert alert shows `"Probe timed out"`.
  - Switch spotlight to stream 2 -> assert alert disappears.

- [ ] **Step 2: Run TV Home tests to verify they fail**

Run: `cd frontend && npx vitest run src/test/TvHome.test.tsx`
Expected: FAIL (new tests fail on missing `disabled`, missing persisted offline banner, and stuck `actionError`).

- [ ] **Step 3: Implement `is_offline` type, helpers, and `TvHome` changes**

- Add `is_offline: boolean;` to `StreamView` in `frontend/src/api/types.ts` and add `is_offline: false` to all existing `StreamView` fixtures across `frontend/src/test/*.test.ts(x)`.
- Add `isOfflineApiError(error: unknown): boolean` and `getProbeErrorMessage(error: unknown, fallback = "Failed to refresh stream metadata"): string` in `frontend/src/components/streamHelpers.ts` (checking `ApiError` or numeric `.status` of `410` or `503` whose message does not mention `"shutting down"`).
- In `frontend/src/components/TvHome.tsx`:
  - Add `disabled={busyAction === "probe"}` on the hero `Refresh` button.
  - Include `busyAction` in the focus-recovery `useEffect` (`[isZoneFocusEnabled, activeZone, activeIndex, streams, busyAction]`) so focus returns to `Refresh` after it re-enables.
  - Clear `actionError` in the `useEffect` watching `[spotlightedStreamId]`.
  - In `runStreamMutation` for `"probe"`, format errors via `getProbeErrorMessage(err, fallbackError)` (and if `isOfflineApiError(err)` when `spotlightedStream?.is_offline` is already updated, displaying `"Stream is offline"` matches the persisted banner cleanly).
  - Compute `const displayedError = actionError ?? (spotlightedStream?.is_offline ? "Stream is offline" : null);` and render the `.tv-home__error` alert from `displayedError` (allowing `onBack` to clear `actionError` as before, while persisted offline remains visible for the spotlighted offline stream).

- [ ] **Step 4: Run frontend unit tests and typecheck**

Run: `cd frontend && npm test && npm run typecheck`
Expected: PASS (all unit tests pass, 0 TS errors).

- [ ] **Step 5: Commit Task 2**

```bash
git add frontend/src/api/types.ts frontend/src/components/streamHelpers.ts frontend/src/components/TvHome.tsx frontend/src/test/
git commit -m "feat(frontend): disable hero Refresh while probing and scope offline banner to spotlight"
```

---

### Task 3: Standard Dashboard Persisted Offline Banner & Card Spacing Polish

**Files:**
- Modify: `frontend/src/components/StreamCard.tsx:86-91`
- Modify: `frontend/src/styles/standard-dashboard.css:19-21,118-135,339-507`
- Modify: `frontend/src/styles/base.css:109-155`
- Test: `frontend/src/test/StandardDashboard.test.tsx`, `frontend/src/test/chrome68Css.test.ts`

**Interfaces:**
- Consumes: `StreamView.is_offline`, `getProbeErrorMessage` from Task 2.

- [ ] **Step 1: Write failing tests in `StandardDashboard.test.tsx` and `chrome68Css.test.ts`**

Add to `frontend/src/test/StandardDashboard.test.tsx`:
- `persists offline alert banner on offline cards and clears it when stream comes back online`:
  - Render `[ { ...favIdle, is_offline: true }, favWatching ]`.
  - Assert `Channel Two` card contains `role="alert"` with `"Stream is offline"` while `Channel One` card has no alert.
  - Rerender with `Channel Two` having `is_offline: false` -> assert alert disappears.

Add to `frontend/src/test/chrome68Css.test.ts`:
- `prevents margin: 0 child rules from clobbering parent > * + * spacing`:
  - Parse `base.css` and `standard-dashboard.css` via `postcss.parse`.
  - Assert `.std-card__title`, `.std-card__subtitle`, `.std-card__meta-line`, `.cinema-status-card__title`, and `.cinema-status-card__text` do NOT declare shorthand `margin: 0` (so parent `> * + *` spacing is preserved).

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd frontend && npx vitest run src/test/StandardDashboard.test.tsx src/test/chrome68Css.test.ts`
Expected: FAIL on missing persisted offline card banner and existing `margin: 0` shorthand overrides.

- [ ] **Step 3: Implement `StreamCard` offline alert and airy Standard Dashboard spacing**

- In `frontend/src/components/StreamCard.tsx`:
  - Format probe failures via `getProbeErrorMessage(err, "Failed to probe stream")`.
  - Compute `const displayedError = error ?? (stream.is_offline ? "Stream is offline" : null);` and render `.cinema-alert.cinema-alert--error` when `displayedError` is truthy.
  - Clear local `error` via `useEffect` when `stream.is_offline` transitions to `false` (so if playback/WS marks the stream online after a local Refresh error, the card clears cleanly).
- In `frontend/src/styles/base.css`:
  - Replace `margin: 0;` on `.cinema-status-card__title` and `.cinema-status-card__text` with `margin-top: 0; margin-right: 0; margin-bottom: 0; margin-left: 0;` ONLY BEFORE `.cinema-status-card > * + *` — or better, use `margin-right: 0; margin-bottom: 0; margin-left: 0;` (leaving `margin-top` to `.cinema-status-card > * + *` and setting `margin-top: 0` only on `:first-child` via `.cinema-status-card > :first-child { margin-top: 0; }`).
- In `frontend/src/styles/standard-dashboard.css`:
  - Fix `.std-card__title`, `.std-card__subtitle`, and `.std-card__meta-line` to set `margin-right: 0; margin-bottom: 0; margin-left: 0;` (no shorthand `margin: 0` clobbering `.std-card__body > * + *`).
  - Open up card and dashboard breathing room across desktop & mobile:
    - `.std-dashboard__inner > * + *`: `margin-top: 28px;`
    - `.std-qp-bar`: `padding: 20px 22px;`, `.std-qp-bar > * + *`: `margin-top: 14px;`
    - `.std-section > * + *`: `margin-top: 16px;`
    - `.std-favorites-grid`: `grid-gap: 24px;`
    - `.std-card`: `padding: 22px;`
    - `.std-card__body`: `padding-top: 6px;`, `.std-card__body > * + *`: `margin-top: 10px;`
    - `.std-card__meta-line`: `margin-top: 6px;` (slightly tighter pairing with subtitle, while badges below get `.std-card__badges { margin-top: 14px; }`)
    - `.std-card__badges > *`: `margin-right: 10px; margin-bottom: 6px;`
    - `.std-card__footer`: `margin-top: 20px; padding-top: 16px; border-top: 1px solid rgba(255, 255, 255, 0.08);`
    - `.std-card__footer > * + *`: `margin-top: 12px;`
    - `.std-card__row > * + *`: `margin-left: 10px;`

- [ ] **Step 4: Run tests**

Run: `cd frontend && npx vitest run src/test/StandardDashboard.test.tsx src/test/chrome68Css.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 3**

```bash
git add frontend/src/components/StreamCard.tsx frontend/src/styles/standard-dashboard.css frontend/src/styles/base.css frontend/src/test/StandardDashboard.test.tsx frontend/src/test/chrome68Css.test.ts
git commit -m "feat(frontend): persist offline card banners and improve Standard dashboard spacing"
```

---

### Task 4: Video Player Channel Switcher Offline Badge, Relative Banner Stack, `Reconnect now` Sizing, and Top Overlay Gap

**Files:**
- Modify: `frontend/src/components/ChannelStrip.tsx:242-252`
- Modify: `frontend/src/components/PlayerOsd.tsx:34-69,199-215`
- Modify: `frontend/src/components/VideoPlayer.tsx:1492-1540,1612-1675`
- Modify: `frontend/src/styles/video-player.css:54-88,128-149,351-360,388-438,535-560,575-625`
- Test: `frontend/src/test/VideoPlayer.test.tsx`, `frontend/src/test/chrome68Css.test.ts`

**Interfaces:**
- Consumes: `StreamView.is_offline` from Task 2.
- Produces:
  - `PlayerOsdProps.banner?: ReactNode` rendered inside `.cinema-bottom-stack` directly above `.cinema-osd-dock`.
  - `.cinema-channel-card__badge--offline` rendering `"● Offline"` for non-current offline channels without disabling selection.

- [ ] **Step 1: Write failing tests in `VideoPlayer.test.tsx` and `chrome68Css.test.ts`**

Add to `frontend/src/test/VideoPlayer.test.tsx`:
- `shows non-blocking Offline badge on offline channels in ChannelStrip and allows switching to them`:
  - Render `VideoPlayer` with `[runningStream, { ...secondStream, is_offline: true }]`, open Channels strip.
  - Assert second channel card displays `"● Offline"`, is NOT disabled, and clicking it invokes `onSwitchStream(secondStream.id)`.
  - Assert if `secondStream` is updated to `is_offline: false`, `"● Offline"` disappears.
- `renders reconnect banner inside .cinema-bottom-stack above player-controls with OSD-sized Reconnect now button`:
  - Trigger `loading_complete` to show reconnect banner, open Channels strip.
  - Assert `.cinema-reconnect-banner` and `[data-testid="player-controls"]` share parent `.cinema-bottom-stack`, with `.cinema-reconnect-banner` preceding `[data-testid="player-controls"]` in DOM order.
  - Assert `Reconnect now` button does NOT have `cinema-btn--sm` and has class `cinema-osd-btn` (matching player OSD controls font size).

Extend `frontend/src/test/chrome68Css.test.ts`:
- Assert `.cinema-reconnect-banner` does NOT use `position: fixed` or `position: absolute` (must sit in normal flow inside `.cinema-bottom-stack`).
- Assert `.cinema-player__stream-name`, `.cinema-terminal-card__title`, and `.cinema-terminal-card__headline` do NOT declare shorthand `margin: 0`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd frontend && npx vitest run src/test/VideoPlayer.test.tsx src/test/chrome68Css.test.ts`
Expected: FAIL on missing `● Offline` badge, fixed banner outside `.cinema-bottom-stack`, `cinema-btn--sm` on `Reconnect now`, and `margin: 0` on `.cinema-player__stream-name`.

- [ ] **Step 3: Implement `ChannelStrip`, `PlayerOsd`, `VideoPlayer`, and `video-player.css` updates**

- In `frontend/src/components/ChannelStrip.tsx`:
  - In `.cinema-channel-card__top`: if `isCurrent` show `● Playing`; else if `channel.is_offline` show `<span className="cinema-channel-card__badge cinema-channel-card__badge--offline">● Offline</span>`; else if `!channel.is_favorite` show `Quick Play`. Never disable the button.
- In `frontend/src/components/PlayerOsd.tsx`:
  - Add optional `banner?: ReactNode` to `PlayerOsdProps`.
  - Wrap `{banner}` and `<div data-testid="player-controls" className="cinema-osd-dock ...">` inside `<div className="cinema-bottom-stack">`.
- In `frontend/src/components/VideoPlayer.tsx`:
  - Build `reconnectBanner` JSX (when `terminalError === null && hasReconnectBanner`) and pass `banner={reconnectBanner}` to `<PlayerOsd ... />` instead of rendering it as a standalone fixed sibling.
  - Change the `Reconnect now` button to `className={`cinema-osd-btn cinema-reconnect-banner__action cinema-focusable${bannerFocused ? " is-focused" : ""}`}` with `<RotateCw size={18} aria-hidden="true" />` so its font size, height, padding, and TV scaling match all other video player control buttons (keeping existing `onClick` immediate reconnect/hide behavior untouched!).
- In `frontend/src/styles/video-player.css`:
  - Add `.cinema-bottom-stack` (`position: fixed; bottom: 36px; left: 48px; right: 48px; z-index: 25; display: flex; flex-direction: column; pointer-events: none;`; mobile `@media (max-width: 639px)`: `bottom: 16px; left: 16px; right: 16px;`).
  - Make `.cinema-osd-dock` normal flow (`position: static` / remove `position: fixed; bottom/left/right/z-index`, keeping opacity/transform transitions).
  - Make `.cinema-reconnect-banner` normal flow (`margin-bottom: 12px; pointer-events: auto;` — remove `position: fixed; bottom: 148px; left/right/z-index` and mobile `bottom: 120px` override).
  - Add `.cinema-reconnect-banner__action { margin-top: 0; margin-bottom: 0; margin-right: 0; flex-shrink: 0; }` so it aligns cleanly inside the banner without trailing margin.
  - Add `.cinema-channel-card__badge--offline { color: #fca5a5; }`.
  - Fix `.cinema-player__stream-name` to use `margin-top: 0; margin-right: 0; margin-bottom: 0;` (leaving `margin-left: 10px` from `.cinema-player__scrim-head > * + *` intact!).
  - Fix `.cinema-terminal-card__title` and `.cinema-terminal-card__headline` to use `margin-right: 0; margin-bottom: 0; margin-left: 0;` (preserving `.cinema-terminal-card__head > * + * { margin-top: 8px }`).

- [ ] **Step 4: Run tests**

Run: `cd frontend && npx vitest run src/test/VideoPlayer.test.tsx src/test/chrome68Css.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit Task 4**

```bash
git add frontend/src/components/ChannelStrip.tsx frontend/src/components/PlayerOsd.tsx frontend/src/components/VideoPlayer.tsx frontend/src/styles/video-player.css frontend/src/test/VideoPlayer.test.tsx frontend/src/test/chrome68Css.test.ts
git commit -m "feat(frontend): add channel switcher offline badge, stack player banner above OSD, and fix overlay spacing"
```

---

### Task 5: Modal Metadata Spacing & TV Remote Back History Dismissal for Modals

**Files:**
- Create: `frontend/src/navigation/useModalBackHistory.ts`
- Modify: `frontend/src/components/FavoriteModal.tsx:126-160,279-375`
- Modify: `frontend/src/components/ConfirmDialog.tsx:44-85,99-165`
- Modify: `frontend/src/styles/primitives.css:327-378`
- Create: `frontend/src/test/useModalBackHistory.test.tsx`
- Test: `frontend/src/test/FavoriteModal.test.tsx`, `frontend/src/test/primitives.test.tsx`, `frontend/src/test/chrome68Css.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function useModalBackHistory(options: {
    opened: boolean;
    canClose: boolean;
    onClose: () => void;
  }): {
    notifyHardwareBackKeyClose: () => void;
  };
  ```
- Consumed by: `FavoriteModal` (`canClose: !saving`), `ConfirmDialog` (`canClose: !busy`).

- [ ] **Step 1: Write failing tests**

Create `frontend/src/test/useModalBackHistory.test.tsx`:
- `pushes a tagged history entry when opened and closes modal on popstate without leaving the URL`:
  - Assert `window.history.pushState` is called with `__cinemaModal` token at current URL when `opened` transitions `false -> true`.
  - Dispatch `window.dispatchEvent(new PopStateEvent("popstate"))` -> assert `onClose` is called once and `window.history.back` is NOT called again.
- `re-pushes modal history entry and refuses to close on popstate when canClose is false`:
  - Render with `opened: true, canClose: false`, dispatch `popstate` -> assert `onClose` is NOT called and `window.history.pushState` re-pushes the modal state.
- `pops synthetic history entry once when closed programmatically via Cancel/Escape`:
  - Open modal (`opened: true`), then rerender `opened: false` -> assert `window.history.back` is called once.
- `defers cleanup after hardware Back key so webOS native popstate does not double-navigate`:
  - Open modal, call `notifyHardwareBackKeyClose()`, rerender `opened: false`, simulate browser popping state (clearing `__cinemaModal` from `history.state`) before the microtask/timer runs -> advance timers -> assert `window.history.back` is NOT called.

Add modal Back `popstate` tests to `frontend/src/test/FavoriteModal.test.tsx` and `frontend/src/test/primitives.test.tsx` (for `ConfirmDialog`), and add a CSS check in `frontend/src/test/chrome68Css.test.ts` verifying `.cinema-meta-strip > .cinema-meta-title` declares `margin-top` and `flex-basis: 100%`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd frontend && npx vitest run src/test/useModalBackHistory.test.tsx src/test/FavoriteModal.test.tsx src/test/primitives.test.tsx src/test/chrome68Css.test.ts`
Expected: FAIL (`useModalBackHistory` does not exist yet; modal CSS lacks `.cinema-meta-strip > .cinema-meta-title`).

- [ ] **Step 3: Implement `useModalBackHistory`, wire into modals, and update modal metadata spacing**

- Create `frontend/src/navigation/useModalBackHistory.ts`:
  - Maintain a module-level monotonic counter for unique modal tokens (`cinema-modal-${n}`).
  - On `opened` becoming `true`: preserve any plain-object `window.history.state` fields and call `window.history.pushState({ ...prevState, __cinemaModal: token }, "", window.location.href)` (wrapped in `try/catch` for restricted environments).
  - Attach `window.addEventListener("popstate", ...)` while `opened`:
    - If `!canCloseRef.current`: re-push `{ ...prevState, __cinemaModal: token }` and return without calling `onClose`.
    - Else: mark `pushedRef.current = false`, clear any deferred cleanup timer, and call `onCloseRef.current()`.
  - When `opened` becomes `false` (or on unmount) while `pushedRef.current === true`:
    - Clear `pushedRef.current = false`.
    - Helper `popIfStillTop(token)` checks `window.history.state?.__cinemaModal === token` before calling `window.history.back()`.
    - If `closedByHardwareBackRef.current` is `true` (set via `notifyHardwareBackKeyClose()`), reset the flag and schedule `window.setTimeout(() => popIfStillTop(token), 0)` (so if LG webOS natively fires `history.back()` / `popstate` right after `keydown`, `history.state.__cinemaModal` is already gone and no double-back occurs). Otherwise call `popIfStillTop(token)` immediately.
- Wire `useModalBackHistory` into `FavoriteModal.tsx` (`opened`, `canClose: !saving`, `onClose`) and `ConfirmDialog.tsx` (`opened`, `canClose: !busy`, `onClose: onCancel`). Inside their `keydown` `action === "back"` handler, if the key is a non-Escape remote Back key (`event.key !== "Escape" && event.key !== "Esc" && event.keyCode !== 27`), call `notifyHardwareBackKeyClose()` before calling `closeCallback()`.
- In `frontend/src/styles/primitives.css`: add:
  ```css
  .cinema-meta-strip > .cinema-meta-title {
    flex-basis: 100%;
    margin-top: 8px;
  }
  ```

- [ ] **Step 4: Run full frontend test suite + lint + format + typecheck**

Run: `cd frontend && npm test && npm run typecheck && npm run lint && npm run format:check`
Expected: PASS (0 failures, 0 warnings, 0 errors).

- [ ] **Step 5: Commit Task 5**

```bash
git add frontend/src/navigation/useModalBackHistory.ts frontend/src/components/FavoriteModal.tsx frontend/src/components/ConfirmDialog.tsx frontend/src/styles/primitives.css frontend/src/test/useModalBackHistory.test.tsx frontend/src/test/FavoriteModal.test.tsx frontend/src/test/primitives.test.tsx frontend/src/test/chrome68Css.test.ts
git commit -m "feat(frontend): close modals on TV remote Back popstate and space modal metadata title"
```

---

### Task 6: Production Build, Full Verification, and Visual Eyeball Pass

**Files:**
- Build output: `src/streamlink_web/static/` (gitignored, built via `npm run build`)

- [ ] **Step 1: Rebuild frontend and run all automated test suites**

Run:
- `cd frontend && npm run build && npm test && npm run typecheck && npm run lint && npm run format:check`
- `uv run pytest`
- `cd frontend && npm run test:e2e`
Expected: ALL pass with 0 failures.

- [ ] **Step 2: Eyeball all updated screens in the internal browser**

Start `tests/e2e_server.py` against a temporary copy of `data/` (including one offline favorite stream) and inspect via the internal browser:
1. **TV Mode (`1280x720`):**
   - Hero spotlight offline banner shows `"Stream is offline"` ONLY when the offline favorite is selected, disappears when selecting an online favorite, and NO offline badge appears on TV favorite cards.
   - Add/Edit Favorite modal shows clean spacing between the tag pills row and the title; triggering browser Back (`history.back()` / `popstate`) closes the modal while staying on `/`.
   - Video Player top overlay shows clear spacing between platform badge and stream name.
   - Video Player channel switcher shows `● Offline` on the offline channel and allows switching to it.
   - Video Player reconnect banner sits cleanly above expanded channel switcher controls with zero overlap and OSD-matched `Reconnect now` button sizing.
2. **Standard Mode (`1280x800` desktop and `390x844` mobile):**
   - Cards look balanced and airy across both viewports with clear spacing between platform badge, title, subtitle, metadata line, badges, offline banner, and footer controls.
   - Offline favorite card displays the persisted `"Stream is offline"` alert banner.

- [ ] **Step 3: Clean up temporary preview server/data and verify clean git status**

Run: `git status`
Expected: clean working tree with all tasks committed.
