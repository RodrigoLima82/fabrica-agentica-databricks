// Custos de persistência e recursos do container (só leitura): /apps-diag (container, Fábricas por pessoa,
// snapshot no Volume, sondas) e /api/me (espelho do Lakebase). Rode no início e no fim das medições.
// Uso: node tests/performance/06-persistencia.mjs [rotulo]
import { diagnostico, lakebase, save, stamp } from './lib.mjs';

const rotulo = process.argv[2] ?? 'instantanea';
const diag = await diagnostico();
const lb = await lakebase();
const d = diag.data ?? {};
const pessoas = (d.fabricas?.pessoas ?? []).map((p, i) => ({
  usuario: `pessoa ${i + 1}`,
  iniciou: p.startedAt,
  restauracao: p.restore ? { bytes: p.restore.bytes, erro: p.restore.error } : null,
  snapshot: p.snapshot ?? null,
}));
const resumo = {
  rotulo,
  quando: stamp(),
  roteador: { status: diag.status, ms: Math.round(diag.ms) },
  container: { node: d.node, cpus: d.cpus, memGB: d.memGB, plataforma: d.platform, claude: d.versions?.claude, terminal: d.terminal?.backend, ptyOk: d.terminal?.pty?.ok, geradoEm: d.at },
  sondas: Object.fromEntries(['claudeProbe', 'claudeAppProbe', 'mcpProbe', 'agentCliProbe', 'volumeProbe', 'lakebaseProbe'].map((k) => [k, d[k] ? { ok: d[k].ok, ms: d[k].ms } : null])),
  gateway: (d.gateway ?? []).map((g) => ({ modelo: g.model, status: g.status, ms: g.ms })),
  fabricasPessoas: pessoas,
  lakebase: lb,
};
const file = save(`06-persistencia-${rotulo}`, resumo);
console.log(JSON.stringify({ container: resumo.container, roteador: resumo.roteador, lakebase: lb, sondas: resumo.sondas, gateway: resumo.gateway }, null, 1));
console.log(`Fábricas por pessoa: ${pessoas.length}`);
for (const p of pessoas) console.log(`  ${p.usuario}: snapshot ${JSON.stringify(p.snapshot)}, restauração ${JSON.stringify(p.restauracao)}`);
console.log(`resultados em ${file}`);
