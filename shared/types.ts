// Tipos compartilhados entre servidor e front-end.

export type AgentState = 'working' | 'waiting' | 'needs_you' | 'idle' | 'ended';

export type AgentSource = 'fabrica' | 'cmux' | 'tmux' | 'vscode' | 'terminal' | 'unknown';

/** Um subagente (ferramenta Agent/Task) visto no transcript da sessão. */
export interface SubagentInfo {
  /** toolUseId do lançamento. */
  id: string;
  /** Id do agente em segundo plano (fork/async), quando informado no tool_result. */
  agentId?: string;
  /** Descrição curta da tarefa (input.description). */
  desc: string;
  /** subagent_type: fork, general-purpose, Explore… */
  kind?: string;
  startedAt: number;
  doneAt?: number;
  ok?: boolean;
}

/** Totais cumulativos de tokens de uma sessão (soma de todos os modelos usados). */
export interface TokenTotals {
  /** Entrada "pura" (sem cache). */
  input: number;
  /** Saída + thinking. */
  output: number;
  /** Entrada lida de cache. */
  cacheRead: number;
  /** Entrada gravada em cache. */
  cacheCreate: number;
}

export interface Agent {
  /** Chave estável: `pid:<pid>` para sessões externas, `<id>` para agentes da Fábrica. */
  key: string;
  managed: boolean;
  source: AgentSource;
  /** Nome exibido (o apelido, se houver). */
  name: string;
  /** Nome original da sessão, quando há apelido. */
  origName?: string;
  nick?: string;
  cwd: string;
  /** No Databricks Apps: Volume do UC espelhado na pasta de trabalho (`cwd` é o espelho local). */
  volume?: string;
  project: string;
  pid?: number;
  sessionId?: string;
  transcriptPath?: string;
  startedAt?: number;

  state: AgentState;
  stateSince: number;
  stateDetail?: string;

  title?: string;
  lastPrompt?: string;
  lastSay?: string;
  activity?: string;
  lastActivityAt?: number;
  costUSD?: number;
  linesAdded?: number;
  linesRemoved?: number;
  tokens?: TokenTotals;
  model?: string;
  permissionMode?: string;

  cmux?: { workspaceId?: string; surfaceId?: string };
  tmux?: { session: string; alive: boolean; dead: boolean; exitStatus?: number };

  role?: string;
  roleTitle?: string;
  emoji?: string;
  teamId?: string;
  /** Progresso auto-reportado via `fabrica status` (0-100). */
  progress?: number;
  progressNote?: string;
  /** Subagentes (Agent/Task) desta sessão, vistos no transcript. */
  subagents?: SubagentInfo[];
  /** Última ação negada pelo classificador do modo auto (limpa quando você responde o agente). */
  lastDenied?: { ts: number; what: string };
}

export type EventKind =
  | 'prompt'
  | 'say'
  | 'tool'
  | 'tool_error'
  | 'denied'
  | 'state'
  | 'alert'
  | 'spawn'
  | 'team'
  | 'msg'
  | 'ask'
  | 'status';

export interface AgentEvent {
  uid: string;
  agentKey: string;
  agentName?: string;
  ts: number;
  kind: EventKind;
  title: string;
  detail?: string;
  sidechain?: boolean;
}

export type AlertSeverity = 'high' | 'medium' | 'low';

export interface Alert {
  id: string;
  agentKey: string;
  agentName: string;
  severity: AlertSeverity;
  kind: 'needs_you' | 'stuck' | 'waiting' | 'ended' | 'cost' | 'question';
  message: string;
  since: number;
}

export interface RolePreset {
  id: string;
  title: string;
  emoji: string;
  mission: string;
}

export interface TeamRole {
  id: string;
  title: string;
  emoji: string;
  mission: string;
}

export type TaskStatus = 'todo' | 'doing' | 'done' | 'blocked';

export interface TeamTask {
  id: string;
  title: string;
  description?: string;
  role: string;
  dependsOn: string[];
  status: TaskStatus;
  assignedAt?: number;
  doneAt?: number;
  report?: string;
}

export interface TeamQuestion {
  id: string;
  role: string;
  agentKey: string;
  question: string;
  askedAt: number;
  answer?: string;
  answeredAt?: number;
}

export type TeamPhase = 'working' | 'challenge' | 'synthesis' | 'done' | 'stopped';

export interface TeamPlan {
  name: string;
  goal: string;
  roles: TeamRole[];
  tasks: Omit<TeamTask, 'status'>[];
  outOfScope: string[];
  acceptance: string[];
}

export interface Team {
  id: string;
  name: string;
  /** Apelido de exibição (renomeado pelo usuário; `name` continua o original). */
  nick?: string;
  goal: string;
  cwd: string;
  runDir: string;
  createdAt: number;
  phase: TeamPhase;
  roles: TeamRole[];
  tasks: TeamTask[];
  outOfScope: string[];
  acceptance: string[];
  questions: TeamQuestion[];
  agentKeys: Record<string, string>; // roleId -> agentKey
  options: { challenge: boolean; worktrees: boolean; permissionMode: string; model?: string };
  synthesisPath?: string;
  /** ids dos papéis que concluíram a rodada de desafio (persistido para sobreviver a restart do serviço). */
  challengeDone?: string[];
  /** Quando os prompts de desafio foram enviados; ausente = ainda não enviados (ex.: após restart). */
  challengeSentAt?: number;
}

export type ServerMessage =
  | { type: 'snapshot'; agents: Agent[]; alerts: Alert[]; teams: Team[] }
  | { type: 'agents'; agents: Agent[] }
  | { type: 'alerts'; alerts: Alert[] }
  | { type: 'teams'; teams: Team[] }
  | { type: 'event'; event: AgentEvent }
  | { type: 'notify'; title: string; body: string; agentKey?: string };
