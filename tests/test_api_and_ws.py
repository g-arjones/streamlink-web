"""Integration tests for FastAPI routes, media streaming, WebSockets, static SPA, and CLI."""

import asyncio
import io
import json
import threading
from pathlib import Path

import httpx
import pytest
import uvicorn
from fastapi.testclient import TestClient

from streamlink_web.config import AppConfig
from streamlink_web.main import create_app
from streamlink_web.models import StreamMetadata
from streamlink_web.streamlink_client import (
    NoPluginFoundError,
    OpenedStream,
    StreamOfflineError,
    StreamProbeError,
)


class _KeepAliveFakeIO:
    """Fake TS stream that emits one chunk and stays open until closed."""

    def __init__(self, payload: bytes) -> None:
        self._buf = io.BytesIO(payload)
        self._closed = threading.Event()

    def read(self, size: int = 65536) -> bytes:
        data = self._buf.read(size)
        if data:
            return data
        self._closed.wait(timeout=5.0)
        return b""

    def close(self) -> None:
        self._closed.set()


class ApiFakeClient:
    """Fake StreamlinkClient supporting normal streams, EOF streams, and error injection."""

    def __init__(
        self,
        *,
        error_by_url: dict[str, Exception] | None = None,
        eof_immediately: bool = False,
    ) -> None:
        self.error_by_url = dict(error_by_url or {})
        self.eof_immediately = eof_immediately

    async def probe(self, url: str) -> StreamMetadata:
        if url in self.error_by_url:
            raise self.error_by_url[url]
        return StreamMetadata(
            plugin="twitch",
            author="alice",
            title="Test",
            available_qualities=["1080p60", "720p", "best"],
        )

    def open_stream(self, url: str, quality: str) -> OpenedStream:
        pkt = bytes([0x47]) + bytes([1]) * 187
        stream_io: object = (
            io.BytesIO(pkt * 8) if self.eof_immediately else _KeepAliveFakeIO(pkt * 8)
        )
        return OpenedStream(
            stream_io,  # type: ignore[arg-type]
            StreamMetadata(plugin="twitch", available_qualities=["best"]),
            quality,
        )


class BlockingInfiniteStreamIO:
    """Thread-blocking infinite MPEG-TS stream double that unblocks on close()."""

    def __init__(
        self,
        loop: asyncio.AbstractEventLoop,
        second_read_reached: asyncio.Event,
    ) -> None:
        self._loop = loop
        self._second_read_reached = second_read_reached
        self._closed_event = threading.Event()
        self.closed = False
        self.timed_out = False
        self._reads = 0
        self._chunk = (bytes([0x47]) + bytes([2]) * 187) * 4

    def read(self, size: int = 65536) -> bytes:
        self._reads += 1
        if self._reads == 1:
            return self._chunk
        self._loop.call_soon_threadsafe(self._second_read_reached.set)
        if not self._closed_event.wait(timeout=5.0):
            self.timed_out = True
        return b""

    def close(self) -> None:
        self.closed = True
        self._closed_event.set()


class BlockingFakeClient:
    """Fake StreamlinkClient returning a BlockingInfiniteStreamIO."""

    def __init__(
        self,
        loop: asyncio.AbstractEventLoop,
        second_read_reached: asyncio.Event,
    ) -> None:
        self._loop = loop
        self._second_read_reached = second_read_reached
        self.opened_ios: list[BlockingInfiniteStreamIO] = []

    async def probe(self, url: str) -> StreamMetadata:
        return StreamMetadata(
            plugin="twitch",
            author="bob",
            title="Infinite",
            available_qualities=["best"],
        )

    def open_stream(self, url: str, quality: str) -> OpenedStream:
        stream_io = BlockingInfiniteStreamIO(self._loop, self._second_read_reached)
        self.opened_ios.append(stream_io)
        return OpenedStream(
            stream_io,  # type: ignore[arg-type]
            StreamMetadata(plugin="twitch", available_qualities=["best"]),
            quality,
        )


