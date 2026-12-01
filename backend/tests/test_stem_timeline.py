from __future__ import annotations

import hashlib
import json
import shutil
import subprocess

import numpy as np
import pytest
import soundfile as sf

from app.services import stem_timeline as module
from app.services.stem_timeline import (
    StemTimelineError, TIMELINE_VERSION, _timeline_from_probe, extract_canonical_audio,
)


def probe(*, origin="0.000000", video_start="0.000000", audio_start="0.250000",
          duration="2.000000", audio_duration="1.500000"):
    return {
        "format": {"format_name": "mov,mp4,m4a,3gp,3g2,mj2", "start_time": origin,
                   "duration": duration},
        "streams": [
            {"index": 0, "codec_type": "video", "codec_name": "h264",
             "start_time": video_start, "duration": "2.000000"},
            {"index": 1, "codec_type": "audio", "codec_name": "aac", "channels": 1,
             "start_time": audio_start, "duration": audio_duration},
        ],
    }


def test_whole_teacher_resource_not_shorter_audio_defines_sample_count():
    result = _timeline_from_probe(probe())
    assert result["frameCount"] == 88200
    assert result["duration"] == 2
    assert result["audioOffset"] == .25
    assert "zero-container" in result["originPolicy"]


@pytest.mark.parametrize("origin,video_start", [("5", "5"), ("-0.007", "0"), ("0", ".2")])
def test_unknown_nonzero_browser_timeline_is_rejected(origin, video_start):
    with pytest.raises(StemTimelineError, match="verified browser timeline"):
        _timeline_from_probe(probe(origin=origin, video_start=video_start))


@pytest.mark.parametrize("duration", [None, "N/A", "NaN", "Infinity", "0", "-1", "600.001"])
def test_unknown_or_unbounded_resource_duration_rejected(duration):
    with pytest.raises(StemTimelineError):
        _timeline_from_probe(probe(duration=duration))


@pytest.mark.parametrize("mutation", ["missing_audio", "multi_audio", "multi_video", "surround",
                                    "duration_outside", "unknown_container", "unknown_start"])
def test_ambiguous_inconsistent_media_is_rejected(mutation):
    data = probe()
    if mutation == "missing_audio":
        data["streams"].pop()
    elif mutation == "multi_audio":
        data["streams"].append(dict(data["streams"][1], index=2))
    elif mutation == "multi_video":
        data["streams"].append(dict(data["streams"][0], index=2))
    elif mutation == "surround":
        data["streams"][1]["channels"] = 6
    elif mutation == "duration_outside":
        data["streams"][1]["duration"] = "3"
    elif mutation == "unknown_container":
        data["format"]["format_name"] = "mpegts"
    else:
        data["streams"][1].pop("start_time")
    with pytest.raises(StemTimelineError):
        _timeline_from_probe(data)


def test_attached_cover_image_not_treated_as_another_teacher_video():
    data = probe()
    data["streams"].append({"index": 2, "codec_type": "video", "disposition": {"attached_pic": 1}})
    assert _timeline_from_probe(data)["frameCount"] == 88200


def test_sample_length_rounds_once_on_common_44100_clock():
    data = probe(duration="43.195000", audio_start="0", audio_duration="43.188345")
    data["streams"][0]["duration"] = "43.195000"
    result = _timeline_from_probe(data)
    assert result["frameCount"] == 1904900
    assert result["duration"] == 1904900 / 44100
    assert result["mediaDuration"] == 43.195


@pytest.fixture
def media_factory(tmp_path):
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("ffmpeg/ffprobe required for empirical timeline fixtures")

    def create(name, offset=0, common_offset=0, codec="pcm_f32le"):
        output = tmp_path / f"{name}.mov"
        command = ["ffmpeg", "-nostdin", "-v", "error", "-n", "-threads", "1",
                   "-filter_threads", "1", "-itsoffset", str(common_offset),
                   "-f", "lavfi", "-i", "color=c=blue:s=64x64:r=10:d=2",
                   "-itsoffset", str(offset + common_offset), "-f", "lavfi", "-i",
                   "aevalsrc=0.1+0.1*t:s=44100:d=1.5", "-map", "0:v", "-map", "1:a",
                   "-c:v", "libx264", "-c:a", codec, "-avoid_negative_ts", "disabled", str(output)]
        subprocess.run(command, check=True, capture_output=True, timeout=30)
        return output

    return create


