import type { Bot } from 'mineflayer';
import { shortResourceId } from './resource-id.js';
import type { RegistryData } from './tag-registry.js';

export interface MineflayerHydrationStats {
  addedItems: number;
  addedBlocks: number;
  addedStates: number;
  rehydratedSlots: number;
}

const MAX_CONTIGUOUS_BLOCK_STATES = 4096;

type MutableRegistry = {
  items?: Record<number, any>;
  itemsByName?: Record<string, any>;
  itemsArray?: any[];
  foodsByName?: Record<string, any>;
  blocks?: Record<number, any>;
  blocksByName?: Record<string, any>;
  blocksByStateId?: Record<number, any>;
  blocksArray?: any[];
  blockCollisionShapes?: { blocks?: Record<string, number | number[]>; shapes?: Record<number | string, number[][]> };
};

type MutableSlot = {
  type?: number;
  name?: string;
  displayName?: string;
  stackSize?: number;
} | null | undefined;

function rehydrateSlots(slots: readonly MutableSlot[] | undefined, itemsById: Record<number, any>): number {
  if (!Array.isArray(slots)) return 0;
  let updated = 0;
  for (const slot of slots) {
    if (!slot || typeof slot.type !== 'number') continue;
    if (slot.name && slot.name !== 'unknown') continue;
    const entry = itemsById[slot.type];
    if (!entry) continue;
    slot.name = entry.name;
    slot.displayName = entry.displayName;
    slot.stackSize = entry.stackSize;
    updated++;
  }
  return updated;
}

/**
 * Hydrate Mineflayer's `prismarine-registry` with server-exported modded numeric item/block/state IDs.
 * Never overwrites existing vanilla entries so vanilla 1.21.1 collision shapes, properties, and crafting
 * remain untouched. Also re-hydrates any already-loaded `unknown` inventory/window slots in-place.
 */
export function hydrateMineflayerRegistry(
  bot: Pick<Bot, 'registry'> & Partial<Pick<Bot, 'inventory' | 'currentWindow'>>,
  data: Pick<RegistryData, 'items' | 'blocks'>,
): MineflayerHydrationStats {
  const registry = bot.registry as unknown as MutableRegistry | undefined;
  const stats: MineflayerHydrationStats = {
    addedItems: 0,
    addedBlocks: 0,
    addedStates: 0,
    rehydratedSlots: 0,
  };
  if (!registry) return stats;

  if (registry.items && registry.itemsByName) {
    for (const [rawId, meta] of Object.entries(data.items ?? {})) {
      if (meta.numericId == null || !Number.isInteger(meta.numericId) || meta.numericId < 0) continue;
      const name = shortResourceId(rawId);
      if (Object.hasOwn(registry.items, meta.numericId) || Object.hasOwn(registry.itemsByName, name)) continue;
      const entry = {
        id: meta.numericId,
        name,
        displayName: meta.displayName ?? name,
        stackSize: meta.stackSize ?? 64,
      };
      registry.items[meta.numericId] = entry;
      registry.itemsByName[name] = entry;
      if (Array.isArray(registry.itemsArray)) registry.itemsArray.push(entry);
      if (meta.food && registry.foodsByName && !Object.hasOwn(registry.foodsByName, name)) {
        const nutrition = meta.food.nutrition;
        const saturation = meta.food.saturation;
        registry.foodsByName[name] = {
          ...entry,
          foodPoints: nutrition,
          saturation,
          effectiveQuality: nutrition + saturation,
          saturationRatio: nutrition > 0 ? saturation / (2 * nutrition) : 0,
        };
      }
      stats.addedItems++;
    }
  }

  if (registry.blocks && registry.blocksByName && registry.blocksByStateId) {
    const collisionBlocks = registry.blockCollisionShapes?.blocks;
    const emptyShapeId = typeof collisionBlocks?.air === 'number' ? collisionBlocks.air : 0;
    const fullCubeShapeId = typeof collisionBlocks?.stone === 'number' ? collisionBlocks.stone : 1;
    for (const [rawId, meta] of Object.entries(data.blocks ?? {})) {
      if (
        meta.numericId == null
        || meta.minStateId == null
        || meta.maxStateId == null
        || !Number.isInteger(meta.numericId)
        || !Number.isInteger(meta.minStateId)
        || !Number.isInteger(meta.maxStateId)
        || meta.numericId < 0
        || meta.minStateId < 0
        || meta.maxStateId < meta.minStateId
      ) {
        continue;
      }
      const name = shortResourceId(rawId);
      if (Object.hasOwn(registry.blocks, meta.numericId) || Object.hasOwn(registry.blocksByName, name)) continue;
      const solid = meta.solid !== false;
      const hardness = typeof meta.hardness === 'number' && Number.isFinite(meta.hardness) ? meta.hardness : 1.5;
      const diggable = hardness >= 0;
      const material = meta.mineableTag ? meta.mineableTag.replace(/^#(?:minecraft:)?/u, '') : 'default';
      const entry = {
        id: meta.numericId,
        name,
        displayName: meta.displayName ?? name,
        hardness,
        resistance: hardness,
        stackSize: 64,
        diggable,
        material,
        transparent: !solid,
        emitLight: 0,
        filterLight: solid ? 15 : 0,
        defaultState: meta.defaultStateId ?? meta.minStateId,
        minStateId: meta.minStateId,
        maxStateId: meta.maxStateId,
        states: [],
        drops: [],
        boundingBox: solid ? 'block' : 'empty',
        shapes: solid ? [[0, 0, 0, 1, 1, 1]] : [],
      };
      registry.blocks[meta.numericId] = entry;
      registry.blocksByName[name] = entry;
      if (Array.isArray(registry.blocksArray)) registry.blocksArray.push(entry);
      if (collisionBlocks && !Object.hasOwn(collisionBlocks, name)) {
        collisionBlocks[name] = solid ? fullCubeShapeId : emptyShapeId;
      }
      stats.addedBlocks++;

      if (Array.isArray(meta.stateIds) && meta.stateIds.length > 0) {
        for (const sid of meta.stateIds) {
          if (!Number.isInteger(sid) || sid < 0 || Object.hasOwn(registry.blocksByStateId, sid)) continue;
          registry.blocksByStateId[sid] = entry;
          stats.addedStates++;
        }
      } else if (meta.maxStateId - meta.minStateId <= MAX_CONTIGUOUS_BLOCK_STATES) {
        for (let sid = meta.minStateId; sid <= meta.maxStateId; sid++) {
          if (Object.hasOwn(registry.blocksByStateId, sid)) continue;
          registry.blocksByStateId[sid] = entry;
          stats.addedStates++;
        }
      }
    }
  }

  if (registry.items) {
    stats.rehydratedSlots += rehydrateSlots(bot.inventory?.slots as MutableSlot[] | undefined, registry.items);
    stats.rehydratedSlots += rehydrateSlots(bot.currentWindow?.slots as MutableSlot[] | undefined, registry.items);
  }

  return stats;
}
