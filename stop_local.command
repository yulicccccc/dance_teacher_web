#!/bin/bash
# Finder 入口：停止本地服务，不删除视频、练习数据或 Docker 镜像。

set -Eeuo pipefail

export PATH="/usr/local/bin:/opt/homebrew/bin:/Applications/Docker.app/Contents/Resources/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_PORT="${DANCE_TEACHER_PORT:-8000}"
COMPOSE_FILE="$APP_DIR/compose.yaml"

NATIVE_EXIT=0
python3 "$APP_DIR/scripts/local/start_native.py" --root "$APP_DIR" --port "$APP_PORT" --stop || NATIVE_EXIT=$?
if [ "$NATIVE_EXIT" -eq 0 ]; then
  exit 0
elif [ "$NATIVE_EXIT" -ne 1 ]; then
  exit "$NATIVE_EXIT"
fi
if ! python3 "$APP_DIR/scripts/local/start_native.py" --docker-ready; then
  echo "Docker Desktop 当前没有运行，本地版已经是停止状态。"
  exit 0
fi

docker compose \
  --project-directory "$APP_DIR" \
  --file "$COMPOSE_FILE" \
  stop

echo "舞蹈老师本地版已停止；视频和练习数据均已保留。"
