"""In-memory task registry with JSON persistence and an async pipeline runner.

A single `task_manager` singleton is shared by the routers. Each analysis runs
in a daemon thread so `POST /upload` returns immediately and the frontend polls
`GET /analysis/{taskId}`. Tasks are also flushed to `backend/data/tasks/*.json`
so progress survives a backend restart.
"""
from __future__ import annotations

import inspect
import json
import math
import os
import tempfile
import threading
import uuid
import wave
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from typing import Optional

from ..core.config import LOW_CONFIDENCE_THRESHOLD, TASKS_DIR, ensure_dirs
from ..models.task import AnalysisTask, RhythmCheckpoint
from . import segmenter
from .audio_extractor import extract
from .beat_detector import detect
from .video_preparer import prepare_for_streaming


_UNCHECKED = object()


class RhythmConflictError(RuntimeError):
    """The operation no longer matches the current practice grid."""


class TaskManager:
    def __init__(self, tasks_dir: str = TASKS_DIR) -> None:
        ensure_dirs()
        self._tasks_dir = tasks_dir
        self._tasks: dict[str, AnalysisTask] = {}
        self._lock = threading.Lock()
        self._load_all()

    # ---- persistence -------------------------------------------------
    def _path(self, task_id: str) -> str:
        return os.path.join(self._tasks_dir, f"{task_id}.json")

    def _save(self, task: AnalysisTask) -> None:
        pending = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", dir=self._tasks_dir, suffix=".tmp", delete=False, encoding="utf-8"
            ) as fh:
                pending = Path(fh.name)
                json.dump(task.to_dict(), fh, ensure_ascii=False, indent=2)
            os.replace(pending, self._path(task.task_id))
        finally:
            if pending is not None:
                pending.unlink(missing_ok=True)

    def _load_all(self) -> None:
        if not os.path.isdir(self._tasks_dir):
            return
        for name in os.listdir(self._tasks_dir):
            if name.endswith(".json"):
                try:
                    with open(os.path.join(self._tasks_dir, name), "r", encoding="utf-8") as fh:
                        task = AnalysisTask.from_dict(json.load(fh))
                    task.video_path = self._local_media_path(task.video_path, "uploads")
                    task.wav_path = self._local_media_path(task.wav_path, "wav")
                    self._tasks[name[:-5]] = task
                except Exception:
                    continue

    def _local_media_path(self, stored_path: Optional[str], directory: str) -> Optional[str]:
        """Resolve missing Docker media paths for native startup, in memory only.

        The configured tasks directory and its media siblings share one data
        root. Existing paths remain authoritative; only legacy Docker paths
        with safe relative components and an existing local file are adopted.
        """
        if not stored_path or os.path.isfile(stored_path):
            return stored_path
        prefix = f"/app/data/{directory}/"
        if not stored_path.startswith(prefix):
            return stored_path
        parts = stored_path[len(prefix):].split("/")
        if any(part in {"", ".", ".."} for part in parts):
            return stored_path
        media_root = Path(self._tasks_dir).resolve().parent / directory
        try:
            candidate = media_root.joinpath(*parts).resolve(strict=True)
            candidate.relative_to(media_root)
            if candidate.is_file():
                return str(candidate)
        except (OSError, ValueError, RuntimeError):
            pass
        return stored_path

    # ---- lifecycle ---------------------------------------------------
    def create_task(
        self,
        video_name: str,
        video_path: Optional[str] = None,
        source_url: Optional[str] = None,
    ) -> str:
        task_id = str(uuid.uuid4())
        task = AnalysisTask(
            task_id=task_id,
            status="queued",
            video_name=video_name,
            video_path=video_path,
            source_url=source_url,
            created_at=_now(),
        )
        with self._lock:
            self._tasks[task_id] = task
            self._save(task)
        threading.Thread(target=self._run_pipeline, args=(task_id,), daemon=True).start()
        return task_id

    def get_status(self, task_id: str) -> Optional[AnalysisTask]:
        return self._tasks.get(task_id)

    def retry(self, task_id: str) -> bool:
        task = self._tasks.get(task_id)
        if task is None:
            return False
        with self._lock:
            task.status = "queued"
            task.progress = 0
            task.error = None
            task.beat_times = []
            task.segments = []
            task.beat_low_confidence = False
            task.rhythm_checkpoint = None
            task.rhythm_revision = str(uuid.uuid4())
            self._save(task)
        threading.Thread(target=self._run_pipeline, args=(task_id,), daemon=True).start()
        return True

    def recompute(
        self,
        task_id: str,
        mode: str,
        first_beat_time: Optional[float] = None,
        bpm: Optional[float] = None,
        *,
        expected_revision: object = _UNCHECKED,
    ) -> Optional[AnalysisTask]:
        """Re-derive segments using one of the fallback strategies.

        Modes:
          - ``fixed120``: hard-coded 120 BPM grid (legacy fallback).
          - ``fixedBpm``: user-typed BPM (40-300). Builds a regular grid at that
            exact tempo and treats it as fully confident.
          - ``manual_first_beat``: re-grid anchored on a user-supplied first beat.
          - ``auto``: re-run beat detection on the stored audio.
        """
        with self._lock:
            task = self._tasks.get(task_id)
            if task is None:
                return None
            revision = task.rhythm_revision
            if task.status != "done" or (
                expected_revision is not _UNCHECKED and expected_revision != revision
            ):
                raise RhythmConflictError("拍点已变化或分析尚未完成，请刷新课程后重试")
            next_bpm, next_confidence = task.bpm, task.confidence
            duration, wav_path = task.duration, task.wav_path

        if mode == "fixed120":
            beats = segmenter.generate_fixed_beats(duration, 120.0)
            next_bpm, next_confidence = 120.0, 1.0
        elif mode == "fixedBpm":
            # The router already returns 422 for an out-of-range value; this is a
            # defensive second check so the service can never build a degenerate
            # (or None) grid if called directly.
            if bpm is None or not math.isfinite(bpm) or bpm < 40 or bpm > 300:
                raise ValueError("BPM 需在 40–300 之间")
            beats = segmenter.generate_fixed_beats(duration, float(bpm))
            next_bpm, next_confidence = float(bpm), 1.0
        elif mode == "manual_first_beat":
            if first_beat_time is None:
                raise ValueError("manual_first_beat 模式需要提供 firstBeatTime")
            if not math.isfinite(first_beat_time) or not 0 <= first_beat_time < duration:
                raise ValueError("第一拍必须在视频开头到结尾之间（不含结尾）")
            beats = segmenter.generate_from_first_beat(
                first_beat_time, next_bpm or 120.0, duration
            )
        elif mode == "auto":
            if not wav_path or not os.path.exists(wav_path):
                raise ValueError("没有可重新分析的音频，请使用『重新分析』")
            bpm, confidence, beat_times, _ = detect(wav_path)
            next_bpm, next_confidence = bpm, confidence
            beats = beat_times
        else:
            raise ValueError(f"未知的重算模式：{mode}")

        segments = segmenter.aggregate(beats, duration)
        if not segments:
            raise ValueError("重算没有生成可练习的小节，原拍点已保留")
        with self._lock:
            if self._tasks.get(task_id) is not task or task.status != "done" or task.rhythm_revision != revision:
                raise RhythmConflictError("拍点已在另一项操作中更新，请刷新课程后重试")
            # Never undo back to an unusable grid (e.g. first successful repair).
            checkpoint = RhythmCheckpoint(
                bpm=task.bpm,
                confidence=task.confidence,
                beat_times=task.beat_times,
                segments=task.segments,
                beat_low_confidence=task.beat_low_confidence,
            ) if any(segment.beats for segment in task.segments) else None
            updated = replace(
                task, bpm=next_bpm, confidence=next_confidence, beat_times=beats,
                segments=segments, beat_low_confidence=False, progress=100, error=None,
                rhythm_revision=str(uuid.uuid4()), rhythm_checkpoint=checkpoint,
            )
            self._save(updated)
            self._tasks[task_id] = updated
            return updated

    def undo_recompute(self, task_id: str, expected_revision: str) -> Optional[AnalysisTask]:
        with self._lock:
            task = self._tasks.get(task_id)
            if task is None:
                return None
            checkpoint = task.rhythm_checkpoint
            if task.status != "done" or task.rhythm_revision != expected_revision or checkpoint is None:
                raise RhythmConflictError("拍点已变化或没有可撤销的重算，请刷新课程确认")
            updated = replace(
                task, bpm=checkpoint.bpm, confidence=checkpoint.confidence,
                beat_times=checkpoint.beat_times, segments=checkpoint.segments,
                beat_low_confidence=checkpoint.beat_low_confidence,
                rhythm_revision=str(uuid.uuid4()), rhythm_checkpoint=None,
            )
            self._save(updated)
            self._tasks[task_id] = updated
            return updated

    # ---- pipeline ----------------------------------------------------
    def _update(self, task: AnalysisTask, status: str, progress: int) -> None:
        task.status = status
        task.progress = progress
        with self._lock:
            self._save(task)

    def _set_progress(self, task: AnalysisTask, progress: int) -> None:
        """Update only the progress field (status untouched), thread-safe."""
        task.progress = progress
        with self._lock:
            self._save(task)

    def _run_pipeline(self, task_id: str) -> None:
        task = self._tasks.get(task_id)
        if task is None:
            return
        try:
            self._update(task, "extracting", 10)
            prepared_path = prepare_for_streaming(task.video_path)
            if prepared_path != task.video_path:
                task.video_path = prepared_path
                with self._lock:
                    self._save(task)
            wav_path = extract(task.video_path)
            task.wav_path = wav_path

            self._update(task, "beat_detecting", 40)
            # Timeout-guarded beat detection. The previous implementation called
            # detect() directly inside this daemon thread; when librosa's
            # per-window tempo estimate hit a numba/llvmlite JIT deadlock under
            # uvicorn --reload, the call hung FOREVER (no error, no return) and
            # the task was stuck at "beat_detecting". We now run detect() in a
            # short-lived worker thread with a hard timeout so any future
            # librosa stall surfaces as a clean task failure instead of a
            # permanent hang.
            timeout = max(60.0, _wav_duration(wav_path) * 3.0)
            callback = lambda p: self._set_progress(task, p)  # noqa: E731
            try:
                with ThreadPoolExecutor(max_workers=1) as ex:
                    sig_params = inspect.signature(detect).parameters
                    if "progress_callback" in sig_params:
                        future = ex.submit(detect, wav_path, progress_callback=callback)
                    else:
                        future = ex.submit(detect, wav_path)
                    bpm, confidence, beat_times, duration = future.result(timeout=timeout)
            except TimeoutError:
                raise RuntimeError(
                    f"节拍检测超时（{timeout:.0f}s）已被强制终止，以避免后台线程永久挂起；"
                    f"请检查音频或 librosa/numba 环境。"
                )
            task.bpm = bpm
            task.confidence = confidence
            task.beat_times = beat_times
            task.duration = duration

            self._update(task, "segmenting", 80)
            segments = segmenter.aggregate(beat_times, duration)
            task.segments = segments
            task.beat_low_confidence = confidence < LOW_CONFIDENCE_THRESHOLD

            with self._lock:
                task.status = "done"
                task.progress = 100
                self._save(task)
            # Separate state machine: core is already persisted/usable. Even
            # a missing optional runtime or queue failure cannot fail the lesson.
            try:
                from .stem_job_manager import stem_job_manager
                stem_job_manager.core_ready(task.task_id, task.video_path)
            except Exception:
                pass
        except Exception as exc:  # noqa: BLE001 - surface as task failure
            task.status = "failed"
            task.error = str(exc)
            task.progress = 0
            with self._lock:
                self._save(task)


def _wav_duration(wav_path: str) -> float:
    """Return audio duration in seconds from a WAV header (lightweight, no ffmpeg).

    The extractor always emits 16-bit PCM mono WAV, so the stdlib `wave` module
    is sufficient and avoids pulling in soundfile/librosa just to size a timeout.
    Returns 0.0 on any failure so callers fall back to the 60s floor.
    """
    try:
        with wave.open(wav_path, "rb") as wf:
            frame_rate = wf.getframerate()
            n_frames = wf.getnframes()
            if frame_rate > 0:
                return float(n_frames) / float(frame_rate)
    except Exception:
        pass
    return 0.0


def _now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# Module-level singleton shared by all routers.
task_manager = TaskManager()
