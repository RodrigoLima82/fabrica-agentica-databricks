// Estado central: junta registro de sessões, transcripts, hooks e agentes da Fábrica.
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readRegistry, readCmuxSessions, detectSources, forgetPid, type RegistrySession } from './registry.ts';
import { TranscriptTail, findTranscript, totalWithCarry, mergeCarry, type TotalsCarry } from './transcripts.ts';
import { computeState, hookToState, screenHint, type HookPayload, type HookState } from './state.ts';
import { computeAlerts } from './alerts.ts';
import { insertEvent, kvAll, kvPut, kvDelete, pruneEvents } from './db.ts';
import { listPanes, spawnAgentSession, cleanEnv, capturePane, sendKeys, killSession, type PaneInfo } from './tmux.ts';
import { AGENTS_DIR, MESTRE_DIR } from './config.ts';
import type { Agent, AgentEvent, AgentState, Alert, Team } from '../shared/types.ts';

const execFileP = promisify(execFile);

export interface ManagedAgent {
  id: string;
  name: string;
  cwd: string;
  sessionId: string;
  linkedSessionIds: string[];
  tmuxSession: string;
  createdAt: number;
  model?: string;
  permissionMode?: string;
  role?: string;
  roleTitle?: string;
  emoji?: string;
  teamId?: string;
  prompt?: string;
  /** Volume do UC espelhado em `cwd` (Databricks Apps). */
  volume?: string;
  /** Ambiente e argumentos extras do lançamento, para retomar do mesmo jeito. */
  env?: Record<string, string>;
  extraArgs?: string[];
  /** Última vez que a sessão foi retomada (conta como "subindo" por 90 s, como na criação). */
  resumedAt?: number;
}

export interface CreateAgentInput {
  name: string;
  cwd: string;
  prompt?: string;
  systemPrompt?: string;
  model?: string;
  permissionMode?: string;
  role?: string;
  roleTitle?: string;
  emoji?: string;
  teamId?: string;
  env?: Record<string, string>;
  extraArgs?: string[];
  /** Volume do UC espelhado em `cwd` (Databricks Apps). */
  volume?: string;
  /** Retoma esta conversa do Claude Code (claude --resume) em vez de começar uma nova. */
  resumeSessionId?: string;
}

/** Erro com status HTTP (as rotas repassam o status). */
export class StoreError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface Tracked {
  state: AgentState;
  since: number;
}

function slug(s: string): string {
  return (
    s
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 24) || 'agente'
  );
}

/** Registro persistido dos totais de um agente, para herdar quando o sessionId rota ( /clear, /resume ). */
interface PersistedTotals {
  key: string;
  sessionId: string;
  cwd: string;
  transcriptPath?: string;
  carry: TotalsCarry;
}

export class Store extends EventEmitter {
  agents: Agent[] = [];
  alerts: Alert[] = [];
  managed = new Map<string, ManagedAgent>();
  teamsProvider: () => Team[] = () => [];

  private registry: RegistrySession[] = [];
  private hooks = new Map<string, HookState>();
  private hookCmux = new Map<string, { workspaceId?: string; surfaceId?: string }>();
  private hookAgent = new Map<string, string>();
  private hookTranscript = new Map<string, string>();
  private tails = new Map<string, TranscriptTail>();
  private tracked = new Map<string, Tracked>();
  private progress = new Map<string, { pct?: number; note?: string }>();
  private seenAlive = new Map<number, number>(); // pid -> último instante visto vivo
  private panes = new Map<string, PaneInfo>();
  private lastAgentsJson = '';
  private lastAlertsJson = '';
  private notified = new Set<string>();
  private ticking = false;
  private pendingTick = false;
  private timer: NodeJS.Timeout | null = null;
  private claudeBin: string | null = null;
  private nicks = new Map<string, string>();
  /** Identidade e totais herdados por agente (sobrevive a rotação de sessionId e a restart). */
  private totalsBy = new Map<string, PersistedTotals>();
  /** Última negação do modo auto por agente; limpa quando o usuário responde o agente (ou após 4h). */
  private denied = new Map<string, { ts: number; what: string }>();

