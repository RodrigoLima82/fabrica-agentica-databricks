// Simulação dos personagens do Chão de Fábrica: para onde cada agente vai conforme o estado,
// caminhada pelo A* (./mapa.ts), recados entre colegas, o Mestre de obras e quem chega/sai pela rua.
import type { Agent, Team } from '../../../shared/types.ts';
import type { Dir, HeldItem } from './arte/index';
import { route, type OfficeMap, type Spot } from './mapa';

export interface Actor {
  key: string;
  /** Nome para a tag (guardado para quem está saindo e já não está na lista). */
  name?: string;
  x: number;
  y: number;
  path: { x: number; y: number }[];
  dir: Dir;
  /** Lugar onde está (ou para onde está indo). */
  spot: Spot;
  bubble?: string;
  bubbleUntil?: number;
  npc?: boolean;
  /** Saindo pela calçada (encerrado ou sumiu da lista): some ao chegar lá. */
  leaving?: boolean;
  /** Missão em andamento (levar um recado): o sync não mexe no personagem até ele voltar. */
  errand?: { stage: 'go' | 'wait' | 'back'; until: number };
  /** Recados esperando a vez (no máximo 3). */
  pending?: { toKey: string; text: string }[];
  /** O que leva na mão enquanto anda (recado, tarefa). */
  carry?: HeldItem;
}

export interface SyncOptions {
  /** Com animação: anda até o lugar; sem: aparece direto. */
  animate: boolean;
  /** Agentes "esperando você" vão tocar o sino (fila da Recepção). */
  waitToBell: boolean;
}

export interface ForemanTask {
  agentKey: string;
  text: string;
}

/** Quanto tempo o recado fica no balcão do colega. */
const DELIVER_MS = 3000;
const DELIVER_MAX_PENDING = 3;
const SPEED = 5;

/** Ajudantes em pé ao lado de quem os lançou, quando ele não está à mesa. */
const SUB_OFFS = [
  { dx: -18, dy: 4, dir: 'right' as Dir },
  { dx: 18, dy: 4, dir: 'left' as Dir },
  { dx: -30, dy: 9, dir: 'right' as Dir },
  { dx: 30, dy: 9, dir: 'left' as Dir },
];

function dirOf(dx: number, dy: number, fallback: Dir): Dir {
  if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return fallback;
  if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? 'right' : 'left';
  return dy > 0 ? 'down' : 'up';
}

/** Anda um passo em direção ao próximo ponto do caminho. */
function walkOn(a: Actor): void {
  const p = a.path[0];
  const dx = p.x - a.x;
  const dy = p.y - a.y;
  const d = Math.hypot(dx, dy);
  a.dir = dirOf(dx, dy, a.dir);
  if (d <= SPEED) {
    a.x = p.x;
    a.y = p.y;
    a.path.shift();
    if (!a.path.length) a.dir = a.spot.dir;
  } else {
    a.x += (dx / d) * SPEED;
    a.y += (dy / d) * SPEED;
  }
}

/**
 * Lugar de quem não coube na fila da Recepção: no corredor, em frente à porta, numa linha só.
 * A linha fica centrada na porta, mas é empurrada para dentro do corredor quando não cabe.
 */
function queueOutside(m: OfficeMap, j: number, n: number): Spot {
  const W = 20;
  const span = (n - 1) * W;
  const start = Math.max(m.queueLine.x0, Math.min(m.receptionDoor.x - span / 2, m.queueLine.x1 - span));
  return { x: start + j * W, y: m.queueLine.y, dir: 'down', kind: 'queue_out', lift: (j % 2) * 11 };
}

export class Sim {
  actors = new Map<string, Actor>();
  foreman: Actor | null = null;
  private foremanQueue: ForemanTask[] = [];
  private foremanWait = 0;
  private foremanJob: ForemanTask | null = null;
  /** Último mapa sincronizado: quando muda, o layout foi refeito e os personagens são reposicionados. */
  private layout: OfficeMap | null = null;
  /** Lugar de cada agente segundo o último sync (para onde volta depois de um recado). */
  private spots = new Map<string, Spot>();
  private animate = false;
  /** Quando chegou a primeira lista com gente: antes disso (página abrindo), ninguém "chega pela rua". */
  private seededAt = 0;

