#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")/.."
if ! command -v python3 >/dev/null 2>&1; then
  echo "Для запуска нужен Python 3. Смотри README.md."
  exit 1
fi
exec python3 scripts/local.py "$@"
