# Streamlink Web Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `streamlink-web`, a self-hosted Python + TypeScript web application for managing favorite public streams via the Streamlink Python API, persisting config and running/stopped state across restarts, and streaming MPEG-TS lazily (1-to-N fan-out) to desktop browsers and LG webOS TVs.

**Architecture:** Single root Python project (`pyproject.toml`, managed with `uv`) containing `src/streamlink_web/` (FastAPI, Pydantic v2, uvicorn, WebSockets, Streamlink Python API) and `frontend/` (React, TypeScript, Mantine, `lucide-react`, bundled `mpegts.js`, Vite). Vite builds directly into `src/streamlink_web/static/` so FastAPI serves both API/media/WS and the SPA on one LAN port; streaming sits behind a pluggable `StreamPipeline` protocol (`DirectMpegTsPipeline` in v1) and a lazy 1-to-N `StreamBroadcaster` that consumes zero upstream bandwidth when 0 viewers are connected.

**Tech Stack:** Python 3.12, `uv`, FastAPI, Pydantic v2, `pydantic-settings`, uvicorn, websockets, streamlink, pytest, pytest-asyncio, httpx, ruff; TypeScript, React, React DOM, Mantine (`@mantine/core`, `@mantine/hooks`, `@mantine/notifications`), `lucide-react`, `mpegts.js`, Vite, Vitest, jsdom, `@testing-library/react`, Playwright, `oxlint`, `oxfmt`.

**Spec:** [docs/superpowers/specs/2026-12-03-streamlink-web-design.md](../../specs/2026-12-03-streamlink-web-design.md)

## Global Constraints

- Root Python project (`pyproject.toml`) at repo root managed by `uv`; `frontend/` inside repo root; Vite outputs directly to `src/streamlink_web/static/` (`emptyOutDir: true`); FastAPI serves `static/` from inside the Python module.
- Use the **Streamlink Python API** (`streamlink` package dependency), never shell out to a system `streamlink` binary.
- Zero upstream bandwidth and zero active Streamlink reader threads when 0 viewers are connected (after `idle_disconnect_grace_seconds`, default `3.0`).
- Every opened `StreamIO` must have `fd.close()` called in `finally`/cancellation/shutdown paths so Streamlink background worker threads never leak.
- Startup-only `AppConfig` (`<data_dir>/config.json` auto-created with defaults, overridden by `STREAMLINK_WEB_*` env vars); no Settings UI or `/api/config` mutation endpoints in v1.
- Separate `desired_state` (`"running" | "stopped"`, persisted in `<data_dir>/state.json` for favorites only) from `runtime_state` (`"stopped" | "starting" | "running" | "error"`, in-memory). Graceful shutdown must not overwrite `desired_state`.
- Transparent single retry on initial lazy viewer connect failure; fail-fast to `runtime_state = "error"` on mid-stream failure.
- Frontend `mpegts.js` must be bundled by Vite (no CDN), with `liveBufferLatencyChasing: false`, `autoCleanupSourceBuffer: true`, `autoCleanupMaxBackwardDuration: 30`, `autoCleanupMinBackwardDuration: 15`.
- TV-safe layout (LG webOS Chrome 120): never anchor interactive controls to `top: 0`; keep player controls docked near the bottom (`bottom: 88px`, `>= 32px` side margins) and Dashboard content clear of the top browser bar (`padding-top >= 24px`).
- Keep icon library lean: `lucide-react` only.

## Review Focus

1. **Corrupted `state.json` on startup:** Back up the unreadable file to `state.json.corrupt.<timestamp>` and initialize an empty `AppState` instead of crashing boot or silently destroying evidence of user favorites. *(Pinned in Task 1)*
2. **Viewer reconnecting during the 3-second idle grace window:** When viewer 1 disconnects and viewer 2 subscribes before `idle_disconnect_grace_seconds` elapses, the pending idle-disconnect timer must be cancelled so viewer 2 is not dropped. *(Pinned in Task 4)*
3. **Noisy/unaligned bytes or split 188-byte MPEG-TS packets from `StreamIO.read()`:** `MpegTsAligner` must verify sync byte `0x47` at packet stride `188` (not fooled by a stray `0x47` inside payload or chunks cut mid-packet) before emitting frames. *(Pinned in Task 3)*
4. **Stopping or deleting a stream while viewers are actively streaming `/streams/{id}/stream.ts`:** Must close the broadcaster immediately, unblock and terminate every `StreamingResponse` cleanly, close `StreamIO`, and broadcast `stream_updated`/`stream_deleted` over WebSocket. *(Pinned in Task 5 & Task 6)*
5. **Non-HTTP(S) URLs (`file://`, `javascript:`, blank) or unavailable quality on Start:** Reject non-`http(s)://` URLs with `422` at Pydantic validation so Streamlink is never asked to probe local files, and return a clear `400`/error listing available qualities when the requested quality does not exist. *(Pinned in Task 1 & Task 6)*

---

## File Structure

- `pyproject.toml`, `.gitignore`, `README.md` — `uv` project definition, package config (`hatchling` including `src/streamlink_web/static/**`), git ignores, project docs.
- `src/streamlink_web/__init__.py` — Package version and public exports.
- `src/streamlink_web/config.py` — `AppConfig` Pydantic model + `load_config()` (`config.json` + `STREAMLINK_WEB_*` precedence).
- `src/streamlink_web/models.py` — Pydantic v2 schemas: `StreamMetadata`, `PersistedStream`, `AppState`, `StreamView`, REST request/response DTOs, WebSocket event payloads.
- `src/streamlink_web/store.py` — `StateStore`: async-locked atomic JSON persistence for `state.json` + corrupt-file backup recovery.
- `src/streamlink_web/streamlink_client.py` — `StreamlinkClient` protocol, `OpenedStream`, typed domain errors, and `RealStreamlinkClient` wrapping the Streamlink Python API.
- `src/streamlink_web/pipelines/base.py` — `StreamPipeline` protocol and `PipelineRegistry` (extensible hook for future `ffmpeg` remux/transcode pipelines).
- `src/streamlink_web/pipelines/direct_ts.py` — `MpegTsAligner` (188-byte `0x47` packet framing) and `DirectMpegTsPipeline` (threaded `StreamIO` reader + guaranteed close).
- `src/streamlink_web/broadcaster.py` — `StreamBroadcaster`: lazy 1-to-N fan-out, bounded per-viewer queues with slow-consumer eviction, 1-shot connect retry, mid-stream fail-fast callback, grace-period idle disconnect.
- `src/streamlink_web/ws.py` — `ConnectionManager`: WebSocket client registry and JSON event broadcaster.
- `src/streamlink_web/manager.py` — `StreamManager`: coordinates `StateStore`, `StreamlinkClient`, `PipelineRegistry`, `StreamBroadcaster` instances, Quick-Play ephemeral streams, startup restoration, and graceful shutdown.
- `src/streamlink_web/routes/api.py` — `/api/*` REST endpoints.
- `src/streamlink_web/routes/media.py` — `/streams/{stream_id}/stream.ts` streaming endpoint.
- `src/streamlink_web/routes/ws.py` — `/ws` WebSocket endpoint.
- `src/streamlink_web/main.py` — `create_app()` FastAPI factory, lifespan wiring, LAN IP helper, and static/SPA serving from `src/streamlink_web/static/`.
- `src/streamlink_web/__main__.py` — `python -m streamlink_web` / `streamlink-web` uvicorn launcher.
- `tests/` — Backend pytest suite (`test_config_and_store.py`, `test_streamlink_client.py`, `test_pipelines.py`, `test_broadcaster.py`, `test_manager.py`, `test_api_and_ws.py`, `e2e_server.py`).
- `frontend/` — Vite + React + Mantine + TypeScript SPA, Vitest + RTL unit tests, Playwright E2E tests, `oxlint`/`oxfmt` configs.

---

### Task 1: Project Initialization, Config, Models, and Atomic State Store

**Files:**
- Remove: `server.mjs`, `index.html` (throwaway POC files; `README.md` replaced in Task 10)
- Create: `.gitignore`, `pyproject.toml`, `src/streamlink_web/__init__.py`, `src/streamlink_web/config.py`, `src/streamlink_web/models.py`, `src/streamlink_web/store.py`
- Test: `tests/test_config_and_store.py`

