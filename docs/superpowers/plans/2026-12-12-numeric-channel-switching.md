# Numeric Channel Switching Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let viewers tune stable favorite numbers and safely renumber them from any dashboard.

**Architecture:** StreamManager owns a sparse lineup and persists collision shifts in one save. Existing HTTP requests and WebSocket events feed the favorite editor, ordered cards and player. A shared TV input component routes committed digits through the existing watch and switch callbacks.

**Tech Stack:** Python 3.12+, FastAPI, Pydantic 2, React 19, TypeScript, Vite, pytest, Vitest, Testing Library and Playwright.

**Spec:** [Numeric channel switching design](../specs/2026-12-12-numeric-channel-switching-design.md)

## Global Constraints

- Preserve stream IDs, active viewers, history and Quick Play order. Use the existing endpoints and event types.
- Channel numbers are integers 1–9999. A standalone 0 recalls the previous stream. Entry timeout is 1.5 seconds.
- Keep the Chrome 68 build and CSS targets for webOS. Reuse box-shadow focus rings, physical offsets, grid spacing and existing carousel behavior. Avoid outline offsets and flex gap.
- No new runtime dependencies. Tests use temporary data and simulated sources.

This retrospective plan organizes the original changes on top of `95c7422` into reviewable units. Checkboxes describe how to reproduce the work. The original implementation predates the plan. For existing behavior, demonstrate that the tests detect its absence in a disposable export. For newly found defects, reproduce each against the working feature before fixing it.

## Review Focus

1. Mixed saved entries must reserve later explicit numbers and give duplicates unique slots (Task 1).
2. A read while a colliding create awaits disk must see a consistent lineup, including on failure (Task 1).
3. Live renumbering while editing another field must not restore the old number (Task 2).
4. Interrupted input must never switch later, and pending digits must resolve against the newest lineup (Task 3).
5. Moving a channel while watching or browsing must preserve the stream, viewer and focused identity (Task 4).

---

### Task 1: Persist and synchronize the lineup

**Files:** Modify `src/streamlink_web/models.py`, `src/streamlink_web/manager.py`, `tests/test_manager.py` and `tests/test_api_and_ws.py`.

**Interfaces:** Add `channel_number: ChannelNumber | None` to persisted streams, views and create/update requests. Use `StreamManager._plan_channels(entry: _StreamEntry, requested: int | None) -> dict[str, int]` under the persistence lock. Existing GET, POST, PATCH and WebSocket flows carry the new field.

- [ ] Write server tests for strict 422 rejection, HTTP 400 overflow, startup, promotion, sparse assignment, snapshot delivery, concurrent writes and disk failure. Include these independent assertions.

```python
# Input order: missing, explicit 1, duplicate 1, explicit 3
assert numbers_in_input_order == [2, 1, 4, 3]
# Existing 200 and 201, new request for 200 held inside save
assert visible_while_saving == [200, 201]
assert visible_after_commit == [200, 201, 202]
```

- [ ] Run `.venv/bin/pytest -q -k channel`. Expect missing assignments on the base revision. A premature insert exposes two owners of 200.
- [ ] Reserve explicit numbers during startup, fill holes in file order and persist once. Distinguish omission from explicit null. Exclude the edited ID when scanning a run, stop at the first vacancy and reject overflow before mutating anything.
- [ ] Stage shifts and settings in one state save. Apply them to the existing objects and publish a snapshot after success. Cover deletion, demotion, offline state and the first-hole fallback at 9999.
- [ ] Run `.venv/bin/pytest -q tests/test_manager.py tests/test_api_and_ws.py` and expect all cases to pass.
- [ ] Commit the server models, manager and server tests together.

### Task 2: Edit and display numbered favorites

**Files:** Under `frontend/src/`, update `api/types.ts`, `components/{FavoriteModal,StandardDashboard,StreamCard,TvHome,PlayerOsd,ChannelStrip}.tsx`, `styles/primitives.css` and the typed stream fixtures in `test/`. Create `components/channelNumbers.ts`.

**Interfaces:** Consume Task 1's `StreamView.channel_number: number | null` and optional numeric request property. Provide `orderedFavorites(streams: readonly StreamView[]): StreamView[]` and `previewChannel(favorites: readonly StreamView[], editingId: string | undefined, value: string): { suggested: number; error: string; shifted: number }`.

- [ ] In `test/FavoriteModal.test.tsx`, cover add, edit, D-pad traversal, overflow and a snapshot changing 100 to 101 during a name edit. Verify both the displayed number and the submitted payload.

