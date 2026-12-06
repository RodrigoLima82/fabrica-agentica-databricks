// Biblioteca dos testes funcionais da Fábrica Agêntica no Databricks Apps.
// Só fala com o app pelo proxy (token OAuth da pessoa + token da Fábrica). Nunca imprime tokens.
// Todo objeto criado pelos testes tem o prefixo `func-teste-`. Resultados vão para evidencias/resultados.jsonl.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFileSync, mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import WebSocket from 'ws';

const execFileP = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
export const EVID = join(HERE, 'evidencias');
mkdirSync(EVID, { recursive: true });
const RESULTS = join(EVID, 'resultados.jsonl');

// Aponte para o app e o perfil do ambiente testado (nada fixo de um workspace).
export const APP = (process.env.FABRICA_APP_URL ?? '').replace(/\/+$/, '');
if (!APP) throw new Error('defina FABRICA_APP_URL (URL do app) e DATABRICKS_PROFILE (perfil do databricks CLI)');
export const HOST = new URL(APP).host;
export const PROFILE = process.env.DATABRICKS_PROFILE ?? 'DEFAULT';
export const PREFIX = 'func-teste-';
export const HAIKU = 'system.ai.claude-haiku-5-5';
export const SONNET = 'system.ai.claude-sonnet-5-5';

let userToken = '';
let fabToken = '';
export let me = null;

/** Carrega o token da pessoa e o token da Fábrica. Nada disso é impresso. */
async function loadUserToken() {
  const { stdout } = await execFileP('databricks', ['auth', 'token', '-p', PROFILE], { maxBuffer: 1 << 20 });
  userToken = JSON.parse(stdout).access_token;
}

