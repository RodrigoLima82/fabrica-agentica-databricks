// Interrupção numa resposta longa, em agente novo (sem a sessão contaminada da troca de modelo).
import { auth, api, record, saveEvidence, screen, waitScreen, waitFor, sleep, tname, stamp, HAIKU, tailOf, findAgent, limparAgente } from './lib.mjs';

await auth();
const T = stamp();
let K = null;
try {
  const c = await api('POST', '/api/agents', { body: { name: tname(`func-teste-interr-${T}`), cwd: '/tmp', model: HAIKU, permissionMode: 'default' } });
  K = c.body?.id ?? null;
  if (c.status !== 201) throw new Error(`criar: HTTP ${c.status}`);
  await waitFor(async () => /╭|shortcuts/.test((await screen(K)).text), 90_000, 2000);
  await sleep(2000);
  const longo = 'Escreva 40 parágrafos numerados, cada um com pelo menos 80 palavras, contando a história de uma fábrica que produz nuvens.';
  await api('POST', `/api/agents/${encodeURIComponent(K)}/prompt`, { body: { text: longo } });
  const estados = [];
  const emCurso = await waitFor(async () => {
    const x = await findAgent(K);
    estados.push(x?.state);
    return x?.state === 'working' ? x : null;
  }, 30_000, 500);
  await sleep(3000);
  const telaAntes = (await screen(K)).text;
  const antes = await findAgent(K);
  const it = await api('POST', `/api/agents/${encodeURIComponent(K)}/interrupt`);
  const visto = await waitFor(async () => {
    const s = await screen(K);
    return /interrupted|interromp/i.test(s.text) ? s : null;
  }, 20_000, 1000);
  await sleep(2500);
  const depois = await findAgent(K);
  const telaDepois = (await screen(K)).text;
  saveEvidence('02c-interrupcao-antes.txt', telaAntes);
  saveEvidence('02c-interrupcao-depois.txt', telaDepois);
  const ok = emCurso.ok && it.status === 200 && visto.ok;
  record(
    'Agente · ciclo',
    'POST /interrupt interrompe uma resposta em andamento',
    ok ? 'ok' : (emCurso.ok ? 'falha' : 'parcial'),
    `estados vistos: ${[...new Set(estados)].join(', ')}; "working" antes=${emCurso.ok}; estado 3 s depois do pedido=${antes?.state}; HTTP ${it.status}; marca de interrupção na tela=${visto.ok}; estado depois=${depois?.state}\n${tailOf(telaDepois, 8)}`,
  );
} catch (err) {
  record('Agente · ciclo', 'POST /interrupt interrompe uma resposta em andamento', 'falha', `erro: ${err.message}`);
} finally {
  await limparAgente(K);
}
console.log('--- 02c concluído');
