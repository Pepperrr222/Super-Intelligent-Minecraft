import type { GridPoint } from '../building/placement.js';
import type { SurroundingsSummary } from '../surroundings.js';

import type { PlayerLookTarget } from '../observation.js';

type Point = GridPoint;
export type NearbyDrop = { name: string; at: number; position: Point };
export type PlayerDetails = {
  yaw?: number; pitch?: number; health?: number; heldItem?: string;
  lookTarget?: PlayerLookTarget; recentDrop?: NearbyDrop;
};
type Clock = () => number;
const FIVE_MINUTES = 300_000;
const dim = (name: string) => name.replace(/^minecraft:/, '');
const sector = (n: number) => Math.floor(n / 16);
const sectorKey = (d: string, p: Point) => [dim(d), sector(p.x), sector(p.z)].join(':');
const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const valid = (p?: Point): p is Point => !!p && [p.x, p.y, p.z].every(Number.isFinite);
const grid = (p: Point) => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
const round = (v: number) => Math.round(v * 100) / 100;
const directions = [
  ['north', 0, -1], ['east', 1, 0], ['south', 0, 1], ['west', -1, 0],
  ['north_east', 1, -1], ['south_east', 1, 1], ['south_west', -1, 1], ['north_west', -1, -1],
] as const;

type Entity = Pick<PlayerDetails, 'lookTarget' | 'recentDrop'> & {
  name?: string; type?: string; entityKind?: string; username?: string; position?: Point;
  velocity?: Point; yaw?: number; pitch?: number; health?: number;
  heldItem?: string | { name?: string; food?: boolean; block?: boolean } | null;
};
export interface WorldObservation {
  position: Point; dimension: string; biome?: string; entities?: readonly Entity[];
  surroundings?: Partial<SurroundingsSummary>;
  resourceBlocks?: readonly (string | { name: string; position?: Point })[];
  chestCount?: number;
  blockUpdates?: readonly Point[];
}
export interface SectorRecord {
  dimension: string; sectorX: number; sectorZ: number; observedAt: number; biome?: string;
  resources: string[]; animals: string[]; chestCount?: number; exhaustedUntil: Record<string, number>;
}
const animal = /^(cow|sheep|chicken|pig|rabbit|horse|donkey|wolf|cat|goat|fox|salmon|cod|mooshroom|squid|camel|llama|polar_bear|bee|turtle|panda|armadillo|axolotl)$/;
const names = (values: string[]) => [...new Set(values.filter(Boolean).map(x => x.slice(0, 64)))].slice(0, 48);

export class SectorMap {
  private sectors = new Map<string, SectorRecord>();
  private currentDimension = 'overworld';
  constructor(private readonly now: Clock = Date.now) {}

  private put(s: SectorRecord) {
    const key = [s.dimension, s.sectorX, s.sectorZ].join(':');
    this.sectors.delete(key);
    this.sectors.set(key, s);
    if (this.sectors.size > 128) this.sectors.delete(this.sectors.keys().next().value!);
  }

  private get(d: string, p: Point): SectorRecord {
    const key = sectorKey(d, p);
    const s = this.sectors.get(key) ?? {
      dimension: dim(d), sectorX: sector(p.x), sectorZ: sector(p.z), observedAt: this.now(),
      resources: [], animals: [], exhaustedUntil: {},
    };
    this.put(s);
    return s;
  }

  recordObservation(s: WorldObservation) {
    if (!valid(s.position)) return;
    this.currentDimension = dim(s.dimension);
    const rec = this.get(s.dimension, s.position);
    rec.observedAt = this.now();
    if (s.biome) rec.biome = s.biome;
    const same = (p?: Point) => !p || sectorKey(s.dimension, p) === sectorKey(s.dimension, s.position);
    const terrain = s.surroundings?.terrain;
    const resources = [
      ...(s.resourceBlocks ?? []).filter(b => typeof b === 'string' || same(b.position)).map(b => typeof b === 'string' ? b : b.name),
      ...(terrain?.trees ?? []).map(t => t.type),
      ...(terrain?.exposedStoneAndOres ?? []).map(o => o.name),
    ];
    rec.resources = names([...resources, ...rec.resources]);
    rec.animals = names([...(s.entities ?? []).filter(e => e.name && same(e.position)
      && (animal.test(e.name) || e.type === 'animal' || e.entityKind === 'animal')).map(e => e.name!), ...rec.animals]);
    const facilities = [...(s.surroundings?.standaloneFacilities ?? []),
      ...(s.surroundings?.structures ?? []).flatMap(str => str.facilities)];
    if (s.chestCount !== undefined) rec.chestCount = s.chestCount;
    else if (s.surroundings) rec.chestCount = new Set(facilities.filter(f => /^(chest|trapped_chest)$/.test(f.name)
      && same(f.position)).map(f => JSON.stringify(grid(f.position)))).size;
  }

