// Unity Gateway para o Claude Code dentro do Databricks Apps.
// O segredo do service principal do app fica só neste processo: o Claude Code pede o token OAuth
// por `apiKeyHelper` (um script que chama /api/gateway/token pelo loopback do container), então
// agentes e hooks nunca veem DATABRICKS_CLIENT_SECRET — o cleanEnv() já o remove do ambiente deles.
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { HOME, CLAUDE_DIR, FABRICA_HOME, BASE_URL, FABRICA_USER, getToken } from './config.ts';
import { installHooks, settingsPath } from './install.ts';

/**
 * Model services do Unity Gateway para os apelidos que o app usa (`--model sonnet` etc.).
 * Cada workspace tem os seus: resolveGatewayModels() escolhe, na subida, o Opus, o Sonnet e o Haiku
 * mais novos que o gateway oferece. FABRICA_OPUS_MODEL / _SONNET_ / _HAIKU_ fixam um nome.
 */
export const GATEWAY_MODELS: Partial<Record<'ANTHROPIC_DEFAULT_OPUS_MODEL' | 'ANTHROPIC_DEFAULT_SONNET_MODEL' | 'ANTHROPIC_DEFAULT_HAIKU_MODEL', string>> = {};

export async function resolveGatewayModels(): Promise<typeof GATEWAY_MODELS> {
  const fixed = { opus: process.env.FABRICA_OPUS_MODEL, sonnet: process.env.FABRICA_SONNET_MODEL, haiku: process.env.FABRICA_HAIKU_MODEL };
  let list: GatewayModel[] = [];
  if (!fixed.opus || !fixed.sonnet || !fixed.haiku) {
    try {
      list = await listGatewayModels();
    } catch (err) {
      console.error('[fabrica] não consegui listar os modelos do gateway:', (err as Error).message);
    }
  }
  // A lista já vem do mais novo para o mais antigo em cada família.
  const newest = (family: string) => list.find((m) => m.group === 'Claude' && (m.id.split('.').pop() ?? '').split('-')[1] === family)?.id;
  const pick = { opus: fixed.opus ?? newest('opus'), sonnet: fixed.sonnet ?? newest('sonnet'), haiku: fixed.haiku ?? newest('haiku') };
  if (pick.opus) GATEWAY_MODELS.ANTHROPIC_DEFAULT_OPUS_MODEL = pick.opus;
  if (pick.sonnet) GATEWAY_MODELS.ANTHROPIC_DEFAULT_SONNET_MODEL = pick.sonnet;
  if (pick.haiku) GATEWAY_MODELS.ANTHROPIC_DEFAULT_HAIKU_MODEL = pick.haiku;
  console.log(`[fabrica] modelos do gateway: opus=${pick.opus ?? '-'} sonnet=${pick.sonnet ?? '-'} haiku=${pick.haiku ?? '-'}`);
  return GATEWAY_MODELS;
}

export const TOKEN_HELPER = join(FABRICA_HOME, 'bin', 'gateway-token');
/** headersHelper dos MCPs: o mesmo token, como cabeçalho Authorization em JSON. */
export const MCP_HEADERS_HELPER = join(FABRICA_HOME, 'bin', 'mcp-headers');

/**
 * MCPs gerenciados do Databricks que o Claude do container recebe (escopo de usuário, ~/.claude.json).
 * DBSQL: só leitura por padrão — `execute_sql` (que escreve) fica negado; FABRICA_MCP_SQL_WRITE=1 libera.
 */
export const MCP_SQL = 'databricks-sql';
function mcpPermissions(): { allow: string[]; deny: string[] } {
  const p = (t: string) => `mcp__${MCP_SQL}__${t}`;
  const write = process.env.FABRICA_MCP_SQL_WRITE === '1';
  return {
    allow: [p('execute_sql_read_only'), p('poll_sql_result'), ...(write ? [p('execute_sql')] : [])],
    deny: write ? [] : [p('execute_sql')],
  };
}

export function workspaceUrl(): string {
  const h = process.env.DATABRICKS_HOST ?? '';
  if (!h) throw new Error('DATABRICKS_HOST ausente');
  return (h.startsWith('http') ? h : `https://${h}`).replace(/\/+$/, '');
}