  constructor() {
    super();
    for (const m of kvAll<ManagedAgent>('agents')) this.managed.set(m.id, m);
    for (const n of kvAll<{ key: string; nick: string }>('nicks')) this.nicks.set(n.key, n.nick);
    for (const t of kvAll<PersistedTotals>('agentTotals')) this.totalsBy.set(t.key, t);
  }

  start(intervalMs = 1000): void {
    pruneEvents(7 * 24 * 3600_000);
    const loop = async () => {
      await this.tick();
      this.timer = setTimeout(loop, intervalMs);
    };
    void loop();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
  }

  /** Pede um ciclo extra o quanto antes (ex.: chegou um hook). */
  nudge(): void {
    if (this.ticking) {
      this.pendingTick = true;
      return;
    }
    void this.tick();
  }

  // ---------------- hooks ----------------

  onHook(payload: HookPayload, headers: { agentId?: string; cmuxWorkspace?: string; cmuxSurface?: string }): void {
    const sid = payload.session_id;
    if (!sid) return;
    const st = hookToState(payload);
    if (st) this.hooks.set(sid, st);
    if (payload.transcript_path) this.hookTranscript.set(sid, payload.transcript_path);
    if (headers.cmuxWorkspace) this.hookCmux.set(sid, { workspaceId: headers.cmuxWorkspace, surfaceId: headers.cmuxSurface });
    if (headers.agentId && this.managed.has(headers.agentId)) {
      this.hookAgent.set(sid, headers.agentId);
      const m = this.managed.get(headers.agentId)!;
      if (!m.linkedSessionIds.includes(sid)) {
        m.linkedSessionIds.push(sid);
        m.sessionId = sid;
        kvPut('agents', m.id, m);
      }
    }
    this.nudge();
  }

  // ---------------- progresso auto-reportado ----------------

  setProgress(key: string, pct?: number, note?: string): void {
    this.progress.set(key, { pct, note });
    this.nudge();
  }

  /** Spans recentes (LLM + ferramentas) capturados do transcript de um agente na janela pedida. */
  getRecentSpans(key: string, since = 0, until = Number.MAX_SAFE_INTEGER) {
    const a = this.getAgent(key);
    const sid = a?.sessionId ?? this.managed.get(key)?.sessionId;
    if (!sid) return [];
    const spans = this.tails.get(sid)?.summary.spans ?? [];
    return spans.filter((s) => s.startedAt >= since && s.startedAt <= until).map((s) => ({ ...s }));
  }

  // ---------------- agentes da Fábrica ----------------

  async resolveClaude(): Promise<string> {
    if (this.claudeBin) return this.claudeBin;
    const stdout = await execFileP('/usr/bin/which', ['claude'], { env: cleanEnv() }).then(
      (r) => r.stdout,
      () => '',
    );
    this.claudeBin = stdout.trim();
    if (!this.claudeBin) throw new Error('Claude Code não está instalado neste ambiente (claude não está no PATH)');
    return this.claudeBin;
  }

  async createAgent(input: CreateAgentInput): Promise<ManagedAgent> {
    const id = `${slug(input.name)}-${randomUUID().slice(0, 4)}`;
    const resume = !!input.resumeSessionId;
    const sessionId = input.resumeSessionId ?? randomUUID();
    if (resume) this.hooks.delete(sessionId); // o "encerrada" do hook antigo não vale para a sessão retomada
    const m: ManagedAgent = {
      id,
      name: input.name,
      cwd: input.cwd,
      sessionId,
      linkedSessionIds: [sessionId],
      tmuxSession: id,
      createdAt: Date.now(),
      model: input.model || undefined,
      permissionMode: input.permissionMode || 'default',
      role: input.role,
      roleTitle: input.roleTitle,
      emoji: input.emoji,
      teamId: input.teamId,
      prompt: input.prompt,
      volume: input.volume,
      env: input.env,
      extraArgs: input.extraArgs,
      resumedAt: resume ? Date.now() : undefined,
    };
    await spawnAgentSession({
      id,
      name: input.name,
      cwd: input.cwd,
      sessionId,
      resume,
      claudeBin: await this.resolveClaude(),
      systemPrompt: input.systemPrompt,
      prompt: input.prompt,
      model: m.model,
      permissionMode: m.permissionMode,
      env: input.env,
      extraArgs: input.extraArgs,
    });
    this.managed.set(id, m);
    kvPut('agents', id, m);
    this.recordEvent({
      uid: `${id}:spawn`,
      agentKey: id,
      agentName: m.name,
      ts: Date.now(),
      kind: 'spawn',
      title: resume ? `${m.emoji ?? '🤖'} ${m.name} retomou uma conversa` : `${m.emoji ?? '🤖'} ${m.name} entrou na fábrica`,
      detail: input.prompt,
    });
    this.nudge();
    return m;
  }

