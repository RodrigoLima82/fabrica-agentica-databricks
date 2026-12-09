// Orçamento consolidado por squad no Databricks Apps (Lakebase + Volume + pausa coordenada).
//
// Os administradores definem squads (membros por e-mail, domínio *@empresa.com ou *), teto diário
// e/ou mensal em US$ e ação ao atingir 100% ("warn" ou "pause"). Cada Fábrica de usuário reporta
// seu gasto ao roteador (/_interno/spend); o roteador agrega por squad, persiste no Lakebase
// (fabrica.squad_budgets e fabrica.user_spend) e avisa todas as Fábricas da squad para pausarem
// ou retomarem juntas quando um admin libera crédito extra.
import pg from 'pg';
import { volumeEnabled } from './volume.mjs';

const VOLUME = (process.env.FABRICA_VOLUME ?? '').replace(/\/+$/, '');
const SQUADS_FILE = `${VOLUME}/_config/squads.json`;
const LAKEBASE_ENDPOINT = process.env.FABRICA_LAKEBASE_ENDPOINT ?? process.env.LAKEBASE_ENDPOINT ?? '';

const pad = (n) => String(n).padStart(2, '0');
export function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
export function monthKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

export function slugSquad(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/** Valida e normaliza a definição de uma squad vinda do painel/API. */
export function validateSquadInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('dados da squad inválidos');
  const name = String(raw.name ?? '').trim();
  if (!name || name.length > 80) throw new Error('nome da squad é obrigatório (até 80 caracteres)');
  const id = slugSquad(raw.id || name);
  if (!id) throw new Error('identificador da squad inválido');

  const rawMembers = Array.isArray(raw.members)
    ? raw.members
    : typeof raw.members === 'string'
      ? raw.members.split(/[\n,;]+/)
      : [];
  const members = [...new Set(rawMembers.map((m) => String(m).trim().toLowerCase()).filter(Boolean))];
  if (!members.length) throw new Error('informe ao menos um membro (e-mail, *@dominio ou *)');
  for (const m of members) {
    if (m !== '*' && !/^\*@[^\s@]+\.[^\s@]+$/.test(m) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(m)) {
      throw new Error(`membro inválido: "${m}" (use e-mail, *@dominio.com ou *)`);
    }
  }

  const parseCap = (v, label) => {
    if (v === undefined || v === null || v === '') return null;
    const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
    if (!Number.isFinite(n) || n < 0.5 || n > 100_000) throw new Error(`${label} precisa ficar entre US$ 0,50 e US$ 100.000`);
    return Math.round(n * 100) / 100;
  };
  const dailyCapUSD = parseCap(raw.dailyCapUSD, 'teto diário');
  const monthlyCapUSD = parseCap(raw.monthlyCapUSD, 'teto mensal');
  if (dailyCapUSD === null && monthlyCapUSD === null) throw new Error('defina pelo menos um teto (diário ou mensal)');

  const action = raw.action === 'pause' ? 'pause' : raw.action === 'warn' || raw.action === undefined ? 'warn' : null;
  if (!action) throw new Error('ação deve ser "warn" ou "pause"');

  return { id, name, members, dailyCapUSD, monthlyCapUSD, action };
}

/**
 * Encontra a squad de um e-mail: prioridade para e-mail exato, depois domínio (*@dom), depois *.
 */
export function matchSquad(squads, email) {
  const e = String(email ?? '').trim().toLowerCase();
  if (!e) return null;
  const domain = e.includes('@') ? `*@${e.split('@')[1]}` : '';
  for (const s of squads) if (s.members.includes(e)) return s;
  if (domain) for (const s of squads) if (s.members.includes(domain)) return s;
  for (const s of squads) if (s.members.includes('*')) return s;
  return null;
}

/**
 * Calcula gasto agregado, limites efetivos (base + bônus) e estado de pausa de uma squad.
 */
