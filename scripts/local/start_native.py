#!/usr/bin/env python3
"""Bounded native fallback for the one-click launcher; never stop strangers."""
from __future__ import annotations

import argparse
import fcntl
import json
import os
from pathlib import Path
import shlex
import signal
import socket
import subprocess
import sys
import time
import urllib.request


class LaunchError(RuntimeError):
    pass


def run_bounded(command: list[str], timeout: float = 5) -> subprocess.CompletedProcess:
    """A stalled Docker client must not stall Finder or leave its children behind."""
    process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               text=True, start_new_session=True)
    try:
        stdout, stderr = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGTERM)
            process.communicate(timeout=1)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
        except ProcessLookupError:
            process.communicate()
        raise LaunchError(f"命令超时：{command[0]}")
    return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)


def health_version(port: int) -> str | None:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as response:
            result = json.loads(response.read(8192))
        if result.get("status") == "ok" and isinstance(result.get("version"), str):
            return result["version"]
    except (OSError, ValueError):
        pass
    return None


def port_busy(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            return True
    except OSError:
        return False


def expected_command(root: Path, port: int) -> list[str]:
    return [str(root / "backend/.venv/bin/python"), "-m", "uvicorn", "app.main:app",
            "--host", "127.0.0.1", "--port", str(port)]


def process_identity(pid: int) -> tuple[list[str], str] | None:
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 1:
        return None
    command = run_bounded(["/bin/ps", "-p", str(pid), "-o", "command="])
    birth = run_bounded(["/bin/ps", "-p", str(pid), "-o", "lstart="])
    if command.returncode or birth.returncode or not birth.stdout.strip():
        return None
    try:
        return shlex.split(command.stdout.strip()), birth.stdout.strip()
    except ValueError:
        return None


def read_owned(marker: Path, root: Path, port: int) -> dict | None:
    try:
        record = json.loads(marker.read_text())
        if (record.get("root") != str(root) or record.get("port") != port
                or record.get("command") != expected_command(root, port)):
            return None
        identity = process_identity(record.get("pid"))
        if identity != (record["command"], record.get("started")):
            return None
        return record
    except (OSError, ValueError, KeyError, LaunchError, AttributeError, TypeError):
        return None


def stop_owned(marker: Path, root: Path, port: int) -> bool:
    record = read_owned(marker, root, port)
    if not record:
        return False
    # Verify immediately before signalling; stale or forged marker never suffices.
    if process_identity(record["pid"]) != (record["command"], record["started"]):
        raise LaunchError("启动进程身份已改变；没有停止任何程序。")
    try:
        os.kill(record["pid"], signal.SIGTERM)
    except ProcessLookupError:
        pass
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if process_identity(record["pid"]) is None:
            marker.unlink(missing_ok=True)
            return True
        time.sleep(0.2)
    raise LaunchError("本地服务尚未退出；没有强制终止或覆盖它。")


def open_app(port: int, version: str) -> None:
    if sys.platform == "darwin":
        run_bounded(["/usr/bin/open", f"http://localhost:{port}/?v={version}"])


def check_runtime(root: Path) -> None:
    python = root / "backend/.venv/bin/python"
    if not python.is_file() or not (root / "frontend/dist/index.html").is_file():
        raise LaunchError("本机运行环境或网页构建缺失；没有自动下载或安装任何东西。")
    imports = run_bounded([str(python), "-c",
                           "import fastapi,uvicorn,librosa,numpy,multipart,ffmpeg,soundfile"], 45)
    if imports.returncode:
        raise LaunchError("项目现有 Python 环境依赖不完整；请保留日志并让维护者检查。")


def stem_environment(root: Path) -> dict[str, str]:
    """Opt in only the one-click native, loopback service to preinstalled
    offline stems. Missing/invalid optional assets never prevent core startup.
    Metadata checks do not import Torch or download anything.
    """
    disabled = {"DANCE_TEACHER_STEMS": "0"}
    python = root / "artifacts/stem-validation/runtime/.venv/bin/python"
    models = root / "artifacts/stem-validation/models"
    if not python.is_file() or not models.is_dir():
        return disabled
    try:
        packages = run_bounded([str(python), "-c",
                               "import importlib.metadata as m; "
                               "assert m.version('demucs') == '4.1.0'; "
                               "assert m.version('torch') == '2.2.2'; "
                               "m.version('numpy'); m.version('soundfile')"], 10)
        if packages.returncode:
            return disabled
        # Reuse the worker's pinned local hash contract without importing its
        # heavy inference dependencies. The coordinator must support STOP ACK.
        assets = run_bounded([str(root / "backend/.venv/bin/python"), "-c",
                             "import os,sys; from pathlib import Path; "
                             "assert all(hasattr(os,n) for n in ('waitid','WSTOPPED','WNOWAIT')); "
                             "sys.path.insert(0,sys.argv[1]); "
                             "from app.workers.stem_separator import pinned_model_files; "
                             "pinned_model_files(Path(sys.argv[2]))",
                             str(root / "backend"), str(models)], 15)
        if assets.returncode:
            return disabled
    except (OSError, LaunchError):
        return disabled
    return {"DANCE_TEACHER_STEMS": "1", "DANCE_TEACHER_STEM_PYTHON": str(python),
            "DANCE_TEACHER_STEM_MODELS": str(models)}


def docker_ready() -> bool:
    try:
        return run_bounded(["docker", "info"], 5).returncode == 0
    except (FileNotFoundError, LaunchError):
        return False


def launch(root: Path, port: int, *, stop: bool = False, no_open: bool = False,
           startup_timeout: float = 150) -> int:
    root = root.resolve()
    runtime = root / "artifacts/local-runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    marker = runtime / f"native-{port}.json"
    with (runtime / f"launch-{port}.lock").open("a") as lock:
        deadline = time.monotonic() + 15
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise LaunchError("另一个启动器正在准备本地服务，请稍后再双击。")
                time.sleep(0.2)
        if stop:
            if stop_owned(marker, root, port):
                print("舞蹈老师本机服务已停止；视频和练习数据均已保留。")
                return 0
            return 1
        version = (root / "VERSION").read_text().strip()
        current_version = health_version(port)
        if current_version == version:
            print(f"本地 v{version} 已经运行。")
            if not no_open:
                open_app(port, version)
            return 0
        owned = read_owned(marker, root, port)
        if owned:
            if owned.get("version") == version:
                # Reuse an owned process that is still doing its startup warmup.
                return wait_ready(root, port, version, marker, no_open, startup_timeout)
            stop_owned(marker, root, port)
            current_version = health_version(port)
        stem_options = stem_environment(root)
        native_stems = stem_options["DANCE_TEACHER_STEMS"] == "1"
        # An installed offline Stem runtime belongs to the native service, not
        # the default-disabled container. Keep it available after Docker recovers.
        if not native_stems and docker_ready():
            return 1  # Preserve the existing Docker launcher when its engine works.
        if current_version is not None or port_busy(port):
            raise LaunchError(f"端口 {port} 已被其他或未确认的服务占用；没有停止或替换它。")
        check_runtime(root)
        command = expected_command(root, port)
        environment = os.environ.copy()
        environment.update(APP_VERSION=version, FRONTEND_DIST=str(root / "frontend/dist"),
                           DANCE_TEACHER_DATA_DIR=str(root / "backend/data"),
                           PERF_DIAGNOSTICS="0", NUMBA_CACHE_DIR=str(root / "backend/.numba_cache"))
        environment.update(stem_options)
        with (runtime / f"native-{port}.log").open("ab") as log:
            process = subprocess.Popen(command, cwd=root / "backend", env=environment,
                                       stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                       start_new_session=True)
        identity = process_identity(process.pid)
        if not identity or identity[0] != command:
            raise LaunchError("无法确认刚启动服务的身份；请检查本地启动日志。")
        marker.write_text(json.dumps({"pid": process.pid, "root": str(root), "port": port,
                                      "version": version, "command": command,
                                      "started": identity[1]}, ensure_ascii=False))
        marker.chmod(0o600)
        message = ("正在用现有本机环境启动音乐分轨版（不需要终端操作）……" if native_stems
                   else "Docker 暂不可用，正在用项目现有本机环境启动（不需要终端操作）……")
        print(message, flush=True)
        return wait_ready(root, port, version, marker, no_open, startup_timeout)


def wait_ready(root: Path, port: int, version: str, marker: Path, no_open: bool,
               timeout: float) -> int:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if health_version(port) == version:
            print(f"本地 v{version} 已启动：http://localhost:{port}/?v={version}")
            if not no_open:
                open_app(port, version)
            return 0
        if not read_owned(marker, root, port):
            raise LaunchError(f"本地服务已退出；请查看 {marker.parent / f'native-{port}.log'}")
        time.sleep(0.5)
    raise LaunchError("本地服务还在启动或初始化；请稍后再双击，不会重复创建服务。")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--stop", action="store_true")
    parser.add_argument("--no-open", action="store_true")
    parser.add_argument("--docker-ready", action="store_true")
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535:
        parser.error("port must be between 1024 and 65535")
    try:
        if args.docker_ready:
            return 0 if docker_ready() else 1
        return launch(args.root, args.port, stop=args.stop, no_open=args.no_open)
    except (LaunchError, OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
