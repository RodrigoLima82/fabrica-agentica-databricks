# 🏭 Fábrica Agêntica no Databricks Apps

Uma fábrica de agentes Claude Code por pessoa, dentro de um Databricks App. Os modelos passam pelo Unity AI Gateway com a identidade de quem usa, os dados vêm do Unity Catalog, o estado fica no Lakebase e os arquivos num Volume.

## O que é

Times de dados e engenharia querem usar agentes de código como o Claude Code. Do jeito comum, cada pessoa roda o agente na própria máquina, com a própria chave, e nada disso passa pela governança do workspace. A Fábrica leva os agentes para dentro da plataforma:

- **Uma fábrica por pessoa.** Quem abre o app entra pelo SSO do workspace e ganha a própria fábrica, com seus agentes, times, agendados e configurações.
- **Identidade de quem usa.** Os agentes chamam os modelos e os MCP services do Unity AI Gateway com o token OAuth da pessoa (OBO). O service principal do app é só o fallback, e o painel mostra quando ele está em uso.
- **Nada roda sem permissão.** Com o modo padrão, o agente pede antes de executar comandos, e a pessoa aprova no terminal, no navegador. O modo "Sem perguntas" vem desligado.
- **Painel completo.** Lista de agentes com estado, custo e atividade; Chão de fábrica em pixel-art; times por papéis; agendados; retomada de sessões; Mestre de obras e Residente; Configurações.

## Como funciona

- `apps/boot.mjs`: instala o plugin oficial da Databricks no Claude Code (a partir do Volume, com o pacote do app como reserva), sobe a Fábrica de sistema na porta 9000 (diagnóstico em `/apps-diag`) e o roteador na porta pública.
- `apps/router.mjs`: lê `X-Forwarded-Email` e entrega cada requisição (e cada WebSocket) ao `server/main.ts` daquela pessoa, com HOME em `/home/app/users/<pessoa>` e uma porta livre do loopback, a partir da 9100.
- `server/gateway.ts`: guarda o token da pessoa (só com escopo `ai-gateway` ou `all-apis`) e o entrega ao Claude Code por `apiKeyHelper`. O CLI `databricks` dos agentes autentica por `metadata-service`, no loopback. Os MCPs são os `system.ai.*` do gateway que respondem com a identidade atual, mais o `databricks-sql` (só leitura, por padrão).
- `server/ptyhost.ts`: os terminais são PTYs (`@lydell/node-pty` + `@xterm/headless`), porque a imagem do Apps não tem tmux nem zsh.
- `server/lakebase.ts`: o SQLite local continua sendo o banco do dia a dia, e toda escrita vai em lotes para o Lakebase (schema `fabrica`, com o dono em cada linha). Um container novo restaura dali.
- `apps/volume.mjs`: snapshot em tar.gz da pasta de cada pessoa no Volume, restaurado na primeira visita e salvo a cada minuto, se mudou, e no desligamento.
- `server/volumes.ts`: uma pasta de um Volume pode ser a pasta de trabalho de um agente. Ela é espelhada no container e as mudanças voltam ao Volume em cerca de 2 s, com a identidade da pessoa.
- `apps/config.mjs` e `server/settings.ts`: as Configurações do app (modelos, permissões, MCP, skills, fuso) ficam em `<Volume>/_config/fabrica.json`, e só os administradores salvam.
- `apps/principal.mjs`: só o app com o nome de `FABRICA_APP_PRINCIPAL` grava estado. Uma cópia do mesmo pacote (uma homologação, um app de teste) sobe sem espelho no Lakebase e sem snapshots no Volume.
- Skills: um Job serverless publica no Volume a última release de `databricks/databricks-agent-skills`. A pessoa dispara em Configurações → Skills → "Atualizar agora", e o app reinstala.

## Estrutura

| Pasta | O que tem |
|---|---|
| `apps/` | Entrada no Databricks Apps: boot, roteador por pessoa, Configurações, snapshots no Volume |
| `server/` | Servidor da Fábrica (TypeScript, Node 22.6+): agentes, times, agendados, gateway, Lakebase, Volumes; testes em `server/test/` |
| `web/` | Painel (React + Vite) e o Chão de fábrica em `web/src/palco/` |
| `setup/` | `fabrica_setup.py` e o notebook `Setup da Fabrica`: provisionam e deployam num workspace |
| `ambientes/` | Um arquivo de configuração por cliente; só `exemplo.json` vai para o git |
| `scripts/` | Deploy pelo terminal, smoke e testes de ponta a ponta no app, modo Mac |
| `tests/` | Testes funcionais, de desempenho e de front-end contra um app no ar |
| `shared/`, `bin/`, `hooks/` | Tipos comuns, o CLI `fabrica` dos times e o hook do Claude Code |
| `mac/` | App nativo para o modo local no Mac |

## Subir num workspace

1. Crie o arquivo de ambiente. Os campos estão em [`ambientes/README.md`](ambientes/README.md); vazio usa o padrão (os modelos Claude mais novos do gateway, um warehouse serverless).

   ```bash
   cp ambientes/exemplo.json ambientes/<cliente>.json
   ```

