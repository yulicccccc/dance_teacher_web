"""C derivative contracts, isolated fixtures only: no model or user cache."""
from __future__ import annotations

import json
from pathlib import Path
import time

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from app.services.melody_artifacts import PARAMETERS, validate_melody
from app.services.melody_processing import render_melody, suppress_transients
from app.services.stem_artifacts import atomic_json, sha256_file, validate_manifest
from app.services.stem_job_manager import StemJobManager
from app.workers.melody_separator import separate
from tests.test_stem_jobs import _durable_ready, _wait


class Control:
    def __init__(self):
        self.stages = []
    def check(self, stage=None):
        self.stages.append(stage)
    def acquire(self, lock):
        self.check()


def _teacher(tmp_path):
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"teacher-source-identity")
    root = tmp_path / "stems"
    job, folder = _durable_ready(root, source)
    return source, root, job, folder


def _nonzero_other(folder, frames=44100):
    manifest = json.loads((folder / "manifest.json").read_text())
    t = np.arange(frames) / 44100
    values = (.15 * np.sin(2 * np.pi * 440 * t)).astype(np.float32)
    audio = np.column_stack((values, -values))
    audio[::4000] += .2
    # Fixtures need all canonical channels on the exact same timeline.
    from app.services.stem_waveform import build_stem_waveform
    for name in manifest["files"]:
        if name.endswith(".wav"):
            sf.write(folder / name, audio if name == "other.wav" else np.zeros_like(audio), 44100, subtype="FLOAT")
    for name in manifest["files"]:
        if name.endswith(".peaks.json"):
            build_stem_waveform(folder / "original.wav", output_path=folder / name)
    manifest["timeline"].update(frameCount=frames, duration=frames / 44100)
    for name in manifest["files"]:
        manifest["files"][name] = {"bytes": (folder / name).stat().st_size, "sha256": sha256_file(folder / name)}
    atomic_json(folder / "manifest.json", manifest)
    return audio


@pytest.mark.parametrize("values", [np.zeros((0, 2)), np.zeros((3, 1)), np.array([[np.nan, 0]])])
def test_rejects_invalid_audio(values):
    with pytest.raises(ValueError):
        suppress_transients(values)


def test_c_matches_trial_and_preserves_anti_phase_stereo(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2]))
    from experiments.melody_trial.dsp import candidates
    t = np.arange(44100) / 44100
    left = (.2 * np.sin(2 * np.pi * 500 * t)).astype(np.float32)
    original = np.column_stack((left, -left))
    before = original.copy()
    result = suppress_transients(original)
    trial, _ = candidates(original)
    np.testing.assert_array_equal(result, trial["stronger"])
    np.testing.assert_array_equal(original, before)
    np.testing.assert_allclose(result[:, 0], -result[:, 1], atol=1e-7)
    assert np.max(np.abs(result)) > .01


def test_chunk_boundaries_match_whole_signal_and_keep_exact_length(tmp_path):
    frames = PARAMETERS["chunkFrames"] + 55219
    rng = np.random.default_rng(7)
    t = np.arange(frames) / 44100
    left = (.1 * np.sin(2 * np.pi * 430 * t) + .03 * rng.normal(size=frames)).astype(np.float32)
    audio = np.column_stack((left, -.6 * left))
    source, output = tmp_path / "other.wav", tmp_path / "melody.wav"
    sf.write(source, audio, 44100, subtype="FLOAT")
    old = source.read_bytes()
    control = Control()
    peak = render_melody(source, output, frames, control)
    actual, rate = sf.read(output, dtype="float32", always_2d=True)
    full = suppress_transients(audio)
    assert source.read_bytes() == old and rate == 44100 and actual.shape == audio.shape
    np.testing.assert_allclose(actual, full, atol=3e-7, rtol=1e-5)
    assert peak == float(np.max(np.abs(actual)))
    assert control.stages.count("processing") == 2


def test_render_checks_pause_between_chunks_and_rejects_misalignment(tmp_path):
    source = tmp_path / "other.wav"
    sf.write(source, np.zeros((44100, 2), np.float32), 48000, subtype="FLOAT")
    with pytest.raises(ValueError, match="sample contract"):
        render_melody(source, tmp_path / "out.wav", 44100, Control())


