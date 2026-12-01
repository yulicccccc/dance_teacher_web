"""Extract stem input on the exact prepared teacher resource's timeline.

This module is deliberately independent from lesson/beat analysis. It never
rewrites the teacher media or the existing detector WAV. FFmpeg's default MOV
edit-list handling stays enabled; ``first_pts=0`` fills a late audio start or
trims decoded negative preroll instead of moving the first sound to zero.

Only a known, zero-origin presentation is accepted for now. An arbitrary
nonzero container start is not proof of HTMLMediaElement's currentTime origin,
so such resources fail closed until a browser timeline mapping is established.
"""
from __future__ import annotations

from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile

import numpy as np
import soundfile as sf


TIMELINE_VERSION = "teacher-presentation-zero-v1"
SAMPLE_RATE = 44100
CHANNELS = 2
MAX_DURATION_SECONDS = 600
MAX_SOURCE_BYTES = 500 * 1024 * 1024
PROBE_TIMEOUT_SECONDS = 30
EXTRACT_TIMEOUT_SECONDS = 180
_PROBE_LIMIT_BYTES = 2 * 1024 * 1024
_ZERO_TOLERANCE = Decimal("0.000001")  # ffprobe prints timestamps to 6 decimals.


class StemTimelineError(ValueError):
    """The prepared resource cannot be safely mapped to a canonical stem WAV."""


def _number(value, label: str) -> Decimal:
    try:
        number = Decimal(str(value))
    except (InvalidOperation, ValueError):
        raise StemTimelineError(f"Missing or invalid {label}") from None
    if not number.is_finite():
        raise StemTimelineError(f"Missing or invalid {label}")
    return number


def _run(command: list[str], timeout: int) -> str:
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as error:
        raise StemTimelineError(f"{command[0]} unavailable or timed out") from error
    if result.returncode:
        # Do not copy arbitrary file metadata/path text from ffmpeg into API errors.
        raise StemTimelineError(f"{command[0]} could not validate or decode the resource")
    if len(result.stdout.encode("utf-8")) > _PROBE_LIMIT_BYTES:
        raise StemTimelineError("Media probe exceeded the metadata limit")
    return result.stdout


def _timeline_from_probe(probe: dict) -> dict:
    """Validate a bounded, unambiguous zero-origin presentation.

    ``format.duration`` is the whole resource length, not just the audio stream
    duration. Audio may start late/end early, or include codec preroll. Multiple
    audio tracks are rejected because the browser's selected original track is
    otherwise ambiguous. Attached cover images are not teacher video tracks.
    """
    if not isinstance(probe, dict) or not isinstance(probe.get("format"), dict):
        raise StemTimelineError("Missing media format metadata")
    streams = probe.get("streams")
    if not isinstance(streams, list) or any(not isinstance(s, dict) for s in streams):
        raise StemTimelineError("Missing media stream metadata")
    videos = [s for s in streams if s.get("codec_type") == "video"
              and not s.get("disposition", {}).get("attached_pic")]
    audios = [s for s in streams if s.get("codec_type") == "audio"]
    if len(videos) != 1 or len(audios) != 1:
        raise StemTimelineError("Exactly one teacher video and one audio track are required")
    video, audio, media = videos[0], audios[0], probe["format"]
    formats = set(str(media.get("format_name", "")).split(","))
    if not formats.intersection({"mov", "mp4", "webm"}):
        raise StemTimelineError("Unverified media container timeline")
    origin = _number(media.get("start_time"), "container start")
    video_start = _number(video.get("start_time"), "video start")
    audio_start = _number(audio.get("start_time"), "audio start")
    if abs(origin) > _ZERO_TOLERANCE or abs(video_start) > _ZERO_TOLERANCE:
        raise StemTimelineError("Nonzero media origin requires a verified browser timeline mapping")
    duration = _number(media.get("duration"), "resource duration")
    if not 0 < duration <= MAX_DURATION_SECONDS:
        raise StemTimelineError("Resource duration must be known and at most 600 seconds")
    if audio_start >= duration or audio_start < -duration:
        raise StemTimelineError("Audio start is outside the resource timeline")
    # Resource end must include the declared video/audio presentation. The 1 ms
    # margin is container timestamp rounding, not an alignment correction.
    for stream, start, label in ((video, video_start, "video"),
                                 (audio, audio_start, "audio")):
        if stream.get("duration") is not None:
            stream_duration = _number(stream["duration"], f"{label} duration")
            if stream_duration <= 0 or start + stream_duration > duration + Decimal("0.001"):
                raise StemTimelineError(f"Inconsistent {label}/resource duration")
    index = audio.get("index")
    if type(index) is not int or index < 0:
        raise StemTimelineError("Invalid audio stream index")
    if audio.get("channels") not in {1, 2}:
        raise StemTimelineError("Only an unambiguous mono or stereo source is supported")
    sample_count = int((duration * SAMPLE_RATE).to_integral_value(rounding=ROUND_HALF_UP))
    if sample_count <= 0:
        raise StemTimelineError("Resource is shorter than one canonical sample")
    return {
        "audioStreamIndex": index,
        "mediaDuration": float(duration),
        "frameCount": sample_count,
        "duration": sample_count / SAMPLE_RATE,
        "containerStart": float(origin),
        "videoStart": float(video_start),
        "audioStart": float(audio_start),
        "audioOffset": float(audio_start),
        "sourceChannels": audio["channels"],
        "formatName": media["format_name"],
        "originPolicy": "verified-zero-container-and-video-presentation; default-demux-edit-lists",
        "durationPolicy": "whole-resource-duration-rounded-to-nearest-44100-Hz-sample",
    }


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _stat_identity(path: Path) -> tuple[int, int, int, int]:
    stat = path.stat()
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns


