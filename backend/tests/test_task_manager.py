"""Tests for app.services.task_manager — state machine, retry, recompute."""
from __future__ import annotations

import json
import time

import pytest

from app.services import task_manager as tm_mod
from app.services.task_manager import RhythmConflictError, TaskManager

# A clean 8s / 16-beat grid (120 BPM) used by the pipeline mock.
FAKE_BEATS = [round(i * 0.5, 4) for i in range(16)]
FAKE_DURATION = 8.0


def _wait_for(tm: TaskManager, task_id: str, states, timeout: float = 3.0) -> str:
    deadline = time.time() + timeout
    while time.time() < deadline:
        st = tm.get_status(task_id)
        if st is None:
            return "missing"
        if st.status in states:
            return st.status
        time.sleep(0.02)
    return tm.get_status(task_id).status


def test_pipeline_runs_to_done(tmp_path, monkeypatch):
    """queued -> extracting -> beat_detecting -> segmenting -> done."""
    monkeypatch.setattr(tm_mod, "extract", lambda vp: "/tmp/fake.wav")
    monkeypatch.setattr(
        tm_mod, "detect", lambda wp: (120.0, 0.9, list(FAKE_BEATS), FAKE_DURATION)
    )
    tm = TaskManager(tasks_dir=str(tmp_path))
    tid = tm.create_task(video_name="dance.mp4")

    final = _wait_for(tm, tid, ("done", "failed"))
    assert final == "done"
    task = tm.get_status(tid)
    assert task.progress == 100
    assert task.bpm == 120.0
    assert len(task.segments) == 2
    assert task.segments[0].index == 1


def test_pipeline_uses_stream_prepared_video(tmp_path, monkeypatch):
    used_paths: list[str] = []
    monkeypatch.setattr(
        tm_mod, "prepare_for_streaming", lambda vp: "/tmp/dance.stream.mp4"
    )
    monkeypatch.setattr(
        tm_mod, "extract", lambda vp: used_paths.append(vp) or "/tmp/fake.wav"
    )
    monkeypatch.setattr(
        tm_mod, "detect", lambda wp: (120.0, 0.9, list(FAKE_BEATS), FAKE_DURATION)
    )
    tm = TaskManager(tasks_dir=str(tmp_path))
    tid = tm.create_task(video_name="dance.mov", video_path="/tmp/dance.mov")

    assert _wait_for(tm, tid, ("done", "failed")) == "done"
    assert used_paths == ["/tmp/dance.stream.mp4"]
    assert tm.get_status(tid).video_path == "/tmp/dance.stream.mp4"


def test_pipeline_failure_sets_failed(tmp_path, monkeypatch):
    monkeypatch.setattr(tm_mod, "extract", lambda vp: (_ for _ in ()).throw(RuntimeError("ffmpeg boom")))
    tm = TaskManager(tasks_dir=str(tmp_path))
    tid = tm.create_task(video_name="bad.mp4")
    final = _wait_for(tm, tid, ("done", "failed"))
    assert final == "failed"
    assert tm.get_status(tid).error is not None


def test_retry_resets_state(tmp_path, monkeypatch):
    """retry() returns True and resets status/progress/error synchronously."""
    monkeypatch.setattr(tm_mod.TaskManager, "_run_pipeline", lambda self, tid: None)
    tm = TaskManager(tasks_dir=str(tmp_path))
    tid = tm.create_task(video_name="a.mp4")
    t = tm.get_status(tid)
    t.status = "failed"
    t.error = "boom"
    t.progress = 0

    assert tm.retry(tid) is True
    reset = tm.get_status(tid)
    assert reset.status == "queued"
    assert reset.progress == 0
    assert reset.error is None


def test_retry_unknown_task_returns_false(tmp_path):
    tm = TaskManager(tasks_dir=str(tmp_path))
    assert tm.retry("does-not-exist") is False


