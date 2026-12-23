#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../../../.." && pwd)"
SESSION="${PLAYWRIGHT_CLI_SESSION:-tb64-t09-pw09}"
CLI_JS="${PLAYWRIGHT_CLI_JS:-}"

if [[ -z "${CLI_JS}" ]]; then
  for candidate in "${HOME}"/.npm/_npx/*/node_modules/@playwright/cli/playwright-cli.js; do
    if [[ -f "${candidate}" ]]; then
      CLI_JS="${candidate}"
      break
    fi
  done
fi

if [[ -n "${CLI_JS}" ]]; then
  CLI=(node "${CLI_JS}")
else
  CLI=(bash "${PLAYWRIGHT_CLI_WRAPPER:-${HOME}/.codex/skills/playwright/scripts/playwright_cli.sh}")
fi

SERVER_PID=""
cleanup() {
  "${CLI[@]}" -s="${SESSION}" close >/dev/null 2>&1 || true
  if [[ -n "${SERVER_PID}" ]]; then
    kill "${SERVER_PID}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if ! curl -fsS http://127.0.0.1:5199/ >/dev/null 2>&1; then
  mkdir -p "${ROOT_DIR}/output/playwright/tb64"
  (
    cd "${ROOT_DIR}/MemoryPanel/web"
    npm run dev -- --host 127.0.0.1 --port 5199 --strictPort
  ) >"${ROOT_DIR}/output/playwright/tb64/t09-vite.log" 2>&1 &
  SERVER_PID=$!
  for _ in {1..60}; do
    if curl -fsS http://127.0.0.1:5199/ >/dev/null 2>&1; then break; fi
    sleep 1
  done
fi

"${CLI[@]}" -s="${SESSION}" open about:blank >/dev/null
cd "${ROOT_DIR}"
"${CLI[@]}" -s="${SESSION}" run-code \
  --filename="${SCRIPT_DIR}/change-impact-acceptance.js" --raw
