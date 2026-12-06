"""Setup da Fábrica Agêntica no Databricks Apps — o mesmo código para o notebook serverless e o terminal.

Tudo que muda de um cliente para outro vem da configuração (ambientes/<cliente>.json ou widgets do
notebook); nada do ambiente de quem escreveu o código fica fixo. Cada etapa reaproveita o que já existe,
então dá para rodar de novo para atualizar.

Etapas: verificar → lakebase → arquivos → skills → pacote → app → deploy → permissoes → job

Terminal:  uv run --with databricks-sdk python setup/fabrica_setup.py --ambiente ambientes/<cliente>.json --perfil <perfil>
Job diário (skills): fabrica_setup.py --atualizar-skills --repo databricks/databricks-agent-skills --versao latest \
                     --caminho plugins/databricks/claude --destino /Volumes/<cat>/<schema>/<volume>/_skills/databricks
"""

from __future__ import annotations

import argparse
import copy
import io
import json
import os
import re
import shutil
import tarfile
import tempfile
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

# ---------------------------------------------------------------- configuração

PADRAO: dict[str, Any] = {
    "app": {
        "nome": "fabrica-agentica",
        "descricao": "Fábrica Agêntica: agentes Claude Code via Unity Gateway",
        "compute": "MEDIUM",
        # Grupo do workspace/conta que pode usar o app (CAN_USE). Vazio: só quem fez o setup.
        "grupoUsuarios": "",
        # Quem pode mudar as Configurações no app (e-mails; "*" = todos). Vazio: quem rodou o setup.
        "administradores": [],
        # Pasta no workspace para o código do app e o script do Job. Vazio: /Workspace/Users/<você>/<nome do app>
        "pastaWorkspace": "",
        # Fuso dos horários (agendados, relógio do container).
        "fuso": "America/Sao_Paulo",
    },
    "lakebase": {"projeto": "fabrica-agentica", "nomeExibicao": "Fábrica Agêntica", "branch": "production", "banco": "databricks_postgres"},
    # Volume para os arquivos de cada pessoa e as skills. O catálogo é obrigatório.
    "arquivos": {"catalogo": "", "schema": "fabrica_agentica", "volume": "arquivos"},
    # Warehouse do MCP de SQL. Vazio: um warehouse serverless do workspace.
    "warehouseId": "",
    # Modelos padrão dos agentes. Vazio: o app escolhe o Opus/Sonnet/Haiku mais novo do gateway.
    "modelos": {"opus": "", "sonnet": "", "haiku": "", "schemasExtras": [], "planejador": "", "residente": "", "mestre": ""},
    # Permissões dos agentes: modo padrão (default pergunta antes de agir) e se "Sem perguntas" é permitido.
    "permissoes": {"modoPadrao": "default", "permitirSemPerguntas": False},
    # MCPs do Unity Gateway: system.ai sempre; schemasExtras para MCP services próprios do cliente.
    "mcp": {"schemasExtras": [], "sqlEscrita": False},
    "skills": {
        "repo": "databricks/databricks-agent-skills",
        "versao": "latest",  # "latest" = última release; ou uma tag/branch/commit
        "caminho": "plugins/databricks/claude",
        "buscaUrl": "https://agenticskills.io/skills/find-skills",
        # O Job de atualização é disparado pela pessoa (Configurações → Skills → Atualizar agora, ou Run now).
        # Para agendar, informe um cron Quartz (ex.: "0 0 6 * * ?"); vazio = sem agendamento.
        "agendamento": "",
        "fuso": "America/Sao_Paulo",
    },
    "escoposUsuario": [
        "ai-gateway", "sql", "genie", "mcp.external", "mcp.functions", "mcp.genie", "sandbox",
        "catalog.connections", "catalog.catalogs:read", "catalog.schemas:read", "catalog.tables:read", "files",
    ],
}

NOME_APP = re.compile(r"^[a-z][a-z0-9-]{1,29}$")
NOME_UC = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_-]*$")