def test_late_audio_remains_late_with_leading_and_trailing_silence(media_factory, tmp_path):
    source = media_factory("late", offset=.25)
    original_hash = hashlib.sha256(source.read_bytes()).hexdigest()
    output = tmp_path / "canonical.wav"
    result = extract_canonical_audio(source, output)
    data, rate = sf.read(output, dtype="float32", always_2d=True)
    assert rate == 44100 and data.shape == (88200, 2)
    assert sf.info(output).subtype == "FLOAT"
    assert np.max(np.abs(data[:11025])) == 0
    assert data[11025, 0] == pytest.approx(.1, abs=1e-5)
    assert data[22050, 0] == pytest.approx(.125, abs=1e-5)
    assert np.max(np.abs(data[77175:])) == 0
    assert np.array_equal(data[:, 0], data[:, 1])
    assert hashlib.sha256(source.read_bytes()).hexdigest() == original_hash
    assert result["sourceSha256"] == original_hash
    assert result["canonicalSha256"] == hashlib.sha256(output.read_bytes()).hexdigest()
    assert result["timelineVersion"] == TIMELINE_VERSION
    assert result["timeline"]["audioOffset"] == .25


def test_negative_audio_offset_uses_mov_edit_list_not_double_trim(media_factory, tmp_path):
    source = media_factory("early", offset=-.25)
    output = tmp_path / "early.wav"
    result = extract_canonical_audio(source, output)
    data, _ = sf.read(output, dtype="float32", always_2d=True)
    # MOV edit list clips the original first .25 s before decoded PTS=0. Resetting
    # STARTPTS or applying the declared offset twice would produce .1 or .15 here.
    assert result["timeline"]["audioOffset"] == 0
    assert data[0, 0] == pytest.approx(.125, abs=1e-5)
    assert data[22050, 0] == pytest.approx(.175, abs=1e-5)
    assert np.max(np.abs(data[55125:])) == 0
    assert data.shape == (88200, 2)


def test_encoded_aac_delay_stays_near_requested_media_time(media_factory, tmp_path):
    source = media_factory("aac_late", offset=.25, codec="aac")
    output = tmp_path / "aac.wav"
    result = extract_canonical_audio(source, output)
    data, _ = sf.read(output, dtype="float32", always_2d=True)
    assert np.max(np.abs(data[:int(.22 * 44100)])) == 0
    assert np.mean(np.abs(data[int(.27 * 44100):int(.30 * 44100)])) > .08
    assert result["frameCount"] == 88200
    assert .22 < result["timeline"]["audioOffset"] < .26


def test_nonzero_container_fixture_is_not_silently_normalized(media_factory, tmp_path):
    source = media_factory("common", common_offset=5)
    output = tmp_path / "common.wav"
    with pytest.raises(StemTimelineError, match="verified browser timeline"):
        extract_canonical_audio(source, output)
    assert not output.exists()


def test_existing_output_is_preserved_without_running_subprocess(tmp_path, monkeypatch):
    source, output = tmp_path / "teacher.mov", tmp_path / "original.wav"
    source.write_bytes(b"source")
    output.write_bytes(b"existing")
    monkeypatch.setattr(module, "_run", lambda *args: pytest.fail("Must not probe existing output"))
    with pytest.raises(StemTimelineError, match="new, distinct"):
        extract_canonical_audio(source, output)
    assert source.read_bytes() == b"source"
    assert output.read_bytes() == b"existing"


