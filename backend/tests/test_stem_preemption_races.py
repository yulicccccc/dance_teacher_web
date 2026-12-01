"""Deterministic launch/activity races; no model or process is started."""
from __future__ import annotations

from pathlib import Path
import signal
import sys
import threading
from types import SimpleNamespace

import pytest

from app.services import stem_job_manager as worker
from app.services.stem_artifacts import atomic_json


def test_unsupported_coordinator_fails_before_any_inference_spawn(tmp_path, monkeypatch):
    manager = worker.StemJobManager(tmp_path / "stems", enabled=True)
    job = {"taskId": "lesson", "status": "queued", "attempts": 0}
    manager._jobs["lesson"] = job
    monkeypatch.delattr(worker.os, "waitid")
    def forbidden(*_args, **_kwargs):
        raise AssertionError("unsupported coordinator must never spawn inference")
    monkeypatch.setattr(worker.subprocess, "Popen", forbidden)
    manager._execute(job)
    assert job["status"] == "failed"
    assert "原曲不受影响" in job["error"]


@pytest.mark.parametrize("exited", [False, True])
def test_permission_failure_is_only_accepted_for_this_exited_child(tmp_path, monkeypatch, exited):
    manager = worker.StemJobManager(tmp_path, enabled=False)
    process = SimpleNamespace(pid=123456, returncode=None)
    def permission_failure(*_args):
        raise PermissionError("fixture EPERM")
    def wait(*_args, **_kwargs):
        process.returncode = 0
    process.wait = wait
    monkeypatch.setattr(worker.os, "killpg", permission_failure)
    monkeypatch.setattr(worker.os, "waitid", lambda *_args: SimpleNamespace(si_pid=process.pid) if exited else None)
    if exited:
        manager._terminate(process, immediate=True)
        assert process.returncode == 0
    else:
        with pytest.raises(PermissionError):
            manager._terminate(process, immediate=True)
        assert process.returncode is None


def test_launch_fence_cannot_ack_empty_slot_before_process_assignment(tmp_path, monkeypatch):
    manager = worker.StemJobManager(tmp_path / "stems", enabled=True)
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"fixture")
    entered = threading.Event()
    release = threading.Event()

    def entering_execute(job):
        entered.set()
        assert release.wait(2)
        manager._update(job, status="failed", error="fixture finished")

    monkeypatch.setattr(manager, "_execute", entering_execute)
    try:
        manager.ensure("lesson", str(source), core_done=True)
        assert entered.wait(2)
        assert manager._process is None
        assert manager._launching is True
        manager.activity("recording-tab", True)
        assert manager.activity_status() == {
            "pauseRequested": True,
            "pauseAcknowledged": False,
            "recordingProtectionActive": False,
        }
        assert manager.status("lesson")["pauseAcknowledged"] is False
    finally:
        release.set()
        manager.close()


def test_renewed_busy_lease_after_idle_snapshot_does_not_send_cont(tmp_path, monkeypatch):
    manager = worker.StemJobManager(
        tmp_path / "stems", python=Path(sys.executable), model_home=tmp_path, enabled=True,
    )
    source = tmp_path / "teacher.mp4"
    source.write_bytes(b"fixture")
    job = {"taskId": "lesson", "status": "queued", "source": str(source), "attempts": 0}
    manager._jobs["lesson"] = job
    manager.activity("recording-tab", True)
    process = SimpleNamespace(pid=123456, returncode=None)
    signals = []
    guard_calls = 0
    running_calls = 0
    iteration = 0
    renewed_ack = []

    def fake_popen(command, **_kwargs):
        # Exercise normal completion without needing an inference/cache fixture.
        result = Path(command[command.index("--result") + 1])
        atomic_json(result, {"status": "ready", "cacheKey": "a" * 64})
        return process

    def running(_process):
        nonlocal running_calls
        running_calls += 1
        return running_calls <= 2

    def current_guard(*_args):
        nonlocal guard_calls
        guard_calls += 1
        if guard_calls == 2:
            # The coordinator already sampled idle. A new recording request
            # arrives before its resume branch reaches the activity lock.
            manager.activity("recording-tab", True)
            renewed_ack.append(manager.activity_status()["pauseAcknowledged"])
        return True

    def end_iteration(_delay):
        nonlocal iteration
        iteration += 1
        if iteration == 1:
            assert manager.activity_status()["pauseAcknowledged"] is True
            manager.activity("recording-tab", False)
        return False

    def owned_signal(_process, value):
        signals.append(value)
        return True

    def terminate(_process, *, immediate=False):
        process.returncode = 0

    monkeypatch.setattr(worker.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(worker, "guard_is_current", current_guard)
    monkeypatch.setattr(worker, "validate_manifest", lambda *_args: None)
    monkeypatch.setattr(worker.os, "waitid", lambda *_args: SimpleNamespace(si_code=worker.os.CLD_STOPPED))
    monkeypatch.setattr(manager, "_running_unreaped", running)
    monkeypatch.setattr(manager, "_signal_owned", owned_signal)
    monkeypatch.setattr(manager, "_terminate", terminate)
    monkeypatch.setattr(manager._stop, "wait", end_iteration)

    manager._execute(job)

    assert renewed_ack == [True]
    assert signals == [signal.SIGSTOP]
    assert job["status"] == "ready"
    assert manager._process is None
    assert manager._pause_acknowledged is False
