# Favorite Probe Metadata Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep the successful Add Favorite preview for the submitted URL across Save, reload and server restart.

**Architecture:** The shared modal associates each preview with a trimmed URL and invalidates obsolete requests. The existing create POST carries an optional StreamMetadata record into the same favorite save and WebSocket publication as the channel assignment. URL association belongs to the modal because the probe result contains no URL.

**Tech Stack:** React, TypeScript, Vitest, Testing Library, Playwright, FastAPI, Pydantic, pytest.

**Spec:** [Save probe metadata when adding a favorite](../specs/2026-12-19-favorite-probe-metadata-design.md)

## Global Constraints

- Standard and TV Add Favorite only. No extra lookup, follow-up write, migration, new dependency, description or platform tags.
- Preserve Edit, Refresh, playback, Quick Play, channel numbering, dashboard layouts and existing plugin behavior.
- Run commands from the repository root during implementation only. Use temporary test stores. Review each task separately and leave commits to the approved execution workflow.

## Review Focus

1. A → B → A and reopening the same URL must invalidate the original request.
2. A stale error or completion must leave a newer request busy and its feedback intact.
3. A manual name typed during Probe must survive even if the original input was blank.
4. A failed or pending retry must retain the last successful preview for that URL.
5. A channel collision must publish the new metadata and shifted lineup together.

---

### Task 1: Persist the optional create snapshot

**Files:** Modify `src/streamlink_web/models.py` and `src/streamlink_web/manager.py`. Test in `tests/test_api_and_ws.py` and `tests/test_manager.py`.

**Interfaces:** `POST /api/streams` consumes `CreateStreamRequest(ChannelAssignment)`. `async def create_favorite(self, req: CreateStreamRequest) -> StreamView` supplies the existing store, HTTP response and WebSocket views.

- [ ] **1. Add `test_create_probe_metadata_contract`** alongside `test_api_crud_and_probe`. Use its temporary TestClient and ApiFakeClient, consume the initial `/ws` snapshot, and set `meta` to the JSON result of probing `url = "https://twitch.tv/alice"`. Assert the original timestamp and every field survive.

```python
payload = dict(url=url, name="My channel", quality="720p", channel_number=42)
response = client.post("/api/streams", json={**payload, "last_metadata": meta})
assert response.status_code == 201
view = response.json()
assert view["last_metadata"] == meta
assert all(view[k] == v for k, v in payload.items())
assert ws.receive_json() == {"type": "stream_updated", "stream": view}
assert client.get("/api/streams").json() == [view]
```

- [ ] **2. Add `test_create_probe_metadata_optional`** with fresh stores per case. For omitted and explicit null expect `view["last_metadata"] is None`. For `{"plugin": "twitch", "available_qualities": []}` assert null author, title, category and source ID. For `{"title": "Missing plugin"}` assert `response.status_code == 422` and `client.get("/api/streams").json() == []`.
- [ ] **3. Add `test_create_probe_metadata_restart`** using the lifecycle in `test_startup_loads_favorites_without_probing_and_persists_crud`. Supply `StreamMetadata(plugin="twitch", id="source", title="Preview", category="News", available_qualities=["best"])` as `meta`. Use separate FakeClients before and after restart.

```python
assert created.id != meta.id
assert (await store.load()).streams[0].last_metadata == meta
assert mgr2.get_stream(created.id).last_metadata == meta
assert client.probe_calls == client2.probe_calls == []
assert client.open_calls == client2.open_calls == 0
```

