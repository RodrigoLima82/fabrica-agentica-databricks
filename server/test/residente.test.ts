import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { costAt, spentSince, planAlertTransitions, isNotable, groupNotable, buildDigest, parseSummaryOutput, startOfDay, Residente } from '../residente.ts';
import type { Store } from '../store.ts';
import type { Teams } from '../teams.ts';
import type { Agent, AgentEvent, Alert } from '../../shared/types.ts';

const T = Date.parse('2026-12-02T12:00:00.000Z');
const H = 3600_000;

test('costAt e spentSince: gasto desde um instante', () => {
  // sessão antiga, já gastava 2 antes de t, e gastou mais 3 depois
  assert.equal(spentSince([[T - 2 * H, 2], [T + H, 5]], T, T - 5 * H), 3);
  // sessão nasceu depois de t: tudo que gastou conta
  assert.equal(spentSince([[T + H, 1], [T + 2 * H, 4]], T, T + 0.5 * H), 4);
  // primeiro ponto em zero antes de t: o gasto depois de t inteiro conta
  assert.equal(spentSince([[T - 2 * H, 0], [T + H, 3]], T, T - 3 * H), 3);
  // parada desde antes de t: nada gasto desde t
  assert.equal(spentSince([[T - 2 * H, 7]], T, T - 3 * H), 0);
  assert.equal(spentSince([], T), 0);
  // sessão que já existia antes de t mas só foi vista depois: usa o 1º ponto (aproximação conhecida)
  assert.equal(costAt([[T - H, 1]], T - 2 * H, T - 3 * H), 1);
  assert.equal(costAt([[T - H, 1]], T - 2 * H, T - 1.5 * H), 0);
});

test('planAlertTransitions: abriu, atualizou e resolveu pelo id', () => {
  const a = (id: string, message = 'm'): Alert => ({ id, agentKey: 'k', agentName: 'n', severity: 'high', kind: 'needs_you', message, since: T });
  const plan = planAlertTransitions(new Set(['x', 'y']), [a('y', 'novo texto'), a('z')]);
  assert.deepEqual(plan.opened.map((x) => x.id), ['z']);
  assert.deepEqual(plan.updated.map((x) => x.id), ['y']);
  assert.deepEqual(plan.resolved, ['x']);
});

test('isNotable: estados só quando importam; sidechain fica de fora', () => {
  const e = (kind: AgentEvent['kind'], title = 't', sidechain = false): AgentEvent => ({ uid: Math.random().toString(), agentKey: 'k', ts: T, kind, title, sidechain });
  assert.equal(isNotable(e('say')), true);
  assert.equal(isNotable(e('tool')), false);
  assert.equal(isNotable(e('status')), false);
  assert.equal(isNotable(e('state', 'Precisa de você')), true);
  assert.equal(isNotable(e('state', 'Trabalhando')), false);
  assert.equal(isNotable(e('say', 'x', true)), false);
});

test('groupNotable: contagens por tipo, itens mais recentes primeiro', () => {
  const ev = (i: number, kind: AgentEvent['kind']): AgentEvent => ({ uid: `u${i}`, agentKey: i % 2 ? 'a' : 'b', agentName: i % 2 ? 'Ana' : 'Bia', ts: T + i, kind, title: `t${i}` });
  const groups = groupNotable(Array.from({ length: 10 }, (_, i) => ev(i, i % 3 === 0 ? 'prompt' : 'say')));
  const ana = groups.find((g) => g.agentKey === 'a')!;
  assert.equal(ana.counts.prompts + ana.counts.says, 5);
  assert.equal(ana.items.length, 5);
  assert.ok(ana.items[0].ts > ana.items[ana.items.length - 1].ts);
  assert.equal(groups[0].lastTs >= groups[1].lastTs, true);
});

