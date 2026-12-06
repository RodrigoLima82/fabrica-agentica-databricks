// Smoke test da Fábrica no Databricks Apps, pelo proxy (com SSO), usando um token OAuth do usuário.
// Uso:
//   DATABRICKS_TOKEN=$(databricks auth token -p <perfil> | python3 -c 'import json,sys;print(json.load(sys.stdin)["access_token"])') \
//     node scripts/apps-smoke.mjs <url-do-app> [--ws-hold=150] [--no-ping] [--create-agent] [--plan]
// O token só vai no header Authorization para o app; nunca é impresso.
import WebSocket from 'ws';

const args = process.argv.slice(2);
const BASE = (args.find((a) => !a.startsWith('--')) ?? '').replace(/\/+$/, '');
const WS_HOLD = Number(args.find((a) => a.startsWith('--ws-hold='))?.split('=')[1] ?? 150);
const CREATE_AGENT = args.includes('--create-agent');
const NO_PING = args.includes('--no-ping'); // como o navegador: sem ping do cliente
const PLAN = args.includes('--plan'); // planejador de Times (claude -p dentro da requisição)
const TOKEN = process.env.DATABRICKS_TOKEN;
if (!BASE || !TOKEN) {
  console.error('uso: DATABRICKS_TOKEN=... node scripts/apps-smoke.mjs <url> [--ws-hold=150] [--create-agent]');
  process.exit(2);
}
const host = new URL(BASE).host;
const auth = { Authorization: `Bearer ${TOKEN}` };

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function get(path, headers = {}) {
  const t0 = Date.now();
  const r = await fetch(BASE + path, { headers: { ...auth, ...headers }, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
  const text = await r.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: r.status, body, ms: Date.now() - t0 };
}

async function post(path, data, headers = {}) {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', Origin: `https://${host}`, ...headers },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(180_000),
  });
  const text = await r.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: r.status, body };
}

// ---------------- HTTP ----------------

const noAuth = await fetch(BASE + '/', { redirect: 'manual' });
check('sem login o proxy manda para o SSO', noAuth.status === 302 || noAuth.status === 401, `HTTP ${noAuth.status}`);

const index = await get('/');
check('página principal com token OAuth', index.status === 200 && String(index.body).includes('<div id="root"'), `HTTP ${index.status} em ${index.ms} ms`);

const boot = await get('/api/bootstrap', { 'Sec-Fetch-Site': 'same-origin' });
const fab = boot.body?.token;
check('bootstrap devolve o token da Fábrica', boot.status === 200 && typeof fab === 'string', `HTTP ${boot.status}, home=${boot.body?.home}`);
const F = { 'X-Fabrica-Token': fab ?? '' };

for (const path of ['/api/agents', '/api/alerts', '/api/roles', '/api/mestre', '/api/timeline', '/api/cwds', '/api/settings/notify']) {
  const r = await get(path, F);
  const n = Array.isArray(r.body) ? `${r.body.length} itens` : typeof r.body === 'object' ? 'objeto' : String(r.body).slice(0, 60);
  check(`GET ${path}`, r.status === 200, `HTTP ${r.status} em ${r.ms} ms, ${n}`);
}

const semToken = await get('/api/agents');
check('API sem o token da Fábrica é recusada', semToken.status === 401, `HTTP ${semToken.status}`);

const outraOrigem = await get('/api/agents', { ...F, Origin: 'https://evil.example.com' });
check('API com Origin de outro domínio é recusada', outraOrigem.status === 403, `HTTP ${outraOrigem.status}`);