export function evaluateSquadStatus(squad, allSquads, spendMap, now = Date.now()) {
  const day = dayKey(now);
  const month = monthKey(now);
  let spentTodayUSD = 0;
  let spentMonthUSD = 0;
  const byUser = [];

  for (const [email, rec] of spendMap.entries()) {
    const ownerSquad = matchSquad(allSquads, email);
    if (ownerSquad?.id !== squad.id) continue;
    const todayUSD = rec.day === day ? Number(rec.todayUSD) || 0 : 0;
    const monthUSD = rec.month === month ? Number(rec.monthUSD) || 0 : 0;
    spentTodayUSD += todayUSD;
    spentMonthUSD += monthUSD;
    byUser.push({ email, todayUSD: +todayUSD.toFixed(4), monthUSD: +monthUSD.toFixed(4), updatedAt: rec.updatedAt });
  }
  byUser.sort((a, b) => b.todayUSD - a.todayUSD || b.monthUSD - a.monthUSD);

  const bonusDayUSD = squad.bonusDay === day ? Number(squad.bonusDayUSD) || 0 : 0;
  const bonusMonthUSD = squad.bonusMonth === month ? Number(squad.bonusMonthUSD) || 0 : 0;
  const effectiveDailyCapUSD = squad.dailyCapUSD !== null ? +(squad.dailyCapUSD + bonusDayUSD).toFixed(2) : null;
  const effectiveMonthlyCapUSD = squad.monthlyCapUSD !== null ? +(squad.monthlyCapUSD + bonusMonthUSD).toFixed(2) : null;

  spentTodayUSD = +spentTodayUSD.toFixed(4);
  spentMonthUSD = +spentMonthUSD.toFixed(4);

  const dailyHit = effectiveDailyCapUSD !== null && spentTodayUSD >= effectiveDailyCapUSD;
  const monthlyHit = effectiveMonthlyCapUSD !== null && spentMonthUSD >= effectiveMonthlyCapUSD;
  const hit = dailyHit || monthlyHit;

  let reason = null;
  if (dailyHit) {
    reason = `Squad "${squad.name}" atingiu o teto diário (US$ ${spentTodayUSD.toFixed(2)} de US$ ${effectiveDailyCapUSD.toFixed(2)})`;
  } else if (monthlyHit) {
    reason = `Squad "${squad.name}" atingiu o teto mensal (US$ ${spentMonthUSD.toFixed(2)} de US$ ${effectiveMonthlyCapUSD.toFixed(2)})`;
  }

  return {
    id: squad.id,
    name: squad.name,
    members: squad.members,
    action: squad.action,
    dailyCapUSD: squad.dailyCapUSD,
    effectiveDailyCapUSD,
    bonusDayUSD,
    spentTodayUSD,
    monthlyCapUSD: squad.monthlyCapUSD,
    effectiveMonthlyCapUSD,
    bonusMonthUSD,
    spentMonthUSD,
    limitHit: hit,
    paused: hit && squad.action === 'pause',
    reason,
    byUser,
    updatedBy: squad.updatedBy ?? null,
    updatedAt: squad.updatedAt ?? null,
  };
}

// ---------------- persistência (Lakebase Postgres + Volume fallback) ----------------

function workspaceUrl() {
  const h = process.env.DATABRICKS_HOST ?? '';
  return (h.startsWith('http') ? h : `https://${h}`).replace(/\/+$/, '');
}

let spCred = null;
async function spToken() {
  if (spCred && Date.now() < spCred.expiresAt - 5 * 60_000) return spCred.token;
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
  spCred = { token: j.access_token, expiresAt: Date.now() + j.expires_in * 1000 };
  return spCred.token;
}

const filesPath = (p) => `/api/2.0/fs/files${p.split('/').map(encodeURIComponent).join('/')}`;

function lakebaseEnabled() {
  return Boolean(LAKEBASE_ENDPOINT) && process.env.FABRICA_LAKEBASE !== 'off' && Boolean(process.env.DATABRICKS_CLIENT_ID);
}

let dbCred = null;
async function dbPassword() {
  if (dbCred && Date.now() < dbCred.expiresAt - 5 * 60_000) return dbCred.token;
  const tok = await spToken();
  const r = await fetch(`${workspaceUrl()}/api/2.0/postgres/credentials`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: LAKEBASE_ENDPOINT }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`lakebase cred HTTP ${r.status}`);
  const j = await r.json();
  dbCred = { token: j.token, expiresAt: j.expire_time ? Date.parse(j.expire_time) : Date.now() + 55 * 60_000 };
  return dbCred.token;
}

