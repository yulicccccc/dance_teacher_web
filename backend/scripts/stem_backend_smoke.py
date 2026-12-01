#!/usr/bin/env python3
"""Manual Stage 1 verification, using real media without changing its lesson.

Run with backend/.venv/bin/python; uses the existing isolated Demucs Python.
Output stays in ignored artifacts/stem-backend/<new-run>/, never production
task JSON. All generated audio remains local. Worker must already be installed.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile
import time

BACKEND = Path(__file__).resolve().parents[1]
ROOT = BACKEND.parent
sys.path.insert(0, str(BACKEND))

from app.services.stem_artifacts import atomic_json, sha256_file, validate_manifest
from app.services.stem_job_manager import StemJobManager


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("--timeout", type=float, default=900)
    parser.add_argument("--cache-seed", type=Path, help="Validate/copy an existing complete cache; explicitly skip inference")
    parser.add_argument("--pause-delay", type=float, default=3, help="Wait this many seconds into separating before requesting STOP")
    args = parser.parse_args()
    if not 1 <= args.timeout <= 7200:
        parser.error("timeout must be between 1 and 7200 seconds")
    if not 0 <= args.pause_delay <= 30:
        parser.error("pause-delay must be between 0 and 30 seconds")
    source = args.source.resolve(strict=True)
    parent = ROOT / "artifacts/stem-backend"
    parent.mkdir(parents=True, exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix="smoke-", dir=parent))
    source_hash = sha256_file(source)
    before = source.stat()
    manager = StemJobManager(folder / "stems", enabled=True)
    if args.cache_seed:
        seed = args.cache_seed.resolve(strict=True)
        manifest = validate_manifest(seed)
        if manifest["identity"]["sourceSha256"] != source_hash:
            raise ValueError("Seed cache is not for the selected teacher source")
        shutil.copytree(seed, manager.root / "cache" / manifest["cacheKey"])
    started = time.monotonic()
    events = []
    outcome = None
    pause_ack_seconds = None
    preemption_evidence = None
    try:
        # Demonstrate that busy practice prevents the first expensive job.
        manager.activity("test-tab", True)
        manager.ensure("smoke", str(source), core_done=True)
        time.sleep(.5)
        if manager.status("smoke")["status"] != "queued":
            raise RuntimeError("Busy lease did not defer inference")
        manager.activity("test-tab", False)
        deadline = time.monotonic() + args.timeout
        previous = None
        while time.monotonic() < deadline:
            status = manager.status("smoke")
            if status["status"] != previous:
                previous = status["status"]
                events.append({"seconds": time.monotonic() - started, **status})
                print(json.dumps(events[-1], ensure_ascii=False), flush=True)
            if status["status"] == "separating" and pause_ack_seconds is None:
                # Stage publication precedes apply_model. Deliberately allow
                # it to enter the native model call; don't only test startup.
                time.sleep(args.pause_delay)
                pause_started = time.monotonic()
                manager.activity("test-tab", True)
                while time.monotonic() < pause_started + 3:
                    if manager.activity_status()["pauseAcknowledged"]:
                        break
                    time.sleep(.01)
                if not manager.activity_status()["pauseAcknowledged"]:
                    raise RuntimeError("Worker did not acknowledge kernel stop within 3 seconds")
                pause_ack_seconds = time.monotonic() - pause_started
                worker_pid = manager._process.pid
                def process_snapshot():
                    return subprocess.check_output(["ps", "-o", "state=,time=", "-p", str(worker_pid)],
                                                   text=True, timeout=3).strip()
                before_hold = process_snapshot()
                time.sleep(1)
                manager.activity("test-tab", True)
                after_hold = process_snapshot()
                if not before_hold.startswith("T") or before_hold != after_hold:
                    raise RuntimeError("Stopped worker CPU/state changed during hold")
                preemption_evidence = {"mechanism": "POSIX SIGSTOP + kernel waitid receipt",
                                       "workerPid": worker_pid, "heldWallSeconds": 1,
                                       "before": before_hold, "after": after_hold,
                                       "delayAfterSeparatingSeconds": args.pause_delay,
                                       "activityRenewedDuringHold": True}
                manager.activity("test-tab", False)
            if status["status"] in {"ready", "failed", "unsupported"}:
                outcome = status
                break
            time.sleep(.25)
        if not outcome or outcome["status"] != "ready":
            raise RuntimeError(f"Stem smoke failed/timed out: {outcome}")
        if not args.cache_seed and pause_ack_seconds is None:
            raise RuntimeError("Fresh inference did not expose a measured STOP/CONT cycle")
        if args.cache_seed and not outcome.get("cacheHit"):
            raise RuntimeError("Seed cache was not reused; this was not a cache activation test")
        manifest = validate_manifest(manager.root / "cache" / outcome["cacheKey"])
        # A separate fresh job for the exact source must hash/QC the cache and
        # skip model inference. It must not reuse an audio-stream-relative run.
        manager.ensure("same-source", str(source), core_done=True)
        cache_started = time.monotonic()
        while time.monotonic() < cache_started + 60:
            cached = manager.status("same-source")
            if cached["status"] in {"ready", "failed"}:
                break
            time.sleep(.1)
        if cached["status"] != "ready" or not cached.get("cacheHit"):
            raise RuntimeError(f"Cache reuse failed: {cached}")
        if (source_hash != sha256_file(source) or source.stat().st_size != before.st_size
                or source.stat().st_mtime_ns != before.st_mtime_ns):
            raise RuntimeError("Source changed during smoke")
        report = {"schemaVersion": 1, "status": "passed", "sourceSha256": source_hash,
                  "verificationKind": "cacheActivation" if args.cache_seed else "freshInferenceWithMidSegmentPreemption",
                  "duration": manifest["timeline"]["duration"],
                  "frames": manifest["timeline"]["frameCount"],
                  "cacheKey": manifest["cacheKey"], "events": events,
                  "separationTotalSeconds": cache_started - started,
                  "cacheValidationSeconds": time.monotonic() - cache_started,
                  "pauseRequestToAcknowledgmentSeconds": pause_ack_seconds,
                  "preemptionEvidence": preemption_evidence,
                  "cacheHit": cached, "manifest": str(manager.root / "cache" / manifest["cacheKey"] / "manifest.json"),
                  "environment": {"gitCommit": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
                                  "appVersion": (ROOT / "VERSION").read_text().strip(),
                                  "gitWorktreeDirty": bool(subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT, text=True).strip()),
                                  "coordinatorCodeSha256": sha256_file(BACKEND / "app/services/stem_job_manager.py"),
                                  "os": platform.platform(), "architecture": platform.machine(),
                                  "pythonCoordinator": sys.version},
                  "limitations": ["Not a player adapter or Safari test", "No physical camera/projection calibration",
                                  "One song, not a 10-minute memory/recording-pressure benchmark",
                                  "Production automatic worker remains disabled until activity bridge integration"]}
        atomic_json(folder / "report.json", report)
        print(json.dumps({"status": "passed", "report": str(folder / "report.json")}))
        return 0
    except Exception as exc:
        atomic_json(folder / "report.json", {"status": "failed", "error": str(exc), "events": events,
                  "pauseRequestToAcknowledgmentSeconds": pause_ack_seconds,
                  "preemptionEvidence": preemption_evidence})
        print(json.dumps({"status": "failed", "error": str(exc), "folder": str(folder)}), file=sys.stderr)
        return 1
    finally:
        manager.close()


if __name__ == "__main__":
    raise SystemExit(main())