**Interfaces:**
- Consumes: None (root module)
- Produces:
  - `AppConfig` (`host`, `port`, `data_dir`, `default_pipeline`, `default_quality`, `idle_disconnect_grace_seconds`, `probe_timeout_seconds`, `streamlink_options`) and `load_config(data_dir: Path | None = None) -> AppConfig` in `streamlink_web.config`
  - `DesiredState`, `RuntimeState`, `PlayerMode`, `StreamMetadata`, `PersistedStream`, `AppState`, `StreamView`, `CreateStreamRequest`, `UpdateStreamRequest`, `StartStreamRequest`, `ProbeRequest`, `QuickPlayRequest`, `HealthResponse`, `WsSnapshotEvent`, `WsStreamUpdatedEvent`, `WsStreamDeletedEvent` in `streamlink_web.models`
  - `StateStore(state_path: Path)` with `async load() -> AppState` and `async save(state: AppState) -> None` in `streamlink_web.store`

- [ ] **Step 1: Initialize git repo, clean POC files, and scaffold `pyproject.toml` + `uv` environment**

Remove throwaway POC files (`server.mjs`, `index.html`), create `.gitignore` (ignoring `.venv/`, `__pycache__/`, `data/`, `frontend/node_modules/`, `src/streamlink_web/static/*` except `.gitkeep`, Playwright reports), and create `pyproject.toml` using `hatchling` (`src/streamlink_web` package, script `streamlink-web = "streamlink_web.__main__:main"`, dependencies: `fastapi`, `pydantic>=2`, `pydantic-settings>=2`, `uvicorn[standard]`, `websockets`, `streamlink`; dev dependency group: `pytest`, `pytest-asyncio`, `httpx`, `ruff`). Run `git init` and `uv sync --dev`.

Run: `uv run python -c "import fastapi, pydantic, uvicorn, websockets, streamlink; print('ok')"`
Expected: `ok`

- [ ] **Step 2: Write failing tests in `tests/test_config_and_store.py`**

```python
import json
import pytest
from pydantic import ValidationError
from streamlink_web.config import AppConfig, load_config
from streamlink_web.models import CreateStreamRequest, PersistedStream, AppState
from streamlink_web.store import StateStore


def test_load_config_creates_default_file_and_applies_env_override(tmp_path, monkeypatch):
    cfg = load_config(data_dir=tmp_path)
    assert (tmp_path / "config.json").exists()
    assert cfg.port == 8000
    assert cfg.default_pipeline == "direct_ts"
    assert cfg.idle_disconnect_grace_seconds == 3.0

    (tmp_path / "config.json").write_text(json.dumps({"port": 9000, "default_quality": "720p"}))
    monkeypatch.setenv("STREAMLINK_WEB_PORT", "9123")
    cfg2 = load_config(data_dir=tmp_path)
    assert cfg2.port == 9123  # env wins over file
    assert cfg2.default_quality == "720p"  # file wins over default


@pytest.mark.parametrize("bad_url", ["file:///etc/passwd", "javascript:alert(1)", "   ", "ftp://host/s"])
def test_stream_url_rejects_non_http_schemes(bad_url):
    with pytest.raises(ValidationError):
        CreateStreamRequest(name="Bad", url=bad_url)


@pytest.mark.asyncio
async def test_state_store_round_trip_and_atomic_write(tmp_path):
    store = StateStore(tmp_path / "state.json")
    assert (await store.load()).streams == []

    state = AppState(
        streams=[
            PersistedStream(
                id="s1",
                name="Chan",
                url="https://twitch.tv/chan",
                quality="1080p60",
                desired_state="running",
            )
        ]
    )
    await store.save(state)
    loaded = await store.load()
    assert len(loaded.streams) == 1
    assert loaded.streams[0].desired_state == "running"
    assert list(tmp_path.glob("*.tmp")) == []


@pytest.mark.asyncio
async def test_state_store_backs_up_corrupt_json_and_recovers(tmp_path):
    path = tmp_path / "state.json"
    path.write_text("{corrupt json")
    store = StateStore(path)
    loaded = await store.load()
    assert loaded.streams == []
    backups = list(tmp_path.glob("state.json.corrupt.*"))
    assert len(backups) == 1
    assert backups[0].read_text() == "{corrupt json"
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `uv run pytest tests/test_config_and_store.py -v`
Expected: FAIL (`ModuleNotFoundError: No module named 'streamlink_web'`)

- [ ] **Step 4: Implement `src/streamlink_web/__init__.py`, `config.py`, `models.py`, and `store.py`**

- `config.py`: `AppConfig(BaseSettings)` with `SettingsConfigDict(env_prefix="STREAMLINK_WEB_", extra="ignore")` and custom `load_config(data_dir: Path | None = None) -> AppConfig` that resolves `data_dir` (argument > `STREAMLINK_WEB_DATA_DIR` > `./data`), auto-writes default `<data_dir>/config.json` if missing, reads JSON values, and merges them under env vars (env > file > defaults).
- `models.py`: Shared HTTP(S) URL validator trimming whitespace and enforcing `http://` or `https://` with non-empty host; `CreateStreamRequest.name` is optional (`str | None = None`, defaulting to probed author or URL host in `StreamManager`); all Pydantic v2 models listed in Interfaces (`StreamView` computes `stream_url = f"/streams/{id}/stream.ts"`).
- `store.py`: `StateStore` guarded by `asyncio.Lock`; `save()` writes a sibling temp file and calls `os.replace()`; `load()` returns empty `AppState()` when missing, or renames corrupt/invalid JSON to `state.json.corrupt.<utc_timestamp>` before returning empty `AppState()`.

- [ ] **Step 5: Run tests and ruff check**

Run: `uv run pytest tests/test_config_and_store.py -v && uv run ruff check src tests`
Expected: PASS (all tests green, 0 ruff issues)

- [ ] **Step 6: Commit**

```bash
git add .gitignore pyproject.toml uv.lock docs/ src/streamlink_web/ tests/test_config_and_store.py
git commit -m "feat: initialize uv project, config, models, and atomic state store"
```

---

### Task 2: Streamlink Python API Adapter

**Files:**
- Create: `src/streamlink_web/streamlink_client.py`
- Test: `tests/test_streamlink_client.py`

**Interfaces:**
- Consumes: `AppConfig` (`streamlink_options`, `probe_timeout_seconds`), `StreamMetadata`
- Produces:
  - Errors: `StreamlinkClientError`, `NoPluginFoundError`, `StreamOfflineError`, `QualityNotAvailableError(requested: str, available: list[str])`, `StreamProbeError`
  - `OpenedStream(fd: BinaryIO, metadata: StreamMetadata, resolved_quality: str)` with idempotent `close() -> None` and `read(size: int = 65536) -> bytes`
  - `StreamlinkClient` Protocol: `async probe(url: str) -> StreamMetadata`, `open_stream(url: str, quality: str) -> OpenedStream`
  - `RealStreamlinkClient(config: AppConfig)` implementing `StreamlinkClient`

- [ ] **Step 1: Write failing tests in `tests/test_streamlink_client.py`**

```python
import io
import pytest
from streamlink.exceptions import NoPluginError, PluginError
from streamlink_web.config import AppConfig
from streamlink_web.streamlink_client import (
    NoPluginFoundError,
    QualityNotAvailableError,
    RealStreamlinkClient,
    StreamOfflineError,
    StreamProbeError,
)


class FakeStream:
    def __init__(self, payload=b"data"):
        self.payload = payload
        self.closed = False

    def open(self):
        buf = io.BytesIO(self.payload)
        orig_close = buf.close

        def tracked_close():
            self.closed = True
            orig_close()

        buf.close = tracked_close
        return buf


class FakePlugin:
    def __init__(self, session, url, streams_map=None, error=None):
        self.id = "123"
        self.author = "streamer"
        self.title = "Live Show"
        self.category = "Gaming"
        self._streams = streams_map if streams_map is not None else {"1080p60": FakeStream(), "best": FakeStream()}
        self._error = error

    def streams(self):
        if self._error:
            raise self._error
        return self._streams


class FakeSession:
    def __init__(self, plugin_factory=None, resolve_error=None):
        self.options = {}
        self._plugin_factory = plugin_factory or (lambda s, u: FakePlugin(s, u))
        self._resolve_error = resolve_error

    def set_option(self, key, value):
        self.options[key] = value

    def resolve_url(self, url):
        if self._resolve_error:
            raise self._resolve_error
        return ("twitch", self._plugin_factory, url)


@pytest.mark.asyncio
async def test_probe_extracts_metadata_and_applies_options():
    created_sessions = []

    def factory():
        s = FakeSession()
        created_sessions.append(s)
        return s

    cfg = AppConfig(streamlink_options={"hls-live-edge": 4})
    client = RealStreamlinkClient(cfg, session_factory=factory)
    meta = await client.probe("https://twitch.tv/streamer")
    assert meta.plugin == "twitch"
    assert meta.author == "streamer"
    assert meta.title == "Live Show"
    assert meta.category == "Gaming"
    assert meta.available_qualities == ["1080p60", "best"]
    assert created_sessions[0].options == {"hls-live-edge": 4}


@pytest.mark.asyncio
async def test_probe_maps_no_plugin_offline_and_plugin_error():
    c1 = RealStreamlinkClient(AppConfig(), session_factory=lambda: FakeSession(resolve_error=NoPluginError()))
    with pytest.raises(NoPluginFoundError):
        await c1.probe("https://example.com/none")

    c2 = RealStreamlinkClient(AppConfig(), session_factory=lambda: FakeSession(plugin_factory=lambda s, u: FakePlugin(s, u, streams_map={})))
    with pytest.raises(StreamOfflineError):
        await c2.probe("https://twitch.tv/offline")

    c3 = RealStreamlinkClient(AppConfig(), session_factory=lambda: FakeSession(plugin_factory=lambda s, u: FakePlugin(s, u, error=PluginError("boom"))))
    with pytest.raises(StreamProbeError):
        await c3.probe("https://twitch.tv/broken")


def test_open_stream_validates_quality_and_closes_idempotently():
    fake = FakeStream(b"hello")
    client = RealStreamlinkClient(
        AppConfig(),
        session_factory=lambda: FakeSession(plugin_factory=lambda s, u: FakePlugin(s, u, streams_map={"720p": fake, "best": fake})),
    )
    with pytest.raises(QualityNotAvailableError) as exc:
        client.open_stream("https://twitch.tv/s", "4k")
    assert exc.value.available == ["720p", "best"]

    opened = client.open_stream("https://twitch.tv/s", "720p")
    assert opened.read(16) == b"hello"
    opened.close()
    opened.close()  # idempotent
    assert fake.closed is True
```

