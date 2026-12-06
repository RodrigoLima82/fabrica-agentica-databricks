// Desenho do Chão de Fábrica com o módulo de arte (pixel art procedural, ./arte):
// fundo estático em cache (pisos, paredes, quadros, área externa) e, a cada quadro, móveis e
// personagens ordenados por profundidade, telas, relógios, carros, luz do dia/noite e as etiquetas.
import type { Agent, AgentState, Team } from '../../../shared/types.ts';
import { STATE_META } from '../util.ts';
import {
  TILE,
  appearanceFromSeed,
  characterSprite,
  drawBoard,
  drawClock,
  drawFloor,
  drawRug,
  drawScreen,
  drawSouthWall,
  drawWallFace,
  drawWallTop,
  drawWindowView,
  furnitureSprites,
  iconSprite,
  poseFrameCount,
  poseFrameDuration,
  type Appearance,
  type Dir,
  type FurnitureKind,
  type HairStyle,
  type HeldItem,
  type IconName,
  type Pose,
  type ScreenMode,
  type Sprite,
  type WallStyle,
} from './arte/index';
import { HAIR_FUN, HAIR_NATURAL, SKINS, TOP_COLORS } from './arte/shared/appearance-flat';
import { hash32 } from './arte/shared/hash';
import { FIXED_DAY_HOUR, FIXED_NIGHT_HOUR, ambientAt, isNeutral, type Ambient, type DaylightMode, type Rgb } from './arte/mundo/daylight';
import { carSprite, glowSprite, propSprite } from './arte/mundo/props';
import type { OfficeMap, Rect, WallItem } from './mapa';
import { clip, type Actor, type Sim } from './sim';

const T = TILE;

// ---------------------------------------------------------------- paletas e aparência

export const HAIR = [...HAIR_NATURAL.map(([c]) => c), ...HAIR_FUN.slice(0, 4)];
export const SKIN = [...SKINS];
export const SHIRTS = TOP_COLORS.slice(0, 14);
export const HAIR_STYLES: [HairStyle, string][] = [
  ['short', 'curto'],
  ['buzz', 'raspado'],
  ['spiky', 'espetado'],
  ['side_part', 'repartido'],
  ['curly', 'cacheado'],
  ['afro', 'black'],
  ['bob', 'chanel'],
  ['long', 'longo'],
  ['ponytail', 'rabo'],
  ['bun', 'coque'],
  ['wavy', 'ondulado'],
  ['bald', 'careca'],
];

/** Personalização de avatar (salva no navegador). */
export interface AvatarPref {
  shirt?: string;
  hair?: string;
  skin?: string;
  hairStyle?: HairStyle;
  /** Outro sorteio de aparência (botão "sortear"). */
  seed?: number;
}

const appCache = new Map<string, Appearance>();
function appearanceFor(seed: number, pref?: AvatarPref, sub = false): Appearance {
  const key = `${seed}|${sub ? 1 : 0}|${pref ? `${pref.shirt}|${pref.hair}|${pref.skin}|${pref.hairStyle}|${pref.seed}` : ''}`;
  let a = appCache.get(key);
  if (!a) {
    a = { ...appearanceFromSeed(pref?.seed ?? seed, { sub }) };
    if (pref?.shirt) a.top = pref.shirt;
    if (pref?.hair) a.hair = pref.hair;
    if (pref?.skin) a.skin = pref.skin;
    if (pref?.hairStyle) {
      a.hairStyle = pref.hairStyle;
      if ((a.accessory === 'cap' || a.accessory === 'beanie' || a.accessory === 'bow') && pref.hairStyle !== 'short') a.accessory = 'glasses';
    }
    appCache.set(key, a);
  }
  return a;
}

/** O Mestre de obras: colete laranja, boné amarelo de obra. */
const MESTRE: Appearance = {
  ...appearanceFromSeed(4077, { look: 'm' }),
  top: '#f18a1c',
  topAccent: '#fbe66a',
  topStyle: 'jacket',
  hairStyle: 'short',
  accessory: 'cap',
  accessoryColor: '#f6c21c',
  facialHair: 'mustache',
  lanyard: null,
};

// ---------------------------------------------------------------- estilos de parede

const CORR_WALL: WallStyle = { base: '#ebe6dc', trim: '#a89c88', pattern: 'plain' };
const EXTERIOR_WALL: WallStyle = { base: '#cfc8bd', trim: '#8a8174', pattern: 'brick', exterior: true };
const COMMON_WALL: Record<string, WallStyle> = {
  reception: { base: '#f3ece2', trim: '#b99f7a', pattern: 'wood_panel' },
  meeting: { base: '#eeeaf6', trim: '#9d93c2', pattern: 'stripes' },
  rest: { base: '#f6f1e7', trim: '#c9a46b', pattern: 'tiles' },
  servers: { base: '#e3e7ec', trim: '#7d8796', pattern: 'plain' },
};
const DYNAMIC_WALL = new Set<FurnitureKind>(['window', 'clock', 'whiteboard', 'tv']);

function makeCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.ceil(w));
  c.height = Math.max(1, Math.ceil(h));
  const ctx = c.getContext('2d')!;
  ctx.imageSmoothingEnabled = false;
  return [c, ctx];
}

function drawSprite(ctx: CanvasRenderingContext2D, s: Sprite, ax: number, ay: number): { x: number; y: number } {
  const x = Math.round(ax - s.ax);
  const y = Math.round(ay - s.ay);
  ctx.drawImage(s.canvas, x, y);
  return { x, y };
}

function wallSprite(w: WallItem): Sprite | null {
  try {
    return furnitureSprites(w.kind, w.variant, 0, { seed: w.seed }).base;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- fundo estático

export function renderBackground(m: OfficeMap): HTMLCanvasElement {
  const [c, ctx] = makeCanvas(m.w, m.h);
  for (const f of m.floors) drawFloor(ctx, f.kind, f.x, f.y, f.w, f.h, { seed: f.seed, tint: f.tint, tint2: f.tint2 });
  // faixa tracejada no meio da rua
  ctx.fillStyle = '#e8dfb8';
  const midY = m.street.y + Math.floor(m.street.h / 2) - 1;
  for (let x = 4; x < m.w; x += 22) ctx.fillRect(x, midY, 11, 2);
  // sombra do prédio no gramado
  ctx.fillStyle = 'rgba(34,44,40,0.22)';
  ctx.fillRect(m.bld.x + 3, m.bld.y + m.bld.h, m.bld.w, 4);
  ctx.fillRect(m.bld.x + m.bld.w, m.bld.y + 4, 3, m.bld.h);
  for (const r of m.rugs) drawRug(ctx, r.x, r.y, r.w, r.h, r.color, r.seed);

  // salas de projeto/time
  for (const r of m.rooms) {
    const wall = r.theme.wall;
    drawWallFace(ctx, r.x + 8, r.y, r.w - 16, wall);
    drawSouthWall(ctx, r.x + 8, r.y + r.h - T, r.w - 16, wall, { doorways: [r.door] });
    drawWallTop(ctx, r.x, r.y, 8, r.h, wall);
    drawWallTop(ctx, r.x + r.w - 8, r.y, 8, r.h, wall);
  }
  // corredores e hall
  const last = m.corridors[m.corridors.length - 1];
  for (const cr of m.corridors) {
    if (cr.face) drawWallFace(ctx, cr.x + 8, cr.y, cr.w - 16, CORR_WALL);
    if (cr === last) {
      // porta oeste (saída para a calçada)
      drawWallTop(ctx, cr.x, cr.y, 8, m.westDoor.y - cr.y, CORR_WALL);
      drawWallTop(ctx, cr.x, m.westDoor.y + m.westDoor.h, 8, cr.y + cr.h - m.westDoor.y - m.westDoor.h, CORR_WALL);
      ctx.fillStyle = '#8f7a5c';
      ctx.fillRect(cr.x - 6, m.westDoor.y + 3, 10, m.westDoor.h - 6);
      ctx.fillStyle = '#a88f6c';
      ctx.fillRect(cr.x - 5, m.westDoor.y + 4, 8, m.westDoor.h - 8);
    } else drawWallTop(ctx, cr.x, cr.y, 8, cr.h, CORR_WALL);
    drawWallTop(ctx, cr.x + cr.w - 8, cr.y, 8, cr.h, CORR_WALL);
  }
  if (m.hall) {
    drawWallFace(ctx, m.hall.x + 8, m.hall.y, m.hall.w - 8, CORR_WALL);
    drawWallTop(ctx, m.hall.x, m.hall.y, 8, m.hall.h, CORR_WALL);
  }
  // áreas comuns
  for (const cr of m.common) {
    const wall = COMMON_WALL[cr.kind];
    drawWallFace(ctx, cr.x + 8, cr.y, cr.w - 16, wall, { doorways: [cr.door] });
    drawSouthWall(ctx, cr.x + 8, cr.y + cr.h - T, cr.w - 16, EXTERIOR_WALL);
    drawWallTop(ctx, cr.x, cr.y, 8, cr.h, wall);
    drawWallTop(ctx, cr.x + cr.w - 8, cr.y, 8, cr.h, wall);
  }
  // itens de parede que não mudam (pôsteres, quadros, prateleiras, batentes)
  for (const w of m.wallItems) {
    if (DYNAMIC_WALL.has(w.kind)) continue;
    const s = wallSprite(w);
    if (s) drawSprite(ctx, s, w.cx, w.baseY);
  }
  // área externa
  for (const p of [...m.props].sort((a, b) => a.y - b.y)) {
    const s = propSprite(p);
    ctx.drawImage(s.canvas, Math.round(p.x - s.ax), Math.round(p.y - s.ay));
  }
  return c;
}

// ---------------------------------------------------------------- telas, quadros, rack

/** Tela do monitor conforme o que o agente está fazendo. */
function screenFor(activity: string | undefined): ScreenMode {
  const a = activity ?? '';
  if (/^Rodando/.test(a)) return 'terminal';
  if (/^(Editando|Escrevendo)/.test(a)) return 'code';
  if (/^Lendo/.test(a)) return 'docs';
  if (/^(Buscando|Procurando)/.test(a)) return 'search';
  if (/^(Abrindo|Pesquisando|MCP)/.test(a)) return 'browser';
  if (/^(Subagente|Atualizando lista)/.test(a)) return 'tasks';
  if (/^(Perguntando|Plano)/.test(a)) return 'alert';
  if (/^Pensando/.test(a)) return 'chat';
  return 'code';
}

/** Ícone do balão de atividade (como no feed). */
function activityIcon(activity: string): string {
  if (/^Rodando/.test(activity)) return '▶️';
  if (/^Editando/.test(activity)) return '✏️';
  if (/^Escrevendo/.test(activity)) return '📝';
  if (/^Lendo/.test(activity)) return '📖';
  if (/^(Buscando|Procurando)/.test(activity)) return '🔍';
  if (/^(Abrindo|Pesquisando)/.test(activity)) return '🌐';
  if (/^MCP/.test(activity)) return '🔌';
  if (/^Subagente/.test(activity)) return '🤝';
  if (/^Pensando/.test(activity)) return '💭';
  return '⚙️';
}

const TASK_STATUS = { todo: 'pending', blocked: 'pending', doing: 'in_progress', done: 'completed' } as const;

let rackCanvas: HTMLCanvasElement | null = null;
/** Rack de servidores (não existe no catálogo de arte): mesmo traço, contorno cinza-azulado. */
function rackSprite(): Sprite {
  if (!rackCanvas) {
    const [c, ctx] = makeCanvas(14, 30);
    const r = (x: number, y: number, w: number, h: number, col: string) => {
      ctx.fillStyle = col;
      ctx.fillRect(x, y, w, h);
    };
    r(1, 27, 12, 3, 'rgba(28,36,52,0.25)');
    r(0, 0, 14, 28, '#2b3242');
    r(1, 1, 12, 26, '#4a5266');
    r(1, 1, 12, 1, '#6b7488');
    r(1, 1, 1, 26, '#5b647a');
    for (let i = 0; i < 5; i++) {
      r(2, 3 + i * 5, 10, 4, '#363d4f');
      r(2, 3 + i * 5, 10, 1, '#424a5e');
      r(8, 5 + i * 5, 3, 1, '#2b3242');
    }
    r(1, 26, 12, 1, '#363d4f');
    rackCanvas = c;
  }
  return { canvas: rackCanvas, ax: 7, ay: 28 };
}

/** Sino de balcão (dourado). Treme quando alguém precisa de você. */
function drawBell(ctx: CanvasRenderingContext2D, x: number, y: number, ringing: boolean, f: number): void {
  const sh = ringing ? (f % 4 < 2 ? -1 : 1) : 0;
  const r = (xx: number, yy: number, w: number, h: number, c: string) => {
    ctx.fillStyle = c;
    ctx.fillRect(Math.round(xx), Math.round(yy), w, h);
  };
  r(x - 5 + sh, y - 1, 10, 2, '#7a5a1a');
  r(x - 4 + sh, y - 5, 8, 4, '#f2c230');
  r(x - 3 + sh, y - 6, 6, 1, '#f2c230');
  r(x - 3 + sh, y - 5, 2, 2, '#fff0a8');
  r(x - 1 + sh, y - 8, 2, 2, '#c99a1c');
  if (ringing && f % 4 < 2) {
    for (const [dx, dy] of [
      [-9, -8],
      [8, -8],
      [-10, -4],
      [9, -4],
    ])
      r(x + dx, y + dy, 2, 1, '#ffffff');
  }
}

// ---------------------------------------------------------------- personagens

/** Pose e item na mão a partir do lugar, do estado do agente e do que ele está fazendo. */
function poseOf(a: Actor, ag: Agent | undefined, t: number, seed: number): { pose: Pose; held?: HeldItem; seated: boolean; dir: Dir } {
  const walking = a.path.length > 0;
  if (walking) return { pose: 'walk', held: a.carry, seated: false, dir: a.dir };
  const s = a.spot;
  const dir = s.dir;
  const seated = !!s.seated;
  if (a.npc) return { pose: a.bubble ? 'talk' : 'stand', seated: false, dir };
  if (s.kind === 'sub') return { pose: (seed >> 2) % 2 ? 'read' : 'stand', held: (seed >> 2) % 2 ? 'papers' : undefined, seated: false, dir };
  if (s.kind === 'side') return { pose: 'talk', seated: false, dir };
  const st: AgentState = ag?.state ?? 'ended';
  if (s.kind === 'desk') {
    if (st === 'working') return { pose: 'type', seated, dir };
    if (st === 'needs_you') return { pose: 'raise_hand', seated, dir };
    if (st === 'waiting') return { pose: 'wait', seated, dir };
    if (st === 'idle') return { pose: 'sleep', seated, dir };
    return { pose: 'sit', seated, dir };
  }
  if (s.kind === 'queue' || s.kind === 'queue_out') return { pose: st === 'needs_you' ? 'raise_hand' : 'stand', seated: false, dir };
  if (s.kind === 'meet') {
    // conversa em turnos: cada um fala um pouco
    const turn = Math.floor((t + (seed % 4000)) / 2600) % 3 === 0;
    return { pose: turn ? 'talk' : seated ? 'sit' : 'stand', seated, dir };
  }
  return { pose: s.pose ?? (seated ? 'sit' : 'stand'), held: s.held, seated, dir };
}

/** Anel de pixels no chão (seleção, destaque). */
function ring(ctx: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number, color: string): void {
  ctx.fillStyle = color;
  const n = Math.round(rx * 4);
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    ctx.fillRect(Math.round(x + Math.cos(a) * rx), Math.round(y + Math.sin(a) * ry), 1, 1);
  }
}

// ---------------------------------------------------------------- luz do dia/noite

function rgb(c: Rgb): string {
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

export function ambientFor(mode: DaylightMode, date = new Date()): Ambient {
  const hour = mode === 'day' ? FIXED_DAY_HOUR : mode === 'night' ? FIXED_NIGHT_HOUR : date.getHours() + date.getMinutes() / 60;
  return ambientAt(hour);
}

// ---------------------------------------------------------------- camada dinâmica

export interface Label {
  x: number;
  y: number;
  text: string;
  kind: 'tag' | 'bubble' | 'room' | 'alert';
  dot?: string;
  align?: 'left' | 'right';
  maxW?: number;
  /** Texto de agente fora do destaque: desenhado meio apagado. */
  dim?: boolean;
}

export interface HitBox {
  x: number;
  y: number;
  w: number;
  h: number;
  key: string;
}

export interface DynamicExtra {
  selected?: string | null;
  avatars?: Record<string, AvatarPref>;
  avatarId?: (a: Agent) => string;
  dragFrom?: string | null;
  mestre?: Agent;
  focus?: AgentState | null;
  teams?: Team[];
  daylight?: DaylightMode;
}

type Ent = { y: number; draw: () => void };

const ICON_STATE: Partial<Record<AgentState, IconName>> = { needs_you: 'alert', idle: 'zzz' };

export function drawDynamic(ctx: CanvasRenderingContext2D, m: OfficeMap, sim: Sim, agents: Agent[], f: number, hover: string | null, extra: DynamicExtra = {}): { labels: Label[]; hits: HitBox[] } {
  const t = f * 85;
  const now = new Date();
  const byKey = new Map(agents.map((a) => [a.key, a]));
  const labels: Label[] = [];
  const hits: HitBox[] = [];
  const focus = extra.focus ?? null;
  const teams = extra.teams ?? [];
  const amb = ambientFor(extra.daylight ?? 'auto', now);

  // ---- itens de parede animados (janela, relógio, quadro, TV)
  const meetingTeams = teams.filter((tm) => tm.phase === 'challenge' || tm.phase === 'synthesis');
  const anyRest = [...sim.actors.values()].some((a) => a.spot.kind === 'rest' && !a.path.length);
  for (const w of m.wallItems) {
    if (!DYNAMIC_WALL.has(w.kind)) continue;
    const s = wallSprite(w);
    if (!s) continue;
    const x = Math.round(w.cx - s.ax);
    const y = Math.round(w.baseY - s.ay);
    const rr = s.rects ?? {};
    const at = (r: { x: number; y: number; w: number; h: number }) => ({ x: x + r.x, y: y + r.y, w: r.w, h: r.h });
    if (w.kind === 'window' && rr.glass) drawWindowView(ctx, at(rr.glass), amb.hour, t, w.seed);
    ctx.drawImage(s.canvas, x, y);
    if (w.kind === 'clock' && rr.face) drawClock(ctx, at(rr.face), now);
    if (w.kind === 'whiteboard' && rr.board) {
      const tasks = w.board === 'team' ? teams.find((tm) => tm.id === w.teamId)?.tasks ?? [] : meetingTeams.flatMap((tm) => tm.tasks);
      drawBoard(ctx, at(rr.board), tasks.slice(0, 18).map((k) => ({ status: TASK_STATUS[k.status] })), t);
    }
    if (w.kind === 'tv' && rr.tv) {
      const mode: ScreenMode = w.tv === 'meeting' ? (meetingTeams.length ? 'chat' : 'off') : anyRest ? 'show' : 'standby';
      drawScreen(ctx, at(rr.tv), mode, t, w.seed);
    }
  }

  // ---- carros na rua
  const cars: { x: number; y: number; s: Sprite; flip: boolean }[] = [];
  const lanes = [
    { y: m.street.y + 18, dir: -1 },
    { y: m.street.y + 40, dir: 1 },
  ];
  for (let i = 0; i < 3; i++) {
    const lane = lanes[i % 2];
    const speed = 26 + ((i * 37) % 17);
    const span = m.w + 120;
    const pos = (((t / 1000) * speed + i * 211) % span + span) % span;
    const x = lane.dir > 0 ? pos - 60 : m.w + 60 - pos;
    const flip = lane.dir < 0;
    const s = carSprite(i * 2 + 1, flip);
    cars.push({ x, y: lane.y, s: { canvas: s.canvas, ax: s.ax, ay: s.ay }, flip });
  }
  for (const c of cars) ctx.drawImage(c.s.canvas, Math.round(c.x - c.s.canvas.width / 2), Math.round(c.y - c.s.canvas.height));

  // ---- móveis e personagens, por profundidade
  const ents: Ent[] = [];
  const deskOwnerAt = (key: string) => {
    const d = m.desks.get(key);
    const actor = sim.actors.get(key);
    return !!d && !!actor && !actor.path.length && Math.abs(actor.x - d.seat.x) < 1 && Math.abs(actor.y - d.seat.y) < 1;
  };
  const ringing = agents.some((a) => a.state === 'needs_you');
  const busy = agents.filter((a) => a.state === 'working').length;
  const screens: { x: number; y: number }[] = [];
  for (const it of m.furniture) {
    if (it.kind === 'server_rack') {
      ents.push({
        y: it.ay,
        draw: () => {
          const p = drawSprite(ctx, rackSprite(), it.ax, it.ay);
          for (let i = 0; i < 5; i++) {
            const on = (it.seed + i * 7 + f * (1 + Math.min(busy, 5))) % 7 < 3;
            ctx.fillStyle = on ? '#3ddc5a' : '#1d4a2a';
            ctx.fillRect(p.x + 3, p.y + 4 + i * 5, 1, 1);
            ctx.fillStyle = (it.seed + i + f) % 11 === 0 ? '#fbb315' : '#4a3a12';
            ctx.fillRect(p.x + 5, p.y + 4 + i * 5, 1, 1);
          }
        },
      });
      continue;
    }
    const kind = it.kind as FurnitureKind;
    let fs;
    try {
      fs = furnitureSprites(kind, it.variant, it.state ?? 0, { seed: it.seed });
    } catch {
      continue;
    }
    ents.push({
      y: it.ay,
      draw: () => {
        const p = drawSprite(ctx, fs.base, it.ax, it.ay);
        if (kind === 'desk' && fs.base.rects?.screen) {
          const r = fs.base.rects.screen;
          const a = it.owner ? byKey.get(it.owner) : undefined;
          const actor = it.owner ? sim.actors.get(it.owner) : undefined;
          const at = !!it.owner && deskOwnerAt(it.owner);
          let mode: ScreenMode = 'off';
          if (a && a.state !== 'ended') {
            if (a.state === 'needs_you') mode = 'alert';
            else if (a.state === 'waiting') mode = 'progress';
            else if (a.state === 'working') mode = at ? screenFor(a.activity) : 'standby';
            else mode = 'idle';
            if (actor?.errand && a.state === 'working') mode = 'standby';
          }
          drawScreen(ctx, { x: p.x + r.x, y: p.y + r.y, w: r.w, h: r.h }, mode, t, it.seed);
          if (mode !== 'off') screens.push({ x: p.x + r.x + r.w / 2, y: p.y + r.y + r.h / 2 });
        }
        if (kind === 'reception_desk') drawBell(ctx, m.bell.x, m.bell.y, ringing, f);
      },
    });
    if (fs.front) {
      const front = fs.front;
      ents.push({ y: it.ay + 0.5, draw: () => drawSprite(ctx, front, it.ax, it.ay) });
    }
  }

  // personagens
  const actors = [...sim.actors.values(), ...(sim.foreman ? [sim.foreman] : [])];
  const roomBubble = new Map<string, string>();
  {
    // um balão de atividade por sala por vez (revezando), para a sala não virar uma nuvem de texto
    const byRoom = new Map<string, Agent[]>();
    for (const a of agents) {
      if (a.state !== 'working' || !a.activity || !deskOwnerAt(a.key)) continue;
      const room = m.desks.get(a.key)!.room.id;
      if (!byRoom.has(room)) byRoom.set(room, []);
      byRoom.get(room)!.push(a);
    }
    for (const [room, list] of byRoom) roomBubble.set(room, list[Math.floor(Date.now() / 6000) % list.length].key);
  }
  for (const a of actors) {
    const isSub = a.key.startsWith('sub|');
    const ag = byKey.get(a.key);
    const st: AgentState = ag?.state ?? 'ended';
    const dim = !!focus && !a.npc && !isSub && st !== focus;
    const parked = !a.path.length;
    const seed = hash32(ag && extra.avatarId ? extra.avatarId(ag) : a.key);
    const pref = ag && extra.avatars && extra.avatarId ? extra.avatars[extra.avatarId(ag)] : undefined;
    const app = a.npc ? MESTRE : appearanceFor(seed, pref, isSub);
    const pz = poseOf(a, ag, t, seed);
    const depth = parked && a.spot.seated && a.spot.sortY !== undefined ? a.spot.sortY : a.y;
    ents.push({
      y: depth,
      draw: () => {
        const x = Math.round(a.x);
        const y = Math.round(a.y);
        if (!isSub && (hover === a.key || extra.selected === a.key || extra.dragFrom === a.key)) ring(ctx, x, y, 9, 3.5, extra.dragFrom === a.key ? '#9ad1ff' : extra.selected === a.key ? '#fbb315' : 'rgba(255,255,255,0.85)');
        if (focus && !a.npc && !isSub && st === focus) ring(ctx, x, y, f % 4 < 2 ? 10 : 12, f % 4 < 2 ? 4 : 5, STATE_META[focus].color);
        if (dim) ctx.globalAlpha = 0.35;
        const n = poseFrameCount(pz.pose);
        const frame = Math.floor((t + (seed % 997)) / poseFrameDuration(pz.pose)) % n;
        const sp = characterSprite({ appearance: app, dir: pz.dir, pose: pz.pose, frame, held: pz.held ?? 'none', seated: pz.seated });
        drawSprite(ctx, sp, x, y);
        // ícone acima da cabeça
        const icon: IconName | undefined = a.npc || isSub || !parked ? undefined : st === 'waiting' ? (Math.floor(t / 900) % 2 ? 'hourglass_flip' : 'hourglass') : ICON_STATE[st];
        if (icon && !(st === 'needs_you' && a.spot.kind === 'queue_out')) {
          const is = iconSprite(icon);
          const bob = Math.floor(t / 500) % 2;
          drawSprite(ctx, is, x + (icon === 'zzz' ? 9 : 0), y - (pz.seated ? 31 : 35) - bob);
        }
        ctx.globalAlpha = 1;
      },
    });

    // etiquetas e áreas clicáveis
    const headTop = a.y - (pz.seated ? 30 : 33);
    const below = parked && !!a.spot.tagBelow;
    const lift = parked ? a.spot.lift ?? 0 : 0;
    const tagY = below ? a.y + 9 : headTop - 1 - lift;
    const bubbleY = below ? headTop - 3 : tagY - 8;
    if (a.npc) {
      const me = extra.mestre;
      hits.push({ x: a.x - 9, y: a.y - 32, w: 18, h: 34, key: '__mestre' });
      labels.push({ x: a.x, y: headTop - 1, text: me ? 'Mestre de obras' : 'Mestre (toque o sino)', kind: 'tag', dot: me ? STATE_META[me.state].color : '#8b93a5' });
      if (a.bubbleUntil && Date.now() > a.bubbleUntil) {
        a.bubble = undefined;
        a.bubbleUntil = undefined;
      }
      const talk = a.bubble ?? (me?.state === 'working' && me.activity ? clip(me.activity, 40) : me?.state === 'needs_you' ? `! ${clip(me.stateDetail ?? 'precisa de você', 40)}` : undefined);
      if (talk) labels.push({ x: a.x, y: headTop - 9, text: talk, kind: me?.state === 'needs_you' && !a.bubble ? 'alert' : 'bubble' });
      continue;
    }
    if (isSub) {
      // ajudante: etiqueta com a tarefa e a cor do responsável; clicar abre o responsável
      const parentKey = a.key.split('|')[1] ?? '';
      const parent = byKey.get(parentKey);
      labels.push({ x: a.x, y: headTop - 1, text: clip(a.name ?? 'ajudante', 12), kind: 'tag', dot: parent ? STATE_META[parent.state].color : '#8b93a5', dim });
      if (parent && !a.leaving) hits.push({ x: a.x - 8, y: a.y - 30, w: 16, h: 32, key: parentKey });
      continue;
    }
    // quem está saindo (já encerrado ou sumido da lista) ainda mostra o nome até sumir
    if (!ag && !a.leaving) continue;
    if (ag && !a.leaving) hits.push({ x: a.x - 9, y: a.y - 31, w: 18, h: 33, key: a.key });
    const name = ag?.name ?? a.name ?? '';
    const maxName = parked && !below ? 12 : 18;
    labels.push({ x: a.x, y: tagY, text: clip(name, maxName), kind: 'tag', dot: STATE_META[st].color, dim });
    if (!ag || a.leaving) continue;
    // balão: recado levado até o colega > precisa de você > atividade (um por sala, ou de quem está em foco)
    const showActivity = st === 'working' && parked && a.spot.kind === 'desk' && ag.activity && (roomBubble.get(m.desks.get(a.key)?.room.id ?? '') === a.key || hover === a.key || extra.selected === a.key);
    if (a.bubble) labels.push({ x: a.x, y: bubbleY, text: a.bubble, kind: 'bubble', dim });
    else if (st === 'needs_you' && parked) labels.push({ x: a.x, y: bubbleY, text: `! ${clip(ag.stateDetail ?? 'Precisa de você', 46)}`, kind: 'alert', dim });
    else if (showActivity) labels.push({ x: a.x, y: bubbleY, text: `${activityIcon(ag.activity!)} ${clip(ag.activity!, 34)}`, kind: 'bubble', dim });
  }

  ents.sort((p, q) => p.y - q.y);
  for (const e of ents) e.draw();

  // ---- luz: multiplica pelo céu lá fora e pela lâmpada aqui dentro; halos à noite
  if (!isNeutral(amb)) drawLighting(ctx, m, amb, screens, cars, meetingTeams.length > 0, anyRest);

  // mesas também são clicáveis
  for (const [key, d] of m.desks) hits.push({ x: d.desk.ax - 16, y: d.desk.ay - 30, w: 32, h: 30, key });
  // sino da recepção e placas das salas ("falar com a sala")
  hits.push({ x: m.bell.x - 9, y: m.bell.y - 11, w: 18, h: 14, key: '__bell' });
  for (const room of m.rooms) hits.push({ x: room.x + 4, y: room.y, w: Math.min(room.w - 20, 150), h: 12, key: `__room:${room.title}` });
  for (const room of m.rooms) labels.push({ x: room.x + 10, y: room.y + 7, text: `${room.title.toUpperCase()} · ${room.agents.length}`, kind: 'room', align: 'left', maxW: room.w - 20 });
  for (const cr of m.common) labels.push({ x: cr.x + cr.w - 10, y: cr.y + 7, text: cr.title, kind: 'room', align: 'right' });
  return { labels, hits };
}

function drawLighting(
  ctx: CanvasRenderingContext2D,
  m: OfficeMap,
  amb: Ambient,
  screens: { x: number; y: number }[],
  cars: { x: number; y: number; s: Sprite; flip: boolean }[],
  meeting: boolean,
  rest: boolean,
): void {
  ctx.save();
  ctx.globalCompositeOperation = 'multiply';
  const fill = (r: Rect, c: Rgb) => {
    ctx.fillStyle = rgb(c);
    ctx.fillRect(r.x, r.y, r.w, r.h);
  };
  const b = m.bld;
  fill({ x: 0, y: 0, w: m.w, h: b.y }, amb.outside);
  fill({ x: 0, y: b.y, w: b.x, h: b.h }, amb.outside);
  fill({ x: b.x + b.w, y: b.y, w: m.w - b.x - b.w, h: b.h }, amb.outside);
  fill({ x: 0, y: b.y + b.h, w: m.w, h: m.h - b.y - b.h }, amb.outside);
  const lit = new Set<string>();
  for (const r of m.rooms) {
    const on = r.agents.some((a) => a.state !== 'ended');
    if (on) lit.add(r.id);
    fill(r, on ? amb.inside : amb.dim);
  }
  for (const c of m.corridors) fill(c, amb.inside);
  if (m.hall) fill({ x: m.hall.x, y: m.hall.y, w: m.hall.w, h: m.hall.h }, amb.inside);
  for (const c of m.common) {
    const on = c.kind === 'reception' || (c.kind === 'meeting' && meeting) || (c.kind === 'rest' && rest);
    if (on) lit.add(c.kind);
    fill(c, on ? amb.inside : amb.dim);
  }
  // halos (somam luz)
  ctx.globalCompositeOperation = 'lighter';
  const k = amb.night;
  const glow = (x: number, y: number, r: number, color: string, alpha: number) => {
    if (alpha <= 0.01) return;
    ctx.globalAlpha = alpha;
    ctx.drawImage(glowSprite(color), Math.round(x - r), Math.round(y - r), r * 2, r * 2);
  };
  for (const l of m.lamps) {
    if (l.area && l.area !== 'corr' && !lit.has(l.area)) continue;
    // a cúpula acesa e a poça de luz no chão
    glow(l.x, l.y, l.r, '#ffd98a', 0.6 * k);
    glow(l.x, l.base, l.r * 2.2, '#ffcf7a', 0.32 * k);
  }
  for (const s of screens) glow(s.x, s.y + 2, 16, '#7fb7ff', 0.28 * k);
  for (const c of cars) {
    const fx = c.flip ? c.x - 22 : c.x + 22;
    glow(fx, c.y - 6, 18, '#fff2c0', 0.45 * k);
  }
  ctx.restore();
}

// ---------------------------------------------------------------- etiquetas (resolução de tela)

/** Desenha os textos (tags, balões, placas) em resolução de tela, nítidos. */
export function drawLabels(ctx: CanvasRenderingContext2D, labels: Label[], S: number, dpr: number): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const fs = Math.max(10, Math.round(S * 3.6));
  // placas primeiro, depois as tags (de cima para baixo) e os balões por cima; quem cairia sobre outra
  // etiqueta desliza um pouco para cima ou para baixo
  const order = { room: 0, tag: 1, bubble: 2, alert: 2 } as const;
  const sorted = [...labels].sort((p, q) => order[p.kind] - order[q.kind] || p.y - q.y || p.x - q.x);
  const placed: { x0: number; y0: number; x1: number; y1: number }[] = [];
  const free = (x0: number, y0: number, x1: number, y1: number) => !placed.some((p) => x0 < p.x1 && x1 > p.x0 && y0 < p.y1 && y1 > p.y0);
  const settle = (x0: number, y0: number, w: number, h: number, steps: number[]): number => {
    for (const dy of steps) if (free(x0, y0 + dy, x0 + w, y0 + dy + h)) {
      placed.push({ x0, y0: y0 + dy, x1: x0 + w, y1: y0 + dy + h });
      return dy;
    }
    placed.push({ x0, y0, x1: x0 + w, y1: y0 + h });
    return 0;
  };
  for (const l of sorted) {
    ctx.globalAlpha = l.dim ? 0.35 : 1;
    const x = l.x * S;
    const y = l.y * S;
    if (l.kind === 'room') {
      ctx.font = `800 ${fs - 1}px ui-sans-serif, -apple-system, sans-serif`;
      let text = l.text;
      const max = l.maxW ? l.maxW * S - 16 : Infinity;
      while (text.length > 3 && ctx.measureText(text).width > max) text = text.slice(0, -2) + '…';
      const w = ctx.measureText(text).width + 16;
      const left = l.align === 'left' ? x : x - w;
      placed.push({ x0: left, y0: y - fs * 0.95, x1: left + w, y1: y + fs * 0.65 });
      ctx.fillStyle = 'rgba(38,42,54,0.92)';
      roundRect(ctx, left, y - fs * 0.95, w, fs * 1.6, 5);
      ctx.fillStyle = '#e8ebf1';
      ctx.textAlign = 'left';
      ctx.fillText(text, left + 8, y + fs * 0.22);
      continue;
    }
    ctx.font = `${l.kind === 'tag' ? 700 : 600} ${fs}px ui-sans-serif, -apple-system, sans-serif`;
    // Alinhamento à esquerda com a borda calculada aqui: no WebKit (app do Mac, Safari), textAlign 'center'
    // erra a posição de textos com emoji de seletor de variação (▶️ ✏️ ⚙️) e o texto sai do balão.
    ctx.textAlign = 'left';
    const tw = ctx.measureText(l.text).width;
    if (l.kind === 'tag') {
      const w = tw + (l.dot ? 26 : 14);
      const h = fs * 1.5;
      const st = h + 2;
      const y = l.y * S + settle(x - w / 2, l.y * S - h, w, h, [0, st, -st, 2 * st, -2 * st]);
      ctx.fillStyle = 'rgba(28,31,40,0.88)';
      roundRect(ctx, x - w / 2, y - h, w, h, h / 2);
      if (l.dot) {
        ctx.fillStyle = l.dot;
        ctx.beginPath();
        ctx.arc(x - w / 2 + 10, y - h / 2, fs * 0.3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = '#f1f3f7';
      ctx.fillText(l.text, x + (l.dot ? 6 : 0) - tw / 2, y - h / 2 + fs * 0.36);
    } else {
      const w = tw + 16;
      const h = fs * 1.6;
      const st = h + 8;
      const by = y - h - 4 + settle(x - w / 2, y - h - 4, w, h + 6, [0, -st, -2 * st]);
      ctx.fillStyle = l.kind === 'alert' ? '#fff1f1' : '#ffffff';
      roundRect(ctx, x - w / 2, by, w, h, 6);
      ctx.beginPath();
      ctx.moveTo(x - 5, by + h);
      ctx.lineTo(x + 5, by + h);
      ctx.lineTo(x, by + h + 6);
      ctx.fill();
      ctx.strokeStyle = l.kind === 'alert' ? '#dc3c3d' : 'rgba(40,48,66,0.35)';
      ctx.lineWidth = l.kind === 'alert' ? 1.5 : 1;
      ctx.beginPath();
      ctx.roundRect(x - w / 2, by, w, h, 6);
      ctx.stroke();
      ctx.fillStyle = l.kind === 'alert' ? '#9b1c1c' : '#1b1e27';
      ctx.fillText(l.text, x - tw / 2, by + h / 2 + fs * 0.36);
    }
  }
  ctx.globalAlpha = 1;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, rad: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, rad);
  ctx.fill();
}

