"""Streamlink Python API adapter for probing metadata and opening streams."""

import asyncio
import copy
import logging
import threading
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any, BinaryIO, Protocol

from streamlink import Streamlink
from streamlink.exceptions import NoPluginError, NoStreamsError, PluginError, StreamlinkError
from streamlink.options import Argument, Options
from streamlink.utils.args import boolean as parse_streamlink_bool
from streamlink.utils.args import comma_list, comma_list_filter, filesize, keyvalue, num
from streamlink.utils.times import hours_minutes_seconds, hours_minutes_seconds_float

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


def _normalize_option_key(key: str) -> str:
    return key.strip().lstrip("-").replace("_", "-")


def _coerce_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        if value in (0, 1):
            return bool(value)
        raise ValueError(f"Expected boolean value, got {value!r}")
    if isinstance(value, str):
        return parse_streamlink_bool(value.strip())
    raise ValueError(f"Expected boolean value, got {value!r}")


def _coerce_int(value: Any) -> int:
    if isinstance(value, bool):
        raise ValueError(f"Expected integer value, got boolean {value!r}")
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        return int(value.strip())
    raise ValueError(f"Expected integer value, got {value!r}")


def _coerce_float(value: Any) -> float:
    if isinstance(value, bool):
        raise ValueError(f"Expected float value, got boolean {value!r}")
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        return float(value.strip())
    raise ValueError(f"Expected float value, got {value!r}")


def _coerce_filesize(value: Any) -> int:
    if isinstance(value, bool):
        raise ValueError(f"Expected filesize value, got boolean {value!r}")
    if isinstance(value, int):
        if value < 1:
            raise ValueError(f"Expected positive filesize value, got {value!r}")
        return value
    if isinstance(value, str):
        return filesize(value)
    raise ValueError(f"Expected filesize value, got {value!r}")


def _coerce_hms(converter: Callable[[str], Any], value: Any) -> Any:
    if isinstance(value, bool):
        raise ValueError(f"Expected duration value, got boolean {value!r}")
    if isinstance(value, (int, float)):
        return converter(str(value))
    if isinstance(value, str):
        return converter(value.strip())
    raise ValueError(f"Expected duration value, got {value!r}")


def _coerce_str_list(value: Any, *, split_commas: bool) -> list[str]:
    if isinstance(value, list):
        return [str(item) for item in value]
    if isinstance(value, str):
        if not value.strip():
            return []
        return comma_list(value) if split_commas else [value]
    raise ValueError(f"Expected list or string value, got {value!r}")


def _coerce_keyvalue_mapping(value: Any) -> dict[str, str] | str:
    if isinstance(value, Mapping):
        return {str(k): str(v) for k, v in value.items()}
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return dict(keyvalue(str(item)) for item in value)
    raise ValueError(f"Expected mapping, string, or key=value list, got {value!r}")


_SESSION_OPTION_COERCERS: Mapping[str, Callable[[Any], Any]] = {
    "ringbuffer-size": _coerce_filesize,
    "stream-segmented-duration": lambda v: _coerce_hms(hours_minutes_seconds_float, v),
    "hls-duration": lambda v: _coerce_hms(hours_minutes_seconds_float, v),
    "hls-start-offset": lambda v: _coerce_hms(hours_minutes_seconds_float, v),
    "http-cookies": _coerce_keyvalue_mapping,
    "http-headers": _coerce_keyvalue_mapping,
    "http-query-params": _coerce_keyvalue_mapping,
    "http-ssl-verify": _coerce_bool,
    "http-trust-env": _coerce_bool,
    "http-disable-dh": _coerce_bool,
    "http-timeout": _coerce_float,
    "hls-segment-queue-threshold": _coerce_float,
    "webbrowser-cdp-port": _coerce_int,
    "http-cookies-files": lambda v: _coerce_str_list(v, split_commas=False),
}


def _coerce_session_option_value(key: str, value: Any, defaults: Mapping[str, Any]) -> Any:
    if key in _SESSION_OPTION_COERCERS:
        return _SESSION_OPTION_COERCERS[key](value)
    if key in defaults:
        default = defaults[key]
        if isinstance(default, bool):
            return _coerce_bool(value)
        if isinstance(default, int):
            return _coerce_int(value)
        if isinstance(default, float):
            return _coerce_float(value)
        if isinstance(default, list):
            return _coerce_str_list(value, split_commas=True)
    return value