- [ ] **Step 2: Run test to verify it fails**

Run: `uv run pytest tests/test_streamlink_client.py -v`
Expected: FAIL (`ModuleNotFoundError`)

- [ ] **Step 3: Implement `src/streamlink_web/streamlink_client.py`**

Implement `RealStreamlinkClient(config: AppConfig, session_factory: Callable[[], Streamlink] = Streamlink)`. `probe()` runs synchronous resolution via `asyncio.wait_for(asyncio.to_thread(...), timeout=config.probe_timeout_seconds)`. `open_stream()` runs synchronously (called inside pipeline worker thread) and returns `OpenedStream` whose `close()` is guarded by a `threading.Lock` so calling it from both the reader thread `finally` and an async cancellation hook is safe and idempotent.

- [ ] **Step 4: Run tests and ruff check**

Run: `uv run pytest tests/test_streamlink_client.py -v && uv run ruff check src tests`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/streamlink_web/streamlink_client.py tests/test_streamlink_client.py
git commit -m "feat: add Streamlink Python API client adapter"
```

---

### Task 3: Pluggable `StreamPipeline` Abstraction & `DirectMpegTsPipeline`

**Files:**
- Create: `src/streamlink_web/pipelines/__init__.py`, `src/streamlink_web/pipelines/base.py`, `src/streamlink_web/pipelines/direct_ts.py`
- Test: `tests/test_pipelines.py`

**Interfaces:**
- Consumes: `OpenedStream` from `streamlink_web.streamlink_client`, `PlayerMode` from `streamlink_web.models`
- Produces:
  - `StreamPipeline` Protocol (`name: str`, `content_type: str`, `player_mode: PlayerMode`, `stream_chunks(open_fn: Callable[[], OpenedStream], stop_event: threading.Event) -> AsyncIterator[bytes]`)
  - `PipelineRegistry` (`register(pipeline: StreamPipeline) -> None`, `get(name: str) -> StreamPipeline`, `list_names() -> list[str]`) + `create_default_registry() -> PipelineRegistry`
  - `MpegTsAligner` (`feed(data: bytes) -> bytes`, `reset() -> None`) and `DirectMpegTsPipeline` (`name="direct_ts"`, `content_type="video/mp2t"`, `player_mode="mpegts"`)

- [ ] **Step 1: Write failing tests in `tests/test_pipelines.py`**

```python
import io
import threading
import pytest
from streamlink_web.models import StreamMetadata
from streamlink_web.pipelines.base import PipelineRegistry, create_default_registry
from streamlink_web.pipelines.direct_ts import DirectMpegTsPipeline, MpegTsAligner
from streamlink_web.streamlink_client import OpenedStream


def make_ts_packet(fill: int) -> bytes:
    return bytes([0x47]) + bytes([fill]) * 187


def test_mpegts_aligner_skips_noise_and_false_sync_and_handles_split_packets():
    aligner = MpegTsAligner()
    p1 = make_ts_packet(1)
    p2 = make_ts_packet(2)
    p3 = make_ts_packet(3)
    # Leading noise containing a false 0x47 byte 10 bytes before real sync
    noise = b"\x00\x01\x47" + b"\x02" * 9
    raw = noise + p1 + p2 + p3

    out1 = aligner.feed(raw[:50])
    out2 = aligner.feed(raw[50:300])
    out3 = aligner.feed(raw[300:])
    combined = out1 + out2 + out3
    assert combined == p1 + p2 + p3
    assert len(combined) % 188 == 0


@pytest.mark.asyncio
async def test_direct_mpegts_pipeline_streams_and_closes_on_cancel():
    packets = b"".join(make_ts_packet(i % 250) for i in range(20))
    closed = threading.Event()

    class BlockingThenCloseIO:
        def __init__(self):
            self.buf = io.BytesIO(packets)

        def read(self, size=65536):
            data = self.buf.read(188 * 2)
            if data:
                return data
            closed.wait(timeout=2.0)
            return b""

        def close(self):
            closed.set()

    meta = StreamMetadata(plugin="test", available_qualities=["best"])
    opened = OpenedStream(BlockingThenCloseIO(), meta, "best")
    pipeline = DirectMpegTsPipeline(chunk_size=188 * 2)
    stop_event = threading.Event()

    received = bytearray()
    gen = pipeline.stream_chunks(lambda: opened, stop_event)
    async for chunk in gen:
        assert chunk[0] == 0x47
        assert len(chunk) % 188 == 0
        received.extend(chunk)
        if len(received) >= 188 * 4:
            stop_event.set()
            await gen.aclose()
            break

    assert closed.is_set()
    assert len(received) >= 188 * 4


def test_pipeline_registry_supports_custom_pipelines():
    reg = create_default_registry()
    assert reg.get("direct_ts").content_type == "video/mp2t"
    assert reg.get("direct_ts").player_mode == "mpegts"
    with pytest.raises(KeyError):
        reg.get("nonexistent")
```

- [ ] **Step 2: Run test to verify it fails**

Run: `uv run pytest tests/test_pipelines.py -v`
Expected: FAIL (`ModuleNotFoundError`)

- [ ] **Step 3: Implement `pipelines/base.py`, `pipelines/direct_ts.py`, and `pipelines/__init__.py`**

- `MpegTsAligner`: maintains an internal `bytearray`; when unsynced, scans for an index `i` where `buf[i] == 0x47` and `len(buf) >= i + 189` and `buf[i + 188] == 0x47` (verifying true 188-byte packet stride so a stray `0x47` in noise is skipped); once synced, slices complete `188`-byte multiples and retains trailing remainder bytes.
- `DirectMpegTsPipeline.stream_chunks(open_fn, stop_event)`: starts a daemon reader thread pushing aligned chunks (or exception / `None` EOF sentinel) to an `asyncio.Queue` via `loop.call_soon_threadsafe`. Stores the `OpenedStream` reference so that on generator exit/cancellation (`finally`), it sets `stop_event` AND invokes `opened.close()` immediately to unblock any in-flight `fd.read()`.

- [ ] **Step 4: Run tests and ruff check**

Run: `uv run pytest tests/test_pipelines.py -v && uv run ruff check src tests`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/streamlink_web/pipelines/ tests/test_pipelines.py
git commit -m "feat: add StreamPipeline abstraction and DirectMpegTsPipeline"
```

---

### Task 4: Lazy 1-to-N `StreamBroadcaster`

**Files:**
- Create: `src/streamlink_web/broadcaster.py`
- Test: `tests/test_broadcaster.py`

**Interfaces:**
- Consumes: `StreamPipeline` (`stream_chunks`), `OpenedStream`
- Produces:
  - `StreamBroadcaster(pipeline: StreamPipeline, open_fn: Callable[[], OpenedStream], idle_grace_seconds: float = 3.0, subscriber_queue_size: int = 64, on_viewer_count_change: Callable[[int], Awaitable[None]] | None = None, on_stream_error: Callable[[str], Awaitable[None]] | None = None)`
  - Properties/methods: `viewer_count: int`, `is_active: bool`, `subscribe() -> AsyncIterator[bytes]`, `async close() -> None`

