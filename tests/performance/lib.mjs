// Biblioteca dos testes de desempenho da Fábrica Agêntica no Databricks Apps (MEDIUM, 1 instância).
// Só Node 18+ e a dependência `ws` do repo. Nunca imprime tokens. Só mexe em agentes com o prefixo perf-teste-.
import { execFile } from 'node:child_process';
import https from 'node:https';
import { promisify } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const execFileP = promisify(execFile);
// Aponte para o app e o perfil do ambiente testado (nada fixo de um workspace).
export const APP = (process.env.FABRICA_APP_URL ?? '').replace(/\/+$/, '');
if (!APP) throw new Error('defina FABRICA_APP_URL (URL do app) e DATABRICKS_PROFILE (perfil do databricks CLI)');
export const HOST = new URL(APP).host;
export const PROFILE = process.env.DATABRICKS_PROFILE ?? 'DEFAULT';
export const PREFIX = 'perf-teste-';
export const MODEL = 'system.ai.claude-haiku-5-5';
const HERE = dirname(fileURLToPath(import.meta.url));
export const RESULTS = join(HERE, 'resultados');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);

// ---------------- autenticação (tokens nunca são impressos) ----------------

let user = null;
async function userToken() {
  if (!user || Date.now() - user.at > 20 * 60_000) {
    const { stdout } = await execFileP('databricks', ['auth', 'token', '-p', PROFILE], { timeout: 30_000 });
    user = { token: JSON.parse(stdout).access_token, at: Date.now() };
  }
  return user.token;
}

let fab = null;
export async function fabricaToken() {
  if (!fab) {
    await gate();
    const r = await fetch(APP + '/api/bootstrap', {
      headers: { Authorization: `Bearer ${await userToken()}`, 'Sec-Fetch-Site': 'same-origin' },
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
    });
    if (r.status !== 200) throw new Error(`bootstrap HTTP ${r.status}`);
    fab = (await r.json()).token;
  }
  return fab;
}

// ---------------- limitador: no máximo ~9 requisições/s (o teste pede até 10/s) ----------------

let nextSlot = 0;
export async function gate() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + 110;
  if (at > now) await sleep(at - now);
}

// ---------------- HTTP ----------------

