// Tipos de agendados, compartilhados entre servidor e front-end. Sem dependências de Node.

/** Dia da semana como em Date.getDay(): 0 = domingo. */
export type Weekday = number;

export type Trigger =
  | { type: 'daily'; at: string; weekdays?: Weekday[] }
  | { type: 'interval'; minutes: number }
  | { type: 'files'; glob: string; debounceSec: number }
  | { type: 'agent-stopped'; agentKey?: string; cwdMatch?: boolean }
  | { type: 'manual' };

export type TriggerType = Trigger['type'];

export interface ScheduleLimits {
  maxBudgetUSD: number;
  timeoutMin: number;
}

export interface ScheduleScope {
  /** Regras no formato do Claude Code: `Read`, `Grep`, `Bash(npm test*)`… Tudo fora disso vira "precisa de você". */
  allowedTools: string[];
  /** Pastas extras (além da pasta de trabalho) que a rodada pode ler. */
  addDirs: string[];
  permissionMode?: 'default' | 'plan';
}

/** O que o formulário envia. */
export interface ScheduleInput {
  name: string;
  emoji: string;
  recipeId?: string;
  mission: string;
  cwd: string;
  enabled: boolean;
  model?: string;
  triggers: Trigger[];
  limits: ScheduleLimits;
  scope: ScheduleScope;
}

export interface Schedule extends ScheduleInput {
  id: string;
  createdAt: number;
  lastRunAt?: number;
}

export type RunStatus = 'running' | 'ok' | 'error' | 'timeout' | 'needs_you';

export interface Run {
  id: string;
  scheduleId: string;
  /** Texto legível do gatilho, ex.: "Todo dia às 18:00". */
  trigger: string;
  triggerType: TriggerType;
  startedAt: number;
  durationMs?: number;
  status: RunStatus;
  costUSD?: number;
  /** Primeiros ~600 caracteres do resultado. */
  summary?: string;
  /** Regras que faltaram, em texto pronto para o usuário (ex.: "libere Bash(npm test*) no escopo"). */
  needs?: string[];
  triggerAgentKey?: string;
}

export interface ScheduleView extends Schedule {
  lastRun?: Run;
  running: boolean;
  queued: boolean;
  nextRunAt?: number;
}

export interface Recipe {
  id: string;
  name: string;
  emoji: string;
  summary: string;
  mission: string;
  triggers: Trigger[];
  scope: ScheduleScope;
  limits: ScheduleLimits;
  model?: string;
  needsAddDirs?: boolean;
}

export interface QuadroEntry {
  run: Run;
  schedule: { id: string; name: string; emoji: string };
}

export const WEEKDAY_SHORT = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

/** Rótulo curto de um gatilho, usado nos chips da lista e no histórico. */
export function describeTrigger(t: Trigger, agentName?: string): string {
  switch (t.type) {
    case 'daily': {
      const days = t.weekdays?.length ? `${t.weekdays.map((d) => WEEKDAY_SHORT[d]).join(', ')} às ${t.at}` : `Todo dia às ${t.at}`;
      return days;
    }
    case 'interval':
      return t.minutes >= 60 && t.minutes % 60 === 0 ? `A cada ${t.minutes / 60} h` : `A cada ${t.minutes} min`;
    case 'files':
      return `Arquivos em ${t.glob} (espera ${t.debounceSec} s)`;
    case 'agent-stopped':
      if (t.agentKey) return `Quando ${agentName ?? 'um agente'} parar`;
      return t.cwdMatch === false ? 'Quando qualquer agente parar' : 'Quando um agente desta pasta parar';
    case 'manual':
      return 'Rodar agora';
  }
}
