// "Chão de Fábrica": o prédio em tiles de 16 px, no estilo top-down 3/4 do módulo de arte (./arte).
//
//   gramado (topo)
//   ┌ salas de projeto/time (faixas) ─ parede norte com quadros, ilhas de mesas, porta embaixo
//   │ corredor (cimento) ─ plantas, bancos, luminárias; à esquerda, o hall quando há várias faixas
//   │ ... (outras faixas)
//   │ Recepção (balcão + sino, fila) · Reunião · Copa e descanso · Servidores
//   └ gramado, calçada, rua (carros), calçada
//
// Quem sai do prédio usa a porta oeste do último corredor e vai embora pela calçada.
// Tudo aqui é geometria e lógica (sem desenho): o desenho fica em ./desenho.ts.
import type { Agent } from '../../../shared/types.ts';
import { FURNITURE, TILE, roomTheme, type Dir, type FloorKind, type FurnitureKind, type HeldItem, type Pose, type RoomTheme } from './arte/index';
import { hash32 } from './arte/shared/hash';
import { PathFinder } from './arte/mundo/astar';
import { BLOCKED, FREE, SEAT, WalkGrid } from './arte/mundo/grid';
import type { ExteriorProp } from './arte/mundo/props';
import { THEME_COUNT } from './arte/theme';

export { TILE };
const T = TILE;

const EXT_T = 2; // gramado acima do prédio (tiles)
const HALL_TW = 3;
const CORR_TH = 4;
const COMMON_TH = 10;
const CELL_TW = 3; // mesa (2) + vão (1)
const ROW_TH = 3; // mesa, cadeira, passagem
const MAX_COLS = 4;
const ROOM_MIN_TW = 9;
/** Abaixo do prédio: gramado, calçada (2), rua (3), calçada, gramado. */
const BELOW_TH = 8;
/** Larguras mínimas (tiles) das áreas comuns e a fração da sobra que cada uma recebe. */
const COMMON_KINDS = ['reception', 'meeting', 'rest', 'servers'] as const;
const COMMON_MIN = [9, 8, 11, 4];
const COMMON_FRAC = [0.3, 0.24, 0.31, 0.15];
const COMMON_TITLE = { reception: 'RECEPÇÃO', meeting: 'REUNIÃO', rest: 'COPA E DESCANSO', servers: 'SERVIDORES' } as const;

// ---------------------------------------------------------------- modelo

export type SpotKind = 'desk' | 'side' | 'queue' | 'queue_out' | 'rest' | 'meet' | 'sub' | 'home' | 'free';

export interface Spot {
  /** Pés do personagem (px de mundo). */
  x: number;
  y: number;
  dir: Dir;
  kind: SpotKind;
  seated?: boolean;
  /** Profundidade de desenho (quem senta fica entre o assento e o encosto). */
  sortY?: number;
  /** Pose fixa do lugar (café, ping-pong...). Sem ela, a pose sai do estado do agente. */
  pose?: Pose;
  held?: HeldItem;
  /** Sobe a tag de nome (lugares lado a lado). */
  lift?: number;
  /** Tag de nome embaixo dos pés (sentado à mesa: em cima cobriria o monitor). */
  tagBelow?: boolean;
}

export interface FurnItem {
  kind: FurnitureKind | 'server_rack';
  variant?: string;
  seed: number;
  /** Âncora no mundo: centro inferior do footprint. */
  ax: number;
  ay: number;
  state?: number;
  /** Mesa de trabalho: dono (a tela segue o estado dele). */
  owner?: string;
  /** Área de quem acende a luz (luminária). */
  area?: string;
}

