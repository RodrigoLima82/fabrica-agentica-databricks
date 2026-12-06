// Agendados: validações, criação, "Rodar agora" (haiku, missão mínima), escopo que pede permissão,
// fila, histórico, quadro, gatilho diário com próxima execução, e remoção. Tudo com prefixo e removido no finally.
import { auth, api, record, saveEvidence, sleep, tname, stamp, HAIKU, waitFor } from './lib.mjs';

await auth();
const T = stamp();
const criados = [];

function corpo(nome, extra = {}) {
  return {
    name: tname(nome),
    emoji: '⏰',
    mission: 'Responda somente com a frase AGENDADO-OK, sem usar ferramentas.',
    cwd: '/tmp',
    enabled: true,
    model: HAIKU,
    triggers: [{ type: 'manual' }],
    limits: { maxBudgetUSD: 0.2, timeoutMin: 5 },
    scope: { allowedTools: [], addDirs: [], permissionMode: 'default' },
    ...extra,
  };
}

async function criar(nome, extra) {
  const r = await api('POST', '/api/schedules', { body: corpo(nome, extra) });
  if (r.status === 201) criados.push(r.body.id);
  return r;
}

async function rodadas(id) {
  return (await api('GET', `/api/schedules/${encodeURIComponent(id)}/runs`)).body ?? [];
}

