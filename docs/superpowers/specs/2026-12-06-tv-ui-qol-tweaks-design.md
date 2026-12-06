# TV & Standard UI Quality-of-Life Improvements — Design Document

**Date:** 2026-12-06  
**Size:** Small change  
**Status:** Approved

## 1. Intent & Why

After completing the TV-first Cinema Spotlight frontend and fixing Chrome 68 (webOS 5.6) layout/focus regressions, several everyday polish gaps surfaced across both TV and desktop/mobile views:

- Triggering **Refresh** on the TV Home hero gives no disabled visual feedback while the probe is in flight.
- Offline status is ephemeral and leaks across channels on TV Home (a global `actionError` banner stays visible even after moving to another favorite) and disappears across restarts, while the video player's channel switcher gives no hint which channels were last seen offline.
- In the video player, the reconnect/error banner uses a hardcoded `bottom: 148px` offset so it collides with controls whenever the Quick-Switch Channel Strip expands, and its **Reconnect now** button uses the small (`13px`) button size instead of matching the OSD controls.
- Several layouts feel cramped — including a CSS cascade bug where child `margin: 0` declarations override same-specificity `> * + *` spacing rules on the video player top overlay and Standard Dashboard cards.
- On LG webOS TV browsers, pressing the remote's **Back** button triggers a browser `history.back()` (`popstate`) even when `keydown` calls `preventDefault()`, causing open modals (`FavoriteModal`, `ConfirmDialog`) to navigate the browser back instead of closing the modal.

## 2. Goals & Non-Goals

### Goals
1. **Hero Refresh busy state:** Disable/gray out the TV Home hero `Refresh` button while probing (`disabled={busyAction === "probe"}`) and restore TV D-pad focus back onto the button when the probe finishes.
2. **Persisted offline state:** Persist `is_offline: bool = False` per favorite in `state.json` and expose it on `StreamView` (REST + WebSocket). Set `is_offline = True` on `StreamOfflineError` during `probe_stream` or `open_viewer_stream`; clear `is_offline = False` when playback opens, a probe succeeds, `QualityNotAvailableError` proves the stream is live, or the stream's URL is edited.
3. **Scoped offline banners on dashboards:**
   - **TV Home:** Show a concise `"Stream is offline"` error banner only when the currently spotlighted stream has `is_offline === true` (no offline badge on TV Home favorite cards). Clear transient non-offline `actionError` whenever the spotlighted stream changes.
   - **Standard Dashboard (`StreamCard`):** Show the existing card-level red alert banner with `"Stream is offline"` whenever `stream.is_offline` is `true` (persisted across reloads/restarts), alongside transient non-offline action errors.
4. **Channel switcher offline indicator:** Show a non-blocking `● Offline` badge (danger tint, matching `● Playing`) on offline channels in `ChannelStrip` when not currently playing, still allowing the user to switch to the channel. When a previously offline channel starts playing, backend `stream_updated` clears `is_offline` immediately.
5. **Relative reconnect/error banner positioning:** Place `.cinema-reconnect-banner` and `.cinema-osd-dock` inside a shared fixed bottom flex column (`.cinema-bottom-stack`) so the banner sits cleanly above the player controls (including when the quality picker or channel strip is expanded) and stays visible even if the OSD is hidden.
6. **Matching `Reconnect now` button sizing:** Match `.cinema-osd-btn` typography and icon sizing (`var(--text-action)`, bold, 18px icon) on the banner's `Reconnect now` button while keeping its existing click-to-reconnect/hide behavior unchanged.
7. **Modal metadata spacing:** Add clear vertical spacing (`margin-top: 8px`, full row wrap) between the tag pills row and `.cinema-meta-title` inside `.cinema-meta-strip` in Add/Edit Favorite modals.
8. **Player top overlay spacing:** Fix the `margin: 0` specificity override on `.cinema-player__stream-name` so the horizontal gap between the platform badge and stream name renders properly (~10px).
9. **Standard Dashboard card breathing room:** Fix the `margin: 0` specificity overrides that wiped out `.std-card__body > * + *` (and the same bug on `.cinema-status-card` / `.cinema-terminal-card__head`), and increase Standard Dashboard card padding, vertical rhythm, control spacing, and grid gap so desktop and mobile cards feel airy and scannable.
10. **TV remote Back closes open modals:** Push a synthetic History API entry (`history.pushState`) when `FavoriteModal` or `ConfirmDialog` opens and close the modal on `popstate` (keeping the user on the current URL instead of navigating back), while cleanly popping the synthetic entry when the modal closes via Cancel/Save/Escape/backdrop without causing double-back navigation.

