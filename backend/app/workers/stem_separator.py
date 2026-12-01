"""Offline, one-shot Demucs worker invoked with an isolated Python runtime.

No downloads, paid API, external media upload, beat-grid changes or player
adapter. The API process communicates using a small result JSON file.
"""
from __future__ import annotations

import argparse
import importlib.metadata
import os
from pathlib import Path
import random
import shutil
import signal
import subprocess
import tempfile
import time

from app.services.stem_artifacts import (
    MODEL_HASHES, MODEL_REVISION, SCHEMA_VERSION, STEMS, atomic_json,
    identity_key, sha256_file, validate_manifest,
)

SEPARATOR_VERSION = "htdemucs-cpu-v1"


def pinned_model_files(model_home: Path) -> dict[str, Path]:
    """Resolve a pinned *local* HF snapshot; never contact the model host."""
    snapshot = (model_home / "hub/models--adefossez--HTDemucs/snapshots" / MODEL_REVISION)
    files = {name: snapshot / name for name in MODEL_HASHES}
    for name, path in files.items():
        if not path.is_file() or sha256_file(path) != MODEL_HASHES[name]:
            raise ValueError(f"Pinned offline model missing/hash mismatch: {name}")
    return files


def separate(source: Path, cache_root: Path, model_home: Path, threads: int,
             progress_path: Path, control) -> dict:
    import numpy as np
    import soundfile as sf
    from app.services.stem_timeline import TIMELINE_VERSION, extract_canonical_audio
    from app.services.stem_waveform import build_stem_waveform

    started = time.monotonic()
    source = source.resolve(strict=True)
    control.check("extracting_source")
    files = pinned_model_files(model_home)
    versions = {name: importlib.metadata.version(name) for name in ("demucs", "torch", "numpy", "soundfile")}
    if versions["demucs"] != "4.1.0" or versions["torch"] != "2.2.2":
        raise ValueError("Unvalidated Demucs/Torch runtime version")
    ffmpeg_version = subprocess.check_output(["ffmpeg", "-version"], text=True, timeout=10).splitlines()[0]
    identity = {"sourceSha256": sha256_file(source), "modelRevision": MODEL_REVISION,
                "modelHashes": MODEL_HASHES, "separatorVersion": SEPARATOR_VERSION,
                "timelineVersion": TIMELINE_VERSION, "waveformVersion": 1,
                "canonicalFormat": "stereo/44100/float32/unclipped",
                "parameters": {"threads": threads, "shifts": 0, "segment": 7, "overlap": .25, "seed": 0},
                "runtime": versions, "ffmpegVersion": ffmpeg_version}
    identity["implementationHashes"] = {
        "worker": sha256_file(Path(__file__)),
        "timeline": sha256_file(Path(__file__).parents[1] / "services/stem_timeline.py"),
        "waveform": sha256_file(Path(__file__).parents[1] / "services/stem_waveform.py"),
        "control": sha256_file(Path(__file__).with_name("stem_control.py")),
        "watchdog": sha256_file(Path(__file__).with_name("stem_watchdog.py")),
    }
    key = identity_key(identity)
    cache_root.mkdir(parents=True, exist_ok=True)
    complete = cache_root / key
    # This lock belongs to the worker process, so a parent restart cannot
    # accidentally start a second writer while the first child is finishing.
    with (cache_root / ".worker.lock").open("a") as lock:
        control.acquire(lock)
        if complete.exists():
            manifest = validate_manifest(complete, identity)
            return {"status": "ready", "cacheKey": key, "cacheHit": True,
                    "inferenceSkipped": True, "duration": manifest["timeline"]["duration"]}
        with tempfile.TemporaryDirectory(prefix=f".partial-{key[:12]}-", dir=cache_root) as temporary:
            folder = Path(temporary)
            control.check("extracting_source")
            timeline = extract_canonical_audio(source, folder / "original.wav")
            if timeline["sourceSha256"] != identity["sourceSha256"]:
                raise ValueError("Teacher source changed before canonical extraction")
            # Original plus four FLOAT stereo stems need ~1.06 GB at 10 min.
            # Keep room for atomic staging; do not fill the user's disk.
            required_bytes = timeline["frameCount"] * 2 * 4 * 5 + 256 * 1024 * 1024
            if shutil.disk_usage(cache_root).free < required_bytes:
                raise ValueError("Insufficient disk space for aligned Stem cache")
            original, rate = sf.read(folder / "original.wav", dtype="float32", always_2d=True)
            if rate != 44100 or original.shape != (timeline["frameCount"], 2) or not np.isfinite(original).all():
                raise ValueError("Invalid teacher-relative canonical audio")
            import torch
            from demucs.apply import BagOfModels, apply_model
            from demucs.hf import load_safetensors_model
            random.seed(0)
            np.random.seed(0)
            torch.manual_seed(0)
            torch.set_num_threads(threads)
            torch.set_num_interop_threads(1)
            model = BagOfModels([load_safetensors_model(str(files["955717e8.safetensors"]))])
            model.eval()
            if set(model.sources) != set(STEMS) or model.samplerate != rate or model.audio_channels != 2:
                raise ValueError("Pinned model does not match canonical contract")
            control.check("separating")
            waveform = torch.from_numpy(original.T.copy())
            reference = waveform.mean(0)
            mean, std = reference.mean(), reference.std() + 1e-8
            with torch.inference_mode():
                result = apply_model(model, ((waveform - mean) / std)[None], device="cpu", shifts=0,
                                     split=True, segment=7, overlap=.25, num_workers=0, progress=False,
                                     callback=control.model_callback)
                result = result * std + mean
            if result.shape != (1, 4, 2, len(original)) or not torch.isfinite(result).all():
                raise ValueError("Demucs output is not sample-aligned/finite")
            control.check("waveforming")
            peaks = {}
            for name, audio in zip(model.sources, result[0]):
                control.check()
                values = audio.numpy().T
                peaks[name] = float(np.max(np.abs(values)))
                sf.write(folder / f"{name}.wav", values, rate, subtype="FLOAT")
                build_stem_waveform(folder / f"{name}.wav", output_path=folder / f"{name}.peaks.json")
            original_peak = float(np.max(np.abs(original)))
            # A single conservative music-bus gain, not per-stem rescaling.
            # Future volume/mix UI can use this bound for any enabled/Focus mask.
            recommended_gain = min(1.0, .95 / max(sum(peaks.values()), original_peak, 1e-12))
            names = ["original.wav", *[f"{name}.wav" for name in STEMS],
                     *[f"{name}.peaks.json" for name in STEMS]]
            manifest = {"schemaVersion": SCHEMA_VERSION, "status": "ready", "cacheKey": key,
                        "identity": identity, "timeline": timeline, "stems": list(STEMS),
                        "originalPeak": original_peak, "stemPeaks": peaks,
                        "recommendedSharedMusicGain": recommended_gain,
                        "playbackRepresentations": [], "waveformVersion": 1,
                        "generatedSeconds": time.monotonic() - started,
                        "files": {name: {"sha256": sha256_file(folder / name),
                                         "bytes": (folder / name).stat().st_size} for name in names}}
            atomic_json(folder / "manifest.json", manifest)
            if sha256_file(source) != identity["sourceSha256"]:
                raise ValueError("Teacher source changed during separation")
            # Commit only complete bundles; TemporaryDirectory then only cleans
            # its own now-absent staging directory, never user input or cache.
            folder.rename(complete)
            validate_manifest(complete, identity)
            return {"status": "ready", "cacheKey": key, "cacheHit": False,
                    "inferenceSkipped": False, "duration": timeline["duration"]}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--cache-root", type=Path, required=True)
    parser.add_argument("--model-home", type=Path, required=True)
    parser.add_argument("--result", type=Path, required=True)
    parser.add_argument("--progress", type=Path, required=True)
    parser.add_argument("--threads", type=int, choices=(1, 2), default=1)
    parser.add_argument("--control", type=Path, required=True)
    parser.add_argument("--parent-pid", type=int, required=True)
    parser.add_argument("--watchdog-ready", type=Path, required=True)
    parser.add_argument("--attempt-nonce", required=True)
    args = parser.parse_args()
    if args.parent_pid <= 1:
        parser.error("parent-pid must identify the active coordinator")
    os.environ.update(HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1", HF_HUB_DISABLE_XET="1",
                      OMP_NUM_THREADS=str(args.threads), MKL_NUM_THREADS=str(args.threads))
    try:
        os.nice(10)
    except (OSError, AttributeError):
        pass
    def interrupted(_signal, _frame):
        raise InterruptedError("Stem worker interrupted; original lesson unchanged")
    signal.signal(signal.SIGTERM, interrupted)
    try:
        from app.workers.stem_control import WorkerControl
        from app.workers.stem_watchdog import WorkerWatchdog
        with WorkerWatchdog(args.control, args.watchdog_ready, args.attempt_nonce):
            control = WorkerControl(args.control, args.progress, args.parent_pid)
            result = separate(args.source, args.cache_root, args.model_home, args.threads, args.progress, control)
            atomic_json(args.result, result)
        return 0
    except Exception as exc:
        atomic_json(args.result, {"status": "failed", "error": str(exc)[:1000]})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
