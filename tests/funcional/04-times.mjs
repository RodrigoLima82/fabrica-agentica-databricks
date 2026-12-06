// Times: planejar, criar (haiku, sem desafio), acompanhar até o fim, responder/apelidar, parar e esquecer.
// Tarefa mínima: um haicai num arquivo com prefixo, na pasta /tmp. Tudo é encerrado no finally.
import { auth, api, record, saveEvidence, sleep, tname, stamp, HAIKU, waitFor, screen, tailOf, openWs } from './lib.mjs';

await auth();
const T = stamp();
const ARQUIVO = `/tmp/${tname('haicai')}.md`;
const goal = `escrever um haicai sobre fábricas num arquivo ${tname('haicai')}.md`;
let teamId = null;
let ws = null;
const agentesDoTime = new Set();

try {
  // ---------- planejar ----------
  const t0 = Date.now();
  const p = await api('POST', '/api/teams/plan', { body: { goal, cwd: '/tmp', maxRoles: 2 }, timeout: 300_000 });
  const plan = p.body?.plan;
  const seg = Math.round((Date.now() - t0) / 1000);
  record(
    'Times',
    'POST /api/teams/plan gera plano com papéis e tarefas (maxRoles 2)',
    p.status === 200 && plan?.roles?.length >= 1 && plan?.tasks?.length >= 1 ? 'ok' : 'falha',
    p.status === 200 ? `${seg}s; papéis: ${plan?.roles?.map((r) => r.title).join(', ')}; tarefas: ${plan?.tasks?.length}; custo US$ ${p.body?.plan?.costUSD ?? '?'}` : `HTTP ${p.status}: ${JSON.stringify(p.body).slice(0, 200)}`,
  );
  saveEvidence('04-plano.json', plan ?? p.body);
  if (!plan) throw new Error('sem plano');

  // Nome com o prefixo (o planejador escolhe o nome; o servidor só normaliza).
  plan.name = tname(`haicai-${T}`);
  plan.goal = goal;

  // ---------- criar o time ----------
  const c = await api('POST', '/api/teams', { body: { plan, cwd: '/tmp', options: { challenge: false, model: HAIKU } }, timeout: 120_000 });
  teamId = c.body?.id ?? null;
  record('Times', 'POST /api/teams cria o time (201) com modelo haiku e sem desafio', c.status === 201 && teamId ? 'ok' : 'falha', c.status === 201 ? `id=${teamId}, fase=${c.body.phase}, agentes=${Object.keys(c.body.agentKeys ?? {}).length}` : `HTTP ${c.status}: ${JSON.stringify(c.body).slice(0, 200)}`);
  if (!teamId) throw new Error('time não criado');
  Object.values(c.body.agentKeys ?? {}).forEach((k) => agentesDoTime.add(k));

  // ---------- acompanhar ----------
  const inicio = Date.now();
  let team = null;
  let ultimo = '';
  let nickOk = null;
  let respostaTestada = false;
  let aprovacoes = 0;
  const perguntas = [];
  while (Date.now() - inicio < 16 * 60_000) {
    await sleep(15_000);
    const lista = (await api('GET', '/api/teams')).body ?? [];
    team = lista.find((x) => x.id === teamId);
    if (!team) {
      record('Times', 'time some da lista durante a execução', 'falha', 'o time sumiu de GET /api/teams');
      break;
    }
    const agentes = ((await api('GET', '/api/agents')).body ?? []).filter((a) => a.teamId === teamId);
    const resumo = `fase=${team.phase}; tarefas: ${team.tasks.map((t) => `${t.id}:${t.status}`).join(' ')}; agentes: ${agentes.map((a) => `${a.roleTitle}=${a.state}`).join(', ')}`;
    if (resumo !== ultimo) {
      console.log(`   [${Math.round((Date.now() - inicio) / 1000)}s] ${resumo}`);
      ultimo = resumo;
    }
    // nick (uma vez, enquanto roda)
    if (nickOk === null) {
      const n = await api('POST', `/api/teams/${encodeURIComponent(teamId)}/nick`, { body: { nick: 'func-teste-apelido-time' } });
      const agora = ((await api('GET', '/api/teams')).body ?? []).find((x) => x.id === teamId);
      nickOk = n.status === 200 && agora?.nick === 'func-teste-apelido-time';
      record('Times', 'POST /api/teams/:id/nick renomeia o time para exibição', nickOk ? 'ok' : 'falha', `HTTP ${n.status}; nick=${agora?.nick}, nome original=${agora?.name}`);
    }
    // perguntas dos agentes: responder pela rota
    for (const q of team.questions ?? []) {
      if (q.answer) continue;
      perguntas.push(q.question);
      const r = await api('POST', `/api/teams/${encodeURIComponent(teamId)}/answer`, { body: { qid: q.id, answer: 'Pode seguir com um haicai simples, sem mais perguntas.' } });
      record('Times', 'POST /api/teams/:id/answer responde uma pergunta do agente', r.status === 200 ? 'ok' : 'falha', `pergunta: "${q.question.slice(0, 120)}" → HTTP ${r.status}`);
    }
    // validação da rota de resposta (sem pergunta real)
    if (!respostaTestada) {
      respostaTestada = true;
      const vazio = await api('POST', `/api/teams/${encodeURIComponent(teamId)}/answer`, { body: { qid: 'Q9', answer: '  ' } });
      record('Times · validações', 'resposta vazia a uma pergunta é recusada (400)', vazio.status === 400 ? 'ok' : 'falha', `HTTP ${vazio.status}: ${vazio.body?.error}`);
      const inex = await api('POST', `/api/teams/${encodeURIComponent(teamId)}/answer`, { body: { qid: 'Q999', answer: 'x' } });
      record('Times · validações', 'resposta a pergunta inexistente responde 404', inex.status === 404 ? 'ok' : 'falha', `HTTP ${inex.status}: ${inex.body?.error} (erro não tratado vira 500)`, { severidade: 'baixa' });
      const fora = await api('GET', `/api/teams/${encodeURIComponent(teamId)}/file?path=${encodeURIComponent('/etc/hosts')}`);
      record('Times · validações', 'ler arquivo fora da pasta do time é recusado (404)', fora.status === 404 ? 'ok' : 'falha', `HTTP ${fora.status}`);
    }
    // agente pedindo permissão: aprova só se for do próprio time e relacionado ao haicai/fabrica
    for (const a of agentes) {
      if (a.state !== 'needs_you') continue;
      const s = await screen(a.key);
      const fim = s.text.split('\n').slice(-25).join('\n');
      if (/Do you want|proceed\?|Esc to cancel/i.test(fim) && /haicai|func-teste|fabrica|\/tmp/i.test(fim) && aprovacoes < 4) {
        saveEvidence(`04-permissao-${aprovacoes + 1}.txt`, fim);
        const w = openWs(`/ws/term/${encodeURIComponent(a.key)}`);
        await new Promise((res) => {
          w.on('open', res);
          w.on('error', res);
        });
        w.send(JSON.stringify({ t: 'i', d: '\r' }));
        await sleep(800);
        w.close();
        aprovacoes++;
        record('Times', `diálogo de permissão de ${a.roleTitle} aprovado com Enter`, 'parcial', `diálogo:\n${tailOf(fim, 8)}`, { acao: 'approve' });
      }
    }
    if (team.phase === 'done' || team.phase === 'stopped') break;
  }
  saveEvidence('04-time-final.json', team ?? {});
  const tempoTotal = Math.round((Date.now() - inicio) / 1000);
  record(
    'Times',
    'time chega à fase "done" (tarefas, síntese e fim)',
    team?.phase === 'done' ? 'ok' : 'parcial',
    `fase final=${team?.phase} em ~${tempoTotal}s; tarefas: ${(team?.tasks ?? []).map((t) => `${t.id}:${t.status}`).join(' ')}; perguntas: ${perguntas.length}`,
  );

  // ---------- resultado: arquivo do haicai e relatório de síntese ----------
  const f = await api('GET', `/api/teams/${encodeURIComponent(teamId)}/file?path=${encodeURIComponent(ARQUIVO)}`);
  record(
    'Times',
    `o arquivo ${ARQUIVO} foi criado pelo time`,
    f.status === 200 && (f.body?.text ?? '').trim().length > 5 ? 'ok' : 'falha',
    f.status === 200 ? `conteúdo:\n${(f.body.text ?? '').slice(0, 400)}` : `HTTP ${f.status}: ${JSON.stringify(f.body).slice(0, 160)}`,
  );
  saveEvidence('04-haicai.md', f.body?.text ?? '');
  const sp = team?.synthesisPath;
  if (sp) {
    const s = await api('GET', `/api/teams/${encodeURIComponent(teamId)}/file?path=${encodeURIComponent(sp)}`);
    record('Times', 'relatório de síntese do time é gerado e legível pela rota /file', s.status === 200 ? 'ok' : 'falha', `HTTP ${s.status}, ${s.body?.text?.length ?? 0} caracteres`);
  } else {
    record('Times', 'relatório de síntese do time é gerado', 'parcial', 'time sem synthesisPath');
  }

  // ---------- o terminal de um agente do time ----------
  if (agentesDoTime.size) {
    const k = [...agentesDoTime][0];
    const sc = await api('GET', `/api/agents/${encodeURIComponent(k)}/screen`);
    record('Times', 'tela do agente do time legível', sc.status === 200 ? 'ok' : 'falha', `HTTP ${sc.status}`);
  }

  // ---------- parar e esquecer ----------
  const st = await api('POST', `/api/teams/${encodeURIComponent(teamId)}/stop`);
  const depois = ((await api('GET', '/api/teams')).body ?? []).find((x) => x.id === teamId);
  record('Times', 'POST /api/teams/:id/stop encerra o time (fase done ou stopped)', st.status === 200 && ['done', 'stopped'].includes(depois?.phase) ? 'ok' : 'falha', `HTTP ${st.status}; fase=${depois?.phase}`);
  await sleep(2000);
  const ag = ((await api('GET', '/api/agents')).body ?? []).filter((a) => a.teamId === teamId);
  record('Times', 'após parar, os agentes do time estão encerrados', ag.every((a) => a.state === 'ended' || !a.tmux?.alive) ? 'ok' : 'falha', `agentes: ${ag.map((a) => `${a.roleTitle}=${a.state}`).join(', ') || 'nenhum'}`);
  const fg = await api('POST', `/api/teams/${encodeURIComponent(teamId)}/forget`);
  const restou = ((await api('GET', '/api/teams')).body ?? []).some((x) => x.id === teamId);
  record('Times', 'POST /api/teams/:id/forget remove o time e os agentes', fg.status === 200 && !restou ? 'ok' : 'falha', `HTTP ${fg.status}; time ainda listado=${restou}`);
  teamId = null;
} catch (err) {
  record('Times', 'execução do cenário de times', 'falha', `erro: ${err.message}`);
} finally {
  try {
    ws?.close();
  } catch {}
  if (teamId) {
    await api('POST', `/api/teams/${encodeURIComponent(teamId)}/stop`);
    await api('POST', `/api/teams/${encodeURIComponent(teamId)}/forget`);
  }
}

// nada do teste sobrou
{
  const t = ((await api('GET', '/api/teams')).body ?? []).filter((x) => (x.name ?? '').startsWith('func-teste-'));
  const a = ((await api('GET', '/api/agents')).body ?? []).filter((x) => (x.name ?? '').startsWith('func-teste-haicai'));
  record('Limpeza', 'Times: nenhum time/agente func-teste-haicai sobrou', t.length || a.length ? 'falha' : 'ok', `times=${t.length}, agentes=${a.length}`);
}
console.log('--- 04-times concluído');
