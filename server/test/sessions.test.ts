// Leitura das sessões do Claude Code para retomar conversas (server/sessions.ts), num
// ~/.claude e ~/.fabrica temporários: nada do seu ambiente é lido.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const TMP = mkdtempSync(join(tmpdir(), 'fabrica-sess-'));
const CLAUDE_DIR = join(TMP, 'claude');
const FABRICA_HOME = join(TMP, 'fabrica');
process.env.FABRICA_CLAUDE_DIR = CLAUDE_DIR;
process.env.FABRICA_HOME = FABRICA_HOME;
const { listSessions, getSession, isSessionId } = await import('../sessions.ts');
const { buildLaunchScript } = await import('../tmux.ts');
const { encodeCwd } = await import('../transcripts.ts');

const PROJ_A = join(TMP, 'projeto-a');
const PROJ_B = join(TMP, 'projeto-b');
const GONE = join(TMP, 'pasta-apagada');
const ids = { a1: randomUUID(), a2: randomUUID(), b1: randomUUID(), empty: randomUUID(), internal: randomUUID(), gone: randomUUID(), big: randomUUID() };

const line = (o: Record<string, unknown>) => JSON.stringify(o) + '\n';
const user = (cwd: string, sid: string, text: string, ts: string, extra: Record<string, unknown> = {}) =>
  line({ type: 'user', cwd, sessionId: sid, timestamp: ts, gitBranch: 'main', message: { role: 'user', content: text }, uuid: randomUUID(), ...extra });
const assistant = (cwd: string, sid: string, text: string, ts: string, model = 'claude-opus-5-5') =>
  line({ type: 'assistant', cwd, sessionId: sid, timestamp: ts, message: { role: 'assistant', model, content: [{ type: 'text', text }] }, uuid: randomUUID() });

function writeSession(cwd: string, sid: string, body: string): string {
  const dir = join(CLAUDE_DIR, 'projects', encodeCwd(cwd));
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `${sid}.jsonl`);
  writeFileSync(p, body);
  return p;
}

before(() => {
  for (const d of [PROJ_A, PROJ_B, join(FABRICA_HOME, 'mestre')]) mkdirSync(d, { recursive: true });
  writeSession(
    PROJ_A,
    ids.a1,
    user(PROJ_A, ids.a1, '<command-name>/clear</command-name>', '2026-12-01T10:00:00Z') +
      user(PROJ_A, ids.a1, 'Criar a API de pedidos', '2026-12-01T10:00:01Z') +
      assistant(PROJ_A, ids.a1, 'feito', '2026-12-01T10:05:00Z') +
      user(PROJ_A, ids.a1, 'agora os testes de integração', '2026-12-01T10:06:00Z') +
      line({ type: 'ai-title', aiTitle: 'API de pedidos', sessionId: ids.a1 }) +
      assistant(PROJ_A, ids.a1, 'ok', '2026-12-01T10:09:00Z', 'claude-sonnet-5-5'),
  );
  writeSession(PROJ_A, ids.a2, user(PROJ_A, ids.a2, 'Revisar a migração do banco', '2026-12-03T09:00:00Z') + assistant(PROJ_A, ids.a2, 'revisado', '2026-12-03T09:10:00Z'));
  writeSession(PROJ_B, ids.b1, user(PROJ_B, ids.b1, 'Relatório de manutenção', '2026-12-02T08:00:00Z') + line({ type: 'custom-title', customTitle: 'manutenção', sessionId: ids.b1 }));
  // Só ruído (abriu e fechou): fica de fora.
  writeSession(PROJ_B, ids.empty, user(PROJ_B, ids.empty, '<local-command-stdout>x</local-command-stdout>', '2026-12-02T08:00:00Z'));
  // Sessão do Mestre (dentro de FABRICA_HOME): interna.
  writeSession(join(FABRICA_HOME, 'mestre'), ids.internal, user(join(FABRICA_HOME, 'mestre'), ids.internal, 'status dos agentes', '2026-12-04T08:00:00Z'));
  // Pasta que não existe mais.
  writeSession(GONE, ids.gone, user(GONE, ids.gone, 'trabalho antigo', '2026-11-01T08:00:00Z'));
  // Última linha gigante (blob de requisição): a janela do fim cresce até achar a conversa.
  writeSession(
    PROJ_B,
    ids.big,
    user(PROJ_B, ids.big, 'análise de vibração', '2026-12-02T07:00:00Z') +
      assistant(PROJ_B, ids.big, 'pronto', '2026-12-02T07:30:00Z') +
      line({ type: 'api-request-blob', sessionId: ids.big, message: 'x'.repeat(600 * 1024) }),
  );
  // Transcript de subagente (subpasta) e arquivo que não é sessão: ignorados.
  const sub = join(CLAUDE_DIR, 'projects', encodeCwd(PROJ_A), ids.a1, 'subagents');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, 'agent-1.jsonl'), user(PROJ_A, ids.a1, 'subtarefa', '2026-12-01T10:02:00Z'));
  writeFileSync(join(CLAUDE_DIR, 'projects', encodeCwd(PROJ_A), 'notas.jsonl'), user(PROJ_A, 'x', 'não é sessão', '2026-12-01T10:02:00Z'));
});