/** Requisição à app. Latência = até o corpo inteiro chegar. */
export async function req(method, path, { json, fabricaAuth = true, timeoutMs = 120_000, headers = {} } = {}) {
  await gate();
  const h = { Authorization: `Bearer ${await userToken()}`, ...headers };
  if (fabricaAuth) h['X-Fabrica-Token'] = await fabricaToken();
  let body;
  if (json !== undefined) {
    body = JSON.stringify(json);
    h['Content-Type'] = 'application/json';
    h.Origin = `https://${HOST}`;
  }
  const t0 = performance.now();
  const r = await fetch(APP + path, { method, headers: h, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  const buf = Buffer.from(await r.arrayBuffer());
  const ms = performance.now() - t0;
  const text = buf.toString('utf8');
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  return { status: r.status, ms, bytes: buf.length, text, data, encoding: r.headers.get('content-encoding') };
}

/**
 * GET com conexão nova a cada vez (TCP + TLS). O fetch reaproveita a conexão (keep-alive); o WebSocket abre
 * uma nova. Esta medida serve para comparar os dois.
 */
export async function getConexaoNova(path) {
  await gate();
  const h = { Authorization: `Bearer ${await userToken()}`, 'X-Fabrica-Token': await fabricaToken() };
  const agent = new https.Agent({ keepAlive: false, maxSockets: 1 });
  const t0 = performance.now();
  return new Promise((done, fail) => {
    const r = https.get(APP + path, { agent, headers: h }, (res) => {
      let n = 0;
      res.on('data', (c) => (n += c.length));
      res.on('end', () => {
        agent.destroy();
        done({ status: res.statusCode, ms: performance.now() - t0, bytes: n });
      });
    });
    r.setTimeout(120_000, () => r.destroy(new Error('timeout')));
    r.on('error', (e) => {
      agent.destroy();
      fail(e);
    });
  });
}

// ---------------- estatística ----------------

export function stats(values) {
  const a = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  const n = a.length;
  if (!n) return { n: 0 };
  const pct = (p) => a[Math.min(n - 1, Math.ceil((p / 100) * n) - 1)];
  return { n, min: a[0], p50: pct(50), p95: pct(95), max: a[n - 1], mean: a.reduce((s, x) => s + x, 0) / n };
}
export const ms = (x) => (x === undefined || x === null ? '-' : `${Math.round(x)}`);
export const sec = (x) => (x === undefined || x === null ? '-' : `${(x / 1000).toFixed(1)}`);

export function save(name, obj) {
  mkdirSync(RESULTS, { recursive: true });
  const file = join(RESULTS, `${name}-${stamp()}.json`);
  writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
  return file;
}

// ---------------- agentes (só o prefixo perf-teste-) ----------------

/** Agentes criados nesta execução: id → nome. A limpeza usa isto e também varre o prefixo. */
export const created = new Map();

export async function criarAgente({ name, prompt, model = MODEL, cwd = '/tmp' }) {
  if (!name.startsWith(PREFIX)) throw new Error('nome de agente sem o prefixo perf-teste-');
  const r = await req('POST', '/api/agents', { json: { name, cwd, model, prompt } });
  if (r.status !== 201) throw new Error(`criar agente: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  created.set(r.data.id, name);
  return { key: r.data.id, createMs: r.ms };
}

export async function enviarPrompt(key, text) {
  const r = await req('POST', `/api/agents/${encodeURIComponent(key)}/prompt`, { json: { text } });
  if (r.status !== 200) throw new Error(`prompt: HTTP ${r.status} ${r.text.slice(0, 200)}`);
  return r.ms;
}

export async function tela(key) {
  const r = await req('GET', `/api/agents/${encodeURIComponent(key)}/screen`);
  return r.status === 200 ? r.data?.text ?? '' : '';
}

export async function feedUltimoTexto(key) {
  const r = await req('GET', `/api/agents/${encodeURIComponent(key)}/feed`);
  if (r.status !== 200 || !Array.isArray(r.data)) return '';
  const says = r.data.filter((e) => e.kind === 'say');
  return says.length ? String(says[says.length - 1].detail ?? '') : '';
}

/** Digita teclas no terminal do agente pelo WebSocket (como um teclado: "1" escolhe a opção 1). */
export async function teclar(key, d) {
  await gate();
  const tok = await fabricaToken();
  const at = await userToken();
  await new Promise((done, fail) => {
    const ws = new WebSocket(`wss://${HOST}/ws/term/${encodeURIComponent(key)}?t=${encodeURIComponent(tok)}`, {
      headers: { Authorization: `Bearer ${at}`, Origin: `https://${HOST}` },
    });
    const timer = setTimeout(() => {
      ws.terminate();
      fail(new Error('timeout no terminal'));
    }, 15_000);
    ws.on('open', () => {
      ws.send(JSON.stringify({ t: 'i', d }));
      setTimeout(() => {
        clearTimeout(timer);
        ws.close();
        done();
      }, 400);
    });
    ws.on('unexpected-response', (_q, res) => {
      clearTimeout(timer);
      fail(new Error(`terminal HTTP ${res.statusCode}`));
    });
    ws.on('error', (e) => {
      clearTimeout(timer);
      fail(e);
    });
  });
}

/** Caixa de permissão do Claude Code (Bash/MCP fora da lista pré-aprovada). */
export const DIALOGO = /Do you want to proceed|Yes, and don.t ask again|❯\s*1\.\s*Yes/;

/**
 * Espera uma resposta (regex sobre a tela) a partir de t0. Consulta a tela a cada ~1 s.
 * Se aparecer uma caixa de permissão, escolhe "1 · Yes" pelo terminal e conta a aprovação.
 */
