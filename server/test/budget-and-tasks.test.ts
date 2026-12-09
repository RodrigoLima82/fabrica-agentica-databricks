// Testes de orçamento com pausa automática (Residente + Times + Agendados),
// custo/ferramentas/duração por tarefa, alertas de baixa eficiência e contagem de spans no transcript.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent, Team, TeamTask } from '../../shared/types.ts';

const TMP = mkdtempSync(join(tmpdir(), 'fabrica-budget-'));
const HOME_F = join(TMP, 'fabrica');
mkdirSync(HOME_F, { recursive: true });
process.env.FABRICA_HOME = HOME_F;

const db = await import('../db.ts');
db.getDb(join(HOME_F, 'fabrica.db'));

const { Residente } = await import('../residente.ts');
const { computeTaskMetrics, effectiveTeamLimit, teamSpendUSD, Teams } = await import('../teams.ts');
const { computeAlerts } = await import('../alerts.ts');
const { Scheduler, ScheduleError } = await import('../scheduler.ts');
const { applyLine, totalWithCarry } = await import('../transcripts.ts');

after(() => {
  rmSync(TMP, { recursive: true, force: true });
});

class FakeStore extends EventEmitter {
  agents: Agent[] = [];
  alerts: unknown[] = [];
  recorded: { uid: string; kind: string; title: string }[] = [];
  managed = new Map();
  recordEvent(e: { uid: string; kind: string; title: string }): void {
    this.recorded.push(e);
  }
  getAgent(k: string): Agent | undefined {
    return this.agents.find((a) => a.key === k);
  }
  setProgress(): void {}
  nudge(): void {}
}

describe('Residente: pausa automática por orçamento e crédito extra', () => {
  test('com capAction=pause dispara onBudgetPause ao atingir 100%, e resumeBudget libera +US$ e desbloqueia', () => {
    const store = new FakeStore();
    const fakeTeams = {
      list: () => [
        {
          id: 'tm-1',
          name: 'squad-a',
          tasks: [
            { id: 'T1', title: 'API', role: 'backend', dependsOn: [], status: 'done', doneAt: Date.now(), costUSD: 1.5 },
            { id: 'T2', title: 'Testes', role: 'qa', dependsOn: [], status: 'done', doneAt: Date.now(), costUSD: 0.5 },
          ],
        },
      ],
    };
    const res = new Residente(store as never, fakeTeams as never);
    const pauses: { spent: number; cap: number; source: string }[] = [];
    res.onBudgetPause = (info) => {
      pauses.push({ spent: info.spent, cap: info.cap, source: info.source });
    };
    res.start();

    res.setCap(2);
    res.setCapAction('pause');
    assert.equal(res.isBudgetPaused(), false);

    const now = Date.now();
    const mk = (cost: number) => [{ key: 'ag-1', name: 'Backend', sessionId: 'sess-budget-1', startedAt: now, costUSD: cost } as unknown as Agent];

    // Abaixo do teto: não pausa
    store.emit('agents', mk(1.5));
    assert.equal(res.isBudgetPaused(), false);
    assert.equal(pauses.length, 0);

    // Atinge 100%: dispara pausa automática exatamente uma vez
    store.emit('agents', mk(2.1));
    assert.equal(res.isBudgetPaused(), true);
    assert.equal(pauses.length, 1);
    assert.equal(pauses[0].source, 'daily');

    // Nova atualização acima do mesmo teto não dispara pausa duplicada
    store.emit('agents', mk(2.2));
    assert.equal(pauses.length, 1);

    // Estado expõe eficiência hoje (US$ 2,00 / 2 tarefas = US$ 1,00/tarefa)
    const stPaused = res.state();
    assert.equal(stPaused.spend.paused, true);
    assert.equal(stPaused.spend.action, 'pause');
    assert.equal(stPaused.efficiency.tasksDoneToday, 2);
    assert.equal(stPaused.efficiency.avgCostPerTaskUSD, 1);

    // Libera +US$ 5: desbloqueia sem perder o gasto acumulado
    const spend = res.resumeBudget(5);
    assert.equal(spend.paused, false);
    assert.equal(spend.cap, 7);
    assert.equal(spend.bonusToday, 5);
    assert.equal(res.isBudgetPaused(), false);

    // Pausa externa (orçamento de squad) também bloqueia e dispara callback
    res.setExternalPause(true, 'Squad Dados atingiu US$ 50/dia');
    assert.equal(res.isBudgetPaused(), true);
    assert.equal(res.state().spend.pauseSource, 'squad');
    assert.equal(pauses.length, 2);
    assert.equal(pauses[1].source, 'squad');

    res.setExternalPause(false);
    assert.equal(res.isBudgetPaused(), false);
  });
});

