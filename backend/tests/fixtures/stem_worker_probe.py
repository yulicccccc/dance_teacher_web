"""Cheap owned-process fixture, not a media/model benchmark."""
from __future__ import annotations

import argparse
import fcntl
import os
from pathlib import Path
import subprocess
import sys
import time

from app.services.stem_artifacts import atomic_json
from app.workers.stem_watchdog import HEARTBEAT_TTL, WorkerWatchdog


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--control", type=Path, required=True)
    parser.add_argument("--watchdog-ready", type=Path, required=True)
    parser.add_argument("--attempt-nonce", required=True)
    parser.add_argument("--parent-pid", type=int, required=True)
    parser.add_argument("--coordinator", action="store_true")
    parser.add_argument("--descendant", action="store_true")
    args = parser.parse_args()
    if args.coordinator:
        atomic_json(args.control, {"nonce": args.attempt_nonce,
                    "ownerUntilMonotonic": time.monotonic() + HEARTBEAT_TTL})
        command = [sys.executable, __file__, "--control", str(args.control),
                   "--watchdog-ready", str(args.watchdog_ready),
                   "--attempt-nonce", args.attempt_nonce, "--parent-pid", str(os.getpid())]
        process = subprocess.Popen(command, start_new_session=True)
        atomic_json(args.control.with_name("worker.json"), {"pid": process.pid})
        while True:
            atomic_json(args.control, {"nonce": args.attempt_nonce,
                        "ownerUntilMonotonic": time.monotonic() + HEARTBEAT_TTL})
            time.sleep(.25)
    with WorkerWatchdog(args.control, args.watchdog_ready, args.attempt_nonce):
        with args.control.with_name("fixture.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            child = None
            if args.descendant:
                child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
            atomic_json(args.control.with_name("progress.json"), {"status": "separating"})
            counter = 0
            while True:
                counter += 1
                atomic_json(args.control.with_name("probe.json"),
                            {"counter": counter, "pid": os.getpid(), "childPid": child.pid if child else None})
                time.sleep(.02)


if __name__ == "__main__":
    main()
