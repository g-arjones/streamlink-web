# Automatic Cross-Platform Remuxing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver automatic, zero-transcoding (`ffmpeg -c copy`) cross-platform playback across LG webOS 5.6 TV (Native Remux TS), iOS/iPadOS (Native Local HLS), and Desktop (`mpegts.js` Remux TS), while removing all manual pipeline and playback-mode UI controls.

**Architecture:** Upgrade `/streams/{id}/stream.ts` via `FfmpegTsRemuxPipeline` (`Streamlink → MpegTsAligner → ffmpeg -c copy -f mpegts`, registered under `"direct_ts"` with automatic fallback to raw `DirectMpegTsPipeline` if `ffmpeg` is unavailable) and add on-demand `/streams/{id}/index.m3u8` + segment serving via `HlsRemuxManager` (`ffmpeg -c copy -f hls`). On the frontend, `selectPlaybackEngine()` picks `"native_hls"` (iOS), `"native_ts"` (real LG webOS), or `"mpegts"` (Desktop / webOS-spoofed Playwright Chromium) automatically, and `PlayerOsd`, `FavoriteModal`, and `StreamCard` drop manual mode/pipeline controls.

**Tech Stack:** Python 3.12+ (`uv`, FastAPI, Pydantic v2, `ffmpeg`, `pytest`, `pytest-asyncio`, `httpx`, `ruff`); React 19, TypeScript, `mpegts.js`, Vite (`target: "chrome68"`), Vitest + RTL, Playwright, `oxlint`, `oxfmt`.

**Spec:** `docs/superpowers/specs/2026-12-12-auto-cross-platform-remux-design.md`

## Global Constraints

- Zero video/audio re-encoding: all remuxing uses `ffmpeg -c copy` with `-fflags +discardcorrupt -analyzeduration 4000000 -probesize 4000000 -f mpegts -i pipe:0 -map 0:v:0? -map 0:a:0?`.
- Zero idle bandwidth and zero leaked `ffmpeg` subprocesses, Streamlink `OpenedStream` FDs/threads, or `/tmp` HLS directories on disconnect, idle expiry, stream deletion, URL change, or shutdown.
- Backward compatibility: existing `data/state.json` (`pipeline: "direct_ts"`) and `data/config.json` (`default_pipeline: "direct_ts"`) load unchanged and automatically use remuxed TS.
- LG webOS 5.6 / Chromium 68 compatibility: keep `build.target: "chrome68"`, `postcssWebosCompat()`, `mpegts.js` tuning (`enableWorker: false`, `enableStashBuffer: true`, `stashInitialSize: 384 * 1024`, `liveBufferLatencyChasing: false`, `autoCleanupSourceBuffer: true`, `30s`/`15s`), bottom-docked controls, and TV remote keys.
- Preserve single-resolve happy path, semantic HTTP status codes (`404`, `400`, `410`, `422`, `504`, `502`, `503`), `viewer_count` WS updates, and `MAX_RECONNECT_ATTEMPTS = 5`.
- No new frontend runtime dependencies (do not install `hls.js`).

## Review Focus

1. **Early `ffmpeg` crash during HLS startup (corrupt/non-TS upstream):** `GET /streams/{id}/index.m3u8` must fail fast with `502 Bad Gateway` and clean up `OpenedStream`, `ffmpeg`, and temp dir immediately instead of hanging until `hls_startup_timeout_seconds` *(pinned in Task 3 & Task 4)*.
2. **Concurrent `GET /index.m3u8` during cold startup (iOS AVFoundation routinely fires 2 simultaneous playlist requests on load):** per-`(stream_id, quality)` lock must deduplicate into one Streamlink + `ffmpeg` session *(pinned in Task 3 & Task 4)*.
3. **Multi-viewer HLS `?client=` release isolation:** when viewer A calls `POST /streams/{id}/hls/release?client=a` while viewer B (`client=b`) is still active on the same `(stream_id, quality)`, the session stays alive; it closes immediately only when the last tracked client releases *(pinned in Task 3 & Task 4)*.
4. **`audio_only` streams (no video PID, e.g., Twitch `audio_only`):** `-map 0:v:0? -map 0:a:0?` must remux cleanly in both `FfmpegTsRemuxPipeline` and `HlsRemuxManager` without failing on missing video *(pinned in Task 2 & Task 3)*.
5. **iOS 17.1+ `ManagedMediaSource` (`mseLivePlayback: true`) and webOS-spoofed desktop Playwright Chromium (`canPlayType === ""` for TS & HLS):** `selectPlaybackEngine()` must pick `"native_hls"` on iOS 17.1+ and `"mpegts"` on webOS-spoofed Chromium while picking `"native_ts"` on real LG webOS 5.6 *(pinned in Task 5)*.

---

## File Structure

- **Create:**
  - `src/streamlink_web/pipelines/_ffmpeg.py` — shared `resolve_ffmpeg_binary`, `feed_opened_to_stdin`, `drain_stderr`, `terminate_and_reap_process`
  - `src/streamlink_web/pipelines/remux_ts.py` — `FfmpegTsRemuxPipeline`
  - `src/streamlink_web/pipelines/hls_remux.py` — `HlsRemuxManager`, `HlsSession`, `#EXT-X-START` helper
  - `frontend/src/playback/selectPlayback.ts` — pure `selectPlaybackEngine()` + UA helpers
  - `tests/test_ffmpeg_helpers.py`, `tests/test_remux_ts.py`, `tests/test_hls_remux.py`
  - `frontend/src/test/selectPlayback.test.ts`
