// Ciclo de vida de agentes da Fábrica (Claude Code interativo no container, pelo Unity Gateway),
// terminal por WebSocket, validações de prompt (vazio, 20 KB, multi-linha, unicode) e eventos.
// Tudo com o modelo haiku e prompts pequenos, exceto o teste de troca de modelo (sonnet, como pedido).
import { auth, api, record, saveEvidence, screen, waitScreen, sleep, openWs, tname, stamp, HAIKU, SONNET, tailOf, findAgent, waitFor } from './lib.mjs';

await auth();
const T = stamp();
const created = [];

async function criar(base, extra = {}) {
  const name = tname(`${base}-${T}`);
  const r = await api('POST', '/api/agents', { body: { name, cwd: '/tmp', model: HAIKU, permissionMode: 'default', ...extra } });
  if (r.status === 201) created.push(r.body.id);
  return { r, name, key: r.body?.id };
}

async function encerrar(key) {
  if (!key) return;
  await api('POST', `/api/agents/${encodeURIComponent(key)}/kill`);
  await api('POST', `/api/agents/${encodeURIComponent(key)}/forget`);
}

// ================= Agente A: ciclo completo =================
let A = null;
try {
  // 1) criar com prompt inicial e o modelo haiku (id não padrão, da lista do gateway)
  const t0 = Date.now();
  const c = await criar('func-teste-vida', { prompt: 'Quanto é 6 vezes 7? Responda só o número.' });
  A = c.key;
  record('Agente · ciclo', 'POST /api/agents cria agente (201) com modelo do gateway', c.r.status === 201 ? 'ok' : 'falha', `HTTP ${c.r.status}: ${c.r.status === 201 ? `id=${c.r.body.id}, modelo=${c.r.body.model}` : JSON.stringify(c.r.body).slice(0, 200)}`);
  if (!A) throw new Error('sem agente');

  const resp = await waitScreen(A, /\b42\b/, 150_000);
  record('Agente · ciclo', 'agente responde pelo gateway (6×7 = 42)', resp.ok ? 'ok' : 'falha', resp.ok ? `"42" na tela em ${resp.s}s (${Math.round((Date.now() - t0) / 1000)}s desde a criação)\n${tailOf(resp.value.text, 12)}` : `sem 42 em ${resp.s}s\n${tailOf(resp.value?.text ?? '', 12)}`);
  saveEvidence('02-agente-A-primeira-resposta.txt', (resp.value?.text ?? '') + '\n');

  // 2) modelo aparece na tela
  const s1 = await screen(A);
  const modeloTela = /haiku/i.test(s1.text);
  record('Modelos', `agente com modelo ${HAIKU} mostra o modelo na tela`, modeloTela ? 'ok' : 'parcial', modeloTela ? `tela cita haiku: ${(s1.text.match(/.*haiku.*/i) ?? [''])[0].trim().slice(0, 140)}` : 'a tela não cita "haiku" (verificar cabeçalho/barra de status)');

  // 3) listagem do painel
  const ag = await findAgent(A);
  record('Agente · ciclo', 'agente aparece em GET /api/agents (managed, tmux/pty, estado)', ag?.managed === true ? 'ok' : 'falha', ag ? `estado=${ag.state}, gerenciado=${ag.managed}, origem=${ag.source}, modelo=${ag.model ?? '-'}, nome=${ag.name}` : 'não listado');

  // 4) prompt pelo painel
  const p1 = await api('POST', `/api/agents/${encodeURIComponent(A)}/prompt`, { body: { text: 'Quanto é 7 vezes 8? Responda só o número.' } });
  const r1 = await waitScreen(A, /\b56\b/, 120_000);
  record('Agente · ciclo', 'POST /prompt: segundo pedido pelo painel (7×8 = 56)', p1.status === 200 && r1.ok ? 'ok' : 'falha', `HTTP ${p1.status}; ${r1.ok ? `"56" em ${r1.s}s` : `sem 56 em ${r1.s}s`} ${p1.body?.via ? `via ${p1.body.via}` : ''}`);

  // 5) feed
  const feed = await api('GET', `/api/agents/${encodeURIComponent(A)}/feed`);
  const kinds = [...new Set((feed.body ?? []).map((e) => e.kind))];
  const temPrompt = (feed.body ?? []).some((e) => e.kind === 'prompt' && /7 vezes 8/.test(`${e.title} ${e.detail ?? ''}`));
  record('Agente · ciclo', 'GET /feed mostra os pedidos e as respostas', feed.status === 200 && temPrompt ? 'ok' : 'falha', `HTTP ${feed.status}, ${feed.body?.length} eventos, tipos: ${kinds.join(', ')}`);
  saveEvidence('02-agente-A-feed.json', feed.body);

  // 6) interrupt no meio de uma resposta longa
  await api('POST', `/api/agents/${encodeURIComponent(A)}/prompt`, { body: { text: 'Conte de 1 até 1000, um número por linha, sem parar.' } });
  const emCurso = await waitFor(async () => {
    const x = await findAgent(A);
    return x?.state === 'working' ? x : null;
  }, 20_000, 500);
  await sleep(1500);
  const busy = await findAgent(A);
  const it = await api('POST', `/api/agents/${encodeURIComponent(A)}/interrupt`);
  const viu = await waitFor(async () => {
    const s = await screen(A);
    return /interrupted|interromp/i.test(s.text) ? s : null;
  }, 25_000, 1500);
  const interrompeu = it.status === 200 && viu.ok && emCurso.ok;
  record('Agente · ciclo', 'POST /interrupt interrompe uma resposta em andamento', interrompeu ? 'ok' : (emCurso.ok ? 'falha' : 'parcial'), `HTTP ${it.status}; estava "working" antes=${emCurso.ok}; estado logo antes=${busy?.state}; ${viu.ok ? '"interrompido" na tela' : 'sem marca de interrupção'}\n${tailOf(viu.value?.text ?? '', 6)}`);
  // Recupera a sessão (a pergunta "o que fazer agora?" pode estar aberta)
  await api('POST', `/api/agents/${encodeURIComponent(A)}/prompt`, { body: { text: "Responda somente com 'OK-' seguido do resultado de 3+3, e nada mais." } });
  const rec = await waitScreen(A, /OK-6/, 90_000);
  record('Agente · ciclo', 'agente volta a responder depois da interrupção (OK-6)', rec.ok ? 'ok' : 'falha', rec.ok ? `"OK-6" em ${rec.s}s` : 'sem resposta');

  // 7) modelo: troca para o sonnet (pedido explícito) e confirma com uma resposta e com o modelo do transcript
  const sw = await api('POST', `/api/agents/${encodeURIComponent(A)}/model`, { body: { model: SONNET } });
  await sleep(6000);
  const pm = await api('POST', `/api/agents/${encodeURIComponent(A)}/prompt`, { body: { text: "Responda somente com 'MODELO-' seguido de 'OK-7', e nada mais." } });
  const sTela = await waitScreen(A, /MODELO-OK-7/, 120_000);
  await sleep(1500);
  const agM = await findAgent(A);
  const modeloDepois = agM?.model ?? '';
  record('Modelos', `POST /model troca para ${SONNET} e a sessão responde`, sw.status === 200 && pm.status === 200 && sTela.ok ? 'ok' : 'falha', `HTTP ${sw.status}; resposta MODELO-OK-7 ${sTela.ok ? `em ${sTela.s}s` : 'ausente'}; modelo no painel depois da troca=${modeloDepois || '(vazio)'}`);
  record('Modelos', 'painel mostra o modelo novo depois da troca', /sonnet/i.test(modeloDepois) ? 'ok' : 'parcial', `modelo registrado=${modeloDepois || '(vazio)'} (o campo vem do transcrito; o modelo de criação fica registrado no agente)`);
  const telaSonnet = await screen(A);
  const cabecalho = (telaSonnet.text.match(/.*(Sonnet|Haiku|Opus)[^\n]*/g) ?? []).slice(-2).map((x) => x.trim()).join(' | ');
  record('Modelos', 'a tela do agente mostra o modelo sonnet depois da troca', /Sonnet/i.test(telaSonnet.text) ? 'ok' : 'parcial', `cabeçalho/barra: ${cabecalho.slice(0, 200) || '(sem marca de modelo)'}`);
  saveEvidence('02-agente-A-apos-troca-modelo.txt', telaSonnet.text);
  const swInv = await api('POST', `/api/agents/${encodeURIComponent(A)}/model`, { body: { model: 'x y' } });
  record('Modelos', 'POST /model com id inválido é recusado (400)', swInv.status === 400 ? 'ok' : 'falha', `HTTP ${swInv.status}: ${swInv.body?.error}`);
  await api('POST', `/api/agents/${encodeURIComponent(A)}/model`, { body: { model: HAIKU } });
  await sleep(5000);
  await api('POST', `/api/agents/${encodeURIComponent(A)}/prompt`, { body: { text: 'Responda só com a palavra VOLTEI-HAIKU.' } });
  await waitScreen(A, /VOLTEI-HAIKU/, 90_000);

  // 8) apelido
  const nk = await api('POST', `/api/agents/${encodeURIComponent(A)}/nick`, { body: { nick: 'func-teste-apelido' } });
  const agN = await findAgent(A);
  record('Agente · ciclo', 'POST /nick define apelido exibido no painel', nk.status === 200 && agN?.nick === 'func-teste-apelido' ? 'ok' : 'falha', `HTTP ${nk.status}; nick=${agN?.nick}, nome=${agN?.name}, origName=${agN?.origName ?? '-'}`);
  await api('POST', `/api/agents/${encodeURIComponent(A)}/nick`, { body: { nick: '' } });
  const agN2 = await findAgent(A);
  record('Agente · ciclo', 'nick vazio remove o apelido', agN2 && !agN2.nick ? 'ok' : 'falha', `nick agora=${agN2?.nick ?? '(nenhum)'}`);

  // 9) prompt vazio é recusado
  const pv = await api('POST', `/api/agents/${encodeURIComponent(A)}/prompt`, { body: { text: '   ' } });
  record('Agente · prompts', 'prompt só com espaços é recusado (400)', pv.status === 400 ? 'ok' : 'falha', `HTTP ${pv.status}: ${pv.body?.error}`);

  // 10) multi-linha: a resposta depende das duas linhas
  const ml = await api('POST', `/api/agents/${encodeURIComponent(A)}/prompt`, { body: { text: 'Linha 1: a palavra secreta é ALFA.\nLinha 2: responda somente com a palavra secreta seguida de -FIM.' } });
  const mlR = await waitScreen(A, /ALFA-FIM/, 120_000);
  record('Agente · prompts', 'prompt de várias linhas chega inteiro (resposta ALFA-FIM)', ml.status === 200 && mlR.ok ? 'ok' : 'falha', `HTTP ${ml.status}; ${mlR.ok ? `"ALFA-FIM" em ${mlR.s}s` : `sem ALFA-FIM em ${mlR.s}s`}`);

  // 11) unicode e emoji
  const uni = "Quanto é 10 + 5? Responda somente 'QUINZE-' seguido de 'OK', depois repita exatamente: ação 🏭 ✅ Fábrica — ñandú 日本";
  const un = await api('POST', `/api/agents/${encodeURIComponent(A)}/prompt`, { body: { text: uni } });
  const unR = await waitScreen(A, /QUINZE-OK/, 120_000);
  const feed2 = await api('GET', `/api/agents/${encodeURIComponent(A)}/feed`);
  const ev = (feed2.body ?? []).find((e) => e.kind === 'prompt' && `${e.title} ${e.detail ?? ''}`.includes('ação'));
  const ok = un.status === 200 && unR.ok && Boolean(ev);
  record('Agente · prompts', 'unicode e emoji: resposta e transcrição preservam o texto', ok ? 'ok' : 'falha', `HTTP ${un.status}; "15" ${unR.ok ? `em ${unR.s}s` : 'ausente'}; feed ${ev ? `com o texto: ${(ev.detail ?? ev.title).slice(0, 120)}` : 'sem o pedido com acentos/emoji'}`);

  // 12) 20 KB
  const linhas = [];
  let i = 1;
  while (linhas.join('\n').length < 20 * 1024) linhas.push(`Linha ${i++}: texto de preenchimento para o teste de tamanho do prompt, sem nada de especial.`);
  const grande = linhas.join('\n') + '\nAo final, responda somente com a palavra VINTE seguida de -OK, e nada mais.';
  const bytes = Buffer.byteLength(grande, 'utf8');
  const tg0 = Date.now();
  const gr = await api('POST', `/api/agents/${encodeURIComponent(A)}/prompt`, { body: { text: grande }, timeout: 120_000 });
  const grR = await waitScreen(A, /VINTE-OK/, 180_000);
  record('Agente · prompts', `prompt de ~20 KB (${(bytes / 1024).toFixed(1)} KB) é entregue e respondido`, gr.status === 200 && grR.ok ? 'ok' : 'falha', `HTTP ${gr.status} em ${gr.ms} ms; resposta "VINTE-OK" ${grR.ok ? `em ${Math.round((Date.now() - tg0) / 1000)}s` : 'não apareceu'}`);

  // 13) terminal por WebSocket: tamanho, tela, entrada e redimensionamento
  const msgs = [];
  let bin = '';
  let binBytes = 0;
  const ws = openWs(`/ws/term/${encodeURIComponent(A)}`);
  await new Promise((res, rej) => {
    ws.on('open', res);
    ws.on('unexpected-response', (_q, r) => rej(new Error(`upgrade recusado HTTP ${r.statusCode}`)));
    ws.on('error', rej);
  }).catch((e) => record('Terminal WS', 'WebSocket /ws/term abre com o token', 'falha', e.message));
  ws.on('message', (m, isBin) => {
    if (isBin) {
      binBytes += m.length;
      bin += m.toString('utf8');
    } else {
      try {
        msgs.push(JSON.parse(m.toString()));
      } catch {}
    }
  });
  await sleep(2500);
  const sizeInicial = msgs.find((m) => m.t === 'size');
  record('Terminal WS', 'WebSocket envia {t:size} e a tela (bytes binários)', sizeInicial && binBytes > 0 ? 'ok' : 'falha', `size=${JSON.stringify(sizeInicial)}, ${binBytes} bytes de tela`);
  ws.send(JSON.stringify({ t: 'r', c: 100, r: 30 }));
  await sleep(2000);
  const sizeNovo = [...msgs].reverse().find((m) => m.t === 'size');
  record('Terminal WS', 'mensagem {t:r,c,r} redimensiona o terminal', sizeNovo?.c === 100 && sizeNovo?.r === 30 ? 'ok' : 'falha', `após resize: ${JSON.stringify(sizeNovo)}`);
  ws.send(JSON.stringify({ t: 'i', d: 'func-teste-digitado-ws' }));
  await sleep(2500);
  const sTerm = await screen(A);
  record('Terminal WS', 'entrada {t:i,d} chega ao agente (aparece no campo de digitação)', sTerm.text.includes('func-teste-digitado-ws') ? 'ok' : 'falha', sTerm.text.includes('func-teste-digitado-ws') ? 'texto digitado visto na tela do agente' : 'texto não apareceu na tela');
  ws.close();

  // WS sem token e de agente inexistente
  const wsSem = openWs(`/ws/term/${encodeURIComponent(A)}`, { query: false });
  const wsSemR = await new Promise((res) => {
    wsSem.on('unexpected-response', (_q, r) => res(r.statusCode));
    wsSem.on('open', () => res('abriu'));
    wsSem.on('error', (e) => res(`erro: ${e.message}`));
  });
  try { wsSem.close(); } catch {}
  record('Terminal WS', 'WebSocket /ws/term sem token da Fábrica é recusado', typeof wsSemR === 'number' && wsSemR === 403 ? 'ok' : 'falha', `resposta do upgrade: ${wsSemR} (esperado 403)`);
  const wsNo = openWs('/ws/term/func-teste-inexistente-0000');
  const wsNoR = await new Promise((res) => {
    wsNo.on('unexpected-response', (_q, r) => res(r.statusCode));
    wsNo.on('open', () => res('abriu'));
    wsNo.on('error', (e) => res(`erro: ${e.message}`));
  });
  try { wsNo.close(); } catch {}
  record('Terminal WS', 'WebSocket de agente inexistente responde 404', wsNoR === 404 ? 'ok' : 'falha', `upgrade: ${wsNoR}`);

  // 14) eventos: snapshot do /ws/events traz o agente
  const ev0 = openWs('/ws/events');
  const snap = await new Promise((res) => {
    const t = setTimeout(() => res(null), 8000);
    ev0.on('message', (m) => {
      const x = JSON.parse(m.toString());
      if (x.type === 'snapshot') {
        clearTimeout(t);
        res(x);
      }
    });
    ev0.on('error', () => res(null));
  });
  try { ev0.close(); } catch {}
  const noSnap = snap?.agents?.some((a) => a.key === A);
  record('Eventos', 'WebSocket /ws/events entrega snapshot com o agente', noSnap ? 'ok' : 'falha', snap ? `${snap.agents.length} agentes, ${snap.teams.length} times, agente presente=${noSnap}` : 'sem snapshot em 8 s');

  // 15) Open no cmux (não existe no container) e foco
  const oc = await api('POST', `/api/agents/${encodeURIComponent(A)}/open-cmux`);
  record('Outras rotas', 'POST /open-cmux num agente da Fábrica no Apps (cmux inexistente)', oc.status >= 400 || oc.body?.ok === false ? 'ok' : 'parcial', `HTTP ${oc.status}: ${JSON.stringify(oc.body).slice(0, 160)}`);

  // 16) tela com e sem scrollback
  const scr = await api('GET', `/api/agents/${encodeURIComponent(A)}/screen`);
  record('Agente · ciclo', 'GET /screen devolve o texto da tela (via tmux/pty)', scr.status === 200 && typeof scr.body?.text === 'string' ? 'ok' : 'falha', `HTTP ${scr.status}, via=${scr.body?.via}, ${scr.body?.text?.length} caracteres`);

  // 17) kill e forget
  const k = await api('POST', `/api/agents/${encodeURIComponent(A)}/kill`);
  await sleep(2500);
  const agK = await findAgent(A);
  record('Agente · ciclo', 'POST /kill encerra a sessão (agente vira "ended")', k.status === 200 && agK?.state === 'ended' ? 'ok' : (k.status === 200 ? 'parcial' : 'falha'), `HTTP ${k.status}; estado=${agK?.state ?? 'sumiu'}`);
  const f = await api('POST', `/api/agents/${encodeURIComponent(A)}/forget`);
  const agF = await findAgent(A);
  record('Agente · ciclo', 'POST /forget remove o agente da lista', f.status === 200 && !agF ? 'ok' : 'falha', `HTTP ${f.status}; ainda listado=${Boolean(agF)}`);
  A = null;
} catch (err) {
  record('Agente · ciclo', 'execução do cenário A', 'falha', `erro: ${err.message}`);
} finally {
  await encerrar(A);
}

