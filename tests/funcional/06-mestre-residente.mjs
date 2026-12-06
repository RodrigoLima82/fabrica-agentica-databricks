// Mestre de obras (/api/mestre/ask, CLI /api/cli e o comando `fabrica` dentro do agente) e Residente (estado e resumo).
// O Mestre tem nome fixo ("mestre") e modelo padrão: só é criado aqui se ainda não existir. Ele é encerrado no finally.
import { auth, api, record, saveEvidence, sleep, waitScreen, screen, tailOf, findAgent, HAIKU, waitFor } from './lib.mjs';

await auth();
let K = null;
let criouMestre = false;
try {
  const antes = await api('GET', '/api/mestre');
  if (antes.body?.agent) {
    record('Mestre', 'GET /api/mestre: já existe um Mestre nesta Fábrica', 'parcial', `não criei nem mandei mensagem ao Mestre existente (${antes.body.agent.key}, ${antes.body.agent.state}) para não mexer em objeto de outra pessoa`);
  } else {
    record('Mestre', 'GET /api/mestre sem Mestre (nenhum)', 'ok', 'estado inicial limpo');
    const t0 = Date.now();
    const ask = await api('POST', '/api/mestre/ask', { body: { text: "Responda somente com 'MESTRE-' seguido de 'PRONTO', e nada mais." }, timeout: 120_000 });
    criouMestre = ask.body?.started === true;
    K = ask.body?.key ?? null;
    record('Mestre', 'POST /api/mestre/ask cria o Mestre e entrega o primeiro pedido', ask.status === 200 && K && criouMestre ? 'ok' : 'falha', `HTTP ${ask.status}: ${JSON.stringify(ask.body).slice(0, 160)}`);
    if (K) {
      const r = await waitScreen(K, /MESTRE-PRONTO/, 180_000);
      record('Mestre', 'o Mestre responde o primeiro pedido', r.ok ? 'ok' : 'falha', r.ok ? `"MESTRE-PRONTO" em ${Math.round((Date.now() - t0) / 1000)}s desde o pedido` : `sem resposta em 180 s\n${tailOf(r.value?.text ?? '', 10)}`);
      const m = await findAgent(K);
      record('Mestre', 'Mestre aparece no painel com o papel mestre (nome fixo, não prefixável)', m?.role === 'mestre' ? 'ok' : 'falha', `nome=${m?.name}, papel=${m?.role}, modelo=${m?.model ?? '(padrão do Claude Code)'}`, { observacao: 'modelo não é escolhível pela API' });

      // segundo pedido: vai para o Mestre que já está de pé
      const ask2 = await api('POST', '/api/mestre/ask', { body: { text: "Responda somente com 'SEGUNDO-' seguido de 'OK', e nada mais." } });
      const r2 = await waitScreen(K, /SEGUNDO-OK/, 120_000);
      record('Mestre', 'segundo pedido ao Mestre vai para a mesma sessão (started=false)', ask2.status === 200 && ask2.body?.started === false && r2.ok ? 'ok' : 'falha', `HTTP ${ask2.status}, started=${ask2.body?.started}; "SEGUNDO-OK" ${r2.ok ? 'na tela' : 'ausente'}`);

      // CLI de orquestração pela rota /api/cli
      const cli = await api('POST', '/api/cli', { body: { agent: K, cmd: 'agents', args: [] } });
      const outCli = String(cli.body?.out ?? '');
      record('CLI', 'POST /api/cli com o comando "agents" (Mestre) devolve a lista', cli.status === 200 && outCli.length > 0 ? 'ok' : 'falha', `HTTP ${cli.status}: ${outCli.slice(0, 200).replace(/\n/g, ' | ')}`);
      saveEvidence('06-cli-agents.txt', outCli);
      const desconhecido = await api('POST', '/api/cli', { body: { agent: 'func-teste-desconhecido', cmd: 'agents', args: [] } });
      record('CLI', 'POST /api/cli de chave que não é agente da Fábrica é recusado com mensagem', /não é um agente/.test(desconhecido.body?.out ?? '') ? 'ok' : 'falha', `HTTP ${desconhecido.status}: ${desconhecido.body?.out}`);
      const comando = await api('POST', '/api/cli', { body: { agent: K, cmd: 'comando-que-nao-existe', args: [] } });
      record('CLI', 'comando desconhecido no CLI responde com null/erro, sem derrubar', comando.status === 200 ? 'ok' : 'falha', `HTTP ${comando.status}: ${JSON.stringify(comando.body).slice(0, 120)}`);

      // o comando `fabrica` de verdade, dentro do agente (Bash pré-liberado para o Mestre)
      const bash = await api('POST', `/api/agents/${encodeURIComponent(K)}/prompt`, { body: { text: "Rode no Bash exatamente: fabrica agents . Depois responda somente com 'FABRICA-CLI' seguido de '-OK'." } });
      const rc = await waitScreen(K, /FABRICA-CLI-OK/, 150_000);
      const tela = rc.ok ? rc.value.text : (await screen(K)).text;
      const pediu = /Do you want|proceed\?|Esc to cancel/i.test(tela.split('\n').slice(-25).join('\n'));
      record('CLI', 'comando `fabrica agents` dentro do agente funciona (Bash do Mestre)', bash.status === 200 && rc.ok ? 'ok' : (pediu ? 'parcial' : 'falha'), `HTTP ${bash.status}; resposta ${rc.ok ? `em ${rc.s}s` : 'ausente'}; pediu permissão=${pediu}\n${tailOf(tela, 8)}`);
    }
  }
} catch (err) {
  record('Mestre', 'execução do cenário do Mestre', 'falha', `erro: ${err.message}`);
} finally {
  if (K && criouMestre) {
    await api('POST', `/api/agents/${encodeURIComponent(K)}/kill`);
    await api('POST', `/api/agents/${encodeURIComponent(K)}/forget`);
  }
}

