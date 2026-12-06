// Gera as tabelas do relatório (markdown) a partir dos JSON em resultados/. Não fala com a app.
// Uso: node tests/performance/09-resumo.mjs > /tmp/tabelas.md
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stats as estat } from './lib.mjs';

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'resultados');
const arq = (prefixo) =>
  readdirSync(DIR)
    .filter((f) => f.startsWith(prefixo) && f.endsWith('.json'))
    .sort()
    .map((f) => ({ arquivo: f, d: JSON.parse(readFileSync(join(DIR, f), 'utf8')) }));
const r0 = (x) => (x === undefined || x === null || Number.isNaN(x) ? '-' : Math.round(x).toString());
const s1 = (x) => (x === undefined || x === null ? '-' : (x / 1000).toFixed(1));
const pct = (x) => (x === undefined || x === null ? '-' : `${x}`);

// ---- 1. API e WebSocket (execuções) ----
console.log('### API (50 requisições sequenciais por endpoint, ms)\n');
console.log('| execução | endpoint | p50 | p95 | max | corpo p50 (B) | status |');
console.log('|---|---|---:|---:|---:|---:|---|');
for (const { arquivo, d } of arq('01-api-latencia-')) {
  for (const e of d.endpoints) {
    console.log(`| ${arquivo.slice(16, 35)} | ${e.endpoint} | ${r0(e.latencia.p50)} | ${r0(e.latencia.p95)} | ${r0(e.latencia.max)} | ${r0(e.bytes.p50)} | ${JSON.stringify(e.status)} |`);
  }
  if (d.conexaoNova) console.log(`| ${arquivo.slice(16, 35)} | /api/agents, conexão nova (TLS a cada vez) | ${r0(d.conexaoNova.latencia.p50)} | ${r0(d.conexaoNova.latencia.p95)} | ${r0(d.conexaoNova.latencia.max)} | - | 200 |`);
  if (d.websocket) {
    console.log(`| ${arquivo.slice(16, 35)} | /ws/events conectar | ${r0(d.websocket.abrir.p50)} | ${r0(d.websocket.abrir.p95)} | ${r0(d.websocket.abrir.max)} | - | erros ${d.websocket.erros.length} |`);
    console.log(`| ${arquivo.slice(16, 35)} | /ws/events 1º snapshot | ${r0(d.websocket.snapshot.p50)} | ${r0(d.websocket.snapshot.p95)} | ${r0(d.websocket.snapshot.max)} | ${r0(d.websocket.bytesSnapshot.p50)} | - |`);
  }
}

// ---- 2. Agente haiku ----
console.log('\n### Agente haiku (3 execuções, s)\n');
for (const { d } of arq('02-agente-haiku-')) {
  console.log('| execução | criar (ms) | "2+2" na tela (s) | 2º pedido "3+6" (s) | POST do 2º pedido (ms) | Lakebase esvazia (ms) |');
  console.log('|---:|---:|---:|---:|---:|---:|');
  for (const r of d.runs) console.log(`| ${r.i} | ${r0(r.criarMs)} | ${s1(r.respostaMs)} | ${s1(r.segundaRespostaMs)} | ${r0(r.postSegundoMs)} | ${r0(r.lakebaseDrenagem?.esvaziouMs)} |`);
}

// ---- 3. Concorrência ----
console.log('\n### Concorrência (rodadas)\n');
console.log('| execução | cenário | rodada | agentes | criar p50 (ms) | "2+2" (s, cada agente) | CPU pico (%) durante | CPU média (%) depois | memória usada pico (MB) | memória usada depois (MB) | carga 1 min pico | processos claude | sonda /api/agents p50/p95 (ms) |');
console.log('|---|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|---|');
const linhasConc = [];
for (const { arquivo, d } of arq('03-concorrencia-')) {
  for (const r of d.rodadas) {
    const dur = r.monitorDurante ?? {};
    const dep = r.monitorDepois ?? {};
    const resp = (r.respostas ?? []).map((x) => s1(x.respostaMs)).join(', ');
    const sonda = r.sondaApi ? `${r0(r.sondaApi.p50)}/${r0(r.sondaApi.p95)}` : '-';
    const linha = { arquivo, r, dur, dep, resp, sonda };
    linhasConc.push(linha);
    console.log(
      `| ${arquivo.slice(16, 35)} | ${r.tag} | ${r.rodada} | ${r.n} | ${r0(estat(r.criarMs).p50)} | ${resp || '-'} | ${pct(dur.picoCpuPct)} | ${pct(dep.mediaCpuPct)} | ${r0(dur.picoMemUsadaMB)} | ${r0(dep.memUsedMB)} | ${pct(dur.picoLoad1)} | ${dur.claudeCount ?? '-'} | ${sonda} |`,
    );
  }
}

