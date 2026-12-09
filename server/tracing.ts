// Traces unificados (modelo + chamadas de ferramenta + agent_id + task_id + squad)
// com persistência local (sqlite) e exportação opcional via OTLP/HTTP protobuf para
// Databricks MLflow Tracing (Unity Catalog _otel_spans ou experimento MLflow).
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { kvAll, kvDelete, kvPut } from './db.ts';
import type { TaskTrace, TokenTotals, TraceSpan } from '../shared/types.ts';

const NS_TRACES = 'traces';
const MAX_TRACES = 200;

type RouteFn = (
  method: string,
  path: string,
  h: (req: IncomingMessage, res: ServerResponse, params: string[], url: URL) => Promise<void> | void,
  auth?: boolean,
) => void;
interface Helpers {
  json: (res: ServerResponse, status: number, body: unknown) => void;
  HttpError: new (status: number, message: string) => Error;
}

export interface MlflowExportConfig {
  endpoint: string;
  experimentId?: string;
  ucTable?: string;
  workspaceHost?: string;
  token?: string;
}

export interface TraceInput {
  agentKey: string;
  agentName: string;
  role?: string;
  teamId?: string;
  teamName?: string;
  taskId?: string;
  taskTitle?: string;
  sessionId?: string;
  user?: string;
  squad?: string;
  startedAt: number;
  endedAt: number;
  outcome: TaskTrace['outcome'];
  costUSD?: number;
  toolCalls?: number;
  spans: TraceSpan[];
}

// ---------------- codificador OTLP/HTTP protobuf (zero dependências) ----------------

function varint(n: number | bigint): Uint8Array {
  let v = typeof n === 'bigint' ? n : BigInt(Math.trunc(n));
  if (v < 0n) v = BigInt.asUintN(64, v);
  const out: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    out.push(b);
  } while (v > 0n);
  return Uint8Array.from(out);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function fieldTag(fieldNum: number, wireType: number): Uint8Array {
  return varint((fieldNum << 3) | wireType);
}

function fieldBytes(fieldNum: number, bytes: Uint8Array): Uint8Array {
  return concatBytes([fieldTag(fieldNum, 2), varint(bytes.length), bytes]);
}

function fieldString(fieldNum: number, s: string): Uint8Array {
  return fieldBytes(fieldNum, Buffer.from(s, 'utf8'));
}

function fieldVarint(fieldNum: number, v: number | bigint): Uint8Array {
  return concatBytes([fieldTag(fieldNum, 0), varint(v)]);
}

function fieldFixed64(fieldNum: number, v: bigint): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setBigUint64(0, BigInt.asUintN(64, v), true);
  return concatBytes([fieldTag(fieldNum, 1), buf]);
}

function fieldDouble(fieldNum: number, v: number): Uint8Array {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setFloat64(0, v, true);
  return concatBytes([fieldTag(fieldNum, 1), buf]);
}

type AttrVal = string | number | boolean;

function encodeKeyValue(key: string, val: AttrVal): Uint8Array {
  let anyVal: Uint8Array;
  if (typeof val === 'string') anyVal = fieldString(1, val);
  else if (typeof val === 'boolean') anyVal = fieldVarint(2, val ? 1 : 0);
  else if (Number.isInteger(val)) anyVal = fieldVarint(3, val);
  else anyVal = fieldDouble(4, val);
  return concatBytes([fieldString(1, key), fieldBytes(2, anyVal)]);
}

function hexToBytes(hex: string, len: number): Uint8Array {
  const clean = hex.replace(/[^0-9a-f]/gi, '').padEnd(len * 2, '0').slice(0, len * 2);
  return Uint8Array.from(Buffer.from(clean, 'hex'));
}

function msToNano(ms: number): bigint {
  return BigInt(Math.max(0, Math.round(ms))) * 1_000_000n;
}

