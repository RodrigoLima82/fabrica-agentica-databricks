// Sessões no Databricks Apps: as do /tmp do container (testes, sondagens) ficam fora da lista por padrão.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const TMP = mkdtempSync(join(tmpdir(), 'fabrica-sess-apps-'));
process.env.FABRICA_CLAUDE_DIR = join(TMP, 'claude');
process.env.FABRICA_HOME = join(TMP, 'fabrica');
process.env.FABRICA_ON_APPS = '1';
const { listSessions } = await import('../sessions.ts');
const { encodeCwd } = await import('../transcripts.ts');

after(() => rmSync(TMP, { recursive: true, force: true }));

function seed(cwd: string, text: string): string {
  const id = randomUUID();
  const dir = join(TMP, 'claude', 'projects', encodeCwd(cwd));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify({ type: 'user', cwd, sessionId: id, timestamp: new Date().toISOString(), message: { role: 'user', content: text } }) + '\n');
  return id;
}

test('no Apps, conversas no /tmp do container são internas', async () => {
  const work = join(TMP, 'projeto');
  mkdirSync(work);
  const mine = seed(work, 'trabalho de verdade');
  const probe = seed('/tmp', 'Quanto é 2+2? Responda só o número.');
  const nested = seed('/tmp/fabrica-perf', 'agente de teste');
  assert.deepEqual((await listSessions()).map((s) => s.id), [mine]);
  const all = await listSessions({ all: true });
  assert.ok([probe, nested].every((id) => all.find((s) => s.id === id)?.internal));
  assert.equal(all.find((s) => s.id === mine)?.internal, false);
});
