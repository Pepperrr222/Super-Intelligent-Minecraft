import { z } from 'zod';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { specialMaterial } from './recipes.js';

export const STORAGE_CONTAINER_BLOCKS = [
  'chest',
  'trapped_chest',
  'barrel',
  'ender_chest',
  'shulker_box',
  'white_shulker_box',
  'orange_shulker_box',
  'magenta_shulker_box',
  'light_blue_shulker_box',
  'yellow_shulker_box',
  'lime_shulker_box',
  'pink_shulker_box',
  'gray_shulker_box',
  'light_gray_shulker_box',
  'cyan_shulker_box',
  'purple_shulker_box',
  'blue_shulker_box',
  'brown_shulker_box',
  'green_shulker_box',
  'red_shulker_box',
  'black_shulker_box',
] as const;

const STORAGE_CONTAINER_SET = new Set<string>(STORAGE_CONTAINER_BLOCKS);

export function isStorageContainerName(name: string | undefined): boolean {
  if (!name) return false;
  return STORAGE_CONTAINER_SET.has(name);
}

const position = z.object({ x:z.number().int(), y:z.number().int(), z:z.number().int() });
export const containerRecordSchema = z.object({
  id:z.string(), scope:z.string(), dimension:z.string(), positions:z.array(position).min(1).max(2),
  block:z.string(), observedAt:z.number(), status:z.enum(['historical','invalidated','discovered']),
  slots:z.array(z.object({ slot:z.number().int(), name:z.string(), count:z.number().int().nonnegative(),
    special:z.boolean(), attributes:z.unknown().optional() })).max(256),
});
export const resourceMemorySchema = z.object({
  containers:z.array(containerRecordSchema).max(128),
});
export type ResourceMemory = z.infer<typeof resourceMemorySchema>;
export interface MemoryPort {
  restore(data: ResourceMemory):void;
  snapshot():ResourceMemory;
  subscribe(listener:()=>void):()=>void;
}

const FACING_OFFSET: Record<string, [number, number]> = {
  north: [1, 0],
  south: [-1, 0],
  west: [0, -1],
  east: [0, 1],
};

