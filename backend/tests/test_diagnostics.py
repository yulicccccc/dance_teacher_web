"""Stage 0A diagnostic API gating, metadata, and persistence tests."""
from __future__ import annotations

import json
import stat

from app.main import app
from app.routers import diagnostics
from fastapi.testclient import TestClient

client = TestClient(app)


def _sample_export(session_id: str = "run-0001") -> dict:
    return {
        "raw": {
            "schemaVersion": 1,
            "sessionId": session_id,
            "scenario": "comparison-recording",
            "testVideo": {
                "taskId": "task-fixture-1",
                "videoName": "private-video-name.mp4",
                "sourceUrl": "http://localhost:8000/api/v1/video/task-fixture-1?token=secret",
            },
            "camera": {
                "selectedDeviceId": "explicit",
                "selectedLabel": "Built-in camera",
                "requested": {"deviceId": {"exact": "stable-private-id"}},
                "actual": {
                    "width": 1280,
                    "height": 720,
                    "frameRate": 30,
                    "deviceId": "stable-private-id",
                    "groupId": "stable-private-group",
                },
            },
            "notes": "repeatable fixture run",
            "teacherFrames": [{"wallTimeMs": 1.0, "mediaTimeSeconds": 0.0}],
        },
        "summary": {"elapsedMs": 1000.0},
    }


def test_diagnostic_endpoints_are_404_when_disabled(monkeypatch):
    monkeypatch.delenv("PERF_DIAGNOSTICS", raising=False)
    assert client.get("/api/v1/diagnostics/environment").status_code == 404
    assert (
        client.post("/api/v1/diagnostics/results", json=_sample_export()).status_code
        == 404
    )


def test_environment_reports_reproducibility_metadata(monkeypatch):
    monkeypatch.setenv("PERF_DIAGNOSTICS", "1")
    monkeypatch.setenv("APP_VERSION", "1.3.1-test")
    monkeypatch.setenv("APP_GIT_COMMIT", "abc123")
    monkeypatch.setenv("STAGE0A_BASELINE_COMMIT", "baseline456")
    monkeypatch.setenv("STAGE0A_GIT_DIRTY", "false")
    monkeypatch.setenv("DANCE_TEACHER_HOST_MACHINE", "MacBookPro15,2")
    monkeypatch.setenv("DANCE_TEACHER_HOST_CPU", "Intel i7 test")
    monkeypatch.setenv("DANCE_TEACHER_HOST_OS", "macOS 15.test")

    response = client.get("/api/v1/diagnostics/environment")
    assert response.status_code == 200
    body = response.json()
    assert body["appVersion"] == "1.3.1-test"
    assert body["gitCommit"] == "abc123"
    assert body["baselineCommit"] == "baseline456"
    assert body["gitDirty"] is False
    assert body["hostMachine"] == "MacBookPro15,2"
    assert body["hostCpu"] == "Intel i7 test"
    assert body["hostOs"] == "macOS 15.test"
    assert body["serverPlatform"]
    assert body["pythonVersion"]


def test_result_is_sanitized_and_atomically_saved(monkeypatch, tmp_path):
    output_dir = tmp_path / "performance" / "stage0a" / "raw"
    monkeypatch.setenv("PERF_DIAGNOSTICS", "true")
    monkeypatch.setattr(diagnostics, "STAGE0A_RESULTS_DIR", str(output_dir))

    response = client.post(
        "/api/v1/diagnostics/results", json=_sample_export("run-safe_01")
    )
    assert response.status_code == 201
    receipt = response.json()
    assert receipt["saved"] is True
    assert receipt["sessionId"] == "run-safe_01"
    assert "/" not in receipt["filename"]

    files = list(output_dir.iterdir())
    assert [path.name for path in files] == [receipt["filename"]]
    assert not list(output_dir.glob("*.tmp"))

    saved = json.loads(files[0].read_text(encoding="utf-8"))
    raw = saved["raw"]
    assert raw["testVideo"]["videoName"].startswith("media:sha256:")
    assert "token=" not in raw["testVideo"]["sourceUrl"]
    assert raw["camera"]["selectedDeviceId"] == "explicit"
    assert raw["camera"]["selectedLabel"] == "built-in-camera"
    assert (
        raw["camera"]["requested"]["deviceId"]
        == "[redacted-device-id]"
    )
    assert raw["camera"]["actual"]["deviceId"] == "[redacted-device-id]"
    assert raw["camera"]["actual"]["groupId"] == "[redacted-device-id]"
    assert raw["teacherFrames"][0]["wallTimeMs"] == 1.0
    assert saved["_serverReceipt"]["sanitized"] is True
    assert stat.S_IMODE(files[0].stat().st_mode) == 0o600


def test_result_rejects_bad_schema_or_session_id(monkeypatch, tmp_path):
    monkeypatch.setenv("PERF_DIAGNOSTICS", "1")
    monkeypatch.setattr(diagnostics, "STAGE0A_RESULTS_DIR", str(tmp_path))

    wrong_schema = _sample_export()
    wrong_schema["raw"]["schemaVersion"] = 2
    response = client.post("/api/v1/diagnostics/results", json=wrong_schema)
    assert response.status_code == 400

    unsafe_id = _sample_export("../../escape")
    response = client.post("/api/v1/diagnostics/results", json=unsafe_id)
    assert response.status_code == 400
    assert not list(tmp_path.iterdir())


def test_result_rejects_non_finite_numbers(monkeypatch, tmp_path):
    monkeypatch.setenv("PERF_DIAGNOSTICS", "1")
    monkeypatch.setattr(diagnostics, "STAGE0A_RESULTS_DIR", str(tmp_path))
    body = json.dumps(_sample_export()).replace("1.0", "NaN", 1)

    response = client.post(
        "/api/v1/diagnostics/results",
        content=body,
        headers={"content-type": "application/json"},
    )
    assert response.status_code == 400
    assert not list(tmp_path.iterdir())


def test_result_rejects_declared_oversized_payload(monkeypatch):
    monkeypatch.setenv("PERF_DIAGNOSTICS", "1")
    response = client.post(
        "/api/v1/diagnostics/results",
        content=b"{}",
        headers={
            "content-type": "application/json",
            "content-length": str(33 * 1024 * 1024),
        },
    )
    assert response.status_code == 413
