"""WebSocket endpoint for live stream state snapshots and updates."""

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from streamlink_web.manager import StreamManager
from streamlink_web.models import WsSnapshotEvent
from streamlink_web.ws import ConnectionManager

router = APIRouter()


@router.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket) -> None:
    """Send an initial stream snapshot and keep the socket registered until disconnect."""
    ws_manager: ConnectionManager = websocket.app.state.ws_manager
    manager: StreamManager = websocket.app.state.manager

    await ws_manager.connect(websocket)
    try:
        snapshot = WsSnapshotEvent(streams=manager.list_streams()).model_dump(mode="json")
        await websocket.send_json(snapshot)
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                break
    except WebSocketDisconnect:
        pass
    finally:
        ws_manager.disconnect(websocket)
