// Leitura incremental dos transcripts do Claude Code (~/.claude/projects/<cwd>/<sessionId>.jsonl).
import { open, stat, readdir } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { basename, join } from 'node:path';
import { PROJECTS_DIR } from './config.ts';
import type { AgentEvent, SubagentInfo, TokenTotals, TraceSpan } from '../shared/types.ts';

export interface PendingTool {
  id: string;
  name: string;
  desc: string;
  ts: number;
}

/** Totais fechados de encarnações anteriores da mesma sessão lógica (sessionId rotacionou com /clear ou /resume). */
export interface TotalsCarry {
  tokens?: TokenTotals;
  costUSD?: number;
  linesAdded?: number;
  linesRemoved?: number;
  toolCalls?: number;
}

export interface TranscriptSummary {
  title?: string;
  lastPrompt?: string;
  lastSay?: string;
  lastActivityAt?: number;
  costUSD?: number;
  linesAdded?: number;
  linesRemoved?: number;
  /** Total cumulativo de chamadas de ferramenta nesta encarnação. */
  toolCalls?: number;
  /** Totais cumulativos de tokens da sessão (soma de todos os modelos). */
  tokens?: TokenTotals;
  /** Totais herdados das encarnações anteriores desta sessão lógica. */
  carry?: TotalsCarry;
  model?: string;
  mode?: string;
  pending: PendingTool[];
  /** Subagentes (ferramenta Agent/Task) lançados por esta sessão. */
  subagents: SubagentInfo[];
  /** Spans recentes (LLM + ferramentas) para montar traces unificados por tarefa. */
  spans?: TraceSpan[];
}

const MAX_SPANS = 160;

function pushSpan(summary: TranscriptSummary, span: TraceSpan): void {
  const list = (summary.spans ??= []);
  list.push(span);
  if (list.length > MAX_SPANS) list.splice(0, list.length - MAX_SPANS);
}

/** Subagentes terminados ficam visíveis por meia hora (tempo de saírem de cena). */
const SUB_KEEP_DONE_MS = 30 * 60_000;
const SUB_MAX = 12;

/** Registra o lançamento de um subagente (tool_use Agent/Task na cadeia principal). */
function noteSubLaunch(summary: TranscriptSummary, id: string, desc: string, kind: string | undefined, ts: number): void {
  if (!id || summary.subagents.some((s) => s.id === id)) return;
  summary.subagents.push({ id, desc, kind, startedAt: ts });
  if (summary.subagents.length > SUB_MAX) summary.subagents.splice(0, summary.subagents.length - SUB_MAX);
}

/** Marca o resultado imediato do lançamento: síncrono terminou; assíncrono segue trabalhando. */
function noteSubResult(summary: TranscriptSummary, id: string, text: string, isError: boolean, ts: number): void {
  const s = summary.subagents.find((x) => x.id === id);
  if (!s) return;
  if (/Async agent launched/i.test(text)) {
    const m = text.match(/agentId:\s*(a[0-9a-z]+)/);
    if (m) s.agentId = m[1];
    return; // em segundo plano: quem encerra é a task-notification
  }
  s.doneAt = ts;
  s.ok = !isError;
}

/** A task-notification (agente em segundo plano terminou) casa pelo agentId. */
function noteSubNotification(summary: TranscriptSummary, text: string, ts: number): void {
  const id = text.match(/<task-id>([^<]+)<\/task-id>/)?.[1];
  if (!id) return;
  const s = summary.subagents.find((x) => x.agentId === id);
  if (!s || s.doneAt) return;
  s.doneAt = ts;
  s.ok = /<status>completed<\/status>/.test(text);
}

const INITIAL_TAIL_BYTES = 1_500_000;
const MAX_EVENTS = 250;

