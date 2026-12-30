import { STORAGE_CONTAINER_BLOCKS, isStorageContainerName } from './resource-memory.js';
import { SkillRunError, type SkillContext } from './skill-runtime.js';

export type Point = { x: number; y: number; z: number };

export type ContainerBlockView = {
  known: boolean;
  name?: string;
  ref?: string;
  position?: Point;
  properties?: Record<string, unknown>;
  diggable?: boolean;
};

export type ExecuteFn = (
  action: Parameters<SkillContext['execute']>[0],
  timeoutMs?: number,
) => ReturnType<SkillContext['execute']>;

export type ContainerCandidate = {
  id: string;
  positions: Point[];
  block: string;
  source: 'explicit' | 'memory' | 'live';
  status: 'historical' | 'discovered' | 'invalidated';
  distance: number;
  items: Map<string, number>;
  specialItems: Set<string>;
  usedSlots: number;
  capacity: number;
};

export type ApproachContainerResult =
  | { ok: true; ref: string; position: Point; positions: Point[]; name: string }
  | { ok: false; reason: 'NO_POSITION' | 'UNLOADED' | 'NOT_CONTAINER' | 'LID_BLOCKED' | 'UNREACHABLE' | 'BUDGET_EXHAUSTED'; detail?: string };

const CORE_CONTAINER_BLOCKS = ['chest', 'trapped_chest', 'barrel', 'ender_chest', 'shulker_box'] as const;

const FACING_OFFSET: Record<string, [number, number]> = {
  north: [1, 0],
  south: [-1, 0],
  west: [0, -1],
  east: [0, 1],
};

const NON_LID_BLOCKING_EXACT = new Set([
  'air', 'cave_air', 'void_air',
  'chest', 'trapped_chest', 'ender_chest',
  'glass', 'tinted_glass',
  'torch', 'wall_torch', 'soul_torch', 'soul_wall_torch', 'redstone_torch', 'redstone_wall_torch',
  'lantern', 'soul_lantern',
  'snow', 'carpet', 'moss_carpet',
  'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern', 'vine', 'glow_lichen', 'dead_bush',
  'water', 'lava',
  'hopper', 'anvil', 'chipped_anvil', 'damaged_anvil', 'enchanting_table', 'brewing_stand',
  'cauldron', 'water_cauldron', 'lava_cauldron', 'powder_snow_cauldron',
  'bell', 'end_rod', 'lightning_rod', 'chain', 'ladder', 'scaffolding', 'rail', 'powered_rail', 'detector_rail', 'activator_rail',
  'lever', 'redstone_wire', 'repeater', 'comparator', 'cake', 'flower_pot',
  'oak_leaves', 'spruce_leaves', 'birch_leaves', 'jungle_leaves', 'acacia_leaves', 'dark_oak_leaves',
  'mangrove_leaves', 'cherry_leaves', 'azalea_leaves', 'flowering_azalea_leaves',
]);

const PASSABLE_STAND_BLOCKS = new Set([
  'air', 'cave_air', 'void_air',
  'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern',
  'snow', 'vine', 'glow_lichen', 'dead_bush',
  'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'oxeye_daisy', 'cornflower', 'lily_of_the_valley',
  'torch', 'wall_torch', 'soul_torch', 'soul_wall_torch', 'redstone_torch', 'redstone_wall_torch',
  'moss_carpet', 'rail', 'powered_rail', 'detector_rail', 'activator_rail',
  'redstone_wire', 'lever',
]);

const UNSAFE_FLOOR_BLOCKS = new Set([
  'air', 'cave_air', 'void_air',
  'water', 'lava', 'bubble_column',
  'fire', 'soul_fire', 'cactus', 'magma_block', 'campfire', 'soul_campfire',
  'sweet_berry_bush', 'powder_snow', 'wither_rose',
  'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern', 'snow', 'vine', 'dead_bush',
]);

export function floorPoint(p: Point): Point {
  return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
}

export function pointKey(p: Point): string {
  return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
}