// Agregados de "2+2" por tamanho de cenário (todas as execuções).
const porN = (n) => linhasConc.filter((l) => l.r.n === n).flatMap((l) => (l.r.respostas ?? []).filter((x) => x.ok).map((x) => x.respostaMs / 1000));
const agg = (xs) => {
  const s = estat(xs.map((x) => x * 1000));
  return `n=${s.n}, p50 ${(s.p50 / 1000).toFixed(1)} s, p95 ${(s.p95 / 1000).toFixed(1)} s, max ${(s.max / 1000).toFixed(1)} s`;
};
console.log('\nAgregado "2+2" (todas as execuções):');
for (const n of [3, 6]) {
  const xs = porN(n);
  console.log(`- ${n} agentes ao mesmo tempo: ${agg(xs)}`);
  const semOutlier = xs.filter((x) => x < 30);
  if (semOutlier.length !== xs.length) console.log(`  - sem as respostas acima de 30 s (${xs.length - semOutlier.length}): ${agg(semOutlier)}`);
}

// Memória marginal por agente: média "depois" de cada cenário contra a rodada base (1 agente).
const base = linhasConc.filter((l) => l.r.tag === 'base').map((l) => l.dep.memUsedMB).filter((x) => x !== undefined);
const mediaBase = base.reduce((s, x) => s + x, 0) / base.length;
for (const tag of ['simult3', 'simult6']) {
  const v = linhasConc.filter((l) => l.r.tag === tag).map((l) => l.dep.memUsedMB).filter((x) => x !== undefined);
  const n = tag === 'simult3' ? 3 : 6;
  const media = v.reduce((s, x) => s + x, 0) / v.length;
  console.log(`- memória "usada" média depois (${tag}, ${n} agentes): ${Math.round(media)} MB; base 1 agente: ${Math.round(mediaBase)} MB; por agente adicional ≈ ${Math.round((media - mediaBase) / (n - 1))} MB`);
}
const rss = linhasConc.flatMap((l) => l.dur.claudeRssMB ?? []);
if (rss.length) console.log(`- RSS por processo claude (durante a rodada): mín ${Math.min(...rss)} MB, máx ${Math.max(...rss)} MB, n=${rss.length}`);
const nodes = linhasConc.flatMap((l) => l.dur.nodeRssMB ?? []);
if (nodes.length) console.log(`- RSS dos processos node do container: mín ${Math.min(...nodes)} MB, máx ${Math.max(...nodes)} MB (3 processos: roteador/boot, Fábrica do sistema e Fábrica da pessoa)`);

// ---- 4. Planejador ----
console.log('\n### Planejador (POST /api/teams/plan, maxRoles 2)\n');
for (const { d } of arq('04-planejador-')) {
  console.log('| execução | HTTP | tempo (s) | papéis | custo (US$) |');
  console.log('|---:|---:|---:|---:|---:|');
  for (const r of d.runs) console.log(`| ${r.i} | ${r.status} | ${s1(r.ms)} | ${r.papeis} | ${r.custoUSD == null ? '-' : Number(r.custoUSD).toFixed(4)} |`);
}

// ---- 5. MCP databricks-sql ----
console.log('\n### MCP databricks-sql (SELECT 1 pelo agente)\n');
for (const { arquivo, d } of arq('05-mcp-sql-')) {
  const pedidos = d.pedidos ?? [];
  const txt = pedidos.map((p) => `${p.rotulo}: ${s1(p.respostaMs)} s (ok=${p.ok}, chamada ao MCP=${p.usouMcp})`).join(' | ');
  console.log(`- ${arquivo.slice(10, 29)}: aquecimento ${s1(d.aquecimentoMs)} s; ${txt || `erro: ${d.erro}`}`);
}

// ---- 6. Persistência ----
console.log('\n### Snapshot no Volume (roteador, por pessoa) e Lakebase\n');
console.log('| momento | snapshot (bytes) | duração (ms) | Lakebase: gravados | Lakebase: pendentes | roteador /apps-diag (ms) |');
console.log('|---|---:|---:|---:|---:|---:|');
for (const { arquivo, d } of arq('06-persistencia-')) {
  const snap = d.fabricasPessoas?.[0]?.snapshot;
  const momento = arquivo.match(/persistencia-(antes|depois)/)?.[1] ?? '-';
  console.log(`| ${momento} (snapshot de ${snap?.at?.slice(11, 16) ?? '-'} UTC) | ${r0(snap?.bytes)} | ${r0(snap?.ms)} | ${d.lakebase?.written ?? '-'} | ${d.lakebase?.pending ?? '-'} | ${r0(d.roteador?.ms)} |`);
}
for (const { arquivo, d } of arq('08-disco-snapshot-')) {
  const m = String(d.texto ?? '').match(/^(\d+(?:\.\d+)?[KMG])\s+\S*\/\.claude\/projects\s*$/m);
  if (m) console.log(`- ${arquivo.slice(18, 35)}: ~/.claude/projects ${m[1]} (du de leitura)`);
}

// ---- 7. Bundle ----
console.log('\n### Bundle do front-end\n');
for (const { d } of arq('07-bundle-')) {
  for (const a of d.build?.arquivos ?? []) console.log(`- build temporário ${a.nome}: ${(a.bruto / 1024).toFixed(1)} KB bruto, ${(a.gzip / 1024).toFixed(1)} KB gzip, ${(a.brotli / 1024).toFixed(1)} KB brotli`);
  for (const a of d.ao_vivo?.ativos ?? []) console.log(`- ao vivo ${a.path}: ${(a.bytes / 1024).toFixed(1)} KB transferidos (codificação ${a.encoding}), downloads ${a.ms.map((x) => Math.round(x)).join(' / ')} ms`);
}
