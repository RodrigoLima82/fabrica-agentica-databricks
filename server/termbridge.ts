// Terminal interativo no navegador: WebSocket ↔ cliente tmux em modo de controle (-C).
//
// Regra de ouro: o xterm do navegador SEMPRE tem o mesmo tamanho do painel tmux.
// O navegador pede um tamanho (refresh-client -C), mas quem decide é o tmux (pode haver
// outros clientes, como o cmux ou outra aba). O servidor lê o tamanho real do painel e
// manda {t:'size'} + um redesenho completo sempre que ele muda.
import type { WebSocket } from 'ws';
import { controlClient, decodeOutput, inputToCommands, listPanes, capturePane, cursorPos, tmux, TERMINAL_BACKEND } from './tmux.ts';
import { attachPtyTerminal } from './ptyhost.ts';

const OUTPUT_PREFIX = Buffer.from('%output ');

export async function attachTerminal(ws: WebSocket, session: string): Promise<void> {
  if (TERMINAL_BACKEND === 'pty') return attachPtyTerminal(ws, session);
  const pane = (await listPanes()).get(session);
  if (!pane) {
    ws.send(Buffer.from('\r\n\x1b[33m[Fábrica] sessão tmux não encontrada.\x1b[0m\r\n'));
    ws.close();
    return;
  }
  const target = pane.paneId;
  const cc = controlClient(session);
  let buf: Buffer = Buffer.alloc(0);
  let live = false; // só repassa %output depois do primeiro redesenho
  let closed = false;
  let lastSize = '';
  let syncing = false;
  let syncAgain = false;

  const sendBin = (data: Buffer) => {
    if (!closed && ws.readyState === ws.OPEN) ws.send(data);
  };
  const sendCtl = (obj: unknown) => {
    if (!closed && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  };

  const redraw = async () => {
    const [screen, cur] = await Promise.all([capturePane(session, true, false), cursorPos(session)]);
    const lines = screen.replace(/\n$/, '').split('\n');
    let out = '\x1b[0m\x1b[H\x1b[2J\x1b[3J' + lines.map((l) => l + '\x1b[0m').join('\r\n');
    if (cur) out += `\x1b[${cur.y + 1};${cur.x + 1}H`;
    sendBin(Buffer.from(out));
    live = true;
  };

  /** Lê o tamanho real do painel; se mudou, avisa o navegador e redesenha. */
  const syncSize = async (force = false) => {
    if (closed) return;
    if (syncing) {
      syncAgain = true;
      return;
    }
    syncing = true;
    try {
      const out = await tmux(['display-message', '-p', '-t', target, '#{pane_width} #{pane_height}']).catch(() => '');
      const [c, r] = out.trim().split(' ').map(Number);
      if (c && r) {
        const key = `${c}x${r}`;
        if (force || key !== lastSize) {
          lastSize = key;
          sendCtl({ t: 'size', c, r });
          await redraw();
        }
      }
    } finally {
      syncing = false;
      if (syncAgain) {
        syncAgain = false;
        void syncSize();
      }
    }
  };

  let layoutTimer: NodeJS.Timeout | null = null;
  const scheduleSync = (ms = 120) => {
    if (layoutTimer) clearTimeout(layoutTimer);
    layoutTimer = setTimeout(() => void syncSize(), ms);
  };

  const handleLine = (line: Buffer) => {
    if (line.subarray(0, OUTPUT_PREFIX.length).equals(OUTPUT_PREFIX)) {
      const rest = line.subarray(OUTPUT_PREFIX.length);
      const sp = rest.indexOf(0x20);
      if (sp < 0) return;
      if (rest.subarray(0, sp).toString() !== target || !live) return;
      sendBin(decodeOutput(rest.subarray(sp + 1)));
      return;
    }
    const s = line.toString();
    if (s.startsWith('%layout-change') || s.startsWith('%client-session-changed') || s.startsWith('%session-window-changed')) {
      scheduleSync();
    } else if (s.startsWith('%exit')) {
      sendBin(Buffer.from('\r\n\x1b[90m[Fábrica] sessão desconectada.\x1b[0m\r\n'));
      ws.close();
    }
  };

  cc.stdout!.on('data', (d: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    let idx: number;
    while ((idx = buf.indexOf(0x0a)) >= 0) {
      handleLine(buf.subarray(0, idx));
      buf = buf.subarray(idx + 1);
    }
  });
  let ccAlive = true;
  cc.on('exit', () => {
    ccAlive = false;
    if (!closed) ws.close();
  });
  cc.on('error', () => {
    ccAlive = false;
  });
  // O cliente de controle pode morrer a qualquer momento (sessão encerrada): nunca derrubar o servidor.
  cc.stdin!.on('error', () => {
    ccAlive = false;
  });
  cc.stdout!.on('error', () => {});

  const write = (cmd: string) => {
    if (ccAlive && cc.stdin && !cc.stdin.destroyed && cc.stdin.writable) cc.stdin.write(cmd + '\n');
  };

  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    void syncSize(true);
  };

  ws.on('message', (raw: Buffer, isBinary: boolean) => {
    let msg: { t: string; d?: string; c?: number; r?: number };
    try {
      msg = JSON.parse(isBinary ? raw.toString() : String(raw));
    } catch {
      return;
    }
    if (msg.t === 'i' && typeof msg.d === 'string') {
      for (const cmd of inputToCommands(target, Buffer.from(msg.d, 'utf8'))) write(cmd);
    } else if (msg.t === 'r' && msg.c && msg.r) {
      // Pedido de tamanho do navegador; o tmux decide (window-size latest) e nós seguimos.
      const c = Math.max(40, Math.min(400, Math.floor(msg.c)));
      const r = Math.max(10, Math.min(200, Math.floor(msg.r)));
      write(`refresh-client -C ${c}x${r}`);
      if (!started) setTimeout(start, 200);
      else scheduleSync(200);
    } else if (msg.t === 'redraw') {
      void syncSize(true);
    }
  });

  // Se o navegador não mandar tamanho, começa assim mesmo.
  setTimeout(start, 700);
  // Rede de segurança: confere o tamanho de tempos em tempos.
  const poll = setInterval(() => void syncSize(), 2500);

  ws.on('close', () => {
    closed = true;
    clearInterval(poll);
    if (layoutTimer) clearTimeout(layoutTimer);
    write('detach-client');
    setTimeout(() => {
      if (ccAlive) cc.kill();
    }, 500);
  });
}