- [ ] **4. Exercise replacement** in that test. Assert `(await mgr2.update_stream(created.id, UpdateStreamRequest(name="Mine"))).last_metadata == meta`. After `fresh = await mgr2.probe_stream(created.id)` assert `fresh.last_metadata != meta` and `(await store.load()).streams[0].last_metadata == fresh.last_metadata`. Updating to another URL must return `last_metadata is None`.
- [ ] **5. Extend `test_colliding_channel_create_publishes_only_after_save`** with metadata on the new channel 200. Keep `assert during == [[200, 201]]` and assert `ws.events[-1]["streams"][0]["last_metadata"] == meta.model_dump(mode="json")` and `(await store.load()).streams[0].last_metadata == meta`.
- [ ] **6. Verify red** with `uv run pytest tests/test_api_and_ws.py tests/test_manager.py -k 'create_probe_metadata or colliding_channel_create'`. Currently the extra field is ignored and malformed metadata succeeds.
- [ ] **7. Extend only CreateStreamRequest** in `models.py` with `last_metadata: StreamMetadata | None = None`. Reuse existing schema validation.
- [ ] **8. Initialize the new _StreamEntry** in `manager.py` with `last_metadata=req.last_metadata`. Preserve ID generation, name fallback, requested quality and channel, offline defaults, save-before-publish and rollback. Leave the existing route, storage and startup paths intact.
- [ ] **9. Verify green** with `uv run pytest tests/test_api_and_ws.py tests/test_manager.py tests/test_config_and_store.py` including legacy state, save failures and viewer refresh.

### Task 2: Bind Add Favorite previews to the current request

**Files:** Modify `frontend/src/components/FavoriteModal.tsx`. Test in `frontend/src/test/FavoriteModal.test.tsx`.

**Interfaces:** `handleProbe(): Promise<void>` consumes `probeUrl({ url: trimmed }): Promise<StreamMetadata>`. Provide `getCreateMetadata(trimmedUrl: string): StreamMetadata | null` inside the modal for Task 3. Keep Edit's existing local preview and shared quality helpers.

- [ ] **1. Add `ignores obsolete probes`** using manually resolved/rejected promises, Testing Library `act` and `rerender`. Start A, change to B and start B. Settle A both ways while B waits and again in separate cases after B succeeds. Reject B before a late A success in another case and assert `expect(screen.getByRole("alert")).toHaveTextContent("B failed")`. Use distinct titles and qualities. Repeat for A → B → A and close/reopen on A. Check the following for the successful B case at the corresponding boundaries.

```tsx
expect(probeButton).toBeDisabled() // B pending after A settles
expect(screen.queryByRole("alert")).toBeNull()
expect(screen.queryByText("Title A")).toBeNull()
expect(await screen.findByText("Title B")).toBeVisible()
expect(nameInput).toHaveValue("Author B")
expect(screen.queryByRole("option", { name: "480p" })).toBeNull() // A only
```

- [ ] **2. Add `keeps manual name and current preview`**. Type “Mine” during Probe. Assert `expect(nameInput).toHaveValue("Mine")` after success. Retry the same URL and reject. Assert `expect(screen.getByText("Title A")).toBeVisible()` and the current error is visible. With an initially blank name test whitespace author → title and both missing → blank. With null author, title and category assert `expect(nameInput).toHaveValue("")` and only the plugin badge in a fresh modal. For empty qualities assert `expect(Array.from(qualitySelect.options, o => o.value)).toEqual(["best", "worst"])`.
- [ ] **3. Verify red** with `npm --prefix frontend test -- src/test/FavoriteModal.test.tsx`. Today a pending A blocks B and a stale closure can overwrite the name.
- [ ] **4. Track Add request identity** in `FavoriteModal.tsx`. Implement `invalidateAddProbe(): void` using a monotonic ref. Advance it on Add session boundaries and each actual trimmed URL change, release obsolete busy state and clear preview and probe feedback. Keep name and selected quality on URL edits. Preserve the preview for whitespace-only changes. Use existing `buildQualityOptions` to drop obsolete options.
- [ ] **5. Guard Add completions** in `handleProbe`. Capture a new generation and trimmed URL at each start. Gate success, error and finally on the current generation, including after dismissal. Retain the previous successful result through same-URL retries. On success associate the URL with `probedMetadata`, use the latest name via a functional update and preserve `resolveSupportedQuality`. Implement the getter by exact trimmed string equality. Keep Edit independent.
- [ ] **6. Verify green** by repeating step 3 including TV focus and Edit tests.

### Task 3: Submit the matching preview and prove persistence in both modes

**Files:** Modify `frontend/src/api/types.ts` and `frontend/src/components/FavoriteModal.tsx`. Test in `frontend/src/test/FavoriteModal.test.tsx`, `frontend/src/test/StandardDashboard.test.tsx` and `frontend/e2e/app.spec.ts`.

