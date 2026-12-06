// Máquina de estados: combina hooks, registro de sessões e transcript num único estado.
import type { AgentState } from '../shared/types.ts';
import { THRESHOLDS } from './config.ts';
import { BLOCKING_TOOLS, describeTool, type PendingTool } from './transcripts.ts';

export interface HookState {
  state: 'working' | 'needs_you' | 'waiting' | 'ended';
  at: number;
  event: string;
  detail?: string;
}

export interface HookPayload {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  message?: string;
  notification_type?: string;
  prompt?: string;
  reason?: string;
  source?: string;
  [k: string]: unknown;
}

/** Traduz um evento de hook do Claude Code para um estado (ou null se não muda nada). */
export function hookToState(p: HookPayload, now = Date.now()): HookState | null {
  const ev = p.hook_event_name ?? '';
  switch (ev) {
    case 'SessionStart':
      return { state: 'waiting', at: now, event: ev, detail: p.source ? `sessão iniciada (${p.source})` : 'sessão iniciada' };
    case 'UserPromptSubmit':
      return { state: 'working', at: now, event: ev, detail: 'Pensando…' };
    case 'PreToolUse': {
      const name = p.tool_name ?? '';
      const d = describeTool(name, p.tool_input ?? {});
      if (BLOCKING_TOOLS.has(name)) return { state: 'needs_you', at: now, event: ev, detail: d.detail ? `${d.title}: ${d.detail}` : d.title };
      return { state: 'working', at: now, event: ev, detail: d.title };
    }
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return { state: 'working', at: now, event: ev, detail: 'Pensando…' };
    case 'PermissionRequest': {
      const d = describeTool(p.tool_name ?? '', p.tool_input ?? {});
      return { state: 'needs_you', at: now, event: ev, detail: `Pede permissão: ${d.title}` };
    }
    case 'Notification': {
      const type = p.notification_type ?? '';
      const msg = p.message ?? '';
      if (type === 'permission_prompt' || type === 'elicitation_dialog' || /permission|permiss/i.test(msg)) {
        return { state: 'needs_you', at: now, event: ev, detail: msg || 'Pede permissão' };
      }
      if (type === 'idle_prompt' || /waiting for your input/i.test(msg)) {
        return { state: 'waiting', at: now, event: ev, detail: 'Esperando seu próximo prompt' };
      }
      return null;
    }
    case 'Stop':
      return { state: 'waiting', at: now, event: ev, detail: 'Terminou, sua vez' };
    case 'SessionEnd':
      return { state: 'ended', at: now, event: ev, detail: p.reason ? `encerrada (${p.reason})` : 'encerrada' };
    default:
      return null;
  }
}

/** Lê a tela (texto puro) de um agente da Fábrica procurando diálogos que bloqueiam. */
export function screenHint(screen: string): string | undefined {
  const tail = screen.split('\n').slice(-40).join('\n');
  if (/trust this folder|Do you trust the files|project you created or one you trust/i.test(tail)) return 'Confirme que confia nesta pasta (diálogo inicial do Claude Code)';
  if (/Adding a new directory|Is this a directory you created or one you trust/i.test(tail)) return 'Confirme o acesso a uma pasta nova (diálogo do Claude Code)';
  if (/Enter to confirm · Esc to cancel/.test(tail) && /❯\s*(No|Yes|1\.)/.test(tail)) return 'Há um diálogo do Claude Code esperando sua escolha';
  if (/Do you want to (proceed|make this edit|create|run)|Would you like to proceed/i.test(tail) && /❯\s*1\./.test(tail)) {
    const q = tail.match(/(Do you want to[^\n?]*\?|Would you like to proceed[^\n?]*\?)/i);
    return `Pede permissão: ${q ? q[1].trim() : 'confirmar ação'}`;
  }
  if (/Select login method|Please run \/login|Invalid API key/i.test(tail)) return 'Precisa de login no Claude Code';
  return undefined;
}

export interface StateInput {
  /** Diálogo bloqueante detectado na tela (agentes da Fábrica). */
  screenNeeds?: string;
  now: number;
  alive: boolean;
  registryStatus?: string;
  registryStatusAt?: number;
  hook?: HookState;
  pending: PendingTool[];
  lastActivityAt?: number;
  /** Para agentes da Fábrica: o painel tmux morreu. */
  paneDead?: boolean;
  /** Agente da Fábrica que ainda não apareceu no registro. */
  booting?: boolean;
}

export interface StateOutput {
  state: AgentState;
  detail?: string;
  /** Momento sugerido para o início do estado (quando conhecido). */
  since?: number;
}

export function computeState(i: StateInput): StateOutput {
  if (i.paneDead) return { state: 'ended', detail: 'processo terminou' };
  if (i.screenNeeds) return { state: 'needs_you', detail: i.screenNeeds };
  if (i.booting) return { state: 'working', detail: 'Iniciando sessão…' };
  if (!i.alive) return { state: 'ended', detail: i.hook?.state === 'ended' ? i.hook.detail : 'sessão fechada' };

  const regAt = i.registryStatusAt ?? 0;
  const hook = i.hook;

  // 1) Pedido explícito de atenção vindo de hook, mais novo que a última mudança do registro
  //    (ou o registro ainda diz "busy", que é o que acontece durante um prompt de permissão).
  if (hook?.state === 'needs_you' && (hook.at >= regAt - 1500 || i.registryStatus === 'busy')) {
    return { state: 'needs_you', detail: hook.detail, since: hook.at };
  }

  // 2) Ferramenta bloqueante pendente no transcript (AskUserQuestion / ExitPlanMode).
  const blocking = [...i.pending].reverse().find((p) => BLOCKING_TOOLS.has(p.name));
  if (blocking) return { state: 'needs_you', detail: blocking.desc, since: blocking.ts };

  const activity = i.pending.length ? i.pending[i.pending.length - 1].desc : undefined;

  // 3) Registro do Claude Code (fonte principal de busy/idle).
  if (i.registryStatus === 'busy') {
    return { state: 'working', detail: activity ?? (hook?.state === 'working' ? hook.detail : undefined) ?? 'Pensando…', since: regAt || undefined };
  }
  if (i.registryStatus === 'idle' || i.registryStatus === 'shell') {
    // Hook mais novo dizendo que voltou a trabalhar (registro atrasado).
    if (hook?.state === 'working' && hook.at > regAt + 1500) return { state: 'working', detail: activity ?? hook.detail, since: hook.at };
    const since = Math.max(regAt, hook?.state === 'waiting' ? hook.at : 0) || undefined;
    const idleFor = since ? i.now - since : 0;
    const detail = i.registryStatus === 'shell' ? 'Esperando, com tarefa em segundo plano' : hook?.state === 'waiting' ? hook.detail : 'Esperando seu próximo prompt';
    if (idleFor > THRESHOLDS.idleAfterMin * 60_000) return { state: 'idle', detail: 'Parado', since };
    return { state: 'waiting', detail, since };
  }

  // 4) Sem status no registro: usa hook ou recência do transcript.
  if (hook) {
    if (hook.state === 'ended') return { state: 'ended', detail: hook.detail, since: hook.at };
    return { state: hook.state, detail: activity ?? hook.detail, since: hook.at };
  }
  if (i.lastActivityAt && i.now - i.lastActivityAt < 20_000) return { state: 'working', detail: activity ?? 'Pensando…' };
  return { state: 'waiting', detail: 'Esperando' };
}
