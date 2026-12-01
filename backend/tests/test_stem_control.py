from __future__ import annotations

import builtins
import importlib.util
import json
from pathlib import Path

import pytest

from app.workers import stem_control as worker


class _Clock:
    def __init__(self) -> None:
        self.now = 100.0
        self.sleeps: list[float] = []
        self.advance: float | None = None
        self.on_sleep = None

    def monotonic(self) -> float:
        return self.now

    def sleep(self, delay: float) -> None:
        self.sleeps.append(delay)
        self.now += delay if self.advance is None else self.advance
        if self.on_sleep is not None:
            self.on_sleep()


@pytest.fixture
def control(tmp_path: Path, monkeypatch):
    clock = _Clock()
    monkeypatch.setattr(worker.time, "monotonic", clock.monotonic)
    monkeypatch.setattr(worker.time, "sleep", clock.sleep)
    monkeypatch.setattr(worker.os, "getppid", lambda: 1234)
    command = tmp_path / "control.json"
    command.write_text(json.dumps({"holdUntilMonotonic": 0}), encoding="utf-8")
    instance = worker.WorkerControl(command, tmp_path / "progress.json", 1234)
    return instance, clock


def _write_command(control, value) -> None:
    control.path.write_text(json.dumps(value), encoding="utf-8")


@pytest.mark.parametrize("until", [0, 99.9, 100])
def test_expired_or_zero_lease_continues_without_sleep(control, until: float):
    instance, clock = control
    _write_command(instance, {"holdUntilMonotonic": until})
    instance.check("separating")
    assert clock.sleeps == []
    assert json.loads(instance.progress.read_text()) == {
        "status": "separating", "pausedForPractice": False,
    }


def test_pause_acknowledged_once_then_cleared_after_expiration(control, monkeypatch):
    instance, clock = control
    _write_command(instance, {"holdUntilMonotonic": 100.6})
    writes: list[dict] = []
    real_atomic_json = worker.atomic_json

    def capture(path, value):
        writes.append(dict(value))
        real_atomic_json(path, value)

    monkeypatch.setattr(worker, "atomic_json", capture)
    instance.check("waveforming")
    assert writes == [
        {"status": "waveforming", "pausedForPractice": True},
        {"status": "waveforming", "pausedForPractice": False},
    ]
    assert clock.sleeps == [.25, .25, .25]
    assert clock.now == 100.75
    assert json.loads(instance.progress.read_text())["pausedForPractice"] is False


def test_pause_keeps_current_stage_when_called_from_callback(control):
    instance, clock = control
    instance.check("separating")
    _write_command(instance, {"holdUntilMonotonic": 100.25})
    instance.model_callback({"state": "unrelated callback metadata"})
    assert clock.sleeps == [.25]
    assert instance.stage == "separating"
    assert json.loads(instance.progress.read_text()) == {
        "status": "separating", "pausedForPractice": False,
    }


@pytest.mark.parametrize("until", [float("nan"), float("inf"), -float("inf"), 130.50001])
def test_rejects_nonfinite_and_excessive_leases(control, until: float):
    instance, clock = control
    _write_command(instance, {"holdUntilMonotonic": until})
    with pytest.raises(ValueError, match="Invalid worker lease"):
        instance.check()
    assert clock.sleeps == []


def test_lease_boundary_at_thirty_point_five_seconds_is_allowed(control):
    instance, clock = control
    _write_command(instance, {"holdUntilMonotonic": 130.5})
    clock.advance = 30.5
    instance.check("separating")
    assert clock.sleeps == [.25]
    assert clock.now == 130.5


def test_missing_control_fails_closed(control):
    instance, clock = control
    instance.path.unlink()
    with pytest.raises(InterruptedError, match="control unavailable"):
        instance.check()
    assert clock.sleeps == []


def test_oversized_control_fails_before_parsing(control):
    instance, clock = control
    instance.path.write_text(" " * 4097, encoding="utf-8")
    with pytest.raises(ValueError, match="Oversized"):
        instance.check()
    assert clock.sleeps == []


@pytest.mark.parametrize("body", ["{invalid-json", "[]", "null", '"text"'])
def test_malformed_or_non_object_control_fails_closed(control, body: str):
    instance, clock = control
    instance.path.write_text(body, encoding="utf-8")
    with pytest.raises(InterruptedError, match="control unavailable"):
        instance.check()
    assert clock.sleeps == []


@pytest.mark.parametrize("value", [None, "not-a-number", {}])
def test_invalid_lease_values_cannot_authorize_processing(control, value):
    instance, clock = control
    _write_command(instance, {"holdUntilMonotonic": value})
    with pytest.raises((ValueError, InterruptedError)):
        instance.check()
    assert clock.sleeps == []


def test_cancellation_prevents_work_even_with_expired_lease(control):
    instance, clock = control
    _write_command(instance, {"cancelled": True, "holdUntilMonotonic": 0})
    with pytest.raises(InterruptedError, match="cancelled"):
        instance.check()
    assert clock.sleeps == []


def test_parent_death_is_checked_before_reading_control(control, monkeypatch):
    instance, clock = control
    instance.path.unlink()
    monkeypatch.setattr(worker.os, "getppid", lambda: 4321)
    with pytest.raises(InterruptedError, match="coordinator exited"):
        instance.check()
    assert clock.sleeps == []


