// Testes do orçamento consolidado por squad (apps/squads.mjs):
// validação, casamento de membros, agregação entre usuários, teto diário/mensal e retomada pelo admin.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { matchSquad, SquadManager, validateSquadInput } from '../../apps/squads.mjs';

describe('validateSquadInput', () => {
  test('aceita e-mail exato, *@dominio, *, teto diário/mensal e ação warn/pause', () => {
    const v = validateSquadInput({
      name: 'Squad Dados',
      members: 'Ana@Empresa.com, *@dados.empresa.com, *',
      dailyCapUSD: 50,
      monthlyCapUSD: 800,
      action: 'pause',
    });
    assert.equal(v.id, 'squad-dados');
    assert.deepEqual(v.members, ['ana@empresa.com', '*@dados.empresa.com', '*']);
    assert.equal(v.dailyCapUSD, 50);
    assert.equal(v.monthlyCapUSD, 800);
    assert.equal(v.action, 'pause');
  });

  test('rejeita entradas inválidas com erro claro', () => {
    assert.throws(() => validateSquadInput({ name: '', members: '*', dailyCapUSD: 10 }), /nome/);
    assert.throws(() => validateSquadInput({ name: 'X', members: 'invalido', dailyCapUSD: 10 }), /membro inválido/);
    assert.throws(() => validateSquadInput({ name: 'X', members: '*' }), /pelo menos um teto/);
    assert.throws(() => validateSquadInput({ name: 'X', members: '*', dailyCapUSD: 0.1 }), /teto diário/);
    assert.throws(() => validateSquadInput({ name: 'X', members: '*', dailyCapUSD: 10, action: 'kill' }), /ação/);
  });
});

describe('matchSquad', () => {
  test('prioriza e-mail exato sobre domínio e sobre curinga *', () => {
    const squads = [
      { id: 'geral', name: 'Geral', members: ['*'] },
      { id: 'eng', name: 'Engenharia', members: ['*@empresa.com'] },
      { id: 'vip', name: 'VIP', members: ['ana@empresa.com'] },
    ];
    assert.equal(matchSquad(squads, 'ana@empresa.com')?.id, 'vip');
    assert.equal(matchSquad(squads, 'joao@empresa.com')?.id, 'eng');
    assert.equal(matchSquad(squads, 'externo@parceiro.com')?.id, 'geral');
  });
});

describe('SquadManager: agregação multiusuário, pausa coordenada e retomada', () => {
  test('soma gasto de vários usuários da squad, pausa ao bater 100% e retoma quando admin libera crédito', async () => {
    const mgr = new SquadManager();
    const now = Date.UTC(2026, 11, 9, 14, 0, 0);

    await mgr.upsert({ name: 'Squad Dados', members: ['ana@emp.com', 'bruno@emp.com'], dailyCapUSD: 10, monthlyCapUSD: 100, action: 'pause' }, 'admin@emp.com', now);
    await mgr.upsert({ name: 'Squad Web', members: ['carla@emp.com'], dailyCapUSD: 5, action: 'warn' }, 'admin@emp.com', now);

    // Ana gasta 6, Bruno gasta 3 -> total 9 (< 10): ativa
    const r1 = mgr.reportSpend('ana@emp.com', { todayUSD: 6, monthUSD: 20 }, now);
    assert.equal(r1.paused, false);
    const r2 = mgr.reportSpend('bruno@emp.com', { todayUSD: 3, monthUSD: 15 }, now);
    assert.equal(r2.paused, false);
    assert.equal(r2.squad.spentTodayUSD, 9);

    // Bruno chega a 4.5 -> total 10.5 (>= 10): pausa coordenada com transição
    const r3 = mgr.reportSpend('bruno@emp.com', { todayUSD: 4.5, monthUSD: 16.5 }, now);
    assert.equal(r3.paused, true);
    assert.equal(r3.transition, true);
    assert.match(r3.reason ?? '', /Squad "Squad Dados" atingiu o teto diário/);
    assert.equal(r3.squad.byUser.length, 2);

    // Ana também passa a ver paused=true
    assert.equal(mgr.statusForUser('ana@emp.com', now).paused, true);

    // Squad Web com action='warn' atinge teto mas NÃO pausa
    const w1 = mgr.reportSpend('carla@emp.com', { todayUSD: 6, monthUSD: 6 }, now);
    assert.equal(w1.squad.limitHit, true);
    assert.equal(w1.paused, false);

    // Visibilidade: usuário comum vê só sua squad; admin vê todas
    assert.equal(mgr.listStatuses('ana@emp.com', false, now).length, 1);
    assert.equal(mgr.listStatuses('ana@emp.com', false, now)[0].id, 'squad-dados');
    assert.equal(mgr.listStatuses('admin@emp.com', true, now).length, 2);

    // Admin libera +US$ 10 no dia: squad volta a ficar ativa (teto efetivo = 20)
    const resumed = await mgr.resume('squad-dados', { addUSD: 10, period: 'day' }, 'admin@emp.com', now);
    assert.equal(resumed.paused, false);
    assert.equal(resumed.effectiveDailyCapUSD, 20);
    assert.equal(resumed.bonusDayUSD, 10);

    // Estouro do teto mensal também pausa mesmo abaixo do diário
    const mHit = mgr.reportSpend('ana@emp.com', { todayUSD: 6, monthUSD: 90 }, now);
    assert.equal(mHit.paused, true);
    assert.match(mHit.reason ?? '', /teto mensal/);

    // Remover squad funciona e 404 na segunda vez
    await mgr.remove('squad-web');
    assert.equal(mgr.listStatuses('admin@emp.com', true, now).length, 1);
    await assert.rejects(() => mgr.remove('squad-web'), /não encontrada/);
  });
});