def test_derivative_cache_readonly_exact_identity_and_hit(tmp_path, monkeypatch):
    source, root, job, folder = _teacher(tmp_path)
    _nonzero_other(folder)
    before = {path.name: path.read_bytes() for path in folder.iterdir()}
    result = separate(folder, root / "melody-cache", Control())
    assert result["status"] == "ready" and not result["cacheHit"]
    canonical = validate_manifest(folder)
    derivative = root / "melody-cache" / result["cacheKey"]
    manifest = validate_melody(derivative, canonical)
    assert manifest["identity"]["canonicalCacheKey"] == job["cacheKey"]
    assert manifest["identity"]["otherSha256"] == canonical["files"]["other.wav"]["sha256"]
    assert manifest["identity"]["parameters"] == PARAMETERS
    assert manifest["timeline"] == canonical["timeline"]
    monkeypatch.setattr("app.services.melody_processing.render_melody", lambda *args: pytest.fail("cache hit must not render"))
    assert separate(folder, root / "melody-cache", Control())["cacheHit"]
    assert {path.name: path.read_bytes() for path in folder.iterdir()} == before
    assert source.read_bytes() == b"teacher-source-identity"


def test_derivative_rejects_corruption_source_binding_and_symlink(tmp_path):
    _source, root, _job, folder = _teacher(tmp_path)
    receipt = separate(folder, root / "melody-cache", Control())
    derivative = root / "melody-cache" / receipt["cacheKey"]
    canonical = validate_manifest(folder)
    other = json.loads(json.dumps(canonical))
    other["files"]["other.wav"]["sha256"] = "b" * 64
    with pytest.raises(ValueError, match="identity mismatch"):
        validate_melody(derivative, other)
    alias = tmp_path / receipt["cacheKey"]
    alias.symlink_to(derivative, target_is_directory=True)
    with pytest.raises(ValueError, match="symlink"):
        validate_melody(alias, canonical)
    path = derivative / "melody.wav"
    path.write_bytes(b"x" * path.stat().st_size)
    with pytest.raises(ValueError, match="hash mismatch"):
        validate_melody(derivative, canonical)


def test_ensure_ready_only_queues_c_once_and_get_is_readonly(tmp_path, monkeypatch):
    source, root, job, folder = _teacher(tmp_path)
    manager = StemJobManager(root, enabled=True)
    monkeypatch.setattr(manager, "start", lambda: None)
    assert manager.status("lesson", source=str(source))["melody"]["status"] == "not_started"
    assert manager._queue.empty()
    manager.activity("practice", True)
    for _ in range(3):
        state = manager.ensure("lesson", str(source), core_done=True)
        assert state["status"] == "ready" and state["cacheKey"] == job["cacheKey"]
        assert state["melody"]["status"] == "queued" and state["melody"]["deferredForPractice"]
    assert manager._queue.qsize() == 1
    assert manager.artifact("lesson", "other.wav") == folder / "other.wav"


def test_failure_and_retry_do_not_change_canonical_ready_state(tmp_path, monkeypatch):
    source, root, job, folder = _teacher(tmp_path)
    manager = StemJobManager(root, enabled=True)
    calls = []
    def fail(active):
        calls.append(active["cacheKey"])
        assert active["status"] == "ready"
        raise ValueError("private failure")
    monkeypatch.setattr(manager, "_execute", fail)
    try:
        manager.ensure("lesson", str(source), core_done=True)
        _wait(lambda: manager.status("lesson")["melody"]["status"] == "failed")
        assert manager.status("lesson")["status"] == "ready"
        assert manager.artifact("lesson", "other.wav") == folder / "other.wav"
        manager.retry("lesson")
        _wait(lambda: len(calls) == 2)
        assert calls == [job["cacheKey"]] * 2
    finally:
        manager.close()