function encodeSpan(o: {
  traceId: Uint8Array;
  spanId: Uint8Array;
  parentSpanId?: Uint8Array;
  name: string;
  kind: number;
  startMs: number;
  endMs: number;
  attrs: [string, AttrVal][];
  statusCode: number; // 0=UNSET, 1=OK, 2=ERROR
  statusMessage?: string;
}): Uint8Array {
  const parts: Uint8Array[] = [
    fieldBytes(1, o.traceId),
    fieldBytes(2, o.spanId),
  ];
  if (o.parentSpanId) parts.push(fieldBytes(4, o.parentSpanId));
  parts.push(
    fieldString(5, o.name),
    fieldVarint(6, o.kind),
    fieldFixed64(7, msToNano(o.startMs)),
    fieldFixed64(8, msToNano(Math.max(o.startMs, o.endMs))),
  );
  for (const [k, v] of o.attrs) parts.push(fieldBytes(9, encodeKeyValue(k, v)));
  const stParts: Uint8Array[] = [];
  if (o.statusMessage) stParts.push(fieldString(2, o.statusMessage));
  if (o.statusCode) stParts.push(fieldVarint(3, o.statusCode));
  if (stParts.length) parts.push(fieldBytes(15, concatBytes(stParts)));
  return concatBytes(parts);
}

/**
 * Codifica um `TaskTrace` como `opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest`
 * em formato binário protobuf, compatível com `/api/2.0/otel/v1/traces` (Databricks MLflow / UC)
 * e `/v1/traces` (OSS MLflow 3.6+).
 */
export function encodeOtlpTracesProtobuf(trace: TaskTrace, serviceName = 'fabrica-agentica'): Uint8Array {
  const traceIdBytes = hexToBytes(trace.traceId, 16);
  const rootSpanId = randomBytes(8);
  const totalTokens = trace.tokens.input + trace.tokens.output + trace.tokens.cacheRead + trace.tokens.cacheCreate;

  const rootAttrs: [string, AttrVal][] = [
    ['mlflow.spanType', JSON.stringify('AGENT')],
    ['mlflow.spanInputs', JSON.stringify({ taskId: trace.taskId, taskTitle: trace.taskTitle, role: trace.role, agent: trace.agentName })],
    ['mlflow.spanOutputs', JSON.stringify({ outcome: trace.outcome, costUSD: trace.costUSD, toolCalls: trace.toolCalls, durationMs: trace.durationMs })],
    ['fabrica.agent_id', trace.agentKey],
    ['fabrica.agent_name', trace.agentName],
    ['fabrica.outcome', trace.outcome],
    ['fabrica.cost_usd', trace.costUSD],
    ['fabrica.tool_calls', trace.toolCalls],
  ];
  if (trace.role) rootAttrs.push(['fabrica.role', trace.role]);
  if (trace.teamId) rootAttrs.push(['fabrica.team_id', trace.teamId]);
  if (trace.teamName) rootAttrs.push(['fabrica.team_name', trace.teamName]);
  if (trace.taskId) rootAttrs.push(['fabrica.task_id', trace.taskId]);
  if (trace.taskTitle) rootAttrs.push(['fabrica.task_title', trace.taskTitle]);
  if (trace.squad) rootAttrs.push(['fabrica.squad', trace.squad]);
  if (trace.user) rootAttrs.push(['mlflow.trace.user', trace.user]);
  if (trace.sessionId) rootAttrs.push(['mlflow.trace.session', trace.sessionId]);
  if (totalTokens > 0) {
    rootAttrs.push([
      'mlflow.chat.tokenUsage',
      JSON.stringify({ input_tokens: trace.tokens.input + trace.tokens.cacheRead + trace.tokens.cacheCreate, output_tokens: trace.tokens.output, total_tokens: totalTokens }),
    ]);
  }

  const encodedSpans: Uint8Array[] = [
    encodeSpan({
      traceId: traceIdBytes,
      spanId: rootSpanId,
      name: trace.taskId ? `task:${trace.taskId}` : `agent:${trace.agentName}`,
      kind: 1, // INTERNAL
      startMs: trace.startedAt,
      endMs: trace.endedAt,
      attrs: rootAttrs,
      statusCode: trace.outcome === 'error' ? 2 : 1,
      statusMessage: trace.outcome === 'paused' ? 'paused by budget cap' : undefined,
    }),
  ];

  for (const s of trace.spans) {
    const childAttrs: [string, AttrVal][] = [
      ['mlflow.spanType', JSON.stringify(s.kind === 'llm' ? 'LLM' : 'TOOL')],
      ['fabrica.agent_id', trace.agentKey],
    ];
    if (trace.taskId) childAttrs.push(['fabrica.task_id', trace.taskId]);
    if (trace.role) childAttrs.push(['fabrica.role', trace.role]);
    if (trace.squad) childAttrs.push(['fabrica.squad', trace.squad]);
    if (s.kind === 'llm') {
      if (s.model) childAttrs.push(['gen_ai.request.model', s.model]);
      if (s.tokens) {
        const inp = s.tokens.input + s.tokens.cacheRead + s.tokens.cacheCreate;
        childAttrs.push(['gen_ai.usage.input_tokens', inp]);
        childAttrs.push(['gen_ai.usage.output_tokens', s.tokens.output]);
        childAttrs.push(['mlflow.chat.tokenUsage', JSON.stringify({ input_tokens: inp, output_tokens: s.tokens.output, total_tokens: inp + s.tokens.output })]);
      }
    } else {
      childAttrs.push(['fabrica.tool_name', s.name]);
      if (s.detail) childAttrs.push(['mlflow.spanInputs', JSON.stringify({ detail: s.detail })]);
    }
    encodedSpans.push(
      encodeSpan({
        traceId: traceIdBytes,
        spanId: randomBytes(8),
        parentSpanId: rootSpanId,
        name: s.kind === 'llm' ? `llm:${s.model ?? s.name}` : `tool:${s.name}`,
        kind: s.kind === 'llm' ? 3 : 1, // CLIENT for LLM, INTERNAL for tool
        startMs: s.startedAt,
        endMs: s.endedAt ?? s.startedAt,
        attrs: childAttrs,
        statusCode: s.ok === false ? 2 : 1,
      }),
    );
  }

  const resourceAttrs: [string, AttrVal][] = [
    ['service.name', serviceName],
    ['fabrica.agent_id', trace.agentKey],
  ];
  if (trace.squad) resourceAttrs.push(['fabrica.squad', trace.squad]);
  if (trace.user) resourceAttrs.push(['fabrica.user', trace.user]);

  const resource = concatBytes(resourceAttrs.map(([k, v]) => fieldBytes(1, encodeKeyValue(k, v))));
  const scope = concatBytes([fieldString(1, 'fabrica-agentica'), fieldString(2, '0.1.0')]);
  const scopeSpans = concatBytes([fieldBytes(1, scope), ...encodedSpans.map((sp) => fieldBytes(2, sp))]);
  const resourceSpans = concatBytes([fieldBytes(1, resource), fieldBytes(2, scopeSpans)]);
  return fieldBytes(1, resourceSpans);
}

