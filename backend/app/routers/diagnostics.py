"""Development-only Stage 0A performance-diagnostics endpoints.

These endpoints deliberately do not instrument or modify any playback path.
They only report reproducibility metadata and persist browser-produced JSON
when ``PERF_DIAGNOSTICS=1``.  In a normal app launch they behave as unknown
routes (404), keeping the diagnostic surface out of the product experience.
"""
from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from fastapi import APIRouter, HTTPException, Request

from ..core.config import (
    BACKEND_DIR,
    STAGE0A_RESULTS_DIR,
    performance_diagnostics_enabled,
)

router = APIRouter(prefix="/api/v1/diagnostics", tags=["diagnostics"])

_MAX_RESULT_BYTES = 32 * 1024 * 1024
_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_SAFE_SLUG_RE = re.compile(r"[^A-Za-z0-9._-]+")
_SECRET_KEY_PARTS = (
    "authorization",
    "cookie",
    "password",
    "secret",
    "accesstoken",
    "refreshtoken",
    "apikey",
)
_DEVICE_ID_KEYS = {"deviceid", "groupid"}
_PATH_KEYS = {"path", "filepath", "localpath", "recordingpath"}


def _require_enabled() -> None:
    if not performance_diagnostics_enabled():
        # A disabled diagnostic endpoint should be indistinguishable from an
        # endpoint that is not part of the product API.
        raise HTTPException(status_code=404, detail="Not Found")


def _read_app_version() -> str:
    configured = os.getenv("APP_VERSION", "").strip()
    if configured:
        return configured

    backend = Path(BACKEND_DIR)
    for candidate in (backend.parent / "VERSION", backend / "VERSION"):
        try:
            value = candidate.read_text(encoding="utf-8").strip()
        except OSError:
            continue
        if value:
            return value
    return "unknown"


def _optional_bool(value: str | None) -> bool | None:
    if value is None or not value.strip():
        return None
    normalized = value.strip().lower()
    if normalized in {"1", "true", "yes", "on", "dirty"}:
        return True
    if normalized in {"0", "false", "no", "off", "clean"}:
        return False
    return None


def _server_environment() -> dict[str, Any]:
    machine = platform.machine() or "unknown"
    return {
        "appVersion": _read_app_version(),
        "gitCommit": os.getenv("APP_GIT_COMMIT", "unknown").strip()
        or "unknown",
        "baselineCommit": os.getenv(
            "STAGE0A_BASELINE_COMMIT", "unknown"
        ).strip()
        or "unknown",
        "gitDirty": _optional_bool(os.getenv("STAGE0A_GIT_DIRTY")),
        # Docker cannot reliably discover the macOS model/CPU/OS outside the
        # container.  The benchmark launcher supplies these host values.
        "hostMachine": os.getenv(
            "DANCE_TEACHER_HOST_MACHINE", machine
        ).strip()
        or "unknown",
        "hostCpu": os.getenv(
            "DANCE_TEACHER_HOST_CPU", platform.processor() or machine
        ).strip()
        or "unknown",
        "hostOs": os.getenv(
            "DANCE_TEACHER_HOST_OS", platform.platform()
        ).strip()
        or "unknown",
        "serverPlatform": platform.platform(),
        "pythonVersion": platform.python_version(),
    }


def _stable_redaction(value: Any, prefix: str) -> str:
    digest = hashlib.sha256(str(value).encode("utf-8")).hexdigest()[:16]
    return f"{prefix}:sha256:{digest}"


def _sanitize_url(value: Any) -> str:
    text = str(value)
    try:
        parsed = urlsplit(text)
    except ValueError:
        return _stable_redaction(text, "source")

    if parsed.scheme == "file":
        return _stable_redaction(text, "local-source")
    if parsed.scheme in {"http", "https"}:
        # Query strings and fragments may contain signed URLs or credentials.
        try:
            hostname = parsed.hostname or ""
            parsed_port = parsed.port
        except ValueError:
            return _stable_redaction(text, "source")
        port = f":{parsed_port}" if parsed_port else ""
        safe_netloc = f"{hostname}{port}"
        return urlunsplit((parsed.scheme, safe_netloc, parsed.path, "", ""))
    if text.startswith("/"):
        # Same-origin API paths are useful for reproducibility and contain no
        # local filesystem information.
        return text.split("?", 1)[0].split("#", 1)[0]
    return _stable_redaction(text, "source")


