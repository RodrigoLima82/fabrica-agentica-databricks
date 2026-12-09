// Testes de traces unificados (modelo + ferramentas + agent_id + task_id + squad),
// codificador OTLP/HTTP protobuf e exportador MLflow Tracing.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TaskTrace } from '../../shared/types.ts';

const TMP = mkdtempSync(join(tmpdir(), 'fabrica-tracing-'));
const HOME_F = join(TMP, 'fabrica');
mkdirSync(HOME_F, { recursive: true });
process.env.FABRICA_HOME = HOME_F;

const db = await import('../db.ts');
db.getDb(join(HOME_F, 'fabrica.db'));

const { encodeOtlpTracesProtobuf, exportTraceToMlflow, resolveMlflowConfig, Tracer } = await import('../tracing.ts');

after(() => {
  rmSync(TMP, { recursive: true, force: true });
});

/** Decodificador mínimo de protobuf para validar os campos de ExportTraceServiceRequest. */
function readFields(buf: Uint8Array): { field: number; wire: number; bytes?: Uint8Array; varint?: bigint }[] {
  const out: { field: number; wire: number; bytes?: Uint8Array; varint?: bigint }[] = [];
  let i = 0;
  const readVarint = (): bigint => {
    let shift = 0n;
    let res = 0n;
    while (i < buf.length) {
      const b = buf[i++];
      res |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
    }
    return res;
  };
  while (i < buf.length) {
    const tag = Number(readVarint());
    const field = tag >> 3;
    const wire = tag & 7;
    if (wire === 0) {
      out.push({ field, wire, varint: readVarint() });
    } else if (wire === 1) {
      out.push({ field, wire, bytes: buf.slice(i, i + 8) });
      i += 8;
    } else if (wire === 2) {
      const len = Number(readVarint());
      out.push({ field, wire, bytes: buf.slice(i, i + len) });
      i += len;
    } else {
      throw new Error(`wire type inesperado: ${wire}`);
    }
  }
  return out;
}

describe('OTLP protobuf encoder para MLflow Tracing', () => {
  test('gera ExportTraceServiceRequest válido com root AGENT + spans filhos LLM e TOOL no mesmo trace_id', () => {
    const trace: TaskTrace = {
      traceId: '0123456789abcdef0123456789abcdef',
      agentKey: 'backend-1',
      agentName: 'Backend',
      role: 'backend',
      teamId: 'tm-1',
      teamName: 'pagamentos',
      taskId: 'T3',
      taskTitle: 'Implementar webhook',
      sessionId: 'sess-123',
      user: 'ana@empresa.com',
      squad: 'squad-pagamentos',
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_060_000,
      durationMs: 60_000,
      outcome: 'done',
      costUSD: 0.42,
      toolCalls: 2,
      tokens: { input: 200, output: 80, cacheRead: 1000, cacheCreate: 0 },
      spans: [
        {
          id: 'llm-1',
          kind: 'llm',
          name: 'claude-sonnet-5-5',
          model: 'claude-sonnet-5-5',
          startedAt: 1_700_000_005_000,
          endedAt: 1_700_000_008_000,
          ok: true,
          tokens: { input: 200, output: 80, cacheRead: 1000, cacheCreate: 0 },
        },
        {
          id: 'tool-1',
          kind: 'tool',
          name: 'Bash',
          startedAt: 1_700_000_010_000,
          endedAt: 1_700_000_015_000,
          ok: true,
          detail: 'npm test',
        },
      ],
    };

    const bytes = encodeOtlpTracesProtobuf(trace);
    const req = readFields(bytes);
    assert.equal(req.length, 1);
    assert.equal(req[0].field, 1); // resource_spans

    const rs = readFields(req[0].bytes!);
    const ssField = rs.find((f) => f.field === 2);
    assert.ok(ssField?.bytes);

    const ss = readFields(ssField.bytes);
    const spanFields = ss.filter((f) => f.field === 2);
    assert.equal(spanFields.length, 3); // 1 root + 1 llm + 1 tool

    const decoded = spanFields.map((sf) => readFields(sf.bytes!));
    const root = decoded[0];
    const llm = decoded[1];
    const tool = decoded[2];

    const traceIdHex = (fields: ReturnType<typeof readFields>) => Buffer.from(fields.find((f) => f.field === 1)!.bytes!).toString('hex');
    const spanIdHex = (fields: ReturnType<typeof readFields>) => Buffer.from(fields.find((f) => f.field === 2)!.bytes!).toString('hex');
    const parentIdHex = (fields: ReturnType<typeof readFields>) => {
      const f = fields.find((x) => x.field === 4);
      return f?.bytes ? Buffer.from(f.bytes).toString('hex') : null;
    };
    const spanName = (fields: ReturnType<typeof readFields>) => Buffer.from(fields.find((f) => f.field === 5)!.bytes!).toString('utf8');

    // Todos compartilham o mesmo trace_id de 16 bytes
    assert.equal(traceIdHex(root), trace.traceId);
    assert.equal(traceIdHex(llm), trace.traceId);
    assert.equal(traceIdHex(tool), trace.traceId);

    // Root sem parent; filhos apontam para o root
    assert.equal(parentIdHex(root), null);
    assert.equal(parentIdHex(llm), spanIdHex(root));
    assert.equal(parentIdHex(tool), spanIdHex(root));

    assert.equal(spanName(root), 'task:T3');
    assert.equal(spanName(llm), 'llm:claude-sonnet-5-5');
    assert.equal(spanName(tool), 'tool:Bash');

    // Confirma atributos-chave no payload codificado
    const rawStr = Buffer.from(bytes).toString('utf8');
    assert.ok(rawStr.includes('fabrica.agent_id'));
    assert.ok(rawStr.includes('fabrica.task_id'));
    assert.ok(rawStr.includes('squad-pagamentos'));
    assert.ok(rawStr.includes('mlflow.spanType'));
    assert.ok(rawStr.includes('mlflow.chat.tokenUsage'));
  });
});

