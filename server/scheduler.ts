// Agendados: cada gatilho vira uma rodada headless do Claude Code (`claude -p`), sem janela,
// com escopo de ferramentas, limite de tempo e de custo. O resumo vai para o Quadro dos agentes.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync, watch, type FSWatcher } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { kvAll, kvDelete, kvPut } from './db.ts';
import { HOME } from './config.ts';
import { cleanEnv } from './tmux.ts';
import { RECIPES } from './recipes.ts';
import type { Store } from './store.ts';
import type { Agent, AgentState } from '../shared/types.ts';
import {
  describeTrigger,
  type QuadroEntry,
  type Run,
  type RunStatus,
  type Schedule,
  type ScheduleInput,
  type ScheduleScope,
  type ScheduleView,
  type Trigger,
  type TriggerType,
} from '../shared/schedules.ts';

const MAX_PARALLEL = 2;
const RUNS_KEPT = 30;
const TICK_MS = 10_000;
const SUMMARY_MAX = 600;
const MAX_CAPTURE = 8 * 1024 * 1024;
/** Modelo dos agendados sem modelo escolhido (⚙️ Configurações → FABRICA_SCHEDULE_MODEL), lido a cada uso. */
const defaultModel = () => process.env.FABRICA_SCHEDULE_MODEL || 'sonnet';
const DEFAULT_BUDGET = 0.5;
const DEFAULT_TIMEOUT_MIN = 10;
/** Ferramentas que alteram arquivos: negadas por padrão, a não ser que estejam no escopo. */
const WRITE_TOOLS = ['Edit', 'Write', 'NotebookEdit'];
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'NotebookEdit', 'Grep', 'Glob']);
const IGNORED_SEGMENTS = new Set(['.git', 'node_modules', '.fabrica', '.DS_Store']);
const RUN_LABEL: Record<RunStatus, string> = {
  running: 'rodando',
  ok: 'concluída',
  error: 'falhou',
  timeout: 'estourou o tempo',
  needs_you: 'precisa de você',
};

type AgentTrigger = Extract<Trigger, { type: 'agent-stopped' }>;
type FilesTrigger = Extract<Trigger, { type: 'files' }>;

// ---------------- funções puras (testadas em server/test/scheduler.test.ts) ----------------

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

export function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

export function parseHHMM(at: string): { h: number; m: number } | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(at);
  return m ? { h: Number(m[1]), m: Number(m[2]) } : null;
}

/** Horário `at` (HH:MM, local) no dia de `day`. */
export function atTime(at: string, day: Date): Date {
  const hm = parseHHMM(at) ?? { h: 0, m: 0 };
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hm.h, hm.m, 0, 0);
}

function onWeekday(weekdays: number[] | undefined, day: Date): boolean {
  return !weekdays?.length || weekdays.includes(day.getDay());
}

/** Um disparo diário é devido quando já passou do horário hoje e ainda não disparou nesta data-alvo. */
export function dailyDue(at: string, weekdays: number[] | undefined, now: Date, lastFiredMs?: number): boolean {
  if (!onWeekday(weekdays, now)) return false;
  const target = atTime(at, now).getTime();
  return now.getTime() >= target && (lastFiredMs ?? 0) < target;
}

/** Próximo horário diário depois de `now`. */
export function nextDailyAt(at: string, weekdays: number[] | undefined, now: Date): Date {
  for (let d = 0; d <= 7; d++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + d);
    if (!onWeekday(weekdays, day)) continue;
    const t = atTime(at, day);
    if (t.getTime() > now.getTime()) return t;
  }
  return atTime(at, now);
}

export function intervalDue(minutes: number, nowMs: number, lastFiredMs: number): boolean {
  return nowMs - lastFiredMs >= minutes * 60_000;
}

function globBody(g: string): string {
  let out = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end > i) {
        out += `(?:${g
          .slice(i + 1, end)
          .split(',')
          .map(globBody)
          .join('|')})`;
        i = end;
      } else {
        out += '\\{';
      }
    } else {
      out += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
    }
  }
  return out;
}

/** Glob de caminhos relativos à pasta de trabalho: `**` atravessa pastas, `*` não, `{a,b}` é alternativa. */
export function globToRegex(glob: string): RegExp {
  return new RegExp(`^${globBody(glob)}$`);
}

export function shouldIgnore(rel: string): boolean {
  return rel.split(/[\\/]/).some((seg) => IGNORED_SEGMENTS.has(seg));
}

/** Agrupa caminhos e só entrega depois de `delayMs` sem novidades (debounce de cauda). */
export class Debouncer {
  private readonly delayMs: number;
  private readonly onFlush: (items: string[]) => void;
  private items = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  constructor(delayMs: number, onFlush: (items: string[]) => void) {
    this.delayMs = delayMs;
    this.onFlush = onFlush;
  }

