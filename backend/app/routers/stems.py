"""Independent optional Stem API. Never mutates lesson BPM or player state."""
from __future__ import annotations

import json

from fastapi import APIRouter
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from ..core.errors import AppError
from ..services.stem_job_manager import stem_job_manager
from ..services.task_manager import task_manager

router = APIRouter(prefix="/api/v1", tags=["stems"])


def _task(task_id: str):
    task = task_manager.get_status(task_id)
    if not task:
        raise AppError(code="TASK_NOT_FOUND", message="任务不存在", status_code=404)
    return task


@router.get("/analysis/{task_id}/stems")
def status(task_id: str) -> dict:
    task = _task(task_id)
    return stem_job_manager.status(task_id, source=task.video_path)


@router.post("/analysis/{task_id}/stems")
def ensure(task_id: str) -> dict:
    task = _task(task_id)
    return stem_job_manager.ensure(task_id, task.video_path, core_done=task.status == "done")


@router.post("/analysis/{task_id}/stems/retry")
def retry(task_id: str) -> dict:
    _task(task_id)
    return stem_job_manager.retry(task_id)


@router.get("/analysis/{task_id}/stems/manifest")
def manifest(task_id: str) -> dict:
    task = _task(task_id)
    try:
        path = stem_job_manager.artifact(task_id, "manifest.json", source=task.video_path)
        data = json.loads(path.read_text())
        # Only fixed relative artifact URLs, not local source/model paths.
        data["urls"] = {name: f"/api/v1/analysis/{task_id}/stems/files/{name}" for name in data["files"]}
        melody = stem_job_manager.melody_manifest(task_id, source=task.video_path)
        if melody:
            data["melody"] = {
                "cacheKey": melody["cacheKey"],
                "url": f"/api/v1/analysis/{task_id}/stems/melody/files/melody.wav",
                "recommendedSharedMusicGain": melody["recommendedSharedMusicGain"],
            }
        return data
    except (OSError, ValueError, KeyError, TypeError):
        raise AppError(code="STEMS_NOT_READY", message="音乐分轨尚未就绪，原曲仍可使用", status_code=409)


@router.get("/analysis/{task_id}/stems/files/{name}")
def artifact(task_id: str, name: str) -> FileResponse:
    task = _task(task_id)
    try:
        path = stem_job_manager.artifact(task_id, name, source=task.video_path)
    except (OSError, ValueError, KeyError, TypeError):
        raise AppError(code="STEM_ARTIFACT_NOT_FOUND", message="分轨文件不存在或尚未完成", status_code=404)
    media_type = "audio/wav" if name.endswith(".wav") else "application/json"
    # The per-lesson URL may acquire a new identity after source changes, so
    # browser must revalidate it, despite the content-addressed disk cache.
    return FileResponse(path, media_type=media_type, headers={"Cache-Control": "no-cache"})


@router.get("/analysis/{task_id}/stems/melody/files/melody.wav")
def melody_artifact(task_id: str) -> FileResponse:
    task = _task(task_id)
    try:
        path = stem_job_manager.melody_artifact(task_id, source=task.video_path)
    except (OSError, ValueError, KeyError, TypeError):
        raise AppError(code="MELODY_ARTIFACT_NOT_FOUND", message="音律处理尚未就绪；原曲和四轨仍可使用", status_code=404)
    return FileResponse(path, media_type="audio/wav", headers={"Cache-Control": "no-cache"})


class PracticeActivity(BaseModel):
    clientId: str = Field(min_length=1, max_length=64, pattern=r"^[a-zA-Z0-9_-]+$")
    busy: bool
    recording: bool = False


@router.post("/stems/activity")
def activity(body: PracticeActivity) -> dict:
    try:
        stem_job_manager.activity(body.clientId, body.busy, recording=body.recording)
    except ValueError as exc:
        raise AppError(code="INVALID_STEM_ACTIVITY", message=str(exc), status_code=400)
    return {"ok": True, **stem_job_manager.activity_status()}
