# App-Level Fullscreen Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lift fullscreen targeting to `document.documentElement` via a dedicated `useFullscreen` hook used by `VideoPlayer`, so fullscreen persists across dashboard navigation and channel switches.

**Architecture:** Extract fullscreen state, `fullscreenchange` synchronization, and `toggleFullscreen` from `VideoPlayer.tsx` into a focused `useFullscreen` hook in `frontend/src/mode/useFullscreen.ts` targeting `document.documentElement`. Because `document.documentElement` remains mounted across SPA route transitions and keyed `VideoPlayer` remounts, fullscreen stays active automatically and each mounted `VideoPlayer` initializes `isFullscreen` from live `Boolean(document.fullscreenElement)`.

**Tech Stack:** React 19, TypeScript 5.8, Vite 6 (`target: 'chrome68'`), Vitest + Testing Library (jsdom), oxlint, oxfmt.

**Spec:** `docs/superpowers/specs/2026-12-12-app-level-fullscreen-design.md`

## Global Constraints

- Preserve Chrome 68 compatibility per `frontend/vite.config.ts` (`target: 'chrome68'`).
- Standard Fullscreen API only (`document.fullscreenElement`, `document.fullscreenEnabled`, `document.documentElement.requestFullscreen`, `document.exitFullscreen`) — no vendor-prefixed `webkit*` fallbacks.
- Guard DOM access (`typeof document !== "undefined"`), optional-chain Fullscreen API methods, and swallow rejected promises or thrown errors without unhandled rejections.
- Preserve existing `canFullscreen` visibility logic: `fullscreenEnabled || !tvMode`.
- Keep the fullscreen toggle inside `VideoPlayer` only (no changes to `TvHome`, `StandardDashboard`, or `App.tsx`, and no auto-enter fullscreen behavior).
- Keep fullscreen behavior uniform across TV and Standard modes.

## Review Focus

- Mounting `VideoPlayer` while `document.fullscreenElement` is already set (after channel switch or returning from `TvHome`) must initialize `isFullscreen` to `true` immediately so `PlayerOsd` shows `"Exit Fullscreen"` and clicking it exits fullscreen — pinned in Task 1 & Task 2.
- External fullscreen exit (e.g. pressing `Esc` or browser chrome) must update `isFullscreen` via `fullscreenchange`, and unmounting must remove the listener cleanly without leaking listeners across channel switches — pinned in Task 1.
- Rejected or synchronously throwing `requestFullscreen()` / `exitFullscreen()` calls must resolve cleanly without unhandled rejections and leave `isFullscreen` consistent with `document.fullscreenElement` — pinned in Task 1.
- Missing Fullscreen API methods (`requestFullscreen` or `exitFullscreen` undefined on `document.documentElement` / `document`) must no-op safely and report `fullscreenEnabled: false` — pinned in Task 1.
- When `document.fullscreenEnabled` is `false`, `PlayerOsd` must hide the Fullscreen button in TV mode (`tvMode={true}`) while still rendering it in Standard mode (`tvMode={false}`) — pinned in Task 2.

---

### Task 1: Create `useFullscreen` hook and unit tests

**Files:**
- Create: `frontend/src/mode/useFullscreen.ts`
- Test: `frontend/src/test/useFullscreen.test.ts`

**Interfaces:**
- Consumes: Browser standard Fullscreen API (`document.fullscreenElement`, `document.fullscreenEnabled`, `document.documentElement.requestFullscreen`, `document.exitFullscreen`, `fullscreenchange` event).
- Produces:
  - `export interface UseFullscreenResult { isFullscreen: boolean; fullscreenEnabled: boolean; toggleFullscreen: () => Promise<void>; }`
  - `export function useFullscreen(): UseFullscreenResult;`

- [ ] **Step 1: Write the failing unit tests in `frontend/src/test/useFullscreen.test.ts`**

Write tests using `renderHook`, `act`, and Vitest, saving/restoring property descriptors on `document` and `document.documentElement` in `beforeEach`/`afterEach` so no globals leak across tests:

