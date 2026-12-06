// Estado durável da Fábrica no Lakebase (Postgres).
//
// O sqlite local continua sendo o banco do dia a dia: as chamadas do código são síncronas e rápidas.
// Toda escrita (kv e eventos) também entra numa fila que é gravada em lote no Postgres, com o dono
// (o e-mail da pessoa) em cada linha; na subida, uma Fábrica com o sqlite vazio (container novo)
// restaura o que é dela. Conecta como o service principal do app — o recurso `postgres` dá
// CAN_CONNECT_AND_CREATE, então ele cria e é dono do schema `fabrica`.
import pg from 'pg';
import type { DatabaseSync } from 'node:sqlite';
import { FABRICA_USER, ON_APPS } from './config.ts';
import { spCredential, workspaceUrl } from './gateway.ts';
import type { AgentEvent } from '../shared/types.ts';

const ENDPOINT = process.env.FABRICA_LAKEBASE_ENDPOINT ?? process.env.LAKEBASE_ENDPOINT ?? '';
/** Dono das linhas desta Fábrica no Postgres. */
export const OWNER = FABRICA_USER || 'sistema';
/** Histórico restaurado na subida (o mesmo horizonte que a Fábrica mantém). */
const RESTORE_EVENTS_MS = 14 * 24 * 3600_000;

export function lakebaseEnabled(): boolean {
  return ON_APPS && Boolean(ENDPOINT) && process.env.FABRICA_LAKEBASE !== 'off';
}

export const lakebaseStatus = {
  enabled: false,
  restored: null as null | { kv: number; events: number; ms: number },
  pending: 0,
  written: 0,
  lastFlushAt: 0,
  lastError: '' as string,
};

// ---------------- conexão ----------------

let dbCred: { token: string; expiresAt: number } | null = null;

