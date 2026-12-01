"""Bounded-memory C transient suppression. Only imported in a background worker."""
from __future__ import annotations

from pathlib import Path

from .melody_artifacts import PARAMETERS


def suppress_transients(audio):
    import librosa
    import numpy as np
    values = np.asarray(audio)
    if values.ndim != 2 or values.shape[1] != 2 or not len(values) or not np.isfinite(values).all():
        raise ValueError("Expected nonempty finite stereo audio")
    values = values.astype(np.float32, copy=False)
    spectrum = librosa.stft(values.T, n_fft=2048, hop_length=512, center=True, pad_mode="constant")
    # Never average stereo waveforms: anti-phase instruments must survive.
    magnitude = np.sqrt(np.mean(np.abs(spectrum) ** 2, axis=0))
    harmonic, _ = librosa.decompose.hpss(magnitude, kernel_size=31, power=2, margin=1, mask=True)
    if not np.isfinite(harmonic).all() or np.any(harmonic < 0) or np.any(harmonic > 1):
        raise ValueError("Invalid shared harmonic mask")
    result = librosa.istft(spectrum * (.25 + .75 * harmonic)[None, ...], n_fft=2048,
                           hop_length=512, center=True, length=len(values)).T
    if result.shape != values.shape or not np.isfinite(result).all():
        raise ValueError("Invalid Melody reconstruction")
    return result.astype(np.float32, copy=False)


def render_melody(source: Path, output: Path, frames: int, control) -> float:
    """Global-hop-aligned blocks, with 2 s context on both sides.

    Retain only each block's center. Context greatly exceeds the 15-hop
    temporal median radius and STFT overlap, avoiding an artificial fade/shift
    at internal seams. Endpoints use the same zero padding as the trial.
    No loudness normalization, audio clipping, resampling or source writes.
    """
    import numpy as np
    import soundfile as sf
    chunk, context = PARAMETERS["chunkFrames"], PARAMETERS["contextFrames"]
    peak = 0.0
    with sf.SoundFile(source) as reader:
        if (reader.samplerate != 44100 or reader.channels != 2 or reader.subtype != "FLOAT"
                or reader.frames != frames or not 0 < frames <= 44100 * 600):
            raise ValueError("Invalid Other sample contract")
        with sf.SoundFile(output, "w", samplerate=44100, channels=2, subtype="FLOAT") as writer:
            for start in range(0, frames, chunk):
                control.check("processing")
                end = min(frames, start + chunk)
                left, right = max(0, start - context), min(frames, end + context)
                reader.seek(left)
                audio = reader.read(right - left, dtype="float32", always_2d=True)
                if len(audio) != right - left:
                    raise ValueError("Other truncated during rendering")
                processed = suppress_transients(audio)[start - left:end - left]
                peak = max(peak, float(np.max(np.abs(processed))))
                writer.write(processed)
    info = sf.info(output)
    if info.frames != frames or info.samplerate != 44100 or info.channels != 2 or info.subtype != "FLOAT":
        raise ValueError("Melody output not sample-aligned")
    return peak
