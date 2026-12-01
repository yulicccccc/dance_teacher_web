from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from app.services.stem_waveform import (
    CANONICAL_SAMPLE_RATE,
    READ_BLOCK_FRAMES,
    build_stem_waveform,
)


def _write(path: Path, samples: np.ndarray, rate: int = CANONICAL_SAMPLE_RATE,
           subtype: str = "FLOAT") -> Path:
    sf.write(path, samples, rate, subtype=subtype)
    return path


def test_exact_metadata_stereo_envelope_and_partial_bin(tmp_path: Path):
    samples = np.zeros((1025, 2), dtype=np.float32)
    samples[:512] = (0.05, 0.25)
    samples[512:1024] = (-0.75, -0.2)
    samples[1024] = (0.125, 0.5)
    result = build_stem_waveform(_write(tmp_path / "drums.wav", samples))

    assert result["version"] == 1
    assert result["sampleRate"] == CANONICAL_SAMPLE_RATE
    assert result["frameCount"] == 1025
    assert result["duration"] == 1025 / CANONICAL_SAMPLE_RATE
    assert result["channels"] == 2
    assert result["amplitudeScale"] == 1
    assert result["levels"] == [{
        "framesPerBin": 512,
        "min": [0.05, -0.75, 0.125],
        "max": [0.25, -0.2, 0.5],
    }]


def test_does_not_clip_or_independently_normalize_stems(tmp_path: Path):
    quiet = np.tile([0.015625, -0.0078125], (512, 1)).astype(np.float32)
    loud = quiet * 128
    quiet_peaks = build_stem_waveform(_write(tmp_path / "quiet.wav", quiet))
    loud_peaks = build_stem_waveform(_write(tmp_path / "loud.wav", loud))
    assert quiet_peaks["levels"][0]["max"] == [0.015625]
    assert quiet_peaks["levels"][0]["min"] == [-0.007812]
    assert loud_peaks["levels"][0]["max"] == [2.0]
    assert loud_peaks["levels"][0]["min"] == [-1.0]


def test_silence_and_coarse_partial_bin_are_not_artificially_normalized(tmp_path: Path):
    samples = np.ones((256 * 4 + 1, 2), dtype=np.float32) * 0.5
    payload = build_stem_waveform(
        _write(tmp_path / "half.wav", samples),
        frames_per_bin=256, coarse_bin_count=1,
    )
    assert [level["framesPerBin"] for level in payload["levels"]] == [256, 512, 1024, 2048]
    assert [len(level["min"]) for level in payload["levels"]] == [5, 3, 2, 1]
    assert all(all(value == 0.5 for value in level["min"]) for level in payload["levels"])
    silent = build_stem_waveform(
        _write(tmp_path / "silent.wav", np.zeros((600, 2), dtype=np.float32)),
    )
    assert silent["levels"][0]["min"] == [0.0, 0.0]
    assert silent["levels"][0]["max"] == [0.0, 0.0]


def test_peak_pyramid_matches_actual_samples_across_read_blocks(tmp_path: Path):
    samples = np.random.default_rng(123).uniform(
        -0.8, 0.8, size=(READ_BLOCK_FRAMES * 2 + 37, 2),
    ).astype(np.float32)
    payload = build_stem_waveform(
        _write(tmp_path / "bass.wav", samples), coarse_bin_count=32,
    )
    for level in payload["levels"]:
        width = level["framesPerBin"]
        assert len(level["min"]) == math.ceil(len(samples) / width)
        for index, (minimum, maximum) in enumerate(zip(level["min"], level["max"])):
            expected = samples[index * width:(index + 1) * width]
            assert minimum == pytest.approx(float(expected.min()), abs=0.000001)
            assert maximum == pytest.approx(float(expected.max()), abs=0.000001)


@pytest.mark.parametrize("nonfinite", [float("nan"), float("inf"), -float("inf")])
def test_rejects_nonfinite_samples_without_overwriting_existing_output(tmp_path: Path, nonfinite: float):
    samples = np.zeros((READ_BLOCK_FRAMES + 2, 2), dtype=np.float32)
    samples[-1, 1] = nonfinite
    wav_path = _write(tmp_path / "invalid.wav", samples)
    output = tmp_path / "peaks.json"
    output.write_text("existing", encoding="utf-8")
    with pytest.raises(ValueError, match="finite"):
        build_stem_waveform(wav_path, output_path=output)
    assert output.read_text(encoding="utf-8") == "existing"


@pytest.mark.parametrize("rate, channels, subtype, message", [
    (48_000, 2, "FLOAT", "44100"),
    (44_100, 1, "FLOAT", "stereo"),
    (44_100, 4, "FLOAT", "stereo"),
    (44_100, 2, "PCM_16", "float32"),
    (44_100, 2, "DOUBLE", "float32"),
])
def test_rejects_noncanonical_metadata(tmp_path: Path, rate: int, channels: int,
                                       subtype: str, message: str):
    source = _write(tmp_path / "wrong.wav", np.zeros((1024, channels)), rate, subtype)
    with pytest.raises(ValueError, match=message):
        build_stem_waveform(source)


