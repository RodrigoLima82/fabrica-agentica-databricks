// Configurações da Fábrica no Databricks Apps (menu ⚙️ Configurações).
//
// O setup define os valores de partida (variáveis do app.yaml). O que um administrador muda no menu
// fica em <Volume>/_config/fabrica.json e vale para o app inteiro: o roteador serve os valores efetivos
// às Fábricas de cada pessoa (/_interno/config, só no loopback), que os aplicam em até 30 s. Agentes
// novos já usam o valor novo. Itens da instalação (app, Lakebase, Volume, escopos) são só leitura.
import { volumeEnabled } from './volume.mjs';

const VOLUME = (process.env.FABRICA_VOLUME ?? '').replace(/\/+$/, '');
const CONFIG_FILE = `${VOLUME}/_config/fabrica.json`;
const ADMINS = (process.env.FABRICA_ADMINS ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const SKILLS_DIR = (process.env.FABRICA_SKILLS_DIR ?? '').replace(/\/+$/, '');
const SKILLS_JOB_ID = process.env.FABRICA_SKILLS_JOB_ID ?? '';

/** Campos editáveis: cada um é uma variável de ambiente que as Fábricas leem. */
export const CAMPOS = [
  { env: 'FABRICA_OPUS_MODEL', grupo: 'Modelos', rotulo: 'Opus padrão', tipo: 'modelo', ajuda: 'Vazio: o Opus mais novo do Unity Gateway.' },
  { env: 'FABRICA_SONNET_MODEL', grupo: 'Modelos', rotulo: 'Sonnet padrão', tipo: 'modelo', ajuda: 'Vazio: o Sonnet mais novo do Unity Gateway.' },
  { env: 'FABRICA_HAIKU_MODEL', grupo: 'Modelos', rotulo: 'Haiku padrão', tipo: 'modelo', ajuda: 'Vazio: o Haiku mais novo do Unity Gateway.' },
  { env: 'FABRICA_PLANNER_MODEL', grupo: 'Modelos', rotulo: 'Planejador de Times', tipo: 'modelo', ajuda: 'Vazio: sonnet.' },
  { env: 'FABRICA_RESIDENTE_MODEL', grupo: 'Modelos', rotulo: 'Resumo do Residente', tipo: 'modelo', ajuda: 'Vazio: sonnet.' },
  { env: 'FABRICA_MESTRE_MODEL', grupo: 'Modelos', rotulo: 'Mestre de obras', tipo: 'modelo', ajuda: 'Vazio: o padrão do Claude Code.' },
  { env: 'FABRICA_MODEL_SCHEMAS', grupo: 'Modelos', rotulo: 'Schemas com model services próprios', tipo: 'lista', ajuda: 'catalogo.schema, separados por vírgula (além de system.ai).' },
  {
    env: 'FABRICA_DEFAULT_PERMISSION_MODE',
    grupo: 'Permissões',
    rotulo: 'Modo padrão dos agentes',
    tipo: 'opcao',
    opcoes: [
      ['default', 'Pergunta antes de agir'],
      ['acceptEdits', 'Aceita edições de arquivo'],
      ['plan', 'Só planeja'],
      ['auto', 'Auto (classificador decide)'],
    ],
    ajuda: 'Vale para agentes criados com "Padrão da sua configuração".',
  },
  { env: 'FABRICA_ALLOW_BYPASS', grupo: 'Permissões', rotulo: 'Permitir o modo "Sem perguntas"', tipo: 'bool', ajuda: 'Todos os agentes dividem o mesmo container: deixe desligado salvo se o time pedir.' },
  { env: 'FABRICA_MCP_SQL_WRITE', grupo: 'MCPs', rotulo: 'SQL com escrita', tipo: 'bool', ajuda: 'Desligado: os agentes só leem pelo MCP de SQL.' },
  { env: 'FABRICA_MCP_SCHEMAS', grupo: 'MCPs', rotulo: 'Schemas com MCP services próprios', tipo: 'lista', ajuda: 'catalogo.schema, separados por vírgula (além de system.ai).' },
  { env: 'FABRICA_FIND_SKILLS_URL', grupo: 'Skills', rotulo: 'Onde os agentes buscam skills que faltarem', tipo: 'url', ajuda: 'Usado quando houver um MCP de busca disponível.' },
  { env: 'FABRICA_SQUAD_BLOCK_GATEWAY', grupo: 'Orçamento', rotulo: 'Bloquear token do AI Gateway quando a squad pausar', tipo: 'bool', ajuda: 'Ligado: além de pausar os agentes, recusa novos tokens em /api/gateway/token enquanto a squad estiver pausada.' },
  { env: 'FABRICA_MLFLOW_EXPERIMENT_ID', grupo: 'Observabilidade', rotulo: 'Experiment ID do MLflow Tracing', tipo: 'texto', ajuda: 'ID numérico do experimento MLflow onde os traces unificados (modelo + ferramentas + task_id) serão registrados.' },
  { env: 'FABRICA_MLFLOW_UC_TABLE', grupo: 'Observabilidade', rotulo: 'Tabela Unity Catalog de traces (_otel_spans)', tipo: 'uc_tabela', ajuda: 'Opcional: catalogo.schema.prefixo_otel_spans para gravar os traces direto no Unity Catalog.' },
  { env: 'TZ', grupo: 'Geral', rotulo: 'Fuso horário', tipo: 'fuso', ajuda: 'Horário dos agendados e dos agentes (ex.: America/Sao_Paulo).' },
];

/** Valores do deploy (app.yaml), guardados antes de qualquer mudança feita no menu. */
const PADRAO = Object.fromEntries(CAMPOS.map((c) => [c.env, process.env[c.env] ?? '']));
let atual = { versao: 0, valores: {}, alteradoPor: null, alteradoEm: null };

export const isAdmin = (email) => ADMINS.includes('*') || ADMINS.includes(String(email ?? '').toLowerCase());

export function efetivo() {
  return Object.fromEntries(CAMPOS.map((c) => [c.env, atual.valores[c.env] ?? PADRAO[c.env]]));
}

export function versao() {
  return atual.versao;
}

function valida(campo, v) {
  const s = String(v ?? '').trim();
  // Liga/desliga é sempre explícito ("1"/"0"), para dar para desligar algo que o deploy liga.
  if (campo.tipo === 'bool') return s === '1' || s === 'true' ? '1' : '0';
  if (!s) return '';
  switch (campo.tipo) {
    case 'modelo':
      if (!/^[\w.\-[\]]{2,80}$/.test(s)) throw new Error(`${campo.rotulo}: nome de modelo inválido`);
      return s;
    case 'opcao':
      if (!campo.opcoes.some(([k]) => k === s)) throw new Error(`${campo.rotulo}: opção inválida`);
      return s;
    case 'lista': {
      const itens = s.split(',').map((x) => x.trim()).filter(Boolean);
      for (const i of itens) if (!/^[\w-]+\.[\w-]+$/.test(i)) throw new Error(`${campo.rotulo}: "${i}" não é catalogo.schema`);
      return itens.join(',');
    }
    case 'url':
      if (!/^https?:\/\/[^\s]+$/.test(s)) throw new Error(`${campo.rotulo}: URL inválida`);
      return s;
    case 'fuso':
      try {
        new Intl.DateTimeFormat('pt-BR', { timeZone: s });
      } catch {
        throw new Error(`${campo.rotulo}: fuso desconhecido`);
      }
      return s;
    case 'uc_tabela':
      if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(s)) throw new Error(`${campo.rotulo}: use catalogo.schema.tabela`);
      return s;
    case 'texto':
      if (s.length > 160) throw new Error(`${campo.rotulo}: texto muito longo`);
      return s;
    default:
      return s;
  }
}