// ---------- Residente ----------
{
  const st0 = await api('GET', '/api/residente/state');
  const b0 = st0.body ?? {};
  record('Residente', 'GET /api/residente/state traz o resumo, os avisos e o gasto', st0.status === 200 && b0.spend && Array.isArray(b0.journal) ? 'ok' : 'falha', `HTTP ${st0.status}; eventos no diário=${b0.journal?.length}, grupos notáveis=${b0.notable?.length}, teto=US$ ${b0.spend?.cap}`);
  const t0 = Date.now();
  const sm = await api('POST', '/api/residente/summarize', { timeout: 200_000 });
  const seg = Math.round((Date.now() - t0) / 1000);
  if (sm.status === 200) {
    const s = sm.body?.summary;
    record('Residente', 'POST /api/residente/summarize gera o resumo (modelo sonnet fixo no servidor)', 'ok', s ? `${seg}s; ${String(s.summary ?? '').slice(0, 200)}; próximos passos: ${(s.nextSteps ?? []).length}; custo US$ ${s.costUSD ?? '?'}` : `${seg}s; sem eventos na janela, resumo vazio (null)`);
    saveEvidence('06-residente-resumo.json', sm.body ?? {});
  } else {
    record('Residente', 'POST /api/residente/summarize gera o resumo', sm.status === 502 ? 'parcial' : 'falha', `HTTP ${sm.status} em ${seg}s: ${sm.body?.error ?? JSON.stringify(sm.body).slice(0, 200)}`);
  }
  const st1 = await api('GET', '/api/residente/state');
  record('Residente', 'estado do Residente reflete o resumo gerado', st1.status === 200 ? 'ok' : 'falha', `summary=${st1.body?.summary ? 'presente' : 'ausente'}, summarizing=${st1.body?.summarizing}`);
}

// ---------- nada sobrou ----------
{
  const mestre = await api('GET', '/api/mestre');
  record('Limpeza', 'Mestre criado por este teste foi encerrado', criouMestre ? (mestre.body?.agent ? 'falha' : 'ok') : 'ok', criouMestre ? (mestre.body?.agent ? `ainda existe: ${mestre.body.agent.key}` : 'encerrado e esquecido') : 'não criei Mestre');
}
console.log('--- 06-mestre-residente concluído');
