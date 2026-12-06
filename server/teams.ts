// Times de agentes (estilo /team): planejar → aprovar → subir um agente por papel → orquestrar backlog
// → rodada de desafio → síntese.
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, statSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { kvAll, kvPut, kvDelete } from './db.ts';
import { HOME } from './config.ts';
import { cleanEnv, sendPrompt, killSession } from './tmux.ts';
import { checkPermissionMode } from './roles.ts';
import { roleSystemPrompt, ROLE_PRESETS } from './roles.ts';
import type { Store } from './store.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Team, TeamPlan, TeamRole, TeamTask, Agent } from '../shared/types.ts';

const execFileP = promisify(execFile);

type RouteFn = (method: string, path: string, h: (req: IncomingMessage, res: ServerResponse, params: string[], url: URL) => Promise<void> | void, auth?: boolean) => void;
interface Helpers {
  json: (res: ServerResponse, status: number, body: unknown) => void;
  readBody: <T>(req: IncomingMessage, limit?: number) => Promise<T>;
  HttpError: new (status: number, message: string) => Error;
}

const PLAN_SCHEMA = {
  type: 'object',
  required: ['name', 'goal', 'roles', 'tasks', 'outOfScope', 'acceptance'],
  properties: {
    name: { type: 'string', description: 'nome curto do time, kebab-case' },
    goal: { type: 'string' },
    roles: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'title', 'emoji', 'mission'],
        properties: { id: { type: 'string' }, title: { type: 'string' }, emoji: { type: 'string' }, mission: { type: 'string' } },
      },
    },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'title', 'role', 'dependsOn'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          role: { type: 'string' },
          dependsOn: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    outOfScope: { type: 'array', items: { type: 'string' } },
    acceptance: { type: 'array', items: { type: 'string' } },
  },
};

function plannerPrompt(goal: string, cwd: string, maxRoles: number, hint?: string): string {
  const presets = ROLE_PRESETS.map((r) => `- ${r.id}: ${r.title} ${r.emoji}`).join('\n');
  return [
    'Você é o planejador de um time de agentes Claude Code que vão trabalhar EM PARALELO, cada um na sua própria sessão.',
    `Pasta de trabalho: ${cwd}`,
    `Objetivo do usuário: ${goal}`,
    hint ? `Observações do usuário: ${hint}` : '',
    '',
    'Se ajudar, explore rapidamente a pasta (somente leitura, poucas chamadas) para entender o contexto.',
    `Monte um time PEQUENO: de 2 a ${maxRoles} papéis, só os que realmente agregam. Papéis comuns (pode criar outros):`,
    presets,
    '',
    'Regras do plano:',
    '- Cada tarefa deve ser concluível por um único agente em ~10-30 min e ter um resultado verificável.',
    '- Crie mais tarefas do que papéis (um pequeno backlog), com dependências (dependsOn) só quando necessárias.',
    '- ids de tarefa: T1, T2, ...; `role` deve ser o id de um dos papéis; ids de papel em kebab-case.',
    '- `mission` de cada papel: 1-3 frases específicas para ESTE objetivo.',
    '- `outOfScope`: o que o time NÃO deve fazer. `acceptance`: como saber que terminou bem.',
    '- Escreva tudo em português.',
  ]
    .filter(Boolean)
    .join('\n');
}

function slug(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'time';
}

export function readyTasks(team: Team, role?: string): TeamTask[] {
  const done = new Set(team.tasks.filter((t) => t.status === 'done').map((t) => t.id));
  return team.tasks.filter((t) => t.status === 'todo' && (!role || t.role === role) && t.dependsOn.every((d) => done.has(d) || !team.tasks.some((x) => x.id === d)));
}