export interface WallItem {
  kind: FurnitureKind;
  variant?: string;
  seed: number;
  cx: number;
  /** Linha do rodapé (base da face da parede). */
  baseY: number;
  /** Quadro kanban: tarefas do time desta sala ('team') ou dos times em reunião ('meeting'). */
  board?: 'team' | 'meeting';
  teamId?: string;
  /** TV: 'meeting' (pauta) ou 'show' (programa, na copa). */
  tv?: 'meeting' | 'show';
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WorkRoom extends Rect {
  id: string;
  title: string;
  band: number;
  agents: Agent[];
  cols: number;
  rows: number;
  seed: number;
  theme: RoomTheme;
  teamId?: string;
  /** Passagem na parede sul (px). */
  door: { x: number; w: number };
}

export interface CommonRoom extends Rect {
  kind: (typeof COMMON_KINDS)[number];
  title: string;
  /** Passagem na parede norte (px). */
  door: { x: number; w: number };
}

export interface FloorPatch extends Rect {
  kind: FloorKind;
  seed: number;
  tint?: string;
  tint2?: string;
}

export interface RugPatch extends Rect {
  color: string;
  seed: number;
}

export interface DeskInfo {
  seat: Spot;
  /** Em pé ao lado da cadeira (o Mestre e quem leva recado param aqui). */
  side: Spot;
  /** Onde ficam os ajudantes (subagentes). */
  subs: Spot[];
  room: WorkRoom;
  desk: FurnItem;
}

export interface OfficeMap {
  w: number;
  h: number;
  /** O prédio (px). */
  bld: Rect;
  rooms: WorkRoom[];
  common: CommonRoom[];
  corridors: (Rect & { face?: boolean })[];
  hall: Rect | null;
  floors: FloorPatch[];
  rugs: RugPatch[];
  furniture: FurnItem[];
  wallItems: WallItem[];
  props: ExteriorProp[];
  /** Postes e luminárias que acendem à noite (px; centro da luz). */
  lamps: { x: number; y: number; base: number; r: number; area?: string }[];
  desks: Map<string, DeskInfo>;
  /** Fila do sino, dentro da Recepção (a da frente, mais perto do balcão, primeiro). */
  reception: Spot[];
  /** Ponto no corredor em frente à porta da Recepção: quem não cabe dentro espera ali. */
  receptionDoor: { x: number; y: number };
  /** Linha de espera no corredor (y e limites em x). */
  queueLine: { y: number; x0: number; x1: number };
  rest: Spot[];
  meeting: Spot[];
  foremanHome: Spot;
  bell: { x: number; y: number };
  /** Calçada (y dos pés) e rua (faixa). */
  sidewalk: { y0: number; y1: number };
  street: { y: number; h: number };
  /** Porta oeste do prédio e caminho até a calçada (px). */
  westDoor: { x: number; y: number; h: number };
  path: Rect;
  /** Onde quem vai embora some (fora do mapa, na calçada); quem chega aparece aqui. */
  exit: { x: number; y: number };
  grid: WalkGrid;
  finder: PathFinder;
}

export interface RoomInput {
  id: string;
  title: string;
  agents: Agent[];
}

// ---------------------------------------------------------------- construção

const PLANTS_TALL = ['palm', 'ficus', 'monstera', 'bonsai'] as const;
const PLANTS_SMALL = ['fern', 'succulent', 'flower'] as const;
const POSTERS = ['code', 'coffee', 'rocket', 'cat', 'bug', 'ship_it'] as const;
const BEANBAGS = ['red', 'blue', 'yellow', 'green'] as const;

const pickOf = <V,>(arr: readonly V[], n: number): V => arr[((n % arr.length) + arr.length) % arr.length];

/** Lugar sentado num assento cujo footprint começa no tile (tx, ty). `dx` desloca em px (cadeira sob mesa de 2 tiles). */
function seatAt(tx: number, ty: number, dir: Dir, kind: SpotKind, dx = 0, extra: Partial<Spot> = {}): Spot {
  const base = (ty + 1) * T;
  return { x: tx * T + T / 2 + dx, y: base - 3, dir, kind, seated: true, sortY: base + 0.25, ...extra };
}

/** Lugar em pé no tile (tx, ty). */
function standAt(tx: number, ty: number, dir: Dir, kind: SpotKind, extra: Partial<Spot> = {}): Spot {
  return { x: tx * T + T / 2, y: ty * T + 11, dir, kind, ...extra };
}

class Builder {
  furniture: FurnItem[] = [];
  wallItems: WallItem[] = [];
  floors: FloorPatch[] = [];
  rugs: RugPatch[] = [];
  props: ExteriorProp[] = [];
  lamps: { x: number; y: number; base: number; r: number; area?: string }[] = [];
  constructor(readonly grid: WalkGrid) {}

  /** Móvel de chão com o canto superior esquerdo do footprint no tile (tx, ty). */
  furn(kind: FurnitureKind | 'server_rack', tx: number, ty: number, o: { variant?: string; seed?: number; dx?: number; owner?: string; area?: string; state?: number } = {}): FurnItem {
    const fp = kind === 'server_rack' ? { w: 1, h: 1 } : FURNITURE[kind].footprint;
    const f: FurnItem = {
      kind,
      variant: o.variant,
      seed: o.seed ?? hash32(`${kind}:${tx}:${ty}`),
      ax: (tx + fp.w / 2) * T + (o.dx ?? 0),
      ay: (ty + fp.h) * T,
      owner: o.owner,
      area: o.area,
      state: o.state,
    };
    this.furniture.push(f);
    const def = kind === 'server_rack' ? { blocks: true, seat: false } : FURNITURE[kind];
    // cadeira deslocada meio tile ocupa os dois tiles que ela cobre
    const w = fp.w + (o.dx && o.dx % T ? 1 : 0);
    const v = def.seat ? SEAT : def.blocks ? BLOCKED : FREE;
    if (v !== FREE) this.grid.fill(tx, ty, w, fp.h, v);
    if (kind === 'floor_lamp') this.lamps.push({ x: f.ax, y: f.ay - 24, base: f.ay - 2, r: 22, area: o.area });
    return f;
  }

  /** Item de parede centrado em cx (px); a face da parede começa em faceY (px). */
  wall(kind: FurnitureKind, cx: number, faceY: number, o: Partial<WallItem> = {}): void {
    this.wallItems.push({ kind, seed: hash32(`${kind}:${cx}:${faceY}`), cx: Math.round(cx), baseY: faceY + 2 * T, ...o });
  }

