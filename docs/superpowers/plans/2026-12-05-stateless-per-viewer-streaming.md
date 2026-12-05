# Stateless Per-Viewer Streaming Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove started/stopped stream sessions and `StreamBroadcaster` so every HTTP media viewer opens its own Streamlink session directly, with per-viewer quality selection in `VideoPlayer`, live Dashboard `viewer_count`, Quick Play phone-to-TV handoff, and terminal offline detection with a 5-attempt retry cap.

**Architecture:** `StreamManager` becomes a lightweight bookmark/ephemeral-entry store and active `ViewerSession` tracker (no `desired_state`, `runtime_state`, startup restore probing, or 1-to-N fan-out). `GET /streams/{stream_id}/stream.ts?quality=...` opens `OpenedStream` before sending HTTP headers, maps terminal errors to unambiguous HTTP status codes (`400`/`404`/`410`/`422`), streams directly through `DirectMpegTsPipeline(opened, stop_event)`, and wraps the response in `_ManagedStreamingResponse` so `OpenedStream.close()` and `viewer_count` decrement always run. `VideoPlayer` adds an in-player quality picker, stops immediately on terminal HTTP codes (or a single `/probe` on first native `<video>` error), and caps transient retries at 5 attempts.

**Tech Stack:** Python 3.12 (`uv`), FastAPI, Pydantic v2, `pydantic-settings`, Streamlink Python API, `pytest` / `pytest-asyncio` / `httpx` / `ruff`; React 19, TypeScript, Mantine v8, `lucide-react`, `mpegts.js`, Vite (`target: "chrome68"`), Vitest + RTL, Playwright, `oxlint` / `oxfmt`.

