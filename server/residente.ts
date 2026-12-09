// Residente: o que aconteceu enquanto você estava fora.
// Janela "desde a última visita", avisos (abertos, ignorados e resolvidos), diário das ações da Fábrica,
// teto de gasto do dia e um resumo opcional feito pelo Claude em modo headless (sem ferramentas).
import { execFile } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOME } from './config.ts';
import { getDb, kvAll, kvDelete, kvPut, queryEvents } from './db.ts';
import { cleanEnv } from './tmux.ts';
import { stateLabel, type Store } from './store.ts';
import type { Teams } from './teams.ts';
import type { Agent, AgentEvent, Alert, EventKind } from '../shared/types.ts';

type RouteFn = (
  method: string,
  path: string,
  h: (req: IncomingMessage, res: ServerResponse, params: string[], url: URL) => Promise<void> | void,
  auth?: boolean,
) => void;

interface Helpers {
  json: (res: ServerResponse, status: number, body: unknown) => void;
  readBody: <T>(req: IncomingMessage, limit?: number) => Promise<T>;
  HttpError: new (status: number, message: string) => Error;
}

// ---------------- tipos (espelhados em web/src/components/ResidentePanel.tsx) ----------------

/** [timestamp, custo acumulado da sessão em US$] */
export type CostPoint = [number, number];

export interface OpenAlert {
  id: string;
  agentKey: string;
  agentName: string;
  severity: Alert['severity'];
  kind: Alert['kind'];
  message: string;
  since: number;
  /** Quando a Fábrica viu o aviso pela primeira vez (para contar "avisos desde a última visita"). */
  firstSeenAt: number;
}

export interface ResolvedAlert extends OpenAlert {
  resolvedAt: number;
  /** Foi ignorado pelo usuário antes de resolver. */
  ignored: boolean;
}

export interface ResidenteSummary {
  summary: string;
  nextSteps: string[];
  at: number;
  since: number;
  costUSD?: number;
}

export interface NotableGroup {
  agentKey: string;
  agentName: string;
  lastTs: number;
  counts: { prompts: number; says: number; asks: number; msgs: number; teams: number; alerts: number };
  /** Mais recentes primeiro, até 8. */
  items: AgentEvent[];
}

export interface ResidenteCounts {
  prompts: number;
  tasksDone: number;
  alerts: number;
  costUSD: number;
}

export type CapAction = 'warn' | 'pause';

export interface ResidenteSpend {
  today: number;
  cap: number;
  baseCap: number;
  bonusToday: number;
  action: CapAction;
  paused: boolean;
  pauseReason?: string;
  pauseSource?: 'daily' | 'squad';
  since: number;
}

export interface ResidenteEfficiency {
  tasksDoneToday: number;
  totalTaskCostToday: number;
  avgCostPerTaskUSD: number | null;
}

export interface ResidenteState {
  now: number;
  lastSeen: number | null;
  /** Início da janela "desde a última visita" (limitada a 7 dias). */
  since: number;
  counts: ResidenteCounts;
  notable: NotableGroup[];
  summary: ResidenteSummary | null;
  openAlerts: Alert[];
  ignoredAlerts: Alert[];
  resolvedAlerts: ResolvedAlert[];
  journal: AgentEvent[];
  spend: ResidenteSpend;
  efficiency: ResidenteEfficiency;
  summarizing: boolean;
}

interface CostSession {
  agentKey: string;
  name: string;
  startedAt?: number;
  obs: CostPoint[];
}

interface CostRow {
  sk: string;
  ts: number;
  cost: number;
  agentKey: string;
  name: string;
  startedAt?: number;
}

interface Gathered {
  since: number;
  events: AgentEvent[];
  counts: ResidenteCounts;
}

export interface DigestInput {
  now: number;
  since: number;
  counts: ResidenteCounts;
  spend: { today: number; cap: number };
  tasks: string[];
  openAlerts: string[];
  resolvedAlerts: string[];
  groups: { name: string; project?: string; events: AgentEvent[] }[];
}

// ---------------- constantes ----------------

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** O banco de eventos guarda 7 dias (ver Store.start), então a janela não passa disso. */
const WINDOW_MAX_MS = 7 * DAY;
const COST_KEEP_MS = 8 * DAY;
const DEFAULT_CAP_USD = 10;
const RESOLVED_MAX = 100;
/** Modelo do resumo (⚙️ Configurações → FABRICA_RESIDENTE_MODEL), lido a cada uso. */
const summaryModel = () => process.env.FABRICA_RESIDENTE_MODEL || 'sonnet';
const SUMMARY_BUDGET_USD = 0.3;
const DIGEST_MAX_CHARS = 9000;
const NS = 'residente';
const NS_OPEN = 'residente-open';
const NS_DISMISSED = 'residente-dismissed';
const NS_COST = 'residente-cost';

