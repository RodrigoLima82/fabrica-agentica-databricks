// Planejador de Times: POST /api/teams/plan com um objetivo mínimo e maxRoles=2 (3 execuções, em sequência).
// O planejador roda `claude -p` dentro da requisição (modelo padrão do servidor, `sonnet`), sem criar agentes.
// Uso: node tests/performance/04-planejador.mjs [execuções=3]
import { req, save, stats, ms, stamp } from './lib.mjs';

const RUNS = Number(process.argv[2] ?? 3);
const corpo = { goal: 'Escrever um README curto explicando um script de backup', cwd: '/tmp', maxRoles: 2 };
const runs = [];
for (let i = 1; i <= RUNS; i++) {
  const r = await req('POST', '/api/teams/plan', { json: corpo, timeoutMs: 260_000 });
  const papeis = r.data?.plan?.roles?.map((x) => x.title ?? x.id) ?? [];
  const run = {
    i,
    ms: r.ms,
    status: r.status,
    papeis: papeis.length,
    nomes: papeis,
    custoUSD: r.data?.plan?.costUSD ?? null,
    erro: r.status === 200 ? null : String(r.data?.error ?? r.text).slice(0, 200),
  };
  runs.push(run);
  console.log(`execução ${i}: HTTP ${r.status} em ${Math.round(r.ms / 100) / 10} s, papéis ${papeis.length} (${papeis.join(', ') || '-'})${run.custoUSD != null ? `, custo US$ ${run.custoUSD}` : ''}${run.erro ? `, erro: ${run.erro}` : ''}`);
}
const ok = runs.filter((r) => r.status === 200);
const resumo = { tempo: stats(ok.map((r) => r.ms)), todasOk: ok.length === runs.length };
const file = save('04-planejador', { corpo, quando: stamp(), runs, resumo });
console.log(`tempo p50 ${ms(resumo.tempo.p50)} ms, p95 ${ms(resumo.tempo.p95)} ms, max ${ms(resumo.tempo.max)} ms (n=${resumo.tempo.n})`);
console.log(`resultados em ${file}`);
