"""Analysis task status / result / retry / recompute endpoints."""
from __future__ import annotations

import os

from fastapi import APIRouter, HTTPException, Query

from ..core.errors import AppError
from ..schemas.analysis import (
    AnalysisResult,
    RecomputeRequest,
    UndoRecomputeRequest,
    UploadResponse,
    WaveformPeaks,
)
from ..services.task_manager import RhythmConflictError, task_manager
from ..services.waveform_peaks import build_waveform_peaks

router = APIRouter(prefix="/api/v1", tags=["analysis"])


@router.get("/analysis/{taskId}")
def get_status(taskId: str) -> dict:
    task = task_manager.get_status(taskId)
    if task is None:
        raise _not_found()
    return task.to_status().model_dump()


@router.get("/analysis/{taskId}/result")
def get_result(taskId: str) -> AnalysisResult:
    task = task_manager.get_status(taskId)
    if task is None:
        raise _not_found()
    if task.status != "done":
        raise AppError(
            code="TASK_NOT_READY",
            message=f"任务尚未完成，当前状态：{task.status}",
            status_code=409,
        )
    return task.to_result()


@router.get("/analysis/{taskId}/waveform", response_model=WaveformPeaks)
def get_waveform(
    taskId: str,
    points: int = Query(default=512, ge=64, le=2048),
) -> WaveformPeaks:
    """Return a small cached waveform without changing the analysis pipeline."""
    task = task_manager.get_status(taskId)
    if task is None:
        raise _not_found()
    if not task.wav_path or not os.path.isfile(task.wav_path):
        raise AppError(
            code="WAVEFORM_NOT_AVAILABLE",
            message="这节课暂时没有可用的音频波形",
            status_code=409,
        )
    try:
        return WaveformPeaks(**build_waveform_peaks(task.wav_path, points))
    except (OSError, ValueError) as exc:
        raise AppError(
            code="WAVEFORM_NOT_AVAILABLE",
            message=f"音频波形生成失败：{exc}",
            status_code=409,
        )


@router.post("/analysis/{taskId}/retry", response_model=UploadResponse)
def retry(taskId: str) -> UploadResponse:
    if not task_manager.retry(taskId):
        raise _not_found()
    return UploadResponse(taskId=taskId, status="queued")


@router.post("/analysis/{taskId}/recompute", response_model=AnalysisResult)
def recompute(taskId: str, body: RecomputeRequest) -> AnalysisResult:
    # Range guard for the manual-BPM mode. Done at the router layer (not only
    # inside the service) so an out-of-range value returns a clean 422 instead
    # of being swallowed into a 500 by the generic error handler.
    if body.mode == "fixedBpm":
        if body.bpm is None or body.bpm < 40 or body.bpm > 300:
            raise HTTPException(status_code=422, detail="BPM 需在 40–300 之间")
    try:
        revision = {"expected_revision": body.rhythm_revision} if "rhythm_revision" in body.model_fields_set else {}
        task = task_manager.recompute(taskId, body.mode, body.firstBeatTime, body.bpm, **revision)
    except RhythmConflictError as exc:
        raise AppError(code="RHYTHM_RECOMPUTE_CONFLICT", message=str(exc), status_code=409)
    except ValueError as exc:
        raise AppError(code="INVALID_REQUEST", message=str(exc), status_code=400)
    if task is None:
        raise _not_found()
    return task.to_result()


@router.post("/analysis/{taskId}/undo-recompute", response_model=AnalysisResult)
def undo_recompute(taskId: str, body: UndoRecomputeRequest) -> AnalysisResult:
    try:
        task = task_manager.undo_recompute(taskId, body.rhythm_revision)
    except RhythmConflictError as exc:
        raise AppError(code="RHYTHM_UNDO_CONFLICT", message=str(exc), status_code=409)
    if task is None:
        raise _not_found()
    return task.to_result()


def _not_found() -> AppError:
    return AppError(code="TASK_NOT_FOUND", message="任务不存在", status_code=404)
