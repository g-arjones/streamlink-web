# App-Level Fullscreen — Design Document

**Date:** 2026-12-12  
**Size:** Small change  
**Status:** Approved

## 1. Intent & Why

Today, `VideoPlayer` manages fullscreen internally and calls `requestFullscreen()` on its own inner container (`containerRef.current`). Because `App.tsx` unmounts `VideoPlayer` when navigating back to `TvHome` or `StandardDashboard` and remounts `VideoPlayer` on channel switches (`key={watchedStream.id}`), the browser exits fullscreen on every navigation or channel change.

Targeting `document.documentElement` instead keeps fullscreen active across the entire SPA lifecycle — dashboard, video player, and channel switches — once the user enters fullscreen once from the video player.

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Target `document.documentElement` for entering fullscreen (`requestFullscreen`) and `document.exitFullscreen` for exiting, via a dedicated `useFullscreen` hook used by `VideoPlayer`.
- Initialize `isFullscreen` from live `Boolean(document.fullscreenElement)` on mount so a newly mounted or remounted `VideoPlayer` immediately displays accurate `Fullscreen` / `Exit Fullscreen` state in `PlayerOsd`.
- Keep `isFullscreen` synchronized with `document`'s `fullscreenchange` event (e.g. when exited via `Esc` or browser chrome).
- Keep the existing `PlayerOsd` Fullscreen button, `F` keyboard shortcut, and `canFullscreen` visibility logic unchanged.

### Non-Goals
- Adding a Fullscreen button or `F` shortcut to `TvHome` or `StandardDashboard` (fullscreen toggle remains inside `VideoPlayer` only).
- Auto-entering fullscreen on page load, first user gesture, or TV Mode toggle.
- Adding vendor-prefixed `webkit*` fullscreen fallbacks (keep the standard Fullscreen API as-is).
- Exiting fullscreen automatically when leaving TV Mode or returning to `StandardDashboard` (behavior stays uniform across TV and Standard modes).

### Anti-Goals
- Adding mandatory fullscreen props to `VideoPlayer` that complicate standalone rendering/tests.
- Letting missing or rejected Fullscreen API calls throw unhandled errors.

## 3. Constraints

- Preserve Chrome 68 compatibility per `frontend/vite.config.ts` (`target: 'chrome68'`).
- Guard DOM access (`typeof document !== "undefined"`), optional-chain Fullscreen API methods, and swallow rejected promises (e.g. unavailable or gesture-blocked fullscreen).
- Preserve existing `canFullscreen` gating (`(typeof document !== "undefined" && Boolean(document.fullscreenEnabled)) || !tvMode`).

## 4. Approaches Considered

### Approach 1 (Selected): Dedicated `useFullscreen` hook targeting `document.documentElement`, used directly by `VideoPlayer`
- Extract fullscreen state, `fullscreenchange` subscription, and `toggleFullscreen` from `VideoPlayer.tsx` into a small `useFullscreen` hook targeting `document.documentElement`, initialized from `Boolean(document.fullscreenElement)`.
- **Why selected:** Minimal diff with no changes to `App.tsx` or `VideoPlayer` props, avoids dual prop/fallback state paths for standalone tests, keeps `VideoPlayer.tsx` leaner, and makes lifting the hook into `App.tsx` trivial if `TvHome` ever needs fullscreen state later.

### Approach 2 (Rejected): Own `useFullscreen` in `App.tsx` and pass fullscreen props into `VideoPlayer`
- `App.tsx` would hold a single app-lifetime `fullscreenchange` listener and thread `isFullscreen` / `onToggleFullscreen` props into `VideoPlayer` (with optional defaults for standalone tests).
- **Why rejected:** Adds prop plumbing and fallback complexity for state that only `VideoPlayer` reads today.

## 5. Decided vs. Left to the Builder

### Decided
- Fullscreen toggle stays in `VideoPlayer` only (OSD button + `F` shortcut).
- Approach 1: `useFullscreen` hook targeting `document.documentElement`, consumed directly by `VideoPlayer`.
- Standard Fullscreen API only; uniform persistence across TV and Standard modes.

### Left to the Builder
- File placement for `useFullscreen` (e.g. `frontend/src/mode/useFullscreen.ts` alongside `useTvMode.ts`).
- Test layout: hook unit tests, updating `VideoPlayer.test.tsx` to assert `document.documentElement.requestFullscreen` and initial-fullscreen sync on mount, and adding an `App.test.tsx` test verifying fullscreen survives `VideoPlayer` → `TvHome` → `VideoPlayer` and channel switching.
- Running frontend unit tests, typecheck/lint, and rebuilding `src/streamlink_web/static` if the repo tracks built frontend assets.