// ================= Agente B: exit (sessão encerrada pelo /exit) =================
let B = null;
try {
  const c = await criar('func-teste-saida', { prompt: 'Responda só: OK-B' });
  B = c.key;
  const r = await waitScreen(B, /OK-B/, 120_000);
  record('Agente · ciclo', 'agente B responde antes do /exit', r.ok ? 'ok' : 'falha', r.ok ? `"OK-B" em ${r.s}s` : 'sem resposta');
  const ex = await api('POST', `/api/agents/${encodeURIComponent(B)}/exit`);
  await sleep(3000);
  const agB = await findAgent(B);
  record('Agente · ciclo', 'POST /exit encerra a sessão do agente', ex.status === 200 && agB?.state === 'ended' ? 'ok' : (ex.status === 200 ? 'parcial' : 'falha'), `HTTP ${ex.status}; estado=${agB?.state ?? 'sumiu'}`);
  const scrE = await api('GET', `/api/agents/${encodeURIComponent(B)}/screen`);
  record('Agente · ciclo', 'tela de agente encerrado continua legível', scrE.status === 200 ? 'ok' : 'falha', `HTTP ${scrE.status}`);
  const fb = await api('POST', `/api/agents/${encodeURIComponent(B)}/forget`);
  record('Agente · ciclo', 'forget do agente encerrado (B)', fb.status === 200 ? 'ok' : 'falha', `HTTP ${fb.status}`);
  B = null;
} catch (err) {
  record('Agente · ciclo', 'execução do cenário B', 'falha', `erro: ${err.message}`);
} finally {
  await encerrar(B);
}