const NOTABLE_KINDS: EventKind[] = ['prompt', 'say', 'state', 'team', 'alert', 'msg', 'ask'];
const JOURNAL_KINDS: EventKind[] = ['spawn', 'msg', 'team', 'ask', 'status', 'alert'];
const NOTABLE_STATES = new Set([stateLabel('needs_you'), stateLabel('waiting'), stateLabel('ended')]);
const KIND_LABEL: Record<EventKind, string> = {
  prompt: 'pedido',
  say: 'resposta',
  tool: 'ferramenta',
  tool_error: 'erro',
  state: 'estado',
  alert: 'aviso',
  spawn: 'entrou na fábrica',
  team: 'time',
  msg: 'mensagem',
  ask: 'pergunta',
  status: 'progresso',
  denied: 'negado pelo modo auto',
};
const SEV_LABEL: Record<Alert['severity'], string> = { high: 'urgente', medium: 'atenção', low: 'info' };

const SUMMARY_SCHEMA = {
  type: 'object',
  required: ['summary', 'nextSteps'],
  properties: {
    summary: { type: 'string', description: 'até 4 frases em português: o que andou, o que terminou, o que travou ou precisa de decisão' },
    nextSteps: { type: 'array', items: { type: 'string' }, maxItems: 3, description: 'no máximo 3 próximos passos concretos' },
  },
};

const SUMMARY_INSTRUCTIONS = [
  'Você é o Residente da Fábrica Agêntica: resume para o dono do painel o que aconteceu enquanto ele estava fora.',
  'O registro de atividade vem na entrada padrão. Use só o que está nele; se algo estiver incerto, diga que está incerto. Não invente resultados.',
  'Responda em português do Brasil, curto e direto. Em "summary": até 4 frases. Em "nextSteps": no máximo 3 próximos passos concretos.',
].join(' ');

// ---------------- utilitários puros (testados em server/test/residente.test.ts) ----------------

const pad = (n: number) => String(n).padStart(2, '0');