  /** Agente da Fábrica que já usou esta conversa (o mais recente, se houver mais de um). */
  managedForSession(sessionId: string): ManagedAgent | undefined {
    return [...this.managed.values()].filter((m) => m.linkedSessionIds.includes(sessionId)).sort((a, b) => (b.resumedAt ?? b.createdAt) - (a.resumedAt ?? a.createdAt))[0];
  }

  /** Agente ou sessão viva usando esta conversa agora (retomar de novo duplicaria a conversa). */
  liveAgentForSession(sessionId: string): Agent | undefined {
    return this.agents.find((a) => a.sessionId === sessionId && a.state !== 'ended');
  }

  /**
   * Retoma a conversa de um agente da Fábrica que terminou: sobe de novo, na mesma pasta e com o
   * mesmo papel, `claude --resume <sessão>`. Sem `sessionId`, retoma a última conversa dele.
   */
  async resumeAgent(id: string, opts: { sessionId?: string; prompt?: string; model?: string; permissionMode?: string } = {}): Promise<ManagedAgent> {
    const m = this.managed.get(id);
    if (!m) throw new StoreError(404, 'agente não encontrado');
    const pane = (await listPanes()).get(m.tmuxSession);
    if (pane && !pane.dead) throw new StoreError(409, `${m.name} ainda está rodando: não precisa retomar`);
    const sessionId = opts.sessionId ?? m.sessionId;
    if (!(await findTranscript(m.cwd, sessionId))) throw new StoreError(404, 'a conversa deste agente não está mais no disco (~/.claude/projects)');
    if (!existsSync(m.cwd)) throw new StoreError(400, `a pasta do agente não existe mais: ${m.cwd}`);
    await killSession(m.tmuxSession); // tira o painel morto (remain-on-exit) antes de subir de novo
    const dir = join(AGENTS_DIR, m.id);
    const systemPath = join(dir, 'system.md');
    const systemPrompt = existsSync(systemPath) ? readFileSync(systemPath, 'utf8') : undefined;
    if (opts.model) m.model = opts.model;
    if (opts.permissionMode) m.permissionMode = opts.permissionMode;
    m.sessionId = sessionId;
    if (!m.linkedSessionIds.includes(sessionId)) m.linkedSessionIds.push(sessionId);
    m.resumedAt = Date.now();
    this.hooks.delete(sessionId);
    await spawnAgentSession({
      id: m.id,
      name: m.name,
      cwd: m.cwd,
      sessionId,
      resume: true,
      claudeBin: await this.resolveClaude(),
      systemPrompt,
      prompt: opts.prompt,
      model: m.model,
      permissionMode: m.permissionMode,
      env: m.env,
      extraArgs: m.extraArgs,
    });
    kvPut('agents', m.id, m);
    this.recordEvent({ uid: `${m.id}:resume:${m.resumedAt}`, agentKey: m.id, agentName: m.name, ts: m.resumedAt, kind: 'spawn', title: `${m.emoji ?? '🤖'} ${m.name} retomou a conversa`, detail: opts.prompt });
    this.nudge();
    return m;
  }

  setNick(key: string, nick: string): void {
    const v = nick.trim().slice(0, 40);
    if (v) {
      this.nicks.set(key, v);
      kvPut('nicks', key, { key, nick: v });
    } else {
      this.nicks.delete(key);
      kvDelete('nicks', key);
    }
    this.nudge();
  }