export async function esperarTela(key, re, { t0 = performance.now(), timeoutMs = 180_000, aprovar = true } = {}) {
  let aprovacoes = 0;
  let texto = '';
  let polls = 0;
  const avisos = new Set(); // linhas de erro/nova tentativa que apareceram na tela enquanto esperávamos
  while (performance.now() - t0 < timeoutMs) {
    const iter = performance.now();
    texto = await tela(key);
    polls++;
    for (const l of texto.split('\n')) if (AVISO.test(l) && avisos.size < 8) avisos.add(l.trim().slice(0, 200));
    if (re.test(texto)) return { ok: true, ms: performance.now() - t0, aprovacoes, polls, tela: texto, avisos: [...avisos] };
    if (aprovar && DIALOGO.test(texto)) {
      await teclar(key, '1');
      aprovacoes++;
      await sleep(1500);
      continue;
    }
    await sleep(Math.max(0, 1000 - (performance.now() - iter)));
  }
  return { ok: false, ms: performance.now() - t0, aprovacoes, polls, tela: texto, avisos: [...avisos] };
}

/** Sinais de erro/retentativa do Claude Code na tela (API, limite de taxa, sobrecarga, tempo esgotado). */
export const AVISO = /retry|retrying|tentando novamente|api error|overloaded|rate.?limit|timed? ?out|\b(429|529|500|503)\b|erro/i;

/**
 * Espera o texto do feed (última resposta do agente) casar com re. `diferenteDe`: ignora o texto que já
 * estava lá (para pedir o monitor de novo no mesmo agente).
 */
export async function esperarFeed(key, re, { t0 = performance.now(), timeoutMs = 240_000, aprovar = true, diferenteDe = null } = {}) {
  let aprovacoes = 0;
  let polls = 0;
  let texto = '';
  while (performance.now() - t0 < timeoutMs) {
    const iter = performance.now();
    polls++;
    texto = await feedUltimoTexto(key);
    if (re.test(texto) && texto !== diferenteDe) return { ok: true, ms: performance.now() - t0, aprovacoes, polls, texto };
    const t = await tela(key);
    if (aprovar && DIALOGO.test(t)) {
      await teclar(key, '1');
      aprovacoes++;
      await sleep(1500);
      continue;
    }
    await sleep(Math.max(0, 1000 - (performance.now() - iter)));
  }
  return { ok: false, ms: performance.now() - t0, aprovacoes, polls, texto };
}

/** Encerra e esquece um agente criado nesta execução. Erros são registrados, não lançados. */
export async function encerrar(key) {
  const out = { key, kill: null, forget: null };
  try {
    out.kill = (await req('POST', `/api/agents/${encodeURIComponent(key)}/kill`, { json: {} })).status;
  } catch (e) {
    out.kill = `erro: ${e.message}`;
  }
  try {
    out.forget = (await req('POST', `/api/agents/${encodeURIComponent(key)}/forget`, { json: {} })).status;
  } catch (e) {
    out.forget = `erro: ${e.message}`;
  }
  created.delete(key);
  return out;
}

/** Limpeza final: encerra e esquece os criados aqui e qualquer agente com o prefixo perf-teste-. */
export async function limparTudo() {
  const feitos = [];
  const keys = new Set(created.keys());
  try {
    const lista = await req('GET', '/api/agents');
    for (const a of Array.isArray(lista.data) ? lista.data : []) {
      if (a.managed && String(a.key).startsWith(PREFIX)) keys.add(a.key);
    }
  } catch {}
  for (const k of keys) feitos.push(await encerrar(k));
  return feitos;
}

// ---------------- persistência e diagnóstico (leitura) ----------------

/** Estado do espelho no Lakebase, como o painel vê (/api/me). */
export async function lakebase() {
  const r = await req('GET', '/api/me');
  const lb = r.data?.lakebase ?? {};
  return { pending: lb.pending, written: lb.written, lastFlushAt: lb.lastFlushAt, lastError: lb.lastError || '', restored: lb.restored ?? null, enabled: lb.enabled };
}

