"""Application configuration for the Dance Teacher backend.

Centralizes environment limits, CORS settings and on-disk directories so that
every module reads from a single source of truth.
"""
from __future__ import annotations

import os

# backend/  (this file lives in backend/app/core/config.py)
BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

DATA_DIR = os.getenv("DANCE_TEACHER_DATA_DIR", os.path.join(BACKEND_DIR, "data"))
TASKS_DIR = os.path.join(DATA_DIR, "tasks")
UPLOAD_DIR = os.path.join(DATA_DIR, "uploads")
WAV_DIR = os.path.join(DATA_DIR, "wav")
STAGE0A_RESULTS_DIR = os.path.join(
    DATA_DIR, "performance", "stage0a", "raw"
)

# Stage 0A performance diagnostics are deliberately opt-in.  The router is
# registered in every build so a benchmark image and the normal local image
# stay identical, but its handlers return 404 unless this flag is enabled.
# Read the environment at request time (rather than once at import time) so
# tests and one-off benchmark launches can toggle it without changing product
# configuration.
PERF_DIAGNOSTICS_ENV = "PERF_DIAGNOSTICS"


def performance_diagnostics_enabled() -> bool:
    """Return whether the development-only Stage 0A API is enabled."""
    return os.getenv(PERF_DIAGNOSTICS_ENV, "").strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }

# Video constraints (PRD §7 / system design §7).
MAX_FILE_MB = 500
MAX_DURATION_SEC = 600  # 10 minutes
ALLOWED_EXTENSIONS = (".mp4", ".webm", ".mov")
# Keep each browser request comfortably below the edge/proxy size at which
# mobile uploads were observed to reset. Large videos are assembled server-side.
UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024

# CORS: dev server runs on Vite's default port. Override via the CORS_ORIGINS
# env var (comma-separated) when deployed, e.g. the Cloudflare Pages URL.
_CORS_ENV = os.getenv("CORS_ORIGINS", "")
CORS_ORIGINS = [o.strip() for o in _CORS_ENV.split(",") if o.strip()] or [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
]

# Beat-detection tuning.
LOW_CONFIDENCE_THRESHOLD = 0.6  # below this we flag beatLowConfidence
SLOW_BEAT_BPM = 70.0            # below -> likely half-tempo, apply octave up
FAST_BEAT_BPM = 200.0           # above -> likely double-tempo, apply octave down
DEFAULT_BPM = 120.0

# Progress polling interval used by the frontend (ms).
POLL_INTERVAL_MS = 1000


def ensure_dirs() -> None:
    """Create all on-disk directories used at runtime (idempotent)."""
    for directory in (DATA_DIR, TASKS_DIR, UPLOAD_DIR, WAV_DIR):
        os.makedirs(directory, exist_ok=True)