  markResourceExhausted(dimension: string, pos: Point, resource: string) {
    const s = this.get(dimension, pos);
    s.exhaustedUntil = Object.fromEntries([...Object.entries(s.exhaustedUntil)
      .filter(([key, until]) => key !== resource && until > this.now()).slice(-31), [resource, this.now() + FIVE_MINUTES]]);
  }

  isSectorExhausted(dimension: string, pos: Point, resource: string) {
    const rec = this.sectors.get(sectorKey(dimension, pos));
    return !!rec && rec.exhaustedUntil[resource] > this.now();
  }

  suggestUnexploredDirection(pos: Point, resource: string, dimension = this.currentDimension) {
    // If all neighbours are exhausted, search a wider ring rather than returning the origin.
    for (let ring = 1; ring <= 16; ring++) {
      const candidates = directions.map(([direction, dx, dz]) => {
        const target = { x: (sector(pos.x) + dx * ring) * 16 + 8, y: pos.y, z: (sector(pos.z) + dz * ring) * 16 + 8 };
        const known = this.sectors.get(sectorKey(dimension, target));
        return { direction, target, unexplored: !known, lastSeen: known?.observedAt ?? -1 };
      }).filter(c => !this.isSectorExhausted(dimension, c.target, resource));
      if (candidates.length) return candidates.sort((a, b) => a.lastSeen - b.lastSeen || dist(pos, a.target) - dist(pos, b.target))[0];
    }
    return undefined;
  }

  lookup(dimension: string, pos: Point) {
    const s = this.sectors.get(sectorKey(dimension, pos));
    if (!s) return;
    this.put(s);
    return structuredClone(s);
  }

  snapshot() {
    return structuredClone({ currentDimension: this.currentDimension, sectors: [...this.sectors.values()] });
  }
  restore(state: ReturnType<SectorMap['snapshot']>) {
    this.sectors.clear();
    this.currentDimension = state.currentDimension;
    for (const s of structuredClone(state.sectors.slice(-128))) this.put(s);
  }
}

export interface SpatialHotspot {
  dimension: string; position: Point; kind: string; reason: string; expiresAt: number;
}
export class SpatialFailureHotspots {
  private entries: SpatialHotspot[] = [];
  constructor(private readonly now: Clock = Date.now) {}
  private prune() { this.entries = this.entries.filter(h => h.expiresAt > this.now()); }

  recordSpatialFailure(dimension: string, pos: Point, kind: string, reason: string) {
    this.prune();
    const position = grid(pos);
    this.entries = this.entries.filter(h => h.dimension !== dim(dimension) || h.kind !== kind || dist(h.position, position) !== 0);
    this.entries.push({ dimension: dim(dimension), position, kind, reason: reason.slice(0, 120), expiresAt: this.now() + FIVE_MINUTES });
    if (this.entries.length > 64) this.entries.shift();
  }
  invalidateNear(dimension: string, pos: Point, radius = 3) {
    this.entries = this.entries.filter(h => h.dimension !== dim(dimension) || dist(h.position, pos) > radius);
  }
  isHotspot(dimension: string, pos: Point, kind?: string) {
    this.prune();
    return this.entries.some(h => h.dimension === dim(dimension) && (!kind || h.kind === kind) && !dist(h.position, grid(pos)));
  }
  getNearbyHotspots(dimension: string, pos: Point, radius = 12) {
    this.prune();
    return structuredClone(this.entries.filter(h => h.dimension === dim(dimension) && dist(h.position, pos) <= radius)
      .sort((a, b) => dist(a.position, pos) - dist(b.position, pos)));
  }
  snapshot() { this.prune(); return structuredClone(this.entries); }
  restore(state: SpatialHotspot[]) { this.entries = structuredClone(state.slice(-64)); this.prune(); }
}

export interface PlayerContext extends Pick<PlayerDetails, 'lookTarget' | 'recentDrop'> {
  name: string; position: Point; distance: number;
  trend: 'approaching' | 'moving_away' | 'stationary' | 'unknown';
  speed?: number; yaw?: number; pitch?: number; heldItem?: string; lowHealth?: boolean;
  activity: 'building' | 'tool' | 'weapon' | 'food' | 'empty' | 'unknown';
}

function activity(item: Entity['heldItem']): PlayerContext['activity'] {
  if (item === null) return 'empty';
  const name = typeof item === 'string' ? item : item?.name;
  if (!name) return 'unknown';
  if (/sword|bow|trident|mace/.test(name)) return 'weapon';
  if (/pickaxe|shovel|_axe|_hoe|shears|fishing_rod/.test(name)) return 'tool';
  if ((typeof item === 'object' && item?.food) || /bread|apple|cooked_|carrot|potato|berries|beef/.test(name)) return 'food';
  if ((typeof item === 'object' && item?.block) || /planks|_log|stone|dirt|brick|glass|slab|stairs|concrete|wool/.test(name)) return 'building';
  return 'unknown';
}

export class PlayerActivityTracker {
  private previous?: { dimension: string; player: PlayerContext };
  constructor(private readonly authorized: readonly string[] = [], private readonly now: Clock = Date.now) {}

