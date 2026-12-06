// Entrada da Fábrica no Databricks Apps (JavaScript puro, roda em qualquer Node).
// 1) instala o plugin oficial da Databricks no Claude Code do container (uma vez, pasta compartilhada);
// 2) sobe a Fábrica "de sistema" (sem dono, só no loopback), que o diagnóstico usa;
// 3) sobe o roteador na porta pública — uma Fábrica por pessoa (apps/router.mjs);
// 4) em paralelo, diagnostica o container (Node, binários, rede, Unity Gateway, Claude, MCP, CLI)
//    e grava em $FABRICA_HOME/apps-diag.json, servido em /apps-diag.
// Se o Node não rodar TypeScript, assume a porta com uma página de diagnóstico e o fim do log.
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, readFileSync, existsSync, accessSync, constants, cpSync, rmSync, renameSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { startFabrica, startRouter } from './router.mjs';
import { volumeProbe } from './volume.mjs';
import { modoCopia } from './principal.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.DATABRICKS_APP_PORT ?? 8000);
/** Fábrica de sistema (sem dono): HOME do container, porta interna. */
const SYSTEM_PORT = 9000;
const FABRICA_HOME = (process.env.FABRICA_HOME ??= join(os.homedir(), '.fabrica'));
mkdirSync(FABRICA_HOME, { recursive: true });
const DIAG_PATH = join(FABRICA_HOME, 'apps-diag.json');
// O Claude Code vem do npm no build do app: o binário fica em node_modules/.bin.
process.env.PATH = `${join(ROOT, 'node_modules', '.bin')}:${process.env.PATH ?? ''}`;

const tail = [];
function keep(line) {
  tail.push(line);
  if (tail.length > 300) tail.shift();
}
function log(...args) {
  const line = `[boot] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  console.log(line);
  keep(line);
}

// Cópia do app (homologação da esteira, app de teste): sobe sem gravar no estado da produção.
const copia = modoCopia();
if (copia) log(`cópia de ${copia.principal} (este app é ${copia.atual}): sem espelho no Lakebase e sem snapshots no Volume`);

// ---------------- flags do Node ----------------

const [major, minor] = process.versions.node.split('.').map(Number);
const canRunTs = major > 22 || (major === 22 && minor >= 6);
const nodeFlags = canRunTs ? ['--experimental-strip-types', '--experimental-sqlite', '--no-warnings'] : [];

// ---------------- servidores ----------------

let system = null;
let fallback = null;
const shutdownHooks = [];
const summary = (f) =>
  f && { user: f.user || null, port: f.port, home: f.home, startedAt: new Date(f.startedAt).toISOString(), exit: f.exit, restore: f.restore, snapshot: f.snapshot };

function serveDiag(res, users, total = users.length) {
  const sistema = system && { port: system.port, startedAt: new Date(system.startedAt).toISOString(), exit: system.exit };
  const body = JSON.stringify({ ...(lastDiag ?? { pending: true }), fabricas: { sistema, total, pessoas: users.map(summary) } }, null, 2);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function startAll() {
  if (!canRunTs) {
    log(`Node ${process.version} não roda TypeScript direto (precisa de 22.6+)`);
    startFallback();
    return;
  }
  log(`node ${process.version} ${nodeFlags.join(' ')}`);
  system = startFabrica({ root: ROOT, nodeFlags, name: 'sistema', port: SYSTEM_PORT, home: os.homedir(), log, routerUrl: `http://127.0.0.1:${PORT}` });
  startRouter({
    port: PORT,
    root: ROOT,
    nodeFlags,
    log,
    serveDiag,
    onShutdown: (fn) => shutdownHooks.push(fn),
    // ⚙️ Configurações → Skills: versão instalada e reinstalar depois que o Job atualiza o Volume.
    skills: {
      instalada: () => ({ tag: pluginVersion, fonte: plugins?.source ?? null }),
      reinstalar: async () => (plugins = await installPlugins()),
    },
  });
}