def test_get_status_unknown_returns_none(tmp_path):
    tm = TaskManager(tasks_dir=str(tmp_path))
    assert tm.get_status("nope") is None


def test_recompute_fixed120(tmp_path, monkeypatch):
    # No-op the background pipeline so create_task can't race recompute.
    monkeypatch.setattr(TaskManager, "_run_pipeline", lambda self, tid: None)
    tm = TaskManager(tasks_dir=str(tmp_path))
    tid = tm.create_task(video_name="x.mp4")
    tm.get_status(tid).status = "done"
    tm.get_status(tid).duration = FAKE_DURATION

    res = tm.recompute(tid, "fixed120")
    assert res.status == "done"
    assert res.progress == 100
    assert res.bpm == 120.0
    assert res.confidence == 1.0
    # The t=8.0 boundary is not emitted as a zero-length third phrase.
    assert len(res.segments) == 2
    assert res.segments[0].index == 1
    assert res.segments[0].startTime == 0.0
    assert len(res.segments[0].beats) == 8
    assert len(res.segments[1].beats) == 8
    assert res.segments[0].type == "dance"
    assert res.segments[1].type == "dance"


def test_recompute_manual_first_beat(tmp_path, monkeypatch):
    monkeypatch.setattr(TaskManager, "_run_pipeline", lambda self, tid: None)
    tm = TaskManager(tasks_dir=str(tmp_path))
    tid = tm.create_task(video_name="x.mp4")
    t = tm.get_status(tid)
    t.status = "done"
    t.duration = FAKE_DURATION
    t.bpm = 120.0

    res = tm.recompute(tid, "manual_first_beat", 1.0)
    assert res.status == "done"
    # The pre-roll belongs to the first phrase; the t=8 boundary is excluded.
    assert len(res.segments) == 2
    assert res.segments[0].startTime == 0.0
    assert len(res.segments[0].beats) == 8
    assert len(res.segments[1].beats) == 6
    assert res.segments[-1].endTime == FAKE_DURATION


def test_recompute_manual_requires_first_beat(tmp_path, monkeypatch):
    monkeypatch.setattr(TaskManager, "_run_pipeline", lambda self, tid: None)
    tm = TaskManager(tasks_dir=str(tmp_path))
    tid = tm.create_task(video_name="x.mp4")
    tm.get_status(tid).status = "done"
    tm.get_status(tid).duration = FAKE_DURATION
    with pytest.raises(ValueError):
        tm.recompute(tid, "manual_first_beat")  # missing firstBeatTime


@pytest.mark.parametrize("first_beat", [-1, FAKE_DURATION, FAKE_DURATION + 1, float("nan"), FAKE_DURATION - 0.00001])
def test_invalid_first_beat_does_not_overwrite_saved_grid(tmp_path, monkeypatch, first_beat):
    monkeypatch.setattr(TaskManager, "_run_pipeline", lambda *args: None)
    manager = TaskManager(tasks_dir=str(tmp_path))
    tid = manager.create_task(video_name="fixture.mp4")
    manager.get_status(tid).status = "done"
    manager.get_status(tid).duration = FAKE_DURATION
    before = manager.recompute(tid, "fixed120").to_dict()

    with pytest.raises(ValueError):
        manager.recompute(tid, "manual_first_beat", first_beat)

    assert manager.get_status(tid).to_dict() == before
    assert TaskManager(tasks_dir=str(tmp_path)).get_status(tid).to_dict() == before


def test_recompute_unknown_task_returns_none(tmp_path):
    tm = TaskManager(tasks_dir=str(tmp_path))
    assert tm.recompute("nope", "fixed120") is None