  recordObservation(s: WorldObservation, primary?: string): PlayerContext | undefined {
    const allowed = this.authorized.map(x => x.toLowerCase());
    const owner = primary?.toLowerCase() ?? allowed[0];
    const players = (s.entities ?? []).filter(e => e.username && valid(e.position)
      && (allowed.length ? allowed.includes(e.username.toLowerCase()) : e.username.toLowerCase() === owner));
    const e = players.find(p => p.username!.toLowerCase() === owner)
      ?? players.sort((a, b) => dist(a.position!, s.position) - dist(b.position!, s.position))[0];
    if (!e) { this.previous = undefined; return; }
    const name = e.username!.slice(0, 32), position = e.position!;
    const prior = this.previous?.dimension === dim(s.dimension) && this.previous.player.name === name
      ? this.previous.player : undefined;
    const distance = round(dist(position, s.position));
    const delta = prior ? distance - dist(prior.position, s.position) : 0;
    const player: PlayerContext = {
      name, position: { x: round(position.x), y: round(position.y), z: round(position.z) }, distance,
      trend: !prior ? 'unknown' : Math.abs(delta) <= 0.15 ? 'stationary' : delta < 0 ? 'approaching' : 'moving_away',
      activity: activity(e.heldItem),
    };
    if (Number.isFinite(e.health)) player.lowHealth = e.health! <= 8;
    if (valid(e.velocity)) player.speed = round(Math.hypot(e.velocity.x, e.velocity.y, e.velocity.z));
    if (Number.isFinite(e.yaw)) player.yaw = round(e.yaw!);
    if (Number.isFinite(e.pitch)) player.pitch = round(e.pitch!);
    const held = typeof e.heldItem === 'string' ? e.heldItem : e.heldItem?.name;
    if (held) player.heldItem = held.slice(0, 48);
    for (const k of ['heldItem', 'pitch', 'yaw', 'speed'] as const) if (bytes(player) >= 300) delete player[k];
    if (bytes(player) >= 300) player.name = name.slice(0, 8);
    if (e.lookTarget) {
      const { position: p } = e.lookTarget;
      player.lookTarget = { ...e.lookTarget, distance: round(e.lookTarget.distance),
        position: { x: round(p.x), y: round(p.y), z: round(p.z) } };
    }
    const drop = e.recentDrop ?? prior?.recentDrop;
    if (drop && this.now() - drop.at < 15_000 && this.now() >= drop.at) {
      player.recentDrop = { name: drop.name, at: drop.at, position: grid(drop.position) };
    }
    for (const k of ['heldItem', 'speed', 'pitch', 'yaw', 'lowHealth', 'recentDrop', 'lookTarget'] as const) {
      if (bytes(player) < 450) break;
      delete player[k];
    }
    this.previous = { dimension: dim(s.dimension), player };
    return structuredClone(player);
  }
  getContext(dimension?: string) {
    if (dimension && dim(dimension) !== this.previous?.dimension) return;
    const player = structuredClone(this.previous?.player);
    if (player?.recentDrop && this.now() - player.recentDrop.at >= 15_000) delete player.recentDrop;
    return player;
  }
  snapshot() { return structuredClone(this.previous ?? null); }
  restore(state: ReturnType<PlayerActivityTracker['snapshot']>) { this.previous = structuredClone(state ?? undefined); }
}

export class WorldModel {
  readonly sectors: SectorMap;
  readonly hotspots: SpatialFailureHotspots;
  readonly player: PlayerActivityTracker;
  constructor(owners: readonly string[] = [], now: Clock = Date.now) {
    this.sectors = new SectorMap(now);
    this.hotspots = new SpatialFailureHotspots(now);
    this.player = new PlayerActivityTracker(owners, now);
  }
  recordObservation(s: WorldObservation, primary?: string) {
    this.sectors.recordObservation(s);
    for (const pos of s.blockUpdates ?? []) this.hotspots.invalidateNear(s.dimension, pos);
    return this.player.recordObservation(s, primary);
  }
  buildCompactBrief(botPos: Point, dimension: string) {
    const sector = this.sectors.lookup(dimension, botPos);
    const brief = {
      player: this.player.getContext(dimension),
      resources: sector?.resources.slice(0, 5) ?? [], animals: sector?.animals.slice(0, 3) ?? [],
      biome: sector?.biome?.slice(0, 32), chestCount: sector?.chestCount,
      hazards: this.hotspots.getNearbyHotspots(dimension, botPos).slice(0, 3).map(h => [h.kind.slice(0, 24), h.position]),
    };
    for (const items of [brief.animals, brief.resources, brief.hazards]) {
      while (bytes(brief) >= 600 && items.length) items.pop();
    }
    if (bytes(brief) >= 600) delete brief.biome;
    return brief;
  }
  snapshot() { return { sectors: this.sectors.snapshot(), hotspots: this.hotspots.snapshot(), player: this.player.snapshot() }; }
  restore(state: ReturnType<WorldModel['snapshot']>) {
    this.sectors.restore(state.sectors);
    this.hotspots.restore(state.hotspots);
    this.player.restore(state.player);
  }
}