@pytest.mark.parametrize("failure", ["timeout", "failed", "invalid_json"])
def test_probe_failures_do_not_publish_partial_files(tmp_path, monkeypatch, failure):
    source, output = tmp_path / "teacher.mov", tmp_path / "canonical.wav"
    source.write_bytes(b"source")
    def run(*args, **kwargs):
        assert kwargs["timeout"] == 30
        if failure == "timeout":
            raise subprocess.TimeoutExpired(args[0], 30)
        return subprocess.CompletedProcess(args[0], 1 if failure == "failed" else 0, "not-json", "private metadata")
    monkeypatch.setattr(module.subprocess, "run", run)
    with pytest.raises(StemTimelineError):
        extract_canonical_audio(source, output)
    assert not output.exists()


def test_extraction_command_preserves_pts_and_is_bounded(tmp_path, monkeypatch):
    source, output = tmp_path / "teacher.mov", tmp_path / "canonical.wav"
    source.write_bytes(b"source")
    calls = []
    def run(command, timeout):
        calls.append((command, timeout))
        if command[0] == "ffprobe":
            return json.dumps(probe())
        assert "-copyts" in command and "-start_at_zero" not in command
        assert "PTS-STARTPTS" not in command[command.index("-af") + 1]
        assert "first_pts=0" in command[command.index("-af") + 1]
        assert "whole_len=88200" in command[command.index("-af") + 1]
        sf.write(command[-1], np.zeros((88200, 2), dtype="float32"), 44100, subtype="FLOAT")
        return ""
    monkeypatch.setattr(module, "_run", run)
    result = extract_canonical_audio(source, output)
    assert calls[0][1] == 30 and calls[1][1] == 180
    assert result["duration"] == 2
    assert result["mediaDuration"] == 2
    assert not list(tmp_path.glob(".stem-canonical-*"))


def test_failed_extraction_removes_its_temporary_directory(tmp_path, monkeypatch):
    source, output = tmp_path / "teacher.mov", tmp_path / "canonical.wav"
    source.write_bytes(b"source")
    def run(command, timeout):
        if command[0] == "ffprobe":
            return json.dumps(probe())
        assert timeout == 180
        raise StemTimelineError("ffmpeg timed out")
    monkeypatch.setattr(module, "_run", run)
    with pytest.raises(StemTimelineError, match="timed out"):
        extract_canonical_audio(source, output)
    assert not output.exists()
    assert not list(tmp_path.glob(".stem-canonical-*"))


def test_atomic_publication_never_overwrites_another_jobs_output(tmp_path, monkeypatch):
    source, output = tmp_path / "teacher.mov", tmp_path / "canonical.wav"
    source.write_bytes(b"source")
    def run(command, timeout):
        if command[0] == "ffprobe":
            return json.dumps(probe())
        sf.write(command[-1], np.zeros((88200, 2), dtype="float32"), 44100, subtype="FLOAT")
        output.write_bytes(b"other-job-result")
        return ""
    monkeypatch.setattr(module, "_run", run)
    with pytest.raises(StemTimelineError, match="without overwrite"):
        extract_canonical_audio(source, output)
    assert output.read_bytes() == b"other-job-result"
    assert not list(tmp_path.glob(".stem-canonical-*"))


@pytest.mark.parametrize("invalid", ["wrong_length", "wrong_subtype", "nan", "source_changed"])
def test_invalid_canonical_or_changed_source_never_published(tmp_path, monkeypatch, invalid):
    source, output = tmp_path / "teacher.mov", tmp_path / "canonical.wav"
    source.write_bytes(b"source")
    def run(command, timeout):
        if command[0] == "ffprobe":
            return json.dumps(probe())
        data = np.zeros((88201 if invalid == "wrong_length" else 88200, 2), dtype="float32")
        if invalid == "nan":
            data[100, 0] = np.nan
        sf.write(command[-1], data, 44100, subtype="PCM_16" if invalid == "wrong_subtype" else "FLOAT")
        if invalid == "source_changed":
            source.write_bytes(b"different")
        return ""
    monkeypatch.setattr(module, "_run", run)
    with pytest.raises(StemTimelineError):
        extract_canonical_audio(source, output)
    assert not output.exists()
    assert not list(tmp_path.glob(".stem-canonical-*"))