  push(item: string): void {
    this.items.add(item);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      const list = [...this.items];
      this.items.clear();
      this.onFlush(list);
    }, this.delayMs);
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.items.clear();
  }
}

export function agentStopped(prev: AgentState | undefined, next: AgentState): boolean {
  return prev === 'working' && (next === 'waiting' || next === 'idle');
}

export function agentTriggerMatches(t: AgentTrigger, s: { cwd: string }, a: { key: string; cwd: string }): boolean {
  if (t.agentKey) return t.agentKey === a.key;
  if (t.cwdMatch === false) return true;
  return resolve(a.cwd) === resolve(s.cwd);
}

export interface ClaudeArgInput {
  scope: ScheduleScope;
  model: string;
  maxBudgetUSD: number;
  sessionId: string;
}

/**
 * Argumentos do `claude -p` para um escopo. Nunca usa bypassPermissions nem --dangerously-skip-permissions:
 * só o que está em --allowedTools é liberado, e o que pediria confirmação é negado (--permission-prompts none).
 * Escrita fica negada, salvo se estiver no escopo, mesmo que a sua configuração global libere mais.
 */
export function buildClaudeArgs(i: ClaudeArgInput): string[] {
  const args = [
    '-p',
    '--output-format',
    'json',
    '--session-id',
    i.sessionId,
    '--no-session-persistence',
    '--permission-mode',
    i.scope.permissionMode ?? 'default',
    '--permission-prompts',
    'none',
    '--max-budget-usd',
    String(i.maxBudgetUSD),
    '--model',
    i.model,
  ];
  const allowed = unique(i.scope.allowedTools);
  if (allowed.length) args.push(`--allowedTools=${allowed.join(',')}`);
  const bases = new Set(allowed.map((t) => t.split('(')[0].trim()));
  const denied = WRITE_TOOLS.filter((t) => !bases.has(t));
  if (denied.length) args.push(`--disallowedTools=${denied.join(',')}`);
  for (const d of i.scope.addDirs) args.push('--add-dir', d);
  return args;
}

/** Prefixo de um comando Bash para virar regra: `npm test -- --watch` → `npm test`. */
export function commandPrefix(cmd: string): string {
  const [first = '', second = ''] = cmd.trim().split(/\s+/);
  return second && /^[a-z][\w:-]*$/i.test(second) ? `${first} ${second}` : first;
}

export interface Denial {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
}

function isInside(path: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return !rel.startsWith('..') && !isAbsolute(rel);
}

/** Texto da regra que teria liberado uma negação, pronto para mostrar ao usuário. */
export function neededRule(d: Denial, ctx: { cwd: string; scope: ScheduleScope }): string {
  const name = d.tool_name ?? 'ferramenta';
  const input = d.tool_input ?? {};
  if (name === 'Bash') {
    const p = commandPrefix(typeof input.command === 'string' ? input.command : '');
    return p ? `libere Bash(${p}*) no escopo` : 'libere Bash no escopo';
  }
  const path = typeof input.file_path === 'string' ? input.file_path : typeof input.path === 'string' ? input.path : undefined;
  if (FILE_TOOLS.has(name) && path && isAbsolute(path) && ![ctx.cwd, ...ctx.scope.addDirs].some((root) => isInside(path, root))) {
    return `libere a pasta ${dirname(path)} em "Pastas extras"`;
  }
  return `libere ${name} no escopo`;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: string;
}

export interface Outcome {
  status: RunStatus;
  summary: string;
  costUSD?: number;
  needs: string[];
}

interface ClaudeJson {
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  total_cost_usd?: unknown;
  permission_denials?: unknown;
}

// Fallback quando a saída não traz `permission_denials`: a resposta em texto diz que faltou permissão.
const BLOCKED_TEXT = /permiss[ãa]o\S*\s.{0,40}?(negad|bloquead|recusad)|permission.{0,30}denied|(negad|bloquead)\w* .{0,30}permiss|falta[mr]?\s+(a\s+|o\s+)?permiss|sem permiss[ãa]o|precisa de permiss[ãa]o/i;
const TOOL_IN_TEXT = /\b(Bash|Read|Write|Edit|NotebookEdit|Grep|Glob|WebFetch|WebSearch)\b/;

function parseJson(raw: string): ClaudeJson | undefined {
  const text = raw.trim();
  const tryParse = (s: string): ClaudeJson | undefined => {
    try {
      const v: unknown = JSON.parse(s);
      return v && typeof v === 'object' ? (v as ClaudeJson) : undefined;
    } catch {
      return undefined;
    }
  };
  return tryParse(text) ?? tryParse(text.split('\n').filter(Boolean).pop() ?? '');
}