test('buildDigest: seções em texto puro e corte no limite', () => {
  const events: AgentEvent[] = Array.from({ length: 40 }, (_, i) => ({ uid: `e${i}`, agentKey: 'k', agentName: 'Ana', ts: T + i * 1000, kind: 'say', title: 'x', detail: 'y'.repeat(500) }));
  const text = buildDigest({
    now: T + H,
    since: T,
    counts: { prompts: 2, tasksDone: 1, alerts: 1, costUSD: 1.5 },
    spend: { today: 3, cap: 10 },
    tasks: ['Time · T1 Teste (qa)'],
    openAlerts: ['Ana (urgente): precisa de você'],
    resolvedAlerts: [],
    groups: [{ name: 'Ana', project: 'app', events }],
  });
  assert.match(text, /Contagens: 2 pedidos; 1 tarefas concluídas; 1 avisos; US\$ 1,50 gastos/);
  assert.match(text, /## Tarefas concluídas/);
  assert.match(text, /## Agente Ana \(projeto app\)/);
  assert.doesNotMatch(text, /Avisos resolvidos/);
  const small = buildDigest({ now: T + H, since: T, counts: { prompts: 0, tasksDone: 0, alerts: 0, costUSD: 0 }, spend: { today: 0, cap: 10 }, tasks: [], openAlerts: [], resolvedAlerts: [], groups: [{ name: 'Ana', events }] }, 1200);
  assert.ok(small.length <= 1200);
  assert.match(small, /truncado/);
});

test('parseSummaryOutput: saída estruturada, texto livre e erros', () => {
  const ok = parseSummaryOutput(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { summary: 'Tudo certo.', nextSteps: ['Revisar PR', '', 'Deploy', 'Avisar', 'extra'] }, total_cost_usd: 0.02 }));
  assert.equal(ok.summary, 'Tudo certo.');
  assert.deepEqual(ok.nextSteps, ['Revisar PR', 'Deploy', 'Avisar']);
  assert.equal(ok.costUSD, 0.02);

  const fallback = parseSummaryOutput(JSON.stringify({ subtype: 'success', result: 'Texto livre sem JSON.' }));
  assert.equal(fallback.summary, 'Texto livre sem JSON.');
  assert.deepEqual(fallback.nextSteps, []);

  assert.throws(() => parseSummaryOutput(JSON.stringify({ subtype: 'error_max_budget_usd', is_error: true })), /limite/);
  assert.throws(() => parseSummaryOutput(JSON.stringify({ subtype: 'error_during_execution', is_error: true })), /erro/);
  assert.throws(() => parseSummaryOutput('não é json'), /JSON/);
  assert.throws(() => parseSummaryOutput(JSON.stringify({ subtype: 'success', structured_output: { summary: '  ' } })), /vazio/);
});

test('startOfDay: meia-noite local, nunca depois do instante', () => {
  const d = new Date(T);
  const s = new Date(startOfDay(T));
  assert.equal(s.getHours(), 0);
  assert.equal(s.getMinutes(), 0);
  assert.equal(s.getDate(), d.getDate());
  assert.ok(startOfDay(T) <= T);
});

// ---------------- classe, com store falso e banco de teste ----------------

class FakeStore extends EventEmitter {
  agents: Agent[] = [];
  alerts: Alert[] = [];
  recorded: AgentEvent[] = [];
  recordEvent(e: AgentEvent): void {
    this.recorded.push(e);
  }
  async resolveClaude(): Promise<string> {
    return '/bin/false';
  }
}

const dbOk = !!process.env.FABRICA_HOME;
const skip = dbOk ? false : 'defina FABRICA_HOME para não gravar no ~/.fabrica';

test('Residente: aviso ignorado some da lista e vai para o histórico marcado', { skip }, () => {
  const store = new FakeStore();
  const r = new Residente(store as unknown as Store, { list: () => [] } as unknown as Teams);
  r.start();
  const id = `teste:${randomUUID().slice(0, 8)}:needs_you`;
  const alert: Alert = { id, agentKey: 'k-teste', agentName: 'Teste', severity: 'high', kind: 'needs_you', message: 'precisa de você', since: Date.now() };

  store.alerts = [alert];
  store.emit('alerts', store.alerts);
  assert.ok(r.state().openAlerts.some((a) => a.id === id));

  r.dismiss(id);
  assert.ok(r.state().ignoredAlerts.some((a) => a.id === id));
  assert.ok(!r.state().openAlerts.some((a) => a.id === id));

  store.alerts = [];
  store.emit('alerts', []);
  const st = r.state();
  assert.ok(!st.ignoredAlerts.some((a) => a.id === id));
  const hit = st.resolvedAlerts.find((a) => a.id === id);
  assert.ok(hit, 'deveria estar no histórico');
  assert.equal(hit!.ignored, true);
});

test('Residente: gasto de hoje soma a variação das sessões e avisa no teto', { skip }, () => {
  const store = new FakeStore();
  const r = new Residente(store as unknown as Store, { list: () => [] } as unknown as Teams);
  r.start();
  const now = Date.now();
  const sid = randomUUID();
  const agent = (cost: number) => [{ key: `k-${sid.slice(0, 6)}`, name: 'Gasto', sessionId: sid, startedAt: now, costUSD: cost } as unknown as Agent];

  const before = r.state().spend.today;
  r.setCap(2);
  store.agents = agent(1);
  store.emit('agents', store.agents);
  store.agents = agent(3);
  store.emit('agents', store.agents);
  const after = r.state().spend.today;
  assert.ok(Math.abs(after - before - 3) < 1e-9, `delta ${after - before}`);
  assert.ok(store.recorded.some((e) => e.agentKey === 'residente' && e.kind === 'alert'), 'deveria registrar aviso de teto');
});

test('Residente: marca a última visita e limita a janela', { skip }, () => {
  const store = new FakeStore();
  const r = new Residente(store as unknown as Store, { list: () => [] } as unknown as Teams);
  const now = Date.now();
  const lastSeen = r.markSeen('close', now - 30 * 60_000);
  assert.equal(lastSeen, now - 30 * 60_000);
  assert.equal(r.state(now).lastSeen, now - 30 * 60_000);
  assert.equal(r.state(now).since, now - 30 * 60_000);
  r.markSeen('open', now);
  assert.equal(r.state(now).lastSeen, now - 30 * 60_000, 'abrir o painel não move a janela');
});
