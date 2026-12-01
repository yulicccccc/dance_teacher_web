#!/usr/bin/env python3
"""Verify C backfill/cache/preemption without changing a real lesson.

Copy an already validated canonical four-stem cache into a private diagnostic
root. No inference or downloads; all outputs stay in artifacts/stem-backend.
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
    parser.add_argument("--cache-seed", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=180)
    args = parser.parse_args()
    if not 5 <= args.timeout <= 900:
        parser.error("timeout must be 5–900 seconds")
    source = args.source.resolve(strict=True)
    seed = args.cache_seed.resolve(strict=True)
    canonical = validate_manifest(seed)
    source_sha = sha256_file(source)
    if canonical["identity"]["sourceSha256"] != source_sha:
        parser.error("Canonical cache must belong to the exact source")
    before = {p.name: sha256_file(p) for p in seed.iterdir() if p.is_file()}
    output_root = ROOT / "artifacts/stem-backend"
    output_root.mkdir(parents=True, exist_ok=True)
    output = Path(tempfile.mkdtemp(prefix="melody-", dir=output_root))
    manager = StemJobManager(output / "stems", enabled=True)
    key = canonical["cacheKey"]
    copied = manager.root / "cache" / key
    shutil.copytree(seed, copied)
    def seed_job(task_id):
        atomic_json(manager.root / "jobs" / f"{task_id}.json", {
            "schemaVersion": 1, "taskId": task_id, "status": "ready",
            "source": str(source), "sourceStat": manager._source_stat(str(source)),
            "cacheKey": key, "attempts": 1, "error": None, "cacheHit": True,
        })
    seed_job("melody-smoke")
    events = []
    started = time.monotonic()
    ack_seconds = None
    paused_evidence = None
    report = {"status": "failed", "events": events}
    try:
        manager.activity("melody-smoke-tab", True)
        initial = manager.ensure("melody-smoke", str(source), core_done=True)
        time.sleep(.5)
        queued = manager.status("melody-smoke", source=str(source))
        if queued["status"] != "ready" or queued.get("melody", {}).get("status") != "queued":
            raise RuntimeError(f"Backfill must defer without blocking canonical readiness: {queued}")
        manager.activity("melody-smoke-tab", False)
        previous = None
        deadline = time.monotonic() + args.timeout
        while time.monotonic() < deadline:
            state = manager.status("melody-smoke", source=str(source))
            if state["status"] != "ready":
                raise RuntimeError("Derivative blocked or changed canonical ready state")
            melody = state.get("melody", {})
            if melody.get("status") != previous:
                previous = melody.get("status")
                events.append({"seconds": time.monotonic() - started, **state})
                print(json.dumps(events[-1], ensure_ascii=False), flush=True)
            if melody.get("status") == "processing" and ack_seconds is None:
                time.sleep(.2)
                worker = manager._process
                if worker is not None and worker.returncode is None:
                    pause_started = time.monotonic()
                    manager.activity("melody-smoke-tab", True)
                    while time.monotonic() < pause_started + 3:
                        if manager.activity_status()["pauseAcknowledged"]:
                            break
                        time.sleep(.01)
                    if not manager.activity_status()["pauseAcknowledged"]:
                        raise RuntimeError("C worker did not acknowledge kernel STOP")
                    ack_seconds = time.monotonic() - pause_started
                    def snapshot():
                        return subprocess.check_output(["ps", "-o", "state=,time=", "-p", str(worker.pid)],
                                                       text=True, timeout=3).strip()
                    first = snapshot()
                    time.sleep(.5)
                    second = snapshot()
                    if not first.startswith("T") or first != second:
                        raise RuntimeError("C worker consumed CPU while acknowledged stopped")
                    paused_evidence = {"mechanism": "SIGSTOP/kernel waitid", "heldSeconds": .5,
                                       "before": first, "after": second}
                    manager.activity("melody-smoke-tab", False)
            if melody.get("status") == "ready":
                break
            if melody.get("status") == "failed":
                raise RuntimeError(melody.get("error", "C worker failed"))
            time.sleep(.05)
        else:
            raise RuntimeError("C worker timed out")
        if ack_seconds is None:
            raise RuntimeError("No actual worker STOP/CONT measured; cannot claim preemption")
        first_ready = manager.status("melody-smoke", source=str(source))
        seed_job("melody-cache-hit")
        hit_started = time.monotonic()
        manager.ensure("melody-cache-hit", str(source), core_done=True)
        while time.monotonic() < hit_started + 90:
            hit = manager.status("melody-cache-hit", source=str(source))
            if hit.get("melody", {}).get("status") == "ready":
                break
            time.sleep(.05)
        else:
            raise RuntimeError("Same-source derivative cache was not reused")
        # Cache-hit detail is deliberately not part of the frontend status
        # contract; read the diagnostic job receipt, not a missing API field.
        hit_job = json.loads((manager.root / "jobs/melody-cache-hit.json").read_text())
        if not hit_job["melody"].get("cacheHit"):
            raise RuntimeError("Same-source backfill did not report a derivative cache hit")
        if (source_sha != sha256_file(source) or before != {
                p.name: sha256_file(p) for p in seed.iterdir() if p.is_file()}):
            raise RuntimeError("User source or canonical cache was changed")
        validate_manifest(copied, canonical["identity"])
        derivative = manager.melody_manifest("melody-smoke", source=str(source))
        if not derivative or derivative["timeline"] != canonical["timeline"]:
            raise RuntimeError("Derivative did not retain canonical sample timeline")
        report = {"status": "passed", "initial": initial, "deferred": queued,
                  "ready": first_ready, "cacheHit": hit, "events": events,
                  "cacheHitReceipt": hit_job["melody"], "derivativeManifest": derivative,
                  "canonicalKey": key, "sourceSha256": source_sha,
                  "canonicalSourceUnchanged": True,
                  "pauseRequestToAcknowledgmentSeconds": ack_seconds,
                  "preemption": paused_evidence,
                  "totalSeconds": time.monotonic() - started,
                  "cacheActivationSeconds": time.monotonic() - hit_started,
                  "environment": {"gitCommit": subprocess.check_output(
                      ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
                      "appVersion": (ROOT / "VERSION").read_text().strip(),
                      "gitWorktreeDirty": True, "coordinatorSha256": sha256_file(
                          BACKEND / "app/services/stem_job_manager.py"),
                      "python": sys.version, "platform": platform.platform()},
                  "limitations": ["Real cached song; not a new Demucs inference",
                      "No physical camera, Safari, long recording, or perceived melody-quality clearance"]}
    except Exception as exc:
        report.update(error=str(exc), pauseRequestToAcknowledgmentSeconds=ack_seconds,
                      preemption=paused_evidence)
    finally:
        manager.close()
        atomic_json(output / "report.json", report)
    print(json.dumps({"status": report["status"], "report": str(output / "report.json")}), flush=True)
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
