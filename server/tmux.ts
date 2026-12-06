// Sessões dos agentes da Fábrica. No Mac: tmux, num socket dedicado (`tmux -L fabrica`) para não
// misturar com as suas. Sem tmux (Databricks Apps): um PTY por agente, em ptyhost.ts, com a mesma
// interface — quem chama não precisa saber qual dos dois está por baixo.
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { AGENTS_DIR, BASE_URL, FABRICA_HOME, HOME, ON_APPS, TMUX_SOCKET } from './config.ts';
import { trustFolder } from './gateway.ts';
import { ptySpawn, ptyList, ptyPaste, ptyKeys, ptyKill, ptyCapture, ptyCursor } from './ptyhost.ts';

const execFileP = promisify(execFile);

/** zsh no Mac; no container do Databricks Apps (Ubuntu) só há bash. */
const LAUNCH_SHELL = existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash';

/** Ambiente limpo: sem variáveis de sessão do Claude/cmux de quem iniciou o servidor. */
export function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const keep = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TZ', 'SSH_AUTH_SOCK', '__CF_USER_TEXT_ENCODING'];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  env.LANG ??= 'en_US.UTF-8';
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  const path = (process.env.PATH ?? '')
    .split(':')
    .filter((p) => p && !p.includes('cmux-cli-shims') && !p.includes('/.cmuxterm/'));
  for (const p of [join(FABRICA_HOME, 'bin'), join(HOME, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
    if (!path.includes(p)) path.push(p);
  }
  // ~/.fabrica/bin primeiro, para o CLI `fabrica` estar sempre disponível aos agentes.
  env.PATH = [join(FABRICA_HOME, 'bin'), ...path.filter((p) => p !== join(FABRICA_HOME, 'bin'))].join(':');
  return { ...env, ...extra };
}

/** `tmux` se estiver instalado; senão `pty`. FABRICA_TERMINAL=pty|tmux força um dos dois. */
export const TERMINAL_BACKEND: 'tmux' | 'pty' = (() => {
  const forced = process.env.FABRICA_TERMINAL;
  if (forced === 'pty' || forced === 'tmux') return forced;
  try {
    execFileSync('sh', ['-c', 'command -v tmux'], { env: cleanEnv(), stdio: 'ignore' });
    return 'tmux';
  } catch {
    return 'pty';
  }
})();
const PTY = TERMINAL_BACKEND === 'pty';

export async function tmux(args: string[]): Promise<string> {
  const { stdout } = await execFileP('tmux', ['-u', '-L', TMUX_SOCKET, ...args], { env: cleanEnv(), maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

async function tmuxSafe(args: string[]): Promise<string | null> {
  try {
    return await tmux(args);
  } catch {
    return null;
  }
}

/** Aspas simples seguras para shell POSIX. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface SpawnSpec {
  id: string;
  name: string;
  cwd: string;
  sessionId: string;
  /** Retoma a conversa `sessionId` (claude --resume) em vez de começar uma nova com esse id. */
  resume?: boolean;
  claudeBin: string;
  systemPrompt?: string;
  prompt?: string;
  model?: string;
  permissionMode?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
}

export function buildLaunchScript(spec: SpawnSpec, dir: string): string {
  const parts = [shq(spec.claudeBin), spec.resume ? '--resume' : '--session-id', shq(spec.sessionId), '-n', shq(spec.name)];
  if (spec.permissionMode && spec.permissionMode !== 'default') parts.push('--permission-mode', shq(spec.permissionMode));
  if (spec.model) parts.push('--model', shq(spec.model));
  for (const a of spec.extraArgs ?? []) parts.push(shq(a));
  if (spec.systemPrompt) parts.push('--append-system-prompt', `"$(cat ${shq(join(dir, 'system.md'))})"`);
  // Opções variádicas (--allowedTools, --add-dir) engoliriam o prompt; `--` encerra as opções.
  if (spec.prompt) parts.push('--', `"$(cat ${shq(join(dir, 'prompt.md'))})"`);
  return [
    `#!${LAUNCH_SHELL} -l`,
    '# Gerado pela Fábrica Agêntica',
    `cd ${shq(spec.cwd)} || exit 1`,
    `exec ${parts.join(' ')}`,
    '',
  ].join('\n');
}

let configured = false;
async function configureServer(): Promise<void> {
  if (configured) return;
  const opts: string[][] = [
    ['set-option', '-g', 'history-limit', '50000'],
    ['set-option', '-g', 'mouse', 'on'],
    ['set-option', '-g', 'window-size', 'latest'],
    ['set-option', '-g', 'default-terminal', 'xterm-256color'],
    ['set-option', '-g', 'status-style', 'bg=#1f2430,fg=#c9d1d9'],
    ['set-option', '-g', 'status-left', '#[bold] 🏭 #S '],
    ['set-option', '-g', 'status-left-length', '40'],
    ['set-option', '-g', 'status-right', ' Fábrica Agêntica '],
    ['set-option', '-g', 'escape-time', '10'],
    ['set-option', '-g', 'focus-events', 'on'],
    ['set-option', '-sa', 'terminal-features', ',xterm-256color:RGB'],
  ];
  for (const o of opts) await tmuxSafe(o);
  configured = true;
}

export async function spawnAgentSession(spec: SpawnSpec): Promise<void> {
  const dir = join(AGENTS_DIR, spec.id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (spec.systemPrompt) writeFileSync(join(dir, 'system.md'), spec.systemPrompt);
  if (spec.prompt) writeFileSync(join(dir, 'prompt.md'), spec.prompt);
  const launch = join(dir, 'launch.sh');
  writeFileSync(launch, buildLaunchScript(spec, dir));
  if (ON_APPS) trustFolder(spec.cwd);
  chmodSync(launch, 0o700);

  const env = { FABRICA_AGENT_ID: spec.id, FABRICA_URL: BASE_URL, ...spec.env };
  if (PTY) {
    await ptySpawn(spec.id, LAUNCH_SHELL, ['-l', launch], { cwd: spec.cwd, env: cleanEnv(env), cols: 160, rows: 45 });
    return;
  }
  const envArgs: string[] = [];
  for (const [k, v] of Object.entries(env)) envArgs.push('-e', `${k}=${v}`);
  await tmux(['new-session', '-d', '-s', spec.id, '-x', '160', '-y', '45', '-c', spec.cwd, ...envArgs, LAUNCH_SHELL, '-l', launch]);
  await tmuxSafe(['set-option', '-t', spec.id, 'remain-on-exit', 'on']);
  await configureServer();
}

export interface PaneInfo {
  session: string;
  paneId: string;
  pid: number;
  dead: boolean;
  exitStatus?: number;
  attached: number;
}

export async function listPanes(): Promise<Map<string, PaneInfo>> {
  if (PTY) return ptyList();
  const out = await tmuxSafe(['list-panes', '-a', '-F', '#{session_name}\t#{pane_id}\t#{pane_pid}\t#{pane_dead}\t#{pane_dead_status}\t#{session_attached}']);
  const map = new Map<string, PaneInfo>();
  if (!out) return map;
  for (const line of out.trim().split('\n')) {
    const [session, paneId, pid, dead, status, attached] = line.split('\t');
    if (!session || map.has(session)) continue;
    map.set(session, {
      session,
      paneId,
      pid: Number(pid),
      dead: dead === '1',
      exitStatus: status ? Number(status) : undefined,
      attached: Number(attached) || 0,
    });
  }
  return map;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Envia um prompt como "colar" (bracketed paste) + Enter, para multi-linha não submeter antes da hora. */
export async function sendPrompt(session: string, text: string): Promise<void> {
  if (PTY) return ptyPaste(session, text);
  const buf = `fabrica-${session}-${Date.now()}`;
  await tmux(['set-buffer', '-b', buf, '--', text]);
  try {
    await tmux(['paste-buffer', '-p', '-d', '-b', buf, '-t', session]);
  } catch (err) {
    await tmuxSafe(['delete-buffer', '-b', buf]); // não deixa o buffer órfão no servidor tmux
    throw err;
  }
  await sleep(250);
  await tmux(['send-keys', '-t', session, 'Enter']);
}

export async function sendKeys(session: string, ...keys: string[]): Promise<void> {
  if (PTY) return ptyKeys(session, keys);
  await tmux(['send-keys', '-t', session, ...keys]);
}

export async function killSession(session: string): Promise<void> {
  if (PTY) return ptyKill(session);
  await tmuxSafe(['kill-session', '-t', session]);
}

export async function capturePane(session: string, withEscapes = true, scrollback = false): Promise<string> {
  if (PTY) return ptyCapture(session, withEscapes, scrollback);
  const args = ['capture-pane', '-p', '-t', session];
  if (withEscapes) args.push('-e');
  if (scrollback) args.push('-S', '-2000');
  return (await tmuxSafe(args)) ?? '';
}

export async function cursorPos(session: string): Promise<{ x: number; y: number } | null> {
  if (PTY) return ptyCursor(session);
  const out = await tmuxSafe(['display-message', '-p', '-t', session, '#{cursor_x} #{cursor_y}']);
  if (!out) return null;
  const [x, y] = out.trim().split(' ').map(Number);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

export function attachCommand(session: string): string {
  return `tmux -u -L ${TMUX_SOCKET} attach -t ${session}`;
}

/** Cliente em modo de controle (`tmux -C`), usado pelo terminal no navegador. */
export function controlClient(session: string): ChildProcess {
  return spawn('tmux', ['-u', '-L', TMUX_SOCKET, '-C', 'attach-session', '-t', session], {
    env: cleanEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/** Decodifica o payload de `%output` (tmux escapa bytes < 0x20 e `\` como \ooo octal). */
export function decodeOutput(buf: Buffer): Buffer {
  const out = Buffer.allocUnsafe(buf.length);
  let j = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0x5c && i + 3 < buf.length && isOct(buf[i + 1]) && isOct(buf[i + 2]) && isOct(buf[i + 3])) {
      out[j++] = ((buf[i + 1] - 48) << 6) | ((buf[i + 2] - 48) << 3) | (buf[i + 3] - 48);
      i += 3;
    } else {
      out[j++] = b;
    }
  }
  return out.subarray(0, j);
}

function isOct(b: number | undefined): boolean {
  return b !== undefined && b >= 48 && b <= 55;
}

/** Converte bytes de entrada do teclado em comandos `send-keys -H` (em pedaços). */
export function inputToCommands(target: string, data: Buffer, chunk = 256): string[] {
  const cmds: string[] = [];
  for (let i = 0; i < data.length; i += chunk) {
    const hex = [...data.subarray(i, i + chunk)].map((b) => b.toString(16).padStart(2, '0')).join(' ');
    cmds.push(`send-keys -t ${target} -H ${hex}`);
  }
  return cmds;
}