- **Modify:**
  - `src/streamlink_web/config.py`, `src/streamlink_web/models.py`
  - `src/streamlink_web/pipelines/base.py`, `src/streamlink_web/pipelines/__init__.py`
  - `src/streamlink_web/manager.py`, `src/streamlink_web/main.py`, `src/streamlink_web/routes/media.py`
  - `frontend/src/api/types.ts`, `frontend/src/components/playerRecovery.ts`
  - `frontend/src/components/PlayerOsd.tsx`, `frontend/src/components/FavoriteModal.tsx`, `frontend/src/components/StreamCard.tsx`, `frontend/src/components/streamHelpers.ts`, `frontend/src/components/VideoPlayer.tsx`
  - `tests/test_config_and_store.py`, `tests/test_api_and_ws.py`, `frontend/src/test/*.test.tsx`, `frontend/e2e/app.spec.ts`, `README.md`, `src/streamlink_web/static/` (rebuilt)

---

### Task 1: Config, Models, and Shared FFmpeg Subprocess Helpers

**Files:**
- Modify: `src/streamlink_web/config.py:11-26`
- Modify: `src/streamlink_web/models.py:70-90`
- Create: `src/streamlink_web/pipelines/_ffmpeg.py`
- Test: `tests/test_config_and_store.py`
- Create Test: `tests/test_ffmpeg_helpers.py`

**Interfaces:**
- Produces:
  - `AppConfig.ffmpeg_path: str | None = None`
  - `AppConfig.hls_idle_timeout_seconds: float = 25.0`
  - `AppConfig.hls_startup_timeout_seconds: float = 20.0`
  - `StreamView.hls_url: str = ""` (auto-populated to `f"/streams/{self.id}/index.m3u8"`)
  - `resolve_ffmpeg_binary(ffmpeg_path: str | None = None) -> str | None`
  - `feed_opened_to_stdin(opened: OpenedStream, proc: subprocess.Popen[bytes], stop_event: threading.Event, *, chunk_size: int = 65536, label: str = "ffmpeg") -> None`
  - `drain_stderr(proc: subprocess.Popen[bytes], *, label: str = "ffmpeg", max_lines: int = 20) -> list[str]`
  - `terminate_and_reap_process(proc: subprocess.Popen[bytes], *, terminate_timeout: float = 2.0, kill_timeout: float = 2.0) -> None`

- [ ] **Step 1: Write failing tests for config fields, `StreamView.hls_url`, and `_ffmpeg.py` helpers**

Add assertions to `tests/test_config_and_store.py`:
```python
def test_config_remux_and_hls_defaults(tmp_path: Path) -> None:
    cfg = load_config(data_dir=tmp_path)
    assert cfg.ffmpeg_path is None
    assert cfg.hls_idle_timeout_seconds == 25.0
    assert cfg.hls_startup_timeout_seconds == 20.0

def test_stream_view_populates_hls_url() -> None:
    view = StreamView(
        id="abc123", name="Test", url="https://example.com/live",
        quality="best", pipeline="direct_ts", is_favorite=True,
        viewer_count=0, player_mode="mpegts",
    )
    assert view.stream_url == "/streams/abc123/stream.ts"
    assert view.hls_url == "/streams/abc123/index.m3u8"
```

Create `tests/test_ffmpeg_helpers.py` testing:
- `test_resolve_ffmpeg_binary_explicit_and_missing(monkeypatch)`: explicit path returned when present; `None` when `shutil.which` returns `None`.
- `test_feed_opened_to_stdin_aligns_packets_and_closes_opened()`: feeds noisy + split 188-byte `0x47` packets into a `cat` / Python echo subprocess stdin; asserts stdin receives exact aligned multiples of 188 bytes starting with `0x47`, `proc.stdin` is closed, and `opened.close()` is called.
- `test_terminate_and_reap_process_reaps_stubborn_process()`: spawns a Python subprocess ignoring `SIGTERM` (`signal.signal(SIGTERM, SIG_IGN)`), calls `terminate_and_reap_process(proc, terminate_timeout=0.1, kill_timeout=1.0)`, asserts `proc.poll() is not None`.
- `test_drain_stderr_captures_bounded_tail()`: drains >25 stderr lines and asserts returned list length `<= max_lines`.

- [ ] **Step 2: Run tests to verify failure**

Run: `uv run pytest tests/test_config_and_store.py tests/test_ffmpeg_helpers.py -v`
Expected: FAIL (`ModuleNotFoundError: streamlink_web.pipelines._ffmpeg`, missing attributes).

- [ ] **Step 3: Implement config/model fields and `src/streamlink_web/pipelines/_ffmpeg.py`**

- Add `ffmpeg_path: str | None = None`, `hls_idle_timeout_seconds: float = 25.0`, `hls_startup_timeout_seconds: float = 20.0` (with `gt=0` validation on timeouts) to `AppConfig` in `src/streamlink_web/config.py`.
- Add `hls_url: str = ""` to `StreamView` in `src/streamlink_web/models.py` and populate it to `f"/streams/{self.id}/index.m3u8"` in `_populate_stream_url` when blank.
- Implement `src/streamlink_web/pipelines/_ffmpeg.py`:
  - `resolve_ffmpeg_binary(ffmpeg_path: str | None = None) -> str | None`: checks explicit path (via `shutil.which` or `Path.is_file()`), else `shutil.which("ffmpeg")`.
  - `feed_opened_to_stdin(...)`: uses `MpegTsAligner()`, writes aligned chunks to `proc.stdin` with `flush()`, stops cleanly on `stop_event`, `BrokenPipeError`, `OSError`, or `proc.poll() is not None`; always closes `proc.stdin` and calls `opened.close()` in `finally`.
  - `drain_stderr(...)`: reads `proc.stderr` line-by-line until EOF, logs at `DEBUG`, retains a `collections.deque(maxlen=max_lines)` tail, and returns `list(tail)`.
  - `terminate_and_reap_process(...)`: if `proc.poll() is None`, calls `proc.terminate()` → `proc.wait(timeout=terminate_timeout)` → on `TimeoutExpired`, `proc.kill()` → `proc.wait(timeout=kill_timeout)`; if already exited, calls `proc.wait()`.

- [ ] **Step 4: Run tests and lint**

Run: `uv run pytest tests/test_config_and_store.py tests/test_ffmpeg_helpers.py -v && uv run ruff check src tests`
Expected: PASS, 0 lint errors.

