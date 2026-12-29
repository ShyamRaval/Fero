#!/bin/bash
cd "$(dirname "$0")" || exit 1
if command -v python3 >/dev/null 2>&1; then
  exec python3 lan-hub.py "$@"
elif command -v python >/dev/null 2>&1; then
  exec python lan-hub.py "$@"
else
  echo "Python 3 was not found. Install Python 3 and try again."
  read -r -p "Press Enter to close..."
  exit 1
fi