// Multiusuário: esta é a Fábrica de quem chama, com a identidade dessa pessoa.
let me = (await get('/api/me', F)).body ?? {};
if (me.identity?.kind === 'user' && !me.mcps?.some((m) => m.name === 'gmail')) {
  await new Promise((r) => setTimeout(r, 8000)); // a redescoberta dos MCPs roda quando o token chega
  me = (await get('/api/me', F)).body ?? {};
}
const whoami = me.owner ?? '';
check('Fábrica é da pessoa que chama', Boolean(whoami) && me.identity?.kind === 'user', `dono=${whoami}, identidade=${me.identity?.kind}, token vale ${me.identity?.expiresInMin ?? '?'} min${me.identity?.reason ? ` (${me.identity.reason})` : ''}`);
const lb = me.lakebase ?? {};
check('estado desta Fábrica espelhado no Lakebase', lb.enabled === true && !lb.lastError, `restaurado=${JSON.stringify(lb.restored)}, gravados=${lb.written}, pendentes=${lb.pending}${lb.lastError ? `, erro: ${lb.lastError}` : ''}`);
check(
  'MCPs do gateway em que a pessoa está logada',
  (me.mcps ?? []).length > 0,
  (me.mcps ?? []).map((m) => `${m.name}(${m.tools})`).join(', ') || 'nenhum',
);

const modelos = await get('/api/models', F);
const ms = modelos.body?.models ?? [];
check(
  'menu de modelos vem do Unity Gateway',
  modelos.status === 200 && ms.some((m) => m.group === 'Claude'),
  `HTTP ${modelos.status}, ${ms.filter((m) => m.group === 'Claude').length} Claude + ${ms.filter((m) => m.group === 'Outros').length} outros; ex.: ${ms.slice(0, 3).map((m) => m.label).join(', ')}`,
);

const tokenDeFora = await get('/api/gateway/token', F);
check('token do gateway não sai pelo proxy', tokenDeFora.status === 403, `HTTP ${tokenDeFora.status}`);

let diag = await get('/apps-diag');
for (let i = 0; i < 24 && (diag.body?.pending || !diag.body?.agentCliProbe); i++) {
  await new Promise((r) => setTimeout(r, 5000)); // o diagnóstico da subida leva ~1 min (Claude, MCP, CLI)
  diag = await get('/apps-diag');
}
const d = diag.body;
check(
  'diagnóstico do container',
  diag.status === 200 && Boolean(d?.node),
  `node ${d?.node}, ${d?.cpus} vCPU, ${d?.memGB} GB, claude=${d?.versions?.claude ?? 'ausente'}, terminal=${d?.terminal?.backend ?? '?'}`,
);
if (d?.terminal?.pty) check('PTY do npm abre no container', d.terminal.pty.ok === true, d.terminal.pty.ok ? d.terminal.pty.out : String(d.terminal.pty.error ?? d.terminal.pty.out));
if (Array.isArray(d?.gateway)) {
  for (const g of d.gateway) check(`gateway ${g.model} (SP)`, g.status === 200, `HTTP ${g.status} em ${g.ms} ms, resposta=${JSON.stringify(g.reply)}`);
}
if (d?.claudeProbe) {
  const c = d.claudeProbe;
  check('claude -p pelo Unity Gateway dentro do container', c.ok === true, c.ok ? `${c.model}: ${JSON.stringify(c.result)} em ${c.ms} ms` : String(c.error).slice(0, 300));
}

if (d?.claudeAppProbe) {
  const c = d.claudeAppProbe;
  check('claude -p pelo caminho do app (settings.json + apiKeyHelper)', c.ok === true, c.ok ? `${c.model}: ${JSON.stringify(c.result)} em ${c.ms} ms` : String(c.error).slice(0, 300));
}

if (d?.mcpProbe) {
  const c = d.mcpProbe;
  check('MCP de SQL pelo Claude do container (current_user = SP)', c.ok === true, c.ok ? `${c.status} · resposta ${c.result} em ${c.ms} ms` : `${c.status} · ${String(c.result ?? c.error).slice(0, 300)}`);
}

