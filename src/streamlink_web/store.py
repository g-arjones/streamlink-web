"""Async-locked atomic JSON persistence for AppState."""

import asyncio
import logging
import os
import tempfile
from datetime import UTC, datetime
from pathlib import Path

from pydantic import ValidationError

from streamlink_web.models import AppState

logger = logging.getLogger(__name__)


class StateStore:
    """Thread/async-safe atomic JSON store for persisted stream state."""

    def __init__(self, state_path: Path) -> None:
        self.state_path = state_path
        self._lock = asyncio.Lock()

    async def load(self) -> AppState:
        """Load state from disk, backing up corrupt/invalid files before recovering."""
        async with self._lock:
            if not self.state_path.exists():
                return AppState()

            try:
                raw = self.state_path.read_text(encoding="utf-8")
                return AppState.model_validate_json(raw)
            except (OSError, UnicodeDecodeError, ValueError, ValidationError) as exc:
                self._backup_corrupt_file(exc)
                return AppState()

    async def save(self, state: AppState) -> None:
        """Atomically persist state using a sibling temp file and os.replace()."""
        async with self._lock:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            payload = state.model_dump_json(indent=2) + "\n"
            tmp_path: Path | None = None
            try:
                with tempfile.NamedTemporaryFile(
                    mode="w",
                    encoding="utf-8",
                    dir=self.state_path.parent,
                    prefix=f".{self.state_path.name}.",
                    suffix=".tmp",
                    delete=False,
                ) as tmp_file:
                    tmp_path = Path(tmp_file.name)
                    tmp_file.write(payload)
                    tmp_file.flush()
                    os.fsync(tmp_file.fileno())
                os.replace(tmp_path, self.state_path)
                tmp_path = None
            finally:
                if tmp_path is not None and tmp_path.exists():
                    tmp_path.unlink(missing_ok=True)

    def _backup_corrupt_file(self, exc: Exception) -> None:
        timestamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        backup_path = self.state_path.with_name(f"{self.state_path.name}.corrupt.{timestamp}")
        suffix = 1
        while backup_path.exists():
            backup_path = self.state_path.with_name(
                f"{self.state_path.name}.corrupt.{timestamp}.{suffix}"
            )
            suffix += 1
        try:
            os.replace(self.state_path, backup_path)
            logger.warning(
                "Backed up corrupt state file %s to %s after error: %s",
                self.state_path,
                backup_path,
                exc,
            )
        except OSError as move_exc:
            logger.warning(
                "Failed to back up corrupt state file %s: %s (original error: %s)",
                self.state_path,
                move_exc,
                exc,
            )