function startFallback() {
  if (fallback) return;
  fallback = createServer((_req, res) => {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ server: 'não subiu', diag: lastDiag, log: tail.slice(-150) }, null, 2));
  });
  fallback.listen(PORT, '0.0.0.0', () => log(`servidor de diagnóstico na porta ${PORT}`));
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    setTimeout(() => process.exit(0), 10_000).unref();
    for (const fn of shutdownHooks) await fn();
    if (system && !system.exit) system.child.kill('SIGTERM');
    fallback?.close();
    setTimeout(() => process.exit(0), 1500).unref();
  });
}

// ---------------- diagnóstico ----------------

let lastDiag = null;

function which(bin) {
  try {
    return execFileSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8', timeout: 3000 }).trim() || null;
  } catch {
    return null;
  }
}

function version(bin, args = ['--version']) {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', timeout: 8000 }).trim().split('\n')[0].slice(0, 120);
  } catch (e) {
    return `erro: ${String(e.message).slice(0, 120)}`;
  }
}

function writable(dir) {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function probe(url, init = {}) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    return { status: r.status, ms: Date.now() - t0 };
  } catch (e) {
    return { error: String(e.cause?.code ?? e.message).slice(0, 160), ms: Date.now() - t0 };
  }
}

function workspaceUrl() {
  const h = process.env.DATABRICKS_HOST ?? '';
  if (!h) return null;
  return (h.startsWith('http') ? h : `https://${h}`).replace(/\/+$/, '');
}

/** Token OAuth do service principal do app (client credentials). Nunca sai deste processo. */
async function spToken(host) {
  const id = process.env.DATABRICKS_CLIENT_ID;
  const secret = process.env.DATABRICKS_CLIENT_SECRET;
  if (!id || !secret) return { error: 'sem DATABRICKS_CLIENT_ID/SECRET' };
  try {
    const r = await fetch(`${host}/oidc/v1/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials&scope=all-apis',
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return { error: `oidc ${r.status}` };
    const j = await r.json();
    return { token: j.access_token, expiresIn: j.expires_in };
  } catch (e) {
    return { error: String(e.message).slice(0, 160) };
  }
}

/** Uma chamada mínima ao Unity Gateway no formato Anthropic (o mesmo que o Claude Code usa). */
async function gatewayTest(host, token, model) {
  const t0 = Date.now();
  try {
    const r = await fetch(`${host}/ai-gateway/anthropic/v1/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: 'user', content: 'Responda só: ok' }] }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await r.text();
    let reply = null;
    try {
      reply = JSON.parse(text).content?.[0]?.text ?? null;
    } catch {}
    return { model, status: r.status, ms: Date.now() - t0, reply, error: r.ok ? undefined : text.slice(0, 300) };
  } catch (e) {
    return { model, error: String(e.message).slice(0, 160), ms: Date.now() - t0 };
  }
}

/** Modelos do Unity Gateway para os apelidos (--model sonnet/opus/haiku), descobertos no workspace. */
const GATEWAY_MODELS = {};

