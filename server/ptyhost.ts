// Terminais dos agentes sem tmux: um PTY por agente (@lydell/node-pty, binário pronto que vem pelo
// mirror npm do workspace) e um terminal headless (@xterm/headless) que guarda a tela — para ler o
// que o agente mostra, saber onde está o cursor e redesenhar o terminal no navegador.
//
// É o caminho do Databricks Apps, onde não há tmux (nem apt, nem internet para instalar). As sessões
// vivem enquanto o servidor vive; no container, reiniciar o servidor já é reciclar o container.
// Mesma semântica que o tmux.ts usava: a sessão continua listada (morta) depois que o processo sai,
// como o `remain-on-exit`, até alguém encerrá-la.
import type { WebSocket } from 'ws';

type IPty = {
  pid: number;
  cols: number;
  rows: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(cb: (d: string) => void): void;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void;
};
type HeadlessTerminal = {
  cols: number;
  rows: number;
  modes: { bracketedPasteMode: boolean; applicationCursorKeysMode: boolean };
  buffer: { active: { viewportY: number; baseY: number; length: number; cursorX: number; cursorY: number; getLine(i: number): { translateToString(trim?: boolean): string } | undefined } };
  write(data: string, cb?: () => void): void;
  resize(cols: number, rows: number): void;
  loadAddon(a: unknown): void;
  dispose(): void;
};
type Serializer = { serialize(opts?: { scrollback?: number }): string };

interface Session {
  id: string;
  pty: IPty;
  term: HeadlessTerminal;
  serializer: Serializer;
  /** Última escrita no terminal headless (a análise é assíncrona); quem lê a tela espera por ela. */
  pending: Promise<void>;
  dead: boolean;
  exitStatus?: number;
  viewers: Set<Viewer>;
}

interface Viewer {
  output(data: string): void;
  resized(): void;
  exited(code: number): void;
}

export interface PtyPaneInfo {
  session: string;
  paneId: string;
  pid: number;
  dead: boolean;
  exitStatus?: number;
  attached: number;
}

const sessions = new Map<string, Session>();

type Mods = {
  spawn: (file: string, args: string[], opts: object) => IPty;
  Terminal: new (o: object) => HeadlessTerminal;
  SerializeAddon: new () => Serializer;
};
let mods: Promise<Mods> | null = null;
/** Carrega os módulos (CommonJS, um deles nativo) só quando o primeiro agente sobe; no Mac, com tmux, nunca. */
function load(): Promise<Mods> {
  mods ??= Promise.all([import('@lydell/node-pty'), import('@xterm/headless'), import('@xterm/addon-serialize')]).then(([pty, xh, sz]) => {
    const cjs = (m: object) => ((m as { default?: object }).default ?? m) as Record<string, unknown>;
    return {
      spawn: cjs(pty).spawn as Mods['spawn'],
      Terminal: cjs(xh).Terminal as Mods['Terminal'],
      SerializeAddon: cjs(sz).SerializeAddon as Mods['SerializeAddon'],
    };
  });
  return mods;
}

export async function ptySpawn(id: string, file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; cols?: number; rows?: number }): Promise<void> {
  if (sessions.get(id) && !sessions.get(id)!.dead) throw new Error(`sessão ${id} já existe`);
  const { spawn, Terminal, SerializeAddon } = await load();
  const cols = opts.cols ?? 160;
  const rows = opts.rows ?? 45;
  const pty = spawn(file, args, { name: 'xterm-256color', cols, rows, cwd: opts.cwd, env: opts.env });
  const term = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
  const serializer = new SerializeAddon();
  term.loadAddon(serializer);
  const s: Session = { id, pty, term, serializer, pending: Promise.resolve(), dead: false, viewers: new Set() };
  sessions.set(id, s);
  pty.onData((d) => {
    s.pending = new Promise((r) => term.write(d, r));
    for (const v of s.viewers) v.output(d);
  });
  pty.onExit(({ exitCode }) => {
    s.dead = true;
    s.exitStatus = exitCode;
    for (const v of s.viewers) v.exited(exitCode);
  });
}

export function ptyList(): Map<string, PtyPaneInfo> {
  const map = new Map<string, PtyPaneInfo>();
  for (const s of sessions.values()) {
    map.set(s.id, { session: s.id, paneId: s.id, pid: s.pty.pid, dead: s.dead, exitStatus: s.exitStatus, attached: s.viewers.size });
  }
  return map;
}

