# Ambientes

Um arquivo por cliente/workspace com o que muda entre eles. Copie `exemplo.json` para `<cliente>.json`
e preencha. Campos vazios usam o padrão: o app escolhe os modelos Claude mais novos do gateway, um
warehouse serverless do workspace e o Volume/Lakebase com os nomes padrão.

- `app.nome`: nome do Databricks App (minúsculas, números e hífens, até 30 caracteres).
- `app.grupoUsuarios`: grupo que pode usar o app (CAN_USE). Vazio: só quem fez o setup.
- `arquivos.catalogo`: **obrigatório**; o setup cria `schema` e `volume` nele, se não existirem.
- `lakebase.projeto`: criado se não existir (estado da Fábrica, com o dono em cada linha).
- `warehouseId`: warehouse do MCP de SQL; vazio = um serverless do workspace.
- `modelos.*`: fixam um model service (ex.: `system.ai.claude-sonnet-4-5`); vazio = o mais novo do gateway.
  `schemasExtras` lista schemas com model services próprios do cliente (`catalogo.schema`).
- `app.fuso`: fuso dos horários (agendados e relógio do app); padrão `America/Sao_Paulo`.
- `modelos.planejador` / `residente` / `mestre`: modelo do planejador de Times, do resumo do Residente e do
  Mestre de obras (apelido `sonnet`/`opus`/`haiku` ou nome completo); vazio = o padrão de cada um.
- `permissoes.modoPadrao`: como os agentes começam (`default` pergunta antes de agir; `acceptEdits`, `plan`,
  `auto`). `permitirSemPerguntas`: libera o modo "Sem perguntas" (bypassPermissions) — desligado por padrão,
  porque todos os agentes dividem o mesmo container.
- `mcp.schemasExtras`: schemas com MCP services próprios do cliente; `sqlEscrita` libera SQL de escrita.
- `skills`: de onde vêm as skills oficiais (sempre a última release por padrão) e a URL de busca de skills que os
  agentes usam quando falta uma. O Job de atualização é **manual** (Configurações → Skills → Atualizar agora);
  `agendamento` (cron Quartz) agenda, se o cliente quiser.
- `app.administradores`: e-mails que podem mudar as Configurações no app (`"*"` = todos); vazio = quem rodou o setup.

Uso: notebook `setup/Setup da Fabrica` (serverless) ou, no terminal,
`uv run --with databricks-sdk python setup/fabrica_setup.py --ambiente ambientes/<cliente>.json --perfil <perfil>`.

Os arquivos de clientes ficam fora do git (só `exemplo.json` é versionado).
