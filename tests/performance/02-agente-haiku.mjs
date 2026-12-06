// Agente haiku (system.ai.claude-haiku-5-5), 3 execuções:
//  - criar → "2+2" na tela (cronometrado desde antes do POST de criação; tela consultada a cada ~1 s);
//  - segundo pedido pelo painel ("3+6") desde antes do POST.
//  - drenagem do espelho no Lakebase depois da criação (pendentes voltando a zero).
// Uso: node tests/performance/02-agente-haiku.mjs [execuções=3]
import { criarAgente, esperarTela, enviarPrompt, encerrar, resposta, lakebase, tela, sleep, save, stats, ms, stamp, PREFIX, MODEL } from './lib.mjs';

const RUNS = Number(process.argv[2] ?? 3);
const SEGUNDO = 'E 3+6? Responda só o número.';

/** Espera o espelho do Lakebase esvaziar depois de uma operação (pendentes = 0 e gravados subiu). */
async function drenagem(gravadosAntes) {
  const t = performance.now();
  let pico = 0;
  while (performance.now() - t < 10_000) {
    const lb = await lakebase();
    pico = Math.max(pico, lb.pending ?? 0);
    if ((lb.pending ?? 0) === 0 && (lb.written ?? 0) > gravadosAntes) return { pico, esvaziouMs: performance.now() - t, gravados: lb.written - gravadosAntes };
    await sleep(250);
  }
  return { pico, esvaziouMs: null, gravados: null };
}

const runs = [];
for (let i = 1; i <= RUNS; i++) {
  const name = `${PREFIX}haiku-${i}-${Date.now().toString(36)}`;
  const run = { i, modelo: MODEL };
  let key = null;
  try {
    const lb0 = await lakebase();
    const t0 = performance.now();
    const c = await criarAgente({ name, prompt: 'Quanto é 2+2? Responda só o número.' });
    key = c.key;
    run.criarMs = c.createMs;
    run.lakebaseDrenagem = await drenagem(lb0.written ?? 0);

    const r1 = await esperarTela(key, resposta('4'), { t0, timeoutMs: 150_000 });
    run.respostaMs = r1.ms;
    run.resposta_ok = r1.ok;
    run.polls1 = r1.polls;
    run.aprovacoes1 = r1.aprovacoes;

    const t1 = performance.now();
    run.postSegundoMs = await enviarPrompt(key, SEGUNDO);
    const r2 = await esperarTela(key, resposta('9'), { t0: t1, timeoutMs: 120_000 });
    run.segundaRespostaMs = r2.ms;
    run.segunda_ok = r2.ok;
    run.polls2 = r2.polls;
    run.telaFinal = (await tela(key)).split('\n').filter((l) => l.trim()).slice(-8).join('\n');
    console.log(`execução ${i}: criar ${ms(run.criarMs)} ms | "2+2" na tela ${sec(run.respostaMs)} s (ok=${r1.ok}) | "3+6" ${sec(run.segundaRespostaMs)} s (ok=${r2.ok}) | Lakebase esvaziou em ${ms(run.lakebaseDrenagem.esvaziouMs)} ms`);
  } catch (e) {
    run.erro = e.message;
    console.log(`execução ${i}: ERRO ${e.message}`);
  } finally {
    if (key) run.limpeza = await encerrar(key);
  }
  runs.push(run);
}

function sec(x) {
  return x === undefined ? '-' : (x / 1000).toFixed(1);
}

const okRuns = runs.filter((r) => r.resposta_ok);
const resumo = {
  criar: stats(runs.map((r) => r.criarMs)),
  resposta: stats(okRuns.map((r) => r.respostaMs)),
  postSegundo: stats(runs.map((r) => r.postSegundoMs)),
  segundaResposta: stats(runs.filter((r) => r.segunda_ok).map((r) => r.segundaRespostaMs)),
  lakebaseEsvazia: stats(runs.map((r) => r.lakebaseDrenagem?.esvaziouMs)),
};
const file = save('02-agente-haiku', { modelo: MODEL, quando: stamp(), runs, resumo });
console.log('\nresumo (ms):');
for (const [k, v] of Object.entries(resumo)) console.log(`  ${k.padEnd(16)} n=${v.n} p50 ${ms(v.p50)} p95 ${ms(v.p95)} max ${ms(v.max)} média ${ms(v.mean)}`);
console.log(`resultados em ${file}`);