export function hhmm(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Dia local no formato AAAA-MM-DD. */
export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Meia-noite do dia local de `ts`: o início do "hoje" do teto de gasto. */
export function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function agoPt(ts: number, now: number): string {
  const m = Math.round(Math.max(0, now - ts) / MIN);
  if (m < 1) return 'menos de 1 min';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h`;
  const d = Math.floor(h / 24);
  return d === 1 ? '1 dia' : `${d} dias`;
}

export function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

export function usd(v: number): string {
  return `US$ ${v.toFixed(2).replace('.', ',')}`;
}

/** Custo acumulado da sessão no instante `t` (último ponto gravado até `t`). */
export function costAt(obs: CostPoint[], t: number, startedAt?: number): number {
  let lo = 0;
  let hi = obs.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (obs[mid][0] <= t) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found >= 0) return obs[found][1];
  // Nenhum ponto antes de `t`: a sessão nasceu depois de `t` (custo zero), ou já existia e só foi vista depois.
  if (startedAt !== undefined && startedAt >= t) return 0;
  return obs[0]?.[1] ?? 0;
}

/** Quanto a sessão gastou desde `t`: custo atual menos o custo em `t`. */
export function spentSince(obs: CostPoint[], t: number, startedAt?: number): number {
  if (!obs.length) return 0;
  return Math.max(0, obs[obs.length - 1][1] - costAt(obs, t, startedAt));
}

/** Compara os avisos conhecidos com a lista nova: o que abriu, o que mudou de texto e o que resolveu. */
export function planAlertTransitions(known: ReadonlySet<string>, alerts: Alert[]): { opened: Alert[]; updated: Alert[]; resolved: string[] } {
  const opened: Alert[] = [];
  const updated: Alert[] = [];
  const ids = new Set<string>();
  for (const a of alerts) {
    ids.add(a.id);
    (known.has(a.id) ? updated : opened).push(a);
  }
  const resolved = [...known].filter((id) => !ids.has(id));
  return { opened, updated, resolved };
}

export function isNotable(e: AgentEvent): boolean {
  if (e.sidechain) return false;
  if (e.kind === 'state') return NOTABLE_STATES.has(e.title);
  return NOTABLE_KINDS.includes(e.kind);
}

function clipEvent(e: AgentEvent): AgentEvent {
  return { ...e, title: clip(e.title, 200), detail: e.detail ? clip(e.detail, 400) : undefined };
}

/** Agrupa eventos (em ordem cronológica) por agente, com contagens e os itens mais recentes. */
export function groupNotable(events: AgentEvent[]): NotableGroup[] {
  const map = new Map<string, NotableGroup>();
  for (const e of events) {
    let g = map.get(e.agentKey);
    if (!g) {
      g = { agentKey: e.agentKey, agentName: e.agentName ?? 'Sem nome', lastTs: e.ts, counts: { prompts: 0, says: 0, asks: 0, msgs: 0, teams: 0, alerts: 0 }, items: [] };
      map.set(e.agentKey, g);
    }
    g.lastTs = Math.max(g.lastTs, e.ts);
    g.agentName = e.agentName ?? g.agentName;
    if (e.kind === 'prompt') g.counts.prompts++;
    else if (e.kind === 'say') g.counts.says++;
    else if (e.kind === 'ask') g.counts.asks++;
    else if (e.kind === 'msg') g.counts.msgs++;
    else if (e.kind === 'team') g.counts.teams++;
    else if (e.kind === 'alert') g.counts.alerts++;
    g.items.push(clipEvent(e));
  }
  return [...map.values()]
    .sort((a, b) => b.lastTs - a.lastTs)
    .map((g) => ({ ...g, items: g.items.slice(-8).reverse() }));
}

function section(out: string[], title: string, items: string[]): void {
  if (!items.length) return;
  out.push('', `## ${title}`, ...items.map((i) => `- ${clip(i, 240)}`));
}

/** Registro compacto, em texto puro, do que aconteceu na janela (vai ao modelo pela entrada padrão). */
export function buildDigest(input: DigestInput, maxChars = DIGEST_MAX_CHARS): string {
  const { now, since, counts: c, spend } = input;
  const out: string[] = [
    `Janela: de ${hhmm(since)} (há ${agoPt(since, now)}) até ${hhmm(now)}.`,
    `Contagens: ${c.prompts} pedidos; ${c.tasksDone} tarefas concluídas; ${c.alerts} avisos; ${usd(c.costUSD)} gastos na janela.`,
    `Gasto de hoje: ${usd(spend.today)} de um teto de ${usd(spend.cap)}.`,
  ];
  section(out, 'Tarefas concluídas', input.tasks);
  section(out, 'Avisos abertos agora', input.openAlerts);
  section(out, 'Avisos resolvidos na janela', input.resolvedAlerts);
  for (const g of input.groups) {
    out.push('', `## Agente ${g.name}${g.project ? ` (projeto ${g.project})` : ''}`);
    for (const e of g.events) {
      const body = e.kind === 'prompt' || e.kind === 'say' ? e.detail ?? e.title : e.title;
      out.push(`- ${hhmm(e.ts)} ${KIND_LABEL[e.kind]}: ${clip(body, 240)}`);
    }
  }
  let text = out.join('\n');
  if (text.length > maxChars) text = text.slice(0, maxChars - 30).trimEnd() + '\n… (registro truncado)';
  return text;
}

/** Lê a saída de `claude -p --output-format json` e devolve o resumo validado. */
export function parseSummaryOutput(stdout: string): { summary: string; nextSteps: string[]; costUSD?: number } {
  let out: Record<string, unknown>;
  try {
    out = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    throw new Error('a resposta do modelo não veio em JSON');
  }
  const subtype = typeof out.subtype === 'string' ? out.subtype : '';
  if (out.is_error === true || (subtype && subtype !== 'success')) {
    throw new Error(subtype === 'error_max_budget_usd' ? `o resumo passou do limite de ${usd(SUMMARY_BUDGET_USD)}` : `o modelo devolveu erro${subtype ? ` (${subtype})` : ''}`);
  }
  let raw: unknown = out.structured_output;
  if (!raw && typeof out.result === 'string') {
    const m = out.result.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        raw = JSON.parse(m[0]);
      } catch {
        raw = undefined;
      }
    }
    if (!raw) raw = { summary: out.result };
  }
  const obj = (raw ?? {}) as { summary?: unknown; nextSteps?: unknown };
  const summary = typeof obj.summary === 'string' ? clip(obj.summary, 900) : '';
  if (!summary) throw new Error('o resumo voltou vazio');
  const nextSteps = (Array.isArray(obj.nextSteps) ? obj.nextSteps : [])
    .filter((s): s is string => typeof s === 'string' && s.trim() !== '')
    .slice(0, 3)
    .map((s) => clip(s, 200));
  return { summary, nextSteps, costUSD: typeof out.total_cost_usd === 'number' ? out.total_cost_usd : undefined };
}

