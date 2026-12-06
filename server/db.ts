import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { DB_PATH, ensureHome } from './config.ts';
import type { AgentEvent } from '../shared/types.ts';
import { lakebaseEnabled, lakebaseStatus, mirror, restoreInto } from './lakebase.ts';

let db: DatabaseSync | null = null;

/**
 * Abre o sqlite e, no Databricks Apps, liga o espelho no Lakebase: se o sqlite está vazio (container
 * novo), restaura antes daqui as linhas desta Fábrica. Chame uma vez na subida, antes de tudo.
 */
export async function initDurableState(): Promise<void> {
  const d = getDb();
  if (!lakebaseEnabled()) return;
  const empty =
    (d.prepare('SELECT COUNT(*) AS n FROM kv').get() as { n: number }).n === 0 &&
    (d.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n === 0;
  try {
    if (empty) {
      await Promise.race([restoreInto(d), new Promise((_r, rej) => setTimeout(() => rej(new Error('restauração passou de 25 s')), 25_000))]);
      const r = lakebaseStatus.restored;
      console.log(`[lakebase] restaurado: ${r?.kv ?? 0} registros e ${r?.events ?? 0} eventos em ${r?.ms ?? '?'} ms`);
    }
    lakebaseStatus.enabled = true;
  } catch (e) {
    // Sem o Lakebase na subida, não liga o espelho: gravar por cima do que está lá com um sqlite vazio
    // apagaria o histórico na próxima restauração. A Fábrica sobe assim mesmo (estado efêmero).
    lakebaseStatus.lastError = `restauração: ${(e as Error).message}`;
    console.error('[lakebase] sem restaurar, espelho desligado nesta subida:', (e as Error).message);
  }
}

export function getDb(path = DB_PATH): DatabaseSync {
  if (db) return db;
  if (path === DB_PATH) ensureHome();
  db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT UNIQUE NOT NULL,
      agent_key TEXT NOT NULL,
      agent_name TEXT,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT,
      sidechain INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
    CREATE INDEX IF NOT EXISTS events_agent ON events(agent_key, ts);
    CREATE TABLE IF NOT EXISTS kv (
      ns TEXT NOT NULL,
      id TEXT NOT NULL,
      json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (ns, id)
    );
  `);
  // Contém trechos de transcripts: só o seu usuário lê.
  for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) chmodSync(f, 0o600);
  return db;
}

export function insertEvent(e: AgentEvent): boolean {
  const res = getDb()
    .prepare(
      `INSERT OR IGNORE INTO events (uid, agent_key, agent_name, ts, kind, title, detail, sidechain)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(e.uid, e.agentKey, e.agentName ?? null, e.ts, e.kind, e.title, e.detail ?? null, e.sidechain ? 1 : 0);
  const inserted = Number(res.changes) > 0;
  if (inserted) mirror({ t: 'event', e });
  return inserted;
}

interface EventRow {
  uid: string;
  agent_key: string;
  agent_name: string | null;
  ts: number;
  kind: string;
  title: string;
  detail: string | null;
  sidechain: number;
}

function rowToEvent(r: EventRow): AgentEvent {
  return {
    uid: r.uid,
    agentKey: r.agent_key,
    agentName: r.agent_name ?? undefined,
    ts: r.ts,
    kind: r.kind as AgentEvent['kind'],
    title: r.title,
    detail: r.detail ?? undefined,
    sidechain: r.sidechain === 1,
  };
}

export function queryEvents(opts: { since?: number; agentKey?: string; limit?: number; kinds?: string[] }): AgentEvent[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.since) {
    where.push('ts >= ?');
    params.push(opts.since);
  }
  if (opts.agentKey) {
    where.push('agent_key = ?');
    params.push(opts.agentKey);
  }
  if (opts.kinds?.length) {
    where.push(`kind IN (${opts.kinds.map(() => '?').join(',')})`);
    params.push(...opts.kinds);
  }
  const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC, id DESC LIMIT ?`;
  params.push(opts.limit ?? 300);
  const rows = getDb().prepare(sql).all(...params) as unknown as EventRow[];
  return rows.map(rowToEvent).reverse();
}

export function kvPut<T>(ns: string, id: string, value: T): void {
  const json = JSON.stringify(value);
  const at = Date.now();
  getDb()
    .prepare(`INSERT INTO kv (ns, id, json, updated_at) VALUES (?, ?, ?, ?)
              ON CONFLICT(ns, id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`)
    .run(ns, id, json, at);
  mirror({ t: 'kv', ns, id, json, at });
}

export function kvAll<T>(ns: string): T[] {
  const rows = getDb().prepare(`SELECT json FROM kv WHERE ns = ? ORDER BY updated_at`).all(ns) as { json: string }[];
  return rows.map((r) => JSON.parse(r.json) as T);
}

export function kvDelete(ns: string, id: string): void {
  getDb().prepare(`DELETE FROM kv WHERE ns = ? AND id = ?`).run(ns, id);
  mirror({ t: 'kvdel', ns, id });
}

export function pruneEvents(olderThanMs: number): void {
  const before = Date.now() - olderThanMs;
  getDb().prepare(`DELETE FROM events WHERE ts < ?`).run(before);
  mirror({ t: 'prune', before });
}
