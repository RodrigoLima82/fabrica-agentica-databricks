import { useSyncExternalStore } from 'react';
import type { Agent, AgentEvent, Alert, ServerMessage, Team } from '../../shared/types.ts';

let token = '';
let apps = false;
let build: string | null = null;

export async function boot(): Promise<void> {
  const r = await fetch('/api/bootstrap');
  if (!r.ok) throw new Error(`Não consegui falar com o servidor (${r.status})`);
  const j = (await r.json()) as { token: string; onApps?: boolean; build?: string | null };
  token = j.token;
  apps = Boolean(j.onApps);
  build = j.build ?? null;
}

/**
 * O servidor voltou com outro build do painel (deploy novo com a aba aberta)? Recarrega para usar
 * o novo; senão a aba seguiria com o JavaScript antigo até alguém recarregar.
 */
async function reloadIfNewBuild(): Promise<void> {
  try {
    const r = await fetch('/api/bootstrap', { cache: 'no-store' });
    if (!r.ok) return;
    const j = (await r.json()) as { build?: string | null };
    if (build && j.build && j.build !== build) location.reload();
  } catch {
    /* servidor ainda subindo (ou login expirado): confere de novo na próxima reconexão */
  }
}
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void reloadIfNewBuild();
  });
}

/** Rodando no Databricks Apps (sem seletor de pastas do macOS; pastas = a sua no app + Volumes do UC). */
export function onApps(): boolean {
  return apps;
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const r = await fetch(path, {
    method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
    headers: { 'X-Fabrica-Token': token, ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((data as { error?: string }).error ?? `erro ${r.status}`);
  return data as T;
}

export function wsUrl(path: string): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}${path}${path.includes('?') ? '&' : '?'}t=${encodeURIComponent(token)}`;
}

// ---------------- estado ao vivo ----------------

export interface LiveState {
  connected: boolean;
  agents: Agent[];
  alerts: Alert[];
  teams: Team[];
  events: AgentEvent[];
}

type Listener = () => void;

class Live {
  state: LiveState = { connected: false, agents: [], alerts: [], teams: [], events: [] };
  private listeners = new Set<Listener>();
  private eventListeners = new Set<(e: AgentEvent) => void>();
  private ws: WebSocket | null = null;
  private retry = 500;
  private everConnected = false;

  subscribe = (l: Listener) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  onEvent(fn: (e: AgentEvent) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  private set(patch: Partial<LiveState>) {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  connect() {
    // Só pede as notificações pelo app nativo se o macOS deu permissão a ele (senão o serviço usa o cmux).
    const native = nativeBridge() && (window as unknown as { __fabricaNativeNotify?: boolean }).__fabricaNativeNotify === true;
    const ws = new WebSocket(wsUrl(native ? '/ws/events?native=1' : '/ws/events'));
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 500;
      this.set({ connected: true });
      // Reconectou: o servidor pode ter voltado com um painel novo (deploy, reinício do app).
      if (this.everConnected) void reloadIfNewBuild();
      this.everConnected = true;
    };
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data) as ServerMessage;
      switch (msg.type) {
        case 'snapshot':
          this.set({ agents: msg.agents, alerts: msg.alerts, teams: msg.teams });
          break;
        case 'agents':
          this.set({ agents: msg.agents });
          break;
        case 'alerts':
          this.set({ alerts: msg.alerts });
          break;
        case 'teams':
          this.set({ teams: msg.teams });
          break;
        case 'notify':
          nativeBridge()?.postMessage({ notify: { title: msg.title, body: msg.body, agentKey: msg.agentKey } });
          break;
        case 'event':
          this.set({ events: [...this.state.events.slice(-499), msg.event] });
          for (const fn of this.eventListeners) fn(msg.event);
          break;
      }
    };
    ws.onclose = () => {
      this.set({ connected: false });
      setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 2, 8000);
    };
  }
}

/** Ponte para o app nativo do Mac (WKWebView), quando o painel roda dentro dele. */
export function nativeBridge(): { postMessage: (m: unknown) => void } | undefined {
  return (window as unknown as { webkit?: { messageHandlers?: { fabrica?: { postMessage: (m: unknown) => void } } } }).webkit?.messageHandlers?.fabrica;
}

export const live = new Live();

export function useLive(): LiveState {
  return useSyncExternalStore(live.subscribe, () => live.state);
}