**Interfaces:** `submitFavorite(): Promise<void>` uses Task 2's getter and `createStream(payload: CreateStreamRequest): Promise<StreamView>` from `frontend/src/api/client.ts`. Its existing JSON serialization reaches Task 1 unchanged.

- [ ] **1. Update both exact create assertions** using the existing second YouTube and NewsChannel probe fixtures respectively. Reuse the full mock results as expected values. In the modal test retain the original name assertion.

```tsx
expect(api.createStream).toHaveBeenCalledWith({
  name: "FirstAuthor", url: "https://youtube.com/@second",
  quality: "best", last_metadata: secondMetadata,
})
```

- [ ] **2. Add `submits only the matching successful preview`** for Standard and TV. For A pending → B successful → late A, assert `expect(api.createStream).toHaveBeenCalledWith({url: b, name: "Mine", quality: "best", last_metadata: metaB})`. Repeat with same-B retry pending or failed and surrounding whitespace. Verify a successful retry replaces B's snapshot. Preserve optional channel number when entered.
- [ ] **3. Add `saves without a current preview`** for skipped, failed and pending first probe, delayed A → unprobed B, A → B → A, and changes to path, query or fragment individually. Assert `expect(api.createStream).toHaveBeenCalledWith({url: currentUrl, name: "Mine", quality: "best"})`. After settling pending calls assert `expect(api.createStream).toHaveBeenCalledTimes(1)` and `expect(api.updateStream).not.toHaveBeenCalled()`. In Edit probe successfully and assert `expect(vi.mocked(api.updateStream).mock.calls[0][1]).not.toHaveProperty("last_metadata")`.
- [ ] **4. Add Playwright test `favorite probe survives restart`** using `startE2eServer(port, dataDir)` and the existing desktop/webOS contexts and temporary directory cleanup. Capture the probe response for `https://twitch.tv/e2echan`, fill “Mine”, select `720p60` and save. Count POST paths from before Probe. Before any Watch or Refresh, check both pages, reload, then restart on the same directory and check again. Read `listed` from GET /api/streams at each checkpoint. Reopen Edit and verify badges and options. After closing Edit, add a second favorite via the API with a custom name and only plugin in its metadata. Focus it on TV and check the URL fallback on both pages with `await expect(page.getByText(secondUrl, {exact: true})).toBeVisible()`. Count only the original UI submission in `posts`.

```ts
expect(posts).toEqual(["/api/probe", "/api/streams"])
expect(listed[0]).toMatchObject({url, name: "Mine", quality: "720p60", last_metadata: probe})
expect(listed[0].last_metadata).toEqual(probe)
await expect(page1.getByRole("heading", {name: "Mine"})).toBeVisible()
await expect(page2.getByRole("heading", {name: "Mine"})).toBeVisible()
for (const page of [page1, page2])
  await expect(page.getByText("E2E Live Test Stream", {exact: true})).toBeVisible()
for (const label of ["twitch", "e2echan", "Testing"])
  await expect(dialog.getByText(label, {exact: true})).toBeVisible()
await expect(dialog.getByLabel("Quality").locator("option")).toHaveText(["1080p60", "720p60", "best", "worst"])
```

- [ ] **5. Verify red** with `npm --prefix frontend test -- src/test/FavoriteModal.test.tsx src/test/StandardDashboard.test.tsx`. Matching creates currently omit metadata.
- [ ] **6. Extend CreateStreamRequest** in `types.ts` with `last_metadata?: StreamMetadata | null`. Leave `UpdateStreamRequest` unchanged.
- [ ] **7. In submitFavorite**, capture the getter result at submission. Include `last_metadata` only in the create branch when present. Preserve the common form payload and channel logic. Never await a probe or issue a second write. Leave Edit on `updateStream(stream.id, payload)`.
- [ ] **8. Verify green** with `npm --prefix frontend test` and `npm --prefix frontend run typecheck`. Require all suites including Quick Play and TV to pass.
- [ ] **9. Verify integration** with `npm --prefix frontend run build && npm --prefix frontend run test:e2e`. Require the new restart case and existing playback and navigation scenarios to pass.
- [ ] **10. Check regressions** with `uv run pytest`, `uv run ruff check src tests`, `npm --prefix frontend run lint` and `npm --prefix frontend run format:check`. Expect zero failures.