/** Converte a saída do `claude -p --output-format json` (ou a falha do processo) num resultado de rodada. */
export function parseRunOutput(ex: ExecResult, ctx: { cwd: string; scope: ScheduleScope }): Outcome {
  const tail = (ex.stderr || ex.stdout || '').trim().slice(-300);
  if (ex.error) return { status: 'error', summary: `Não consegui iniciar o Claude: ${ex.error}`, needs: [] };
  if (ex.timedOut) return { status: 'timeout', summary: `Passou do limite de tempo e foi encerrada.${tail ? ` Última saída: ${tail}` : ''}`, needs: [] };
  const out = parseJson(ex.stdout);
  if (!out) return { status: 'error', summary: `Saída inesperada do Claude (código ${ex.code ?? '?'}). ${tail}`.trim(), needs: [] };

  const text = typeof out.result === 'string' ? out.result.trim() : '';
  const costUSD = typeof out.total_cost_usd === 'number' ? out.total_cost_usd : undefined;
  const denials = Array.isArray(out.permission_denials) ? (out.permission_denials as Denial[]) : [];
  const needs = unique(denials.map((d) => neededRule(d, ctx)));

  if (out.subtype === 'error_max_budget_usd') return { status: 'error', summary: `Limite de custo atingido.${text ? ` ${text}` : ''}`, costUSD, needs };
  if (needs.length) return { status: 'needs_you', summary: text || 'A rodada parou por falta de permissão.', costUSD, needs };
  if (out.is_error || (out.subtype && out.subtype !== 'success')) {
    return { status: 'error', summary: text || `Terminou com erro (${out.subtype ?? 'desconhecido'}).`, costUSD, needs: [] };
  }
  if (BLOCKED_TEXT.test(text)) {
    const tool = TOOL_IN_TEXT.exec(text)?.[1];
    const rule = tool ? `libere ${tool} no escopo` : 'revise o escopo';
    return { status: 'needs_you', summary: text, costUSD, needs: [`${rule} (a rodada relatou bloqueio de permissão; confira o resumo)`] };
  }
  return { status: 'ok', summary: text || '(sem texto na resposta)', costUSD, needs: [] };
}

