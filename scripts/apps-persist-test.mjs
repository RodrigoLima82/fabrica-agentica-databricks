// Teste de persistência da Fábrica no Databricks Apps: o que você faz sobrevive a um container novo?
//   antes:  muda o teto diário do Residente (kv → Lakebase) e cria um agente que grava marcador.txt
//           na sua pasta (arquivo → snapshot no Volume); encerra o agente sem esquecê-lo
//   (reinicie o app: databricks apps stop/start — o container novo vem com o disco zerado)
//   depois: o teto, o agente (Lakebase), a conversa dele e o marcador.txt (Volume) voltaram?
// Uso: DATABRICKS_TOKEN=... node scripts/apps-persist-test.mjs <url> antes|depois
import { writeFileSync, readFileSync, existsSync } from 'node:fs';

const [BASE_RAW, PHASE] = process.argv.slice(2);
const BASE = (BASE_RAW ?? '').replace(/\/+$/, '');
const TOKEN = process.env.DATABRICKS_TOKEN;
if (!BASE || !TOKEN || !['antes', 'depois'].includes(PHASE)) {
  console.error('uso: DATABRICKS_TOKEN=... node scripts/apps-persist-test.mjs <url> antes|depois');
  process.exit(2);
}
const STATE = '/tmp/fabrica-persist-test.json';
const host = new URL(BASE).host;
const auth = { Authorization: `Bearer ${TOKEN}` };
const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: { ...auth, 'X-Fabrica-Token': fab, 'Sec-Fetch-Site': 'same-origin', Origin: `https://${host}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await r.text();
  try {
    return { status: r.status, body: JSON.parse(text) };
  } catch {
    return { status: r.status, body: text };
  }
}

const screen = async (key) => (await call('GET', `/api/agents/${key}/screen`)).body?.text ?? '';
async function waitScreen(key, re, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const t = await screen(key);
    if (re.test(t)) return { ok: true, s: Math.round((Date.now() - t0) / 1000), t };
    await sleep(2000);
  }
  return { ok: false, s: Math.round(ms / 1000), t: await screen(key) };
}
const tela = (t) => t.split('\n').filter((l) => l.trim()).slice(-10).map((l) => `      │ ${l}`).join('\n');

let fab = '';
const boot = await fetch(BASE + '/api/bootstrap', { headers: { ...auth, 'Sec-Fetch-Site': 'same-origin' } });
fab = (await boot.json()).token;

if (PHASE === 'antes') {
  const cap = Math.round((5 + Math.random() * 4) * 100) / 100;
  const marker = `fabrica-persistiu-${Date.now().toString(36)}`;
  const s = await call('POST', '/api/residente/settings', { dailyCapUSD: cap });
  check('teto diário do Residente alterado', s.status === 200 && s.body?.dailyCapUSD === cap, `US$ ${cap}`);

  const a = await call('POST', '/api/agents', {
    name: 'persistencia',
    model: 'haiku',
    permissionMode: 'acceptEdits',
    prompt: `Crie o arquivo marcador.txt nesta pasta com exatamente este conteúdo: ${marker}. Depois responda só: feito`,
  });
  check('agente criado na sua pasta', a.status === 201, a.status === 201 ? `${a.body.id} em ${a.body.cwd}` : JSON.stringify(a.body).slice(0, 200));
  if (a.status !== 201) process.exit(1);
  const key = encodeURIComponent(a.body.id);
  const w = await waitScreen(key, /●\s*feito/i, 150_000);
  check('agente gravou o marcador.txt', w.ok, w.ok ? `em ${w.s}s` : `tela:\n${tela(w.t)}`);
  const k = await call('POST', `/api/agents/${key}/kill`, {});
  check('agente encerrado (sem esquecer)', k.status === 200);
  await sleep(4000); // deixa a fila do Lakebase gravar
  // Arquivos: o roteador salva a pasta no Volume a cada minuto quando ela muda. Espera o snapshot
  // que já inclui o marcador (como no uso normal), sem depender só do snapshot do desligamento.
  const desde = Date.now();
  let snap = null;
  for (let i = 0; i < 30; i++) {
    const d = await fetch(BASE + '/apps-diag', { headers: auth }).then((r) => r.text()).then((t) => JSON.parse(t.replace(/[\u0000-\u001f]/g, ' '))).catch(() => null);
    snap = d?.fabricas?.pessoas?.[0]?.snapshot;
    if (snap?.at && Date.parse(snap.at) > desde - 5000) break;
    await sleep(5000);
  }
  check('snapshot da pasta no Volume depois do marcador', Boolean(snap?.at && Date.parse(snap.at) > desde - 5000), snap ? `${((snap.bytes ?? 0) / 1e6).toFixed(1)} MB em ${snap.ms} ms` : 'sem snapshot');
  const me = (await call('GET', '/api/me')).body;
  check('fila do Lakebase gravada', me?.lakebase?.pending === 0 && !me?.lakebase?.lastError, `gravados=${me?.lakebase?.written}, pendentes=${me?.lakebase?.pending}`);
  writeFileSync(STATE, JSON.stringify({ cap, marker, agentId: a.body.id, at: Date.now() }));
  console.log(`\nAgora reinicie o app (stop/start) e rode a fase "depois". Estado em ${STATE}.`);
} else {
  if (!existsSync(STATE)) {
    console.error(`rode a fase "antes" primeiro (${STATE} não existe)`);
    process.exit(2);
  }
  const st = JSON.parse(readFileSync(STATE, 'utf8'));
  const me = (await call('GET', '/api/me')).body;
  check('Fábrica nova restaurou do Lakebase', Boolean(me?.lakebase?.restored?.kv), `restaurado=${JSON.stringify(me?.lakebase?.restored)}`);
  const r = (await call('GET', '/api/residente/state')).body;
  check('teto diário do Residente voltou', r?.spend?.cap === st.cap, `esperado US$ ${st.cap}, veio US$ ${r?.spend?.cap}`);
  const agents = (await call('GET', '/api/agents')).body;
  const ag = Array.isArray(agents) ? agents.find((x) => x.key === st.agentId) : undefined;
  check('agente "persistencia" voltou para o painel', Boolean(ag), ag ? `encerrado=${ag.tmux?.dead}` : 'não listado');
  if (ag) {
    const feed = (await call('GET', `/api/agents/${encodeURIComponent(st.agentId)}/feed`)).body;
    check('a conversa do agente voltou', Array.isArray(feed) && feed.length > 0, `${Array.isArray(feed) ? feed.length : 0} eventos`);
  }
  const a = await call('POST', '/api/agents', { name: 'leitor', model: 'haiku', prompt: 'Leia o arquivo marcador.txt nesta pasta e responda só com o conteúdo dele.' });
  if (a.status === 201) {
    const key = encodeURIComponent(a.body.id);
    const w = await waitScreen(key, new RegExp(`●[^\\n]*${st.marker}`), 150_000);
    check('marcador.txt voltou do Volume', w.ok, w.ok ? `"${st.marker}" lido por um agente novo em ${w.s}s` : `tela:\n${tela(w.t)}`);
    await call('POST', `/api/agents/${key}/kill`, {});
    await call('POST', `/api/agents/${key}/forget`, {});
  } else check('marcador.txt voltou do Volume', false, JSON.stringify(a.body).slice(0, 200));
  await call('POST', `/api/agents/${encodeURIComponent(st.agentId)}/forget`, {});
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} ok`);
process.exit(failed ? 1 : 0);