function live(id: string): Session {
  const s = sessions.get(id);
  if (!s) throw new Error(`sessão ${id} não encontrada`);
  if (s.dead) throw new Error(`a sessão ${id} já terminou`);
  return s;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Cola o texto (com bracketed paste, se o programa pediu esse modo) e depois tecla Enter. */
export async function ptyPaste(id: string, text: string): Promise<void> {
  const s = live(id);
  await s.pending;
  const body = text.replace(/\r?\n/g, '\r');
  s.pty.write(s.term.modes.bracketedPasteMode ? `\x1b[200~${body}\x1b[201~` : body);
  await sleep(250);
  s.pty.write('\r');
}

/** Nomes de tecla do tmux (`send-keys`) que o servidor usa → bytes. Outros textos vão literais. */
function keyBytes(key: string, appCursor: boolean): string {
  const csi = appCursor ? '\x1bO' : '\x1b[';
  const map: Record<string, string> = {
    Enter: '\r',
    Escape: '\x1b',
    Tab: '\t',
    BSpace: '\x7f',
    Space: ' ',
    Up: `${csi}A`,
    Down: `${csi}B`,
    Right: `${csi}C`,
    Left: `${csi}D`,
    'C-c': '\x03',
    'C-d': '\x04',
  };
  return map[key] ?? key;
}

export async function ptyKeys(id: string, keys: string[]): Promise<void> {
  const s = live(id);
  await s.pending;
  for (const k of keys) s.pty.write(keyBytes(k, s.term.modes.applicationCursorKeysMode));
}

export function ptyKill(id: string): void {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  if (!s.dead) {
    try {
      s.pty.kill('SIGHUP');
    } catch {}
  }
  s.term.dispose();
}

/** Texto da tela (como `capture-pane -p`); com `scrollback`, até 2000 linhas acima da tela. */
export async function ptyCapture(id: string, withEscapes = true, scrollback = false): Promise<string> {
  const s = sessions.get(id);
  if (!s) return '';
  await s.pending;
  if (withEscapes) return s.serializer.serialize({ scrollback: scrollback ? 2000 : 0 });
  const b = s.term.buffer.active;
  const start = scrollback ? Math.max(0, b.baseY - 2000) : b.viewportY;
  const end = b.viewportY + s.term.rows;
  const lines: string[] = [];
  for (let i = start; i < end; i++) lines.push(b.getLine(i)?.translateToString(true) ?? '');
  return lines.join('\n') + '\n';
}

export function ptyCursor(id: string): { x: number; y: number } | null {
  const s = sessions.get(id);
  if (!s) return null;
  return { x: s.term.buffer.active.cursorX, y: s.term.buffer.active.cursorY };
}

function resize(s: Session, cols: number, rows: number): void {
  if (s.dead || (cols === s.term.cols && rows === s.term.rows)) return;
  s.pty.resize(cols, rows);
  s.term.resize(cols, rows);
  for (const v of s.viewers) v.resized();
}

/**
 * Terminal no navegador sobre o PTY, com o mesmo protocolo do termbridge do tmux:
 * servidor → binário (saída) e {t:'size', c, r}; navegador → {t:'i', d}, {t:'r', c, r}, {t:'redraw'}.
 * Como no tmux com `window-size latest`, o último navegador que pede um tamanho define o do terminal.
 */
export function attachPtyTerminal(ws: WebSocket, id: string): void {
  const s = sessions.get(id);
  if (!s) {
    ws.send(Buffer.from('\r\n\x1b[33m[Fábrica] sessão não encontrada.\x1b[0m\r\n'));
    ws.close();
    return;
  }
  let closed = false;
  let live = false; // só repassa a saída depois do primeiro redesenho
  const sendBin = (d: string) => !closed && ws.readyState === ws.OPEN && ws.send(Buffer.from(d, 'utf8'));
  const sendCtl = (o: unknown) => !closed && ws.readyState === ws.OPEN && ws.send(JSON.stringify(o));

  const redraw = async () => {
    await s.pending;
    const screen = s.serializer.serialize({ scrollback: 0 });
    const { cursorX, cursorY } = s.term.buffer.active;
    sendCtl({ t: 'size', c: s.term.cols, r: s.term.rows });
    sendBin(`\x1b[0m\x1b[H\x1b[2J\x1b[3J${screen}\x1b[${cursorY + 1};${cursorX + 1}H`);
    live = true;
  };

  const viewer: Viewer = {
    output: (d) => live && sendBin(d),
    resized: () => void redraw(),
    exited: (code) => sendBin(`\r\n\x1b[90m[Fábrica] o processo terminou (código ${code}).\x1b[0m\r\n`),
  };
  s.viewers.add(viewer);

  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    void redraw();
  };

  ws.on('message', (raw: Buffer, isBinary: boolean) => {
    let msg: { t: string; d?: string; c?: number; r?: number };
    try {
      msg = JSON.parse(isBinary ? raw.toString() : String(raw));
    } catch {
      return;
    }
    if (msg.t === 'i' && typeof msg.d === 'string') {
      if (!s.dead) s.pty.write(msg.d);
    } else if (msg.t === 'r' && msg.c && msg.r) {
      const c = Math.max(40, Math.min(400, Math.floor(msg.c)));
      const r = Math.max(10, Math.min(200, Math.floor(msg.r)));
      if (c !== s.term.cols || r !== s.term.rows) resize(s, c, r);
      start();
    } else if (msg.t === 'redraw') {
      void redraw();
    }
  });

  // Se o navegador não mandar tamanho, começa assim mesmo.
  setTimeout(start, 700);

  ws.on('close', () => {
    closed = true;
    s.viewers.delete(viewer);
  });
}
