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
from starlette.requests import ClientDisconnect

from streamlink_web.config import AppConfig
from streamlink_web.main import create_app
from streamlink_web.models import StreamMetadata
from streamlink_web.streamlink_client import (
    NoPluginFoundError,
    OpenedStream,
    QualityNotAvailableError,
    StreamOfflineError,
    StreamProbeError,
)


class _KeepAliveFakeIO:
    """Fake TS stream that emits one chunk and stays open until closed."""

    def __init__(self, payload: bytes) -> None:
        self._buf = io.BytesIO(payload)
        self._closed = threading.Event()
        self.closed = False

    def read(self, size: int = 65536) -> bytes:
        if self._closed.is_set():
            return b""
        data = self._buf.read(size)
        if data:
            return data
        self._closed.wait(timeout=5.0)
        return b""

    def close(self) -> None:
        self.closed = True
        self._closed.set()


class ApiFakeClient:
    """Fake StreamlinkClient supporting normal streams, EOF streams, and error injection."""

    def __init__(
        self,
        *,
        error_by_url: dict[str, Exception] | None = None,
        open_error_by_url: dict[str, Exception] | None = None,
        eof_immediately: bool = False,
    ) -> None:
        self.error_by_url = dict(error_by_url or {})
        self.open_error_by_url = dict(open_error_by_url or {})
        self.eof_immediately = eof_immediately
        self.open_requests: list[tuple[str, str]] = []
        self.opened_ios: list[object] = []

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
        self.open_requests.append((url, quality))
        if url in self.open_error_by_url:
            raise self.open_error_by_url[url]
        if url in self.error_by_url:
            raise self.error_by_url[url]
        pkt = bytes([0x47]) + bytes([1]) * 187
        stream_io: object = (
            io.BytesIO(pkt * 8) if self.eof_immediately else _KeepAliveFakeIO(pkt * 8)
        )
        self.opened_ios.append(stream_io)
        return OpenedStream(
            stream_io,  # type: ignore[arg-type]
            StreamMetadata(
                plugin="twitch",
                author="alice",
                title="Test",
                available_qualities=["1080p60", "720p", "best"],
            ),
            quality,
        )


class BlockingInfiniteStreamIO:
    """Thread-blocking infinite MPEG-TS stream double that unblocks on close()."""

    def __init__(
        self,
        loop: asyncio.AbstractEventLoop | None,
        second_read_reached: asyncio.Event | None,
        *,
        read_error: Exception | None = None,
    ) -> None:
        self._loop = loop
        self._second_read_reached = second_read_reached
        self._read_error = read_error
        self.closed_event = threading.Event()
        self.closed = False
        self.timed_out = False
        self.reads = 0
        self._chunk = (bytes([0x47]) + bytes([2]) * 187) * 4

    def read(self, size: int = 65536) -> bytes:
        if self.closed_event.is_set():
            return b""
        self.reads += 1
        if self.reads == 1:
            return self._chunk
        if self._read_error is not None:
            raise self._read_error
        if self._loop is not None and self._second_read_reached is not None:
            self._loop.call_soon_threadsafe(self._second_read_reached.set)
        if not self.closed_event.wait(timeout=5.0):
            self.timed_out = True
        return b""

    def close(self) -> None:
        self.closed = True
        self.closed_event.set()


class BlockingFakeClient:
    """Fake StreamlinkClient returning a BlockingInfiniteStreamIO with optional open gating."""

    def __init__(
        self,
        loop: asyncio.AbstractEventLoop | None = None,
        second_read_reached: asyncio.Event | None = None,
        *,
        read_error: Exception | None = None,
    ) -> None:
        self._loop = loop
        self._second_read_reached = second_read_reached
        self._read_error = read_error
        self.opened_ios: list[BlockingInfiniteStreamIO] = []
        self.open_entered: threading.Event | None = None
        self.open_gate: threading.Event | None = None

    async def probe(self, url: str) -> StreamMetadata:
        return StreamMetadata(
            plugin="twitch",
            author="bob",
            title="Infinite",
            available_qualities=["best"],
        )

    def open_stream(self, url: str, quality: str) -> OpenedStream:
        if self.open_entered is not None:
            self.open_entered.set()
        if self.open_gate is not None:
            self.open_gate.wait(timeout=5.0)
        stream_io = BlockingInfiniteStreamIO(
            self._loop,
            self._second_read_reached,
            read_error=self._read_error,
        )
        self.opened_ios.append(stream_io)
        return OpenedStream(
            stream_io,  # type: ignore[arg-type]
            StreamMetadata(plugin="twitch", available_qualities=["best"]),
            quality,
        )


