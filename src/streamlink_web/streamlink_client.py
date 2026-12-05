"""Streamlink Python API adapter for probing metadata and opening streams."""

import asyncio
import logging
import threading
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, BinaryIO, Protocol

from streamlink import Streamlink
from streamlink.exceptions import NoPluginError, NoStreamsError, PluginError, StreamlinkError

from streamlink_web.config import AppConfig
from streamlink_web.models import StreamMetadata

logger = logging.getLogger(__name__)

BUNDLED_PLUGINS_DIR = Path(__file__).parent / "plugins"


class StreamlinkClientError(Exception):
    """Base exception for Streamlink client failures."""


class NoPluginFoundError(StreamlinkClientError):
    """Raised when no Streamlink plugin matches the given URL."""


class StreamOfflineError(StreamlinkClientError):
    """Raised when a matching plugin reports no active streams."""


class QualityNotAvailableError(StreamlinkClientError):
    """Raised when the requested quality key is absent from available streams."""

    def __init__(
        self,
        requested: str,
        available: list[str],
        metadata: StreamMetadata | None = None,
    ) -> None:
        self.requested = requested
        self.available = available
        self.metadata = metadata
        available_display = ", ".join(available) if available else "none"
        super().__init__(f"Quality '{requested}' not available (available: {available_display})")


class StreamProbeError(StreamlinkClientError):
    """Raised when Streamlink probing or opening fails due to plugin, stream, or timeout errors."""


class OpenedStream:
    """Thread-safe wrapper around an open Streamlink stream file descriptor."""

    def __init__(self, fd: BinaryIO, metadata: StreamMetadata, resolved_quality: str) -> None:
        self.fd = fd
        self.metadata = metadata
        self.resolved_quality = resolved_quality
        self._lock = threading.Lock()
        self._closed = False

    def read(self, size: int = 65536) -> bytes:
        """Read up to ``size`` bytes from the underlying stream."""
        return self.fd.read(size)

    def close(self) -> None:
        """Close the underlying stream descriptor safely and idempotently."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self.fd.close()


class StreamlinkClient(Protocol):
    """Interface for probing and opening streams."""

    async def probe(self, url: str) -> StreamMetadata:
        """Probe a URL and return stream metadata and available qualities."""
        ...

    def open_stream(self, url: str, quality: str) -> OpenedStream:
        """Open a stream synchronously for the requested quality."""
        ...


def _optional_str(value: object) -> str | None:
    if value is None:
        return None
    return value if isinstance(value, str) else str(value)


class RealStreamlinkClient:
    """Streamlink Python API implementation of ``StreamlinkClient``."""

    def __init__(
        self,
        config: AppConfig,
        session_factory: Callable[[], Any] = Streamlink,
    ) -> None:
        self._config = config
        self._session_factory = session_factory

    def _load_plugin_dirs(self, session: Any) -> None:
        plugins_mgr = getattr(session, "plugins", None)
        load_path = getattr(plugins_mgr, "load_path", None)
        if not callable(load_path):
            return

        if BUNDLED_PLUGINS_DIR.is_dir():
            load_path(BUNDLED_PLUGINS_DIR)

        for raw_dir in self._config.plugin_dirs:
            resolved = raw_dir.expanduser()
            if not resolved.is_dir():
                logger.warning("Skipping invalid Streamlink plugin directory: %s", resolved)
                continue
            load_path(resolved)

    def _create_session(self) -> Any:
        session = self._session_factory()
        self._load_plugin_dirs(session)
        for key, value in self._config.streamlink_options.items():
            session.set_option(key, value)
        return session

    def _resolve_streams(self, url: str) -> tuple[StreamMetadata, Mapping[str, Any]]:
        session = self._create_session()
        try:
            plugin_name, plugin_class, resolved_url = session.resolve_url(url)
        except NoPluginError as exc:
            raise NoPluginFoundError(f"No Streamlink plugin found for URL: {url}") from exc
        except (PluginError, StreamlinkError) as exc:
            raise StreamProbeError(f"Failed to resolve URL '{url}': {exc}") from exc

        try:
            plugin = plugin_class(session, resolved_url)
            streams = plugin.streams()
        except NoStreamsError as exc:
            raise StreamOfflineError(f"No streams found for URL: {url}") from exc
        except (PluginError, StreamlinkError) as exc:
            raise StreamProbeError(f"Failed to fetch streams for '{url}': {exc}") from exc

        if not streams:
            raise StreamOfflineError(f"Stream is offline or has no playable qualities: {url}")

        raw_metadata: Mapping[str, Any] = {}
        get_metadata = getattr(plugin, "get_metadata", None)
        if callable(get_metadata):
            try:
                loaded_metadata = get_metadata()
            except (PluginError, StreamlinkError) as exc:
                raise StreamProbeError(f"Failed to fetch metadata for '{url}': {exc}") from exc
            if isinstance(loaded_metadata, Mapping):
                raw_metadata = loaded_metadata

        def metadata_field(name: str) -> str | None:
            value = raw_metadata.get(name)
            if value is None:
                value = getattr(plugin, name, None)
            return _optional_str(value)

        metadata = StreamMetadata(
            plugin=plugin_name,
            id=metadata_field("id"),
            author=metadata_field("author"),
            title=metadata_field("title"),
            category=metadata_field("category"),
            available_qualities=list(streams.keys()),
        )
        return metadata, streams

    async def probe(self, url: str) -> StreamMetadata:
        """Probe stream metadata off the event loop, bounded by ``probe_timeout_seconds``."""
        try:
            metadata, _ = await asyncio.wait_for(
                asyncio.to_thread(self._resolve_streams, url),
                timeout=self._config.probe_timeout_seconds,
            )
            return metadata
        except TimeoutError as exc:
            raise StreamProbeError(
                f"Probing '{url}' timed out after {self._config.probe_timeout_seconds}s"
            ) from exc

    def open_stream(self, url: str, quality: str) -> OpenedStream:
        """Resolve and open ``quality`` for ``url`` synchronously."""
        metadata, streams = self._resolve_streams(url)
        if quality not in streams:
            raise QualityNotAvailableError(quality, list(streams.keys()), metadata=metadata)

        stream = streams[quality]
        try:
            fd = stream.open()
        except (StreamlinkError, OSError) as exc:
            raise StreamProbeError(
                f"Failed to open stream '{url}' at quality '{quality}': {exc}"
            ) from exc

        return OpenedStream(fd=fd, metadata=metadata, resolved_quality=quality)