def test_recompute_persists_to_disk(tmp_path, monkeypatch):
    monkeypatch.setattr(TaskManager, "_run_pipeline", lambda self, tid: None)
    tm = TaskManager(tasks_dir=str(tmp_path))
    tid = tm.create_task(video_name="x.mp4")
    tm.get_status(tid).status = "done"
    tm.get_status(tid).duration = FAKE_DURATION
    tm.recompute(tid, "fixed120")
    # A fresh manager should load the recomputed result back from JSON.
    tm2 = TaskManager(tasks_dir=str(tmp_path))
    reloaded = tm2.get_status(tid)
    assert reloaded is not None
    assert reloaded.status == "done"
    assert len(reloaded.segments) == 2


def test_rhythm_undo_restores_exact_previous_grid_after_restart(tmp_path, monkeypatch):
    monkeypatch.setattr(tm_mod, "extract", lambda vp: "/tmp/fake.wav")
    monkeypatch.setattr(tm_mod, "detect", lambda wp: (118.0, 0.51, list(FAKE_BEATS), FAKE_DURATION))
    manager = TaskManager(tasks_dir=str(tmp_path))
    tid = manager.create_task(video_name="fixture.mp4")
    assert _wait_for(manager, tid, ("done", "failed")) == "done"
    baseline = manager.get_status(tid).to_dict()
    edited = manager.recompute(tid, "fixedBpm", bpm=92, expected_revision=None)
    assert edited.to_result().can_undo_rhythm
    assert edited.rhythm_revision and edited.bpm == 92
    with pytest.raises(RhythmConflictError):
        manager.recompute(tid, "fixed120", expected_revision=None)
    reloaded = TaskManager(tasks_dir=str(tmp_path))
    with pytest.raises(RhythmConflictError):
        reloaded.undo_recompute(tid, "old-token")
    assert reloaded.get_status(tid).to_dict() == edited.to_dict()
    restored = reloaded.undo_recompute(tid, edited.rhythm_revision)
    assert restored.to_dict() == {**baseline, "rhythm_revision": restored.rhythm_revision}
    assert restored.rhythm_revision != edited.rhythm_revision
    assert not restored.to_result().can_undo_rhythm
    with pytest.raises(RhythmConflictError):
        reloaded.undo_recompute(tid, restored.rhythm_revision)
    assert TaskManager(tasks_dir=str(tmp_path)).get_status(tid).to_dict() == restored.to_dict()


def test_unsaved_rhythm_undo_does_not_publish_or_consume_checkpoint(tmp_path, monkeypatch):
    monkeypatch.setattr(tm_mod, "extract", lambda vp: "/tmp/fake.wav")
    monkeypatch.setattr(tm_mod, "detect", lambda wp: (120.0, 0.9, list(FAKE_BEATS), FAKE_DURATION))
    manager = TaskManager(tasks_dir=str(tmp_path))
    tid = manager.create_task(video_name="fixture.mp4")
    assert _wait_for(manager, tid, ("done", "failed")) == "done"
    edited = manager.recompute(tid, "fixedBpm", bpm=92)
    def fail_write(*args):
        raise OSError("disk full")
    monkeypatch.setattr(tm_mod.os, "replace", fail_write)
    with pytest.raises(OSError, match="disk full"):
        manager.undo_recompute(tid, edited.rhythm_revision)
    assert manager.get_status(tid).to_dict() == edited.to_dict()
    assert TaskManager(tasks_dir=str(tmp_path)).get_status(tid).to_dict() == edited.to_dict()


def _persist_media_task(tasks_dir, video_path=None, wav_path=None):
    tasks_dir.mkdir(parents=True, exist_ok=True)
    path = tasks_dir / "saved.json"
    path.write_text(
        json.dumps({
            "task_id": "saved", "status": "done", "bpm": 118.0,
            "video_path": video_path, "wav_path": wav_path,
        }),
        encoding="utf-8",
    )
    return path