/** Senha do Postgres: credencial OAuth do Lakebase para o endpoint, renovada antes de vencer. */
async function dbPassword(): Promise<string> {
  if (dbCred && Date.now() < dbCred.expiresAt - 5 * 60_000) return dbCred.token;
  const sp = await spCredential();
  const r = await fetch(`${workspaceUrl()}/api/2.0/postgres/credentials`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${sp.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: ENDPOINT }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`credencial do Lakebase: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  const j = (await r.json()) as { token: string; expire_time?: string };
  dbCred = { token: j.token, expiresAt: j.expire_time ? Date.parse(j.expire_time) : Date.now() + 55 * 60_000 };
  return dbCred.token;
}

async function endpointHost(): Promise<string> {
  if (process.env.PGHOST) return process.env.PGHOST;
  const sp = await spCredential();
  const r = await fetch(`${workspaceUrl()}/api/2.0/postgres/${ENDPOINT}`, { headers: { Authorization: `Bearer ${sp.token}` }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`endpoint do Lakebase: HTTP ${r.status}`);
  const host = ((await r.json()) as { status?: { hosts?: { host?: string } } }).status?.hosts?.host;
  if (!host) throw new Error('endpoint do Lakebase sem host');
  return host;
}

let poolP: Promise<pg.Pool> | null = null;

function getPool(): Promise<pg.Pool> {
  poolP ??= (async () => {
    const pool = new pg.Pool({
      host: await endpointHost(),
      port: Number(process.env.PGPORT ?? 5432),
      database: process.env.PGDATABASE ?? process.env.FABRICA_LAKEBASE_DATABASE ?? 'databricks_postgres',
      user: process.env.PGUSER ?? process.env.DATABRICKS_CLIENT_ID,
      password: dbPassword,
      ssl: { rejectUnauthorized: true },
      max: 2,
      idleTimeoutMillis: 60_000,
      connectionTimeoutMillis: 30_000,
    });
    pool.on('error', (e) => console.error('[lakebase] conexão:', e.message));
    await pool.query(`
      CREATE SCHEMA IF NOT EXISTS fabrica;
      CREATE TABLE IF NOT EXISTS fabrica.kv (
        owner text NOT NULL, ns text NOT NULL, id text NOT NULL,
        json text NOT NULL, updated_at bigint NOT NULL,
        PRIMARY KEY (owner, ns, id)
      );
      CREATE TABLE IF NOT EXISTS fabrica.events (
        owner text NOT NULL, uid text NOT NULL, agent_key text NOT NULL, agent_name text,
        ts bigint NOT NULL, kind text NOT NULL, title text NOT NULL, detail text,
        sidechain boolean NOT NULL DEFAULT false,
        PRIMARY KEY (owner, uid)
      );
      CREATE INDEX IF NOT EXISTS events_owner_ts ON fabrica.events (owner, ts);
    `);
    return pool;
  })().catch((e) => {
    poolP = null; // tenta de novo na próxima
    throw e;
  });
  return poolP;
}

// ---------------- restauração ----------------

/** Copia para o sqlite (vazio) as linhas desta Fábrica no Postgres. */
export async function restoreInto(db: DatabaseSync): Promise<void> {
  const t0 = Date.now();
  const pool = await getPool();
  const kv = await pool.query<{ ns: string; id: string; json: string; updated_at: string }>('SELECT ns, id, json, updated_at FROM fabrica.kv WHERE owner = $1', [OWNER]);
  const ev = await pool.query<{ uid: string; agent_key: string; agent_name: string | null; ts: string; kind: string; title: string; detail: string | null; sidechain: boolean }>(
    'SELECT uid, agent_key, agent_name, ts, kind, title, detail, sidechain FROM fabrica.events WHERE owner = $1 AND ts > $2 ORDER BY ts',
    [OWNER, Date.now() - RESTORE_EVENTS_MS],
  );
  const putKv = db.prepare('INSERT OR REPLACE INTO kv (ns, id, json, updated_at) VALUES (?, ?, ?, ?)');
  const putEv = db.prepare('INSERT OR IGNORE INTO events (uid, agent_key, agent_name, ts, kind, title, detail, sidechain) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  db.exec('BEGIN');
  try {
    for (const r of kv.rows) putKv.run(r.ns, r.id, r.json, Number(r.updated_at));
    for (const r of ev.rows) putEv.run(r.uid, r.agent_key, r.agent_name, Number(r.ts), r.kind, r.title, r.detail, r.sidechain ? 1 : 0);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  lakebaseStatus.restored = { kv: kv.rows.length, events: ev.rows.length, ms: Date.now() - t0 };
}

// ---------------- espelho das escritas ----------------

export type MirrorOp =
  | { t: 'kv'; ns: string; id: string; json: string; at: number }
  | { t: 'kvdel'; ns: string; id: string }
  | { t: 'event'; e: AgentEvent }
  | { t: 'prune'; before: number };

const queue: MirrorOp[] = [];
const MAX_QUEUE = 20_000;
let timer: NodeJS.Timeout | null = null;
let flushing: Promise<void> | null = null;
let backoffMs = 1500;

export function mirror(op: MirrorOp): void {
  if (!lakebaseStatus.enabled) return;
  queue.push(op);
  if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
  lakebaseStatus.pending = queue.length;
  schedule(1500);
}

function schedule(ms: number): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    void flush();
  }, ms);
  timer.unref();
}

/** Grava a fila no Postgres (também chamado no desligamento). */
export function flush(): Promise<void> {
  flushing ??= doFlush().finally(() => {
    flushing = null;
    lakebaseStatus.pending = queue.length;
    if (queue.length) schedule(backoffMs);
  });
  return flushing;
}

async function doFlush(): Promise<void> {
  while (queue.length) {
    const batch = queue.splice(0, 500);
    let client: pg.PoolClient | null = null;
    try {
      client = await (await getPool()).connect();
      await client.query('BEGIN');
      for (const op of batch) {
        if (op.t === 'kv') {
          await client.query(
            `INSERT INTO fabrica.kv (owner, ns, id, json, updated_at) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (owner, ns, id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
            [OWNER, op.ns, op.id, op.json, op.at],
          );
        } else if (op.t === 'kvdel') {
          await client.query('DELETE FROM fabrica.kv WHERE owner = $1 AND ns = $2 AND id = $3', [OWNER, op.ns, op.id]);
        } else if (op.t === 'event') {
          const e = op.e;
          await client.query(
            `INSERT INTO fabrica.events (owner, uid, agent_key, agent_name, ts, kind, title, detail, sidechain)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (owner, uid) DO NOTHING`,
            [OWNER, e.uid, e.agentKey, e.agentName ?? null, e.ts, e.kind, e.title, e.detail ?? null, Boolean(e.sidechain)],
          );
        } else {
          await client.query('DELETE FROM fabrica.events WHERE owner = $1 AND ts < $2', [OWNER, op.before]);
        }
      }
      await client.query('COMMIT');
      lakebaseStatus.written += batch.length;
      lakebaseStatus.lastFlushAt = Date.now();
      lakebaseStatus.lastError = '';
      backoffMs = 1500;
    } catch (e) {
      await client?.query('ROLLBACK').catch(() => {});
      queue.unshift(...batch); // tenta de novo depois, sem perder nada
      lakebaseStatus.lastError = (e as Error).message;
      backoffMs = Math.min(backoffMs * 2, 60_000);
      console.error('[lakebase] não consegui gravar, tento de novo em', Math.round(backoffMs / 1000), 's:', (e as Error).message);
      return;
    } finally {
      client?.release();
    }
  }
}
