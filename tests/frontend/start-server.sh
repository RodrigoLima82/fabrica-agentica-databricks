#!/bin/bash
# Sobe o servidor da Fábrica isolado para testes de front-end.
# Uso: start-server.sh            (limpa $FE_TMP e sobe do zero; porta 8250 por padrão)
#      FE_KEEP=1 start-server.sh  (sobe de novo sem apagar $FE_TMP, para testar reconexão)
# PID em $FE_TMP/pid. Nunca usa o HOME real, o socket tmux `fabrica` nem a porta 4777.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
T="${FE_TMP:-/tmp/fabrica-fe-test}"
PORT="${FE_PORT:-8250}"
if [ "$PORT" = "4777" ]; then echo "porta 4777 é do Mac real: abortando" >&2; exit 1; fi
if [ "${FE_KEEP:-0}" != "1" ]; then
  rm -rf "$T"
fi
mkdir -p "$T/home/.claude"
export HOME="$T/home"
export FABRICA_HOME="$T/home/.fabrica"
export FABRICA_CLAUDE_DIR="$T/home/.claude"
export FABRICA_PORT="$PORT"
export FABRICA_TERMINAL=pty
export FABRICA_TMUX_SOCKET="fabrica-fe-test"
export FABRICA_NO_NOTIFY=1
export PATH="$REPO/tests/frontend/fake-bin:$PATH"
cd "$REPO"
node --experimental-strip-types --experimental-sqlite --no-warnings server/main.ts >> "$T/server.log" 2>&1 &
echo $! > "$T/pid"
echo "servidor PID $(cat "$T/pid") em http://127.0.0.1:$PORT (HOME=$T/home)"
