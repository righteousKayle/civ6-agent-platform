"""Poll the Windows collector, track sync health, and publish connection status."""

import json
import sqlite3
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

from civ6_advisor.settings import LOG_CHUNK_SIZE
from civ6_advisor.state.store import (
    SCHEMA,
    checkpoint_state,
    default_sync_status,
    ingest,
    load_checkpoint,
    load_sync_status,
    recover_checkpoint,
    valid_state,
)


def _needs_checkpoint_repair(checkpoint):
    if checkpoint is None or checkpoint["state"] is None:
        return False
    try:
        return not valid_state(json.loads(checkpoint["state"]))
    except (TypeError, ValueError):
        return True


class Monitor:
    def __init__(self, host, database, read, *, request_snapshot=None, recovery_interval=10):
        self.host = host
        self.database = database
        self.read = read
        self.request_snapshot = request_snapshot
        self.recovery_interval = recovery_interval
        self.stop = threading.Event()
        self._last_recovery_at = None
        self._attempts = 0
        self.status = {
            "host": host,
            "connection": "connecting",
            "game": None,
            "sync": default_sync_status(),
        }

    def _maybe_recover(self, sync):
        if not sync["needs_snapshot"]:
            self._attempts = 0
            self._last_recovery_at = None
            return None
        if self.request_snapshot is None:
            return None
        if self._attempts >= 3:
            return {"status": "paused", "detail": "Three snapshot requests without recovery",
                    "reason": sync["reason"]}
        now = time.monotonic()
        if self._last_recovery_at is not None and now - self._last_recovery_at < self.recovery_interval:
            return None
        self._last_recovery_at = now
        try:
            result = self.request_snapshot(sync["reason"] or "recovery")
            if result.get("status") == "requested":
                self._attempts += 1
            return result
        except Exception as error:  # pragma: no cover - defensive guard for external callbacks
            return {"status": "error", "detail": str(error), "reason": sync["reason"] or "recovery"}

    def run(self):
        Path(self.database).parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(self.database) as db:
            db.row_factory = sqlite3.Row
            db.executescript(SCHEMA)
            checkpoint = load_checkpoint(db, self.host)
            if _needs_checkpoint_repair(checkpoint):
                game, sync = recover_checkpoint(db, self.host)
            else:
                game = checkpoint_state(db, checkpoint)
                sync = load_sync_status(db, self.host)
            self.status = {**self.status, "game": game, "sync": sync}
            last_request = None
            while not self.stop.is_set():
                response = None
                try:
                    checkpoint = load_checkpoint(db, self.host)
                    response = self.read(checkpoint)
                    game = ingest(db, self.host, checkpoint, response)
                    sync = load_sync_status(db, self.host)
                    if not sync["needs_snapshot"]:
                        last_request = None
                    self.status = {
                        "host": self.host,
                        "connection": "connected",
                        "game": game,
                        "sync": {**sync, "last_request": last_request} if last_request else sync,
                        "checked_at": datetime.now(timezone.utc).isoformat(),
                    }
                    # Publish the gap before waiting for FireTuner, so readers never see the old state as healthy.
                    recovery = self._maybe_recover(sync)
                    if recovery is not None:
                        last_request = recovery
                        self.status = {**self.status, "sync": {**sync, "last_request": last_request}}
                except (OSError, ValueError, subprocess.TimeoutExpired) as error:
                    self.status = {**self.status, "connection": "disconnected", "error": str(error)}
                if self.status["connection"] != "connected" or len(response["data"]) < LOG_CHUNK_SIZE:
                    self.stop.wait(1)