describe('Times: teto por time e métricas por tarefa', () => {
  test('computeTaskMetrics mede delta de custo, ferramentas e duração (nunca negativo)', () => {
    const t0 = 1_700_000_000_000;
    const task: TeamTask = { id: 'T1', title: 'Criar API', role: 'backend', dependsOn: [], status: 'doing', assignedAt: t0, costStartUSD: 1.25, toolCallsStart: 10 };
    const agent = { key: 'a1', costUSD: 2.05, toolCalls: 24 } as Agent;
    const m = computeTaskMetrics(task, agent, t0 + 95_000);
    assert.equal(m.costUSD, 0.8);
    assert.equal(m.toolCalls, 14);
    assert.equal(m.durationMs, 95_000);

    // Mesmo se a sessão resetar para um valor menor, delta não fica negativo
    const mReset = computeTaskMetrics(task, { key: 'a1', costUSD: 0.1, toolCalls: 2 } as Agent, t0 + 1000);
    assert.equal(mReset.costUSD, 0);
    assert.equal(mReset.toolCalls, 0);
  });

  test('teamSpendUSD, effectiveTeamLimit, setTeamBudget e resumeTeamBudget', () => {
    const team: Team = {
      id: 'tm-budget',
      name: 'etl',
      goal: 'pipeline',
      cwd: TMP,
      runDir: TMP,
      createdAt: Date.now(),
      phase: 'paused',
      pausedFromPhase: 'challenge',
      budgetPaused: { at: Date.now(), spentUSD: 5.2, limitUSD: 5, reason: 'Orçamento atingido' },
      roles: [{ id: 'dev', title: 'Dev', emoji: '💻', mission: 'codar' }],
      tasks: [],
      outOfScope: [],
      acceptance: [],
      questions: [],
      agentKeys: { dev: 'ag-dev', qa: 'ag-qa' },
      options: { challenge: true, worktrees: false, permissionMode: 'default', maxBudgetUSD: 5 },
    };
    const agents = [
      { key: 'ag-dev', costUSD: 3.1 } as Agent,
      { key: 'ag-qa', costUSD: 2.1 } as Agent,
      { key: 'ag-outro', costUSD: 9.9 } as Agent,
    ];
    assert.equal(teamSpendUSD(team, agents), 5.2);
    assert.equal(effectiveTeamLimit(team), 5);

    db.kvPut('teams', team.id, team);
    const store = new FakeStore();
    const teams = new Teams(store as never);
    const resumed = teams.resumeTeamBudget(team.id, { addUSD: 10 });
    assert.equal(resumed.phase, 'challenge');
    assert.equal(resumed.budgetPaused, undefined);
    assert.equal(effectiveTeamLimit(resumed), 15);

    const cleared = teams.setTeamBudget(team.id, null);
    assert.equal(effectiveTeamLimit(cleared), undefined);
  });
});

