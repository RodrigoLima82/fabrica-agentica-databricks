#!/bin/bash
# Encerra SOMENTE o PID iniciado por start-server.sh, e o tmux de teste (socket fabrica-fe-test).
set -uo pipefail
T="${FE_TMP:-/tmp/fabrica-fe-test}"
if [ -f "$T/pid" ]; then
  PID="$(cat "$T/pid")"
  kill "$PID" 2>/dev/null && echo "PID $PID encerrado" || echo "PID $PID já não existia"
  rm -f "$T/pid"
fi
tmux -L fabrica-fe-test kill-server 2>/dev/null && echo "tmux de teste encerrado" || true
