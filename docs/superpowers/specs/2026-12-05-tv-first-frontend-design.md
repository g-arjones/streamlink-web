# TV-First Frontend Redesign (Cinema Spotlight) — Design Document

**Date:** 2026-12-05  
**Size:** Project  
**Status:** Approved

## 1. Intent & Why

`streamlink-web` has reached a solid backend and playback foundation (stateless per-viewer streaming, per-viewer quality switching, Quick Play phone-to-TV handoffs, live WebSocket sync, and bounded playback recovery), and is now genuinely fun to use day-to-day. However, the current frontend has two clear shortcomings on its primary living-room target (an LG webOS smart TV):

1. **Pointer dependency:** Navigating the current dashboard and player requires waving the LG Magic Remote's gyro/accelerometer pointer to click small icon buttons, native `<video controls>`, and Mantine `<Select>` dropdowns. Using the D-pad arrow keys, OK, Back, channel buttons, and media keys is far more comfortable from the couch.
2. **Boring visual presentation:** The current UI looks like a generic dark admin panel (URL form stacked above dense Mantine cards with dropdowns) rather than a living-room streaming app.

This redesign replaces the frontend with a **TV-first, 10-foot UI ("Cinema Spotlight")** engineered for effortless remote-control navigation and bold atmospheric visuals—without relying on external channel thumbnails—while keeping **desktop and mobile** fast and practical for managing favorites and sending Quick Play handoffs, all with full **Chrome 68 (LG webOS 5)** compatibility.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Cinema Spotlight visual identity:** Deep obsidian palette with dynamic radial ambient glow and subtle platform watermark artwork that smoothly shifts color to match the currently spotlighted channel (Kick, Twitch, YouTube, World Surf League, plus a deterministic fallback palette for any other Streamlink plugin).
- **Full remote-control navigation (zero pointer required):** Deterministic D-pad (`ArrowUp`/`Down`/`Left`/`Right`), `OK`/`Enter`, `Back` (`Escape` / LG webOS `461` / `GoBack` / `BrowserBack`), media transport keys (`MediaPlay`, `MediaPause`, `MediaPlayPause`, `MediaStop`), and `ChannelUp`/`ChannelDown` navigation across TV Home, inline pickers, modals, confirmations, and the Video Player.
- **Self-contained TV Mode:** 1-press `OK` to watch any channel from the bottom rail; Hero Stage showing full metadata and secondary actions (`Watch Now`, inline horizontal `Quality` pills, `Refresh`, `Edit`, `Delete` with confirmation); dedicated Quick Play handoff rail when ephemeral streams exist (`Watch Now`, `Quality`, `Save as Favorite`, `Remove`); and a `+ Add Favorite` tile at the end of the Favorites rail.
- **Cohesive Standard (Desktop/Mobile) Mode:** Shares the exact Cinema Spotlight dark aesthetic, optimized for mouse and touch with a top Quick Play URL bar (Inspect + Quick Play), LAN URL badges, `+ Add Favorite`, active Quick Play strip, and responsive Favorites grid with Watch, Quality, Refresh, Edit, and Delete controls.
- **TV Mode toggle with smart default:** A visible **TV Mode** toggle switch in both modes. Defaults to **TV Mode ON** for smart TV user-agents (LG webOS, Tizen, Android TV, Fire TV, Apple TV, etc.) and **OFF** (Standard Mode) for desktop/mobile; manually toggling persists the user's override in `localStorage`.
- **Cinema Video Player OSD + Quick-Switch Channel Strip:** Replaces native browser `<video controls>` and dropdown menus with a bottom-docked, auto-hiding Cinema OSD (`Home`, `Play/Pause`, `Mute/Unmute`, `Reload`, inline horizontal `Quality` pills, `MPEG-TS / Native` mode toggle, `Channels`, and `Fullscreen` where supported) plus a slide-up **Quick-Switch Channel Strip** over live video so viewers can zap directly between Favorites and Quick Play streams without leaving playback.
- **Lean, Chrome 68-native frontend architecture:** Remove `@mantine/*` in favor of a bespoke Chrome 68-safe CSS design system and a small, unit-testable zone-based D-pad focus engine, preserving all existing API/WebSocket plumbing and playback recovery behavior.

### Non-Goals
- Backend changes to FastAPI routes, `StreamManager`, `StreamMetadata`, or Streamlink plugins (no channel thumbnail/avatar scraping, no background live/offline polling).
- New media pipelines, user authentication, runtime config UI, chat overlays, or native LG webOS `.ipk` packaging.
- Changing playback recovery semantics (`mpegts.js` tuning, semantic HTTP error classification, 5-attempt backoff cap, stall watchdog, or `/streams/{id}/stream.ts?quality=...` contract).

