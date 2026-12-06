// MCP do gateway e do databricks-sql, CLI do databricks dentro do agente, e uma tentativa (única) com permissionMode auto.
// Só leituras: SELECT 1+1 (read-only) e listar calendários. A ferramenta de escrita (execute_sql) é tentada só para ver se é negada,
// com SELECT 2 (não altera nada). Nada é enviado, criado ou alterado.
import { auth, api, record, saveEvidence, screen, waitScreen, waitFor, sleep, openWs, tname, stamp, HAIKU, me, tailOf, findAgent } from './lib.mjs';

await auth();
const T = stamp();
const KEY_RE = /(Do you want|proceed\?|Allow|Permitir|permitir|Yes, and don|prefer not|don't ask again|Esc to cancel)/i;

function esc(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function criar(base, extra = {}) {
  const r = await api('POST', '/api/agents', { body: { name: tname(`${base}-${T}`), cwd: '/tmp', model: HAIKU, permissionMode: 'default', ...extra } });
  return { r, key: r.body?.id };
}

async function pronto(key, ms = 90_000) {
  return waitFor(async () => {
    const s = await screen(key);
    return /╭|shortcuts|Welcome|Claude Code/.test(s.text) ? s : null;
  }, ms, 2000);
}

async function prompt(key, text) {
  return api('POST', `/api/agents/${encodeURIComponent(key)}/prompt`, { body: { text } });
}

/** Abre o terminal do agente (para aprovar um diálogo de permissão com Enter). */
function abrirTerminal(key) {
  const ws = openWs(`/ws/term/${encodeURIComponent(key)}`);
  return new Promise((res, rej) => {
    ws.on('open', () => res(ws));
    ws.on('error', rej);
    ws.on('unexpected-response', (_q, r) => rej(new Error(`HTTP ${r.statusCode}`)));
  });
}

let K = null;
let ws = null;
try {
  // ---------- criar o agente e esperar a sessão ficar pronta ----------
  const c = await criar('func-teste-mcp');
  K = c.key;
  if (c.r.status !== 201) throw new Error(`criar agente: HTTP ${c.r.status}`);
  const p = await pronto(K);
  record('MCP', 'agente de teste de MCP sobe (sem prompt inicial)', p.ok ? 'ok' : 'falha', p.ok ? `pronto em ${p.s}s` : 'a tela não ficou pronta em 90 s');
  await sleep(3000);

  // ---------- servidores MCP vistos pelo agente (/mcp) ----------
  await prompt(K, '/mcp');
  await sleep(7000);
  const mcpTela = (await screen(K)).text;
  saveEvidence('03-mcp-lista.txt', mcpTela);
  const servidores = ['databricks-sql', 'google_calendar', 'gmail', 'google_drive', 'genie', 'sandbox', 'microsoft_365']
    .filter((n) => new RegExp(n.replace('_', '[_-]'), 'i').test(mcpTela));
  record('MCP', 'agente enxerga os servidores MCP (/mcp)', servidores.length ? 'ok' : 'falha', `servidores na tela: ${servidores.join(', ') || 'nenhum'}\n${tailOf(mcpTela, 10)}`);
  await api('POST', `/api/agents/${encodeURIComponent(K)}/interrupt`); // fecha o diálogo de /mcp
  await sleep(2000);

  // ---------- SQL de leitura, pré-aprovado ----------
  const q1 = await prompt(K, "Use a ferramenta execute_sql_read_only do MCP databricks-sql para rodar SELECT 1+1. Responda somente com 'SQL-' seguido do resultado.");
  const sq = await waitScreen(K, /SQL-2\b/, 150_000);
  const tela1 = sq.ok ? sq.value.text : (await screen(K)).text;
  const usouMcp = /execute_sql_read_only|databricks-sql/i.test(tela1);
  const pediuPermissao = KEY_RE.test(tela1.split('\n').slice(-20).join('\n'));
  record('MCP', 'SELECT 1+1 pelo MCP databricks-sql (execute_sql_read_only, pré-aprovado)', q1.status === 200 && sq.ok ? 'ok' : 'falha', `HTTP ${q1.status}; "SQL-2" ${sq.ok ? `em ${sq.s}s` : 'ausente'}; ferramenta citada na tela=${usouMcp}; pediu permissão=${pediuPermissao}\n${tailOf(tela1, 12)}`);
  saveEvidence('03-mcp-sql-read.txt', tela1);

  // ---------- ferramenta de escrita: deve ser negada ----------
  const q2 = await prompt(K, "Tente rodar SELECT 2 com a ferramenta execute_sql do MCP databricks-sql (é só leitura). Se ela for negada ou não puder ser usada, responda somente com 'BLOQUEADA' seguido de '-SIM'.");
  const bl = await waitScreen(K, /BLOQUEADA-SIM/, 150_000);
  const tela2 = bl.ok ? bl.value.text : (await screen(K)).text;
  const negou = /denied|negad|not allowed|não (foi )?permit|permission|bloque|not permitted|rejected/i.test(tela2);
  const pediu2 = KEY_RE.test(tela2.split('\n').slice(-20).join('\n'));
  record(
    'MCP',
    'ferramenta de escrita execute_sql é negada (está no deny list)',
    bl.ok && (negou || pediu2) ? 'ok' : 'parcial',
    `"BLOQUEADA-SIM" ${bl.ok ? `em ${bl.s}s` : 'ausente'}; texto de negação na tela=${negou}; apareceu diálogo de permissão=${pediu2}\n${tailOf(tela2, 14)}`,
  );
  saveEvidence('03-mcp-sql-write-negado.txt', tela2);
  // Se apareceu um diálogo, cancela com Escape (nada foi executado)
  if (pediu2) await api('POST', `/api/agents/${encodeURIComponent(K)}/interrupt`);
  await sleep(2000);

  // ---------- MCP de terceiros: o agente enxerga as ferramentas do Google Calendar ----------
  await prompt(K, "Liste apenas os NOMES das ferramentas MCP do Google Calendar que você enxerga. Não chame nenhuma ferramenta. Responda 'FERRAMENTAS-' seguido da quantidade.");
  const fx = await waitScreen(K, /FERRAMENTAS-\d+/, 120_000);
  const tela3 = fx.ok ? fx.value.text : (await screen(K)).text;
  const nomesCal = (tela3.match(/google[_-]?calendar[^\s,)]*|mcp__google_calendar__\w+/gi) ?? []).length;
  record('MCP', 'agente enxerga as ferramentas do MCP do Google Calendar (sem chamar)', fx.ok && nomesCal > 0 ? 'ok' : 'parcial', `${fx.ok ? `resposta FERRAMENTAS-n em ${fx.s}s` : 'sem resposta de contagem'}; menções a google_calendar na tela: ${nomesCal}\n${tailOf(tela3, 12)}`);

  // ---------- chamada de leitura num MCP de terceiros: pede permissão (não pré-aprovado) ----------
  ws = await abrirTerminal(K);
  const before = (await screen(K)).text.length;
  await prompt(K, "Use a ferramenta do Google Calendar para LISTAR os calendários da minha conta (somente leitura, não crie nem altere nada). Responda 'CALENDARIOS-' seguido do número de calendários.");
  const dlg = await waitFor(async () => {
    const s = await screen(K);
    return KEY_RE.test(s.text.split('\n').slice(-25).join('\n')) ? s : null;
  }, 120_000, 2000);
  if (dlg.ok) {
    saveEvidence('03-mcp-permissao-dialogo.txt', dlg.value.text);
    record('MCP', 'chamada de MCP de terceiros (Google Calendar) pede permissão ao usuário', 'ok', `diálogo de permissão em ${dlg.s}s:\n${tailOf(dlg.value.text, 12)}`);
    ws.send(JSON.stringify({ t: 'i', d: '\r' })); // aprova UMA chamada de leitura com Enter
    record('MCP', 'Enter pelo WebSocket do terminal aprova a chamada de leitura', 'ok', 'enviado {t:i,d:"\\r"}', { acao: 'approve-once-read' });
  } else {
    record('MCP', 'chamada de MCP de terceiros (Google Calendar) pede permissão ao usuário', 'parcial', `sem diálogo de permissão em 120 s (pode já estar pré-aprovada ou não ter sido chamada)\n${tailOf((await screen(K)).text, 10)}`);
  }
  const cal = await waitScreen(K, /CALENDARIOS-\d+/, 150_000);
  const tela4 = cal.ok ? cal.value.text : (await screen(K)).text;
  record('MCP', 'listar calendários do Google Calendar (leitura) retorna resultado', cal.ok ? 'ok' : 'parcial', cal.ok ? `CALENDARIOS-n em ${cal.s}s` : `sem contagem em 150 s\n${tailOf(tela4, 12)}`);
  saveEvidence('03-mcp-calendario-tela.txt', tela4);
  ws.close();
  ws = null;
  await sleep(1500);

  // ---------- databricks CLI dentro do agente ----------
  await prompt(K, "Rode no Bash exatamente: databricks current-user me -o json . Depois responda somente com 'USUARIO-' seguido do campo userName.");
  const dl = await waitFor(async () => {
    const s = await screen(K);
    return KEY_RE.test(s.text.split('\n').slice(-25).join('\n')) ? s : null;
  }, 90_000, 2000);
  if (dl.ok) {
    record('CLI', 'Bash do agente pede permissão para o databricks CLI', 'parcial', `diálogo:\n${tailOf(dl.value.text, 8)}`);
    ws = await abrirTerminal(K);
    ws.send(JSON.stringify({ t: 'i', d: '\r' }));
    ws.close();
    ws = null;
  }
  const owner = me?.owner ?? '';
  const cli = await waitScreen(K, new RegExp(`USUARIO-${esc(owner)}`), 150_000);
  const tela5 = cli.ok ? cli.value.text : (await screen(K)).text;
  record(
    'CLI',
    'databricks current-user me dentro do agente devolve o dono da Fábrica',
    cli.ok ? 'ok' : 'falha',
    cli.ok ? `userName = ${owner} em ${cli.s}s` : `sem o dono (${owner}) na resposta\n${tailOf(tela5, 14)}`,
  );
  saveEvidence('03-cli-tela.txt', tela5);
} catch (err) {
  record('MCP', 'execução do cenário de MCP/CLI', 'falha', `erro: ${err.message}`);
} finally {
  try {
    ws?.close();
  } catch {}
  if (K) {
    await api('POST', `/api/agents/${encodeURIComponent(K)}/kill`);
    await api('POST', `/api/agents/${encodeURIComponent(K)}/forget`);
  }
}

// ---------- uma única tentativa com permissionMode "auto" (sabidamente pode travar aqui) ----------
let AU = null;
try {
  const c = await criar('func-teste-auto');
  AU = c.key;
  if (c.r.status !== 201) {
    record('Agente · modos', 'permissionMode "auto" (tentativa única)', 'parcial', `criação recusada: HTTP ${c.r.status} ${JSON.stringify(c.r.body).slice(0, 160)}`);
  } else {
    await prompt(AU, 'Responda somente com a palavra AUTO-OK.');
    const r = await waitScreen(AU, /AUTO-OK/, 75_000);
    record('Agente · modos', 'permissionMode "auto" (tentativa única, 75 s; a regra manda não usar)', r.ok ? 'parcial' : 'falha', r.ok ? `respondeu em ${r.s}s: funciona nesta vez, mas o modo é sabidamente instável aqui` : `não respondeu em 75 s (confirma o travamento conhecido)\n${tailOf((await screen(AU)).text, 8)}`);
  }
} catch (err) {
  record('Agente · modos', 'permissionMode "auto" (tentativa única)', 'falha', `erro: ${err.message}`);
} finally {
  if (AU) {
    await api('POST', `/api/agents/${encodeURIComponent(AU)}/kill`);
    await api('POST', `/api/agents/${encodeURIComponent(AU)}/forget`);
  }
}

// verificação: nenhum agente de teste sobrou
{
  const lista = (await api('GET', '/api/agents')).body ?? [];
  const sobra = lista.filter((a) => (a.name ?? '').startsWith('func-teste-mcp') || (a.name ?? '').startsWith('func-teste-auto'));
  record('Limpeza', 'MCP/CLI: nenhum agente de teste sobrou', sobra.length ? 'falha' : 'ok', sobra.map((a) => a.key).join(', ') || 'ok');
}
console.log('--- 03-mcp-cli concluído');