export function encodeCwd(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

export async function findTranscript(cwd: string, sessionId: string): Promise<string | undefined> {
  const direct = join(PROJECTS_DIR, encodeCwd(cwd), `${sessionId}.jsonl`);
  if (existsSync(direct)) return direct;
  try {
    for (const dir of await readdir(PROJECTS_DIR)) {
      const p = join(PROJECTS_DIR, dir, `${sessionId}.jsonl`);
      if (existsSync(p)) return p;
    }
  } catch {
    /* sem diretório de projetos */
  }
  return undefined;
}

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

/** Remove as marcas que o Claude Code põe em volta de texto colado. */
export function unwrapPasted(s: string): string {
  return s.replace(/<\/?pasted_content(?:\s+id="[^"]*")?>/g, '').trim();
}

/** Corta sem achatar as quebras de linha (para conversa legível). */
function keep(s: string, n: number): string {
  const t = s.replace(/\n{3,}/g, '\n\n').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

const sumNum = (a?: number, b?: number): number | undefined => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));

export const sumTokens = (a?: TokenTotals, b?: TokenTotals): TokenTotals | undefined =>
  !a && !b
    ? undefined
    : {
        input: (a?.input ?? 0) + (b?.input ?? 0),
        output: (a?.output ?? 0) + (b?.output ?? 0),
        cacheRead: (a?.cacheRead ?? 0) + (b?.cacheRead ?? 0),
        cacheCreate: (a?.cacheCreate ?? 0) + (b?.cacheCreate ?? 0),
      };

/** Junta dois carries (o acumulado anterior com o fechamento de mais uma encarnação). */
export function mergeCarry(a: TotalsCarry | undefined, b: TotalsCarry | undefined): TotalsCarry {
  return {
    tokens: sumTokens(a?.tokens, b?.tokens),
    costUSD: sumNum(a?.costUSD, b?.costUSD),
    linesAdded: sumNum(a?.linesAdded, b?.linesAdded),
    linesRemoved: sumNum(a?.linesRemoved, b?.linesRemoved),
    toolCalls: sumNum(a?.toolCalls, b?.toolCalls),
  };
}

/** Totais para exibição: encarnação atual + herdados das anteriores. */
export function totalWithCarry(s: TranscriptSummary): { costUSD?: number; linesAdded?: number; linesRemoved?: number; tokens?: TokenTotals; toolCalls?: number } {
  return {
    costUSD: sumNum(s.carry?.costUSD, s.costUSD),
    linesAdded: sumNum(s.carry?.linesAdded, s.linesAdded),
    linesRemoved: sumNum(s.carry?.linesRemoved, s.linesRemoved),
    tokens: sumTokens(s.carry?.tokens, s.tokens),
    toolCalls: sumNum(s.carry?.toolCalls, s.toolCalls),
  };
}

/** Descrição curta, em português, do que uma ferramenta está fazendo. */
export function describeTool(name: string, input: Record<string, unknown> = {}): { title: string; detail?: string } {
  const file = str(input.file_path) || str(input.notebook_path) || str(input.path);
  switch (name) {
    case 'Bash':
      return { title: str(input.description) ? `Rodando: ${clip(str(input.description), 70)}` : 'Rodando comando', detail: str(input.command) };
    case 'Read':
      return { title: `Lendo ${basename(file) || 'arquivo'}`, detail: file };
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { title: `Editando ${basename(file) || 'arquivo'}`, detail: file };
    case 'Write':
      return { title: `Escrevendo ${basename(file) || 'arquivo'}`, detail: file };
    case 'Grep':
      return { title: `Buscando “${clip(str(input.pattern), 40)}”`, detail: str(input.path) };
    case 'Glob':
      return { title: `Procurando ${clip(str(input.pattern), 50)}` };
    case 'WebFetch': {
      let host = str(input.url);
      try {
        host = new URL(host).host;
      } catch {
        /* mantém */
      }
      return { title: `Abrindo ${host}`, detail: str(input.url) };
    }
    case 'WebSearch':
      return { title: `Pesquisando “${clip(str(input.query), 50)}”` };
    case 'Agent':
    case 'Task':
      return { title: `Subagente: ${clip(str(input.description) || str(input.subagent_type) || 'tarefa', 60)}`, detail: clip(str(input.prompt), 400) };
    case 'TodoWrite':
      return { title: 'Atualizando lista de tarefas' };
    case 'AskUserQuestion':
      return { title: 'Perguntando a você', detail: questionsText(input) };
    case 'ExitPlanMode':
      return { title: 'Plano aguardando sua aprovação' };
    case 'Skill':
      return { title: `Skill: ${str(input.skill) || str(input.command)}` };
    default:
      if (name.startsWith('mcp__')) {
        const [, server, tool] = name.split('__');
        return { title: `MCP ${server}: ${tool ?? ''}`.trim() };
      }
      return { title: name };
  }
}

function questionsText(input: Record<string, unknown>): string | undefined {
  const qs = input.questions;
  if (!Array.isArray(qs)) return undefined;
  return qs
    .map((q) => (q && typeof q === 'object' ? str((q as Record<string, unknown>).question) : ''))
    .filter(Boolean)
    .join(' | ');
}

/** Ferramentas que, enquanto pendentes, significam "precisa de você". */
export const BLOCKING_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

export function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && (c as { type?: string }).type === 'text' ? str((c as { text?: unknown }).text) : ''))
      .join('\n');
  }
  return '';
}