// ---------------- chamada headless ao Claude ----------------

/**
 * Sem `hook-headers` nesse diretório, o hook global da Fábrica sai sem enviar nada ao painel:
 * a chamada de resumo não aparece como sessão nem gera eventos.
 */
const HEADLESS_HOME = join(tmpdir(), 'fabrica-residente-sem-hooks');

/** Roda `claude -p` com o registro na entrada padrão (fora dos argumentos, que aparecem no `ps`). */
export async function runSummaryModel(claude: string, digest: string): Promise<{ summary: string; nextSteps: string[]; costUSD?: number }> {
  const args = [
    '-p',
    '--output-format',
    'json',
    '--model',
    summaryModel(),
    '--tools',
    '',
    '--max-budget-usd',
    String(SUMMARY_BUDGET_USD),
    '--no-session-persistence',
    '--json-schema',
    JSON.stringify(SUMMARY_SCHEMA),
    SUMMARY_INSTRUCTIONS,
  ];
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      claude,
      args,
      { cwd: HOME, env: cleanEnv({ FABRICA_HOME: HEADLESS_HOME }), timeout: 150_000, maxBuffer: 4 * 1024 * 1024 },
      (err, out, stderr) => {
        if (out?.trim()) return resolve(out);
        reject(new Error(clip(String(stderr || err?.message || 'sem resposta do modelo'), 300)));
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(digest);
  });
  return parseSummaryOutput(stdout);
}

// ---------------- acesso ao kv e ao banco ----------------

function kvGet<T>(ns: string, id: string): T | undefined {
  const row = getDb().prepare('SELECT json FROM kv WHERE ns = ? AND id = ?').get(ns, id) as { json: string } | undefined;
  return row ? (JSON.parse(row.json) as T) : undefined;
}

function countEvents(kind: EventKind, since: number): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM events WHERE kind = ? AND ts >= ? AND sidechain = 0').get(kind, since) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

const costId = (sk: string, ts: number) => `${sk}@${ts}`;

// ---------------- o Residente ----------------

export class Residente {
  private store: Store;
  private teams: Teams;
  private started = false;
  private lastSeen: number | undefined;
  private cap = DEFAULT_CAP_USD;
  private capAction: CapAction = 'warn';
  private capBonus: { day: string; usd: number } | undefined;
  private dailyPausedDay: string | null = null;
  private externalPause: { paused: boolean; reason?: string } = { paused: false };
  private summary: ResidenteSummary | undefined;
  private summarizing: Promise<ResidenteSummary | null> | null = null;
  /** Avisos que a Fábrica já viu (abertos agora ou ainda não resolvidos). */
  private open = new Map<string, OpenAlert>();
  /** Avisos ignorados pelo usuário: id -> quando ignorou. */
  private dismissed = new Map<string, number>();
  private resolved: ResolvedAlert[] = [];
  /** Custo por sessão, em pontos de tempo. Fica na memória e no kv, e alimenta o gasto de hoje e desde a visita. */
  private ledger = new Map<string, CostSession>();
  private capNotified = new Set<string>();
  private lastPrune = 0;
  /** Chamado quando o orçamento estoura com ação "pausar": interrompe agentes ativos sem matar o contexto. */
  onBudgetPause?: (info: { spent: number; cap: number; source: 'daily' | 'squad'; reason: string }) => Promise<void> | void;

  constructor(store: Store, teams: Teams) {
    this.store = store;
    this.teams = teams;
    this.lastSeen = kvGet<{ at: number }>(NS, 'seen')?.at;
    const saved = kvGet<{ dailyCapUSD?: number; capAction?: CapAction; capBonus?: { day: string; usd: number } }>(NS, 'settings');
    this.cap = saved?.dailyCapUSD ?? DEFAULT_CAP_USD;
    this.capAction = saved?.capAction === 'pause' ? 'pause' : 'warn';
    this.capBonus = saved?.capBonus;
    this.summary = kvGet<ResidenteSummary>(NS, 'summary');
    this.resolved = kvGet<ResolvedAlert[]>(NS, 'resolved') ?? [];
    for (const o of kvAll<OpenAlert>(NS_OPEN)) this.open.set(o.id, o);
    for (const d of kvAll<{ id: string; at: number }>(NS_DISMISSED)) this.dismissed.set(d.id, d.at);
    for (const r of kvAll<CostRow>(NS_COST)) {
      let s = this.ledger.get(r.sk);
      if (!s) {
        s = { agentKey: r.agentKey, name: r.name, startedAt: r.startedAt, obs: [] };
        this.ledger.set(r.sk, s);
      }
      s.obs.push([r.ts, r.cost]);
    }
    for (const s of this.ledger.values()) s.obs.sort((a, b) => a[0] - b[0]);
  }

