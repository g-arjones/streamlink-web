# TV-First Frontend (Cinema Spotlight) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Mantine desktop-admin frontend with a TV-first, 10-foot **Cinema Spotlight** frontend supporting full remote-control D-pad and media-key navigation, a cohesive Standard (desktop/mobile) management mode with a persisted TV Mode toggle, a custom Cinema Video Player OSD with an in-stream Quick-Switch Channel Strip, and full Chrome 68 (LG webOS 5) compatibility.

**Architecture:** Remove `@mantine/*` in favor of modular Chrome 68-native CSS stylesheets, a platform visual-identity resolver (`platformTheme.ts`), a User-Agent + `localStorage` mode hook (`useTvMode.ts`), and a deterministic zone-based D-pad focus engine (`remoteKeys.ts`, `useZoneFocus.ts`). Build shared Cinema primitives (`ModeToggle`, `PillSelector`, `ConfirmDialog`, `Toast`, `FavoriteModal`), `TvHome` (Option B vertical stack: `top-bar` ↕ `quick-play-rail` ↕ `hero-actions` ↕ `favorites-rail`), `StandardDashboard`, and the custom Cinema `VideoPlayer` (`PlayerOsd` + `ChannelStrip`) while preserving `src/api/*`, `playerRecovery.ts`, `streamHelpers.ts`, and `postcssWebosCompat.ts` intact.

**Tech Stack:** React 19, TypeScript 5.8, Vite 6 (`target: "chrome68"`, `cssTarget: "chrome68"`), PostCSS (`postcssWebosCompat`), `lucide-react`, `mpegts.js`, Vitest + `jsdom` + `@testing-library/react`, Playwright E2E, `oxlint`, `oxfmt`.