- [ ] **Step 1: Write failing tests in `tests/test_broadcaster.py`**

```python
import asyncio
import threading
import pytest
from streamlink_web.broadcaster import StreamBroadcaster


class FakePipeline:
    name = "direct_ts"
    content_type = "video/mp2t"
    player_mode = "mpegts"

    def __init__(self, script_fn):
        self.script_fn = script_fn
        self.open_count = 0

    async def stream_chunks(self, open_fn, stop_event: threading.Event):
        self.open_count += 1
        async for chunk in self.script_fn(self.open_count, stop_event):
            yield chunk


@pytest.mark.asyncio
async def test_lazy_connect_multi_viewer_fanout_and_idle_grace_disconnect():
    chunks_sent = [b"A" * 188, b"B" * 188, b"C" * 188]
    release = asyncio.Event()

    async def script(attempt, stop_event):
        await release.wait()
        for c in chunks_sent:
            if stop_event.is_set():
                return
            yield c
            await asyncio.sleep(0.01)
        while not stop_event.is_set():
            await asyncio.sleep(0.01)

    counts = []

    async def on_count(n):
        counts.append(n)

    pipe = FakePipeline(script)
    bc = StreamBroadcaster(pipe, lambda: None, idle_grace_seconds=0.1, on_viewer_count_change=on_count)
    assert pipe.open_count == 0  # lazy: 0 upstream opens before any viewer

    async def consume(n_chunks):
        got = []
        async for c in bc.subscribe():
            got.append(c)
            if len(got) >= n_chunks:
                break
        return got

    t1 = asyncio.create_task(consume(3))
    t2 = asyncio.create_task(consume(3))
    await asyncio.sleep(0.02)
    assert pipe.open_count == 1
    assert bc.viewer_count == 2
    release.set()

    r1, r2 = await asyncio.gather(t1, t2)
    assert r1 == chunks_sent
    assert r2 == chunks_sent
    assert bc.viewer_count == 0
    await asyncio.sleep(0.18)
    assert bc.is_active is False


@pytest.mark.asyncio
async def test_grace_timer_cancelled_when_viewer_reconnects_within_window():
    async def script(attempt, stop_event):
        while not stop_event.is_set():
            yield b"X" * 188
            await asyncio.sleep(0.02)

    pipe = FakePipeline(script)
    bc = StreamBroadcaster(pipe, lambda: None, idle_grace_seconds=0.15)

    async for _ in bc.subscribe():
        break  # disconnect viewer 1 -> starts 150ms grace timer

    await asyncio.sleep(0.05)  # reconnect before grace expires
    got = []
    async for c in bc.subscribe():
        got.append(c)
        if len(got) >= 8:  # spans well past original 150ms timer
            break

    assert pipe.open_count == 1  # reused without killing viewer 2
    assert len(got) == 8
    await bc.close()


@pytest.mark.asyncio
async def test_one_shot_connect_retry_and_midstream_fail_fast():
    errors = []

    async def on_err(msg):
        errors.append(msg)

    async def retry_then_fail_midstream(attempt, stop_event):
        if attempt == 1:
            raise RuntimeError("stale token")
        yield b"OK" * 94
        raise RuntimeError("channel went offline")

    pipe = FakePipeline(retry_then_fail_midstream)
    bc = StreamBroadcaster(pipe, lambda: None, idle_grace_seconds=0.05, on_stream_error=on_err)

    got = [c async for c in bc.subscribe()]
    assert got == [b"OK" * 94]
    assert pipe.open_count == 2  # 1 initial fail -> 1 transparent retry -> mid-stream fail-fast (no 3rd attempt)
    assert len(errors) == 1
    assert "channel went offline" in errors[0]


@pytest.mark.asyncio
async def test_slow_consumer_evicted_without_stalling_fast_viewer():
    async def script(attempt, stop_event):
        for i in range(10):
            yield bytes([i]) * 188
            await asyncio.sleep(0.005)

    pipe = FakePipeline(script)
    bc = StreamBroadcaster(pipe, lambda: None, subscriber_queue_size=2, idle_grace_seconds=0.05)

    async def slow_viewer():
        got = []
        async for c in bc.subscribe():
            got.append(c)
            await asyncio.sleep(0.2)
        return got

    async def fast_viewer():
        return [c async for c in bc.subscribe()]

    slow_task = asyncio.create_task(slow_viewer())
    fast_task = asyncio.create_task(fast_viewer())
    fast_res = await fast_task
    slow_res = await slow_task
    assert len(fast_res) == 10
    assert len(slow_res) < 10
```

- [ ] **Step 2: Run test to verify it fails**

Run: `uv run pytest tests/test_broadcaster.py -v`
Expected: FAIL (`ModuleNotFoundError`)

- [ ] **Step 3: Implement `src/streamlink_web/broadcaster.py`**

Key mechanics:
- Tracks `_subscribers: set[asyncio.Queue[bytes | None]]`, `_reader_task`, `_grace_task`, `_stop_event`.
- On `subscribe()`: cancels `_grace_task` if running, registers bounded queue (`maxsize=subscriber_queue_size`), notifies `on_viewer_count_change`, starts `_reader_task` if not running. In `finally`: removes queue, notifies count, and schedules `_grace_task` if count reaches 0.
- Inside `_reader_loop()`: tracks `yielded_any = False` and `attempts = 0`. If `pipeline.stream_chunks(...)` raises or ends with `yielded_any == False` and `attempts == 0` (initial connect failure), retries once (`attempts += 1`). Once any chunk has been delivered (`yielded_any == True`) or the retry fails, fails fast: calls `on_stream_error(msg)` (if error) and pushes `None` sentinel to all subscribers.
- On fan-out: `queue.put_nowait(chunk)`; on `asyncio.QueueFull`, removes that slow subscriber and attempts to wake it with `None` (clearing 1 item first if full) without blocking the loop.
- On `close()`: sets `_closed = True`, cancels `_grace_task` and `_reader_task`, sets `_stop_event`, sends `None` to all subscribers, and awaits `_reader_task` cancellation cleanup.

- [ ] **Step 4: Run tests and ruff check**

Run: `uv run pytest tests/test_broadcaster.py -v && uv run ruff check src tests`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/streamlink_web/broadcaster.py tests/test_broadcaster.py
git commit -m "feat: add lazy 1-to-N StreamBroadcaster with connect retry and grace disconnect"
```

---

### Task 5: `StreamManager` Lifecycle, State Restoration, Quick-Play, and WebSocket Hub

**Files:**
- Create: `src/streamlink_web/ws.py`, `src/streamlink_web/manager.py`
- Test: `tests/test_manager.py`

**Interfaces:**
- Consumes: `AppConfig`, `StateStore`, `StreamlinkClient`, `PipelineRegistry`, `StreamBroadcaster`, models from `streamlink_web.models`
- Produces:
  - `ConnectionManager` in `streamlink_web.ws`: `async connect(ws: WebSocket) -> None`, `disconnect(ws: WebSocket) -> None`, `async broadcast(payload: dict) -> None`
  - `StreamManager(config: AppConfig, store: StateStore, client: StreamlinkClient, pipelines: PipelineRegistry, ws_manager: ConnectionManager)` with:
    - `async startup() -> None` (loads state, restores `desired_state == "running"` favorites)
    - `async shutdown() -> None` (closes broadcasters without changing `desired_state`)
    - `list_streams() -> list[StreamView]`
    - `get_stream(stream_id: str) -> StreamView | None`
    - `async probe_url(url: str) -> StreamMetadata`
    - `async probe_stream(stream_id: str) -> StreamView`
    - `async create_favorite(req: CreateStreamRequest) -> StreamView`
    - `async update_stream(stream_id: str, req: UpdateStreamRequest) -> StreamView`
    - `async delete_stream(stream_id: str) -> None`
    - `async start_stream(stream_id: str, quality: str | None = None) -> StreamView`
    - `async stop_stream(stream_id: str) -> StreamView | None` (returns `None` if ephemeral Quick-Play was removed)
    - `async quick_play(req: QuickPlayRequest) -> StreamView`
    - `get_broadcaster(stream_id: str) -> tuple[StreamBroadcaster, StreamPipeline]` (raises `KeyError` if unknown, `RuntimeError` if not running)

- [ ] **Step 1: Write failing tests in `tests/test_manager.py`**

```python
import io
import pytest
from streamlink_web.config import AppConfig
from streamlink_web.manager import StreamManager
from streamlink_web.models import CreateStreamRequest, QuickPlayRequest, StreamMetadata, UpdateStreamRequest
from streamlink_web.pipelines.base import create_default_registry
from streamlink_web.store import StateStore
from streamlink_web.streamlink_client import OpenedStream, StreamOfflineError
from streamlink_web.ws import ConnectionManager


