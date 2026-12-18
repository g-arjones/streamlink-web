"""Startup configuration loaded from config.json and STREAMLINK_WEB_* env vars."""

import json
import os
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, EnvSettingsSource, SettingsConfigDict

DEFAULT_HLS_LIVE_SYNC_SECONDS = 7.5


class AppConfig(BaseSettings):
    """Application startup configuration."""

    model_config = SettingsConfigDict(env_prefix="STREAMLINK_WEB_", extra="ignore")

    host: str = "0.0.0.0"
    port: int = 8000
    data_dir: Path = Path("./data")
    default_quality: str = "best"
    probe_timeout_seconds: float = 10.0
    ffmpeg_path: str | None = None
    hls_live_sync_seconds: float = Field(
        default=DEFAULT_HLS_LIVE_SYNC_SECONDS, gt=0, allow_inf_nan=False
    )
    hls_idle_timeout_seconds: float = Field(default=25.0, gt=0)
    hls_startup_timeout_seconds: float = Field(default=20.0, gt=0)
    streamlink_options: dict[str, str | int | float | bool | list[str] | dict[str, str]] = Field(
        default_factory=lambda: {
            "kick-low-latency": False,
            "twitch-low-latency": False,
            "hls-segment-stream-data": True,
            "hls-live-edge": 3,
        }
    )
    plugin_dirs: list[Path] = Field(default_factory=list)


def load_config(data_dir: Path | None = None) -> AppConfig:
    """Resolve config with precedence: env vars > <data_dir>/config.json > defaults."""
    env_data_dir = os.environ.get("STREAMLINK_WEB_DATA_DIR")
    resolved_dir = data_dir or (Path(env_data_dir) if env_data_dir else Path("./data"))
    resolved_dir.mkdir(parents=True, exist_ok=True)

    config_path = resolved_dir / "config.json"
    if not config_path.exists():
        defaults = AppConfig.model_construct().model_dump(mode="json", exclude={"data_dir"})
        config_path.write_text(json.dumps(defaults, indent=2) + "\n", encoding="utf-8")
        file_data: dict[str, object] = {}
    else:
        raw = json.loads(config_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise ValueError(f"Expected JSON object in {config_path}")
        file_data = dict(raw)
        file_data.pop("data_dir", None)

    env_overrides = EnvSettingsSource(AppConfig)()
    env_overrides.pop("data_dir", None)

    merged = {**file_data, **env_overrides, "data_dir": resolved_dir}
    return AppConfig.model_validate(merged)