/** Claude mais novo de cada família entre os model services de system.ai que falam a API Anthropic. */
async function discoverModels(host, token) {
  const ids = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({ parent: 'schemas/system.ai', page_size: '100' });
    if (pageToken) q.set('page_token', pageToken);
    const r = await fetch(`${host}/api/2.1/unity-catalog/model-services?${q}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) break;
    const j = await r.json();
    for (const m of j.model_services ?? []) if (m.supported_api_types?.includes('anthropic/v1/messages')) ids.push(m.name.replace(/^model-services\//, ''));
    pageToken = j.next_page_token ?? '';
  } while (pageToken);
  const version = (id) => (id.split('.').pop().match(/-(\d+(?:-\d+)*)$/)?.[1] ?? '0').split('-').map(Number);
  const newer = (a, b) => {
    const [va, vb] = [version(a), version(b)];
    for (let i = 0; i < Math.max(va.length, vb.length); i++) if ((va[i] ?? 0) !== (vb[i] ?? 0)) return (va[i] ?? 0) > (vb[i] ?? 0);
    return false;
  };
  const best = {};
  for (const id of ids) {
    const fam = (id.split('.').pop() ?? '').match(/^claude-(opus|sonnet|haiku)-\d/)?.[1];
    if (fam && (!best[fam] || newer(id, best[fam]))) best[fam] = id;
  }
  if (best.opus) GATEWAY_MODELS.ANTHROPIC_DEFAULT_OPUS_MODEL = process.env.FABRICA_OPUS_MODEL ?? best.opus;
  if (best.sonnet) GATEWAY_MODELS.ANTHROPIC_DEFAULT_SONNET_MODEL = process.env.FABRICA_SONNET_MODEL ?? best.sonnet;
  if (best.haiku) GATEWAY_MODELS.ANTHROPIC_DEFAULT_HAIKU_MODEL = process.env.FABRICA_HAIKU_MODEL ?? best.haiku;
  return { ...GATEWAY_MODELS, claudeServices: ids.filter((i) => i.includes('claude')).length };
}

/** Um `claude -p` de verdade dentro do container, falando com o Unity Gateway. */
// direct: token na variável de ambiente, HOME isolado. app: HOME real, com o settings.json que o
// servidor escreve (apiKeyHelper → /api/gateway/token, modelos, hooks) — o caminho dos agentes.
async function claudeProbe(host, token, mode = 'direct') {
  const bin = which('claude');
  if (!bin) return { ok: false, error: 'claude não está no PATH' };
  let env;
  let cwd;
  if (mode === 'app') {
    cwd = join(FABRICA_HOME, 'mestre');
    mkdirSync(cwd, { recursive: true });
    env = { PATH: process.env.PATH, HOME: os.homedir(), LANG: 'en_US.UTF-8' };
  } else {
    cwd = join(FABRICA_HOME, 'claude-probe');
    mkdirSync(cwd, { recursive: true });
    env = {
      PATH: process.env.PATH,
      HOME: cwd,
      LANG: 'en_US.UTF-8',
      ANTHROPIC_BASE_URL: `${host}/ai-gateway/anthropic`,
      ANTHROPIC_AUTH_TOKEN: token,
      ...GATEWAY_MODELS,
      // Sem internet no container: nada de telemetria, relatório de erro ou auto-update.
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    };
  }
  const model = mode === 'app' ? 'haiku' : 'sonnet';
  const args = ['-p', 'Responda só: ok', '--model', model, '--output-format', 'json', '--no-session-persistence', '--max-turns', '1'];
  const t0 = Date.now();
  return new Promise((done) => {
    execFile(bin, args, { env, cwd, timeout: 150_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      const ms = Date.now() - t0;
      try {
        const out = JSON.parse(stdout);
        done({
          ok: !out.is_error,
          ms,
          result: String(out.result ?? '').slice(0, 200),
          model: Object.keys(out.modelUsage ?? {}).join(',') || null,
          costUSD: out.total_cost_usd,
          error: out.is_error ? String(out.result).slice(0, 300) : undefined,
        });
      } catch {
        done({ ok: false, ms, error: `${err?.message ?? ''} | stdout: ${stdout.slice(-300)} | stderr: ${stderr.slice(-500)}` });
      }
    });
  });
}

function run(bin, args, env, cwd, timeout) {
  const t0 = Date.now();
  return new Promise((done) =>
    execFile(bin, args, { env, cwd, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      done({ code: err?.code ?? 0, ms: Date.now() - t0, stdout: String(stdout), stderr: String(stderr) }),
    ),
  );
}

/**
 * MCP gerenciado de SQL pelo caminho do app (~/.claude.json + headersHelper): `claude mcp list` e um
 * `claude -p` que só acerta usando a ferramenta — current_user() devolve o ID do service principal.
 */
async function mcpProbe() {
  const bin = which('claude');
  if (!bin) return { ok: false, error: 'claude não está no PATH' };
  const env = { PATH: process.env.PATH, HOME: os.homedir(), LANG: 'en_US.UTF-8' };
  const cwd = join(FABRICA_HOME, 'mestre');
  mkdirSync(cwd, { recursive: true });
  const list = await run(bin, ['mcp', 'list'], env, cwd, 60_000);
  const status = list.stdout.split('\n').find((l) => l.includes('databricks-sql'))?.trim() ?? list.stderr.trim().slice(0, 200);
  const prompt = 'Use a ferramenta execute_sql_read_only do MCP databricks-sql para rodar exatamente: SELECT current_user() AS u. Responda só com o valor de u, sem mais nada.';
  const ask = await run(bin, ['-p', prompt, '--model', 'haiku', '--output-format', 'json', '--no-session-persistence', '--max-turns', '6'], env, cwd, 180_000);
  let result = null;
  try {
    result = String(JSON.parse(ask.stdout).result ?? '').trim();
  } catch {}
  const sp = process.env.DATABRICKS_CLIENT_ID ?? '';
  return {
    ok: Boolean(sp && result?.includes(sp)),
    status,
    ms: ask.ms,
    result: result?.slice(0, 200) ?? null,
    error: result ? undefined : `${ask.stderr.slice(-300)} ${ask.stdout.slice(-300)}`,
  };
}

/** databricks CLI como os agentes o veem: sem segredo, autenticado pelo metadata service da Fábrica. */
async function cliProbe(host) {
  const bin = which('databricks');
  if (!bin) return { ok: false, error: 'databricks CLI ausente' };
  let t = '';
  try {
    t = readFileSync(join(FABRICA_HOME, 'token'), 'utf8').trim();
  } catch {}
  const env = {
    PATH: process.env.PATH,
    HOME: os.homedir(),
    DATABRICKS_HOST: host,
    DATABRICKS_AUTH_TYPE: 'metadata-service',
    DATABRICKS_METADATA_SERVICE_URL: `http://127.0.0.1:${SYSTEM_PORT}/api/gateway/metadata?t=${t}`,
  };
  const r = await run(bin, ['current-user', 'me', '-o', 'json'], env, os.homedir(), 60_000);
  try {
    const me = JSON.parse(r.stdout);
    return { ok: me.userName === process.env.DATABRICKS_CLIENT_ID, user: me.userName, ms: r.ms };
  } catch {
    return { ok: false, error: (r.stderr || r.stdout).trim().slice(-300) };
  }
}