def test_rest_lifecycle_media_headers_and_ws_events(tmp_path: Path) -> None:
    static_dir = tmp_path / "static"
    static_dir.mkdir()
    (static_dir / "index.html").write_text("<html>SPA</html>", encoding="utf-8")

    app = create_app(
        config=AppConfig(data_dir=tmp_path),
        streamlink_client=ApiFakeClient(),
        static_dir=static_dir,
    )

    with TestClient(app) as client:
        # Health & SPA fallback
        h = client.get("/api/health")
        assert h.status_code == 200
        assert h.json()["status"] == "ok"
        assert "lan_urls" in h.json()
        assert client.get("/watch/abc").text == "<html>SPA</html>"
        assert client.get("/api/does-not-exist").status_code == 404

        # Invalid URL rejected with 422
        assert (
            client.post(
                "/api/streams", json={"name": "Bad", "url": "file:///etc/passwd"}
            ).status_code
            == 422
        )

        # Create, start, stream, and stop with WS snapshot + events
        with client.websocket_connect("/ws") as ws:
            snap = ws.receive_json()
            assert snap == {"type": "snapshot", "streams": []}

            created_resp = client.post(
                "/api/streams",
                json={"name": "Alice", "url": "https://twitch.tv/alice", "quality": "1080p60"},
            )
            assert created_resp.status_code in (200, 201)
            created = created_resp.json()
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

            with client.stream("GET", f"/streams/{sid}/stream.ts") as media:
                assert media.status_code == 200
                assert media.headers["content-type"].startswith("video/mp2t")
                assert media.headers["access-control-allow-origin"] == "*"
                assert media.headers["cache-control"] == "no-cache, no-store"
                assert media.headers["x-content-type-options"] == "nosniff"
                first_chunk = next(media.iter_bytes())
                assert first_chunk[0] == 0x47
                assert len(first_chunk) % 188 == 0

            # Stop and delete
            stopped = client.post(f"/api/streams/{sid}/stop")
            assert stopped.status_code == 200
            assert stopped.json()["runtime_state"] == "stopped"
            assert client.delete(f"/api/streams/{sid}").status_code == 204


def test_unexpected_upstream_eof_transitions_stream_to_error_over_ws(tmp_path: Path) -> None:
    app = create_app(
        config=AppConfig(data_dir=tmp_path, midstream_retry_delay_seconds=0.0),
        streamlink_client=ApiFakeClient(eof_immediately=True),
        static_dir=tmp_path / "static",
    )

    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        assert ws.receive_json() == {"type": "snapshot", "streams": []}
        created = client.post(
            "/api/streams",
            json={"name": "EofChan", "url": "https://twitch.tv/alice", "start": True},
        )
        assert created.status_code in (200, 201)
        sid = created.json()["id"]

        media = client.get(f"/streams/{sid}/stream.ts")
        assert media.status_code == 200

        states: list[tuple[str, str | None]] = []
        while True:
            ev = ws.receive_json()
            if ev["type"] == "stream_updated" and ev["stream"]["id"] == sid:
                states.append((ev["stream"]["runtime_state"], ev["stream"]["error_message"]))
                if ev["stream"]["runtime_state"] == "error":
                    break

        assert states[-1] == ("error", "Upstream stream ended")
        listed = client.get("/api/streams").json()
        assert listed[0]["runtime_state"] == "error"
        assert listed[0]["error_message"] == "Upstream stream ended"

        stopped = client.post(f"/api/streams/{sid}/stop")
        assert stopped.status_code == 200
        assert stopped.json()["runtime_state"] == "stopped"
        assert stopped.json()["error_message"] is None
        assert client.delete(f"/api/streams/{sid}").status_code == 204


@pytest.mark.asyncio
async def test_stop_stream_terminates_active_http_viewer(tmp_path: Path) -> None:
    loop = asyncio.get_running_loop()
    second_read_reached = asyncio.Event()
    fake_client = BlockingFakeClient(loop, second_read_reached)
    app = create_app(
        config=AppConfig(data_dir=tmp_path, idle_disconnect_grace_seconds=0.5),
        streamlink_client=fake_client,
        static_dir=tmp_path / "empty_static",
    )

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            create_resp = await client.post(
                "/api/streams",
                json={
                    "name": "Bob",
                    "url": "https://twitch.tv/bob",
                    "quality": "best",
                    "start": True,
                },
            )
            assert create_resp.status_code in (200, 201)
            sid = create_resp.json()["id"]

            stream_task = asyncio.create_task(client.get(f"/streams/{sid}/stream.ts"))
            await asyncio.wait_for(second_read_reached.wait(), timeout=2.0)
            await asyncio.sleep(0.05)

            stop_resp = await client.post(f"/api/streams/{sid}/stop")
            assert stop_resp.status_code == 200
            assert stop_resp.json()["runtime_state"] == "stopped"

            media_resp = await asyncio.wait_for(stream_task, timeout=2.0)
            assert media_resp.status_code == 200
            assert media_resp.content[0] == 0x47
            assert len(media_resp.content) % 188 == 0
            assert len(fake_client.opened_ios) == 1
            assert fake_client.opened_ios[0].closed is True
            assert fake_client.opened_ios[0].timed_out is False