```ts
expect(input).toHaveValue("101");
expect(payload).not.toHaveProperty("channel_number");
// Editing 100 to 200 with 200, 201 and 205 occupied
expect(screen.getByRole("status")).toHaveTextContent("move 2 channels");
```

- [ ] Run `npm --prefix frontend test -- src/test/FavoriteModal.test.tsx`. Expect the base editor to lack the field.
- [ ] Track untouched versus explicit input separately. Leave automatic creation to the server and validate explicit drafts before saving. Use the latest favorites to compute the number, placeholder and shift count. Show the number on both dashboards, spotlight, strip and OSD. Keep strip focus by ID.
- [ ] Run the editor tests again and `npm --prefix frontend run typecheck`. Expect both to pass.
- [ ] Commit the editor, display, API types and fixtures.

### Task 3: Tune by remote in TV Mode

**Files:** Under `frontend/src/`, create `components/ChannelTuner.tsx`. Update `App.tsx`, `navigation/remoteKeys.ts`, `components/{TvHome,VideoPlayer}.tsx`, `styles/primitives.css` and `test/{App,VideoPlayer}.test.tsx`.

**Interfaces:** `remoteDigit(event: Pick<KeyboardEvent, "key" | "code" | "keyCode">): string | null`. Mount `ChannelTuner` with `streams: readonly StreamView[]`, `previousId?: string | null` and `onTune: (id: string) => void`. Use Task 2 ordering.

- [ ] Exercise digit fallbacks, repeat, focus loss, Back, OK, 0, invalid suffixes, edit isolation, OSD quality-picker suspension, terminal error overlays (including offline 410, unavailable quality 422, and mid-entry offline transitions) and CH direction. Use fake timers and replace the lineup mid-entry.

```ts
// With 1 and 100 available, enter 1, then replace its owner.
act(() => vi.advanceTimersByTime(1499));
expect(window.location.pathname).toBe("/");
act(() => vi.advanceTimersByTime(1));
expect(window.location.pathname).toBe("/watch/replacement");
```

- [ ] Run `npm --prefix frontend test -- src/test/App.test.tsx src/test/VideoPlayer.test.tsx`. Expect the old app to stay on Home for numeric input.
- [ ] Capture pending OK and Back ahead of D-pad handlers. Reset timers on user focus changes, interruption and unmount, without dropping pending digits when `PlayerOsd` unmounts into a terminal error overlay. Keep `ChannelTuner` and CH+/CH− active on terminal error overlays while suspending tuning for Home modals and the Home/OSD quality pickers. Resolve against the latest streams, remember the last two distinct IDs and preserve existing fullscreen, retry cleanup and route semantics. Advance on CH+ and reverse on CH−.
- [ ] Repeat the tests and run `npm --prefix frontend test -- src/test/chrome68Css.test.ts`. Expect clean passes.
- [ ] Commit tuner, navigation, integration, styles and tests.

### Task 4: Verify two clients and document the controls

**Files:** Modify `frontend/e2e/app.spec.ts` and `README.md`.

**Interfaces:** Use the actual server and both dashboards from Tasks 1–3. Keep test data isolated using the existing e2e server helper.

- [ ] Seed Alpha 100, Beta 200 and Gamma 201. Move Alpha to 300 then 200 on desktop. Tune Beta on TV with 201. Move Beta to 101 while its strip is open.

```ts
await expect(beta).toBeFocused();
await expect(strip.getByRole("button").first()).toContainText("Beta");
expect((await fetchE2eStats(baseUrl)).open_count).toBe(first.open_count);
```

- [ ] Verify the test catches missing numbering or playback restart. Check CH+ and 0 after renumbering. Document automatic assignment, migration, collision examples, remote controls and sparse ordering.
- [ ] Run `npm --prefix frontend run build` then `npm --prefix frontend run test:e2e -- --grep "numeric TV"`. Expect the live scenario to pass.
- [ ] Commit the browser scenario and user documentation.

## Whole-branch verification

Review the full change from `95c7422` through the last feature commit against the spec and five review items. Reproduce actionable defects with focused failing tests and verify the fixes. From the repository root run `.venv/bin/ruff check src tests` and `.venv/bin/pytest -q`. From `frontend/` run `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test`, `npm run build` and `npm run test:e2e`. Expect zero failures. Run the physical TV checks in the spec when the hardware is available.
