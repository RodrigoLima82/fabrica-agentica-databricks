# Databricks notebook source
# MAGIC %md
# MAGIC # 🏭 Fábrica Agêntica — setup completo no Databricks Apps
# MAGIC
# MAGIC Sobe a Fábrica Agêntica neste workspace, do zero ou por cima de uma instalação existente: cada etapa reaproveita o que já existe, então rodar de novo **atualiza** o app.
# MAGIC
# MAGIC **O que este notebook cria (ou reaproveita):**
# MAGIC
# MAGIC | Etapa | Recurso |
# MAGIC |---|---|
# MAGIC | Lakebase | projeto Postgres para o estado da Fábrica (agentes, times, agendados, histórico), com o dono em cada linha |
# MAGIC | Unity Catalog | schema + Volume para os arquivos de cada pessoa (conversas e pastas de trabalho) e as skills |
# MAGIC | Skills | a última release do [databricks-agent-skills](https://github.com/databricks/databricks-agent-skills), publicada no Volume |
# MAGIC | App | o Databricks App (compute MEDIUM, 1 instância) com os recursos (warehouse, Lakebase, Volume) e os escopos de usuário |
# MAGIC | Job | atualização das skills a partir do GitHub (serverless), disparada por você em **Configurações → Skills** |
# MAGIC
# MAGIC **Antes de começar**
# MAGIC 1. Clone o repositório como **Git folder** (Workspace → Create → Git folder) e abra este notebook de dentro dele (`setup/Setup da Fabrica`).
# MAGIC 2. Conecte a **computação serverless** e preencha os widgets acima (ou aponte `ambiente` para um arquivo `ambientes/<cliente>.json` do repositório).
# MAGIC 3. **Run all.** Leva de 10 a 25 minutos na primeira vez (o Lakebase e o compute do app sobem do zero).
# MAGIC
# MAGIC **Requisitos do workspace:** Unity Catalog; Unity Gateway com modelos Claude em `system.ai`; Lakebase; Databricks Apps; permissão para criar app, projeto Lakebase, schema/Volume no catálogo escolhido e Jobs; computação serverless com acesso ao GitHub (para baixar as skills).

# COMMAND ----------

# MAGIC %pip install --quiet --upgrade databricks-sdk
# MAGIC %restart_python

# COMMAND ----------

dbutils.widgets.text("ambiente", "", "Arquivo de ambiente (opcional, ex.: ambientes/cliente.json)")
dbutils.widgets.text("app_nome", "fabrica-agentica", "Nome do app")
dbutils.widgets.text("catalogo", "", "Catálogo (obrigatório)")
dbutils.widgets.text("schema", "fabrica_agentica", "Schema")
dbutils.widgets.text("volume", "arquivos", "Volume")
dbutils.widgets.text("lakebase_projeto", "fabrica-agentica", "Projeto Lakebase")
dbutils.widgets.text("warehouse_id", "", "Warehouse do MCP de SQL (vazio = serverless do workspace)")
dbutils.widgets.text("grupo_usuarios", "", "Grupo que pode usar o app (vazio = só você)")
dbutils.widgets.text("skills_versao", "latest", "Versão das skills (latest ou uma tag)")
dbutils.widgets.text("administradores", "", "Quem muda as Configurações no app (e-mails, vírgula; vazio = você)")

# COMMAND ----------

# MAGIC %md ## 1. Configuração

# COMMAND ----------

import json
import os
import sys
from pathlib import Path

from databricks.sdk import WorkspaceClient

# A raiz do repositório é a pasta acima de setup/ (este notebook vive dentro do Git folder).
caminho_notebook = dbutils.notebook.entry_point.getDbutils().notebook().getContext().notebookPath().get()
RAIZ = Path("/Workspace" + caminho_notebook).parent.parent
sys.path.insert(0, str(RAIZ / "setup"))
import fabrica_setup as fs  # noqa: E402

w_ = lambda k: dbutils.widgets.get(k).strip()  # noqa: E731
sobrescrever = {"app": {}, "arquivos": {}, "lakebase": {}, "skills": {}}
if w_("app_nome"):
    sobrescrever["app"]["nome"] = w_("app_nome")
if w_("grupo_usuarios"):
    sobrescrever["app"]["grupoUsuarios"] = w_("grupo_usuarios")
for widget, chave in (("catalogo", "catalogo"), ("schema", "schema"), ("volume", "volume")):
    if w_(widget):
        sobrescrever["arquivos"][chave] = w_(widget)
if w_("lakebase_projeto"):
    sobrescrever["lakebase"]["projeto"] = w_("lakebase_projeto")
