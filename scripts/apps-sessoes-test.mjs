// Teste de ponta a ponta da retomada de sessões no app publicado (Databricks Apps):
// cria um agente que guarda uma palavra-chave, encerra, retoma pelo painel (mesmo agente) e pela
// lista com outro nome (agente novo); confere que a conversa voltou nos dois casos e limpa no fim.
// Uso: DATABRICKS_TOKEN=... node scripts/apps-sessoes-test.mjs <url-do-app>
const BASE = process.argv[2].replace(/\/+$/, '');
const TOKEN = process.env.DATABRICKS_TOKEN;
const host = new URL(BASE).host;
const auth = { Authorization: `Bearer ${TOKEN}` };
const results = [];
const check = (n, ok, d = '') => { results.push(ok); console.log(`${ok ? '✅' : '❌'} ${n}${d ? ` — ${d}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fab = (await (await fetch(BASE + '/api/bootstrap', { headers: { ...auth, 'Sec-Fetch-Site': 'same-origin' } })).json()).token;
async function call(method, path, body) {
  const r = await fetch(BASE + path, { method, headers: { ...auth, 'X-Fabrica-Token': fab, 'Sec-Fetch-Site': 'same-origin', Origin: `https://${host}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(90_000) });
  const t = await r.text(); try { return { status: r.status, body: JSON.parse(t) }; } catch { return { status: r.status, body: t }; }
}
const screen = async (k) => (await call('GET', `/api/agents/${k}/screen`)).body?.text ?? '';
async function waitScreen(k, re, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const t = await screen(k); if (re.test(t)) return { ok: true, s: Math.round((Date.now() - t0) / 1000) }; await sleep(2000); } return { ok: false, t: (await screen(k)).split('\n').filter((l) => l.trim()).slice(-8).join('\n') }; }
const agentState = async (k) => ((await call('GET', '/api/agents')).body ?? []).find((a) => a.key === k);

const word = `JACARANDA-${Math.floor(Math.random() * 900 + 100)}`;
let t0 = Date.now();
const l0 = await call('GET', '/api/sessions?limit=1000');
check('lista de sessões responde', l0.status === 200 && Array.isArray(l0.body), `${l0.body?.length} conversas em ${Date.now() - t0} ms`);

const a = await call('POST', '/api/agents', { name: 'retomar-teste', model: 'haiku', prompt: `Guarde esta palavra-chave para depois: ${word}. Responda só: ok` });
check('agente criado', a.status === 201, a.body?.id);
if (a.status !== 201) process.exit(1);
const key = a.body.id, sid = a.body.sessionId;
let w = await waitScreen(key, /●\s*ok/i, 150_000);
check('agente respondeu', w.ok, w.ok ? `${w.s}s` : w.t);
check('encerrar', (await call('POST', `/api/agents/${key}/kill`, {})).status === 200);
await sleep(3000);

let s = null;
for (let i = 0; i < 10 && !s?.agentKey; i++) { s = ((await call('GET', '/api/sessions?q=' + word)).body ?? []).find((x) => x.id === sid); if (!s?.agentKey) await sleep(1500); }
check('conversa aparece na lista apontando o agente', s?.agentKey === key && !s?.liveAgentKey, s ? `${s.project} · ${s.customTitle ?? s.aiTitle ?? s.firstPrompt}` : 'não achou');

const r1 = await call('POST', `/api/agents/${key}/resume`, { prompt: 'Qual era a palavra-chave que te pedi para guardar? Responda só com ela.' });
check('retomar pelo painel (mesmo agente)', r1.status === 200 && r1.body?.agent?.id === key && r1.body?.reused === true, `HTTP ${r1.status} ${r1.status !== 200 ? JSON.stringify(r1.body) : ''}`);
w = await waitScreen(key, new RegExp(`●\\s*${word}`), 150_000);
check('lembrou da palavra depois de retomar', w.ok, w.ok ? `${word} em ${w.s}s` : w.t);
const dup = await call('POST', `/api/sessions/${sid}/resume`, {});
check('conversa aberta não abre de novo (409)', dup.status === 409 && dup.body?.agentKey === key, `HTTP ${dup.status}`);

await call('POST', `/api/agents/${key}/kill`, {});
await sleep(3000);
const r2 = await call('POST', `/api/sessions/${sid}/resume`, { name: 'retomar-outro', prompt: 'Repita a palavra-chave, só ela.' });
const key2 = r2.body?.agent?.id;
check('retomar pela lista com outro nome (agente novo)', r2.status === 201 && r2.body?.reused === false && key2 && key2 !== key, `HTTP ${r2.status} ${key2 ?? JSON.stringify(r2.body)}`);
if (key2) {
  w = await waitScreen(key2, new RegExp(`●\\s*${word}`), 150_000);
  check('o agente novo também tem a conversa', w.ok, w.ok ? `${w.s}s` : w.t);
}
for (const k of [key, key2].filter(Boolean)) { await call('POST', `/api/agents/${k}/kill`, {}); await call('POST', `/api/agents/${k}/forget`, {}); }
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} ok`);
process.exit(failed ? 1 : 0);
