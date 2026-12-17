#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ! -x .venv/bin/python ]]; then
  python_bin="${PYTHON:-python3.11}"
  if ! command -v "$python_bin" > /dev/null; then
    echo 'Install Python 3.11 or set PYTHON to the interpreter path.' >&2
    exit 1
  fi
  "$python_bin" -m venv .venv
fi
.venv/bin/python -m pip install -r tools/requirements-capture.txt
.venv/bin/python tools/setup_capture.py
.venv/bin/python -c 'import cv2, onnxruntime, open3d, pycolmap, qrcode; print("Local mapping environment in place")'
