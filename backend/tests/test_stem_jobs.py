"""Optional Stem lifecycle and cache contracts; no actual model inference."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import threading
import time

import pytest
from fastapi.testclient import TestClient

from app.services.stem_artifacts import (
    STEMS, artifact_names, atomic_json, identity_key, sha256_file, validate_manifest,
)
from app.services.stem_job_manager import StemJobManager


def _complete(cache_root: Path, *, source_hash: str = "a" * 64) -> tuple[str, Path]:
    import numpy as np
    import soundfile as sf
    from app.services.stem_waveform import build_stem_waveform
    identity = {"sourceSha256": source_hash, "modelVersion": "test"}
    key = identity_key(identity)
    folder = cache_root / key
    folder.mkdir(parents=True)
    files = {}
    for name in artifact_names() - {"manifest.json"}:
        path = folder / name
        if name.endswith(".wav"):
            sf.write(path, np.zeros((882, 2), dtype=np.float32), 44100, subtype="FLOAT")
    # The set iteration above has no ordering guarantee.
    for name in artifact_names() - {"manifest.json"}:
        path = folder / name
        if name.endswith(".peaks.json"):
            build_stem_waveform(folder / "original.wav", output_path=path)
        files[name] = {"bytes": path.stat().st_size, "sha256": sha256_file(path)}
    atomic_json(folder / "manifest.json", {"schemaVersion": 1, "status": "ready",
                "cacheKey": key, "identity": identity, "files": files,
                "timeline": {"duration": .02, "frameCount": 882, "sampleRate": 44100,
                             "channels": 2, "sampleFormat": "float32", "sourceSha256": source_hash}})
    return key, folder


def _wait(check, seconds=3):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(.01)
    assert check()


def test_cache_identity_is_order_independent_and_sensitive():
    assert identity_key({"x": 1, "y": 2}) == identity_key({"y": 2, "x": 1})
    assert identity_key({"x": 1}) != identity_key({"x": 2})
    with pytest.raises(ValueError):
        identity_key({"x": float("nan")})


def test_manifest_requires_complete_exact_hashes(tmp_path):
    key, folder = _complete(tmp_path)
    assert validate_manifest(folder)["cacheKey"] == key
    # Same-sized corruption is not a valid cache hit.
    file = folder / "drums.wav"
    file.write_bytes(b"x" * file.stat().st_size)
    with pytest.raises(ValueError, match="hash mismatch"):
        validate_manifest(folder)


def test_manifest_rejects_symlink_and_identity_mismatch(tmp_path):
    key, folder = _complete(tmp_path / "cache")
    with pytest.raises(ValueError, match="identity"):
        validate_manifest(folder, {"other": "source"})
    link = tmp_path / key
    link.symlink_to(folder, target_is_directory=True)
    with pytest.raises(ValueError, match="symlink"):
        validate_manifest(link)


def test_incomplete_cache_has_no_completion_marker(tmp_path):
    folder = tmp_path / ("a" * 64)
    folder.mkdir()
    (folder / "vocals.wav").write_bytes(b"partial")
    with pytest.raises(FileNotFoundError):
        validate_manifest(folder)


def test_atomic_json_failure_preserves_previous_value(tmp_path):
    path = tmp_path / "job.json"
    atomic_json(path, {"ok": 1})
    with pytest.raises(ValueError):
        atomic_json(path, {"bad": float("inf")})
    assert json.loads(path.read_text()) == {"ok": 1}
    assert list(tmp_path.iterdir()) == [path]


def test_disabled_manager_never_creates_worker_or_data(tmp_path):
    manager = StemJobManager(tmp_path / "absent", enabled=False)
    manager.start()
    assert manager.ensure("lesson", None, core_done=True)["status"] == "unavailable"
    assert manager.status("lesson")["reason"] == "worker_disabled"
    assert manager.status("lesson")["enabled"] is False
    assert manager.status("lesson")["workerConfigured"] is False
    assert not manager.root.exists()
    assert manager._thread is None
    manager.close()


def _durable_ready(root: Path, source: Path) -> tuple[dict, Path]:
    key, folder = _complete(root / "cache", source_hash=sha256_file(source))
    job = {"schemaVersion": 1, "taskId": "lesson", "status": "ready", "cacheKey": key,
           "source": str(source.resolve()), "sourceStat": StemJobManager._source_stat(str(source)),
           "error": None, "attempts": 1, "cacheHit": True}
    atomic_json(root / "jobs/lesson.json", job)
    return job, folder


@pytest.mark.parametrize("enabled", [False, True])
def test_ready_status_activates_valid_cache_read_only_without_starting_worker(tmp_path, monkeypatch, enabled):
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"real-source-identity")
    root = tmp_path / "stems"
    job, folder = _durable_ready(root, source)
    saved = (root / "jobs/lesson.json").read_bytes()
    manager = StemJobManager(root, enabled=enabled)
    monkeypatch.setattr(manager, "start", lambda: pytest.fail("GET must not start worker"))
    result = manager.status("lesson", source=str(source))
    assert result["status"] == "ready"
    assert result["enabled"] is enabled
    assert result["cacheKey"] == job["cacheKey"]
    assert manager.artifact("lesson", "drums.wav", source=str(source)) == folder / "drums.wav"
    assert manager._thread is None and manager._queue.empty()
    assert (root / "jobs/lesson.json").read_bytes() == saved
    # Hash validation is an activation operation, not every status poll.
    monkeypatch.setattr("app.services.stem_job_manager.sha256_file",
                        lambda _path: pytest.fail("poll must not rehash full audio"))
    assert manager.status("lesson", source=str(source))["status"] == "ready"


def test_ready_cache_activation_rejects_source_hash_even_when_stat_is_preserved(tmp_path):
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"original-source")
    root = tmp_path / "stems"
    job, _ = _durable_ready(root, source)
    timestamp = source.stat()
    source.write_bytes(b"replaced-source")  # exact same length
    os.utime(source, ns=(timestamp.st_atime_ns, timestamp.st_mtime_ns))
    assert StemJobManager._source_stat(str(source)) == job["sourceStat"]
    manager = StemJobManager(root, enabled=False)
    assert manager.status("lesson", source=str(source))["status"] == "unavailable"
    with pytest.raises(ValueError, match="not ready"):
        manager.artifact("lesson", "drums.wav", source=str(source))
    assert manager._queue.empty() and manager._thread is None


def test_start_does_not_requeue_ready_lessons_or_create_cache_workers(tmp_path, monkeypatch):
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"source")
    root = tmp_path / "stems"
    _durable_ready(root, source)
    manager = StemJobManager(root, enabled=True)
    monkeypatch.setattr(manager, "_execute", lambda _job: pytest.fail("ready cache must not spawn"))
    try:
        manager.start()
        assert manager.status("lesson", source=str(source))["status"] == "ready"
        assert manager._queue.empty() and not manager._queued
        assert json.loads((root / "jobs/lesson.json").read_text())["status"] == "ready"
    finally:
        manager.close()


@pytest.mark.parametrize("task_id", ["../lesson", "/absolute", "", "a" * 65, "foo.bar"])
def test_manager_rejects_unsafe_job_paths(tmp_path, task_id):
    manager = StemJobManager(tmp_path, enabled=False)
    with pytest.raises(ValueError):
        manager.status(task_id)
    assert not list(tmp_path.iterdir())


def test_core_ready_is_independent_and_waiting_is_promoted(tmp_path, monkeypatch):
    manager = StemJobManager(tmp_path / "jobs", enabled=True)
    monkeypatch.setattr(manager, "start", lambda: None)
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"media")
    assert manager.ensure("lesson", str(source), core_done=False)["status"] == "waiting_for_core"
    manager.core_ready("lesson", str(source))
    assert manager.status("lesson")["status"] == "queued"
    assert manager._queue.qsize() == 1
    manager.core_ready("lesson", str(source))
    assert manager._queue.qsize() == 1
    assert "source" not in manager.status("lesson")


def test_source_missing_does_not_queue_inference(tmp_path, monkeypatch):
    manager = StemJobManager(tmp_path, enabled=True)
    monkeypatch.setattr(manager, "start", lambda: None)
    assert manager.ensure("lesson", "missing", core_done=True)["status"] == "unsupported"
    assert manager._queue.qsize() == 0


def test_queue_is_single_flight_and_defers_for_practice(tmp_path, monkeypatch):
    manager = StemJobManager(tmp_path / "stems", python=tmp_path / "missing-python", enabled=True)
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"media")
    calls = []
    entered = threading.Event()
    def execute(job):
        calls.append(job["taskId"])
        entered.set()
        manager._update(job, status="failed", error="fake worker")
    monkeypatch.setattr(manager, "_execute", execute)
    manager.activity("tab", True)
    try:
        for _ in range(10):
            manager.ensure("lesson", str(source), core_done=True)
        assert not entered.wait(.4)
        assert manager.status("lesson")["deferredForPractice"]
        manager.activity("tab", False)
        assert entered.wait(2)
        _wait(lambda: manager.status("lesson")["status"] == "failed")
        assert calls == ["lesson"]
        assert source.read_bytes() == b"media"
    finally:
        manager.close()


def test_expired_busy_lease_does_not_starve_queue(tmp_path, monkeypatch):
    manager = StemJobManager(tmp_path / "absent", enabled=False)
    manager.activity("tab", True)
    monkeypatch.setattr("app.services.stem_job_manager.time.monotonic", lambda: float("inf"))
    assert not manager._busy()
    assert not manager._activity


def test_activity_client_bound_and_validation(tmp_path):
    manager = StemJobManager(tmp_path, enabled=False)
    for i in range(32):
        manager.activity(f"tab-{i}", True)
    with pytest.raises(ValueError, match="Too many"):
        manager.activity("new", True)
    with pytest.raises(ValueError, match="Invalid"):
        manager.activity("../unsafe", True)


def test_recording_protection_never_expires_until_explicit_release_or_demote(tmp_path, monkeypatch):
    manager = StemJobManager(tmp_path, enabled=False)
    now = [100.0]
    monkeypatch.setattr("app.services.stem_job_manager.time.monotonic", lambda: now[0])
    manager.activity("recording-tab", True, recording=True)
    manager.activity("other-practice", True)
    now[0] += 3600
    assert manager.activity_status() == {
        "pauseRequested": True, "pauseAcknowledged": True, "recordingProtectionActive": True,
    }
    assert set(manager._activity) == {"recording-tab"}
    # Ending a recording while preview remains open explicitly demotes it.
    manager.activity("recording-tab", True, recording=False)
    assert manager.activity_status()["recordingProtectionActive"] is False
    now[0] += 31
    assert manager.activity_status()["pauseRequested"] is False
    manager.activity("recording-tab", True, recording=True)
    manager.activity("recording-tab", False, recording=True)
    assert manager.activity_status()["recordingProtectionActive"] is False
    assert not manager._busy()


def test_recording_protection_remains_until_last_recording_client_releases(tmp_path):
    manager = StemJobManager(tmp_path, enabled=False)
    manager.activity("one", True, recording=True)
    manager.activity("two", True, recording=True)
    manager.activity("one", False)
    assert manager.activity_status()["recordingProtectionActive"] is True
    manager.activity("two", False)
    assert manager.activity_status()["recordingProtectionActive"] is False


def test_worker_failure_durable_retry_and_restart(tmp_path, monkeypatch):
    manager = StemJobManager(tmp_path / "stems", python=tmp_path / "missing-python", enabled=True)
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"media")
    try:
        manager.ensure("lesson", str(source), core_done=True)
        _wait(lambda: manager.status("lesson")["status"] == "failed")
        assert "原曲不受影响" in manager.status("lesson")["error"]
        manager.close()
        fresh = StemJobManager(manager.root, enabled=True)
        monkeypatch.setattr(fresh, "_execute", lambda job: fresh._update(job, status="ready"))
        try:
            fresh.start()
            assert fresh.status("lesson")["status"] == "failed"
            fresh.retry("lesson")
            _wait(lambda: fresh.status("lesson")["status"] == "ready")
        finally:
            fresh.close()
    finally:
        manager.close()


def test_restart_requeues_interrupted_job(tmp_path, monkeypatch):
    job = {"schemaVersion": 1, "taskId": "lesson", "status": "separating",
           "source": "/missing", "cacheKey": None, "error": None, "attempts": 1}
    atomic_json(tmp_path / "jobs/lesson.json", job)
    manager = StemJobManager(tmp_path, enabled=True)
    seen = []
    def execute(restored):
        seen.append(dict(restored))
        manager._update(restored, status="failed")
    monkeypatch.setattr(manager, "_execute", execute)
    try:
        manager.start()
        _wait(lambda: bool(seen))
        assert seen[0]["status"] == "queued"
        assert seen[0]["attempts"] == 1
    finally:
        manager.close()


def test_artifacts_whitelisted_and_incomplete_unavailable(tmp_path):
    manager = StemJobManager(tmp_path, enabled=True)
    key, folder = _complete(tmp_path / "cache")
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"media")
    manager._jobs["lesson"] = {"status": "ready", "cacheKey": key,
                               "source": str(source), "sourceStat": manager._source_stat(str(source))}
    assert manager.artifact("lesson", "drums.wav") == folder / "drums.wav"
    with pytest.raises(ValueError):
        manager.artifact("lesson", "../../teacher.mp4")
    manager._jobs["lesson"]["status"] = "separating"
    with pytest.raises(ValueError):
        manager.artifact("lesson", "drums.wav")


def test_api_status_read_only_and_failure_does_not_change_core(tmp_path, monkeypatch):
    from app.main import app
    from app.models.task import AnalysisTask
    from app.routers import stems
    manager = StemJobManager(tmp_path / "absent", enabled=False)
    task = AnalysisTask(task_id="lesson", status="done", bpm=118.0, beat_times=[1, 2])
    monkeypatch.setattr(stems, "stem_job_manager", manager)
    monkeypatch.setattr(stems.task_manager, "get_status", lambda tid: task if tid == "lesson" else None)
    before = task.to_dict()
    client = TestClient(app)
    assert client.get("/api/v1/analysis/lesson/stems").json()["status"] == "unavailable"
    assert client.post("/api/v1/analysis/lesson/stems").json()["status"] == "unavailable"
    assert client.get("/api/v1/analysis/lesson/stems/manifest").status_code == 409
    assert client.get("/api/v1/analysis/missing/stems").status_code == 404
    assert client.post("/api/v1/stems/activity", json={"clientId": "tab", "busy": True}).status_code == 200
    assert client.post("/api/v1/stems/activity", json={"clientId": "../tab", "busy": True}).status_code == 422
    assert task.to_dict() == before
    assert not manager.root.exists()


def test_api_ready_cache_range_and_activity_contract_without_enabled_worker(tmp_path, monkeypatch):
    from app.main import app
    from app.models.task import AnalysisTask
    from app.routers import stems
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"current-teacher")
    root = tmp_path / "stems"
    job, folder = _durable_ready(root, source)
    manager = StemJobManager(root, enabled=False)
    task = AnalysisTask(task_id="lesson", status="done", video_path=str(source), bpm=118.0, beat_times=[1, 2])
    monkeypatch.setattr(stems, "stem_job_manager", manager)
    monkeypatch.setattr(stems.task_manager, "get_status", lambda _tid: task)
    client = TestClient(app)
    before = task.to_dict()
    status = client.get("/api/v1/analysis/lesson/stems").json()
    assert status["status"] == "ready" and status["enabled"] is False
    assert client.post("/api/v1/analysis/lesson/stems").json()["status"] == "ready"
    manifest = client.get("/api/v1/analysis/lesson/stems/manifest").json()
    assert manifest["cacheKey"] == job["cacheKey"]
    assert manifest["urls"]["drums.wav"] == "/api/v1/analysis/lesson/stems/files/drums.wav"
    response = client.get(manifest["urls"]["drums.wav"], headers={"Range": "bytes=0-15"})
    assert response.status_code == 206
    assert response.headers["content-type"] == "audio/wav"
    assert response.headers["cache-control"] == "no-cache"
    assert response.headers["accept-ranges"] == "bytes"
    assert response.headers["content-range"] == f"bytes 0-15/{(folder / 'drums.wav').stat().st_size}"
    assert response.content == (folder / "drums.wav").read_bytes()[:16]
    assert response.headers["etag"]
    protected = client.post("/api/v1/stems/activity", json={"clientId": "tab", "busy": True, "recording": True}).json()
    assert protected["recordingProtectionActive"] is True and protected["pauseAcknowledged"] is True
    released = client.post("/api/v1/stems/activity", json={"clientId": "tab", "busy": False}).json()
    assert released["recordingProtectionActive"] is False
    assert task.to_dict() == before
    assert manager._queue.empty() and manager._thread is None


def test_core_completion_survives_optional_enqueue_exception(tmp_path, monkeypatch):
    from app.services import task_manager as tm
    from app.services import stem_job_manager as sm
    monkeypatch.setattr(tm, "extract", lambda path: "/fake.wav")
    monkeypatch.setattr(tm, "detect", lambda path: (120, .9, [i*.5 for i in range(16)], 8))
    def fail(*args):
        raise RuntimeError("optional queue unavailable")
    monkeypatch.setattr(sm.stem_job_manager, "core_ready", fail)
    manager = tm.TaskManager(str(tmp_path))
    task_id = manager.create_task("test.mp4")
    _wait(lambda: manager.get_status(task_id).status in {"done", "failed"})
    assert manager.get_status(task_id).status == "done"
    assert manager.get_status(task_id).bpm == 120
    assert manager.get_status(task_id).error is None


def test_api_import_does_not_load_torch():
    # Import graph is deliberately light; model imports occur in child function.
    assert "torch" not in sys.modules


@pytest.mark.parametrize("same_path", [False, True])
def test_changed_active_source_ignores_obsolete_updates_and_runs_new_job(tmp_path, monkeypatch, same_path):
    manager = StemJobManager(tmp_path / "stems", enabled=True)
    first = tmp_path / "teacher.mp4"
    second = first if same_path else tmp_path / "replacement.mp4"
    first.write_bytes(b"original-source")
    if not same_path:
        second.write_bytes(b"replacement-source")
    first_entered, release_first, second_entered = (threading.Event() for _ in range(3))
    seen = []
    snapshots = []

    def execute(job):
        seen.append(job)
        if len(seen) == 1:
            manager._update(job, status="separating", attempts=1)
            first_entered.set()
            assert release_first.wait(2), "Test did not release the obsolete worker"
            # A late result/progress file from the old child must not mutate the
            # replacement source's durable queued job, even with the same ID.
            manager._update(job, status="ready", cacheKey="a" * 64, error="obsolete")
            snapshots.append(dict(manager._jobs["lesson"]))
        else:
            assert job is not seen[0]
            assert job["source"] == str(second.resolve())
            assert job["sourceStat"] == manager._source_stat(str(second))
            manager._update(job, status="ready", cacheKey="b" * 64, attempts=1)
            second_entered.set()

    monkeypatch.setattr(manager, "_execute", execute)
    try:
        manager.ensure("lesson", str(first), core_done=True)
        assert first_entered.wait(2)
        if same_path:
            second.write_bytes(b"replacement-with-different-size")
        assert manager.ensure("lesson", str(second), core_done=True)["status"] == "queued"
        replacement = manager._jobs["lesson"]
        assert replacement is not seen[0]
        release_first.set()
        assert second_entered.wait(2)
        _wait(lambda: manager.status("lesson")["status"] == "ready")
        assert len(seen) == 2
        assert snapshots[0]["status"] == "queued"
        assert snapshots[0]["cacheKey"] is None
        assert snapshots[0]["error"] is None
        assert manager.status("lesson")["cacheKey"] == "b" * 64
        saved = json.loads((manager.root / "jobs/lesson.json").read_text())
        assert saved["source"] == str(second.resolve())
        assert saved["cacheKey"] == "b" * 64
    finally:
        release_first.set()
        manager.close()


def test_bounded_in_memory_queue_eventually_runs_every_durable_job(tmp_path, monkeypatch):
    manager = StemJobManager(tmp_path / "stems", enabled=True)
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"source")
    calls = []

    def execute(job):
        calls.append(job["taskId"])
        manager._update(job, status="ready")

    monkeypatch.setattr(manager, "_execute", execute)
    manager.activity("practice-tab", True)
    expected = {f"lesson-{index}" for index in range(41)}
    try:
        for task_id in sorted(expected):
            assert manager.ensure(task_id, str(source), core_done=True)["status"] == "queued"
        assert calls == []
        assert manager._queue.maxsize == 32
        assert manager._queue.qsize() <= 32
        assert len(manager._jobs) == 41
        assert len(list((manager.root / "jobs").glob("*.json"))) == 41
        # At least eight jobs must live only in durable state while blocked,
        # rather than being lost when the nonblocking queue insertion is full.
        assert len(manager._queued) <= 33  # one dequeued but practice-blocked
        manager.activity("practice-tab", False)
        _wait(lambda: len(calls) == len(expected), seconds=5)
        _wait(lambda: all(manager.status(task_id)["status"] == "ready" for task_id in expected))
        assert set(calls) == expected
        assert len(calls) == len(set(calls))
        _wait(lambda: not manager._queued and manager._queue.empty())
    finally:
        manager.close()


@pytest.mark.parametrize("change", ["same_path_modified", "different_current_path"])
def test_ready_artifact_rejects_changed_source_identity(tmp_path, change):
    manager = StemJobManager(tmp_path / "stems", enabled=True)
    key, folder = _complete(manager.root / "cache")
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"original-source")
    manager._jobs["lesson"] = {"status": "ready", "cacheKey": key,
                               "source": str(source.resolve()),
                               "sourceStat": manager._source_stat(str(source))}
    assert manager.artifact("lesson", "drums.wav", source=str(source)) == folder / "drums.wav"
    if change == "same_path_modified":
        source.write_bytes(b"different-source-with-new-size")
        current = source
    else:
        current = tmp_path / "new.mp4"
        current.write_bytes(b"original-source")
    with pytest.raises(ValueError, match="source changed"):
        manager.artifact("lesson", "drums.wav", source=str(current))


def test_api_never_serves_old_ready_cache_for_replaced_task_video(tmp_path, monkeypatch):
    from app.main import app
    from app.models.task import AnalysisTask
    from app.routers import stems

    manager = StemJobManager(tmp_path / "stems", enabled=True)
    key, _ = _complete(manager.root / "cache")
    old, current = tmp_path / "old.mp4", tmp_path / "current.mp4"
    old.write_bytes(b"old-source")
    current.write_bytes(b"new-source")
    manager._jobs["lesson"] = {"status": "ready", "cacheKey": key,
                               "source": str(old.resolve()), "sourceStat": manager._source_stat(str(old))}
    task = AnalysisTask(task_id="lesson", status="done", video_path=str(current), bpm=118,
                        beat_times=[.25, .75, 1.25])
    monkeypatch.setattr(stems, "stem_job_manager", manager)
    monkeypatch.setattr(stems.task_manager, "get_status", lambda task_id: task if task_id == "lesson" else None)
    before = task.to_dict()
    client = TestClient(app)
    assert client.get("/api/v1/analysis/lesson/stems/manifest").status_code == 409
    assert client.get("/api/v1/analysis/lesson/stems/files/drums.wav").status_code == 404
    assert task.to_dict() == before


def _rewrite_file_details(folder: Path, name: str):
    """Repair the body receipt so a structural-corruption test reaches its
    intended contract check rather than stopping at an ordinary hash failure.
    """
    manifest_path = folder / "manifest.json"
    manifest = json.loads(manifest_path.read_text())
    path = folder / name
    manifest["files"][name] = {"bytes": path.stat().st_size, "sha256": sha256_file(path)}
    atomic_json(manifest_path, manifest)


@pytest.mark.parametrize("field,value", [
    ("sourceSha256", "b" * 64), ("frameCount", 883), ("duration", .03),
    ("sampleRate", 48000), ("channels", 1), ("sampleFormat", "pcm16"),
])
def test_manifest_rejects_corrupt_timeline_contract_even_on_light_poll(tmp_path, field, value):
    _, folder = _complete(tmp_path / "cache")
    path = folder / "manifest.json"
    manifest = json.loads(path.read_text())
    manifest["timeline"][field] = value
    atomic_json(path, manifest)
    with pytest.raises(ValueError, match="timeline/sample contract"):
        validate_manifest(folder, verify_bodies=False)


@pytest.mark.parametrize("corruption", ["sample_rate", "frame_count", "channels", "subtype"])
def test_manifest_rejects_incorrect_sample_header_even_with_matching_hash(tmp_path, corruption):
    import numpy as np
    import soundfile as sf

    _, folder = _complete(tmp_path / "cache")
    name = "drums.wav"
    audio = np.zeros((880 if corruption == "frame_count" else 882,
                      1 if corruption == "channels" else 2), dtype=np.float32)
    sf.write(folder / name, audio, 48000 if corruption == "sample_rate" else 44100,
             subtype="PCM_16" if corruption == "subtype" else "FLOAT")
    _rewrite_file_details(folder, name)
    with pytest.raises(ValueError, match="sample contract mismatch"):
        validate_manifest(folder)


@pytest.mark.parametrize("corruption", ["min_count", "max_count", "bin_width", "frame_count"])
def test_manifest_rejects_waveform_alignment_corruption_even_with_matching_hash(tmp_path, corruption):
    _, folder = _complete(tmp_path / "cache")
    name = "drums.peaks.json"
    path = folder / name
    peaks = json.loads(path.read_text())
    if corruption == "frame_count":
        peaks["frameCount"] += 1
    elif corruption == "bin_width":
        peaks["levels"][0]["framesPerBin"] = 0
    else:
        peaks["levels"][0]["min" if corruption == "min_count" else "max"].pop()
    atomic_json(path, peaks)
    _rewrite_file_details(folder, name)
    with pytest.raises(ValueError, match="waveform"):
        validate_manifest(folder)
