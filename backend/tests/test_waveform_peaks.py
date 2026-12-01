from __future__ import annotations

import json
import math
import wave
from array import array
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier

from app.services.waveform_peaks import build_waveform_peaks


def _write_test_wav(path: Path) -> None:
    sample_rate = 8000
    samples = array(
        "h",
        (
            int(
                math.sin(index / sample_rate * math.tau * 220)
                * (3000 if index < sample_rate // 2 else 16000)
            )
            for index in range(sample_rate)
        ),
    )
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        wav.writeframes(samples.tobytes())


def test_builds_normalized_peaks_and_reuses_a_valid_cache(tmp_path: Path):
    wav_path = tmp_path / "lesson.wav"
    _write_test_wav(wav_path)

    first = build_waveform_peaks(str(wav_path), peak_count=64)
    assert first["version"] == 1
    assert first["peakCount"] == 64
    assert first["sampleRate"] == 8000
    assert first["duration"] == 1.0
    assert len(first["peaks"]) == 64
    assert 0 <= min(first["peaks"]) <= max(first["peaks"]) <= 1
    assert max(first["peaks"][32:]) > max(first["peaks"][:32])

    cache = Path(f"{wav_path}.waveform-v1-64.json")
    cached = json.loads(cache.read_text(encoding="utf-8"))
    cached["peaks"][0] = 0.12345
    cache.write_text(json.dumps(cached), encoding="utf-8")

    second = build_waveform_peaks(str(wav_path), peak_count=64)
    assert second["peaks"][0] == 0.12345


def test_rejects_non_pcm16_audio(tmp_path: Path):
    wav_path = tmp_path / "eight-bit.wav"
    with wave.open(str(wav_path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(1)
        wav.setframerate(8000)
        wav.writeframes(bytes([128] * 100))

    try:
        build_waveform_peaks(str(wav_path), peak_count=64)
    except ValueError as error:
        assert "16-bit PCM" in str(error)
    else:
        raise AssertionError("expected non-PCM16 input to be rejected")


def test_concurrent_first_requests_share_one_valid_cache(tmp_path: Path):
    wav_path = tmp_path / "lesson.wav"
    _write_test_wav(wav_path)
    workers = 8
    start = Barrier(workers)

    def build() -> dict[str, object]:
        start.wait()
        return build_waveform_peaks(str(wav_path), peak_count=256)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = list(pool.map(lambda _: build(), range(workers)))

    assert all(result["peaks"] == results[0]["peaks"] for result in results)
    cache = Path(f"{wav_path}.waveform-v1-256.json")
    cached = json.loads(cache.read_text(encoding="utf-8"))
    assert len(cached["peaks"]) == 256
    assert list(tmp_path.glob("*.tmp")) == []
