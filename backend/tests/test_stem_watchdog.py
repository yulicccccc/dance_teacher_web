from __future__ import annotations

import builtins
import importlib.util
import json
from pathlib import Path
import signal
import subprocess
from unittest.mock import Mock

import pytest

from app.workers import stem_watchdog as worker


class _Clock:
    def __init__(self) -> None:
        self.now = 100.0
        self.sleeps: list[float] = []
        self.on_sleep = None

    def monotonic(self) -> float:
        return self.now

    def sleep(self, delay: float) -> None:
        self.now += delay
        self.sleeps.append(delay)
        if self.on_sleep:
            self.on_sleep()


@pytest.fixture
def context(tmp_path: Path, monkeypatch):
    clock = _Clock()
    monkeypatch.setattr(worker.time, "monotonic", clock.monotonic)
    monkeypatch.setattr(worker.time, "sleep", clock.sleep)
    control, ready = tmp_path / "control.json", tmp_path / "guard.json"
    control.write_text(json.dumps({"nonce": "session", "ownerUntilMonotonic": 103.0}))
    return control, ready, clock


def _write(path: Path, value) -> None:
    path.write_text(json.dumps(value), encoding="utf-8")


@pytest.mark.parametrize("until", [100.001, 103.0, 103.5])
def test_valid_controller_lease_has_bounded_future_lifetime(context, until):
    control, _, _ = context
    expected = {"nonce": "session", "ownerUntilMonotonic": until}
    _write(control, expected)
    assert worker.read_lease(control, "session") == expected


@pytest.mark.parametrize("until", [0, 99.99, 100, 103.50001, float("nan"), float("inf"), -float("inf")])
def test_expired_nonfinite_and_excessively_future_lease_rejected(context, until):
    control, _, _ = context
    _write(control, {"nonce": "session", "ownerUntilMonotonic": until})
    with pytest.raises(ValueError, match="Expired/invalid"):
        worker.read_lease(control, "session")


@pytest.mark.parametrize("change", [{"nonce": "another"}, {"nonce": None}, {"cancelled": True}])
def test_wrong_nonce_or_cancelled_lease_cannot_authorize_work(context, change):
    control, _, _ = context
    _write(control, {"nonce": "session", "ownerUntilMonotonic": 103, **change})
    with pytest.raises(ValueError, match="Expired/invalid"):
        worker.read_lease(control, "session")


@pytest.mark.parametrize("body", ["{bad-json", "[]", "null", '"text"', "{}", '{"ownerUntilMonotonic": null}'])
def test_malformed_lease_rejected(context, body):
    control, _, _ = context
    control.write_text(body)
    with pytest.raises((ValueError, KeyError, TypeError, AttributeError)):
        worker.read_lease(control, "session")


def test_missing_and_oversized_lease_rejected_before_processing(context):
    control, _, _ = context
    control.write_text(" " * 4097)
    with pytest.raises(ValueError, match="Oversized"):
        worker.read_lease(control, "session")
    control.unlink()
    with pytest.raises(FileNotFoundError):
        worker.read_lease(control, "session")


def _guard(**change) -> dict:
    return {"nonce": "session", "workerPid": 1234, "guardPid": 5678,
            "heartbeatMonotonic": 100.0, **change}


@pytest.mark.parametrize("heartbeat", [100, 99.999, 98.00001])
def test_current_guard_requires_recent_matching_identity(context, heartbeat):
    _, ready, _ = context
    _write(ready, _guard(heartbeatMonotonic=heartbeat))
    assert worker.guard_is_current(ready, "session", 1234) is True


@pytest.mark.parametrize("change", [
    {"nonce": "different"}, {"workerPid": 4321}, {"guardPid": 1234},
    {"guardPid": 1}, {"guardPid": 0}, {"guardPid": -2}, {"guardPid": True},
    {"guardPid": "5678"}, {"guardPid": 5678.5}, {"guardPid": None},
    {"heartbeatMonotonic": 98}, {"heartbeatMonotonic": 97.99},
    {"heartbeatMonotonic": 100.001}, {"heartbeatMonotonic": float("nan")},
    {"heartbeatMonotonic": float("inf")}, {"heartbeatMonotonic": None},
    {"heartbeatMonotonic": {}},
])
def test_stale_future_or_invalid_guard_cannot_allow_preemption(context, change):
    _, ready, _ = context
    _write(ready, _guard(**change))
    assert worker.guard_is_current(ready, "session", 1234) is False


