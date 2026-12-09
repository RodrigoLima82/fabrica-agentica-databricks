// Fábrica Agêntica — servidor local (só 127.0.0.1) ou no Databricks Apps (0.0.0.0 atrás do proxy com SSO).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { brotliCompressSync, gzipSync, constants as zlibConstants } from 'node:zlib';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HOST, PORT, HOME, ON_APPS, FABRICA_USER, APPS_DIAG_PATH, getToken, ensureHome } from './config.ts';
import { Store } from './store.ts';
import { initDurableState, queryEvents } from './db.ts';
import { flush as flushLakebase, lakebaseStatus } from './lakebase.ts';
import { iniciarConfiguracoes } from './settings.ts';
import { browse, flushAllSyncs, isVolumePath, makeDir, pullVolume, startSync, stopSync, syncStatus, MIRROR_ROOT } from './volumes.ts';
import { ROLE_PRESETS, checkPermissionMode, rolePreset, roleSystemPrompt } from './roles.ts';
import { sendPrompt, sendKeys, killSession, capturePane, shq } from './tmux.ts';
import { listSessions, getSession, isSessionId, type SessionInfo } from './sessions.ts';
import { attachTerminal } from './termbridge.ts';
import { openInCmux, focusInCmux, pasteToCmux, keyToCmux, readCmuxScreen } from './cmux.ts';
import { Mestre } from './mestre.ts';
import { Teams } from './teams.ts';
import { Residente, startOfDay } from './residente.ts';
import { Scheduler } from './scheduler.ts';
import { Tracer, resolveMlflowConfig } from './tracing.ts';
import { Notifier } from './notifier.ts';
import { saveImage } from './uploads.ts';
import { MESTRE_DIR } from './config.ts';
import { installRuntime } from './install.ts';
import { captureUserToken, configureClaudeForApps, resolveGatewayModels, gatewayCredential, gatewayMcps, gatewayToken, identity, isContainerLocal, jwtExpiry, jwtScopes, listGatewayModels, probeUserToken, refreshGatewayMcps, spCredential, whenUserToken, workspaceUrl } from './gateway.ts';
import type { HookPayload } from './state.ts';
import type { ServerMessage } from '../shared/types.ts';

const execFileP = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'web', 'dist');

/**
 * Identidade do build do painel (o nome do bundle em web/dist/index.html, que muda a cada build).
 * O painel aberto compara com a dele e recarrega sozinho quando o servidor volta com outro.
 */
let buildCache: { mtimeMs: number; id: string | null } | null = null;
function panelBuild(): string | null {
  try {
    const p = join(DIST, 'index.html');
    const { mtimeMs } = statSync(p);
    if (buildCache?.mtimeMs !== mtimeMs) {
      const html = readFileSync(p, 'utf8');
      buildCache = { mtimeMs, id: html.match(/\/assets\/index-[\w-]+\.js/)?.[0] ?? String(mtimeMs) };
    }
    return buildCache.id;
  } catch {
    return null; // sem front-end buildado (npm run dev:web)
  }
}
const DEV_PORTS = ['5173', '5174'];

ensureHome();
// No Apps: restaura do Lakebase (container novo) antes de qualquer módulo ler o estado.
await initDurableState();
const TOKEN = getToken();
installRuntime();
if (ON_APPS) {
  // ⚙️ Configurações do menu: aplica antes de configurar o Claude e reconfigura quando mudarem.
  await iniciarConfiguracoes(async () => {
    await Promise.race([resolveGatewayModels(), new Promise((r) => setTimeout(r, 20_000))]);
    configureClaudeForApps();
    void refreshGatewayMcps(true).catch(() => {});
  });
  // Modelos deste workspace (o gateway de cada cliente tem os seus), antes de configurar o Claude.
  await Promise.race([resolveGatewayModels(), new Promise((r) => setTimeout(r, 20_000))]);
  try {
    configureClaudeForApps();
    console.log('[fabrica] Claude Code configurado para o Unity Gateway');
  } catch (err) {
    console.error('[fabrica] não consegui configurar o Claude Code para o gateway:', err);
  }
  // MCPs do gateway: primeiro com a identidade que houver; de novo quando chegar o token da pessoa
  // (aí entram os de terceiros em que ela está logada: Gmail, Microsoft 365…).
  const refresh = (force: boolean) => void refreshGatewayMcps(force).catch((err) => console.error('[fabrica] MCPs do gateway:', (err as Error).message));
  let lastKind = identity().kind;
  whenUserToken(() => {
    const kind = identity().kind;
    refresh(kind !== lastKind);
    lastKind = kind;
  });
  refresh(true);
}
const store = new Store();
const teams = new Teams(store);
const mestre = new Mestre(store, teams);
const residente = new Residente(store, teams);
const scheduler = new Scheduler(store);
const tracer = new Tracer();
const notifier = new Notifier(store);
store.teamsProvider = () => teams.list();

let currentSquad: string | undefined;

