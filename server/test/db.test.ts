// Banco local (server/db.ts): eventos, chave-valor e permissões do arquivo.
// Tudo num banco temporário; o ~/.fabrica real não é aberto.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TMP = mkdtempSync(join(tmpdir(), 'fabrica-db-'));
const HOME_F = join(TMP, 'fabrica');
mkdirSync(HOME_F, { recursive: true });
// Antes de importar: se alguém chamar getDb() sem caminho, cai aqui e não no ~/.fabrica.
process.env.FABRICA_HOME = HOME_F;
const db = await import('../db.ts');
const DB = join(HOME_F, 'fabrica.db');

const NOW = Date.now();
const DAY = 24 * 3600_000;

before(() => {
  db.getDb(DB);
});

after(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe('eventos', () => {
  test('insertEvent: a primeira inserção conta; o mesmo uid é ignorado', () => {
    const e = { uid: 'dup-1', agentKey: 'ag-1', agentName: 'Ana', ts: NOW - 1000, kind: 'say' as const, title: 'primeiro' };
    assert.equal(db.insertEvent(e), true);
    assert.equal(db.insertEvent({ ...e, title: 'segundo' }), false);
    const got = db.queryEvents({ agentKey: 'ag-1' }).filter((x) => x.uid === 'dup-1');
    assert.equal(got.length, 1);
    assert.equal(got[0].title, 'primeiro', 'a primeira versão fica');
  });

  test('queryEvents filtra por agente, tipo e instante, e devolve em ordem crescente', () => {
    db.insertEvent({ uid: 'q-a1', agentKey: 'q-a', ts: NOW - 5000, kind: 'tool', title: 'a1' });
    db.insertEvent({ uid: 'q-a2', agentKey: 'q-a', ts: NOW - 4000, kind: 'say', title: 'a2' });
    db.insertEvent({ uid: 'q-a3', agentKey: 'q-a', ts: NOW - 3000, kind: 'tool', title: 'a3' });
    db.insertEvent({ uid: 'q-b1', agentKey: 'q-b', ts: NOW - 3000, kind: 'tool', title: 'b1' });

    const porAgente = db.queryEvents({ agentKey: 'q-a' }).map((e) => e.title);
    assert.deepEqual(porAgente, ['a1', 'a2', 'a3']);

    const porTipo = db.queryEvents({ agentKey: 'q-a', kinds: ['tool'] }).map((e) => e.title);
    assert.deepEqual(porTipo, ['a1', 'a3']);

    const desde = db.queryEvents({ agentKey: 'q-a', since: NOW - 4500 }).map((e) => e.title);
    assert.deepEqual(desde, ['a2', 'a3']);
  });

  test('limit devolve os N mais recentes, ainda em ordem crescente', () => {
    const titles = db.queryEvents({ agentKey: 'q-a', limit: 2 }).map((e) => e.title);
    assert.deepEqual(titles, ['a2', 'a3']);
  });

  test('sidechain e detalhe voltam como foram gravados', () => {
    db.insertEvent({ uid: 'side-1', agentKey: 'side', ts: NOW, kind: 'say', title: 't', detail: 'corpo', sidechain: true });
    const [e] = db.queryEvents({ agentKey: 'side' });
    assert.equal(e.detail, 'corpo');
    assert.equal(e.sidechain, true);
  });

  test('pruneEvents apaga só o que é mais velho que o limite', () => {
    db.insertEvent({ uid: 'velho-1', agentKey: 'prune', ts: NOW - 10 * DAY, kind: 'say', title: 'velho' });
    db.insertEvent({ uid: 'novo-1', agentKey: 'prune', ts: NOW, kind: 'say', title: 'novo' });
    db.pruneEvents(7 * DAY);
    const titles = db.queryEvents({ agentKey: 'prune' }).map((e) => e.title);
    assert.deepEqual(titles, ['novo']);
  });
});

describe('chave-valor', () => {
  test('kvPut com o mesmo id atualiza, não duplica', () => {
    db.kvPut('teste-kv', 'x', { v: 1 });
    db.kvPut('teste-kv', 'x', { v: 2 });
    assert.deepEqual(db.kvAll('teste-kv'), [{ v: 2 }]);
  });

  test('kvAll devolve só o namespace pedido, na ordem da última gravação', () => {
    db.kvPut('ordem', 'primeiro', { n: 1 });
    db.kvPut('ordem', 'segundo', { n: 2 });
    db.kvPut('outro', 'z', { n: 99 });
    assert.deepEqual(db.kvAll('ordem'), [{ n: 1 }, { n: 2 }]);
  });

  test('kvDelete remove só a chave indicada', () => {
    db.kvPut('del', 'a', { k: 'a' });
    db.kvPut('del', 'b', { k: 'b' });
    db.kvDelete('del', 'a');
    assert.deepEqual(db.kvAll('del'), [{ k: 'b' }]);
    db.kvDelete('del', 'inexistente');
  });

  test('valores com aspas e quebras de linha voltam intactos (JSON)', () => {
    const v = { texto: 'aspas "duplas", \'simples\' e\nquebra' };
    db.kvPut('json', 'k', v);
    assert.deepEqual(db.kvAll('json'), [v]);
  });
});

describe('arquivo do banco', () => {
  test('o arquivo do banco é legível só pelo dono (0600), e o -wal também quando existe', () => {
    db.kvPut('perm', 'p', { ok: true });
    db.insertEvent({ uid: 'perm-1', agentKey: 'perm', ts: NOW, kind: 'say', title: 'perm' });
    assert.equal(statSync(DB).mode & 0o777, 0o600);
    for (const f of [`${DB}-wal`, `${DB}-shm`]) {
      if (existsSync(f)) assert.equal(statSync(f).mode & 0o777, 0o600, f);
    }
  });
});