  forgetAgent(id: string): void {
    this.managed.delete(id);
    kvDelete('agents', id);
    this.nudge();
  }

  getAgent(key: string): Agent | undefined {
    return this.agents.find((a) => a.key === key);
  }

  feed(key: string): AgentEvent[] {
    const a = this.getAgent(key);
    if (!a?.sessionId) return [];
    return this.tails.get(a.sessionId)?.events ?? [];
  }

  recordEvent(e: AgentEvent): void {
    if (insertEvent(e)) this.emit('event', e);
  }

  // ---------------- ciclo principal ----------------

  async tick(): Promise<void> {
    if (this.ticking) {
      this.pendingTick = true;
      return;
    }
    this.ticking = true;
    try {
      await this.doTick();
    } catch (err) {
      console.error('[fabrica] erro no ciclo:', err);
    } finally {
      this.ticking = false;
      if (this.pendingTick) {
        this.pendingTick = false;
        setTimeout(() => void this.tick(), 50);
      }
    }
  }

  private async doTick(): Promise<void> {
    const now = Date.now();
    // Negações do modo auto expiram depois de 4h sem resposta (provavelmente resolvido por fora).
    for (const [k, d] of this.denied) if (now - d.ts > 4 * 3600_000) this.denied.delete(k);
    const [registry, cmux, panes] = await Promise.all([readRegistry(), readCmuxSessions(), this.managed.size ? listPanes() : Promise.resolve(new Map<string, PaneInfo>())]);
    this.registry = registry;
    this.panes = panes;

    const live = registry.filter((r) => r.alive);
    for (const r of live) this.seenAlive.set(r.pid, now);
    const sources = await detectSources(live.map((r) => r.pid));

    const pidToManaged = new Map<number, ManagedAgent>();
    for (const m of this.managed.values()) {
      const p = panes.get(m.tmuxSession);
      if (p && !p.dead) pidToManaged.set(p.pid, m);
    }

    const agents: Agent[] = [];
    const usedManaged = new Set<string>();

    // Vivos primeiro: depois de retomar, a entrada antiga (morta) da mesma conversa não toma o lugar da nova.
    for (const r of [...registry].sort((a, b) => Number(b.alive) - Number(a.alive))) {
      if (!r.alive) {
        // Sessão que vimos morrer: mostra como encerrada por 10 min; arquivos órfãos antigos são ignorados.
        const seen = this.seenAlive.get(r.pid);
        if (!seen || now - seen > 10 * 60_000) {
          if (seen) {
            this.seenAlive.delete(r.pid);
            forgetPid(r.pid);
          }
          continue;
        }
      }
      const m =
        pidToManaged.get(r.pid) ??
        [...this.managed.values()].find((x) => x.linkedSessionIds.includes(r.sessionId)) ??
        (this.hookAgent.get(r.sessionId) ? this.managed.get(this.hookAgent.get(r.sessionId)!) : undefined);
      if (m && usedManaged.has(m.id)) continue;
      // Entrada morta de uma conversa que um agente da Fábrica retomou (o painel dele está de pé).
      if (m && !r.alive && panes.get(m.tmuxSession) && !panes.get(m.tmuxSession)!.dead) continue;
      if (m) {
        usedManaged.add(m.id);
        if (!m.linkedSessionIds.includes(r.sessionId)) {
          m.linkedSessionIds.push(r.sessionId);
          m.sessionId = r.sessionId;
          kvPut('agents', m.id, m);
        }
      }
      const key = m ? m.id : `pid:${r.pid}`;
      const cmuxInfo: { workspaceId?: string; surfaceId?: string; transcriptPath?: string } | undefined =
        this.hookCmux.get(r.sessionId) ?? cmux.bySession.get(r.sessionId) ?? cmux.byPid.get(r.pid);
      const agentName = m?.name ?? r.name ?? basename(r.cwd);
      const tail = await this.ensureTail(r.sessionId, r.cwd, key, agentName, cmuxInfo?.transcriptPath);
      const s = tail?.summary;
      const pane = m ? panes.get(m.tmuxSession) : undefined;
      const screenNeeds = m && pane && !pane.dead ? await this.screenCheck(m, pane) : undefined;
      const st = computeState({
        now,
        screenNeeds,
        alive: r.alive,
        registryStatus: r.status,
        registryStatusAt: r.statusUpdatedAt,
        hook: this.hooks.get(r.sessionId),
        pending: s?.pending ?? [],
        lastActivityAt: s?.lastActivityAt,
        paneDead: pane?.dead,
      });
      agents.push(
        this.buildAgent(key, st, {
          managed: m,
          source: m ? 'fabrica' : (cmuxInfo?.workspaceId ? 'cmux' : sources.get(r.pid) ?? 'unknown'),
          name: agentName,
          cwd: r.cwd,
          pid: r.pid,
          sessionId: r.sessionId,
          transcriptPath: tail?.path,
          startedAt: r.startedAt,
          summary: s,
          cmux: cmuxInfo?.workspaceId ? { workspaceId: cmuxInfo.workspaceId, surfaceId: cmuxInfo.surfaceId } : undefined,
          pane,
        }),
      );
    }

    // Agentes da Fábrica que ainda não (ou não mais) aparecem no registro.
    for (const m of this.managed.values()) {
      if (usedManaged.has(m.id)) continue;
      const pane = panes.get(m.tmuxSession);
      const booting = !!pane && !pane.dead && now - Math.max(m.createdAt, m.resumedAt ?? 0) < 90_000;
      const tail = await this.ensureTail(m.sessionId, m.cwd, m.id, m.name);
      const screenNeeds = pane && !pane.dead ? await this.screenCheck(m, pane) : undefined;
      const s = tail?.summary;
      const st = computeState({
        now,
        alive: !!pane && !pane.dead,
        hook: this.hooks.get(m.sessionId),
        pending: s?.pending ?? [],
        lastActivityAt: s?.lastActivityAt,
        booting,
        paneDead: pane?.dead,
        screenNeeds,
      });
      agents.push(
        this.buildAgent(m.id, st, {
          managed: m,
          source: 'fabrica',
          name: m.name,
          cwd: m.cwd,
          sessionId: m.sessionId,
          transcriptPath: tail?.path,
          startedAt: m.createdAt,
          summary: s,
          pane,
        }),
      );
    }

    agents.sort((a, b) => Number(b.managed) - Number(a.managed) || (a.startedAt ?? 0) - (b.startedAt ?? 0));
    this.agents = agents;

    const json = JSON.stringify(agents);
    if (json !== this.lastAgentsJson) {
      this.lastAgentsJson = json;
      this.emit('agents', agents);
    }
    this.updateAlerts(now);
  }

