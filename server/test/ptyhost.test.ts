// Terminal sem tmux (Databricks Apps): PTY + tela headless, testado com bash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ptySpawn, ptyPaste, ptyCapture, ptyKeys, ptyList, ptyKill, ptyCursor, attachPtyTerminal } from '../ptyhost.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, ms = 8000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return true;
    await sleep(50);
  }
  return false;
}

const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', TERM: 'xterm-256color', PS1: '$ ', LANG: 'en_US.UTF-8' };
const bash = ['--norc', '--noprofile', '-i'];

test('pty: cola um comando, lê a tela, sai com código e encerra', async () => {
  await ptySpawn('pty-t1', '/bin/bash', bash, { cwd: '/tmp', env, cols: 80, rows: 24 });
  await ptyPaste('pty-t1', 'echo "fabrica $((20+22))"');
  assert.ok(await until(async () => (await ptyCapture('pty-t1', false)).includes('fabrica 42')), 'saída do comando na tela');
  const info = ptyList().get('pty-t1');
  assert.equal(info?.dead, false);
  assert.ok((info?.pid ?? 0) > 0);
  assert.ok(ptyCursor('pty-t1'));

  // Ctrl-C cancela a linha digitada; o prompt volta.
  await ptyKeys('pty-t1', ['s', 'l', 'e', 'e', 'p', ' ', '9', 'Enter']);
  await sleep(300);
  await ptyKeys('pty-t1', ['C-c']);
  await ptyPaste('pty-t1', 'echo depois-do-ctrl-c');
  assert.ok(await until(async () => (await ptyCapture('pty-t1', false)).includes('depois-do-ctrl-c\n')), 'Ctrl-C interrompeu o sleep');

  // Como o remain-on-exit do tmux: a sessão continua listada, morta, com o código de saída.
  await ptyPaste('pty-t1', 'exit 3');
  assert.ok(await until(() => ptyList().get('pty-t1')?.dead === true), 'processo saiu');
  assert.equal(ptyList().get('pty-t1')?.exitStatus, 3);
  await assert.rejects(() => ptyPaste('pty-t1', 'echo x'), /já terminou/);

  ptyKill('pty-t1');
  assert.equal(ptyList().has('pty-t1'), false);
});

test('pty: o terminal no navegador recebe tamanho, tela inicial e saída ao vivo', async () => {
  await ptySpawn('pty-t2', '/bin/bash', bash, { cwd: '/tmp', env, cols: 80, rows: 24 });
  await ptyPaste('pty-t2', 'echo antes-de-abrir');
  assert.ok(await until(async () => (await ptyCapture('pty-t2', false)).includes('antes-de-abrir\n')));

  // WebSocket de mentira: guarda o que o servidor manda.
  const sent: (string | Buffer)[] = [];
  const ws = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send: (d: string | Buffer) => sent.push(d), close: () => {} });
  attachPtyTerminal(ws as never, 'pty-t2');
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'r', c: 100, r: 30 })), false);

  const text = () => sent.filter((d) => Buffer.isBuffer(d)).map((d) => d.toString()).join('');
  assert.ok(await until(() => sent.some((d) => typeof d === 'string' && JSON.parse(d).t === 'size' && JSON.parse(d).c === 100)), 'tamanho 100x30 avisado');
  assert.ok(await until(() => text().includes('antes-de-abrir')), 'redesenho com a tela existente');

  // Digitação do navegador chega ao programa e a saída volta ao vivo.
  ws.emit('message', Buffer.from(JSON.stringify({ t: 'i', d: 'echo ao-vivo-$((6*7))\r' })), false);
  assert.ok(await until(() => text().includes('ao-vivo-42')), 'saída ao vivo');

  ws.emit('close');
  assert.equal(ptyList().get('pty-t2')?.attached, 0);
  ptyKill('pty-t2');
});