def test_rest_lifecycle_media_headers_quality_query_and_ws_events(tmp_path: Path) -> None:
    static_dir = tmp_path / "static"
    static_dir.mkdir()
    (static_dir / "index.html").write_text("<html>SPA</html>", encoding="utf-8")

    fake_client = ApiFakeClient()
    app = create_app(
        config=AppConfig(data_dir=tmp_path),
        streamlink_client=fake_client,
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

        # Create, stream directly without /start, and delete with WS snapshot + events
        with client.websocket_connect("/ws") as ws:
            snap = ws.receive_json()
            assert snap == {"type": "snapshot", "streams": []}

            created_resp = client.post(
                "/api/streams",
                json={"name": "Alice", "url": "https://twitch.tv/alice", "quality": "1080p60"},
            )
            assert created_resp.status_code == 201
            created = created_resp.json()
            sid = created["id"]
            assert created["viewer_count"] == 0
            assert "runtime_state" not in created
            assert "desired_state" not in created
            assert "error_message" not in created

            ev1 = ws.receive_json()
            assert ev1["type"] == "stream_updated"
            assert ev1["stream"]["id"] == sid
            assert ev1["stream"]["viewer_count"] == 0

            # Removed /start and /stop routes are absent from router (GET -> 404; POST -> 405 via
            # Starlette partial match against main.py's GET /{full_path:path} SPA catch-all)
            route_paths = {getattr(route, "path", None) for route in app.routes}
            assert "/api/streams/{stream_id}/start" not in route_paths
            assert "/api/streams/{stream_id}/stop" not in route_paths
            assert client.get(f"/api/streams/{sid}/start").status_code == 404
            assert client.get(f"/api/streams/{sid}/stop").status_code == 404
            assert client.post(f"/api/streams/{sid}/start").status_code == 405
            assert client.post(f"/api/streams/{sid}/stop").status_code == 405

            # Stream directly without starting, overriding quality via query parameter
            with client.stream("GET", f"/streams/{sid}/stream.ts?quality=720p") as media:
                assert media.status_code == 200
                assert media.headers["content-type"].startswith("video/mp2t")
                assert media.headers["access-control-allow-origin"] == "*"
                assert media.headers["cache-control"] == "no-cache, no-store"
                assert media.headers["x-content-type-options"] == "nosniff"
                first_chunk = next(media.iter_bytes())
                assert first_chunk[0] == 0x47
                assert len(first_chunk) % 188 == 0

                ev_watching = ws.receive_json()
                assert ev_watching["type"] == "stream_updated"
                assert ev_watching["stream"]["id"] == sid
                assert ev_watching["stream"]["viewer_count"] == 1
                assert ev_watching["stream"]["last_metadata"]["author"] == "alice"

            assert fake_client.open_requests == [("https://twitch.tv/alice", "720p")]

            ev_closed = ws.receive_json()
            assert ev_closed["type"] == "stream_updated"
            assert ev_closed["stream"]["id"] == sid
            assert ev_closed["stream"]["viewer_count"] == 0

            # Omitting quality query falls back to stream's configured default ("1080p60")
            with client.stream("GET", f"/streams/{sid}/stream.ts") as media_default:
                assert media_default.status_code == 200
                assert next(media_default.iter_bytes())[0] == 0x47
                ev_watching2 = ws.receive_json()
                assert ev_watching2["stream"]["viewer_count"] == 1
            assert fake_client.open_requests[-1] == ("https://twitch.tv/alice", "1080p60")
            ev_closed2 = ws.receive_json()
            assert ev_closed2["stream"]["viewer_count"] == 0

            assert client.delete(f"/api/streams/{sid}").status_code == 204
            ev_deleted = ws.receive_json()
            assert ev_deleted == {"type": "stream_deleted", "stream_id": sid}


@pytest.mark.asyncio
async def test_media_semantic_http_status_codes_and_422_metadata_refresh(
    tmp_path: Path,
) -> None:
    refreshed_meta = StreamMetadata(
        plugin="twitch",
        author="refreshed_author",
        title="Fresh Qualities",
        available_qualities=["720p", "480p", "best"],
    )
    fake_client = ApiFakeClient(
        open_error_by_url={
            "https://example.com/noplugin": NoPluginFoundError("no plugin"),
            "https://example.com/badvalue": ValueError("invalid url parameter"),
            "https://example.com/offline": StreamOfflineError("offline"),
            "https://example.com/badquality": QualityNotAvailableError(
                "4k",
                ["720p", "480p", "best"],
                metadata=refreshed_meta,
            ),
            "https://example.com/probeerror": StreamProbeError("upstream probe error"),
        }
    )
    app = create_app(
        config=AppConfig(data_dir=tmp_path),
        streamlink_client=fake_client,
        static_dir=tmp_path / "empty_static",
    )

    with TestClient(app) as client, client.websocket_connect("/ws") as ws:
        assert ws.receive_json() == {"type": "snapshot", "streams": []}

        # Unknown stream -> 404
        assert client.get("/streams/missing-id/stream.ts").status_code == 404

        async def _create_and_consume(url: str, *, quality: str = "best") -> str:
            resp = client.post("/api/streams", json={"url": url, "quality": quality})
            assert resp.status_code == 201
            sid = resp.json()["id"]
            ev = ws.receive_json()
            assert ev["type"] == "stream_updated" and ev["stream"]["id"] == sid
            return sid

        no_plugin_id = await _create_and_consume("https://example.com/noplugin")
        bad_value_id = await _create_and_consume("https://example.com/badvalue")
        offline_id = await _create_and_consume("https://example.com/offline")
        bad_quality_id = await _create_and_consume(
            "https://example.com/badquality", quality="4k"
        )
        probe_err_id = await _create_and_consume("https://example.com/probeerror")

        # 400 for NoPluginFoundError and ValueError
        assert client.get(f"/streams/{no_plugin_id}/stream.ts").status_code == 400
        assert client.get(f"/streams/{bad_value_id}/stream.ts").status_code == 400

        # 410 for StreamOfflineError + offline state persisted & broadcast over WS
        assert client.get(f"/streams/{offline_id}/stream.ts").status_code == 410
        ev_offline = ws.receive_json()
        assert ev_offline["type"] == "stream_updated"
        assert ev_offline["stream"]["id"] == offline_id
        assert ev_offline["stream"]["is_offline"] is True

        # 422 for QualityNotAvailableError + refreshed metadata persisted & broadcast over WS
        r_422 = client.get(f"/streams/{bad_quality_id}/stream.ts")
        assert r_422.status_code == 422
        assert "4k" in r_422.json()["detail"]

        ev_refreshed = ws.receive_json()
        assert ev_refreshed["type"] == "stream_updated"
        assert ev_refreshed["stream"]["id"] == bad_quality_id
        assert ev_refreshed["stream"]["viewer_count"] == 0
        assert ev_refreshed["stream"]["last_metadata"]["available_qualities"] == [
            "720p",
            "480p",
            "best",
        ]
        listed = {item["id"]: item for item in client.get("/api/streams").json()}
        assert listed[bad_quality_id]["last_metadata"]["available_qualities"] == [
            "720p",
            "480p",
            "best",
        ]

        # 502 for StreamProbeError
        assert client.get(f"/streams/{probe_err_id}/stream.ts").status_code == 502

    # 504 for TimeoutError (open timeout) and closes late OpenedStream
    timeout_client = BlockingFakeClient()
    timeout_client.open_entered = threading.Event()
    timeout_client.open_gate = threading.Event()
    timeout_app = create_app(
        config=AppConfig(data_dir=tmp_path / "timeout_data", probe_timeout_seconds=0.05),
        streamlink_client=timeout_client,
        static_dir=tmp_path / "empty_static",
    )
    async with timeout_app.router.lifespan_context(timeout_app):
        transport = httpx.ASGITransport(app=timeout_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as aclient:
            created = await aclient.post("/api/streams", json={"url": "https://twitch.tv/slow"})
            assert created.status_code == 201
            slow_id = created.json()["id"]

            r_504 = await aclient.get(f"/streams/{slow_id}/stream.ts")
            assert r_504.status_code == 504

            timeout_client.open_gate.set()
            for _ in range(100):
                if timeout_client.opened_ios:
                    break
                await asyncio.sleep(0.01)
            assert len(timeout_client.opened_ios) == 1
            assert await asyncio.to_thread(
                timeout_client.opened_ios[0].closed_event.wait, 1.0
            )
            assert timeout_client.opened_ios[0].closed is True

    # 503 when manager is shutting down (RuntimeError)
    sd_app = create_app(
        config=AppConfig(data_dir=tmp_path / "sd_data"),
        streamlink_client=ApiFakeClient(),
        static_dir=tmp_path / "empty_static",
    )
    async with sd_app.router.lifespan_context(sd_app):
        transport = httpx.ASGITransport(app=sd_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as aclient:
            created = await aclient.post("/api/streams", json={"url": "https://twitch.tv/sd"})
            assert created.status_code == 201
            sd_id = created.json()["id"]
            await sd_app.state.manager.shutdown()
            r_503 = await aclient.get(f"/streams/{sd_id}/stream.ts")
            assert r_503.status_code == 503


@pytest.mark.asyncio
async def test_delete_stream_terminates_active_http_viewer(tmp_path: Path) -> None:
    loop = asyncio.get_running_loop()
    second_read_reached = asyncio.Event()
    fake_client = BlockingFakeClient(loop, second_read_reached)
    app = create_app(
        config=AppConfig(data_dir=tmp_path),
        streamlink_client=fake_client,
        static_dir=tmp_path / "empty_static",
    )

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            create_resp = await client.post(
                "/api/streams",
                json={"name": "Bob", "url": "https://twitch.tv/bob", "quality": "best"},
            )
            assert create_resp.status_code == 201
            sid = create_resp.json()["id"]

            stream_task = asyncio.create_task(client.get(f"/streams/{sid}/stream.ts"))
            await asyncio.wait_for(second_read_reached.wait(), timeout=2.0)

            del_resp = await client.delete(f"/api/streams/{sid}")
            assert del_resp.status_code == 204

            media_resp = await asyncio.wait_for(stream_task, timeout=2.0)
            assert media_resp.status_code == 200
            assert media_resp.content[0] == 0x47
            assert len(media_resp.content) % 188 == 0
            assert len(fake_client.opened_ios) == 1
            assert fake_client.opened_ios[0].closed is True
            assert fake_client.opened_ios[0].timed_out is False
            assert (await client.get(f"/streams/{sid}/stream.ts")).status_code == 404


@pytest.mark.asyncio
async def test_midstream_upstream_error_closes_http_cleanly_and_resets_viewer_count(
    tmp_path: Path,
) -> None:
    fake_client = BlockingFakeClient(read_error=OSError("upstream read reset"))
    app = create_app(
        config=AppConfig(data_dir=tmp_path),
        streamlink_client=fake_client,
        static_dir=tmp_path / "empty_static",
    )

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            created = await client.post(
                "/api/streams",
                json={"name": "ErrStream", "url": "https://twitch.tv/err"},
            )
            assert created.status_code == 201
            sid = created.json()["id"]

            media_resp = await client.get(f"/streams/{sid}/stream.ts")
            assert media_resp.status_code == 200
            assert media_resp.content[0] == 0x47
            assert len(media_resp.content) % 188 == 0

            assert len(fake_client.opened_ios) == 1
            assert fake_client.opened_ios[0].closed is True
            streams_after = (await client.get("/api/streams")).json()
            assert streams_after[0]["viewer_count"] == 0


@pytest.mark.asyncio
async def test_media_pre_body_disconnect_still_closes_viewer_and_resets_count(
    tmp_path: Path,
) -> None:
    fake_client = BlockingFakeClient()
    app = create_app(
        config=AppConfig(data_dir=tmp_path),
        streamlink_client=fake_client,
        static_dir=tmp_path / "empty_static",
    )

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            created = await client.post(
                "/api/streams",
                json={"name": "PreDisconnect", "url": "https://twitch.tv/pre"},
            )
            assert created.status_code == 201
            sid = created.json()["id"]

            def _make_scope(spec_version: str = "2.0") -> dict[str, object]:
                return {
                    "type": "http",
                    "asgi": {"version": "3.0", "spec_version": spec_version},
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

            # Case 1a: send raises ClientDisconnect on http.response.start before body starts
            async def receive_never() -> dict[str, object]:
                await asyncio.Event().wait()
                return {"type": "http.disconnect"}

            async def send_raises_disconnect(message: dict[str, object]) -> None:
                if message.get("type") == "http.response.start":
                    raise ClientDisconnect()

            with pytest.raises(ClientDisconnect):
                await app(_make_scope("2.0"), receive_never, send_raises_disconnect)

            assert len(fake_client.opened_ios) == 1
            assert fake_client.opened_ios[0].closed is True
            assert fake_client.opened_ios[0].reads == 0
            assert (await client.get("/api/streams")).json()[0]["viewer_count"] == 0

            # Case 1b: send raises OSError on http.response.start under ASGI spec_version 2.4
            async def send_raises_oserror(message: dict[str, object]) -> None:
                if message.get("type") == "http.response.start":
                    raise OSError("broken pipe")

            with pytest.raises(ClientDisconnect):
                await app(_make_scope("2.4"), receive_never, send_raises_oserror)

            assert len(fake_client.opened_ios) == 2
            assert fake_client.opened_ios[1].closed is True
            assert fake_client.opened_ios[1].reads == 0
            assert (await client.get("/api/streams")).json()[0]["viewer_count"] == 0

            # Case 2: request.is_disconnected() returns True immediately after open_viewer_stream
            fake_client.open_entered = threading.Event()
            fake_client.open_gate = threading.Event()
            disconnect_now = asyncio.Event()
            sent_messages: list[dict[str, object]] = []

            async def receive_after_open() -> dict[str, object]:
                await disconnect_now.wait()
                return {"type": "http.disconnect"}

            async def send_capture(message: dict[str, object]) -> None:
                sent_messages.append(message)

            asgi_task = asyncio.create_task(
                app(_make_scope("2.0"), receive_after_open, send_capture)
            )
            assert await asyncio.to_thread(fake_client.open_entered.wait, 1.0) is True
            disconnect_now.set()
            fake_client.open_gate.set()

            await asyncio.wait_for(asgi_task, timeout=2.0)
            assert sent_messages[0]["type"] == "http.response.start"
            assert sent_messages[0]["status"] == 204
            assert len(fake_client.opened_ios) == 3
            assert fake_client.opened_ios[2].closed is True
            assert fake_client.opened_ios[2].reads == 0
            assert (await client.get("/api/streams")).json()[0]["viewer_count"] == 0


@pytest.mark.asyncio
async def test_media_viewer_disconnect_decrements_viewer_count(tmp_path: Path) -> None:
    loop = asyncio.get_running_loop()
    second_read_reached = asyncio.Event()
    fake_client = BlockingFakeClient(loop, second_read_reached)
    app = create_app(
        config=AppConfig(data_dir=tmp_path),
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

            assert fake_client.opened_ios[0].closed is True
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
        config=AppConfig(data_dir=tmp_path),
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
                # so an unshielded cleanup block would be cancelled by AnyIO.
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


def test_api_crud_and_probe(tmp_path: Path) -> None:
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

        # Create, list, patch, probe stream, delete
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

        assert client.delete(f"/api/streams/{sid}").status_code == 204
        assert client.get("/api/streams").json() == []


def test_quick_play_creates_ephemeral_and_delete_removes_it(tmp_path: Path) -> None:
    app = create_app(
        config=AppConfig(data_dir=tmp_path),
        streamlink_client=ApiFakeClient(),
        static_dir=tmp_path / "static",
    )

    with TestClient(app) as client:
        qp = client.post(
            "/api/quick-play",
            json={"url": "https://twitch.tv/alice", "quality": "720p", "name": "Alice Live"},
        )
        assert qp.status_code == 200
        qp_json = qp.json()
        qp_id = qp_json["id"]
        assert qp_json["is_favorite"] is False
        assert qp_json["quality"] == "720p"
        assert qp_json["name"] == "Alice Live"

        deleted = client.delete(f"/api/streams/{qp_id}")
        assert deleted.status_code == 204
        assert deleted.content == b""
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
        assert client.post("/api/streams/missing/probe").status_code == 404
        assert client.get("/streams/missing/stream.ts").status_code == 404

        # Removed /start and /stop routes (GET -> 404; POST -> 405 via SPA catch-all)
        assert client.get("/api/streams/missing/start").status_code == 404
        assert client.get("/api/streams/missing/stop").status_code == 404
        assert client.post("/api/streams/missing/start").status_code == 405
        assert client.post("/api/streams/missing/stop").status_code == 405

        # Unknown pipeline -> 400
        bad_pipe = client.post(
            "/api/streams",
            json={"name": "BadPipe", "url": "https://twitch.tv/alice", "pipeline": "nonexistent"},
        )
        assert bad_pipe.status_code == 400

        # Domain probe errors on /api/probe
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


def test_offline_state_rest_and_ws_lifecycle(tmp_path: Path) -> None:
    url = "https://twitch.tv/offline_api_test"
    fake_client = ApiFakeClient(
        error_by_url={url: StreamOfflineError("Stream is offline")},
        eof_immediately=True,
    )
    app = create_app(
        config=AppConfig(data_dir=tmp_path),
        streamlink_client=fake_client,
    )

    with TestClient(app) as client:
        created = client.post("/api/streams", json={"name": "Offline API", "url": url})
        assert created.status_code == 201
        stream_id = created.json()["id"]
        assert created.json()["is_offline"] is False

        with client.websocket_connect("/ws") as ws:
            snapshot = ws.receive_json()
            assert snapshot["type"] == "snapshot"
            assert snapshot["streams"][0]["is_offline"] is False

            # Probe offline -> HTTP 503 and WS stream_updated with is_offline=True
            probe_res = client.post(f"/api/streams/{stream_id}/probe")
            assert probe_res.status_code == 503

            offline_event = ws.receive_json()
            assert offline_event["type"] == "stream_updated"
            assert offline_event["stream"]["id"] == stream_id
            assert offline_event["stream"]["is_offline"] is True

            listed = client.get("/api/streams")
            assert listed.status_code == 200
            assert listed.json()[0]["is_offline"] is True

            # Stream comes back online and viewer opens stream -> HTTP 200 and WS clears is_offline
            fake_client.error_by_url.clear()
            media_res = client.get(f"/streams/{stream_id}/stream.ts")
            assert media_res.status_code == 200

            online_event = ws.receive_json()
            assert online_event["type"] == "stream_updated"
            assert online_event["stream"]["id"] == stream_id
            assert online_event["stream"]["is_offline"] is False

            listed_after = client.get("/api/streams")
            assert listed_after.status_code == 200
            assert listed_after.json()[0]["is_offline"] is False