describe('Alertas: pausa por orçamento e baixa eficiência / possível loop', () => {
  test('gera alerta high para time pausado e medium para tarefa/agente queimando sem entrega', () => {
    const now = Date.now();
    const agents: Agent[] = [
      {
        key: 'ag-team',
        managed: true,
        source: 'fabrica',
        name: 'Backend',
        cwd: TMP,
        project: 'proj',
        state: 'working',
        stateSince: now - 15 * 60_000,
        costUSD: 4.5,
        toolCalls: 42,
        teamId: 'tm-eff',
      },
      {
        key: 'ag-solo',
        managed: true,
        source: 'fabrica',
        name: 'LoopSolo',
        cwd: TMP,
        project: 'proj',
        state: 'working',
        stateSince: now - 12 * 60_000,
        costUSD: 2.5,
        toolCalls: 30,
        progress: 0,
      },
      {
        key: 'ag-ok',
        managed: true,
        source: 'fabrica',
        name: 'Saudavel',
        cwd: TMP,
        project: 'proj',
        state: 'working',
        stateSince: now - 12 * 60_000,
        costUSD: 2.5,
        toolCalls: 30,
        progress: 60, // tem progresso -> não dispara alerta de loop
      },
    ];
    const teams: Team[] = [
      {
        id: 'tm-eff',
        name: 'dados',
        goal: 'etl',
        cwd: TMP,
        runDir: TMP,
        createdAt: now - 20 * 60_000,
        phase: 'working',
        roles: [{ id: 'backend', title: 'Backend', emoji: '⚙️', mission: 'api' }],
        tasks: [
          {
            id: 'T1',
            title: 'Migração',
            role: 'backend',
            dependsOn: [],
            status: 'doing',
            assignedAt: now - 15 * 60_000,
            costStartUSD: 1.0,
            toolCallsStart: 5,
          },
        ],
        outOfScope: [],
        acceptance: [],
        questions: [],
        agentKeys: { backend: 'ag-team' },
        options: { challenge: false, worktrees: false, permissionMode: 'default' },
      },
      {
        id: 'tm-paused',
        name: 'financeiro',
        goal: 'relatório',
        cwd: TMP,
        runDir: TMP,
        createdAt: now - 30 * 60_000,
        phase: 'paused',
        budgetPaused: { at: now - 60_000, spentUSD: 10.2, limitUSD: 10, reason: 'Teto atingido' },
        roles: [],
        tasks: [],
        outOfScope: [],
        acceptance: [],
        questions: [],
        agentKeys: {},
        options: { challenge: false, worktrees: false, permissionMode: 'default', maxBudgetUSD: 10 },
      },
    ];

    const alerts = computeAlerts(agents, teams, now);
    assert.ok(alerts.some((a) => a.id === 'team:tm-paused:budget' && a.kind === 'budget' && a.severity === 'high'));
    assert.ok(alerts.some((a) => a.id === 'team:tm-eff:eff:T1' && a.kind === 'efficiency' && a.severity === 'medium'));
    assert.ok(alerts.some((a) => a.id === 'ag-solo:efficiency' && a.kind === 'efficiency'));
    assert.ok(!alerts.some((a) => a.id === 'ag-ok:efficiency'));
  });
});

describe('Scheduler: bloqueia rodadas quando pausado por orçamento', () => {
  test('gatilho manual devolve 429 e gatilho automático é ignorado enquanto pausado', () => {
    const store = new FakeStore();
    const sched = new Scheduler(store as never);
    const created = sched.create({
      name: 'Teste Budget',
      cwd: TMP,
      mission: 'Checar testes',
      enabled: false,
      triggers: [{ type: 'interval', minutes: 60 }],
    });
    sched.isPaused = () => 'Teto diário atingido';
    assert.throws(
      () => sched.enqueue(created.id, 'manual', 'manual'),
      (err: unknown) => err instanceof ScheduleError && err.status === 429 && /orçamento/i.test(err.message),
    );
    assert.equal(sched.enqueue(created.id, 'intervalo', 'interval'), 'coalesced');
  });
});

describe('Transcripts: conta toolCalls e captura spans LLM + ferramentas', () => {
  test('applyLine registra spans de modelo e ferramenta, fecha no tool_result e herda toolCalls no carry', () => {
    const summary: Parameters<typeof applyLine>[1] = { pending: [], subagents: [], carry: { toolCalls: 5, costUSD: 0.5 } };
    const t1 = '2026-12-09T10:00:00.000Z';
    const t2 = '2026-12-09T10:00:02.000Z';

    applyLine(
      {
        type: 'assistant',
        uuid: 'u1',
        timestamp: t1,
        message: {
          model: 'claude-sonnet-5-5',
          usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 },
          content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/tmp/a.ts' } }],
        },
      },
      summary,
      'ag-1',
    );

    applyLine(
      {
        type: 'user',
        uuid: 'u2',
        timestamp: t2,
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok', is_error: false }],
        },
      },
      summary,
      'ag-1',
    );

    assert.equal(summary.toolCalls, 1);
    assert.equal(totalWithCarry(summary).toolCalls, 6);
    assert.equal(summary.spans?.length, 2);
    assert.equal(summary.spans?.[0].kind, 'llm');
    assert.equal(summary.spans?.[0].model, 'claude-sonnet-5-5');
    assert.equal(summary.spans?.[0].tokens?.output, 40);
    assert.equal(summary.spans?.[1].kind, 'tool');
    assert.equal(summary.spans?.[1].name, 'Read');
    assert.equal(summary.spans?.[1].ok, true);
    assert.equal(summary.spans?.[1].endedAt, Date.parse(t2));
  });
});