def test_rejects_empty_wav(tmp_path: Path):
    source = _write(tmp_path / "empty.wav", np.zeros((0, 2), dtype=np.float32))
    with pytest.raises(ValueError, match="non-empty"):
        build_stem_waveform(source)


@pytest.mark.parametrize("frames_per_bin, coarse_bin_count", [
    (128, 256), (1024, 256), (True, 256), (512, 0), (512, 513), (512, True),
])
def test_rejects_unbounded_resolution_settings(tmp_path: Path, frames_per_bin: int, coarse_bin_count: int):
    with pytest.raises(ValueError):
        build_stem_waveform(tmp_path / "not-opened.wav", frames_per_bin=frames_per_bin,
                            coarse_bin_count=coarse_bin_count)


def test_writes_atomic_versioned_json_without_temporary_leaks(tmp_path: Path):
    source = _write(tmp_path / "other.wav", np.zeros((512, 2), dtype=np.float32))
    output = tmp_path / "peaks.json"
    output.write_text("old", encoding="utf-8")
    result = build_stem_waveform(source, output_path=output)
    assert json.loads(output.read_text(encoding="utf-8")) == result
    assert list(tmp_path.glob("*.tmp")) == []


def test_failed_atomic_replace_preserves_output_and_removes_temporary(tmp_path: Path, monkeypatch):
    import app.services.stem_waveform as waveform

    source = _write(tmp_path / "other.wav", np.zeros((512, 2), dtype=np.float32))
    output = tmp_path / "peaks.json"
    output.write_text("previous-valid-output", encoding="utf-8")

    def replace_fails(*args):
        raise OSError("simulated write failure")

    monkeypatch.setattr(waveform.os, "replace", replace_fails)
    with pytest.raises(OSError, match="simulated write failure"):
        build_stem_waveform(source, output_path=output)
    assert output.read_text(encoding="utf-8") == "previous-valid-output"
    assert list(tmp_path.glob("*.tmp")) == []


def test_cannot_replace_original_wav_with_waveform_json(tmp_path: Path):
    source = _write(tmp_path / "original.wav", np.zeros((512, 2), dtype=np.float32))
    with pytest.raises(ValueError, match="overwrite its source"):
        build_stem_waveform(source, output_path=source)
    assert sf.info(source).frames == 512
    link = tmp_path / "alias.json"
    link.symlink_to(source)
    with pytest.raises(ValueError, match="overwrite its source"):
        build_stem_waveform(source, output_path=link)
    assert sf.info(source).frames == 512


def test_invalid_decoder_sample_shape_is_rejected(tmp_path: Path, monkeypatch):
    source = _write(tmp_path / "samples.wav", np.zeros((512, 2), dtype=np.float32))
    monkeypatch.setattr(sf.SoundFile, "read", lambda *args, **kwargs: np.zeros(512))
    with pytest.raises(ValueError, match="shape"):
        build_stem_waveform(source)


def test_ten_minute_input_is_streamed_and_level_growth_is_bounded(tmp_path: Path, monkeypatch):
    # Write silence in small blocks too: the test does not allocate ten minutes.
    source = tmp_path / "ten-minutes.wav"
    frame_count = CANONICAL_SAMPLE_RATE * 600
    block = np.zeros((READ_BLOCK_FRAMES, 2), dtype=np.float32)
    with sf.SoundFile(source, "w", samplerate=CANONICAL_SAMPLE_RATE,
                      channels=2, subtype="FLOAT") as wav:
        remaining = frame_count
        while remaining:
            count = min(remaining, len(block))
            wav.write(block[:count])
            remaining -= count

    real_read = sf.SoundFile.read
    requests: list[int] = []

    def read_bounded(self, frames=-1, *args, **kwargs):
        assert 0 < frames <= READ_BLOCK_FRAMES
        requests.append(frames)
        return real_read(self, frames, *args, **kwargs)

    monkeypatch.setattr(sf.SoundFile, "read", read_bounded)
    payload = build_stem_waveform(source)
    base_count = math.ceil(frame_count / 512)
    levels = payload["levels"]
    assert payload["duration"] == 600
    assert len(levels[0]["min"]) == base_count
    assert len(levels[-1]["min"]) <= 256
    assert len(levels) <= 10
    assert sum(len(level["min"]) for level in levels) < 2 * base_count + 10
    assert len(requests) == math.ceil(frame_count / READ_BLOCK_FRAMES)
    assert len(json.dumps(payload, separators=(",", ":"))) < 4_000_000


def test_rejects_over_ten_minutes_before_reading_samples(tmp_path: Path, monkeypatch):
    source = _write(tmp_path / "small.wav", np.zeros((1, 2), dtype=np.float32))
    monkeypatch.setattr(sf.SoundFile, "__len__", lambda _: CANONICAL_SAMPLE_RATE * 600 + 1)

    def never_read(*args, **kwargs):
        raise AssertionError("invalid metadata must be rejected before reading")

    monkeypatch.setattr(sf.SoundFile, "read", never_read)
    with pytest.raises(ValueError, match="10 minutes"):
        build_stem_waveform(source)