// ---------------- Volume (Files API, service principal) ----------------

function workspaceUrl() {
  const h = process.env.DATABRICKS_HOST ?? '';
  return (h.startsWith('http') ? h : `https://${h}`).replace(/\/+$/, '');
}

let cred = null;
async function spToken() {
  if (cred && Date.now() < cred.expiresAt - 5 * 60_000) return cred.token;
  const r = await fetch(`${workspaceUrl()}/oidc/v1/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${process.env.DATABRICKS_CLIENT_ID}:${process.env.DATABRICKS_CLIENT_SECRET}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=all-apis',
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`oidc ${r.status}`);
  const j = await r.json();
  cred = { token: j.access_token, expiresAt: Date.now() + j.expires_in * 1000 };
  return cred.token;
}

async function api(method, path, body) {
  const r = await fetch(`${workspaceUrl()}${path}`, {
    method,
    headers: { Authorization: `Bearer ${await spToken()}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path.split('?')[0]}: HTTP ${r.status} ${text.slice(0, 160)}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const filesPath = (p) => `/api/2.0/fs/files${p.split('/').map(encodeURIComponent).join('/')}`;

/** Lê o que já foi salvo no menu (na subida do roteador). */
export async function carregar(log) {
  if (!volumeEnabled()) return;
  try {
    const r = await fetch(`${workspaceUrl()}${filesPath(CONFIG_FILE)}`, { headers: { Authorization: `Bearer ${await spToken()}` }, signal: AbortSignal.timeout(20_000) });
    if (r.status === 404) return;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    atual = { versao: Number(j.versao) || 1, valores: j.valores ?? {}, alteradoPor: j.alteradoPor ?? null, alteradoEm: j.alteradoEm ?? null };
    log(`configurações do menu: versão ${atual.versao} (${Object.keys(atual.valores).length} valores alterados)`);
  } catch (e) {
    log(`configurações do menu indisponíveis: ${e.message}`);
  }
}

/** Grava as mudanças de um administrador. `valores`: { ENV: valor } ('' volta ao padrão do deploy). */
export async function salvar(valores, email) {
  const novos = { ...atual.valores };
  for (const [k, v] of Object.entries(valores ?? {})) {
    const campo = CAMPOS.find((c) => c.env === k);
    if (!campo) throw new Error(`campo desconhecido: ${k}`);
    const val = valida(campo, v);
    const padrao = campo.tipo === 'bool' ? (PADRAO[k] === '1' ? '1' : '0') : (PADRAO[k] ?? '');
    // Vazio (ou igual ao do deploy) volta ao padrão do deploy.
    if (val === '' || val === padrao) delete novos[k];
    else novos[k] = val;
  }
  const proximo = { versao: atual.versao + 1, valores: novos, alteradoPor: email, alteradoEm: new Date().toISOString() };
  await api('PUT', `${filesPath(CONFIG_FILE)}?overwrite=true`, JSON.stringify(proximo, null, 2));
  atual = proximo;
  return atual;
}

/** O que o menu mostra. */
export function descrever(email) {
  const ef = efetivo();
  return {
    admin: isAdmin(email),
    versao: atual.versao,
    alteradoPor: atual.alteradoPor,
    alteradoEm: atual.alteradoEm,
    campos: CAMPOS.map((c) => ({ ...c, valor: ef[c.env] ?? '', padrao: PADRAO[c.env] ?? '', alterado: c.env in atual.valores })),
    instalacao: {
      app: process.env.DATABRICKS_APP_NAME ?? null,
      workspace: workspaceUrl(),
      lakebase: process.env.FABRICA_LAKEBASE_ENDPOINT ?? null,
      volume: VOLUME || null,
      warehouse: process.env.FABRICA_SQL_WAREHOUSE_ID ?? null,
      skillsJob: SKILLS_JOB_ID || null,
      administradores: ADMINS,
    },
  };
}

// ---------------- skills: Job de atualização ----------------

let rodada = null; // { runId, inicio, estado, resultado, erro, url }

/** Versão instalada (do boot), a publicada no Volume e a última rodada do Job. */
export async function skillsStatus(instalada) {
  let volume = null;
  if (SKILLS_DIR) {
    try {
      const r = await fetch(`${workspaceUrl()}${filesPath(`${SKILLS_DIR}/versao.json`)}`, { headers: { Authorization: `Bearer ${await spToken()}` }, signal: AbortSignal.timeout(15_000) });
      if (r.ok) volume = await r.json();
    } catch {}
  }
  let ultima = rodada;
  if (!ultima && SKILLS_JOB_ID) {
    try {
      const j = await api('GET', `/api/2.2/jobs/runs/list?job_id=${SKILLS_JOB_ID}&limit=1`);
      const run = j.runs?.[0];
      if (run) ultima = { runId: run.run_id, inicio: run.start_time, estado: run.state?.life_cycle_state, resultado: run.state?.result_state, url: run.run_page_url };
    } catch {}
  }
  return { instalada, volume, job: SKILLS_JOB_ID || null, ultima, atualizando: Boolean(rodada && !rodada.fim) };
}

/** Dispara o Job (que baixa a última release do GitHub para o Volume) e reinstala quando ele termina. */
export async function atualizarSkills(reinstalar, log) {
  if (!SKILLS_JOB_ID) throw new Error('o Job das skills não foi configurado no setup (FABRICA_SKILLS_JOB_ID)');
  if (rodada && !rodada.fim) return rodada;
  const r = await api('POST', '/api/2.2/jobs/run-now', { job_id: Number(SKILLS_JOB_ID) });
  rodada = { runId: r.run_id, inicio: Date.now(), estado: 'PENDING', resultado: null, fim: null };
  log(`skills: Job disparado (run ${r.run_id})`);
  void (async () => {
    try {
      for (let i = 0; i < 120; i++) {
        await new Promise((ok) => setTimeout(ok, 10_000));
        const run = await api('GET', `/api/2.2/jobs/runs/get?run_id=${r.run_id}`);
        rodada.estado = run.state?.life_cycle_state;
        rodada.resultado = run.state?.result_state ?? null;
        rodada.url = run.run_page_url;
        if (['TERMINATED', 'SKIPPED', 'INTERNAL_ERROR'].includes(rodada.estado)) break;
      }
      if (rodada.resultado === 'SUCCESS') {
        rodada.instalacao = await reinstalar();
        log(`skills: reinstaladas (${rodada.instalacao?.version?.tag ?? '?'})`);
      } else rodada.erro = `o Job terminou com ${rodada.resultado ?? rodada.estado}`;
    } catch (e) {
      rodada.erro = e.message;
    } finally {
      rodada.fim = Date.now();
    }
  })();
  return rodada;
}
