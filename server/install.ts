// Instalação do runtime (~/.fabrica) e dos hooks globais do Claude Code.
import { copyFileSync, chmodSync, mkdirSync, writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FABRICA_HOME, CLAUDE_DIR, getToken, ensureHome } from './config.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HOOK_MARK = '.fabrica/hook.sh';
export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Notification', 'Stop', 'SessionEnd'];

/** Copia o CLI `fabrica` e o hook para ~/.fabrica (caminho estável mesmo se o repo mudar de lugar). */
export function installRuntime(): void {
  ensureHome();
  const bin = join(FABRICA_HOME, 'bin');
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  copyFileSync(join(ROOT, 'bin', 'fabrica'), join(bin, 'fabrica'));
  chmodSync(join(bin, 'fabrica'), 0o755);
  copyFileSync(join(ROOT, 'hooks', 'hook.sh'), join(FABRICA_HOME, 'hook.sh'));
  chmodSync(join(FABRICA_HOME, 'hook.sh'), 0o755);
  // Cabeçalho com o token num arquivo (curl -H @arquivo), para não aparecer na lista de processos.
  writeFileSync(join(FABRICA_HOME, 'hook-headers'), `X-Fabrica-Token: ${getToken()}\n`, { mode: 0o600 });
  chmodSync(join(FABRICA_HOME, 'hook-headers'), 0o600);
}

type HookEntry = { type: string; command: string; timeout?: number };
type HookGroup = { matcher?: string; hooks: HookEntry[] };
type Settings = { hooks?: Record<string, HookGroup[]>; [k: string]: unknown };

const isOurs = (g: HookGroup) => g.hooks?.some((h) => typeof h.command === 'string' && h.command.includes(HOOK_MARK));

/** Acrescenta os hooks da Fábrica sem mexer nos existentes. Idempotente. */
export function addHooks(settings: Settings, command: string): { settings: Settings; added: string[] } {
  const out: Settings = structuredClone(settings);
  out.hooks ??= {};
  const added: string[] = [];
  for (const ev of HOOK_EVENTS) {
    const groups = (out.hooks[ev] ??= []);
    if (groups.some(isOurs)) continue;
    groups.push({ matcher: '', hooks: [{ type: 'command', command, timeout: 5 }] });
    added.push(ev);
  }
  return { settings: out, added };
}

export function removeHooks(settings: Settings): { settings: Settings; removed: string[] } {
  const out: Settings = structuredClone(settings);
  const removed: string[] = [];
  for (const [ev, groups] of Object.entries(out.hooks ?? {})) {
    const kept = groups.filter((g) => !isOurs(g));
    if (kept.length !== groups.length) removed.push(ev);
    if (kept.length) out.hooks![ev] = kept;
    else delete out.hooks![ev];
  }
  return { settings: out, removed };
}

export function settingsPath(): string {
  return join(CLAUDE_DIR, 'settings.json');
}

function writeAtomic(path: string, data: string): void {
  const tmp = `${path}.tmp-fabrica-${process.pid}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

function backup(path: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bak = `${path}.bak-fabrica-${stamp}`;
  copyFileSync(path, bak);
  return bak;
}

export function installHooks(path = settingsPath()): { backup?: string; added: string[] } {
  installRuntime();
  const current: Settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const command = `sh ${JSON.stringify(join(FABRICA_HOME, 'hook.sh'))}`;
  const { settings, added } = addHooks(current, command);
  if (!added.length) return { added };
  const bak = existsSync(path) ? backup(path) : undefined;
  writeAtomic(path, JSON.stringify(settings, null, 2) + '\n');
  return { backup: bak, added };
}

export function uninstallHooks(path = settingsPath()): { backup?: string; removed: string[] } {
  if (!existsSync(path)) return { removed: [] };
  const current: Settings = JSON.parse(readFileSync(path, 'utf8'));
  const { settings, removed } = removeHooks(current);
  if (!removed.length) return { removed };
  const bak = backup(path);
  writeAtomic(path, JSON.stringify(settings, null, 2) + '\n');
  return { backup: bak, removed };
}