def test_replacement_source_rejects_old_derivative_and_obsolete_update(tmp_path, monkeypatch):
    source, root, old, folder = _teacher(tmp_path)
    manager = StemJobManager(root, enabled=True)
    monkeypatch.setattr(manager, "start", lambda: None)
    manager.ensure("lesson", str(source), core_done=True)
    original = manager._jobs["lesson"]
    source.write_bytes(b"replacement-source-longer")
    state = manager.ensure("lesson", str(source), core_done=True)
    assert state["status"] == "queued" and state["cacheKey"] is None
    manager._update_melody(original, status="ready", cacheKey="a" * 64)
    assert "melody" not in manager._jobs["lesson"]
    with pytest.raises(ValueError, match="not ready"):
        manager.melody_artifact("lesson", source=str(source))


def test_api_optional_derivative_range_current_source_and_no_core_changes(tmp_path, monkeypatch):
    from app.main import app
    from app.models.task import AnalysisTask
    from app.routers import stems
    source, root, job, folder = _teacher(tmp_path)
    receipt = separate(folder, root / "melody-cache", Control())
    job["melody"] = {"status": "ready", "cacheKey": receipt["cacheKey"]}
    atomic_json(root / "jobs/lesson.json", job)
    manager = StemJobManager(root, enabled=False)
    task = AnalysisTask(task_id="lesson", status="done", video_path=str(source), bpm=118.0, beat_times=[1, 2])
    monkeypatch.setattr(stems, "stem_job_manager", manager)
    monkeypatch.setattr(stems.task_manager, "get_status", lambda _tid: task)
    before = task.to_dict()
    client = TestClient(app)
    assert client.get("/api/v1/analysis/lesson/stems").json()["melody"]["status"] == "ready"
    manifest = client.get("/api/v1/analysis/lesson/stems/manifest").json()
    assert manifest["cacheKey"] == job["cacheKey"] and "melody.wav" not in manifest["files"]
    melody = manifest["melody"]
    assert melody["url"] == "/api/v1/analysis/lesson/stems/melody/files/melody.wav"
    assert melody["cacheKey"] == receipt["cacheKey"]
    assert 0 < melody["recommendedSharedMusicGain"] <= 1
    response = client.get(melody["url"], headers={"Range": "bytes=0-15"})
    assert response.status_code == 206 and response.headers["cache-control"] == "no-cache"
    assert response.content == manager.melody_artifact("lesson").read_bytes()[:16]
    assert task.to_dict() == before and manager._queue.empty() and manager._thread is None
    source.write_bytes(b"changed-source")
    assert client.get(melody["url"]).status_code == 404
    assert client.get("/api/v1/analysis/lesson/stems/manifest").status_code == 409


def test_corrupt_optional_cache_does_not_hide_canonical(tmp_path):
    source, root, job, folder = _teacher(tmp_path)
    job["melody"] = {"status": "ready", "cacheKey": "a" * 64}
    atomic_json(root / "jobs/lesson.json", job)
    manager = StemJobManager(root, enabled=False)
    state = manager.status("lesson", source=str(source))
    assert state["status"] == "ready" and state["melody"]["status"] == "not_started"
    assert manager.artifact("lesson", "drums.wav") == folder / "drums.wav"


def test_corrupt_derivative_is_preserved_and_regenerated_without_demucs(tmp_path):
    _source, root, _job, folder = _teacher(tmp_path)
    receipt = separate(folder, root / "melody-cache", Control())
    file = root / "melody-cache" / receipt["cacheKey"] / "melody.wav"
    file.write_bytes(b"x" * file.stat().st_size)
    repaired = separate(folder, root / "melody-cache", Control())
    assert repaired["cacheKey"] == receipt["cacheKey"] and not repaired["cacheHit"]
    validate_melody(file.parent, validate_manifest(folder))
    saved = list((root / "melody-cache").glob(".corrupt-*"))
    assert len(saved) == 1 and (saved[0] / "melody.wav").read_bytes().startswith(b"x")