  /** Liga as observações. Chame antes de `store.start()` para não perder a primeira rodada de avisos. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.store.on('alerts', (alerts: Alert[]) => this.onAlerts(alerts));
    this.store.on('agents', (agents: Agent[]) => this.onAgents(agents));
    // Só reconcilia com o estado atual se ele já tiver sido calculado (store.alerts vazio no boot não significa "nada aberto").
    if (this.store.alerts.length) this.onAlerts(this.store.alerts);
    if (this.store.agents.length) this.onAgents(this.store.agents);
  }

  // ---------------- observação ----------------

  private onAlerts(alerts: Alert[]): void {
    const now = Date.now();
    const plan = planAlertTransitions(new Set(this.open.keys()), alerts);
    for (const a of plan.opened) {
      const row: OpenAlert = { id: a.id, agentKey: a.agentKey, agentName: a.agentName, severity: a.severity, kind: a.kind, message: a.message, since: a.since, firstSeenAt: now };
      this.open.set(a.id, row);
      kvPut(NS_OPEN, a.id, row);
    }
    for (const a of plan.updated) {
      const row = this.open.get(a.id);
      if (!row) continue;
      row.agentName = a.agentName;
      row.severity = a.severity;
      row.message = a.message;
    }
    if (plan.resolved.length) {
      for (const id of plan.resolved) {
        const row = this.open.get(id);
        this.open.delete(id);
        kvDelete(NS_OPEN, id);
        // Ignorado e resolvido: sai do "ignorados" e vai para o histórico marcado como ignorado.
        const ignored = this.dismissed.delete(id);
        kvDelete(NS_DISMISSED, id);
        if (row) this.resolved.unshift({ ...row, resolvedAt: now, ignored });
      }
      this.resolved = this.resolved.slice(0, RESOLVED_MAX);
      kvPut(NS, 'resolved', this.resolved);
    }
    // Ignorados que não estão mais abertos (ex.: resolveram com o servidor parado) também saem.
    const openIds = new Set(alerts.map((a) => a.id));
    for (const id of [...this.dismissed.keys()]) {
      if (openIds.has(id)) continue;
      this.dismissed.delete(id);
      kvDelete(NS_DISMISSED, id);
    }
  }

  private onAgents(agents: Agent[]): void {
    const now = Date.now();
    let changed = false;
    for (const a of agents) {
      const cost = a.costUSD;
      if (cost === undefined) continue;
      const sk = a.sessionId ?? a.key;
      let s = this.ledger.get(sk);
      if (!s) {
        s = { agentKey: a.key, name: a.name, startedAt: a.startedAt, obs: [] };
        this.ledger.set(sk, s);
      }
      const last = s.obs[s.obs.length - 1];
      if (last && cost <= last[1] + 1e-9) continue;
      const ts = Math.max(now, (last?.[0] ?? 0) + 1);
      s.obs.push([ts, cost]);
      s.agentKey = a.key;
      s.name = a.name;
      const row: CostRow = { sk, ts, cost, agentKey: a.key, name: a.name, startedAt: s.startedAt };
      kvPut(NS_COST, costId(sk, ts), row);
      changed = true;
    }
    if (changed) this.checkCap(now);
    if (now - this.lastPrune > HOUR) this.prune(now);
  }

  private prune(now: number): void {
    this.lastPrune = now;
    const cutoff = now - COST_KEEP_MS;
    for (const [sk, s] of this.ledger) {
      // Mantém o último ponto antes do corte, para continuar sabendo quanto custava no início da janela.
      let k = -1;
      s.obs.forEach(([ts], i) => {
        if (ts < cutoff) k = i;
      });
      if (k > 0) {
        for (const [ts] of s.obs.slice(0, k)) kvDelete(NS_COST, costId(sk, ts));
        s.obs.splice(0, k);
      }
      if (s.obs.length && s.obs[s.obs.length - 1][0] < cutoff) {
        for (const [ts] of s.obs) kvDelete(NS_COST, costId(sk, ts));
        this.ledger.delete(sk);
      }
    }
  }

  spendSince(t: number): number {
    let sum = 0;
    for (const s of this.ledger.values()) sum += spentSince(s.obs, t, s.startedAt);
    return sum;
  }

  /** Bônus extra liberado só para o dia de hoje. */
  bonusToday(now = Date.now()): number {
    return this.capBonus?.day === dayKey(now) ? this.capBonus.usd : 0;
  }

