"""Optional Other-derived listening artifact; canonical Demucs cache stays immutable."""
from __future__ import annotations

import json
import math
from pathlib import Path

from .stem_artifacts import KEY_RE, identity_key, sha256_file

ALGORITHM = "other-hpss-c-v1"
PARAMETERS = {"fftSize": 2048, "hopLength": 512, "kernelSize": 31,
              "power": 2, "margin": 1, "residualFloor": .25,
              "chunkFrames": 441344, "contextFrames": 88576,
              "stereoMask": "rms-shared", "center": True, "padMode": "constant"}


def validate_melody(folder: Path, canonical: dict, *, verify_body: bool = True,
                    staging: bool = False) -> dict:
    if folder.is_symlink() or (folder / "manifest.json").is_symlink():
        raise ValueError("Melody cache cannot be a symlink")
    data = json.loads((folder / "manifest.json").read_text())
    if not isinstance(data, dict):
        raise ValueError("Invalid Melody completion marker")
    identity = data.get("identity", {})
    if (data.get("schemaVersion") != 1 or data.get("status") != "ready"
            or not isinstance(identity, dict) or data.get("cacheKey") != identity_key(identity)
            or (not staging and folder.name != data["cacheKey"]) or not KEY_RE.fullmatch(data["cacheKey"])
            or identity.get("algorithm") != ALGORITHM or identity.get("parameters") != PARAMETERS
            or identity.get("canonicalCacheKey") != canonical["cacheKey"]
            or identity.get("otherSha256") != canonical["files"]["other.wav"]["sha256"]
            or data.get("timeline") != canonical["timeline"]):
        raise ValueError("Melody completion/source identity mismatch")
    gain = data.get("recommendedSharedMusicGain")
    if (not isinstance(gain, (int, float)) or isinstance(gain, bool)
            or not math.isfinite(gain) or not 0 < gain <= min(1, canonical.get("recommendedSharedMusicGain", 1))):
        raise ValueError("Invalid Melody shared gain")
    files = data.get("files", {})
    if not isinstance(files, dict):
        raise ValueError("Invalid Melody file metadata")
    path = folder / "melody.wav"
    details = files.get("melody.wav", {})
    if not isinstance(details, dict):
        raise ValueError("Invalid Melody file metadata")
    if (set(files) != {"melody.wav"} or path.is_symlink() or not path.is_file()
            or path.stat().st_size != details.get("bytes")
            or not KEY_RE.fullmatch(details.get("sha256") or "")):
        raise ValueError("Missing/truncated Melody body")
    if verify_body:
        import soundfile as sf
        if sha256_file(path) != details["sha256"]:
            raise ValueError("Melody body hash mismatch")
        info = sf.info(path)
        if (info.samplerate != 44100 or info.channels != 2 or info.subtype != "FLOAT"
                or info.frames != canonical["timeline"]["frameCount"]):
            raise ValueError("Melody sample alignment mismatch")
    return data