- [ ] **Step 5: Commit**

```bash
git add src/streamlink_web/config.py src/streamlink_web/models.py src/streamlink_web/pipelines/_ffmpeg.py tests/test_config_and_store.py tests/test_ffmpeg_helpers.py
git commit -m "feat(backend): add remux config/model fields and shared ffmpeg process helpers"
```

---

### Task 2: `FfmpegTsRemuxPipeline` & Registry Default Auto-Upgrade

**Files:**
- Create: `src/streamlink_web/pipelines/remux_ts.py`
- Modify: `src/streamlink_web/pipelines/base.py:49-55`
- Modify: `src/streamlink_web/pipelines/__init__.py`
- Create Test: `tests/test_remux_ts.py`

**Interfaces:**
- Consumes: `resolve_ffmpeg_binary`, `feed_opened_to_stdin`, `drain_stderr`, `terminate_and_reap_process` from `pipelines._ffmpeg`; `StreamPipeline`, `PipelineRegistry` from `pipelines.base`; `DirectMpegTsPipeline` from `pipelines.direct_ts`.
- Produces:
  - `FfmpegTsRemuxPipeline(ffmpeg_path: str, *, chunk_size: int = 65536, read_chunk_size: int = 32768, max_queued_chunks: int = 32)` with `name = "direct_ts"`, `content_type = "video/mp2t"`, `player_mode = "mpegts"`, `async def stream_chunks(self, opened: OpenedStream, stop_event: threading.Event) -> AsyncIterator[bytes]`
  - `create_default_registry(ffmpeg_path: str | None = None) -> PipelineRegistry`

- [ ] **Step 1: Write failing tests in `tests/test_remux_ts.py`**

