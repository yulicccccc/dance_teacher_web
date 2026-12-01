"""Compact, sample-aligned waveform pyramids for canonical separated stems.

Generation runs once in the background job, not during playback. Every stem
uses the same sample-frame bins; amplitudes are never normalized per track.
The caller owns cache identity/invalidation and creates the output directory.
"""
from __future__ import annotations

import json
import math
import os
import tempfile
from pathlib import Path
from typing import Any


STEM_WAVEFORM_VERSION = 1
CANONICAL_SAMPLE_RATE = 44_100
CANONICAL_CHANNELS = 2
MAX_DURATION_SECONDS = 600
DEFAULT_FRAMES_PER_BIN = 512
DEFAULT_COARSE_BIN_COUNT = 256
READ_BLOCK_FRAMES = 65_536


def _write_atomic(path: Path, payload: dict[str, Any]) -> None:
    temporary: str | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent,
            prefix=f".{path.name}.", suffix=".tmp", delete=False,
        ) as handle:
            temporary = handle.name
            json.dump(payload, handle, separators=(",", ":"), allow_nan=False)
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            try:
                os.remove(temporary)
            except FileNotFoundError:
                pass


def build_stem_waveform(
    wav_path: str | os.PathLike[str],
    *,
    output_path: str | os.PathLike[str] | None = None,
    frames_per_bin: int = DEFAULT_FRAMES_PER_BIN,
    coarse_bin_count: int = DEFAULT_COARSE_BIN_COUNT,
) -> dict[str, Any]:
    """Build a versioned min/max pyramid from a 44.1 kHz FLOAT stereo WAV.

    ``levels[n]`` contains parallel ``min`` and ``max`` arrays covering bins
    of ``framesPerBin`` sample frames. The last bin may be shorter. Doubling
    continues until the coarsest level has at most ``coarse_bin_count`` bins.
    Source samples are read in bounded blocks; only compact peaks accumulate.

    A linear amplitude of 1 stays 1, including across different stems. Values
    outside [-1, 1] are retained rather than clipped. Six decimal places keep
    the JSON compact without a per-stem gain/display normalization. Duration
    is derived from the exact frame count, not rounded or padded bins.
    """
    import numpy as np
    import soundfile as sf

    if type(frames_per_bin) is not int or frames_per_bin not in (256, 512):
        raise ValueError("frames_per_bin must be 256 or 512")
    if type(coarse_bin_count) is not int or not 1 <= coarse_bin_count <= 512:
        raise ValueError("coarse_bin_count must be between 1 and 512")
    if output_path is not None and Path(output_path).resolve() == Path(wav_path).resolve():
        raise ValueError("waveform output must not overwrite its source WAV")

    minimum_parts: list[Any] = []
    maximum_parts: list[Any] = []
    with sf.SoundFile(wav_path, mode="r") as wav:
        frame_count = len(wav)
        if wav.samplerate != CANONICAL_SAMPLE_RATE:
            raise ValueError("stem waveform requires 44100 Hz canonical audio")
        if wav.channels != CANONICAL_CHANNELS:
            raise ValueError("stem waveform requires stereo canonical audio")
        if wav.format not in ("WAV", "WAVEX", "RF64") or wav.subtype != "FLOAT":
            raise ValueError("stem waveform requires a float32 WAV")
        if frame_count < 1:
            raise ValueError("stem waveform requires non-empty audio")
        if frame_count > CANONICAL_SAMPLE_RATE * MAX_DURATION_SECONDS:
            raise ValueError("stem waveform supports at most 10 minutes")

        consumed_frames = 0
        while consumed_frames < frame_count:
            block = wav.read(READ_BLOCK_FRAMES, dtype="float32", always_2d=True)
            if block.ndim != 2 or block.shape[1] != CANONICAL_CHANNELS:
                raise ValueError("invalid stereo sample shape")
            if not len(block) or not np.isfinite(block).all():
                raise ValueError("stem samples must be finite and complete")
            consumed_frames += len(block)
            complete_frames = len(block) // frames_per_bin * frames_per_bin
            if complete_frames:
                bins = block[:complete_frames].reshape(
                    -1, frames_per_bin, CANONICAL_CHANNELS,
                )
                minimum_parts.append(bins.min(axis=(1, 2)))
                maximum_parts.append(bins.max(axis=(1, 2)))
            if complete_frames < len(block):
                # Reads are bin-aligned, so only the final block has a tail.
                tail = block[complete_frames:]
                minimum_parts.append(np.asarray([tail.min()], dtype=np.float32))
                maximum_parts.append(np.asarray([tail.max()], dtype=np.float32))
        if consumed_frames != frame_count:
            raise ValueError("stem sample count differs from WAV metadata")

    minimum = np.concatenate(minimum_parts)
    maximum = np.concatenate(maximum_parts)
    expected_bins = math.ceil(frame_count / frames_per_bin)
    if len(minimum) != expected_bins:
        raise ValueError("stem samples are not aligned to waveform bins")

    levels: list[dict[str, Any]] = []
    bin_width = frames_per_bin
    while True:
        levels.append({
            "framesPerBin": bin_width,
            "min": np.round(minimum.astype(np.float64), 6).tolist(),
            "max": np.round(maximum.astype(np.float64), 6).tolist(),
        })
        if len(minimum) <= coarse_bin_count:
            break
        # Pair adjacent bins without padding a partial final bin with silence.
        paired_count = len(minimum) // 2 * 2
        next_minimum = minimum[:paired_count].reshape(-1, 2).min(axis=1)
        next_maximum = maximum[:paired_count].reshape(-1, 2).max(axis=1)
        if paired_count < len(minimum):
            next_minimum = np.append(next_minimum, minimum[-1])
            next_maximum = np.append(next_maximum, maximum[-1])
        minimum, maximum = next_minimum, next_maximum
        bin_width *= 2

    payload: dict[str, Any] = {
        "version": STEM_WAVEFORM_VERSION,
        "sampleRate": CANONICAL_SAMPLE_RATE,
        "frameCount": frame_count,
        "duration": frame_count / CANONICAL_SAMPLE_RATE,
        "channels": CANONICAL_CHANNELS,
        "amplitudeScale": 1,
        "levels": levels,
    }
    if output_path is not None:
        _write_atomic(Path(output_path), payload)
    return payload
