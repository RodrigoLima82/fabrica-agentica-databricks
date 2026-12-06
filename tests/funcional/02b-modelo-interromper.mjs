// Diagnóstico focado (substitui os dois itens da rodada 02 que dependiam de suposições):
// 1) troca de modelo via POST /model e se a sessão realmente muda (tela e resposta);
// 2) interrupção (Escape) numa resposta longa que está em andamento.
// Os nomes dos itens são os mesmos da rodada 02, para que este registro os substitua.
import { auth, api, record, saveEvidence, screen, waitScreen, waitFor, sleep, tname, stamp, HAIKU, SONNET, tailOf, findAgent, limparAgente } from './lib.mjs';

await auth();
const T = stamp();
let K = null;
try {
  const c = await api('POST', '/api/agents', { body: { name: tname(`func-teste-modelo-${T}`), cwd: '/tmp', model: HAIKU, permissionMode: 'default', prompt: 'Responda só: 1' } });
  K = c.body?.id ?? null;
  if (c.status !== 201) throw new Error(`criar: HTTP ${c.status}`);
  const pr = await waitScreen(K, /\b1\b/, 120_000);
  if (!pr.ok) throw new Error('agente não respondeu ao primeiro pedido');

  // ---------- 1) troca de modelo ----------
  const sw = await api('POST', `/api/agents/${encodeURIComponent(K)}/model`, { body: { model: SONNET } });
  await sleep(8000);
  const p2 = await api('POST', `/api/agents/${encodeURIComponent(K)}/prompt`, { body: { text: "Responda somente com 'MODELO-' seguido de 'OK-9', e nada mais." } });
  const r2 = await waitScreen(K, /MODELO-OK-9/, 120_000);
  const tela = (await screen(K)).text;
  saveEvidence('02b-troca-modelo.txt', tela);
  const erroModelo = /model not changed|API error/i.test(tela);
  const headerSonnet = /Sonnet/.test(tela);
  const ag = await findAgent(K);
  record(
    'Modelos',
    `POST /model troca para ${SONNET} e a sessão responde`,
    sw.status === 200 && r2.ok && !erroModelo ? 'ok' : 'falha',
    `HTTP ${sw.status} (a rota responde ok mesmo assim); resposta MODELO-OK-9 ${r2.ok ? 'chegou' : 'não chegou'}; tela com "model not changed"=${erroModelo}`,
  );
  record(
    'Modelos',
    'a tela do agente mostra o modelo sonnet depois da troca',
    headerSonnet && !erroModelo ? 'ok' : 'falha',
    `cabeçalho ainda diz Haiku=${/Haiku/.test(tela)}; sonnet na tela=${headerSonnet}; modelo no painel=${ag?.model}`,
  );
  if (erroModelo) {
    const m = tela.match(/API error[^\n]*\n?[^\n]*/);
    record('Modelos', 'erro registrado ao trocar de modelo', 'falha', (m?.[0] ?? '').replace(/\s+/g, ' ').slice(0, 300), { severidade: 'média' });
  }
  // volta ao haiku para o resto ficar barato
  await api('POST', `/api/agents/${encodeURIComponent(K)}/model`, { body: { model: HAIKU } });
  await sleep(4000);

  // ---------- 2) interrupção numa resposta longa ----------
  const longo = 'Escreva um conto de pelo menos 1500 palavras sobre uma fábrica que produz nuvens, com muitos parágrafos.';
  await api('POST', `/api/agents/${encodeURIComponent(K)}/prompt`, { body: { text: longo } });
  const estados = [];
  const emCurso = await waitFor(async () => {
    const x = await findAgent(K);
    estados.push(x?.state);
    return x?.state === 'working' ? x : null;
  }, 25_000, 700);
  await sleep(2500);
  const antes = await findAgent(K);
  const it = await api('POST', `/api/agents/${encodeURIComponent(K)}/interrupt`);
  const visto = await waitFor(async () => {
    const s = await screen(K);
    return /interrupted|interromp/i.test(s.text) ? s : null;
  }, 20_000, 1000);
  await sleep(2000);
  const depois = await findAgent(K);
  const telaInt = (await screen(K)).text;
  saveEvidence('02b-interrupcao.txt', telaInt);
  const ok = emCurso.ok && it.status === 200 && visto.ok;
  record(
    'Agente · ciclo',
    'POST /interrupt interrompe uma resposta em andamento',
    ok ? 'ok' : (emCurso.ok ? 'falha' : 'parcial'),
    `estados vistos: ${[...new Set(estados)].join(', ')}; "working" antes=${emCurso.ok}; estado 2,5 s depois=${antes?.state}; HTTP ${it.status}; marca de interrupção na tela=${visto.ok}; estado depois=${depois?.state}\n${tailOf(telaInt, 8)}`,
  );
} catch (err) {
  record('Agente · ciclo', 'diagnóstico de modelo e interrupção', 'falha', `erro: ${err.message}`);
} finally {
  await limparAgente(K);
}
console.log('--- 02b concluído');