export function normalizePlan(raw: Partial<TeamPlan>, goal: string): TeamPlan {
  const roles: TeamRole[] = (raw.roles ?? []).map((r, i) => ({
    id: slug(r.id || r.title || `papel-${i + 1}`),
    title: r.title || r.id || `Papel ${i + 1}`,
    emoji: r.emoji || ROLE_PRESETS.find((p) => p.id === r.id)?.emoji || '🤖',
    mission: r.mission || '',
  }));
  const roleIds = new Set(roles.map((r) => r.id));
  const tasks = (raw.tasks ?? []).map((t, i) => ({
    id: t.id || `T${i + 1}`,
    title: t.title || `Tarefa ${i + 1}`,
    description: t.description,
    role: roleIds.has(slug(t.role ?? '')) ? slug(t.role!) : roles[i % Math.max(roles.length, 1)]?.id ?? '',
    dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
  }));
  return {
    name: slug(raw.name || goal.slice(0, 30)),
    goal: raw.goal || goal,
    roles,
    tasks,
    outOfScope: raw.outOfScope ?? [],
    acceptance: raw.acceptance ?? [],
  };
}

function teammateRules(team: Team, role: TeamRole, workdir: string): string {
  const mates = team.roles.filter((r) => r.id !== role.id).map((r) => `- ${r.emoji} ${r.title} (\`${r.id}\`): ${r.mission}`).join('\n');
  return [
    roleSystemPrompt(role.title, role.mission),
    '',
    `## Você faz parte do time "${team.name}"`,
    `Objetivo do time: ${team.goal}`,
    '',
    'Colegas (cada um numa sessão própria, em paralelo):',
    mates || '- (nenhum)',
    '',
    team.outOfScope.length ? `Fora do escopo:\n${team.outOfScope.map((x) => `- ${x}`).join('\n')}\n` : '',
    team.acceptance.length ? `Critérios de aceite do time:\n${team.acceptance.map((x) => `- ${x}`).join('\n')}\n` : '',
    '## Protocolo da Fábrica (obrigatório)',
    'Use o comando de terminal `fabrica` (já está no PATH e liberado) para se comunicar:',
    '- `fabrica status working <0-100> "<nota curta>"`: ao começar e a cada avanço relevante.',
    '- `fabrica ask "<pergunta>"`: quando precisar de uma decisão do humano. A resposta chega como mensagem; enquanto isso, adiante o que puder.',
    '- `fabrica msg <id-do-papel> "<mensagem>"`: para falar com um colega (ex.: combinar contrato de API).',
    `- \`fabrica done <ID_DA_TAREFA> --report <arquivo.md>\`: ao concluir. Escreva antes o relatório em \`${join(team.runDir, 'reports')}/${role.id}-<ID>.md\` com: o que fez, arquivos alterados, como verificar (comandos e resultados), riscos e pendências.`,
    '- `fabrica tasks`: mostra o backlog do time.',
    '',
    'Regras:',
    '- Trabalhe só nas tarefas atribuídas a você; a Fábrica envia a próxima automaticamente quando você rodar `fabrica done`.',
    '- Mensagens que começam com "[Fábrica]" vêm do orquestrador (tarefas, mensagens de colegas, respostas do humano).',
    '- Baseie conclusões em evidência (saída de comandos, arquivo:linha). Não invente resultados.',
    `- Diretório de trabalho: ${workdir}. Não altere arquivos fora dele, exceto os relatórios do run.`,
  ]
    .filter((l) => l !== '')
    .join('\n');
}

function taskPrompt(team: Team, task: TeamTask, role: TeamRole): string {
  return [
    `[Fábrica] Nova tarefa para você (${role.title}): ${task.id} · ${task.title}`,
    task.description ? `\n${task.description}` : '',
    `\nQuando terminar: escreva o relatório em ${join(team.runDir, 'reports', `${role.id}-${task.id}.md`)} e rode \`fabrica done ${task.id} --report ${join(team.runDir, 'reports', `${role.id}-${task.id}.md`)}\`.`,
    'Comece rodando `fabrica status working 5 "iniciando"`.',
  ].join('\n');
}

export class Teams extends EventEmitter {
  private teams = new Map<string, Team>();
  private store: Store;
  private timer: NodeJS.Timeout | null = null;
  private lastJson = '';