let cached: { token: string; expiresAt: number } | null = null;
let inflight: Promise<{ token: string; expiresAt: number }> | null = null;

// ---------------- identidade: a pessoa dona desta Fábrica, ou o service principal ----------------

/** Token mais recente da pessoa dona desta Fábrica (o proxy do Apps repassa um a cada requisição dela). */
let userCred: { token: string; expiresAt: number } | null = null;
let onUserToken: (() => void) | null = null;

/** Avisa quando chega um token da pessoa (para redescobrir os MCPs em que ela está logada). */
export function whenUserToken(fn: () => void): void {
  onUserToken = fn;
}

/** Scopes que o token precisa ter para os agentes usarem o gateway com ele. */
const NEEDED_SCOPES = ['ai-gateway', 'all-apis'];
/** Último token da pessoa recusado por falta de scope (sessão do navegador de antes dos scopes novos). */
let staleScopes: string | null = null;

/** Guarda o token da pessoa que veio na requisição — só se ela for a dona desta Fábrica. */
export function captureUserToken(req: IncomingMessage): void {
  if (!FABRICA_USER || req.headers['x-forwarded-email'] !== FABRICA_USER) return;
  const tok = req.headers['x-forwarded-access-token'];
  if (typeof tok !== 'string' || !tok || tok === userCred?.token) return;
  const scopes = jwtScopes(tok);
  if (scopes && !scopes.some((sc) => NEEDED_SCOPES.includes(sc))) {
    staleScopes = scopes.join(' ');
    return;
  }
  const expiresAt = jwtExpiry(tok) ?? Date.now() + 50 * 60_000;
  if (userCred && Date.now() < userCred.expiresAt - 3 * 60_000 && expiresAt < userCred.expiresAt) return;
  userCred = { token: tok, expiresAt };
  staleScopes = null;
  onUserToken?.();
}

/** Com qual identidade os agentes falam agora com o gateway, o CLI e os MCPs. */
export function identity(): { kind: 'user' | 'app'; user?: string; expiresInMin?: number; reason?: string } {
  if (userCred && Date.now() < userCred.expiresAt - 3 * 60_000) {
    return { kind: 'user', user: FABRICA_USER, expiresInMin: Math.round((userCred.expiresAt - Date.now()) / 60_000) };
  }
  if (staleScopes !== null) {
    return { kind: 'app', reason: `a sua sessão no app é de antes das permissões novas (scopes: ${staleScopes || 'nenhum'}). Saia e entre de novo no app.` };
  }
  return { kind: 'app', reason: FABRICA_USER ? 'ainda sem um token seu válido (abra o painel para renovar)' : undefined };
}

/** Token para o gateway: o da pessoa enquanto for válido; senão o do service principal do app. */
export async function gatewayToken(): Promise<string> {
  return (await gatewayCredential()).token;
}

/** Token + validade (ms epoch), para o metadata service do databricks CLI/SDK dos agentes. */
export function gatewayCredential(): Promise<{ token: string; expiresAt: number }> {
  if (identity().kind === 'user') return Promise.resolve(userCred!);
  return spCredential();
}

/** Token OAuth do SP do app (client credentials), reaproveitado até 5 min antes de vencer. */
export function spCredential(): Promise<{ token: string; expiresAt: number }> {
  if (cached && Date.now() < cached.expiresAt - 5 * 60_000) return Promise.resolve(cached);
  return refreshCredential();
}