// ---------------- resolução de destino e envio ----------------

export function resolveMlflowConfig(override?: Partial<MlflowExportConfig>): MlflowExportConfig | null {
  const explicit = (override?.endpoint ?? process.env.FABRICA_OTEL_TRACES_ENDPOINT ?? '').trim();
  const ucTable = (override?.ucTable ?? process.env.FABRICA_MLFLOW_UC_TABLE ?? '').trim() || undefined;
  const experimentId = (override?.experimentId ?? process.env.FABRICA_MLFLOW_EXPERIMENT_ID ?? '').trim() || undefined;
  const trackingUri = (process.env.FABRICA_MLFLOW_TRACKING_URI ?? '').trim().replace(/\/+$/, '');
  const rawHost = (override?.workspaceHost ?? process.env.DATABRICKS_HOST ?? '').trim();
  const workspaceHost = rawHost ? (rawHost.startsWith('http') ? rawHost : `https://${rawHost}`).replace(/\/+$/, '') : undefined;
  const token = (override?.token ?? process.env.FABRICA_MLFLOW_TOKEN ?? process.env.DATABRICKS_TOKEN ?? '').trim() || undefined;

  let endpoint = explicit;
  if (!endpoint) {
    if (ucTable && workspaceHost) endpoint = `${workspaceHost}/api/2.0/otel/v1/traces`;
    else if (trackingUri && /^https?:\/\//.test(trackingUri)) endpoint = `${trackingUri}/v1/traces`;
    else if (experimentId && workspaceHost) endpoint = `${workspaceHost}/api/2.0/otel/v1/traces`;
  }
  if (!endpoint) return null;
  return { endpoint, experimentId, ucTable, workspaceHost, token };
}

export async function exportTraceToMlflow(trace: TaskTrace, cfg: MlflowExportConfig): Promise<NonNullable<TaskTrace['mlflow']>> {
  const headers: Record<string, string> = { 'Content-Type': 'application/x-protobuf' };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  if (cfg.ucTable) headers['X-Databricks-UC-Table-Name'] = cfg.ucTable;
  if (cfg.experimentId) headers['x-mlflow-experiment-id'] = cfg.experimentId;

  const body = encodeOtlpTracesProtobuf(trace);
  const traceUrl = cfg.workspaceHost && cfg.experimentId ? `${cfg.workspaceHost}/ml/experiments/${encodeURIComponent(cfg.experimentId)}/traces/${trace.traceId}` : undefined;
  try {
    const r = await fetch(cfg.endpoint, {
      method: 'POST',
      headers,
      body: Buffer.from(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) {
      const msg = (await r.text().catch(() => '')).slice(0, 200);
      return { exported: false, endpoint: cfg.endpoint, experimentId: cfg.experimentId, ucTable: cfg.ucTable, traceUrl, error: `HTTP ${r.status}${msg ? `: ${msg}` : ''}` };
    }
    return { exported: true, endpoint: cfg.endpoint, experimentId: cfg.experimentId, ucTable: cfg.ucTable, traceUrl };
  } catch (err) {
    return { exported: false, endpoint: cfg.endpoint, experimentId: cfg.experimentId, ucTable: cfg.ucTable, traceUrl, error: (err as Error).message };
  }
}

// ---------------- gravador de traces ----------------

function sumSpanTokens(spans: TraceSpan[]): TokenTotals {
  const out: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
  for (const s of spans) {
    if (!s.tokens) continue;
    out.input += s.tokens.input;
    out.output += s.tokens.output;
    out.cacheRead += s.tokens.cacheRead;
    out.cacheCreate += s.tokens.cacheCreate;
  }
  return out;
}

export interface TraceSummary {
  totalTraces: number;
  doneTasks: number;
  totalCostUSD: number;
  avgCostPerTaskUSD: number | null;
  totalToolCalls: number;
  byRole: { role: string; count: number; done: number; costUSD: number; toolCalls: number; avgCostPerTaskUSD: number | null }[];
  mlflowConfigured: boolean;
  mlflowExported: number;
}

export class Tracer {
  private traces = new Map<string, TaskTrace>();
  /** Provedor opcional de configuração MLflow (ex.: token OAuth dinâmico do Databricks Apps). */
  getExportConfig?: () => Promise<MlflowExportConfig | null> | MlflowExportConfig | null;
  /** Enriquecimento opcional de identidade (ex.: squad atual no Databricks Apps). */
  getContext?: () => { user?: string; squad?: string };

  constructor() {
    for (const t of kvAll<TaskTrace>(NS_TRACES)) this.traces.set(t.traceId, t);
  }

  record(input: TraceInput): TaskTrace {
    const ctx = this.getContext?.() ?? {};
    const traceId = randomBytes(16).toString('hex');
    const startedAt = input.startedAt;
    const endedAt = Math.max(startedAt, input.endedAt);
    const spans = input.spans.slice(-120);
    const toolSpans = spans.filter((s) => s.kind === 'tool').length;
    const trace: TaskTrace = {
      traceId,
      agentKey: input.agentKey,
      agentName: input.agentName,
      role: input.role,
      teamId: input.teamId,
      teamName: input.teamName,
      taskId: input.taskId,
      taskTitle: input.taskTitle,
      sessionId: input.sessionId,
      user: input.user ?? ctx.user,
      squad: input.squad ?? ctx.squad,
      startedAt,
      endedAt,
      durationMs: endedAt - startedAt,
      outcome: input.outcome,
      costUSD: Math.max(0, +(input.costUSD ?? 0).toFixed(4)),
      toolCalls: input.toolCalls ?? toolSpans,
      tokens: sumSpanTokens(spans),
      spans,
    };
    this.traces.set(traceId, trace);
    kvPut(NS_TRACES, traceId, trace);
    this.prune();
    void this.maybeExport(trace);
    return trace;
  }

  private async maybeExport(trace: TaskTrace): Promise<void> {
    try {
      const cfg = (await this.getExportConfig?.()) ?? resolveMlflowConfig();
      if (!cfg) return;
      trace.mlflow = await exportTraceToMlflow(trace, cfg);
      kvPut(NS_TRACES, trace.traceId, trace);
    } catch (err) {
      trace.mlflow = { exported: false, error: (err as Error).message };
      kvPut(NS_TRACES, trace.traceId, trace);
    }
  }

  private prune(): void {
    if (this.traces.size <= MAX_TRACES) return;
    const sorted = [...this.traces.values()].sort((a, b) => b.endedAt - a.endedAt);
    for (const old of sorted.slice(MAX_TRACES)) {
      this.traces.delete(old.traceId);
      kvDelete(NS_TRACES, old.traceId);
    }
  }

  list(filter?: { teamId?: string; agentKey?: string; limit?: number }): TaskTrace[] {
    let out = [...this.traces.values()];
    if (filter?.teamId) out = out.filter((t) => t.teamId === filter.teamId);
    if (filter?.agentKey) out = out.filter((t) => t.agentKey === filter.agentKey);
    out.sort((a, b) => b.endedAt - a.endedAt);
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 50));
    return out.slice(0, limit);
  }

  get(traceId: string): TaskTrace | undefined {
    return this.traces.get(traceId);
  }

  summary(): TraceSummary {
    const all = [...this.traces.values()];
    let doneTasks = 0;
    let totalCostUSD = 0;
    let totalToolCalls = 0;
    let mlflowExported = 0;
    const roles = new Map<string, { role: string; count: number; done: number; costUSD: number; toolCalls: number }>();
    for (const t of all) {
      totalCostUSD += t.costUSD;
      totalToolCalls += t.toolCalls;
      if (t.outcome === 'done') doneTasks++;
      if (t.mlflow?.exported) mlflowExported++;
      const r = t.role ?? 'avulso';
      const cur = roles.get(r) ?? { role: r, count: 0, done: 0, costUSD: 0, toolCalls: 0 };
      cur.count++;
      if (t.outcome === 'done') cur.done++;
      cur.costUSD += t.costUSD;
      cur.toolCalls += t.toolCalls;
      roles.set(r, cur);
    }
    const byRole = [...roles.values()]
      .map((x) => ({
        ...x,
        costUSD: +x.costUSD.toFixed(4),
        avgCostPerTaskUSD: x.done > 0 ? +(x.costUSD / x.done).toFixed(4) : null,
      }))
      .sort((a, b) => b.costUSD - a.costUSD);
    return {
      totalTraces: all.length,
      doneTasks,
      totalCostUSD: +totalCostUSD.toFixed(4),
      avgCostPerTaskUSD: doneTasks > 0 ? +(totalCostUSD / doneTasks).toFixed(4) : null,
      totalToolCalls,
      byRole,
      mlflowConfigured: resolveMlflowConfig() !== null,
      mlflowExported,
    };
  }

  registerRoutes(route: RouteFn, h: Helpers): void {
    route('GET', '/api/traces', (_req, res, _p, url) => {
      const limit = Number(url.searchParams.get('limit') ?? 50);
      if (!Number.isFinite(limit) || limit < 1 || limit > 200) throw new h.HttpError(400, 'limit inválido (1 a 200)');
      h.json(res, 200, this.list({ teamId: url.searchParams.get('teamId') ?? undefined, agentKey: url.searchParams.get('agentKey') ?? undefined, limit }));
    });

    route('GET', '/api/traces/summary', (_req, res) => {
      h.json(res, 200, this.summary());
    });

    route('GET', '/api/traces/:id', (_req, res, [id]) => {
      const t = this.get(decodeURIComponent(id));
      if (!t) throw new h.HttpError(404, 'trace não encontrado');
      h.json(res, 200, t);
    });
  }
}