@pytest.mark.asyncio
async def test_media_viewer_disconnect_decrements_viewer_count(tmp_path: Path) -> None:
    loop = asyncio.get_running_loop()
    second_read_reached = asyncio.Event()
    fake_client = BlockingFakeClient(loop, second_read_reached)
    app = create_app(
        config=AppConfig(data_dir=tmp_path, idle_disconnect_grace_seconds=5.0),
        streamlink_client=fake_client,
        static_dir=tmp_path / "empty_static",
    )

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            created = await client.post(
                "/api/streams",
                json={
                    "name": "ViewerTest",
                    "url": "https://twitch.tv/bob",
                    "quality": "best",
                    "start": True,
                },
            )
            sid = created.json()["id"]

            disconnect_event = asyncio.Event()
            first_chunk_sent = asyncio.Event()

            async def receive() -> dict[str, object]:
                await disconnect_event.wait()
                return {"type": "http.disconnect"}

            async def send(message: dict[str, object]) -> None:
                if message.get("type") == "http.response.body" and message.get("body"):
                    first_chunk_sent.set()

            scope = {
                "type": "http",
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "method": "GET",
                "scheme": "http",
                "path": f"/streams/{sid}/stream.ts",
                "raw_path": f"/streams/{sid}/stream.ts".encode(),
                "query_string": b"",
                "headers": [],
                "server": ("test", 80),
                "client": ("127.0.0.1", 12345),
            }

            asgi_task = asyncio.create_task(app(scope, receive, send))
            await asyncio.wait_for(first_chunk_sent.wait(), timeout=2.0)

            streams_while_connected = (await client.get("/api/streams")).json()
            assert streams_while_connected[0]["viewer_count"] == 1

            disconnect_event.set()
            await asyncio.wait_for(asgi_task, timeout=2.0)

            streams_after_disconnect = (await client.get("/api/streams")).json()
            assert streams_after_disconnect[0]["viewer_count"] == 0


