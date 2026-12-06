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
  }
  for (const t of teams) {
    if (t.phase === 'done' || t.phase === 'stopped') continue;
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