export function dist3(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function eyeDistanceToBlock(stand: Point, blockPos: Point): number {
  return Math.hypot(
    stand.x + 0.5 - (blockPos.x + 0.5),
    stand.y + 1.62 - (blockPos.y + 0.5),
    stand.z + 0.5 - (blockPos.z + 0.5),
  );
}

function eyeDistanceFromEntity(entityPos: Point, blockPos: Point): number {
  return Math.hypot(
    entityPos.x - (blockPos.x + 0.5),
    entityPos.y + 1.62 - (blockPos.y + 0.5),
    entityPos.z - (blockPos.z + 0.5),
  );
}

function isNonLidBlockingName(name: string): boolean {
  if (NON_LID_BLOCKING_EXACT.has(name)) return true;
  return name.endsWith('_slab')
    || name.endsWith('_stairs')
    || name.endsWith('_fence')
    || name.endsWith('_fence_gate')
    || name.endsWith('_wall')
    || name.endsWith('_door')
    || name.endsWith('_trapdoor')
    || name.endsWith('_sign')
    || name.endsWith('_hanging_sign')
    || name.endsWith('_banner')
    || name.endsWith('_bed')
    || name.endsWith('_carpet')
    || name.endsWith('_pane')
    || name.endsWith('_glass')
    || name.endsWith('_button')
    || name.endsWith('_pressure_plate');
}

function isPassableStandCell(name: string | undefined): boolean {
  if (!name) return false;
  if (PASSABLE_STAND_BLOCKS.has(name)) return true;
  return name.endsWith('_carpet')
    || name.endsWith('_pressure_plate')
    || name.endsWith('_button')
    || name.endsWith('_sign');
}

function isSafeStandFloor(name: string | undefined): boolean {
  if (!name) return false;
  return !UNSAFE_FLOOR_BLOCKS.has(name);
}

function estimatedStackLimit(itemName: string): number {
  if (
    itemName.endsWith('_sword')
    || itemName.endsWith('_pickaxe')
    || itemName.endsWith('_axe')
    || itemName.endsWith('_shovel')
    || itemName.endsWith('_hoe')
    || itemName.endsWith('_helmet')
    || itemName.endsWith('_chestplate')
    || itemName.endsWith('_leggings')
    || itemName.endsWith('_boots')
    || itemName.endsWith('_bucket')
    || itemName.endsWith('shulker_box')
    || itemName.endsWith('_bed')
    || itemName.endsWith('_boat')
    || itemName.endsWith('_chest_boat')
    || itemName === 'shield'
    || itemName === 'bow'
    || itemName === 'crossbow'
    || itemName === 'trident'
    || itemName === 'fishing_rod'
    || itemName === 'flint_and_steel'
    || itemName === 'shears'
    || itemName === 'potion'
    || itemName === 'splash_potion'
    || itemName === 'lingering_potion'
    || itemName === 'enchanted_book'
    || itemName === 'totem_of_undying'
  ) {
    return 1;
  }
  if (
    itemName === 'ender_pearl'
    || itemName === 'snowball'
    || itemName === 'egg'
    || itemName === 'bucket'
    || itemName === 'honey_bottle'
    || itemName.endsWith('_sign')
    || itemName.endsWith('_hanging_sign')
    || itemName.endsWith('_banner')
  ) {
    return 16;
  }
  return 64;
}

/**
 * Determine whether a chest/trapped_chest/ender_chest is blocked from opening by a solid block directly above it.
 * Barrels and shulker boxes do not require overhead air in this check.
 */
export function isContainerLidBlocked(
  pos: Point,
  blockName: string | undefined,
  readBlock: (pos: Point) => ContainerBlockView | null,
): boolean {
  if (!blockName) return false;
  if (blockName === 'barrel' || blockName.endsWith('shulker_box')) return false;
  if (blockName !== 'chest' && blockName !== 'trapped_chest' && blockName !== 'ender_chest') return false;
  const above = readBlock({ x: Math.floor(pos.x), y: Math.floor(pos.y) + 1, z: Math.floor(pos.z) });
  if (!above?.known || !above.name) return false;
  return !isNonLidBlockingName(above.name);
}

/**
 * Find walkable standing cells within eye-reach (<= 4.2 blocks) of any container cell,
 * avoiding pillar-up on same-floor shelves and avoiding unsafe floors.
 */
export function findContainerStandPositions(
  positionsInput: readonly Point[],
  botPos: Point,
  readBlock: (pos: Point) => ContainerBlockView | null,
  maxCount = 6,
): Point[] {
  const positions = positionsInput.map(floorPoint);
  if (positions.length === 0) return [];
  const chestKeys = new Set(positions.map(pointKey));
  const candidates = new Map<string, { pos: Point; yDiff: number; botDist: number; eyeDist: number }>();
  const botFloorY = Math.floor(botPos.y);

  const tryCell = (sx: number, sy: number, sz: number, cPos: Point) => {
    const sKey = `${sx},${sy},${sz}`;
    if (candidates.has(sKey)) return;
    if (chestKeys.has(sKey) || chestKeys.has(`${sx},${sy + 1},${sz}`)) return;
    const eyeDist = eyeDistanceToBlock({ x: sx, y: sy, z: sz }, cPos);
    if (eyeDist > 4.2) return;

    const floor = readBlock({ x: sx, y: sy - 1, z: sz });
    const feet = readBlock({ x: sx, y: sy, z: sz });
    const head = readBlock({ x: sx, y: sy + 1, z: sz });
    if (!floor?.known || !isSafeStandFloor(floor.name)) return;
    if (!feet?.known || !isPassableStandCell(feet.name)) return;
    if (!head?.known || !isPassableStandCell(head.name)) return;

    const pos = { x: sx, y: sy, z: sz };
    const yDiff = Math.abs(sy - botFloorY);
    const botDist = Math.hypot(sx + 0.5 - botPos.x, (sy - botPos.y) * 1.4, sz + 0.5 - botPos.z);
    candidates.set(sKey, { pos, yDiff, botDist, eyeDist });
  };

  // Search nearest rings first (dx,dz within 2, then 3) and Y offsets closest to botFloorY,
  // capping total cell checks so query counts stay tiny even inside run_script sandboxes.
  const dyBaseOrder = [0, -1, -2, 1];
  for (const ringMax of [2, 3]) {
    for (const cPos of positions) {
      const sortedDys = [...dyBaseOrder].sort(
        (a, b) => Math.abs(cPos.y + a - botFloorY) - Math.abs(cPos.y + b - botFloorY),
      );
      for (const dy of sortedDys) {
        const sy = cPos.y + dy;
        for (let r = 1; r <= ringMax; r++) {
          for (let dx = -r; dx <= r; dx++) {
            for (let dz = -r; dz <= r; dz++) {
              if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
              tryCell(cPos.x + dx, sy, cPos.z + dz, cPos);
            }
          }
          if (candidates.size >= Math.max(maxCount, 6)) break;
        }
        if (candidates.size >= Math.max(maxCount, 6)) break;
      }
      if (candidates.size >= Math.max(maxCount, 6)) break;
    }
    if (candidates.size > 0) break;
  }

  return [...candidates.values()]
    .sort((a, b) => a.yDiff - b.yDiff || a.botDist - b.botDist || a.eyeDist - b.eyeDist)
    .slice(0, maxCount)
    .map(c => c.pos);
}

function createReadBlock(ctx: SkillContext): (pos: Point) => ContainerBlockView | null {
  const cache = new Map<string, ContainerBlockView | null>();
  return (pos: Point) => {
    const p = floorPoint(pos);
    const key = pointKey(p);
    if (cache.has(key)) return cache.get(key)!;
    const res = ctx.query<ContainerBlockView>({ type: 'inspect_block', position: p });
    const val = res?.known ? { ...res, position: p } : null;
    cache.set(key, val);
    return val;
  };
}

function resolveLoadedDoubleChest(
  pos: Point,
  view: ContainerBlockView | null,
  readBlock: (p: Point) => ContainerBlockView | null,
): Point[] {
  const base = floorPoint(pos);
  const out = [base];
  if (!view || (view.name !== 'chest' && view.name !== 'trapped_chest')) return out;
  const props = view.properties ?? {};
  const typeProp = String(props.type ?? 'single');
  const facing = String(props.facing ?? '');
  const offset = FACING_OFFSET[facing];
  if ((typeProp === 'left' || typeProp === 'right') && offset) {
    const sign = typeProp === 'left' ? 1 : -1;
    const partnerPos = { x: base.x + offset[0] * sign, y: base.y, z: base.z + offset[1] * sign };
    const partner = readBlock(partnerPos);
    if (
      partner?.known
      && partner.name === view.name
      && partner.properties?.facing === facing
      && partner.properties?.type !== typeProp
      && partner.properties?.type !== 'single'
    ) {
      out.push(partnerPos);
    }
  }
  out.sort((a, b) => pointKey(a).localeCompare(pointKey(b)));
  return out;
}

function findLoadedBlockPositions(
  ctx: SkillContext,
  radius: number,
  limit = 64,
): Array<{ position: Point; name: string; ref?: string }> {
  const results = new Map<string, { position: Point; name: string; ref?: string }>();
  const runFind = (names: readonly string[], allowThrow = false) => {
    try {
      const found = ctx.query<{ blocks?: Array<{ known?: boolean; name?: string; ref?: string; position?: Point }> }>({
        type: 'find_blocks',
        names: [...names],
        radius: Math.max(1, Math.min(32, Math.floor(radius))),
        limit,
      });
      for (const b of found.blocks ?? []) {
        if (b.known && b.position && b.name && isStorageContainerName(b.name)) {
          const p = floorPoint(b.position);
          const k = pointKey(p);
          if (!results.has(k)) results.set(k, { position: p, name: b.name, ...(b.ref ? { ref: b.ref } : {}) });
        }
      }
    } catch (err) {
      if (allowThrow) throw err;
    }
  };

  try {
    runFind(CORE_CONTAINER_BLOCKS, true);
  } catch {
    runFind(['chest'], false);
  }
  // Best-effort scan for colored shulker boxes without breaking minimal registries.
  const colored = STORAGE_CONTAINER_BLOCKS.filter(n => n.endsWith('_shulker_box'));
  if (colored.length > 0) runFind(colored, false);
  return [...results.values()];
}

function tryRegisterPosition(ctx: SkillContext, pos: Point): string | undefined {
  try {
    const res = ctx.query<{ target?: { ref?: string } }>({ type: 'register_position', position: floorPoint(pos) });
    return res?.target?.ref;
  } catch (err) {
    if (err instanceof SkillRunError && err.code === 'OBSERVATION_UNAVAILABLE') {
      return undefined;
    }
    throw err;
  }
}

/**
 * Robustly approach a container:
 * - Already in eye reach -> inspect directly (no extra movement)
 * - Far/unloaded container -> bounded multi-hop loaded waypoints until chunk loads
 * - Shelf/elevated container -> find floor stand cell within 4.2 eye reach (no unnecessary pillar-up)
 * - ASCENT_BLOCKED -> bounded one-step segmented ascent retry
 */
export async function approachContainer(
  ctx: SkillContext,
  executeFn: ExecuteFn,
  positionsInput: readonly Point[],
  options?: {
    opsLeft?: () => number;
    maxHops?: number;
    navTimeoutMs?: number;
    allowApproximateWithin?: number;
    navigateTo?: (position: Point, range: number, timeoutMs?: number) => Promise<void>;
  },
): Promise<ApproachContainerResult> {
  const initialPositions = positionsInput.map(floorPoint);
  if (initialPositions.length === 0) return { ok: false, reason: 'NO_POSITION' };

  const opsLeft = options?.opsLeft ?? (() => 99);
  const maxHops = options?.maxHops ?? 4;
  const navTimeoutMs = options?.navTimeoutMs ?? 25_000;
  const approxDist = options?.allowApproximateWithin ?? 2.5;

  const snap0 = ctx.query<{ position?: Point }>({ type: 'snapshot', radius: 16 });
  const botPos0 = snap0.position;

  // Fast path: already in reach and loaded.
  if (botPos0) {
    const read0 = createReadBlock(ctx);
    for (const p of initialPositions) {
      if (eyeDistanceFromEntity(botPos0, p) <= 4.2) {
        const view = read0(p);
        if (view?.known && view.ref && isStorageContainerName(view.name)) {
          const allHalves = resolveLoadedDoubleChest(p, view, read0);
          if (allHalves.some(h => isContainerLidBlocked(h, view.name, read0))) {
            return { ok: false, reason: 'LID_BLOCKED', detail: '箱子上方被实体方块遮挡无法打开' };
          }
          return { ok: true, ref: view.ref, position: p, positions: allHalves, name: view.name! };
        }
      }
    }
  }

  // Multi-hop loaded waypoints when target coordinate chunk is unloaded.
  let targetAnchor = initialPositions[0]!;
  let targetLoadedRef = tryRegisterPosition(ctx, targetAnchor);
  if (!targetLoadedRef) {
    for (let hop = 0; hop < maxHops; hop++) {
      ctx.check();
      if (opsLeft() < 2) return { ok: false, reason: 'BUDGET_EXHAUSTED' };
      const snap = ctx.query<{ position?: Point }>({ type: 'snapshot', radius: 16 });
      const cur = snap.position;
      if (!cur) break;
      const dx = targetAnchor.x + 0.5 - cur.x;
      const dz = targetAnchor.z + 0.5 - cur.z;
      const hDist = Math.hypot(dx, dz);
      if (hDist <= 3) break;
      const ux = dx / hDist;
      const uz = dz / hDist;

      let hopRef: string | undefined;
      for (const stepLen of [24, 18, 12, 8]) {
        if (stepLen > hDist && hDist > 10) continue;
        const d = Math.min(stepLen, Math.max(6, hDist - 2));
        for (const dy of [0, 1, -1, 2, -2, 3, -3]) {
          const wp = {
            x: Math.floor(cur.x + ux * d),
            y: Math.floor(cur.y + dy),
            z: Math.floor(cur.z + uz * d),
          };
          const ref = tryRegisterPosition(ctx, wp);
          if (ref) {
            hopRef = ref;
            break;
          }
        }
        if (hopRef) break;
      }
      if (!hopRef) break;

      try {
        await executeFn({ type: 'operate', operation: { type: 'navigate', targetRef: hopRef, range: 3 } }, navTimeoutMs);
      } catch (err) {
        if (err instanceof SkillRunError && err.code === 'ASCENT_BLOCKED' && opsLeft() >= 2) {
          try {
            await executeFn({ type: 'operate', operation: { type: 'navigate', targetRef: hopRef, range: 3 } }, navTimeoutMs);
          } catch {
            return { ok: false, reason: 'UNREACHABLE', detail: err.message };
          }
        } else {
          return { ok: false, reason: 'UNREACHABLE', detail: err instanceof Error ? err.message : String(err) };
        }
      }

      targetLoadedRef = tryRegisterPosition(ctx, targetAnchor);
      if (targetLoadedRef) break;
    }
  }

  if (!targetLoadedRef) {
    return { ok: false, reason: 'UNLOADED', detail: `坐标 (${targetAnchor.x},${targetAnchor.y},${targetAnchor.z}) 所在区块未加载` };
  }

  // Target chunk is loaded; resolve container block(s), optionally snapping nearby within approxDist.
  let resolvedPositions = [...initialPositions];
  const read1 = createReadBlock(ctx);
  let matchedHalf: { pos: Point; view: ContainerBlockView } | undefined;
  for (const p of resolvedPositions) {
    const v = read1(p);
    if (v?.known && isStorageContainerName(v.name)) {
      matchedHalf = { pos: p, view: v };
      break;
    }
  }

  if (!matchedHalf) {
    const firstView = read1(targetAnchor);
    const nearbyLoaded = findLoadedBlockPositions(ctx, 16, 32)
      .map(b => ({ ...b, dist: dist3(b.position, targetAnchor) }))
      .filter(b => b.dist <= approxDist)
      .sort((a, b) => a.dist - b.dist);
    if (nearbyLoaded.length > 0) {
      const picked = nearbyLoaded[0]!;
      targetAnchor = picked.position;
      const pv = read1(targetAnchor);
      if (pv?.known && isStorageContainerName(pv.name)) {
        matchedHalf = { pos: targetAnchor, view: pv };
      }
    } else if (firstView?.known) {
      return { ok: false, reason: 'NOT_CONTAINER', detail: `目标格当前为 ${firstView.name ?? '未知方块'}，不再是容器` };
    }
  }

  if (matchedHalf) {
    resolvedPositions = resolveLoadedDoubleChest(matchedHalf.pos, matchedHalf.view, read1);
    if (resolvedPositions.some(h => isContainerLidBlocked(h, matchedHalf!.view.name, read1))) {
      return { ok: false, reason: 'LID_BLOCKED', detail: '箱子上方被实体方块遮挡无法打开' };
    }
  }

  // Check if we are already within reach now (after hops or local offset).
  const snapCur = ctx.query<{ position?: Point }>({ type: 'snapshot', radius: 16 });
  const curPos = snapCur.position;
  if (curPos) {
    for (const p of resolvedPositions) {
      if (eyeDistanceFromEntity(curPos, p) <= 4.2) {
        const fresh = ctx.query<ContainerBlockView>({ type: 'inspect_block', position: p });
        if (fresh?.known && fresh.ref && isStorageContainerName(fresh.name)) {
          return { ok: true, ref: fresh.ref, position: p, positions: resolvedPositions, name: fresh.name! };
        }
      }
    }
  }

  if (opsLeft() < 1) return { ok: false, reason: 'BUDGET_EXHAUSTED' };

  // Find walkable stand positions around the container (great for shelf/2-block-high chests).
  const readStand = createReadBlock(ctx);
  const standPositions = curPos ? findContainerStandPositions(resolvedPositions, curPos, readStand, 3) : [];
  let navigated = false;
  let lastNavError: string | undefined;

  const tryNavPos = async (pos: Point, range: number): Promise<boolean> => {
    const navigateTo = options?.navigateTo;
    if (opsLeft() < 1) return false;
    if (!navigateTo) {
      const regRef = tryRegisterPosition(ctx, pos);
      if (!regRef) return false;
      try {
        await executeFn({ type: 'operate', operation: { type: 'navigate', targetRef: regRef, range } }, navTimeoutMs);
        return true;
      } catch (err) {
        if (err instanceof SkillRunError && err.code === 'ASCENT_BLOCKED' && opsLeft() >= 1) {
          try {
            await executeFn({ type: 'operate', operation: { type: 'navigate', targetRef: regRef, range } }, navTimeoutMs);
            return true;
          } catch (err2) {
            lastNavError = err2 instanceof Error ? err2.message : String(err2);
            return false;
          }
        }
        lastNavError = err instanceof Error ? err.message : String(err);
        return false;
      }
    }
    try {
      await navigateTo(pos, range, navTimeoutMs);
      return true;
    } catch (err) {
      if (err instanceof SkillRunError && (
        err.code === 'CANCELLED' || err.code === 'DEADLINE_EXCEEDED'
        || err.code === 'SKILL_ACTION_LIMIT' || err.code === 'SKILL_ACTION_BUDGET'
        || err.actionStatus === 'busy'
      )) throw err;
      lastNavError = err instanceof Error ? err.message : String(err);
      return false;
    }
  };

  for (const stand of standPositions) {
    if (await tryNavPos(stand, 1)) {
      navigated = true;
      break;
    }
  }
  if (!navigated) {
    navigated = await tryNavPos(targetAnchor, 2);
  }
  if (!navigated) {
    return { ok: false, reason: 'UNREACHABLE', detail: lastNavError ?? '无法走到箱子附近' };
  }

  const readFinal = createReadBlock(ctx);
  for (const p of resolvedPositions) {
    const fresh = readFinal(p);
    if (fresh?.known && fresh.ref && isStorageContainerName(fresh.name)) {
      const halves = resolveLoadedDoubleChest(p, fresh, readFinal);
      if (halves.some(h => isContainerLidBlocked(h, fresh.name, readFinal))) {
        return { ok: false, reason: 'LID_BLOCKED', detail: '箱子上方被实体方块遮挡无法打开' };
      }
      return { ok: true, ref: fresh.ref, position: p, positions: halves, name: fresh.name! };
    }
  }

  // Fallback near-scan if chest was discovered by approximate coordinate after walking into range.
  const nearbyAfter = findLoadedBlockPositions(ctx, 8, 16)
    .map(b => ({ ...b, dist: dist3(b.position, targetAnchor) }))
    .filter(b => b.dist <= approxDist)
    .sort((a, b) => a.dist - b.dist);
  for (const cand of nearbyAfter) {
    const fresh = readFinal(cand.position);
    if (fresh?.known && fresh.ref && isStorageContainerName(fresh.name)) {
      const halves = resolveLoadedDoubleChest(cand.position, fresh, readFinal);
      if (halves.some(h => isContainerLidBlocked(h, fresh.name, readFinal))) continue;
      return { ok: true, ref: fresh.ref, position: cand.position, positions: halves, name: fresh.name! };
    }
  }

  return { ok: false, reason: 'NOT_CONTAINER', detail: `到达 (${targetAnchor.x},${targetAnchor.y},${targetAnchor.z}) 后未找到可用容器` };
}

/**
 * Collect and deduplicate logical containers from:
 * 1. Explicit positions
 * 2. Persistent container_memory (reading both `positions` and `position`, both `slots` and `items`)
 * 3. Live find_blocks scan within radius (up to 32 blocks)
 * Double-chest halves are paired and merged into a single candidate.
 */
export function collectContainerCandidates(
  ctx: SkillContext,
  options?: {
    explicitPositions?: readonly Point[];
    searchRadius?: number;
    dimension?: string;
  },
): ContainerCandidate[] {
  const snap = ctx.query<{ position?: Point; dimension?: string }>({ type: 'snapshot', radius: 16 });
  const botPos = snap.position ?? { x: 0, y: 0, z: 0 };
  const dimension = options?.dimension ?? snap.dimension;
  const searchRadius = Math.max(4, Math.min(32, options?.searchRadius ?? 32));
  const readBlock = createReadBlock(ctx);

  const candidates: ContainerCandidate[] = [];
  const byCell = new Map<string, ContainerCandidate>();

  const minDistance = (positions: Point[]) => {
    let best = Infinity;
    for (const p of positions) {
      const d = dist3(botPos, p);
      if (d < best) best = d;
    }
    return best;
  };

  const upsert = (input: {
    id?: string;
    positions: Point[];
    block: string;
    source: ContainerCandidate['source'];
    status: ContainerCandidate['status'];
    items?: Map<string, number>;
    specialItems?: Set<string>;
    usedSlots?: number;
    capacity?: number;
  }) => {
    // Pair double-chest halves whenever loaded.
    const expandedMap = new Map<string, Point>();
    let resolvedBlock = input.block;
    for (const raw of input.positions) {
      const p = floorPoint(raw);
      expandedMap.set(pointKey(p), p);
      let loaded: ContainerBlockView | null = null;
      try {
        loaded = dist3(botPos, p) <= 32 ? readBlock(p) : null;
      } catch {
        loaded = null;
      }
      if (loaded?.known && isStorageContainerName(loaded.name)) {
        resolvedBlock = loaded.name!;
        for (const h of resolveLoadedDoubleChest(p, loaded, readBlock)) {
          expandedMap.set(pointKey(h), h);
        }
      }
    }
    const positions = [...expandedMap.values()].sort((a, b) => pointKey(a).localeCompare(pointKey(b)));
    if (positions.length === 0) return;

    const matched: ContainerCandidate[] = [];
    for (const p of positions) {
      const existing = byCell.get(pointKey(p));
      if (existing && !matched.includes(existing)) matched.push(existing);
    }

    if (matched.length === 0) {
      const cap = input.capacity ?? (positions.length >= 2 ? 54 : 27);
      const cand: ContainerCandidate = {
        id: input.id ?? positions.map(pointKey).join('|'),
        positions,
        block: resolvedBlock,
        source: input.source,
        status: input.status,
        distance: minDistance(positions),
        items: new Map(input.items ?? []),
        specialItems: new Set(input.specialItems ?? []),
        usedSlots: input.usedSlots ?? 0,
        capacity: cap,
      };
      candidates.push(cand);
      for (const p of cand.positions) byCell.set(pointKey(p), cand);
      return;
    }

    const primary = matched[0]!;
    for (const p of positions) {
      if (!primary.positions.some(q => pointKey(q) === pointKey(p))) {
        primary.positions.push(p);
      }
      byCell.set(pointKey(p), primary);
    }
    primary.positions.sort((a, b) => pointKey(a).localeCompare(pointKey(b)));
    primary.distance = minDistance(primary.positions);
    primary.capacity = Math.max(primary.capacity, primary.positions.length >= 2 ? 54 : 27);
    if (input.source === 'explicit') primary.source = 'explicit';
    if (input.status === 'historical' && primary.status !== 'historical') {
      primary.status = 'historical';
      if (input.items && input.items.size > 0) primary.items = new Map(input.items);
      if (input.specialItems) primary.specialItems = new Set(input.specialItems);
      if (input.usedSlots !== undefined) primary.usedSlots = input.usedSlots;
    }
    if (resolvedBlock && resolvedBlock !== 'unknown') primary.block = resolvedBlock;
  };

  for (const pos of options?.explicitPositions ?? []) {
    upsert({
      positions: [floorPoint(pos)],
      block: 'chest',
      source: 'explicit',
      status: 'discovered',
    });
  }

  try {
    const mem = ctx.query<{
      containers?: Array<{
        id?: string;
        position?: Point;
        positions?: Point[];
        block?: string;
        dimension?: string;
        status?: 'historical' | 'discovered' | 'invalidated';
        slots?: Array<{ name?: string; count?: number; special?: boolean }>;
        items?: Array<{ name?: string; count?: number; special?: boolean }>;
      }>;
    }>({ type: 'container_memory', items: [], limit: 32 });

    for (const c of mem.containers ?? []) {
      if (dimension && c.dimension && c.dimension !== dimension) continue;
      const rawPositions = Array.isArray(c.positions) && c.positions.length > 0
        ? c.positions
        : c.position
          ? [c.position]
          : [];
      if (rawPositions.length === 0) continue;

      const items = new Map<string, number>();
      const specialItems = new Set<string>();
      const slotEntries = Array.isArray(c.slots) ? c.slots : Array.isArray(c.items) ? c.items : [];
      for (const s of slotEntries) {
        if (!s?.name || !Number.isFinite(s.count) || (s.count ?? 0) <= 0) continue;
        if (s.special) {
          specialItems.add(s.name);
        } else {
          items.set(s.name, (items.get(s.name) ?? 0) + s.count!);
        }
      }
      upsert({
        id: c.id,
        positions: rawPositions,
        block: c.block ?? 'chest',
        source: 'memory',
        status: c.status ?? (slotEntries.length > 0 ? 'historical' : 'discovered'),
        items,
        specialItems,
        usedSlots: slotEntries.length,
        capacity: rawPositions.length >= 2 ? 54 : 27,
      });
    }
  } catch {
    // Ignore optional memory failures and continue with live scan.
  }

  for (const found of findLoadedBlockPositions(ctx, searchRadius, 64)) {
    upsert({
      positions: [found.position],
      block: found.name,
      source: 'live',
      status: 'discovered',
    });
  }

  return candidates;
}

/**
 * Inspect and withdraw needed items from explicit, remembered, or nearby containers.
 * Shared across `build_blueprint` (Option A restock) and `fetch_items`.
 */
export async function withdrawFromContainers(
  ctx: SkillContext,
  executeFn: ExecuteFn,
  neededByItem: Map<string, number>,
  options?: {
    explicitPositions?: readonly Point[];
    searchRadius?: number;
    maxContainers?: number;
    opsLeft?: () => number;
    countCurrentInventoryTowardTarget?: boolean;
    navigateTo?: (position: Point, range: number, timeoutMs?: number) => Promise<void>;
  },
): Promise<{
  withdrawn: Record<string, number>;
  containersChecked: number;
  skipped: Array<{ position: Point; reason: string }>;
}> {
  const withdrawn: Record<string, number> = {};
  const skipped: Array<{ position: Point; reason: string }> = [];
  const opsLeft = options?.opsLeft ?? (() => 99);
  const maxContainers = options?.maxContainers ?? 8;
  const checkInv = options?.countCurrentInventoryTowardTarget ?? true;

  if (neededByItem.size === 0 || opsLeft() < 2) {
    return { withdrawn, containersChecked: 0, skipped };
  }

  const candidates = collectContainerCandidates(ctx, {
    explicitPositions: options?.explicitPositions,
    searchRadius: options?.searchRadius ?? 32,
  });

  const matchedAmount = (c: ContainerCandidate) => {
    let total = 0;
    for (const item of neededByItem.keys()) {
      total += c.items.get(item) ?? 0;
    }
    return total;
  };

  const tierOf = (c: ContainerCandidate): number => {
    if (c.source === 'explicit') return 0;
    const hit = matchedAmount(c);
    if (c.status === 'historical' && hit > 0) return 1;
    if (c.status === 'discovered') return 2;
    if (c.status === 'invalidated') return 3;
    return 4; // known historical chest that previously did not list our item
  };

  candidates.sort((a, b) => {
    const ta = tierOf(a);
    const tb = tierOf(b);
    if (ta !== tb) return ta - tb;
    if (ta === 1) {
      const diff = matchedAmount(b) - matchedAmount(a);
      if (diff !== 0) return diff;
    }
    return a.distance - b.distance;
  });

  let containersChecked = 0;

  for (const cand of candidates) {
    if (containersChecked >= maxContainers || opsLeft() < 2) break;
    ctx.check();

    const outerSnap = checkInv
      ? ctx.query<{ inventory?: Array<{ name?: string; count?: number }> }>({ type: 'snapshot', radius: 8 })
      : undefined;
    const remainingEntries = [...neededByItem.entries()].filter(([item, need]) => {
      if (checkInv) {
        const held = (outerSnap?.inventory ?? []).filter(i => i.name === item).reduce((s, i) => s + (i.count ?? 0), 0);
        return held < need;
      }
      return (withdrawn[item] ?? 0) < need;
    });
    if (remainingEntries.length === 0) break;

    if (cand.status === 'historical' && cand.source !== 'explicit') {
      const hasUseful = remainingEntries.some(([item]) => (cand.items.get(item) ?? 0) > 0);
      if (!hasUseful && cand.distance > 24) continue;
    }

    const approached = await approachContainer(ctx, executeFn, cand.positions, {
      opsLeft,
      navTimeoutMs: 25_000,
      ...(options?.navigateTo ? { navigateTo: options.navigateTo } : {}),
    });
    if (!approached.ok) {
      skipped.push({ position: cand.positions[0]!, reason: approached.reason });
      continue;
    }

    if (opsLeft() < 2) break;
    containersChecked++;

    const liveItems = new Map<string, number>();
    const liveSpecial = new Set<string>();
    try {
      const res = await executeFn({
        type: 'operate',
        operation: { type: 'container_inspect', targetRef: approached.ref },
      });
      const contents = (res.data as { items?: Array<{ item?: { name?: string; count?: number; special?: boolean } | null }> } | undefined)?.items ?? [];
      for (const slot of contents) {
        const it = slot?.item;
        if (!it?.name || !Number.isFinite(it.count) || (it.count ?? 0) <= 0) continue;
        if (it.special) {
          liveSpecial.add(it.name);
        } else {
          liveItems.set(it.name, (liveItems.get(it.name) ?? 0) + it.count!);
        }
      }
    } catch (err) {
      skipped.push({ position: approached.position, reason: err instanceof Error ? err.message : 'INSPECT_FAILED' });
      continue;
    }

    for (const [item, totalNeed] of remainingEntries) {
      if (opsLeft() < 1) break;
      const available = liveItems.get(item) ?? 0;
      if (available <= 0) continue;

      let deficit: number;
      if (checkInv) {
        const curSnap = ctx.query<{ inventory?: Array<{ name?: string; count?: number }> }>({ type: 'snapshot', radius: 8 });
        const curHeld = (curSnap.inventory ?? []).filter(i => i.name === item).reduce((s, i) => s + (i.count ?? 0), 0);
        deficit = Math.max(0, totalNeed - curHeld);
      } else {
        deficit = Math.max(0, totalNeed - (withdrawn[item] ?? 0));
      }

      const want = Math.min(64, available, deficit);
      if (want <= 0) continue;
      if (liveSpecial.has(item)) {
        // Same item name has protected NBT/enchanted variant; avoid ambiguous name transfer.
        continue;
      }

      const freshBlock = ctx.query<ContainerBlockView>({ type: 'inspect_block', position: approached.position });
      if (!freshBlock.known || !freshBlock.ref) break;
      try {
        ctx.check();
        await executeFn({
          type: 'operate',
          operation: {
            type: 'container_transfer',
            targetRef: freshBlock.ref,
            direction: 'withdraw',
            item,
            count: want,
          },
        });
        withdrawn[item] = (withdrawn[item] ?? 0) + want;
        liveItems.set(item, available - want);
      } catch {
        // Ignore single-item withdrawal issue (e.g. full inventory) and continue with others.
      }
    }
  }

  return { withdrawn, containersChecked, skipped };
}

export type DepositTransferRecord = {
  position?: Point;
  dimension?: string;
  count: number;
  containerBefore?: number;
  containerAfter?: number;
  inventoryDelta?: number;
};

/**
 * Deposit items into an explicit containerRef, explicit coordinate (including multi-hop / shelf stand),
 * or automatically select best remembered / nearby containers with overflow across multiple chests.
 */
export async function depositToContainers(
  ctx: SkillContext,
  executeFn: ExecuteFn,
  item: string,
  count: number,
  options?: {
    containerRef?: string;
    position?: Point;
    searchRadius?: number;
    maxContainers?: number;
    opsLeft?: () => number;
  },
): Promise<{
  deposited: number;
  remaining: number;
  transfers: DepositTransferRecord[];
  primaryTransfer?: DepositTransferRecord;
  skipped: Array<{ position: Point; reason: string }>;
  error?: { code: string; message: string };
}> {
  const opsLeft = options?.opsLeft ?? (() => 99);
  const transfers: DepositTransferRecord[] = [];
  const skipped: Array<{ position: Point; reason: string }> = [];

  const doTransfer = async (ref: string, depositCount: number): Promise<DepositTransferRecord> => {
    const res = await executeFn({
      type: 'operate',
      operation: {
        type: 'container_transfer',
        targetRef: ref,
        direction: 'deposit',
        item,
        count: depositCount,
      },
    });
    const t = (res.data as { transfer?: DepositTransferRecord } | undefined)?.transfer;
    return {
      count: t?.count ?? depositCount,
      ...(t?.position ? { position: t.position } : {}),
      ...(t?.dimension ? { dimension: t.dimension } : {}),
      ...(t?.containerBefore !== undefined ? { containerBefore: t.containerBefore } : {}),
      ...(t?.containerAfter !== undefined ? { containerAfter: t.containerAfter } : {}),
      ...(t?.inventoryDelta !== undefined ? { inventoryDelta: t.inventoryDelta } : {}),
    };
  };

  // Mode A: explicit containerRef provided.
  if (options?.containerRef) {
    try {
      await executeFn({ type: 'operate', operation: { type: 'navigate', targetRef: options.containerRef, range: 2 } }, 30_000);
    } catch (err) {
      if (err instanceof SkillRunError && err.code === 'ASCENT_BLOCKED') {
        await executeFn({ type: 'operate', operation: { type: 'navigate', targetRef: options.containerRef, range: 2 } }, 30_000);
      } else {
        throw err;
      }
    }
    const rec = await doTransfer(options.containerRef, count);
    transfers.push(rec);
    return {
      deposited: rec.count,
      remaining: Math.max(0, count - rec.count),
      transfers,
      primaryTransfer: rec,
      skipped,
    };
  }

  // Mode B: explicit chest coordinate provided (supports multi-hop unloaded chunks + shelf stand).
  if (options?.position) {
    const targetPos = floorPoint(options.position);
    const approached = await approachContainer(ctx, executeFn, [targetPos], {
      opsLeft,
      navTimeoutMs: 30_000,
      allowApproximateWithin: 2.5,
    });
    if (!approached.ok) {
      const code = approached.reason === 'LID_BLOCKED'
        ? 'CONTAINER_LID_BLOCKED'
        : approached.reason === 'NOT_CONTAINER'
          ? 'CONTAINER_NOT_FOUND'
          : approached.reason === 'UNLOADED'
            ? 'POSITION_NOT_OBSERVED'
            : 'CONTAINER_UNREACHABLE';
      return {
        deposited: 0,
        remaining: count,
        transfers,
        skipped: [{ position: targetPos, reason: approached.reason }],
        error: { code, message: approached.detail ?? `无法到达或打开 (${targetPos.x},${targetPos.y},${targetPos.z}) 处的容器` },
      };
    }
    const rec = await doTransfer(approached.ref, count);
    transfers.push(rec);
    return {
      deposited: rec.count,
      remaining: Math.max(0, count - rec.count),
      transfers,
      primaryTransfer: rec,
      skipped,
    };
  }

  // Mode C: autonomous smart selection across remembered + nearby 32-block containers with multi-chest overflow.
  const maxContainers = options?.maxContainers ?? 4;
  const candidates = collectContainerCandidates(ctx, { searchRadius: options?.searchRadius ?? 32 });
  if (candidates.length === 0) {
    return {
      deposited: 0,
      remaining: count,
      transfers,
      skipped,
      error: { code: 'CONTAINER_NOT_FOUND', message: '附近 32 格与记忆中都没有找到可用容器（箱子/木桶/潜影盒）' },
    };
  }

  const tierOf = (c: ContainerCandidate): number => {
    const hasSameItem = (c.items.get(item) ?? 0) > 0;
    const likelyHasSpace = c.status !== 'historical' || c.usedSlots < c.capacity || hasSameItem;
    if (c.status === 'historical' && hasSameItem && likelyHasSpace) return 0;
    if (c.status === 'historical' && likelyHasSpace) return 1;
    if (c.status === 'discovered') return 2;
    if (c.status === 'invalidated') return 3;
    return 4;
  };

  candidates.sort((a, b) => {
    const ta = tierOf(a);
    const tb = tierOf(b);
    if (ta !== tb) return ta - tb;
    return a.distance - b.distance;
  });

  const stackCap = estimatedStackLimit(item);
  let remaining = count;
  let inspectedOrTried = 0;

  for (const cand of candidates) {
    if (remaining <= 0 || inspectedOrTried >= maxContainers || opsLeft() < 2) break;
    ctx.check();

    const approached = await approachContainer(ctx, executeFn, cand.positions, {
      opsLeft,
      navTimeoutMs: 25_000,
    });
    if (!approached.ok) {
      skipped.push({ position: cand.positions[0]!, reason: approached.reason });
      continue;
    }

    if (opsLeft() < 2) break;
    inspectedOrTried++;

    let freeCapacity = stackCap * (cand.positions.length >= 2 ? 54 : 27);
    let canInspect = true;
    try {
      const inspectRes = await executeFn({
        type: 'operate',
        operation: { type: 'container_inspect', targetRef: approached.ref },
      });
      const slots = (inspectRes.data as { items?: Array<{ item?: { name?: string; count?: number } | null }> } | undefined)?.items;
      if (Array.isArray(slots) && slots.length > 0) {
        let free = 0;
        for (const s of slots) {
          if (!s?.item) {
            free += stackCap;
          } else if (s.item.name === item && Number.isFinite(s.item.count)) {
            free += Math.max(0, stackCap - s.item.count!);
          }
        }
        freeCapacity = free;
      }
    } catch {
      canInspect = false;
    }

    if (canInspect && freeCapacity <= 0) {
      skipped.push({ position: approached.position, reason: 'CONTAINER_FULL' });
      continue;
    }

    const toDeposit = Math.min(remaining, Math.max(1, freeCapacity));
    const freshBlock = ctx.query<ContainerBlockView>({ type: 'inspect_block', position: approached.position });
    if (!freshBlock.known || !freshBlock.ref) {
      skipped.push({ position: approached.position, reason: 'BLOCK_LOST' });
      continue;
    }

    try {
      const rec = await doTransfer(freshBlock.ref, toDeposit);
      transfers.push(rec);
      remaining = Math.max(0, remaining - rec.count);
    } catch (err) {
      skipped.push({ position: approached.position, reason: err instanceof Error ? err.message : 'TRANSFER_FAILED' });
    }
  }

  const deposited = count - remaining;
  if (deposited === 0) {
    return {
      deposited: 0,
      remaining,
      transfers,
      skipped,
      error: {
        code: skipped.every(s => s.reason === 'CONTAINER_FULL') ? 'CONTAINER_FULL' : 'CONTAINER_NOT_FOUND',
        message: '已检查附近与记忆中的容器，但没有可放入物品的空余箱子',
      },
    };
  }

  return {
    deposited,
    remaining,
    transfers,
    primaryTransfer: transfers[0],
    skipped,
  };
}
