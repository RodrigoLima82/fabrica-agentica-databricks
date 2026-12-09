import { execFile } from 'node:child_process';
import { THRESHOLDS } from './config.ts';
import type { Agent, Alert, Team } from '../shared/types.ts';

const min = (ms: number) => Math.round(ms / 60_000);

/** Calcula os alertas ativos. Eles somem sozinhos quando a condição deixa de valer. */
export function computeAlerts(agents: Agent[], teams: Team[], now = Date.now()): Alert[] {
  const alerts: Alert[] = [];
  for (const a of agents) {
    const base = { agentKey: a.key, agentName: a.name };
    if (a.state === 'needs_you') {
      alerts.push({ ...base, id: `${a.key}:needs_you`, severity: 'high', kind: 'needs_you', message: a.stateDetail || 'Precisa de você', since: a.stateSince });
    }
    if (a.state === 'working' && a.lastActivityAt) {
      const quiet = now - a.lastActivityAt;
      const runningCmd = /^Rodando/.test(a.activity ?? '');
      const limit = (runningCmd ? 3 : 1) * THRESHOLDS.stuckAfterMin * 60_000;
      if (quiet > limit) {
        alerts.push({ ...base, id: `${a.key}:stuck`, severity: 'medium', kind: 'stuck', message: `Sem atividade há ${min(quiet)} min. Travou?`, since: a.lastActivityAt + limit });
      }
    }
    if (a.managed && a.role !== 'mestre' && a.state === 'waiting' && now - a.stateSince > THRESHOLDS.managedWaitingAlertMin * 60_000) {
      alerts.push({ ...base, id: `${a.key}:waiting`, severity: 'low', kind: 'waiting', message: `Esperando você há ${min(now - a.stateSince)} min`, since: a.stateSince });
    }
    if (a.managed && a.state === 'ended' && a.tmux?.dead && a.tmux.exitStatus && a.tmux.exitStatus !== 0) {
      alerts.push({ ...base, id: `${a.key}:ended`, severity: 'medium', kind: 'ended', message: `Sessão terminou com erro (código ${a.tmux.exitStatus})`, since: a.stateSince });
    }
    if ((a.costUSD ?? 0) > THRESHOLDS.costAlertUSD) {
      alerts.push({ ...base, id: `${a.key}:cost`, severity: 'low', kind: 'cost', message: `Custo da sessão em US$ ${a.costUSD!.toFixed(2)}`, since: now });
    }
    if (a.lastDenied) {
      alerts.push({ ...base, id: `${a.key}:denied`, severity: 'high', kind: 'needs_you', message: `O modo auto negou uma ação (${a.lastDenied.what}) — precisa da sua aprovação`, since: a.lastDenied.ts });
    }
    // Alerta de baixa eficiência / possível loop em agente avulso (sem tarefa de time associada)
    if (
      !a.teamId &&
      a.state === 'working' &&
      (a.costUSD ?? 0) >= THRESHOLDS.efficiencyCostUSD &&
      (a.toolCalls ?? 0) >= THRESHOLDS.efficiencyToolCalls &&
      (a.progress ?? 0) === 0 &&
      now - a.stateSince >= THRESHOLDS.efficiencyMinMin * 60_000
    ) {
      alerts.push({
        ...base,
        id: `${a.key}:efficiency`,
        severity: 'medium',
        kind: 'efficiency',
        message: `Possível loop/baixa eficiência: US$ ${a.costUSD!.toFixed(2)} e ${a.toolCalls} ferramentas sem avanço há ${min(now - a.stateSince)} min`,
        since: a.stateSince + THRESHOLDS.efficiencyMinMin * 60_000,
      });
    }
  }
  const byKey = new Map(agents.map((a) => [a.key, a]));
  for (const t of teams) {
    if (t.phase === 'done' || t.phase === 'stopped') continue;
    if (t.phase === 'paused' && t.budgetPaused) {
      alerts.push({
        id: `team:${t.id}:budget`,
        agentKey: `team:${t.id}`,
        agentName: t.nick ?? t.name,
        severity: 'high',
        kind: 'budget',
        message: `Time pausado por orçamento: US$ ${t.budgetPaused.spentUSD.toFixed(2)} de US$ ${t.budgetPaused.limitUSD.toFixed(2)}`,
        since: t.budgetPaused.at,
      });
    }
    // Alerta de baixa eficiência por tarefa em andamento (gasto + ferramentas sem concluir)
    for (const task of t.tasks) {
      if (task.status !== 'doing' || !task.assignedAt) continue;
      const ak = t.agentKeys[task.role];
      const ag = ak ? byKey.get(ak) : undefined;
      if (!ag || ag.state !== 'working') continue;
      const deltaCost = Math.max(0, (ag.costUSD ?? 0) - (task.costStartUSD ?? 0));
      const deltaTools = Math.max(0, (ag.toolCalls ?? 0) - (task.toolCallsStart ?? 0));
      const elapsed = now - task.assignedAt;
      if (deltaCost >= THRESHOLDS.efficiencyCostUSD && deltaTools >= THRESHOLDS.efficiencyToolCalls && elapsed >= THRESHOLDS.efficiencyMinMin * 60_000) {
        alerts.push({
          id: `team:${t.id}:eff:${task.id}`,
          agentKey: ag.key,
          agentName: `${t.nick ?? t.name} · ${ag.name}`,
          severity: 'medium',
          kind: 'efficiency',
          message: `Tarefa ${task.id} gastou US$ ${deltaCost.toFixed(2)} com ${deltaTools} ferramentas em ${min(elapsed)} min sem concluir`,
          since: task.assignedAt + THRESHOLDS.efficiencyMinMin * 60_000,
        });
      }
    }
    for (const q of t.questions) {
      if (q.answer) continue;
      alerts.push({
        id: `team:${t.id}:q:${q.id}`,
        agentKey: q.agentKey,
        agentName: `${t.name} · ${t.roles.find((r) => r.id === q.role)?.title ?? q.role}`,
        severity: 'high',
        kind: 'question',
        message: q.question,
        since: q.askedAt,
      });
    }
  }
  const order = { high: 0, medium: 1, low: 2 };
  return alerts.sort((x, y) => order[x.severity] - order[y.severity] || y.since - x.since);
}

function asAppleScriptString(s: string): string {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ') + '"';
}

/** Notificação nativa do macOS (Central de Notificações). */
export function notifyMac(title: string, message: string, subtitle?: string): void {
  if (process.env.FABRICA_NO_NOTIFY) return;
  const script =
    `display notification ${asAppleScriptString(message.slice(0, 240))} with title ${asAppleScriptString(title)}` +
    (subtitle ? ` subtitle ${asAppleScriptString(subtitle)}` : '') +
    ` sound name "Glass"`;
  execFile('osascript', ['-e', script], () => {});
}