  private autoTrusted = new Set<string>();

  /** Lê a tela de um agente da Fábrica. Só na pasta própria do Mestre a Fábrica confirma sozinha o diálogo de confiança. */
  private async screenCheck(m: ManagedAgent, _pane: PaneInfo): Promise<string | undefined> {
    const screen = await capturePane(m.tmuxSession, false, false);
    const hint = screenHint(screen);
    if (hint && /confia nesta pasta/.test(hint) && m.cwd === MESTRE_DIR && !this.autoTrusted.has(m.id)) {
      // O layout do diálogo muda conforme a versão do Claude Code (em umas o cursor começa em
      // "Yes, I trust this folder"; em outras, em "No, exit"). Anda uma opção por tick até o
      // cursor ficar em "Yes" e só então confirma com Enter.
      const lines = screen.split('\n');
      const yesIdx = lines.findIndex((l) => /Yes, I trust this folder/.test(l));
      const cursorIdx = lines.findIndex((l) => l.includes('❯'));
      if (yesIdx >= 0 && cursorIdx >= 0) {
        if (cursorIdx === yesIdx) {
          this.autoTrusted.add(m.id);
          await sendKeys(m.tmuxSession, 'Enter');
        } else {
          await sendKeys(m.tmuxSession, cursorIdx < yesIdx ? 'Down' : 'Up');
        }
      }
    }
    return hint;
  }