class FakeClient:
    def __init__(self, offline_urls=None):
        self.offline_urls = set(offline_urls or [])
        self.open_calls = 0

    async def probe(self, url: str) -> StreamMetadata:
        if url in self.offline_urls:
            raise StreamOfflineError("Channel offline")
        return StreamMetadata(plugin="twitch", author="demo", title="Live", available_qualities=["1080p60", "720p", "best"])

    def open_stream(self, url: str, quality: str) -> OpenedStream:
        self.open_calls += 1
        pkt = bytes([0x47]) + bytes(187)
        return OpenedStream(io.BytesIO(pkt * 10), StreamMetadata(plugin="twitch", available_qualities=["best"]), quality)


class RecordingWs(ConnectionManager):
    def __init__(self):
        super().__init__()
        self.events = []

    async def broadcast(self, payload: dict) -> None:
        self.events.append(payload)


@pytest.mark.asyncio
async def test_favorites_start_stop_and_restart_restoration(tmp_path):
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    client = FakeClient()
    ws = RecordingWs()

    mgr = StreamManager(cfg, store, client, create_default_registry(), ws)
    await mgr.startup()
    s1 = await mgr.create_favorite(CreateStreamRequest(name="LiveOne", url="https://twitch.tv/live1", quality="1080p60", start=True))
    s2 = await mgr.create_favorite(CreateStreamRequest(name="OfflineSoon", url="https://twitch.tv/off2", quality="best", start=True))
    assert s1.runtime_state == "running"
    assert client.open_calls == 0  # zero traffic when 0 viewers

    # Graceful shutdown preserves desired_state="running"
    await mgr.shutdown()

    # Restart: off2 went offline while app was down
    client2 = FakeClient(offline_urls={"https://twitch.tv/off2"})
    mgr2 = StreamManager(cfg, store, client2, create_default_registry(), RecordingWs())
    await mgr2.startup()
    views = {v.id: v for v in mgr2.list_streams()}
    assert views[s1.id].desired_state == "running"
    assert views[s1.id].runtime_state == "running"
    assert views[s2.id].desired_state == "running"
    assert views[s2.id].runtime_state == "error"
    assert views[s2.id].error_message is not None
    await mgr2.shutdown()


@pytest.mark.asyncio
async def test_quick_play_is_ephemeral_and_promotable_to_favorite(tmp_path):
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, FakeClient(), create_default_registry(), ws)
    await mgr.startup()

    qp = await mgr.quick_play(QuickPlayRequest(url="https://twitch.tv/temp"))
    assert qp.is_favorite is False
    assert qp.runtime_state == "running"
    assert (await store.load()).streams == []  # not persisted

    # Promote to favorite
    promoted = await mgr.update_stream(qp.id, UpdateStreamRequest(is_favorite=True, name="Saved"))
    assert promoted.is_favorite is True
    assert len((await store.load()).streams) == 1

    # Another quick-play removed on stop
    qp2 = await mgr.quick_play(QuickPlayRequest(url="https://twitch.tv/temp2"))
    res = await mgr.stop_stream(qp2.id)
    assert res is None
    assert mgr.get_stream(qp2.id) is None
    assert any(e["type"] == "stream_deleted" and e["stream_id"] == qp2.id for e in ws.events)
    await mgr.shutdown()


@pytest.mark.asyncio
async def test_delete_running_stream_closes_active_broadcaster(tmp_path):
    cfg = AppConfig(data_dir=tmp_path)
    store = StateStore(tmp_path / "state.json")
    ws = RecordingWs()
    mgr = StreamManager(cfg, store, FakeClient(), create_default_registry(), ws)
    await mgr.startup()
    s = await mgr.create_favorite(CreateStreamRequest(name="DelMe", url="https://twitch.tv/del", start=True))
    bc, _ = mgr.get_broadcaster(s.id)
    await mgr.delete_stream(s.id)
    assert mgr.get_stream(s.id) is None
    assert any(e["type"] == "stream_deleted" and e["stream_id"] == s.id for e in ws.events)
    assert bc.is_active is False
```

- [ ] **Step 2: Run test to verify it fails**

Run: `uv run pytest tests/test_manager.py -v`
Expected: FAIL (`ModuleNotFoundError`)

- [ ] **Step 3: Implement `src/streamlink_web/ws.py` and `src/streamlink_web/manager.py`**

- `ws.py`: `ConnectionManager` tracks active `WebSocket` connections and broadcasts JSON dicts, pruning broken sockets cleanly.
- `manager.py`: Holds `_entries: dict[str, _StreamEntry]` (persisted metadata + runtime state + optional `StreamBroadcaster`). Persists only entries with `is_favorite == True` to `StateStore`. Changing `url`, `quality`, or `pipeline` on a running stream closes and recreates its broadcaster so active viewers reconnect cleanly. Validates requested quality against probed `available_qualities` when starting (allowing `"best"`/`"worst"` or any quality returned by probe, raising `QualityNotAvailableError` otherwise). Broadcasts `stream_updated` on every state/metadata/viewer-count change and `stream_deleted` on deletion or ephemeral Quick-Play stop.

- [ ] **Step 4: Run tests and ruff check**

Run: `uv run pytest tests/test_manager.py -v && uv run ruff check src tests`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/streamlink_web/ws.py src/streamlink_web/manager.py tests/test_manager.py
git commit -m "feat: add StreamManager lifecycle, state restoration, quick-play, and WS hub"
```

---

### Task 6: FastAPI Application, Routes, Static SPA Serving, and CLI Entrypoint

**Files:**
- Create: `src/streamlink_web/routes/__init__.py`, `src/streamlink_web/routes/api.py`, `src/streamlink_web/routes/media.py`, `src/streamlink_web/routes/ws.py`, `src/streamlink_web/main.py`, `src/streamlink_web/__main__.py`, `src/streamlink_web/static/.gitkeep`
- Test: `tests/test_api_and_ws.py`

**Interfaces:**
- Consumes: `AppConfig`, `load_config`, `StateStore`, `StreamlinkClient`, `RealStreamlinkClient`, `PipelineRegistry`, `create_default_registry`, `ConnectionManager`, `StreamManager`, models from `streamlink_web.models`
- Produces:
  - `create_app(config: AppConfig | None = None, streamlink_client: StreamlinkClient | None = None, static_dir: Path | None = None) -> FastAPI` in `streamlink_web.main`
  - REST endpoints: `GET /api/health`, `POST /api/probe`, `GET /api/streams`, `POST /api/streams`, `PATCH /api/streams/{stream_id}`, `DELETE /api/streams/{stream_id}`, `POST /api/streams/{stream_id}/start`, `POST /api/streams/{stream_id}/stop`, `POST /api/streams/{stream_id}/probe`, `POST /api/quick-play`
  - Media endpoint: `GET /streams/{stream_id}/stream.ts`
  - WebSocket endpoint: `WS /ws`
  - CLI entrypoint `main()` in `streamlink_web.__main__`

- [ ] **Step 1: Write failing tests in `tests/test_api_and_ws.py`**

