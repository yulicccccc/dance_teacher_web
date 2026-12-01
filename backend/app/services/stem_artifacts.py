"""Content-addressed Stem artifacts; no Torch imports in the API process."""
from __future__ import annotations

import hashlib
import json
import math
import os
from pathlib import Path
import re
import uuid

STEMS = ("vocals", "drums", "bass", "other")
SCHEMA_VERSION = 1
KEY_RE = re.compile(r"^[0-9a-f]{64}$")
MODEL_REVISION = "cbc8a9b1a87023b7fd74e7b3412e6321c0eab003"
MODEL_HASHES = {
    "htdemucs.yaml": "239c445d0b14454d541ad8bd9bb271c9e536d267e8a4625208744cbb2e7bb66c",
    "955717e8.json": "12540373de858920b60002ebfbe17738860dbf2e89df625dc3b7875af2d28491",
    "955717e8.safetensors": "d9fa14133cfcc034a6758923bb3a8ca9f8dfd0b582134643bbf83f72c17576dd",
}


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for block in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def identity_key(identity: dict) -> str:
    return hashlib.sha256(json.dumps(identity, sort_keys=True, allow_nan=False,
                                    separators=(",", ":")).encode()).hexdigest()


def atomic_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with temporary.open("x", encoding="utf-8") as file:
            json.dump(value, file, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def artifact_names() -> set[str]:
    return {"original.wav", "manifest.json", *[f"{name}.wav" for name in STEMS],
            *[f"{name}.peaks.json" for name in STEMS]}


def validate_manifest(folder: Path, expected_identity: dict | None = None,
                      *, verify_bodies: bool = True) -> dict:
    """Completion marker is reusable only with the exact identity and files.

    Full hash verification is a worker/cache-activation operation, not a poll
    operation. The HTTP router only serves whitelisted committed artifacts.
    """
    if folder.is_symlink() or (folder / "manifest.json").is_symlink():
        raise ValueError("Stem cache cannot be a symlink")
    manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    if not isinstance(manifest, dict):
        raise ValueError("Invalid Stem completion marker")
    if (manifest.get("schemaVersion") != SCHEMA_VERSION
            or manifest.get("status") != "ready"
            or not isinstance(manifest.get("identity"), dict)
            or manifest.get("cacheKey") != identity_key(manifest["identity"])
            or folder.name != manifest["cacheKey"]):
        raise ValueError("Invalid Stem completion marker")
    if expected_identity is not None and manifest["identity"] != expected_identity:
        raise ValueError("Stem cache identity mismatch")
    timeline = manifest.get("timeline", {})
    if not isinstance(timeline, dict):
        raise ValueError("Invalid Stem timeline metadata")
    frames = timeline.get("frameCount")
    if (timeline.get("sourceSha256") != manifest["identity"].get("sourceSha256")
            or not isinstance(timeline.get("sourceSha256"), str)
            or not KEY_RE.fullmatch(timeline["sourceSha256"])
            or timeline.get("sampleRate") != 44100 or timeline.get("channels") != 2
            or timeline.get("sampleFormat") != "float32"
            or type(frames) is not int or not 0 < frames <= 44100 * 600
            or not isinstance(timeline.get("duration"), (int, float))
            or not math.isfinite(timeline["duration"])
            or abs(timeline["duration"] - frames / 44100) > 1e-9):
        raise ValueError("Invalid Stem timeline/sample contract")
    files = manifest.get("files", {})
    required = artifact_names() - {"manifest.json"}
    if not isinstance(files, dict) or set(files) != required:
        raise ValueError("Stem cache file set mismatch")
    for name, details in files.items():
        if not isinstance(details, dict):
            raise ValueError("Invalid Stem file metadata")
        file = folder / name
        if (file.is_symlink() or not file.is_file()
                or file.stat().st_size != details.get("bytes")):
            raise ValueError(f"Missing/truncated Stem cache: {name}")
        if verify_bodies and sha256_file(file) != details.get("sha256"):
            raise ValueError(f"Stem body hash mismatch: {name}")
        if verify_bodies and name.endswith(".wav"):
            import soundfile as sf
            info = sf.info(file)
            if (info.samplerate != 44100 or info.channels != 2 or info.frames != frames
                    or info.subtype != "FLOAT"):
                raise ValueError(f"Stem sample contract mismatch: {name}")
        if verify_bodies and name.endswith(".peaks.json"):
            peaks = json.loads(file.read_text())
            if (not isinstance(peaks, dict) or peaks.get("version") != 1 or peaks.get("sampleRate") != 44100
                    or peaks.get("frameCount") != frames or peaks.get("channels") != 2
                    or not isinstance(peaks.get("levels"), list) or not peaks["levels"]):
                raise ValueError(f"Stem waveform contract mismatch: {name}")
            for level in peaks["levels"]:
                if not isinstance(level, dict):
                    raise ValueError(f"Invalid Stem waveform level: {name}")
                width = level.get("framesPerBin")
                if type(width) is not int or width <= 0:
                    raise ValueError(f"Invalid Stem waveform bin width: {name}")
                expected = math.ceil(frames / width)
                if (not isinstance(level.get("min"), list) or not isinstance(level.get("max"), list)
                        or len(level["min"]) != expected or len(level["max"]) != expected):
                    raise ValueError(f"Unaligned Stem waveform bins: {name}")
    return manifest