// Pausa automática por orçamento (diário ou da squad): interrompe agentes ativos sem perder contexto.
residente.onBudgetPause = async () => {
  for (const a of store.agents) {
    if (a.state !== 'working') continue;
    if (a.tmux?.alive) await sendKeys(a.tmux.session, 'Escape').catch(() => {});
    else if (a.cmux?.workspaceId) await keyToCmux(a, 'escape').catch(() => {});
  }
};
scheduler.isPaused = () => residente.budgetPauseReason();
teams.isGloballyPaused = () => residente.budgetPauseReason();

// Traces unificados (modelo + ferramentas + agent_id + task_id + squad) → MLflow Tracing na Databricks.
tracer.getContext = () => ({ user: FABRICA_USER || undefined, squad: currentSquad });
if (ON_APPS) {
  tracer.getExportConfig = async () => {
    const expId = (process.env.FABRICA_MLFLOW_EXPERIMENT_ID ?? '').trim() || undefined;
    const ucTable = (process.env.FABRICA_MLFLOW_UC_TABLE ?? '').trim() || undefined;
    const explicit = (process.env.FABRICA_OTEL_TRACES_ENDPOINT ?? '').trim() || undefined;
    if (!expId && !ucTable && !explicit) return null;
    try {
      const cred = await spCredential();
      return resolveMlflowConfig({ endpoint: explicit, workspaceHost: workspaceUrl(), experimentId: expId, ucTable, token: cred.token });
    } catch {
      return resolveMlflowConfig({ endpoint: explicit, workspaceHost: workspaceUrl(), experimentId: expId, ucTable });
    }
  };
}

teams.onTaskFinished = ({ team, task, role, agentKey, agent, outcome }) => {
  const now = Date.now();
  const startedAt = task.assignedAt ?? now;
  const spans = store.getRecentSpans(agentKey, startedAt - 1000, now);
  const tr = tracer.record({
    agentKey,
    agentName: agent?.name ?? role.title,
    role: role.id,
    teamId: team.id,
    teamName: team.nick ?? team.name,
    taskId: task.id,
    taskTitle: task.title,
    sessionId: agent?.sessionId,
    startedAt,
    endedAt: task.doneAt ?? now,
    outcome,
    costUSD: task.costUSD,
    toolCalls: task.toolCalls,
    spans,
  });
  return tr.traceId;
};

scheduler.onRunFinished = (schedule, run) => {
  const endedAt = run.startedAt + (run.durationMs ?? 0);
  tracer.record({
    agentKey: `schedule:${schedule.id}`,
    agentName: schedule.name,
    role: 'scheduled',
    taskId: run.id,
    taskTitle: `${schedule.name} (${run.trigger})`,
    startedAt: run.startedAt,
    endedAt,
    outcome: run.status === 'ok' ? 'done' : run.status === 'needs_you' ? 'needs_you' : 'error',
    costUSD: run.costUSD,
    spans: [],
  });
};

// ---------------- segurança ----------------

/** Hosts pelos quais o navegador chegou (no Apps, o proxy manda o domínio público em X-Forwarded-Host). */
function requestHosts(req: IncomingMessage): string[] {
  return [req.headers['x-forwarded-host'], req.headers.host]
    .filter((h): h is string => typeof h === 'string' && h.length > 0)
    .map((h) => h.split(',')[0].trim().toLowerCase().split(':')[0]);
}

function hostOk(req: IncomingMessage): boolean {
  // No Apps a porta só é alcançável pelo proxy (que exige SSO e CAN_USE) e pelo loopback do container.
  if (ON_APPS) return true;
  const host = (req.headers.host ?? '').toLowerCase();
  const [h, p] = host.split(':');
  if (h !== '127.0.0.1' && h !== 'localhost') return false;
  return p === String(PORT) || DEV_PORTS.includes(p ?? '');
}

function originOk(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    if (ON_APPS) return requestHosts(req).includes(u.hostname) || u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && (u.port === String(PORT) || DEV_PORTS.includes(u.port));
  } catch {
    return false;
  }
}

/**
 * Token da Fábrica: no cabeçalho; na query (?t=) só no WebSocket (o navegador não manda cabeçalhos) e no
 * metadata service do databricks CLI dos agentes (que não manda cabeçalhos próprios).
 */
function tokenOk(req: IncomingMessage, url: URL, allowQuery = false): boolean {
  const t = (req.headers['x-fabrica-token'] as string | undefined) ?? (allowQuery ? url.searchParams.get('t') : null);
  return t === TOKEN;
}

// ---------------- helpers HTTP ----------------

function json(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}

async function readBody<T = Record<string, unknown>>(req: IncomingMessage, limit = 4 * 1024 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, 'corpo grande demais');
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {} as T;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'o corpo precisa ser um objeto JSON');
    return parsed as T;
  } catch {
    throw new HttpError(400, 'JSON inválido');
  }
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Handler = (req: IncomingMessage, res: ServerResponse, params: string[], url: URL) => Promise<void> | void;
const routes: { method: string; re: RegExp; auth: boolean; h: Handler }[] = [];
function route(method: string, path: string, h: Handler, auth = true): void {
  const re = new RegExp('^' + path.replace(/:[a-zA-Z]+/g, '([^/]+)') + '$');
  routes.push({ method, re, auth, h });
}