/** O mesmo CLI chamado por um agente (ferramenta Bash), com o ambiente que o settings.json dá a ele. */
async function agentCliProbe() {
  const bin = which('claude');
  if (!bin) return { ok: false, error: 'claude não está no PATH' };
  const env = { PATH: process.env.PATH, HOME: os.homedir(), LANG: 'en_US.UTF-8' };
  const cwd = join(FABRICA_HOME, 'mestre');
  const prompt = 'Rode exatamente o comando: databricks current-user me -o json — e responda só com o valor do campo userName, sem mais nada.';
  const r = await run(bin, ['-p', prompt, '--model', 'haiku', '--output-format', 'json', '--no-session-persistence', '--max-turns', '6', '--allowedTools', 'Bash(databricks current-user me:*)'], env, cwd, 180_000);
  let result = null;
  try {
    result = String(JSON.parse(r.stdout).result ?? '').trim();
  } catch {}
  const sp = process.env.DATABRICKS_CLIENT_ID ?? '';
  return { ok: Boolean(sp && result?.includes(sp)), result: result?.slice(0, 200) ?? null, ms: r.ms, error: result ? undefined : (r.stderr || r.stdout).slice(-300) };
}

/** Lakebase como as Fábricas o usam: credencial do endpoint pelo service principal e um SELECT. */
async function lakebaseProbe() {
  const ep = process.env.FABRICA_LAKEBASE_ENDPOINT;
  if (!ep) return { ok: false, error: 'FABRICA_LAKEBASE_ENDPOINT não configurado' };
  const t0 = Date.now();
  try {
    const host = workspaceUrl();
    const tok = (await spToken(host)).token;
    const cr = await fetch(`${host}/api/2.0/postgres/credentials`, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: ep }) });
    if (!cr.ok) return { ok: false, error: `credencial: HTTP ${cr.status} ${(await cr.text()).slice(0, 200)}` };
    const password = (await cr.json()).token;
    const er = await fetch(`${host}/api/2.0/postgres/${ep}`, { headers: { Authorization: `Bearer ${tok}` } });
    const pgHost = process.env.PGHOST ?? (await er.json()).status?.hosts?.host;
    const { default: pg } = await import('pg');
    const c = new pg.Client({ host: pgHost, port: 5432, database: process.env.FABRICA_LAKEBASE_DATABASE ?? 'databricks_postgres', user: process.env.DATABRICKS_CLIENT_ID, password, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 30_000 });
    await c.connect();
    const r = await c.query("SELECT current_user AS u, current_setting('server_version') AS v, (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'fabrica') AS tabelas");
    await c.end();
    return { ok: true, user: r.rows[0].u, version: r.rows[0].v, tables: Number(r.rows[0].tabelas), host: pgHost, ms: Date.now() - t0, pgEnv: Object.keys(process.env).filter((k) => k.startsWith('PG') || k.startsWith('LAKEBASE')) };
  } catch (e) {
    return { ok: false, error: e.message, ms: Date.now() - t0 };
  }
}