```python
import io
from fastapi.testclient import TestClient
from streamlink_web.config import AppConfig
from streamlink_web.main import create_app
from streamlink_web.models import StreamMetadata
from streamlink_web.streamlink_client import OpenedStream


class ApiFakeClient:
    async def probe(self, url: str) -> StreamMetadata:
        return StreamMetadata(plugin="twitch", author="alice", title="Test", available_qualities=["1080p60", "720p", "best"])

    def open_stream(self, url: str, quality: str) -> OpenedStream:
        pkt = bytes([0x47]) + bytes([1]) * 187
        return OpenedStream(io.BytesIO(pkt * 8), StreamMetadata(plugin="twitch", available_qualities=["best"]), quality)


def test_rest_lifecycle_media_headers_and_ws_events(tmp_path):
    static_dir = tmp_path / "static"
    static_dir.mkdir()
    (static_dir / "index.html").write_text("<html>SPA</html>")

    app = create_app(
        config=AppConfig(data_dir=tmp_path),
        streamlink_client=ApiFakeClient(),
        static_dir=static_dir,
    )

    with TestClient(app) as client:
        # Health & SPA fallback
        h = client.get("/api/health")
        assert h.status_code == 200
        assert "lan_urls" in h.json()
        assert client.get("/watch/abc").text == "<html>SPA</html>"
        assert client.get("/api/does-not-exist").status_code == 404

        # Invalid URL rejected with 422
        assert client.post("/api/streams", json={"name": "Bad", "url": "file:///etc/passwd"}).status_code == 422

        # Create, start, stream, and stop with WS snapshot + events
        with client.websocket_connect("/ws") as ws:
            snap = ws.receive_json()
            assert snap == {"type": "snapshot", "streams": []}

            created = client.post("/api/streams", json={"name": "Alice", "url": "https://twitch.tv/alice", "quality": "1080p60"}).json()
            sid = created["id"]
            ev1 = ws.receive_json()
            assert ev1["type"] == "stream_updated" and ev1["stream"]["id"] == sid

            # Stopped stream returns 409 on media endpoint
            assert client.get(f"/streams/{sid}/stream.ts").status_code == 409

            # Bad quality returns 400 listing available qualities
            bad_q = client.post(f"/api/streams/{sid}/start", json={"quality": "4k"})
            assert bad_q.status_code == 400
            assert "1080p60" in bad_q.json()["detail"]

            # Start valid quality and fetch MPEG-TS stream
            started = client.post(f"/api/streams/{sid}/start", json={"quality": "1080p60"})
            assert started.status_code == 200
            assert started.json()["runtime_state"] == "running"

            media = client.get(f"/streams/{sid}/stream.ts")
            assert media.status_code == 200
            assert media.headers["content-type"].startswith("video/mp2t")
            assert media.headers["access-control-allow-origin"] == "*"
            assert media.content[0] == 0x47
            assert len(media.content) % 188 == 0

            # Stop and delete
            assert client.post(f"/api/streams/{sid}/stop").status_code == 200
            assert client.delete(f"/api/streams/{sid}").status_code == 204
```

Also add an async test `test_stop_stream_terminates_active_http_viewer(tmp_path)` using `httpx.AsyncClient(transport=ASGITransport(app=app))` against an infinite fake `StreamIO` that opens `/streams/{sid}/stream.ts`, reads 1 chunk, calls `POST /api/streams/{sid}/stop` concurrently, and asserts the HTTP stream terminates cleanly and `StreamIO.close()` was called.

- [ ] **Step 2: Run test to verify it fails**

Run: `uv run pytest tests/test_api_and_ws.py -v`
Expected: FAIL (`ModuleNotFoundError`)

- [ ] **Step 3: Implement `routes/api.py`, `routes/media.py`, `routes/ws.py`, `main.py`, and `__main__.py`**

- Map domain exceptions cleanly in `routes/api.py`: `KeyError` → `404`, `NoPluginFoundError` / `QualityNotAvailableError` → `400`, `StreamOfflineError` → `503`, `StreamProbeError` → `502`. Accept `req: StartStreamRequest | None = None` on `POST /api/streams/{stream_id}/start` so bodyless calls work.
- `routes/media.py`: `GET /streams/{stream_id}/stream.ts` (and `OPTIONS` CORS preflight) streams from `broadcaster.subscribe()` via `StreamingResponse(..., media_type=pipeline.content_type)` with `Access-Control-Allow-Origin: *`, `Cache-Control: no-cache, no-store`, `X-Content-Type-Options: nosniff`. Returns `404` if stream unknown, `409` if stopped.
- `routes/ws.py`: On connect, registers socket, sends `{"type": "snapshot", "streams": [...]}` immediately, loops waiting for disconnect cleanly.
- `main.py`: Lifespan calls `await manager.startup()` on enter and `await manager.shutdown()` on exit. Registers `/api`, `/streams`, `/ws` routers first; mounts static assets from `static_dir` (`Path(__file__).parent / "static"` by default) and registers SPA fallback catch-all that explicitly returns `404` for unmatched `/api/*`, `/streams/*`, `/ws` paths.
- `__main__.py`: Loads `AppConfig`, prints Local & TV/LAN URLs, and runs `uvicorn.run(...)` with `timeout_keep_alive=30`.

- [ ] **Step 4: Run full backend test suite and ruff check**

Run: `uv run pytest -v && uv run ruff check src tests`
Expected: PASS (all backend unit + integration tests pass)

- [ ] **Step 5: Commit**

```bash
git add src/streamlink_web/ tests/test_api_and_ws.py
git commit -m "feat: add FastAPI routes, media streaming endpoint, WebSockets, and static serving"
```

---

### Task 7: Frontend Scaffolding & Typed API / WebSocket Client Layer

**Files:**
- Create: `frontend/package.json`, `frontend/tsconfig.json`, `frontend/vite.config.ts`, `frontend/vitest.config.ts`, `frontend/.oxlintrc.json`, `frontend/index.html`, `frontend/src/api/types.ts`, `frontend/src/api/client.ts`, `frontend/src/api/useStreamsSocket.ts`, `frontend/src/test/setup.ts`, `frontend/src/test/useStreamsSocket.test.tsx`

**Interfaces:**
- Consumes: Backend REST `/api/*`, `/ws`, `/streams/{id}/stream.ts` contracts from Task 6
- Produces:
  - TypeScript types matching `StreamView`, `StreamMetadata`, `HealthResponse`, `WsEvent` in `frontend/src/api/types.ts`
  - Typed API functions (`getHealth`, `listStreams`, `createStream`, `updateStream`, `deleteStream`, `startStream`, `stopStream`, `probeStream`, `probeUrl`, `quickPlay`) in `frontend/src/api/client.ts`
  - `useStreamsSocket()` hook returning `{ streams: StreamView[], connected: boolean, error: string | null }` in `frontend/src/api/useStreamsSocket.ts`

- [ ] **Step 1: Scaffold `frontend/` with npm packages and build/lint/test configs**

Create `frontend/package.json` with:
- Dependencies: `react`, `react-dom`, `@mantine/core`, `@mantine/hooks`, `@mantine/notifications`, `lucide-react`, `mpegts.js`
- Dev dependencies: `typescript`, `@types/react`, `@types/react-dom`, `vite`, `@vitejs/plugin-react`, `vitest`, `jsdom`, `@testing-library/react`, `@testing-library/user-event`, `@testing-library/jest-dom`, `@playwright/test`, `oxlint`, `oxfmt`
- Scripts: `dev`, `build`, `test` (`vitest run`), `lint` (`oxlint src e2e`), `format` (`oxfmt src e2e`), `format:check` (`oxfmt --check src e2e`), `typecheck` (`tsc --noEmit`), `test:e2e` (`playwright test`).
Configure `frontend/vite.config.ts` with `build: { outDir: '../src/streamlink_web/static', emptyOutDir: true }` and dev proxy forwarding `/api`, `/streams`, and `/ws` (`ws: true`) to `http://127.0.0.1:8000`.
Run `npm --prefix frontend install`.

- [ ] **Step 2: Write failing tests in `frontend/src/test/useStreamsSocket.test.tsx`**

```tsx
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStreamsSocket } from '../api/useStreamsSocket';
import type { StreamView } from '../api/types';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  close() {
    this.closed = true;
  }
}

const sampleStream: StreamView = {
  id: 's1',
  name: 'Alice',
  url: 'https://twitch.tv/alice',
  quality: '1080p60',
  pipeline: 'direct_ts',
  desired_state: 'running',
  runtime_state: 'running',
  is_favorite: true,
  viewer_count: 1,
  error_message: null,
  stream_url: '/streams/s1/stream.ts',
  player_mode: 'mpegts',
  last_metadata: null,
};

describe('useStreamsSocket', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('applies snapshot, stream_updated, and stream_deleted events', () => {
    const { result } = renderHook(() => useStreamsSocket());
    const ws = FakeWebSocket.instances[0];

    act(() => {
      ws.onopen?.();
      ws.onmessage?.({ data: JSON.stringify({ type: 'snapshot', streams: [sampleStream] }) });
    });
    expect(result.current.connected).toBe(true);
    expect(result.current.streams).toHaveLength(1);

    act(() => {
      ws.onmessage?.({
        data: JSON.stringify({ type: 'stream_updated', stream: { ...sampleStream, viewer_count: 2 } }),
      });
    });
    expect(result.current.streams[0].viewer_count).toBe(2);

    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'stream_deleted', stream_id: 's1' }) });
    });
    expect(result.current.streams).toHaveLength(0);
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npm --prefix frontend test`
Expected: FAIL (`Cannot find module '../api/useStreamsSocket'`)

- [ ] **Step 4: Implement `frontend/src/api/types.ts`, `client.ts`, `useStreamsSocket.ts`, and `test/setup.ts`**