// ================= Agente C: papel predefinido (roles) =================
let C = null;
try {
  const roles = await api('GET', '/api/roles');
  const tl = (roles.body ?? []).find((x) => x.id === 'tech-lead');
  const c = await criar('func-teste-papel', { role: 'tech-lead', prompt: 'Responda só: PAPEL-OK' });
  C = c.key;
  const ag = c.r.status === 201 ? await findAgent(C) : null;
  record('Papéis', 'criar agente com o papel predefinido tech-lead', c.r.status === 201 && ag?.roleTitle === tl?.title && ag?.emoji === tl?.emoji ? 'ok' : 'falha', `HTTP ${c.r.status}; role=${ag?.role}, título=${ag?.roleTitle}, emoji=${ag?.emoji}`);
  const r = await waitScreen(C, /PAPEL-OK/, 120_000);
  record('Papéis', 'agente com papel responde', r.ok ? 'ok' : 'falha', r.ok ? `"PAPEL-OK" em ${r.s}s` : 'sem resposta');
  saveEvidence('02-papel-tela.txt', (r.value?.text ?? '') + '\n');
  // Papel customizado: título + missão, sem preset
  const cu = await criar('func-teste-custom', { roleTitle: 'Confeiteiro', mission: 'Doces e bolos.', emoji: '🍰', prompt: 'Responda só: CUSTOM-OK' });
  const ag2 = cu.r.status === 201 ? await findAgent(cu.key) : null;
  record('Papéis', 'papel customizado (título + missão) vira papel "custom"', cu.r.status === 201 && ag2?.role === 'custom' ? 'ok' : 'falha', `HTTP ${cu.r.status}; role=${ag2?.role}, título=${ag2?.roleTitle}`);
  await encerrar(cu.key);
  await encerrar(C);
  C = null;
} catch (err) {
  record('Papéis', 'execução do cenário de papéis', 'falha', `erro: ${err.message}`);
} finally {
  await encerrar(C);
}

// ---------- validações do formulário de agente (sem criar nada) ----------
{
  const nomeTamanho = await api('POST', '/api/agents', { body: { name: '   ', cwd: '/tmp' } });
  record('Agente · validações', 'nome só com espaços é recusado (400)', nomeTamanho.status === 400 ? 'ok' : 'falha', `HTTP ${nomeTamanho.status}`);
}

// ---------- verificação final: nada com o prefixo sobrou ----------
{
  const lr = await api('GET', '/api/agents');
  const restantes = Array.isArray(lr.body) ? lr.body : [];
  const meus = restantes.filter((a) => created.includes(a.key));
  record('Limpeza', 'nenhum agente criado por este teste sobrou na lista', Array.isArray(lr.body) && meus.length === 0 ? 'ok' : 'falha', Array.isArray(lr.body) ? (meus.length ? meus.map((a) => a.key).join(', ') : 'ok') : `HTTP ${lr.status}`);
}
console.log('--- 02-agente concluído');