  /** Para onde cada agente deve ir, conforme o estado. */
  targets(m: OfficeMap, agents: Agent[], teams: Team[], waitToBell: boolean): Map<string, Spot> {
    const out = new Map<string, Spot>();
    const meetingPhase = new Set(teams.filter((t) => t.phase === 'challenge' || t.phase === 'synthesis').map((t) => t.id));
    const queue: Agent[] = [];
    let si = 0;
    let mi = 0;
    for (const a of agents) {
      const desk = m.desks.get(a.key);
      if (!desk || a.state === 'ended') continue;
      const inMeeting = !!a.teamId && meetingPhase.has(a.teamId);
      if (a.state === 'needs_you' || (waitToBell && a.state === 'waiting' && !inMeeting)) queue.push(a);
      else if (a.state === 'idle') out.set(a.key, m.rest[si++ % m.rest.length]);
      else if (inMeeting) out.set(a.key, m.meeting[mi++ % m.meeting.length]);
      else out.set(a.key, desk.seat);
    }
    // fila do sino: "precisa de você" na frente, depois "esperando você"; por ordem de chegada (estável entre atualizações)
    queue.sort((p, q) => (p.state === 'needs_you' ? 0 : 1) - (q.state === 'needs_you' ? 0 : 1) || p.stateSince - q.stateSince);
    const cap = m.reception.length;
    const extra = Math.max(0, queue.length - cap);
    queue.forEach((a, i) => out.set(a.key, i < cap ? m.reception[i] : queueOutside(m, i - cap, extra)));
    // subagentes (ferramenta Agent/Task): ajudantes em pé ao lado de quem os lançou
    for (const a of agents) {
      const spot = out.get(a.key);
      if (!spot || !a.subagents) continue;
      const desk = m.desks.get(a.key);
      const active = a.subagents.filter((s) => !s.doneAt).slice(0, SUB_OFFS.length);
      active.forEach((s, i) => {
        const at: Spot =
          spot.kind === 'desk' && desk
            ? desk.subs[i]
            : { x: spot.x + SUB_OFFS[i].dx, y: spot.y + SUB_OFFS[i].dy, dir: SUB_OFFS[i].dir, kind: 'sub' };
        out.set(`sub|${a.key}|${s.id}`, { ...at, kind: 'sub' });
      });
    }
    return out;
  }

  sync(m: OfficeMap, agents: Agent[], teams: Team[], opts: SyncOptions): void {
    const { animate, waitToBell } = opts;
    this.animate = animate;
    // layout refeito (estrutura, largura, ...): quem está na tela aparece direto no lugar; quem chegou agora vem pela rua
    const relayout = m !== this.layout;
    this.layout = m;
    const targets = this.targets(m, agents, teams, waitToBell);
    if (!this.seededAt && targets.size) this.seededAt = Date.now();
    const arrivals = animate && this.seededAt > 0 && Date.now() - this.seededAt > 2500;
    this.spots = targets;
    if (relayout) this.foreman = null;
    const names = new Map(agents.map((a) => [a.key, a.name]));
    for (const a of agents) for (const s of a.subagents ?? []) names.set(`sub|${a.key}|${s.id}`, s.desc);

    // quem não tem mais lugar (encerrado ou sumiu da lista) vai embora pela calçada; sem animação, some
    for (const [key, a] of this.actors) {
      if (targets.has(key)) continue;
      if (!animate) this.actors.delete(key);
      else if (!a.leaving || relayout) this.leave(m, a);
    }
    for (const [key, spot] of targets) {
      let a = this.actors.get(key);
      if (!a) {
        a = { key, name: names.get(key), x: spot.x, y: spot.y, path: [], dir: spot.dir, spot };
        this.actors.set(key, a);
        if (arrivals) {
          // ajudante sai de perto de quem o lançou; agente novo chega pela calçada
          const parent = key.startsWith('sub|') ? this.actors.get(key.split('|')[1] ?? '') : undefined;
          const from = parent ? { x: parent.x, y: parent.y } : m.exit;
          a.x = from.x;
          a.y = from.y;
          a.path = route(m, from, spot);
        }
        continue;
      }
      a.name = names.get(key) ?? a.name;
      if (relayout || !animate) {
        a.x = spot.x;
        a.y = spot.y;
        a.path = [];
        a.errand = undefined;
        a.pending = undefined;
        a.bubble = undefined;
        a.carry = undefined;
        a.dir = spot.dir;
      } else if (a.errand) {
        // em missão (levando um recado): não é redirecionado; ao voltar, vai para o lugar atual
        continue;
      } else {
        const dest = a.path.length ? a.path[a.path.length - 1] : { x: a.x, y: a.y };
        if (Math.abs(dest.x - spot.x) > 0.5 || Math.abs(dest.y - spot.y) > 0.5) a.path = route(m, { x: a.x, y: a.y }, spot);
      }
      a.leaving = false;
      a.spot = spot;
      if (!a.path.length) a.dir = spot.dir;
    }
    if (!this.foreman) {
      const h = m.foremanHome;
      this.foreman = { key: '__foreman', x: h.x, y: h.y, path: [], dir: h.dir, spot: h, npc: true };
    }
  }