/** Terminal dos agentes sem tmux: o PTY do @lydell/node-pty (binário que vem pelo mirror npm) abre e lê. */
async function ptyProbe() {
  try {
    const m = await import('@lydell/node-pty');
    const pty = m.default ?? m;
    return await new Promise((done) => {
      let out = '';
      const timer = setTimeout(() => done({ ok: false, error: 'timeout', out }), 5000);
      const p = pty.spawn('/bin/bash', ['-c', 'echo pty-ok $((6*7))'], { name: 'xterm-256color', cols: 80, rows: 24, cwd: '/tmp', env: { PATH: process.env.PATH } });
      p.onData((d) => (out += d));
      p.onExit(({ exitCode }) => {
        clearTimeout(timer);
        done({ ok: out.includes('pty-ok 42'), exitCode, out: out.trim().slice(0, 80) });
      });
    });
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 200) };
  }
}

async function diagnose() {
  const host = workspaceUrl();
  const bins = {};
  for (const b of ['node', 'npm', 'npx', 'claude', 'tmux', 'git', 'bash', 'curl', 'ps', 'python3', 'uv', 'databricks']) bins[b] = which(b);
  const diag = {
    at: new Date().toISOString(),
    node: process.version,
    canRunTs,
    nodeFlags,
    platform: `${process.platform}/${process.arch}`,
    os: version('uname', ['-a']),
    osRelease: (() => {
      try {
        return /PRETTY_NAME="?([^"\n]+)/.exec(readFileSync('/etc/os-release', 'utf8'))?.[1] ?? null;
      } catch {
        return null;
      }
    })(),
    glibc: version('ldd', ['--version']),
    terminfo: Object.fromEntries(
      ['xterm-256color', 'tmux-256color', 'screen-256color'].map((t) => [
        t,
        ['/usr/share/terminfo', '/lib/terminfo', '/etc/terminfo'].map((d) => join(d, t[0], t)).find((f) => existsSync(f)) ?? null,
      ]),
    ),
    user: os.userInfo().username,
    uid: process.getuid?.(),
    home: os.homedir(),
    cwd: process.cwd(),
    root: ROOT,
    writable: { home: writable(os.homedir()), tmp: writable('/tmp'), root: writable(ROOT), fabricaHome: writable(FABRICA_HOME) },
    cpus: os.cpus().length,
    memGB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
    bins,
    versions: {
      npm: bins.npm ? version('npm') : null,
      tmux: bins.tmux ? version('tmux', ['-V']) : null,
      claude: bins.claude ? version('claude') : null,
      git: bins.git ? version('git') : null,
    },
    env: {
      DATABRICKS_HOST: process.env.DATABRICKS_HOST ?? null,
      DATABRICKS_APP_NAME: process.env.DATABRICKS_APP_NAME ?? null,
      FABRICA_APP_PRINCIPAL: process.env.FABRICA_APP_PRINCIPAL ?? null,
      modoCopia: Boolean(copia),
      DATABRICKS_WORKSPACE_ID: process.env.DATABRICKS_WORKSPACE_ID ?? null,
      // nomes sem "secret"/"token": o serviço de logs mascara essas chaves e quebra o JSON
      spCredsInjected: Boolean(process.env.DATABRICKS_CLIENT_ID && process.env.DATABRICKS_CLIENT_SECRET),
      NODE_ENV: process.env.NODE_ENV ?? null,
      npm_config_registry: process.env.npm_config_registry ?? process.env.NPM_CONFIG_REGISTRY ?? null,
    },
    net: {},
  };
  const [npmReg, github, objects, ws] = await Promise.all([
    probe('https://registry.npmjs.org/@anthropic-ai%2Fclaude-code', { method: 'HEAD' }),
    probe('https://github.com', { method: 'HEAD' }),
    probe('https://objects.githubusercontent.com', { method: 'HEAD' }),
    host ? probe(`${host}/api/2.0/preview/scim/v2/Me`) : Promise.resolve(null),
  ]);
  diag.net = { npmRegistry: npmReg, github, githubObjects: objects, workspace: ws };
  diag.terminal = { backend: process.env.FABRICA_TERMINAL ?? (bins.tmux ? 'tmux' : 'pty'), pty: await ptyProbe() };
  if (host) {
    const sp = await spToken(host);
    diag.spAuth = sp.token ? { ok: true, expiresIn: sp.expiresIn } : { ok: false, error: sp.error };
    if (sp.token) {
      diag.models = await discoverModels(host, sp.token).catch((e) => ({ error: e.message }));
      diag.gateway = await Promise.all(
        [GATEWAY_MODELS.ANTHROPIC_DEFAULT_HAIKU_MODEL, GATEWAY_MODELS.ANTHROPIC_DEFAULT_SONNET_MODEL].filter(Boolean).map((m) => gatewayTest(host, sp.token, m)),
      );
      diag.claudeProbe = await claudeProbe(host, sp.token);
      diag.claudeAppProbe = await claudeProbe(host, null, 'app');
      diag.mcpProbe = await mcpProbe();
      diag.cliProbe = await cliProbe(host);
      diag.agentCliProbe = await agentCliProbe();
      diag.volumeProbe = await volumeProbe();
      diag.lakebaseProbe = await lakebaseProbe();
    }
  }
  return diag;
}

