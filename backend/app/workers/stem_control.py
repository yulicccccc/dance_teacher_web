"""Cooperative resource leases, checked between Demucs segments.

Unlike SIGSTOP, these waits cannot freeze an orphan with the cache lock held.
Acknowledgment means a safe boundary was reached, not just a requested pause.
"""
from __future__ import annotations

import fcntl
import json
import math
import os
from pathlib import Path
import time

from app.services.stem_artifacts import atomic_json


class WorkerControl:
    def __init__(self, path: Path, progress: Path, parent_pid: int) -> None:
        self.path, self.progress, self.parent_pid = path, progress, parent_pid
        self.stage = "extracting_source"

    def _hold_until(self) -> float:
        if os.getppid() != self.parent_pid:
            raise InterruptedError("Stem coordinator exited")
        try:
            if self.path.stat().st_size > 4096:
                raise ValueError("Oversized worker control")
            command = json.loads(self.path.read_text())
            if command.get("cancelled"):
                raise InterruptedError("Stem attempt cancelled")
            until = float(command.get("holdUntilMonotonic", 0))
            if not math.isfinite(until) or until > time.monotonic() + 30.5:
                raise ValueError("Invalid worker lease")
            return until
        except InterruptedError:
            raise
        except (OSError, json.JSONDecodeError, TypeError, AttributeError):
            # A missing/control parse failure is not permission to continue
            # expensive processing underneath a possible comparison recording.
            raise InterruptedError("Stem worker control unavailable") from None

    def check(self, stage: str | None = None) -> None:
        if stage:
            self.stage = stage
        paused = False
        while self._hold_until() > time.monotonic():
            if not paused:
                atomic_json(self.progress, {"status": self.stage, "pausedForPractice": True})
                paused = True
            time.sleep(.25)
        if paused or stage:
            atomic_json(self.progress, {"status": self.stage, "pausedForPractice": False})

    def acquire(self, lock) -> None:
        started = time.monotonic()
        while True:
            self.check()
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return
            except BlockingIOError:
                if time.monotonic() - started > 7200:
                    raise TimeoutError("Stem cache lock wait exceeded limit")
                time.sleep(.25)

    def model_callback(self, _event: dict) -> None:
        self.check()
