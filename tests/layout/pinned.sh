#!/usr/bin/env bash
# Run the layout tests in the pinned Playwright image. CI uses this script too.
# Do not change the image without regenerating tests/layout/baseline/ in the new one.
set -euo pipefail
cd "$(dirname "$0")/../.."

IMAGE="${LAYOUT_IMAGE:-mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5}"

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is required so screenshots match CI. Without it, run the Layout tests workflow" >&2
  echo "with regenerate_baselines (Actions → Layout tests → Run workflow) and download the artifact." >&2
  exit 2
fi
if [[ ! -d node_modules/playwright-core ]]; then
  npm ci
fi

exec docker run --rm --init --shm-size=1g \
  -v "$PWD":/work \
  -w /work \
  --user "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -e LANG=C.UTF-8 \
  -e LC_ALL=C.UTF-8 \
  -e LAYOUT_PINNED=1 \
  "$IMAGE" \
  bash -lc 'set -euo pipefail
    export LAYOUT_BROWSER="$(node -e "process.stdout.write(require(\"playwright-core\").chromium.executablePath())")"
    if [[ ! -x "$LAYOUT_BROWSER" ]]; then
      echo "Pinned Chromium not found at $LAYOUT_BROWSER" >&2
      exit 2
    fi
    echo "Pinned image browser: $LAYOUT_BROWSER"
    node tests/layout/run.js "$@"
  ' bash "$@"