if (d?.cliProbe) {
  const c = d.cliProbe;
  check('databricks CLI dos agentes (metadata service, sem segredo)', c.ok === true, c.ok ? `current-user = ${c.user} em ${c.ms} ms` : String(c.error ?? c.user));
}
if (d?.agentCliProbe) {
  const c = d.agentCliProbe;
  check('agente usa o databricks CLI pelo Bash (current-user = SP)', c.ok === true, c.ok ? `${c.result} em ${c.ms} ms` : String(c.result ?? c.error).slice(0, 300));
}
if (d?.lakebaseProbe) {
  const c = d.lakebaseProbe;
  check('Lakebase: o service principal conecta no Postgres', c.ok === true, c.ok ? `${c.user} · Postgres ${c.version} · ${c.tables} tabelas em fabrica · ${c.ms} ms` : String(c.error));
}
if (d?.volumeProbe) {
  const c = d.volumeProbe;
  check('Volume: grava e lê arquivos', c.ok === true, c.ok ? `${c.volume} em ${c.ms} ms` : String(c.error));
}
if (d?.plugins) {
  const pl = d.plugins;
  const ok = /Successfully installed plugin: databricks@fabrica-plugins/.test(pl.install ?? '') && /Scope: user/.test(pl.list ?? '');
  check('plugin oficial da Databricks instalado no Claude do container', ok, ok ? String(pl.install).replace(/^.*?✔\s*/, '') : JSON.stringify(pl).slice(0, 300));
}

// ---------------- planejador de Times ----------------

if (PLAN) {
  const t0 = Date.now();
  const r = await post('/api/teams/plan', { goal: 'Escrever um README curto explicando um script de backup', cwd: '/tmp', maxRoles: 2 }, F).catch((e) => ({ status: 0, body: String(e.message) }));
  const s = Math.round((Date.now() - t0) / 1000);
  const roles = r.body?.plan?.roles?.map((x) => x.title ?? x.id).join(', ');
  check('planejador de Times pelo gateway', r.status === 200 && Boolean(roles), r.status === 200 ? `${s}s, papéis: ${roles}` : `HTTP ${r.status} aos ${s}s: ${JSON.stringify(r.body).slice(0, 200)}`);
}

// ---------------- criar agente ----------------

if (CREATE_AGENT) {
  // Agente de verdade: Claude Code interativo num terminal do container, pelo Unity Gateway.
  const screen = async (key) => (await get(`/api/agents/${key}/screen`, F)).body?.text ?? '';
  const waitScreen = async (key, re, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const t = await screen(key);
      if (re.test(t)) return { ok: true, s: Math.round((Date.now() - t0) / 1000), t };
      await new Promise((r) => setTimeout(r, 2000));
    }
    return { ok: false, s: Math.round(ms / 1000), t: await screen(key) };
  };
  const tela = (t) => t.split('\n').filter((l) => l.trim()).slice(-12).map((l) => `      │ ${l}`).join('\n');

  const r = await post('/api/agents', { name: 'smoke-test', cwd: '/tmp', model: 'haiku', prompt: 'Quanto é 21+21? Responda só o número.' }, F);
  check('criar agente', r.status === 201, r.status === 201 ? `id=${r.body?.id}` : `HTTP ${r.status}: ${JSON.stringify(r.body).slice(0, 200)}`);
  if (r.status === 201) {
    const key = encodeURIComponent(r.body.id);
    const a1 = await waitScreen(key, /\b42\b/, 120_000);
    check('agente responde pelo gateway (21+21)', a1.ok, a1.ok ? `"42" na tela em ${a1.s}s; tela:\n${tela(a1.t)}` : `sem "42" em ${a1.s}s; tela:\n${tela(a1.t)}`);

    const ag = (await get('/api/agents', F)).body?.find?.((x) => x.key === r.body.id || x.id === r.body.id);
    check('agente aparece no painel', Boolean(ag), ag ? `status=${ag.status}, modelo=${ag.model ?? '-'}` : 'não listado');

    // Terminal no navegador: tamanho + tela.
    const term = await new Promise((done) => {
      const out = { size: null, bytes: 0 };
      const ws = new WebSocket(`wss://${host}/ws/term/${key}?t=${encodeURIComponent(fab ?? '')}`, { headers: { ...auth, Origin: `https://${host}` } });
      ws.on('open', () => ws.send(JSON.stringify({ t: 'r', c: 120, r: 36 })));
      ws.on('message', (m, bin) => {
        if (bin) out.bytes += m.length;
        else if (JSON.parse(m.toString()).t === 'size') out.size = JSON.parse(m.toString());
      });
      ws.on('unexpected-response', (_q, res) => done({ ...out, err: `HTTP ${res.statusCode}` }));
      ws.on('error', (e) => done({ ...out, err: e.message }));
      setTimeout(() => {
        ws.close();
        done(out);
      }, 4000);
    });
    check('terminal do agente no navegador', Boolean(term.size) && term.bytes > 0, term.err ? term.err : `tamanho ${term.size?.c}x${term.size?.r}, ${term.bytes} bytes de tela`);

    const p3 = await post(`/api/agents/${key}/prompt`, { text: 'Rode exatamente: databricks current-user me -o json — e responda só com o valor do campo userName.' }, F);
    const esc = whoami.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const a3 = p3.status === 200 && whoami ? await waitScreen(key, new RegExp(`●[^\\n]*${esc}`), 120_000) : { ok: false, s: 0, t: JSON.stringify(p3.body) };
    check('agente usa o databricks CLI com a identidade do dono', a3.ok, a3.ok ? `userName = ${whoami} em ${a3.s}s` : `sem "${whoami}" na resposta; tela:\n${tela(a3.t)}`);

    const p2 = await post(`/api/agents/${key}/prompt`, { text: 'E 10+5? Responda só o número.' }, F);
    const a2 = p2.status === 200 ? await waitScreen(key, /\b15\b/, 90_000) : { ok: false, s: 0, t: JSON.stringify(p2.body) };
    check('segundo pedido pelo painel (10+5)', a2.ok, a2.ok ? `"15" na tela em ${a2.s}s; tela:\n${tela(a2.t)}` : `HTTP ${p2.status}; tela:\n${tela(a2.t)}`);

    const k = await post(`/api/agents/${key}/kill`, {}, F);
    const f = await post(`/api/agents/${key}/forget`, {}, F);
    check('encerrar e esquecer o agente', k.status === 200 && f.status === 200, `kill ${k.status}, forget ${f.status}`);
  }
}