after(() => rmSync(TMP, { recursive: true, force: true }));

test('isSessionId aceita só UUID', () => {
  assert.ok(isSessionId(ids.a1));
  assert.ok(!isSessionId('../../etc/passwd'));
  assert.ok(!isSessionId('notas'));
});

test('lista as sessões com conversa, mais recentes primeiro, sem as internas nem as vazias', async () => {
  const l = await listSessions();
  assert.deepEqual(
    l.map((s) => s.id),
    [ids.a2, ids.b1, ids.big, ids.a1, ids.gone],
  );
  const a1 = l.find((s) => s.id === ids.a1)!;
  assert.equal(a1.cwd, PROJ_A);
  assert.equal(a1.project, 'projeto-a');
  assert.equal(a1.aiTitle, 'API de pedidos');
  assert.equal(a1.firstPrompt, 'Criar a API de pedidos', 'o /clear não conta como primeiro pedido');
  assert.equal(a1.lastPrompt, 'agora os testes de integração');
  assert.equal(a1.model, 'claude-sonnet-5-5', 'o modelo é o da última resposta');
  assert.equal(a1.gitBranch, 'main');
  assert.equal(a1.startedAt, Date.parse('2026-12-01T10:00:00Z'));
  assert.equal(a1.lastActivityAt, Date.parse('2026-12-01T10:09:00Z'));
  assert.equal(a1.cwdExists, true);
  assert.equal(l.find((s) => s.id === ids.b1)!.customTitle, 'manutenção');
  assert.equal(l.find((s) => s.id === ids.gone)!.cwdExists, false);
});

test('última linha enorme: ainda acha o fim da conversa', async () => {
  const s = await getSession(ids.big);
  assert.ok(s);
  assert.equal(s.lastActivityAt, Date.parse('2026-12-02T07:30:00Z'));
  assert.equal(s.lastPrompt, 'análise de vibração');
});

test('internas aparecem com all; filtro por pasta', async () => {
  assert.ok((await listSessions({ all: true })).some((s) => s.id === ids.internal && s.internal));
  assert.deepEqual(
    (await listSessions({ cwd: PROJ_A })).map((s) => s.id),
    [ids.a2, ids.a1],
  );
});

test('busca por título, pedido, pasta e id, sem diferenciar acento', async () => {
  assert.deepEqual((await listSessions({ q: 'manutencao' })).map((s) => s.id), [ids.b1]);
  assert.deepEqual((await listSessions({ q: 'testes integracao' })).map((s) => s.id), [ids.a1]);
  assert.deepEqual((await listSessions({ q: 'projeto-b vibração' })).map((s) => s.id), [ids.big]);
  assert.deepEqual((await listSessions({ q: ids.a2.slice(0, 8) })).map((s) => s.id), [ids.a2]);
  assert.equal((await listSessions({ q: 'nada-disso' })).length, 0);
});

test('cache: o arquivo que muda é lido de novo; o apagado some', async () => {
  const p = join(CLAUDE_DIR, 'projects', encodeCwd(PROJ_A), `${ids.a2}.jsonl`);
  appendFileSync(p, line({ type: 'custom-title', customTitle: 'migração v2', sessionId: ids.a2 }));
  const later = new Date(Date.now() + 2000);
  utimesSync(p, later, later);
  assert.equal((await getSession(ids.a2))?.customTitle, 'migração v2');
  rmSync(join(CLAUDE_DIR, 'projects', encodeCwd(PROJ_B), `${ids.big}.jsonl`));
  assert.equal(await getSession(ids.big), undefined);
});

test('buildLaunchScript com resume usa --resume no lugar de --session-id', () => {
  const s = buildLaunchScript({ id: 'x', name: 'n', cwd: '/tmp', sessionId: ids.a1, resume: true, claudeBin: '/bin/claude', prompt: 'continue' }, '/d');
  assert.match(s, new RegExp(`'/bin/claude' --resume '${ids.a1}' -n 'n'`));
  assert.doesNotMatch(s, /--session-id/);
  assert.match(s, /-- "\$\(cat '\/d\/prompt.md'\)"/);
  const n = buildLaunchScript({ id: 'x', name: 'n', cwd: '/tmp', sessionId: ids.a1, claudeBin: '/bin/claude' }, '/d');
  assert.match(n, /--session-id/);
  assert.doesNotMatch(n, /--resume/);
});