def _sanitize_camera_label(value: Any) -> str:
    label = str(value).strip().lower()
    if not label:
        return "unknown-camera"
    if any(marker in label for marker in ("iphone", "continuity", "desk view")):
        return "continuity-camera"
    if any(
        marker in label
        for marker in ("facetime", "built-in", "builtin", "macbook")
    ):
        return "built-in-camera"
    if label in {"system-default-camera", "external-camera", "unknown-camera"}:
        return label
    return _stable_redaction(value, "external-camera")


def _sanitize_json(value: Any, *, key: str = "") -> Any:
    """Remove stable device ids, secrets, and local file identities.

    The browser already exports a deliberately limited schema; this is a
    defense-in-depth pass before writing data to disk.  Numeric raw samples and
    user-authored benchmark notes are retained verbatim.
    """
    normalized_key = re.sub(r"[^a-z0-9]", "", key.lower())
    if any(part in normalized_key for part in _SECRET_KEY_PARTS):
        return "[redacted]"
    if normalized_key in _DEVICE_ID_KEYS:
        return "[redacted-device-id]"
    if normalized_key in _PATH_KEYS:
        return "[redacted-local-path]"
    if normalized_key == "videoname":
        return _stable_redaction(value, "media")
    if normalized_key == "selectedlabel":
        return _sanitize_camera_label(value)
    if normalized_key.endswith("url"):
        return _sanitize_url(value)

    if isinstance(value, dict):
        return {
            str(child_key): _sanitize_json(child_value, key=str(child_key))
            for child_key, child_value in value.items()
        }
    if isinstance(value, list):
        return [_sanitize_json(item) for item in value]
    if isinstance(value, str):
        # Do not persist accidental absolute home-directory paths even when a
        # future client adds them under an unrecognized key.
        if value.startswith(("/Users/", "/home/", "file://")):
            return _stable_redaction(value, "local-value")
        return value
    return value


def _invalid_constant(value: str) -> None:
    raise ValueError(f"non-finite JSON number: {value}")


def _extract_identity(payload: dict[str, Any]) -> tuple[str, str]:
    raw = payload.get("raw", payload)
    if not isinstance(raw, dict):
        raise HTTPException(status_code=400, detail="raw must be an object")
    if raw.get("schemaVersion") != 1:
        raise HTTPException(
            status_code=400, detail="unsupported diagnostics schemaVersion"
        )

    session_id = raw.get("sessionId")
    if not isinstance(session_id, str) or not _SESSION_ID_RE.fullmatch(
        session_id
    ):
        raise HTTPException(status_code=400, detail="invalid sessionId")

    scenario = raw.get("scenario", "custom")
    if not isinstance(scenario, str) or not scenario.strip():
        raise HTTPException(status_code=400, detail="invalid scenario")
    safe_scenario = _SAFE_SLUG_RE.sub("-", scenario.strip())[:64].strip("-")
    return session_id, safe_scenario or "custom"


def _atomic_write_json(directory: Path, filename: str, payload: Any) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    fd, temporary_name = tempfile.mkstemp(
        prefix=".stage0a-", suffix=".tmp", dir=directory
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(
                payload,
                handle,
                ensure_ascii=False,
                separators=(",", ":"),
                allow_nan=False,
            )
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temporary_name, 0o600)
        os.replace(temporary_name, directory / filename)
    finally:
        try:
            os.unlink(temporary_name)
        except FileNotFoundError:
            pass


@router.get("/environment")
def diagnostic_environment() -> dict[str, Any]:
    """Return server/host metadata needed to reproduce a Stage 0A run."""
    _require_enabled()
    return _server_environment()


@router.post("/results", status_code=201)
async def save_diagnostic_result(request: Request) -> dict[str, Any]:
    """Validate, sanitize, and atomically persist one browser export."""
    _require_enabled()
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > _MAX_RESULT_BYTES:
                raise HTTPException(
                    status_code=413, detail="diagnostics result is too large"
                )
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid content-length")

    body = await request.body()
    if len(body) > _MAX_RESULT_BYTES:
        raise HTTPException(
            status_code=413, detail="diagnostics result is too large"
        )
    try:
        payload = json.loads(body, parse_constant=_invalid_constant)
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail="invalid JSON") from exc
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="result must be an object")

    session_id, scenario = _extract_identity(payload)
    sanitized = _sanitize_json(payload)
    saved_at = datetime.now(timezone.utc)
    sanitized["_serverReceipt"] = {
        "savedAt": saved_at.isoformat(),
        "sanitized": True,
    }

    timestamp = saved_at.strftime("%Y%m%dT%H%M%S.%fZ")
    filename = f"{timestamp}_{scenario}_{session_id}.json"
    _atomic_write_json(Path(STAGE0A_RESULTS_DIR), filename, sanitized)
    return {
        "saved": True,
        "sessionId": session_id,
        "filename": filename,
    }
