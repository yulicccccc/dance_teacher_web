"""One-shot local C derivative. No models, network, or canonical cache writes."""
from __future__ import annotations

import argparse
import importlib.metadata
import os
from pathlib import Path
import shutil
import signal
import tempfile
import time
import uuid

from app.services.stem_artifacts import atomic_json, identity_key, sha256_file, validate_manifest
from app.services.melody_artifacts import ALGORITHM, PARAMETERS, validate_melody


def separate(canonical_folder: Path, cache_root: Path, control) -> dict:
    control.check("processing")
    canonical = validate_manifest(canonical_folder)
    versions = {name: importlib.metadata.version(name) for name in ("librosa", "numpy", "scipy", "soundfile")}
    identity = {"canonicalCacheKey": canonical["cacheKey"],
                "otherSha256": canonical["files"]["other.wav"]["sha256"],
                "algorithm": ALGORITHM, "parameters": PARAMETERS, "runtime": versions,
                "implementationHashes": {
                    "worker": sha256_file(Path(__file__)),
                    "processing": sha256_file(Path(__file__).parents[1] / "services/melody_processing.py"),
                    "artifacts": sha256_file(Path(__file__).parents[1] / "services/melody_artifacts.py"),
                }}
    key = identity_key(identity)
    cache_root.mkdir(parents=True, exist_ok=True)
    complete = cache_root / key
    # Same lock as canonical inference: independent coordinators cannot render
    # HPSS and Demucs concurrently after a backend restart.
    with (canonical_folder.parent / ".worker.lock").open("a") as lock:
        control.acquire(lock)
        if complete.exists():
            try:
                validate_melody(complete, canonical)
                return {"status": "ready", "cacheKey": key, "cacheHit": True}
            except (OSError, ValueError, KeyError, TypeError):
                # Preserve a corrupt DERIVATIVE for diagnosis/recovery. Never
                # remove or rewrite canonical Demucs audio while repairing it.
                complete.rename(cache_root / f".corrupt-{key[:12]}-{uuid.uuid4().hex}")
        frames = canonical["timeline"]["frameCount"]
        if shutil.disk_usage(cache_root).free < frames * 2 * 4 + 64 * 1024 * 1024:
            raise ValueError("Insufficient disk space for Melody cache")
        started = time.monotonic()
        with tempfile.TemporaryDirectory(prefix=f".partial-{key[:12]}-", dir=cache_root) as temporary:
            folder = Path(temporary)
            from app.services.melody_processing import render_melody
            peak = render_melody(canonical_folder / "other.wav", folder / "melody.wav", frames, control)
            # Other is REPLACED, never added on top of canonical Other.
            peaks = canonical.get("stemPeaks", {})
            if not all(name in peaks for name in ("vocals", "drums", "bass")):
                import soundfile as sf
                import numpy as np
                peaks = {}
                for name in ("vocals", "drums", "bass"):
                    peaks[name] = max((float(np.max(np.abs(block))) for block in
                                      sf.blocks(canonical_folder / f"{name}.wav", blocksize=44100,
                                                dtype="float32", always_2d=True)), default=0)
            gain = min(canonical.get("recommendedSharedMusicGain", 1),
                       .95 / max(peak + sum(peaks[name] for name in ("vocals", "drums", "bass")),
                                 canonical.get("originalPeak", 0), 1e-12))
            atomic_json(folder / "manifest.json", {
                "schemaVersion": 1, "status": "ready", "cacheKey": key, "identity": identity,
                "timeline": canonical["timeline"], "recommendedSharedMusicGain": gain,
                "melodyPeak": peak, "generatedSeconds": time.monotonic() - started,
                "files": {"melody.wav": {"bytes": (folder / "melody.wav").stat().st_size,
                                          "sha256": sha256_file(folder / "melody.wav")}}})
            control.check()
            current = validate_manifest(canonical_folder)
            if current != canonical:
                raise ValueError("Canonical cache changed during Melody generation")
            validate_melody(folder, canonical, staging=True)
            folder.rename(complete)
            validate_melody(complete, canonical)
            return {"status": "ready", "cacheKey": key, "cacheHit": False}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("canonical", "cache-root", "result", "progress", "control", "watchdog-ready"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument("--parent-pid", type=int, required=True)
    parser.add_argument("--attempt-nonce", required=True)
    args = parser.parse_args()
    if args.parent_pid <= 1:
        parser.error("parent-pid must identify the active coordinator")
    os.environ.update(OMP_NUM_THREADS="1", OPENBLAS_NUM_THREADS="1", MKL_NUM_THREADS="1", NUMBA_NUM_THREADS="1")
    try:
        os.nice(10)
    except (OSError, AttributeError):
        pass
    def interrupted(_signal, _frame):
        raise InterruptedError("Melody worker interrupted")
    signal.signal(signal.SIGTERM, interrupted)
    try:
        from app.workers.stem_control import WorkerControl
        from app.workers.stem_watchdog import WorkerWatchdog
        with WorkerWatchdog(args.control, args.watchdog_ready, args.attempt_nonce):
            control = WorkerControl(args.control, args.progress, args.parent_pid)
            result = separate(args.canonical, args.cache_root, control)
            atomic_json(args.result, result)
        return 0
    except Exception as exc:
        atomic_json(args.result, {"status": "failed", "error": str(exc)[:1000]})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
