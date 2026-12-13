"""Pydantic v2 domain models, API DTOs, and WebSocket event schemas."""

from datetime import UTC, datetime
from typing import Annotated, Literal, Self
from urllib.parse import urlsplit

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    Field,
    model_validator,
)

MAX_CHANNEL = 9999
ChannelNumber = Annotated[int, Field(strict=True, ge=1, le=MAX_CHANNEL)]

PlayerMode = Literal["mpegts", "native", "hls"]


def validate_http_url(value: str) -> str:
    """Trim whitespace and enforce an http:// or https:// URL with a non-empty host."""
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("URL must not be blank")
    parsed = urlsplit(cleaned)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc or not parsed.hostname:
        raise ValueError("URL must use http:// or https:// with a valid host")
    return cleaned


def _normalize_blank_name(value: object) -> object:
    if isinstance(value, str):
        return value.strip() or None
    return value


HttpUrlStr = Annotated[str, AfterValidator(validate_http_url)]
OptionalNameStr = Annotated[str | None, BeforeValidator(_normalize_blank_name)]


class StreamMetadata(BaseModel):
    """Metadata extracted from probing a stream via Streamlink."""

    plugin: str
    id: str | None = None
    author: str | None = None
    title: str | None = None
    category: str | None = None
    available_qualities: list[str] = Field(default_factory=list)
    probed_at: datetime = Field(default_factory=lambda: datetime.now(UTC))


class PersistedStream(BaseModel):
    """Favorite stream persisted in state.json."""

    id: str
    channel_number: ChannelNumber | None = None
    name: str
    url: HttpUrlStr
    quality: str = "best"
    pipeline: str = "direct_ts"
    is_offline: bool = False
    last_metadata: StreamMetadata | None = None


class AppState(BaseModel):
    """Root persisted application state."""

    version: int = 1
    streams: list[PersistedStream] = Field(default_factory=list)


class StreamView(BaseModel):
    """Combined persisted and runtime view of a stream for REST and WebSocket payloads."""

    id: str
    channel_number: ChannelNumber | None = None
    name: str
    url: str
    quality: str
    pipeline: str
    is_favorite: bool
    viewer_count: int
    stream_url: str = ""
    hls_url: str = ""
    hls_live_sync_seconds: float | None = None
    player_mode: PlayerMode
    is_offline: bool = False
    last_metadata: StreamMetadata | None = None

    @model_validator(mode="after")
    def _populate_stream_url(self) -> Self:
        if not self.stream_url:
            self.stream_url = f"/streams/{self.id}/stream.ts"
        if not self.hls_url:
            self.hls_url = f"/streams/{self.id}/index.m3u8"
        return self


class ChannelAssignment(BaseModel):
    """Omission means automatic assignment on create, or no change on edit."""

    channel_number: ChannelNumber | None = None

    @model_validator(mode="after")
    def _require_number_if_supplied(self) -> Self:
        if "channel_number" in self.model_fields_set and self.channel_number is None:
            raise ValueError("Channel number must be an integer from 1 to 9999")
        return self


class CreateStreamRequest(ChannelAssignment):
    """Request payload for creating a favorite stream."""

    name: OptionalNameStr = None
    url: HttpUrlStr
    quality: str = "best"
    pipeline: str = "direct_ts"


class UpdateStreamRequest(ChannelAssignment):
    """Request payload for updating a stream."""

    name: OptionalNameStr = None
    url: HttpUrlStr | None = None
    quality: str | None = None
    pipeline: str | None = None
    is_favorite: bool | None = None


class ProbeRequest(BaseModel):
    """Request payload for probing an arbitrary stream URL."""

    url: HttpUrlStr


class QuickPlayRequest(BaseModel):
    """Request payload for starting an ephemeral quick-play stream."""

    url: HttpUrlStr
    quality: str | None = None
    name: OptionalNameStr = None


class HealthResponse(BaseModel):
    """Health check response including discoverable LAN URLs."""

    status: Literal["ok"] = "ok"
    lan_urls: list[str]


class WsSnapshotEvent(BaseModel):
    """Initial WebSocket snapshot of all known streams."""

    type: Literal["snapshot"] = "snapshot"
    streams: list[StreamView]


class WsStreamUpdatedEvent(BaseModel):
    """Incremental WebSocket notification when a stream is created or updated."""

    type: Literal["stream_updated"] = "stream_updated"
    stream: StreamView


class WsStreamDeletedEvent(BaseModel):
    """Incremental WebSocket notification when a stream is removed."""

    type: Literal["stream_deleted"] = "stream_deleted"
    stream_id: str