  constructor(store: Store) {
    super();
    this.store = store;
    for (const t of kvAll<Team>('teams')) this.teams.set(t.id, t);
  }

  list(): Team[] {
    return [...this.teams.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  start(): void {
    const loop = async () => {
      try {
        await this.orchestrate();
      } catch (err) {
        console.error('[fabrica] erro na orquestração:', err);
      }
      this.timer = setTimeout(loop, 2000);
    };
    void loop();
  }

  private save(t: Team): void {
    kvPut('teams', t.id, t);
    try {
      writeFileSync(join(t.runDir, 'tasks.json'), JSON.stringify({ name: t.name, goal: t.goal, phase: t.phase, tasks: t.tasks, questions: t.questions }, null, 2));
    } catch {
      /* pasta removida */
    }
    this.emitIfChanged();
  }

  private emitIfChanged(): void {
    const list = this.list();
    const json = JSON.stringify(list);
    if (json !== this.lastJson) {
      this.lastJson = json;
      this.emit('teams', list);
    }
  }

  // ---------------- planejamento ----------------

  async plan(goal: string, cwd: string, maxRoles = 4, hint?: string): Promise<TeamPlan & { costUSD?: number }> {
    const claude = await this.store.resolveClaude();
    const args = [
      '-p',
      '--output-format', 'json',
      '--json-schema', JSON.stringify(PLAN_SCHEMA),
      '--model', process.env.FABRICA_PLANNER_MODEL ?? 'sonnet',
      '--tools', 'Read,Glob,Grep',
      '--no-session-persistence',
      '--max-budget-usd', '1.5',
      plannerPrompt(goal, cwd, maxRoles, hint),
    ];
    let stdout: string;
    try {
      ({ stdout } = await execFileP(claude, args, { cwd, env: cleanEnv(), timeout: 240_000, maxBuffer: 16 * 1024 * 1024 }));
    } catch (err) {
      // A mensagem do execFile traz o comando inteiro (schema e prompt do planejador): mostra só o motivo.
      const e = err as { killed?: boolean; stdout?: string; stderr?: string; message?: string };
      let motivo = e.killed ? 'passou de 4 min' : (e.stderr || '').trim().split('\n').slice(-3).join(' ');
      try {
        const r = JSON.parse(e.stdout ?? '') as { result?: string; is_error?: boolean };
        if (r.is_error && r.result) motivo = r.result;
      } catch {}
      throw new Error(`o planejador não conseguiu montar o time${motivo ? `: ${motivo.slice(0, 300)}` : ''}`);
    }
    const out = JSON.parse(stdout);
    let raw: Partial<TeamPlan> | undefined = out.structured_output;
    if (!raw && typeof out.result === 'string') {
      const m = out.result.match(/\{[\s\S]*\}/);
      if (m) raw = JSON.parse(m[0]);
    }
    if (!raw) throw new Error('o planejador não devolveu um plano válido');
    return { ...normalizePlan(raw, goal), costUSD: out.total_cost_usd };
  }

  // ---------------- subir o time ----------------

  async create(plan: TeamPlan, cwd: string, options: Team['options']): Promise<Team> {
    const p = normalizePlan(plan, plan.goal);
    if (!p.roles.length) throw Object.assign(new Error('o time precisa de ao menos um papel'), { status: 400 });
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
    const id = `${stamp}-${p.name}`;
    const runDir = join(cwd, '.fabrica', 'runs', id);
    for (const d of ['prompts', 'reports', 'status']) mkdirSync(join(runDir, d), { recursive: true });
    await this.ignoreFabricaDir(cwd);

    const team: Team = {
      id,
      name: p.name,
      goal: p.goal,
      cwd,
      runDir,
      createdAt: Date.now(),
      phase: 'working',
      roles: p.roles,
      tasks: p.tasks.map((t) => ({ ...t, status: 'todo' as const })),
      outOfScope: p.outOfScope,
      acceptance: p.acceptance,
      questions: [],
      agentKeys: {},
      options,
    };
    this.teams.set(id, team);

    const isGit = options.worktrees && (await this.isGitRepo(cwd));
    for (const role of team.roles) {
      let workdir = cwd;
      if (isGit) workdir = await this.addWorktree(cwd, team, role);
      const sys = teammateRules(team, role, workdir);
      writeFileSync(join(runDir, 'prompts', `${role.id}.md`), sys);
      const first = readyTasks(team, role.id)[0];
      const prompt = first
        ? taskPrompt(team, first, role)
        : '[Fábrica] Suas tarefas dependem do trabalho dos colegas. Enquanto isso, estude (somente leitura) o contexto relevante para o seu papel e rode `fabrica status waiting 0 "aguardando dependências"`. A Fábrica te avisa quando houver tarefa.';
      const agent = await this.store.createAgent({
        name: `${team.name}-${role.id}`,
        cwd: workdir,
        prompt,
        systemPrompt: sys,
        model: options.model,
        permissionMode: options.permissionMode,
        role: role.id,
        roleTitle: role.title,
        emoji: role.emoji,
        teamId: team.id,
        env: { FABRICA_TEAM_ID: team.id, FABRICA_ROLE: role.id, FABRICA_RUN_DIR: runDir },
        extraArgs: ['--allowedTools', 'Bash(fabrica *)', '--add-dir', runDir],
      });
      team.agentKeys[role.id] = agent.id;
      // Só marca como "doing" depois que a sessão subiu de fato (senão a tarefa fica presa se o spawn falhar).
      if (first) {
        first.status = 'doing';
        first.assignedAt = Date.now();
      }
    }
    this.save(team);
    this.store.recordEvent({ uid: `team:${id}:start`, agentKey: `team:${id}`, agentName: team.name, ts: Date.now(), kind: 'team', title: `Time ${team.name} começou com ${team.roles.length} papéis`, detail: team.goal });
    return team;
  }

  private async isGitRepo(cwd: string): Promise<boolean> {
    try {
      await execFileP('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree']);
      return true;
    } catch {
      return false;
    }
  }

  private async ignoreFabricaDir(cwd: string): Promise<void> {
    try {
      const { stdout } = await execFileP('git', ['-C', cwd, 'rev-parse', '--git-common-dir']);
      const exclude = join(resolve(cwd, stdout.trim()), 'info', 'exclude');
      const cur = existsSync(exclude) ? readFileSync(exclude, 'utf8') : '';
      if (!cur.split('\n').includes('.fabrica/')) appendFileSync(exclude, `${cur.endsWith('\n') || !cur ? '' : '\n'}.fabrica/\n`);
    } catch {
      /* não é repositório git */
    }
  }

  private async addWorktree(cwd: string, team: Team, role: TeamRole): Promise<string> {
    const path = join(cwd, '.fabrica', 'worktrees', `${team.name}-${role.id}`);
    const branch = `fabrica/${team.name}/${role.id}`;
    try {
      await execFileP('git', ['-C', cwd, 'worktree', 'add', '-b', branch, path]);
      return path;
    } catch (err) {
      console.error('[fabrica] worktree falhou, usando a pasta principal:', (err as Error).message);
      return cwd;
    }
  }

  // ---------------- comandos do CLI dos agentes ----------------

  teamOf(agentKey: string): { team: Team; role: TeamRole } | null {
    for (const t of this.teams.values()) {
      const roleId = Object.entries(t.agentKeys).find(([, k]) => k === agentKey)?.[0];
      if (roleId) return { team: t, role: t.roles.find((r) => r.id === roleId)! };
    }
    return null;
  }

  async cli(agentKey: string, cmd: string, args: string[]): Promise<string> {
    const agent = this.store.managed.get(agentKey);
    if (!agent) return 'erro: este terminal não é um agente da Fábrica (FABRICA_AGENT_ID desconhecido)';
    const ctx = this.teamOf(agentKey);
    const ev = (kind: 'status' | 'ask' | 'msg' | 'team', title: string, detail?: string) =>
      this.store.recordEvent({ uid: `cli:${agentKey}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`, agentKey, agentName: agent.name, ts: Date.now(), kind, title, detail });

    switch (cmd) {
      case 'whoami':
        return ctx ? `${agent.name} · papel ${ctx.role.title} (${ctx.role.id}) · time ${ctx.team.name}` : agent.name;
      case 'status': {
        const [state = 'working', pctRaw, ...rest] = args;
        const pct = Number.isFinite(Number(pctRaw)) ? Math.max(0, Math.min(100, Number(pctRaw))) : undefined;
        const note = (Number.isFinite(Number(pctRaw)) ? rest : [pctRaw, ...rest]).filter(Boolean).join(' ');
        this.store.setProgress(agentKey, pct, note || state);
        if (ctx) writeFileSync(join(ctx.team.runDir, 'status', `${ctx.role.id}.json`), JSON.stringify({ state, pct, note, at: new Date().toISOString() }, null, 2));
        ev('status', `${pct ?? '–'}% · ${note || state}`);
        return 'ok: status registrado';
      }
      case 'ask': {
        const q = args.join(' ').trim();
        if (!q) return 'uso: fabrica ask "<pergunta>"';
        if (!ctx) return 'erro: `ask` só funciona para agentes de um time; pergunte direto no terminal.';
        ctx.team.questions.push({ id: `Q${ctx.team.questions.length + 1}`, role: ctx.role.id, agentKey, question: q, askedAt: Date.now() });
        this.save(ctx.team);
        ev('ask', `Pergunta: ${q}`);
        this.store.nudge();
        return 'ok: pergunta enviada ao humano. Continue com o que puder; a resposta chegará como mensagem [Fábrica].';
      }
      case 'msg': {
        const [to, ...rest] = args;
        const text = rest.join(' ').trim();
        if (!ctx || !to || !text) return 'uso: fabrica msg <id-do-papel> "<mensagem>"';
        const targetKey = ctx.team.agentKeys[to];
        const target = targetKey && this.store.managed.get(targetKey);
        if (!target) return `erro: papel "${to}" não existe. Papéis: ${Object.keys(ctx.team.agentKeys).join(', ')}`;
        await sendPrompt(target.tmuxSession, `[Fábrica] Mensagem de ${ctx.role.title} (${ctx.role.id}): ${text}\n(Responda com \`fabrica msg ${ctx.role.id} "..."\` se necessário.)`);
        ev('msg', `→ ${to}: ${text}`);
        return `ok: mensagem entregue para ${to}`;
      }
      case 'tasks': {
        if (!ctx) return 'sem time';
        return ctx.team.tasks.map((t) => `${t.status === 'done' ? '✔' : t.status === 'doing' ? '▶' : '·'} ${t.id} [${t.role}] ${t.title}${t.dependsOn.length ? ` (depende de ${t.dependsOn.join(', ')})` : ''}`).join('\n');
      }
      case 'done': {
        if (!ctx) return 'sem time';
        const id = (args[0] ?? '').toUpperCase();
        const ri = args.indexOf('--report');
        const report = ri >= 0 ? args[ri + 1] : undefined;
        if (id === 'CHALLENGE') {
          // Persistido no próprio time (kv): um restart do serviço não pode perder quem já concluiu.
          const doneSet = new Set(ctx.team.challengeDone ?? []);
          doneSet.add(ctx.role.id);
          ctx.team.challengeDone = [...doneSet];
          this.save(ctx.team);
          ev('team', `${ctx.role.title} concluiu a rodada de desafio`);
          return 'ok: desafio registrado. Aguarde a síntese.';
        }
        if (id === 'SYNTHESIS') {
          ctx.team.phase = 'done';
          ctx.team.synthesisPath = report ?? join(ctx.team.runDir, 'synthesis.md');
          this.save(ctx.team);
          ev('team', `Time ${ctx.team.name} concluído 🎉`, ctx.team.synthesisPath);
          return 'ok: time concluído. Obrigado!';
        }
        const task = ctx.team.tasks.find((t) => t.id.toUpperCase() === id);
        if (!task) return `erro: tarefa "${args[0]}" não existe. Rode \`fabrica tasks\`.`;
        task.status = 'done';
        task.doneAt = Date.now();
        if (report) task.report = resolve(agent.cwd, report);
        this.store.setProgress(agentKey, 100, `${task.id} concluída`);
        this.save(ctx.team);
        ev('team', `${ctx.role.emoji} ${task.id} concluída: ${task.title}`, task.report);
        const next = readyTasks(ctx.team, ctx.role.id)[0];
        return next ? `ok: ${task.id} concluída. A próxima tarefa (${next.id}) chegará em instantes.` : `ok: ${task.id} concluída. Sem mais tarefas para você agora; aguarde.`;
      }
      default:
        return 'comandos: status | ask | msg | done | tasks | whoami (Mestre: agents | read | send | wait | spawn | teams)';
    }
  }

  answer(teamId: string, qid: string, answer: string): Promise<void> {
    const t = this.teams.get(teamId);
    const q = t?.questions.find((x) => x.id === qid);
    if (!t || !q) throw Object.assign(new Error('pergunta não encontrada'), { status: 404 });
    q.answer = answer;
    q.answeredAt = Date.now();
    this.save(t);
    const m = this.store.managed.get(q.agentKey);
    this.store.nudge();
    return m ? sendPrompt(m.tmuxSession, `[Fábrica] Resposta do humano para "${q.question}":\n${answer}`) : Promise.resolve();
  }

  async stopTeam(id: string): Promise<void> {
    const t = this.teams.get(id);
    if (!t) throw Object.assign(new Error('time não encontrado'), { status: 404 });
    for (const key of Object.values(t.agentKeys)) {
      const m = this.store.managed.get(key);
      if (m) await killSession(m.tmuxSession);
    }
    if (t.phase !== 'done') t.phase = 'stopped';
    this.save(t);
    this.store.nudge();
  }

  async forgetTeam(id: string): Promise<void> {
    const t = this.teams.get(id);
    if (!t) return;
    await this.stopTeam(id);
    for (const key of Object.values(t.agentKeys)) this.store.forgetAgent(key);
    this.teams.delete(id);
    kvDelete('teams', id);
    this.emitIfChanged();
  }

  /** Renomeia o time só para exibição (apelido). O nome original (sessões, pasta do run) não muda. */
  setNick(id: string, nick: string): void {
    const t = this.teams.get(id);
    if (!t) return;
    const v = nick.trim().slice(0, 40);
    t.nick = v || undefined;
    this.save(t);
    this.emitIfChanged();
  }

  // ---------------- orquestração ----------------

  private agentOf(team: Team, roleId: string): Agent | undefined {
    const key = team.agentKeys[roleId];
    return key ? this.store.getAgent(key) : undefined;
  }

  private canReceive(a: Agent | undefined): boolean {
    return !!a && (a.state === 'waiting' || a.state === 'idle') && !!a.tmux?.alive;
  }

  private async orchestrate(): Promise<void> {
    for (const team of this.teams.values()) {
      if (team.phase === 'done' || team.phase === 'stopped') continue;

      if (team.phase === 'working') {
        let changed = false;
        for (const role of team.roles) {
          const doing = team.tasks.find((t) => t.role === role.id && t.status === 'doing');
          if (doing) {
            // Se a sessão morreu com a tarefa em andamento, devolve a tarefa ao backlog
            // em vez de deixar o time inteiro travado para sempre.
            const holder = this.agentOf(team, role.id);
            if (holder && (!holder.tmux?.alive || holder.state === 'ended')) {
              doing.status = 'todo';
              delete doing.assignedAt;
              changed = true;
              this.store.recordEvent({ uid: `team:${team.id}:reset:${doing.id}:${Date.now()}`, agentKey: holder.key, agentName: holder.name, ts: Date.now(), kind: 'team', title: `⚠️ ${doing.id} voltou para "A fazer": a sessão de ${role.title} encerrou no meio da tarefa` });
            }
            continue;
          }
          const next = readyTasks(team, role.id)[0];
          const agent = this.agentOf(team, role.id);
          if (next && this.canReceive(agent)) {
            try {
              await sendPrompt(agent!.tmux!.session, taskPrompt(team, next, role));
            } catch (err) {
              console.error(`[fabrica] falha ao atribuir ${next.id} para ${role.id}:`, err);
              continue;
            }
            // Marca como "doing" só depois do envio confirmado.
            next.status = 'doing';
            next.assignedAt = Date.now();
            changed = true;
            this.store.recordEvent({ uid: `team:${team.id}:assign:${next.id}`, agentKey: agent!.key, agentName: agent!.name, ts: Date.now(), kind: 'team', title: `${role.emoji} recebeu ${next.id}: ${next.title}` });
          }
        }
        if (team.tasks.length && team.tasks.every((t) => t.status === 'done')) {
          changed = true;
          if (team.options.challenge && team.roles.length > 1) {
            team.phase = 'challenge';
            team.challengeDone = [];
            await this.startChallenge(team);
            team.challengeSentAt = Date.now();
          } else {
            team.phase = 'synthesis';
            await this.startSynthesis(team);
          }
        }
        if (changed) this.save(team);
      } else if (team.phase === 'challenge') {
        if (!team.challengeSentAt) {
          // O serviço reiniciou antes (ou no meio) do envio dos prompts de desafio: reenvia agora.
          await this.startChallenge(team);
          team.challengeSentAt = Date.now();
          this.save(team);
        }
        const done = new Set(team.challengeDone ?? []);
        const alive = team.roles.filter((r) => this.agentOf(team, r.id)?.tmux?.alive);
        if (alive.every((r) => done.has(r.id))) {
          team.phase = 'synthesis';
          this.save(team);
          await this.startSynthesis(team);
        }
      }
    }
    this.emitIfChanged();
  }

  private reportsList(team: Team, exceptRole?: string): string {
    return team.tasks
      .filter((t) => t.report && t.role !== exceptRole)
      .map((t) => `- ${t.id} (${t.role}): ${t.report}`)
      .join('\n');
  }

  private async startChallenge(team: Team): Promise<void> {
    for (const role of team.roles) {
      const a = this.agentOf(team, role.id);
      if (!a?.tmux?.alive) continue;
      const out = join(team.runDir, 'reports', `${role.id}-challenge.md`);
      await sendPrompt(
        a.tmux.session,
        [
          '[Fábrica] Todas as tarefas foram concluídas. Rodada de DESAFIO:',
          'Leia os relatórios dos colegas abaixo. Para cada achado/decisão relevante, diga se CONCORDA, CONTESTA ou REFINA, sempre com evidência (rode comandos, cite arquivo:linha).',
          this.reportsList(team, role.id) || '(sem relatórios dos colegas)',
          `Escreva em ${out} e depois rode \`fabrica done CHALLENGE --report ${out}\`.`,
        ].join('\n'),
      );
    }
    this.store.recordEvent({ uid: `team:${team.id}:challenge`, agentKey: `team:${team.id}`, agentName: team.name, ts: Date.now(), kind: 'team', title: `Time ${team.name}: rodada de desafio` });
  }

  private async startSynthesis(team: Team): Promise<void> {
    const leadRole = team.roles.find((r) => /lead|tech-lead|pm/.test(r.id)) ?? team.roles[0];
    const a = this.agentOf(team, leadRole.id) ?? team.roles.map((r) => this.agentOf(team, r.id)).find((x) => x?.tmux?.alive);
    const out = join(team.runDir, 'synthesis.md');
    if (!a?.tmux?.alive) {
      team.phase = 'done';
      this.save(team);
      return;
    }
    const challenges = team.roles.map((r) => join(team.runDir, 'reports', `${r.id}-challenge.md`)).filter((p) => existsSync(p));
    await sendPrompt(
      a.tmux.session,
      [
        '[Fábrica] Hora da SÍNTESE final do time. Leia os relatórios:',
        this.reportsList(team),
        challenges.length ? `E os desafios:\n${challenges.map((c) => `- ${c}`).join('\n')}` : '',
        `Escreva ${out} com as seções: Resumo, Consenso, Divergências, Descartado, Próximos passos, Como verificar.`,
        `Confira os critérios de aceite: ${team.acceptance.join('; ') || '(nenhum)'}.`,
        `Depois rode \`fabrica done SYNTHESIS --report ${out}\`.`,
      ]
        .filter(Boolean)
        .join('\n'),
    );
    this.store.recordEvent({ uid: `team:${team.id}:synthesis`, agentKey: `team:${team.id}`, agentName: team.name, ts: Date.now(), kind: 'team', title: `Time ${team.name}: síntese com ${leadRole.title}` });
  }

  // ---------------- rotas ----------------

  registerRoutes(route: RouteFn, h: Helpers): void {
    route('GET', '/api/teams', (_req, res) => h.json(res, 200, this.list()));

    route('POST', '/api/teams/plan', async (req, res) => {
      const b = await h.readBody<{ goal?: string; cwd?: string; maxRoles?: number; hint?: string }>(req);
      const goal = b.goal?.trim();
      const cwd = resolve((b.cwd ?? '').trim().replace(/^~/, HOME) || HOME);
      if (!goal) throw new h.HttpError(400, 'descreva o objetivo do time');
      if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new h.HttpError(400, `pasta não existe: ${cwd}`);
      let plan;
      try {
        plan = await this.plan(goal, cwd, Math.max(2, Math.min(6, Number(b.maxRoles) || 4)), b.hint);
      } catch (err) {
        throw new h.HttpError(502, (err as Error).message);
      }
      h.json(res, 200, { cwd, plan });
    });

    route('POST', '/api/teams', async (req, res) => {
      const b = await h.readBody<{ plan: TeamPlan; cwd: string; options?: Partial<Team['options']> }>(req);
      if (!b.plan || !b.cwd) throw new h.HttpError(400, 'plano e pasta são obrigatórios');
      const cwd = resolve(b.cwd.replace(/^~/, HOME));
      if (!existsSync(cwd)) throw new h.HttpError(400, `pasta não existe: ${cwd}`);
      const team = await this.create(b.plan, cwd, {
        challenge: b.options?.challenge ?? true,
        worktrees: b.options?.worktrees ?? false,
        permissionMode: checkPermissionMode(b.options?.permissionMode ?? 'default', h.HttpError),
        model: b.options?.model || undefined,
      });
      h.json(res, 201, team);
    });

    route('POST', '/api/teams/:id/answer', async (req, res, [id]) => {
      const b = await h.readBody<{ qid: string; answer: string }>(req);
      if (!b.answer?.trim()) throw new h.HttpError(400, 'resposta vazia');
      await this.answer(decodeURIComponent(id), b.qid, b.answer.trim());
      h.json(res, 200, { ok: true });
    });

    route('POST', '/api/teams/:id/stop', async (_req, res, [id]) => {
      await this.stopTeam(decodeURIComponent(id));
      h.json(res, 200, { ok: true });
    });

    route('POST', '/api/teams/:id/forget', async (_req, res, [id]) => {
      await this.forgetTeam(decodeURIComponent(id));
      h.json(res, 200, { ok: true });
    });

    route('POST', '/api/teams/:id/nick', async (req, res, [id]) => {
      const b = await h.readBody<{ nick?: string }>(req);
      this.setNick(decodeURIComponent(id), b.nick ?? '');
      h.json(res, 200, { ok: true });
    });

    route('GET', '/api/teams/:id/file', (_req, res, [id], url) => {
      const t = this.teams.get(decodeURIComponent(id));
      if (!t) throw new h.HttpError(404, 'time não encontrado');
      const p = resolve(url.searchParams.get('path') ?? '');
      const rel = relative(t.cwd, p);
      if (rel.startsWith('..') || !existsSync(p)) throw new h.HttpError(404, 'arquivo não encontrado');
      h.json(res, 200, { path: p, text: readFileSync(p, 'utf8').slice(0, 200_000) });
    });

  }
}
