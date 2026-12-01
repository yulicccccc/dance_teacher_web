"""Optional durable background jobs, independent of core analysis and playback.

Only this coordinator uses threads. Torch is confined to a short-lived child
with an isolated runtime. Merely polling never starts expensive separation.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import queue
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from ..core.config import BACKEND_DIR, DATA_DIR
from .stem_artifacts import KEY_RE, artifact_names, atomic_json, sha256_file, validate_manifest
from .melody_artifacts import validate_melody
from ..workers.stem_watchdog import HEARTBEAT_TTL, guard_is_current

TASK_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
ACTIVE = {"queued", "extracting_source", "separating", "waveforming"}
MELODY_STATES = {"not_started", "queued", "processing", "ready", "failed"}


class StemJobManager:
    def __init__(self, root: Path | None = None, *, python: Path | None = None,
                 model_home: Path | None = None, enabled: bool | None = None) -> None:
        project = Path(BACKEND_DIR).parent
        self.root = Path(root or Path(DATA_DIR) / "stems")
        self.python = Path(python or os.getenv("DANCE_TEACHER_STEM_PYTHON", "")
                           or project / "artifacts/stem-validation/runtime/.venv/bin/python")
        self.model_home = Path(model_home or os.getenv("DANCE_TEACHER_STEM_MODELS", "")
                               or project / "artifacts/stem-validation/models")
        # Production remains opt-in. The native launcher enables only its
        # already installed/validated local runtime; no API poll opts it in.
        self.enabled = enabled if enabled is not None else os.getenv("DANCE_TEACHER_STEMS") == "1"
        self._lock = threading.RLock()
        self._process_lock = threading.RLock()
        self._queue: queue.Queue[str] = queue.Queue(maxsize=32)
        self._queued: set[str] = set()
        self._jobs: dict[str, dict] = {}
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._process: subprocess.Popen | None = None
        self._activity: dict[str, float] = {}
        self._recording_activity: set[str] = set()
        self._pause_acknowledged = False
        self._launching = False

    @staticmethod
    def _source_stat(source: str | None) -> list[int] | None:
        if not source:
            return None
        try:
            stat = Path(source).stat()
            return [stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns]
        except OSError:
            return None

    def _job_path(self, task_id: str) -> Path:
        if not TASK_ID_RE.fullmatch(task_id):
            raise ValueError("Invalid Stem task ID")
        return self.root / "jobs" / f"{task_id}.json"

    def _save(self, job: dict) -> None:
        atomic_json(self._job_path(job["taskId"]), job)

    def start(self) -> None:
        if not self.enabled:
            return
        with self._lock:
            if self._thread and self._thread.is_alive():
                return
            self._stop.clear()
            (self.root / "jobs").mkdir(parents=True, exist_ok=True)
            for path in (self.root / "jobs").glob("*.json"):
                try:
                    job = json.loads(path.read_text())
                    if self._job_path(job["taskId"]) != path:
                        continue
                    self._normalize_melody(job)
                    if job["status"] == "ready":
                        # Ready lessons are activated lazily on request. Do not
                        # spawn cache workers for every old lesson at startup.
                        if job.get("melody", {}).get("status") not in {"queued", "processing"}:
                            continue
                        job["melody"].update(status="queued", error=None)
                        self._save(job)
                    if job["status"] in ACTIVE:
                        job.update(status="queued", error=None)
                        self._save(job)
                    self._jobs[job["taskId"]] = job
                    if self._pending(job):
                        self._enqueue(job["taskId"])
                except (OSError, ValueError, KeyError, TypeError):
                    continue
            self._thread = threading.Thread(target=self._run, name="stem-coordinator", daemon=True)
            self._thread.start()

    def ensure(self, task_id: str, source: str | None, *, core_done: bool) -> dict:
        self._job_path(task_id)
        if not self.enabled:
            return self.status(task_id, source=source)
        self.start()
        with self._lock:
            job = self._jobs.get(task_id) or self._restore_ready(task_id, source=source)
            resolved = str(Path(source).resolve()) if source else None
            stat = self._source_stat(resolved)
            if (job and job.get("source") == resolved and job.get("sourceStat") == stat
                    and not (core_done and job["status"] == "waiting_for_core")):
                self._queue_melody(job)
                return self.status(task_id)
            available = source and Path(source).is_file()
            state = "queued" if core_done and available else "waiting_for_core"
            if core_done and not available:
                state = "unsupported"
            job = {"schemaVersion": 1, "taskId": task_id, "status": state,
                   "source": resolved, "sourceStat": stat,
                   "cacheKey": None, "error": None, "attempts": 0}
            self._jobs[task_id] = job
            self._save(job)
            if state == "queued":
                self._enqueue(task_id)
            return self.status(task_id)

    def core_ready(self, task_id: str, source: str | None) -> None:
        if not self.enabled:
            return
        self.ensure(task_id, source, core_done=True)

    def _enqueue(self, task_id: str) -> None:
        if task_id not in self._queued:
            try:
                self._queue.put_nowait(task_id)
                self._queued.add(task_id)
            except queue.Full:
                pass  # Durable queued jobs are scheduled as slots become free.

    def _fill_queue(self) -> None:
        with self._lock:
            for task_id, job in self._jobs.items():
                if self._pending(job):
                    self._enqueue(task_id)
                if self._queue.full():
                    break

    def _restore_ready(self, task_id: str, *, source: str | None = None) -> dict | None:
        """Read-only activation of a durable completed job, even without a
        worker. Validate source/body hashes once; repeated polls only stat it.
        """
        try:
            job = json.loads(self._job_path(task_id).read_text())
            if (not isinstance(job, dict) or job.get("taskId") != task_id
                    or job.get("status") != "ready"
                    or not KEY_RE.fullmatch(job.get("cacheKey") or "")
                    or not job.get("sourceStat")
                    or self._source_stat(job.get("source")) != job["sourceStat"]
                    or (source is not None and str(Path(source).resolve()) != job.get("source"))):
                return None
            manifest = validate_manifest(self.root / "cache" / job["cacheKey"])
            if sha256_file(Path(job["source"])) != manifest["identity"]["sourceSha256"]:
                return None
            self._normalize_melody(job)
            if job.get("melody", {}).get("status") == "ready":
                try:
                    key = job["melody"].get("cacheKey") or ""
                    if not KEY_RE.fullmatch(key):
                        raise ValueError("Invalid Melody cache key")
                    validate_melody(self.root / "melody-cache" / key, manifest)
                except (OSError, ValueError, KeyError, TypeError):
                    # Optional derivative corruption never hides ready canonical
                    # stems. POST ensure can regenerate it independently.
                    job["melody"] = {"status": "not_started"}
            self._jobs[task_id] = job
            return job
        except (OSError, ValueError, KeyError, TypeError):
            return None

    def _capabilities(self) -> dict:
        return {"enabled": self.enabled,
                "workerConfigured": self.enabled and self.python.is_file() and self.model_home.is_dir()}

    def status(self, task_id: str, *, source: str | None = None) -> dict:
        self._job_path(task_id)
        with self._lock:
            capabilities = self._capabilities()
            job = self._jobs.get(task_id) or self._restore_ready(task_id, source=source)
            if job and job["status"] == "ready" and (
                    self._source_stat(job.get("source")) != job.get("sourceStat")
                    or (source is not None and str(Path(source).resolve()) != job.get("source"))):
                return {"taskId": task_id, "status": "unavailable", "reason": "source_changed", **capabilities}
            if not self.enabled and (not job or job["status"] != "ready"):
                return {"taskId": task_id, "status": "unavailable", "reason": "worker_disabled", **capabilities}
            if not job:
                return {"taskId": task_id, "status": "waiting_for_core", **capabilities}
            public = {key: job.get(key) for key in
                      ("schemaVersion", "taskId", "status", "cacheKey", "error", "attempts", "cacheHit")}
            public.update(capabilities)
            if job.get("errorCode"):
                public["errorCode"] = job["errorCode"]
            if job["status"] in ACTIVE:
                public["deferredForPractice"] = self._busy()
                public["pauseAcknowledged"] = self._pause_acknowledged if self._process else not self._launching
            if job["status"] == "ready":
                melody = job.get("melody", {"status": "not_started"})
                public["melody"] = {key: melody.get(key) for key in ("status", "error", "cacheKey") if key in melody}
                if melody.get("status") in {"queued", "processing"}:
                    public["melody"]["deferredForPractice"] = self._busy()
                    public["melody"]["pauseAcknowledged"] = self._pause_acknowledged if self._process else not self._launching
            return public

    def retry(self, task_id: str) -> dict:
        if not self.enabled:
            return self.status(task_id)
        with self._lock:
            job = self._jobs.get(task_id)
            if job and job["status"] == "failed":
                job.update(status="queued", error=None)
                self._save(job)
                self._enqueue(task_id)
            elif job and job["status"] == "ready" and job.get("melody", {}).get("status") == "failed":
                self._queue_melody(job, retry=True)
            return self.status(task_id)

    @staticmethod
    def _normalize_melody(job: dict) -> None:
        if "melody" in job and (not isinstance(job["melody"], dict)
                                 or not isinstance(job["melody"].get("status"), str)
                                 or job["melody"].get("status") not in MELODY_STATES):
            # Damage to optional durable metadata cannot invalidate four stems.
            job["melody"] = {"status": "not_started"}

    @staticmethod
    def _pending(job: dict) -> bool:
        return job["status"] == "queued" or (job["status"] == "ready"
                   and job.get("melody", {}).get("status") == "queued")

    def _queue_melody(self, job: dict, *, retry: bool = False) -> None:
        if (not self.enabled or job["status"] != "ready"
                or not KEY_RE.fullmatch(job.get("cacheKey") or "")):
            return
        state = job.get("melody", {}).get("status", "not_started")
        if state != "not_started" and not (retry and state == "failed"):
            return
        self._update_melody(job, status="queued", cacheKey=None, error=None)
        self._enqueue(job["taskId"])

    def _update_melody(self, job: dict, **values) -> None:
        with self._lock:
            if self._jobs.get(job["taskId"]) is not job:
                return
            job.setdefault("melody", {}).update(values)
            self._save(job)

    def melody_manifest(self, task_id: str, *, source: str | None = None) -> dict | None:
        # artifact() applies the current teacher-source/ready-cache fence.
        canonical = json.loads(self.artifact(task_id, "manifest.json", source=source).read_text())
        with self._lock:
            job = self._jobs[task_id]
            melody = job.get("melody", {})
            key = melody.get("cacheKey") or ""
            if melody.get("status") != "ready" or not KEY_RE.fullmatch(key):
                return None
            try:
                return validate_melody(self.root / "melody-cache" / key, canonical, verify_body=False)
            except (OSError, ValueError, KeyError, TypeError):
                return None

    def melody_artifact(self, task_id: str, *, source: str | None = None) -> Path:
        manifest = self.melody_manifest(task_id, source=source)
        if not manifest:
            raise ValueError("Melody is not ready")
        return self.root / "melody-cache" / manifest["cacheKey"] / "melody.wav"

    def activity(self, client_id: str, busy: bool, *, recording: bool = False) -> None:
        """Renew a short lease while practicing/recording; expired tabs cannot
        starve the normal practice queue forever. Recording is fail-closed:
        background/network loss cannot resume inference underneath it. The
        tab must explicitly release/demote that protection when recording ends.
        No signal is ever sent to an unowned PID.
        """
        if not TASK_ID_RE.fullmatch(client_id):
            raise ValueError("Invalid activity client ID")
        with self._lock:
            if busy:
                if client_id not in self._activity and len(self._activity) >= 32:
                    self._busy()
                    if len(self._activity) >= 32:
                        raise ValueError("Too many active practice clients")
                self._activity[client_id] = time.monotonic() + 30
                if recording:
                    self._recording_activity.add(client_id)
                else:
                    self._recording_activity.discard(client_id)
            else:
                self._activity.pop(client_id, None)
                self._recording_activity.discard(client_id)

    def _busy(self) -> bool:
        now = time.monotonic()
        for client in list(self._activity):
            if client not in self._recording_activity and self._activity[client] <= now:
                self._activity.pop(client)
        return bool(self._activity)

    def activity_status(self) -> dict:
        with self._lock:
            busy = self._busy()
            return {"pauseRequested": busy,
                    "pauseAcknowledged": busy and ((self._process is None and not self._launching)
                                                   or self._pause_acknowledged),
                    "recordingProtectionActive": bool(self._recording_activity)}

    def artifact(self, task_id: str, name: str, *, source: str | None = None) -> Path:
        if name not in artifact_names():
            raise ValueError("Unknown Stem artifact")
        with self._lock:
            job = self._jobs.get(task_id) or self._restore_ready(task_id, source=source)
            if not job or job["status"] != "ready" or not KEY_RE.fullmatch(job.get("cacheKey") or ""):
                raise ValueError("Stem job is not ready")
            if (not job.get("sourceStat") or self._source_stat(job.get("source")) != job["sourceStat"]
                    or (source is not None and str(Path(source).resolve()) != job.get("source"))):
                raise ValueError("Stem source changed; old stems cannot be served")
            folder = self.root / "cache" / job["cacheKey"]
            validate_manifest(folder, verify_bodies=False)
            path = folder / name
            if path.is_symlink() or not path.is_file():
                raise ValueError("Stem artifact unavailable")
            return path

    def _update(self, job: dict, **values) -> None:
        with self._lock:
            if self._jobs.get(job["taskId"]) is not job:
                return  # Obsolete attempt cannot overwrite the new source job.
            job.update(values)
            self._save(job)

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                task_id = self._queue.get(timeout=.25)
            except queue.Empty:
                self._fill_queue()
                continue
            job = None
            melody = False
            try:
                with self._lock:
                    job = self._jobs[task_id]
                    melody = job["status"] == "ready"
                while not self._stop.is_set():
                    with self._lock:
                        busy = self._busy()
                        if not busy:
                            # activity_status must not ACK an empty slot and
                            # then race a costly spawn under that same lease.
                            self._launching = True
                    if not busy:
                        break
                    self._stop.wait(.25)
                if not self._stop.is_set():
                    self._execute(job)
            except Exception as exc:
                if job:
                    # Detailed child diagnostics remain in its private attempt
                    # log. Do not expose Python path/error text in the API.
                    if melody:
                        self._update_melody(job, status="queued" if self._stop.is_set() else "failed",
                                            error=None if self._stop.is_set() else "音律处理失败；原曲和四轨仍可使用")
                    else:
                        self._update(job, status="queued" if self._stop.is_set() else "failed",
                                     error=None if self._stop.is_set() else "音乐分轨失败；原曲仍可使用",
                                     errorCode=None if self._stop.is_set() else "STEM_WORKER_FAILED")
            finally:
                with self._lock:
                    self._launching = False
                    self._queued.discard(task_id)
                    current = self._jobs.get(task_id)
                    if current and self._pending(current) and not self._stop.is_set():
                        self._enqueue(task_id)
                self._queue.task_done()
                self._fill_queue()

    def _execute(self, job: dict) -> None:
        melody = job["status"] == "ready"
        update = self._update_melody if melody else self._update
        if not all(hasattr(os, name) for name in ("waitid", "WSTOPPED", "WNOWAIT")):
            update(job, status="failed", error="当前后台不支持安全暂停分轨；原曲不受影响")
            return
        if not melody and (not self.python.is_file() or not self.model_home.is_dir()):
            update(job, status="failed", error="本地分轨运行环境尚未准备好；原曲不受影响")
            return
        if melody:
            update(job, status="processing", error=None)
        else:
            update(job, status="extracting_source", attempts=job["attempts"] + 1, error=None)
        work = self.root / "work"
        work.mkdir(parents=True, exist_ok=True)
        folder = Path(tempfile.mkdtemp(prefix=f"{job['taskId']}-", dir=work))
        result, progress = folder / "result.json", folder / "progress.json"
        control = folder / "control.json"
        guard_ready = folder / "watchdog.json"
        nonce = uuid.uuid4().hex
        atomic_json(control, {"nonce": nonce, "ownerUntilMonotonic": time.monotonic() + HEARTBEAT_TTL,
                              "holdUntilMonotonic": 0})
        command = [str(self.python), "-m", "app.workers.stem_separator", "--source", job["source"],
                   "--cache-root", str(self.root / "cache"), "--model-home", str(self.model_home),
                   "--result", str(result), "--progress", str(progress), "--threads", "1",
                   "--control", str(control), "--parent-pid", str(os.getpid()),
                   "--watchdog-ready", str(guard_ready), "--attempt-nonce", nonce]
        if melody:
            command = [sys.executable, "-m", "app.workers.melody_separator",
                       "--canonical", str(self.root / "cache" / job["cacheKey"]),
                       "--cache-root", str(self.root / "melody-cache"),
                       "--result", str(result), "--progress", str(progress),
                       "--control", str(control), "--parent-pid", str(os.getpid()),
                       "--watchdog-ready", str(guard_ready), "--attempt-nonce", nonce]
        environment = os.environ.copy()
        environment.update(PYTHONPATH=BACKEND_DIR, HF_HUB_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
                           OMP_NUM_THREADS="1", OPENBLAS_NUM_THREADS="1", MKL_NUM_THREADS="1", NUMBA_NUM_THREADS="1")
        log_path = folder / "worker.log"
        with log_path.open("wb") as log:
            process = subprocess.Popen(command, cwd=BACKEND_DIR, env=environment,
                                       stdout=log, stderr=log, stdin=subprocess.DEVNULL,
                                       start_new_session=True)
            with self._lock:
                self._process = process
            paused = False
            hold_until = 0.0
            renewed = time.monotonic()
            launch_deadline = renewed + 5
            guard_seen = False
            stop_sent = False
            active_seconds = 0.0
            last = time.monotonic()
            try:
                while self._running_unreaped(process):
                    now = time.monotonic()
                    if not paused:
                        active_seconds += now - last
                    last = now
                    with self._lock:
                        obsolete = self._jobs.get(job["taskId"]) is not job
                    if obsolete:
                        self._terminate(process, immediate=stop_sent)
                        return
                    if log_path.stat().st_size > 1024 * 1024:
                        self._terminate(process, immediate=stop_sent)
                        raise RuntimeError("Stem worker diagnostic log exceeded limit")
                    if self._stop.is_set() or active_seconds > 7200:
                        self._terminate(process, immediate=stop_sent)
                        if self._stop.is_set():
                            update(job, status="queued")
                            return
                        raise RuntimeError("本地分轨超时；原曲仍然可用")
                    with self._lock:
                        busy = self._busy()
                        requested_until = max(self._activity.values(), default=0.0)
                    if requested_until != hold_until or now - renewed >= 1:
                        atomic_json(control, {"nonce": nonce, "ownerUntilMonotonic": now + HEARTBEAT_TTL,
                                              "holdUntilMonotonic": requested_until})
                        hold_until = requested_until
                        renewed = now
                    current_guard = guard_is_current(guard_ready, nonce, process.pid)
                    if current_guard:
                        guard_seen = True
                    elif guard_seen or now > launch_deadline:
                        self._terminate(process, immediate=True)
                        raise RuntimeError("Stem safety watchdog unavailable")
                    if busy and current_guard:
                        if not stop_sent:
                            stop_sent = self._signal_owned(process, signal.SIGSTOP)
                        # Read actual kernel stop receipt, not a stale progress
                        # flag. WSTOPPED cannot consume the exit status that
                        # Popen owns; this consumes only the stop notification.
                        with self._process_lock:
                            stopped = (os.waitid(os.P_PID, process.pid, os.WSTOPPED | os.WNOHANG)
                                       if process.returncode is None else None)
                        if stopped and stopped.si_code == os.CLD_STOPPED:
                            paused = True
                            with self._lock:
                                self._pause_acknowledged = self._busy()
                    elif stop_sent and not busy:
                        with self._lock:
                            # Renewed activity must not ACK the stopped child
                            # then race a CONT from an obsolete idle snapshot.
                            if not self._busy():
                                self._pause_acknowledged = False
                                self._signal_owned(process, signal.SIGCONT)
                                stop_sent = paused = False
                    try:
                        worker_state = json.loads(progress.read_text())
                        stage = worker_state.get("status")
                        if not melody and stage in ACTIVE and job["status"] != stage:
                            update(job, status=stage)
                    except (OSError, ValueError, AttributeError):
                        pass
                    self._stop.wait(.05)
                # Keep the leader reserved until its remaining group members
                # have been signaled. poll() would reap first and lose this
                # ownership fence if ffmpeg outlived the worker.
                self._terminate(process, immediate=True)
                receipt = json.loads(result.read_text())
                if process.returncode != 0 or receipt.get("status") != "ready":
                    raise RuntimeError(receipt.get("error") or "本地分轨失败")
                key = receipt.get("cacheKey", "")
                if not KEY_RE.fullmatch(key):
                    raise ValueError("Invalid worker cache key")
                if melody:
                    canonical = validate_manifest(self.root / "cache" / job["cacheKey"])
                    validate_melody(self.root / "melody-cache" / key, canonical)
                    if (self._source_stat(job.get("source")) != job.get("sourceStat")
                            or sha256_file(Path(job["source"])) != canonical["identity"]["sourceSha256"]):
                        raise ValueError("Teacher source changed during Melody processing")
                    update(job, status="ready", cacheKey=key, cacheHit=receipt.get("cacheHit", False), error=None)
                else:
                    validate_manifest(self.root / "cache" / key)
                    update(job, status="ready", cacheKey=key, cacheHit=receipt.get("cacheHit", False), error=None)
                    with self._lock:
                        self._queue_melody(job)
            finally:
                if process.returncode is None:
                    self._terminate(process, immediate=stop_sent)
                with self._lock:
                    self._process = None
                    self._pause_acknowledged = False

    def _running_unreaped(self, process: subprocess.Popen) -> bool:
        with self._process_lock:
            if process.returncode is not None:
                return False
            return os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None

    def _signal_owned(self, process: subprocess.Popen, sig: int) -> bool:
        with self._process_lock:
            if process.returncode is not None:
                return False
            try:
                os.killpg(process.pid, sig)
                return True
            except ProcessLookupError:
                return False

    def _terminate(self, process: subprocess.Popen, *, immediate: bool = False) -> None:
        # close() and the coordinator may arrive together. Reserve ownership
        # through the final group signal and reap exactly once under this lock.
        with self._process_lock:
            if process.returncode is not None:
                return
            try:
                if immediate:
                    os.killpg(process.pid, signal.SIGKILL)
                else:
                    os.killpg(process.pid, signal.SIGCONT)
                    os.killpg(process.pid, signal.SIGTERM)
                process.wait(timeout=3)
            except ProcessLookupError:
                process.wait()
            except PermissionError:
                # macOS may report EPERM, not ESRCH, for an empty group whose
                # leader has exited but is deliberately still unreaped. Only
                # accept that case after observing this exact child's exit;
                # never suppress a permission failure for a live worker.
                exited = os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
                if not exited or exited.si_pid != process.pid:
                    raise
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=3)

    def close(self) -> None:
        self._stop.set()
        with self._lock:
            process = self._process
        if process:
            self._terminate(process, immediate=True)
        if self._thread:
            self._thread.join(timeout=5)


stem_job_manager = StemJobManager()