  /** Teto efetivo do dia (teto base + crédito extra liberado hoje). */
  effectiveCap(now = Date.now()): number {
    return Math.round((this.cap + this.bonusToday(now)) * 100) / 100;
  }

  /** Gasto acumulado no mês calendário atual. */
  spendThisMonth(now = Date.now()): number {
    const d = new Date(now);
    d.setDate(1);
    d.setHours(0, 0, 0, 0);
    return this.spendSince(d.getTime());
  }

  /** Pausa externa vinda do orçamento da squad (Databricks Apps). */
  setExternalPause(paused: boolean, reason?: string, now = Date.now()): void {
    const was = this.externalPause.paused;
    this.externalPause = { paused, reason: paused ? reason : undefined };
    if (paused && !was) {
      const msg = reason || 'Orçamento da squad atingido: agentes pausados automaticamente';
      this.store.recordEvent({ uid: `residente:squad-pause:${now}`, agentKey: 'residente', agentName: 'Residente', ts: now, kind: 'alert', title: msg });
      void this.onBudgetPause?.({ spent: this.spendSince(startOfDay(now)), cap: this.effectiveCap(now), source: 'squad', reason: msg });
    }
  }

  /** Se o orçamento atual exige pausa dos agentes, devolve o motivo; senão null. */
  budgetPauseReason(now = Date.now()): string | null {
    if (this.externalPause.paused) return this.externalPause.reason || 'Orçamento da squad atingido';
    if (this.capAction !== 'pause') return null;
    const cap = this.effectiveCap(now);
    const spent = this.spendSince(startOfDay(now));
    if (spent >= cap) return `Teto diário de ${usd(cap)} atingido (${usd(spent)} hoje)`;
    return null;
  }

  isBudgetPaused(now = Date.now()): boolean {
    return this.budgetPauseReason(now) !== null;
  }

  private saveSettings(): void {
    kvPut(NS, 'settings', { dailyCapUSD: this.cap, capAction: this.capAction, capBonus: this.capBonus });
  }

  /** Avisos do teto diário (80% e 100%) e pausa automática se `capAction === 'pause'`. */
  private checkCap(now: number): void {
    const day = dayKey(now);
    const cap = this.effectiveCap(now);
    const spent = this.spendSince(startOfDay(now));
    for (const level of [80, 100]) {
      if (spent < (cap * level) / 100) continue;
      const uid = `residente:cap:${day}:${level}:${cap.toFixed(2)}`;
      if (this.capNotified.has(uid)) continue;
      this.capNotified.add(uid);
      const title =
        level === 100
          ? this.capAction === 'pause'
            ? `Teto diário de ${usd(cap)} atingido (${usd(spent)}): pausando agentes automaticamente`
            : `Teto diário de ${usd(cap)} atingido: já são ${usd(spent)} hoje`
          : `Gasto de hoje chegou a ${level}% do teto (${usd(spent)} de ${usd(cap)})`;
      this.store.recordEvent({ uid, agentKey: 'residente', agentName: 'Residente', ts: now, kind: 'alert', title });
    }
    if (this.capAction === 'pause' && spent >= cap) {
      const pauseKey = `${day}:${cap.toFixed(2)}`;
      if (this.dailyPausedDay !== pauseKey) {
        this.dailyPausedDay = pauseKey;
        const reason = `Teto diário de ${usd(cap)} atingido (${usd(spent)} hoje)`;
        void this.onBudgetPause?.({ spent, cap, source: 'daily', reason });
      }
    } else if (spent < cap) {
      this.dailyPausedDay = null;
    }
  }

  // ---------------- leitura ----------------

  private windowStart(now: number): number {
    return Math.max(this.lastSeen ?? now - DAY, now - WINDOW_MAX_MS);
  }

  private doneTasksSince(since: number): string[] {
    const out: string[] = [];
    for (const t of this.teams.list()) {
      for (const task of t.tasks) {
        if (task.doneAt && task.doneAt >= since) out.push(`${t.name} · ${task.id} ${task.title} (${task.role})`);
      }
    }
    return out;
  }

  private alertsSince(since: number): number {
    let n = 0;
    for (const o of this.open.values()) if (o.firstSeenAt >= since) n++;
    for (const r of this.resolved) if (r.firstSeenAt >= since) n++;
    return n;
  }