export function isNoiseUserText(t: string): boolean {
  const s = t.trimStart();
  return (
    !s ||
    s.startsWith('<local-command') ||
    s.startsWith('<system-reminder>') ||
    s.startsWith('<command-message>') ||
    s.startsWith('<task-notification>') ||
    s.startsWith('<user-prompt-submit-hook>') ||
    s.startsWith('<bash-input>') ||
    s.startsWith('<bash-stdout>') ||
    s.startsWith('Caveat:') ||
    s.startsWith('[Request interrupted')
  );
}

/**
 * Aplica uma linha do transcript ao resumo e devolve os eventos que ela gera.
 * Função pura (exceto pela mutação de `summary`), testável sem disco.
 * `countUsage=false` na primeira leitura da janela: aquele trecho já foi somado pelo scan completo.
 */
export function applyLine(obj: Record<string, unknown>, summary: TranscriptSummary, agentKey: string, countUsage = true): AgentEvent[] {
  const type = str(obj.type);
  const events: AgentEvent[] = [];
  const ts = obj.timestamp ? Date.parse(str(obj.timestamp)) : NaN;
  const uuid = str(obj.uuid);
  const sidechain = obj.isSidechain === true;

  switch (type) {
    case 'ai-title':
      if (str(obj.aiTitle)) summary.title = str(obj.aiTitle);
      return events;
    case 'last-prompt':
      if (str(obj.lastPrompt)) summary.lastPrompt = clip(unwrapPasted(str(obj.lastPrompt)), 300);
      return events;
    case 'cost-state': {
      if (typeof obj.totalCostUSD === 'number') summary.costUSD = obj.totalCostUSD;
      if (typeof obj.totalLinesAdded === 'number') summary.linesAdded = obj.totalLinesAdded;
      if (typeof obj.totalLinesRemoved === 'number') summary.linesRemoved = obj.totalLinesRemoved;
      return events;
    }
    case 'mode':
      if (str(obj.mode)) summary.mode = str(obj.mode);
      return events;
    case 'summary':
      if (!summary.title && str(obj.summary)) summary.title = str(obj.summary);
      return events;
  }

  if (type !== 'user' && type !== 'assistant') {
    if (!Number.isNaN(ts) && type === 'system') summary.lastActivityAt = Math.max(summary.lastActivityAt ?? 0, ts);
    return events;
  }
  if (!Number.isNaN(ts)) summary.lastActivityAt = Math.max(summary.lastActivityAt ?? 0, ts);
  const msg = obj.message as Record<string, unknown> | undefined;
  if (!msg) return events;
  const when = Number.isNaN(ts) ? Date.now() : ts;

  if (type === 'user') {
    if (obj.isMeta === true) return events;
    const content = msg.content;
    if (Array.isArray(content)) {
      content.forEach((c, i) => {
        if (!c || typeof c !== 'object') return;
        const item = c as Record<string, unknown>;
        if (item.type === 'tool_result') {
          const id = str(item.tool_use_id);
          const pending = summary.pending.find((p) => p.id === id);
          summary.pending = summary.pending.filter((p) => p.id !== id);
          const span = summary.spans?.find((s) => s.kind === 'tool' && s.id === id && s.endedAt === undefined);
          if (span) {
            span.endedAt = when;
            span.ok = item.is_error !== true;
          }
          const resultText = textFromContent(item.content) || str(item.content);
          noteSubResult(summary, id, resultText, item.is_error === true, when);
          if (item.is_error === true) {
            const text = clip(resultText, 300);
            // Negação do classificador do modo auto: não é erro da ferramenta, é uma decisão esperando o humano.
            if (/auto mode classifier|Permission for this action was denied/i.test(resultText)) {
              const reason = resultText.match(/Reason:\s*\[([^\]]+)\]/)?.[1];
              events.push({
                uid: `${uuid}:${i}`,
                agentKey,
                ts: when,
                kind: 'denied',
                title: `Modo auto negou: ${pending?.desc ?? pending?.name ?? 'uma ação'}`,
                detail: clip(reason ? `Motivo: ${reason}. A ação precisa de aprovação humana.` : text, 300),
                sidechain,
              });
            } else if (!/user doesn't want to proceed|rejected/i.test(text) || pending) {
              events.push({ uid: `${uuid}:${i}`, agentKey, ts: when, kind: 'tool_error', title: `Erro em ${pending?.name ?? 'ferramenta'}`, detail: text, sidechain });
            }
          }
        }
      });
    }
    const text = unwrapPasted(textFromContent(content));
    if (text.startsWith('<task-notification>')) noteSubNotification(summary, text, when);
    if (!sidechain && !isNoiseUserText(text)) {
      const cmd = text.match(/<command-name>([^<]+)<\/command-name>/);
      const title = cmd ? cmd[1].trim() : clip(text, 160);
      if (!cmd) summary.lastPrompt = clip(text, 300);
      events.push({ uid: `${uuid}:p`, agentKey, ts: when, kind: 'prompt', title, detail: cmd ? undefined : keep(text, 4000) });
    }
    return events;
  }

  // assistant
  if (str(msg.model) && !sidechain) summary.model = str(msg.model);
  // Tokens do turno (toda mensagem assistant traz usage; output já inclui thinking).
  if (countUsage) {
    const u = msg.usage as Record<string, unknown> | undefined;
    if (u && typeof u === 'object') {
      const turnTokens: TokenTotals = {
        input: num(u.input_tokens),
        output: num(u.output_tokens),
        cacheRead: num(u.cache_read_input_tokens),
        cacheCreate: num(u.cache_creation_input_tokens),
      };
      const t = (summary.tokens ??= { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
      t.input += turnTokens.input;
      t.output += turnTokens.output;
      t.cacheRead += turnTokens.cacheRead;
      t.cacheCreate += turnTokens.cacheCreate;
      if (!sidechain && turnTokens.input + turnTokens.output + turnTokens.cacheRead + turnTokens.cacheCreate > 0) {
        pushSpan(summary, {
          id: uuid || `llm:${when}`,
          kind: 'llm',
          name: str(msg.model) || summary.model || 'llm',
          model: str(msg.model) || summary.model,
          startedAt: when,
          endedAt: when,
          ok: true,
          tokens: turnTokens,
        });
      }
    }
  }
  const content = msg.content;
  if (!Array.isArray(content)) return events;
  content.forEach((c, i) => {
    if (!c || typeof c !== 'object') return;
    const item = c as Record<string, unknown>;
    if (item.type === 'text' && str(item.text).trim()) {
      const text = str(item.text);
      if (!sidechain) summary.lastSay = clip(text, 400);
      events.push({ uid: `${uuid}:${i}`, agentKey, ts: when, kind: 'say', title: clip(text, 160), detail: keep(text, 8000), sidechain });
    } else if (item.type === 'tool_use') {
      const name = str(item.name);
      const id = str(item.id) || `${uuid}:t${i}`;
      const input = (item.input as Record<string, unknown>) ?? {};
      const d = describeTool(name, input);
      if (countUsage) summary.toolCalls = (summary.toolCalls ?? 0) + 1;
      if (!sidechain) {
        pushSpan(summary, {
          id,
          kind: 'tool',
          name,
          startedAt: when,
          detail: d.detail ? clip(d.detail, 240) : d.title,
        });
      }
      if (!sidechain && (name === 'Agent' || name === 'Task')) {
        noteSubLaunch(summary, str(item.id), clip(str(input.description) || str(input.subagent_type) || 'subagente', 60), str(input.subagent_type) || undefined, when);
      }
      summary.pending.push({ id: str(item.id), name, desc: d.title, ts: when });
      if (summary.pending.length > 20) summary.pending.shift();
      events.push({ uid: `${uuid}:${i}`, agentKey, ts: when, kind: 'tool', title: d.title, detail: d.detail ? clip(d.detail, 600) : undefined, sidechain });
    }
  });
  return events;
}

export class TranscriptTail {
  readonly path: string;
  readonly summary: TranscriptSummary = { pending: [], subagents: [] };
  readonly events: AgentEvent[] = [];
  private offset = 0;
  private remainder = '';
  private initialized = false;
  private scanFullStarted = false;
  private agentKey: string;

  constructor(path: string, agentKey: string) {
    this.path = path;
    this.agentKey = agentKey;
  }

  setAgentKey(key: string): void {
    if (key === this.agentKey) return;
    this.agentKey = key;
    for (const e of this.events) e.agentKey = key;
  }

  /** Lê o que foi acrescentado desde a última leitura. Devolve os eventos novos. */
  async poll(): Promise<AgentEvent[]> {
    let size: number;
    try {
      size = (await stat(this.path)).size;
    } catch {
      return [];
    }
    if (size < this.offset) {
      // arquivo truncado/reescrito: recomeça
      this.offset = 0;
      this.remainder = '';
    }
    if (size === this.offset) return [];

    let start = this.offset;
    let skipFirstLine = false;
    if (!this.initialized && size > INITIAL_TAIL_BYTES) {
      start = size - INITIAL_TAIL_BYTES;
      skipFirstLine = true;
    }
    const fh = await open(this.path, 'r');
    let chunk: string;
    try {
      const buf = Buffer.alloc(size - start);
      await fh.read(buf, 0, buf.length, start);
      chunk = buf.toString('utf8');
    } finally {
      await fh.close();
    }
    this.offset = size;
    let text = this.remainder + chunk;
    if (skipFirstLine) text = text.slice(text.indexOf('\n') + 1);
    const lines = text.split('\n');
    this.remainder = lines.pop() ?? '';

    const firstLoad = !this.initialized;
    // Na primeira leitura truncada, a janela já está coberta pelo scan completo (scanFull): não soma usage de novo.
    const countUsage = !firstLoad || start === 0;
    const fresh: AgentEvent[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      fresh.push(...applyLine(obj, this.summary, this.agentKey, countUsage));
    }
    this.initialized = true;
    if (firstLoad && start > 0 && !this.scanFullStarted) {
      this.scanFullStarted = true;
      void this.scanFull(this.offset);
    }
    // Na primeira leitura, pendências antigas (de horas atrás) não contam como atividade atual.
    if (firstLoad) {
      const cutoff = Date.now() - 6 * 3600_000;
      this.summary.pending = this.summary.pending.filter((p) => p.ts > cutoff);
      // Subagente "trabalhando" há mais de 6h certamente já encerrou (a notificação se perdeu).
      for (const s of this.summary.subagents) if (!s.doneAt && s.startedAt < cutoff) s.doneAt = s.startedAt;
    }
    // Subagentes terminados saem de cena depois de um tempo; mantém no máximo os mais recentes.
    if (this.summary.subagents.length) {
      const keep = Date.now() - SUB_KEEP_DONE_MS;
      this.summary.subagents = this.summary.subagents.filter((s) => !s.doneAt || s.doneAt > keep).slice(-SUB_MAX);
    }
    this.events.push(...fresh);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    return fresh;
  }

  /** Soma os totais do arquivo inteiro de uma vez — usado para herdar os totais de uma sessão que rotacionou. */
  async scanTotals(): Promise<void> {
    if (this.scanFullStarted) return;
    this.scanFullStarted = true;
    try {
      await stat(this.path);
    } catch {
      return;
    }
    await this.scanFull(Number.MAX_SAFE_INTEGER);
  }

  /**
   * Varredura completa do transcript (só uma vez, em segundo plano) para os totais de verdade:
   * soma o usage de todas as mensagens assistant e acha o último cost-state até `stopAt` —
   * dali em diante quem contabiliza é o poll incremental, então nada é contado duas vezes.
   * Também aproveita para achar o título em transcripts grandes.
   */
  private async scanFull(stopAt: number): Promise<void> {
    const rl = createInterface({ input: createReadStream(this.path, { encoding: 'utf8' }), crlfDelay: Infinity });
    const t = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
    let toolCalls = 0;
    let costUSD: number | undefined;
    let linesAdded: number | undefined;
    let linesRemoved: number | undefined;
    let title: string | undefined;
    let pos = 0;
    let completed = false;
    try {
      for await (const line of rl) {
        pos += Buffer.byteLength(line, 'utf8') + 1;
        if (pos > stopAt) break;
        const isAssistant = line.includes('"usage"') || line.includes('"tool_use"');
        const isCost = !isAssistant && line.includes('"cost-state"');
        const isTitle = !isAssistant && !isCost && (line.includes('"ai-title"') || line.includes('"summary"'));
        if (!isAssistant && !isCost && !isTitle) continue;
        let o: Record<string, unknown>;
        try {
          o = JSON.parse(line);
        } catch {
          continue;
        }
        if (isAssistant && o.type === 'assistant') {
          const msg = o.message as Record<string, unknown> | undefined;
          const u = msg?.usage as Record<string, unknown> | undefined;
          if (u && typeof u === 'object') {
            t.input += num(u.input_tokens);
            t.output += num(u.output_tokens);
            t.cacheRead += num(u.cache_read_input_tokens);
            t.cacheCreate += num(u.cache_creation_input_tokens);
          }
          if (Array.isArray(msg?.content)) {
            for (const c of msg.content) {
              if (c && typeof c === 'object' && (c as { type?: string }).type === 'tool_use') toolCalls++;
            }
          }
        } else if (isCost && o.type === 'cost-state') {
          if (typeof o.totalCostUSD === 'number') costUSD = o.totalCostUSD;
          if (typeof o.totalLinesAdded === 'number') linesAdded = o.totalLinesAdded;
          if (typeof o.totalLinesRemoved === 'number') linesRemoved = o.totalLinesRemoved;
        } else if (isTitle) {
          if (o.type === 'ai-title' && str(o.aiTitle)) title = str(o.aiTitle);
          else if (o.type === 'summary' && str(o.summary) && !title) title = str(o.summary);
        }
      }
      completed = true;
    } catch {
      return; // arquivo apagado/truncado no meio do scan: não aplica totais parciais
    }
    if (!completed) return;
    // Merge aditivo dos tokens (o poll incremental pode ter somado turnos novos enquanto o scan rodava).
    if (t.input + t.output + t.cacheRead + t.cacheCreate > 0) {
      const cur = (this.summary.tokens ??= { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
      cur.input += t.input;
      cur.output += t.output;
      cur.cacheRead += t.cacheRead;
      cur.cacheCreate += t.cacheCreate;
    }
    if (toolCalls > 0) this.summary.toolCalls = (this.summary.toolCalls ?? 0) + toolCalls;
    // Custo/linhas são cumulativos: fica o maior (o poll pode ter trazido um mais novo).
    if (costUSD !== undefined && costUSD > (this.summary.costUSD ?? -1)) this.summary.costUSD = costUSD;
    if (linesAdded !== undefined && linesAdded > (this.summary.linesAdded ?? -1)) this.summary.linesAdded = linesAdded;
    if (linesRemoved !== undefined && linesRemoved > (this.summary.linesRemoved ?? -1)) this.summary.linesRemoved = linesRemoved;
    if (title && !this.summary.title) this.summary.title = title;
  }
}