if w_("warehouse_id"):
    sobrescrever["warehouseId"] = w_("warehouse_id")
if w_("skills_versao"):
    sobrescrever["skills"]["versao"] = w_("skills_versao")
if w_("administradores"):
    sobrescrever["app"]["administradores"] = [e.strip() for e in w_("administradores").split(",") if e.strip()]

arquivo = str(RAIZ / w_("ambiente")) if w_("ambiente") else None
cfg = fs.carregar_config(arquivo, sobrescrever)
setup = fs.Setup(cfg, WorkspaceClient(), RAIZ, log=print)
print(f"repositório: {RAIZ}")
print(json.dumps(cfg, indent=2, ensure_ascii=False))

# COMMAND ----------

# MAGIC %md ## 2. Verificar o workspace (Unity Gateway, modelos Claude e MCPs)

# COMMAND ----------

setup.verificar()

# COMMAND ----------

# MAGIC %md ## 3. Lakebase (estado da Fábrica)

# COMMAND ----------

setup.lakebase()

# COMMAND ----------

# MAGIC %md ## 4. Schema e Volume (arquivos de cada pessoa e skills)

# COMMAND ----------

setup.arquivos()

# COMMAND ----------

# MAGIC %md ## 5. Skills oficiais da Databricks (última release do GitHub → Volume)

# COMMAND ----------

setup.skills()
# Job que atualiza as skills (sem agendamento: dispare em Configurações → Skills). Usa o fabrica_setup.py
# deste Git folder: um `git pull` aqui já atualiza o que ele roda.
setup.job(script_no_workspace=str(RAIZ / "setup" / "fabrica_setup.py"))

# COMMAND ----------

# MAGIC %md ## 6. Pacote do app (código + plugin + app.yaml gerado) e envio ao workspace

# COMMAND ----------

setup.pacote()
setup.enviar()

# COMMAND ----------

# MAGIC %md ## 7. App (recursos e escopos de usuário)

# COMMAND ----------

setup.app()

# COMMAND ----------

# MAGIC %md ## 8. Deploy

# COMMAND ----------

setup.deploy()

# COMMAND ----------

# MAGIC %md ## 9. Quem pode usar

# COMMAND ----------

setup.permissoes()

# COMMAND ----------

app = setup.estado.get("app", {})
displayHTML(
    f"""<h2>✅ Fábrica pronta</h2>
<p><a href="{app.get('url')}" target="_blank">{app.get('url')}</a></p>
<ol>
<li>Abra o link e entre com o seu usuário (o primeiro acesso pede consentimento para os escopos do app).</li>
<li>No topo do painel, o selo mostra a sua identidade e os MCPs disponíveis. Para usar Gmail, Microsoft 365, Slack…, faça o login dessas conexões em <i>Catalog → External data → Connections</i>.</li>
<li>Para atualizar o app: <code>git pull</code> neste Git folder e rode este notebook de novo.</li>
<li>Skills e demais ajustes (modelos, permissões, MCPs, busca de skills, fuso): menu <b>⚙️ Configurações</b> do app. O botão <i>Atualizar agora</i> dispara o Job <i>{cfg['app']['nome']} · atualizar skills da Databricks</i>.</li>
</ol>"""
)

# COMMAND ----------

# MAGIC %md
# MAGIC ## (Opcional) Remover a instalação
# MAGIC Apaga o app, o Job, o Volume e o projeto Lakebase **com todos os dados**. Só roda se o widget abaixo estiver com `SIM, REMOVER TUDO`.

# COMMAND ----------

dbutils.widgets.text("remover", "", "Para remover tudo, escreva: SIM, REMOVER TUDO")
if dbutils.widgets.get("remover") == "SIM, REMOVER TUDO":
    nome = cfg["app"]["nome"]
    a = cfg["arquivos"]
    for passo, fn in (
        ("app", lambda: setup.api("DELETE", f"/api/2.0/apps/{nome}")),
        ("job", lambda: [setup.api("POST", "/api/2.2/jobs/delete", {"job_id": j["job_id"]}) for j in setup.api("GET", "/api/2.2/jobs/list", query={"name": f"{nome} · atualizar skills da Databricks"}).get("jobs", [])]),
        ("volume", lambda: setup.api("DELETE", f"/api/2.1/unity-catalog/volumes/{a['catalogo']}.{a['schema']}.{a['volume']}")),
        ("lakebase", lambda: setup.api("DELETE", f"/api/2.0/postgres/projects/{cfg['lakebase']['projeto']}")),
    ):
        try:
            fn()
            print(f"removido: {passo}")
        except Exception as e:
            print(f"{passo}: {e}")
else:
    print("nada removido")
