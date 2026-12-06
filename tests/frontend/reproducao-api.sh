#!/bin/bash
# Reproduz, pela API local, os cenários que precisam de estado (time com pergunta, erro de planejamento).
# Pré-requisito: start-server.sh rodando (porta 8250, FE_TMP padrão /tmp/fabrica-fe-test).
# Não toca no Fábrica real: usa só o token do servidor de teste.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
T="${FE_TMP:-/tmp/fabrica-fe-test}"
PORT="${FE_PORT:-8250}"
BASE="http://127.0.0.1:$PORT"
TOK="$(cat "$T/home/.fabrica/token")"
H=(-H "X-Fabrica-Token: $TOK" -H "Content-Type: application/json")

echo "1) Time de exemplo (sem Claude real: os papéis são sessões do claude falso)"
curl -s -m 20 -X POST "${H[@]}" --data-binary @"$HERE/plano-time-exemplo.json" "$BASE/api/teams" | head -c 200; echo

echo "2) Pergunta de um papel (o que o agente faria com 'fabrica ask')"
KEY="$(curl -s -m 5 "${H[@]}" "$BASE/api/teams" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[0].agentKeys.backend))')"
curl -s -m 10 -X POST "${H[@]}" -d "{\"agent\":\"$KEY\",\"cmd\":\"ask\",\"args\":[\"Qual\",\"formato\",\"dos\",\"dados?\"]}" "$BASE/api/cli"; echo

echo "3) Resposta vazia (a UI deveria impedir; o servidor responde 400 'resposta vazia')"
TID="$(curl -s -m 5 "${H[@]}" "$BASE/api/teams" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[0].id))')"
QID="$(curl -s -m 5 "${H[@]}" "$BASE/api/teams" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s)[0].questions.find(q=>!q.answer).id))')"
curl -s -m 10 -X POST "${H[@]}" -d "{\"qid\":\"$QID\",\"answer\":\"   \"}" "$BASE/api/teams/$TID/answer"; echo

echo "4) Planejamento com o claude falso (-p): erro cru esperado na UI de Times"
curl -s -m 60 -X POST "${H[@]}" -d "{\"goal\":\"teste\",\"cwd\":\"$T/projeto-b\"}" "$BASE/api/teams/plan" | head -c 300; echo