@pytest.mark.parametrize("corruption", [None, [], {"files": []}, {"files": {"melody.wav": []}}])
def test_malformed_optional_marker_never_hides_ready_canonical_and_can_repair(tmp_path, corruption):
    source, root, job, folder = _teacher(tmp_path)
    result = separate(folder, root / "melody-cache", Control())
    derivative = root / "melody-cache" / result["cacheKey"]
    if isinstance(corruption, dict):
        broken = json.loads((derivative / "manifest.json").read_text())
        broken.update(corruption)
    else:
        broken = corruption
    (derivative / "manifest.json").write_text(json.dumps(broken))
    job["melody"] = {"status": "ready", "cacheKey": result["cacheKey"]}
    atomic_json(root / "jobs/lesson.json", job)
    manager = StemJobManager(root, enabled=False)
    assert manager.status("lesson", source=str(source))["status"] == "ready"
    assert manager.status("lesson")["melody"]["status"] == "not_started"
    assert manager.artifact("lesson", "other.wav") == folder / "other.wav"
    repaired = separate(folder, root / "melody-cache", Control())
    assert repaired["cacheKey"] == result["cacheKey"] and not repaired["cacheHit"]


@pytest.mark.parametrize("broken_state", [None, [], {"status": "invalid"}, {"status": []}, {"status": {}}])
def test_malformed_optional_job_state_does_not_hide_canonical(tmp_path, broken_state):
    source, root, job, folder = _teacher(tmp_path)
    job["melody"] = broken_state
    atomic_json(root / "jobs/lesson.json", job)
    manager = StemJobManager(root, enabled=False)
    result = manager.status("lesson", source=str(source))
    assert result["status"] == "ready" and result["melody"]["status"] == "not_started"
    assert manager.artifact("lesson", "drums.wav") == folder / "drums.wav"


@pytest.mark.skipif(not hasattr(__import__("os"), "waitid"), reason="POSIX waitid required")
@pytest.mark.parametrize("kill_watchdog", [False, True])
def test_c_real_process_reuses_stop_ack_resume_and_watchdog(tmp_path, monkeypatch, kill_watchdog):
    import os
    import signal
    import subprocess
    import sys
    from tests.test_stem_preemption_process import _value
    source, root, _job, canonical = _teacher(tmp_path)
    old = (canonical / "other.wav").read_bytes()
    original_popen = subprocess.Popen
    children = []
    probe = Path(__file__).parent / "fixtures/stem_worker_probe.py"
    def owned_probe(command, **kwargs):
        if "app.workers.melody_separator" in command:
            options = ["--control", "--watchdog-ready", "--attempt-nonce", "--parent-pid"]
            command = [sys.executable, str(probe)] + [item for option in options
                       for item in (option, command[command.index(option) + 1])]
            process = original_popen(command, **kwargs)
            children.append(process)
            return process
        return original_popen(command, **kwargs)
    monkeypatch.setattr("app.services.stem_job_manager.subprocess.Popen", owned_probe)
    manager = StemJobManager(root, enabled=True)
    try:
        manager.ensure("lesson", str(source), core_done=True)
        _wait(lambda: bool(children))
        folder = next((root / "work").iterdir())
        _wait(lambda: _value(folder / "probe.json", "counter") is not None)
        manager.activity("recording", True, recording=True)
        _wait(lambda: manager.activity_status()["pauseAcknowledged"])
        counter = _value(folder / "probe.json", "counter")
        time.sleep(.2)
        assert _value(folder / "probe.json", "counter") == counter
        assert manager.status("lesson")["status"] == "ready"
        assert manager.status("lesson")["melody"]["status"] == "processing"
        if kill_watchdog:
            os.kill(_value(folder / "watchdog.json", "guardPid"), signal.SIGKILL)
            _wait(lambda: manager.status("lesson")["melody"]["status"] == "failed")
            assert children[0].returncode is not None
        else:
            with manager._lock:
                manager._activity["recording"] = time.monotonic() - 3600
            time.sleep(.2)
            assert manager.activity_status()["recordingProtectionActive"]
            assert _value(folder / "probe.json", "counter") == counter
            manager.activity("recording", False)
            _wait(lambda: _value(folder / "probe.json", "counter") > counter)
            assert len(children) == 1  # same process, not repeat rendering
        assert manager.artifact("lesson", "other.wav").read_bytes() == old
    finally:
        manager.close()
        for child in children:
            manager._terminate(child, immediate=True)