describe('resolveMlflowConfig e exportTraceToMlflow', () => {
  test('resolve URL Databricks UC, OSS MLflow e explícita', () => {
    const uc = resolveMlflowConfig({ workspaceHost: 'https://adb-123.azuredatabricks.net', ucTable: 'cat.sch.pref_otel_spans', experimentId: '42' });
    assert.equal(uc?.endpoint, 'https://adb-123.azuredatabricks.net/api/2.0/otel/v1/traces');
    assert.equal(uc?.ucTable, 'cat.sch.pref_otel_spans');

    const exp = resolveMlflowConfig({ workspaceHost: 'dbc-xyz.cloud.databricks.com', experimentId: '99' });
    assert.equal(exp?.endpoint, 'https://dbc-xyz.cloud.databricks.com/api/2.0/otel/v1/traces');
  });

  test('envia protobuf com cabeçalhos corretos (UC table + experiment id + bearer token) e trata erro HTTP', async () => {
    let seenHeaders: Record<string, string | string[] | undefined> = {};
    let seenLen = 0;
    let statusToSend = 200;

    const srv = createServer((req, res) => {
      seenHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        seenLen = Buffer.concat(chunks).length;
        res.writeHead(statusToSend, { 'Content-Type': 'application/json' });
        res.end(statusToSend === 200 ? '{}' : '{"error":"forbidden"}');
      });
    });
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
    const port = (srv.address() as { port: number }).port;

    try {
      const trace: TaskTrace = {
        traceId: 'abcdef0123456789abcdef0123456789',
        agentKey: 'qa-1',
        agentName: 'QA',
        role: 'qa',
        taskId: 'T9',
        startedAt: Date.now() - 5000,
        endedAt: Date.now(),
        durationMs: 5000,
        outcome: 'done',
        costUSD: 0.15,
        toolCalls: 1,
        tokens: { input: 50, output: 20, cacheRead: 0, cacheCreate: 0 },
        spans: [],
      };
      const okRes = await exportTraceToMlflow(trace, {
        endpoint: `http://127.0.0.1:${port}/api/2.0/otel/v1/traces`,
        workspaceHost: 'https://adb-1.azuredatabricks.net',
        experimentId: '777',
        ucTable: 'prod.observability.fabrica_otel_spans',
        token: 'tok-test-123',
      });
      assert.equal(okRes.exported, true);
      assert.equal(seenHeaders['content-type'], 'application/x-protobuf');
      assert.equal(seenHeaders['authorization'], 'Bearer tok-test-123');
      assert.equal(seenHeaders['x-databricks-uc-table-name'], 'prod.observability.fabrica_otel_spans');
      assert.equal(seenHeaders['x-mlflow-experiment-id'], '777');
      assert.ok(seenLen > 50);
      assert.equal(okRes.traceUrl, 'https://adb-1.azuredatabricks.net/ml/experiments/777/traces/abcdef0123456789abcdef0123456789');

      statusToSend = 403;
      const errRes = await exportTraceToMlflow(trace, { endpoint: `http://127.0.0.1:${port}/api/2.0/otel/v1/traces` });
      assert.equal(errRes.exported, false);
      assert.match(errRes.error ?? '', /HTTP 403/);
    } finally {
      srv.close();
    }
  });
});

describe('Tracer: persistência local e resumo de custo por tarefa e por papel', () => {
  test('registra tarefas e calcula custo médio por tarefa concluída e por papel', () => {
    const tracer = new Tracer();
    tracer.getContext = () => ({ user: 'rodrigo@databricks.com', squad: 'field-eng' });
    const t1 = tracer.record({
      agentKey: 'ag-be',
      agentName: 'Backend',
      role: 'backend',
      teamId: 'tm-1',
      taskId: 'T1',
      taskTitle: 'Endpoint',
      startedAt: 1000,
      endedAt: 6000,
      outcome: 'done',
      costUSD: 0.6,
      toolCalls: 8,
      spans: [{ id: 's1', kind: 'llm', name: 'sonnet', startedAt: 1500, endedAt: 2000, tokens: { input: 100, output: 50, cacheRead: 0, cacheCreate: 0 } }],
    });
    const t2 = tracer.record({
      agentKey: 'ag-qa',
      agentName: 'QA',
      role: 'qa',
      teamId: 'tm-1',
      taskId: 'T2',
      taskTitle: 'Testes',
      startedAt: 7000,
      endedAt: 10000,
      outcome: 'done',
      costUSD: 0.2,
      toolCalls: 4,
      spans: [],
    });

    assert.equal(t1.squad, 'field-eng');
    assert.equal(t1.user, 'rodrigo@databricks.com');
    assert.equal(tracer.get(t1.traceId)?.taskId, 'T1');
    assert.equal(tracer.list({ teamId: 'tm-1' }).length, 2);

    const sum = tracer.summary();
    assert.equal(sum.doneTasks, 2);
    assert.equal(sum.totalCostUSD, 0.8);
    assert.equal(sum.avgCostPerTaskUSD, 0.4);
    assert.equal(sum.byRole.find((r) => r.role === 'backend')?.avgCostPerTaskUSD, 0.6);
    assert.equal(sum.byRole.find((r) => r.role === 'qa')?.avgCostPerTaskUSD, 0.2);
    assert.ok(t2.traceId !== t1.traceId);
  });
});