function agentOr404(key: string) {
  const a = store.getAgent(decodeURIComponent(key));
  if (!a) throw new HttpError(404, 'agente não encontrado');
  return a;
}

function managedOr400(key: string) {
  const a = agentOr404(key);
  if (!a.tmux?.session) throw new HttpError(400, 'só agentes criados pela Fábrica (tmux) aceitam esse comando');
  return a;
}

function expandHome(p: string): string {
  return p.startsWith('~') ? join(HOME, p.slice(1)) : p;
}

// ---------------- rotas ----------------

route('GET', '/api/bootstrap', (req, res) => {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'origem não permitida');
  json(res, 200, { token: TOKEN, port: PORT, home: HOME, onApps: ON_APPS, build: panelBuild() });
}, false);

// Seletor de pastas do Databricks Apps (no Mac, o "Escolher…" usa o seletor do macOS):
// a pasta da pessoa no app e os Volumes do Unity Catalog que ela enxerga.
route('GET', '/api/fs/browse', async (_req, res, _p, url) => {
  if (!ON_APPS) throw new HttpError(404, 'rota não encontrada');
  try {
    json(res, 200, await browse(url.searchParams.get('path') ?? ''));
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
});

route('POST', '/api/fs/mkdir', async (req, res) => {
  if (!ON_APPS) throw new HttpError(404, 'rota não encontrada');
  const { path } = await readBody<{ path?: string }>(req);
  if (!path?.trim()) throw new HttpError(400, 'informe o caminho');
  try {
    json(res, 201, { path: await makeDir(path) });
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
});

// apiKeyHelper do Claude Code (gateway.ts): token do SP para o Unity Gateway, só para processos do container.
route('GET', '/api/gateway/token', async (req, res) => {
  if (!ON_APPS) throw new HttpError(404, 'rota não encontrada');
  if (!isContainerLocal(req)) throw new HttpError(403, 'só processos do próprio container');
  if (process.env.FABRICA_SQUAD_BLOCK_GATEWAY === '1') {
    const paused = residente.budgetPauseReason();
    if (paused) throw new HttpError(429, `Bloqueado por orçamento: ${paused}`);
  }
  const t = await gatewayToken();
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(t);
});

// Metadata service do Databricks SDK/CLI (auth_type metadata-service) para os agentes do container:
// mesmo token do gateway, no formato que o SDK espera.
route('GET', '/api/gateway/metadata', async (req, res) => {
  if (!ON_APPS) throw new HttpError(404, 'rota não encontrada');
  if (!isContainerLocal(req)) throw new HttpError(403, 'só processos do próprio container');
  if (req.headers['x-databricks-metadata-version'] !== '1') throw new HttpError(400, 'versão do metadata service não suportada');
  const c = await gatewayCredential();
  json(res, 200, { access_token: c.token, token_type: 'Bearer', expires_on: Math.floor(c.expiresAt / 1000) });
});

// Quem está usando o painel (cabeçalhos do proxy do Databricks Apps). ?probe=1 testa o token da pessoa
// no gateway. Nunca devolve o token.
route('GET', '/api/me', async (req, res, _p, url) => {
  const h = (k: string) => (typeof req.headers[k] === 'string' ? (req.headers[k] as string) : undefined);
  const tok = h('x-forwarded-access-token');
  const exp = jwtExpiry(tok);
  const out: Record<string, unknown> = {
    onApps: ON_APPS,
    owner: FABRICA_USER || null,
    identity: identity(),
    lakebase: { ...lakebaseStatus, lastFlushAt: lakebaseStatus.lastFlushAt ? new Date(lakebaseStatus.lastFlushAt).toISOString() : null },
    mcps: gatewayMcps().map((m) => ({ name: m.name, service: m.service, tools: m.tools.length })),
    email: h('x-forwarded-email'),
    user: h('x-forwarded-preferred-username') ?? h('x-forwarded-user'),
    userToken: tok ? { present: true, expiresInMin: exp ? Math.round((exp - Date.now()) / 60_000) : null, scopes: jwtScopes(tok) ?? null } : { present: false },
  };
  if (ON_APPS && tok && url.searchParams.get('probe') === '1') out.probe = await probeUserToken(tok);
  json(res, 200, out);
});

// Modelos para os menus: no Apps, os model services do Unity Gateway que falam a API Anthropic;
// no Mac, null (o front usa os apelidos do Claude Code).
route('GET', '/api/models', async (_req, res) => {
  if (!ON_APPS) return json(res, 200, { source: 'local', models: null });
  try {
    json(res, 200, { source: 'gateway', models: await listGatewayModels() });
  } catch (err) {
    json(res, 502, { error: `não consegui listar os modelos do gateway: ${(err as Error).message}` });
  }
});

route('GET', '/api/agents', (_req, res) => json(res, 200, store.agents));
route('GET', '/api/alerts', (_req, res) => json(res, 200, store.alerts));
route('GET', '/api/roles', (_req, res) => json(res, 200, ROLE_PRESETS));

route('GET', '/api/agents/:key/feed', (_req, res, [key]) => {
  const a = agentOr404(key);
  const live = store.feed(a.key);
  json(res, 200, live.length ? live : queryEvents({ agentKey: a.key, limit: 200 }));
});

route('GET', '/api/agents/:key/screen', async (_req, res, [key]) => {
  const a = agentOr404(key);
  if (a.tmux?.session) return json(res, 200, { text: await capturePane(a.tmux.session, false, true), via: 'tmux' });
  if (a.cmux?.workspaceId) return json(res, 200, { text: await readCmuxScreen(a, 120), via: 'cmux' });
  throw new HttpError(400, 'sessão externa sem cmux: não dá para ler a tela');
});

route('POST', '/api/agents', async (req, res) => {
  const b = await readBody<{ name?: string; cwd?: string; prompt?: string; role?: string; roleTitle?: string; mission?: string; emoji?: string; model?: string; permissionMode?: string }>(req);
  const name = (b.name ?? '').trim();
  if (!name) throw new HttpError(400, 'nome é obrigatório');
  // Volume do UC como pasta de trabalho (Apps): baixa para o espelho local antes de o agente subir.
  let cwdIn = (b.cwd ?? '').trim();
  let volume: { path: string; files: number; bytes: number } | undefined;
  if (ON_APPS && isVolumePath(cwdIn)) {
    try {
      const pulled = await pullVolume(cwdIn);
      volume = { path: cwdIn.replace(/\/+$/, ''), files: pulled.files, bytes: pulled.bytes };
      cwdIn = pulled.local;
    } catch (err) {
      throw new HttpError(400, `Volume: ${(err as Error).message}`);
    }
  }
  const cwd = resolve(expandHome(cwdIn || HOME));
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new HttpError(400, `pasta não existe: ${cwd}`);
  const preset = rolePreset(b.role);
  const title = b.roleTitle?.trim() || preset?.title;
  const mission = b.mission?.trim() || preset?.mission;
  const m = await store.createAgent({
    name,
    cwd,
    prompt: b.prompt?.trim() || undefined,
    systemPrompt: title && mission ? roleSystemPrompt(title, mission) : undefined,
    model: b.model?.trim() || undefined,
    permissionMode: checkPermissionMode(b.permissionMode || 'default', HttpError),
    role: preset?.id ?? (title ? 'custom' : undefined),
    roleTitle: title,
    emoji: b.emoji || preset?.emoji,
    volume: volume?.path,
  });
  if (volume) startSync(m.id, volume.path, cwd, { files: volume.files, bytes: volume.bytes });
  json(res, 201, m);
});

route('POST', '/api/agents/:key/prompt', async (req, res, [key]) => {
  const a = agentOr404(key);
  const { text } = await readBody<{ text?: string }>(req);
  if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, 'texto vazio');
  if (a.tmux?.session && a.tmux.alive === false) throw new HttpError(409, 'a sessão deste agente já terminou');
  if (a.tmux?.session) {
    await sendPrompt(a.tmux.session, text);
    return json(res, 200, { ok: true, via: 'tmux' });
  }
  if (a.cmux?.workspaceId) return json(res, 200, { ...(await pasteToCmux(a, text)), via: 'cmux' });
  throw new HttpError(400, 'sessão externa fora do cmux: interaja no app onde ela roda');
});

route('POST', '/api/agents/:key/interrupt', async (_req, res, [key]) => {
  const a = agentOr404(key);
  if (a.tmux?.session) {
    await sendKeys(a.tmux.session, 'Escape');
    return json(res, 200, { ok: true });
  }
  if (a.cmux?.workspaceId) return json(res, 200, await keyToCmux(a, 'escape'));
  throw new HttpError(400, 'sessão externa fora do cmux');
});

// Encerrar uma sessão externa do cmux: manda /exit (o cmux recusa se houver rascunho ou diálogo aberto).
route('POST', '/api/agents/:key/exit', async (_req, res, [key]) => {
  const a = agentOr404(key);
  if (a.tmux?.session) {
    await killSession(a.tmux.session);
    store.nudge();
    return json(res, 200, { ok: true });
  }
  if (!a.cmux?.workspaceId) throw new HttpError(400, 'sessão fora do cmux: encerre no app onde ela roda');
  json(res, 200, await pasteToCmux(a, '/exit'));
});

// Trocar o modelo de uma sessão (/model). Escolha explícita do usuário: confirma sozinho o
// diálogo "trocar de modelo relê o histórico" quando ele aparece.
route('POST', '/api/agents/:key/model', async (req, res, [key]) => {
  const a = agentOr404(key);
  const { model } = await readBody<{ model?: string }>(req);
  const m = (model ?? '').trim();
  if (!/^[a-zA-Z0-9.\-[\]]{2,60}$/.test(m)) throw new HttpError(400, 'modelo inválido');
  const isSwitchDialog = (screen: string) => /Yes, switch to|switch(ing)? to .* means/i.test(screen.split('\n').slice(-12).join('\n'));
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  if (a.tmux?.session) {
    await sendPrompt(a.tmux.session, `/model ${m}`);
    await wait(1500);
    if (isSwitchDialog(await capturePane(a.tmux.session, false, false))) await sendKeys(a.tmux.session, 'Enter');
    await wait(1500);
    // O Claude Code avisa na tela quando a troca não vale (ex.: modelo inexistente ou recusado pelo gateway).
    const tail = (await capturePane(a.tmux.session, false, false)).split('\n').slice(-14).join('\n');
    const fail = /model not changed|API Error[^\n]*|Invalid model[^\n]*|not (?:a )?valid model[^\n]*/i.exec(tail);
    if (fail) throw new HttpError(502, `o modelo não foi trocado: ${fail[0].trim().slice(0, 200)}`);
    return json(res, 200, { ok: true });
  }
  if (!a.cmux?.workspaceId) throw new HttpError(400, 'sessão fora do cmux: troque o modelo no app onde ela roda');
  const r = await pasteToCmux(a, `/model ${m}`);
  if (!r.ok) return json(res, 200, r);
  await wait(1500);
  if (isSwitchDialog(await readCmuxScreen(a, 20))) return json(res, 200, await keyToCmux(a, 'enter', true));
  json(res, 200, { ok: true });
});

route('POST', '/api/agents/:key/nick', async (req, res, [key]) => {
  const a = agentOr404(key);
  const { nick } = await readBody<{ nick?: string }>(req);
  store.setNick(a.key, nick ?? '');
  json(res, 200, { ok: true });
});

// Imagem colada num prompt: salva na pasta do agente (ou do Mestre) e devolve o caminho.
route('POST', '/api/upload', async (req, res) => {
  const b = await readBody<{ agentKey?: string; target?: string; name?: string; mime?: string; data?: string }>(req, 16 * 1024 * 1024);
  if (!b.data || !b.mime) throw new HttpError(400, 'imagem ausente');
  let dir: string;
  let gitRoot: string | undefined;
  if (b.target === 'mestre') dir = join(MESTRE_DIR, 'uploads');
  else {
    const a = agentOr404(b.agentKey ?? '');
    dir = join(a.cwd, '.fabrica', 'uploads');
    gitRoot = a.cwd;
  }
  try {
    json(res, 201, { path: await saveImage(dir, b.name ?? 'imagem', b.mime, b.data, gitRoot) });
  } catch (err) {
    throw new HttpError(400, (err as Error).message);
  }
});

// Escolher pasta pelo seletor do macOS (usado quando o painel está num navegador comum).
route('POST', '/api/pick-folder', async (_req, res) => {
  try {
    const { stdout } = await execFileP(
      'osascript',
      ['-e', 'tell application "System Events" to activate', '-e', 'POSIX path of (choose folder with prompt "Escolha a pasta de trabalho do agente")'],
      { timeout: 180_000 },
    );
    json(res, 200, { path: stdout.trim().replace(/\/$/, '') });
  } catch {
    json(res, 200, { cancelled: true });
  }
});

// Notificações no Mac ("tocaram o sino")
route('GET', '/api/settings/notify', (_req, res) => json(res, 200, notifier.settings));
route('POST', '/api/settings/notify', async (req, res) => {
  json(res, 200, notifier.update(await readBody(req)));
});

// ---------------- Mestre de obras ----------------

route('GET', '/api/mestre', (_req, res) => json(res, 200, { agent: mestre.agent() ?? null }));

route('POST', '/api/mestre/ask', async (req, res) => {
  const { text } = await readBody<{ text?: string }>(req);
  json(res, 200, await mestre.ask(text ?? ''));
});

// CLI `fabrica` dos agentes: comandos do Mestre primeiro, depois os de time.
route('POST', '/api/cli', async (req, res) => {
  const b = await readBody<{ agent?: string; cmd?: string; args?: string[] }>(req, 1024 * 1024);
  const args = Array.isArray(b.args) ? b.args.map(String) : [];
  const out = (await mestre.cli(b.agent ?? '', b.cmd ?? '', args)) ?? (await teams.cli(b.agent ?? '', b.cmd ?? '', args));
  json(res, 200, { out });
});

route('POST', '/api/agents/:key/kill', async (_req, res, [key]) => {
  const a = managedOr400(key);
  await killSession(a.tmux!.session);
  await stopSync(a.key); // devolve ao Volume o que ainda estava pendente
  store.nudge();
  json(res, 200, { ok: true });
});

route('POST', '/api/agents/:key/forget', async (_req, res, [key]) => {
  const a = managedOr400(key);
  await killSession(a.tmux!.session);
  await stopSync(a.key);
  store.forgetAgent(a.key);
  json(res, 200, { ok: true });
});

// Espelho do Volume de um agente: baixados, devolvidos, apagados, pendentes, erros.
route('GET', '/api/agents/:key/sync', (_req, res, [key]) => {
  const a = agentOr404(key);
  json(res, 200, { volume: a.volume ?? null, sync: syncStatus(a.key) });
});

// ---------------- sessões (retomar conversas) ----------------

/** O que a lista de sessões mostra: quem usa a conversa agora e o comando para retomar no terminal. */
function describeSession(s: SessionInfo) {
  const live = store.liveAgentForSession(s.id);
  const m = store.managedForSession(s.id);
  return {
    ...s,
    liveAgentKey: live?.key,
    agentKey: live?.key ?? (m && store.getAgent(m.id) ? m.id : undefined),
    agentName: live?.name ?? m?.name,
    volume: m?.volume ?? volumeForMirror(s.cwd),
    isHome: s.cwd === HOME,
    resumeCommand: `cd ${shq(s.cwd)} && claude --resume ${s.id}`,
  };
}

/** Pasta espelho de um Volume (~/volumes/cat/sch/vol/…) → caminho do Volume. */
function volumeForMirror(cwd: string): string | undefined {
  if (!ON_APPS || !cwd.startsWith(MIRROR_ROOT + '/')) return undefined;
  return `/Volumes/${cwd.slice(MIRROR_ROOT.length + 1)}`;
}

/**
 * Antes de retomar numa pasta espelhada do Volume: baixa de novo o que está no Volume (o container
 * pode ter sido trocado, ou alguém mexeu lá) e devolve o que é preciso para voltar a sincronizar.
 */
async function prepareVolume(volume: string | undefined): Promise<{ path: string; local: string; files: number; bytes: number } | undefined> {
  if (!ON_APPS || !volume) return undefined;
  try {
    const pulled = await pullVolume(volume);
    return { path: volume.replace(/\/+$/, ''), ...pulled };
  } catch (err) {
    throw new HttpError(400, `Volume: ${(err as Error).message}`);
  }
}

route('GET', '/api/sessions', async (_req, res, _p, url) => {
  const limit = Number(url.searchParams.get('limit') ?? 300);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new HttpError(400, 'limit inválido (1 a 1000)');
  const list = await listSessions({
    q: url.searchParams.get('q') ?? undefined,
    cwd: url.searchParams.get('cwd') ?? undefined,
    all: url.searchParams.get('all') === '1',
    limit,
  });
  json(res, 200, list.map(describeSession));
});

/** Sobe um agente da Fábrica na conversa `id`: reaproveita o agente que já a usava, senão cria um. */
async function resumeSession(id: string, b: { name?: string; model?: string; permissionMode?: string; prompt?: string }) {
  if (!isSessionId(id)) throw new HttpError(400, 'id de sessão inválido');
  const s = await getSession(id);
  if (!s) throw new HttpError(404, 'sessão não encontrada em ~/.claude/projects');
  const live = store.liveAgentForSession(id);
  if (live) throw Object.assign(new HttpError(409, `essa conversa já está aberta (${live.name})`), { agentKey: live.key });
  const model = b.model?.trim() || undefined;
  const prompt = b.prompt?.trim() || undefined;
  const mode = b.permissionMode ? checkPermissionMode(b.permissionMode, HttpError) : undefined;
  const prev = store.managedForSession(id);
  const vol = await prepareVolume(prev?.volume ?? volumeForMirror(s.cwd));
  if (!vol && !existsSync(s.cwd)) throw new HttpError(400, `a pasta da sessão não existe mais: ${s.cwd}`);
  // O agente que já usou a conversa volta com ela (mesmo papel e pasta). Se ele está de pé em outra
  // conversa (409), ou se pediram outro nome, a conversa abre num agente novo.
  let agent;
  let reused = false;
  if (prev && !b.name?.trim()) {
    try {
      agent = await store.resumeAgent(prev.id, { sessionId: id, model, permissionMode: mode, prompt });
      reused = true;
    } catch (err) {
      if ((err as { status?: number }).status !== 409) throw err;
    }
  }
  if (!agent) {
    // O nome vira o título da sessão (claude -n): mantém o que ela já tinha quando há um.
    const name = (b.name?.trim() || s.customTitle || s.aiTitle || s.project || 'sessão').slice(0, 40);
    agent = await store.createAgent({ name, cwd: s.cwd, resumeSessionId: id, model, permissionMode: mode ?? 'default', prompt, volume: vol?.path });
  }
  if (vol) startSync(agent.id, vol.path, vol.local, { files: vol.files, bytes: vol.bytes });
  return { agent, reused };
}

route('POST', '/api/sessions/:id/resume', async (req, res, [id]) => {
  const b = await readBody<{ name?: string; model?: string; permissionMode?: string; prompt?: string }>(req);
  try {
    json(res, 201, await resumeSession(decodeURIComponent(id), b));
  } catch (err) {
    const agentKey = (err as { agentKey?: string }).agentKey;
    if (agentKey) return json(res, 409, { error: (err as Error).message, agentKey });
    throw err;
  }
});

// Retomar pelo painel do agente: da Fábrica, sobe de novo o mesmo agente; sessão externa encerrada
// vira um agente da Fábrica na mesma conversa.
route('POST', '/api/agents/:key/resume', async (req, res, [key]) => {
  const a = agentOr404(key);
  const b = await readBody<{ prompt?: string }>(req);
  if (a.managed) {
    // resumeAgent confere a sessão do terminal na hora (a lista de agentes pode estar um ciclo atrasada).
    const vol = await prepareVolume(store.managed.get(a.key)?.volume);
    const agent = await store.resumeAgent(a.key, { prompt: b.prompt?.trim() || undefined });
    if (vol) startSync(agent.id, vol.path, vol.local, { files: vol.files, bytes: vol.bytes });
    return json(res, 200, { agent, reused: true });
  }
  if (a.state !== 'ended') throw new HttpError(409, 'essa sessão ainda está aberta no terminal onde roda');
  if (!a.sessionId) throw new HttpError(400, 'sessão sem id de conversa');
  json(res, 201, await resumeSession(a.sessionId, { prompt: b.prompt }));
});

route('POST', '/api/agents/:key/open-cmux', async (_req, res, [key]) => {
  json(res, 200, await openInCmux(managedOr400(key)));
});

route('POST', '/api/agents/:key/focus', async (_req, res, [key]) => {
  json(res, 200, await focusInCmux(agentOr404(key)));
});

route('GET', '/api/timeline', (_req, res, _p, url) => {
  const since = Number(url.searchParams.get('since') ?? Date.now() - 3 * 3600_000);
  const limit = Number(url.searchParams.get('limit') ?? 500);
  if (!Number.isFinite(since) || !Number.isInteger(limit) || limit < 1 || limit > 5000) throw new HttpError(400, 'since/limit inválidos');
  const agentKey = url.searchParams.get('agent') ?? undefined;
  const kinds = url.searchParams.get('kinds')?.split(',').filter(Boolean);
  json(res, 200, queryEvents({ since, agentKey, kinds, limit }));
});

route('GET', '/api/cwds', (_req, res) => {
  const set = new Set<string>();
  for (const a of store.agents) set.add(a.cwd);
  for (const t of teams.list()) set.add(t.cwd);
  json(res, 200, [...set].filter(Boolean).sort());
});

route('POST', '/api/hook', async (req, res) => {
  const payload = await readBody<HookPayload>(req, 8 * 1024 * 1024);
  store.onHook(payload, {
    agentId: (req.headers['x-fabrica-agent'] as string) || undefined,
    cmuxWorkspace: (req.headers['x-cmux-workspace'] as string) || undefined,
    cmuxSurface: (req.headers['x-cmux-surface'] as string) || undefined,
  });
  json(res, 200, {});
});

teams.registerRoutes(route, { json, readBody, HttpError: HttpError as unknown as new (s: number, m: string) => Error });
residente.registerRoutes(route, { json, readBody, HttpError: HttpError as unknown as new (s: number, m: string) => Error });
scheduler.registerRoutes(route, { json, readBody, HttpError: HttpError as unknown as new (s: number, m: string) => Error });
tracer.registerRoutes(route, { json, HttpError: HttpError as unknown as new (s: number, m: string) => Error });

// ---------------- estáticos ----------------

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

/** Arquivos de texto do front-end comprimidos uma vez (brotli/gzip) e guardados em memória. */
const COMPRESSIBLE = new Set(['.js', '.css', '.html', '.svg', '.json', '.webmanifest', '.map']);
const compressed = new Map<string, { mtime: number; br: Buffer; gz: Buffer }>();

async function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, 'caminho inválido');
  }
  let file = join(DIST, decoded);
  if (!file.startsWith(DIST)) throw new HttpError(403, 'proibido');
  try {
    if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
  } catch {
    file = join(DIST, 'index.html');
  }
  try {
    const ext = extname(file);
    const headers: Record<string, string> = {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      Vary: 'Accept-Encoding',
    };
    const accept = String(req.headers['accept-encoding'] ?? '');
    if (COMPRESSIBLE.has(ext) && /\b(br|gzip)\b/.test(accept)) {
      const mtime = (await stat(file)).mtimeMs;
      let c = compressed.get(file);
      if (!c || c.mtime !== mtime) {
        const raw = await readFile(file);
        c = { mtime, br: brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } }), gz: gzipSync(raw, { level: 9 }) };
        compressed.set(file, c);
      }
      const useBr = /\bbr\b/.test(accept);
      res.writeHead(200, { ...headers, 'Content-Encoding': useBr ? 'br' : 'gzip' });
      res.end(useBr ? c.br : c.gz);
      return;
    }
    res.writeHead(200, headers);
    res.end(await readFile(file));
  } catch {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h1>Fábrica Agêntica</h1><p>Front-end não buildado. Rode <code>npm run build</code> (ou <code>npm run dev:web</code>).</p>');
  }
}