/** /apps-diag (roteador): container, Fábricas por pessoa e snapshot no Volume. */
export async function diagnostico() {
  const r = await req('GET', '/apps-diag', { fabricaAuth: false });
  return { status: r.status, ms: r.ms, data: r.data ?? null };
}

/**
 * Lê a saída do comando de monitor (texto do feed). Devolve números: memória (MB), CPUs, carga,
 * processos do topo por RSS (claude = agentes, node = Fábricas/roteador) e CPU ocupada entre as duas
 * amostras de /proc/stat. `cpuBusyPct` é da visão do container (/proc/stat).
 */
export function parseMonitor(texto) {
  const linhas = texto.split('\n').map((l) => l.replace(/^```\w*\s*$/, '').replace(/\s+$/, '')).filter((l) => l.trim());
  const out = { ok: false };
  const mem = linhas.find((l) => /^\s*Mem:/.test(l));
  if (mem) {
    const p = mem.trim().split(/\s+/).slice(1).map(Number);
    Object.assign(out, { memTotalMB: p[0], memUsedMB: p[1], memFreeMB: p[2], memBuffCacheMB: p[4], memAvailMB: p[5] });
  }
  const nproc = linhas.find((l) => /^\s*\d+\s*$/.test(l));
  if (nproc) out.nproc = Number(nproc.trim());
  const up = linhas.find((l) => /load average/.test(l));
  const lo = up?.match(/load average:\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)/);
  if (lo) out.load = [lo[1], lo[2], lo[3]].map(Number);
  const i = linhas.findIndex((l) => /RSS\s+COMMAND/.test(l));
  const procs = [];
  if (i >= 0) {
    for (const l of linhas.slice(i + 1)) {
      const m = l.trim().match(/^(\d+)\s+(\S+)(.*)$/);
      if (!m) break;
      procs.push({ rssMB: Math.round(Number(m[1]) / 1024), comm: m[2], defunct: /defunct/.test(m[3]) });
    }
  }
  out.procs = procs;
  const claude = procs.filter((p) => p.comm === 'claude' && !p.defunct);
  const node = procs.filter((p) => p.comm === 'node' && !p.defunct);
  out.claudeCount = claude.length;
  out.claudeRssMB = claude.length ? claude.map((p) => p.rssMB) : [];
  out.nodeRssMB = node.map((p) => p.rssMB);
  out.zombies = procs.filter((p) => p.defunct).length;
  // Série T1..Tn: "T<i> cpu <campos do /proc/stat> | Mem: total used free shared buff avail | load1"
  const serie = [];
  for (const l of linhas) {
    const m = l.match(/^\s*T(\d+)\s+cpu\s+([\d\s]+?)\s*\|\s*Mem:\s+(\d+)\s+(\d+)\s+\d+\s+\d+\s+\d+\s+(\d+)\s*\|\s*([\d.]+)/);
    if (m) serie.push({ t: Number(m[1]), cpu: m[2].trim().split(/\s+/).map(Number), memTotalMB: Number(m[3]), memUsedMB: Number(m[4]), memAvailMB: Number(m[5]), load1: Number(m[6]) });
  }
  const busy = (a, b) => {
    const tot = (v) => v.slice(0, 8).reduce((s, x) => s + x, 0);
    const idle = (v) => (v[3] ?? 0) + (v[4] ?? 0);
    const dt = tot(b) - tot(a);
    return dt > 0 ? ((dt - (idle(b) - idle(a))) / dt) * 100 : null;
  };
  out.serie = serie.map((s, i) => ({ t: s.t, cpuBusyPct: i ? Math.round((busy(serie[i - 1].cpu, s.cpu) ?? 0) * 10) / 10 : null, memUsedMB: s.memUsedMB, load1: s.load1 }));
  const cpuPontos = out.serie.map((s) => s.cpuBusyPct).filter((x) => x !== null);
  if (cpuPontos.length) {
    out.picoCpuPct = Math.max(...cpuPontos);
    out.mediaCpuPct = Math.round((cpuPontos.reduce((s, x) => s + x, 0) / cpuPontos.length) * 10) / 10;
    out.picoMemUsadaMB = Math.max(...serie.map((s) => s.memUsedMB));
    out.picoLoad1 = Math.max(...serie.map((s) => s.load1));
    out.memUsadaMinMB = Math.min(...serie.map((s) => s.memUsedMB));
  }
  // Compatível com a saída antiga (duas linhas "cpu" soltas).
  const cpus = linhas.filter((l) => /^cpu\s+\d+/.test(l.trim())).map((l) => l.trim().split(/\s+/).slice(1).map(Number));
  if (cpus.length >= 2) out.cpuBusyPct = Math.round((busy(cpus[0], cpus[1]) ?? 0) * 10) / 10;
  out.ok = out.memTotalMB !== undefined && (out.picoCpuPct !== undefined || out.cpuBusyPct !== undefined);
  return out;
}

// ---------------- WebSocket ----------------

/** Abre /ws/events e mede: abrir (ms), primeiro snapshot (ms) e tamanho do snapshot. */
export async function medirWsEventos() {
  await gate();
  const tok = await fabricaToken();
  const at = await userToken();
  const t0 = performance.now();
  return new Promise((done) => {
    const ws = new WebSocket(`wss://${HOST}/ws/events?t=${encodeURIComponent(tok)}`, {
      headers: { Authorization: `Bearer ${at}`, Origin: `https://${HOST}` },
      handshakeTimeout: 30_000,
    });
    let open = null;
    let snap = null;
    let bytes = 0;
    let snapAgents = null;
    const finish = (err) => {
      try {
        ws.close();
      } catch {}
      done({ openMs: open, snapshotMs: snap, snapshotBytes: bytes, agentes: snapAgents, error: err ?? null });
    };
    const timer = setTimeout(() => finish('timeout'), 30_000);
    ws.on('open', () => {
      open = performance.now() - t0;
    });
    ws.on('message', (m) => {
      if (snap !== null) return;
      snap = performance.now() - t0;
      bytes = m.length;
      try {
        snapAgents = JSON.parse(m.toString()).agents?.length ?? null;
      } catch {}
      clearTimeout(timer);
      finish(null);
    });
    ws.on('unexpected-response', (_q, res) => {
      clearTimeout(timer);
      finish(`upgrade HTTP ${res.statusCode}`);
    });
    ws.on('error', (e) => {
      clearTimeout(timer);
      finish(e.message);
    });
  });
}