  /** Itens de parede da direita para a esquerda, sem sair de [x0, x1) nem cobrir as passagens. */
  wallRow(items: { kind: FurnitureKind; o?: Partial<WallItem> }[], x0: number, x1: number, faceY: number, avoid: { x: number; w: number }[] = []): void {
    let cursor = x1;
    for (const it of items) {
      const w = FURNITURE[it.kind].footprint.w * T;
      let right = cursor;
      // pula as passagens (porta) que cruzariam o item
      for (let pass = 0; pass < avoid.length; pass++) for (const d of avoid) if (right - w < d.x + d.w + 4 && right > d.x - 4) right = d.x - 4;
      if (right - w < x0) break;
      this.wall(it.kind, right - w / 2, faceY, it.o);
      cursor = right - w - 8;
    }
  }
}

export function buildMap(input: RoomInput[], widthPx: number): OfficeMap {
  const availTW = Math.floor(widthPx / T);
  const ext = availTW >= 40 ? 2 : 1;
  const need = (r: RoomInput) => Math.max(ROOM_MIN_TW, Math.min(MAX_COLS, Math.max(1, r.agents.length)) * CELL_TW + 4);
  const commonMin = COMMON_MIN.reduce((s, n) => s + n, 0);
  let bw = Math.max(availTW - 2 * ext, commonMin);
  const multiGuess = input.reduce((s, r) => s + need(r), 0) > bw;
  bw = Math.max(bw, ...input.map((r) => need(r) + (multiGuess ? HALL_TW : 0)));

  // 1) faixas de salas que cabem na largura
  const bands: RoomInput[][] = [];
  const usable = (multi: boolean) => bw - (multi ? HALL_TW : 0);
  let cur: RoomInput[] = [];
  let curW = 0;
  for (const r of input) {
    const w = need(r);
    if (cur.length && curW + w > usable(multiGuess)) {
      bands.push(cur);
      cur = [];
      curW = 0;
    }
    cur.push(r);
    curW += w;
  }
  if (cur.length) bands.push(cur);
  const multi = bands.length > 1;
  const bx = ext;
  const by = EXT_T;
  const x0 = bx + (multi ? HALL_TW : 0);

  // 2) altura total para a grade
  const bandH = bands.map((band) => 4 + ROW_TH * Math.max(1, ...band.map((r) => Math.ceil(Math.max(1, r.agents.length) / Math.min(MAX_COLS, Math.max(1, r.agents.length))))));
  const emptyBuilding = !bands.length;
  const buildingTH = (emptyBuilding ? CORR_TH + 2 : bandH.reduce((s, h) => s + h + CORR_TH, 0)) + COMMON_TH;
  const tw = bw + 2 * ext;
  const th = by + buildingTH + BELOW_TH;
  const grid = new WalkGrid(tw, th);
  const b = new Builder(grid);

  // 3) salas e corredores
  const rooms: WorkRoom[] = [];
  const corridors: (Rect & { face?: boolean })[] = [];
  const desks = new Map<string, DeskInfo>();
  let ty = by;
  let prevTheme = -1;
  if (emptyBuilding) {
    corridors.push({ x: bx * T, y: ty * T, w: bw * T, h: (CORR_TH + 2) * T, face: true });
    grid.fill(bx + 1, ty + 2, bw - 2, CORR_TH, FREE);
    ty += CORR_TH + 2;
  }
  bands.forEach((band, bi) => {
    const needs = band.map(need);
    const total = needs.reduce((s, n) => s + n, 0);
    const extra = Math.max(0, usable(multi) - total);
    const rth = bandH[bi];
    let tx = x0;
    band.forEach((r, i) => {
      const share = Math.floor(extra / band.length);
      const rtw = needs[i] + (i === band.length - 1 ? extra - share * (band.length - 1) : share);
      const seed = hash32(r.id);
      let themeIdx = seed % THEME_COUNT;
      if (themeIdx === prevTheme) themeIdx = (themeIdx + 1) % THEME_COUNT;
      prevTheme = themeIdx;
      const room = layoutWorkRoom(b, desks, r, tx, ty, rtw, rth, bi, seed, roomTheme(themeIdx));
      rooms.push(room);
      tx += rtw;
    });
    ty += rth;
    corridors.push({ x: bx * T, y: ty * T, w: bw * T, h: CORR_TH * T });
    grid.fill(bx + 1, ty, bw - 2, CORR_TH, FREE);
    ty += CORR_TH;
  });
  const lastCorr = corridors[corridors.length - 1];
  const lastCorrTY = lastCorr.y / T + (lastCorr.face ? 2 : 0);
  // decoração dos corredores (fileira de cima, longe das portas)
  for (const c of corridors) {
    const cty = c.y / T + (c.face ? 2 : 0);
    const doors = rooms.filter((r) => r.y + r.h === c.y).map((r) => r.door);
    const near = (tx: number, w: number) => doors.some((d) => tx * T < d.x + d.w + T && (tx + w) * T > d.x - T) || (multi && tx < bx + HALL_TW + 1);
    const kinds: [FurnitureKind, number, string?][] = [
      ['plant_tall', 1],
      ['bench', 2],
      ['floor_lamp', 1],
      ['water_cooler', 1],
      ['plant_small', 1],
      ['bench', 2],
    ];
    let k = Math.floor(hash32(`corr:${c.y}`) % kinds.length);
    for (let tx = bx + 3; tx < bx + bw - 3; ) {
      const [kind, w] = kinds[k % kinds.length];
      if (near(tx, w)) {
        tx++;
        continue;
      }
      const v = kind === 'plant_tall' ? pickOf(PLANTS_TALL, tx) : kind === 'plant_small' ? pickOf(PLANTS_SMALL, tx) : undefined;
      b.furn(kind, tx, cty, { variant: v, area: 'corr' });
      k++;
      tx += w + 6;
    }
  }

  // 4) hall (corredor vertical à esquerda, quando há várias faixas)
  let hall: Rect | null = null;
  if (multi) {
    hall = { x: bx * T, y: by * T, w: HALL_TW * T, h: (lastCorrTY - by) * T };
    grid.fill(bx + 1, by + 2, HALL_TW - 1, lastCorrTY - by - 2, FREE);
    b.furn('plant_tall', bx + 1, by + 2, { variant: 'ficus' });
  }

  // 5) áreas comuns
  const cy = ty;
  const widths = COMMON_MIN.slice();
  const cExtra = bw - commonMin;
  let used = 0;
  widths.forEach((w, i) => {
    if (i < widths.length - 1) {
      widths[i] = w + Math.floor(cExtra * COMMON_FRAC[i]);
      used += widths[i];
    } else widths[i] = bw - used;
  });
  const common: CommonRoom[] = [];
  let cx = bx;
  COMMON_KINDS.forEach((kind, i) => {
    const w = widths[i];
    common.push({ kind, title: COMMON_TITLE[kind], x: cx * T, y: cy * T, w: w * T, h: COMMON_TH * T, door: { x: 0, w: 2 * T } });
    grid.fill(cx + 1, cy + 2, w - 2, COMMON_TH - 3, FREE);
    cx += w;
  });
  const corrWalkY = (lastCorrTY + 2) * T + 11;
  const rec = layoutReception(b, common[0]);
  const meeting = layoutMeeting(b, common[1]);
  const rest = layoutRest(b, common[2]);
  layoutServers(b, common[3]);
  for (const c of common) grid.fill(c.door.x / T, cy, c.door.w / T, 2, FREE);

  // 6) exterior: porta oeste, caminho, calçada, rua
  const bty1 = cy + COMMON_TH;
  const sideTY = bty1 + 1;
  grid.fill(bx, lastCorrTY + 1, 1, 2, FREE);
  const pathTX = bx - 1;
  grid.fill(pathTX, lastCorrTY + 1, 1, sideTY + 2 - (lastCorrTY + 1), FREE);
  grid.fill(0, sideTY, tw, 2, FREE);
  const path: Rect = { x: pathTX * T, y: (lastCorrTY + 1) * T, w: T, h: (sideTY - lastCorrTY - 1) * T };
  layoutExterior(b, { tw, th, bx, by, bw, bty1, ext, pathTX, doorTY: lastCorrTY + 1 });

  // pisos do prédio
  for (const r of rooms) b.floors.push({ kind: 'marble', x: r.x, y: r.y, w: r.w, h: r.h, seed: r.seed, tint: r.theme.carpet2 });
  for (const c of corridors) b.floors.push({ kind: 'concrete', x: c.x, y: c.y, w: c.w, h: c.h, seed: 7 });
  if (hall) b.floors.push({ kind: 'concrete', ...hall, seed: 7 });

  const m: OfficeMap = {
    w: tw * T,
    h: th * T,
    bld: { x: bx * T, y: by * T, w: bw * T, h: (bty1 - by) * T },
    rooms,
    common,
    corridors,
    hall,
    floors: b.floors,
    rugs: b.rugs,
    furniture: b.furniture,
    wallItems: b.wallItems,
    props: b.props,
    lamps: b.lamps,
    desks,
    reception: rec.queue,
    receptionDoor: { x: common[0].door.x + T, y: corrWalkY },
    queueLine: { y: (lastCorrTY + 3) * T + 9, x0: (bx + 1) * T + 8, x1: (bx + bw - 1) * T - 8 },
    rest,
    meeting,
    foremanHome: rec.home,
    bell: rec.bell,
    sidewalk: { y0: sideTY * T, y1: (sideTY + 2) * T },
    street: { y: (sideTY + 2) * T, h: 3 * T },
    westDoor: { x: bx * T, y: (lastCorrTY + 1) * T, h: 2 * T },
    path,
    exit: { x: -14, y: sideTY * T + 11 },
    grid,
    finder: new PathFinder(grid),
  };
  return m;
}

function layoutWorkRoom(b: Builder, desks: Map<string, DeskInfo>, r: RoomInput, tx: number, ty: number, tw: number, th: number, band: number, seed: number, theme: RoomTheme): WorkRoom {
  const n = r.agents.length;
  const cols = Math.min(MAX_COLS, Math.max(1, n));
  const rows = Math.ceil(Math.max(1, n) / cols);
  const teamId = r.id.startsWith('team:') ? r.id.slice(5) : undefined;
  const dcol = tx + Math.floor(tw / 2) - 1;
  const room: WorkRoom = {
    id: r.id,
    title: r.title,
    x: tx * T,
    y: ty * T,
    w: tw * T,
    h: th * T,
    band,
    agents: r.agents,
    cols,
    rows,
    seed,
    theme,
    teamId,
    door: { x: dcol * T, w: 2 * T },
  };
  const g = b.grid;
  g.fill(tx + 1, ty + 2, tw - 2, th - 3, FREE);
  g.fill(dcol, ty + th - 1, 2, 1, FREE);
  const area = r.id;

  // ilhas de mesas: mesa (monitor para a câmera), cadeira ao sul, passagem
  const sx = tx + 1 + Math.floor((tw - 2 - (CELL_TW * cols - 1)) / 2);
  b.rugs.push({ x: (sx - 1) * T + 8, y: (ty + 3) * T - 5, w: CELL_TW * cols * T, h: rows * ROW_TH * T - 6, color: theme.carpet, seed });
  r.agents.forEach((a, i) => {
    const c = i % cols;
    const rr = Math.floor(i / cols);
    const dtx = sx + CELL_TW * c;
    const dty = ty + 3 + ROW_TH * rr;
    const desk = b.furn('desk', dtx, dty, { variant: theme.deskVariant, seed: hash32(a.key), owner: a.key, area });
    b.furn('office_chair', dtx, dty + 1, { variant: theme.chairVariant, dx: T / 2, area });
    const seat = seatAt(dtx, dty + 1, 'up', 'desk', T / 2, { tagBelow: true });
    const side = standAt(dtx + 2, dty + 1, 'left', 'side');
    const subs: Spot[] = [
      standAt(dtx + 2, dty + 1, 'left', 'sub', { y: (dty + 1) * T + 9 }),
      standAt(dtx - 1, dty + 1, 'right', 'sub', { y: (dty + 1) * T + 9 }),
      standAt(dtx - 1, dty + 2, 'right', 'sub', { x: (dtx - 1) * T + 10 }),
      standAt(dtx + 2, dty + 2, 'left', 'sub', { x: (dtx + 2) * T + 6 }),
    ];
    desks.set(a.key, { seat, side, subs, room, desk });
  });

  // apoio junto à parede norte (os quadros da parede desviam dos móveis altos) e nos cantos
  const rowTop = ty + 2;
  const tall: { x: number; w: number }[] = [];
  if (tw >= 10) {
    b.furn('bookshelf', tx + 1, rowTop, { seed });
    tall.push({ x: (tx + 1) * T, w: 2 * T });
  }
  b.furn('plant_tall', tx + tw - 2, rowTop, { variant: pickOf(PLANTS_TALL, seed) });
  tall.push({ x: (tx + tw - 2) * T, w: T });
  if (tw >= 12) {
    b.furn('binder_shelf', tx + tw - 3, rowTop);
    tall.push({ x: (tx + tw - 3) * T, w: T });
  }
  if (tw >= 14) b.furn('filing_cabinet', tx + tw - 4, rowTop);
  b.furn('plant_small', tx + 1, ty + th - 2, { variant: pickOf(PLANTS_SMALL, seed >> 3) });
  if (th > 7) b.furn('floor_lamp', tx + tw - 2, ty + th - 2, { area });
  else b.furn('trash_bin', tx + tw - 2, ty + th - 2);

  // parede norte: janelas (fachada do prédio), relógio, quadro do time, pôster
  const faceY = ty * T;
  const items: { kind: FurnitureKind; o?: Partial<WallItem> }[] = [];
  if (band === 0) items.push({ kind: 'window' });
  items.push({ kind: 'clock' });
  if (teamId) items.push({ kind: 'whiteboard', o: { board: 'team', teamId } });
  else items.push({ kind: 'painting' });
  if (band === 0 && tw >= 12) items.push({ kind: 'window' });
  items.push({ kind: 'poster', o: { variant: pickOf(POSTERS, seed >> 5) } });
  if (tw >= 15) items.push({ kind: 'shelf_wall' });
  b.wallRow(items, (tx + 1) * T, (tx + tw - 1) * T - 4, faceY, tall);
  return room;
}

function layoutReception(b: Builder, room: CommonRoom): { queue: Spot[]; home: Spot; bell: { x: number; y: number } } {
  const tx = room.x / T;
  const ty = room.y / T;
  const tw = room.w / T;
  const dcol = tx + 2;
  room.door = { x: dcol * T, w: 2 * T };
  const ccol = tx + Math.max(4, Math.floor((tw - 3) / 2) + 1);
  b.floors.push({ kind: 'marble', ...rectOf(room), seed: 11 });
  b.rugs.push({ x: (tx + 1) * T + 8, y: (ty + 5) * T - 3, w: (tw - 3) * T, h: 4 * T, color: '#6f86bf', seed: 11 });
  b.furn('reception_desk', ccol, ty + 4);
  b.furn('plant_tall', tx + 1, ty + 2, { variant: 'monstera' });
  b.furn('plant_tall', tx + tw - 2, ty + 2, { variant: 'palm' });
  if (tw >= 11) b.furn('water_cooler', tx + tw - 3, ty + 2);
  b.wall('door_frame', (dcol + 1) * T, ty * T);
  b.wallRow([{ kind: 'clock' }, { kind: 'painting' }], (dcol + 2) * T + 8, (tx + tw - 1) * T - 4, ty * T);
  const bell = { x: (ccol + 1.5) * T + 9, y: (ty + 4) * T + 3 };
  const home = standAt(ccol + 1, ty + 3, 'down', 'home', { x: (ccol + 1.5) * T });
  // fila do sino: 2 fileiras de colunas centradas no balcão, com folga para o nome embaixo dos pés
  const QUEUE_COL_W = 20;
  const centerX = (ccol + 1.5) * T;
  const recCols = Math.max(3, Math.min(7, Math.floor(((tw - 2) * T - 16) / QUEUE_COL_W)));
  const queue: Spot[] = [];
  const minX = (tx + 1) * T + 8;
  const maxX = (tx + tw - 1) * T - 8;
  const startX = Math.max(minX, Math.min(centerX - ((recCols - 1) / 2) * QUEUE_COL_W, maxX - (recCols - 1) * QUEUE_COL_W));
  for (const row of [5, 7])
    for (let k = 0; k < recCols; k++)
      queue.push({ x: startX + k * QUEUE_COL_W, y: (ty + row) * T + 9 + (row === 7 ? 6 : 0), dir: 'up', kind: 'queue', tagBelow: true });
  queue.sort((p, q) => p.y - q.y || Math.abs(p.x - bell.x) - Math.abs(q.x - bell.x));
  return { queue, home, bell };
}

function layoutMeeting(b: Builder, room: CommonRoom): Spot[] {
  const tx = room.x / T;
  const ty = room.y / T;
  const tw = room.w / T;
  const dcol = tx + tw - 3;
  room.door = { x: dcol * T, w: 2 * T };
  b.floors.push({ kind: 'carpet', ...rectOf(room), seed: 12, tint: '#c9c1dc', tint2: '#bdb3d4' });
  b.wall('door_frame', (dcol + 1) * T, ty * T);
  const nT = tw >= 13 ? 2 : 1;
  const total = nT * 3 + (nT - 1);
  const t0 = tx + Math.max(2, Math.floor((tw - total) / 2));
  b.rugs.push({ x: (t0 - 1) * T, y: (ty + 3) * T - 4, w: (total + 2) * T, h: 4 * T + 8, color: '#8d7fc0', seed: 12 });
  const north: Spot[] = [];
  const south: Spot[] = [];
  for (let k = 0; k < nT; k++) {
    const mx = t0 + k * 4;
    b.furn('meeting_table', mx, ty + 4);
    for (let i = 0; i < 3; i++) {
      b.furn('office_chair_front', mx + i, ty + 3, { variant: 'gray' });
      north.push(seatAt(mx + i, ty + 3, 'down', 'meet', 0, { lift: (i % 2) * 11 }));
      b.furn('office_chair', mx + i, ty + 6, { variant: 'gray' });
      south.push(seatAt(mx + i, ty + 6, 'up', 'meet', 0, { tagBelow: true }));
    }
  }
  b.furn('plant_tall', tx + 1, ty + 2, { variant: 'ficus' });
  b.furn('floor_lamp', tx + 1, ty + 8, { area: 'meeting' });
  b.furn('plant_small', tx + tw - 2, ty + 8, { variant: 'succulent' });
  // quadro com a pauta (tarefas dos times em reunião) perto da porta; TV mais à esquerda, se couber
  b.wallRow([{ kind: 'whiteboard', o: { board: 'meeting' } }, { kind: 'tv', o: { tv: 'meeting' } }], (tx + 1) * T + 12, dcol * T - 4, ty * T);
  // quem não cabe nas cadeiras fica em pé atrás
  const stand: Spot[] = [];
  for (let i = 0; i < tw - 4; i++) stand.push(standAt(tx + 2 + i, ty + 8, 'up', 'meet', { lift: (i % 2) * 11 }));
  // alterna norte/sul para a mesa encher dos dois lados
  const out: Spot[] = [];
  for (let i = 0; i < Math.max(north.length, south.length); i++) {
    if (north[i]) out.push(north[i]);
    if (south[i]) out.push(south[i]);
  }
  return [...out, ...stand];
}

function layoutRest(b: Builder, room: CommonRoom): Spot[] {
  const tx = room.x / T;
  const ty = room.y / T;
  const tw = room.w / T;
  const dcol = tx + 4;
  room.door = { x: dcol * T, w: 2 * T };
  // copa (azulejo xadrez) à esquerda, lounge (madeira) à direita
  b.floors.push({ kind: 'tile_check', x: room.x, y: room.y, w: 4 * T, h: room.h, seed: 13 });
  b.floors.push({ kind: 'wood', x: room.x + 4 * T, y: room.y, w: room.w - 4 * T, h: room.h, seed: 13 });
  b.wall('door_frame', (dcol + 1) * T, ty * T);
  // bancada da copa
  b.furn('counter_sink', tx + 1, ty + 2);
  b.furn('coffee_machine', tx + 2, ty + 2, { state: 1 });
  b.furn('fridge', tx + 3, ty + 2);
  b.furn('vending_machine', tx + tw - 2, ty + 2);
  b.wall('shelf_wall', (tx + 2.5) * T, ty * T);
  // mesinhas de café
  const spots: { s: Spot; prio: number }[] = [];
  for (const [row, prio] of [
    [5, 3],
    [7, 5],
  ] as const) {
    b.furn('cafe_table', tx + 2, ty + row);
    b.furn('cafe_chair', tx + 1, ty + row, { variant: 'right' });
    b.furn('cafe_chair', tx + 3, ty + row, { variant: 'left' });
    spots.push({ s: seatAt(tx + 1, ty + row, 'right', 'rest', 0, { held: 'coffee', tagBelow: true }), prio });
    spots.push({ s: seatAt(tx + 3, ty + row, 'left', 'rest', 0, { held: 'phone', tagBelow: true }), prio });
  }
  // lounge: sofá virado para a câmera, mesa de centro, poltronas, puffs e a TV na parede
  const lx = tx + 6;
  b.rugs.push({ x: (lx - 1) * T + 4, y: (ty + 4) * T + 6, w: 5 * T - 8, h: 3 * T + 4, color: '#c98a4a', seed: 13 });
  b.furn('sofa', lx, ty + 4, { variant: 'down' });
  for (let i = 0; i < 3; i++) spots.push({ s: seatAt(lx + i, ty + 4, 'down', 'rest', 0, { pose: i === 1 ? 'sleep' : 'sit', held: i === 1 ? undefined : 'phone', tagBelow: true }), prio: 0 });
  b.furn('coffee_table', lx, ty + 6, { dx: T / 2 });
  b.furn('armchair', lx - 1, ty + 6, { variant: 'right' });
  spots.push({ s: seatAt(lx - 1, ty + 6, 'right', 'rest', 0, { pose: 'read', held: 'book', tagBelow: true }), prio: 1 });
  if (lx + 3 <= tx + tw - 2) {
    b.furn('armchair', lx + 3, ty + 6, { variant: 'left' });
    spots.push({ s: seatAt(lx + 3, ty + 6, 'left', 'rest', 0, { pose: 'sleep', tagBelow: true }), prio: 1 });
  }
  b.furn('beanbag', lx, ty + 8, { variant: pickOf(BEANBAGS, 1) });
  spots.push({ s: seatAt(lx, ty + 8, 'up', 'rest', 0, { pose: 'sleep', tagBelow: true }), prio: 2 });
  b.furn('beanbag', lx + 2, ty + 8, { variant: pickOf(BEANBAGS, 2) });
  spots.push({ s: seatAt(lx + 2, ty + 8, 'up', 'rest', 0, { pose: 'sit', held: 'phone', tagBelow: true }), prio: 2 });
  b.wall('tv', (lx + 1.5) * T, ty * T, { tv: 'show' });
  // em pé na copa, com café ou água
  spots.push({ s: standAt(tx + 1, ty + 3, 'down', 'rest', { pose: 'drink', held: 'coffee' }), prio: 4 });
  spots.push({ s: standAt(tx + 3, ty + 3, 'down', 'rest', { pose: 'drink', held: 'water', lift: 11 }), prio: 4 });
  // salas largas: fliperama e ping-pong
  const rx = tx + tw - 2;
  if (tw >= 15) {
    b.furn('arcade', rx - 1, ty + 2);
    spots.push({ s: standAt(rx - 1, ty + 3, 'up', 'rest', { pose: 'game', held: 'controller' }), prio: 4 });
  } else if (tw >= 13) b.furn('plant_tall', rx - 1, ty + 2, { variant: 'monstera' });
  if (tw >= 18) {
    const px = tx + tw - 6;
    b.furn('pingpong_table', px, ty + 5);
    spots.push({ s: standAt(px - 1, ty + 6, 'right', 'rest', { pose: 'play', held: 'paddle', tagBelow: true }), prio: 1 });
    spots.push({ s: standAt(px + 3, ty + 6, 'left', 'rest', { pose: 'play', held: 'paddle', tagBelow: true }), prio: 1 });
  } else b.furn('floor_lamp', tx + tw - 2, ty + 8, { area: 'rest' });
  // sobrando gente: em pé pelo lounge
  const extra: Spot[] = [];
  for (let i = 0; i < 4 && lx + i <= tx + tw - 2; i++) extra.push(standAt(lx + i, ty + 3, 'down', 'rest', { pose: 'stand', held: 'phone', lift: (i % 2) * 11 }));
  for (let i = 1; i <= 3; i++) extra.push(standAt(tx + i, ty + 8, 'up', 'rest', { pose: 'stand', held: i === 2 ? 'coffee' : 'phone', lift: (i % 2) * 11 }));
  return [...spots.sort((p, q) => p.prio - q.prio).map((p) => p.s), ...extra];
}

function layoutServers(b: Builder, room: CommonRoom): void {
  const tx = room.x / T;
  const ty = room.y / T;
  const tw = room.w / T;
  const dcol = tx + Math.max(1, Math.floor(tw / 2) - 1);
  room.door = { x: dcol * T, w: 2 * T };
  b.floors.push({ kind: 'tile_white', ...rectOf(room), seed: 14 });
  b.wall('door_frame', (dcol + 1) * T, ty * T);
  for (const row of [3, 6])
    for (let i = tx + 1; i < tx + tw - 1; i++) b.furn('server_rack', i, ty + row, { seed: hash32(`rack:${i}:${row}`) });
  b.furn('plant_small', tx + tw - 2, ty + 8, { variant: 'fern' });
}

function layoutExterior(b: Builder, g: { tw: number; th: number; bx: number; by: number; bw: number; bty1: number; ext: number; pathTX: number; doorTY: number }): void {
  const { tw, th, bx, by, bw, bty1, ext, pathTX, doorTY } = g;
  // o gramado e a rua vêm antes dos pisos do prédio
  b.floors.unshift(
    { kind: 'grass', x: 0, y: 0, w: tw * T, h: th * T, seed: 3 },
    { kind: 'sidewalk', x: pathTX * T, y: doorTY * T, w: T, h: (bty1 + 1 - doorTY) * T, seed: 4 },
    { kind: 'sidewalk', x: 0, y: (bty1 + 1) * T, w: tw * T, h: 2 * T, seed: 4 },
    { kind: 'street', x: 0, y: (bty1 + 3) * T, w: tw * T, h: 3 * T, seed: 5 },
    { kind: 'sidewalk', x: 0, y: (bty1 + 6) * T, w: tw * T, h: T, seed: 4 },
  );
  const prop = (kind: ExteriorProp['kind'], x: number, y: number) => b.props.push({ kind, x: Math.round(x), y: Math.round(y), seed: hash32(`${kind}:${x}:${y}`) });
  // topo: cerca viva e flores encostadas na fachada
  for (let x = T; x < tw * T - T; x += 3 * T) prop(((x / T) | 0) % 9 === 1 ? 'flowers' : 'bush', x + 8, by * T - 2);
  // laterais: arbustos à esquerda (o caminho passa ali), árvores à direita
  const rightX = (bx + bw) * T + (ext * T) / 2;
  for (let y = (by + 3) * T; y < bty1 * T; y += 3 * T) {
    prop(ext >= 2 ? 'pine' : 'bush', rightX, y);
    if (y < doorTY * T - T) prop('bush', (pathTX + 0.5) * T, y);
    else if (ext >= 2) prop('flowers', T / 2, y);
  }
  // gramado da frente: postes e arbustos; do outro lado da rua, cerca viva
  for (let x = 3 * T; x < tw * T - T; x += 8 * T) {
    prop('lamp', x, (bty1 + 1) * T - 1);
    b.lamps.push({ x, y: (bty1 + 1) * T - 31, base: (bty1 + 1) * T + 6, r: 26 });
    prop('bush', x + 4 * T, (bty1 + 1) * T - 2);
  }
  for (let x = T; x < tw * T; x += 2 * T) prop(((x / T) | 0) % 7 === 3 ? 'flowers' : 'hedge', x, th * T - 2);
}

function rectOf(r: Rect): Rect {
  return { x: r.x, y: r.y, w: r.w, h: r.h };
}

// ---------------------------------------------------------------- caminhos (A* na grade de tiles)

const pathBuf: number[] = [];

/** Caminho de `from` até `to` pelos tiles livres; termina exatamente em `to`. */
export function route(m: OfficeMap, from: { x: number; y: number }, to: { x: number; y: number }): { x: number; y: number }[] {
  const g = m.grid;
  const cl = (v: number, n: number) => Math.max(0, Math.min(n - 1, v));
  const sx = cl(Math.floor(from.x / T), g.w);
  const sy = cl(Math.floor(from.y / T), g.h);
  let gx = cl(Math.floor(to.x / T), g.w);
  let gy = cl(Math.floor(to.y / T), g.h);
  if (!g.walkable(gx, gy)) {
    const nw = g.nearestWalkable(gx, gy, 4);
    if (!nw) return [to];
    gx = nw.x;
    gy = nw.y;
  }
  if (!m.finder.find(sx, sy, gx, gy, pathBuf)) return [to];
  const pts: { x: number; y: number }[] = [];
  for (let i = 0; i < pathBuf.length; i += 2) pts.push({ x: pathBuf[i] * T + T / 2, y: pathBuf[i + 1] * T + 11 });
  // só as curvas (trajetos em "L"), sem os pontos colineares
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = out.length ? out[out.length - 1] : { x: sx * T + T / 2, y: sy * T + 11 };
    const c = pts[i + 1];
    if (c && ((a.x === pts[i].x && pts[i].x === c.x) || (a.y === pts[i].y && pts[i].y === c.y))) continue;
    out.push(pts[i]);
  }
  if (out.length) out.pop();
  out.push(to);
  return out;
}
