// Revalidação do escopo de agendados: "ls" é leitura e o Claude a aprova sem perguntar, então não serve de teste.
// Aqui a missão pede um comando que não é só leitura (python3), sem regra de Bash no escopo: deve virar "precisa de você".
import { auth, api, record, tname, stamp, HAIKU, waitFor } from './lib.mjs';

await auth();
const T = stamp();
let id = null;
try {
  const c = await api('POST', '/api/schedules', { body: { name: tname(`agendado-escopo-${T}`), emoji: '⏰', mission: 'Rode no Bash exatamente: python3 -c "print(42)" e diga o número que ele imprimiu.', cwd: '/tmp', enabled: true, model: HAIKU, triggers: [{ type: 'manual' }], limits: { maxBudgetUSD: 0.2, timeoutMin: 5 }, scope: { allowedTools: [], addDirs: [], permissionMode: 'default' } } });
  id = c.body?.id;
  if (!id) throw new Error(`criar: HTTP ${c.status}`);
  await api('POST', `/api/schedules/${encodeURIComponent(id)}/run`);
  const f = await waitFor(async () => {
    const rs = (await api('GET', `/api/schedules/${encodeURIComponent(id)}/runs`)).body ?? [];
    return rs.length && rs[0].status !== 'running' ? rs[0] : null;
  }, 6 * 60_000, 5000);
  const r = f.value;
  record(
    'Agendados',
    'Bash fora do escopo (comando que não é só leitura): a rodada termina como "precisa de você" e diz a regra que faltou',
    f.ok && r.status === 'needs_you' && (r.needs ?? []).length ? 'ok' : 'parcial',
    f.ok ? `status=${r.status}; regras que faltaram: ${(r.needs ?? []).join(' | ') || '(nenhuma)'}; resumo: ${(r.summary ?? '').slice(0, 200)}` : 'sem fim em 6 min',
  );
} catch (err) {
  record('Agendados', 'Bash fora do escopo (revalidação)', 'falha', `erro: ${err.message}`);
} finally {
  if (id) await api('POST', `/api/schedules/${encodeURIComponent(id)}/delete`);
}
console.log('--- 05b concluído');