@pytest.mark.asyncio
async def test_http_disconnect_while_ws_broadcast_yields_still_delivers_viewer_count_zero(
    tmp_path: Path,
) -> None:
    loop = asyncio.get_running_loop()
    second_read_reached = asyncio.Event()
    fake_client = BlockingFakeClient(loop, second_read_reached)
    app = create_app(
        config=AppConfig(data_dir=tmp_path, idle_disconnect_grace_seconds=5.0),
        streamlink_client=fake_client,
        static_dir=tmp_path / "empty_static",
    )

    async with app.router.lifespan_context(app):
        ws_in: asyncio.Queue[dict[str, object]] = asyncio.Queue()
        ws_out: asyncio.Queue[dict[str, object]] = asyncio.Queue()
        await ws_in.put({"type": "websocket.connect"})

        async def ws_receive() -> dict[str, object]:
            return await ws_in.get()

        async def ws_send(message: dict[str, object]) -> None:
            if message.get("type") == "websocket.send":
                # Force ConnectionManager.broadcast() to yield on every send_json()
                # so an unshielded subscribe() finally block would be cancelled by AnyIO.
                await asyncio.sleep(0.01)
            await ws_out.put(message)

        ws_scope = {
            "type": "websocket",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "scheme": "ws",
            "path": "/ws",
            "raw_path": b"/ws",
            "query_string": b"",
            "headers": [],
            "server": ("test", 80),
            "client": ("127.0.0.1", 12346),
        }
        ws_task = asyncio.create_task(app(ws_scope, ws_receive, ws_send))

        accept_msg = await asyncio.wait_for(ws_out.get(), timeout=2.0)
        assert accept_msg["type"] == "websocket.accept"
        snapshot_msg = await asyncio.wait_for(ws_out.get(), timeout=2.0)
        snapshot_text = snapshot_msg["text"]
        assert isinstance(snapshot_text, str)
        assert json.loads(snapshot_text) == {"type": "snapshot", "streams": []}

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            created = await client.post(
                "/api/streams",
                json={
                    "name": "ViewerWsTest",
                    "url": "https://twitch.tv/bob",
                    "quality": "best",
                    "start": True,
                },
            )
            sid = created.json()["id"]

            async def next_ws_event() -> dict[str, object]:
                msg = await asyncio.wait_for(ws_out.get(), timeout=2.0)
                text = msg["text"]
                assert isinstance(text, str)
                return json.loads(text)

            created_ev = await next_ws_event()
            assert created_ev["type"] == "stream_updated"
            assert created_ev["stream"]["id"] == sid

            disconnect_event = asyncio.Event()
            first_chunk_sent = asyncio.Event()

            async def http_receive() -> dict[str, object]:
                await disconnect_event.wait()
                return {"type": "http.disconnect"}

            async def http_send(message: dict[str, object]) -> None:
                if message.get("type") == "http.response.body" and message.get("body"):
                    first_chunk_sent.set()

            http_scope = {
                "type": "http",
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "method": "GET",
                "scheme": "http",
                "path": f"/streams/{sid}/stream.ts",
                "raw_path": f"/streams/{sid}/stream.ts".encode(),
                "query_string": b"",
                "headers": [],
                "server": ("test", 80),
                "client": ("127.0.0.1", 12345),
            }

            http_task = asyncio.create_task(app(http_scope, http_receive, http_send))
            await asyncio.wait_for(first_chunk_sent.wait(), timeout=2.0)

            ev_one = await next_ws_event()
            assert ev_one["type"] == "stream_updated"
            assert ev_one["stream"]["viewer_count"] == 1

            disconnect_event.set()
            await asyncio.wait_for(http_task, timeout=2.0)

            ev_zero = await next_ws_event()
            assert ev_zero["type"] == "stream_updated"
            assert ev_zero["stream"]["id"] == sid
            assert ev_zero["stream"]["viewer_count"] == 0

        await ws_in.put({"type": "websocket.disconnect", "code": 1000})
        await asyncio.wait_for(ws_task, timeout=2.0)


def test_api_crud_bodyless_start_probe_and_quick_play(tmp_path: Path) -> None:
    app = create_app(
        config=AppConfig(data_dir=tmp_path),
        streamlink_client=ApiFakeClient(),
        static_dir=tmp_path / "static",
    )

    with TestClient(app) as client:
        # POST /api/probe
        probe = client.post("/api/probe", json={"url": "https://twitch.tv/alice"})
        assert probe.status_code == 200
        assert probe.json()["plugin"] == "twitch"

        # Create, list, patch, probe stream, bodyless start
        created = client.post(
            "/api/streams",
            json={"name": "Alice", "url": "https://twitch.tv/alice"},
        ).json()
        sid = created["id"]

        listed = client.get("/api/streams")
        assert listed.status_code == 200
        assert [s["id"] for s in listed.json()] == [sid]

        patched = client.patch(f"/api/streams/{sid}", json={"name": "Alice Updated"})
        assert patched.status_code == 200
        assert patched.json()["name"] == "Alice Updated"

        probed_stream = client.post(f"/api/streams/{sid}/probe")
        assert probed_stream.status_code == 200
        assert probed_stream.json()["last_metadata"]["author"] == "alice"

        started = client.post(f"/api/streams/{sid}/start")
        assert started.status_code == 200
        assert started.json()["runtime_state"] == "running"

        # Quick-play returns 200 on create and 204 on stop (ephemeral removal)
        qp = client.post("/api/quick-play", json={"url": "https://twitch.tv/alice"})
        assert qp.status_code == 200
        qp_id = qp.json()["id"]
        assert qp.json()["is_favorite"] is False

        stop_qp = client.post(f"/api/streams/{qp_id}/stop")
        assert stop_qp.status_code == 204
        assert stop_qp.content == b""
        assert client.get(f"/streams/{qp_id}/stream.ts").status_code == 404