function refreshCredential(): Promise<{ token: string; expiresAt: number }> {
  inflight ??= (async () => {
    try {
      const id = process.env.DATABRICKS_CLIENT_ID;
      const secret = process.env.DATABRICKS_CLIENT_SECRET;
      if (!id || !secret) throw new Error('credenciais do service principal ausentes');
      const r = await fetch(`${workspaceUrl()}/oidc/v1/token`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials&scope=all-apis',
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) throw new Error(`o OIDC do workspace respondeu ${r.status}`);
      const j = (await r.json()) as { access_token: string; expires_in: number };
      cached = { token: j.access_token, expiresAt: Date.now() + j.expires_in * 1000 };
      return cached;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/**
 * Só processos do próprio container podem pedir o token: conexão pelo loopback e sem nenhum
 * cabeçalho X-Forwarded-* (que o proxy do Apps sempre acrescenta e o cliente não consegue tirar).
 */
export function isContainerLocal(req: IncomingMessage): boolean {
  const ip = req.socket.remoteAddress ?? '';
  const loopback = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  const forwarded = Object.keys(req.headers).some((h) => h.startsWith('x-forwarded-'));
  return loopback && !forwarded;
}

function readFileSafe(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function readJson(path: string): Record<string, unknown> {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Marca a pasta do agente como confiável no ~/.claude.json, para o Claude Code interativo (tmux)
 * não parar na pergunta "confiar nesta pasta?" — no container o disco é efêmero e ela voltaria a
 * cada subida. Só vale para a pasta que a pessoa escolheu para o agente.
 */
export function trustFolder(cwd: string): void {
  const cj = join(HOME, '.claude.json');
  const c = readJson(cj);
  const projects = (c.projects as Record<string, Record<string, unknown>>) ?? {};
  projects[cwd] = { ...(projects[cwd] ?? {}), hasTrustDialogAccepted: true };
  c.projects = projects;
  writeFileSync(cj, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
}

/** Prepara o Claude Code do container: gateway, modelos, hooks da Fábrica e onboarding concluído. */
export function configureClaudeForApps(): void {
  mkdirSync(dirname(TOKEN_HELPER), { recursive: true, mode: 0o700 });
  writeFileSync(
    TOKEN_HELPER,
    [
      '#!/bin/sh',
      '# apiKeyHelper do Claude Code: token do Unity Gateway, servido pela Fábrica só no loopback.',
      `exec curl -fsS -m 15 -H @'${join(FABRICA_HOME, 'hook-headers')}' '${BASE_URL}/api/gateway/token'`,
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  chmodSync(TOKEN_HELPER, 0o700);
  writeFileSync(
    MCP_HEADERS_HELPER,
    [
      '#!/bin/sh',
      '# headersHelper dos MCPs do Databricks: Authorization com o token do gateway (renovado pela Fábrica).',
      `t=$(curl -fsS -m 15 -H @'${join(FABRICA_HOME, 'hook-headers')}' '${BASE_URL}/api/gateway/token') || exit 1`,
      `printf '{"Authorization":"Bearer %s"}' "$t"`,
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  chmodSync(MCP_HEADERS_HELPER, 0o700);

  mkdirSync(CLAUDE_DIR, { recursive: true, mode: 0o700 });
  installHooks(); // runtime (~/.fabrica) + hooks da Fábrica no settings.json
  const path = settingsPath();
  const s = readJson(path);
  s.apiKeyHelper = TOKEN_HELPER;
  s.env = {
    ...((s.env as Record<string, string>) ?? {}),
    ANTHROPIC_BASE_URL: `${workspaceUrl()}/ai-gateway/anthropic`,
    ...GATEWAY_MODELS,
    CLAUDE_CODE_API_KEY_HELPER_TTL_MS: String(30 * 60_000),
    // Sem internet no container: nada de telemetria, relatório de erro ou auto-update.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    // O gateway recusa cabeçalhos anthropic-beta experimentais (ex.: troca de modelo no meio da sessão).
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
    // Hooks e CLI `fabrica` dos `claude -p` (os agentes do tmux já recebem do spawn).
    FABRICA_URL: BASE_URL,
    FABRICA_HOME,
    // databricks CLI/SDK dos agentes (skills do plugin): token pelo metadata service da Fábrica,
    // no loopback — o segredo do service principal nunca chega a eles.
    DATABRICKS_HOST: workspaceUrl(),
    DATABRICKS_AUTH_TYPE: 'metadata-service',
    DATABRICKS_METADATA_SERVICE_URL: `${BASE_URL}/api/gateway/metadata?t=${getToken()}`,
  };
  // MCPs: libera as ferramentas de leitura (sem perguntar) e nega as de escrita, mantendo as regras que já existirem.
  const perms = (s.permissions as { allow?: string[]; deny?: string[] }) ?? {};
  const mcp = mcpPermissions();
  const notMcp = (r: string) => !r.startsWith(`mcp__${MCP_SQL}__`);
  const cliMe = 'Bash(databricks current-user me:*)';
  s.permissions = {
    ...perms,
    // Modo padrão dos agentes no app (o do "Padrão da sua configuração"): pergunta antes de agir, para o
    // painel poder avisar "precisa de você". FABRICA_DEFAULT_PERMISSION_MODE troca (ex.: acceptEdits).
    defaultMode: process.env.FABRICA_DEFAULT_PERMISSION_MODE ?? 'default',
    allow: [...new Set([...(perms.allow ?? []).filter(notMcp), ...mcp.allow, cliMe])],
    deny: [...(perms.deny ?? []).filter(notMcp), ...mcp.deny],
  };
  // Plugin oficial da Databricks: instalado uma vez pelo boot.mjs (pasta de plugins compartilhada).
  if (readFileSafe(join(CLAUDE_DIR, 'plugins', 'installed_plugins.json')).includes('databricks@fabrica-plugins')) {
    s.enabledPlugins = { ...((s.enabledPlugins as Record<string, boolean>) ?? {}), 'databricks@fabrica-plugins': true };
  }
  writeFileSync(path, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });

  writeAgentGuide();

  // Primeiro uso do container sem a tela de onboarding (o disco é efêmero: isso roda a cada subida).
  const cj = join(HOME, '.claude.json');
  const c = readJson(cj);
  c.hasCompletedOnboarding = true;
  c.theme ??= 'dark';
  // Sem o convite "tornar o auto mode padrão?", que trava o agente esperando resposta (o modo padrão
  // dos agentes vem do settings.json: FABRICA_DEFAULT_PERMISSION_MODE).
  c.hasSeenAutoDefaultNudge = true;
  c.hasSeenAutoDefaultNotice = true;
  if (process.env.FABRICA_MCP_SQL !== 'off') {
    c.mcpServers = {
      ...((c.mcpServers as Record<string, unknown>) ?? {}),
      [MCP_SQL]: { type: 'http', url: `${workspaceUrl()}/api/2.0/mcp/sql`, headersHelper: MCP_HEADERS_HELPER },
    };
  }
  writeFileSync(cj, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
}

// ---------------- modelos do gateway ----------------

export interface GatewayModel {
  /** Nome completo do model service (catálogo.schema.serviço), que vai direto no `--model`. */
  id: string;
  label: string;
  /** Claude nativo, ou outro provedor que o gateway traduz para a API Anthropic. */
  group: 'Claude' | 'Outros';
}

/** "claude-opus-5-5" → "Claude Opus 5.5"; "gpt-6-1-sol" → "GPT 6.1 Sol"; "kimi-k3-1-pro" → "Kimi K3.1 Pro". */
export function prettyModel(service: string): string {
  const upper: Record<string, string> = { gpt: 'GPT', glm: 'GLM', oss: 'OSS', ai: 'AI' };
  const out: string[] = [];
  for (const t of service.split('-')) {
    const prev = out[out.length - 1];
    if (/^\d+$/.test(t) && prev && /\d$/.test(prev)) out[out.length - 1] = `${prev}.${t}`;
    else out.push(upper[t] ?? (/^[a-z]/.test(t) && out.length < 3 ? t[0].toUpperCase() + t.slice(1) : t));
  }
  return out.join(' ');
}

/** Claude primeiro, por família (Opus, Sonnet, Haiku, Fable); outros por provedor; em cada um, versão mais nova primeiro. */
export function compareModels(a: GatewayModel, b: GatewayModel): number {
  if (a.group !== b.group) return a.group === 'Claude' ? -1 : 1;
  const families = ['opus', 'sonnet', 'haiku', 'fable'];
  const parts = (m: GatewayModel) => (m.id.split('.').pop() ?? m.id).split('-');
  const family = (m: GatewayModel) => (m.group === 'Claude' ? String(families.indexOf(parts(m)[1]) + 10) : parts(m)[0]);
  const byFamily = family(a).localeCompare(family(b));
  if (byFamily) return byFamily;
  const version = (m: GatewayModel) => (m.label.match(/\d+(?:\.\d+)?/)?.[0] ?? '0').split('.').map(Number);
  const [va, vb] = [version(a), version(b)];
  for (let i = 0; i < Math.max(va.length, vb.length); i++) if ((vb[i] ?? 0) !== (va[i] ?? 0)) return (vb[i] ?? 0) - (va[i] ?? 0);
  return a.label.localeCompare(b.label);
}

let modelsCache: { at: number; list: GatewayModel[] } | null = null;

/**
 * Model services que o Claude Code consegue usar: os que aceitam a API Anthropic
 * (`anthropic/v1/messages`). Lê `system.ai` e os schemas de FABRICA_MODEL_SCHEMAS (cat.schema,…).
 */
export async function listGatewayModels(token?: string): Promise<GatewayModel[]> {
  if (modelsCache && Date.now() - modelsCache.at < 10 * 60_000) return modelsCache.list;
  try {
    return await listGatewayModelsWith(token ?? (await gatewayToken()));
  } catch (err) {
    // O token da pessoa pode não ter o scope para listar model services no Unity Catalog: a lista
    // (que é a mesma de system.ai para todos) sai com o do service principal.
    if (identity().kind !== 'user') throw err;
    return listGatewayModelsWith((await spCredential()).token);
  }
}

async function listGatewayModelsWith(auth: string): Promise<GatewayModel[]> {
  const schemas = ['system.ai', ...(process.env.FABRICA_MODEL_SCHEMAS ?? '').split(',').map((s) => s.trim()).filter(Boolean)];
  const list: GatewayModel[] = [];
  for (const schema of schemas) {
    let pageToken = '';
    do {
      const q = new URLSearchParams({ parent: `schemas/${schema}`, page_size: '100' });
      if (pageToken) q.set('page_token', pageToken);
      const r = await fetch(`${workspaceUrl()}/api/2.1/unity-catalog/model-services?${q}`, {
        headers: { Authorization: `Bearer ${auth}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) throw new Error(`o gateway respondeu ${r.status} ao listar ${schema}`);
      const j = (await r.json()) as { model_services?: { name: string; supported_api_types?: string[] }[]; next_page_token?: string };
      for (const m of j.model_services ?? []) {
        if (!m.supported_api_types?.includes('anthropic/v1/messages')) continue;
        const id = m.name.replace(/^model-services\//, '');
        const service = id.split('.').pop() ?? id;
        list.push({ id, label: prettyModel(service), group: service.startsWith('claude-') ? 'Claude' : 'Outros' });
      }
      pageToken = j.next_page_token ?? '';
    } while (pageToken);
  }
  list.sort(compareModels);
  modelsCache = { at: Date.now(), list };
  return list;
}

// ---------------- identidade de quem usa o painel ----------------

/** Scopes de um token JWT (campo `scope`), se ele for JWT. */
export function jwtScopes(token: string | undefined): string[] | undefined {
  const part = token?.split('.')[1];
  if (!part) return undefined;
  try {
    const sc = (JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { scope?: string }).scope;
    return typeof sc === 'string' ? sc.split(/\s+/).filter(Boolean) : undefined;
  } catch {
    return undefined;
  }
}

/** Validade (ms epoch) de um token JWT, se ele for JWT. */
export function jwtExpiry(token: string | undefined): number | undefined {
  const part = token?.split('.')[1];
  if (!part) return undefined;
  try {
    const exp = (JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { exp?: number }).exp;
    return exp ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** Testa um token de usuário (repassado pelo proxy do Apps) no gateway: modelo, MCPs e quem é. */
export async function probeUserToken(token: string): Promise<Record<string, unknown>> {
  const host = workspaceUrl();
  const auth = { Authorization: `Bearer ${token}` };
  const t = async (name: string, fn: () => Promise<unknown>) => {
    const t0 = Date.now();
    try {
      return [name, { ...(await fn() as object), ms: Date.now() - t0 }];
    } catch (e) {
      return [name, { error: (e as Error).message, ms: Date.now() - t0 }];
    }
  };
  const mcp = (svc: string) => async () => {
    const r = await fetch(`${host}/ai-gateway/mcp-services/${svc}`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      signal: AbortSignal.timeout(25_000),
    });
    const raw = await r.text();
    const line = raw.trim().startsWith('{') ? raw : (raw.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? '{}');
    const j = JSON.parse(line) as { result?: { tools?: unknown[] }; error?: { message?: string } };
    return { status: r.status, tools: j.result?.tools?.length, error: j.error?.message?.slice(0, 120) };
  };
  const results = await Promise.all([
    t('me', async () => {
      const r = await fetch(`${host}/api/2.0/preview/scim/v2/Me`, { headers: auth, signal: AbortSignal.timeout(15_000) });
      return { status: r.status, user: r.ok ? ((await r.json()) as { userName?: string }).userName : undefined };
    }),
    t('llm', async () => {
      const r = await fetch(`${host}/ai-gateway/anthropic/v1/messages`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: GATEWAY_MODELS.ANTHROPIC_DEFAULT_HAIKU_MODEL ?? GATEWAY_MODELS.ANTHROPIC_DEFAULT_SONNET_MODEL,
          max_tokens: 8,
          messages: [{ role: 'user', content: 'Responda só: ok' }],
        }),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await r.text();
      return { status: r.status, reply: r.ok ? (JSON.parse(text) as { content?: { text?: string }[] }).content?.[0]?.text : text.slice(0, 160) };
    }),
    t('mcp_dbsql', mcp('system.ai.dbsql')),
    t('mcp_gmail', mcp('system.ai.gmail')),
    t('mcp_microsoft_365', mcp('system.ai.microsoft_365')),
  ]);
  return Object.fromEntries(results as [string, unknown][]);
}

// ---------------- MCPs do Unity Gateway ----------------

export interface GatewayMcp {
  /** Nome do servidor no Claude Code (as ferramentas viram mcp__<name>__<ferramenta>). */
  name: string;
  /** Nome completo do MCP service (catálogo.schema.serviço). */
  service: string;
  tools: string[];
}

/** MCPs que esta Fábrica gravou no ~/.claude.json (para trocar sem mexer nos que não são dela). */
const MCP_STATE = join(FABRICA_HOME, 'mcp-gateway.json');
let mcpRefreshing: Promise<GatewayMcp[]> | null = null;
let mcpRefreshedAt = 0;

async function mcpToolsList(service: string, token: string): Promise<string[] | null> {
  const r = await fetch(`${workspaceUrl()}/ai-gateway/mcp-services/${service}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) return null;
  const raw = await r.text();
  const line = raw.trim().startsWith('{') ? raw : (raw.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? '{}');
  const tools = (JSON.parse(line) as { result?: { tools?: { name: string }[] } }).result?.tools;
  return tools?.length ? tools.map((t) => t.name) : null;
}

/**
 * MCP services do gateway que respondem com a identidade atual — ou seja, habilitados e, nos de
 * terceiros (Gmail, Microsoft 365…), com login feito pela pessoa. Lê system.ai e FABRICA_MCP_SCHEMAS.
 * O dbsql do gateway (que também escreve) só entra com FABRICA_MCP_SQL_WRITE=1; o SQL padrão dos
 * agentes é o databricks-sql, só leitura.
 */
export async function discoverGatewayMcps(): Promise<GatewayMcp[]> {
  const token = await gatewayToken();
  const schemas = ['system.ai', ...(process.env.FABRICA_MCP_SCHEMAS ?? '').split(',').map((x) => x.trim()).filter(Boolean)];
  const services: string[] = [];
  for (const schema of schemas) {
    let pageToken = '';
    do {
      const q = new URLSearchParams({ parent: `schemas/${schema}`, page_size: '100' });
      if (pageToken) q.set('page_token', pageToken);
      const r = await fetch(`${workspaceUrl()}/api/2.1/unity-catalog/mcp-services?${q}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error(`o gateway respondeu ${r.status} ao listar os MCPs de ${schema}`);
      const j = (await r.json()) as { mcp_services?: { name: string }[]; next_page_token?: string };
      for (const m of j.mcp_services ?? []) services.push(m.name.replace(/^mcp-services\//, ''));
      pageToken = j.next_page_token ?? '';
    } while (pageToken);
  }
  const wanted = services.filter((svc) => svc !== 'system.ai.dbsql' || process.env.FABRICA_MCP_SQL_WRITE === '1');
  const found = await Promise.all(
    wanted.map(async (service) => {
      const tools = await mcpToolsList(service, token).catch(() => null);
      const short = (service.split('.').pop() ?? service).replace(/_mcp$/, '');
      return tools ? { name: short, service, tools } : null;
    }),
  );
  return found.filter((m): m is GatewayMcp => m !== null);
}

/** Regrava no ~/.claude.json os MCPs do gateway disponíveis agora (no máximo a cada 10 min). */
export function refreshGatewayMcps(force = false): Promise<GatewayMcp[]> {
  if (!force && Date.now() - mcpRefreshedAt < 10 * 60_000) return Promise.resolve(gatewayMcps());
  mcpRefreshing ??= (async () => {
    try {
      const list = await discoverGatewayMcps();
      const cj = join(HOME, '.claude.json');
      const c = readJson(cj);
      const servers = { ...((c.mcpServers as Record<string, unknown>) ?? {}) };
      for (const old of (readJson(MCP_STATE).names as string[] | undefined) ?? []) delete servers[old];
      for (const m of list) servers[m.name] = { type: 'http', url: `${workspaceUrl()}/ai-gateway/mcp-services/${m.service}`, headersHelper: MCP_HEADERS_HELPER };
      c.mcpServers = servers;
      writeFileSync(cj, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
      writeFileSync(MCP_STATE, JSON.stringify({ at: Date.now(), identity: identity().kind, names: list.map((m) => m.name), list }, null, 2), { mode: 0o600 });
      mcpRefreshedAt = Date.now();
      console.log(`[fabrica] MCPs do gateway (${identity().kind}): ${list.map((m) => `${m.name}(${m.tools.length})`).join(', ') || 'nenhum'}`);
      return list;
    } finally {
      mcpRefreshing = null;
    }
  })();
  return mcpRefreshing;
}

/** Os MCPs do gateway gravados na última descoberta. */
export function gatewayMcps(): GatewayMcp[] {
  return ((readJson(MCP_STATE).list as GatewayMcp[] | undefined) ?? []);
}

// ---------------- instruções para os agentes (~/.claude/CLAUDE.md) ----------------

const GUIDE_START = '<!-- fabrica:inicio (gerado pela Fábrica Agêntica; edite fora deste bloco) -->';
const GUIDE_END = '<!-- fabrica:fim -->';
/** Onde procurar skills quando faltar uma (configurável por cliente). */
export const findSkillsUrl = () => process.env.FABRICA_FIND_SKILLS_URL || 'https://agenticskills.io/skills/find-skills';

/** Bloco da Fábrica no CLAUDE.md da pessoa: vale para todo agente dela, com ou sem papel. */
export function agentGuide(): string {
  return [
    GUIDE_START,
    '# Fábrica Agêntica no Databricks Apps',
    '',
    '- Você roda num container do Databricks Apps **sem acesso direto à internet**: `npx`, `pip install` e downloads da web não funcionam aqui.',
    `- O \`databricks\` CLI já está autenticado com a identidade de quem criou você${FABRICA_USER ? ` (${FABRICA_USER})` : ''}. Use-o para o workspace (jobs, apps, Unity Catalog, \`databricks fs\` para Volumes) e os MCPs configurados (\`/mcp\`) para SQL, Genie e serviços conectados.`,
    '- O plugin oficial da Databricks já está instalado: prefira as skills dele para tarefas no Databricks.',
    '- **Se faltar uma skill para a tarefa:**',
    '  1. confira as skills instaladas;',
    `  2. se houver um MCP de busca ou de acesso à web disponível, use-o para consultar ${findSkillsUrl()} e encontrar uma skill adequada; leia o SKILL.md dela e crie a skill localmente em \`~/.claude/skills/<nome>/SKILL.md\` (só texto: não instale binários nem rode instaladores);`,
    '  3. se não houver como buscar, siga com o que tiver e diga claramente o que faltou.',
    GUIDE_END,
  ].join('\n');
}

function writeAgentGuide(): void {
  const path = join(CLAUDE_DIR, 'CLAUDE.md');
  const current = readFileSafe(path);
  const start = current.indexOf(GUIDE_START.slice(0, 22));
  const end = current.indexOf(GUIDE_END);
  const rest = start >= 0 && end > start ? current.slice(0, start) + current.slice(end + GUIDE_END.length) : current;
  writeFileSync(path, `${agentGuide()}\n${rest.trim() ? `\n${rest.trim()}\n` : ''}`, { mode: 0o600 });
}
