import type { AgentState, AgentSource, EventKind, TokenTotals } from '../../shared/types.ts';

// Paleta de status (fixa, validada) — sempre acompanhada de ícone + rótulo.
export const STATE_META: Record<AgentState, { label: string; icon: string; color: string; order: number }> = {
  needs_you: { label: 'Precisa de você', icon: '!', color: '#dc3c3d', order: 0 },
  working: { label: 'Trabalhando', icon: '▶', color: '#0aac23', order: 1 },
  waiting: { label: 'Esperando você', icon: '…', color: '#fbb315', order: 2 },
  idle: { label: 'Parado', icon: 'z', color: '#8b93a5', order: 3 },
  ended: { label: 'Encerrado', icon: '■', color: '#5b6273', order: 4 },
};

export const SOURCE_LABEL: Record<AgentSource, string> = {
  fabrica: '🏭 Fábrica',
  cmux: 'cmux',
  tmux: 'tmux',
  vscode: 'VS Code',
  terminal: 'terminal',
  unknown: '—',
};

export const KIND_ICON: Record<EventKind, string> = {
  prompt: '🧑',
  say: '💬',
  tool: '🔧',
  tool_error: '⚠️',
  denied: '🚫',
  state: '●',
  alert: '🚨',
  spawn: '🏭',
  team: '🧩',
  msg: '✉️',
  ask: '❓',
  status: '📈',
};

export function ago(ts?: number, now = Date.now()): string {
  if (!ts) return '';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`;
  return `${Math.floor(h / 24)}d`;
}

export function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function usd(v?: number): string {
  return v ? `US$ ${v.toFixed(2)}` : '';
}

/** Formata tokens de forma compacta: 950 → "950", 42_000 → "42 k", 3_200_000 → "3,2 M", 8e9 → "8,0 G". */
export function tok(v?: number): string {
  if (!v) return '0';
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(1).replace('.', ',')} G`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace('.', ',')} M`;
  if (v >= 10_000) return `${Math.round(v / 1000)} k`;
  if (v >= 1_000) return `${(v / 1000).toFixed(1).replace('.', ',')} k`;
  return `${Math.round(v)}`;
}

/** Tokens de entrada no total: entrada pura + cache (lido e gravado). */
export function tokIn(t?: TokenTotals): number {
  return t ? t.input + t.cacheRead + t.cacheCreate : 0;
}

/** Tokens de saída no total (inclui thinking). */
export function tokOut(t?: TokenTotals): number {
  return t?.output ?? 0;
}

export function shortModel(m?: string): string {
  if (!m) return '';
  const x = m.replace(/^.*?claude-/, '').replace(/^system\.ai\./, '');
  return x.length > 18 ? x.slice(0, 18) + '…' : x;
}

export function hashHue(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 360;
}

export const PERMISSION_MODES = [
  { id: 'default', label: 'Padrão da sua configuração' },
  { id: 'acceptEdits', label: 'Aceitar edições automaticamente' },
  { id: 'plan', label: 'Modo plano (só planeja)' },
  { id: 'auto', label: 'Auto (classificador decide)' },
  { id: 'bypassPermissions', label: 'Sem perguntas (cuidado!)' },
];

export const MODELS = [
  { id: '', label: 'Padrão do Claude Code' },
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku' },
  { id: 'fable', label: 'Fable' },
];