Using real `ffmpeg` (skip only if `shutil.which("ffmpeg") is None` via helper):
- `test_remux_ts_generates_valid_pcr_and_interleaved_packets()`: generate a 2s H.264+AAC MPEG-TS sample in memory (via `ffmpeg -f lavfi -i testsrc=size=160x90:rate=15 -f lavfi -i sine=frequency=440 -t 2 ... -f mpegts pipe:1`), feed it through `FfmpegTsRemuxPipeline.stream_chunks()`, capture output bytes, run `ffprobe -show_programs -show_streams` on output: assert `pcr_pid=256`, video `h264`, audio `aac`, and output bytes begin with `0x47`.
- `test_remux_ts_handles_audio_only_stream()`: generate a 2s AAC-only MPEG-TS (`-f lavfi -i sine=frequency=440 -t 2 -c:a aac -f mpegts pipe:1`), stream through `FfmpegTsRemuxPipeline`: assert non-empty valid TS output containing an `aac` stream and no error *(pins Review Focus #4)*.
- `test_remux_ts_closes_opened_and_reaps_ffmpeg_on_cancel()`: feed a continuous live `ffmpeg` testsrc into `FfmpegTsRemuxPipeline`, consume 2 chunks, close the async generator (`aclose()`): assert `opened` is closed and spawned remux `ffmpeg` process has exited (`poll() is not None`).
- `test_remux_ts_preset_stop_event_closes_opened_without_spawning(monkeypatch)`: set `stop_event` before iterating; monkeypatch `subprocess.Popen` to raise `AssertionError`; assert generator finishes cleanly and `opened.close()` was called.
- `test_create_default_registry_prefers_remux_and_falls_back(monkeypatch)`: when `ffmpeg` exists, `create_default_registry().get("direct_ts")` is `FfmpegTsRemuxPipeline`; when `resolve_ffmpeg_binary` returns `None`, falls back to `DirectMpegTsPipeline`.

- [ ] **Step 2: Run tests to verify failure**

Run: `uv run pytest tests/test_remux_ts.py -v`
Expected: FAIL (`ModuleNotFoundError: streamlink_web.pipelines.remux_ts`).

- [ ] **Step 3: Implement `FfmpegTsRemuxPipeline` and update `create_default_registry`**

- In `src/streamlink_web/pipelines/remux_ts.py`:
  - Validate positive `chunk_size`, `read_chunk_size`, `max_queued_chunks` and non-empty `ffmpeg_path`.
  - If `stop_event.is_set()` on entry, close `opened` off-loop via `asyncio.shield(asyncio.create_task(asyncio.to_thread(...)))` and return without spawning `ffmpeg`.
  - Spawn `ffmpeg` with the exact pinned args:
    `[ffmpeg_path, "-hide_banner", "-loglevel", "warning", "-fflags", "+discardcorrupt", "-analyzeduration", "4000000", "-probesize", "4000000", "-f", "mpegts", "-i", "pipe:0", "-map", "0:v:0?", "-map", "0:a:0?", "-c", "copy", "-muxdelay", "0", "-muxpreload", "0", "-f", "mpegts", "pipe:1"]`.
  - Start daemon threads for `feed_opened_to_stdin`, `drain_stderr`, and `stdout` reader pushing into an `asyncio.Queue` with `threading.Condition` backpressure bounded by `max_queued_chunks`.
  - In `finally`: set `stop_event`, notify condition waiters, close `opened` and `terminate_and_reap_process(proc)` off-loop inside `asyncio.shield(...)`, and wait for reader/feeder close cleanly.
- Update `create_default_registry(ffmpeg_path: str | None = None)` in `src/streamlink_web/pipelines/base.py` to resolve `ffmpeg` via `resolve_ffmpeg_binary(ffmpeg_path)`, register `FfmpegTsRemuxPipeline(resolved)` if found, else log a warning and register `DirectMpegTsPipeline()`.
- Export `FfmpegTsRemuxPipeline` from `src/streamlink_web/pipelines/__init__.py`.

- [ ] **Step 4: Run tests and lint**

Run: `uv run pytest tests/test_remux_ts.py tests/test_pipelines.py -v && uv run ruff check src tests`
Expected: PASS, 0 lint errors.

- [ ] **Step 5: Commit**

```bash
git add src/streamlink_web/pipelines/remux_ts.py src/streamlink_web/pipelines/base.py src/streamlink_web/pipelines/__init__.py tests/test_remux_ts.py
git commit -m "feat(backend): add FfmpegTsRemuxPipeline and auto-upgrade direct_ts default"
```

---

### Task 3: `HlsRemuxManager` (On-Demand Local HLS Sessions, `#EXT-X-START`, Reaper, Client Tracking)

**Files:**
- Create: `src/streamlink_web/pipelines/hls_remux.py`
- Modify: `src/streamlink_web/pipelines/__init__.py`
- Create Test: `tests/test_hls_remux.py`

**Interfaces:**
- Consumes: `resolve_ffmpeg_binary`, `feed_opened_to_stdin`, `drain_stderr`, `terminate_and_reap_process` from `pipelines._ffmpeg`; `ViewerSession` / opener callable `async (stream_id: str, quality: str | None) -> ViewerSession` (keeping `HlsRemuxManager` decoupled from FastAPI).
- Produces:
  - `HlsRemuxUnavailableError(RuntimeError)` (raised when `ffmpeg` binary is missing)
  - `HlsStartupError(RuntimeError)` (raised when `ffmpeg` exits before playlist readiness)
  - `HlsStartupTimeoutError(TimeoutError)` (raised when playlist readiness times out)
  - `inject_ext_x_start(playlist_text: str) -> str`
  - `class HlsRemuxManager`:
    - `__init__(self, open_viewer: Callable[[str, str | None], Awaitable[ViewerSession]], *, ffmpeg_path: str | None = None, idle_timeout_seconds: float = 25.0, startup_timeout_seconds: float = 20.0, reaper_interval_seconds: float = 5.0)`
    - `async def startup(self) -> None` (starts background idle reaper task)
    - `async def shutdown(self) -> None` (cancels reaper, closes all active sessions & removes temp dirs)
    - `async def get_playlist(self, stream_id: str, effective_quality: str, *, client_id: str | None = None, is_disconnected: Callable[[], Awaitable[bool]] | None = None) -> str | None` (returns `#EXT-X-START`-annotated `.m3u8` text, or `None` if client disconnected before readiness)
    - `def get_segment_path(self, stream_id: str, session_id: str, filename: str) -> Path | None` (validates `^seg_\d+\.ts$`, touches `last_access`, returns `Path` if active & exists)
    - `async def release_client(self, stream_id: str, effective_quality: str, *, client_id: str | None = None) -> None`
    - `async def close_stream(self, stream_id: str) -> None` (immediately closes all sessions for `stream_id`)

- [ ] **Step 1: Write failing tests in `tests/test_hls_remux.py`**

Tests covering all core & Review Focus behaviors:
- `test_inject_ext_x_start_scales_with_target_duration()`: for `#EXT-X-TARGETDURATION:2` injects `#EXT-X-START:TIME-OFFSET=-4.0,PRECISE=NO` after `#EXTM3U`; for `#EXT-X-TARGETDURATION:5` injects `-7.5`; idempotent if already present.
- `test_hls_manager_produces_playlist_segments_and_rejects_traversal()`: with real `ffmpeg` generating 6s H.264+AAC TS, `get_playlist()` returns `.m3u8` containing `#EXT-X-START:`, `>= 2` `#EXTINF:`, and `hls/<session_id>/seg_00000.ts`; `get_segment_path()` returns existing `.ts` file; `../index.m3u8`, `seg_00000.txt`, and unknown `session_id` return `None`.
- `test_hls_manager_handles_audio_only_stream()`: real `ffmpeg` AAC-only 6s TS produces valid HLS playlist & playable `.ts` segments *(pins Review Focus #4)*.
- `test_hls_manager_deduplicates_concurrent_startup()`: two `asyncio.gather(mgr.get_playlist("s1", "1080p60", client_id="a"), mgr.get_playlist("s1", "1080p60", client_id="b"))` calls invoke `open_viewer` exactly once and return the same `session_id` *(pins Review Focus #2)*.
- `test_hls_manager_multi_client_release_and_fast_cleanup()`: with clients `"a"` and `"b"`, `release_client("s1", "1080p60", client_id="a")` keeps session alive & `viewer.closed is False`; `release_client("s1", "1080p60", client_id="b")` closes session, reaps `ffmpeg`, calls `viewer.aclose()`, and deletes temp dir *(pins Review Focus #3)*.
- `test_hls_manager_fails_fast_when_ffmpeg_exits_early()`: feed corrupt/empty bytes causing `ffmpeg` to exit immediately; assert `get_playlist()` raises `HlsStartupError` in `< 2.0s` (far below `startup_timeout_seconds=10.0`), closes `viewer`, and removes temp dir *(pins Review Focus #1)*.
- `test_hls_manager_idle_reaper_and_close_stream_cleanup()`: with `idle_timeout_seconds=0.2, reaper_interval_seconds=0.05`, idle session is reaped, `viewer.aclose()` called, and temp dir deleted; separate test verifies `close_stream("s1")` immediately tears down sessions for `"s1"` while leaving `"s2"` intact.
- `test_hls_manager_raises_unavailable_when_ffmpeg_missing(monkeypatch)`: `resolve_ffmpeg_binary` returns `None` → `get_playlist()` raises `HlsRemuxUnavailableError` without opening `open_viewer`.

- [ ] **Step 2: Run tests to verify failure**

Run: `uv run pytest tests/test_hls_remux.py -v`
Expected: FAIL (`ModuleNotFoundError: streamlink_web.pipelines.hls_remux`).

- [ ] **Step 3: Implement `src/streamlink_web/pipelines/hls_remux.py`**

Key implementation details:
- Regexes: `_SEG_RE = re.compile(r"^seg_\d+\.ts$")`, `_TARGET_DUR_RE = re.compile(r"#EXT-X-TARGETDURATION:(\d+)")`.
- Per-key `asyncio.Lock` keyed by `(stream_id, effective_quality)` for starting/replacing a session so concurrent `GET /index.m3u8` calls wait on the single session creation rather than opening two upstream streams.
- Exact `ffmpeg` command from spec:
  `-hide_banner -loglevel warning -fflags +discardcorrupt -analyzeduration 4000000 -probesize 4000000 -f mpegts -i pipe:0 -map 0:v:0? -map 0:a:0? -c copy -f hls -hls_time 2 -hls_list_size 6 -hls_delete_threshold 2 -hls_flags delete_segments+independent_segments+temp_file -hls_base_url hls/{session_id}/ -hls_segment_filename {temp_dir}/seg_%05d.ts {temp_dir}/index.m3u8`.
- Readiness poll (`0.1s` interval up to `startup_timeout_seconds`): checks `is_disconnected()` (if disconnected and no other waiting callers, closes session and returns `None`), checks `index.m3u8` for `>= 2` `#EXTINF:` lines, checks `proc.poll() is not None` → closes session and raises `HlsStartupError`.
- Client tracking: `active_clients: dict[str, float]` maps `client_id -> last_seen`; `has_untracked_client_at: float | None` records anonymous fetches. On `release_client`, removes `client_id`, prunes stale client IDs older than `idle_timeout_seconds`, and closes immediately if `active_clients` is empty and no recent untracked client exists.
- Session close (idempotent): sets `stop_event`, terminates & reaps `ffmpeg` off-loop, awaits `viewer.aclose()`, removes `temp_dir` with `shutil.rmtree(..., ignore_errors=True)`, removes session from `_sessions` and `_sessions_by_id`.
- Export `HlsRemuxManager`, `HlsRemuxUnavailableError`, `HlsStartupError`, `HlsStartupTimeoutError` in `pipelines/__init__.py`.

- [ ] **Step 4: Run tests and lint**

Run: `uv run pytest tests/test_hls_remux.py -v && uv run ruff check src tests`
Expected: PASS, 0 lint errors.

- [ ] **Step 5: Commit**

```bash
git add src/streamlink_web/pipelines/hls_remux.py src/streamlink_web/pipelines/__init__.py tests/test_hls_remux.py
git commit -m "feat(backend): add HlsRemuxManager for on-demand local HLS remuxing"
```

---

### Task 4: Wire `HlsRemuxManager` into `StreamManager`, `main.py`, and `routes/media.py`

**Files:**
- Modify: `src/streamlink_web/manager.py:115-160, 290-335, 585-625`
- Modify: `src/streamlink_web/main.py:24-62`
- Modify: `src/streamlink_web/routes/media.py:1-142`
- Modify Test: `tests/test_api_and_ws.py`

**Interfaces:**
- Consumes: `FfmpegTsRemuxPipeline`, `HlsRemuxManager`, `HlsRemuxUnavailableError`, `HlsStartupError`, `HlsStartupTimeoutError`, `create_default_registry`.
- Produces:
  - `StreamManager.__init__(..., on_stream_invalidated: Callable[[str], Awaitable[None]] | None = None)`
  - `StreamManager.set_stream_invalidated_hook(self, hook: Callable[[str], Awaitable[None]] | None) -> None`
  - `StreamManager.resolve_effective_quality(self, stream_id: str, quality: str | None = None) -> str` (raises `KeyError` if stream missing)
  - `create_app(..., pipelines: PipelineRegistry | None = None, hls_manager: HlsRemuxManager | None = None) -> FastAPI`
  - HTTP endpoints:
    - `OPTIONS /streams/{stream_id}/index.m3u8` → `204`
    - `GET /streams/{stream_id}/index.m3u8?quality=<opt>&client=<opt>` → `200 application/vnd.apple.mpegurl` (or `404`/`400`/`410`/`422`/`502`/`503`/`504`)
    - `GET /streams/{stream_id}/hls/{session_id}/{filename}` → `200`/`206 video/mp2t` (or `404`)
    - `OPTIONS /streams/{stream_id}/hls/release` → `204`
    - `POST /streams/{stream_id}/hls/release?quality=<opt>&client=<opt>` → `204`

- [ ] **Step 1: Write failing API/route tests in `tests/test_api_and_ws.py`**

Update existing synthetic-packet tests in `tests/test_api_and_ws.py` to pass a raw `DirectMpegTsPipeline` registry into `create_app(..., pipelines=raw_registry)` (so fake `0x47` byte fixtures stay fast & deterministic), and add new tests exercising real `ffmpeg` HLS routes and error mapping:
- `test_hls_playlist_segments_and_release_routes()`: using a real short `ffmpeg` `OpenedStream` fixture, `GET /streams/{id}/index.m3u8?quality=best&client=c1` returns `200`, `Content-Type: application/vnd.apple.mpegurl`, `#EXT-X-START:`, `viewer_count == 1`; fetching segment URI from playlist returns `200` with `video/mp2t` and `0x47` sync byte; `Range: bytes=0-187` returns `206`; path traversal returns `404`; `POST /streams/{id}/hls/release?quality=best&client=c1` returns `204` and drops `viewer_count` back to `0`.
- `test_hls_route_semantic_error_codes()`: verifies `404` (missing stream), `400` (`NoPluginFoundError`), `410` (`StreamOfflineError`), `422` (`QualityNotAvailableError`), `502` (`StreamProbeError` and early `ffmpeg` crash — *pins Review Focus #1*), `503` (missing `ffmpeg` / shutdown), `504` (timeout).
- `test_hls_session_invalidated_on_delete_and_url_update()`: active HLS session closes immediately on `DELETE /api/streams/{id}` and on `PATCH /api/streams/{id}` with changed `url`.
- `test_hls_concurrent_playlist_and_multi_client_release_routes()`: two concurrent `GET /index.m3u8` with `client=a` and `client=b` open upstream once; releasing `a` keeps segment serving alive; releasing `b` tears down session *(pins Review Focus #2 & #3)*.

- [ ] **Step 2: Run tests to verify failure**

Run: `uv run pytest tests/test_api_and_ws.py -v`
Expected: FAIL (missing `hls_manager` param on `create_app`, missing HLS routes).

- [ ] **Step 3: Implement `StreamManager`, `main.py`, and `routes/media.py` wiring**

- In `src/streamlink_web/manager.py`:
  - Add optional `on_stream_invalidated: Callable[[str], Awaitable[None]] | None = None` to `StreamManager.__init__` (plus `set_stream_invalidated_hook` if needed so `main.py` can wire `hls_manager.close_stream` cleanly without circular init).
  - Add `resolve_effective_quality(self, stream_id: str, quality: str | None = None) -> str` using `self._require_entry(stream_id)` and `_normalize_quality(quality, entry.quality)`.
  - Invoke `await self._on_stream_invalidated(stream_id)` inside `delete_stream()` (before/alongside closing viewers) and inside `update_stream()` when `url_changed` is `True`.
- In `src/streamlink_web/main.py`:
  - Add `pipelines: PipelineRegistry | None = None` and `hls_manager: HlsRemuxManager | None = None` to `create_app()`.
  - Default `pipelines = pipelines or create_default_registry(ffmpeg_path=resolved_config.ffmpeg_path)`.
  - Default `hls_manager = hls_manager or HlsRemuxManager(manager.open_viewer_stream, ffmpeg_path=resolved_config.ffmpeg_path, idle_timeout_seconds=resolved_config.hls_idle_timeout_seconds, startup_timeout_seconds=resolved_config.hls_startup_timeout_seconds)`.
  - Wire `manager.set_stream_invalidated_hook(hls_manager.close_stream)`.
  - In `lifespan`: `await manager.startup(); await hls_manager.startup()`, and in `finally`: `await hls_manager.shutdown()` BEFORE `await manager.shutdown()`.
  - Store `app.state.hls_manager = hls_manager`.
- In `src/streamlink_web/routes/media.py`:
  - Extract shared domain-exception-to-`HTTPException` translation helper used by both `/stream.ts` and `/index.m3u8` (mapping `HlsRemuxUnavailableError` → `503`, `HlsStartupError` → `502`, `HlsStartupTimeoutError` → `504`).
  - Add `OPTIONS` & `GET /streams/{stream_id}/index.m3u8`, `GET /streams/{stream_id}/hls/{session_id}/{filename}`, and `OPTIONS` & `POST /streams/{stream_id}/hls/release` with CORS + `Cache-Control` headers.

- [ ] **Step 4: Run full backend tests and lint**

Run: `uv run pytest -v && uv run ruff check src tests`
Expected: All backend tests PASS, 0 lint errors.

- [ ] **Step 5: Commit**

```bash
git add src/streamlink_web/manager.py src/streamlink_web/main.py src/streamlink_web/routes/media.py tests/test_api_and_ws.py
git commit -m "feat(backend): wire Remux TS and on-demand HLS routes into FastAPI app"
```

---

### Task 5: Frontend `selectPlaybackEngine` & `StreamView.hls_url` Types

**Files:**
- Create: `frontend/src/playback/selectPlayback.ts`
- Modify: `frontend/src/api/types.ts:13-25`
- Modify: `frontend/src/components/playerRecovery.ts:1-10`
- Create Test: `frontend/src/test/selectPlayback.test.ts`

**Interfaces:**
- Produces:
  - `StreamView.hls_url?: string` in `frontend/src/api/types.ts` (tightened to required `hls_url: string` in Task 6 once all component test fixtures are updated)
  - `HLS_STARTUP_STALL_TIMEOUT_MS = 25000` in `frontend/src/components/playerRecovery.ts`
  - In `frontend/src/playback/selectPlayback.ts`:
    - `export type PlaybackEngine = "native_ts" | "native_hls" | "mpegts";`
    - `export interface PlaybackCapabilities { userAgent: string; maxTouchPoints: number; mseLivePlayback: boolean; canPlayNativeTs: boolean; canPlayNativeHls: boolean; }`
    - `export function isIosDevice(userAgent: string, maxTouchPoints: number): boolean`
    - `export function isWebOsUserAgent(userAgent: string): boolean`
    - `export function selectPlaybackEngine(caps: PlaybackCapabilities): PlaybackEngine`
    - `export function detectBrowserPlaybackEngine(video: HTMLVideoElement | null, mseLivePlayback: boolean): PlaybackEngine`

- [ ] **Step 1: Write failing tests in `frontend/src/test/selectPlayback.test.ts`**

Assertions covering the full matrix (including Review Focus #5):
- iPhone Safari (`mseLivePlayback: false, canPlayNativeHls: true`) → `"native_hls"`
- iPhone iOS 17.1+ with `ManagedMediaSource` (`mseLivePlayback: true, canPlayNativeHls: true`) → `"native_hls"` *(pins Review Focus #5)*
- iPad desktop-mode UA (`Macintosh; Intel Mac OS X` + `maxTouchPoints: 5`, `mseLivePlayback: true, canPlayNativeHls: true`) → `"native_hls"`
- Real LG webOS 5.6 (`Web0S; Linux/SmartTV ... Chrome/68`, `mseLivePlayback: true, canPlayNativeTs: true, canPlayNativeHls: true`) → `"native_ts"`
- Real LG webOS 5.6 advertising HLS only (`canPlayNativeTs: false, canPlayNativeHls: true`) → `"native_ts"`
- Playwright Desktop Chromium spoofing LG webOS UA (`Web0S`, `mseLivePlayback: true, canPlayNativeTs: false, canPlayNativeHls: false`) → `"mpegts"` *(pins Review Focus #5)*
- Desktop Chrome / Firefox (`mseLivePlayback: true, canPlayNativeTs: false, canPlayNativeHls: false`) → `"mpegts"`
- Non-iOS native-HLS-only browser (`mseLivePlayback: false, canPlayNativeHls: true`) → `"native_hls"`
- Minimal fallback (`mseLivePlayback: false, canPlayNativeTs: false, canPlayNativeHls: false`) → `"native_ts"`

- [ ] **Step 2: Run test to verify failure**

Run: `npm --prefix frontend test -- selectPlayback`
Expected: FAIL (`Cannot find module '../playback/selectPlayback'`).

- [ ] **Step 3: Implement `selectPlayback.ts`, `HLS_STARTUP_STALL_TIMEOUT_MS`, and `StreamView.hls_url`**

- Add `hls_url?: string;` to `StreamView` in `frontend/src/api/types.ts` (keeps existing test fixtures compiling in Task 5; tightened to required `hls_url: string` in Task 6).
- Add `export const HLS_STARTUP_STALL_TIMEOUT_MS = 25000;` in `frontend/src/components/playerRecovery.ts`.
- Implement `frontend/src/playback/selectPlayback.ts`:
  - `isIosDevice`: matches `/iphone|ipad|ipod/i.test(userAgent)` or `(/macintosh/i.test(userAgent) && maxTouchPoints > 1)`.
  - `isWebOsUserAgent`: matches `/web0s|webos|netcast/i.test(userAgent)`.
  - `selectPlaybackEngine`: exact 5-step priority order from Spec §5.4.
  - `detectBrowserPlaybackEngine`: checks `video?.canPlayType("video/mp2t")`, `video?.canPlayType("application/vnd.apple.mpegurl")` (non-empty string = supported), `navigator.userAgent`, `navigator.maxTouchPoints`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npm --prefix frontend test -- selectPlayback && npm --prefix frontend run typecheck`
Expected: PASS, 0 TS errors.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/playback/selectPlayback.ts frontend/src/api/types.ts frontend/src/components/playerRecovery.ts frontend/src/test/selectPlayback.test.ts
git commit -m "feat(frontend): add automatic playback engine selector for webOS, iOS, and desktop"
```

---

### Task 6: Frontend UI Simplification & `VideoPlayer` Auto-Playback

**Files:**
- Modify: `frontend/src/api/types.ts` (make `hls_url: string` required)
- Modify: `frontend/src/components/PlayerOsd.tsx:24-140, 385-425`
- Modify: `frontend/src/components/FavoriteModal.tsx:13-35, 70-135, 220-260, 495-575`
- Modify: `frontend/src/components/StreamCard.tsx:90-100`
- Modify: `frontend/src/components/streamHelpers.ts:1-5` (remove unused `PIPELINE_OPTIONS`)
- Modify: `frontend/src/components/VideoPlayer.tsx`
- Modify Tests: `frontend/src/test/VideoPlayer.test.tsx`, `frontend/src/test/FavoriteModal.test.tsx`, `frontend/src/test/StandardDashboard.test.tsx`, `frontend/src/test/App.test.tsx`, `frontend/src/test/TvHome.test.tsx`, `frontend/src/test/client.test.ts`, `frontend/src/test/useStreamsSocket.test.tsx`

**Interfaces:**
- Consumes: `detectBrowserPlaybackEngine`, `PlaybackEngine` from `frontend/src/playback/selectPlayback.ts`; `HLS_STARTUP_STALL_TIMEOUT_MS` from `playerRecovery.ts`; `StreamView.hls_url`.
- Produces:
  - `OsdButtonId = "home" | "play_pause" | "mute" | "reload" | "quality" | "channels" | "fullscreen"` (no `"mode"`)
  - `PlayerOsdProps` without `mode` or `onToggleMode`
  - `FavoriteModal` without `Pipeline` row (neither TV pills nor Standard select) and without sending `pipeline` in `createStream` / `updateStream`
  - `StreamCard` without `stream.player_mode` badge
  - `VideoPlayer` automatically running `"mpegts"`, `"native_ts"`, or `"native_hls"` (with `client=<id>` query param and best-effort `navigator.sendBeacon` / `fetch(..., { method: "POST", keepalive: true })` to `/streams/${stream.id}/hls/release?quality=...&client=...` on cleanup/pagehide)

- [ ] **Step 1: Update & write failing frontend tests**

- Add `hls_url: "/streams/<id>/index.m3u8"` to `StreamView` fixtures across all test files.
- In `frontend/src/test/FavoriteModal.test.tsx`: assert no `"Pipeline"` label/control is rendered in Standard or TV Mode; assert `createStream` payload omits `pipeline` and `updateStream` payload omits `pipeline`; update TV D-pad row traversal tests (`url → name → quality → actions`).
- In `frontend/src/test/StandardDashboard.test.tsx`: remove assertion checking for `"mpegts"` badge text on cards; assert card does not render `"mpegts"` badge.
- In `frontend/src/test/VideoPlayer.test.tsx`:
  - Remove tests clicking the removed `MPEG-TS / Native` OSD toggle; assert no `Playback mode:` button exists in OSD.
  - Add test: on iOS Safari UA (even when `mseLivePlayback: true`) with `canPlayType("application/vnd.apple.mpegurl") === "maybe"`, `VideoPlayer` does NOT call `mpegts.createPlayer`, sets `video.src` matching `/streams/s1/index.m3u8?quality=1080p60&client=...`, uses `25000ms` startup stall timeout, and calls `navigator.sendBeacon` (or keepalive POST) to `/streams/s1/hls/release?quality=1080p60&client=...` on unmount and on quality change.
  - Add test: on real LG webOS UA with `canPlayType("video/mp2t") === "maybe"`, `VideoPlayer` does NOT call `mpegts.createPlayer` and sets `video.src` to `/streams/s1/stream.ts?quality=1080p60`.
  - Add test: on desktop UA with `mseLivePlayback: true`, `VideoPlayer` initializes `mpegts.js` on `/streams/s1/stream.ts?quality=1080p60` with existing config (`liveBufferLatencyChasing: false`, `autoCleanupSourceBuffer: true`, `enableWorker: false`).
  - Keep existing recovery tests (410/422/400/404 terminal stops, native single-probe, 5-attempt cap, gap jump, muted autoplay unmute, remote keys) passing under auto-selected engines.

- [ ] **Step 2: Run frontend tests to verify failure**

Run: `npm --prefix frontend test`
Expected: FAIL on new/updated assertions (removed Pipeline/Mode controls, auto-engine selection, HLS URL + release beacon).

- [ ] **Step 3: Implement UI cleanup and `VideoPlayer.tsx` auto-playback**

- Tighten `hls_url: string` in `frontend/src/api/types.ts`.
- Remove `"mode"` from `OsdButtonId`, `buildOsdButtonOrder`, `PlayerOsdProps`, and JSX in `frontend/src/components/PlayerOsd.tsx` (remove unused `Radio` icon import).
- Remove `"pipeline"` from `ModalRow`, `TV_ROW_ORDER`, state/refs, submit payloads, and JSX in `frontend/src/components/FavoriteModal.tsx`; remove `PIPELINE_OPTIONS` from `frontend/src/components/streamHelpers.ts`.
- Remove `<span className="cinema-badge cinema-badge--accent">{stream.player_mode}</span>` from `frontend/src/components/StreamCard.tsx`.
- Update `frontend/src/components/VideoPlayer.tsx`:
  - Remove `mode` state, `handleToggleMode`, and `case "mode"` in `activateOsdButton` / `PlayerOsd` props.
  - Inside playback `useEffect`: determine `engine = detectBrowserPlaybackEngine(video, Boolean(mpegts.getFeatureList?.().mseLivePlayback))`.
  - Compute `startupStallTimeoutMs = engine === "native_hls" ? HLS_STARTUP_STALL_TIMEOUT_MS : STARTUP_STALL_TIMEOUT_MS`.
  - For `engine === "mpegts"`: existing `mpegts.createPlayer` flow on `${stream.stream_url}?quality=${encodedQuality}`.
  - For `engine === "native_ts"`: set `video.src = ${stream.stream_url}?quality=${encodedQuality}`, `video.load()`, start playback.
  - For `engine === "native_hls"`: generate `clientId` (`${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`), resolve `hlsBase = stream.hls_url || /streams/${encodeURIComponent(stream.id)}/index.m3u8`, set `video.src = ${hlsBase}?quality=${encodedQuality}&client=${encodeURIComponent(clientId)}`, register `pagehide` listener + effect cleanup calling a once-guarded `releaseHls()` using `navigator.sendBeacon(releaseUrl)` (falling back to `fetch(releaseUrl, { method: "POST", keepalive: true }).catch(() => {})`), where `releaseUrl = /streams/${encodeURIComponent(stream.id)}/hls/release?quality=${encodedQuality}&client=${encodeURIComponent(clientId)}`.
  - Ensure `handleVideoError` treats both `"native_ts"` and `"native_hls"` via the native single-probe branch (without mentioning removed manual mode toggles in copy: e.g., `"Stream playback failed. Try reloading or switching quality."`).

- [ ] **Step 4: Run all frontend checks**

Run: `npm --prefix frontend run typecheck && npm --prefix frontend run lint && npm --prefix frontend run format:check && npm --prefix frontend test`
Expected: PASS, 0 errors/warnings.

- [ ] **Step 5: Commit**

```bash
git add frontend/src/
git commit -m "feat(frontend): auto-select playback engine per device and remove manual pipeline/mode controls"
```

---

### Task 7: Rebuild Static Assets, Update Playwright E2E & `README.md`, and Full Verification

**Files:**
- Modify: `frontend/e2e/app.spec.ts`
- Modify: `README.md`
- Rebuild: `src/streamlink_web/static/` (via `npm --prefix frontend run build`)

**Interfaces:**
- Consumes: full backend (`FfmpegTsRemuxPipeline`, `HlsRemuxManager`, `/stream.ts`, `/index.m3u8`, `/hls/...`, `/hls/release`) + built frontend SPA.

- [ ] **Step 1: Update `frontend/e2e/app.spec.ts` and `README.md`**

- In `frontend/e2e/app.spec.ts`:
  - Update any assertions referencing removed `Pipeline` input or `MPEG-TS / Native` button.
  - Add an E2E assertion block against the live `e2e_server.py` (which uses real `ffmpeg`):
    1. Verify desktop (`page1`) and webOS-UA (`page2`) both play via real `FfmpegTsRemuxPipeline` (`/streams/{id}/stream.ts`), `currentTime > 0.2`, and zero leaked `active_processes` after closing.
    2. Exercise the live HLS endpoint end-to-end via HTTP: `GET /streams/{id}/index.m3u8?quality=1080p60&client=e2e-ios` returns `200`, contains `#EXT-X-START:` and `hls/<session>/seg_00000.ts`; `GET` on the first segment returns `200` starting with `0x47`; `viewer_count` increments while active; `POST /streams/{id}/hls/release?quality=1080p60&client=e2e-ios` returns `204` and returns `active_processes` to `0`.
- In `README.md`: document automatic cross-platform playback (LG webOS Native Remux TS, iOS Native Local HLS, Desktop `mpegts.js`), note `ffmpeg` requirement (`-c copy`, zero video transcoding), and remove mentions of manual pipeline/mode switching.

- [ ] **Step 2: Build frontend into `src/streamlink_web/static/`**

Run: `npm --prefix frontend run build`
Expected: Clean Vite build targeting `chrome68`, emitting into `src/streamlink_web/static/`.

- [ ] **Step 3: Run full verification suite (backend + frontend + Playwright E2E)**

Run:
1. `uv run pytest -v`
2. `uv run ruff check src tests`
3. `npm --prefix frontend run typecheck`
4. `npm --prefix frontend run lint`
5. `npm --prefix frontend run format:check`
6. `npm --prefix frontend test`
7. `npm --prefix frontend run test:e2e`

Expected: Every check exits 0 with zero failures.

- [ ] **Step 4: Commit**

```bash
git add frontend/e2e/app.spec.ts README.md src/streamlink_web/static/
git commit -m "test(e2e): verify remux TS and local HLS end-to-end and rebuild static bundle"
```