- `client.ts`: `apiFetch` helper parsing FastAPI `{ detail }` errors into `ApiError(status, message)` and exporting typed wrappers for all REST endpoints.
- `useStreamsSocket.ts`: Opens `ws://` (or `wss://`) `/ws` relative to `window.location.host`, updates stream list immutably on `snapshot`/`stream_updated`/`stream_deleted`, and schedules bounded reconnect backoff on close (cleaning up timers and sockets on unmount).

- [ ] **Step 5: Run Vitest, typecheck, oxlint, and oxfmt check**

Run: `npm --prefix frontend test && npm --prefix frontend run typecheck && npm --prefix frontend run lint && npm --prefix frontend run format:check`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add frontend/ src/streamlink_web/static/.gitkeep
git commit -m "feat: scaffold React/Mantine/Vite frontend and typed API/WebSocket client"
```

---

### Task 8: Frontend Dashboard UI (QuickPlayBar, StreamCard, FavoriteModal)

**Files:**
- Create: `frontend/src/components/QuickPlayBar.tsx`, `frontend/src/components/StreamCard.tsx`, `frontend/src/components/FavoriteModal.tsx`, `frontend/src/components/Dashboard.tsx`
- Test: `frontend/src/test/Dashboard.test.tsx`

**Interfaces:**
- Consumes: `frontend/src/api/types.ts`, `frontend/src/api/client.ts`
- Produces:
  - `Dashboard({ streams, connected, lanUrls, onWatch }: DashboardProps)` rendering TV-safe top padding (`>= 24px`, never fixed at `top: 0`), LAN URL badge, `QuickPlayBar` (with Probe + Quick Play), Active Quick-Play strip (Watch / Stop / Save as Favorite), Favorites grid of `StreamCard` items (Start/Stop/Watch/Edit/Delete + Quality selector + Probe refresh button), and `FavoriteModal` (Add/Edit with Probe).

- [ ] **Step 1: Write failing tests in `frontend/src/test/Dashboard.test.tsx`**

```tsx
import { MantineProvider } from '@mantine/core';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '../api/client';
import { Dashboard } from '../components/Dashboard';
import type { StreamView } from '../api/types';

vi.mock('../api/client');

const favRunning: StreamView = {
  id: 'f1',
  name: 'Channel One',
  url: 'https://twitch.tv/one',
  quality: '1080p60',
  pipeline: 'direct_ts',
  desired_state: 'running',
  runtime_state: 'running',
  is_favorite: true,
  viewer_count: 2,
  error_message: null,
  stream_url: '/streams/f1/stream.ts',
  player_mode: 'mpegts',
  last_metadata: {
    plugin: 'twitch',
    author: 'ChannelOne',
    title: 'Finals Match',
    category: 'Esports',
    available_qualities: ['1080p60', '720p60', 'best'],
    probed_at: '2026-12-03T12:00:00Z',
  },
};

const quickPlayActive: StreamView = {
  ...favRunning,
  id: 'q1',
  name: 'Temp Stream',
  is_favorite: false,
  viewer_count: 0,
};

function renderDashboard(onWatch = vi.fn()) {
  return render(
    <MantineProvider forceColorScheme="dark">
      <Dashboard
        streams={[favRunning, quickPlayActive]}
        connected={true}
        lanUrls={['http://192.168.0.24:8000/']}
        onWatch={onWatch}
      />
    </MantineProvider>,
  );
}