@pytest.mark.parametrize("body", ["{bad", "null", "[]", '"text"', "{}", " " * 4097])
def test_malformed_or_oversized_guard_fails_closed(context, body):
    _, ready, _ = context
    ready.write_text(body)
    assert worker.guard_is_current(ready, "session", 1234) is False


def test_missing_guard_fails_closed(context):
    _, ready, _ = context
    assert worker.guard_is_current(ready, "session", 1234) is False


def _watch_os(monkeypatch, parent=1234):
    monkeypatch.setattr(worker.os, "getppid", lambda: parent)
    monkeypatch.setattr(worker.os, "getpgrp", lambda: 5678)
    monkeypatch.setattr(worker.os, "getpid", lambda: 5678)
    killpg = Mock()
    monkeypatch.setattr(worker.os, "killpg", killpg)
    return killpg


@pytest.mark.parametrize("worker_pid,group", [(0, 5678), (1, 5678), (-1, 5678), (1234, 1234)])
def test_watch_rejects_unsafe_worker_identity_or_shared_group(context, monkeypatch, worker_pid, group):
    control, ready, _ = context
    killpg = _watch_os(monkeypatch)
    monkeypatch.setattr(worker.os, "getpgrp", lambda: group)
    with pytest.raises(ValueError, match="outside"):
        worker.watch(control, ready, "session", worker_pid)
    killpg.assert_not_called()
    assert not ready.exists()


def test_watch_renews_ready_until_parent_exits_without_signals(context, monkeypatch):
    control, ready, clock = context
    killpg = _watch_os(monkeypatch)
    clock.on_sleep = lambda: monkeypatch.setattr(worker.os, "getppid", lambda: 1)
    assert worker.watch(control, ready, "session", 1234) == 0
    assert json.loads(ready.read_text()) == _guard(guardPid=5678)
    assert clock.sleeps == [.25]
    killpg.assert_not_called()


def test_watch_does_not_read_lease_or_signal_if_parent_already_gone(context, monkeypatch):
    control, ready, _ = context
    control.unlink()
    killpg = _watch_os(monkeypatch, parent=4321)
    assert worker.watch(control, ready, "session", 1234) == 0
    killpg.assert_not_called()
    assert not ready.exists()


@pytest.mark.parametrize("body", ["{bad", "[]", "null", "{}", " " * 4097,
                                  '{"nonce":"wrong","ownerUntilMonotonic":103}',
                                  '{"nonce":"session","ownerUntilMonotonic":100}'])
def test_watch_fails_closed_and_kills_only_owned_parent_group(context, monkeypatch, body):
    control, ready, clock = context
    control.write_text(body)
    killpg = _watch_os(monkeypatch)
    assert worker.watch(control, ready, "session", 1234) == 1
    killpg.assert_called_once_with(1234, signal.SIGKILL)
    assert not ready.exists()
    assert clock.sleeps == []


def test_parent_identity_rechecked_before_kill_after_lease_failure(context, monkeypatch):
    control, ready, _ = context
    killpg = _watch_os(monkeypatch)
    monkeypatch.setattr(worker.os, "getppid", Mock(side_effect=[1234, 4321]))
    control.unlink()
    assert worker.watch(control, ready, "session", 1234) == 1
    killpg.assert_not_called()


def test_watch_missing_parent_group_is_a_handled_race(context, monkeypatch):
    control, ready, _ = context
    control.unlink()
    killpg = _watch_os(monkeypatch)
    killpg.side_effect = ProcessLookupError()
    assert worker.watch(control, ready, "session", 1234) == 1
    killpg.assert_called_once_with(1234, signal.SIGKILL)


@pytest.fixture
def helper(context, monkeypatch):
    control, ready, clock = context
    monkeypatch.setattr(worker.os, "getpid", lambda: 1234)
    monkeypatch.setattr(worker.os, "getpgrp", lambda: 1234)
    process = Mock()
    process.poll.return_value = None
    popen = Mock(return_value=process)
    monkeypatch.setattr(worker.subprocess, "Popen", popen)
    return worker.WorkerWatchdog(control, ready, "session"), process, popen, clock


def test_helper_requires_valid_lease_before_starting_process(helper, monkeypatch):
    instance, _, popen, _ = helper
    instance.control.unlink()
    with pytest.raises(FileNotFoundError):
        instance.__enter__()
    popen.assert_not_called()