def mesclar(base: dict, extra: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (extra or {}).items():
        out[k] = mesclar(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


def carregar_config(caminho: str | None = None, sobrescrever: dict | None = None) -> dict:
    cfg = copy.deepcopy(PADRAO)
    if caminho:
        cfg = mesclar(cfg, json.loads(Path(caminho).read_text(encoding="utf-8")))
    cfg = mesclar(cfg, sobrescrever or {})
    erros = []
    if not NOME_APP.match(cfg["app"]["nome"]):
        erros.append("app.nome: minúsculas, números e hífens, até 30 caracteres, começando por letra")
    for k in ("catalogo", "schema", "volume"):
        if not cfg["arquivos"][k] or not NOME_UC.match(cfg["arquivos"][k]):
            erros.append(f"arquivos.{k}: obrigatório (nome do Unity Catalog)")
    if not re.match(r"^[a-z][a-z0-9-]{0,62}$", cfg["lakebase"]["projeto"]):
        erros.append("lakebase.projeto: minúsculas, números e hífens")
    if cfg["permissoes"]["modoPadrao"] not in ("default", "acceptEdits", "plan", "auto"):
        erros.append("permissoes.modoPadrao: default, acceptEdits, plan ou auto")
    if cfg["app"]["compute"] not in ("MEDIUM", "LARGE", "XLARGE"):
        erros.append("app.compute: MEDIUM, LARGE ou XLARGE")
    if erros:
        raise ValueError("configuração inválida:\n- " + "\n- ".join(erros))
    return cfg


# ---------------------------------------------------------------- skills (GitHub → pasta → Volume)


def _http(url: str, timeout: int = 60) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "fabrica-setup", "Accept": "application/vnd.github+json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def baixar_skills(repo: str, versao: str, caminho: str, destino: Path) -> dict:
    """Baixa o plugin oficial (pasta `caminho` do repo, na release `versao`) para `destino`."""
    if versao == "latest":
        versao = json.loads(_http(f"https://api.github.com/repos/{repo}/releases/latest"))["tag_name"]
    commit = json.loads(_http(f"https://api.github.com/repos/{repo}/commits/{versao}")).get("sha", "")
    dados = _http(f"https://codeload.github.com/{repo}/tar.gz/{commit or versao}", timeout=180)
    prefixo = caminho.strip("/") + "/"
    if destino.exists():
        shutil.rmtree(destino)
    destino.mkdir(parents=True)
    n = 0
    with tarfile.open(fileobj=io.BytesIO(dados), mode="r:gz") as tar:
        for m in tar.getmembers():
            partes = m.name.split("/", 1)  # tira a pasta raiz do tarball (<repo>-<commit>/)
            if len(partes) < 2 or not partes[1].startswith(prefixo):
                continue
            rel = partes[1][len(prefixo):]
            if not rel or ".." in Path(rel).parts or not (m.isfile() or m.isdir()):
                continue
            alvo = destino / rel
            if m.isdir():
                alvo.mkdir(parents=True, exist_ok=True)
            else:
                alvo.parent.mkdir(parents=True, exist_ok=True)
                alvo.write_bytes(tar.extractfile(m).read())
                n += 1
    if not (destino / ".claude-plugin" / "plugin.json").exists():
        raise RuntimeError(f"{repo}@{versao}: não achei {caminho}/.claude-plugin/plugin.json")
    return {"tag": versao, "commit": commit, "repo": repo, "caminho": caminho, "arquivos": n, "em": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}


def publicar_skills(w, pasta: Path, versao: dict, destino_volume: str, log: Callable = print) -> None:
    """Grava o plugin no Volume (plugin.tar.gz + versao.json); o app instala de lá."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for f in sorted(pasta.rglob("*")):
            tar.add(f, arcname=str(f.relative_to(pasta)), recursive=False)
    destino_volume = destino_volume.rstrip("/")
    w.files.upload(f"{destino_volume}/plugin.tar.gz", io.BytesIO(buf.getvalue()), overwrite=True)
    w.files.upload(f"{destino_volume}/versao.json", io.BytesIO(json.dumps(versao, indent=2).encode()), overwrite=True)
    log(f"skills {versao['tag']} ({versao['arquivos']} arquivos) publicadas em {destino_volume}")


def atualizar_skills(w, repo: str, versao: str, caminho: str, destino_volume: str, log: Callable = print) -> dict:
    """O que o Job diário roda: só publica se a versão mudou."""
    atual = None
    try:
        atual = json.loads(w.files.download(f"{destino_volume.rstrip('/')}/versao.json").contents.read())
    except Exception:
        pass
    with tempfile.TemporaryDirectory() as tmp:
        nova = baixar_skills(repo, versao, caminho, Path(tmp) / "plugin")
        if atual and atual.get("commit") == nova["commit"]:
            log(f"skills já estão na versão {nova['tag']} — nada a fazer")
            return atual
        publicar_skills(w, Path(tmp) / "plugin", nova, destino_volume, log)
        return nova


# ---------------------------------------------------------------- setup


@dataclass
class Setup:
    cfg: dict
    w: Any  # databricks.sdk.WorkspaceClient
    raiz_repo: Path
    log: Callable = print
    estado: dict = field(default_factory=dict)

    # ---- utilidades

    def api(self, metodo: str, caminho: str, corpo: dict | None = None, query: dict | None = None) -> dict:
        return self.w.api_client.do(metodo, caminho, query=query, body=corpo) or {}

    def existe(self, caminho: str, query: dict | None = None) -> dict | None:
        try:
            return self.api("GET", caminho, query=query)
        except Exception as e:  # NotFound / ResourceDoesNotExist
            if "not found" in str(e).lower() or "does not exist" in str(e).lower() or "404" in str(e):
                return None
            raise

    def esperar(self, descricao: str, pronto: Callable[[], bool], limite_s: int = 1200, intervalo_s: int = 10) -> None:
        t0 = time.time()
        while not pronto():
            if time.time() - t0 > limite_s:
                raise TimeoutError(f"{descricao}: passou de {limite_s // 60} min")
            time.sleep(intervalo_s)

    @property
    def eu(self) -> str:
        if "eu" not in self.estado:
            self.estado["eu"] = self.w.current_user.me().user_name
        return self.estado["eu"]

    @property
    def pasta_ws(self) -> str:
        return (self.cfg["app"]["pastaWorkspace"] or f"/Workspace/Users/{self.eu}/{self.cfg['app']['nome']}").rstrip("/")

    @property
    def volume(self) -> str:
        a = self.cfg["arquivos"]
        return f"/Volumes/{a['catalogo']}/{a['schema']}/{a['volume']}"

    @property
    def skills_volume(self) -> str:
        return f"{self.volume}/_skills/databricks"

    # ---- 1. verificar

    def verificar(self) -> dict:
        host = self.w.config.host
        modelos, pagina = [], None
        while True:
            q = {"parent": "schemas/system.ai", "page_size": 100, **({"page_token": pagina} if pagina else {})}
            r = self.api("GET", "/api/2.1/unity-catalog/model-services", query=q)
            modelos += [m["name"].split("/")[-1] for m in r.get("model_services", []) if "anthropic/v1/messages" in m.get("supported_api_types", [])]
            pagina = r.get("next_page_token")
            if not pagina:
                break
        claude = sorted(m for m in modelos if ".claude-" in m)
        mcps = [m["name"].split("/")[-1] for m in self.api("GET", "/api/2.1/unity-catalog/mcp-services", query={"parent": "schemas/system.ai"}).get("mcp_services", [])]
        self.log(f"workspace {host} · você: {self.eu}")
        self.log(f"Unity Gateway: {len(claude)} modelos Claude ({', '.join(claude[-3:]) or 'nenhum'}…), {len(modelos) - len(claude)} outros com a API Anthropic")
        self.log(f"MCP services em system.ai: {', '.join(mcps) or 'nenhum'}")
        if not claude:
            raise RuntimeError("o Unity Gateway deste workspace não tem modelos Claude com a API Anthropic: o Claude Code não vai funcionar")
        self.estado["verificar"] = {"host": host, "claude": claude, "mcps": mcps}
        return self.estado["verificar"]

    # ---- 2. lakebase

    def lakebase(self) -> dict:
        lb = self.cfg["lakebase"]
        proj = f"projects/{lb['projeto']}"
        if not self.existe(f"/api/2.0/postgres/{proj}"):
            self.log(f"criando o projeto Lakebase {lb['projeto']} (alguns minutos)…")
            op = self.api("POST", "/api/2.0/postgres/projects", {"spec": {"display_name": lb["nomeExibicao"]}}, {"project_id": lb["projeto"]})
            if op.get("name"):
                self.esperar("projeto Lakebase", lambda: bool(self.api("GET", f"/api/2.0/postgres/{op['name']}").get("done")), 1500, 15)
        branch = f"{proj}/branches/{lb['branch']}"
        self.esperar("branch do Lakebase", lambda: bool(self.existe(f"/api/2.0/postgres/{branch}")), 600, 10)
        eps = self.api("GET", f"/api/2.0/postgres/{branch}/endpoints").get("endpoints", [])
        ep = next((e for e in eps if "READ_WRITE" in json.dumps(e)), eps[0] if eps else None)
        if not ep:
            raise RuntimeError(f"{branch} não tem endpoint")
        dbs = self.api("GET", f"/api/2.0/postgres/{branch}/databases").get("databases", [])
        db = next((d for d in dbs if d.get("status", {}).get("postgres_database") == lb["banco"]), dbs[0] if dbs else None)
        if not db:
            raise RuntimeError(f"{branch} não tem banco")
        self.estado["lakebase"] = {
            "branch": branch,
            "endpoint": ep["name"],
            "host": ep.get("status", {}).get("hosts", {}).get("host"),
            "database": db["name"],
            "banco": db.get("status", {}).get("postgres_database", lb["banco"]),
        }
        self.log(f"Lakebase: {ep['name']} · banco {self.estado['lakebase']['banco']}")
        return self.estado["lakebase"]

    # ---- 3. arquivos (schema + volume)

    def arquivos(self) -> str:
        a = self.cfg["arquivos"]
        nome = f"{a['catalogo']}.{a['schema']}.{a['volume']}"
        if not self.existe(f"/api/2.1/unity-catalog/volumes/{nome}"):
            if not self.existe(f"/api/2.1/unity-catalog/schemas/{a['catalogo']}.{a['schema']}"):
                self.api("POST", "/api/2.1/unity-catalog/schemas", {"catalog_name": a["catalogo"], "name": a["schema"], "comment": "Fábrica Agêntica no Databricks Apps"})
                self.log(f"schema {a['catalogo']}.{a['schema']} criado")
            self.api("POST", "/api/2.1/unity-catalog/volumes", {
                "catalog_name": a["catalogo"], "schema_name": a["schema"], "name": a["volume"], "volume_type": "MANAGED",
                "comment": "Arquivos de cada pessoa (conversas e pastas de trabalho) e skills da Fábrica Agêntica",
            })
            self.log(f"volume {nome} criado")
        else:
            self.log(f"volume {nome} já existe")
        return self.volume

    # ---- 4. skills

    def skills(self) -> dict:
        s = self.cfg["skills"]
        tmp = Path(tempfile.mkdtemp(prefix="fabrica-skills-"))
        versao = baixar_skills(s["repo"], s["versao"], s["caminho"], tmp / "plugin")
        publicar_skills(self.w, tmp / "plugin", versao, self.skills_volume, self.log)
        self.estado["skills"] = {**versao, "pasta": str(tmp / "plugin")}
        return self.estado["skills"]

    # ---- 5. pacote

    def warehouse(self) -> str:
        if self.cfg["warehouseId"]:
            return self.cfg["warehouseId"]
        whs = self.api("GET", "/api/2.0/sql/warehouses").get("warehouses", [])
        if not whs:
            raise RuntimeError("nenhum SQL warehouse no workspace: informe warehouseId ou crie um")
        wh = next((x for x in whs if x.get("enable_serverless_compute")), whs[0])
        self.log(f"warehouse do MCP de SQL: {wh['name']} ({wh['id']})")
        return wh["id"]

    def app_yaml(self) -> str:
        lb = self.estado.get("lakebase") or self.lakebase()
        env = {
            "FABRICA_LAKEBASE_ENDPOINT": lb["endpoint"],
            "FABRICA_LAKEBASE_DATABASE": lb["banco"],
            "FABRICA_VOLUME": self.volume,
            "FABRICA_SKILLS_DIR": self.skills_volume,
            "FABRICA_FIND_SKILLS_URL": self.cfg["skills"]["buscaUrl"],
            # Warehouse do app: o seletor de pastas lista volumes com SHOW VOLUMES (escopo sql da pessoa).
            "FABRICA_SQL_WAREHOUSE_ID": self.estado.setdefault("warehouse", self.warehouse()),
            # Configurações → Skills → Atualizar agora: o app dispara este Job (recurso com CAN_MANAGE_RUN).
            "FABRICA_SKILLS_JOB_ID": str(self.estado.get("job") or self.job_id() or ""),
            "FABRICA_ADMINS": ",".join(self.cfg["app"].get("administradores") or [self.eu]),
            # Só o app com este nome grava no Lakebase e no Volume; cópias do pacote (homologação) sobem efêmeras.
            "FABRICA_APP_PRINCIPAL": self.cfg["app"]["nome"],
        }
        m = self.cfg["modelos"]
        for k, var in (("opus", "FABRICA_OPUS_MODEL"), ("sonnet", "FABRICA_SONNET_MODEL"), ("haiku", "FABRICA_HAIKU_MODEL")):
            if m.get(k):
                env[var] = m[k]
        if m.get("schemasExtras"):
            env["FABRICA_MODEL_SCHEMAS"] = ",".join(m["schemasExtras"])
        for k, var in (("planejador", "FABRICA_PLANNER_MODEL"), ("residente", "FABRICA_RESIDENTE_MODEL"), ("mestre", "FABRICA_MESTRE_MODEL")):
            if m.get(k):
                env[var] = m[k]
        env["TZ"] = self.cfg["app"].get("fuso") or "UTC"
        p = self.cfg.get("permissoes", {})
        if p.get("modoPadrao"):
            env["FABRICA_DEFAULT_PERMISSION_MODE"] = p["modoPadrao"]
        if p.get("permitirSemPerguntas"):
            env["FABRICA_ALLOW_BYPASS"] = "1"
        if self.cfg["mcp"].get("schemasExtras"):
            env["FABRICA_MCP_SCHEMAS"] = ",".join(self.cfg["mcp"]["schemasExtras"])
        if self.cfg["mcp"].get("sqlEscrita"):
            env["FABRICA_MCP_SQL_WRITE"] = "1"
        linhas = ["# Gerado pelo setup da Fábrica (setup/fabrica_setup.py) a partir da configuração do ambiente.", 'command: ["node", "apps/boot.mjs"]', "env:"]
        for k, v in env.items():
            linhas += [f"  - name: {k}", f"    value: {json.dumps(str(v), ensure_ascii=False)}"]
        return "\n".join(linhas) + "\n"

    def pacote(self) -> Path:
        """Monta o pacote do app: código, front-end (fonte; o boot compila se faltar o dist), plugin e app.yaml."""
        raiz = self.raiz_repo
        pkg = Path(tempfile.mkdtemp(prefix="fabrica-pacote-"))
        ignorar = shutil.ignore_patterns("node_modules", "test", "__pycache__", ".DS_Store")
        for d in ("server", "shared", "bin", "hooks", "apps"):
            shutil.copytree(raiz / d, pkg / d, ignore=ignorar)
        (pkg / "web").mkdir()
        for item in ("src", "public", "index.html", "vite.config.ts", "tsconfig.json", "dist"):
            origem = raiz / "web" / item
            if origem.is_dir():
                shutil.copytree(origem, pkg / "web" / item, ignore=ignorar)
            elif origem.exists():
                shutil.copy2(origem, pkg / "web" / item)
        shutil.copy2(raiz / "apps" / "package.json", pkg / "package.json")
        (pkg / "app.yaml").write_text(self.app_yaml(), encoding="utf-8")
        (pkg / "apps" / "app.yaml").unlink(missing_ok=True)
        # Plugin oficial (a mesma versão publicada no Volume), como reserva caso o Volume não responda.
        skills = self.estado.get("skills") or self.skills()
        plug = pkg / "apps" / "plugins"
        if plug.exists():
            shutil.rmtree(plug)
        shutil.copytree(skills["pasta"], plug / "databricks")
        (plug / "databricks" / ".claude-plugin").rename(plug / "databricks" / "_claude-plugin")  # o import do workspace pode pular pastas ocultas
        (plug / "versao.json").write_text(json.dumps({k: skills[k] for k in ("tag", "commit", "repo", "caminho", "em")}, indent=2), encoding="utf-8")
        grandes = [str(f.relative_to(pkg)) for f in pkg.rglob("*") if f.is_file() and f.stat().st_size > 9 * 1024 * 1024]
        if grandes:
            raise RuntimeError(f"arquivos acima do limite de 10 MB do Apps: {grandes}")
        self.estado["pacote"] = str(pkg)
        self.log(f"pacote montado ({sum(1 for f in pkg.rglob('*') if f.is_file())} arquivos; front-end {'compilado' if (pkg / 'web' / 'dist').exists() else 'será compilado na subida'})")
        return pkg

    def enviar(self, pkg: Path | None = None) -> str:
        from databricks.sdk.service.workspace import ImportFormat

        pkg = pkg or Path(self.estado.get("pacote") or self.pacote())
        destino = f"{self.pasta_ws}/app"
        if not destino.endswith("/app") or destino.count("/") < 4:
            raise RuntimeError(f"destino inesperado: {destino}")
        try:
            self.w.workspace.delete(destino, recursive=True)  # pasta dedicada ao código do app: o --overwrite não tira arquivos velhos
        except Exception:
            pass
        n = 0
        for d in sorted({p.parent for p in pkg.rglob("*") if p.is_file()} | {pkg}):
            rel = d.relative_to(pkg).as_posix()
            self.w.workspace.mkdirs(destino if rel == "." else f"{destino}/{rel}")
        for f in sorted(pkg.rglob("*")):
            if f.is_file():
                with f.open("rb") as fh:
                    self.w.workspace.upload(f"{destino}/{f.relative_to(pkg)}", fh, format=ImportFormat.AUTO, overwrite=True)
                n += 1
        self.estado["codigo"] = destino
        self.log(f"{n} arquivos enviados para {destino}")
        return destino

    # ---- 6. app

    def recursos(self) -> list[dict]:
        lb = self.estado.get("lakebase") or self.lakebase()
        a = self.cfg["arquivos"]
        return [
            {"name": "sql-warehouse", "description": "Warehouse do MCP de SQL", "sql_warehouse": {"id": self.estado.setdefault("warehouse", self.warehouse()), "permission": "CAN_USE"}},
            {"name": "postgres", "description": "Estado da Fábrica (Lakebase)", "postgres": {"branch": lb["branch"], "database": lb["database"], "permission": "CAN_CONNECT_AND_CREATE"}},
            {"name": "arquivos", "description": "Arquivos de cada pessoa e skills", "uc_securable": {"securable_full_name": f"{a['catalogo']}.{a['schema']}.{a['volume']}", "securable_type": "VOLUME", "permission": "WRITE_VOLUME"}},
        ] + ([{"name": "skills-job", "description": "Atualizar as skills da Databricks", "job": {"id": str(jid), "permission": "CAN_MANAGE_RUN"}}] if (jid := self.estado.get("job") or self.job_id()) else [])

    def app(self) -> dict:
        c = self.cfg["app"]
        nome = c["nome"]
        atual = self.existe(f"/api/2.0/apps/{nome}")
        corpo = {"resources": self.recursos(), "user_api_scopes": self.cfg["escoposUsuario"], "description": c["descricao"]}
        if not atual:
            self.log(f"criando o app {nome} ({c['compute']}, 1 instância) — o compute leva alguns minutos…")
            self.api("POST", "/api/2.0/apps", {"name": nome, "compute_size": c["compute"], "compute_min_instances": 1, "compute_max_instances": 1, **corpo})
        else:
            if atual.get("space"):
                raise RuntimeError(f"o app {nome} está no App Space {atual['space']}: apps em space não aceitam recursos. Use outro nome.")
            self.api("POST", f"/api/2.0/apps/{nome}/update", {"update_mask": "resources,user_api_scopes,description", "app": corpo})
            self.esperar("atualização do app", lambda: self.api("GET", f"/api/2.0/apps/{nome}/update").get("status", {}).get("state") in ("SUCCEEDED", "FAILED"), 900, 10)
            st = self.api("GET", f"/api/2.0/apps/{nome}/update").get("status", {})
            if st.get("state") == "FAILED":
                raise RuntimeError(f"atualização do app falhou: {st.get('message')}")
            self.log(f"app {nome} atualizado (recursos e escopos)")
        self.esperar("compute do app", lambda: self.api("GET", f"/api/2.0/apps/{nome}").get("compute_status", {}).get("state") in ("ACTIVE", "ERROR"), 1500, 15)
        app = self.api("GET", f"/api/2.0/apps/{nome}")
        if app.get("compute_status", {}).get("state") == "ERROR":
            raise RuntimeError(f"compute do app com erro: {app['compute_status'].get('message')}")
        self.estado["app"] = {"url": app.get("url"), "sp": app.get("service_principal_client_id")}
        return self.estado["app"]

    # ---- 7. deploy

    def deploy(self) -> dict:
        nome = self.cfg["app"]["nome"]
        codigo = self.estado.get("codigo") or self.enviar()
        self.log("deploy (instala as dependências pelo mirror npm do workspace; alguns minutos)…")
        d = self.api("POST", f"/api/2.0/apps/{nome}/deployments", {"source_code_path": codigo, "mode": "SNAPSHOT"})
        caminho = f"/api/2.0/apps/{nome}/deployments/{d['deployment_id']}"
        self.esperar("deploy", lambda: self.api("GET", caminho).get("status", {}).get("state") in ("SUCCEEDED", "FAILED", "CANCELLED"), 1800, 10)
        st = self.api("GET", caminho).get("status", {})
        if st.get("state") != "SUCCEEDED":
            raise RuntimeError(f"deploy {st.get('state')}: {st.get('message')} — veja os logs do app")
        self.log(f"deploy ok: {st.get('message')}")
        return st

    # ---- 8. permissões

    def permissoes(self) -> None:
        g = self.cfg["app"]["grupoUsuarios"]
        if not g:
            self.log("grupoUsuarios vazio: só você (e admins) usam o app")
            return
        self.api("PATCH", f"/api/2.0/permissions/apps/{self.cfg['app']['nome']}", {"access_control_list": [{"group_name": g, "permission_level": "CAN_USE"}]})
        self.log(f"grupo {g} pode usar o app (CAN_USE)")

    # ---- job de atualização das skills (manual por padrão)

    def job(self, script_no_workspace: str | None = None) -> int:
        s = self.cfg["skills"]
        from databricks.sdk.service.workspace import ImportFormat

        script = script_no_workspace
        if not script:
            script = f"{self.pasta_ws}/setup/fabrica_setup.py"
            self.w.workspace.mkdirs(f"{self.pasta_ws}/setup")
            with (self.raiz_repo / "setup" / "fabrica_setup.py").open("rb") as fh:
                self.w.workspace.upload(script, fh, format=ImportFormat.AUTO, overwrite=True)
        nome = f"{self.cfg['app']['nome']} · atualizar skills da Databricks"
        config = {
            "name": nome,
            "max_concurrent_runs": 1,
            "tasks": [{
                "task_key": "atualizar_skills",
                "spark_python_task": {
                    "python_file": script,
                    "source": "WORKSPACE",
                    "parameters": ["--atualizar-skills", "--repo", s["repo"], "--versao", s["versao"], "--caminho", s["caminho"], "--destino", self.skills_volume],
                },
                "environment_key": "padrao",
            }],
            "environments": [{"environment_key": "padrao", "spec": {"client": "4"}}],
        }
        if s.get("agendamento"):
            config["schedule"] = {"quartz_cron_expression": s["agendamento"], "timezone_id": s.get("fuso") or "UTC", "pause_status": "UNPAUSED"}
        existentes = [j for j in self.api("GET", "/api/2.2/jobs/list", query={"name": nome}).get("jobs", [])]
        if existentes:
            jid = existentes[0]["job_id"]
            self.api("POST", "/api/2.2/jobs/reset", {"job_id": jid, "new_settings": config})
        else:
            jid = self.api("POST", "/api/2.2/jobs/create", config)["job_id"]
        quando = f"agendado: {s['agendamento']} {s.get('fuso')}" if s.get("agendamento") else "sem agendamento: dispare em Configurações → Skills"
        self.log(f"Job das skills: {nome} (id {jid}, {quando})")
        self.estado["job"] = jid
        return jid

    def job_id(self) -> int | None:
        nome = f"{self.cfg['app']['nome']} · atualizar skills da Databricks"
        jobs = self.api("GET", "/api/2.2/jobs/list", query={"name": nome}).get("jobs", [])
        return jobs[0]["job_id"] if jobs else None

    # ---- tudo

    # O Job vem antes do pacote: o app recebe o id (FABRICA_SKILLS_JOB_ID) e a permissão de rodá-lo.
    ETAPAS = ("verificar", "lakebase", "arquivos", "skills", "job", "pacote", "enviar", "app", "deploy", "permissoes")

    def tudo(self, etapas: tuple[str, ...] | None = None) -> dict:
        for e in etapas or self.ETAPAS:
            self.log(f"\n▶ {e}")
            getattr(self, e)()
        app = self.estado.get("app") or {}
        self.log(f"\n✅ Fábrica pronta: {app.get('url', '(veja em Compute → Apps)')}")
        return self.estado


# ---------------------------------------------------------------- linha de comando


def main() -> None:
    p = argparse.ArgumentParser(description="Setup da Fábrica Agêntica no Databricks Apps")
    p.add_argument("--ambiente", help="arquivo de configuração (ambientes/<cliente>.json)")
    p.add_argument("--perfil", help="perfil do ~/.databrickscfg (fora do Databricks)")
    p.add_argument("--etapas", help=f"lista separada por vírgula ({','.join(Setup.ETAPAS)})")
    p.add_argument("--atualizar-skills", action="store_true", help="só publica a última versão das skills no Volume (Job diário)")
    p.add_argument("--repo", default=PADRAO["skills"]["repo"])
    p.add_argument("--versao", default=PADRAO["skills"]["versao"])
    p.add_argument("--caminho", default=PADRAO["skills"]["caminho"])
    p.add_argument("--destino", help="pasta no Volume para as skills (/Volumes/…/_skills/databricks)")
    a = p.parse_args()

    from databricks.sdk import WorkspaceClient

    w = WorkspaceClient(profile=a.perfil) if a.perfil else WorkspaceClient()
    if a.atualizar_skills:
        if not a.destino:
            p.error("--destino é obrigatório com --atualizar-skills")
        print(json.dumps(atualizar_skills(w, a.repo, a.versao, a.caminho, a.destino), indent=2))
        return
    if not a.ambiente:
        p.error("--ambiente é obrigatório")
    cfg = carregar_config(a.ambiente)
    raiz = Path(__file__).resolve().parent.parent
    etapas = tuple(e.strip() for e in a.etapas.split(",")) if a.etapas else None
    Setup(cfg, w, raiz).tudo(etapas)


if __name__ == "__main__":
    main()