export async function auth() {
  await loadUserToken();
  const boot = await rawFetch('GET', '/api/bootstrap', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  if (boot.status !== 200 || !boot.body?.token) throw new Error(`bootstrap falhou: HTTP ${boot.status}`);
  fabToken = boot.body.token;
  me = (await api('GET', '/api/me')).body;
  return me;
}

/** Sem a Fábrica (ex.: para provar que o token é exigido). */
export async function rawFetch(method, path, { headers = {}, body, timeout = 60_000, origin = false } = {}) {
  const h = { Authorization: `Bearer ${userToken}`, ...headers };
  if (origin) h.Origin = APP;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const t0 = Date.now();
  let status = 0;
  let text = '';
  let err = null;
  try {
    const r = await fetch(APP + path, {
      method,
      headers: h,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
    });
    status = r.status;
    text = await r.text();
  } catch (e) {
    err = e.message;
  }
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {}
  return { status, body: parsed, ms: Date.now() - t0, err };
}

/** Chamada à API da Fábrica: com o token da Fábrica e, nos POST, Origin e JSON. */
export async function api(method, path, { body, headers = {}, timeout } = {}) {
  const h = { 'X-Fabrica-Token': fabToken, ...headers };
  let r = await rawFetch(method, path, { headers: h, body, timeout, origin: method !== 'GET' });
  // Token OAuth da pessoa pode ter vencido no meio de uma rodada longa: renova e repete uma vez.
  if (r.status === 401 || r.status === 403) {
    try {
      await loadUserToken();
      r = await rawFetch(method, path, { headers: h, body, timeout, origin: method !== 'GET' });
    } catch {}
  }
  return r;
}

/** Corpo cru (ex.: JSON quebrado) com os cabeçalhos de uma chamada normal. */
export async function apiRaw(method, path, raw) {
  const r = await fetch(APP + path, {
    method,
    headers: { Authorization: `Bearer ${userToken}`, 'X-Fabrica-Token': fabToken, Origin: APP, 'Content-Type': 'application/json' },
    body: raw,
    redirect: 'manual',
    signal: AbortSignal.timeout(60_000),
  });
  return { status: r.status, body: await r.text() };
}

/** WebSocket com os cabeçalhos do proxy e o token na query (como o navegador). */
export function openWs(path, { query = true } = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const url = `wss://${HOST}${path}${query ? `${sep}t=${encodeURIComponent(fabToken)}` : ''}`;
  return new WebSocket(url, { headers: { Authorization: `Bearer ${userToken}`, Origin: APP } });
}

/** Lê mensagens de um WS por um tempo e devolve o que chegou (texto e binário). */
export function collectWs(ws, ms) {
  const out = { texts: [], bytes: 0, binary: '', opened: false, error: null, code: null, unexpected: null };
  return new Promise((done) => {
    ws.on('open', () => (out.opened = true));
    ws.on('message', (m, isBinary) => {
      if (isBinary) {
        out.bytes += m.length;
        out.binary += m.toString('utf8');
      } else out.texts.push(m.toString());
    });
    ws.on('unexpected-response', (_req, res) => {
      out.unexpected = res.statusCode;
      done(out);
    });
    ws.on('error', (e) => (out.error = e.message));
    ws.on('close', (code) => {
      out.code = code;
      done(out);
    });
    setTimeout(() => {
      try {
        ws.close();
      } catch {}
      done(out);
    }, ms);
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Espera até `fn()` devolver um valor truthy. Devolve { ok, s, value }. */
export async function waitFor(fn, ms, every = 2000) {
  const t0 = Date.now();
  let value;
  while (Date.now() - t0 < ms) {
    try {
      value = await fn();
      if (value) return { ok: true, s: Math.round((Date.now() - t0) / 1000), value };
    } catch (e) {
      value = String(e.message);
    }
    await sleep(every);
  }
  return { ok: false, s: Math.round(ms / 1000), value };
}

/** Tela de um agente (texto puro), com o rabo (últimas linhas não vazias). */
export async function screen(key, lines = 60) {
  const r = await api('GET', `/api/agents/${encodeURIComponent(key)}/screen`);
  const t = r.body?.text ?? '';
  return { text: t, tail: tailOf(t, lines), status: r.status };
}

export function tailOf(text, n = 14) {
  return (text ?? '').split('\n').filter((l) => l.trim()).slice(-n).map((l) => `      │ ${l}`).join('\n');
}

export function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Garante que o nome tem o prefixo de teste. */
export function tname(base) {
  return base.startsWith(PREFIX) ? base : PREFIX + base;
}

/**
 * Registra um item da matriz. status: 'ok' | 'falha' | 'parcial' (⚠ = parcial/não testado).
 * O texto de evidência nunca deve conter tokens.
 */
export function record(grupo, item, status, evidencia = '', extra = {}) {
  const row = { ts: new Date().toISOString(), grupo, item, status, evidencia: String(evidencia), ...extra };
  appendFileSync(RESULTS, JSON.stringify(row) + '\n');
  const icon = status === 'ok' ? '✅' : status === 'falha' ? '❌' : '⚠';
  console.log(`${icon} [${grupo}] ${item}${evidencia ? ` — ${String(evidencia).split('\n')[0].slice(0, 220)}` : ''}`);
  return row;
}

export function saveEvidence(name, content) {
  const p = join(EVID, name);
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
  return p;
}

export function resetResults() {
  if (existsSync(RESULTS)) appendFileSync(RESULTS, JSON.stringify({ ts: new Date().toISOString(), marker: '--- nova rodada ---' }) + '\n');
}

export function readResults() {
  if (!existsSync(RESULTS)) return [];
  return readFileSync(RESULTS, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => r.grupo);
}

/** Espera que um agente termine de responder: o marcador aparece na tela. */
export async function waitScreen(key, re, ms = 120_000) {
  return waitFor(async () => {
    const s = await screen(key);
    return re.test(s.text) ? s : null;
  }, ms, 2500);
}

/** Descobre o agente pelo key (só retorna dados se o objeto tem o prefixo). */
export async function findAgent(key) {
  const r = await api('GET', '/api/agents');
  if (!Array.isArray(r.body)) throw new Error(`GET /api/agents HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 120)}`);
  return r.body.find((a) => a.key === key) ?? null;
}

/** Mata e esquece um agente criado por este teste (só com o prefixo). */
export async function limparAgente(key) {
  if (!key || !String(key).startsWith(PREFIX)) return;
  await api('POST', `/api/agents/${encodeURIComponent(key)}/kill`);
  await api('POST', `/api/agents/${encodeURIComponent(key)}/forget`);
}