// ---------------- plugins do Claude Code ----------------

/**
 * Plugin oficial da Databricks no Claude Code do container (pasta compartilhada por todas as pessoas).
 * Fonte: a cópia mais nova no Volume (FABRICA_SKILLS_DIR, que o Job de atualização mantém em dia com
 * o github.com/databricks/databricks-agent-skills) ou, se não houver, a que veio no pacote do app.
 * Vira um marketplace local em ~/.fabrica/plugins; o roteador confere a versão de hora em hora.
 */
const SKILLS_DIR = (process.env.FABRICA_SKILLS_DIR ?? '').replace(/\/+$/, '');
let pluginVersion = null;

function readJsonSafe(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

async function volumeFile(path) {
  const host = workspaceUrl();
  const sp = await spToken(host);
  if (!sp.token) throw new Error(sp.error);
  const r = await fetch(`${host}/api/2.0/fs/files${path.split('/').map(encodeURIComponent).join('/')}`, { headers: { Authorization: `Bearer ${sp.token}` }, signal: AbortSignal.timeout(120_000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

async function installPlugins() {
  const packaged = join(ROOT, 'apps', 'plugins');
  const bin = which('claude');
  if (!bin) return { error: 'claude não está no PATH' };
  const dst = join(FABRICA_HOME, 'plugins');
  let source = 'pacote';
  let version = readJsonSafe(join(packaged, 'versao.json'));
  let volumeVersion = null;
  if (SKILLS_DIR) {
    try {
      const v = await volumeFile(`${SKILLS_DIR}/versao.json`);
      volumeVersion = v ? JSON.parse(v.toString('utf8')) : null;
    } catch (e) {
      log('skills no Volume indisponíveis:', e.message);
    }
  }
  rmSync(dst, { recursive: true, force: true });
  mkdirSync(join(dst, '.claude-plugin'), { recursive: true });
  if (volumeVersion?.tag && volumeVersion.tag !== version?.tag) {
    const tgz = await volumeFile(`${SKILLS_DIR}/plugin.tar.gz`).catch(() => null);
    if (tgz) {
      const tmp = join(os.tmpdir(), `skills-${Date.now()}.tar.gz`);
      writeFileSync(tmp, tgz);
      mkdirSync(join(dst, 'databricks'), { recursive: true });
      execFileSync('tar', ['-xzf', tmp, '-C', join(dst, 'databricks')]);
      rmSync(tmp, { force: true });
      source = 'volume';
      version = volumeVersion;
    }
  }
  if (source === 'pacote') {
    if (!existsSync(join(packaged, 'databricks'))) return { skipped: 'sem plugin no pacote nem no Volume' };
    cpSync(join(packaged, 'databricks'), join(dst, 'databricks'), { recursive: true });
    if (existsSync(join(dst, 'databricks', '_claude-plugin'))) renameSync(join(dst, 'databricks', '_claude-plugin'), join(dst, 'databricks', '.claude-plugin'));
  }
  writeFileSync(
    join(dst, '.claude-plugin', 'marketplace.json'),
    JSON.stringify({ name: 'fabrica-plugins', owner: { name: 'Fábrica Agêntica' }, plugins: [{ name: 'databricks', source: './databricks', description: `Plugin oficial da Databricks ${version?.tag ?? ''}`.trim() }] }, null, 2),
  );
  const env = { PATH: process.env.PATH, HOME: os.homedir(), LANG: 'en_US.UTF-8', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
  const run = (args) => {
    try {
      return execFileSync(bin, args, { env, timeout: 90_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().slice(-300);
    } catch (e) {
      return `erro: ${String(e.stderr || e.message).trim().slice(-300)}`;
    }
  };
  const out = { source, version };
  out.marketplace = run(['plugin', 'marketplace', 'add', dst]);
  if (out.marketplace.startsWith('erro')) out.marketplace = run(['plugin', 'marketplace', 'update', 'fabrica-plugins']);
  out.install = run(['plugin', 'install', 'databricks@fabrica-plugins']);
  if (out.install.startsWith('erro')) out.install = run(['plugin', 'update', 'databricks@fabrica-plugins']);
  out.list = run(['plugin', 'list']);
  pluginVersion = version?.tag ?? null;
  return out;
}

/** De hora em hora: se o Job publicou uma versão nova das skills no Volume, reinstala (sessões novas já usam). */
function watchSkillsVersion() {
  if (!SKILLS_DIR) return;
  setInterval(async () => {
    try {
      const v = await volumeFile(`${SKILLS_DIR}/versao.json`);
      const tag = v ? JSON.parse(v.toString('utf8')).tag : null;
      if (tag && tag !== pluginVersion) {
        log(`skills: versão nova ${tag} (era ${pluginVersion ?? 'nenhuma'}), reinstalando`);
        plugins = await installPlugins();
      }
    } catch (e) {
      log('skills: não consegui conferir a versão:', e.message);
    }
  }, 60 * 60_000).unref();
}

// ---------------- front-end ----------------

/**
 * Se o pacote veio sem o front-end compilado (deploy pelo notebook de setup, direto do Git), compila
 * aqui com o Vite que veio pelo mirror npm do workspace. O deploy pelo Mac já manda web/dist pronto.
 */
function buildFrontendIfMissing() {
  if (existsSync(join(ROOT, 'web', 'dist', 'index.html'))) return { skipped: 'web/dist já veio no pacote' };
  const vite = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!existsSync(vite)) return { error: 'vite não instalado (dependência do apps/package.json)' };
  const t0 = Date.now();
  try {
    execFileSync(process.execPath, [vite, 'build', '--config', join(ROOT, 'web', 'vite.config.ts')], { cwd: ROOT, timeout: 240_000, stdio: ['ignore', 'pipe', 'pipe'] });
    return { built: true, ms: Date.now() - t0 };
  } catch (e) {
    return { error: String(e.stderr || e.message).trim().slice(-400) };
  }
}

const frontend = buildFrontendIfMissing();
log('front-end', frontend);
let plugins = await installPlugins();
log('plugins', plugins);
watchSkillsVersion();
startAll();
diagnose()
  .then((d) => {
    d.plugins = plugins;
    d.frontend = frontend;
    lastDiag = d;
    writeFileSync(DIAG_PATH, JSON.stringify(d, null, 2));
    log('diagnóstico', d);
  })
  .catch((e) => log('diagnóstico falhou', String(e?.stack ?? e)));