/** Missão + contexto da rodada. O Claude não tem memória entre rodadas: o resumo anterior entra aqui. */
export function buildPrompt(s: Pick<Schedule, 'name' | 'mission' | 'cwd' | 'limits' | 'scope'>, ctx: { reason: string; extra: string[]; previous?: string }): string {
  const allowed = s.scope.allowedTools.length ? s.scope.allowedTools.join(', ') : 'nenhuma (só raciocínio e leitura da própria resposta)';
  return [
    s.mission,
    '',
    '---',
    `Contexto desta rodada (agendado "${s.name}", disparado pela Fábrica Agêntica):`,
    `- Gatilho: ${ctx.reason}`,
    ...ctx.extra.map((x) => `- ${x}`),
    `- Pasta de trabalho: ${s.cwd}`,
    `- Limites: até ${s.limits.timeoutMin} min e US$ ${s.limits.maxBudgetUSD}. Seja objetivo.`,
    `- Ferramentas pré-aprovadas: ${allowed}. Se a missão pedir outra ferramenta ou pasta, tente usá-la mesmo assim: a Fábrica bloqueia e registra a regra exata que faltou. Não contorne bloqueios.`,
    ctx.previous ? `- Resumo da rodada anterior (não repita o que já foi reportado): ${clip(ctx.previous, 400)}` : '',
    '- Formato: comece com um resumo de até 500 caracteres (ele vai para o Quadro dos agentes); depois, se precisar, os detalhes.',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

// ---------------- validação de entrada ----------------

function expandHome(p: string): string {
  return p.startsWith('~') ? join(HOME, p.slice(1)) : p;
}

function isDir(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function numIn(v: unknown, def: number, min: number, max: number, label: string): number {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${label} deve estar entre ${min} e ${max}`);
  return n;
}

function parseTriggers(raw: unknown): Trigger[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('gatilhos inválidos');
  if (raw.length > 12) throw new Error('gatilhos demais (máx. 12)');
  return raw.map((x): Trigger => {
    const t = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    switch (t.type) {
      case 'daily': {
        const at = typeof t.at === 'string' ? t.at : '';
        if (!parseHHMM(at)) throw new Error(`horário inválido: "${at}" (use HH:MM)`);
        const weekdays = Array.isArray(t.weekdays)
          ? [...new Set(t.weekdays.map(Number))].filter((n) => Number.isInteger(n) && n >= 0 && n <= 6).sort((a, b) => a - b)
          : [];
        return weekdays.length && weekdays.length < 7 ? { type: 'daily', at, weekdays } : { type: 'daily', at };
      }
      case 'interval': {
        const minutes = Math.round(Number(t.minutes));
        if (!(minutes >= 5 && minutes <= 10080)) throw new Error('intervalo deve ficar entre 5 min e 1 semana');
        return { type: 'interval', minutes };
      }
      case 'files': {
        const glob = typeof t.glob === 'string' ? t.glob.trim() : '';
        if (!glob || glob.length > 200 || glob.startsWith('/') || glob.split(/[\\/]/).includes('..')) {
          throw new Error(`padrão de arquivos inválido: "${glob}" (relativo à pasta, ex.: src/**)`);
        }
        return { type: 'files', glob, debounceSec: Math.round(numIn(t.debounceSec, 20, 5, 600, 'espera (s)')) };
      }
      case 'agent-stopped': {
        const agentKey = typeof t.agentKey === 'string' && t.agentKey ? t.agentKey : undefined;
        return { type: 'agent-stopped', agentKey, cwdMatch: t.cwdMatch === false ? false : undefined };
      }
      case 'manual':
        return { type: 'manual' };
      default:
        throw new Error(`gatilho desconhecido: ${String(t.type)}`);
    }
  });
}

// Nomes de ferramenta do Claude Code são PascalCase (Read, Bash…) ou mcp__servidor__ferramenta.
const RULE_RE = /^([A-Z][A-Za-z]*|mcp__[\w.-]+)(\(.*\))?$/;

function parseScope(raw: unknown): ScheduleScope {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const lines = (v: unknown): string[] => (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean);
  const allowedTools = unique(lines(s.allowedTools));
  if (allowedTools.length > 60) throw new Error('escopo grande demais (máx. 60 regras)');
  for (const t of allowedTools) {
    if (t.length > 160 || /[,\r\n]/.test(t)) throw new Error(`regra inválida: "${t}" (uma por linha, sem vírgulas)`);
    if (!RULE_RE.test(t)) throw new Error(`regra inválida: "${t}" (ex.: Read, Grep, Bash(npm test*))`);
  }
  const addDirs = unique(lines(s.addDirs).map((d) => resolve(expandHome(d))));
  for (const d of addDirs) if (!isDir(d)) throw new Error(`pasta extra não existe: ${d}`);
  return { allowedTools, addDirs, permissionMode: s.permissionMode === 'plan' ? 'plan' : 'default' };
}

/** Valida e normaliza o que chega do formulário. Lança Error com mensagem para o usuário. */
export function parseScheduleInput(raw: unknown): ScheduleInput {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const name = str(b.name, 60);
  if (!name) throw new Error('dê um nome ao agendado');
  const mission = str(b.mission, 4001);
  if (!mission) throw new Error('escreva a missão do agente');
  if (mission.length > 4000) throw new Error('missão muito longa (máx. 4000 caracteres)');
  const cwdRaw = str(b.cwd, 500);
  if (!cwdRaw) throw new Error('escolha a pasta de trabalho');
  const cwd = resolve(expandHome(cwdRaw));
  if (!isDir(cwd)) throw new Error(`pasta não existe: ${cwdRaw}`);
  const model = str(b.model, 60);
  if (model && !/^[\w.\-[\]]+$/.test(model)) throw new Error(`modelo inválido: "${model}"`);
  const limitsRaw = (b.limits && typeof b.limits === 'object' ? b.limits : {}) as Record<string, unknown>;
  return {
    name,
    emoji: str(b.emoji, 8) || '⏰',
    recipeId: str(b.recipeId, 60) || undefined,
    mission,
    cwd,
    enabled: b.enabled !== false,
    model: model || undefined,
    triggers: parseTriggers(b.triggers),
    limits: {
      maxBudgetUSD: numIn(limitsRaw.maxBudgetUSD, DEFAULT_BUDGET, 0.01, 20, 'limite de custo (US$)'),
      timeoutMin: Math.round(numIn(limitsRaw.timeoutMin, DEFAULT_TIMEOUT_MIN, 1, 120, 'limite de tempo (min)')),
    },
    scope: parseScope(b.scope),
  };
}

// ---------------- processo ----------------

/** Sinal para o grupo do processo (o claude e o que ele abriu, ex.: um Bash da rodada). */
function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* já terminou */
    }
  }
}

/** Roda o `claude` com o prompt pela entrada padrão (evita ambiguidade com flags variádicas) e respeita o tempo limite. */
export function runProcess(
  bin: string,
  args: string[],
  input: string,
  o: { cwd: string; timeoutMs: number; onSpawn?: (child: ChildProcess) => void },
): Promise<ExecResult> {
  return new Promise((done) => {
    let child: ChildProcess;
    try {
      child = spawn(bin, args, { cwd: o.cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (err) {
      done({ code: null, stdout: '', stderr: '', timedOut: false, error: (err as Error).message });
      return;
    }
    o.onSpawn?.(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let exitCode: number | null = null;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => {
      if (stdout.length < MAX_CAPTURE) stdout += c;
    });
    child.stderr?.on('data', (c: string) => {
      if (stderr.length < MAX_CAPTURE) stderr += c;
    });
    const killer = setTimeout(() => {
      timedOut = true;
      killTree(child, 'SIGTERM');
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) killTree(child, 'SIGKILL');
      }, 5_000).unref();
    }, o.timeoutMs);
    const finish = (ex: ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      done(ex);
    };
    child.on('error', (err) => finish({ code: null, stdout, stderr, timedOut, error: err.message }));
    child.on('close', (code) => finish({ code: code ?? exitCode, stdout, stderr, timedOut }));
    // Se um neto segurar o pipe depois que o processo saiu, não espera para sempre.
    child.on('exit', (code) => {
      exitCode = code;
      setTimeout(() => finish({ code, stdout, stderr, timedOut }), 1500);
    });
    child.stdin?.on('error', () => {
      /* o processo pode fechar a entrada antes de ler tudo */
    });
    child.stdin?.end(input);
  });
}

// ---------------- agendador ----------------

export class ScheduleError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface QueueItem {
  scheduleId: string;
  reason: string;
  kind: TriggerType;
  agentKey?: string;
  extra: string[];
}

interface Watch {
  watcher: FSWatcher;
  debounce: Debouncer;
}

interface Active {
  runId: string;
  child?: ChildProcess;
}

type Queued = 'started' | 'queued' | 'coalesced';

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

function slug(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'agendado';
}

export class Scheduler {
  private readonly store: Store;
  private readonly schedules = new Map<string, Schedule>();
  /** Runs por agendado, mais recente primeiro. */
  private readonly runs = new Map<string, Run[]>();
  /** Último instante em que cada gatilho disparou (chave: `${scheduleId}#${índice}`). */
  private readonly firedAt = new Map<string, number>();
  private readonly watches = new Map<string, Watch>();
  private readonly active = new Map<string, Active>();
  private queue: QueueItem[] = [];
  /** Sessões das próprias rodadas: não devem disparar gatilhos "agente parou". */
  private readonly ownSessions = new Map<string, number>();
  /** Gate de orçamento: quando devolve um motivo, novas rodadas agendadas ficam bloqueadas. */
  isPaused?: () => string | null;
  /** Callback opcional ao finalizar uma rodada (para trace unificado). */
  onRunFinished?: (schedule: Schedule, run: Run) => void;
  private agentStates = new Map<string, AgentState>();
  private timer: NodeJS.Timeout | null = null;

  constructor(store: Store) {
    this.store = store;
    for (const s of kvAll<Schedule>('schedules')) this.schedules.set(s.id, s);
    for (const r of kvAll<Run>('runs')) {
      if (!this.schedules.has(r.scheduleId)) {
        kvDelete('runs', r.id);
        continue;
      }
      const list = this.runs.get(r.scheduleId) ?? [];
      list.push(r);
      this.runs.set(r.scheduleId, list);
    }
    for (const list of this.runs.values()) {
      list.sort((a, b) => b.startedAt - a.startedAt);
      for (const r of list) {
        if (r.status !== 'running') continue;
        r.status = 'error';
        r.summary = 'Interrompida: o painel foi reiniciado durante a rodada.';
        kvPut('runs', r.id, r);
      }
      for (const old of list.splice(RUNS_KEPT)) kvDelete('runs', old.id);
    }
  }

  start(): void {
    if (this.timer) return;
    for (const s of this.schedules.values()) {
      this.resetClock(s);
      this.watchFiles(s);
    }
    this.store.on('agents', this.onAgents);
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.store.off('agents', this.onAgents);
    for (const id of [...this.watches.keys()]) this.unwatch(id);
    for (const a of this.active.values()) if (a.child) killTree(a.child, 'SIGTERM');
  }

  // ---------------- CRUD ----------------

  list(): ScheduleView[] {
    return [...this.schedules.values()].sort((a, b) => b.createdAt - a.createdAt).map((s) => this.view(s));
  }

  create(raw: unknown): ScheduleView {
    const input = parseScheduleInput(raw);
    const id = `${slug(input.name)}-${randomUUID().slice(0, 4)}`;
    const s: Schedule = { ...input, id, createdAt: Date.now() };
    this.schedules.set(id, s);
    kvPut('schedules', id, s);
    this.resetClock(s);
    this.watchFiles(s);
    return this.view(s);
  }

  update(id: string, raw: unknown): ScheduleView {
    const old = this.require(id);
    const input = parseScheduleInput(raw);
    const s: Schedule = { ...old, ...input, id, createdAt: old.createdAt, lastRunAt: old.lastRunAt };
    this.schedules.set(id, s);
    kvPut('schedules', id, s);
    this.resetClock(s);
    this.watchFiles(s);
    return this.view(s);
  }

  remove(id: string): void {
    this.require(id);
    this.unwatch(id);
    this.schedules.delete(id);
    kvDelete('schedules', id);
    for (const r of this.runs.get(id) ?? []) kvDelete('runs', r.id);
    this.runs.delete(id);
    this.queue = this.queue.filter((q) => q.scheduleId !== id);
    const running = this.active.get(id)?.child;
    if (running) killTree(running, 'SIGTERM');
  }

  runsOf(id: string): Run[] {
    this.require(id);
    return [...(this.runs.get(id) ?? [])];
  }

  /** Quadro dos agentes: resumos de todas as rodadas, mais recentes primeiro. */
  quadro(): QuadroEntry[] {
    const out: QuadroEntry[] = [];
    for (const [id, list] of this.runs) {
      const s = this.schedules.get(id);
      if (!s) continue;
      for (const run of list) out.push({ run, schedule: { id, name: s.name, emoji: s.emoji } });
    }
    return out.sort((a, b) => b.run.startedAt - a.run.startedAt).slice(0, 40);
  }

  private require(id: string): Schedule {
    const s = this.schedules.get(id);
    if (!s) throw new ScheduleError(404, 'agendado não encontrado');
    return s;
  }

  private view(s: Schedule): ScheduleView {
    return {
      ...s,
      lastRun: this.runs.get(s.id)?.[0],
      running: this.active.has(s.id),
      queued: this.queue.some((q) => q.scheduleId === s.id),
      nextRunAt: this.nextRunAt(s),
    };
  }

  private nextRunAt(s: Schedule): number | undefined {
    if (!s.enabled) return undefined;
    const now = new Date();
    let best: number | undefined;
    s.triggers.forEach((t, i) => {
      let at: number | undefined;
      if (t.type === 'daily') at = nextDailyAt(t.at, t.weekdays, now).getTime();
      else if (t.type === 'interval') at = (this.firedAt.get(`${s.id}#${i}`) ?? Date.now()) + t.minutes * 60_000;
      if (at !== undefined && (best === undefined || at < best)) best = at;
    });
    return best;
  }

  // ---------------- gatilhos ----------------

  private tick(): void {
    const now = new Date();
    for (const s of this.schedules.values()) {
      if (!s.enabled) continue;
      s.triggers.forEach((t, i) => {
        const key = `${s.id}#${i}`;
        if (t.type === 'daily' && dailyDue(t.at, t.weekdays, now, this.firedAt.get(key))) this.fire(s.id, key, t);
        else if (t.type === 'interval' && intervalDue(t.minutes, now.getTime(), this.firedAt.get(key) ?? 0)) this.fire(s.id, key, t);
      });
    }
    for (const [sid, until] of this.ownSessions) if (until < Date.now()) this.ownSessions.delete(sid);
  }

  private fire(scheduleId: string, key: string, t: Trigger): void {
    this.firedAt.set(key, Date.now());
    this.enqueue(scheduleId, describeTrigger(t), t.type);
  }

  /** Ao salvar ou subir o painel: um diário que já passou hoje não dispara na hora (não recupera o atrasado). */
  private resetClock(s: Schedule): void {
    for (const k of [...this.firedAt.keys()]) if (k.startsWith(`${s.id}#`)) this.firedAt.delete(k);
    const now = Date.now();
    s.triggers.forEach((t, i) => {
      const key = `${s.id}#${i}`;
      if (t.type === 'daily') {
        const target = atTime(t.at, new Date()).getTime();
        if (now >= target) this.firedAt.set(key, target);
      } else if (t.type === 'interval') {
        this.firedAt.set(key, now);
      }
    });
  }

  private watchFiles(s: Schedule): void {
    this.unwatch(s.id);
    const files = s.triggers.filter((t): t is FilesTrigger => t.type === 'files');
    if (!s.enabled || !files.length) return;
    const matchers = files.map((t) => globToRegex(t.glob));
    const delayMs = Math.min(...files.map((t) => t.debounceSec)) * 1000;
    const debounce = new Debouncer(delayMs, (paths) => this.onFiles(s.id, paths));
    let watcher: FSWatcher;
    try {
      watcher = watch(s.cwd, { recursive: true }, (_event, name) => {
        if (!name) return;
        const rel = String(name).split(sep).join('/');
        if (shouldIgnore(rel) || !matchers.some((re) => re.test(rel))) return;
        if (this.active.has(s.id)) return; // mudanças feitas pela própria rodada não disparam outra
        debounce.push(rel);
      });
    } catch (err) {
      console.error(`[fabrica] não consegui observar ${s.cwd} (agendado ${s.name}):`, (err as Error).message);
      return;
    }
    watcher.on('error', (err) => {
      console.error(`[fabrica] observação de ${s.cwd} falhou:`, err.message);
      this.unwatch(s.id);
    });
    this.watches.set(s.id, { watcher, debounce });
  }

  private unwatch(id: string): void {
    const w = this.watches.get(id);
    if (!w) return;
    w.debounce.cancel();
    try {
      w.watcher.close();
    } catch {
      /* já fechado */
    }
    this.watches.delete(id);
  }

  private onFiles(scheduleId: string, paths: string[]): void {
    const s = this.schedules.get(scheduleId);
    if (!s?.enabled) return;
    const shown = paths.slice(0, 12).join(', ');
    const more = paths.length > 12 ? ` (+${paths.length - 12})` : '';
    this.enqueue(scheduleId, `${paths.length} arquivo(s) mudaram`, 'files', { extra: [`Arquivos alterados: ${shown}${more}`] });
  }

  private readonly onAgents = (agents: Agent[]): void => {
    const next = new Map<string, AgentState>();
    for (const a of agents) {
      next.set(a.key, a.state);
      const prev = this.agentStates.get(a.key);
      if (agentStopped(prev, a.state) && !this.isOwn(a.sessionId)) this.onAgentStopped(a, a.state);
    }
    this.agentStates = next;
  };

  private onAgentStopped(a: Agent, next: AgentState): void {
    const label = next === 'idle' ? 'ficou parado' : 'está esperando você';
    for (const s of this.schedules.values()) {
      if (!s.enabled) continue;
      for (const t of s.triggers) {
        if (t.type !== 'agent-stopped' || !agentTriggerMatches(t, s, a)) continue;
        this.enqueue(s.id, `${a.name} ${label}`, 'agent-stopped', {
          agentKey: a.key,
          extra: [`Agente: ${a.name} (${a.cwd})`, ...(a.lastSay ? [`Última fala dele: ${clip(a.lastSay, 300)}`] : [])],
        });
      }
    }
  }

  private isOwn(sessionId?: string): boolean {
    return !!sessionId && (this.ownSessions.get(sessionId) ?? 0) > Date.now();
  }

  // ---------------- fila e execução ----------------

  /**
   * Pede uma rodada. Uma por agendado de cada vez e no máximo MAX_PARALLEL no total; o que não cabe
   * entra na fila (uma entrada por agendado: pedidos repetidos se fundem).
   */
  enqueue(scheduleId: string, reason: string, kind: TriggerType, opts: { agentKey?: string; extra?: string[] } = {}): Queued {
    const s = this.require(scheduleId);
    const paused = this.isPaused?.();
    if (paused) {
      if (kind === 'manual') throw new ScheduleError(429, `Pausado por orçamento: ${paused}`);
      return 'coalesced';
    }
    const item: QueueItem = { scheduleId, reason, kind, agentKey: opts.agentKey, extra: opts.extra ?? [] };
    const waiting = this.queue.find((q) => q.scheduleId === scheduleId);
    if (waiting) {
      waiting.reason = reason;
      waiting.kind = kind;
      waiting.agentKey = opts.agentKey ?? waiting.agentKey;
      waiting.extra = [...waiting.extra, ...item.extra].slice(-20);
      return 'coalesced';
    }
    if (!this.active.has(scheduleId) && this.active.size < MAX_PARALLEL) {
      this.startRun(s, item);
      return 'started';
    }
    this.queue.push(item);
    return 'queued';
  }

  private pump(): void {
    if (this.isPaused?.()) return;
    this.queue = this.queue.filter((q) => this.schedules.has(q.scheduleId));
    while (this.active.size < MAX_PARALLEL) {
      const i = this.queue.findIndex((q) => !this.active.has(q.scheduleId));
      if (i < 0) return;
      const [item] = this.queue.splice(i, 1);
      this.startRun(this.schedules.get(item.scheduleId)!, item);
    }
  }

  private startRun(s: Schedule, item: QueueItem): void {
    const startedAt = Date.now();
    const run: Run = {
      id: randomUUID(),
      scheduleId: s.id,
      trigger: item.reason,
      triggerType: item.kind,
      startedAt,
      status: 'running',
      triggerAgentKey: item.agentKey,
    };
    this.saveRun(run);
    this.active.set(s.id, { runId: run.id });
    this.watches.get(s.id)?.debounce.cancel();
    s.lastRunAt = startedAt;
    kvPut('schedules', s.id, s);
    this.store.recordEvent({
      uid: `schedule:${s.id}:${run.id}:start`,
      agentKey: `schedule:${s.id}`,
      agentName: s.name,
      ts: startedAt,
      kind: 'team',
      title: `${s.emoji} ${s.name}: rodada começou`,
      detail: item.reason,
    });
    void this.execute(s, run, item).then(
      (out) => this.finish(s.id, run, out),
      (err: unknown) => this.finish(s.id, run, { status: 'error', summary: `Falha inesperada: ${(err as Error).message}`, needs: [] }),
    );
  }

  private async execute(s: Schedule, run: Run, item: QueueItem): Promise<Outcome> {
    const claude = await this.store.resolveClaude();
    const sessionId = randomUUID();
    this.ownSessions.set(sessionId, Date.now() + 30 * 60_000);
    const previous = (this.runs.get(s.id) ?? []).find((r) => r.id !== run.id && r.status !== 'running' && r.summary)?.summary;
    const args = buildClaudeArgs({ scope: s.scope, model: s.model || defaultModel(), maxBudgetUSD: s.limits.maxBudgetUSD, sessionId });
    const prompt = buildPrompt(s, { reason: item.reason, extra: item.extra, previous });
    const ex = await runProcess(claude, args, prompt, {
      cwd: s.cwd,
      timeoutMs: s.limits.timeoutMin * 60_000,
      onSpawn: (child) => {
        const a = this.active.get(s.id);
        if (a?.runId === run.id) a.child = child;
      },
    });
    return parseRunOutput(ex, { cwd: s.cwd, scope: s.scope });
  }

  private finish(scheduleId: string, run: Run, out: Outcome): void {
    this.active.delete(scheduleId);
    run.status = out.status;
    run.summary = clip(out.summary, SUMMARY_MAX);
    run.costUSD = out.costUSD;
    run.needs = out.needs.length ? out.needs : undefined;
    run.durationMs = Date.now() - run.startedAt;
    const s = this.schedules.get(scheduleId);
    if (s) {
      this.saveRun(run);
      const cost = run.costUSD ? ` · US$ ${run.costUSD.toFixed(2)}` : '';
      this.store.recordEvent({
        uid: `schedule:${scheduleId}:${run.id}:end`,
        agentKey: `schedule:${scheduleId}`,
        agentName: s.name,
        ts: Date.now(),
        kind: 'team',
        title: `${s.emoji} ${s.name}: ${RUN_LABEL[run.status]}${cost}`,
        detail: [run.summary, ...(run.needs ?? []).map((n) => `Precisa de você: ${n}`)].filter(Boolean).join('\n'),
      });
      this.onRunFinished?.(s, run);
    }
    this.pump();
  }

  private saveRun(run: Run): void {
    const list = this.runs.get(run.scheduleId) ?? [];
    const i = list.findIndex((r) => r.id === run.id);
    if (i >= 0) list[i] = run;
    else list.unshift(run);
    list.sort((a, b) => b.startedAt - a.startedAt);
    for (const old of list.splice(RUNS_KEPT)) kvDelete('runs', old.id);
    this.runs.set(run.scheduleId, list);
    kvPut('runs', run.id, run);
  }

  // ---------------- rotas ----------------

  registerRoutes(route: RouteFn, h: Helpers): void {
    const dec = (s: string) => decodeURIComponent(s);
    const guard = <T>(fn: () => T): T => {
      try {
        return fn();
      } catch (err) {
        throw new h.HttpError(err instanceof ScheduleError ? err.status : 400, (err as Error).message);
      }
    };

    route('GET', '/api/schedules', (_req, res) => h.json(res, 200, this.list()));

    route('POST', '/api/schedules', async (req, res) => {
      const body = await h.readBody<Record<string, unknown>>(req);
      h.json(res, 201, guard(() => this.create(body)));
    });

    route('POST', '/api/schedules/:id', async (req, res, [id]) => {
      const body = await h.readBody<Record<string, unknown>>(req);
      h.json(res, 200, guard(() => this.update(dec(id), body)));
    });

    route('POST', '/api/schedules/:id/delete', (_req, res, [id]) => {
      guard(() => this.remove(dec(id)));
      h.json(res, 200, { ok: true });
    });

    route('POST', '/api/schedules/:id/run', (_req, res, [id]) => {
      const status = guard(() => this.enqueue(dec(id), 'Rodar agora', 'manual'));
      h.json(res, 200, { ok: true, status });
    });

    route('GET', '/api/schedules/:id/runs', (_req, res, [id]) => h.json(res, 200, guard(() => this.runsOf(dec(id)))));

    route('GET', '/api/recipes', (_req, res) => h.json(res, 200, RECIPES));

    route('GET', '/api/quadro', (_req, res) => h.json(res, 200, this.quadro()));
  }
}