describe('Dashboard', () => {
  beforeEach(() => vi.resetAllMocks());

  it('displays LAN URL, favorite metadata, viewer count, and invokes Watch/Stop', async () => {
    const user = userEvent.setup();
    const onWatch = vi.fn();
    vi.mocked(api.stopStream).mockResolvedValue(null);
    renderDashboard(onWatch);

    expect(screen.getByText(/192\.168\.0\.24:8000/)).toBeInTheDocument();
    expect(screen.getByText('Finals Match')).toBeInTheDocument();
    expect(screen.getByText(/2 watching/i)).toBeInTheDocument();

    await user.click(screen.getAllByRole('button', { name: /watch/i })[0]);
    expect(onWatch).toHaveBeenCalledWith('f1');

    await user.click(screen.getAllByRole('button', { name: /stop/i })[0]);
    await waitFor(() => expect(api.stopStream).toHaveBeenCalledWith('f1'));
  });

  it('supports quick-play launch and promoting active quick-play to favorite', async () => {
    const user = userEvent.setup();
    const onWatch = vi.fn();
    vi.mocked(api.quickPlay).mockResolvedValue({ ...quickPlayActive, id: 'q2' });
    vi.mocked(api.updateStream).mockResolvedValue({ ...quickPlayActive, is_favorite: true });
    renderDashboard(onWatch);

    await user.type(screen.getByPlaceholderText(/paste any stream url/i), 'https://twitch.tv/new');
    await user.click(screen.getByRole('button', { name: /quick play/i }));
    await waitFor(() => expect(api.quickPlay).toHaveBeenCalledWith({ url: 'https://twitch.tv/new', quality: 'best' }));
    expect(onWatch).toHaveBeenCalledWith('q2');

    await user.click(screen.getByRole('button', { name: /save as favorite/i }));
    await waitFor(() => expect(api.updateStream).toHaveBeenCalledWith('q1', { is_favorite: true }));
  });

  it('opens Add Favorite modal, probes qualities, and creates favorite', async () => {
    const user = userEvent.setup();
    vi.mocked(api.probeUrl).mockResolvedValue({
      plugin: 'twitch',
      author: 'Bob',
      title: 'Painting',
      category: 'Art',
      available_qualities: ['720p', 'best'],
      probed_at: '2026-12-03T12:00:00Z',
    });
    vi.mocked(api.createStream).mockResolvedValue(favRunning);
    renderDashboard();

    await user.click(screen.getByRole('button', { name: /add favorite/i }));
    await user.type(screen.getByLabelText(/stream url/i), 'https://twitch.tv/bob');
    await user.click(screen.getByRole('button', { name: /probe/i }));
    await waitFor(() => expect(api.probeUrl).toHaveBeenCalledWith('https://twitch.tv/bob'));

    await user.click(screen.getByRole('button', { name: /save favorite/i }));
    await waitFor(() => expect(api.createStream).toHaveBeenCalled());
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix frontend test`
Expected: FAIL (`Cannot find module '../components/Dashboard'`)

- [ ] **Step 3: Implement `QuickPlayBar.tsx`, `StreamCard.tsx`, `FavoriteModal.tsx`, and `Dashboard.tsx`**

Use Mantine components (`Container`, `Card`, `Group`, `Stack`, `Button`, `TextInput`, `Select`, `Badge`, `Modal`, `ActionIcon`) and `lucide-react` icons only. Ensure large TV-friendly touch/focus targets and `pt={28}` top spacing so the LG webOS browser address bar does not cover the header or QuickPlayBar.

- [ ] **Step 4: Run Vitest, typecheck, oxlint, and oxfmt check**

Run: `npm --prefix frontend test && npm --prefix frontend run typecheck && npm --prefix frontend run lint && npm --prefix frontend run format:check`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add frontend/src/components/ frontend/src/test/Dashboard.test.tsx
git commit -m "feat: add Dashboard, QuickPlayBar, StreamCard, and FavoriteModal UI"
```

---

### Task 9: TV-Safe `VideoPlayer` View and `App` Wiring

**Files:**
- Create: `frontend/src/components/VideoPlayer.tsx`, `frontend/src/App.tsx`, `frontend/src/main.tsx`
- Modify: `frontend/index.html`
- Test: `frontend/src/test/VideoPlayer.test.tsx`

**Interfaces:**
- Consumes: `StreamView`, `useStreamsSocket`, `Dashboard`, `mpegts.js`, `api.startStream` / `api.stopStream`
- Produces:
  - `VideoPlayer({ stream, onBack }: VideoPlayerProps)` with proven webOS playback & layout settings
  - Complete SPA in `App.tsx` (client-side URL sync between `/` and `/watch/:streamId`, WebSocket state, Mantine dark theme + Notifications)

- [ ] **Step 1: Write failing tests in `frontend/src/test/VideoPlayer.test.tsx`**

```tsx
import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StreamView } from '../api/types';

const mockPlayer = {
  attachMediaElement: vi.fn(),
  load: vi.fn(),
  play: vi.fn(),
  pause: vi.fn(),
  unload: vi.fn(),
  detachMediaElement: vi.fn(),
  destroy: vi.fn(),
  on: vi.fn(),
};

const createPlayerMock = vi.fn(() => mockPlayer);

vi.mock('mpegts.js', () => ({
  default: {
    getFeatureList: () => ({ mseLivePlayback: true }),
    createPlayer: (...args: unknown[]) => createPlayerMock(...args),
    Events: { ERROR: 'error', STATISTICS_INFO: 'statistics_info' },
  },
}));

import { VideoPlayer } from '../components/VideoPlayer';

const runningStream: StreamView = {
  id: 's1',
  name: 'Channel One',
  url: 'https://twitch.tv/one',
  quality: '1080p60',
  pipeline: 'direct_ts',
  desired_state: 'running',
  runtime_state: 'running',
  is_favorite: true,
  viewer_count: 1,
  error_message: null,
  stream_url: '/streams/s1/stream.ts',
  player_mode: 'mpegts',
  last_metadata: null,
};

describe('VideoPlayer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
  });

  it('initializes mpegts.js with liveBufferLatencyChasing=false and autoCleanupSourceBuffer=true', () => {
    render(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer stream={runningStream} onBack={vi.fn()} />
      </MantineProvider>,
    );

    expect(createPlayerMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'mpegts', isLive: true, url: '/streams/s1/stream.ts' }),
      expect.objectContaining({
        liveBufferLatencyChasing: false,
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 30,
        autoCleanupMinBackwardDuration: 15,
      }),
    );
    expect(mockPlayer.attachMediaElement).toHaveBeenCalled();
    expect(mockPlayer.load).toHaveBeenCalled();
  });

  it('keeps controls bottom-docked (never top: 0) and hides/restores controls via Hide UI / H key', async () => {
    const user = userEvent.setup();
    render(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer stream={runningStream} onBack={vi.fn()} />
      </MantineProvider>,
    );

    const bar = screen.getByTestId('player-controls');
    expect(bar.style.top).toBe('');
    await user.click(screen.getByRole('button', { name: /hide/i }));
    expect(screen.getByRole('button', { name: /controls/i })).toBeVisible();

    fireEvent.keyDown(document, { key: 'h' });
    expect(screen.getByRole('button', { name: /back/i })).toBeVisible();
  });

  it('shows stopped overlay when stream becomes stopped over WebSocket', () => {
    render(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer stream={{ ...runningStream, runtime_state: 'stopped' }} onBack={vi.fn()} />
      </MantineProvider>,
    );
    expect(screen.getByText(/stream is stopped/i)).toBeInTheDocument();
  });

  it('destroys and recreates player when stream quality changes over WebSocket', () => {
    const { rerender } = render(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer stream={runningStream} onBack={vi.fn()} />
      </MantineProvider>,
    );
    expect(createPlayerMock).toHaveBeenCalledTimes(1);

    rerender(
      <MantineProvider forceColorScheme="dark">
        <VideoPlayer stream={{ ...runningStream, quality: '720p60' }} onBack={vi.fn()} />
      </MantineProvider>,
    );
    expect(mockPlayer.destroy).toHaveBeenCalledTimes(1);
    expect(createPlayerMock).toHaveBeenCalledTimes(2);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix frontend test`
Expected: FAIL (`Cannot find module '../components/VideoPlayer'`)

- [ ] **Step 3: Implement `VideoPlayer.tsx`, `App.tsx`, `main.tsx`, and `frontend/index.html`**

- `VideoPlayer.tsx`:
  - Bundles `mpegts.js` directly; uses `liveBufferLatencyChasing: false`, `autoCleanupSourceBuffer: true`, `autoCleanupMaxBackwardDuration: 30`, `autoCleanupMinBackwardDuration: 15`, `enableWorker: false`, `enableStashBuffer: true`, `stashInitialSize: 384 * 1024`.
  - Destroys and recreates player cleanly on `stream.id`, `stream.quality`, `stream.stream_url`, or `mode` (`mpegts` vs `native`) change, and on unmount.
  - Controls bar positioned with `position: fixed; bottom: 88px; left: 32px; right: 32px` (never `top: 0`), Show Controls button at `bottom: 88px; right: 32px`, centered "Click / Press OK to Unmute" banner on `NotAllowedError` autoplay fallback, and TV remote keys (`413` Stop/Back, `415`/`19`/`MediaPlayPause` Play/Pause, `F` fullscreen, `H`/`Escape` toggle controls).
  - When `stream.runtime_state !== 'running'`, tears down the player and displays a centered status overlay (with Restart & Back buttons).
- `App.tsx`: Manages path routing (`/` vs `/watch/:id` using `window.history.pushState` + `popstate`), loads `/api/health` once for LAN URLs, and feeds `useStreamsSocket()` state into `Dashboard` and `VideoPlayer`.
- `main.tsx`: Wraps `<App />` in `<MantineProvider defaultColorScheme="dark">` + `<Notifications position="bottom-right" />` (never top-right, avoiding webOS top bar!).

- [ ] **Step 4: Run Vitest, typecheck, oxlint, oxfmt, and production Vite build into `src/streamlink_web/static/`**

Run: `npm --prefix frontend test && npm --prefix frontend run typecheck && npm --prefix frontend run lint && npm --prefix frontend run format:check && npm --prefix frontend run build`
Expected: PASS and `src/streamlink_web/static/index.html` + `assets/` generated.

- [ ] **Step 5: Commit**

```bash
git add frontend/
git commit -m "feat: add TV-safe VideoPlayer view and App routing"
```

---

### Task 10: Playwright E2E Suite, Full Verification, and README

**Files:**
- Create: `tests/e2e_server.py`, `frontend/playwright.config.ts`, `frontend/e2e/app.spec.ts`
- Modify: `README.md`

**Interfaces:**
- Consumes: Full built static bundle in `src/streamlink_web/static/` and `create_app` from `streamlink_web.main`
- Produces: Repeatable Playwright E2E suite verifying real FastAPI + WebSocket + multi-viewer `mpegts.js` MPEG-TS playback + backend restart restoration, plus user-facing `README.md`.

- [ ] **Step 1: Create `tests/e2e_server.py` (real FastAPI server with injected `ffmpeg` MPEG-TS `StreamlinkClient`)**

Implement a small runnable script (`uv run python tests/e2e_server.py --port <p> --data-dir <dir>`) that calls `create_app(config=AppConfig(port=..., data_dir=...), streamlink_client=FfmpegMockStreamlinkClient())` where `FfmpegMockStreamlinkClient` probes with qualities `["1080p60", "720p60", "best"]` and `open_stream()` spawns `ffmpeg -re -f lavfi -i testsrc=size=320x180:rate=15 -f lavfi -i sine=frequency=440 -c:v libx264 -preset ultrafast -tune zerolatency -pix_fmt yuv420p -c:a aac -f mpegts pipe:1` returning an `OpenedStream` whose `.close()` kills `ffmpeg` cleanly.

- [ ] **Step 2: Write Playwright config (`frontend/playwright.config.ts`) and E2E test (`frontend/e2e/app.spec.ts`)**

Test in `frontend/e2e/app.spec.ts`:
1. Starts `tests/e2e_server.py` in a temp `data_dir` on an ephemeral port.
2. Opens Page 1 (desktop), adds a favorite (`https://twitch.tv/e2echan`), probes qualities, saves, and clicks **Start**.
3. Opens Page 2 (simulating LG webOS TV viewport `1536x856`) and verifies Page 2 receives the `LIVE` card via WebSocket without reloading.
4. Clicks **Watch** on both Page 1 and Page 2 simultaneously; asserts both `<video>` elements advance `currentTime > 0.2` (proving real `mpegts.js` MSE decoding + 1-to-N fan-out from 1 upstream source) and asserts `player-controls` bounding box has `top > 200` (clear of LG webOS top bar).
5. Stops and restarts the `tests/e2e_server.py` process pointing at the same `data_dir`, reloads Page 2, and asserts the favorite is restored in `LIVE` (`running`) state.
6. Clicks **Stop** on Page 1 and asserts Page 2 transitions cleanly to `STOPPED`.

- [ ] **Step 3: Ensure Playwright Chromium browser is available and run E2E suite**

Run: `npm --prefix frontend run build && npm --prefix frontend run test:e2e`
*(If Chromium isn't installed yet for Playwright, run `npx --prefix frontend playwright install chromium` first.)*
Expected: PASS (all E2E assertions green)

- [ ] **Step 4: Update `README.md` and run complete project verification**

Update `README.md` with clear setup, dev (`uv run streamlink-web` + `npm --prefix frontend run dev`), production build (`npm --prefix frontend run build && uv run streamlink-web`), `config.json` / `STREAMLINK_WEB_*` env options, and test/lint commands.

Run full verification:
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
Expected: ALL commands exit 0 with zero failures.

- [ ] **Step 5: Commit**

```bash
git add tests/e2e_server.py frontend/playwright.config.ts frontend/e2e/ README.md
git commit -m "test: add Playwright E2E suite and project documentation"
```
