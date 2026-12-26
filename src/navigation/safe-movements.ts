import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import {
  DANGER_BLOCKS,
  HAZARD_AVOID_BLOCKS,
  LAVA_BLOCKS,
  SCAFFOLDING_PRIORITY,
  getProfileConfig,
  isDamagingFallerName,
  isDangerBlockName,
  isFenceGate,
  isGravityBlockName,
  isHardRockTerrain,
  isLavaBlockName,
  isNaturalTerrainBlock,
  isSoftNaturalCover,
  isWoodenDoor,
  isWoodenTrapdoor,
  readBlockProps,
  snowLayerCount,
  type NavigationProfile,
} from './profiles.js';

const CARDINAL_OFFSETS = [
  { x: 1, z: 0 },
  { x: -1, z: 0 },
  { x: 0, z: 1 },
  { x: 0, z: -1 },
] as const;

/** Upper bound on how far up a falling-block column is priced; anything taller is already "very expensive". */
const FALLING_COLUMN_SCAN = 8;

const IMMINENT_DANGER_STEP_FLOOR = new Set([
  'lava',
  'flowing_lava',
  'lava_cauldron',
  'fire',
  'soul_fire',
  'magma_block',
  'campfire',
  'soul_campfire',
  'cactus',
  'powder_snow',
  'pointed_dripstone',
]);

function hasPickaxeInInventory(bot: Bot): boolean {
  try {
    const items = bot.inventory?.items?.() ?? [];
    return items.some(item => typeof item?.name === 'string' && item.name.endsWith('_pickaxe') && item.count > 0);
  } catch {
    return false;
  }
}

function isProfileDiggableName(name: string, allowNaturalTerrainDig: boolean): boolean {
  if (isSoftNaturalCover(name)) return true;
  return allowNaturalTerrainDig && isNaturalTerrainBlock(name);
}

