"""Real POSIX process correctness tests; no Torch, camera or teacher media."""
from __future__ import annotations

import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import threading
import time

import pytest

from app.services.stem_artifacts import atomic_json
from app.services.stem_job_manager import StemJobManager

BACKEND = Path(__file__).resolve().parents[1]
PROBE = BACKEND / "tests/fixtures/stem_worker_probe.py"
pytestmark = pytest.mark.skipif(not hasattr(os, "waitid"), reason="POSIX waitid required")


def _wait(predicate, seconds=5):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        if predicate():
            return
        time.sleep(.01)
    assert predicate()


def _value(path, key):
    try:
        return json.loads(path.read_text()).get(key)
    except (OSError, ValueError):
        return None


def _live(pid):
    result = subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True)
    return bool(result.stdout.strip()) and not result.stdout.strip().startswith("Z")


@pytest.fixture
def running_manager(tmp_path, monkeypatch):
    from app.services import stem_job_manager as module
    original_popen = subprocess.Popen
    children = []

    def owned_probe(command, **kwargs):
        if "app.workers.stem_separator" in command:
            # Replace only this fixture's isolated owned worker. Do not alter
            # production modules, the app process, any real model or camera.
            options = ["--control", "--watchdog-ready", "--attempt-nonce", "--parent-pid"]
            command = [sys.executable, str(PROBE)] + [item for option in options
                        for item in (option, command[command.index(option) + 1])]
            process = original_popen(command, **kwargs)
            children.append(process)
            return process
        return original_popen(command, **kwargs)

    monkeypatch.setattr(module.subprocess, "Popen", owned_probe)
    model_home = tmp_path / "models"
    model_home.mkdir()
    source = tmp_path / "fixture.media"
    source.write_bytes(b"not-media-no-inference")
    manager = StemJobManager(tmp_path / "stems", python=Path(sys.executable),
                             model_home=model_home, enabled=True)
    try:
        yield manager, source, children
    finally:
        manager.close()
        for child in children:
            manager._terminate(child, immediate=True)


def _started(manager, source):
    manager.ensure("fixture", str(source), core_done=True)
    _wait(lambda: manager.status("fixture")["status"] == "separating")
    folder = next((manager.root / "work").iterdir())
    _wait(lambda: _value(folder / "probe.json", "counter") is not None)
    return folder


def test_real_stop_ack_keeps_counter_frozen_and_resumes_same_process(running_manager):
    manager, source, children = running_manager
    folder = _started(manager, source)
    worker = children[0]
    for _ in range(3):
        manager.activity("recording", True)
        _wait(lambda: manager.activity_status()["pauseAcknowledged"])
        counter = _value(folder / "probe.json", "counter")
        time.sleep(.3)
        manager.activity("recording", True)  # renewal must not resume
        time.sleep(.3)
        assert _value(folder / "probe.json", "counter") == counter
        assert worker.returncode is None
        manager.activity("recording", False)
        _wait(lambda: _value(folder / "probe.json", "counter") > counter)


def test_real_recording_stop_remains_frozen_after_heartbeat_expiry(running_manager):
    manager, source, children = running_manager
    folder = _started(manager, source)
    manager.activity("recording-tab", True, recording=True)
    _wait(lambda: manager.activity_status()["pauseAcknowledged"])
    counter = _value(folder / "probe.json", "counter")
    with manager._lock:
        manager._activity["recording-tab"] = time.monotonic() - 3600
    time.sleep(.3)
    assert manager.activity_status()["recordingProtectionActive"] is True
    assert _value(folder / "probe.json", "counter") == counter
    assert children[0].returncode is None
    manager.activity("recording-tab", False)
    _wait(lambda: _value(folder / "probe.json", "counter") > counter)
    assert len(children) == 1  # no repeated inference/spawn to simulate pause


def test_busy_before_launch_and_multiple_clients(running_manager):
    manager, source, children = running_manager
    manager.activity("tab1", True)
    manager.ensure("fixture", str(source), core_done=True)
    assert manager.activity_status()["pauseAcknowledged"]
    time.sleep(.3)
    assert not children
    manager.activity("tab1", False)
    folder = _started(manager, source)
    manager.activity("tab1", True)
    _wait(lambda: manager.activity_status()["pauseAcknowledged"])
    manager.activity("tab2", True)
    manager.activity("tab1", False)
    counter = _value(folder / "probe.json", "counter")
    time.sleep(.3)
    assert manager.activity_status()["pauseAcknowledged"]
    assert _value(folder / "probe.json", "counter") == counter
    manager.activity("tab2", False)
    _wait(lambda: _value(folder / "probe.json", "counter") > counter)


