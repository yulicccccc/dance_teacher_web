"""Small POSIX safety process; never imports an inference library.

The worker is its direct parent. This process is outside the worker session,
so SIGSTOP of inference cannot also freeze the lease/death monitor. Signals
are only sent while that direct-parent identity still matches.
"""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

from app.services.stem_artifacts import atomic_json

HEARTBEAT_TTL = 3.0
GUARD_TTL = 2.0


def read_lease(path: Path, nonce: str) -> dict:
    if path.stat().st_size > 4096:
        raise ValueError("Oversized Stem lease")
    data = json.loads(path.read_text())
    now = time.monotonic()
    until = float(data["ownerUntilMonotonic"])
    if (data.get("nonce") != nonce or data.get("cancelled")
            or not math.isfinite(until) or not now < until <= now + HEARTBEAT_TTL + .5):
        raise ValueError("Expired/invalid Stem controller lease")
    return data


def guard_is_current(path: Path, nonce: str, worker_pid: int) -> bool:
    try:
        if path.stat().st_size > 4096:
            return False
        data = json.loads(path.read_text())
        heartbeat = float(data["heartbeatMonotonic"])
        age = time.monotonic() - heartbeat
        return (data.get("nonce") == nonce and data.get("workerPid") == worker_pid
                and isinstance(data.get("guardPid"), int)
                and data["guardPid"] > 1 and data["guardPid"] != worker_pid
                and math.isfinite(heartbeat) and 0 <= age < GUARD_TTL)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return False


def watch(control: Path, ready: Path, nonce: str, worker_pid: int) -> int:
    if worker_pid <= 1 or os.getpgrp() == worker_pid:
        raise ValueError("Watchdog must be outside its parent worker group")
    while os.getppid() == worker_pid:
        try:
            read_lease(control, nonce)
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            # No CONT grace: do not restart a native Torch call underneath an
            # active recording just because its coordinator stopped renewing.
            if os.getppid() == worker_pid:
                try:
                    os.killpg(worker_pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            return 1
        atomic_json(ready, {"nonce": nonce, "workerPid": worker_pid,
                            "guardPid": os.getpid(), "heartbeatMonotonic": time.monotonic()})
        time.sleep(.25)
    return 0


class WorkerWatchdog:
    """Owned helper lifecycle. Readiness is required before heavy work."""

    def __init__(self, control: Path, ready: Path, nonce: str) -> None:
        self.control, self.ready, self.nonce = control, ready, nonce
        self.process: subprocess.Popen | None = None

    def __enter__(self):
        # Kernel stop acknowledgment is the coordinator's responsibility. The
        # isolated model Python need not expose waitid (macOS Python 3.11 does
        # not), but must provide its own group and out-of-group watchdog.
        if not all(hasattr(os, name) for name in ("killpg", "getpgrp", "getppid")):
            raise RuntimeError("Stem worker requires POSIX process-group support")
        worker_pid = os.getpid()
        if os.getpgrp() != worker_pid:
            raise RuntimeError("Stem worker must own a dedicated process group")
        read_lease(self.control, self.nonce)
        self.process = subprocess.Popen(
            [sys.executable, "-m", "app.workers.stem_watchdog", "--control", str(self.control),
             "--ready", str(self.ready), "--nonce", self.nonce, "--worker-pid", str(worker_pid)],
            stdin=subprocess.DEVNULL, close_fds=True, start_new_session=True)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if self.process.poll() is not None:
                break
            if guard_is_current(self.ready, self.nonce, worker_pid):
                return self
            time.sleep(.01)
        self.__exit__(None, None, None)
        raise RuntimeError("Stem watchdog did not become ready")

    def __exit__(self, *_args):
        # Do not retire the safety helper before its parent has actually
        # exited: the coordinator may STOP the worker in this very exit gap.
        # The helper exits on reparenting (normally <= .25 s), outside the
        # worker group; the OS then reaps it. Waiting here would deadlock.
        return False


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--control", type=Path, required=True)
    parser.add_argument("--ready", type=Path, required=True)
    parser.add_argument("--nonce", required=True)
    parser.add_argument("--worker-pid", type=int, required=True)
    args = parser.parse_args()
    return watch(args.control, args.ready, args.nonce, args.worker_pid)


if __name__ == "__main__":
    raise SystemExit(main())
