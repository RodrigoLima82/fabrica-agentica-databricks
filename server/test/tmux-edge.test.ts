// Casos de borda do tmux (server/tmux.ts) e do terminal no navegador (server/termbridge.ts),
// num socket tmux de teste. Cobre o que o ptyhost.ts faria: matar duas vezes, colar em sessão
// morta, captura com rolagem, cursor e redimensionar pelo WebSocket.
//
// Sessões de teste usam `cat` ou `sh -c`, nunca o shell do usuário. Ao fim, o servidor tmux
// desse socket é encerrado (só ele).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TMP = mkdtempSync(join(tmpdir(), 'fabrica-tmux-'));
const SOCK = `fab-tmux-test-${process.pid}`;

// Antes de importar os módulos: o socket e a pasta do Fábrica vêm do ambiente.
process.env.FABRICA_HOME = join(TMP, 'fabrica');
process.env.FABRICA_TMUX_SOCKET = SOCK;
const tmuxMod = await import('../tmux.ts');
const termMod = await import('../termbridge.ts');
const { sendPrompt, sendKeys, killSession, capturePane, cursorPos, listPanes, attachCommand, cleanEnv } = tmuxMod;

function hasTmux(): boolean {
  try {
    execFileSync('tmux', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const SKIP = hasTmux() ? false : 'tmux ausente';

const raw = (args: string[]) => execFileSync('tmux', ['-L', SOCK, ...args], { encoding: 'utf8' });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => Promise<boolean> | boolean, ms = 4000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(60);
  }
  return false;
}
const newSession = (name: string, cmd: string, cols = 80, rows = 24) =>
  raw(['new-session', '-d', '-s', name, '-x', String(cols), '-y', String(rows), '-c', TMP, cmd]);
const hasSession = (name: string) => {
  try {
    raw(['has-session', '-t', name]);
    return true;
  } catch {
    return false;
  }
};

/** WebSocket de mentira: o attachTerminal só usa send, readyState, OPEN, on('message') e on('close'). */
class FakeWs extends EventEmitter {
  readyState = 1;
  OPEN = 1;
  sent: (string | Buffer)[] = [];
  closed = false;
  send(d: string | Buffer) {
    this.sent.push(d);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }
  /** Mensagens de controle JSON já recebidas (t:'size', etc.). */
  controls(): { t: string; c?: number; r?: number }[] {
    return this.sent.filter((d): d is string => typeof d === 'string').map((s) => JSON.parse(s));
  }
  client(msg: unknown) {
    this.emit('message', Buffer.from(JSON.stringify(msg)), false);
  }
}

before(() => {
  if (SKIP) return;
  // Garante que o servidor do socket existe mesmo quando o primeiro teste não cria sessão.
  newSession('base', 'cat');
});

after(() => {
  if (!SKIP) {
    try {
      raw(['kill-server']);
    } catch {
      /* já tinha encerrado */
    }
  }
  rmSync(TMP, { recursive: true, force: true });
});

// ---------------- ambiente ----------------

describe('ambiente das sessões (cleanEnv)', () => {
  test('não repassa variáveis do Claude nem segredos de quem iniciou o servidor', () => {
    const saved = { ...process.env };
    process.env.ANTHROPIC_API_KEY = 'valor-falso-123';
    process.env.CLAUDECODE = '1';
    process.env.CLAUDE_CODE_ENTRYPOINT = 'cli';
    process.env.TMUX = '/tmp/alguma-sessao';
    try {
      const env = cleanEnv();
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      assert.equal(env.CLAUDECODE, undefined);
      assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined);
      assert.equal(env.TMUX, undefined);
      assert.equal(env.TERM, 'xterm-256color');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  test('o PATH começa pelo ~/.fabrica/bin e tira os atalhos do cmux', () => {
    const saved = process.env.PATH;
    process.env.PATH = '/x/.cmuxterm/bin:/usr/bin:/opt/cmux-cli-shims/bin';
    try {
      const parts = cleanEnv().PATH!.split(':');
      assert.equal(parts[0], join(TMP, 'fabrica', 'bin'));
      assert.ok(!parts.some((p) => p.includes('.cmuxterm') || p.includes('cmux-cli-shims')));
    } finally {
      process.env.PATH = saved;
    }
  });

  test('cleanEnv(extra) aplica as variáveis extras por último', () => {
    assert.equal(cleanEnv({ FABRICA_AGENT_ID: 'abc' }).FABRICA_AGENT_ID, 'abc');
  });

  test('attachCommand aponta para o socket da Fábrica', () => {
    assert.equal(attachCommand('sessao-x'), `tmux -u -L ${SOCK} attach -t sessao-x`);
  });
});

// ---------------- sessões ----------------

describe('sessões tmux: morte, colagem e captura', { skip: SKIP }, () => {
  test('killSession duas vezes: a segunda não lança e a sessão some', async () => {
    newSession('k-dupla', 'cat');
    await killSession('k-dupla');
    await killSession('k-dupla');
    assert.equal(hasSession('k-dupla'), false);
  });

  test('killSession de sessão que nunca existiu não lança', async () => {
    await killSession('nunca-existiu-kill');
  });

  test('sendPrompt para sessão inexistente lança erro (o servidor transforma em 500)', async () => {
    await assert.rejects(sendPrompt('sessao-fantasma', 'oi'));
  });

  test(
    'sendPrompt que falha não deixa buffer órfão no servidor tmux',
    {},
    async () => {
      newSession('vivo-buffer', 'cat');
      await sendPrompt('sessao-buffer-fantasma', 'x').catch(() => {});
      const buffers = raw(['list-buffers', '-F', '#{buffer_name}']);
      assert.ok(!buffers.includes('fabrica-sessao-buffer-fantasma-'), 'buffer órfão encontrado');
    },
  );

  test('sendPrompt entrega o texto à sessão (paste + Enter)', async () => {
    newSession('colar-1', 'cat');
    await sendPrompt('colar-1', 'linha-unica-xyz');
    assert.ok(await until(async () => (await capturePane('colar-1', false, false)).includes('linha-unica-xyz')));
    await killSession('colar-1');
  });

  test('sendPrompt com várias linhas chega inteiro', async () => {
    newSession('colar-2', 'cat');
    await sendPrompt('colar-2', 'a1\na2\na3-final');
    assert.ok(await until(async () => (await capturePane('colar-2', false, false)).includes('a3-final')));
    await killSession('colar-2');
  });

  test('capturePane com rolagem traz linhas que já saíram da tela; sem rolagem, não', async () => {
    newSession('scroll-1', "sh -c 'i=1; while [ $i -le 200 ]; do echo L$i; i=$((i+1)); done; cat'", 80, 24);
    assert.ok(await until(async () => (await capturePane('scroll-1', false, true)).split('\n').includes('L200')), 'a saída deveria chegar');
    const visible = (await capturePane('scroll-1', false, false)).split('\n');
    const withHistory = (await capturePane('scroll-1', false, true)).split('\n');
    assert.ok(!visible.includes('L1'), 'L1 não deveria estar na tela visível');
    assert.ok(withHistory.includes('L1'), 'com rolagem, L1 deveria aparecer');
    await killSession('scroll-1');
  });

  test('cursorPos acompanha o texto digitado', async () => {
    newSession('cursor-1', 'cat', 80, 24);
    await sendKeys('cursor-1', 'abc');
    assert.ok(await until(async () => (await cursorPos('cursor-1'))?.x === 3), 'cursor deveria andar 3 colunas');
    assert.deepEqual(await cursorPos('cursor-1'), { x: 3, y: 0 });
    await killSession('cursor-1');
  });

  test(
    'cursorPos de sessão inexistente deveria devolver null',
    {},
    async () => {
      assert.equal(await cursorPos('sessao-cursor-fantasma'), null);
    },
  );

  test('listPanes marca o painel morto e o código de saída', async () => {
    newSession('morre-1', "sh -c 'sleep 1; exit 3'");
    raw(['set-option', '-t', 'morre-1', 'remain-on-exit', 'on']);
    assert.ok(await until(async () => (await listPanes()).get('morre-1')?.dead === true, 6000), 'painel deveria morrer');
    const pane = (await listPanes()).get('morre-1')!;
    assert.equal(pane.exitStatus, 3);
    await killSession('morre-1');
  });

  test('listPanes inclui sessões vivas com dead = false', async () => {
    newSession('viva-1', 'cat');
    const pane = (await listPanes()).get('viva-1');
    assert.ok(pane);
    assert.equal(pane!.dead, false);
    await killSession('viva-1');
  });
});

// ---------------- terminal no navegador ----------------

describe('terminal no navegador (attachTerminal): tamanho, entrada e fechamento', { skip: SKIP }, () => {
  test('sessão inexistente: avisa no terminal e fecha o socket', async () => {
    const ws = new FakeWs();
    await termMod.attachTerminal(ws as never, 'sessao-term-fantasma');
    assert.equal(ws.closed, true);
    const text = ws.sent.filter((d): d is Buffer => Buffer.isBuffer(d)).map((b) => b.toString()).join('');
    assert.match(text, /sessão tmux não encontrada/);
  });

  test('ao abrir, manda {t:"size"} com o tamanho real do painel e um redesenho', async () => {
    newSession('term-tam', 'cat', 100, 30);
    const ws = new FakeWs();
    try {
      await termMod.attachTerminal(ws as never, 'term-tam');
      assert.ok(await until(() => ws.controls().some((m) => m.t === 'size')), 'deveria mandar size');
      const size = ws.controls().find((m) => m.t === 'size')!;
      assert.equal(size.c, 100);
      assert.equal(size.r, 30);
      assert.ok(await until(() => ws.sent.some((d) => Buffer.isBuffer(d) && d.toString().includes('\x1b[2J'))), 'deveria mandar o redesenho');
    } finally {
      ws.close();
      await killSession('term-tam');
    }
  });

  test('pedido de redimensionar {t:"r"} muda o painel e manda o novo {t:"size"}', async () => {
    newSession('term-resize', 'cat', 100, 30);
    const ws = new FakeWs();
    try {
      await termMod.attachTerminal(ws as never, 'term-resize');
      assert.ok(await until(() => ws.controls().some((m) => m.t === 'size')));
      ws.client({ t: 'r', c: 120, r: 40 });
      const ok = await until(() => ws.controls().some((m) => m.t === 'size' && m.c === 120 && m.r === 40), 5000);
      assert.ok(ok, 'o tamanho novo deveria chegar ao navegador');
      assert.equal(raw(['display-message', '-p', '-t', 'term-resize', '#{pane_width} #{pane_height}']).trim(), '120 40');
    } finally {
      ws.close();
      await killSession('term-resize');
    }
  });

  test('entrada {t:"i"} do navegador chega à sessão', async () => {
    newSession('term-entrada', 'cat');
    const ws = new FakeWs();
    try {
      await termMod.attachTerminal(ws as never, 'term-entrada');
      assert.ok(await until(() => ws.controls().some((m) => m.t === 'size')));
      ws.client({ t: 'i', d: 'digitado-ws-1' });
      assert.ok(await until(async () => (await capturePane('term-entrada', false, false)).includes('digitado-ws-1')), 'digitação deveria aparecer');
    } finally {
      ws.close();
      await killSession('term-entrada');
    }
  });

  test('quando a sessão morre, o socket é fechado (%exit do cliente de controle)', async () => {
    newSession('term-morre', 'cat');
    const ws = new FakeWs();
    await termMod.attachTerminal(ws as never, 'term-morre');
    assert.ok(await until(() => ws.controls().some((m) => m.t === 'size')));
    await killSession('term-morre');
    assert.ok(await until(() => ws.closed, 5000), 'socket deveria fechar quando a sessão some');
  });

  test('mensagem que não é JSON é ignorada sem derrubar a conexão', async () => {
    newSession('term-lixo', 'cat');
    const ws = new FakeWs();
    try {
      await termMod.attachTerminal(ws as never, 'term-lixo');
      assert.ok(await until(() => ws.controls().some((m) => m.t === 'size')));
      ws.emit('message', Buffer.from('{isto não é json'), false);
      assert.equal(ws.closed, false);
    } finally {
      ws.close();
      await killSession('term-lixo');
    }
  });
});