  private async ensureTail(sessionId: string, cwd: string, key: string, name: string, hint?: string): Promise<TranscriptTail | undefined> {
    let tail = this.tails.get(sessionId);
    if (!tail) {
      const path = this.hookTranscript.get(sessionId) ?? hint ?? (await findTranscript(cwd, sessionId));
      if (!path) return undefined;
      tail = new TranscriptTail(path, key);
      this.tails.set(sessionId, tail);
      await this.applyCarry(tail, key, sessionId, cwd, path);
      const initial = await tail.poll();
      // Histórico inicial vai para a timeline sem disparar eventos ao vivo.
      for (const e of initial.slice(-60)) {
        this.trackDenied(e);
        insertEvent({ ...e, agentName: name });
      }
      return tail;
    }
    tail.setAgentKey(key);
    const fresh = await tail.poll();
    for (const e of fresh) {
      this.trackDenied(e);
      this.recordEvent({ ...e, agentName: name });
    }
    return tail;
  }

  /** Negação do modo auto fica marcada no agente até você responder (prompt mais novo que a negação). */
  private trackDenied(e: AgentEvent): void {
    if (e.kind === 'denied') {
      this.denied.set(e.agentKey, { ts: e.ts, what: e.title.replace(/^Modo auto negou:\s*/, '') });
    } else if (e.kind === 'prompt' && !e.sidechain) {
      const d = this.denied.get(e.agentKey);
      if (d && e.ts >= d.ts) this.denied.delete(e.agentKey);
    }
  }

  /**
   * Mantém os totais do agente quando o sessionId rota (/clear, /resume): a nova encarnação
   * herda (carry) os totais fechados da anterior. Persistido para sobreviver a restarts.
   */
  private async applyCarry(tail: TranscriptTail, key: string, sessionId: string, cwd: string, path: string): Promise<void> {
    const rec = this.totalsBy.get(key);
    if (!rec || rec.cwd !== cwd) {
      const fresh: PersistedTotals = { key, sessionId, cwd, transcriptPath: path, carry: {} };
      this.totalsBy.set(key, fresh);
      kvPut('agentTotals', key, fresh);
      return;
    }
    if (rec.sessionId === sessionId) {
      // Mesma sessão (p.ex. após restart do painel): só restaura o carry guardado.
      tail.summary.carry = rec.carry;
      if (rec.transcriptPath !== path) {
        rec.transcriptPath = path;
        kvPut('agentTotals', key, rec);
      }
      return;
    }
    // Rotação: fecha os totais da encarnação anterior e herda na nova.
    const carry = await this.finalizeCarry(rec);
    tail.summary.carry = carry;
    const next: PersistedTotals = { key, sessionId, cwd, transcriptPath: path, carry };
    this.totalsBy.set(key, next);
    kvPut('agentTotals', key, next);
    console.error(`[fabrica] ${key}: sessionId rotacionou (${rec.sessionId.slice(0, 8)} → ${sessionId.slice(0, 8)}); totais herdados`);
  }

  /** Fecha os totais da encarnação anterior: em memória (mesmo processo) ou varrendo o arquivo dela (após restart). */
  private async finalizeCarry(rec: PersistedTotals): Promise<TotalsCarry> {
    const oldTail = this.tails.get(rec.sessionId);
    let sess: TotalsCarry = {};
    if (oldTail) {
      sess = { tokens: oldTail.summary.tokens, costUSD: oldTail.summary.costUSD, linesAdded: oldTail.summary.linesAdded, linesRemoved: oldTail.summary.linesRemoved, toolCalls: oldTail.summary.toolCalls };
    } else if (rec.transcriptPath && existsSync(rec.transcriptPath)) {
      const t = new TranscriptTail(rec.transcriptPath, `carry:${rec.key}`);
      await t.scanTotals();
      sess = { tokens: t.summary.tokens, costUSD: t.summary.costUSD, linesAdded: t.summary.linesAdded, linesRemoved: t.summary.linesRemoved, toolCalls: t.summary.toolCalls };
    }
    return mergeCarry(rec.carry, sess);
  }