```ts
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFullscreen } from "../mode/useFullscreen";

describe("useFullscreen", () => {
  // Save & restore original property descriptors for document.fullscreenElement,
  // document.fullscreenEnabled, document.exitFullscreen, and
  // document.documentElement.requestFullscreen in beforeEach / afterEach.

  it("initializes isFullscreen from document.fullscreenElement on mount and reflects fullscreenEnabled", () => {
    setFullscreenState(null, false);
    const { result: inactive, unmount } = renderHook(() => useFullscreen());
    expect(inactive.current.isFullscreen).toBe(false);
    expect(inactive.current.fullscreenEnabled).toBe(false);
    unmount();

    setFullscreenState(document.documentElement, true);
    const { result: active } = renderHook(() => useFullscreen());
    expect(active.current.isFullscreen).toBe(true);
    expect(active.current.fullscreenEnabled).toBe(true);
  });

  it("requests fullscreen on document.documentElement when inactive and calls document.exitFullscreen when active", async () => {
    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    const exitFullscreen = vi.fn().mockResolvedValue(undefined);
    setFullscreenApis(requestFullscreen, exitFullscreen);
    setFullscreenState(null, true);

    const { result } = renderHook(() => useFullscreen());
    await act(async () => {
      await result.current.toggleFullscreen();
    });
    expect(requestFullscreen).toHaveBeenCalledTimes(1);
    expect(exitFullscreen).not.toHaveBeenCalled();

    setFullscreenState(document.documentElement, true);
    act(() => {
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    expect(result.current.isFullscreen).toBe(true);

    await act(async () => {
      await result.current.toggleFullscreen();
    });
    expect(exitFullscreen).toHaveBeenCalledTimes(1);

    setFullscreenState(null, true);
    act(() => {
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    expect(result.current.isFullscreen).toBe(false);
  });

  it("removes the fullscreenchange listener on unmount", () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    const { unmount } = renderHook(() => useFullscreen());
    const handler = addSpy.mock.calls.find(([ev]) => ev === "fullscreenchange")?.[1];
    expect(handler).toBeTypeOf("function");

    unmount();
    expect(removeSpy).toHaveBeenCalledWith("fullscreenchange", handler);
  });

  it("swallows rejected or throwing Fullscreen API calls and safely no-ops when methods are missing", async () => {
    setFullscreenApis(undefined, undefined);
    setFullscreenState(null, false);
    const { result, unmount } = renderHook(() => useFullscreen());
    await expect(result.current.toggleFullscreen()).resolves.toBeUndefined();
    expect(result.current.isFullscreen).toBe(false);
    unmount();

    setFullscreenApis(
      vi.fn().mockRejectedValue(new Error("blocked")),
      vi.fn(() => {
        throw new Error("exit failed");
      }),
    );
    setFullscreenState(null, true);
    const { result: r2, unmount: unmount2 } = renderHook(() => useFullscreen());
    await expect(r2.current.toggleFullscreen()).resolves.toBeUndefined();
    expect(r2.current.isFullscreen).toBe(false);
    unmount2();

    setFullscreenState(document.documentElement, true);
    const { result: r3 } = renderHook(() => useFullscreen());
    await expect(r3.current.toggleFullscreen()).resolves.toBeUndefined();
    expect(r3.current.isFullscreen).toBe(true);
  });
});
```

- [ ] **Step 2: Run the unit test to verify it fails**

Run (from `frontend/`): `npm test -- src/test/useFullscreen.test.ts`
Expected: FAIL because `../mode/useFullscreen` does not exist yet.

- [ ] **Step 3: Implement `useFullscreen` in `frontend/src/mode/useFullscreen.ts`**

Export `UseFullscreenResult` and `useFullscreen(): UseFullscreenResult`:
- Read live fullscreen status with `typeof document !== "undefined" && Boolean(document.fullscreenElement)` for initial `useState` value.
- Compute `fullscreenEnabled = typeof document !== "undefined" && Boolean(document.fullscreenEnabled)`.
- In `useEffect`, sync `setIsFullscreen(readIsFullscreen())` and subscribe/unsubscribe `document`'s `"fullscreenchange"` listener.
- Implement memoized `toggleFullscreen = useCallback(async () => { ... }, [])` that guards `typeof document === "undefined"`, calls `await document.exitFullscreen?.()` when `document.fullscreenElement` is truthy, otherwise calls `await document.documentElement?.requestFullscreen?.()`, wrapped in `try { ... } catch { ... }`.

- [ ] **Step 4: Run the unit test to verify it passes**

Run (from `frontend/`): `npm test -- src/test/useFullscreen.test.ts`
Expected: PASS (all 4 tests in `src/test/useFullscreen.test.ts`).

- [ ] **Step 5: Commit Task 1**

```bash
git add docs/superpowers/specs/2026-12-12-app-level-fullscreen-design.md docs/superpowers/plans/2026-12-12-app-level-fullscreen.md frontend/src/mode/useFullscreen.ts frontend/src/test/useFullscreen.test.ts
git commit -m "feat(frontend): add app-level useFullscreen hook targeting documentElement"
```

---

### Task 2: Wire `VideoPlayer` to `useFullscreen` and verify SPA fullscreen persistence

**Files:**
- Modify: `frontend/src/components/VideoPlayer.tsx:16-18,170-176,207-213,368-394`
- Test: `frontend/src/test/VideoPlayer.test.tsx:669-702` (update existing test + add initial-fullscreen & TV gating tests)
- Test: `frontend/src/test/App.test.tsx` (add TV mode SPA fullscreen persistence test)

**Interfaces:**
- Consumes: `useFullscreen(): UseFullscreenResult` from `frontend/src/mode/useFullscreen.ts`.
- Produces: Unchanged `VideoPlayer` props and `PlayerOsd` fullscreen props (`isFullscreen`, `canFullscreen`, `onToggleFullscreen`).