function blockAtSafe(bot: Bot, movements: Record<string, any>, x: number, y: number, z: number): any {
  if (typeof bot.blockAt === 'function') {
    try {
      const b = bot.blockAt(new Vec3(x, y, z), false);
      if (b) return b;
    } catch {
      return null;
    }
  }
  if (typeof movements.getBlock === 'function') {
    try {
      return movements.getBlock(new Vec3(x, y, z), 0, 0, 0);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Harden a mineflayer-pathfinder Movements instance for real-world terrain traversal:
 * - Zero parkour over lava, fire, hazards, or deep drops
 * - Zero diagonal clipping adjacent to lava/fire/cactus
 * - Lava rim step cushion & zero bridging/placing over lava
 * - Safe downward digging (never straight down into air cave or lava)
 * - Sand/gravel priced by the column that will fall in and need digging again, never forbidden
 * - Terrain-vs-structure protection with pickaxe-checked rock mining
 * - Wooden/copper doors & fence gates auto-opening + thick snow awareness
 */
export function createSafeMovements<T extends Record<string, any>>(
  bot: Bot,
  movements: T,
  profile: NavigationProfile = 'terrain',
): T {
  const m = movements as Record<string, any>;
  const cfg = getProfileConfig(profile);

  m.canDig = true;
  m.digCost = cfg.digCost;
  m.placeCost = cfg.placeCost;
  m.allow1by1towers = false; // Handled by hitbox-safe Navigator.pillarUp() to avoid 1.21.1 jump-place rejects
  m.allowParkour = cfg.allowParkourOverSafeGaps;
  m.canOpenDoors = true;
  m.dontCreateFlow = true;
  // Sand/gravel: forbid nothing (Baritone-style), price the blocks that will fall into the dug space
  // instead. Anvils and pointed dripstone still never get dug beneath (see safeToBreak below).
  m.dontMineUnderFallingBlock = !cfg.allowDigUnderFallingBlock;
  m.maxDropDown = cfg.maxDropDown;
  m.infiniteLiquidDropdownDistance = false;

  const blocksByName = bot.registry?.blocksByName;
  if (m.blocksToAvoid instanceof Set && blocksByName) {
    for (const name of HAZARD_AVOID_BLOCKS) {
      const def = blocksByName[name];
      if (def) m.blocksToAvoid.add(def.id);
    }
  }

  if (m.liquids instanceof Set && blocksByName) {
    for (const liq of ['water', 'flowing_water', 'lava', 'flowing_lava']) {
      const def = blocksByName[liq];
      if (def) m.liquids.add(def.id);
    }
  }

  const itemsByName = bot.registry?.itemsByName;
  if (cfg.allowScaffolding && itemsByName) {
    const ids: number[] = [];
    for (const name of SCAFFOLDING_PRIORITY) {
      const def = itemsByName[name];
      if (def) ids.push(def.id);
    }
    m.scafoldingBlocks = ids;
  } else {
    m.scafoldingBlocks = [];
  }

  const blocksArray = bot.registry?.blocksArray ?? [];
  if (m.blocksCantBreak instanceof Set) {
    for (const block of blocksArray) {
      if (!isProfileDiggableName(block.name, cfg.allowNaturalTerrainDig)) {
        m.blocksCantBreak.add(block.id);
      }
    }
  }

  if (m.openable instanceof Set) {
    for (const block of blocksArray) {
      if (isWoodenDoor(block.name) || isFenceGate(block.name) || isWoodenTrapdoor(block.name)) {
        m.openable.add(block.id);
      }
    }
  }

  if (typeof m.getBlock === 'function') {
    const origGetBlock = m.getBlock.bind(m);
    m.getBlock = (pos: any, dx: number, dy: number, dz: number) => {
      const b = origGetBlock(pos, dx, dy, dz);
      if (!b || typeof b.name !== 'string') return b;
      const props = readBlockProps(b);

      if (b.name === 'snow' && snowLayerCount(b) >= 5) {
        b.safe = false;
      }

      if (isDangerBlockName(b.name)) {
        b.safe = false;
      }

      if (isWoodenDoor(b.name)) {
        const isOpen = props.open === true || props.open === 'true';
        const isUpper = props.half === 'upper';
        if (isOpen) {
          b.safe = true;
          b.physical = false;
          b.openable = false;
        } else if (isUpper) {
          const below = b.position && typeof bot.blockAt === 'function'
            ? bot.blockAt(new Vec3(b.position.x, b.position.y - 1, b.position.z), false)
            : null;
          if (below && typeof below.name === 'string' && isWoodenDoor(below.name)) {
            b.safe = true;
            b.physical = false;
            b.openable = false;
          } else {
            b.safe = false;
            b.openable = true;
          }
        } else {
          b.safe = false;
          b.openable = true;
        }
      } else if (isFenceGate(b.name)) {
        const isOpen = props.open === true || props.open === 'true';
        if (isOpen) {
          b.safe = true;
          b.physical = false;
          b.openable = false;
        } else {
          b.safe = false;
          b.openable = true;
        }
      } else if (isWoodenTrapdoor(b.name)) {
        const isOpen = props.open === true || props.open === 'true';
        const below = b.position && typeof bot.blockAt === 'function'
          ? bot.blockAt(new Vec3(b.position.x, b.position.y - 1, b.position.z), false)
          : null;
        const aboveLadder = below?.name === 'ladder';
        if (isOpen) {
          b.safe = true;
          b.physical = false;
          b.openable = false;
          if (aboveLadder) b.climbable = true;
        } else if (aboveLadder && m.canOpenDoors) {
          // Ladder hatch: allow A* to climb through the shaft while Navigator's passage opener flips the hatch open.
          b.safe = true;
          b.physical = false;
          b.openable = false;
          b.climbable = true;
        } else {
          b.safe = false;
          b.openable = true;
        }
      }

      return b;
    };
  }

  if (typeof m.getMoveForward === 'function') {
    const origGetMoveForward = m.getMoveForward.bind(m);
    m.getMoveForward = (node: any, dir: any, neighbors: any[]) => {
      const before = neighbors.length;
      origGetMoveForward(node, dir, neighbors);
      // mineflayer-pathfinder's built-in `useOne` handler forgets to reset `placing=false`
      // after activating a door/gate, causing a permanent stall or TypeError on the next tick.
      // Strip `useOne` here and let Navigator's passage opener activate doors/gates/trapdoors cleanly.
      for (let i = before; i < neighbors.length; i++) {
        const move = neighbors[i];
        if (Array.isArray(move?.toPlace) && move.toPlace.some((p: any) => p?.useOne)) {
          move.toPlace = move.toPlace.filter((p: any) => !p?.useOne);
        }
      }
    };
  }

  if (typeof m.safeToBreak === 'function') {
    const origSafeToBreak = m.safeToBreak.bind(m);
    m.safeToBreak = (block: any) => {
      if (!block?.name || !isProfileDiggableName(block.name, cfg.allowNaturalTerrainDig)) return false;

      if (block.position) {
        const above = blockAtSafe(bot, m, block.position.x, block.position.y + 1, block.position.z);
        if (isDamagingFallerName(above?.name)) return false;
      }

      if (isHardRockTerrain(block.name)) {
        const bestTool = bot.pathfinder?.bestHarvestTool?.(block) ?? null;
        if (typeof block.digTime === 'function') {
          let dt = Number.POSITIVE_INFINITY;
          try {
            dt = block.digTime(bestTool ? bestTool.type : null, false, false, false, [], bot.entity?.effects ?? {});
          } catch {
            dt = Number.POSITIVE_INFINITY;
          }
          if (!Number.isFinite(dt) || dt > 2500) return false;
          if (!bestTool && dt > 1800) return false;
        } else if (!hasPickaxeInInventory(bot)) {
          return false;
        }
      }

      if (block.position) {
        const below = blockAtSafe(bot, m, block.position.x, block.position.y - 1, block.position.z);
        if (isLavaBlockName(below?.name) || below?.name === 'fire' || below?.name === 'soul_fire') {
          return false;
        }
      }

      return origSafeToBreak(block);
    };
  }

  if (typeof m.safeOrBreak === 'function') {
    const origSafeOrBreak = m.safeOrBreak.bind(m);
    m.safeOrBreak = (block: any, toBreak: any[]) => {
      const before = toBreak.length;
      const cost = origSafeOrBreak(block, toBreak);
      if (!cfg.allowDigUnderFallingBlock || cost >= 100 || toBreak.length === before || !block?.position) return cost;
      // Every sand/gravel stacked above the opened block falls into the space and has to be dug again.
      // Pricing the whole column up front makes a thick dune expensive, so the search prefers a thin
      // wall, a cave mouth, or going around it, while a short column stays cheap enough to dig through.
      const { x, y, z } = block.position;
      let column = 0;
      for (let dy = 1; dy <= FALLING_COLUMN_SCAN; dy++) {
        if (!isGravityBlockName(blockAtSafe(bot, m, x, y + dy, z)?.name)) break;
        column++;
      }
      return cost + column * cfg.fallingBlockColumnCost;
    };
  }

  if (Array.isArray(m.exclusionAreasStep)) {
    m.exclusionAreasStep.push((block: any) => {
      if (!block?.position) return 0;
      const { x, y, z } = block.position;
      if (isDangerBlockName(block.name)) return 100;

      const below = blockAtSafe(bot, m, x, y - 1, z);
      if (typeof below?.name === 'string' && IMMINENT_DANGER_STEP_FLOOR.has(below.name)) return 100;

      const above = blockAtSafe(bot, m, x, y + 1, z);
      if (isLavaBlockName(above?.name) || above?.name === 'fire' || above?.name === 'soul_fire') return 100;

      let penalty = 0;
      for (const offset of CARDINAL_OFFSETS) {
        const adjFeet = blockAtSafe(bot, m, x + offset.x, y, z + offset.z);
        const adjFloor = blockAtSafe(bot, m, x + offset.x, y - 1, z + offset.z);
        if (isLavaBlockName(adjFeet?.name) || isLavaBlockName(adjFloor?.name)) {
          penalty = Math.max(penalty, cfg.lavaBufferCost);
        }
      }
      return penalty;
    });
  }

  if (Array.isArray(m.exclusionAreasPlace)) {
    m.exclusionAreasPlace.push((block: any) => {
      if (!block?.position) return 0;
      const { x, y, z } = block.position;
      if (isLavaBlockName(block.name) || block.name === 'fire' || block.name === 'soul_fire') return 100;
      for (const dy of [-1, -2]) {
        const under = blockAtSafe(bot, m, x, y + dy, z);
        if (isLavaBlockName(under?.name) || under?.name === 'fire' || under?.name === 'soul_fire') return 100;
      }
      return 0;
    });
  }

  if (typeof m.getMoveParkourForward === 'function') {
    const origParkour = m.getMoveParkourForward.bind(m);
    m.getMoveParkourForward = (node: any, dir: { x: number; z: number }, neighbors: any[]) => {
      const candidates: any[] = [];
      origParkour(node, dir, candidates);
      if (!candidates.length) return;

      for (const cand of candidates) {
        const span = Math.max(Math.abs(cand.x - node.x), Math.abs(cand.z - node.z));
        let safeJump = true;
        for (let step = 1; step < span; step++) {
          const sx = node.x + dir.x * step;
          const sz = node.z + dir.z * step;
          let solidWithinDrop = false;
          for (let dy = 1; dy >= -4; dy--) {
            const b = blockAtSafe(bot, m, sx, node.y + dy, sz);
            if (dy >= -2 && isDangerBlockName(b?.name)) {
              safeJump = false;
              break;
            }
            if (dy <= -1 && b && b.boundingBox === 'block' && !isDangerBlockName(b.name)) {
              solidWithinDrop = true;
            }
          }
          if (!safeJump || !solidWithinDrop) {
            safeJump = false;
            break;
          }
        }
        if (safeJump) neighbors.push(cand);
      }
    };
  }

  if (typeof m.getMoveDiagonal === 'function') {
    const origDiagonal = m.getMoveDiagonal.bind(m);
    m.getMoveDiagonal = (node: any, dir: { x: number; z: number }, neighbors: any[]) => {
      const corners = [
        [node.x + dir.x, node.z],
        [node.x, node.z + dir.z],
      ] as const;
      for (const [cx, cz] of corners) {
        for (const dy of [-1, 0, 1]) {
          const cb = blockAtSafe(bot, m, cx, node.y + dy, cz);
          if (cb?.name && (LAVA_BLOCKS.has(cb.name) || cb.name === 'fire' || cb.name === 'soul_fire' || cb.name === 'cactus')) {
            return;
          }
        }
      }
      for (const dy of [-1, -2]) {
        const destUnder = blockAtSafe(bot, m, node.x + dir.x, node.y + dy, node.z + dir.z);
        if (destUnder?.name && DANGER_BLOCKS.has(destUnder.name)) return;
      }
      origDiagonal(node, dir, neighbors);
    };
  }

  if (typeof m.getMoveDown === 'function') {
    const origMoveDown = m.getMoveDown.bind(m);
    m.getMoveDown = (node: any, neighbors: any[]) => {
      const b0 = blockAtSafe(bot, m, node.x, node.y - 1, node.z);
      const below1 = blockAtSafe(bot, m, node.x, node.y - 2, node.z);
      const below2 = blockAtSafe(bot, m, node.x, node.y - 3, node.z);
      if (!b0 || !below1 || !below2) return;
      if (isDangerBlockName(b0.name) || isDangerBlockName(below1.name) || isDangerBlockName(below2.name)) return;

      // Never dig straight down into an open air shaft or unloaded cavity without confirmed floor directly below
      const b0Solid = b0.boundingBox === 'block' || b0.physical === true;
      const below1Solid = below1.boundingBox === 'block' || below1.physical === true;
      if (b0Solid && !below1Solid) return;

      for (const offset of CARDINAL_OFFSETS) {
        const adj = blockAtSafe(bot, m, node.x + offset.x, node.y - 1, node.z + offset.z);
        if (isLavaBlockName(adj?.name)) return;
      }

      origMoveDown(node, neighbors);
    };
  }

  return movements;
}