  private gather(now: number): Gathered {
    const since = this.windowStart(now);
    const events = queryEvents({ since, kinds: NOTABLE_KINDS, limit: 600 }).filter(isNotable);
    const tasks = this.doneTasksSince(since);
    const counts: ResidenteCounts = {
      prompts: countEvents('prompt', since),
      tasksDone: tasks.length,
      alerts: this.alertsSince(since),
      costUSD: this.spendSince(since),
    };
    return { since, events, counts };
  }

  private efficiencyToday(dayStart: number): ResidenteEfficiency {
    let tasksDoneToday = 0;
    let totalTaskCostToday = 0;
    let withCost = 0;
    for (const t of this.teams.list()) {
      for (const task of t.tasks) {
        if (task.doneAt && task.doneAt >= dayStart) {
          tasksDoneToday++;
          if (typeof task.costUSD === 'number') {
            totalTaskCostToday += task.costUSD;
            withCost++;
          }
        }
      }
    }
    return {
      tasksDoneToday,
      totalTaskCostToday: +totalTaskCostToday.toFixed(4),
      avgCostPerTaskUSD: withCost > 0 ? +(totalTaskCostToday / withCost).toFixed(4) : null,
    };
  }

  state(now = Date.now()): ResidenteState {
    const g = this.gather(now);
    const dayStart = startOfDay(now);
    const today = this.spendSince(dayStart);
    const cap = this.effectiveCap(now);
    const pauseReason = this.budgetPauseReason(now);
    const pauseSource = this.externalPause.paused ? 'squad' : pauseReason ? 'daily' : undefined;
    return {
      now,
      lastSeen: this.lastSeen ?? null,
      since: g.since,
      counts: g.counts,
      notable: groupNotable(g.events),
      summary: this.summary ?? null,
      openAlerts: this.store.alerts.filter((a) => !this.dismissed.has(a.id)),
      ignoredAlerts: this.store.alerts.filter((a) => this.dismissed.has(a.id)),
      resolvedAlerts: this.resolved,
      journal: queryEvents({ kinds: JOURNAL_KINDS, limit: 200 }).reverse().map(clipEvent),
      spend: {
        today,
        cap,
        baseCap: this.cap,
        bonusToday: this.bonusToday(now),
        action: this.capAction,
        paused: pauseReason !== null,
        pauseReason: pauseReason ?? undefined,
        pauseSource,
        since: dayStart,
      },
      efficiency: this.efficiencyToday(dayStart),
      summarizing: this.summarizing !== null,
    };
  }

  // ---------------- ações ----------------

  /** `close` marca a última visita. `open` só devolve a janela atual (a janela não anda enquanto o painel está aberto). */
  markSeen(phase: 'open' | 'close', now = Date.now()): number | null {
    if (phase === 'close') {
      this.lastSeen = now;
      kvPut(NS, 'seen', { at: now });
    }
    return this.lastSeen ?? null;
  }

  dismiss(id: string, now = Date.now()): void {
    this.dismissed.set(id, now);
    kvPut(NS_DISMISSED, id, { id, at: now });
  }

  restore(id: string): void {
    this.dismissed.delete(id);
    kvDelete(NS_DISMISSED, id);
  }

  setCap(value: number, now = Date.now()): number {
    this.cap = Math.round(value * 100) / 100;
    this.saveSettings();
    this.checkCap(now);
    return this.cap;
  }

  setCapAction(action: CapAction, now = Date.now()): CapAction {
    this.capAction = action;
    this.saveSettings();
    this.checkCap(now);
    return this.capAction;
  }

  /** Libera crédito extra para o dia atual e retoma o trabalho sem perder o contexto das sessões. */
  resumeBudget(addUSD: number, now = Date.now()): ResidenteSpend {
    const day = dayKey(now);
    const prev = this.capBonus?.day === day ? this.capBonus.usd : 0;
    const add = Math.round(addUSD * 100) / 100;
    this.capBonus = { day, usd: Math.round((prev + add) * 100) / 100 };
    this.dailyPausedDay = null;
    this.saveSettings();
    this.store.recordEvent({
      uid: `residente:budget-resume:${now}`,
      agentKey: 'residente',
      agentName: 'Residente',
      ts: now,
      kind: 'alert',
      title: `Orçamento retomado: +${usd(add)} liberados para hoje (novo teto: ${usd(this.effectiveCap(now))})`,
    });
    this.checkCap(now);
    return this.state(now).spend;
  }