// ---------------- respostas do Claude na tela ----------------

/** Linha de resposta do Claude Code (marcador ● ou ⏺), com o texto exigido. */
export const resposta = (texto) => new RegExp(`[●⏺]\\s*${texto}\\s*$`, 'm');

/**
 * Comando de medição do container (o pedido original, mais memória do cgroup e CPU por /proc/stat
 * em duas amostras de 2 s). Roda dentro do agente, que é o único meio de leitura de dentro do container.
 */
export const MONITOR_CMD =
  'free -m; nproc; uptime; ps -eo rss,comm --sort=-rss | head -15; for i in $(seq 1 12); do echo "T$i $(head -1 /proc/stat) | $(free -m | grep Mem:) | $(cut -d\' \' -f1 /proc/loadavg)"; sleep 1; done';
export const MONITOR_PROMPT = `Rode no Bash exatamente este comando, sem alterar nada: ${MONITOR_CMD} . Depois responda só com a saída completa do comando, copiada tal como apareceu, dentro de um bloco de código.`;
/** A saída do monitor tem a linha "Mem:" e a série T1..T12 (cpu do /proc/stat, memória e carga). */
export const MONITOR_OK = /Mem:[\s\S]*T\d+\s+cpu\s+\d+[\s\S]*T\d+\s+cpu\s+\d+/;