**Spec:** [docs/superpowers/specs/2026-12-05-stateless-per-viewer-streaming-design.md](file:///home/arjones/dev/streamlink-web/docs/superpowers/specs/2026-12-05-stateless-per-viewer-streaming-design.md)

## Global Constraints

- Zero leaked Streamlink descriptors, worker threads, or `ffmpeg` muxing subprocesses: every opened `OpenedStream` must call `.close()` on viewer disconnect, pre-body ASGI abort, timeout/cancel during `open_stream()`, stream delete, error, or app shutdown.
- Single Streamlink resolution on the happy watch path: never call `/probe` before `/stream.ts` in `mpegts.js` mode or during `POST /api/quick-play`.
- Backward-compatible persistence: legacy `data/config.json` (with removed broadcaster keys) and `data/state.json` (with `desired_state`) must load cleanly without backup/data loss.
- LG webOS 5 / Chromium 68 compatibility: keep `target: "chrome68"`, `mpegts.js` config (`liveBufferLatencyChasing: false`, `autoCleanupSourceBuffer: true`, `30s`/`15s` backward cleanup), bottom-docked player controls/banners (`bottom >= 88px`, `left/right >= 32px`, never anchored to `top: 0`), and TV remote key handling (`Enter`, `Escape`, `MediaPlay`, `MediaPause`, `MediaPlayPause`, `MediaStop`).
- Non-disruptive edits: editing a favorite's `name`, default `quality`, or `url` must not disconnect active viewers or reset an active viewer's `selectedQuality`.
- Exact terminal HTTP codes on `GET /streams/{stream_id}/stream.ts`: `404` missing stream, `400` no plugin / invalid input, `410` offline, `422` quality unavailable, `504` open timeout, `502` probe/open failure, `503` server shutting down.
- Bounded frontend retries: `MAX_RECONNECT_ATTEMPTS = 5` (`1s → 2s → 4s → 8s → 15s`), resetting after `10s` of healthy advancing playback; `window` `"online"` auto-retries transient/exhausted failures only (never terminal `offline`/`quality_unavailable`/`unsupported`/`not_found`).

## Review Focus

1. **Timeout or client disconnect while `open_stream()` is still blocking in a worker thread:** a late-finishing worker thread must close its `OpenedStream` immediately via a `cancel_flag` instead of leaking the descriptor/ffmpeg process -> pinned in Task 3 (`test_open_viewer_stream_timeout_and_cancel_close_late_opened_stream`).
2. **Client disconnects after `open_viewer_stream()` succeeds but before Starlette iterates the response body generator:** `_ManagedStreamingResponse` must still call `viewer.aclose()`, closing `OpenedStream` and decrementing `viewer_count` to `0` -> pinned in Task 4 (`test_media_pre_body_disconnect_still_closes_viewer_and_resets_count`).
3. **Stream deleted or server shut down while `open_stream()` is in flight:** when the worker returns, `StreamManager` must detect deletion/shutdown, close `OpenedStream` off-loop, and refuse registration -> pinned in Task 3 (`test_open_viewer_stream_closes_opened_if_deleted_or_shutdown_mid_open`).
4. **WebSocket pushes updated `last_metadata` or another device edits a favorite's default `quality` while a viewer is watching:** `VideoPlayer` must not destroy/reload playback or overwrite the viewer's `selectedQuality` -> pinned in Task 6 (`does not reset playback or selectedQuality when favorite default quality or last_metadata updates over WebSocket`).
5. **Upgrading with existing `data/config.json` and `data/state.json` containing removed keys (`desired_state`, `idle_disconnect_grace_seconds`, etc.):** both files must load cleanly without triggering corrupt-file backup -> pinned in Task 1 (`test_legacy_config_and_state_files_load_cleanly_ignoring_removed_fields`).

---

## File Structure

| Path | Action | Responsibility |
| --- | --- | --- |
| `src/streamlink_web/config.py` | Modify | Remove broadcaster-only config fields; keep `extra="ignore"` |
| `src/streamlink_web/models.py` | Modify | Remove `DesiredState`, `RuntimeState`, `StartStreamRequest`, `error_message`, `CreateStreamRequest.start`; add `QuickPlayRequest.name` |
| `src/streamlink_web/streamlink_client.py` | Modify | Attach optional `metadata` to `QualityNotAvailableError` |
| `src/streamlink_web/pipelines/base.py` | Modify | Update `StreamPipeline.stream_chunks` to take pre-opened `OpenedStream` |
| `src/streamlink_web/pipelines/direct_ts.py` | Modify | Read directly from pre-opened `OpenedStream` with deterministic off-loop `close()` |
| `src/streamlink_web/broadcaster.py` | Delete | Removed 1-to-N broadcaster |
| `src/streamlink_web/manager.py` | Modify | Bookmark/ephemeral manager + `ViewerSession` lifecycle + cancellation-safe `open_viewer_stream()` + opportunistic metadata refresh |
| `src/streamlink_web/routes/api.py` | Modify | Remove `/start` and `/stop` endpoints |
| `src/streamlink_web/routes/media.py` | Modify | Accept `?quality=`, open before headers, map semantic HTTP status codes, wrap in `_ManagedStreamingResponse` |
| `frontend/src/api/types.ts` | Modify | Remove session state types/fields; add `QuickPlayRequest.name` |
| `frontend/src/api/client.ts` | Modify | Remove `startStream` and `stopStream` |
| `frontend/src/components/streamHelpers.ts` | Modify | Remove `STATE_COLOR_MAP` |
| `frontend/src/components/StreamCard.tsx` | Modify | Direct Watch card with live `viewer_count`, default quality picker, refresh/edit/delete |
| `frontend/src/components/Dashboard.tsx` | Modify | Quick Play strip with Watch / Save as Favorite / Remove (via `deleteStream`) |
| `frontend/src/components/FavoriteModal.tsx` | Modify | Remove "Start stream immediately" checkbox |
| `frontend/src/components/QuickPlayBar.tsx` | Modify | Pass probed author/title as optional `name` when Inspect was used |
| `frontend/src/components/playerRecovery.ts` | Modify | Add `MAX_RECONNECT_ATTEMPTS = 5`, `TerminalPlayerError`, `classifyMpegtsError()`, `classifyNativeProbeError()`, `classifyNativeProbeQuality()` |
| `frontend/src/components/VideoPlayer.tsx` | Modify | Per-viewer quality selector (`?quality=`), terminal error overlay (with inline quality picker on `422`), 5-attempt cap, native `<video>` single-probe check |
| `frontend/src/App.tsx` | Modify | Preserve `?quality=` query param on `/watch/:id` routes and update missing-stream copy |
| `tests/test_broadcaster.py` | Delete | Removed broadcaster tests |
| `tests/test_*.py`, `tests/e2e_server.py`, `frontend/src/test/*`, `frontend/e2e/app.spec.ts`, `README.md` | Modify | Updated unit, integration, E2E tests, and documentation |

---

### Task 1: Simplify config, Pydantic models, and `QualityNotAvailableError.metadata`

**Files:**
- Modify: `src/streamlink_web/config.py:11-28`
- Modify: `src/streamlink_web/models.py:15-134`
- Modify: `src/streamlink_web/streamlink_client.py:33-41,181-195`
- Test: `tests/test_config_and_store.py`
- Test: `tests/test_streamlink_client.py`

**Interfaces:**
- Consumes: Existing `StateStore`, `StreamMetadata`, `RealStreamlinkClient._resolve_streams`
- Produces:
  - `AppConfig` (fields: `host`, `port`, `data_dir`, `default_pipeline`, `default_quality`, `probe_timeout_seconds`, `streamlink_options`, `plugin_dirs`)
  - `PersistedStream(id, name, url, quality="best", pipeline="direct_ts", last_metadata=None)`
  - `StreamView(id, name, url, quality, pipeline, is_favorite, viewer_count, stream_url="", player_mode, last_metadata=None)`
  - `CreateStreamRequest(name=None, url, quality="best", pipeline="direct_ts")`
  - `QuickPlayRequest(url, quality=None, name=None)`
  - `QualityNotAvailableError(requested: str, available: list[str], metadata: StreamMetadata | None = None)` with `.metadata` attribute

- [ ] **Step 1: Write failing tests in `tests/test_config_and_store.py` and `tests/test_streamlink_client.py`**

Update `tests/test_config_and_store.py` to remove references to `StartStreamRequest`, `desired_state`, `runtime_state`, `CreateStreamRequest.start`, and removed broadcaster config fields, and add:

```python
@pytest.mark.asyncio
async def test_legacy_config_and_state_files_load_cleanly_ignoring_removed_fields(tmp_path):
    (tmp_path / "config.json").write_text(
        json.dumps(
            {
                "port": 8081,
                "idle_disconnect_grace_seconds": 10.0,
                "subscriber_queue_size": 256,
                "midstream_retry_attempts": 2,
                "midstream_retry_delay_seconds": 1.0,
            }
        ),
        encoding="utf-8",
    )
    cfg = load_config(data_dir=tmp_path)
    assert cfg.port == 8081
    assert not hasattr(cfg, "idle_disconnect_grace_seconds")
    assert not hasattr(cfg, "subscriber_queue_size")
    assert not hasattr(cfg, "midstream_retry_attempts")
    assert not hasattr(cfg, "midstream_retry_delay_seconds")

    state_path = tmp_path / "state.json"
    state_path.write_text(
        json.dumps(
            {
                "version": 1,
                "streams": [
                    {
                        "id": "s1",
                        "name": "Legacy",
                        "url": "https://twitch.tv/legacy",
                        "quality": "1080p60",
                        "pipeline": "direct_ts",
                        "desired_state": "running",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    store = StateStore(state_path)
    loaded = await store.load()
    assert len(loaded.streams) == 1
    assert loaded.streams[0].id == "s1"
    assert not hasattr(loaded.streams[0], "desired_state")
    assert list(tmp_path.glob("state.json.corrupt.*")) == []

    # Re-saving drops legacy desired_state cleanly
    await store.save(loaded)
    resaved = json.loads(state_path.read_text(encoding="utf-8"))
    assert "desired_state" not in resaved["streams"][0]
```

Also assert in `test_models_trim_urls_and_compute_stream_view_defaults` that `QuickPlayRequest(url=" https://twitch.tv/a ", name="  Chan  ")` trims `url` and `name`, and blank `name="   "` normalizes to `None`.

In `tests/test_streamlink_client.py::test_open_stream_validates_quality_and_closes_idempotently`, add assertions:
```python
    assert exc.value.metadata is not None
    assert exc.value.metadata.plugin == "twitch"
    assert exc.value.metadata.available_qualities == ["720p", "best"]
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `uv run pytest tests/test_config_and_store.py tests/test_streamlink_client.py -v`
Expected: FAIL (`hasattr(cfg, "idle_disconnect_grace_seconds")` is True, `StreamView` missing required `desired_state`/`runtime_state`, `QualityNotAvailableError` has no `metadata`).

- [ ] **Step 3: Implement changes in `config.py`, `models.py`, and `streamlink_client.py`**

- `src/streamlink_web/config.py`: remove `idle_disconnect_grace_seconds`, `subscriber_queue_size`, `midstream_retry_attempts`, `midstream_retry_delay_seconds` from `AppConfig`.
- `src/streamlink_web/models.py`: remove `DesiredState`, `RuntimeState`, `StartStreamRequest`, `PersistedStream.desired_state`, `StreamView.desired_state`, `StreamView.runtime_state`, `StreamView.error_message`, `CreateStreamRequest.start`; add `name: OptionalNameStr = None` to `QuickPlayRequest`.
- `src/streamlink_web/streamlink_client.py`: update `QualityNotAvailableError.__init__(self, requested: str, available: list[str], metadata: StreamMetadata | None = None)` to set `self.metadata = metadata`, and pass `metadata=metadata` when raising in `RealStreamlinkClient.open_stream()`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `uv run pytest tests/test_config_and_store.py tests/test_streamlink_client.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/streamlink_web/config.py src/streamlink_web/models.py src/streamlink_web/streamlink_client.py tests/test_config_and_store.py tests/test_streamlink_client.py
git commit -m "refactor: simplify config/models for stateless streaming and attach metadata to QualityNotAvailableError"
```

---

### Task 2: Update `StreamPipeline` and `DirectMpegTsPipeline` to accept pre-opened `OpenedStream`

**Files:**
- Modify: `src/streamlink_web/pipelines/base.py:11-26`
- Modify: `src/streamlink_web/pipelines/direct_ts.py:123-249`
- Test: `tests/test_pipelines.py`

**Interfaces:**
- Consumes: `OpenedStream` from `streamlink_web.streamlink_client`
- Produces:
  - `StreamPipeline.stream_chunks(self, opened: OpenedStream, stop_event: threading.Event) -> AsyncIterator[bytes]`
  - `DirectMpegTsPipeline.stream_chunks(self, opened: OpenedStream, stop_event: threading.Event) -> AsyncIterator[bytes]`

- [ ] **Step 1: Update `tests/test_pipelines.py` for pre-opened `OpenedStream` contract**

Update all `pipeline.stream_chunks(lambda: opened, stop_event)` calls to `pipeline.stream_chunks(opened, stop_event)`, update `CustomFfmpegPipeline.stream_chunks(self, opened, stop_event)`, remove the `failing_open` / `slow_open` cases (opening now happens in `StreamManager`), and add:

```python
@pytest.mark.asyncio
async def test_direct_mpegts_pipeline_closes_opened_when_stop_event_already_set() -> None:
    closed = threading.Event()

    class SimpleIO:
        def read(self, size: int = 65536) -> bytes:
            return make_ts_packet(1)

        def close(self) -> None:
            closed.set()

    meta = StreamMetadata(plugin="test", available_qualities=["best"])
    opened = OpenedStream(SimpleIO(), meta, "best")
    pipeline = DirectMpegTsPipeline()
    stop_event = threading.Event()
    stop_event.set()

    chunks = [chunk async for chunk in pipeline.stream_chunks(opened, stop_event)]
    assert chunks == []
    assert closed.is_set()
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `uv run pytest tests/test_pipelines.py -v`
Expected: FAIL (`TypeError: 'OpenedStream' object is not callable` / `closed.is_set()` is False when `stop_event` is pre-set).

- [ ] **Step 3: Implement pre-opened `OpenedStream` signature in `pipelines/base.py` and `pipelines/direct_ts.py`**

- In `src/streamlink_web/pipelines/base.py`: change `stream_chunks(self, opened: OpenedStream, stop_event: threading.Event) -> AsyncIterator[bytes]`.
- In `src/streamlink_web/pipelines/direct_ts.py`: change `stream_chunks(self, opened: OpenedStream, stop_event: threading.Event) -> AsyncIterator[bytes]`. If `stop_event.is_set()` on entry, still close `opened` off-loop (`await asyncio.shield(asyncio.create_task(asyncio.to_thread(opened.close)))`) before returning. Remove `open_fn()` inside `reader_worker()` and read directly from `opened`, keeping `close_opened(wait=...)` idempotent and off the event loop in `finally`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `uv run pytest tests/test_pipelines.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/streamlink_web/pipelines/base.py src/streamlink_web/pipelines/direct_ts.py tests/test_pipelines.py
git commit -m "refactor: pass pre-opened OpenedStream into StreamPipeline.stream_chunks"
```

---

### Task 3: Refactor `StreamManager` to stateless per-viewer sessions and delete `StreamBroadcaster`

**Files:**
- Delete: `src/streamlink_web/broadcaster.py`
- Delete: `tests/test_broadcaster.py`
- Modify: `src/streamlink_web/manager.py`
- Modify: `tests/test_manager.py`

**Interfaces:**
- Consumes:
  - `AppConfig`, `PersistedStream`, `StreamView`, `CreateStreamRequest`, `UpdateStreamRequest`, `QuickPlayRequest` (Task 1)
  - `QualityNotAvailableError.metadata` (Task 1)
  - `StreamPipeline` / `PipelineRegistry` (Task 2)
- Produces:
  - `ViewerSession`: dataclass/class exposing `.opened: OpenedStream`, `.pipeline: StreamPipeline`, `.stop_event: threading.Event`, and idempotent `async def aclose(self) -> None`
  - `StreamManager`:
    - `async def startup(self) -> None`
    - `async def shutdown(self) -> None`
    - `def list_streams(self) -> list[StreamView]`
    - `def get_stream(self, stream_id: str) -> StreamView | None`
    - `async def probe_url(self, url: str) -> StreamMetadata`
    - `async def probe_stream(self, stream_id: str) -> StreamView`
    - `async def create_favorite(self, req: CreateStreamRequest) -> StreamView`
    - `async def update_stream(self, stream_id: str, req: UpdateStreamRequest) -> StreamView`
    - `async def delete_stream(self, stream_id: str) -> None`
    - `async def quick_play(self, req: QuickPlayRequest) -> StreamView`
    - `async def open_viewer_stream(self, stream_id: str, quality: str | None = None) -> ViewerSession`

- [ ] **Step 1: Delete `tests/test_broadcaster.py` and rewrite `tests/test_manager.py` for stateless per-viewer behavior**

Include tests covering:
- `test_connection_manager_connect_broadcast_prune_and_disconnect` (kept)
- `test_startup_loads_favorites_without_probing_and_persists_crud`: verifies `startup()` calls `probe()` 0 times and `open_stream()` 0 times; `create_favorite()`, `update_stream()`, `delete_stream()` persist and broadcast.
- `test_quick_play_is_ephemeral_skips_probe_and_promotes_or_deletes`: verifies `quick_play(QuickPlayRequest(url="https://twitch.tv/temp"))` makes 0 `probe()` calls, sets `is_favorite=False` and hostname default name (or explicit `req.name` when provided), is not persisted, can be promoted via `update_stream(..., is_favorite=True)`, and is removed via `delete_stream()` emitting `stream_deleted`.
- `test_open_viewer_stream_tracks_concurrent_different_qualities_and_refreshes_metadata`: opens 2 `ViewerSession`s on the same stream with `quality="1080p60"` and `quality="720p"` (and default quality when `None`), asserts `viewer_count == 2`, `entry.last_metadata` refreshed & persisted, auto-generated ephemeral name updated from `opened.metadata.author`, and `aclose()` is idempotent and decrements `viewer_count` to `1` then `0` over WS.
- `test_open_viewer_stream_updates_metadata_on_quality_not_available`: when `open_stream()` raises `QualityNotAvailableError("4k", ["720p", "best"], metadata=meta)`, asserts exception propagates AND `entry.last_metadata` is updated and broadcast via WS while `viewer_count` stays `0`.
- `test_open_viewer_stream_timeout_and_cancel_close_late_opened_stream`: *(Review Focus #1)* gates `open_stream()` in a worker thread; verifies (a) `probe_timeout_seconds=0.05` raises `TimeoutError`, and when gate releases late, `OpenedStream.close()` is called automatically; (b) cancelling the awaiting `open_viewer_stream` task raises `CancelledError`, and when gate releases late, `OpenedStream.close()` is called automatically and `viewer_count == 0`.
- `test_open_viewer_stream_closes_opened_if_deleted_or_shutdown_mid_open`: *(Review Focus #3)* gates `open_stream()`; deletes the stream (and separately calls `shutdown()`) while `open_stream()` is running; releases gate; verifies `KeyError` / `RuntimeError` is raised, `OpenedStream.close()` is called, and no viewer remains registered.
- `test_update_stream_does_not_disconnect_active_viewers_while_delete_and_shutdown_do`: verifies `update_stream()` on `name`, `quality`, and `url` leaves active `ViewerSession`s open (`stop_event` unset, `closed` False), clears `last_metadata` when `url` changes, whereas `delete_stream()` and `shutdown()` set `stop_event` and close `OpenedStream` immediately.
- `test_create_favorite_rolls_back_on_persist_failure_and_serializes_delete` (adapted without `start`/broadcaster).
- `test_concurrent_favorite_persistence_does_not_lose_updates` (adapted without `start`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `uv run pytest tests/test_manager.py -v`
Expected: FAIL (`StreamManager` has no `open_viewer_stream`, still expects `start_stream`/broadcaster).

- [ ] **Step 3: Delete `src/streamlink_web/broadcaster.py` and implement refactored `StreamManager` in `src/streamlink_web/manager.py`**

Key implementation details:
- Remove `StreamBroadcaster` import, `start_stream`, `stop_stream`, `get_broadcaster`, `_create_broadcaster`, `_restore_entry`, `_validate_quality`.
- `_StreamEntry`: `id`, `name`, `url`, `quality`, `pipeline`, `is_favorite`, `last_metadata`, `name_is_auto: bool = False`, `lock: asyncio.Lock`, `active_viewers: set[ViewerSession]`.
- Cancellation-safe thread open helper inside `open_viewer_stream()`:
```python
cancel_flag = threading.Event()

def _open_with_cancel() -> OpenedStream | None:
    stream = self._client.open_stream(url, target_quality)
    if cancel_flag.is_set():
        with suppress(Exception):
            stream.close()
        return None
    return stream

try:
    opened = await asyncio.wait_for(
        asyncio.to_thread(_open_with_cancel),
        timeout=self._config.probe_timeout_seconds,
    )
except (TimeoutError, asyncio.CancelledError):
    cancel_flag.set()
    raise
```
- `ViewerSession.aclose()` must be idempotent (guarded by `_closed` bool): immediately sets `stop_event.set()`, removes `self` from `entry.active_viewers`, runs `await asyncio.shield(asyncio.create_task(asyncio.to_thread(self.opened.close)))`, and broadcasts the updated `StreamView` via a shielded task if `self._entries.get(entry.id) is entry` and not shutting down.
- If `self._persist()` raises while updating `last_metadata` inside `open_viewer_stream()`, call `await viewer.aclose()` before re-raising so `OpenedStream` never leaks and `viewer_count` returns to its previous value.
- `shutdown()` sets `self._shutting_down = True`, snapshots all active `ViewerSession`s across `self._entries.values()`, and awaits `asyncio.gather(*(v.aclose() for v in viewers), return_exceptions=True)`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `uv run pytest tests/test_manager.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git rm src/streamlink_web/broadcaster.py tests/test_broadcaster.py
git add src/streamlink_web/manager.py tests/test_manager.py
git commit -m "refactor: replace StreamBroadcaster and session states with per-viewer ViewerSession tracking"
```

---

### Task 4: Refactor REST API and media routes with semantic HTTP status codes and `_ManagedStreamingResponse`

**Files:**
- Modify: `src/streamlink_web/routes/api.py`
- Modify: `src/streamlink_web/routes/media.py`
- Test: `tests/test_api_and_ws.py`

**Interfaces:**
- Consumes: `StreamManager.open_viewer_stream(stream_id, quality=None) -> ViewerSession`, `ViewerSession.aclose()`, `StreamPipeline.stream_chunks(opened, stop_event)` (Tasks 2–3)
- Produces:
  - REST endpoints: `GET /api/health`, `POST /api/probe`, `GET /api/streams`, `POST /api/streams`, `PATCH /api/streams/{stream_id}`, `DELETE /api/streams/{stream_id}`, `POST /api/streams/{stream_id}/probe`, `POST /api/quick-play` (no `/start` or `/stop`)
  - Media endpoint: `GET /streams/{stream_id}/stream.ts?quality=<optional>` returning `200 video/mp2t` or `400` / `404` / `410` / `422` / `502` / `503` / `504`

- [ ] **Step 1: Update `tests/test_api_and_ws.py` for stateless routes, semantic HTTP codes, and ASGI cleanup**

Update existing tests (removing `/start`, `/stop`, `409`, `start=True`, `runtime_state`, `error_message` checks) and add tests covering:
- `test_rest_lifecycle_media_headers_quality_query_and_ws_events`: creates favorite → immediately streams `GET /streams/{id}/stream.ts?quality=720p` without starting → verifies `200`, `video/mp2t`, CORS/no-cache/nosniff headers, `0x47` 188-byte alignment, and that `open_stream` received `quality="720p"`; verifies removed `/start` and `/stop` routes return `404`.
- `test_media_semantic_http_status_codes_and_422_metadata_refresh`: verifies `GET /streams/{id}/stream.ts` returns:
  - `404` for unknown stream ID
  - `400` for `NoPluginFoundError`
  - `410` for `StreamOfflineError`
  - `422` for `QualityNotAvailableError` (and verifies `last_metadata.available_qualities` was refreshed and broadcast over WS)
  - `504` for `TimeoutError` (open timeout)
  - `502` for `StreamProbeError`
  - `503` when manager is shutting down (`RuntimeError`)
- `test_delete_stream_terminates_active_http_viewer` (replaces `test_stop_stream_terminates_active_http_viewer`): deleting stream closes active viewer's `OpenedStream` and ends the HTTP response cleanly.
- `test_midstream_upstream_error_closes_http_cleanly_and_resets_viewer_count`: stream yields one chunk then raises `OSError` mid-stream; HTTP response finishes cleanly without unhandled exception, `OpenedStream.close()` runs, and `viewer_count` returns to `0`.
- `test_media_pre_body_disconnect_still_closes_viewer_and_resets_count`: *(Review Focus #2)* invokes raw ASGI `app(scope, receive, send)` where `send` raises `ClientDisconnect` / `OSError` on `http.response.start` (before `chunk_generator` ever runs) AND another case where `request.is_disconnected()` returns `True` immediately after `open_viewer_stream()` finishes; verifies `OpenedStream.close()` was called and `viewer_count == 0`.
- `test_media_viewer_disconnect_decrements_viewer_count` and `test_http_disconnect_while_ws_broadcast_yields_still_delivers_viewer_count_zero` (adapted without `start=True`).
- `test_quick_play_creates_ephemeral_and_delete_removes_it`: `POST /api/quick-play` with optional `name`, then `DELETE /api/streams/{qp_id}` returns `204` and subsequent `GET /streams/{qp_id}/stream.ts` returns `404`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `uv run pytest tests/test_api_and_ws.py -v`
Expected: FAIL (`media.py` still calls removed `manager.get_broadcaster`, `api.py` still imports removed `StartStreamRequest`).

- [ ] **Step 3: Implement refactored `src/streamlink_web/routes/api.py` and `src/streamlink_web/routes/media.py`**

- In `src/streamlink_web/routes/api.py`: remove `StartStreamRequest` import and the `start_stream` / `stop_stream` route handlers.
- In `src/streamlink_web/routes/media.py`:
  - Define `_ManagedStreamingResponse(StreamingResponse)` holding `viewer: ViewerSession`:
```python
class _ManagedStreamingResponse(StreamingResponse):
    def __init__(self, viewer: ViewerSession, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._viewer = viewer

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self._viewer.aclose()
```
  - In `stream_media(stream_id: str, request: Request, quality: str | None = None) -> Response`:
    - Call `await manager.open_viewer_stream(stream_id, quality=quality)`, translating `KeyError`→`404`, `(ValueError, NoPluginFoundError)`→`400`, `StreamOfflineError`→`410`, `QualityNotAvailableError`→`422`, `TimeoutError`→`504`, `StreamProbeError`→`502`, `RuntimeError`→`503`.
    - If `await request.is_disconnected()`: `await viewer.aclose()` and return `Response(status_code=status.HTTP_204_NO_CONTENT)`.
    - In `chunk_generator()`: iterate `viewer.pipeline.stream_chunks(viewer.opened, viewer.stop_event)` inside `contextlib.aclosing(...)`, catching non-cancel `Exception` with debug/warning log so mid-stream upstream failures end the HTTP chunked response cleanly while `_ManagedStreamingResponse.__call__`'s `finally` guarantees `await viewer.aclose()`.

- [ ] **Step 4: Run full backend test suite + linter**

Run: `uv run pytest -v && uv run ruff check src tests`
Expected: All backend tests PASS, 0 ruff errors.

- [ ] **Step 5: Commit**

```bash
git add src/streamlink_web/routes/api.py src/streamlink_web/routes/media.py tests/test_api_and_ws.py
git commit -m "refactor: open Streamlink per HTTP viewer with semantic status codes and managed response cleanup"
```

---

### Task 5: Update frontend API types, client, helpers, and Dashboard/Favorite/QuickPlay UI

**Files:**
- Modify: `frontend/src/api/types.ts`
- Modify: `frontend/src/api/client.ts`
- Modify: `frontend/src/components/streamHelpers.ts`
- Modify: `frontend/src/components/StreamCard.tsx`
- Modify: `frontend/src/components/Dashboard.tsx`
- Modify: `frontend/src/components/FavoriteModal.tsx`
- Modify: `frontend/src/components/QuickPlayBar.tsx`
- Test: `frontend/src/test/client.test.ts`
- Test: `frontend/src/test/useStreamsSocket.test.tsx`
- Test: `frontend/src/test/Dashboard.test.tsx`

**Interfaces:**
- Consumes: Backend REST & WS schemas (Tasks 1 & 4)
- Produces:
  - `StreamView` (without `desired_state`, `runtime_state`, `error_message`)
  - `CreateStreamRequest` (without `start`)
  - `QuickPlayRequest` (`{ url: string; quality?: string | null; name?: string | null }`)
  - `client.ts` exports: `ApiError`, `getHealth`, `listStreams`, `createStream`, `updateStream`, `deleteStream`, `probeStream`, `probeUrl`, `quickPlay`
  - `Dashboard`, `StreamCard`, `FavoriteModal`, `QuickPlayBar`

- [ ] **Step 1: Update `client.test.ts`, `useStreamsSocket.test.tsx`, and `Dashboard.test.tsx` for stateless UI**

- `client.test.ts`: remove `startStream`, `stopStream`, `desired_state`, `runtime_state`, `error_message`, `start`; verify `quickPlay({ url, quality, name })`.
- `useStreamsSocket.test.tsx`: remove `desired_state`, `runtime_state`, `error_message` from `sampleStream`.
- `Dashboard.test.tsx`:
  - Remove `favStopped` Start/Stop assertions and errored Quick Play Restart test.
  - Assert every favorite card renders **Watch** directly (no **Start**, no **Stop**, no `running`/`stopped` status badge), displays live `{viewer_count} watching` badge, supports quality change, Refresh metadata, Edit, and Delete.
  - Assert **Quick Play** strip displays **Watch**, **Save as Favorite**, and **Remove** (clicking **Remove** calls `api.deleteStream("q1")`).
  - Assert `QuickPlayBar` passes probed `author` (or `title`) as `name` when Inspect was used before submitting Quick Play, and omits/nulls `name` when Inspect was not used.
  - Assert `FavoriteModal` does NOT render a *"Start stream immediately"* checkbox and calls `createStream` without `start`.

- [ ] **Step 2: Run updated frontend tests to verify they fail**

Run: `npm --prefix frontend test -- src/test/client.test.ts src/test/useStreamsSocket.test.tsx src/test/Dashboard.test.tsx`
Expected: FAIL (Start/Stop still rendered, `Remove` button missing, `Start stream immediately` still present).

- [ ] **Step 3: Implement updates in `types.ts`, `client.ts`, `streamHelpers.ts`, `StreamCard.tsx`, `Dashboard.tsx`, `FavoriteModal.tsx`, `QuickPlayBar.tsx`**

- `types.ts`: remove `DesiredState`, `RuntimeState`, `StartStreamRequest`, and removed `StreamView` / `CreateStreamRequest` fields; add `name?: string | null` to `QuickPlayRequest`.
- `client.ts`: remove `startStream`, `stopStream`, `StartStreamRequest`.
- `streamHelpers.ts`: remove `STATE_COLOR_MAP` and `RuntimeState` import.
- `StreamCard.tsx`: remove Start/Stop buttons, `runtime_state` badge, and `stream.error_message` alert; always show **Watch** button; highlight `viewer_count` badge (`color={stream.viewer_count > 0 ? "green" : "gray"}`, `variant={stream.viewer_count > 0 ? "light" : "outline"}`); keep quality `<Select>`, Refresh (`↻`), Edit, Delete, and local action `error` alert.
- `Dashboard.tsx`: rename section heading to `"Quick Play"`; remove `runtime_state` badge, `error_message`, Restart, and Stop; show **Watch**, **Save as Favorite**, and **Remove** (`deleteStream(stream.id)`).
- `FavoriteModal.tsx`: remove `startImmediately` state and checkbox; omit `start` from `createStream(...)`.
- `QuickPlayBar.tsx`: when submitting, pass `name: probedMetadata?.author?.trim() || probedMetadata?.title?.trim() || undefined` if Inspect populated metadata.

- [ ] **Step 4: Run frontend tests to verify they pass**

Run: `npm --prefix frontend test -- src/test/client.test.ts src/test/useStreamsSocket.test.tsx src/test/Dashboard.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/api/types.ts frontend/src/api/client.ts frontend/src/components/streamHelpers.ts frontend/src/components/StreamCard.tsx frontend/src/components/Dashboard.tsx frontend/src/components/FavoriteModal.tsx frontend/src/components/QuickPlayBar.tsx frontend/src/test/client.test.ts frontend/src/test/useStreamsSocket.test.tsx frontend/src/test/Dashboard.test.tsx
git commit -m "refactor(frontend): remove Start/Stop session UI and switch Quick Play to Remove"
```

---

### Task 6: Refactor `playerRecovery.ts`, `VideoPlayer.tsx`, and `App.tsx` for per-viewer quality, offline detection, and 5-attempt retry cap

**Files:**
- Modify: `frontend/src/components/playerRecovery.ts`
- Modify: `frontend/src/components/VideoPlayer.tsx`
- Modify: `frontend/src/App.tsx`
- Test: `frontend/src/test/playerRecovery.test.ts`
- Test: `frontend/src/test/VideoPlayer.test.tsx`
- Test: `frontend/src/test/App.test.tsx`

**Interfaces:**
- Consumes: `StreamView`, `probeStream`, `ApiError` (Task 5); `GET /streams/{id}/stream.ts?quality=...` semantic codes `400`/`404`/`410`/`422`/`502`/`503`/`504` (Task 4)
- Produces:
  - In `playerRecovery.ts`:
    - `export const MAX_RECONNECT_ATTEMPTS = 5;`
    - `export type TerminalErrorKind = "offline" | "quality_unavailable" | "unsupported" | "not_found" | "retry_exhausted";`
    - `export interface TerminalPlayerError { kind: TerminalErrorKind; headline: string; message: string; }`
    - `export function classifyMpegtsError(errorType: unknown, errorDetail: unknown, info: unknown, selectedQuality: string): TerminalPlayerError | null`
    - `export function classifyNativeProbeError(error: unknown): TerminalPlayerError | null`
    - `export function classifyNativeProbeQuality(availableQualities: readonly string[], selectedQuality: string): TerminalPlayerError | null`
  - In `VideoPlayer.tsx`:
    - `VideoPlayerProps`: `{ stream: StreamView; initialQuality?: string | null; onBack: () => void }`
    - Bottom controls bar (`player-controls`) includes per-viewer quality `<Select aria-label="Stream quality">` next to `Playback mode`
    - Centered terminal overlay displays `terminalError.headline`, `terminalError.message`, inline quality `<Select>` when `kind === "quality_unavailable"`, **Retry**, and **Back to Dashboard**

- [ ] **Step 1: Write failing tests in `playerRecovery.test.ts`, `VideoPlayer.test.tsx`, and `App.test.tsx`**

- `playerRecovery.test.ts`:
  - Assert `MAX_RECONNECT_ATTEMPTS === 5`.
  - Test `classifyMpegtsError` maps `HttpStatusCodeInvalid` codes `410` → `"offline"`, `422` → `"quality_unavailable"` (mentioning `selectedQuality`), `400` → `"unsupported"`, `404` → `"not_found"`, and returns `null` (retryable) for `502`, `503`, `504`, `-1`, or non-HTTP errors.
  - Test `classifyNativeProbeError` maps `ApiError` status `503`/`410` → `"offline"`, `400` → `"unsupported"`, `404` → `"not_found"`, and `502`/network errors → `null`.
  - Test `classifyNativeProbeQuality` returns `"quality_unavailable"` when `selectedQuality` is not `"best"`/`"worst"` and absent from `availableQualities`, and `null` otherwise.
- `VideoPlayer.test.tsx`:
  - Remove obsolete tests for `runtime_state: "stopped"` / `"error"` WS overlays and WS quality-change player recreation.
  - Update URL assertions: `mpegts.createPlayer` and native `<video src>` receive `/streams/s1/stream.ts?quality=1080p60` (or `initialQuality` if passed).
  - Add `allows per-viewer quality switching in player-controls without mutating favorite and guards Escape on quality dropdown`: selects `720p60` in `Stream quality` dropdown → recreates player with `/streams/s1/stream.ts?quality=720p60`, does NOT call `updateStream`, and pressing Escape while quality dropdown is expanded closes the dropdown without hiding `player-controls`.
  - Add `does not reset playback or selectedQuality when favorite default quality or last_metadata updates over WebSocket`: *(Review Focus #4)* rerenders with updated `stream.quality = "720p60"` and updated `stream.last_metadata.available_qualities` → asserts `createPlayerMock` stays at 1 call and quality selector still shows `"1080p60"`.
  - Add `stops immediately with zero retries on terminal mpegts HTTP codes (410, 422, 400, 404) and allows Retry / inline quality switch on 422`: emits `("NetworkError", "HttpStatusCodeInvalid", { code: 410, msg: "Gone" })` → destroys player, advances timers 60s → `createPlayerMock` stays at 1, displays *"Stream is offline"*, clicking **Retry** recreates player; on `422`, displays *"Quality unavailable"* + inline quality `<Select>` populated with refreshed `available_qualities`, selecting `720p60` immediately loads `?quality=720p60`.
  - Add `stops immediately when mid-stream EOF reconnect returns 410 offline`: emits `LOADING_COMPLETE` → advances 1000ms (attempt 1) → emits `410` → stops retrying even after 60s and displays *"Stream is offline"*.
  - Add `caps transient reconnects at 5 attempts (1s, 2s, 4s, 8s, 15s) and auto-recovers on window online`: triggers 6 consecutive `LOADING_COMPLETE` events across `1000 + 2000 + 4000 + 8000 + 15000` ms → asserts total `createPlayerMock` calls = `6` (initial + 5 retries), displays *"Could not connect to stream"* / *"Stopped retrying after 5 attempts"*, advancing another 60s makes 0 more calls; firing `window` `"online"` triggers a fresh attempt (call 7), whereas `window` `"online"` does NOT auto-retry a terminal `410` offline state.
  - Add `probes once on first native video error to detect offline or bad quality immediately, and falls back to 5-attempt cap on transient errors`: mocks `mseLivePlayback: false`; tests `probeStream` rejecting with `ApiError(503, "Stream is offline")` stops immediately with 0 retries; tests `probeStream` returning qualities without `selectedQuality` shows `"Quality unavailable"`; tests `probeStream` failing with `ApiError(502, "Timeout")` falls back to capped retries without calling `probeStream` a second time on subsequent retry attempts.
- `App.test.tsx`:
  - Remove `desired_state`/`runtime_state`/`error_message` from `runningStream`.
  - Verify `/watch/s1?quality=720p60` passes `initialQuality="720p60"` to `VideoPlayer` and preserves Dashboard ↔ Watch navigation.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm --prefix frontend test -- src/test/playerRecovery.test.ts src/test/VideoPlayer.test.tsx src/test/App.test.tsx`
Expected: FAIL (`classifyMpegtsError` not exported, `VideoPlayer` still checks `stream.runtime_state` and doesn't append `?quality=`).

- [ ] **Step 3: Implement `playerRecovery.ts`, `VideoPlayer.tsx`, and `App.tsx`**

- `frontend/src/components/playerRecovery.ts`: add `MAX_RECONNECT_ATTEMPTS = 5`, `TerminalErrorKind`, `TerminalPlayerError`, `classifyMpegtsError`, `classifyNativeProbeError`, `classifyNativeProbeQuality`.
- `frontend/src/components/VideoPlayer.tsx`:
  - Remove `startStream`, `STATE_COLOR_MAP`, `isRunning` / `stream.runtime_state`, `restarting`/`restartError`/`handleRestart`.
  - Add `selectedQuality` state initialized from `initialQuality?.trim() || stream.quality`, reset only when `stream.id` changes.
  - Compute `streamUrl = `${stream.stream_url}?quality=${encodeURIComponent(selectedQuality)}``.
  - Add `terminalError` state + `terminalErrorRef` + `nativeProbedRef` + `dropdownOpenRef` (shared across quality and mode `<Select>` dropdowns).
  - Playback `useEffect` depends on `[stream.id, stream.stream_url, stream.pipeline, selectedQuality, mode, reloadNonce, clearReconnectTimer, triggerImmediateReconnect]` (never `stream.quality` or `stream.last_metadata`).
  - `handleTerminalError(err)`: cancels timer, marks `sessionDeadRef.current = true` and `terminalErrorRef.current = err`, destroys `mpegtsPlayer` or clears `<video>` src, clears `reconnectState`/`playerError`, calls `setTerminalError(err)`.
  - `scheduleReconnect(reason, fatalErrorMessage)`: if `disposed` or `terminalErrorRef.current !== null`, return. If `reconnectAttemptRef.current >= MAX_RECONNECT_ATTEMPTS`, call `handleTerminalError({ kind: "retry_exhausted", headline: "Could not connect to stream", message: `${fatalErrorMessage ?? reason} — Stopped retrying after ${MAX_RECONNECT_ATTEMPTS} attempts.` })` and return. Otherwise schedule `computeReconnectDelayMs(reconnectAttemptRef.current)` and increment attempt (`Reconnecting (attempt N of 5)...`).
  - In `mpegts.Events.ERROR`: call `classifyMpegtsError(...)`; if non-null, call `handleTerminalError(terminal)`; else `scheduleReconnect(...)`.
  - In native `<video>` `handleVideoError`: if `!nativeProbedRef.current`, set `nativeProbedRef.current = true` and run `void probeStream(stream.id).then(...).catch(...)` (guarded by `if (disposed || terminalErrorRef.current !== null) return;`) to detect `404`/`400`/`503`/`410` or missing quality before falling back to `scheduleReconnect(...)`.
  - In `handleWindowOnline`: if `terminalErrorRef.current !== null && terminalErrorRef.current.kind !== "retry_exhausted"`, return; otherwise if `sessionDeadRef.current || reconnectTimerRef.current !== null || terminalErrorRef.current?.kind === "retry_exhausted"`, call `triggerImmediateReconnect()`.
  - Reset `nativeProbedRef.current = false` on `triggerImmediateReconnect`, `selectedQuality` change, `mode` change, `stream.id` change, or after `HEALTHY_PLAYBACK_RESET_MS`.
  - Render `<Select aria-label="Stream quality">` in bottom `player-controls` bar (next to `Playback mode`) and inside the centered terminal overlay when `terminalError.kind === "quality_unavailable"`.
- `frontend/src/App.tsx`: parse `?quality=` from `window.location.search` alongside `parseWatchStreamId(window.location.pathname)`, pass `initialQuality` to `VideoPlayer`, and update missing-stream subtext to `"This stream may have been removed or deleted."`.

- [ ] **Step 4: Run full frontend checks (typecheck, lint, format, unit tests)**

Run: `npm --prefix frontend run typecheck && npm --prefix frontend run lint && npm --prefix frontend test`
Expected: 0 TypeScript errors, 0 oxlint errors, all Vitest suites PASS. (Run `npm --prefix frontend run format` if `format:check` flags formatting.)

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/playerRecovery.ts frontend/src/components/VideoPlayer.tsx frontend/src/App.tsx frontend/src/test/playerRecovery.test.ts frontend/src/test/VideoPlayer.test.tsx frontend/src/test/App.test.tsx
git commit -m "feat(frontend): add per-viewer quality selector, terminal offline detection, and 5-attempt retry cap"
```

---

### Task 7: Update E2E test server, Playwright E2E suite, `README.md`, rebuild static bundle, and run full verification

**Files:**
- Modify: `tests/e2e_server.py`
- Modify: `frontend/e2e/app.spec.ts`
- Modify: `README.md`
- Rebuild: `src/streamlink_web/static/` (via `npm --prefix frontend run build`)

**Interfaces:**
- Consumes: Complete backend + frontend stack (Tasks 1–6)
- Produces: Updated `/api/e2e/stats` (`{ open_count, active_processes, open_qualities }`), offline URL support in `FfmpegMockStreamlinkClient`, full end-to-end verification, and accurate `README.md`

- [ ] **Step 1: Update `tests/e2e_server.py` and `frontend/e2e/app.spec.ts`**

- `tests/e2e_server.py`:
  - In `FfmpegMockStreamlinkClient`: if `"/offline"` is in `url`, raise `StreamOfflineError("Stream is offline")` from both `probe()` and `open_stream()`; track `open_qualities: list[str]` in `/api/e2e/stats`; pass `metadata=self._build_metadata(url)` into `QualityNotAvailableError`.
- `frontend/e2e/app.spec.ts`:
  - Update main E2E test to verify:
    1. Add favorite via modal (no Start checkbox) → appears on Page 2 via WS with **Watch** directly (no Start/Stop).
    2. Click **Watch** on both Page 1 (desktop) and Page 2 (LG webOS viewport) → both `<video>` elements advance `currentTime > 0.2s`; switch Page 2's in-player `Stream quality` to `1080p60` while Page 1 stays on `720p60` → verify `viewer_count == 2`, `active_processes == 2`, `open_qualities` contains both `"720p60"` and `"1080p60"`, and `player-controls` has `y > 200` on webOS viewport.
    3. Return both pages to Dashboard → verify `viewer_count == 0` and `active_processes == 0`.
    4. Quick Play phone-to-TV handoff: submit Quick Play URL on Page 1 → appears in Page 2's Quick Play strip → click **Remove** on Page 2 → removed from both pages.
    5. Offline stream detection: add or Quick Play `https://twitch.tv/offline` → player shows *"Stream is offline"* overlay without looping (`open_count` does not keep climbing over 3s).
    6. Restart `e2e_server.py` against same `data_dir` → persisted favorite still loads cleanly.

- [ ] **Step 2: Update `README.md` and rebuild `src/streamlink_web/static/`**

- Update `README.md`: replace "Lazy 1-to-N Fan-Out" / running-stream restore bullets with stateless per-viewer streaming, per-viewer quality switching (`?quality=`), Quick Play handoff, and offline detection / bounded retry; remove deleted config rows (`idle_disconnect_grace_seconds`, `subscriber_queue_size`, `midstream_retry_attempts`, `midstream_retry_delay_seconds`) from the Configuration table.
- Rebuild static bundle: `npm --prefix frontend run build`.

- [ ] **Step 3: Run full verification suite**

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
Expected: Every command exits `0` with 0 errors and all tests passing.

- [ ] **Step 4: Commit**

```bash
git add tests/e2e_server.py frontend/e2e/app.spec.ts README.md
git commit -m "test,docs: update E2E suite and README for stateless per-viewer streaming"
```