def test_watchdog_death_while_stopped_fails_closed_releasing_lock(running_manager):
    manager, source, children = running_manager
    folder = _started(manager, source)
    manager.activity("recording", True)
    _wait(lambda: manager.activity_status()["pauseAcknowledged"])
    guard_pid = _value(folder / "watchdog.json", "guardPid")
    os.kill(guard_pid, signal.SIGKILL)  # exact helper created by this fixture
    _wait(lambda: manager.status("fixture")["status"] == "failed")
    assert children[0].returncode is not None
    with (folder / "fixture.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)


def test_concurrent_close_reaps_once_without_stale_group_signals(running_manager):
    manager, source, children = running_manager
    folder = _started(manager, source)
    guard_pid = _value(folder / "watchdog.json", "guardPid")
    manager.activity("recording", True)
    _wait(lambda: manager.activity_status()["pauseAcknowledged"])
    threads = [threading.Thread(target=manager.close) for _ in range(3)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(6)
        assert not thread.is_alive()
    assert children[0].returncode is not None
    _wait(lambda: not _live(guard_pid))
    assert manager.status("fixture")["status"] == "queued"


def test_coordinator_sigkill_during_stop_does_not_orphan_held_lock(tmp_path):
    control, ready = tmp_path / "control.json", tmp_path / "watchdog.json"
    environment = dict(os.environ, PYTHONPATH=str(BACKEND))
    parent = subprocess.Popen([sys.executable, str(PROBE), "--coordinator", "--control", str(control),
                               "--watchdog-ready", str(ready), "--attempt-nonce", "fixture-only",
                               "--parent-pid", str(os.getpid())], env=environment,
                              start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    worker_pid = guard_pid = None
    try:
        _wait(lambda: _value(tmp_path / "probe.json", "counter") is not None)
        worker_pid = _value(tmp_path / "worker.json", "pid")
        guard_pid = _value(ready, "guardPid")
        os.killpg(worker_pid, signal.SIGSTOP)
        time.sleep(.1)
        os.killpg(parent.pid, signal.SIGKILL)
        parent.wait(timeout=3)
        _wait(lambda: not _live(worker_pid), seconds=5)
        _wait(lambda: not _live(guard_pid))
        with (tmp_path / "fixture.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    finally:
        if parent.returncode is None:
            os.killpg(parent.pid, signal.SIGKILL)
            parent.wait(timeout=3)
        # On assertion failure, only signal a still-live, identifiable fixture;
        # never a bare recycled PID or any user application process.
        if worker_pid and _live(worker_pid):
            command = subprocess.run(["ps", "-o", "command=", "-p", str(worker_pid)],
                                     capture_output=True, text=True).stdout
            if str(control) in command and str(PROBE) in command:
                os.killpg(worker_pid, signal.SIGKILL)


def test_leader_exit_retains_owned_group_until_descendant_cleanup(tmp_path):
    # Exited group leader retains its PID until Popen.wait. Its child must be
    # killed *before* the leader is reaped, including an already-stopped child.
    command = [sys.executable, "-c",
               "import subprocess,sys,time; p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)']); print(p.pid,flush=True)"]
    process = subprocess.Popen(command, start_new_session=True, stdout=subprocess.PIPE, text=True)
    manager = StemJobManager(tmp_path, enabled=False)
    child_pid = int(process.stdout.readline())
    try:
        _wait(lambda: not manager._running_unreaped(process))
        assert process.returncode is None
        os.kill(child_pid, signal.SIGSTOP)
        manager._terminate(process, immediate=True)
        assert process.returncode == 0
        _wait(lambda: not _live(child_pid))
    finally:
        manager._terminate(process, immediate=True)
        process.stdout.close()


def test_empty_exited_group_is_reaped_without_macos_eperm_failure(tmp_path):
    process = subprocess.Popen([sys.executable, "-c", "pass"], start_new_session=True)
    manager = StemJobManager(tmp_path, enabled=False)
    try:
        _wait(lambda: not manager._running_unreaped(process))
        assert process.returncode is None
        manager._terminate(process, immediate=True)
        assert process.returncode == 0
    finally:
        manager._terminate(process, immediate=True)
