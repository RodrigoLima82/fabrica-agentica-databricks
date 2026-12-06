// Rotas sem criar agentes: autenticação, catálogos, validações, timeline, alertas, notificações, Residente.
import { auth, api, apiRaw, rawFetch, record, saveEvidence, APP, HAIKU } from './lib.mjs';

await auth();

// ---------- autenticação e origem ----------
{
  const semToken = await rawFetch('GET', '/api/agents');
  record('Segurança', 'API sem token da Fábrica é recusada (401)', semToken.status === 401 ? 'ok' : 'falha', `HTTP ${semToken.status}`);

  const tokenErrado = await api('GET', '/api/agents', { headers: { 'X-Fabrica-Token': 'nao-e-o-token' } });
  record('Segurança', 'API com token da Fábrica errado é recusada (401)', tokenErrado.status === 401 ? 'ok' : 'falha', `HTTP ${tokenErrado.status}`);

  const outraOrigem = await api('GET', '/api/agents', { headers: { Origin: 'https://evil.example.com' } });
  record('Segurança', 'API com Origin de outro domínio é recusada (403)', outraOrigem.status === 403 ? 'ok' : 'falha', `HTTP ${outraOrigem.status}`);

  const bootCruzado = await rawFetch('GET', '/api/bootstrap', { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  record('Segurança', 'bootstrap de site cruzado é recusado (403)', bootCruzado.status === 403 ? 'ok' : 'falha', `HTTP ${bootCruzado.status}`);

  const gwToken = await api('GET', '/api/gateway/token');
  record('Segurança', 'token do gateway não sai pelo proxy (403)', gwToken.status === 403 ? 'ok' : 'falha', `HTTP ${gwToken.status}`);

  const gwMeta = await api('GET', '/api/gateway/metadata');
  record('Segurança', 'metadata do gateway não sai pelo proxy (403)', gwMeta.status === 403 ? 'ok' : 'falha', `HTTP ${gwMeta.status}`);

  const hook = await rawFetch('POST', '/api/hook', { body: { session_id: 'func-teste-x' }, origin: true });
  record('Segurança', '/api/hook sem token é recusado (401)', hook.status === 401 ? 'ok' : 'falha', `HTTP ${hook.status}`);

  const cli = await rawFetch('POST', '/api/cli', { body: { agent: 'x', cmd: 'agents' }, origin: true });
  record('Segurança', '/api/cli sem token é recusado (401)', cli.status === 401 ? 'ok' : 'falha', `HTTP ${cli.status}`);

  const diag = await rawFetch('GET', '/apps-diag');
  const pessoas = diag.body?.fabricas?.pessoas ?? [];
  record(
    'Segurança',
    '/apps-diag sem token da Fábrica expõe a lista de Fábricas das pessoas',
    pessoas.length ? 'falha' : 'ok',
    `HTTP ${diag.status}, ${pessoas.length} entradas em fabricas.pessoas, cada uma com e-mail (campo user), porta, pasta e horários`,
    { severidade: 'média' },
  );
  saveEvidence('01-apps-diag-chaves.json', { chaves: Object.keys(diag.body ?? {}), pessoas_campos: pessoas.length ? Object.keys(pessoas[0]) : [], total: pessoas.length });

  const boot = await rawFetch('GET', '/api/bootstrap', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  const versao = { temFsBrowse: null };
  const fsb = await api('GET', '/api/fs/browse?path=');
  versao.temFsBrowse = fsb.status !== 404;
  const onApps = boot.body?.onApps === undefined ? 'ausente' : String(boot.body.onApps);
  record('Versão', 'versão implantada x árvore local (WIP de Volumes em server/main.ts)', 'parcial', `bootstrap onApps=${onApps}; /api/fs/browse HTTP ${fsb.status} => build do app é anterior ao WIP local (informativo)`, { versao });
}

// ---------- catálogos ----------
{
  const r = await api('GET', '/api/roles');
  const ids = (r.body ?? []).map((x) => x.id);
  record('Papéis', 'GET /api/roles lista os papéis predefinidos', r.status === 200 && ids.length >= 10 ? 'ok' : 'falha', `HTTP ${r.status}, ${ids.length} papéis: ${ids.join(', ')}`);

  const m = await api('GET', '/api/models');
  const list = m.body?.models ?? [];
  const claude = list.filter((x) => x.group === 'Claude').map((x) => x.id);
  record(
    'Modelos',
    'GET /api/models lista os model services do Unity Gateway',
    m.status === 200 && m.body?.source === 'gateway' && list.some((x) => x.id === 'system.ai.claude-haiku-5-5') ? 'ok' : 'falha',
    `HTTP ${m.status} em ${m.ms} ms, ${list.length} modelos (${claude.length} Claude, ${list.length - claude.length} outros)`,
  );
  saveEvidence('01-modelos.json', list.map((x) => ({ id: x.id, label: x.label, group: x.group })));

  const cwds = await api('GET', '/api/cwds');
  record('Outras rotas', 'GET /api/cwds', cwds.status === 200 ? 'ok' : 'falha', `HTTP ${cwds.status}, ${Array.isArray(cwds.body) ? cwds.body.length : '?'} pastas`);

  const rec = await api('GET', '/api/recipes');
  record('Outras rotas', 'GET /api/recipes (receitas de agendados)', rec.status === 200 ? 'ok' : 'falha', `HTTP ${rec.status}, ${Array.isArray(rec.body) ? rec.body.length : '?'} receitas`);

  const quadro = await api('GET', '/api/quadro');
  record('Outras rotas', 'GET /api/quadro (quadro dos agendados)', quadro.status === 200 ? 'ok' : 'falha', `HTTP ${quadro.status}`);

  const alerts = await api('GET', '/api/alerts');
  record('Outras rotas', 'GET /api/alerts', alerts.status === 200 && Array.isArray(alerts.body) ? 'ok' : 'falha', `HTTP ${alerts.status}, ${alerts.body?.length ?? '?'} alertas abertos`);

  const since = Date.now() - 3 * 3600_000;
  const tl = await api('GET', `/api/timeline?since=${since}&limit=50`);
  record('Outras rotas', 'GET /api/timeline (últimas 3 h)', tl.status === 200 && Array.isArray(tl.body) ? 'ok' : 'falha', `HTTP ${tl.status} em ${tl.ms} ms, ${tl.body?.length ?? '?'} eventos`);
  const tlKinds = await api('GET', `/api/timeline?since=${since}&kinds=spawn,team&limit=20`);
  record('Outras rotas', 'GET /api/timeline com filtro de tipos (kinds)', tlKinds.status === 200 ? 'ok' : 'falha', `HTTP ${tlKinds.status}, ${tlKinds.body?.length ?? '?'} eventos`);

  const notify = await api('GET', '/api/settings/notify');
  record('Outras rotas', 'GET /api/settings/notify', notify.status === 200 ? 'ok' : 'falha', JSON.stringify(notify.body));
  // Regravar o que já está: não muda nada, só prova o round-trip.
  const notifyPost = await api('POST', '/api/settings/notify', { body: notify.body });
  record('Outras rotas', 'POST /api/settings/notify regrava as mesmas preferências', notifyPost.status === 200 && JSON.stringify(notifyPost.body) === JSON.stringify(notify.body) ? 'ok' : 'falha', `HTTP ${notifyPost.status}`);
}

// ---------- validações de criação (nada é criado) ----------
{
  const semNome = await api('POST', '/api/agents', { body: { cwd: '/tmp', model: HAIKU } });
  record('Agente · validações', 'criar agente sem nome é recusado (400)', semNome.status === 400 ? 'ok' : 'falha', `HTTP ${semNome.status}: ${semNome.body?.error}`);

  const cwdInexistente = '/tmp/func-teste-nao-existe-' + Date.now();
  const cwdErr = await api('POST', '/api/agents', { body: { name: 'func-teste-cwd-inexistente', cwd: cwdInexistente, model: HAIKU, prompt: 'oi' } });
  record('Agente · validações', 'cwd inexistente é recusado (400) sem criar agente', cwdErr.status === 400 ? 'ok' : 'falha', `HTTP ${cwdErr.status}: ${cwdErr.body?.error}`);

  const cwdArquivo = await api('POST', '/api/agents', { body: { name: 'func-teste-cwd-arquivo', cwd: '/etc/hosts', model: HAIKU } });
  record('Agente · validações', 'cwd que é arquivo (não pasta) é recusado (400)', cwdArquivo.status === 400 ? 'ok' : 'falha', `HTTP ${cwdArquivo.status}: ${cwdArquivo.body?.error}`);

  const jsonQuebrado = await apiRaw('POST', '/api/agents', '{"name": "func-teste-json", ');
  record('Agente · validações', 'JSON inválido no corpo é recusado (400) sem criar agente', jsonQuebrado.status === 400 ? 'ok' : 'falha', `HTTP ${jsonQuebrado.status}: ${String(jsonQuebrado.body).slice(0, 120)}`);

  const agKey = await api('GET', '/api/agents/func-teste-inexistente-0000/screen');
  record('Agente · validações', 'tela de agente inexistente é 404', agKey.status === 404 ? 'ok' : 'falha', `HTTP ${agKey.status}: ${agKey.body?.error}`);

  const promptVazio = await api('POST', '/api/agents/func-teste-inexistente-0000/prompt', { body: { text: 'oi' } });
  record('Agente · validações', 'prompt para agente inexistente é 404', promptVazio.status === 404 ? 'ok' : 'falha', `HTTP ${promptVazio.status}`);

  const modelRuim = await api('POST', '/api/agents/func-teste-inexistente-0000/model', { body: { model: 'x;rm -rf' } });
  record('Agente · validações', 'modelo com caracteres inválidos é recusado (antes de achar o agente?)', modelRuim.status === 400 || modelRuim.status === 404 ? 'ok' : 'falha', `HTTP ${modelRuim.status}: ${modelRuim.body?.error}`);

  const killExterno = await api('POST', '/api/agents/func-teste-inexistente-0000/kill');
  record('Agente · validações', 'kill de agente inexistente é 404', killExterno.status === 404 ? 'ok' : 'falha', `HTTP ${killExterno.status}`);

  const fbrowse = await api('GET', '/api/fs/browse?path=/tmp');
  record('Outras rotas', 'GET /api/fs/browse?path=/tmp (seletor de pastas/Volumes)', fbrowse.status === 200 ? 'ok' : (fbrowse.status === 404 ? 'parcial' : 'falha'), `HTTP ${fbrowse.status}: ${JSON.stringify(fbrowse.body).slice(0, 160)}`);
}

// ---------- Residente ----------
{
  const st = await api('GET', '/api/residente/state');
  const b = st.body ?? {};
  record(
    'Residente',
    'GET /api/residente/state',
    st.status === 200 && Array.isArray(b.openAlerts) && b.spend ? 'ok' : 'falha',
    `HTTP ${st.status} em ${st.ms} ms: ${b.openAlerts?.length ?? '?'} avisos abertos, gasto hoje US$ ${b.spend?.today?.toFixed?.(2)} de teto US$ ${b.spend?.cap}, ${b.journal?.length ?? '?'} no diário, resumo=${b.summary ? 'sim' : 'não'}`,
  );
  saveEvidence('01-residente-state-chaves.json', { chaves: Object.keys(b), counts: b.counts });

  const capZero = await api('POST', '/api/residente/settings', { body: { dailyCapUSD: 0 } });
  record('Residente', 'teto diário abaixo do mínimo (US$ 0) é recusado (400)', capZero.status === 400 ? 'ok' : 'falha', `HTTP ${capZero.status}: ${capZero.body?.error}`);
  const capTexto = await api('POST', '/api/residente/settings', { body: { dailyCapUSD: 'muito' } });
  record('Residente', 'teto diário não numérico é recusado (400)', capTexto.status === 400 ? 'ok' : 'falha', `HTTP ${capTexto.status}`);
  const dismissVazio = await api('POST', '/api/residente/dismiss', { body: {} });
  record('Residente', 'dispensar aviso sem id é recusado (400)', dismissVazio.status === 400 ? 'ok' : 'falha', `HTTP ${dismissVazio.status}`);
  const dismissNada = await api('POST', '/api/residente/dismiss', { body: { id: 'func-teste-aviso-inexistente' } });
  record('Residente', 'dispensar aviso que não existe é 404', dismissNada.status === 404 ? 'ok' : 'falha', `HTTP ${dismissNada.status}`);
}

// ---------- Times e agendados: leitura e validações (nada é criado) ----------
{
  const t = await api('GET', '/api/teams');
  record('Times · leitura', 'GET /api/teams', t.status === 200 && Array.isArray(t.body) ? 'ok' : 'falha', `HTTP ${t.status}, ${t.body?.length ?? '?'} times`);
  const semObj = await api('POST', '/api/teams/plan', { body: { goal: '', cwd: '/tmp' } });
  record('Times · validações', 'planejar time sem objetivo é 400', semObj.status === 400 ? 'ok' : 'falha', `HTTP ${semObj.status}: ${semObj.body?.error}`);
  const planCwd = await api('POST', '/api/teams/plan', { body: { goal: 'func-teste', cwd: '/tmp/func-teste-nao-existe-' + Date.now() } });
  record('Times · validações', 'planejar time em pasta inexistente é 400', planCwd.status === 400 ? 'ok' : 'falha', `HTTP ${planCwd.status}: ${planCwd.body?.error}`);
  const createSemPlano = await api('POST', '/api/teams', { body: { cwd: '/tmp' } });
  record('Times · validações', 'criar time sem plano é 400', createSemPlano.status === 400 ? 'ok' : 'falha', `HTTP ${createSemPlano.status}: ${createSemPlano.body?.error}`);
  const stopInexistente = await api('POST', '/api/teams/func-teste-inexistente/stop');
  record('Times · validações', 'parar time inexistente responde 404', stopInexistente.status === 404 ? 'ok' : 'falha', `HTTP ${stopInexistente.status}: ${stopInexistente.body?.error ?? ''} (erro não tratado vira 500)`, { severidade: 'baixa' });
  const fileInexistente = await api('GET', '/api/teams/func-teste-inexistente/file?path=/tmp/x');
  record('Times · validações', 'arquivo de time inexistente é 404', fileInexistente.status === 404 ? 'ok' : 'falha', `HTTP ${fileInexistente.status}`);

  const s = await api('GET', '/api/schedules');
  record('Agendados · leitura', 'GET /api/schedules', s.status === 200 && Array.isArray(s.body) ? 'ok' : 'falha', `HTTP ${s.status}, ${s.body?.length ?? '?'} agendados`);
  const semMissao = await api('POST', '/api/schedules', { body: { name: 'func-teste-sem-missao', cwd: '/tmp', triggers: [{ type: 'manual' }] } });
  record('Agendados · validações', 'agendado sem missão é recusado (400)', semMissao.status === 400 ? 'ok' : 'falha', `HTTP ${semMissao.status}: ${semMissao.body?.error}`);
  const cronRuim = await api('POST', '/api/schedules', { body: { name: 'func-teste-horario-ruim', mission: 'x', cwd: '/tmp', triggers: [{ type: 'daily', at: '25:99' }] } });
  record('Agendados · validações', 'horário inválido (25:99) é recusado (400)', cronRuim.status === 400 ? 'ok' : 'falha', `HTTP ${cronRuim.status}: ${cronRuim.body?.error}`);
  const modeloRuim = await api('POST', '/api/schedules', { body: { name: 'func-teste-modelo-ruim', mission: 'x', cwd: '/tmp', model: 'a b', triggers: [{ type: 'manual' }] } });
  record('Agendados · validações', 'modelo inválido em agendado é recusado (400)', modeloRuim.status === 400 ? 'ok' : 'falha', `HTTP ${modeloRuim.status}: ${modeloRuim.body?.error}`);
  const runInexistente = await api('POST', '/api/schedules/func-teste-inexistente/run');
  record('Agendados · validações', 'rodar agendado inexistente é 404', runInexistente.status === 404 ? 'ok' : 'falha', `HTTP ${runInexistente.status}`);
}

console.log('--- 01-basico concluído');
