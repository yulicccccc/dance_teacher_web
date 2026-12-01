"""Build and cache a compact overview waveform from the canonical mono WAV.

The beat-analysis pipeline already keeps a 16 kHz, 16-bit PCM WAV for every
lesson.  Reusing that file avoids downloading/decoding the original video in
the browser (especially important for large MOV files and mobile Safari).
"""
from __future__ import annotations

import json
import math
import os
import sys
import tempfile
import wave
from array import array
from typing import Any


WAVEFORM_VERSION = 1
DEFAULT_PEAK_COUNT = 512


def _cache_path(wav_path: str, peak_count: int) -> str:
    return f"{wav_path}.waveform-v{WAVEFORM_VERSION}-{peak_count}.json"


def _source_identity(wav_path: str) -> dict[str, int]:
    stat = os.stat(wav_path)
    return {"size": stat.st_size, "mtimeNs": stat.st_mtime_ns}


def _read_cache(
    cache_path: str,
    source: dict[str, int],
    peak_count: int,
) -> dict[str, Any] | None:
    try:
        with open(cache_path, "r", encoding="utf-8") as handle:
            cached = json.load(handle)
    except (OSError, ValueError, TypeError):
        return None
    if not isinstance(cached, dict):
        return None
    if (
        cached.get("version") != WAVEFORM_VERSION
        or cached.get("source") != source
        or cached.get("peakCount") != peak_count
        or not isinstance(cached.get("peaks"), list)
    ):
        return None
    return cached


def _write_cache(cache_path: str, payload: dict[str, Any]) -> None:
    cache_dir = os.path.dirname(cache_path) or "."
    temporary: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=cache_dir,
            prefix=f".{os.path.basename(cache_path)}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            temporary = handle.name
            json.dump(payload, handle, ensure_ascii=False, separators=(",", ":"))
        os.replace(temporary, cache_path)
    finally:
        if temporary is not None:
            try:
                os.remove(temporary)
            except FileNotFoundError:
                pass


def build_waveform_peaks(
    wav_path: str,
    peak_count: int = DEFAULT_PEAK_COUNT,
) -> dict[str, Any]:
    """Return normalized overview peaks and cache them beside ``wav_path``.

    The extractor guarantees 16-bit PCM.  Supporting multiple channels costs
    almost nothing here and makes old cached lessons safe to read as well.  A
    square-root display curve keeps quiet musical detail visible without
    changing any audio used by playback or beat detection.
    """
    if peak_count < 1:
        raise ValueError("peak_count must be positive")
    if not os.path.isfile(wav_path):
        raise FileNotFoundError(wav_path)

    source = _source_identity(wav_path)
    cache_path = _cache_path(wav_path, peak_count)
    cached = _read_cache(cache_path, source, peak_count)
    if cached is not None:
        return cached

    with wave.open(wav_path, "rb") as wav:
        sample_width = wav.getsampwidth()
        channels = wav.getnchannels()
        sample_rate = wav.getframerate()
        frame_count = wav.getnframes()
        if sample_width != 2:
            raise ValueError("waveform preview requires 16-bit PCM audio")
        if channels < 1 or sample_rate < 1:
            raise ValueError("invalid WAV metadata")

        raw_peaks: list[int] = []
        for index in range(peak_count):
            start = math.floor(index * frame_count / peak_count)
            end = math.floor((index + 1) * frame_count / peak_count)
            wav.setpos(start)
            samples = array("h")
            samples.frombytes(wav.readframes(max(0, end - start)))
            if sys.byteorder != "little":
                samples.byteswap()
            raw_peaks.append(max((abs(sample) for sample in samples), default=0))

    global_peak = max(raw_peaks, default=0)
    peaks = [
        round(math.sqrt(peak / global_peak), 5) if global_peak else 0.0
        for peak in raw_peaks
    ]
    payload: dict[str, Any] = {
        "version": WAVEFORM_VERSION,
        "peakCount": peak_count,
        "sampleRate": sample_rate,
        "duration": frame_count / sample_rate if sample_rate else 0.0,
        "peaks": peaks,
        "source": source,
    }
    _write_cache(cache_path, payload)
    return payload