def test_domain_error_mapping(tmp_path: Path) -> None:
    client_double = ApiFakeClient(
        error_by_url={
            "https://example.com/noplugin": NoPluginFoundError("no plugin"),
            "https://example.com/offline": StreamOfflineError("offline"),
            "https://example.com/broken": StreamProbeError("timeout"),
        }
    )
    app = create_app(
        config=AppConfig(data_dir=tmp_path),
        streamlink_client=client_double,
        static_dir=tmp_path / "static",
    )

    with TestClient(app) as client:
        # Unknown stream -> 404
        assert client.patch("/api/streams/missing", json={"name": "X"}).status_code == 404
        assert client.delete("/api/streams/missing").status_code == 404
        assert client.post("/api/streams/missing/start").status_code == 404
        assert client.post("/api/streams/missing/stop").status_code == 404
        assert client.post("/api/streams/missing/probe").status_code == 404
        assert client.get("/streams/missing/stream.ts").status_code == 404

        # Unknown pipeline -> 400
        bad_pipe = client.post(
            "/api/streams",
            json={"name": "BadPipe", "url": "https://twitch.tv/alice", "pipeline": "nonexistent"},
        )
        assert bad_pipe.status_code == 400

        # Domain probe errors
        assert (
            client.post("/api/probe", json={"url": "https://example.com/noplugin"}).status_code
            == 400
        )
        assert (
            client.post("/api/probe", json={"url": "https://example.com/offline"}).status_code
            == 503
        )
        assert (
            client.post("/api/probe", json={"url": "https://example.com/broken"}).status_code == 502
        )


def test_media_options_and_static_serving_safety(tmp_path: Path) -> None:
    static_dir = tmp_path / "static"
    assets_dir = static_dir / "assets"
    assets_dir.mkdir(parents=True)
    (static_dir / "index.html").write_text("<html>INDEX</html>", encoding="utf-8")
    (assets_dir / "app.js").write_text("console.log('ok');", encoding="utf-8")
    (tmp_path / "secret.txt").write_text("TOP_SECRET", encoding="utf-8")

    app = create_app(
        config=AppConfig(data_dir=tmp_path / "data"),
        streamlink_client=ApiFakeClient(),
        static_dir=static_dir,
    )

    with TestClient(app) as client:
        # OPTIONS preflight on media route
        opt = client.options("/streams/any-id/stream.ts")
        assert opt.status_code == 204
        assert opt.headers["access-control-allow-origin"] == "*"

        # Existing static asset served
        asset = client.get("/assets/app.js")
        assert asset.status_code == 200
        assert "console.log('ok');" in asset.text

        # Path traversal blocked (never serves secret.txt)
        traversal = client.get("/assets/../../secret.txt")
        assert "TOP_SECRET" not in traversal.text
        traversal_encoded = client.get("/%2e%2e/secret.txt")
        assert "TOP_SECRET" not in traversal_encoded.text
        assert traversal_encoded.status_code == 404

        # Unmatched /api, /streams, /ws paths return 404 instead of index.html
        assert client.get("/api/unknown/path").status_code == 404
        assert client.get("/streams/unknown/other").status_code == 404
        assert client.get("/ws/other").status_code == 404

    # Missing index.html returns 404 on SPA fallback routes
    empty_app = create_app(
        config=AppConfig(data_dir=tmp_path / "data2"),
        streamlink_client=ApiFakeClient(),
        static_dir=tmp_path / "missing_static",
    )
    with TestClient(empty_app) as client:
        assert client.get("/").status_code == 404
        assert client.get("/watch/123").status_code == 404


def test_cli_main_prints_urls_and_runs_uvicorn(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from streamlink_web.__main__ import main

    monkeypatch.setenv("STREAMLINK_WEB_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("STREAMLINK_WEB_PORT", "8123")
    monkeypatch.setenv("STREAMLINK_WEB_HOST", "0.0.0.0")

    calls: list[dict[str, object]] = []

    def fake_run(app: object, **kwargs: object) -> None:
        calls.append({"app": app, **kwargs})

    monkeypatch.setattr(uvicorn, "run", fake_run)

    main()

    out = capsys.readouterr().out
    assert "http://127.0.0.1:8123" in out
    assert len(calls) == 1
    assert calls[0]["host"] == "0.0.0.0"
    assert calls[0]["port"] == 8123
    assert calls[0]["timeout_keep_alive"] == 30
    assert calls[0]["timeout_graceful_shutdown"] == 3