- [ ] **Step 1: Update `VideoPlayer.test.tsx` and add failing tests in `VideoPlayer.test.tsx` and `App.test.tsx`**

1. In `frontend/src/test/VideoPlayer.test.tsx`:
   - In `"handles TV remote media keys (413, 415, 19, MediaPlayPause), F fullscreen, and Space play/pause"` (lines 669–702): attach the `requestFullscreen` mock onto `document.documentElement` instead of `wrapper` (and restore the original descriptor in `try/finally`), keeping `expect(requestFullscreen).toHaveBeenCalledTimes(1)` on `F`.
   - Add test `"initializes Exit Fullscreen state when mounted already fullscreen and preserves TV mode fullscreenEnabled gating"`:
     - Set `document.fullscreenElement = document.documentElement`, `document.fullscreenEnabled = true`, mock `document.exitFullscreen`, render `<VideoPlayer stream={runningStream} streams={[runningStream]} tvMode={true} onBack={vi.fn()} />`, assert `screen.getByRole("button", { name: /^exit fullscreen$/i })` is visible, click it, assert `document.exitFullscreen` was called once.
     - Set `document.fullscreenEnabled = false` and `document.fullscreenElement = null`: assert `tvMode={true}` hides the Fullscreen button (`queryByRole("button", { name: /fullscreen/i })` is null), while `tvMode={false}` still renders `button` matching `/^fullscreen$/i`.
     - Restore all modified `document` descriptors in `finally`.

2. In `frontend/src/test/App.test.tsx`:
   - Add test `"preserves app-level fullscreen across channel switches and VideoPlayer <-> TvHome navigation"`:
     - Simulate stateful `document.fullscreenElement`, `document.fullscreenEnabled = true`, `document.documentElement.requestFullscreen` (sets `fullscreenElement = document.documentElement` and dispatches `new Event("fullscreenchange")`), and `document.exitFullscreen` (sets `fullscreenElement = null` and dispatches `new Event("fullscreenchange")`), restoring descriptors in `finally`.
     - Render `<App />` in TV mode (`WEBOS_UA`) with `[runningStream, secondStream]`, open `runningStream` (`Watch Now`), press `f` (or click `Fullscreen`): assert `requestFullscreen` called once, `document.fullscreenElement === document.documentElement`, and button reads `"Exit Fullscreen"`.
     - Switch channel to `secondStream` (e.g. `PageDown` / channel down, remounting `VideoPlayer` with `key="s2"`): assert `exitFullscreen` was NOT called, `document.fullscreenElement === document.documentElement`, and remounted `VideoPlayer` immediately renders `"Exit Fullscreen"`.
     - Navigate back to `TvHome` (click `Home` button): assert `TvHome` renders, `exitFullscreen` was NOT called, and `document.fullscreenElement === document.documentElement`.
     - Re-open a stream (`Watch Now`): assert `VideoPlayer` immediately renders `"Exit Fullscreen"`; click `"Exit Fullscreen"` and assert `exitFullscreen` called once and `document.fullscreenElement === null`.

- [ ] **Step 2: Run the targeted tests to verify they fail**

Run (from `frontend/`): `npm test -- src/test/VideoPlayer.test.tsx src/test/App.test.tsx`
Expected: FAIL — `VideoPlayer` still calls `containerRef.current.requestFullscreen()` and initializes `isFullscreen` to `false`.

- [ ] **Step 3: Wire `useFullscreen` into `frontend/src/components/VideoPlayer.tsx`**

- Import `useFullscreen` from `"../mode/useFullscreen"`.
- Replace `const [isFullscreen, setIsFullscreen] = useState(false);`, the `document.fullscreenEnabled` check on `canFullscreen`, `toggleFullscreen`, and the `fullscreenchange` `useEffect` with:
  - `const { isFullscreen, fullscreenEnabled, toggleFullscreen } = useFullscreen();`
  - `const canFullscreen = fullscreenEnabled || !tvMode;`

- [ ] **Step 4: Run targeted tests to verify they pass**

Run (from `frontend/`): `npm test -- src/test/VideoPlayer.test.tsx src/test/App.test.tsx`
Expected: PASS (all tests in both files green).

- [ ] **Step 5: Run full frontend verification suite (tests, typecheck, lint, format, Chrome 68 production build)**

Run (from `frontend/`):
- `npm test` — Expected: all test suites pass (including `chrome68Css.test.ts` and `postcssWebosCompat.test.ts`).
- `npm run typecheck` — Expected: exit code 0, zero TypeScript errors.
- `npm run lint` — Expected: exit code 0, zero warnings/errors.
- `npm run format:check` — Expected: exit code 0, all files formatted.
- `npm run build` — Expected: exit code 0, Vite builds production bundle targeting `chrome68` cleanly.

- [ ] **Step 6: Commit Task 2**

```bash
git add frontend/src/components/VideoPlayer.tsx frontend/src/test/VideoPlayer.test.tsx frontend/src/test/App.test.tsx
git commit -m "feat(frontend): use app-level fullscreen in VideoPlayer across navigation"
```
