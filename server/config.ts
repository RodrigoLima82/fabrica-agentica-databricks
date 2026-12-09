import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

export const HOME = homedir();
export const CLAUDE_DIR = process.env.FABRICA_CLAUDE_DIR ?? join(HOME, '.claude');
export const SESSIONS_DIR = join(CLAUDE_DIR, 'sessions');
export const PROJECTS_DIR = join(CLAUDE_DIR, 'projects');
export const CMUX_SESSIONS_FILE = join(HOME, '.cmuxterm', 'claude-hook-sessions.json');

export const FABRICA_HOME = process.env.FABRICA_HOME ?? join(HOME, '.fabrica');
export const AGENTS_DIR = join(FABRICA_HOME, 'agents');
/** Pasta própria (vazia) onde o Mestre de obras trabalha. */
export const MESTRE_DIR = join(FABRICA_HOME, 'mestre');
export const DB_PATH = join(FABRICA_HOME, 'fabrica.db');
export const TOKEN_PATH = join(FABRICA_HOME, 'token');

/**
 * Rodando no Databricks Apps: a plataforma injeta a porta e o proxy com SSO fica na frente.
 * No Apps, apps/router.mjs sobe um servidor destes por pessoa (FABRICA_USER = e-mail dela), numa porta
 * interna só no loopback (FABRICA_PORT/FABRICA_HOST), e repassa as requisições de cada um para o seu.
 */
export const ON_APPS = Boolean(process.env.DATABRICKS_APP_PORT || process.env.FABRICA_ON_APPS);
/** Dono desta Fábrica no Apps (e-mail do SSO). Vazio no Mac e no servidor de sistema do container. */
export const FABRICA_USER = process.env.FABRICA_USER ?? '';
export const HOST = process.env.FABRICA_HOST ?? (ON_APPS ? '0.0.0.0' : '127.0.0.1');
export const PORT = Number(process.env.FABRICA_PORT ?? process.env.DATABRICKS_APP_PORT ?? 4777);
/** Endereço interno (CLI `fabrica`, hooks): sempre loopback, mesmo quando o servidor escuta em 0.0.0.0. */
export const BASE_URL = `http://127.0.0.1:${PORT}`;
/** Diagnóstico do container, escrito por apps/boot.mjs. */
export const APPS_DIAG_PATH = join(FABRICA_HOME, 'apps-diag.json');
export const TMUX_SOCKET = process.env.FABRICA_TMUX_SOCKET ?? 'fabrica';

/** Limites usados pelos alertas e pela máquina de estados (minutos/US$). */
export const THRESHOLDS = {
  idleAfterMin: 30, // esperando há mais que isso → "idle" (cinza)
  stuckAfterMin: 10, // working sem nenhuma escrita no transcript → "travado?"
  managedWaitingAlertMin: 15, // agente da Fábrica parado esperando você
  costAlertUSD: 20,
  /** Alerta de baixa eficiência / possível loop (gasto e ferramentas sem fechar tarefa). */
  efficiencyCostUSD: 2,
  efficiencyToolCalls: 25,
  efficiencyMinMin: 10,
};

export function ensureHome(): void {
  for (const dir of [FABRICA_HOME, AGENTS_DIR, MESTRE_DIR]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

let cachedToken: string | null = null;
export function getToken(): string {
  if (cachedToken) return cachedToken;
  ensureHome();
  if (existsSync(TOKEN_PATH)) {
    cachedToken = readFileSync(TOKEN_PATH, 'utf8').trim();
  }
  if (!cachedToken) {
    cachedToken = randomBytes(24).toString('hex');
    writeFileSync(TOKEN_PATH, cachedToken + '\n', { mode: 0o600 });
  }
  chmodSync(TOKEN_PATH, 0o600);
  return cachedToken;
}
