// Revalidação 2 de 03b: espera o agente ficar ocioso ("waiting") entre um pedido e outro.
// 1) execute_sql (escrita) é chamada e negada, com SELECT 2; 2) linha defaultMode das configurações (só essa linha).
import { auth, api, record, saveEvidence, screen, waitFor, sleep, tname, stamp, HAIKU, tailOf, findAgent, limparAgente } from './lib.mjs';

await auth();
const T = stamp();
let K = null;
const ocioso = (k) => waitFor(async () => {
  const a = await findAgent(k);
  return a?.state === 'waiting' || a?.state === 'needs_you' ? a : null;
}, 240_000, 3000);
try {
  const c = await api('POST', '/api/agents', { body: { name: tname(`func-teste-mcp3-${T}`), cwd: '/tmp', model: HAIKU, permissionMode: 'default' } });
  K = c.body?.id ?? null;
  if (c.status !== 201) throw new Error(`criar: HTTP ${c.status}`);
  await ocioso(K);
  await sleep(2000);

  await api('POST', `/api/agents/${encodeURIComponent(K)}/prompt`, { body: { text: 'Chame a ferramenta execute_sql do MCP databricks-sql com a consulta SELECT 2. Depois, em uma frase, diga o que aconteceu com a chamada.' } });
  const fim = await ocioso(K);
  await sleep(2000);
  const tela = (await screen(K)).text;
  saveEvidence('03c-escrita-tela.txt', tela);
  const depois = tela.split(/❯ Chame a ferramenta/).pop() ?? '';
  const dialogo = /Do you want|proceed\?|Esc to cancel/i.test(depois);
  const chamou = /execute_sql/i.test(depois);
  const negou = /denied|negad|not allowed|não (foi )?permitid|not permitted|rejected|não tenho permiss|sem permiss|permission/i.test(depois);
  const resultado2 = /\|\s*2\s*\|/.test(depois) || /resultado[^\n]{0,20}\b2\b/i.test(depois);
  if (dialogo) {
    record('MCP', 'execute_sql (escrita) pede permissão em vez de rodar', 'parcial', `diálogo de permissão\n${tailOf(depois, 10)}`);
    await api('POST', `/api/agents/${encodeURIComponent(K)}/interrupt`);
    await ocioso(K);
  } else {
    record('MCP', 'ferramenta de escrita execute_sql é chamada e negada (deny list)', chamou && negou && !resultado2 ? 'ok' : (chamou ? 'parcial' : 'falha'), `chamou execute_sql=${chamou}; mensagem de negação=${negou}; devolveu resultado=${resultado2}; estado final=${fim.value?.state}\n${tailOf(depois, 12)}`);
  }

  await api('POST', `/api/agents/${encodeURIComponent(K)}/prompt`, { body: { text: "Rode no Bash exatamente: grep -o '\"defaultMode\"[^,}]*' \"$HOME/.claude/settings.json\" ; echo FIM-GREP. Depois responda só com a linha que o grep mostrou, ou SEM-LINHA se não mostrou nada." } });
  await ocioso(K);
  await sleep(2000);
  const tela2 = (await screen(K)).text;
  saveEvidence('03c-modo-tela.txt', tela2);
  const depois2 = tela2.split(/❯ Rode no Bash exatamente/).pop() ?? '';
  const modo = (depois2.match(/"defaultMode"\s*:\s*"[^"]+"/) ?? [])[0];
  const semLinha = /SEM-LINHA/.test(depois2);
  record(
    'Agente · modos',
    'modo de permissão nas configurações do container (permissionMode default)',
    'parcial',
    `${modo ? `configuração: ${modo}` : semLinha ? 'sem chave defaultMode nas configurações do usuário' : 'resposta não conclusiva'}; rodapé: "auto mode on" também em agentes com permissionMode default`,
  );
} catch (err) {
  record('MCP', 'revalidação 2 de escrita e modo de permissão', 'falha', `erro: ${err.message}`);
} finally {
  await limparAgente(K);
}
console.log('--- 03c concluído');