def test_load_resolves_legacy_docker_media_without_rewriting_metadata(tmp_path):
    data_root = tmp_path / "data"
    uploads = data_root / "uploads"
    wav = data_root / "wav"
    uploads.mkdir(parents=True)
    wav.mkdir()
    video = uploads / "dance.stream.mp4"
    audio = wav / "dance.wav"
    video.write_bytes(b"video")
    audio.write_bytes(b"audio")
    task_path = _persist_media_task(
        data_root / "tasks", "/app/data/uploads/dance.stream.mp4",
        "/app/data/wav/dance.wav",
    )
    original_metadata = task_path.read_bytes()

    loaded = TaskManager(tasks_dir=str(data_root / "tasks")).get_status("saved")

    assert loaded.video_path == str(video)
    assert loaded.wav_path == str(audio)
    assert loaded.bpm == 118.0
    assert task_path.read_bytes() == original_metadata


@pytest.mark.parametrize("stored_path", [
    "/app/data/uploads/missing.mp4",
    "/another/data/uploads/dance.mp4",
    "/app/data/uploads-other/dance.mp4",
    "/app/data/wav/dance.mp4",
    "/app/data/uploads/../dance.mp4",
    "/app/data/uploads/nested/../../dance.mp4",
    "/app/data/uploads//dance.mp4",
    "/app/data/uploads/./dance.mp4",
    None,
])
def test_load_does_not_adopt_missing_non_docker_or_unsafe_paths(tmp_path, stored_path):
    uploads = tmp_path / "uploads"
    uploads.mkdir()
    (uploads / "dance.mp4").write_bytes(b"video")
    (tmp_path / "dance.mp4").write_bytes(b"outside uploads")
    _persist_media_task(tmp_path / "tasks", stored_path)

    loaded = TaskManager(tasks_dir=str(tmp_path / "tasks")).get_status("saved")

    assert loaded.video_path == stored_path


def test_load_preserves_existing_native_media_paths(tmp_path):
    native = tmp_path / "existing.mp4"
    native.write_bytes(b"video")
    _persist_media_task(tmp_path / "tasks", str(native))

    loaded = TaskManager(tasks_dir=str(tmp_path / "tasks")).get_status("saved")

    assert loaded.video_path == str(native)


def test_load_does_not_adopt_a_directory_as_media(tmp_path):
    (tmp_path / "uploads" / "dance.mp4").mkdir(parents=True)
    stored = "/app/data/uploads/dance.mp4"
    _persist_media_task(tmp_path / "tasks", stored)

    loaded = TaskManager(tasks_dir=str(tmp_path / "tasks")).get_status("saved")

    assert loaded.video_path == stored


def test_load_preserves_existing_container_media_path(tmp_path, monkeypatch):
    stored = "/app/data/uploads/dance.mp4"
    uploads = tmp_path / "uploads"
    uploads.mkdir()
    (uploads / "dance.mp4").write_bytes(b"local fallback")
    _persist_media_task(tmp_path / "tasks", stored)
    original_isfile = tm_mod.os.path.isfile
    monkeypatch.setattr(
        tm_mod.os.path, "isfile", lambda path: path == stored or original_isfile(path)
    )

    loaded = TaskManager(tasks_dir=str(tmp_path / "tasks")).get_status("saved")

    assert loaded.video_path == stored


@pytest.mark.parametrize("escape_kind", ["file", "directory"])
def test_load_rejects_symlink_escape(tmp_path, escape_kind):
    data_root = tmp_path / "data"
    outside = tmp_path / "outside"
    outside.mkdir()
    external = outside / "dance.mp4"
    external.write_bytes(b"outside data root")
    uploads = data_root / "uploads"
    data_root.mkdir()
    if escape_kind == "directory":
        uploads.symlink_to(outside, target_is_directory=True)
    else:
        uploads.mkdir()
        (uploads / "dance.mp4").symlink_to(external)
    stored = "/app/data/uploads/dance.mp4"
    _persist_media_task(data_root / "tasks", stored)

    loaded = TaskManager(tasks_dir=str(data_root / "tasks")).get_status("saved")

    assert loaded.video_path == stored
