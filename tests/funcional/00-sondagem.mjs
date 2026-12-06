// Sondagem somente leitura: identidade, estado atual da Fábrica (sem alterar nada).
import { auth, api, record, me, saveEvidence, rawFetch } from './lib.mjs';

const t0 = Date.now();
await auth();
const m = me ?? {};
const resumo = {
  onApps: m.onApps,
  dono: m.owner,
  identidade: m.identity?.kind,
  tokenUsuario: m.userToken,
  lakebase: { enabled: m.lakebase?.enabled, lastError: m.lakebase?.lastError ?? null, written: m.lakebase?.written, restored: m.lakebase?.restored },
  mcps: m.mcps,
};
console.log(JSON.stringify(resumo, null, 2));
saveEvidence('00-me.json', resumo);

const agents = await api('GET', '/api/agents');
const teams = await api('GET', '/api/teams');
const sched = await api('GET', '/api/schedules');
const mestre = await api('GET', '/api/mestre');
const models = await api('GET', '/api/models');
const diag = await rawFetch('GET', '/apps-diag');
console.log('agentes:', agents.status, Array.isArray(agents.body) ? agents.body.length : agents.body);
for (const a of agents.body ?? []) console.log('  -', a.key, '|', a.name, '|', a.managed ? 'Fábrica' : 'externo', '|', a.state);
console.log('times:', teams.status, Array.isArray(teams.body) ? teams.body.length : teams.body);
console.log('agendados:', sched.status, Array.isArray(sched.body) ? sched.body.length : sched.body);
console.log('mestre:', mestre.status, mestre.body?.agent ? `${mestre.body.agent.key} (${mestre.body.agent.state})` : 'nenhum');
console.log('modelos:', models.status, models.body?.source, Array.isArray(models.body?.models) ? models.body.models.map((x) => x.id).join(', ') : models.body);
if (diag.status === 200 && diag.body && typeof diag.body === 'object') {
  const d = diag.body;
  const info = { keys: Object.keys(d), node: d.node, versions: d.versions, pending: d.pending ?? false, terminal: d.terminal?.backend, gitSha: d.git ?? d.commit ?? d.version ?? null };
  console.log('diag:', JSON.stringify(info));
  saveEvidence('00-diag.json', info);
} else console.log('diag:', diag.status);

record('Sondagem', 'Identidade e MCPs da Fábrica', m.identity?.kind === 'user' && (m.mcps ?? []).length > 0 ? 'ok' : 'falha', `dono=${m.owner}, identidade=${m.identity?.kind}, MCPs=${(m.mcps ?? []).map((x) => `${x.name}(${x.tools})`).join(', ')}`);
record('Sondagem', 'Estado inicial (agentes, times, agendados)', 'ok', `agentes=${agents.body?.length}, times=${teams.body?.length}, agendados=${sched.body?.length}, mestre=${mestre.body?.agent ? 'existe' : 'nenhum'}, ${Date.now() - t0} ms`);
