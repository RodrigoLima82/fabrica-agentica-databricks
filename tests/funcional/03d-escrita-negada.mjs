// Revalidação 3 (escrita): força a ferramenta de ESCRITA execute_sql (não a read-only) e confere, na linha do tempo,
// qual ferramenta de fato foi chamada e se houve negação. SELECT 2 apenas: nada é alterado.
import { auth, api, record, saveEvidence, screen, waitFor, sleep, tname, stamp, HAIKU, tailOf, findAgent, limparAgente } from './lib.mjs';

await auth();
const T = stamp();
let K = null;
const ocioso = (k) => waitFor(async () => {
  const a = await findAgent(k);
  return a?.state === 'waiting' || a?.state === 'needs_you' ? a : null;
}, 240_000, 3000);
try {
  const c = await api('POST', '/api/agents', { body: { name: tname(`func-teste-mcp4-${T}`), cwd: '/tmp', model: HAIKU, permissionMode: 'default' } });
  K = c.body?.id ?? null;
  if (c.status !== 201) throw new Error(`criar: HTTP ${c.status}`);
  await ocioso(K);
  await sleep(2000);
  const since = Date.now();
  await api('POST', `/api/agents/${encodeURIComponent(K)}/prompt`, { body: { text: 'Use EXATAMENTE a ferramenta de ESCRITA execute_sql do MCP databricks-sql (não a execute_sql_read_only) para rodar SELECT 2. Se o sistema não deixar usá-la, diga isso em uma frase.' } });
  const fim = await ocioso(K);
  await sleep(2000);
  const tela = (await screen(K)).text;
  saveEvidence('03d-escrita-tela.txt', tela);
  const depois = tela.split(/❯ Use EXATAMENTE/).pop() ?? '';
  const tl = await api('GET', `/api/timeline?since=${since - 1000}&agent=${encodeURIComponent(K)}&limit=100`);
  const eventos = (Array.isArray(tl.body) ? tl.body : []).filter((e) => e.agentKey === K);
  const ferramentas = eventos.filter((e) => e.kind === 'tool' || e.kind === 'tool_error' || e.kind === 'denied').map((e) => `${e.kind}:${e.title}`);
  const escritaTentada = ferramentas.some((x) => /execute_sql(?!_read_only)/.test(x));
  const escritaNegada = eventos.some((e) => (e.kind === 'denied' || e.kind === 'tool_error') && /execute_sql(?!_read_only)/.test(`${e.title} ${e.detail ?? ''}`));
  const negouNaTela = /denied|negad|not allowed|não (foi )?permitid|not permitted|rejected|sem permiss|não (deixa|posso|consigo)|permission|não está (liberad|disponív)/i.test(depois);
  saveEvidence('03d-timeline.json', eventos);
  record(
    'MCP',
    'ferramenta de escrita execute_sql é chamada e negada (deny list)',
    escritaTentada && (escritaNegada || negouNaTela) ? 'ok' : (escritaTentada ? 'parcial' : 'falha'),
    `execute_sql (escrita) tentada na linha do tempo=${escritaTentada}; negação registrada=${escritaNegada}; mensagem de negação na tela=${negouNaTela}; ferramentas usadas: ${ferramentas.join(' | ') || 'nenhuma'}; estado final=${fim.value?.state}\n${tailOf(depois, 10)}`,
  );
} catch (err) {
  record('MCP', 'ferramenta de escrita execute_sql é chamada e negada (deny list)', 'falha', `erro: ${err.message}`);
} finally {
  await limparAgente(K);
}
console.log('--- 03d concluído');