**Spec:** [docs/superpowers/specs/2026-12-05-tv-first-frontend-design.md](file:///home/arjones/dev/streamlink-web/docs/superpowers/specs/2026-12-05-tv-first-frontend-design.md)

## Global Constraints

- **Frontend-only:** Zero changes to Python backend files (`src/streamlink_web/*`, `tests/*`). Existing backend tests (`uv run pytest -v`, `uv run ruff check src tests`) must remain passing.
- **Chrome 68 / LG webOS 5 compatibility:** Keep `build.target: "chrome68"`, `build.cssTarget: "chrome68"`, and `postcssWebosCompat()` in `frontend/vite.config.ts`. All authored CSS must avoid flexbox `gap`, `:focus-visible`, `aspect-ratio`, `backdrop-filter`, `color-mix()`, `:where()`, `:has()`, and logical box properties (`padding-inline`, `inset`, etc.). Use CSS Grid `grid-gap` or explicit margins, physical box properties, `rgba(...)`, and `.is-focused` / `:focus` focus rings. No external webfont CDN links.
- **10-foot UI guidelines:** TV Mode uses overscan safe margins (`>= 48px` horizontal / `>= 36px` vertical at 1080p, `>= 32px` at `1536×856`), legible couch typography (`40–52px` hero title, `18–22px` labels/actions, `15–18px` metadata), and thick (`>= 3px`) luminous focus rings with compositor-only transitions (`transform`, `opacity`).
- **WebOS top-bar clearance:** Interactive player controls must never be anchored to `top: 0`; `data-testid="player-controls"` stays bottom-docked (`bottom: 36px`, `left/right: 48px` in TV Mode) with `y > 200` on `1536×856` and `1920×1080` viewports.
- **Playback resilience preserved verbatim:** Keep `mpegts.js` tuning (`enableWorker: false`, `enableStashBuffer: true`, `stashInitialSize: 384 * 1024`, `liveBufferLatencyChasing: false`, `autoCleanupSourceBuffer: true`, `30s`/`15s`), `playerRecovery.ts` (`MAX_RECONNECT_ATTEMPTS = 5`, `410`/`422`/`400`/`404` terminal errors, native single-probe, stall watchdog `20s`/`10s`, MSE forward gap jump, `window` `"online"` retry), muted autoplay unmute prompt, and `upsertStream` Quick Play WS race fix.
- **Remote key support:** Normalize `ArrowUp/Down/Left/Right`, `Enter`/`Select`, `Escape`/`GoBack`/`BrowserBack`/`XF86Back`/`keyCode 461`, `MediaPlay`/`415`, `MediaPause`/`19`, `MediaPlayPause`, `MediaStop`/`413`, `ChannelUp`/`427`/`PageUp`, `ChannelDown`/`428`/`PageDown`.
- **Verification commands:** `npm --prefix frontend run typecheck`, `npm --prefix frontend run lint`, `npm --prefix frontend run format:check`, `npm --prefix frontend test`, `npm --prefix frontend run build`, `npm --prefix frontend run test:e2e`.

## Review Focus

1. **Both Quick Play and Favorites present on TV Home (Option B vertical stack):** `ArrowUp` from a Favorite must enter that Favorite's Hero Actions without spotlighting Quick Play, and `ArrowDown` from Quick Play must enter that Quick Play's Hero Actions without skipping to Favorites -> pinned in Task 4 (`TvHome.test.tsx`: `navigates top-bar, quick-play-rail, hero-actions, and favorites-rail without crossing rails`).
2. **WebSocket deletes the spotlighted stream while browsing TV Home or confirming Delete / picking Quality:** focus must clamp cleanly to an adjacent valid item (or `+ Add Favorite`), dismiss stale sub-overlays/confirmations for the deleted stream, and never strand focus -> pinned in Task 4 (`TvHome.test.tsx`: `clamps focus and closes overlays cleanly when the spotlighted stream is deleted over WebSocket`).
3. **Typing inside `FavoriteModal` inputs in TV Mode:** arrow left/right and character keys (`Space`, `h`, `f`) inside `<input>` must never be intercepted by remote navigation, while `ArrowUp`/`ArrowDown` move between form rows and `Escape`/`461` closes the modal -> pinned in Task 3 (`FavoriteModal.test.tsx`: `does not hijack text editing keys inside inputs while preserving Escape/461 close and row navigation`).
4. **Channel switching with 1 stream or during active recovery / terminal error:** `CH+`/`CH-` and `ArrowDown` with 1 stream must be safe no-ops; switching streams with `>1` streams must cancel pending reconnect timers, update `/watch/:id` with `history.replaceState` so Back returns to Home, and start the new stream at its saved default quality -> pinned in Task 6 (`VideoPlayer.test.tsx`: `handles single-stream channel actions safely and switches channels cleanly with pending recovery cleared`) and Task 7 (`App.test.tsx`: `switches channels inside VideoPlayer via replaceState so Back returns to home`).
5. **Storage-restricted browsers & Chrome 68 CSS regressions:** `useTvMode` must fall back cleanly to User-Agent detection when `localStorage` throws, and an automated CSS scan must reject forbidden Chrome 68 constructs across all stylesheets -> pinned in Task 1 (`useTvMode.test.ts`: `falls back gracefully when localStorage throws`) and Task 7 (`chrome68Css.test.ts`: `forbids Chrome 68 incompatible CSS features across all stylesheets`).

---

## File Structure

| Path | Action | Responsibility |
| --- | --- | --- |
| `frontend/src/theme/platformTheme.ts` | Create | Map plugin / URL host to display label, primary accent, ambient glow tint, and watermark glyph |
| `frontend/src/mode/useTvMode.ts` | Create | Detect Smart TV user-agents, persist manual TV/Standard mode toggle in `localStorage` |
| `frontend/src/styles/tokens.css` | Create | Obsidian Cinema color palette, spacing, radii, typography scales (`[data-ui-mode="tv"]` vs `"standard"`) |
| `frontend/src/styles/base.css` | Create | Chrome 68-safe CSS reset, base layout, focus ring utility classes |
| `frontend/src/navigation/remoteKeys.ts` | Create | Normalize keyboard & LG webOS remote keyCodes (`461`, `413`, `415`, `19`, `427`, `428`) + text-input guard |
| `frontend/src/navigation/useZoneFocus.ts` | Create | Deterministic zone-based focus engine with per-zone memory, dynamic clamping, DOM sync, modal trap |
| `frontend/src/styles/primitives.css` | Create | Styles for `ModeToggle`, `PillSelector`, `ConfirmDialog`, `Toast`, `FavoriteModal`, dark inputs/buttons |
| `frontend/src/components/ModeToggle.tsx` | Create | Accessible TV Mode switch usable via D-pad `OK`, keyboard, and mouse/touch |
| `frontend/src/components/PillSelector.tsx` | Create | Inline horizontal pill selector with D-pad Left/Right + OK + click support |
| `frontend/src/components/ConfirmDialog.tsx` | Create | Centered Cinema confirmation dialog defaulting focus to Cancel, Back cancels |
| `frontend/src/components/Toast.tsx` | Create | Lightweight non-blocking toast stack (Quick Play handoff arrival, transient feedback) |
| `frontend/src/components/FavoriteModal.tsx` | Modify | Rewrite Mantine-free dark Cinema modal supporting both TV Mode D-pad/pills and Standard Mode forms |
| `frontend/src/styles/tv-home.css` | Create | Cinema Spotlight TV Home styling (ambient radial glow, watermark, Option B layout, 10-foot rails) |
| `frontend/src/components/TvHome.tsx` | Create | TV Mode Home screen (`top-bar`, `quick-play-rail`, Hero Stage + `hero-actions` + quality pills, `favorites-rail` + Add tile) |
| `frontend/src/styles/standard-dashboard.css` | Create | Cinema dark desktop/mobile layout styles (responsive CSS Grid with `grid-gap`) |
| `frontend/src/components/QuickPlayBar.tsx` | Modify | Rewrite Mantine-free Cinema Quick Play URL bar (Inspect + Quick Play + native `<select>`) |
| `frontend/src/components/StreamCard.tsx` | Modify | Rewrite Mantine-free Cinema favorite card with platform top stripe, quality `<select>`, Watch/Refresh/Edit/Delete |
| `frontend/src/components/StandardDashboard.tsx` | Create | Standard (desktop/mobile) dashboard with LAN URLs, TV Mode toggle, Quick Play bar/strip, Favorites grid |
| `frontend/src/styles/video-player.css` | Create | Cinema Player OSD scrims, bottom control dock, inline quality pills, Quick-Switch Channel Strip, overlays |
| `frontend/src/components/PlayerOsd.tsx` | Create | Top info scrim + bottom D-pad-navigable Cinema control bar + expandable Quality pill row |
| `frontend/src/components/ChannelStrip.tsx` | Create | Slide-up horizontal Quick-Switch Channel Strip over live video |
| `frontend/src/components/VideoPlayer.tsx` | Modify | Rewrite Mantine-free Cinema Video Player keeping `playerRecovery.ts` / `mpegts.js` engine intact + OSD/Channel Strip/remote keys |
| `frontend/src/App.tsx` | Modify | Wire `useTvMode`, `TvHome`, `StandardDashboard`, `VideoPlayer` (`streams` + `onSwitchStream` via `replaceState`), `Toast`, Cinema loading/not-found |
| `frontend/src/main.tsx` | Modify | Remove `MantineProvider`, `@mantine/notifications`, `flexGapFallback`; import `tokens.css` & `base.css` |
| `frontend/index.html` | Modify | Update base background color to `#05070c` |
| `frontend/package.json` | Modify | Remove `@mantine/core`, `@mantine/hooks`, `@mantine/notifications` |
| `frontend/src/components/Dashboard.tsx` | Delete | Replaced by `StandardDashboard.tsx` and `TvHome.tsx` |
| `frontend/src/compat/flexGapFallback.ts` | Delete | Mantine-only flex-gap runtime detector |
| `frontend/src/compat/flex-gap-fallback.css` | Delete | Mantine-only flex-gap CSS overrides |
| `frontend/src/test/*.test.{ts,tsx}` | Create / Modify / Delete | Unit & component test suites for all new modules + updated `App`, `VideoPlayer`, `StandardDashboard`, `chrome68Css` |
| `frontend/e2e/app.spec.ts` | Modify | Desktop Standard Mode + LG webOS Chrome 68 UA TV Mode E2E suite |
| `README.md` | Modify | Document TV Mode, remote shortcuts, and Chrome 68 support |

---

### Task 1: Platform Visual Identity, TV Mode Hook & Chrome 68 Base Styles

**Files:**
- Create: `frontend/src/theme/platformTheme.ts`
- Create: `frontend/src/mode/useTvMode.ts`
- Create: `frontend/src/styles/tokens.css`
- Create: `frontend/src/styles/base.css`
- Test: `frontend/src/test/platformTheme.test.ts`
- Test: `frontend/src/test/useTvMode.test.ts`

**Interfaces:**
- Consumes: `StreamView` from `frontend/src/api/types.ts`
- Produces:
  - `export interface PlatformTheme { key: string; label: string; accent: string; accentContrast: string; glowTint: string; cardTint: string; watermark: string; }`
  - `export function resolvePlatformTheme(stream: Pick<StreamView, "name" | "url" | "last_metadata">): PlatformTheme`
  - `export const TV_MODE_STORAGE_KEY = "streamlink-web:ui-mode"`
  - `export function detectTvUserAgent(userAgent: string): boolean`
  - `export function useTvMode(): { tvMode: boolean; setTvMode: (next: boolean) => void; toggleTvMode: () => void }`

- [ ] **Step 1: Write failing tests in `frontend/src/test/platformTheme.test.ts` and `frontend/src/test/useTvMode.test.ts`**

Create `frontend/src/test/platformTheme.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { resolvePlatformTheme } from "../theme/platformTheme";

describe("resolvePlatformTheme", () => {
  it("maps known Streamlink plugins to exact brand colors and watermarks", () => {
    expect(
      resolvePlatformTheme({
        name: "Gaules",
        url: "https://example.com",
        last_metadata: { plugin: "kick", id: null, author: null, title: null, category: null, available_qualities: [], probed_at: "" },
      }),
    ).toMatchObject({ key: "kick", label: "KICK", accent: "#53fc18", watermark: "K" });

    expect(
      resolvePlatformTheme({
        name: "Gaules",
        url: "https://example.com",
        last_metadata: { plugin: "Twitch", id: null, author: null, title: null, category: null, available_qualities: [], probed_at: "" },
      }),
    ).toMatchObject({ key: "twitch", label: "TWITCH", accent: "#9146ff", watermark: "T" });

    expect(
      resolvePlatformTheme({
        name: "Gaules",
        url: "https://example.com",
        last_metadata: { plugin: "youtube", id: null, author: null, title: null, category: null, available_qualities: [], probed_at: "" },
      }),
    ).toMatchObject({ key: "youtube", label: "YOUTUBE", accent: "#ff3b30", watermark: "▶" });

    expect(
      resolvePlatformTheme({
        name: "WSL",
        url: "https://example.com",
        last_metadata: { plugin: "worldsurfleague", id: null, author: null, title: null, category: null, available_qualities: [], probed_at: "" },
      }),
    ).toMatchObject({ key: "worldsurfleague", label: "WSL", accent: "#0ea5e9", watermark: "W" });
  });

  it("infers platform from URL hostname when last_metadata is null", () => {
    expect(resolvePlatformTheme({ name: "Test", url: "https://www.kick.com/gaules", last_metadata: null })).toMatchObject({ key: "kick", accent: "#53fc18" });
    expect(resolvePlatformTheme({ name: "Test", url: "https://youtu.be/abc123", last_metadata: null })).toMatchObject({ key: "youtube", accent: "#ff3b30" });
    expect(resolvePlatformTheme({ name: "Test", url: "https://www.worldsurfleague.com/", last_metadata: null })).toMatchObject({ key: "worldsurfleague", accent: "#0ea5e9" });
  });

  it("hashes unknown plugins deterministically into the 6-color fallback palette", () => {
    const allowed = ["#f59e0b", "#10b981", "#f43f5e", "#6366f1", "#14b8a6", "#fb923c"];
    const first = resolvePlatformTheme({ name: "Custom Live", url: "https://vimeo.com/live/1", last_metadata: null });
    const second = resolvePlatformTheme({ name: "Custom Live", url: "https://vimeo.com/live/1", last_metadata: null });
    expect(first).toEqual(second);
    expect(allowed).toContain(first.accent);
    expect(first.watermark).toMatch(/^[A-Z0-9]$/);
  });
});
```

Create `frontend/src/test/useTvMode.test.ts`:
```ts
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TV_MODE_STORAGE_KEY, detectTvUserAgent, useTvMode } from "../mode/useTvMode";

describe("detectTvUserAgent", () => {
  it("returns true for LG webOS, Tizen, Android TV, Fire TV, and SmartTV user agents", () => {
    expect(detectTvUserAgent("Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 Chrome/68.0.3440.106")).toBe(true);
    expect(detectTvUserAgent("Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0)")).toBe(true);
    expect(detectTvUserAgent("Mozilla/5.0 (Linux; Android 11; BRAVIA 4K) AppleWebKit/537.36")).toBe(true);
    expect(detectTvUserAgent("Mozilla/5.0 (Linux; Android 9; AFTMM Build/NS6281)")).toBe(true);
  });

  it("returns false for desktop and mobile browsers", () => {
    expect(detectTvUserAgent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0")).toBe(false);
    expect(detectTvUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148")).toBe(false);
  });
});

describe("useTvMode", () => {
  const originalUa = navigator.userAgent;

  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    Object.defineProperty(navigator, "userAgent", { value: originalUa, configurable: true });
    vi.restoreAllMocks();
  });

  it("defaults to UA detection and persists manual toggles to localStorage", () => {
    Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Web0S; Linux/SmartTV)", configurable: true });
    const { result } = renderHook(() => useTvMode());
    expect(result.current.tvMode).toBe(true);

    act(() => result.current.toggleTvMode());
    expect(result.current.tvMode).toBe(false);
    expect(window.localStorage.getItem(TV_MODE_STORAGE_KEY)).toBe("standard");

    const { result: reloaded } = renderHook(() => useTvMode());
    expect(reloaded.current.tvMode).toBe(false);
  });

  it("falls back gracefully when localStorage throws", () => {
    Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Web0S; Linux/SmartTV)", configurable: true });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("SecurityError"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });

    const { result } = renderHook(() => useTvMode());
    expect(result.current.tvMode).toBe(true);
    act(() => result.current.toggleTvMode());
    expect(result.current.tvMode).toBe(false);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx --prefix frontend vitest run src/test/platformTheme.test.ts src/test/useTvMode.test.ts`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement `platformTheme.ts`, `useTvMode.ts`, `tokens.css`, and `base.css`**

- In `frontend/src/theme/platformTheme.ts`: implement `resolvePlatformTheme(stream)` using exact spec brand colors (`kick`: `#53fc18` / `rgba(83, 252, 24, 0.22)` / `K`, `twitch`: `#9146ff` / `rgba(145, 70, 255, 0.26)` / `T`, `youtube`: `#ff3b30` / `rgba(255, 59, 48, 0.24)` / `▶`, `worldsurfleague`: `#0ea5e9` / `rgba(14, 165, 233, 0.25)` / `W`), URL-host inference when `last_metadata?.plugin` is absent (`kick.com`, `twitch.tv`, `youtube.com`/`youtu.be`, `worldsurfleague.com`), and deterministic string hash into the 6 fallback accents (`#f59e0b`, `#10b981`, `#f43f5e`, `#6366f1`, `#14b8a6`, `#fb923c`).
- In `frontend/src/mode/useTvMode.ts`: implement `detectTvUserAgent(ua)` matching the exact spec token list (`Web0S`, `WebOS`, `NetCast`, `Tizen`, `SMART-TV`, `SmartTV`, `Smart-TV`, `Android TV`, `GoogleTV`, `CrKey`, `AFT`, `BRAVIA`, `HbbTV`, `Viera`, `AppleTV`, `Roku`, `PlayStation`, `Xbox`) case-insensitively, and `useTvMode()` reading/writing `streamlink-web:ui-mode` (`"tv"` | `"standard"`) inside `try/catch`.
- In `frontend/src/styles/tokens.css`: define CSS custom properties for the obsidian Cinema palette (`--bg-obsidian: #05070c`, `--bg-surface: rgba(255, 255, 255, 0.055)`, `--bg-surface-strong: rgba(14, 18, 28, 0.94)`, `--border-subtle: rgba(255, 255, 255, 0.12)`, `--text-primary: #f4f7fb`, `--text-secondary: rgba(244, 247, 251, 0.72)`, `--text-muted: rgba(244, 247, 251, 0.48)`, `--qp-accent: #38bdf8`, `--danger: #f87171`, `--success: #4ade80`, `--warning: #facc15`, system sans + monospace font stacks) plus `[data-ui-mode="tv"]` overscan safe-area (`--safe-x: 48px`, `--safe-y: 36px`, media query at `max-width: 1600px` setting `--safe-x: 36px; --safe-y: 28px`) and 10-foot font sizes.
- In `frontend/src/styles/base.css`: Chrome 68-safe box-sizing reset, dark body defaults (`#05070c`), `.sr-only` accessibility helper, and explicit `.is-focused` / `:focus` ring rules (zero `:focus-visible`, zero flex `gap`, zero logical properties).

- [ ] **Step 4: Run tests and typecheck**

Run: `npx --prefix frontend vitest run src/test/platformTheme.test.ts src/test/useTvMode.test.ts && npm --prefix frontend run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/theme/platformTheme.ts frontend/src/mode/useTvMode.ts frontend/src/styles/tokens.css frontend/src/styles/base.css frontend/src/test/platformTheme.test.ts frontend/src/test/useTvMode.test.ts
git commit -m "feat(frontend): add Cinema platform theme, TV mode hook, and Chrome 68 base tokens"
```

---

### Task 2: Remote Key Normalization & Zone-Based Focus Engine

**Files:**
- Create: `frontend/src/navigation/remoteKeys.ts`
- Create: `frontend/src/navigation/useZoneFocus.ts`
- Test: `frontend/src/test/remoteKeys.test.ts`
- Test: `frontend/src/test/useZoneFocus.test.tsx`

**Interfaces:**
- Consumes: Standard DOM `KeyboardEvent` / `HTMLElement`
- Produces:
  - `export type RemoteAction = "up" | "down" | "left" | "right" | "ok" | "back" | "play" | "pause" | "play_pause" | "stop" | "channel_up" | "channel_down"`
  - `export function normalizeRemoteKey(event: Pick<KeyboardEvent, "key" | "code" | "keyCode">): RemoteAction | null`
  - `export function isTextInputTarget(target: EventTarget | null): boolean`
  - `export function scrollFocusTargetIntoView(element: HTMLElement | null): void`
  - `export interface ZoneConfig { id: string; count: number; orientation?: "horizontal" | "vertical"; nextUp?: string | (() => string | null); nextDown?: string | (() => string | null); nextLeft?: string | (() => string | null); nextRight?: string | (() => string | null); }`
  - `export interface UseZoneFocusOptions { zones: readonly ZoneConfig[]; initialZone: string; initialIndex?: number; enabled?: boolean; onActivate?: (zoneId: string, index: number) => void; onBack?: () => void; onFocusChange?: (zoneId: string, index: number) => void; }`
  - `export interface UseZoneFocusResult { activeZone: string; activeIndex: number; setFocus: (zoneId: string, index?: number) => void; getZoneMemory: (zoneId: string) => number; registerElement: (zoneId: string, index: number) => (el: HTMLElement | null) => void; isFocused: (zoneId: string, index: number) => boolean; }`
  - `export function useZoneFocus(options: UseZoneFocusOptions): UseZoneFocusResult`

- [ ] **Step 1: Write failing tests in `frontend/src/test/remoteKeys.test.ts` and `frontend/src/test/useZoneFocus.test.tsx`**

Create `frontend/src/test/remoteKeys.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { isTextInputTarget, normalizeRemoteKey } from "../navigation/remoteKeys";

describe("normalizeRemoteKey", () => {
  it("maps standard arrow, enter, escape, and media keys", () => {
    expect(normalizeRemoteKey({ key: "ArrowUp", code: "ArrowUp", keyCode: 38 })).toBe("up");
    expect(normalizeRemoteKey({ key: "ArrowDown", code: "ArrowDown", keyCode: 40 })).toBe("down");
    expect(normalizeRemoteKey({ key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 })).toBe("left");
    expect(normalizeRemoteKey({ key: "ArrowRight", code: "ArrowRight", keyCode: 39 })).toBe("right");
    expect(normalizeRemoteKey({ key: "Enter", code: "Enter", keyCode: 13 })).toBe("ok");
    expect(normalizeRemoteKey({ key: "Select", code: "", keyCode: 0 })).toBe("ok");
    expect(normalizeRemoteKey({ key: "Escape", code: "Escape", keyCode: 27 })).toBe("back");
    expect(normalizeRemoteKey({ key: "MediaPlayPause", code: "", keyCode: 0 })).toBe("play_pause");
  });

  it("maps LG webOS legacy keyCodes for Back, Stop, Play, Pause, and Channel Up/Down", () => {
    expect(normalizeRemoteKey({ key: "Unidentified", code: "", keyCode: 461 })).toBe("back");
    expect(normalizeRemoteKey({ key: "GoBack", code: "", keyCode: 0 })).toBe("back");
    expect(normalizeRemoteKey({ key: "BrowserBack", code: "", keyCode: 0 })).toBe("back");
    expect(normalizeRemoteKey({ key: "Unidentified", code: "", keyCode: 413 })).toBe("stop");
    expect(normalizeRemoteKey({ key: "Unidentified", code: "", keyCode: 415 })).toBe("play");
    expect(normalizeRemoteKey({ key: "Unidentified", code: "", keyCode: 19 })).toBe("pause");
    expect(normalizeRemoteKey({ key: "Unidentified", code: "", keyCode: 427 })).toBe("channel_up");
    expect(normalizeRemoteKey({ key: "PageUp", code: "PageUp", keyCode: 33 })).toBe("channel_up");
    expect(normalizeRemoteKey({ key: "Unidentified", code: "", keyCode: 428 })).toBe("channel_down");
    expect(normalizeRemoteKey({ key: "PageDown", code: "PageDown", keyCode: 34 })).toBe("channel_down");
  });

  it("identifies text inputs and textareas without blocking buttons", () => {
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const button = document.createElement("button");
    expect(isTextInputTarget(input)).toBe(true);
    expect(isTextInputTarget(textarea)).toBe(true);
    expect(isTextInputTarget(button)).toBe(false);
    expect(isTextInputTarget(null)).toBe(false);
  });
});
```

Create `frontend/src/test/useZoneFocus.test.tsx` testing:
1. Horizontal movement within a rail (`ArrowRight`/`ArrowLeft`) clamping at bounds and updating DOM focus.
2. Vertical zone transitions (`ArrowUp`/`ArrowDown`) preserving per-zone focus memory (move to index 2 in `"rail"`, press `ArrowUp` to `"actions"`, press `ArrowDown` back to `"rail"` → lands on index 2).
3. Automatic index clamping when `count` shrinks (e.g., item deleted over WebSocket while index 2 was active → clamps to index 1; if active zone empties to `count: 0`, jumps to fallback non-empty zone).
4. `enabled: false` suspends key interception (modal focus trap), and re-enabling resumes focus at the preserved zone/index.
5. `Enter` invokes `onActivate(zoneId, index)` and `Escape`/`461` invokes `onBack()`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx --prefix frontend vitest run src/test/remoteKeys.test.ts src/test/useZoneFocus.test.tsx`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement `remoteKeys.ts` and `useZoneFocus.ts`**

- `remoteKeys.ts`: implement `normalizeRemoteKey`, `isTextInputTarget` (`input` excluding `button`/`checkbox`/`radio`/`submit`, `textarea`, `isContentEditable`), and `scrollFocusTargetIntoView` (uses `scrollIntoView({ behavior: "auto", block: "nearest", inline: "nearest" })` wrapped in `try/catch` with no-arg fallback for older Chrome 68 quirks).
- `useZoneFocus.ts`: maintain active `(zoneId, index)` state + `memoryRef` (`Map<string, number>`) + `elementsRef` (`Map<string, HTMLElement>`). Attach a single `keydown` listener when `enabled !== false` (ignoring events when `isTextInputTarget(event.target)` is true and action is `left`/`right`/`ok`). Resolve `nextUp`/`nextDown`/`nextLeft`/`nextRight` dynamically (supporting function resolvers so conditional zones like `quick-play-rail` or `+ Add Favorite` skip rules work cleanly). Synchronize real DOM `.focus()` + `scrollFocusTargetIntoView` on active focus changes.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx --prefix frontend vitest run src/test/remoteKeys.test.ts src/test/useZoneFocus.test.tsx && npm --prefix frontend run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/navigation/remoteKeys.ts frontend/src/navigation/useZoneFocus.ts frontend/src/test/remoteKeys.test.ts frontend/src/test/useZoneFocus.test.tsx
git commit -m "feat(frontend): add remote key normalizer and zone-based D-pad focus engine"
```

---

### Task 3: Shared Cinema Primitives & Mantine-Free `FavoriteModal`

**Files:**
- Create: `frontend/src/styles/primitives.css`
- Create: `frontend/src/components/ModeToggle.tsx`
- Create: `frontend/src/components/PillSelector.tsx`
- Create: `frontend/src/components/ConfirmDialog.tsx`
- Create: `frontend/src/components/Toast.tsx`
- Modify: `frontend/src/components/FavoriteModal.tsx`
- Modify: `frontend/src/test/Dashboard.test.tsx` (update the 2 `FavoriteModal` quality `<select>` role queries from Mantine `textbox` to `combobox` so existing suite stays green until Task 7)
- Test: `frontend/src/test/primitives.test.tsx`
- Test: `frontend/src/test/FavoriteModal.test.tsx`

**Interfaces:**
- Consumes: `normalizeRemoteKey`, `isTextInputTarget`, `scrollFocusTargetIntoView` from `frontend/src/navigation/remoteKeys.ts`; `createStream`, `probeUrl`, `updateStream` from `frontend/src/api/client.ts`; `PIPELINE_OPTIONS`, `buildQualityOptions`, `getErrorMessage`, `resolveSupportedQuality` from `frontend/src/components/streamHelpers.ts`
- Produces:
  - `ModeToggle({ tvMode, onToggle, focused, buttonRef, onPointerFocus }: ModeToggleProps)` (`role="switch"`, `aria-checked={tvMode}`, label `"TV Mode"`)
  - `PillSelector({ label, options, value, onSelect, focusedIndex, onFocusIndex, onClose, active, disabled }: PillSelectorProps)`
  - `ConfirmDialog({ opened, title, message, confirmLabel, cancelLabel, danger, busy, onConfirm, onCancel }: ConfirmDialogProps)` (defaults focus to Cancel; `ArrowLeft`/`ArrowRight` toggles; `Enter` activates; `Escape`/`461` cancels)
  - `export interface ToastItem { id: string; message: string; tone?: "info" | "error" | "success" }`
  - `ToastContainer({ toasts, onDismiss }: { toasts: readonly ToastItem[]; onDismiss: (id: string) => void })`
  - `FavoriteModal({ opened, onClose, stream, onSaved, tvMode }: FavoriteModalProps)` (preserves existing props + optional `tvMode?: boolean`)

- [ ] **Step 1: Write failing tests in `frontend/src/test/primitives.test.tsx` and `frontend/src/test/FavoriteModal.test.tsx`**

In `frontend/src/test/primitives.test.tsx`:
- `ModeToggle` renders `role="switch"` with `aria-checked`, invokes `onToggle` on click and `Enter`.
- `ConfirmDialog` focuses `Cancel` by default, closes on `Escape` and LG webOS `keyCode: 461`, switches to `Delete` via `ArrowRight` and confirms on `Enter`.
- `PillSelector` highlights active & focused pills, selects via `ArrowRight` + `Enter` or click, and calls `onClose` on `Escape`/`461`.
- `ToastContainer` renders active toasts with `role="status"` / `role="alert"`.

In `frontend/src/test/FavoriteModal.test.tsx`:
- Standard Mode (`tvMode={false}`): opens Add/Edit dialog (`role="dialog"`), probes URL, auto-fills blank Name from `author`/`title`, resets unsupported quality via `resolveSupportedQuality`, clears stale metadata on URL edit, submits `createStream` / `updateStream`, shows inline `role="alert"` on error.
- TV Mode (`tvMode={true}`): renders inline pill selectors for Quality & Pipeline instead of `<select>`; supports `ArrowDown`/`ArrowUp` row navigation and `Escape`/`461` close.
- **Review Focus #3 (`does not hijack text editing keys inside inputs while preserving Escape/461 close and row navigation`):** while typing in the `Stream URL` or `Name` `<input>` in TV Mode, `ArrowLeft`, `ArrowRight`, `Space`, `h`, and `f` do not have `preventDefault()` called and do not switch rows or close the modal; pressing `Escape` or `keyCode: 461` calls `onClose()`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx --prefix frontend vitest run src/test/primitives.test.tsx src/test/FavoriteModal.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement Cinema primitives, `primitives.css`, and Mantine-free `FavoriteModal.tsx`**

- Author `frontend/src/styles/primitives.css` strictly Chrome 68-safe (physical properties, `rgba(...)` scrims, margins or CSS Grid `grid-gap` — zero flex `gap`, zero `backdrop-filter`).
- Implement `ModeToggle.tsx`, `PillSelector.tsx`, `ConfirmDialog.tsx`, `Toast.tsx`.
- Rewrite `FavoriteModal.tsx` without `@mantine/core`:
  - Renders `role="dialog"` (`aria-modal="true"`, `aria-labelledby`), saves and restores `document.activeElement` on open/close.
  - Standard Mode renders dark styled `<select>` elements for Quality (`aria-label="Quality"`) and Pipeline (`aria-label="Pipeline"`).
  - TV Mode renders inline `PillSelector` rows for Quality & Pipeline and wires D-pad row navigation (`ArrowUp`/`ArrowDown` across `[url+probe, name, quality, pipeline, actions]`, `ArrowLeft`/`ArrowRight` across buttons/pills when not in text input, `Escape`/`461` to close).
- Update the two `FavoriteModal` select queries in `frontend/src/test/Dashboard.test.tsx` (lines ~346) so the full existing test suite stays green.

- [ ] **Step 4: Run full frontend test suite & typecheck**

Run: `npm --prefix frontend test && npm --prefix frontend run typecheck`
Expected: All existing + new tests PASS.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/styles/primitives.css frontend/src/components/ModeToggle.tsx frontend/src/components/PillSelector.tsx frontend/src/components/ConfirmDialog.tsx frontend/src/components/Toast.tsx frontend/src/components/FavoriteModal.tsx frontend/src/test/primitives.test.tsx frontend/src/test/FavoriteModal.test.tsx frontend/src/test/Dashboard.test.tsx
git commit -m "feat(frontend): add Cinema UI primitives and rewrite FavoriteModal without Mantine"
```

---

### Task 4: TV Mode Home — Cinema Spotlight (`TvHome`)

**Files:**
- Create: `frontend/src/styles/tv-home.css`
- Create: `frontend/src/components/TvHome.tsx`
- Test: `frontend/src/test/TvHome.test.tsx`

**Interfaces:**
- Consumes: `StreamView` (`api/types.ts`), `deleteStream`, `probeStream`, `updateStream` (`api/client.ts`), `buildQualityOptions`, `getErrorMessage` (`components/streamHelpers.ts`), `resolvePlatformTheme` (`theme/platformTheme.ts`), `useZoneFocus` (`navigation/useZoneFocus.ts`), `ModeToggle`, `PillSelector`, `ConfirmDialog`, `FavoriteModal`
- Produces:
  - `export interface TvHomeProps { streams: StreamView[]; connected: boolean; lanUrls: string[]; tvMode: boolean; onToggleTvMode: () => void; onWatch: (streamId: string) => void; onNotify?: (message: string, tone?: "info" | "error" | "success") => void; }`
  - `export function TvHome(props: TvHomeProps): JSX.Element`

- [ ] **Step 1: Write failing tests in `frontend/src/test/TvHome.test.tsx`**

Include assertions for:
1. **Cinema Spotlight & 1-press Watch:** renders first Favorite spotlighted in Hero Stage (platform label, title, category, `viewer_count`), moving `ArrowRight` updates Hero Stage to the second Favorite and updates ambient glow color (`data-platform`), pressing `Enter` on a Favorite rail card immediately calls `onWatch(stream.id)`.
2. **Review Focus #1 (`navigates top-bar, quick-play-rail, hero-actions, and favorites-rail without crossing rails`):** with both a Quick Play stream (`q1`) and two Favorites (`f1`, `f2`):
   - Initial focus lands on `q1` in `quick-play-rail` (above Hero Stage).
   - Pressing `ArrowDown` enters `hero-actions` with `q1` locked (`Watch Now`, `Quality`, `Save as Favorite`, `Remove`).
   - Pressing `ArrowDown` again enters `favorites-rail` (`f1`), updating Hero Stage to `f1`.
   - Pressing `ArrowUp` from `f1` enters `hero-actions` with `f1` locked (`Watch Now`, `Quality`, `Refresh`, `Edit`, `Delete`) — does NOT spotlight `q1`!
   - Pressing `ArrowUp` again moves to `quick-play-rail` (`q1`), and one more `ArrowUp` reaches `top-bar` (`TV Mode` switch).
3. **Hero Secondary Actions & Inline Quality Pills:** from `hero-actions` on Favorite `f1`, opening `Quality` reveals inline quality pills (no `<select>`), pressing `ArrowRight` + `Enter` calls `updateStream("f1", { quality: "720p60" })`; `Refresh` calls `probeStream("f1")`; `Edit` opens `FavoriteModal` pre-populated for `f1`; `Delete` opens `ConfirmDialog` defaulting to `Cancel`, and confirming calls `deleteStream("f1")`.
4. **Quick Play Actions & Live Arrival Auto-Focus:** on `quick-play-rail`, `Save as Favorite` calls `updateStream("q1", { is_favorite: true })`, `Remove` calls `deleteStream("q1")` directly (no confirm modal). When a new Quick Play stream `q2` arrives via prop update (simulating WebSocket push while no modal is open), TV Home automatically focuses `q2` in `quick-play-rail` and calls `onNotify("Quick Play ready: ...")`.
5. **`+ Add Favorite` Tile & Empty State:** last item of `favorites-rail` is `+ Add Favorite`; focusing it shows the "Add a Favorite Channel" hero prompt and `ArrowUp` skips `hero-actions` straight to `quick-play-rail` (or `top-bar`); pressing `Enter` opens `FavoriteModal`. When `streams` is empty, displays LAN URL(s) in Hero and focuses `+ Add Favorite`.
6. **Review Focus #2 (`clamps focus and closes overlays cleanly when the spotlighted stream is deleted over WebSocket`):** while Favorite `f2` is spotlighted with `ConfirmDialog` or Quality pills open, re-rendering `TvHome` without `f2` closes the dialog/pills, spotlights `f1` (or `+ Add Favorite` if empty), and moves focus cleanly without throwing.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx --prefix frontend vitest run src/test/TvHome.test.tsx`
Expected: FAIL (`TvHome` not found).

- [ ] **Step 3: Implement `frontend/src/styles/tv-home.css` and `frontend/src/components/TvHome.tsx`**

- Implement the Option B vertical zone layout (`top-bar` ↕ `quick-play-rail` ↕ `hero-actions` [+ `hero-quality-pills`] ↕ `favorites-rail`), tightening Hero vertical spacing gracefully when `quickPlayStreams.length > 0` so all rows fit comfortably within `1536×856` and `1920×1080` without vertical scrollbars.
- Wire `useZoneFocus` with `enabled={!modalOpen && !deleteTarget && !qualityPickerOpen}` (when `qualityPickerOpen` is active, `PillSelector` handles `ArrowLeft`/`ArrowRight`/`Enter`/`Back`/`ArrowUp`/`ArrowDown` cleanly; when `ConfirmDialog` or `FavoriteModal` is open, they trap keys cleanly).
- Track `spotlightedStreamId` in state (updated whenever focus moves to a card in `quick-play-rail` or `favorites-rail`, cleared when focusing `+ Add Favorite`, clamped via effect if the spotlighted ID disappears from `streams`).
- Track seen Quick Play IDs in a ref (seeded with initial mount IDs so initial mount doesn't fire a spurious toast, while any *newly arriving* Quick Play ID while `TvHome` is mounted and no modal is open focuses that card and triggers `onNotify`).
- Support local 24h `HH:MM` clock updated on a 30s interval in the top bar (cleaned up on unmount).
- Style `tv-home.css` strictly Chrome 68-safe (radial gradient ambient glow + oversized watermark glyph, horizontal rail scroll container using explicit item `margin-right` instead of flex `gap`, thick `3px` luminous `.is-focused` borders).

- [ ] **Step 4: Run tests and typecheck**

Run: `npx --prefix frontend vitest run src/test/TvHome.test.tsx && npm --prefix frontend run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/styles/tv-home.css frontend/src/components/TvHome.tsx frontend/src/test/TvHome.test.tsx
git commit -m "feat(frontend): implement Cinema Spotlight TV Home with Option B D-pad layout"
```

---

### Task 5: Standard (Desktop / Mobile) Mode (`StandardDashboard`, `QuickPlayBar`, `StreamCard`)

**Files:**
- Create: `frontend/src/styles/standard-dashboard.css`
- Modify: `frontend/src/components/QuickPlayBar.tsx`
- Modify: `frontend/src/components/StreamCard.tsx`
- Create: `frontend/src/components/StandardDashboard.tsx`
- Test: `frontend/src/test/StandardDashboard.test.tsx`
- Modify: `frontend/src/test/Dashboard.test.tsx` (update `Quality for ...` and `Quick play quality` queries from Mantine `textbox` to `combobox` so `Dashboard.test.tsx` stays green until removed in Task 7)

**Interfaces:**
- Consumes: `StreamView`, `StreamMetadata` (`api/types.ts`), `deleteStream`, `probeStream`, `probeUrl`, `quickPlay`, `updateStream` (`api/client.ts`), `buildQualityOptions`, `getErrorMessage`, `resolveSupportedQuality` (`components/streamHelpers.ts`), `resolvePlatformTheme` (`theme/platformTheme.ts`), `ModeToggle`, `FavoriteModal`
- Produces:
  - `QuickPlayBar({ onWatch, onStreamReady }: QuickPlayBarProps)` (unchanged signature, Mantine-free)
  - `StreamCard({ stream, onWatch, onEdit }: StreamCardProps)` (unchanged signature, Mantine-free)
  - `export interface StandardDashboardProps { streams: StreamView[]; connected: boolean; lanUrls: string[]; tvMode: boolean; onToggleTvMode: () => void; onWatch: (streamId: string) => void; onStreamReady?: (stream: StreamView) => void; }`
  - `export function StandardDashboard(props: StandardDashboardProps): JSX.Element`

- [ ] **Step 1: Write failing tests in `frontend/src/test/StandardDashboard.test.tsx`**

Port every behavioral assertion from `Dashboard.test.tsx` (without Mantine):
- Displays `Connected`/`Reconnecting`, LAN URL badges, `TV Mode` switch (`role="switch"`, invokes `onToggleTvMode`), `+ Add Favorite` button.
- Quick Play URL bar: Inspect previews metadata, resets unsupported quality via `resolveSupportedQuality`, clears stale metadata on URL edit, Enter or Quick Play calls `quickPlay` with probed `author`/`title` fallback, invokes `onStreamReady` + `onWatch`, displays `role="alert"` on failure.
- Active Quick Play section renders above Favorites whenever `!stream.is_favorite` streams exist, with `Watch`, `Save as Favorite` (`updateStream(id, { is_favorite: true })`), and `Remove` (`deleteStream(id)`).
- Favorites grid renders platform-accented cards with title/metadata, live `viewer_count`, `player_mode`, quality `<select>` (`updateStream(id, { quality })`), `Refresh metadata` (`probeStream`), `Watch`, `Edit` (opens `FavoriteModal`), and `Delete` (`deleteStream`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx --prefix frontend vitest run src/test/StandardDashboard.test.tsx`
Expected: FAIL (`StandardDashboard` not found).

- [ ] **Step 3: Implement `standard-dashboard.css`, Mantine-free `QuickPlayBar.tsx`, `StreamCard.tsx`, and `StandardDashboard.tsx`**

- Author `frontend/src/styles/standard-dashboard.css` in the Cinema Spotlight obsidian aesthetic using CSS Grid (`grid-gap`) for the responsive Favorites grid (`1` col `< 640px`, `2` cols `640–1023px`, `3` cols `>= 1024px`) and explicit margins for button rows (zero flex `gap`, zero Chrome 68-incompatible CSS).
- Rewrite `QuickPlayBar.tsx` and `StreamCard.tsx` without `@mantine/core`, applying `resolvePlatformTheme(stream)` top border stripes and platform badges on cards, using dark styled native `<select>` elements with accessible labels (`Quick play quality`, `Quality for <name>`).
- Implement `StandardDashboard.tsx` placing the active Quick Play strip prominently above the Favorites grid when ephemeral streams exist, including `ModeToggle` in the header.
- Update the 2 select role assertions in legacy `Dashboard.test.tsx` so full `npm --prefix frontend test` remains green at this commit.

- [ ] **Step 4: Run full frontend test suite & typecheck**

Run: `npm --prefix frontend test && npm --prefix frontend run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/styles/standard-dashboard.css frontend/src/components/QuickPlayBar.tsx frontend/src/components/StreamCard.tsx frontend/src/components/StandardDashboard.tsx frontend/src/test/StandardDashboard.test.tsx frontend/src/test/Dashboard.test.tsx
git commit -m "feat(frontend): implement Cinema StandardDashboard, QuickPlayBar, and StreamCard without Mantine"
```

---

### Task 6: Cinema Video Player (`VideoPlayer`, `PlayerOsd`, `ChannelStrip`)

**Files:**
- Create: `frontend/src/styles/video-player.css`
- Create: `frontend/src/components/PlayerOsd.tsx`
- Create: `frontend/src/components/ChannelStrip.tsx`
- Modify: `frontend/src/components/VideoPlayer.tsx`
- Test: `frontend/src/test/VideoPlayer.test.tsx`

**Interfaces:**
- Consumes: `StreamView` (`api/types.ts`), `probeStream` (`api/client.ts`), `playerRecovery.ts`, `buildQualityOptions` (`streamHelpers.ts`), `resolvePlatformTheme` (`theme/platformTheme.ts`), `normalizeRemoteKey` (`navigation/remoteKeys.ts`), `PillSelector` (`components/PillSelector.tsx`)
- Produces:
  - `export interface PlaybackStats { width: number; height: number; bufferedSeconds: number | null; speedKbps: number | null; }`
  - `export interface VideoPlayerProps { stream: StreamView; streams?: StreamView[]; initialQuality?: string | null; tvMode?: boolean; onBack: () => void; onSwitchStream?: (streamId: string) => void; }`
  - `export function VideoPlayer(props: VideoPlayerProps): JSX.Element`
  - `PlayerOsd` (`data-testid="player-controls"`, bottom-docked controls + top `pointer-events: none` info scrim + inline Quality pill row)
  - `ChannelStrip` (slide-up horizontal Quick-Switch Channel Strip over live video)

- [ ] **Step 1: Write failing tests in `frontend/src/test/VideoPlayer.test.tsx`**

Update `VideoPlayer.test.tsx` to remove `MantineProvider`, preserve every existing behavioral test (MSE config, native fallback, auto-unmute + Enter unmute, per-viewer quality switching without mutating favorite or resetting on WS metadata updates, `410`/`422`/`400`/`404` terminal overlays with inline quality pills on `422`, 5-attempt retry cap, stall watchdog `20s`/`10s`, forward MSE gap jump, `window` `"online"`, media keys `413`/`415`/`19`/`MediaPlayPause`/`Space`/`f`/`h`), and add new tests for:
1. `<video>` renders WITHOUT native `controls` attribute, and Cinema OSD (`data-testid="player-controls"`) shows `Home`, `Pause`/`Play`, `Mute`/`Unmute`, `Reload`, `Quality`, `MPEG-TS`/`Native` toggle, and `Channels` (when `streams.length > 1`).
2. **OSD auto-hide & wake:** auto-hides after `5000ms` of idle playback; stays open while paused, while Quality pills or Channel Strip are open, while `needsUnmute` is true, or while reconnecting; wakes on `ArrowUp`/`ArrowLeft`/`ArrowRight`/`Enter` (focusing Main OSD Row) and `ArrowDown` (opening Quick-Switch Channel Strip directly when `streams.length > 1`).
3. **Inline Quality Pill Switching:** activating `Quality` opens horizontal pills (`1080p60`, `720p60`, `best`, `worst`), `ArrowRight` + `Enter` opens `/streams/s1/stream.ts?quality=720p60` and closes the pill row.
4. **Quick-Switch Channel Strip & `CH+`/`CH-`:** pressing `ArrowDown` opens the strip ordered Quick Play first then Favorites; `ArrowRight` + `Enter` invokes `onSwitchStream(targetId)`; pressing `ChannelUp` (`427`) / `ChannelDown` (`428`) steps prev/next with wrap-around.
5. **Layered `Back` (`Escape` / webOS `461`) unwind & `MediaStop (413)`:**
   - Quality pills open → `461` closes quality pills (OSD stays open, `onBack` not called).
   - Channel strip open → `461` closes channel strip (OSD stays open, `onBack` not called).
   - Main OSD open → `461` hides OSD (`onBack` not called).
   - OSD hidden → `461` calls `onBack()`.
   - `MediaStop` (`413`) calls `onBack()` immediately even when OSD/strip is open.
6. **Review Focus #4 (`handles single-stream channel actions safely and switches channels cleanly with pending recovery cleared`):** with only 1 stream in `streams`, `Channels` button is omitted, `ArrowDown` does not open an empty strip, and `ChannelUp`/`ChannelDown` do not call `onSwitchStream`; with 2 streams while a reconnect timer is pending, switching via `ChannelStrip` or `CH+` clears the timer and calls `onSwitchStream`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx --prefix frontend vitest run src/test/VideoPlayer.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `video-player.css`, `PlayerOsd.tsx`, `ChannelStrip.tsx`, and Mantine-free `VideoPlayer.tsx`**

- Author `frontend/src/styles/video-player.css` strictly Chrome 68-safe:
  - Top info scrim (`position: fixed; top: 40px; left: 48px; right: 48px; pointer-events: none; z-index: 20`) fading with OSD.
  - Bottom Cinema Control Dock (`data-testid="player-controls"`, `position: fixed; bottom: 36px; left: 48px; right: 48px; z-index: 20`, narrower side padding on `< 640px` mobile).
  - Reconnect banner docked above controls (`bottom: 148px; left: 48px; right: 48px; z-index: 25`).
  - Centered Unmute CTA and Terminal Error Overlay (`background-color: rgba(5, 7, 12, 0.9); z-index: 30`) with platform accent border and D-pad-navigable inline `PillSelector` on `quality_unavailable`.
- Implement `ChannelStrip.tsx` (Quick Play streams first, then Favorites; marks active stream `● Playing`; `ArrowLeft`/`ArrowRight` focus + `Enter` calls `onSwitchStream` or closes if already active).
- Implement `PlayerOsd.tsx` (main control row buttons with explicit `.is-focused` state + single-click `MPEG-TS`/`Native` mode toggle + desktop volume slider when `!tvMode` + `Fullscreen` when `document.fullscreenEnabled || !tvMode` + expandable inline `PillSelector` quality row + integrated `ChannelStrip`).
- Rewrite `VideoPlayer.tsx` keeping the entire `mpegts.js` / native / `playerRecovery.ts` / stall / gap-jump / online-retry / unmute effect logic intact while replacing Mantine UI with `PlayerOsd`, `ChannelStrip`, 5s idle auto-hide timer, D-pad/webOS key state machine, and D-pad-navigable Terminal Error Overlay.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx --prefix frontend vitest run src/test/VideoPlayer.test.tsx && npm --prefix frontend run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/styles/video-player.css frontend/src/components/PlayerOsd.tsx frontend/src/components/ChannelStrip.tsx frontend/src/components/VideoPlayer.tsx frontend/src/test/VideoPlayer.test.tsx
git commit -m "feat(frontend): implement Cinema VideoPlayer OSD and Quick-Switch Channel Strip"
```

---

### Task 7: App Shell Cutover, Mantine Removal & Chrome 68 CSS Audit

**Files:**
- Modify: `frontend/src/App.tsx`
- Modify: `frontend/src/main.tsx`
- Modify: `frontend/index.html`
- Modify: `frontend/package.json` (and `frontend/package-lock.json`)
- Delete: `frontend/src/components/Dashboard.tsx`
- Delete: `frontend/src/compat/flexGapFallback.ts`
- Delete: `frontend/src/compat/flex-gap-fallback.css`
- Delete: `frontend/src/test/flexGapFallback.test.ts`
- Delete: `frontend/src/test/Dashboard.test.tsx`
- Create: `frontend/src/test/chrome68Css.test.ts`
- Modify: `frontend/src/test/App.test.tsx`

**Interfaces:**
- Consumes: `useStreamsSocket`, `getHealth`, `useTvMode`, `TvHome`, `StandardDashboard`, `VideoPlayer`, `ToastContainer`
- Produces: Mantine-free `App` root component setting `data-ui-mode="tv" | "standard"`, managing `/`, `/watch/:id?quality=...`, `onSwitchStream` via `window.history.replaceState`, and Cinema Loading / Not-Found screens with D-pad Back support.

- [ ] **Step 1: Write failing tests in `frontend/src/test/App.test.tsx` and `frontend/src/test/chrome68Css.test.ts`**

Update `frontend/src/test/App.test.tsx` (removing `MantineProvider`):
- Preserve all existing tests: `/api/health` LAN URLs, `pushState`/`popstate` navigation between home and `/watch/:id`, loading state prior to initial WS snapshot vs `Stream not found` after snapshot, `?quality=` query param forwarding, and Quick Play WS race fix (`upsertStream`).
- Add: boots into `TvHome` (`data-ui-mode="tv"`) when `navigator.userAgent` is LG webOS, boots into `StandardDashboard` (`data-ui-mode="standard"`) on desktop UA, and flips live when clicking the `TV Mode` switch.
- Add **Review Focus #4 (`switches channels inside VideoPlayer via replaceState so Back returns to home`):** spy on `window.history.replaceState` and `pushState`; open `/watch/s1`, zap to `s2` via `ChannelStrip` or `CH+`, verify `window.location.pathname === "/watch/s2"` via `replaceState` (no extra history push), `?quality=` reset, and clicking `Home` or pressing `Back` returns cleanly to `/`.
- Add: on `Stream not found` screen, pressing `Escape` or LG webOS `461` returns to `/`.

Create `frontend/src/test/chrome68Css.test.ts` (**Review Focus #5**):
```ts
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const STYLES_DIR = resolve(__dirname, "../styles");
const FORBIDDEN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [":focus-visible", /:focus-visible\b/],
  ["aspect-ratio", /\baspect-ratio\s*:/],
  ["backdrop-filter", /\bbackdrop-filter\s*:/],
  ["color-mix()", /\bcolor-mix\s*\(/],
  [":where()", /:where\s*\(/],
  [":has()", /:has\s*\(/],
  ["logical inset/padding/margin", /\b(?:inset|padding-inline|padding-block|margin-inline|margin-block)(?:-(?:start|end))?\s*:/],
  ["dynamic viewport units", /\b\d+(?:\.\d+)?(?:d|s|l)vh\b/],
  ["unprefixed gap (use grid-gap on Grid or margins on Flex)", /(?:^|[;\s{])(?:row-|column-)?gap\s*:/],
];

describe("Chrome 68 CSS compatibility audit", () => {
  it("forbids Chrome 68 incompatible CSS features across all stylesheets", () => {
    const cssFiles = readdirSync(STYLES_DIR).filter((file) => file.endsWith(".css"));
    expect(cssFiles.length).toBeGreaterThan(0);

    for (const file of cssFiles) {
      const css = readFileSync(join(STYLES_DIR, file), "utf8");
      for (const [name, pattern] of FORBIDDEN_PATTERNS) {
        expect(css, `${file} must not use ${name}`).not.toMatch(pattern);
      }
    }
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx --prefix frontend vitest run src/test/App.test.tsx src/test/chrome68Css.test.ts`
Expected: FAIL.

- [ ] **Step 3: Wire `App.tsx`, `main.tsx`, `index.html`, remove Mantine packages and obsolete files**

- Update `frontend/src/App.tsx`:
  - Use `useTvMode()` and render `<div className="app-shell" data-ui-mode={tvMode ? "tv" : "standard"}>`.
  - Pass `streams`, `tvMode`, `onBack`, and `onSwitchStream` (using `window.history.replaceState(null, "", "/watch/" + encodeURIComponent(nextId))` and resetting `watchQuality` to `null`) into `VideoPlayer`.
  - Render `<TvHome ... />` when `tvMode` is true and `<StandardDashboard ... />` when false.
  - Render Cinema-styled Loading and `Stream not found` fallback views (with `Back to Home` button auto-focused and `Escape`/`461` listener returning to `/`).
  - Manage lightweight `ToastItem[]` state (auto-dismiss after `4000ms`) passed to `TvHome` (`onNotify`) and rendered via `<ToastContainer />`.
- Update `frontend/src/main.tsx` to import `./styles/tokens.css`, `./styles/base.css`, `./styles/primitives.css` and render `<App />` directly without Mantine or `flexGapFallback`.
- Update `frontend/index.html` background color to `#05070c`.
- Delete `frontend/src/components/Dashboard.tsx`, `frontend/src/compat/flexGapFallback.ts`, `frontend/src/compat/flex-gap-fallback.css`, `frontend/src/test/flexGapFallback.test.ts`, and `frontend/src/test/Dashboard.test.tsx`.
- Remove `@mantine/core`, `@mantine/hooks`, and `@mantine/notifications` from `frontend/package.json` via `npm --prefix frontend uninstall --offline @mantine/core @mantine/hooks @mantine/notifications` (or without `--offline` if needed) so `package-lock.json` is cleanly pruned.
- Fix any CSS violations flagged by `chrome68Css.test.ts`.

- [ ] **Step 4: Run full frontend checks & production build**

Run:
```bash
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run format:check
npm --prefix frontend test
npm --prefix frontend run build
```
Expected: All PASS cleanly, zero references to `@mantine` remain in source or built bundle.

- [ ] **Step 5: Commit**

```bash
git add -A frontend/ src/streamlink_web/static/.gitkeep
git commit -m "feat(frontend): wire TV/Standard modes in App shell and remove Mantine dependencies"
```

---

### Task 8: Playwright E2E Suite, Documentation & Full Verification

**Files:**
- Modify: `frontend/e2e/app.spec.ts`
- Modify: `README.md`

**Interfaces:**
- Consumes: Built static SPA served by `tests/e2e_server.py`, Playwright Chromium contexts (`desktopContext` in Standard Mode and `webosContext` with LG webOS Chrome 68 User-Agent in TV Mode)
- Produces: End-to-end verified TV Mode + Standard Mode flows, updated `README.md`, and fresh production static build in `src/streamlink_web/static/`

- [ ] **Step 1: Update `frontend/e2e/app.spec.ts` for Desktop Standard Mode + LG webOS TV Mode**

Update `webosContext` to pass `userAgent: "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/68.0.3440.106 Safari/537.36"` (viewport `1536×856`), so:
1. Page 1 (Desktop) boots in Standard Mode (`data-ui-mode="standard"`) and Page 2 (LG webOS) boots automatically in TV Mode (`data-ui-mode="tv"`).
2. Add favorite `e2echan` (`720p60`) via `FavoriteModal` on Page 1 (selecting quality via `<select>`) → verify live WS sync onto Page 2's Cinema Spotlight TV Home (`Gaules`-style Hero + Favorites rail).
3. Watch `e2echan` on Page 1 (click `Watch`) and on Page 2 using pure D-pad/remote (`Enter` on the focused Favorite rail card — no mouse click!) → verify both videos advance past `0.2s`.
4. Verify `page2.getByTestId("player-controls")` bounding box has `y > 200` (LG webOS top-bar clearance).
5. Switch Page 2's quality to `1080p60` via the inline Quality pill bar while Page 1 stays on `720p60` → verify `active_processes: 2` and `open_qualities: ["1080p60", "720p60"]`.
6. Return Page 1 via `Home` button and Page 2 via `Escape` (layered OSD hide → second `Escape` returns to TV Home, or `MediaStop`) → verify `viewer_count == 0` and `active_processes == 0`.
7. Quick Play phone-to-TV handoff: submit `https://twitch.tv/quicke2e` on Page 1 → verify Page 2 automatically spotlights `quicke2e` in the top Quick Play strip (above Hero) → navigate down to Hero actions on Page 2 and activate `Remove` → verify Page 1 shows `Stream not found` and returns to dashboard.
8. Add a second favorite (`e2echan2`), launch Watch on Page 2, press `ArrowDown` to open the Quick-Switch Channel Strip, select the second channel with `ArrowRight` + `Enter`, and verify playback transitions cleanly while `Escape`/`Home` returns directly to TV Home.
9. Verify offline stream detection (`https://twitch.tv/offline`) stops after 1 `/stream.ts` request with terminal overlay (`Stream is offline`), restart server persistence, and flipping the `TV Mode` switch on Page 1 toggles between Standard Mode and TV Mode.

- [ ] **Step 2: Update `README.md`**

Update the Features and Player Shortcuts sections in `README.md` to document:
- Cinema Spotlight TV-first 10-foot UI with automatic Smart TV User-Agent detection and manual **TV Mode** toggle (Standard Mode for desktop/mobile management).
- Full remote-control key map (`Arrow` D-pad, `OK`/`Enter`, `Back` / webOS `461` / `Esc`, `MediaPlay`/`Pause`/`PlayPause`/`Stop`, `CH+`/`CH-` / `PageUp`/`PageDown`, plus desktop `Space`/`F`/`H`).
- Custom Cinema Player OSD + Quick-Switch Channel Strip + Chrome 68 / LG webOS 5 compatibility.

- [ ] **Step 3: Rebuild production frontend and run the full check suite**

Run:
```bash
uv run pytest -v
uv run ruff check src tests
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run format:check
npm --prefix frontend test
npm --prefix frontend run build
npm --prefix frontend run test:e2e
```
Expected: Every backend, frontend, build, and Playwright E2E check PASSES with 0 errors.

- [ ] **Step 4: Commit**

```bash
git add frontend/e2e/app.spec.ts README.md
git commit -m "test,docs: update E2E suite and README for TV-first Cinema Spotlight frontend"
```