  /** Resume o que aconteceu desde a última visita. Devolve null se não há nada novo. */
  summarize(now = Date.now()): Promise<ResidenteSummary | null> {
    if (this.summarizing) return this.summarizing;
    const g = this.gather(now);
    if (!g.events.length && !g.counts.tasksDone && !g.counts.alerts) return Promise.resolve(null);
    const byAgent = new Map<string, { name: string; project?: string; events: AgentEvent[] }>();
    for (const e of g.events) {
      let grp = byAgent.get(e.agentKey);
      if (!grp) {
        grp = { name: e.agentName ?? e.agentKey, project: this.store.agents.find((a) => a.key === e.agentKey)?.project, events: [] };
        byAgent.set(e.agentKey, grp);
      }
      grp.events.push(e);
    }
    const digest = buildDigest({
      now,
      since: g.since,
      counts: g.counts,
      spend: { today: this.spendSince(startOfDay(now)), cap: this.cap },
      tasks: this.doneTasksSince(g.since),
      openAlerts: this.store.alerts.map((a) => `${a.agentName} (${SEV_LABEL[a.severity]}): ${a.message}`),
      resolvedAlerts: this.resolved.filter((r) => r.resolvedAt >= g.since).map((r) => `${r.agentName}: ${r.message}`),
      groups: [...byAgent.values()].map((grp) => ({ ...grp, events: grp.events.slice(-25) })),
    });
    const job: Promise<ResidenteSummary | null> = (async () => {
      const claude = await this.store.resolveClaude();
      const out = await runSummaryModel(claude, digest);
      const s: ResidenteSummary = { summary: out.summary, nextSteps: out.nextSteps, costUSD: out.costUSD, at: Date.now(), since: g.since };
      this.summary = s;
      kvPut(NS, 'summary', s);
      return s;
    })().finally(() => {
      this.summarizing = null;
    });
    this.summarizing = job;
    return job;
  }

  // ---------------- rotas ----------------

  registerRoutes(route: RouteFn, h: Helpers): void {
    route('GET', '/api/residente/state', (_req, res) => h.json(res, 200, this.state()));

    route('POST', '/api/residente/seen', async (req, res) => {
      const b = await h.readBody<{ phase?: string }>(req);
      h.json(res, 200, { lastSeen: this.markSeen(b.phase === 'open' ? 'open' : 'close') });
    });

    route('POST', '/api/residente/dismiss', async (req, res) => {
      const b = await h.readBody<{ id?: string; restore?: boolean }>(req);
      const id = (b.id ?? '').trim();
      if (!id) throw new h.HttpError(400, 'id do aviso é obrigatório');
      if (b.restore) {
        this.restore(id);
      } else {
        if (!this.store.alerts.some((a) => a.id === id)) throw new h.HttpError(404, 'este aviso não está mais aberto');
        this.dismiss(id);
      }
      h.json(res, 200, { ok: true });
    });

    route('POST', '/api/residente/settings', async (req, res) => {
      const b = await h.readBody<{ dailyCapUSD?: unknown; capAction?: unknown }>(req);
      if (b.dailyCapUSD === undefined && b.capAction === undefined) throw new h.HttpError(400, 'informe dailyCapUSD ou capAction');
      if (b.dailyCapUSD !== undefined) {
        if (typeof b.dailyCapUSD !== 'number') throw new h.HttpError(400, 'o teto diário precisa ser um número');
        const v = Number(b.dailyCapUSD);
        if (!Number.isFinite(v) || v < 0.5 || v > 10_000) throw new h.HttpError(400, 'o teto diário precisa ficar entre US$ 0,50 e US$ 10.000');
        this.setCap(v);
      }
      if (b.capAction !== undefined) {
        if (b.capAction !== 'warn' && b.capAction !== 'pause') throw new h.HttpError(400, 'capAction deve ser "warn" ou "pause"');
        this.setCapAction(b.capAction);
      }
      h.json(res, 200, { dailyCapUSD: this.cap, capAction: this.capAction, spend: this.state().spend });
    });

    route('POST', '/api/residente/budget/resume', async (req, res) => {
      const b = await h.readBody<{ addUSD?: unknown }>(req);
      const raw = b.addUSD === undefined ? 5 : b.addUSD;
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0.5 || raw > 10_000) {
        throw new h.HttpError(400, 'o crédito extra precisa ficar entre US$ 0,50 e US$ 10.000');
      }
      h.json(res, 200, { ok: true, spend: this.resumeBudget(raw) });
    });

    route('POST', '/api/residente/summarize', async (_req, res) => {
      try {
        h.json(res, 200, { summary: await this.summarize() });
      } catch (err) {
        h.json(res, 502, { error: `não consegui resumir agora: ${(err as Error).message}` });
      }
    });
  }
}
