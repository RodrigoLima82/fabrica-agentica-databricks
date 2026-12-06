// Gera a matriz de cobertura (Markdown) a partir de evidencias/resultados.jsonl.
// Em cada (grupo, item) vale o último registro. Não chama a Fábrica.
import { readResults, saveEvidence } from './lib.mjs';

const rows = readResults();
const ultimo = new Map();
for (const r of rows) ultimo.set(`${r.grupo}\u0000${r.item}`, r);
const itens = [...ultimo.values()];
const icone = { ok: '✅', falha: '❌', parcial: '⚠' };
const porGrupo = new Map();
for (const r of itens) {
  if (!porGrupo.has(r.grupo)) porGrupo.set(r.grupo, []);
  porGrupo.get(r.grupo).push(r);
}
const linhas = [];
linhas.push('| Grupo | Item | Estado | Evidência (resumo) |');
linhas.push('|---|---|---|---|');
for (const [grupo, lst] of porGrupo) {
  for (const r of lst) {
    const ev = String(r.evidencia).split('\n')[0].replace(/\|/g, '\\|').slice(0, 260);
    linhas.push(`| ${grupo} | ${r.item.replace(/\|/g, '\\|')} | ${icone[r.status] ?? r.status} | ${ev} |`);
  }
}
const cont = { ok: 0, falha: 0, parcial: 0 };
for (const r of itens) cont[r.status] = (cont[r.status] ?? 0) + 1;
const out = `Total: ${itens.length} itens. ✅ ${cont.ok} · ❌ ${cont.falha} · ⚠ ${cont.parcial}\n\n${linhas.join('\n')}\n`;
saveEvidence('07-matriz.md', out);
console.log(out);
