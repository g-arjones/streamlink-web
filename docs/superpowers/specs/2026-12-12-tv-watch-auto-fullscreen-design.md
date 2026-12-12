# TV Mode Auto-Fullscreen on Channel Open — Design Document

**Date:** 2026-12-12  
**Size:** Small change  
**Status:** Approved

## 1. Intent & Why

With app-level fullscreen already targeting `document.documentElement` (PR #6), fullscreen persists across `VideoPlayer` ↔ `TvHome` navigation and channel switches once entered. However, users in TV Mode still have to open a channel and then manually press the OSD Fullscreen button or `F` on their first stream.

Opening a channel from `TvHome` — clicking **Watch Now**, clicking a Favorite or Quick Play card, or pressing OK/Enter on any of them — happens synchronously inside a user gesture. Entering fullscreen automatically on that action gives TV Mode users immediate fullscreen playback (and subsequent dashboard persistence) with zero extra clicks.

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Export an enter-only `enterAppFullscreen(): Promise<void>` helper from `frontend/src/mode/useFullscreen.ts` (and reuse it inside `useFullscreen`'s `toggleFullscreen`) that requests fullscreen on `document.documentElement` only when `document.fullscreenElement` is null/falsy.
- Trigger `void enterAppFullscreen()` synchronously in `App.tsx` whenever a channel is opened from `TvHome` via a dedicated `handleTvWatch` callback passed to `<TvHome onWatch={handleTvWatch} />`.
- Cover every `TvHome` watch entry point automatically: **Watch Now**, Favorite cards, and Quick Play cards, via mouse click or D-pad OK/Enter.
- Keep already-active fullscreen untouched when opening another channel from `TvHome` (enter-only, never toggles fullscreen off).
- Keep `StandardDashboard` watch flows (`<StandardDashboard onWatch={handleWatch} />`) completely unchanged (windowed unless the user toggles Fullscreen inside `VideoPlayer`).

### Non-Goals
- Entering fullscreen when opening channels from `StandardDashboard` (Watch buttons or Quick Play bar).
- Tracking a session opt-out after manual fullscreen exit (opening a channel from `TvHome` always attempts to enter fullscreen if not already fullscreen).
- Adding vendor-prefixed `webkit*` fullscreen fallbacks (keep standard Fullscreen API as-is).
- Adding a Fullscreen toggle button or `F` shortcut to `TvHome`.
- Auto-entering fullscreen on page load or when toggling TV Mode.

### Anti-Goals
- Subscribing `App.tsx` to `fullscreenchange` (calling `useFullscreen()` in `App.tsx` would add unnecessary re-renders for state `App` never renders).
- Calling `enterAppFullscreen()` asynchronously (e.g. inside `useEffect`), which loses browser transient user activation.
- Blocking navigation to `/watch/:id` or throwing unhandled rejections when `requestFullscreen()` is missing, unavailable, or rejected.

## 3. Constraints

- Preserve Chrome 68 compatibility per `frontend/vite.config.ts` (`target: 'chrome68'`).
- Guard DOM access (`typeof document !== "undefined"`), optional-chain `document.documentElement?.requestFullscreen?.()`, and swallow rejected promises or synchronous throws cleanly.
- Call `enterAppFullscreen()` synchronously inside the user-gesture callback before React state updates/unmounts.

## 4. Approaches Considered

### Approach 1 (Selected): Shared `enterAppFullscreen()` helper in `useFullscreen.ts`, called from `handleTvWatch` in `App.tsx`
- Export `enterAppFullscreen()` from `frontend/src/mode/useFullscreen.ts` (reused by `useFullscreen()`'s `toggleFullscreen`).
- Add `handleTvWatch` in `App.tsx` that calls `void enterAppFullscreen()` and delegates to `handleWatch(streamId)`, passed only to `<TvHome onWatch={handleTvWatch} />`.
- **Why selected:** Single source of truth for fullscreen DOM calls, zero changes to `TvHome.tsx` (~1,340 lines), zero unnecessary `fullscreenchange` re-renders in `App.tsx`, and automatically covers all 6 `TvHome` watch triggers (Watch Now, Favorite cards, Quick Play cards × click/keyboard) through one callback.

### Approach 2 (Rejected): Wrap `onWatch` with `enterAppFullscreen()` inside `TvHome.tsx`
- Would leave `App.tsx` untouched and allow direct testing in `TvHome.test.tsx`, but embeds browser Fullscreen API side effects inside the dashboard view component rather than alongside SPA navigation in `App.tsx`.

## 5. Decided vs. Left to the Builder

### Decided
- Option A: TV Mode only (`TvHome`), enter-only (no toggle-off when already fullscreen), no session opt-out.
- Approach 1: `enterAppFullscreen()` in `frontend/src/mode/useFullscreen.ts` + `handleTvWatch` in `frontend/src/App.tsx`.

### Left to the Builder
- Whether to also extract a private `exitAppFullscreen` helper internally in `useFullscreen.ts`.
- Exact unit and integration test layout: `useFullscreen.test.ts` tests for `enterAppFullscreen()` (inactive, already active no-op, missing/rejected/throwing API), plus `App.test.tsx` tests covering `TvHome` Watch Now click, Favorite card click/OK, Quick Play card click, already-fullscreen no-op, and verifying `StandardDashboard` Watch does NOT call `requestFullscreen`.
- Running full frontend test suite, typecheck, lint, format check, and Chrome 68 production build.
