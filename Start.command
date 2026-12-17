#!/bin/bash
# Reuse the running workspace to preserve browser storage on the same port.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if [ -s "$HOME/.nvm/nvm.sh" ] && ! command -v node >/dev/null; then
  set +u
  source "$HOME/.nvm/nvm.sh"
  set -u
fi
if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo 'Install Node.js 22.18 or later and reopen the workspace.'
  exit 1
fi
url='http://127.0.0.1:5186'
if node --input-type=module -e '
  try {
    const response=await fetch("http://127.0.0.1:5186/api/workshop/status",{signal:AbortSignal.timeout(2000)})
    const data=await response.json()
    if (!Array.isArray(data.scenes) || typeof data.ready!=="boolean" || !("phone" in data)) process.exit(1)
  } catch { process.exit(1) }
'; then
  echo 'World Simulator is already running.'
  if [[ "${WORLD_NO_OPEN:-}" != "1" ]]; then /usr/bin/open "$url/?import=1"; fi
  exit 0
fi
if [[ ! -x node_modules/.bin/vite ]]; then
  echo 'Installing workspace dependencies…'
  npm ci
fi
if [[ ! -x .venv/bin/python || ! -f .cache/models/depth.onnx || ! -f .cache/models/yolox.onnx ]]; then
  echo 'The viewer is ready. To enable reconstruction, run npm run setup:capture.'
fi
echo 'Keep this window open. Press Control+C to stop the server.'
if [[ "${WORLD_NO_OPEN:-}" == "1" ]]; then
  exec npm run dev -- --port 5186
else
  exec npm run dev -- --port 5186 --open '/?import=1'
fi