async function endpointHost() {
  if (process.env.PGHOST) return process.env.PGHOST;
  const tok = await spToken();
  const r = await fetch(`${workspaceUrl()}/api/2.0/postgres/${LAKEBASE_ENDPOINT}`, {
    headers: { Authorization: `Bearer ${tok}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`lakebase endpoint HTTP ${r.status}`);
  const j = await r.json();
  const host = j.status?.hosts?.host;
  if (!host) throw new Error('endpoint do Lakebase sem host');
  return host;
}

let poolP = null;
function getPool() {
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
    pool.on('error', () => {});
    await pool.query(`
      CREATE SCHEMA IF NOT EXISTS fabrica;
      CREATE TABLE IF NOT EXISTS fabrica.squad_budgets (
        id text PRIMARY KEY,
        json text NOT NULL,
        updated_at bigint NOT NULL
      );
      CREATE TABLE IF NOT EXISTS fabrica.user_spend (
        email text PRIMARY KEY,
        day text NOT NULL,
        month text NOT NULL,
        today_usd double precision NOT NULL DEFAULT 0,
        month_usd double precision NOT NULL DEFAULT 0,
        updated_at bigint NOT NULL
      );
    `);
    return pool;
  })().catch((e) => {
    poolP = null;
    throw e;
  });
  return poolP;
}

// ---------------- gerenciador de squads ----------------

export class SquadManager {
  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.squads = new Map(); // id -> squad
    this.spend = new Map(); // email -> { day, month, todayUSD, monthUSD, updatedAt }
    this.lastPaused = new Map(); // squadId -> boolean
  }

  /** Carrega definições e gastos salvos no Lakebase (e/ou Volume). */
  async load() {
    if (lakebaseEnabled()) {
      try {
        const pool = await getPool();
        const sq = await pool.query('SELECT id, json FROM fabrica.squad_budgets');
        for (const r of sq.rows) {
          try {
            const parsed = JSON.parse(r.json);
            if (parsed?.id) this.squads.set(parsed.id, parsed);
          } catch {}
        }
        const sp = await pool.query('SELECT email, day, month, today_usd, month_usd, updated_at FROM fabrica.user_spend');
        for (const r of sp.rows) {
          this.spend.set(r.email, {
            day: r.day,
            month: r.month,
            todayUSD: Number(r.today_usd) || 0,
            monthUSD: Number(r.month_usd) || 0,
            updatedAt: Number(r.updated_at) || Date.now(),
          });
        }
        this.log(`squads: ${this.squads.size} configurada(s), ${this.spend.size} usuário(s) restaurados do Lakebase`);
        return;
      } catch (e) {
        this.log(`squads: falha ao ler do Lakebase (${e.message})`);
      }
    }
    if (volumeEnabled()) {
      try {
        const r = await fetch(`${workspaceUrl()}${filesPath(SQUADS_FILE)}`, {
          headers: { Authorization: `Bearer ${await spToken()}` },
          signal: AbortSignal.timeout(15_000),
        });
        if (r.ok) {
          const j = await r.json();
          for (const s of j.squads ?? []) if (s?.id) this.squads.set(s.id, s);
          this.log(`squads: ${this.squads.size} restaurada(s) do Volume`);
        }
      } catch (e) {
        this.log(`squads: falha ao ler do Volume (${e.message})`);
      }
    }
  }

  async persistSquad(squad) {
    if (lakebaseEnabled()) {
      try {
        const pool = await getPool();
        await pool.query(
          `INSERT INTO fabrica.squad_budgets (id, json, updated_at) VALUES ($1, $2, $3)
           ON CONFLICT (id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
          [squad.id, JSON.stringify(squad), Date.now()],
        );
      } catch (e) {
        this.log(`squads: erro ao salvar ${squad.id} no Lakebase (${e.message})`);
      }
    }
    if (volumeEnabled()) {
      try {
        const body = JSON.stringify({ squads: [...this.squads.values()], updatedAt: new Date().toISOString() }, null, 2);
        await fetch(`${workspaceUrl()}${filesPath(SQUADS_FILE)}?overwrite=true`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${await spToken()}`, 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(20_000),
        });
      } catch (e) {
        this.log(`squads: erro ao salvar no Volume (${e.message})`);
      }
    }
  }

  async deleteSquadPersisted(id) {
    if (lakebaseEnabled()) {
      try {
        const pool = await getPool();
        await pool.query('DELETE FROM fabrica.squad_budgets WHERE id = $1', [id]);
      } catch (e) {
        this.log(`squads: erro ao apagar ${id} no Lakebase (${e.message})`);
      }
    }
    if (volumeEnabled()) {
      try {
        const body = JSON.stringify({ squads: [...this.squads.values()], updatedAt: new Date().toISOString() }, null, 2);
        await fetch(`${workspaceUrl()}${filesPath(SQUADS_FILE)}?overwrite=true`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${await spToken()}`, 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(20_000),
        });
      } catch {}
    }
  }

  async persistUserSpend(email, rec) {
    if (!lakebaseEnabled()) return;
    try {
      const pool = await getPool();
      await pool.query(
        `INSERT INTO fabrica.user_spend (email, day, month, today_usd, month_usd, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email) DO UPDATE SET
           day = excluded.day, month = excluded.month,
           today_usd = excluded.today_usd, month_usd = excluded.month_usd,
           updated_at = excluded.updated_at`,
        [email, rec.day, rec.month, rec.todayUSD, rec.monthUSD, rec.updatedAt],
      );
    } catch (e) {
      this.log(`squads: erro ao salvar gasto de ${email} no Lakebase (${e.message})`);
    }
  }

  /** Cria ou atualiza uma squad. */
  async upsert(raw, adminEmail, now = Date.now()) {
    const v = validateSquadInput(raw);
    const prev = this.squads.get(v.id);
    const squad = {
      ...prev,
      ...v,
      updatedBy: adminEmail,
      updatedAt: new Date(now).toISOString(),
    };
    this.squads.set(squad.id, squad);
    await this.persistSquad(squad);
    return this.statusOf(squad.id, now);
  }

  async remove(id) {
    if (!this.squads.has(id)) throw Object.assign(new Error('squad não encontrada'), { status: 404 });
    this.squads.delete(id);
    this.lastPaused.delete(id);
    await this.deleteSquadPersisted(id);
  }

  /** Admin libera crédito extra (diário ou mensal) e retoma a squad sem perder sessões. */
  async resume(id, { addUSD = 10, period = 'day' } = {}, adminEmail, now = Date.now()) {
    const squad = this.squads.get(id);
    if (!squad) throw Object.assign(new Error('squad não encontrada'), { status: 404 });
    const add = typeof addUSD === 'number' ? addUSD : Number(String(addUSD).replace(',', '.'));
    if (!Number.isFinite(add) || add < 0.5 || add > 100_000) throw new Error('crédito extra precisa ficar entre US$ 0,50 e US$ 100.000');
    const rounded = Math.round(add * 100) / 100;
    const day = dayKey(now);
    const month = monthKey(now);
    if (period === 'month') {
      const prev = squad.bonusMonth === month ? Number(squad.bonusMonthUSD) || 0 : 0;
      squad.bonusMonth = month;
      squad.bonusMonthUSD = +(prev + rounded).toFixed(2);
    } else {
      const prev = squad.bonusDay === day ? Number(squad.bonusDayUSD) || 0 : 0;
      squad.bonusDay = day;
      squad.bonusDayUSD = +(prev + rounded).toFixed(2);
    }
    squad.updatedBy = adminEmail;
    squad.updatedAt = new Date(now).toISOString();
    this.squads.set(id, squad);
    await this.persistSquad(squad);
    return this.statusOf(id, now);
  }

  /** Atualiza o gasto reportado por uma Fábrica de usuário e devolve o estado da squad dela. */
  reportSpend(email, { todayUSD = 0, monthUSD = 0, day, month } = {}, now = Date.now()) {
    const e = String(email ?? '').trim().toLowerCase();
    if (!e) return { squad: null, paused: false, reason: null };
    const rec = {
      day: day || dayKey(now),
      month: month || monthKey(now),
      todayUSD: Math.max(0, Number(todayUSD) || 0),
      monthUSD: Math.max(0, Number(monthUSD) || 0),
      updatedAt: now,
    };
    this.spend.set(e, rec);
    void this.persistUserSpend(e, rec);
    return this.statusForUser(e, now);
  }

  statusOf(id, now = Date.now()) {
    const squad = this.squads.get(id);
    if (!squad) return null;
    const all = [...this.squads.values()];
    return evaluateSquadStatus(squad, all, this.spend, now);
  }

  statusForUser(email, now = Date.now()) {
    const all = [...this.squads.values()];
    const squad = matchSquad(all, email);
    if (!squad) return { squad: null, paused: false, reason: null };
    const st = evaluateSquadStatus(squad, all, this.spend, now);
    const prevPaused = this.lastPaused.get(squad.id) ?? false;
    this.lastPaused.set(squad.id, st.paused);
    return { squad: st, paused: st.paused, reason: st.reason, transition: prevPaused !== st.paused };
  }

  listStatuses(email, admin, now = Date.now()) {
    const all = [...this.squads.values()];
    if (admin) return all.map((s) => evaluateSquadStatus(s, all, this.spend, now));
    const mine = matchSquad(all, email);
    return mine ? [evaluateSquadStatus(mine, all, this.spend, now)] : [];
  }
}