### Anti-Goals (Failure even if it technically works)
- **Pointer-only controls in TV Mode:** Every TV Home action, modal field, confirmation, quality switch, and player control must be reachable and clearly focused with arrow keys + OK + Back alone.
- **Breaking Chrome 68 / LG webOS 5 rendering or JS execution:** Must not depend on `:focus-visible`, flexbox `gap`, CSS `aspect-ratio`, `backdrop-filter`, CSS logical properties (`padding-inline`, `inset`, etc.), `:where()`, `:has()`, `color-mix()`, or un-transpiled post-Chrome-68 JS syntax.
- **WebOS top-bar collision:** Interactive player controls must never be anchored to `top: 0` (where LG webOS's browser navigation bar slides over them); `player-controls` must stay bottom-docked with `y > 200` on webOS viewports (`1536×856` and `1920×1080`).
- **Accidental one-click channel deletion on TV:** Pressing `OK` on a rail card must always launch playback (never delete); choosing `Delete` in the Hero action row must require explicit confirmation defaulting to `Cancel`.
- **Regressing playback resilience or multi-viewer independence:** Must preserve `liveBufferLatencyChasing: false`, `autoCleanupSourceBuffer: true`, per-viewer quality isolation, immediate terminal stop on `410`/`422`/`400`/`404`, non-reload while paused/awaiting unmute, and Quick Play WS race seeding (`upsertStream`).

---

## 3. Constraints

- **Target browsers:** Modern desktop/mobile browsers **and** LG webOS 5 (Chromium 68). Vite keeps `build.target: "chrome68"` and `build.cssTarget: "chrome68"`.
- **10-foot UI guidelines:**
  - Safe overscan margins in TV Mode (`>= 48px` horizontal / `>= 36px` vertical at 1080p; `>= 32px` at `1536×856` webOS CSS viewport).
  - Readable couch typography in TV Mode: primary hero channel title `40–52px`, card/action labels `18–22px`, metadata/badges `15–18px` (never tiny `< 14px` text for primary reading).
  - Unmistakable focus indicators: thick luminous focus border (`>= 3px`), soft colored glow, high-contrast active fill or subtle `scale(1.03)` lift — driven by explicit focus classes (`.is-focused` / `:focus`), never `:focus-visible`.
  - Compositor-friendly animations only (`transform`, `opacity`, subtle radial-gradient swaps) so weak TV CPUs stay responsive.
- **Existing metadata contract (frontend-only):** `StreamView` exposes `id`, `name`, `url`, `quality`, `pipeline`, `is_favorite`, `viewer_count`, `stream_url`, `player_mode`, and `last_metadata` (`plugin`, `id`, `author`, `title`, `category`, `available_qualities`, `probed_at`). No thumbnails or live/offline booleans exist.
- **Existing SPA routes:** `/` (Dashboard / TV Home) and `/watch/:id` (with optional `?quality=` query parameter) managed via `window.history.pushState` / `replaceState` / `popstate`.
- **Existing frontend tooling:** React 19, TypeScript 5.8, Vite 6, `lucide-react`, `mpegts.js`, `oxlint`, `oxfmt`, Vitest (`jsdom` + `@testing-library/react`), and Playwright E2E.

---

## 4. Approaches Considered

### Approach 1: Drop Mantine → Custom Chrome 68-Native CSS + Zone-Based D-Pad Focus Engine *(Selected)*
- **Design:** Remove `@mantine/core`, `@mantine/hooks`, and `@mantine/notifications`. Author a lean, bespoke Cinema Spotlight CSS token & component system natively in Chrome 68-safe CSS, paired with a deterministic zone-based focus engine (~150 lines of TypeScript) modeling explicit rows/rails (`top-bar`, `hero-actions`, `quick-play-rail`, `favorites-rail`, `player-osd`, `quality-pills`, `channel-strip`, `modal`) with per-zone focus memory.
- **Trade-offs:** Requires implementing a small set of custom UI primitives (`Modal`, `ConfirmDialog`, `Toast`, `PillSelector`, `ModeToggle`, inputs), which is modest for an app with ~6 views/dialogs. Eliminates Mantine 8's modern CSS compatibility burden (`flex-gap-fallback.css`, Combobox popovers, portal focus traps), cuts TV bundle size/startup time, delivers Apple-TV-grade directional predictability with focus memory, and is straightforward to unit-test in Vitest + `jsdom`.

### Approach 2: Keep Mantine 8 + Heavy Theme Overrides + Custom Focus Layer *(Rejected)*
- **Design:** Retain Mantine 8 components, heavily override dark styles for Cinema Spotlight, replace `<Select>` with custom pills in TV mode, and layer D-pad handlers around Mantine controls.
- **Trade-offs:** Reuses existing Mantine modal/input plumbing, but keeps ongoing Chrome 68 CSS shim risk (`flex-gap-fallback.css`, Mantine portals/focus traps), larger runtime bundle on smart TVs, and friction fighting Mantine's built-in desktop styling.

### Approach 3: Drop Mantine → Custom CSS + Geometric Spatial-Navigation Library *(Rejected)*
- **Design:** Drop Mantine for custom CSS like Approach 1, but delegate D-pad movement to an external spatial navigation library (e.g., `@noriginmedia/norigin-spatial-navigation`) relying on `getBoundingClientRect()`.
- **Trade-offs:** Auto-handles arbitrary 2D layouts, but adds a third-party dependency with React 19 / Chrome 68 risk, produces less intentional jumps between uneven rows (Hero actions ↔ channel rail), and breaks/complicates Vitest `jsdom` testing where bounding rects are `0×0`.

---

## 5. Technical Design

### 5.1 Dependencies, Build & Chrome 68 CSS Architecture

- **Remove from `frontend/package.json`:** `@mantine/core`, `@mantine/hooks`, `@mantine/notifications`.
- **Keep in `frontend/package.json`:** `react`, `react-dom`, `lucide-react`, `mpegts.js`, and all existing dev/test/lint/format tooling.
- **Compat layer (`frontend/src/compat/`):**
  - Remove Mantine-specific `flexGapFallback.ts`, `flex-gap-fallback.css`, and `flexGapFallback.test.ts`.
  - Keep `postcssWebosCompat.ts` (and its test) wired into `vite.config.ts` as a build-time safety net against accidental logical properties, `:where()`, or `dvh` units.
- **Chrome 68 CSS authoring rules (applied across all stylesheets):**
  - Never use flexbox `gap`; use CSS Grid (`display: grid; grid-gap: ...`, natively supported in Chrome 68) or explicit sibling/item margins (`margin-left`, `margin-top`, negative-margin wrap rows).
  - Never use CSS `aspect-ratio`, `backdrop-filter`, `color-mix()`, `:focus-visible`, `:where()`, `:has()`, or CSS logical properties (`padding-inline`, `inset`, etc.).
  - Use `rgba(...)` for translucent surfaces, physical box properties (`top`/`right`/`bottom`/`left`, `padding-left`, etc.), and explicit focus styling (`.is-focused`, `:focus`).
  - Use a clean system/geometric sans stack (`"Inter", "Segoe UI", system-ui, -apple-system, sans-serif`) + monospace (`ui-monospace, SFMono-Regular, Menlo, monospace`) with no external webfont CDN dependencies (fully offline LAN app).

### 5.2 Platform Visual Identity (`frontend/src/theme/platformTheme.ts`)

Because Streamlink exposes `plugin` (and URL host before first probe) rather than thumbnails, each channel derives a consistent, vibrant visual identity:

| Plugin / Host Match | Display Label | Primary Accent | Ambient Glow Tint | Watermark Glyph |
| --- | --- | --- | --- | --- |
| `kick` | `KICK` | `#53fc18` | `rgba(83, 252, 24, 0.22)` | `K` |
| `twitch` | `TWITCH` | `#9146ff` | `rgba(145, 70, 255, 0.26)` | `T` |
| `youtube` | `YOUTUBE` | `#ff3b30` | `rgba(255, 59, 48, 0.24)` | `▶` |
| `worldsurfleague` | `WSL` | `#0ea5e9` | `rgba(14, 165, 233, 0.25)` | `W` |
| Any other plugin / unknown | Plugin name or host | Deterministic hash into 6 curated accents (`#f59e0b`, `#10b981`, `#f43f5e`, `#6366f1`, `#14b8a6`, `#fb923c`) | Matching `rgba(..., 0.22)` | First uppercase letter of plugin or channel name |

When `stream.last_metadata?.plugin` is absent (e.g., an unprobed favorite or fresh Quick Play URL), infer the plugin hint from `stream.url` hostname (`kick.com`, `twitch.tv`, `youtube.com`/`youtu.be`, `worldsurfleague.com`) before falling back to the hashed palette.

### 5.3 TV Mode Detection & Toggle (`frontend/src/mode/useTvMode.ts`)

- **Default detection (`detectTvUserAgent(ua)`):** Matches common Smart TV / living-room browser tokens case-insensitively:
  `Web0S`, `WebOS`, `NetCast`, `Tizen`, `SMART-TV`, `SmartTV`, `Smart-TV`, `Android TV`, `GoogleTV`, `CrKey`, `AFT`, `BRAVIA`, `HbbTV`, `Viera`, `AppleTV`, `Roku`, `PlayStation`, `Xbox`.
- **Manual override persistence:**
  - Storage key: `streamlink-web:ui-mode` (`"tv"` | `"standard"`), wrapped in `try/catch` so storage-restricted browsers never throw.
  - If stored override exists, honor it; otherwise use `detectTvUserAgent(navigator.userAgent)`.
  - Toggling **TV Mode** writes the explicit choice to `localStorage` and updates UI immediately without reloading the page.
- Root container exposes `data-ui-mode="tv" | "standard"` so CSS typography scale, overscan padding, and player controls adapt cleanly.

### 5.4 Remote Key Normalization & Zone-Based Focus Engine (`frontend/src/navigation/`)

#### Remote Key Map (`remoteKeys.ts`)
Normalize `KeyboardEvent` (`event.key`, `event.code`, and legacy `event.keyCode` for Chrome 68 / LG webOS 5) into semantic actions:

| Semantic Action | Keys / KeyCodes |
| --- | --- |
| `up` / `down` / `left` / `right` | `ArrowUp` (`38`), `ArrowDown` (`40`), `ArrowLeft` (`37`), `ArrowRight` (`39`) |
| `ok` | `Enter` (`13`), `Select` |
| `back` | `Escape` (`27`), `GoBack`, `BrowserBack`, `XF86Back`, `keyCode === 461` (LG webOS Back) |
| `play` | `MediaPlay`, `keyCode === 415` |
| `pause` | `MediaPause`, `keyCode === 19` |
| `play_pause` | `MediaPlayPause` |
| `stop` | `MediaStop`, `keyCode === 413` |
| `channel_up` | `ChannelUp`, `PageUp`, `keyCode === 427` |
| `channel_down` | `ChannelDown`, `PageDown`, `keyCode === 428` |

Desktop convenience shortcuts (`Space`, `f`/`F`, `h`/`H`) continue working in the Video Player whenever focus is not inside a text input/textarea/select/button.

#### Text Input Guard
Whenever `document.activeElement` is `<input>` or `<textarea>` (inside `FavoriteModal` or Standard Mode's `QuickPlayBar`), left/right arrow keys and character keys are left untouched for text editing; `ArrowUp`/`ArrowDown` move to the previous/next modal row, `Enter` triggers probe/submit as appropriate, and `back` (`Escape`/`461`) closes the modal.

#### Zone Focus Model (`useZoneFocus.ts`)
A deterministic focus coordinator manages:
- Active zone ID + active item index within that zone.
- **Per-zone memory map** (`Map<ZoneId, number>`), clamped automatically whenever item counts change (e.g., stream added/deleted over WebSocket).
- Synchronization between logical focus (`(zoneId, index)`) and real DOM `.focus()` + `scrollIntoView({ behavior: "auto", block: "nearest", inline: "nearest" })` *(my call: use `behavior: "auto"` or simple manual `scrollLeft` easing because smooth `scrollIntoView` options are inconsistent on Chrome 68)*.
- **Focus trap layer:** When `FavoriteModal` or `ConfirmDialog` opens, it captures all remote key events and restores the previous `(zoneId, index)` on close.
- **Pointer/mouse coexistence:** Moving pointer over or clicking any focusable TV element updates the logical focus state cleanly so Magic Remote pointer clicks and desktop mouse clicks stay 100% synchronized with D-pad state.

---

### 5.5 TV Mode Home — Cinema Spotlight (`frontend/src/components/TvHome.tsx`)

```text
+----------------------------------------------------------------------------------+
| [●] STREAMLINK-WEB                                 [TV Mode: ON]         20:15   |
|                                                                        (K)       |
|  [ ⚡ QUICK PLAY |  ESL Counter-Strike · 1080p60  ]  (shown only when active)    |
|                                                                                  |
|  [KICK]  Counter-Strike 2 · 1080p60 · ● 1 watching                               |
|  Gaules (Kick)                                                                   |
|  RERUN: PGL MAJOR SINGAPORE 2026 - Siga @Gaules nas redes sociais!               |
|  [ ▶ Watch Now ]  [ 1080p60 ▾ ]  [ ⟳ Refresh ]  [ ✎ Edit ]  [ ✕ Delete ]         |
|  (when Quality expanded: [1080p60] [720p60] [480p] [360p] [best] [worst])        |
|                                                                                  |
|  FAVORITES · 4                                                                   |
|  [ Gaules (Kick) ]  [ Gaules (Twitch) ]  [ Gaules (YouTube) ]  [ WSL ]  [ + Add ]|
+----------------------------------------------------------------------------------+
```

- **Vertical Zone Stack (top → bottom):**
  1. `top-bar`: `[TV Mode toggle]` (brand, live WS status dot `Connected`/`Reconnecting`, and local 24h clock `HH:MM` are non-interactive; LAN URL appears cleanly in the empty state).
  2. `quick-play-rail` *(present only when `quickPlayStreams.length > 0`)*: compact cyan-accented horizontal strip positioned directly **above** the Hero Stage so Quick Play handoffs stay visually distinct from Favorites without sitting between Favorites and Hero Actions.
  3. `hero-actions` *(middle stage, directly adjacent to both rails)*:
     - When a **Favorite** is spotlighted: `[Watch Now]`, `[Quality: <current>]`, `[Refresh]`, `[Edit]`, `[Delete]`.
     - When a **Quick Play** stream is spotlighted: `[Watch Now]`, `[Quality: <current>]`, `[Save as Favorite]`, `[Remove]`.
     - When the `+ Add Favorite` tile is focused (no stream spotlighted): Hero shows a clean "Add a Favorite Channel" prompt (with LAN URL hint when empty) and `ArrowUp` skips `hero-actions` to `quick-play-rail` (if present) or `top-bar`.
  4. `hero-quality-pills` *(inline sub-zone directly below `hero-actions`, expanded when `Quality` is activated)*: horizontal row of `buildQualityOptions(stream.last_metadata?.available_qualities, stream.quality)`. `Left`/`Right` browses pills, `OK` updates quality via `PATCH /api/streams/:id` and closes the row, `Back`/`Up`/`Down` closes returning focus to the `Quality` button.
  5. `favorites-rail`: horizontal scrollable rail of Favorite channel cards at the bottom, ending with a `+ Add Favorite` card.
- **Exact Vertical Navigation Graph (zero D-pad or pointer crossing conflicts):**
  - From `top-bar`: `Down` → `quick-play-rail` (if present), else `hero-actions` (if a stream is spotlighted), else `favorites-rail`.
  - From `quick-play-rail`: `Up` → `top-bar`; `Down` → `hero-actions` (locks the focused Quick Play stream in the Hero Stage).
  - From `hero-actions`:
    - `Up` → returns to remembered card in `quick-play-rail` (if present, spotlighting that Quick Play item), else `top-bar`.
    - `Down` → returns to remembered card in `favorites-rail` (spotlighting that Favorite, or `+ Add Favorite` if empty).
  - From `favorites-rail`: `Up` → `hero-actions` (if a Favorite card is focused, locking that Favorite in the Hero Stage) or skips straight to `quick-play-rail` / `top-bar` when focused on `+ Add Favorite`.
  - Pointer/hover safety: hovering from `favorites-rail` up to `hero-actions` or from `quick-play-rail` down to `hero-actions` never crosses the other rail.
- **Spotlight & 1-Press Watch behavior:**
  - **Initial focus:** First item in `quick-play-rail` if any Quick Play stream exists on load; otherwise first Favorite in `favorites-rail`; otherwise `+ Add Favorite`.
  - **Live Quick Play arrival:** When a brand-new Quick Play stream ID arrives over WebSocket while on TV Home and no modal/dialog is open, automatically spotlight and focus that Quick Play card + show a brief toast (`Quick Play ready: <name>`) so the user can press `OK` once to start watching *(my call: optimizes the primary phone-to-TV handoff flow)*.
  - Moving `Left`/`Right` in either rail immediately updates the Spotlighted Stream in the Hero Stage and shifts the page's ambient radial glow + watermark glyph (slightly tightening Hero vertical padding when `quick-play-rail` is visible so everything fits comfortably on LG webOS's `1536×856` viewport without vertical scrolling).
  - Pressing `OK` on any stream card in `quick-play-rail` or `favorites-rail` **immediately calls `onWatch(stream.id)`**.
  - Pressing `OK` on `+ Add Favorite` opens `FavoriteModal`.
  - If an error occurs on Refresh / Quality update / Save / Delete, display a clear inline Cinema error banner above the Favorites rail (dismissible with `Back` or automatically on next action).
- **Delete Confirmation (`ConfirmDialog.tsx`):**
  - Activating `Delete` on a Favorite in TV Mode opens a centered Cinema confirmation modal (`Delete "<name>"?`, buttons `[Cancel]` and `[Delete]`, focus defaulting to `[Cancel]`). `Left`/`Right` switches buttons, `OK` activates, `Back` cancels.
  - Activating `Remove` on a Quick Play entry removes it directly (ephemeral, non-persisted, easily re-sent from phone) *(my call: matches the lightweight nature of ephemeral Quick Play items while protecting saved favorites)*.
- **Empty State:** When both Favorites and Quick Play are empty, Hero Stage shows a bold Cinema welcome state with the server's LAN URL(s) (so the user knows where to connect from phone/laptop) and focuses the `+ Add Favorite` tile.

---

### 5.6 Standard (Desktop / Mobile) Mode (`frontend/src/components/StandardDashboard.tsx`)

Shares the exact Cinema Spotlight obsidian palette, subtle ambient top glow, platform accents, and typography, arranged for mouse & touch productivity:

- **Top Header:** Brand + WS status pill (`Connected` / `Reconnecting`), LAN URL badge(s), **TV Mode** toggle switch, and `+ Add Favorite` button.
- **Quick Play URL Bar (`QuickPlayBar.tsx`):** URL input, styled dark native `<select>` for Quality, `Inspect` button (probes URL and previews plugin/author/title metadata), and `Quick Play` submit button (calls `POST /api/quick-play`, seeds stream into socket state via `onStreamReady`, navigates to `/watch/:id`). Preserves Enter-to-submit, stale metadata clearing on URL edit, and `resolveSupportedQuality` reset on re-probe.
- **Quick Play Strip** (rendered above Favorites whenever `quickPlayStreams.length > 0` so active handoffs are immediately visible): horizontal/responsive cards with platform badge, name, quality badge, live `viewer_count`, URL, and `Watch`, `Save as Favorite`, `Remove` buttons.
- **Favorites Grid:** Responsive CSS Grid (1 column `< 640px`, 2 columns `640–1024px`, 3 columns `>= 1024px`, using `grid-gap`). Each card has a vivid platform-colored top accent bar, channel name, stream title (or URL fallback), `author • category • plugin`, live `viewer_count` pill, `player_mode` badge, default Quality `<select>`, `Refresh` icon button, primary `Watch` button, `Edit` button, and `Delete` button *(my call: Standard Mode Delete invokes `deleteStream` directly for brisk desktop/mobile editing, matching current behavior, while TV Mode uses `ConfirmDialog` to guard against couch remote slips)*.
- **Favorite Add/Edit Modal (`FavoriteModal.tsx`):** Shared between Standard Mode and TV Mode. Dark Cinema modal with URL input + `Probe` button, probed metadata preview strip, Name input (auto-filled on probe when blank), Quality selector (inline pill buttons in TV Mode; styled `<select>` in Standard Mode — or inline pills in both so it's unified and Chrome 68-proof; *my call: styled `<select>` in Standard Mode for compact mobile ergonomics and inline pill bar in TV Mode for pure D-pad selection*), Pipeline selector, inline error alert, and `Cancel` / `Save Favorite` (`Save Changes`) actions.

---

### 5.7 Cinema Video Player (`frontend/src/components/VideoPlayer.tsx`, `PlayerOsd.tsx`, `ChannelStrip.tsx`)

```text
+----------------------------------------------------------------------------------+
|   [KICK] Gaules (Kick)                         [● LIVE · 1920×1080 · 2.4s · 640K]|
|   RERUN: PGL MAJOR SINGAPORE 2026                                                |
|                                                                                  |
|                                  (LIVE VIDEO)                                    |
|                                                                                  |
|   [ Optional Reconnect Banner when recovering ]                                  |
|   [ Optional Quality Pill Row:  1080p60  (720p60)  480p  360p  best ]            |
|   +----------------------------------------------------------------------------+ |
|   | [◀ Home] [⏸ Pause] [🔊 Mute] [⟳ Reload]  [Quality: 1080p60] [MPEG-TS] [📺] | |
|   +----------------------------------------------------------------------------+ |
|   [ Optional Quick-Switch Channel Strip (on Down / Channels):                  ] |
|   [  ● Gaules (Kick)   |  [Gaules (Twitch)]  |  Gaules (YT)  |  WSL           ] |
+----------------------------------------------------------------------------------+
```

- **Props & Channel Switching:**
  - `VideoPlayer` accepts `stream: StreamView`, `streams: StreamView[]`, `initialQuality?: string | null`, `tvMode: boolean`, `onBack: () => void`, and `onSwitchStream: (streamId: string) => void`.
  - Channel list order for the Quick-Switch Strip and `CH+`/`CH-` stepping: Quick Play streams followed by Favorites (matching TV Home order).
  - Switching streams via `onSwitchStream(nextId)` updates the browser URL via `window.history.replaceState(null, "", "/watch/" + encodeURIComponent(nextId))` *(my call: `replaceState` keeps browser/remote Back returning cleanly to Home instead of unwinding through every zapped channel)* and resets `watchQuality` to `null` so the new channel starts at its saved default quality.
- **Video Element & Playback Engine:**
  - Render `<video ref={videoRef} playsInline>` **without** the native `controls` attribute (full-viewport `100vw × 100vh`, `object-fit: contain`, `#000` background).
  - Preserve the entire playback & recovery engine verbatim: `mpegts.js` tuning (`enableWorker: false`, `enableStashBuffer: true`, `stashInitialSize: 384 * 1024`, `liveBufferLatencyChasing: false`, `autoCleanupSourceBuffer: true`, `30s`/`15s`), native `<video>` fallback, `playerRecovery.ts` (`classifyMpegtsError`, `classifyNativeProbeError`, `classifyNativeProbeQuality`, `MAX_RECONNECT_ATTEMPTS = 5`, exponential backoff `1s→15s`, `10s` healthy reset, `20s`/`10s` stall watchdog, MSE gap jump, `window` `"online"` retry), and muted-autoplay detection (`NotAllowedError`) with a centered, auto-focused Cinema **Unmute** button (`Enter`/`OK` immediately unmutes).
- **OSD Structure & Safe Positioning:**
  - **Top Info Scrim** (`top: 40px`, `left/right: 48px`, `pointer-events: none` — informational only, zero interactive buttons): platform badge, channel name, stream title, and monospace live stats pill (`● LIVE`, resolution `WxH`, buffer `buf Xs`, throughput `N KB/s`). Fades in/out with the OSD.
  - **Bottom Control Dock (`data-testid="player-controls"`):** Anchored at `bottom: 36px` (`left/right: 48px` in TV Mode, `left/right: 24px` on small mobile screens), ensuring `y > 200` on webOS `1536×856` and `1920×1080` viewports.
    - **Main OSD Row:** `[Home]`, `[Pause / Play]`, `[Mute / Unmute]` *(plus compact volume slider on desktop non-TV mode)*, `[Reload]`, `[Quality: <selected>]`, `[MPEG-TS / Native]` (single toggle button switching between `mpegts` and `native` without a dropdown), `[Channels]` (shown when `streams.length > 1`), and `[Fullscreen]` (shown when `document.fullscreenEnabled` or in Standard Mode).
    - **Quality Pill Row (`quality-pills` sub-zone):** Opens directly above the Main OSD Row when `Quality` is activated. Horizontal pills for `buildQualityOptions(probedQualities ?? stream.last_metadata?.available_qualities, selectedQuality)`. `Left/Right` picks, `OK` applies quality per-viewer (restarts only this viewer's stream without mutating saved favorite) and closes the pill row, `Back`/`Down` closes returning focus to `Quality`.
    - **Quick-Switch Channel Strip (`channel-strip` sub-zone):** Opens below the Main OSD Row when `Channels` is activated or `ArrowDown` is pressed while on the Main OSD Row (when `streams.length > 1`). Horizontal scrollable rail of channel mini-cards with platform accent, channel name, active `● Playing` indicator, and quality/category. `Left/Right` browses while live video keeps playing; `OK` calls `onSwitchStream(target.id)` (or closes the strip if selecting the already-playing stream); `ArrowUp` or `Back` closes the strip returning focus to the Main OSD Row.
- **OSD Auto-Hide, Wake & Remote Key State Machine:**
  - Starts visible for **5 seconds** on stream load; resets the 5s auto-hide timer on every D-pad press, pointer click, or throttled mouse move.
  - Stays pinned open (auto-hide paused) while the video is paused, while `quality-pills` or `channel-strip` is open, while `needsUnmute` is active, or while reconnecting.
  - Clicking the video canvas (desktop/mobile/pointer) toggles the OSD (or closes an open drawer).
  - **When OSD is hidden:**
    - `ArrowUp`, `ArrowLeft`, `ArrowRight`, `OK`/`Enter` (unless `needsUnmute`, which unmutes directly): wake OSD and focus the Main OSD Row (`Pause/Play` button by default).
    - `ArrowDown`: wake OSD and open the Quick-Switch Channel Strip directly (if `streams.length > 1`, else wake Main OSD Row).
    - `Back` (`Escape` / webOS `461` / `GoBack` / `BrowserBack`): return immediately to Home (`onBack()`).
  - **When OSD is visible:**
    - `Back` unwinds one layer at a time: close `quality-pills` → close `channel-strip` → hide OSD.
  - **Global player keys (regardless of OSD visibility):**
    - `MediaStop` (`413`): immediately return to Home (`onBack()`).
    - `MediaPlay` (`415`), `MediaPause` (`19`), `MediaPlayPause`, `Space` (when not on a button): play / pause / trigger immediate reconnect if dead or ended (preserving existing recovery behavior).
    - `ChannelUp` (`427` / `PageUp`) and `ChannelDown` (`428` / `PageDown`): when `streams.length > 1` and no terminal error dialog needs choice, immediately step to the previous/next channel in the channel list (wrapping around) and briefly show the OSD header (~3s) so the viewer sees the new channel name.
    - `h` / `H` (desktop): toggle OSD visibility; `f` / `F` (desktop): toggle fullscreen.
- **Reconnect Banner & Terminal Error Overlay:**
  - **Reconnect Banner:** Bottom-docked above `player-controls` (`bottom: 148px`, `left/right: 48px`) showing spinner/error icon, message + `Reconnecting (attempt N of 5)...`, and a D-pad-focusable `Reconnect now` button.
  - **Terminal Error Overlay** (`offline`, `quality_unavailable`, `unsupported`, `not_found`, `retry_exhausted`): Full-screen dark Cinema backdrop (`rgba(5, 7, 12, 0.9)`) with a centered platform-accented card showing stream name, headline, detailed reason, inline D-pad-navigable **Quality Pill Selector** on `quality_unavailable` (replacing the Mantine `<Select>`), and D-pad-focusable `[Retry]` + `[Back to Home]` buttons (`Back`/`Esc`/`MediaStop` also invokes `onBack()`).

### 5.8 App Shell, Routing & Notifications (`App.tsx`, `main.tsx`)

- `main.tsx` mounts `<App />` directly (no `MantineProvider` or `@mantine/notifications`), importing the modular Chrome 68-safe base & theme stylesheets.
- `App.tsx` owns `useStreamsSocket()`, `useTvMode()`, `lanUrls` (from `GET /api/health`), SPA routing (`/`, `/watch/:id?quality=...`), and a lightweight `Toast` portal for non-blocking feedback (e.g., Quick Play handoff arrival in TV Mode).
- Preserves the loading card (`Loading stream...`) prior to initial WS snapshot and the `Stream not found` fallback card (styled in Cinema theme with D-pad-focusable `Back to Home` button and `Back`/`Esc` returning to `/`).

### 5.9 Testing & Verification Updates

- **Backend:** Untouched (`uv run pytest -v` and `uv run ruff check src tests` must continue passing without changes).
- **Frontend Unit & Component Tests (Vitest + `jsdom`):**
  - **New:** `remoteKeys.test.ts` (including webOS `461`/`413`/`415`/`19`/`427`/`428`), `useZoneFocus.test.tsx` (zone movement, focus memory, clamping on WS list changes, modal focus trap), `useTvMode.test.ts` (UA detection across webOS/Tizen/Android TV/Desktop/Mobile + `localStorage` persistence), `platformTheme.test.ts`, and `TvHome.test.tsx` (Cinema Spotlight rail nav, 1-press Watch, Hero actions, Quality pills, Edit modal, Delete confirm dialog, Quick Play handoff auto-focus + Save/Remove, `+ Add Favorite`, empty state).
  - **Updated:** `StandardDashboard.test.tsx` (replaces `Dashboard.test.tsx` without Mantine), `VideoPlayer.test.tsx` (retains all existing MSE/native/recovery/410/422/retry-cap/unmute assertions while testing custom Cinema OSD, inline quality pills, Quick-Switch Channel Strip, `CH+`/`CH-`, and layered `Back` unwind), and `App.test.tsx` (routing, `?quality=`, WS race fix, channel switching with `replaceState`, TV/Standard mode toggle).
  - **Kept / Removed:** Keep `postcssWebosCompat.test.ts`, `playerRecovery.test.ts`, `client.test.ts`, `useStreamsSocket.test.tsx`. Remove Mantine-specific `flexGapFallback.test.ts`.
- **Playwright E2E (`frontend/e2e/app.spec.ts`):**
  - Configure `webosContext` with a realistic LG webOS User-Agent (`Mozilla/5.0 (Web0S; Linux/SmartTV) ... Chrome/68.0.3440.106`) so Page 2 boots automatically into **TV Mode**, while `desktopContext` (Page 1) boots into **Standard Mode**.
  - Verify full cross-device flow: add favorite on Desktop → real-time WS sync into TV Mode Cinema Spotlight → D-pad navigation & `Enter` to watch on TV → `player-controls` bottom clearance (`y > 200`) → independent per-viewer quality switch via inline Quality pills → in-player Quick-Switch Channel Strip / `Back` to Home → Quick Play phone-to-TV handoff & Remove → offline terminal overlay without retry looping → server restart persistence → manual TV Mode toggle switch.
- **Docs & Static Build:** Update `README.md` (TV Mode, remote shortcuts, Chrome 68 compatibility), rebuild `src/streamlink_web/static/`, and run the full backend + frontend + E2E verification suite.

---

## 6. What's Left to the Builder

- Exact CSS file organization (CSS Modules vs plain modular stylesheets under `frontend/src/styles/`) and exact class/token names, provided Chrome 68 CSS constraints are strictly respected.
- Exact micro-animation durations/easing curves and responsive breakpoint pixel tweaks.
- Specific `lucide-react` icon choices and minor button/banner copy refinements (preserving clear accessible names/ARIA labels for tests).
- Exact Toast implementation details (timing, stacking) and `scrollIntoView` / `scrollLeft` horizontal rail centering helper.
- Pruning `frontend/package-lock.json` after removing `@mantine/*` and verifying production bundle output in `src/streamlink_web/static/`.
