"""WebSocket connection hub for broadcasting live stream state updates."""

import logging
from typing import Any

from fastapi import WebSocket
from starlette.websockets import WebSocketState

logger = logging.getLogger(__name__)


class ConnectionManager:
    """Manage active WebSocket connections and broadcast JSON payloads."""

    def __init__(self) -> None:
        self._connections: set[WebSocket] = set()

    @property
    def connection_count(self) -> int:
        """Number of currently tracked WebSocket connections."""
        return len(self._connections)

    async def connect(self, ws: WebSocket) -> None:
        """Accept a WebSocket if not already connected and register it for broadcasts."""
        if getattr(ws, "application_state", None) != WebSocketState.CONNECTED:
            await ws.accept()
        self._connections.add(ws)

    def disconnect(self, ws: WebSocket) -> None:
        """Idempotently unregister a WebSocket connection."""
        self._connections.discard(ws)

    async def broadcast(self, payload: dict[str, Any]) -> None:
        """Send a JSON payload to all active connections, pruning broken sockets."""
        for ws in list(self._connections):
            if ws not in self._connections:
                continue
            try:
                await ws.send_json(payload)
            except Exception:
                logger.debug("Pruning broken WebSocket connection", exc_info=True)
                self.disconnect(ws)
