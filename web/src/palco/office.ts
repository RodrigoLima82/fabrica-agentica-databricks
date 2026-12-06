// "Chão de Fábrica": ponto de entrada do palco. O mapa (geometria, móveis, caminhos) fica em ./mapa.ts,
// a simulação dos personagens em ./sim.ts e o desenho em ./desenho.ts, sobre o módulo de arte em ./arte
// (pixel art procedural adaptada do Habblaud, licença MIT; ver ./arte/NOTICE.md).
export { TILE, buildMap, route, type OfficeMap, type RoomInput, type Spot, type WorkRoom, type CommonRoom } from './mapa';
export { Sim, type Actor, type ForemanTask, type SyncOptions } from './sim';
export { HAIR, SKIN, SHIRTS, HAIR_STYLES, ambientFor, drawDynamic, drawLabels, renderBackground, type AvatarPref, type DynamicExtra, type HitBox, type Label } from './desenho';
export type { DaylightMode } from './arte/mundo/daylight';
export type { HairStyle } from './arte/index';