// ---------------- servidor ----------------

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? HOST}`);
  if (ON_APPS) captureUserToken(req);
  try {
    if (!hostOk(req)) throw new HttpError(403, 'host não permitido');
    // Pausa coordenada de squad enviada pelo roteador (só loopback do container).
    if (ON_APPS && url.pathname === '/_interno/squad-pause' && req.method === 'POST') {
      if (!isContainerLocal(req)) throw new HttpError(403, 'só no loopback');
      const b = await readBody<{ squad?: string | null; paused?: boolean; reason?: string | null }>(req);
      currentSquad = b.squad || undefined;
      residente.setExternalPause(Boolean(b.paused), b.reason ?? undefined);
      json(res, 200, { ok: true });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      if (!originOk(req)) throw new HttpError(403, 'origem não permitida');
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) {
        if (routes.some((x) => x.re.test(url.pathname))) throw new HttpError(405, 'método não permitido');
        throw new HttpError(404, 'rota não encontrada');
      }
      if (r.auth && !tokenOk(req, url, url.pathname === '/api/gateway/metadata')) throw new HttpError(401, 'token inválido');
      const params = url.pathname.match(r.re)!.slice(1);
      await r.h(req, res, params, url);
      return;
    }
    if (req.method !== 'GET') throw new HttpError(405, 'método não permitido');
    if (ON_APPS && url.pathname === '/apps-diag') {
      // Sem segredos: versões, binários, rede e o teste do gateway (só status). O proxy já exige SSO.
      const diag = existsSync(APPS_DIAG_PATH) ? await readFile(APPS_DIAG_PATH, 'utf8') : '{"pending":true}';
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(diag);
      return;
    }
    await serveStatic(req, res, url.pathname);
  } catch (err) {
    // HttpError e erros de domínio com `status` (ex.: time não encontrado = 404); campo com tipo errado
    // (TypeError/URIError ao tratar a entrada) é erro de quem chamou: 400.
    const domain = (err as { status?: unknown }).status;
    const status = err instanceof HttpError ? err.status : typeof domain === 'number' ? domain : err instanceof TypeError || err instanceof URIError ? 400 : 500;
    if (status === 500 || err instanceof TypeError) console.error('[fabrica]', err);
    if (!res.headersSent) json(res, status, { error: (err as Error).message });
    else res.end();
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
const eventClients = new Set<WebSocket>();
const nativeClients = new Set<WebSocket>();
notifier.toNative = (msg) => {
  const data = JSON.stringify({ type: 'notify', ...msg } satisfies ServerMessage);
  let n = 0;
  for (const ws of nativeClients) {
    if (ws.readyState === ws.OPEN) {
      ws.send(data);
      n++;
    }
  }
  return n;
};

function broadcast(msg: ServerMessage): void {
  const data = JSON.stringify(msg);
  for (const ws of eventClients) if (ws.readyState === ws.OPEN) ws.send(data);
}

store.on('agents', (agents) => broadcast({ type: 'agents', agents }));
store.on('alerts', (alerts) => broadcast({ type: 'alerts', alerts }));
store.on('event', (event) => broadcast({ type: 'event', event }));
teams.on('teams', (list) => broadcast({ type: 'teams', teams: list }));

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? HOST}`);
  if (ON_APPS) captureUserToken(req);
  if (!hostOk(req) || !originOk(req) || !tokenOk(req, url, true)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  const term = url.pathname.match(/^\/ws\/term\/([^/]+)$/);
  if (url.pathname === '/ws/events') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      eventClients.add(ws);
      // O app nativo do Mac se identifica para receber as notificações e mostrá-las com o ícone da Fábrica.
      if (url.searchParams.get('native') === '1') nativeClients.add(ws);
      ws.on('close', () => {
        eventClients.delete(ws);
        nativeClients.delete(ws);
      });
      const snap: ServerMessage = { type: 'snapshot', agents: store.agents, alerts: store.alerts, teams: teams.list() };
      ws.send(JSON.stringify(snap));
    });
  } else if (term) {
    const agent = store.getAgent(decodeURIComponent(term[1]));
    if (!agent?.tmux?.session) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => void attachTerminal(ws, agent.tmux!.session));
  } else {
    socket.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n🏭 Fábrica Agêntica rodando em http://${HOST}:${PORT}\n`);
  residente.start(); // antes do store, para ver os primeiros alertas e custos
  store.start();
  teams.start();
  scheduler.start();
  // No Apps: reporta gasto desta pessoa ao roteador para consolidar orçamento por squad.
  const routerUrl = (process.env.FABRICA_ROUTER_URL ?? '').replace(/\/+$/, '');
  if (ON_APPS && routerUrl && FABRICA_USER) {
    const syncSpend = async () => {
      try {
        const now = Date.now();
        const r = await fetch(`${routerUrl}/_interno/spend`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: FABRICA_USER,
            todayUSD: residente.spendSince(startOfDay(now)),
            monthUSD: residente.spendThisMonth(now),
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (!r.ok) return;
        const j = (await r.json()) as { squad?: string | null; paused?: boolean; reason?: string | null };
        currentSquad = j.squad || undefined;
        residente.setExternalPause(Boolean(j.paused), j.reason ?? undefined);
      } catch {}
    };
    void syncSpend();
    setInterval(() => void syncSpend(), 15_000).unref();
  }
});

// Um erro isolado (um pipe que fechou, um arquivo que sumiu) não pode derrubar o painel.
process.on('uncaughtException', (err) => console.error('[fabrica] erro não tratado:', err));
process.on('unhandledRejection', (err) => console.error('[fabrica] promessa rejeitada:', err));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    scheduler.stop();
    store.stop();
    server.close();
    await Promise.race([flushAllSyncs().catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
    // Grava no Lakebase o que ainda estava na fila (o Apps dá ~15 s entre o SIGTERM e o SIGKILL).
    await Promise.race([flushLakebase().catch(() => {}), new Promise((r) => setTimeout(r, 6000))]);
    process.exit(0);
  });
}
