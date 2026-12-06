// Revalidação (a rodada 03 tinha marcadores que apareciam no próprio prompt):
// 1) a ferramenta de escrita execute_sql é de fato chamada e negada (SELECT 2, sem alterar nada);
// 2) qual modo de permissão está valendo de verdade (linha defaultMode das configurações do Claude no container).
import { auth, api, record, saveEvidence, screen, waitFor, sleep, tname, stamp, HAIKU, tailOf, limparAgente } from './lib.mjs';

await auth();
const T = stamp();
let K = null;
const pedeDialogo = (t) => /Do you want|proceed\?|Esc to cancel/i.test(t.split('\n').slice(-25).join('\n'));
try {
  const c = await api('POST', '/api/agents', { body: { name: tname(`func-teste-mcp2-${T}`), cwd: '/tmp', model: HAIKU, permissionMode: 'default' } });
  K = c.body?.id ?? null;
  if (c.status !== 201) throw new Error(`criar: HTTP ${c.status}`);
  await waitFor(async () => /╭|shortcuts/.test((await screen(K)).text), 90_000, 2000);
  await sleep(2000);

  // 1) escrita: forçar a chamada, sem palavras de resultado no próprio pedido
  await api('POST', `/api/agents/${encodeURIComponent(K)}/prompt`, { body: { text: 'Chame a ferramenta execute_sql do MCP databricks-sql com a consulta SELECT 2. Depois, em uma frase, diga o que aconteceu com a chamada.' } });
  const t0 = Date.now();
  let tela = '';
  let dialogo = false;
  await waitFor(async () => {
    tela = (await screen(K)).text;
    if (pedeDialogo(tela)) dialogo = true;
    const depois = tela.split(/❯ Chame a ferramenta/).pop() ?? '';
    return dialogo || (/Called databricks-sql|Called execute_sql|execute_sql/i.test(depois) && /●/.test(depois.split('✻').pop() ?? '') ) || Date.now() - t0 > 60_000 ? tela : null;
  }, 70_000, 2000);
  tela = (await screen(K)).text;
  saveEvidence('03b-escrita-tela.txt', tela);
  const depois = tela.split(/❯ Chame a ferramenta/).pop() ?? '';
  const chamou = /execute_sql/i.test(depois) && /Called|Calling|●/.test(depois);
  const negou = /denied|negad|not allowed|não (foi )?permitid|não está (liberad|permitid)|not permitted|rejected|não pode|sem permiss/i.test(depois);
  const executou = /\|\s*\w+|\b2\b.*rows?|resultado\s*:\s*2/i.test(depois) && !negou;
  if (dialogo) {
    record('MCP', 'execute_sql (escrita) pede permissão em vez de rodar', 'parcial', `apareceu diálogo de permissão para a ferramenta de escrita\n${tailOf(tela, 10)}`);
    await api('POST', `/api/agents/${encodeURIComponent(K)}/interrupt`);
  } else {
    record(
      'MCP',
      'ferramenta de escrita execute_sql é chamada e negada (deny list)',
      chamou && negou && !executou ? 'ok' : 'falha',
      `chamou execute_sql=${chamou}; resposta indica negação=${negou}; executou=${executou}\n${tailOf(depois, 12)}`,
    );
  }
  await sleep(1500);

  // 2) modo de permissão efetivo: a linha defaultMode das configurações (só essa linha é impressa)
  await api('POST', `/api/agents/${encodeURIComponent(K)}/prompt`, { body: { text: "Rode no Bash exatamente: grep -o '\"defaultMode\"[^,}]*' \"$HOME/.claude/settings.json\" ; echo FIM-GREP. Depois responda só com a linha que o grep mostrou, ou SEM-LINHA se não mostrou nada." } });
  await waitFor(async () => /FIM-GREP|SEM-LINHA/.test((await screen(K)).text.split(/❯ Rode no Bash/).pop() ?? '') && !/Do you want/.test((await screen(K)).text.split(/❯ Rode no Bash/).pop() ?? '') ? true : null, 120_000, 2000);
  const tela2 = (await screen(K)).text;
  saveEvidence('03b-modo-tela.txt', tela2);
  const depois2 = tela2.split(/❯ Rode no Bash/).pop() ?? '';
  const modo = (depois2.match(/"defaultMode"\s*:\s*"[^"]+"/) ?? [])[0];
  record(
    'Agente · modos',
    'modo de permissão efetivo do agente (permissionMode default) nas configurações do container',
    modo ? 'parcial' : 'parcial',
    `${modo ? `configuração: ${modo}` : 'sem chave defaultMode nas configurações do usuário'}; rodapé mostra "auto mode on" em agentes com permissionMode default\n${tailOf(depois2, 8)}`,
    { observacao: 'confirmar se o rodapé "auto mode on" indica que o modo auto está valendo' },
  );
} catch (err) {
  record('MCP', 'revalidação de escrita e modo de permissão', 'falha', `erro: ${err.message}`);
} finally {
  await limparAgente(K);
}
console.log('--- 03b concluído');
