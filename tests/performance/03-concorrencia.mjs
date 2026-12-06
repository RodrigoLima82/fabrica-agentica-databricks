// Concorrência: N agentes criados ao mesmo tempo (N=3 e N=6, nunca mais que 6 ativos).
// Um deles é o "monitor": roda o comando de medição do container (memória, CPU, processos) durante a rodada
// e de novo depois, com todos os agentes ociosos. Os demais respondem "2+2" e são cronometrados desde o
// início da rodada (antes do primeiro POST). Também há uma rodada base com só o monitor (1 agente).
// Uso: node tests/performance/03-concorrencia.mjs
import { criarAgente, esperarTela, esperarFeed, enviarPrompt, encerrar, limparTudo, req, sleep, resposta, MONITOR_PROMPT, MONITOR_OK, parseMonitor, save, stats, ms, stamp, PREFIX, MODEL } from './lib.mjs';

const TODOS = [
  { tag: 'base', n: 1, rodadas: 1 },
  { tag: 'simult3', n: 3, rodadas: 3 },
  { tag: 'simult6', n: 6, rodadas: 2 },
];
// `node 03-concorrencia.mjs simult6` roda só um cenário (ex.: repetir uma rodada suspeita).
const ROTEIRO = process.argv[2] ? TODOS.filter((c) => c.tag === process.argv[2]) : TODOS;
if (!ROTEIRO.length) throw new Error(`cenário desconhecido: ${process.argv[2]}`);
const SOMA = 'Quanto é 2+2? Responda só o número.';

async function rodada({ tag, n, rodada: k }) {
  const base = `${PREFIX}${tag}-r${k}-${Date.now().toString(36)}`;
  const keys = [];
  const r = { tag, n, rodada: k, criarMs: [], respostas: [], monitorDurante: null, monitorDepois: null, erros: [], limpeza: [] };
  try {
    const t0 = performance.now();
    const tentativas = await Promise.allSettled([
      criarAgente({ name: `${base}-mon`, prompt: MONITOR_PROMPT }),
      ...Array.from({ length: n - 1 }, (_, i) => criarAgente({ name: `${base}-s${i + 1}`, prompt: SOMA })),
    ]);
    for (const t of tentativas) if (t.status === 'fulfilled') keys.push(t.value.key);
    const falhas = tentativas.filter((t) => t.status === 'rejected');
    if (falhas.length) throw new Error(`criar ${falhas.length} de ${n}: ${falhas.map((f) => f.reason?.message).join('; ')}`);
    const criados = tentativas.map((t) => t.value);
    r.criarMs = criados.map((c) => c.createMs);
    const [monKey, ...somaKeys] = criados.map((c) => c.key);

    const respostas = Promise.all(
      somaKeys.map((key, i) =>
        esperarTela(key, resposta('4'), { t0, timeoutMs: 180_000 }).then((x) => ({
          agente: i + 1,
          ok: x.ok,
          respostaMs: x.ms,
          aprovacoes: x.aprovacoes,
          avisos: x.avisos,
          telaFinal: x.tela.split('\n').filter((l) => l.trim()).slice(-6).join('\n'),
        })),
      ),
    );
    const monitor = esperarFeed(monKey, MONITOR_OK, { t0, timeoutMs: 240_000 });
    // Sonda: GET /api/agents a cada ~1 s durante a rodada (mede o efeito dos agentes na API da Fábrica).
    let parar = false;
    const sondaApi = [];
    const sonda = (async () => {
      while (!parar) {
        const t = performance.now();
        const s = await req('GET', '/api/agents').catch(() => ({ ms: performance.now() - t, status: 0 }));
        sondaApi.push({ ms: s.ms, status: s.status });
        await sleep(1000);
      }
    })();
    let rs;
    let m1;
    try {
      [rs, m1] = await Promise.all([respostas, monitor]);
    } finally {
      parar = true;
      await sonda;
    }
    r.sondaApi = { n: sondaApi.length, ...stats(sondaApi.map((x) => x.ms)), erros: sondaApi.filter((x) => x.status !== 200).length };
    r.respostas = rs;
    r.monitorDurante = { ok: m1.ok, msDesdeInicio: m1.ms, aprovacoes: m1.aprovacoes, ...(m1.ok ? parseMonitor(m1.texto) : {}), textoBruto: m1.texto };

    // Depois: o monitor de novo, com todos os agentes vivos e ociosos.
    if (m1.ok) {
      const t2 = performance.now();
      await enviarPrompt(monKey, MONITOR_PROMPT);
      const m2 = await esperarFeed(monKey, MONITOR_OK, { t0: t2, timeoutMs: 240_000, diferenteDe: m1.texto });
      r.monitorDepois = { ok: m2.ok, msDesdeEnvio: m2.ms, ...(m2.ok ? parseMonitor(m2.texto) : {}), textoBruto: m2.texto };
    }
    const ok = rs.filter((x) => x.ok).length;
    console.log(
      `${tag} r${k} (${n} ao mesmo tempo): criar p50 ${ms(stats(r.criarMs).p50)} ms | "2+2" ${ok}/${rs.length} ok, p50 ${ms(stats(rs.map((x) => x.respostaMs)).p50)} ms, max ${ms(stats(rs.map((x) => x.respostaMs)).max)} ms | monitor durante (12 s): CPU pico ${r.monitorDurante.picoCpuPct ?? '-'} %, mem usada pico ${r.monitorDurante.picoMemUsadaMB ?? '-'} MB, carga1 pico ${r.monitorDurante.picoLoad1 ?? '-'}, claude ${r.monitorDurante.claudeCount ?? '-'} | depois (12 s): CPU média ${r.monitorDepois?.mediaCpuPct ?? '-'} %, mem usada ${r.monitorDepois?.memUsedMB ?? '-'} MB`,
    );
  } catch (e) {
    r.erros.push(e.message);
    console.log(`${tag} r${k}: ERRO ${e.message}`);
  } finally {
    for (const key of keys) r.limpeza.push(await encerrar(key));
  }
  return r;
}