try {
  // ---------- validações (nada criado) ----------
  const intervaloCurto = await api('POST', '/api/schedules', { body: corpo('agendado-intervalo', { triggers: [{ type: 'interval', minutes: 1 }] }) });
  record('Agendados · validações', 'intervalo abaixo de 5 min é recusado (400)', intervaloCurto.status === 400 ? 'ok' : 'falha', `HTTP ${intervaloCurto.status}: ${intervaloCurto.body?.error}`);
  const regraRuim = await api('POST', '/api/schedules', { body: corpo('agendado-regra', { scope: { allowedTools: ['bash rm -rf'], addDirs: [] } }) });
  record('Agendados · validações', 'regra de ferramenta fora do formato (bash minúsculo) é recusada (400)', regraRuim.status === 400 ? 'ok' : 'falha', `HTTP ${regraRuim.status}: ${regraRuim.body?.error}`);
  const limiteRuim = await api('POST', '/api/schedules', { body: corpo('agendado-limite', { limits: { maxBudgetUSD: 500, timeoutMin: 5 } }) });
  record('Agendados · validações', 'limite de custo acima de US$ 20 é recusado (400)', limiteRuim.status === 400 ? 'ok' : 'falha', `HTTP ${limiteRuim.status}: ${limiteRuim.body?.error}`);
  const arquivoRuim = await api('POST', '/api/schedules', { body: corpo('agendado-arquivo', { triggers: [{ type: 'files', glob: '/etc/**', debounceSec: 20 }] }) });
  record('Agendados · validações', 'padrão de arquivos absoluto é recusado (400)', arquivoRuim.status === 400 ? 'ok' : 'falha', `HTTP ${arquivoRuim.status}: ${arquivoRuim.body?.error}`);
  const semNome = await api('POST', '/api/schedules', { body: corpo('x', { name: '' }) });
  record('Agendados · validações', 'agendado sem nome é recusado (400)', semNome.status === 400 ? 'ok' : 'falha', `HTTP ${semNome.status}: ${semNome.body?.error}`);

  // ---------- criar e rodar "agora" ----------
  const c = await criar('agendado-ok');
  const id = c.body?.id;
  record('Agendados', 'POST /api/schedules cria o agendado (201) com gatilho manual e modelo haiku', c.status === 201 && id ? 'ok' : 'falha', c.status === 201 ? `id=${id}, próxima execução=${c.body.nextRunAt ?? 'nenhuma (manual)'}` : `HTTP ${c.status}: ${JSON.stringify(c.body).slice(0, 200)}`);
  if (!id) throw new Error('sem agendado');

  const lst = (await api('GET', '/api/schedules')).body ?? [];
  record('Agendados', 'GET /api/schedules lista o agendado', lst.some((x) => x.id === id) ? 'ok' : 'falha', `${lst.length} agendados na lista`);

  const r1 = await api('POST', `/api/schedules/${encodeURIComponent(id)}/run`);
  record('Agendados', 'POST /run ("Rodar agora") inicia a rodada', r1.status === 200 && r1.body?.status === 'started' ? 'ok' : 'falha', `HTTP ${r1.status}, status=${r1.body?.status}`);
  const fin = await waitFor(async () => {
    const rs = await rodadas(id);
    return rs.length && rs[0].status !== 'running' ? rs[0] : null;
  }, 6 * 60_000, 5000);
  const run = fin.value;
  record(
    'Agendados',
    'rodada "agora" termina com resultado (ok) e resumo',
    fin.ok && run.status === 'ok' && /AGENDADO-OK/.test(run.summary ?? '') ? 'ok' : 'falha',
    fin.ok ? `status=${run.status} em ${Math.round((run.durationMs ?? 0) / 1000)}s, custo US$ ${run.costUSD ?? '?'}, gatilho="${run.trigger}", resumo: ${(run.summary ?? '').slice(0, 160)}` : `sem fim em 6 min; último=${JSON.stringify(run ?? null).slice(0, 200)}`,
  );
  saveEvidence('05-rodada-ok.json', run ?? {});

  const quadro = (await api('GET', '/api/quadro')).body ?? [];
  record('Agendados', 'a rodada aparece no Quadro dos agentes', quadro.some((q) => q.schedule?.id === id) ? 'ok' : 'falha', `${quadro.filter((q) => q.schedule?.id === id).length} entrada(s) no quadro`);

  const tl = await api('GET', `/api/timeline?agent=${encodeURIComponent(`schedule:${id}`)}&limit=20`);
  record('Agendados', 'a linha do tempo registra o início da rodada', tl.status === 200 && (tl.body ?? []).length > 0 ? 'ok' : 'parcial', `${tl.body?.length ?? 0} eventos do agendado`);

  // ---------- escopo que pede permissão ----------
  const c2 = await criar('agendado-bash', { mission: 'Rode no Bash o comando "ls /tmp" e diga quantas linhas ele mostrou.' });
  const id2 = c2.body?.id;
  if (id2) {
    await api('POST', `/api/schedules/${encodeURIComponent(id2)}/run`);
    const f2 = await waitFor(async () => {
      const rs = await rodadas(id2);
      return rs.length && rs[0].status !== 'running' ? rs[0] : null;
    }, 6 * 60_000, 5000);
    const r2 = f2.value;
    record(
      'Agendados',
      'Bash fora do escopo: a rodada termina como "precisa de você" e diz a regra que faltou',
      f2.ok && r2.status === 'needs_you' && (r2.needs ?? []).length ? 'ok' : 'parcial',
      f2.ok ? `status=${r2.status}; regras que faltaram: ${(r2.needs ?? []).join(' | ') || '(nenhuma)'}; resumo: ${(r2.summary ?? '').slice(0, 140)}` : 'sem fim em 6 min',
    );
    saveEvidence('05-rodada-needs-you.json', r2 ?? {});
  } else {
    record('Agendados', 'agendado com escopo restrito é criado', 'falha', `HTTP ${c2.status}`);
  }

  // ---------- fila: pedido enquanto a rodada anterior está em curso ----------
  const c3 = await criar('agendado-fila');
  const id3 = c3.body?.id;
  if (id3) {
    const a = await api('POST', `/api/schedules/${encodeURIComponent(id3)}/run`);
    const b = await api('POST', `/api/schedules/${encodeURIComponent(id3)}/run`);
    record('Agendados', 'segundo "Rodar agora" com a rodada em curso entra na fila (queued), e não roda em paralelo', a.body?.status === 'started' && b.body?.status === 'queued' ? 'ok' : 'parcial', `1º=${a.body?.status}, 2º=${b.body?.status}`);
    const ok3 = await waitFor(async () => {
      const rs = await rodadas(id3);
      return rs.length >= 2 && rs.every((x) => x.status !== 'running') ? rs : null;
    }, 8 * 60_000, 6000);
    record('Agendados', 'a rodada enfileirada também roda e termina', ok3.ok ? 'ok' : 'parcial', ok3.ok ? `rodadas: ${ok3.value.map((x) => x.status).join(', ')}` : 'não terminou em 8 min');
  }

  // ---------- gatilho diário: próxima execução calculada ----------
  const c4 = await criar('agendado-diario', { enabled: true, triggers: [{ type: 'daily', at: '23:59', weekdays: [1, 2, 3, 4, 5] }] });
  const id4 = c4.body?.id;
  record('Agendados', 'gatilho diário (23:59, dias úteis) calcula a próxima execução', c4.status === 201 && c4.body?.nextRunAt > Date.now() ? 'ok' : 'falha', `HTTP ${c4.status}; próxima=${c4.body?.nextRunAt ? new Date(c4.body.nextRunAt).toISOString() : '-'}`);
  if (id4) {
    const up = await api('POST', `/api/schedules/${encodeURIComponent(id4)}`, { body: corpo('agendado-diario', { triggers: [{ type: 'daily', at: '23:59', weekdays: [1, 2, 3, 4, 5] }], enabled: false }) });
    record('Agendados', 'POST /api/schedules/:id altera o agendado (desligado: sem próxima execução)', up.status === 200 && up.body?.nextRunAt === undefined ? 'ok' : 'falha', `HTTP ${up.status}; próxima=${up.body?.nextRunAt ?? '-'}`);
  }

  // ---------- remoção ----------
  const del = await api('POST', `/api/schedules/${encodeURIComponent(id)}/delete`);
  const lst2 = (await api('GET', '/api/schedules')).body ?? [];
  const depois = await api('GET', `/api/schedules/${encodeURIComponent(id)}/runs`);
  record('Agendados', 'POST /delete remove o agendado e some da lista', del.status === 200 && !lst2.some((x) => x.id === id) ? 'ok' : 'falha', `HTTP ${del.status}; ainda na lista=${lst2.some((x) => x.id === id)}; histórico depois=${depois.status}`);
  criados.splice(criados.indexOf(id), 1);
} catch (err) {
  record('Agendados', 'execução do cenário de agendados', 'falha', `erro: ${err.message}`);
} finally {
  for (const id of criados) {
    await api('POST', `/api/schedules/${encodeURIComponent(id)}/delete`);
  }
}

{
  const s = ((await api('GET', '/api/schedules')).body ?? []).filter((x) => (x.name ?? '').startsWith('func-teste-'));
  record('Limpeza', 'Agendados: nenhum agendado func-teste- sobrou', s.length ? 'falha' : 'ok', s.map((x) => x.name).join(', ') || 'ok');
}
console.log('--- 05-agendados concluído');
