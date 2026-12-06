#!/bin/sh
# Fábrica Agêntica — encaminha eventos de hook do Claude Code para o painel local.
# Nunca bloqueia o Claude: envia em background, com timeout curto, e sempre sai com 0.
FABRICA_DIR="${FABRICA_HOME:-$HOME/.fabrica}"
HDR="$FABRICA_DIR/hook-headers"
if [ ! -r "$HDR" ]; then
  cat >/dev/null
  exit 0
fi
payload=$(cat)
url="${FABRICA_URL:-http://127.0.0.1:4777}/api/hook"
(
  printf '%s' "$payload" | curl -s -m 2 -X POST \
    -H 'Content-Type: application/json' \
    -H @"$HDR" \
    -H "X-Fabrica-Agent: ${FABRICA_AGENT_ID:-}" \
    -H "X-Cmux-Workspace: ${CMUX_WORKSPACE_ID:-}" \
    -H "X-Cmux-Surface: ${CMUX_SURFACE_ID:-}" \
    --data-binary @- "$url" >/dev/null 2>&1 &
)
exit 0