  private buildAgent(
    key: string,
    st: ReturnType<typeof computeState>,
    o: {
      managed?: ManagedAgent;
      source: Agent['source'];
      name: string;
      cwd: string;
      pid?: number;
      sessionId?: string;
      transcriptPath?: string;
      startedAt?: number;
      summary?: TranscriptTail['summary'];
      cmux?: Agent['cmux'];
      pane?: PaneInfo;
    },
  ): Agent {
    const now = Date.now();
    const prev = this.tracked.get(key);
    let since: number;
    if (!prev) since = st.since ?? now;
    else if (prev.state !== st.state) {
      since = now;
      this.emit('transition', { key, name: this.nicks.get(key) ?? o.name, from: prev.state, to: st.state, detail: st.detail, lastSay: o.summary?.lastSay, role: o.managed?.role, source: o.source });
      this.recordEvent({
        uid: `${key}:state:${now}`,
        agentKey: key,
        agentName: o.name,
        ts: now,
        kind: 'state',
        title: stateLabel(st.state),
        detail: st.detail,
      });
    } else since = prev.since;
    this.tracked.set(key, { state: st.state, since });

    const s = o.summary;
    const prog = this.progress.get(key);
    const m = o.managed;
    const totals = s ? totalWithCarry(s) : undefined;
    return {
      key,
      managed: !!m,
      source: o.source,
      name: this.nicks.get(key) ?? o.name,
      origName: this.nicks.has(key) ? o.name : undefined,
      nick: this.nicks.get(key),
      cwd: o.cwd,
      volume: m?.volume,
      project: basename(o.cwd),
      pid: o.pid,
      sessionId: o.sessionId,
      transcriptPath: o.transcriptPath,
      startedAt: o.startedAt,
      state: st.state,
      stateSince: since,
      stateDetail: st.detail,
      title: s?.title,
      lastPrompt: s?.lastPrompt ?? m?.prompt,
      lastSay: s?.lastSay,
      activity: st.state === 'working' ? st.detail : undefined,
      lastActivityAt: s?.lastActivityAt,
      costUSD: totals?.costUSD,
      linesAdded: totals?.linesAdded,
      linesRemoved: totals?.linesRemoved,
      tokens: totals?.tokens,
      toolCalls: totals?.toolCalls,
      model: s?.model ?? m?.model,
      permissionMode: m?.permissionMode ?? s?.mode,
      cmux: o.cmux,
      tmux: m ? { session: m.tmuxSession, alive: !!o.pane && !o.pane.dead, dead: !o.pane || o.pane.dead, exitStatus: o.pane?.exitStatus } : undefined,
      role: m?.role,
      roleTitle: m?.roleTitle,
      emoji: m?.emoji,
      teamId: m?.teamId,
      progress: prog?.pct,
      progressNote: prog?.note,
      subagents: s?.subagents?.length ? s.subagents : undefined,
      lastDenied: this.denied.get(key),
    };
  }

  private updateAlerts(now: number): void {
    const alerts = computeAlerts(this.agents, this.teamsProvider(), now);
    const json = JSON.stringify(alerts.map((a) => [a.id, a.message]));
    if (json === this.lastAlertsJson) {
      this.alerts = alerts;
      return;
    }
    this.lastAlertsJson = json;
    const ids = new Set(alerts.map((a) => a.id));
    for (const a of alerts) {
      if (a.severity === 'high' && !this.notified.has(a.id)) {
        this.notified.add(a.id);
        this.recordEvent({ uid: `alert:${a.id}:${now}`, agentKey: a.agentKey, agentName: a.agentName, ts: now, kind: 'alert', title: a.message });
      }
    }
    for (const id of this.notified) if (!ids.has(id)) this.notified.delete(id);
    this.alerts = alerts;
    this.emit('alerts', alerts);
  }
}

export function stateLabel(s: AgentState): string {
  return { working: 'Trabalhando', waiting: 'Esperando você', needs_you: 'Precisa de você', idle: 'Parado', ended: 'Encerrado' }[s];
}