def test_parent_death_during_pause_does_not_leave_worker_waiting(control, monkeypatch):
    instance, clock = control
    _write_command(instance, {"holdUntilMonotonic": 110})
    monkeypatch.setattr(worker.os, "getppid", lambda: 1234 if clock.now < 100.25 else 4321)
    with pytest.raises(InterruptedError, match="coordinator exited"):
        instance.check("separating")
    assert clock.sleeps == [.25]
    assert json.loads(instance.progress.read_text())["pausedForPractice"] is True


def test_cancellation_during_pause_stops_at_next_safe_poll(control):
    instance, clock = control
    _write_command(instance, {"holdUntilMonotonic": 110})
    clock.on_sleep = lambda: _write_command(instance, {"cancelled": True})
    with pytest.raises(InterruptedError, match="cancelled"):
        instance.check()
    assert clock.sleeps == [.25]


def test_control_disappearance_during_pause_fails_closed(control):
    instance, clock = control
    _write_command(instance, {"holdUntilMonotonic": 110})
    clock.on_sleep = instance.path.unlink
    with pytest.raises(InterruptedError, match="control unavailable"):
        instance.check()
    assert clock.sleeps == [.25]


def test_cache_lock_uses_nonblocking_poll_and_eventually_acquires(control, monkeypatch):
    instance, clock = control
    attempts = []
    lock = object()

    def flock(value, operation):
        attempts.append((value, operation))
        if len(attempts) < 4:
            raise BlockingIOError("held by another worker")

    monkeypatch.setattr(worker.fcntl, "flock", flock)
    instance.acquire(lock)
    assert attempts == [(lock, worker.fcntl.LOCK_EX | worker.fcntl.LOCK_NB)] * 4
    assert clock.sleeps == [.25, .25, .25]


def test_active_practice_lease_is_respected_before_first_lock_attempt(control, monkeypatch):
    instance, clock = control
    _write_command(instance, {"holdUntilMonotonic": 100.5})
    acquired_at = []

    def acquire_only_after_pause(*args):
        acquired_at.append(clock.now)
        assert json.loads(instance.progress.read_text())["pausedForPractice"] is False

    monkeypatch.setattr(worker.fcntl, "flock", acquire_only_after_pause)
    instance.acquire(object())
    assert clock.sleeps == [.25, .25]
    assert acquired_at == [100.5]


def test_non_contention_lock_error_does_not_retry(control, monkeypatch):
    instance, clock = control

    def invalid_lock(*args):
        raise OSError("invalid lock handle")

    monkeypatch.setattr(worker.fcntl, "flock", invalid_lock)
    with pytest.raises(OSError, match="invalid lock handle"):
        instance.acquire(object())
    assert clock.sleeps == []


def test_cache_lock_wait_has_bounded_deadline_without_real_waiting(control, monkeypatch):
    instance, clock = control
    clock.advance = 7201
    attempts = []

    def always_blocked(*args):
        attempts.append(args)
        raise BlockingIOError("lock unavailable")

    monkeypatch.setattr(worker.fcntl, "flock", always_blocked)
    with pytest.raises(TimeoutError, match="wait exceeded limit"):
        instance.acquire(object())
    assert len(attempts) == 2
    assert clock.sleeps == [.25]
    assert clock.now == 7301


def test_parent_death_during_lock_wait_stops_before_another_acquisition(control, monkeypatch):
    instance, clock = control
    attempts = []

    def always_blocked(*args):
        attempts.append(args)
        raise BlockingIOError("held by another worker")

    monkeypatch.setattr(worker.fcntl, "flock", always_blocked)
    monkeypatch.setattr(worker.os, "getppid", lambda: 1234 if clock.now < 100.25 else 4321)
    with pytest.raises(InterruptedError, match="coordinator exited"):
        instance.acquire(object())
    assert len(attempts) == 1
    assert clock.sleeps == [.25]


def test_missing_control_never_attempts_lock_acquisition(control, monkeypatch):
    instance, clock = control
    instance.path.unlink()

    def forbidden_lock(*args):
        raise AssertionError("uncontrolled worker must never attempt cache lock")

    monkeypatch.setattr(worker.fcntl, "flock", forbidden_lock)
    with pytest.raises(InterruptedError, match="control unavailable"):
        instance.acquire(object())
    assert clock.sleeps == []


def test_control_import_and_model_callback_do_not_import_torch(control, monkeypatch):
    instance, clock = control
    real_import = builtins.__import__
    forbidden_imports = []

    def import_without_torch(name, *args, **kwargs):
        if name == "torch" or name.startswith("torch.") or name == "demucs" or name.startswith("demucs."):
            forbidden_imports.append(name)
            raise AssertionError("control must not load inference dependencies")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", import_without_torch)
    spec = importlib.util.spec_from_file_location("isolated_stem_control_test", worker.__file__)
    assert spec is not None and spec.loader is not None
    isolated = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(isolated)
    fresh = isolated.WorkerControl(instance.path, instance.progress, 1234)
    fresh.check("separating")
    _write_command(fresh, {"holdUntilMonotonic": 100.25})
    fresh.model_callback({})
    assert forbidden_imports == []
    assert clock.sleeps == [.25]
