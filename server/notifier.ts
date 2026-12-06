// "Tocaram o sino": notificação no Mac quando um agente precisa de você ou termina e espera a sua vez.
// Preferência: o app nativo (notificação com o ícone da Fábrica, clique abre o agente);
// sem o app aberto, cai para a notificação do sistema via osascript.
import { kvAll, kvPut } from './db.ts';
import { notifyMac } from './alerts.ts';
import { cmuxNotify } from './cmux.ts';
import type { Store } from './store.ts';
import type { Alert, AgentState } from '../shared/types.ts';

export interface NotifySettings {
  needsYou: boolean;
  waiting: boolean;
  questions: boolean;
  /** Sessões do cmux: o próprio cmux já notifica; por padrão a Fábrica não duplica. */
  cmuxToo: boolean;
}

const DEFAULTS: NotifySettings = { needsYou: true, waiting: true, questions: true, cmuxToo: false };

export interface Transition {
  key: string;
  name: string;
  from: AgentState;
  to: AgentState;
  detail?: string;
  lastSay?: string;
  role?: string;
  source?: string;
}

function clip(s: string | undefined, n: number): string {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

export class Notifier {
  settings: NotifySettings;
  /** Envia para os apps nativos conectados; devolve quantos receberam. */
  toNative: (msg: { title: string; body: string; agentKey?: string }) => number = () => 0;
  private last = new Map<string, number>();
  private seenQuestions = new Set<string>();

  constructor(store: Store) {
    const saved = kvAll<NotifySettings & { id: string }>('settings').find((x) => x.id === 'notify');
    this.settings = { ...DEFAULTS, ...(saved ?? {}) };
    store.on('transition', (t: Transition) => this.onTransition(t));
    store.on('alerts', (alerts: Alert[]) => this.onAlerts(alerts));
  }

  update(patch: Partial<NotifySettings>): NotifySettings {
    for (const k of Object.keys(DEFAULTS) as (keyof NotifySettings)[]) {
      if (typeof patch[k] === 'boolean') this.settings[k] = patch[k]!;
    }
    kvPut('settings', 'notify', { id: 'notify', ...this.settings });
    return this.settings;
  }

  private onTransition(t: Transition): void {
    if (t.source === 'cmux' && !this.settings.cmuxToo) return;
    if (t.to === 'needs_you' && this.settings.needsYou) {
      this.send(`🔔 ${t.name} precisa de você`, clip(t.detail, 180) || 'Toque para ver', t.key, 'needs');
    } else if (t.to === 'waiting' && t.from === 'working' && this.settings.waiting) {
      const who = t.role === 'mestre' ? '👷 O Mestre respondeu' : `🔔 ${t.name} terminou, sua vez`;
      this.send(who, clip(t.lastSay, 180) || 'Esperando seu próximo prompt', t.key, 'wait');
    }
  }

  private onAlerts(alerts: Alert[]): void {
    const open = new Set<string>();
    for (const a of alerts) {
      if (a.kind !== 'question') continue;
      open.add(a.id);
      if (this.seenQuestions.has(a.id)) continue;
      this.seenQuestions.add(a.id);
      if (this.settings.questions) this.send(`❓ ${a.agentName} pergunta`, clip(a.message, 180), a.agentKey, 'q');
    }
    for (const id of this.seenQuestions) if (!open.has(id)) this.seenQuestions.delete(id);
  }

  private send(title: string, body: string, agentKey: string, kind: string): void {
    if (process.env.FABRICA_NO_NOTIFY) return;
    // Anti-rajada: no máximo 1 notificação do mesmo tipo por agente a cada 45 s.
    const k = `${agentKey}:${kind}`;
    const now = Date.now();
    if ((this.last.get(k) ?? 0) > now - 45_000) return;
    this.last.set(k, now);
    // 1) app nativo com permissão de notificação  2) cmux (banner nativo já autorizado)  3) osascript
    if (this.toNative({ title, body, agentKey }) > 0) return;
    void cmuxNotify(title, body).then((ok) => {
      if (!ok) notifyMac('Fábrica Agêntica', body, title);
    });
  }
}