def _coerce_plugin_argument_scalar(arg_type: Callable[[Any], Any] | None, value: Any) -> Any:
    if arg_type is None:
        return value
    if arg_type is parse_streamlink_bool:
        return _coerce_bool(value)
    if arg_type is int:
        return _coerce_int(value)
    if arg_type is float:
        return _coerce_float(value)
    if arg_type is filesize:
        return _coerce_filesize(value)
    if arg_type is comma_list or isinstance(arg_type, comma_list_filter):
        if isinstance(value, list):
            if not value:
                return []
            return arg_type(",".join(str(item) for item in value))
        if isinstance(value, str):
            if not value.strip():
                return []
            return arg_type(value)
        raise ValueError(f"Expected comma-separated string or list, got {value!r}")
    if arg_type is keyvalue:
        if isinstance(value, (tuple, list)) and len(value) == 2:
            return (str(value[0]), str(value[1]))
        if isinstance(value, str):
            return keyvalue(value)
        raise ValueError(f"Expected key=value string or pair, got {value!r}")
    if arg_type in (hours_minutes_seconds, hours_minutes_seconds_float):
        return _coerce_hms(arg_type, value)
    if isinstance(arg_type, num):
        if isinstance(value, bool):
            raise ValueError(f"Expected numeric value, got boolean {value!r}")
        return arg_type(value)
    return arg_type(value)


def _coerce_plugin_argument_value(parg: Argument, raw_value: Any) -> Any:
    if parg.action in ("store_true", "store_false"):
        converted: Any = _coerce_bool(raw_value)
    elif parg.action in ("append", "extend"):
        if isinstance(raw_value, Mapping) and parg.type is keyvalue:
            items: list[Any] = [(str(k), str(v)) for k, v in raw_value.items()]
        else:
            raw_items = raw_value if isinstance(raw_value, list) else [raw_value]
            items = []
            for item in raw_items:
                coerced_item = _coerce_plugin_argument_scalar(parg.type, item)
                if parg.action == "extend" and isinstance(coerced_item, (list, tuple)):
                    items.extend(coerced_item)
                else:
                    items.append(coerced_item)
        converted = items
    else:
        converted = _coerce_plugin_argument_scalar(parg.type, raw_value)

    if parg.choices is not None:
        if parg.action in ("append", "extend"):
            for item in converted:
                if item not in parg.choices:
                    raise ValueError(f"Value {item!r} is not in choices {parg.choices!r}")
        elif converted not in parg.choices:
            raise ValueError(f"Value {converted!r} is not in choices {parg.choices!r}")

    return converted


class RealStreamlinkClient:
    """Streamlink Python API implementation of ``StreamlinkClient``."""

    def __init__(
        self,
        config: AppConfig,
        session_factory: Callable[[], Any] = Streamlink,
    ) -> None:
        self._config = config
        self._session_factory = session_factory

    def _normalized_options(self) -> dict[str, Any]:
        return {
            _normalize_option_key(key): value
            for key, value in self._config.streamlink_options.items()
        }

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

    def _plugin_argument_keys(self, session: Any) -> set[str]:
        plugins_mgr = getattr(session, "plugins", None)
        iter_arguments = getattr(plugins_mgr, "iter_arguments", None)
        if not callable(iter_arguments):
            return set()

        keys: set[str] = set()
        for plugin_name, arguments in iter_arguments():
            for parg in arguments:
                keys.add(_normalize_option_key(parg.argument_name(plugin_name)))
        return keys

    def _build_plugin_options(self, plugin_name: str, plugin_class: Any) -> Options | None:
        arguments = getattr(plugin_class, "arguments", None)
        if not arguments:
            return None

        configured = self._normalized_options()
        defaults: dict[str, Any] = {}
        values: dict[str, Any] = {}

        for parg in arguments:
            defaults[parg.dest] = copy.deepcopy(parg.default)
            cli_key = _normalize_option_key(parg.argument_name(plugin_name))
            if cli_key not in configured:
                continue
            raw_value = configured[cli_key]
            try:
                values[parg.dest] = _coerce_plugin_argument_value(parg, raw_value)
            except (TypeError, ValueError) as exc:
                logger.warning(
                    "Skipping invalid Streamlink plugin option '%s=%r': %s",
                    cli_key,
                    raw_value,
                    exc,
                )

        options = Options(defaults)
        options.update(values)
        return options

    def _create_session(self) -> Any:
        session = self._session_factory()
        self._load_plugin_dirs(session)

        plugin_arg_keys = self._plugin_argument_keys(session)
        session_options = getattr(session, "options", None)
        session_defaults = getattr(session_options, "defaults", None)
        defaults_map: Mapping[str, Any] = (
            session_defaults if isinstance(session_defaults, Mapping) else {}
        )

        for key, raw_value in self._normalized_options().items():
            if key in plugin_arg_keys:
                continue
            try:
                value = _coerce_session_option_value(key, raw_value, defaults_map)
            except (TypeError, ValueError) as exc:
                logger.warning(
                    "Skipping invalid Streamlink session option '%s=%r': %s",
                    key,
                    raw_value,
                    exc,
                )
                continue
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

        plugin_options = self._build_plugin_options(plugin_name, plugin_class)
        try:
            if plugin_options is not None:
                plugin = plugin_class(session, resolved_url, plugin_options)
            else:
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
