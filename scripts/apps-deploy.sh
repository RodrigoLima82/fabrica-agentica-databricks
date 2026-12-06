#!/usr/bin/env zsh
# Deploy da Fábrica pelo terminal: o mesmo setup do notebook (setup/fabrica_setup.py), com o arquivo de
# ambiente do cliente. Compila o front-end aqui antes (no notebook, o app compila na subida).
# Uso: zsh scripts/apps-deploy.sh <ambiente> <perfil> [etapas]
#   ex.: zsh scripts/apps-deploy.sh meu-cliente meu-perfil pacote,enviar,app,deploy
set -euo pipefail
AMBIENTE=${1:?uso: apps-deploy.sh <ambiente> <perfil> [etapas]}
PERFIL=${2:?uso: apps-deploy.sh <ambiente> <perfil> [etapas]}
ETAPAS=${3:-}
ROOT=${0:A:h:h}
cd $ROOT
[[ -f ambientes/$AMBIENTE.json ]] || { echo "não achei ambientes/$AMBIENTE.json (copie ambientes/exemplo.json)"; exit 1; }
echo "→ build do front-end"
npm run build >/dev/null
uv run --quiet --with databricks-sdk python setup/fabrica_setup.py --ambiente ambientes/$AMBIENTE.json --perfil $PERFIL ${ETAPAS:+--etapas=$ETAPAS}