const rodadas = [];
try {
  for (const cen of ROTEIRO) {
    for (let k = 1; k <= cen.rodadas; k++) rodadas.push(await rodada({ ...cen, rodada: k }));
  }
} finally {
  const sobra = await limparTudo();
  if (sobra.length) console.log(`limpeza final: ${JSON.stringify(sobra)}`);
}

const todas = rodadas.flatMap((r) => r.respostas ?? []);
const resumo = {
  agentesNaRodada: Object.fromEntries(ROTEIRO.map((c) => [c.tag, c.n])),
  respostaSoma3: stats(rodadas.filter((r) => r.tag === 'simult3').flatMap((r) => (r.respostas ?? []).filter((x) => x.ok).map((x) => x.respostaMs))),
  respostaSoma6: stats(rodadas.filter((r) => r.tag === 'simult6').flatMap((r) => (r.respostas ?? []).filter((x) => x.ok).map((x) => x.respostaMs))),
  criarSimult6: stats(rodadas.filter((r) => r.tag === 'simult6').flatMap((r) => r.criarMs ?? [])),
  criarSimult3: stats(rodadas.filter((r) => r.tag === 'simult3').flatMap((r) => r.criarMs ?? [])),
  sondaApiBase: stats(rodadas.filter((r) => r.tag === 'base').flatMap((r) => (r.sondaApi ? [r.sondaApi.p50] : []))),
  sondaApiSimult3: stats(rodadas.filter((r) => r.tag === 'simult3').flatMap((r) => (r.sondaApi ? [r.sondaApi.p50] : []))),
  sondaApiSimult6: stats(rodadas.filter((r) => r.tag === 'simult6').flatMap((r) => (r.sondaApi ? [r.sondaApi.p50] : []))),
  respostasTotaisOk: todas.filter((x) => x.ok).length,
  respostasTotais: todas.length,
};
const file = save('03-concorrencia', { modelo: MODEL, quando: stamp(), rodadas, resumo });
console.log('\nresumo:');
console.log(JSON.stringify(resumo, null, 1));
console.log(`resultados em ${file}`);
