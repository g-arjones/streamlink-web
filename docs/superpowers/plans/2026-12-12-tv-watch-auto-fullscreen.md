# TV Mode Auto-Fullscreen on Channel Open Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Automatically enter app-level fullscreen on `document.documentElement` whenever the user opens a channel from the TV Mode dashboard (`TvHome`), via "Watch Now" or any Favorite/Quick Play card (click or remote OK/Enter), while keeping Standard Mode windowed.

**Architecture:** Export an enter-only `enterAppFullscreen(): Promise<void>` helper from `frontend/src/mode/useFullscreen.ts` (reused by `useFullscreen()`'s `toggleFullscreen`) that safely calls `document.documentElement?.requestFullscreen?.()` only when `!document.fullscreenElement`. In `frontend/src/App.tsx`, add a dedicated `handleTvWatch` callback that calls `void enterAppFullscreen()` synchronously before `handleWatch(streamId)` and pass it only to `<TvHome onWatch={handleTvWatch} />`, leaving `<StandardDashboard onWatch={handleWatch} />` and `TvHome.tsx` untouched.

**Tech Stack:** React 19, TypeScript 5.8, Vite 6 (`target: 'chrome68'`), Vitest + Testing Library (jsdom), oxlint, oxfmt.

**Spec:** `docs/superpowers/specs/2026-12-12-tv-watch-auto-fullscreen-design.md`

## Global Constraints

- Preserve Chrome 68 compatibility per `frontend/vite.config.ts` (`target: 'chrome68'`).
- Standard Fullscreen API only (`document.fullscreenElement`, `document.documentElement.requestFullscreen`, `document.exitFullscreen`) — no vendor-prefixed `webkit*` fallbacks.
- Guard DOM access (`typeof document !== "undefined"`), optional-chain Fullscreen API methods, and swallow rejected promises or thrown errors without blocking navigation or causing unhandled rejections.
- Enter-only semantics on TV watch: never exit fullscreen if `document.fullscreenElement` is already truthy, and do not track a session opt-out after manual exit.
- Call `enterAppFullscreen()` synchronously inside the user-gesture callback before React state updates/unmounts (not in `useEffect`).
- TV Mode (`TvHome`) only: `StandardDashboard` watch actions must never auto-enter fullscreen; do not subscribe `App.tsx` to `fullscreenchange`; do not modify `TvHome.tsx`.

## Review Focus

- Opening a channel from `TvHome` while `document.fullscreenElement` is already set must be a no-op (no second `requestFullscreen()` call and no `exitFullscreen()` call) — pinned in Task 1 & Task 2.
- Opening a channel from `TvHome` via remote OK/Enter (`keydown`) on a card or Watch Now must invoke `enterAppFullscreen()` synchronously and navigate cleanly — pinned in Task 2.
- A rejected or synchronously throwing `requestFullscreen()` call during TV watch must still navigate to `/watch/:id` and render `VideoPlayer` cleanly with zero unhandled rejections — pinned in Task 1 & Task 2.
- Opening a channel from `StandardDashboard` (Favorite `Watch` button or Quick Play strip `Watch` button) must never call `document.documentElement.requestFullscreen` — pinned in Task 2.
- Returning to `TvHome` after manually exiting fullscreen in `VideoPlayer` and opening another channel must call `requestFullscreen()` again — pinned in Task 2.

---

### Task 1: Export `enterAppFullscreen` from `useFullscreen.ts` with unit tests

**Files:**
- Modify: `frontend/src/mode/useFullscreen.ts`
- Test: `frontend/src/test/useFullscreen.test.ts`

**Interfaces:**
- Consumes: Browser standard Fullscreen API (`document.fullscreenElement`, `document.documentElement.requestFullscreen`, `document.exitFullscreen`).
- Produces:
  - `export async function enterAppFullscreen(): Promise<void>;`
  - Existing `export interface UseFullscreenResult` and `export function useFullscreen(): UseFullscreenResult;` (unchanged signatures; `toggleFullscreen` reuses `enterAppFullscreen()`).

- [ ] **Step 1: Write failing unit tests for `enterAppFullscreen` in `frontend/src/test/useFullscreen.test.ts`**

Add a `describe("enterAppFullscreen", ...)` block (or tests inside `useFullscreen.test.ts` reusing the existing property-descriptor save/restore helpers) importing `enterAppFullscreen` alongside `useFullscreen`:

```ts
describe("enterAppFullscreen", () => {
  // Reuse the same document/documentElement descriptor save & restore in beforeEach / afterEach.

  it("requests fullscreen on document.documentElement when not already fullscreen", async () => {
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    const exitFullscreen = vi.fn().mockResolvedValue(undefined);
    setFullscreenApis(requestFullscreen, exitFullscreen);
    setFullscreenState(null, true);

    await expect(enterAppFullscreen()).resolves.toBeUndefined();
    expect(requestFullscreen).toHaveBeenCalledTimes(1);
    expect(exitFullscreen).not.toHaveBeenCalled();
  });

  it("is a no-op when document.fullscreenElement is already set", async () => {
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    const exitFullscreen = vi.fn().mockResolvedValue(undefined);
    setFullscreenApis(requestFullscreen, exitFullscreen);
    setFullscreenState(document.documentElement, true);

    await expect(enterAppFullscreen()).resolves.toBeUndefined();
    expect(requestFullscreen).not.toHaveBeenCalled();
    expect(exitFullscreen).not.toHaveBeenCalled();
  });

  it("safely no-ops when requestFullscreen is missing, rejects, or throws synchronously", async () => {
    setFullscreenApis(undefined, undefined);
    setFullscreenState(null, false);
    await expect(enterAppFullscreen()).resolves.toBeUndefined();

    setFullscreenApis(vi.fn().mockRejectedValue(new Error("blocked")), undefined);
    setFullscreenState(null, true);
    await expect(enterAppFullscreen()).resolves.toBeUndefined();

    setFullscreenApis(
      vi.fn(() => {
        throw new Error("sync failure");
      }),
      undefined,
    );
    await expect(enterAppFullscreen()).resolves.toBeUndefined();
  });
});
```

- [ ] **Step 2: Run the unit test to verify it fails**

Run (from `frontend/`): `npm test -- src/test/useFullscreen.test.ts`
Expected: FAIL because `enterAppFullscreen` is not exported from `../mode/useFullscreen`.

- [ ] **Step 3: Implement `enterAppFullscreen()` in `frontend/src/mode/useFullscreen.ts`**

Export `export async function enterAppFullscreen(): Promise<void>`:
- If `typeof document === "undefined"` or `document.fullscreenElement` is truthy, return immediately.
- Otherwise call `await document.documentElement?.requestFullscreen?.()` inside `try { ... } catch { /* Fullscreen may be unavailable or blocked without user gesture. */ }`.
- Update `useFullscreen`'s `toggleFullscreen` to call `await enterAppFullscreen()` in the `else` branch (keeping `await document.exitFullscreen?.()` in `try/catch` when `document.fullscreenElement` is truthy).

- [ ] **Step 4: Run the unit test to verify it passes**

Run (from `frontend/`): `npm test -- src/test/useFullscreen.test.ts`
Expected: PASS (all 7 tests in `src/test/useFullscreen.test.ts`).

- [ ] **Step 5: Commit Task 1**

```bash
git add docs/superpowers/specs/2026-12-12-tv-watch-auto-fullscreen-design.md docs/superpowers/plans/2026-12-12-tv-watch-auto-fullscreen.md frontend/src/mode/useFullscreen.ts frontend/src/test/useFullscreen.test.ts
git commit -m "feat(frontend): export enterAppFullscreen helper from useFullscreen"
```

---

### Task 2: Auto-enter fullscreen on TV Mode channel open in `App.tsx` and verify integration

**Files:**
- Modify: `frontend/src/App.tsx:10-13,107-116,217-237`
- Test: `frontend/src/test/App.test.tsx:474-592`

**Interfaces:**
- Consumes: `enterAppFullscreen(): Promise<void>` from `frontend/src/mode/useFullscreen.ts`.
- Produces: Unchanged component props for `App`, `TvHome`, `StandardDashboard`, and `VideoPlayer`.

- [ ] **Step 1: Update and add failing integration tests in `frontend/src/test/App.test.tsx`**

Extract a small local test helper `mockDocumentFullscreen()` inside `App.test.tsx` that installs stateful `document.fullscreenElement`, `document.fullscreenEnabled = true`, `document.documentElement.requestFullscreen`, and `document.exitFullscreen`, returning `{ requestFullscreen, exitFullscreen, restore }` (always called in `finally`).

1. Update `"preserves app-level fullscreen across channel switches and VideoPlayer <-> TvHome navigation"`:
   - Clicking **Watch Now** on `TvHome` now immediately triggers `requestFullscreen` (called 1 time), sets `document.fullscreenElement === document.documentElement`, and renders `VideoPlayer` with `"Exit Fullscreen"` right away (no extra click on `"Fullscreen"` needed).
   - Channel switch (`PageDown`) keeps `document.fullscreenElement === document.documentElement`, `exitFullscreen` not called, `requestFullscreen` still called 1 time.
   - Navigating back to `TvHome` (`Home`) keeps `document.fullscreenElement === document.documentElement`, `exitFullscreen` not called.
   - Re-opening a channel via **Watch Now** while already fullscreen keeps `document.fullscreenElement === document.documentElement` and does NOT call `requestFullscreen` again (`toHaveBeenCalledTimes(1)`) or `exitFullscreen`.
   - Clicking `"Exit Fullscreen"` calls `exitFullscreen` once and clears `document.fullscreenElement`; returning to `TvHome` and opening a channel again calls `requestFullscreen` a 2nd time (`toHaveBeenCalledTimes(2)`).

2. Add test `"enters fullscreen on TvHome favorite card click, quick-play card click, and remote OK/Enter even if fullscreen rejects"`:
   - Render `<App />` in TV mode (`WEBOS_UA`) with `[runningStream, secondStream, quickPlayArrivalStream]`.
   - Click Favorite card `"Channel Two"` (`screen.getByRole("button", { name: /channel two/i })`): asserts `requestFullscreen` called 1 time, `window.location.pathname === "/watch/s2"`, and `"Exit Fullscreen"` is rendered.
   - Exit fullscreen via `"Exit Fullscreen"`, click `"Home"`, then click Quick Play card `"Quick Play Live"`: asserts `requestFullscreen` called 2 times and `window.location.pathname === "/watch/qp1"`.
   - Exit fullscreen, click `"Home"`, and press `Enter` (`fireEvent.keyDown(window, { key: "Enter", code: "Enter", keyCode: 13 })`) on the focused card in `TvHome`: asserts `requestFullscreen` called 3 times and navigates to `/watch/qp1` (initial focus is `quick-play-rail` index 0).
   - Exit fullscreen, click `"Home"`, set `requestFullscreen.mockRejectedValueOnce(new Error("blocked"))`, click `"Watch Now"`: asserts `requestFullscreen` called 4 times, navigation to `/watch/...` succeeds, and `VideoPlayer` renders (`player-controls`) without error.

3. Add test `"does not auto-enter fullscreen when opening channels from StandardDashboard"`:
   - Render `<App />` in Standard mode (`DESKTOP_UA`) with `[runningStream, quickPlayArrivalStream]` and `mockDocumentFullscreen()`.
   - Click `"Watch"` on the Favorite card (`StreamCard`) -> navigates to `/watch/s1`, asserts `requestFullscreen` was NOT called and `document.fullscreenElement` is `null`.
   - Click `"Home"`, then click `"Watch"` on the Active Quick Play item (`StandardDashboard`) -> navigates to `/watch/qp1`, asserts `requestFullscreen` was NOT called and `document.fullscreenElement` is `null`.

- [ ] **Step 2: Run `App.test.tsx` to verify the new/updated tests fail**

Run (from `frontend/`): `npm test -- src/test/App.test.tsx`
Expected: FAIL — `handleTvWatch` does not exist yet, so clicking Watch Now / cards in `TvHome` does not call `requestFullscreen`.

- [ ] **Step 3: Wire `handleTvWatch` in `frontend/src/App.tsx`**

- Import `enterAppFullscreen` from `"./mode/useFullscreen"`.
- Add `handleTvWatch`:
  ```ts
  const handleTvWatch = useCallback(
    (streamId: string) => {
      void enterAppFullscreen();
      handleWatch(streamId);
    },
    [handleWatch],
  );
  ```
- Pass `onWatch={handleTvWatch}` to `<TvHome ... />` while keeping `<StandardDashboard ... onWatch={handleWatch} />`.

- [ ] **Step 4: Run `App.test.tsx` to verify it passes**

Run (from `frontend/`): `npm test -- src/test/App.test.tsx`
Expected: PASS (all tests in `src/test/App.test.tsx` green).

- [ ] **Step 5: Run full frontend verification suite (tests, typecheck, lint, format, Chrome 68 production build)**

Run (from `frontend/`):
- `npm test` — Expected: all 20 test files pass (170 tests, 0 failures).
- `npm run typecheck` — Expected: exit code 0, zero TypeScript errors.
- `npm run lint` — Expected: exit code 0, zero warnings/errors.
- `npm run format:check` — Expected: exit code 0, all files formatted.
- `npm run build` — Expected: exit code 0, Vite builds production bundle targeting `chrome68` cleanly.

- [ ] **Step 6: Commit Task 2**

```bash
git add frontend/src/App.tsx frontend/src/test/App.test.tsx
git commit -m "feat(frontend): auto-enter fullscreen when opening a channel in TV mode"
```