def test_helper_requires_own_worker_group_before_starting(helper, monkeypatch):
    instance, _, popen, _ = helper
    monkeypatch.setattr(worker.os, "getpgrp", lambda: 4321)
    with pytest.raises(RuntimeError, match="dedicated process group"):
        instance.__enter__()
    popen.assert_not_called()


@pytest.mark.parametrize("capability", ["killpg", "getpgrp", "getppid"])
def test_helper_requires_posix_process_group_capability(helper, monkeypatch, capability):
    instance, _, popen, _ = helper
    monkeypatch.delattr(worker.os, capability)
    with pytest.raises(RuntimeError, match="process-group"):
        instance.__enter__()
    popen.assert_not_called()


def test_helper_waits_for_authenticated_ready_before_returning(helper, monkeypatch):
    instance, process, popen, clock = helper
    readiness = Mock(side_effect=[False, True])
    monkeypatch.setattr(worker, "guard_is_current", readiness)
    assert instance.__enter__() is instance
    assert clock.sleeps == [.01]
    args, kwargs = popen.call_args
    assert args[0] == [worker.sys.executable, "-m", "app.workers.stem_watchdog", "--control",
                       str(instance.control), "--ready", str(instance.ready), "--nonce", "session",
                       "--worker-pid", "1234"]
    assert kwargs == {"stdin": subprocess.DEVNULL, "close_fds": True, "start_new_session": True}
    readiness.assert_called_with(instance.ready, "session", 1234)
    process.terminate.assert_not_called()


def test_isolated_model_python_need_not_expose_coordinator_waitid(helper, monkeypatch):
    instance, _, popen, _ = helper
    monkeypatch.delattr(worker.os, "waitid", raising=False)
    monkeypatch.setattr(worker, "guard_is_current", lambda *_: True)
    assert instance.__enter__() is instance
    popen.assert_called_once()


def test_helper_readiness_timeout_is_bounded_and_keeps_exit_gap_guard(helper, monkeypatch):
    instance, process, _, clock = helper
    monkeypatch.setattr(worker, "guard_is_current", lambda *_: False)
    with pytest.raises(RuntimeError, match="did not become ready"):
        instance.__enter__()
    assert 5 <= clock.now - 100 < 5.02
    process.terminate.assert_not_called()
    process.kill.assert_not_called()
    process.wait.assert_not_called()


def test_helper_early_exit_never_authorizes_work_or_signals_dead_process(helper, monkeypatch):
    instance, process, _, clock = helper
    process.poll.return_value = 1
    guard = Mock()
    monkeypatch.setattr(worker, "guard_is_current", guard)
    with pytest.raises(RuntimeError, match="did not become ready"):
        instance.__enter__()
    guard.assert_not_called()
    process.terminate.assert_not_called()
    assert clock.sleeps == []


def test_helper_cleanup_keeps_guard_alive_until_real_parent_exit(helper):
    instance, process, _, _ = helper
    instance.process = process
    assert instance.__exit__(None, None, None) is False
    process.terminate.assert_not_called()
    process.wait.assert_not_called()
    process.kill.assert_not_called()


def test_helper_cleanup_never_waits_for_guard_or_suppresses_worker_error(helper):
    instance, process, _, _ = helper
    instance.process = process
    error = RuntimeError("worker failed")
    assert instance.__exit__(RuntimeError, error, None) is False
    process.terminate.assert_not_called()
    process.kill.assert_not_called()
    process.wait.assert_not_called()


def test_helper_cleanup_without_started_process_is_safe(helper):
    instance, process, _, _ = helper
    instance.__exit__(None, None, None)
    process.terminate.assert_not_called()


def test_watchdog_import_has_no_inference_dependencies(context, monkeypatch):
    real_import = builtins.__import__
    forbidden: list[str] = []

    def guarded_import(name, *args, **kwargs):
        if name.split(".")[0] in ("torch", "demucs", "numpy", "soundfile"):
            forbidden.append(name)
            raise AssertionError("watchdog must not load inference dependencies")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", guarded_import)
    spec = importlib.util.spec_from_file_location("isolated_stem_watchdog_test", worker.__file__)
    assert spec is not None and spec.loader is not None
    isolated = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(isolated)
    control, _, _ = context
    assert isolated.read_lease(control, "session")["nonce"] == "session"
    assert forbidden == []