/** Historical & discovered container observations, never a second source of immediately spendable inventory. */
export class ContainerMemory implements MemoryPort {
  private records: ResourceMemory['containers'] = [];
  private listeners = new Set<()=>void>();
  constructor(private bot: Bot, readonly scope: string) {}
  restore(data: ResourceMemory) { this.records = resourceMemorySchema.parse(data).containers.filter(r => r.scope === this.scope); }
  snapshot(): ResourceMemory { return structuredClone({containers:this.records}); }
  subscribe(listener:()=>void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed() { for (const listener of this.listeners) listener(); }
  private key(p: {x:number;y:number;z:number}) { return `${p.x},${p.y},${p.z}`; }

  private resolveContainerPositions(
    p: { x: number; y: number; z: number },
    block: NonNullable<ReturnType<Bot['blockAt']>>,
  ): { positions: Array<{ x: number; y: number; z: number }>; expectedDouble: boolean } {
    const positions = [{ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }];
    const props = block.getProperties?.() ?? {};
    const typeProp = String(props.type ?? 'single');
    const isChest = block.name === 'chest' || block.name === 'trapped_chest';
    const expectedDouble = isChest && (typeProp === 'left' || typeProp === 'right');
    if (expectedDouble) {
      const offset = FACING_OFFSET[String(props.facing ?? '')];
      if (offset) {
        const sign = typeProp === 'left' ? 1 : -1;
        const baseVec = block.position ?? new Vec3(p.x, p.y, p.z);
        const otherPos = baseVec.offset(offset[0] * sign, 0, offset[1] * sign);
        const partner = this.bot.blockAt(otherPos);
        const otherProps = partner?.getProperties?.();
        if (
          partner?.name === block.name
          && otherProps?.facing === props.facing
          && otherProps.type !== props.type
          && otherProps.type !== 'single'
        ) {
          const pPos = partner.position ?? otherPos;
          positions.push({ x: Math.floor(pPos.x), y: Math.floor(pPos.y), z: Math.floor(pPos.z) });
        }
      }
    }
    positions.sort((a, b) => this.key(a).localeCompare(this.key(b)));
    return { positions, expectedDouble };
  }

  capture(p: {x:number;y:number;z:number}, window: {inventoryStart:number; slots: readonly any[]}, details:(item:any)=>any) {
    const block = this.bot.blockAt(new Vec3(p.x,p.y,p.z));
    if (!block || !this.bot.game?.dimension) return;
    const { positions, expectedDouble } = this.resolveContainerPositions(p, block);
    if (expectedDouble && window.inventoryStart === 54 && positions.length !== 2) {
      // Do not store an ambiguous 54-slot window as a separate chest half.
      return;
    }
    const dimension = String(this.bot.game.dimension);
    // Ender-chest contents belong to the bot, shared across all locations/dimensions.
    const id = block.name === 'ender_chest' ? `${this.scope}:ender_inventory`
      : `${this.scope}:${dimension}:${positions.map(pos=>this.key(pos)).join('|')}`;
    const slots = window.slots.slice(0,window.inventoryStart).flatMap((item,slot) => {
      if (!item) return [];
      const d = details(item);
      return [{slot,name:item.name,count:item.count,
        special:specialMaterial(d),
        attributes:{customName:d?.customName,enchants:d?.enchants,durabilityUsed:d?.durabilityUsed}}];
    });
    this.records = this.records.filter(r => r.id !== id && !(r.dimension === dimension && r.positions.some(q => positions.some(pos => this.key(q) === this.key(pos)))));
    this.records.push({id,scope:this.scope,dimension,positions,block:block.name,observedAt:Date.now(),status:'historical',slots});
    this.records = this.records.slice(-128); this.changed();
  }

  /** Passively record visible storage containers without opening them or erasing prior inspected contents. */
  discover(positionsInput: ReadonlyArray<{ x: number; y: number; z: number }>, now = Date.now()): boolean {
    if (!this.bot.game?.dimension || typeof this.bot.blockAt !== 'function') return false;
    const dimension = String(this.bot.game.dimension);
    let dirty = false;

    for (const rawPos of positionsInput) {
      const p = { x: Math.floor(rawPos.x), y: Math.floor(rawPos.y), z: Math.floor(rawPos.z) };
      const block = this.bot.blockAt(new Vec3(p.x, p.y, p.z));
      if (!block || !isStorageContainerName(block.name)) continue;
      const { positions } = this.resolveContainerPositions(p, block);
      const id = block.name === 'ender_chest'
        ? `${this.scope}:ender_inventory`
        : `${this.scope}:${dimension}:${positions.map(pos => this.key(pos)).join('|')}`;
      const matches = this.records.filter(
        r => r.id === id || (r.dimension === dimension && r.positions.some(q => positions.some(pos => this.key(q) === this.key(pos)))),
      );
      if (matches.length === 1) {
        const existing = matches[0]!;
        if (existing.id !== id || existing.positions.length !== positions.length || existing.block !== block.name) {
          existing.id = id;
          existing.positions = positions;
          existing.block = block.name;
          if (existing.status === 'invalidated') existing.status = 'discovered';
          dirty = true;
        }
        continue;
      }
      if (matches.length > 1) {
        // Merge duplicate single-half entries (for example when a chest became a double chest).
        const preferred = matches.find(m => m.status === 'historical' && m.slots.length > 0) ?? matches[0]!;
        const removeSet = new Set(matches.filter(m => m !== preferred));
        this.records = this.records.filter(r => !removeSet.has(r));
        preferred.id = id;
        preferred.positions = positions;
        preferred.block = block.name;
        dirty = true;
        continue;
      }
      this.records.push({
        id,
        scope: this.scope,
        dimension,
        positions,
        block: block.name,
        observedAt: now,
        status: 'discovered',
        slots: [],
      });
      dirty = true;
    }

    // Prune vanished discovered entries or mark vanished historical entries as invalidated when loaded.
    const kept: ResourceMemory['containers'] = [];
    for (const r of this.records) {
      if (r.dimension === dimension && r.block !== 'ender_chest') {
        const anchor = r.positions[0];
        const loaded = anchor ? this.bot.blockAt(new Vec3(anchor.x, anchor.y, anchor.z)) : null;
        if (loaded && !isStorageContainerName(loaded.name)) {
          if (r.status === 'discovered') {
            dirty = true;
            continue;
          }
          if (r.status !== 'invalidated') {
            r.status = 'invalidated';
            dirty = true;
          }
        }
      }
      kept.push(r);
    }
    if (kept.length !== this.records.length) {
      this.records = kept;
    }

    if (this.records.length > 128) {
      this.records = this.records.slice(-128);
      dirty = true;
    }
    if (dirty) this.changed();
    return dirty;
  }

  /** Scan loaded blocks near the bot for storage containers and passively remember them. */
  scanNearby(radius = 32): boolean {
    if (
      !this.bot.entity
      || !this.bot.game?.dimension
      || typeof this.bot.findBlocks !== 'function'
      || !this.bot.registry?.blocksByName
    ) {
      return false;
    }
    const matching: number[] = [];
    for (const name of STORAGE_CONTAINER_BLOCKS) {
      const def = this.bot.registry.blocksByName[name];
      if (def?.id !== undefined) matching.push(def.id);
    }
    if (matching.length === 0) return false;
    const found = this.bot.findBlocks({
      matching,
      maxDistance: Math.max(4, Math.min(32, radius)),
      count: 48,
    });
    if (!found.length && !this.records.length) return false;
    return this.discover(found.map(pos => ({ x: pos.x, y: pos.y, z: pos.z })));
  }

  invalidate(p: {x:number;y:number;z:number}) {
    let changed = false;
    for (const r of this.records) if (r.dimension === this.bot.game?.dimension && r.positions.some(q => this.key(q) === this.key(p))) {
      r.status = 'invalidated'; changed = true;
    }
    if (changed) this.changed();
  }

  /** Invalidate cached historical container records containing pre-hydration `unknown` items so they are re-inspected. */
  invalidateUnknown(): number {
    let invalidated = 0;
    for (const record of this.records) {
      if (record.status === 'historical' && record.slots.some(s => !s.name || s.name === 'unknown')) {
        record.status = 'invalidated';
        record.slots = [];
        invalidated++;
      }
    }
    if (invalidated > 0) this.changed();
    return invalidated;
  }

  query(items: string[] = [], limit = 16) {
    const botPos = this.bot.entity?.position;
    const distOf = (r: ResourceMemory['containers'][number]): number | undefined => {
      if (!botPos) return undefined;
      let best = Infinity;
      for (const pos of r.positions) {
        const d = botPos.distanceTo(new Vec3(pos.x, pos.y, pos.z));
        if (d < best) best = d;
      }
      return Number.isFinite(best) ? best : undefined;
    };
    const statusRank = (status: ResourceMemory['containers'][number]['status']) =>
      status === 'historical' ? 0 : status === 'discovered' ? 1 : 2;
    const matchCount = (r: ResourceMemory['containers'][number]) =>
      items.length === 0
        ? 0
        : r.slots.reduce((sum, s) => sum + (items.includes(s.name) ? s.count : 0), 0);

    const records = this.records
      .filter(r => r.dimension === this.bot.game?.dimension)
      .filter(r => !items.length || r.slots.some(s => items.includes(s.name)))
      .map(r => ({ record: r, distance: distOf(r), matched: matchCount(r) }))
      .sort((a, b) => {
        const invDiff = (a.record.status === 'invalidated' ? 1 : 0) - (b.record.status === 'invalidated' ? 1 : 0);
        if (invDiff !== 0) return invDiff;
        if (items.length > 0 && a.matched !== b.matched) return b.matched - a.matched;
        const da = a.distance ?? Infinity;
        const db = b.distance ?? Infinity;
        if (da !== db) return da - db;
        const sr = statusRank(a.record.status) - statusRank(b.record.status);
        if (sr !== 0) return sr;
        return b.record.observedAt - a.record.observedAt;
      });

    const miss = items.length > 0 && !records.some(r => r.record.status === 'historical');
    const uninspectedNearby = miss
      ? this.records
          .filter(r => r.dimension === this.bot.game?.dimension && (r.status === 'discovered' || r.status === 'invalidated'))
          .map(r => ({ position: r.positions[0]!, block: r.block, status: r.status, distance: distOf(r) }))
          .filter(r => r.distance !== undefined && r.distance <= 24)
          .sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity))
          .slice(0, Math.min(limit, 6))
      : [];

    return {
      scope: this.scope,
      historicalOnly: true,
      permissionGranted: false,
      total: records.length,
      truncated: records.length > limit,
      containers: records.slice(0, limit).map(({ record: r, distance }) => ({
        ...r,
        position: r.positions[0]!,
        ageMs: Date.now() - r.observedAt,
        distance,
        slots: r.slots.filter(s => !items.length || items.includes(s.name)),
        requiresInspection: true,
      })),
      ...(miss ? {
        ...(uninspectedNearby.length ? { uninspectedNearby } : {}),
        note: '无有效历史匹配，容器实际内容未知。获准取料时可用 fetch_items(items, positions) 开箱取料。inspect_block 仅提供方块信息。',
      } : {}),
    };
  }
}