### Non-Goals
- Background polling of offline streams (offline state updates strictly on user-initiated probe or playback attempts).
- Disabling `Reconnect now` during in-flight reconnect attempts (keeping existing immediate-hide behavior on click).
- Adding an offline badge to TV Home favorite rail cards.

## 3. Approaches Considered

### Offline State Persistence
- **Selected — Add `is_offline: bool = False` to `PersistedStream`, `_StreamEntry`, and `StreamView`:** Backward-compatible default (`False`) for existing `state.json` files, atomic persistence via existing `StateStore`, and automatic live sync across TV and desktop/mobile via existing WebSocket `snapshot` / `stream_updated` events.
- **Rejected — Frontend `localStorage`:** Would not sync between phone/desktop and TV, and would reset across devices or browsers.
- **Rejected — Separate status JSON file:** Adds dual-file locking and partial-failure complexity for a single boolean.

### Video Player Banner Positioning
- **Selected — Shared fixed bottom flex stack (`.cinema-bottom-stack`):** Pure Chrome 68-safe CSS (`display: flex; flex-direction: column; position: fixed; bottom: 36px; left: 48px; right: 48px;`). The banner renders above `.cinema-osd-dock` in normal flex flow, automatically shifting up whenever the quality picker or channel strip opens without JS measurements.
- **Rejected — JS `ResizeObserver` / height measurement:** Over-engineered, unavailable in Chrome 68 without polyfills, and prone to frame lag.

### Spacing & Cascade Fixes
- **Selected — Remove competing `margin: 0` resets / scope explicit directional margins:** Preserve `.parent > * + *` spacing (or replace shorthand `margin: 0` with `margin-bottom: 0` / explicit `margin-top` / `margin-left`) and tune `.std-card` padding (`22px`), vertical rhythm (`10–12px` body spacing, `20px` footer separation, `12px` row spacing, `10px` control gap), and `.std-favorites-grid` (`grid-gap: 24px`).

### TV Remote Back Button on Modals
- **Selected — Shared `useModalBackHistory` hook (`pushState` + `popstate`):** Because LG webOS TV's web browser maps the hardware Back button directly to `history.back()` (bypassing `keydown` `preventDefault()`), pushing a tagged state (`{ __cinemaModal: token }`) at the current URL when a modal opens ensures Back pops that entry and fires `popstate` to close the modal without leaving the page. If the modal is busy (`saving`/`busy`), `popstate` re-pushes the entry so the modal stays open; if closed via UI/Escape, cleanup pops the synthetic entry only while `history.state?.__cinemaModal === token` (deferring cleanup on hardware Back keys so webOS firing both `keydown` 461 and native `popstate` never double-navigates).
- **Rejected — `keydown` `preventDefault()` only:** Already present in `FavoriteModal` and `ConfirmDialog`, and demonstrably ignored by LG webOS's browser Back navigation.

## 4. Constraints & Verification
- Maintain full **Chrome 68 (webOS 5.6)** CSS & JS compatibility (all existing `chrome68Css.test.ts` and `postcssWebosCompat.test.ts` rules remain enforced).
- Add unit tests covering backend offline persistence/clearing (`test_manager.py`, `test_api_and_ws.py`), TV Home Refresh disabled + focus restoration + spotlight-only offline banner (`TvHome.test.tsx`), Standard Dashboard persisted offline banner (`StandardDashboard.test.tsx`), ChannelStrip `● Offline` badge + switchability, VideoPlayer banner placement & button sizing (`VideoPlayer.test.tsx`), and modal History API Back-button closing (`useModalBackHistory.test.tsx`, `FavoriteModal.test.tsx`, `primitives.test.tsx`).
- Visually verify all updated TV Mode and Standard Mode (desktop + mobile) screens in the internal browser after rebuilding.