  /** Começa a sair: porta oeste do prédio, caminho e calçada. */
  private leave(m: OfficeMap, a: Actor): void {
    a.leaving = true;
    a.errand = undefined;
    a.pending = undefined;
    a.bubble = undefined;
    a.carry = undefined;
    a.spot = { x: m.exit.x, y: m.exit.y, dir: 'left', kind: 'free' };
    a.path = route(m, { x: a.x, y: a.y }, m.exit);
  }

  /** Um agente manda um recado a outro: leva o balão até a mesa do colega, espera um pouco e volta para o seu lugar. */
  deliver(fromKey: string, toKey: string, text: string, m: OfficeMap): void {
    const from = this.actors.get(fromKey);
    if (!this.animate || !from || from.leaving || fromKey === toKey || !m.desks.has(toKey)) return;
    const msg = { toKey, text: clip(text.replace(/\s+/g, ' ').trim(), 40) };
    if (!msg.text) return;
    if (from.errand) {
      if (!from.pending) from.pending = [];
      if (from.pending.length < DELIVER_MAX_PENDING) from.pending.push(msg);
      return;
    }
    this.startDelivery(m, from, msg);
  }

  private startDelivery(m: OfficeMap, a: Actor, msg: { toKey: string; text: string }): void {
    const desk = m.desks.get(msg.toKey);
    if (!desk) return;
    a.errand = { stage: 'go', until: 0 };
    a.bubble = msg.text;
    a.bubbleUntil = undefined;
    a.carry = 'papers';
    // em pé ao lado da cadeira do colega (o mesmo ponto usado pelo Mestre)
    a.spot = { ...desk.side, kind: 'side' };
    a.path = route(m, { x: a.x, y: a.y }, desk.side);
  }

  /** Avança a missão quando o personagem chega a um ponto (ele está parado no fim do caminho). */
  private errandStep(m: OfficeMap, a: Actor, now: number): void {
    const e = a.errand;
    if (!e) return;
    if (e.stage === 'go') {
      e.stage = 'wait';
      e.until = now + DELIVER_MS;
      a.carry = undefined;
      return;
    }
    if (e.stage === 'wait') {
      if (now < e.until) return;
      const home = this.spots.get(a.key);
      a.bubble = undefined;
      if (!home) {
        a.errand = undefined;
        return;
      }
      e.stage = 'back';
      a.spot = home;
      a.path = route(m, { x: a.x, y: a.y }, home);
      return;
    }
    // voltou ao seu lugar; se há recados na fila, sai de novo daqui
    a.errand = undefined;
    const next = a.pending?.shift();
    if (a.pending && !a.pending.length) a.pending = undefined;
    if (next) this.startDelivery(m, a, next);
  }

  /** Tocaram o sino: o Mestre volta para trás do balcão da Recepção e atende. */
  summon(m: OfficeMap): void {
    const f = this.foreman;
    if (!f) return;
    this.foremanJob = null;
    this.foremanWait = 0;
    f.carry = undefined;
    f.spot = m.foremanHome;
    f.path = route(m, f, m.foremanHome);
    f.bubble = 'Pois não? 👷';
    f.bubbleUntil = Date.now() + 6000;
  }

  dispatch(task: ForemanTask): void {
    if (this.foremanQueue.length < 6) this.foremanQueue.push(task);
  }

  step(m: OfficeMap, frame: number): void {
    const now = Date.now();
    for (const a of [...this.actors.values()]) {
      if (a.path.length) walkOn(a);
      if (a.path.length) continue;
      if (a.leaving) this.actors.delete(a.key);
      else if (a.errand) this.errandStep(m, a, now);
    }
    // Mestre de obras: leva tarefas até a mesa e volta para o balcão
    const f = this.foreman;
    if (f && f.path.length) walkOn(f);
    if (!f) return;
    if (!this.foremanJob && !f.path.length && !this.foremanQueue.length && f.bubbleUntil === undefined) {
      const away = Math.hypot(f.x - m.foremanHome.x, f.y - m.foremanHome.y) > 2;
      if (away && frame % 240 === 0) {
        f.spot = m.foremanHome;
        f.path = route(m, f, m.foremanHome);
      }
    }
    if (!this.foremanJob && !f.path.length && this.foremanQueue.length) {
      const job = this.foremanQueue.shift()!;
      const desk = m.desks.get(job.agentKey);
      if (desk) {
        this.foremanJob = job;
        f.carry = 'papers';
        f.spot = { ...desk.side, kind: 'side' };
        f.path = route(m, f, desk.side);
      }
    } else if (this.foremanJob && !f.path.length) {
      if (!this.foremanWait) {
        this.foremanWait = frame + 45;
        f.bubble = this.foremanJob.text;
        f.carry = undefined;
      } else if (frame >= this.foremanWait) {
        this.foremanWait = 0;
        this.foremanJob = null;
        f.bubble = undefined;
        f.spot = m.foremanHome;
        f.path = route(m, f, m.foremanHome);
      }
    }
  }
}

export function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