def extract_canonical_audio(source: Path, output_path: Path) -> dict:
    """Write a new 44.1 kHz/stereo/FLOAT WAV on the teacher timeline.

    The source must be the *exact prepared file* served to the teacher video,
    not the pre-remux upload or beat detector's audio crop. Output is published
    only after validation; existing output/source files are never overwritten.
    Unsupported/unknown timelines raise StemTimelineError so callers can keep
    Original Mix usable. No subprocess is unbounded and no network protocol is
    permitted during probing/extraction.
    """
    try:
        source = Path(source).resolve(strict=True)
        output_path = Path(output_path).resolve()
    except OSError as error:
        raise StemTimelineError("Prepared teacher media is unavailable") from error
    if not source.is_file() or source == output_path or output_path.exists():
        raise StemTimelineError("A regular source and a new, distinct output are required")
    identity = _stat_identity(source)
    if not 0 < identity[2] <= MAX_SOURCE_BYTES:
        raise StemTimelineError("Prepared resource must be nonempty and at most 500 MiB")
    probe_command = [
        "ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe",
        "-show_entries",
        "format=format_name,start_time,duration:stream=index,codec_type,codec_name,start_time,duration,channels:stream_disposition=attached_pic",
        "-of", "json", str(source),
    ]
    try:
        probe = json.loads(_run(probe_command, PROBE_TIMEOUT_SECONDS))
    except (json.JSONDecodeError, TypeError) as error:
        raise StemTimelineError("Invalid media probe response") from error
    timeline = _timeline_from_probe(probe)
    source_hash = _sha256(source)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    count = timeline["frameCount"]
    # copyts preserves the declared presentation timestamps, including MOV edit
    # lists. Never use PTS-STARTPTS here: that would remove a late audio start.
    # FFmpeg's implicit mono→stereo rematrix attenuates each channel by sqrt(.5).
    # Explicit duplication preserves the original mono sample amplitudes.
    mono_pan = "pan=stereo|c0=c0|c1=c0," if timeline["sourceChannels"] == 1 else ""
    audio_filter = (mono_pan + f"aresample={SAMPLE_RATE}:first_pts=0:async=1,"
                    f"apad=whole_len={count},atrim=end_sample={count},asetpts=N/SR/TB")
    with tempfile.TemporaryDirectory(prefix=".stem-canonical-", dir=output_path.parent) as folder:
        temporary = Path(folder) / "canonical.wav"
        command = [
            "ffmpeg", "-nostdin", "-v", "error", "-n", "-threads", "1",
            "-filter_threads", "1", "-copyts", "-protocol_whitelist", "file,pipe",
            "-i", str(source), "-map", f"0:{timeline['audioStreamIndex']}",
            "-vn", "-sn", "-dn", "-af", audio_filter,
            "-ar", str(SAMPLE_RATE), "-ac", str(CHANNELS), "-c:a", "pcm_f32le",
            "-map_metadata", "-1", str(temporary),
        ]
        _run(command, EXTRACT_TIMEOUT_SECONDS)
        try:
            with sf.SoundFile(temporary) as audio:
                if (audio.samplerate != SAMPLE_RATE or audio.channels != CHANNELS
                        or audio.subtype != "FLOAT" or len(audio) != count):
                    raise StemTimelineError("Canonical WAV format or timeline length mismatch")
                # Bounded reads: the 10-minute stereo input is never copied into
                # memory merely to validate it. Do not normalize or clip samples.
                read_frames = 0
                for block in audio.blocks(blocksize=65536, dtype="float32", always_2d=True):
                    if not np.isfinite(block).all():
                        raise StemTimelineError("Canonical WAV contains nonfinite samples")
                    read_frames += len(block)
                if read_frames != count:
                    raise StemTimelineError("Canonical WAV body is truncated")
        except (OSError, RuntimeError) as error:
            raise StemTimelineError("Canonical WAV could not be validated") from error
        if _stat_identity(source) != identity:
            raise StemTimelineError("Prepared teacher media changed during extraction")
        output_hash = _sha256(temporary)
        output_size = temporary.stat().st_size
        # Atomic publication with no overwrite even if another job races us.
        try:
            os.link(temporary, output_path)
        except OSError as error:
            raise StemTimelineError("Canonical WAV could not be published without overwrite") from error
    return {
        "timelineVersion": TIMELINE_VERSION,
        "sampleRate": SAMPLE_RATE,
        "channels": CHANNELS,
        "sampleFormat": "float32",
        "frameCount": count,
        "duration": timeline["duration"],
        "mediaDuration": timeline["mediaDuration"],
        "sourceSha256": source_hash,
        "sourceBytes": identity[2],
        "sourceName": source.name,
        "canonicalSha256": output_hash,
        "canonicalBytes": output_size,
        "timeline": timeline,
        "probe": probe,
        "extractionPolicy": "copyts; default edit lists; first_pts=0 fill/trim; whole-resource pad/trim; no loudness change",
    }