// ---------------- WebSocket ----------------

await new Promise((done) => {
  const t0 = Date.now();
  let snap = false;
  let pings = 0;
  const ws = new WebSocket(`wss://${host}/ws/events?t=${encodeURIComponent(fab ?? '')}`, {
    headers: { ...auth, Origin: `https://${host}` },
  });
  let finished = false;
  const finish = (why) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    const s = Math.round((Date.now() - t0) / 1000);
    check(`WebSocket${NO_PING ? ' ocioso, sem ping,' : ''} ficou aberto ${WS_HOLD}s (passa do limite HTTP de 120s)`, why === 'hold', `${why} aos ${s}s, ${pings} pongs`);
    try {
      ws.close();
    } catch {}
    done();
  };
  const timer = setTimeout(() => finish('hold'), WS_HOLD * 1000);
  ws.on('open', () => console.log(`   … WebSocket aberto em ${Date.now() - t0} ms, segurando ${WS_HOLD}s`));
  ws.on('message', (m) => {
    if (snap) return;
    const msg = JSON.parse(m.toString());
    if (msg.type === 'snapshot') {
      snap = true;
      check('WebSocket /ws/events entrega o snapshot', true, `${msg.agents.length} agentes, ${msg.teams.length} times`);
    }
  });
  ws.on('pong', () => pings++);
  const pinger = setInterval(() => !NO_PING && ws.readyState === ws.OPEN && ws.ping(), 30_000);
  ws.on('close', (code) => {
    clearInterval(pinger);
    if (!snap) check('WebSocket /ws/events entrega o snapshot', false, `fechou com ${code}`);
    finish(`fechou (${code})`);
  });
  ws.on('unexpected-response', (_req, res) => {
    clearInterval(pinger);
    check('WebSocket /ws/events entrega o snapshot', false, `HTTP ${res.statusCode} no upgrade`);
    finish(`upgrade recusado (${res.statusCode})`);
  });
  ws.on('error', (e) => console.log('   … erro no WebSocket:', e.message));
});

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} ok`);
process.exit(failed ? 1 : 0);
