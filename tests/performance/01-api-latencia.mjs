// Latência da API e do WebSocket de eventos: 50 requisições sequenciais por endpoint, 50 conexões em /ws/events.
// Uso: node tests/performance/01-api-latencia.mjs [N]
import { req, getConexaoNova, stats, save, ms, sleep, medirWsEventos, lakebase, stamp, APP } from './lib.mjs';

const N = Number(process.argv[2] ?? 50);
const ENDPOINTS = [
  { nome: '/', path: '/', fabricaAuth: false, headers: { Accept: 'text/html' } },
  { nome: '/api/agents', path: '/api/agents' },
  { nome: '/api/models', path: '/api/models' },
  { nome: '/api/me', path: '/api/me' },
  { nome: '/api/timeline', path: '/api/timeline' },
];

const resultados = { app: APP, quando: stamp(), n: N, endpoints: [], websocket: null, lakebaseAntes: await lakebase() };
console.log(`Latência com ${N} requisições sequenciais por endpoint (ms, do início ao corpo inteiro)\n`);

for (const e of ENDPOINTS) {
  const tempos = [];
  const bytes = [];
  const status = {};
  let encoding = null;
  const brutos = []; // [segundos desde o início do endpoint, ms] para ver se as lentidões vêm em rajada
  const ini = performance.now();
  for (let i = 0; i < N; i++) {
    const r = await req('GET', e.path, { fabricaAuth: e.fabricaAuth ?? true, headers: e.headers ?? {} });
    tempos.push(r.ms);
    bytes.push(r.bytes);
    brutos.push([Math.round((performance.now() - ini) / 100) / 10, Math.round(r.ms)]);
    status[r.status] = (status[r.status] ?? 0) + 1;
    encoding ??= r.encoding ?? 'nenhuma';
  }
  const s = stats(tempos);
  const b = stats(bytes);
  const linha = { endpoint: e.nome, status, encoding, latencia: s, bytes: { p50: b.p50, max: b.max }, brutos };
  resultados.endpoints.push(linha);
  console.log(`${e.nome.padEnd(16)} p50 ${ms(s.p50).padStart(5)}  p95 ${ms(s.p95).padStart(5)}  max ${ms(s.max).padStart(5)}  média ${ms(s.mean).padStart(5)}  corpo p50 ${b.p50} B  status ${JSON.stringify(status)}  codificação ${encoding}`);
}

// Referência de conexão nova (TCP+TLS a cada requisição), para comparar com o WebSocket abrindo conexão nova.
const frio = [];
for (let i = 0; i < N; i++) frio.push((await getConexaoNova('/api/agents')).ms);
resultados.conexaoNova = { endpoint: '/api/agents', latencia: stats(frio), brutos: frio.map((x) => Math.round(x)) };
console.log(`/api/agents (conexão nova) p50 ${ms(stats(frio).p50)}  p95 ${ms(stats(frio).p95)}  max ${ms(stats(frio).max)}`);

const abre = [];
const snap = [];
const bytesSnap = [];
const agentesSnap = [];
const erros = [];
const brutosWs = [];
for (let i = 0; i < N; i++) {
  const w = await medirWsEventos();
  if (w.error) erros.push(w.error);
  else {
    abre.push(w.openMs);
    snap.push(w.snapshotMs);
    bytesSnap.push(w.snapshotBytes);
    agentesSnap.push(w.agentes);
    brutosWs.push([Math.round(w.openMs), Math.round(w.snapshotMs)]);
  }
  await sleep(120);
}
const sa = stats(abre);
const ss = stats(snap);
resultados.websocket = { conexoes: N, erros, abrir: sa, snapshot: ss, bytesSnapshot: stats(bytesSnap), agentesNoSnapshot: agentesSnap.at(-1) ?? null, brutos: brutosWs };
console.log(`/ws/events       conectar p50 ${ms(sa.p50)} p95 ${ms(sa.p95)} max ${ms(sa.max)} | 1º snapshot p50 ${ms(ss.p50)} p95 ${ms(ss.p95)} max ${ms(ss.max)} | snapshot p50 ${stats(bytesSnap).p50} B | erros ${erros.length}`);

resultados.lakebaseDepois = await lakebase();
const file = save('01-api-latencia', resultados);
console.log(`\nresultados em ${file}`);