2. Autentique o Databricks CLI com OAuth:

   ```bash
   databricks auth login -p <perfil> --host https://<workspace>
   ```

3. Rode o setup pelo terminal. O script compila o front-end antes:

   ```bash
   zsh scripts/apps-deploy.sh <cliente> <perfil>
   ```

   Também dá para chamar o setup direto (`uv run --with databricks-sdk python setup/fabrica_setup.py --ambiente ambientes/<cliente>.json --perfil <perfil>`) ou rodar o notebook `setup/Setup da Fabrica` em computação serverless; no notebook, o app compila o front-end na subida.

As etapas são `verificar`, `lakebase`, `arquivos`, `skills`, `job`, `pacote`, `enviar`, `app`, `deploy` e `permissoes`. `--etapas` roda só algumas, e rodar de novo atualiza sem recriar o que já existe. O setup confere se o gateway tem modelos Claude, cria o projeto Lakebase, o schema e o Volume, publica as skills, cria o Job, monta o pacote com o `app.yaml` do ambiente e sobe o app standalone, MEDIUM, com os recursos (warehouse, Lakebase, Volume e Job) e os escopos de usuário (`ai-gateway`, `sql`, `genie`, `mcp.*`, `sandbox`, `catalog.*` e `files`).

## Testar

```bash
npm test    # testes do servidor (node --test)
```

Contra um app no ar, com um token OAuth da pessoa (o proxy do Apps recusa PAT):

```bash
export DATABRICKS_TOKEN=$(databricks auth token -p <perfil> | python3 -c 'import json,sys;print(json.load(sys.stdin)["access_token"])')
node scripts/apps-smoke.mjs <url-do-app> --create-agent        # smoke, com um agente de verdade
node scripts/apps-persist-test.mjs <url-do-app> antes          # depois: apps stop/start e rode com "depois"
node scripts/apps-sessoes-test.mjs <url-do-app>                # retomada de conversas
```

Os testes de `tests/funcional` e `tests/performance` usam `FABRICA_APP_URL` e o perfil do ambiente testado.

## Armadilhas

- O app não tem internet em tempo de execução. O npm só roda no build, pelo mirror do workspace.
- O gateway recusa cabeçalhos `anthropic-beta`: a Fábrica exporta `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` para os agentes.
- O aviso "auto mode default?" do Claude Code trava agente headless: a Fábrica marca `hasSeenAutoDefaultNudge` e `hasSeenAutoDefaultNotice` no `~/.claude.json` de cada pessoa.
- O token da pessoa dura cerca de 1 h, e uma sessão do navegador aberta antes de mudar os escopos continua com os antigos: faça logout e login.
- `iam.current-user:read` e `unity-catalog` não são escopos válidos de app. Listar volumes usa `SHOW VOLUMES` pela SQL Statement API, com o escopo `sql` da pessoa.
- App dentro de um App Space fica preso ao menor compute: a Fábrica é standalone, MEDIUM.
- No Apps da AWS há um node exporter do Prometheus na 9100. O roteador só entrega porta livre.
- `PATCH /api/2.0/apps/<nome>` trata `resources` e `user_api_scopes` juntos: mande os dois no mesmo corpo, ou um apaga o outro.

## Limites

- Todas as pessoas dividem o mesmo container e o mesmo usuário Unix. A separação é de dados e de identidade, não é uma barreira contra um agente malicioso. Use com uma equipe confiável e passe por uma revisão de segurança antes de qualquer uso em produção.
- O app não acrescenta controle de acesso a dados: o agente lê o que a identidade da pessoa já pode ler no Unity Catalog.
- Cada agente consome tokens do gateway, cobrados no workspace. O painel mostra o custo por agente; os agendados e o Residente têm teto de gasto.

## Também roda no Mac

O mesmo servidor funciona como painel local das sessões do Claude Code, com os agentes em `tmux -L fabrica`:

```bash
npm install && npm run build
npm start               # http://127.0.0.1:4777
npm run mac:install     # LaunchAgent + "Fábrica Agêntica.app" no Dock
npm run hooks:install   # hooks do Claude Code, com backup do ~/.claude/settings.json
```

Desenvolvimento: `npm run dev` (servidor com reload) e `npm run dev:web` (Vite em :5173).

## Chão de fábrica

Um prédio em pixel-art visto de cima: cada projeto ou time ganha uma sala com uma mesa por agente. O monitor mostra o que o agente está fazendo, e um balão por sala diz a atividade. Quem precisa de você faz fila no sino da Recepção, quem está parado vai para a copa, e os times em rodada de desafio ou síntese se reúnem na sala de Reunião.

A arte (personagens, móveis, pisos, paredes, telas, árvores e carros) é gerada em código pelo módulo de arte do [Habblaud](https://github.com/marmottajr/habblaud), licença MIT, adaptado em `web/src/palco/arte/` (veja `NOTICE.md` lá). O layout do prédio, a simulação e o desenho ficam em `web/src/palco/mapa.ts`, `sim.ts` e `desenho.ts`.

Veja o [ROADMAP](ROADMAP.md).
