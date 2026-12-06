import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modoCopia } from '../../apps/principal.mjs';

test('modoCopia: o app principal grava o estado normalmente', () => {
  const env: Record<string, string> = { FABRICA_APP_PRINCIPAL: 'fabrica', DATABRICKS_APP_NAME: 'fabrica' };
  assert.equal(modoCopia(env), null);
  assert.equal(env.FABRICA_LAKEBASE, undefined);
  assert.equal(env.FABRICA_VOLUME_SNAPSHOTS, undefined);
});

test('modoCopia: a homologação sobe sem Lakebase e sem snapshots', () => {
  const env: Record<string, string> = { FABRICA_APP_PRINCIPAL: 'fabrica', DATABRICKS_APP_NAME: 'fabrica-h' };
  assert.deepEqual(modoCopia(env), { principal: 'fabrica', atual: 'fabrica-h' });
  assert.equal(env.FABRICA_LAKEBASE, 'off');
  assert.equal(env.FABRICA_VOLUME_SNAPSHOTS, 'off');
});

test('modoCopia: sem uma das variáveis (local, deploy antigo), nada muda', () => {
  for (const env of [{ DATABRICKS_APP_NAME: 'fabrica-h' }, { FABRICA_APP_PRINCIPAL: 'fabrica' }, {}] as Record<string, string>[]) {
    assert.equal(modoCopia(env), null);
    assert.equal(env.FABRICA_LAKEBASE, undefined);
  }
});
