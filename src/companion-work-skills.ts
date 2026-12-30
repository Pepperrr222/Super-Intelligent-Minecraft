import { z } from 'zod';
import { recipeSelectionSchema } from './schema.js';
import { SkillRunError, type SkillContext, type SkillDefinition, type SkillRunResult, type SkillStatus } from './skill-runtime.js';
import { depositToContainers, withdrawFromContainers } from './containers.js';
import { ITEM_TAG_GROUPS } from './goal-verification.js';
import { performArrivalGreeting } from './companion-presence.js';
import { resolveBlockSearchTargets } from './cognitive/mc-knowledge.js';

type Point = { x: number; y: number; z: number };
type Snapshot = {
  version: string;
  sessionId: string;
  dimension: string;
  position: Point;
  heldItem?: { name: string; count?: number } | null;
  inventory: Array<{ name: string; count: number }>;
  entities?: Array<{ ref: string; username?: string; position: Point }>;
};
type BlockObservation = {
  known: boolean;
  ref?: string;
  name?: string;
  position?: Point;
  diggable?: boolean;
};

const targetRef = z.string().uuid();
const itemName = z.string().min(1).max(100);

export const V2_WOOD_TYPES = [
  'oak_log', 'spruce_log', 'birch_log', 'jungle_log',
  'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log',
] as const;

export const gatherWoodParams = z.object({
  count: z.number().int().min(1).max(16),
  woodType: z.enum(V2_WOOD_TYPES).optional(),
  searchRadius: z.number().int().min(4).max(24).default(16),
  maxTrees: z.number().int().min(1).max(4).default(3),
}).strict();

export const craftItemParams = z.object({
  item: itemName,
  count: z.number().int().min(1).max(64),
  tableRef: targetRef.optional(),
  recipeRef: recipeSelectionSchema.optional(),
  searchRadius: z.number().int().min(2).max(16).default(8),
}).strict();

const pointSchema = z.object({ x: z.number().finite(), y: z.number().finite(), z: z.number().finite() }).strict();

export const storeItemsParams = z.object({
  containerRef: targetRef.optional(),
  position: pointSchema.optional(),
  item: itemName,
  count: z.number().int().min(1).max(2304),
  searchRadius: z.number().int().min(4).max(32).default(32),
  maxContainers: z.number().int().min(1).max(8).default(4),
}).strict();

export const fetchItemsParams = z.object({
  items: z.array(z.object({ item: itemName, count: z.number().int().min(1).max(2304) }).strict()).min(1).max(12),
  positions: z.array(pointSchema).max(6).optional(),
  searchRadius: z.number().int().min(4).max(32).default(32),
  maxContainers: z.number().int().min(1).max(10).default(8),
}).strict();

export const smeltItemsParams = z.object({
  furnaceRef: targetRef.optional(),
  input: itemName,
  output: itemName,
  count: z.number().int().min(1).max(10),
  fuel: itemName.optional(),
  fuelCount: z.number().int().min(1).max(64).optional(),
  searchRadius: z.number().int().min(2).max(16).default(12),
}).strict().refine(
  value => (value.fuel === undefined) === (value.fuelCount === undefined),
  'fuel 与 fuelCount 必须同时提供或同时省略',
);

export const deliverToPlayerParams = z.object({
  player: z.string().trim().min(1).max(32),
  item: itemName,
  count: z.number().int().min(1).max(64),
  distance: z.number().min(1).max(6).default(2.5),
}).strict();

export const mineBlocksParams = z.object({
  block: itemName,
  dropItem: itemName.optional(),
  count: z.number().int().min(1).max(16),
  searchRadius: z.number().int().min(4).max(24).default(16),
}).strict();

export const exploreForResourceParams = z.object({
  blocks: z.array(itemName).min(1).max(8),
  exposedOnly: z.boolean().default(true),
  stepDistance: z.number().int().min(8).max(24).default(16),
  maxHops: z.number().int().min(1).max(6).default(4),
  minHops: z.number().int().min(0).max(4).default(0),
  searchRadius: z.number().int().min(8).max(24).default(16),
}).strict();

const BLOCK_TAG_MEMBERS: Record<string, readonly string[]> = {
  '#logs': [
    ...ITEM_TAG_GROUPS['#logs']!,
    'stripped_oak_log', 'stripped_spruce_log', 'stripped_birch_log', 'stripped_jungle_log',
    'stripped_acacia_log', 'stripped_dark_oak_log', 'stripped_mangrove_log', 'stripped_cherry_log',
    'stripped_crimson_stem', 'stripped_warped_stem',
    'crimson_hyphae', 'warped_hyphae', 'stripped_crimson_hyphae', 'stripped_warped_hyphae',
  ],
  '#planks': [
    ...ITEM_TAG_GROUPS['#planks']!,
    'bamboo_planks',
  ],
  '#leaves': [
    'oak_leaves', 'spruce_leaves', 'birch_leaves', 'jungle_leaves',
    'acacia_leaves', 'dark_oak_leaves', 'mangrove_leaves', 'cherry_leaves',
    'azalea_leaves', 'flowering_azalea_leaves',
  ],
  '#wool': [
    'white_wool', 'orange_wool', 'magenta_wool', 'light_blue_wool',
    'yellow_wool', 'lime_wool', 'pink_wool', 'gray_wool',
    'light_gray_wool', 'cyan_wool', 'purple_wool', 'blue_wool',
    'brown_wool', 'green_wool', 'red_wool', 'black_wool',
  ],
  '#ores': [
    'coal_ore', 'deepslate_coal_ore',
    'iron_ore', 'deepslate_iron_ore',
    'copper_ore', 'deepslate_copper_ore',
    'gold_ore', 'deepslate_gold_ore',
    'redstone_ore', 'deepslate_redstone_ore',
    'emerald_ore', 'deepslate_emerald_ore',
    'lapis_ore', 'deepslate_lapis_ore',
    'diamond_ore', 'deepslate_diamond_ore',
    'nether_gold_ore', 'nether_quartz_ore', 'ancient_debris',
  ],
  '#coal_ores': ['coal_ore', 'deepslate_coal_ore'],
  '#iron_ores': ['iron_ore', 'deepslate_iron_ore'],
  '#copper_ores': ['copper_ore', 'deepslate_copper_ore'],
  '#gold_ores': ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'],
  '#redstone_ores': ['redstone_ore', 'deepslate_redstone_ore'],
  '#emerald_ores': ['emerald_ore', 'deepslate_emerald_ore'],
  '#lapis_ores': ['lapis_ore', 'deepslate_lapis_ore'],
  '#diamond_ores': ['diamond_ore', 'deepslate_diamond_ore'],
};

const BLOCK_TAG_SETS: Record<string, ReadonlySet<string>> = Object.fromEntries(
  Object.entries(BLOCK_TAG_MEMBERS).map(([tag, names]) => [tag, new Set(names)]),
);

const ORE_DROP_ITEMS = new Set([
  'coal', 'raw_iron', 'raw_copper', 'raw_gold', 'gold_nugget',
  'quartz', 'diamond', 'emerald', 'lapis_lazuli', 'redstone', 'ancient_debris',
]);

function normalizeBlockSpec(spec: string): string {
  const trimmed = spec.trim();
  if (trimmed.startsWith('#minecraft:')) return `#${trimmed.slice('#minecraft:'.length)}`;
  if (trimmed.startsWith('minecraft:')) return trimmed.slice('minecraft:'.length);
  return trimmed;
}

export function matchesBlockSpec(actualName: string, expectedSpec: string): boolean {
  const spec = normalizeBlockSpec(expectedSpec);
  if (!spec.startsWith('#')) return actualName === spec;
  if (spec === '#logs') {
    return Boolean(
      ITEM_TAG_GROUPS['#logs']?.has(actualName)
      || actualName.endsWith('_log')
      || actualName.endsWith('_stem')
      || actualName.endsWith('_hyphae'),
    );
  }
  if (spec === '#planks') {
    return Boolean(ITEM_TAG_GROUPS['#planks']?.has(actualName) || actualName.endsWith('_planks'));
  }
  if (spec === '#leaves') return actualName.endsWith('_leaves');
  if (spec === '#wool') return actualName.endsWith('_wool');
  if (spec === '#ores') return actualName.endsWith('_ore') || actualName === 'ancient_debris';
  const group = BLOCK_TAG_SETS[spec] ?? ITEM_TAG_GROUPS[spec];
  return group ? group.has(actualName) : actualName === spec;
}

function matchesDropItemSpec(actualItem: string, expectedSpec: string): boolean {
  const spec = normalizeBlockSpec(expectedSpec);
  if (!spec.startsWith('#')) return actualItem === spec;
  if (spec === '#ores') return actualItem.endsWith('_ore') || ORE_DROP_ITEMS.has(actualItem);
  return matchesBlockSpec(actualItem, spec);
}

function expandBlockSpecs(specs: readonly string[]): string[] {
  const expanded: string[] = [];
  const seen = new Set<string>();
  for (const raw of specs) {
    const spec = normalizeBlockSpec(raw);
    const members = BLOCK_TAG_MEMBERS[spec];
    if (members) {
      for (const m of members) {
        if (!seen.has(m)) {
          seen.add(m);
          expanded.push(m);
        }
      }
    } else if (!seen.has(spec)) {
      seen.add(spec);
      expanded.push(spec);
    }
  }
  return expanded;
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const countItem = (snapshot: Snapshot, name: string) =>
  snapshot.inventory.filter(entry => matchesDropItemSpec(entry.name, name)).reduce((sum, entry) => sum + entry.count, 0);

function matchingInventoryCounts(snapshot: Snapshot, spec: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const entry of snapshot.inventory) {
    if (!matchesDropItemSpec(entry.name, spec)) continue;
    out[entry.name] = (out[entry.name] ?? 0) + entry.count;
  }
  return out;
}

function observeWorld(ctx: SkillContext, original?: Snapshot, radius = 16): Snapshot {
  const snapshot = ctx.query<Snapshot>({ type: 'snapshot', radius });
  if (snapshot.version !== '1.21.1') throw new SkillRunError('UNSUPPORTED_VERSION', '伙伴技能目前仅适配 1.21.1');
  if (!snapshot.sessionId || !snapshot.dimension || !snapshot.position || !Array.isArray(snapshot.inventory)) {
    throw new SkillRunError('OBSERVATION_INCOMPLETE', '技能所需世界状态不完整');
  }
  if (original && (snapshot.sessionId !== original.sessionId || snapshot.dimension !== original.dimension)) {
    throw new SkillRunError('WORLD_CHANGED', '连接或维度已改变，技能停止并保留已有结果');
  }
  return snapshot;
}

const isHardControlFailure = (error: unknown): boolean =>
  error instanceof SkillRunError && (
    error.code === 'CANCELLED'
    || error.code === 'DEADLINE_EXCEEDED'
    || error.code === 'SKILL_ACTION_LIMIT'
    || error.code === 'SKILL_ACTION_BUDGET'
    || error.actionStatus === 'busy'
  );

const leavesFor = (woodType: string) => woodType.replace(/_log$/u, '_leaves');
const canopyNear = (log: Point, leaf: Point) =>
  Math.abs(log.x - leaf.x) <= 2 && Math.abs(log.z - leaf.z) <= 2 && leaf.y >= log.y && leaf.y <= log.y + 8;
const withinTree = (pos: Point, tree: { x: number; z: number }) =>
  Math.abs(pos.x - tree.x) <= 2 && Math.abs(pos.z - tree.z) <= 2;

const AIR_BLOCK_NAMES = new Set(['air', 'cave_air', 'void_air']);
const MAX_WOOD_VERTICAL_REACH = 4;
const MAX_WOOD_EYE_REACH = 4.5;

function isDiggableBlock(obs: BlockObservation | undefined): obs is BlockObservation & { known: true; ref: string; name: string } {
  return Boolean(
    obs
    && obs.known
    && obs.ref
    && typeof obs.name === 'string'
    && !AIR_BLOCK_NAMES.has(obs.name)
    && obs.diggable === true,
  );
}

function eyeDistanceToBlockCenter(botPos: Point, blockPos: Point): number {
  return distance(
    { x: botPos.x, y: botPos.y + 1.62, z: botPos.z },
    { x: blockPos.x + 0.5, y: blockPos.y + 0.5, z: blockPos.z + 0.5 },
  );
}

function isLogHeightReachable(botPos: Point, blockPos: Point): boolean {
  const dy = Math.floor(blockPos.y) - Math.floor(botPos.y);
  return dy >= -2 && dy <= MAX_WOOD_VERTICAL_REACH;
}

function blockCoordKey(pos: Point): string {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function findKnownBlocks(ctx: SkillContext, names: string[], radius: number, limit = 128, exposedOnly = false): BlockObservation[] {
  const expanded = expandBlockSpecs(names);
  const results: BlockObservation[] = [];
  const seenPos = new Set<string>();
  const chunkSize = 32; // find_blocks schema caps names at 32 items per query
  for (let i = 0; i < expanded.length; i += chunkSize) {
    const chunk = expanded.slice(i, i + chunkSize);
    const found = ctx.query<{ blocks?: BlockObservation[] }>({
      type: 'find_blocks',
      names: chunk,
      radius,
      limit,
      ...(exposedOnly ? { exposedOnly: true } : {}),
    });
    for (const block of found.blocks ?? []) {
      if (!block.known || !block.position || typeof block.name !== 'string') continue;
      if (!names.some(spec => matchesBlockSpec(block.name!, spec))) continue;
      const key = `${Math.floor(block.position.x)},${Math.floor(block.position.y)},${Math.floor(block.position.z)}`;
      if (seenPos.has(key)) continue;
      seenPos.add(key);
      results.push(block);
      if (results.length >= limit) return results;
    }
  }
  return results;
}

function eligibleLogs(
  logs: BlockObservation[],
  leaves: BlockObservation[],
  origin: Point,
): Array<{ block: BlockObservation; distance: number; reachableHeight: boolean }> {
  return logs
    .filter(block => block.position
      && block.diggable !== false
      && typeof block.name === 'string'
      && !AIR_BLOCK_NAMES.has(block.name)
      && leaves.some(leaf => leaf.position && canopyNear(block.position!, leaf.position)))
    .map(block => ({
      block,
      distance: distance(origin, block.position!),
      reachableHeight: isLogHeightReachable(origin, block.position!),
    }))
    .sort((a, b) => {
      if (a.reachableHeight !== b.reachableHeight) return a.reachableHeight ? -1 : 1;
      const horizA = Math.hypot(a.block.position!.x - origin.x, a.block.position!.z - origin.z);
      const horizB = Math.hypot(b.block.position!.x - origin.x, b.block.position!.z - origin.z);
      if (Math.abs(horizA - horizB) <= 2 && a.block.position!.y !== b.block.position!.y) {
        return a.block.position!.y - b.block.position!.y;
      }
      return a.distance - b.distance || a.block.position!.y - b.block.position!.y;
    });
}

async function navigateToPosition(ctx: SkillContext, position: Point, range: number, timeoutMs = 12_000): Promise<void> {
  const registered = ctx.query<{ target?: { ref?: string } }>({
    type: 'register_position',
    position: { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) },
  });
  const ref = registered?.target?.ref;
  if (!ref) throw new SkillRunError('POSITION_NOT_OBSERVED', '无法登记目标坐标引用');
  await ctx.execute({ type: 'operate', operation: { type: 'navigate', targetRef: ref, range } }, { timeoutMs });
}

const RECOVERABLE_NAVIGATION_CODES = new Set(['NO_PATH', 'NAV_NO_PROGRESS', 'GOAL_NOT_REACHED']);
const NAVIGATION_OBSTACLE_NAMES = new Set(['short_grass', 'tall_grass', 'fern', 'large_fern']);
const DROP_SWEEP_RADIUS = 6;

function isNavigationObstacle(name: string): boolean {
  return NAVIGATION_OBSTACLE_NAMES.has(name) || name.endsWith('_leaves');
}

async function clearNearbyNavigationObstacles(ctx: SkillContext, target: Point, limit = 6): Promise<number> {
  try {
    const blocks = findKnownBlocks(ctx, ['#leaves', 'short_grass', 'tall_grass', 'fern', 'large_fern'], 5, 24)
      .filter(block => block.position
        && block.diggable !== false
        && typeof block.name === 'string'
        && Math.abs(Math.floor(block.position.x) - Math.floor(target.x)) <= 4
        && Math.abs(Math.floor(block.position.z) - Math.floor(target.z)) <= 4
        && Math.floor(block.position.y) >= Math.floor(target.y) - 1
        && Math.floor(block.position.y) <= Math.floor(target.y) + 4)
      .sort((a, b) => distance(target, a.position!) - distance(target, b.position!));
    let cleared = 0;
    for (const candidate of blocks.slice(0, limit)) {
      ctx.check();
      let fresh: BlockObservation;
      try {
        fresh = ctx.query<BlockObservation>({ type: 'inspect_block', position: candidate.position! });
      } catch (error) {
        if (isHardControlFailure(error)) throw error;
        continue;
      }
      if (!isDiggableBlock(fresh) || !isNavigationObstacle(fresh.name)) continue;
      try {
        await ctx.execute({ type: 'operate', operation: { type: 'dig', targetRef: fresh.ref } });
        cleared++;
      } catch (error) {
        if (isHardControlFailure(error)) throw error;
      }
    }
    if (cleared > 0) ctx.report('清理附近挡路树叶/高草', { cleared, target });
    return cleared;
  } catch (error) {
    if (isHardControlFailure(error)) throw error;
    return 0;
  }
}

async function navigateWithRecovery(
  ctx: SkillContext,
  position: Point,
  range: number,
  timeoutMs = 12_000,
): Promise<void> {
  try {
    await navigateToPosition(ctx, position, range, timeoutMs);
    return;
  } catch (error) {
    if (isHardControlFailure(error)) throw error;
    if (!(error instanceof SkillRunError) || !RECOVERABLE_NAVIGATION_CODES.has(error.code)) throw error;
    ctx.check();
    await clearNearbyNavigationObstacles(ctx, position);
    const base = { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
    const offsets: ReadonlyArray<readonly [number, number]> = [[1, 0], [0, 1], [-1, 0], [0, -1], [2, 0], [0, 2], [-2, 0], [0, -2]];
    let lastError: unknown = error;
    for (let attempt = 0; attempt < 2; attempt++) {
      ctx.check();
      const [dx, dz] = offsets[attempt]!;
      try {
        await navigateToPosition(ctx, { x: base.x + dx, y: base.y, z: base.z + dz }, Math.max(range, 1), timeoutMs);
        ctx.report('导航受阻后改用相邻站位', { target: position, fallback: { x: base.x + dx, y: base.y, z: base.z + dz } });
        return;
      } catch (fallbackError) {
        if (isHardControlFailure(fallbackError)) throw fallbackError;
        if (!(fallbackError instanceof SkillRunError) || !RECOVERABLE_NAVIGATION_CODES.has(fallbackError.code)) throw fallbackError;
        lastError = fallbackError;
      }
    }
    throw lastError;
  }
}

async function stepAsideIfStandingOn(ctx: SkillContext, before: Snapshot, target: Point): Promise<void> {
  const current = observeWorld(ctx, before);
  const feet = {
    x: Math.floor(current.position.x),
    y: Math.floor(current.position.y),
    z: Math.floor(current.position.z),
  };
  if (feet.x !== Math.floor(target.x) || feet.y !== Math.floor(target.y) || feet.z !== Math.floor(target.z)) return;
  const offsets: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (const [dx, dz] of offsets) {
    ctx.check();
    try {
      await navigateWithRecovery(ctx, { x: feet.x + dx, y: feet.y, z: feet.z + dz }, 1, 6_000);
      return;
    } catch (error) {
      if (isHardControlFailure(error)) throw error;
    }
  }
}

async function clearBlockingLeaves(
  ctx: SkillContext,
  leavesType: string,
  center: Point,
  limit = 6,
): Promise<number> {
  const current = ctx.query<Snapshot>({ type: 'snapshot', radius: 8 });
  if (!current.position) return 0;
  const candidates = findKnownBlocks(ctx, [leavesType], 8, 64)
    .filter(block => block.position
      && block.diggable === true
      && typeof block.name === 'string'
      && !AIR_BLOCK_NAMES.has(block.name)
      && Math.abs(block.position.x - center.x) <= 3
      && Math.abs(block.position.z - center.z) <= 3
      && block.position.y >= center.y - 1
      && block.position.y <= center.y + 2
      && eyeDistanceToBlockCenter(current.position, block.position) <= MAX_WOOD_EYE_REACH)
    .sort((a, b) => distance(current.position, a.position!) - distance(current.position, b.position!))
    .slice(0, limit);

  let cleared = 0;
  for (const candidate of candidates) {
    ctx.check();
    const fresh = ctx.query<BlockObservation>({ type: 'inspect_block', position: candidate.position! });
    if (!isDiggableBlock(fresh) || fresh.name !== leavesType) continue;
    try {
      await ctx.execute({ type: 'operate', operation: { type: 'dig', targetRef: fresh.ref } });
      cleared++;
    } catch (error) {
      if (isHardControlFailure(error)) throw error;
    }
  }
  if (cleared > 0) ctx.report('清理树冠挡路树叶', { cleared, leavesType });
  return cleared;
}

const common = { supportedVersions: ['1.21.1'], risk: 'low' as const, idempotent: false };

export const v2GatherWoodSkill: SkillDefinition<z.infer<typeof gatherWoodParams>> = {
  ...common,
  id: 'gather_wood',
  description: '在已加载范围内采集原木：自动选择附近带树叶的树种、遇树冠挡路时从外侧清理局部树叶并核对真实背包增量',
  inputSchema: gatherWoodParams,
  requiredCapabilities: ['observe', 'navigate', 'dig', 'wait'],
  async run(params, ctx) {
    let selectedType: string | null = params.woodType ?? null;
    let baseline: number | undefined;
    let gained = 0;
    const buildOutput = () => ({
      requested: params.count,
      collected: gained,
      gained,
      woodType: selectedType,
      collection: {
        source: 'gather_wood' as const,
        items: selectedType && gained > 0 ? { [selectedType]: gained } : {},
      },
    });
    const makeResult = (status: SkillStatus, code?: string, message?: string): SkillRunResult => ({
      status,
      output: buildOutput(),
      ...(code ? { error: { code, message: message ?? code } } : {}),
      partialEffects: gained > 0 && selectedType ? [`已采集并入包 ${gained} 个 ${selectedType}`] : [],
    });

    try {
      ctx.check();
      const initial = observeWorld(ctx, undefined, Math.min(16, params.searchRadius));
      if (!selectedType) {
        let best: { type: string; reachableCount: number; count: number; nearest: number } | undefined;
        for (const wood of V2_WOOD_TYPES) {
          const logs = findKnownBlocks(ctx, [wood], params.searchRadius, 64);
          if (!logs.length) continue;
          const leaves = findKnownBlocks(ctx, [leavesFor(wood)], params.searchRadius, 64);
          const eligible = eligibleLogs(logs, leaves, initial.position);
          if (!eligible.length) continue;
          const reachableCount = eligible.filter(e => e.reachableHeight).length;
          const candidate = { type: wood, reachableCount, count: eligible.length, nearest: eligible[0]!.distance };
          if (
            !best
            || (candidate.reachableCount > 0) !== (best.reachableCount > 0) && candidate.reachableCount > 0
            || ((candidate.reachableCount > 0) === (best.reachableCount > 0) && (
              candidate.reachableCount > best.reachableCount
              || (candidate.reachableCount === best.reachableCount && (
                candidate.count > best.count
                || (candidate.count === best.count && candidate.nearest < best.nearest)
              ))
            ))
          ) {
            best = candidate;
          }
        }
        if (!best) return makeResult('blocked', 'NO_ELIGIBLE_TREE', '附近没有观测到带树叶的原木');
        selectedType = best.type;
        ctx.report(`选择附近可用树种 ${selectedType}`, { woodType: selectedType });
      }

      const woodType = selectedType;
      const leavesType = leavesFor(woodType);
      baseline = countItem(initial, woodType);

      let activeTree: { x: number; z: number } | undefined;
      const skippedTrees: Array<{ x: number; z: number }> = [];
      const skippedBlocks = new Set<string>();
      let pickupFailures = 0;
      let lastTargetFailure: { code: string; message: string } | undefined;

      const isSkipped = (pos: Point) => skippedTrees.some(t => withinTree(pos, t)) || skippedBlocks.has(blockCoordKey(pos));
      const skipTree = (error: unknown, pos: Point, action: string): SkillRunResult | undefined => {
        if (isHardControlFailure(error)) throw error;
        const code = error instanceof SkillRunError ? error.code : 'TARGET_FAILED';
        const message = error instanceof Error ? error.message : String(error);
        lastTargetFailure = { code, message };
        skippedTrees.push(activeTree ?? { x: pos.x, z: pos.z });
        activeTree = undefined;
        ctx.report(`${action}受阻，换一棵树`, { code, position: pos });
        if (skippedTrees.length >= params.maxTrees) {
          return makeResult(gained > 0 ? 'partial' : 'blocked', 'NO_REACHABLE_TARGET', `连续 ${skippedTrees.length} 棵树无法接近或挖掘（${code}）`);
        }
        return undefined;
      };

      for (let round = 0; round < params.count * 2 + params.maxTrees + 4; round++) {
        ctx.check();
        const current = observeWorld(ctx, initial);
        gained = Math.max(0, countItem(current, woodType) - baseline);
        if (gained >= params.count) return makeResult('succeeded');

        const logs = findKnownBlocks(ctx, [woodType], params.searchRadius, 96)
          .filter(b => b.position && !skippedBlocks.has(blockCoordKey(b.position)));
        let candidates = activeTree
          ? logs.filter(b => b.position && withinTree(b.position, activeTree!) && isLogHeightReachable(current.position, b.position))
          : [];
        if (!candidates.length) {
          activeTree = undefined;
          const leaves = findKnownBlocks(ctx, [leavesType], params.searchRadius, 96);
          const eligible = eligibleLogs(logs, leaves, current.position).filter(entry => !isSkipped(entry.block.position!));
          const reachableEligible = eligible.filter(entry => entry.reachableHeight);
          if (!reachableEligible.length) {
            if (pickupFailures > 0) return makeResult('partial', 'PICKUP_UNCONFIRMED', '已挖掘原木但未观测到进入背包');
            if (eligible.length > 0) {
              return makeResult(
                gained > 0 ? 'partial' : 'blocked',
                'NO_REACHABLE_TARGET',
                `附近剩余 ${woodType} 均位于高空树冠（相对当前高度 dy > ${MAX_WOOD_VERTICAL_REACH} 格，超出触达范围），请换一棵更低的树或使用 explore_for_resource`,
              );
            }
            if (lastTargetFailure) {
              return makeResult(gained > 0 ? 'partial' : 'blocked', 'NO_REACHABLE_TARGET', `附近目标原木均不可达（${lastTargetFailure.code}）`);
            }
            return makeResult(gained > 0 ? 'partial' : 'blocked', 'NO_ELIGIBLE_TREE', `附近没有更多可采集的 ${woodType}`);
          }
          const chosen = reachableEligible[0]!.block.position!;
          activeTree = { x: chosen.x, z: chosen.z };
          candidates = logs.filter(b => b.position && withinTree(b.position, activeTree!) && isLogHeightReachable(current.position, b.position));
        }

        // Chop trunk from bottom to top so ground-reachable logs are always harvested before upper logs.
        candidates.sort((a, b) =>
          (a.position!.y - b.position!.y)
          || (distance(current.position, a.position!) - distance(current.position, b.position!)),
        );
        const target = candidates[0]!.position!;
        const targetKey = blockCoordKey(target);
        const beforeCount = countItem(current, woodType);
        const groundY = Math.floor(current.position.y);

        try {
          await navigateWithRecovery(ctx, { x: target.x, y: groundY, z: target.z }, 2, 10_000);
        } catch (error) {
          if (isHardControlFailure(error)) throw error;
          const blockedByPath = error instanceof SkillRunError
            && ['GOAL_NOT_REACHED', 'NO_PATH', 'NAV_NO_PROGRESS', 'NAV_SEARCH_TIMEOUT', 'ASCENT_BLOCKED', 'EXECUTION_FAILED'].includes(error.code);
          if (!blockedByPath) {
            const stopped = skipTree(error, target, '接近目标');
            if (stopped) return stopped;
            continue;
          }
          const offsets = [[4, 0], [-4, 0], [0, 4], [0, -4], [3, 2], [-3, -2]] as const;
          let recovered = false;
          let lastApproachError: unknown = error;
          for (const [dx, dz] of offsets) {
            ctx.check();
            try {
              await navigateToPosition(ctx, { x: target.x + dx, y: groundY, z: target.z + dz }, 1, 10_000);
              recovered = true;
              break;
            } catch (approachError) {
              if (isHardControlFailure(approachError)) throw approachError;
              lastApproachError = approachError;
            }
          }
          if (!recovered) {
            const stopped = skipTree(lastApproachError, target, '绕过树冠接近');
            if (stopped) return stopped;
            continue;
          }
          await clearBlockingLeaves(ctx, leavesType, target, 6);
        }

        // Verify reachability from actual post-approach eye position before issuing dig.
        let atTarget = observeWorld(ctx, initial);
        let actualDy = Math.floor(target.y) - Math.floor(atTarget.position.y);
        let eyeDist = eyeDistanceToBlockCenter(atTarget.position, target);
        if (actualDy <= MAX_WOOD_VERTICAL_REACH && eyeDist > MAX_WOOD_EYE_REACH) {
          try {
            await navigateToPosition(ctx, { x: target.x, y: Math.floor(atTarget.position.y), z: target.z }, 1, 8_000);
            atTarget = observeWorld(ctx, initial);
            actualDy = Math.floor(target.y) - Math.floor(atTarget.position.y);
            eyeDist = eyeDistanceToBlockCenter(atTarget.position, target);
          } catch (error) {
            if (isHardControlFailure(error)) throw error;
          }
        }
        if (actualDy > MAX_WOOD_VERTICAL_REACH || eyeDist > MAX_WOOD_EYE_REACH) {
          skippedBlocks.add(targetKey);
          lastTargetFailure = {
            code: 'OUT_OF_REACH',
            message: `目标原木 (${target.x},${target.y},${target.z}) 超出触达范围（dy=${actualDy}, eyeDist=${eyeDist.toFixed(2)}）`,
          };
          ctx.report('跳过超出触达范围的高处原木', { position: target, dy: actualDy, eyeDist: Number(eyeDist.toFixed(2)) });
          continue;
        }

        const fresh = ctx.query<BlockObservation>({ type: 'inspect_block', position: target });
        if (!isDiggableBlock(fresh) || fresh.name !== woodType) {
          skippedBlocks.add(targetKey);
          continue;
        }
        try {
          await ctx.execute({ type: 'operate', operation: { type: 'dig', targetRef: fresh.ref } });
        } catch (error) {
          if (error instanceof SkillRunError && error.code === 'OUT_OF_REACH') {
            skippedBlocks.add(targetKey);
            lastTargetFailure = { code: error.code, message: error.message };
            ctx.report('原木超出挖掘触达范围，跳过并寻找更低目标', { position: target });
            continue;
          }
          const stopped = skipTree(error, target, '挖掘原木');
          if (stopped) return stopped;
          continue;
        }

        // Underlying dig already observes automatic pickup for up to 1500ms.
        // Only chase visible dropped logs if inventory did not increase yet.
        let afterCount = countItem(observeWorld(ctx, initial), woodType);
        if (afterCount <= beforeCount) {
          const observed = ctx.query<{
            targets?: Array<{ ref: string; entityKind?: string; position: Point; droppedItem?: { known: boolean; name?: string } }>;
          }>({ type: 'observe_targets', itemNames: [woodType], radius: DROP_SWEEP_RADIUS, limit: 8 });
          const drops = (observed.targets ?? [])
            .filter(t => t.entityKind === 'item' && t.droppedItem?.known && t.droppedItem.name === woodType)
            .sort((a, b) => distance(target, a.position) - distance(target, b.position));
          if (drops.length) {
            try {
              await ctx.execute({ type: 'operate', operation: { type: 'navigate', targetRef: drops[0]!.ref, range: 1 } }, { timeoutMs: 8_000 });
              await ctx.execute({ type: 'operate', operation: { type: 'wait', durationMs: 600 } });
            } catch (error) {
              if (isHardControlFailure(error)) throw error;
            }
            afterCount = countItem(observeWorld(ctx, initial), woodType);
          }
        }

        gained = Math.max(0, afterCount - baseline);
        ctx.report(`采集原木进度 ${gained}/${params.count}`, { gained, woodType });
        if (afterCount <= beforeCount) {
          pickupFailures++;
          if (pickupFailures >= 2) return makeResult('partial', 'PICKUP_UNCONFIRMED', '已挖掘原木但连续未观测到进入背包');
          continue;
        }
        pickupFailures = 0;
      }

      return makeResult(gained >= params.count ? 'succeeded' : 'partial', gained >= params.count ? undefined : 'ATTEMPT_LIMIT', '已达本轮砍树步数上限');
    } catch (error) {
      if (baseline !== undefined && selectedType) {
        try { gained = Math.max(0, countItem(observeWorld(ctx), selectedType) - baseline); } catch { /* after cancel */ }
      }
      if (error instanceof SkillRunError) {
        if (error.code === 'SKILL_ACTION_LIMIT' || error.code === 'SKILL_ACTION_BUDGET') {
          return makeResult(gained >= params.count ? 'succeeded' : gained > 0 ? 'partial' : 'blocked', error.code, error.message);
        }
        if (error.code === 'CANCELLED') {
          return makeResult('cancelled', error.code, error.message);
        }
      }
      throw error;
    }
  },
};

type CraftingOptionsGoal = {
  item: string;
  requested: number;
  materialsReady: boolean;
  alternatives: Array<{
    craftable: boolean;
    outputCount: number;
    ingredients: Array<{ item: string; required: number; available: number; missing: number }>;
    recipe: { recipeRef: string; facility: string };
  }>;
};
type DependencyOperation =
  | { kind: 'craft'; item: string; recipeRef: string; batches: number; outputCount: number; facility: 'inventory' | 'crafting_table' }
  | { kind: 'place_facility'; item: 'crafting_table' };
type CraftingOptionsResult = {
  goals: CraftingOptionsGoal[];
  dependencies?: {
    status?: string;
    operations?: DependencyOperation[];
    missing?: Array<{ item: string; count: number }>;
  };
};

const matchesRecipeSelection = (candidateHandle: string, requested?: string) => {
  if (!requested) return true;
  if (candidateHandle === requested) return true;
  return requested.length === 64 && candidateHandle === `recipe:${requested.slice(0, 16)}`;
};

function planksForLogName(name: string): string | undefined {
  const bare = name.replace(/^minecraft:/, '').replace(/^stripped_/, '');
  for (const suffix of ['_log', '_wood', '_stem', '_hyphae']) {
    if (bare.endsWith(suffix)) return `${bare.slice(0, -suffix.length)}_planks`;
  }
  return undefined;
}

async function ensureCraftingTableFromInventory(ctx: SkillContext, before: Snapshot): Promise<boolean> {
  let current = observeWorld(ctx, before);
  if (countItem(current, 'crafting_table') >= 1) return true;
  let planks = countItem(current, '#planks');
  if (planks < 4) {
    const logEntry = current.inventory.find(entry => entry.count > 0
      && matchesDropItemSpec(entry.name, '#logs')
      && planksForLogName(entry.name));
    if (!logEntry) return false;
    const planksName = planksForLogName(logEntry.name)!;
    const logsNeeded = Math.min(logEntry.count, Math.ceil((4 - planks) / 4));
    if (logsNeeded < 1) return false;
    ctx.check();
    const plankOptions = ctx.query<CraftingOptionsResult>({
      type: 'crafting_options',
      goals: [{ item: planksName, count: logsNeeded * 4 }],
      mode: 'additional',
      facilities: [],
      includeDependencies: false,
    });
    const plankAlt = plankOptions.goals?.[0]?.alternatives?.find(alt => alt.craftable && alt.recipe.facility === 'inventory')
      ?? plankOptions.goals?.[0]?.alternatives?.find(alt => alt.craftable);
    if (!plankAlt) return false;
    ctx.report(`自动手搓木板 ${planksName}`, { log: logEntry.name, count: logsNeeded * 4 });
    try {
      await ctx.execute({
        type: 'operate',
        operation: { type: 'craft_output', item: planksName, outputCount: logsNeeded * 4, recipeRef: plankAlt.recipe.recipeRef },
      });
    } catch (error) {
      if (isHardControlFailure(error)) throw error;
      return false;
    }
    current = observeWorld(ctx, before);
    planks = countItem(current, '#planks');
    if (planks < 4) return false;
  }
  ctx.check();
  const tableOptions = ctx.query<CraftingOptionsResult>({
    type: 'crafting_options',
    goals: [{ item: 'crafting_table', count: 1 }],
    mode: 'additional',
    facilities: [],
    includeDependencies: false,
  });
  const tableAlt = tableOptions.goals?.[0]?.alternatives?.find(alt => alt.craftable && alt.recipe.facility === 'inventory')
    ?? tableOptions.goals?.[0]?.alternatives?.find(alt => alt.craftable);
  if (!tableAlt) return false;
  ctx.report('自动手搓工作台', { item: 'crafting_table' });
  try {
    await ctx.execute({
      type: 'operate',
      operation: { type: 'craft_output', item: 'crafting_table', outputCount: 1, recipeRef: tableAlt.recipe.recipeRef },
    });
  } catch (error) {
    if (isHardControlFailure(error)) throw error;
    return false;
  }
  return countItem(observeWorld(ctx, before), 'crafting_table') >= 1;
}

type NearbyChestHint = {
  position: Point;
  dimension?: string;
  distance?: number;
  items: Array<{ item: string; count: number }>;
};

function queryNearbyChestHints(ctx: SkillContext, itemNames: readonly string[]): NearbyChestHint[] {
  const names = [...new Set(itemNames.filter(name => typeof name === 'string' && name.length > 0))];
  if (!names.length) return [];
  try {
    const result = ctx.query<{
      containers?: Array<{
        position?: Point;
        dimension?: string;
        distance?: number;
        slots?: Array<{ name?: string; count?: number }>;
      }>;
    }>({ type: 'container_memory', items: names, limit: 8 });
    const hints: NearbyChestHint[] = [];
    for (const container of result.containers ?? []) {
      if (!container.position) continue;
      const items = (container.slots ?? [])
        .filter(slot => typeof slot.name === 'string' && names.includes(slot.name) && typeof slot.count === 'number' && slot.count > 0)
        .map(slot => ({ item: slot.name!, count: slot.count! }));
      if (!items.length) continue;
      hints.push({
        position: container.position,
        ...(container.dimension ? { dimension: container.dimension } : {}),
        ...(typeof container.distance === 'number' ? { distance: container.distance } : {}),
        items,
      });
    }
    return hints;
  } catch (error) {
    if (isHardControlFailure(error)) throw error;
    return [];
  }
}

async function findOrPlaceCraftingTable(
  ctx: SkillContext,
  before: Snapshot,
  searchRadius: number,
): Promise<{ ref: string; position: Point; placed: boolean } | undefined> {
  const current = observeWorld(ctx, before);
  const tables = findKnownBlocks(ctx, ['crafting_table'], searchRadius, 8)
    .filter(block => block.ref && block.position)
    .sort((a, b) => distance(current.position, a.position!) - distance(current.position, b.position!));
  for (const table of tables.slice(0, 4)) {
    ctx.check();
    const pos = table.position!;
    ctx.report('发现附近工作台，正在前往', { table: pos });
    try {
      await navigateWithRecovery(ctx, pos, 2, 12_000);
      const freshTable = ctx.query<BlockObservation>({ type: 'inspect_block', position: pos });
      if (freshTable.known && freshTable.ref && freshTable.name === 'crafting_table') {
        return { ref: freshTable.ref, position: pos, placed: false };
      }
    } catch (error) {
      if (isHardControlFailure(error)) throw error;
    }
  }

  // No nearby table: if inventory has planks/logs, hand-craft a table before giving up.
  if (countItem(observeWorld(ctx, before), 'crafting_table') < 1) {
    const crafted = await ensureCraftingTableFromInventory(ctx, before);
    if (!crafted) return undefined;
  }
  if (countItem(observeWorld(ctx, before), 'crafting_table') < 1) return undefined;
  let observed = ctx.query<{ targets?: Array<{ kind?: string; ref?: string; position?: Point }> }>({
    type: 'observe_targets', placements: true, radius: 4, limit: 12,
  });
  let latest = observeWorld(ctx, before);
  let placements = (observed.targets ?? [])
    .filter(t => t.kind === 'placement' && t.ref && t.position)
    .sort((a, b) => distance(latest.position, a.position!) - distance(latest.position, b.position!));

  // If standing in water or on an uneven ledge with no immediate dry placement within 4 blocks,
  // step toward the nearest valid placement spot within 10 blocks first, then re-observe locally.
  if (!placements.length) {
    const wider = ctx.query<{ targets?: Array<{ kind?: string; ref?: string; position?: Point }> }>({
      type: 'observe_targets', placements: true, radius: Math.max(10, searchRadius), limit: 16,
    });
    const farPlacements = (wider.targets ?? [])
      .filter(t => t.kind === 'placement' && t.ref && t.position)
      .sort((a, b) => distance(latest.position, a.position!) - distance(latest.position, b.position!));
    for (const spot of farPlacements.slice(0, 3)) {
      ctx.check();
      try {
        ctx.report('移动到附近干燥平地放置工作台', { position: spot.position });
        await navigateWithRecovery(ctx, spot.position!, 2, 12_000);
        observed = ctx.query<{ targets?: Array<{ kind?: string; ref?: string; position?: Point }> }>({
          type: 'observe_targets', placements: true, radius: 4, limit: 12,
        });
        latest = observeWorld(ctx, before);
        placements = (observed.targets ?? [])
          .filter(t => t.kind === 'placement' && t.ref && t.position)
          .sort((a, b) => distance(latest.position, a.position!) - distance(latest.position, b.position!));
        if (placements.length) break;
      } catch (error) {
        if (isHardControlFailure(error)) throw error;
      }
    }
  }
  if (!placements.length) return undefined;

  for (const candidate of placements.slice(0, 4)) {
    ctx.check();
    ctx.report('放置背包中的工作台', { position: candidate.position });
    try {
      await stepAsideIfStandingOn(ctx, before, candidate.position!);
      ctx.check();
      await ctx.execute({ type: 'operate', operation: { type: 'equip', item: 'crafting_table', destination: 'hand' } });
      await ctx.execute({
        type: 'operate',
        operation: { type: 'place', targetRef: candidate.ref!, item: 'crafting_table', face: 'up' },
      });
      const placedBlock = ctx.query<BlockObservation>({ type: 'inspect_block', position: candidate.position! });
      if (placedBlock.known && placedBlock.ref && placedBlock.name === 'crafting_table') {
        return { ref: placedBlock.ref, position: candidate.position!, placed: true };
      }
    } catch (error) {
      if (isHardControlFailure(error)) throw error;
    }
  }
  return undefined;
}

export const v2CraftItemSkill: SkillDefinition<z.infer<typeof craftItemParams>> = {
  ...common,
  id: 'craft_item',
  description: '按目标数量制作物品：自动查配方，原料足够时按依赖链合成中间产物并就近使用或自动放置工作台，最后核对背包产物增量',
  inputSchema: craftItemParams,
  requiredCapabilities: ['observe', 'navigate', 'craft', 'equip', 'place'],
  async run(params, ctx) {
    ctx.check();
    const before = observeWorld(ctx);
    const beforeCount = countItem(before, params.item);
    let activeTableRef = params.tableRef;
    let tablePosition: Point | undefined;
    let placedTable = false;

    const queryOptions = (hasTable: boolean) => ctx.query<CraftingOptionsResult>({
      type: 'crafting_options',
      goals: [{ item: params.item, count: params.count }],
      mode: 'additional',
      facilities: hasTable ? ['crafting_table'] : [],
      includeDependencies: true,
    });

    if (activeTableRef) {
      ctx.report('前往指定工作台', { item: params.item });
      await ctx.execute({ type: 'operate', operation: { type: 'navigate', targetRef: activeTableRef, range: 2 } }, { timeoutMs: 12_000 });
    }

    let options = queryOptions(Boolean(activeTableRef));
    let goalOption = options.goals?.[0];
    const pickCraftable = (opt: CraftingOptionsGoal | undefined) =>
      opt?.alternatives?.find(alt => alt.craftable && matchesRecipeSelection(alt.recipe.recipeRef, params.recipeRef));

    let chosen = pickCraftable(goalOption);
    const needsTable = !chosen && !activeTableRef
      && (goalOption?.alternatives?.some(alt => alt.recipe.facility === 'crafting_table' && matchesRecipeSelection(alt.recipe.recipeRef, params.recipeRef))
        || (goalOption?.alternatives?.length ?? 0) === 0);

    if (needsTable) {
      const table = await findOrPlaceCraftingTable(ctx, before, params.searchRadius);
      if (table) {
        activeTableRef = table.ref;
        tablePosition = table.position;
        placedTable = table.placed;
        options = queryOptions(true);
        goalOption = options.goals?.[0];
        chosen = pickCraftable(goalOption);
      }
    }

    const depOps = options.dependencies?.operations ?? [];
    const canRunDependencyChain = !chosen && !params.recipeRef
      && options.dependencies?.status === 'resolved'
      && depOps.length > 0 && depOps.length <= 16;

    if (canRunDependencyChain) {
      ctx.report(`按配方依赖链自动合成 ${params.item}（共 ${depOps.length} 步）`, { steps: depOps.length });
      for (const step of depOps) {
        ctx.check();
        if (step.kind === 'place_facility') {
          if (!activeTableRef) {
            const table = await findOrPlaceCraftingTable(ctx, before, params.searchRadius);
            if (!table) {
              return {
                status: 'blocked',
                output: { item: params.item, requested: params.count, crafted: 0, requiresTable: true },
                error: { code: 'CRAFTING_TABLE_REQUIRED', message: '无法找到可放置工作台的空地或已有工作台' },
              };
            }
            activeTableRef = table.ref;
            tablePosition = table.position;
            placedTable = table.placed;
          }
          continue;
        }
        if (step.facility === 'crafting_table' && !activeTableRef) {
          const table = await findOrPlaceCraftingTable(ctx, before, params.searchRadius);
          if (!table) {
            return {
              status: 'blocked',
              output: { item: params.item, requested: params.count, crafted: 0, requiresTable: true },
              error: { code: 'CRAFTING_TABLE_REQUIRED', message: `制作 ${step.item} 需要工作台，附近未找到且无空位放置` },
            };
          }
          activeTableRef = table.ref;
          tablePosition = table.position;
          placedTable = table.placed;
        }
        await ctx.execute({
          type: 'operate',
          operation: {
            type: 'craft_output',
            item: step.item,
            outputCount: step.outputCount,
            recipeRef: step.recipeRef,
            ...(step.facility === 'crafting_table' && activeTableRef ? { tableRef: activeTableRef } : {}),
          },
        });
      }
      const after = observeWorld(ctx, before);
      const crafted = Math.max(0, countItem(after, params.item) - beforeCount);
      const output = {
        item: params.item,
        requested: params.count,
        crafted,
        dependencySteps: depOps.length,
        ...(placedTable ? { placedTable: true } : {}),
        ...(tablePosition ? { table: tablePosition } : {}),
      };
      if (crafted < params.count) {
        return {
          status: crafted > 0 ? 'partial' : 'failed',
          output,
          error: {
            code: crafted > 0 ? 'CRAFT_OUTPUT_UNCONFIRMED' : 'CRAFT_NO_GAIN',
            message: `依赖链制作结束但仅观测到新增 ${crafted}/${params.count} 个 ${params.item}`,
          },
        };
      }
      return { status: 'succeeded', output };
    }

    if (!chosen) {
      const alternatives = (goalOption?.alternatives ?? []).filter(alt => matchesRecipeSelection(alt.recipe.recipeRef, params.recipeRef));
      if (!alternatives.length) {
        return {
          status: 'blocked',
          output: { item: params.item, requested: params.count, crafted: 0 },
          error: { code: 'NO_CRAFTABLE_RECIPE', message: `当前版本未找到 ${params.item} 的可用配方` },
        };
      }
      const first = alternatives[0]!;
      const missing = first.ingredients.filter(i => i.missing > 0);
      const depMissing = options.dependencies?.missing ?? [];
      if (!missing.length && first.recipe.facility === 'crafting_table' && !activeTableRef) {
        return {
          status: 'blocked',
          output: { item: params.item, requested: params.count, crafted: 0, requiresTable: true },
          error: { code: 'CRAFTING_TABLE_REQUIRED', message: `制作 ${params.item} 需要工作台，附近 ${params.searchRadius} 格内未发现工作台且背包无可放置工作台` },
        };
      }
      const missingSummary = depMissing.length
        ? depMissing.map(m => `${m.item} 缺 ${m.count}`).join('；')
        : missing.map(m => `${m.item} 缺 ${m.missing}`).join('；');
      const missingNames = [...new Set([...missing.map(m => m.item), ...depMissing.map(m => m.item)])];
      const nearbyChestHints = queryNearbyChestHints(ctx, missingNames);
      const chestSummary = nearbyChestHints
        .map(hint => `${hint.items.map(i => `${i.item}x${i.count}`).join('、')} 在 (${Math.floor(hint.position.x)},${Math.floor(hint.position.y)},${Math.floor(hint.position.z)})${typeof hint.distance === 'number' ? ` 约${Math.round(hint.distance)}格` : ''}`)
        .join('；');
      return {
        status: 'blocked',
        output: {
          item: params.item,
          requested: params.count,
          crafted: 0,
          missing,
          dependencyMissing: depMissing,
          nearbyChestHints,
        },
        error: {
          code: 'INSUFFICIENT_MATERIALS',
          message: chestSummary
            ? `材料不足：${missingSummary || '前置材料不足'}；附近已知箱子有货：${chestSummary}，可先用 fetch_items 取料；请先补齐缺少的材料，不要原样重试`
            : `材料不足：${missingSummary || '前置材料不足'}；请先采集缺少的基础材料，不要原样重试`,
        },
      };
    }

    ctx.report(`开始制作 ${params.count} 个 ${params.item}`, { recipeRef: chosen.recipe.recipeRef, hasTable: Boolean(activeTableRef) });
    await ctx.execute({
      type: 'operate',
      operation: {
        type: 'craft_output',
        item: params.item,
        outputCount: params.count,
        recipeRef: chosen.recipe.recipeRef,
        ...(activeTableRef ? { tableRef: activeTableRef } : {}),
      },
    });

    const after = observeWorld(ctx, before);
    const crafted = Math.max(0, countItem(after, params.item) - beforeCount);
    const output = {
      item: params.item,
      requested: params.count,
      crafted,
      recipeRef: chosen.recipe.recipeRef,
      ...(placedTable ? { placedTable: true } : {}),
      ...(tablePosition ? { table: tablePosition } : {}),
    };
    if (crafted < params.count) {
      return {
        status: crafted > 0 ? 'partial' : 'failed',
        output,
        error: {
          code: crafted > 0 ? 'CRAFT_OUTPUT_UNCONFIRMED' : 'CRAFT_NO_GAIN',
          message: `制作结束但仅观测到新增 ${crafted}/${params.count} 个 ${params.item}`,
        },
      };
    }
    return { status: 'succeeded', output };
  },
};

export const v2StoreItemsSkill: SkillDefinition<z.infer<typeof storeItemsParams>> = {
  ...common,
  id: 'store_items',
  description: '智能存箱（无需反复确认）：可传 containerRef 或远距坐标 position（自动走近并支持区块未加载分段靠近），也可省略坐标自动优先找同类物品或有空余的记住/附近容器存入，满箱自动顺延下一箱并做双侧增量对账',
  inputSchema: storeItemsParams,
  requiredCapabilities: ['observe', 'navigate', 'container'],
  async run(params, ctx) {
    ctx.check();
    const before = observeWorld(ctx);
    const available = countItem(before, params.item);
    if (available < params.count) {
      return {
        status: 'blocked',
        output: { item: params.item, requested: params.count, available, deposited: 0 },
        error: { code: 'INSUFFICIENT_ITEMS', message: `背包中 ${params.item} 仅有 ${available} 个，不足 ${params.count} 个` },
      };
    }

    ctx.report(
      params.containerRef ? '前往指定容器' : params.position ? '前往指定容器坐标' : '自动寻找附近或已记住的合适容器存物',
      { item: params.item, count: params.count, ...(params.position ? { position: params.position } : {}) },
    );

    const execFn = (action: Parameters<SkillContext['execute']>[0], timeoutMs?: number) =>
      ctx.execute(action, timeoutMs ? { timeoutMs } : undefined);

    const res = await depositToContainers(ctx, execFn, params.item, params.count, {
      containerRef: params.containerRef,
      position: params.position,
      searchRadius: params.searchRadius,
      maxContainers: params.maxContainers,
    });

    const primary = res.primaryTransfer;
    const output = {
      item: params.item,
      requested: params.count,
      deposited: res.deposited,
      remaining: res.remaining,
      ...(primary?.position ? { position: primary.position } : {}),
      ...(primary?.dimension ? { dimension: primary.dimension } : {}),
      ...(primary?.containerBefore !== undefined ? { containerBefore: primary.containerBefore } : {}),
      ...(primary?.containerAfter !== undefined ? { containerAfter: primary.containerAfter } : {}),
      ...(primary?.inventoryDelta !== undefined ? { inventoryDelta: primary.inventoryDelta } : {}),
      ...(res.transfers.length > 1 ? { transfers: res.transfers } : {}),
      ...(res.skipped.length > 0 ? { skipped: res.skipped } : {}),
    };

    if (res.deposited === 0) {
      return {
        status: 'blocked',
        output,
        error: res.error ?? { code: 'CONTAINER_NOT_FOUND', message: '未找到可存入物品的容器' },
      };
    }
    if (res.remaining > 0) {
      return {
        status: 'partial',
        output,
        partialEffects: [`已存入 ${res.deposited}/${params.count} 个 ${params.item}`],
        error: { code: 'CONTAINER_SPACE_PARTIAL', message: `已存入 ${res.deposited} 个 ${params.item}，剩余 ${res.remaining} 个因附近容器已满或额度不足未存入` },
      };
    }
    return { status: 'succeeded', output };
  },
};

export const v2FetchItemsSkill: SkillDefinition<z.infer<typeof fetchItemsParams>> = {
  ...common,
  id: 'fetch_items',
  description: '自动从记忆容器、附近 32 格箱子/木桶/潜影盒或指定坐标取出所需物品：优先前往历史记录含目标物品的箱子，支持分跳跨区块与箱台站位，跳过加盖锁死箱并按实际取回清单报告',
  inputSchema: fetchItemsParams,
  requiredCapabilities: ['observe', 'navigate', 'container'],
  async run(params, ctx) {
    ctx.check();
    observeWorld(ctx);
    const needed = new Map<string, number>();
    for (const req of params.items) {
      needed.set(req.item, (needed.get(req.item) ?? 0) + req.count);
    }

    ctx.report('正在从记忆箱与附近容器查找并取出物品', { items: [...needed.keys()] });
    const execFn = (action: Parameters<SkillContext['execute']>[0], timeoutMs?: number) =>
      ctx.execute(action, timeoutMs ? { timeoutMs } : undefined);

    const res = await withdrawFromContainers(ctx, execFn, needed, {
      explicitPositions: params.positions,
      searchRadius: params.searchRadius,
      maxContainers: params.maxContainers,
      countCurrentInventoryTowardTarget: false,
      navigateTo: (position, range, timeoutMs) => navigateWithRecovery(ctx, position, range, timeoutMs ?? 25_000),
    });

    const missing: Array<{ item: string; count: number }> = [];
    let totalFetched = 0;
    for (const [item, count] of needed.entries()) {
      const got = res.withdrawn[item] ?? 0;
      totalFetched += got;
      if (got < count) missing.push({ item, count: count - got });
    }

    const output = {
      requested: params.items,
      withdrawn: res.withdrawn,
      missing,
      containersChecked: res.containersChecked,
      ...(res.skipped.length > 0 ? { skipped: res.skipped } : {}),
    };

    if (missing.length === 0) {
      return { status: 'succeeded', output };
    }
    if (totalFetched > 0) {
      return {
        status: 'partial',
        output,
        partialEffects: Object.entries(res.withdrawn).map(([item, c]) => `已从箱子取出 ${c} 个 ${item}`),
        error: {
          code: 'PARTIAL_ITEMS_FETCHED',
          message: `已取出部分物品，箱子中仍缺少：${missing.map(m => `${m.item}x${m.count}`).join(', ')}`,
        },
      };
    }
    return {
      status: 'blocked',
      output,
      error: {
        code: res.containersChecked === 0 && res.skipped.length === 0 ? 'CONTAINER_NOT_FOUND' : 'ITEMS_NOT_FOUND_IN_CONTAINERS',
        message: res.containersChecked === 0 && res.skipped.length === 0
          ? '附近 32 格与记忆中没有找到可用容器'
          : `已检查 ${res.containersChecked} 个容器，仍未找到：${missing.map(m => `${m.item}x${m.count}`).join(', ')}`,
      },
    };
  },
};

async function findOrBuildFurnace(
  ctx: SkillContext,
  before: Snapshot,
  searchRadius: number,
  excludePositions?: ReadonlySet<string>,
): Promise<{ ref: string; position: Point; placed: boolean; crafted: boolean } | undefined> {
  const current = observeWorld(ctx, before);
  const furnaces = findKnownBlocks(ctx, ['furnace'], searchRadius, 12)
    .filter(block => block.ref && block.position && !excludePositions?.has(blockCoordKey(block.position)))
    .sort((a, b) => distance(current.position, a.position!) - distance(current.position, b.position!));
  for (const furnace of furnaces.slice(0, 4)) {
    ctx.check();
    const pos = furnace.position!;
    ctx.report('发现附近熔炉，正在前往', { furnace: pos });
    try {
      await navigateWithRecovery(ctx, pos, 2, 15_000);
      const fresh = ctx.query<BlockObservation>({ type: 'inspect_block', position: pos });
      if (fresh.known && fresh.ref && fresh.name === 'furnace') {
        return { ref: fresh.ref, position: pos, placed: false, crafted: false };
      }
    } catch (error) {
      if (isHardControlFailure(error)) throw error;
    }
  }

  let crafted = false;
  if (countItem(observeWorld(ctx, before), 'furnace') < 1) {
    // Try crafting a furnace automatically if carrying sufficient stone + table/wood.
    const existingTables = findKnownBlocks(ctx, ['crafting_table'], searchRadius, 4).filter(b => b.ref && b.position);
    const options = ctx.query<CraftingOptionsResult>({
      type: 'crafting_options',
      goals: [{ item: 'furnace', count: 1 }],
      mode: 'additional',
      facilities: existingTables.length ? ['crafting_table'] : [],
      includeDependencies: true,
    });
    const direct = options.goals?.[0]?.alternatives?.find(alt => alt.craftable);
    const depOps = options.dependencies?.operations ?? [];
    const canDep = !direct && options.dependencies?.status === 'resolved' && depOps.length > 0 && depOps.length <= 16;
    if (!direct && !canDep) return undefined;

    let activeTableRef: string | undefined;
    if (direct) {
      const table = await findOrPlaceCraftingTable(ctx, before, searchRadius);
      if (!table) return undefined;
      activeTableRef = table.ref;
      ctx.report('使用背包圆石合成熔炉', { item: 'furnace' });
      await ctx.execute({
        type: 'operate',
        operation: { type: 'craft_output', item: 'furnace', outputCount: 1, recipeRef: direct.recipe.recipeRef, tableRef: activeTableRef },
      });
    } else {
      ctx.report(`按依赖链自动制作熔炉（共 ${depOps.length} 步）`, { steps: depOps.length });
      for (const step of depOps) {
        ctx.check();
        if (step.kind === 'place_facility') {
          if (!activeTableRef) {
            const table = await findOrPlaceCraftingTable(ctx, before, searchRadius);
            if (!table) return undefined;
            activeTableRef = table.ref;
          }
          continue;
        }
        if (step.facility === 'crafting_table' && !activeTableRef) {
          const table = await findOrPlaceCraftingTable(ctx, before, searchRadius);
          if (!table) return undefined;
          activeTableRef = table.ref;
        }
        await ctx.execute({
          type: 'operate',
          operation: {
            type: 'craft_output',
            item: step.item,
            outputCount: step.outputCount,
            recipeRef: step.recipeRef,
            ...(step.facility === 'crafting_table' && activeTableRef ? { tableRef: activeTableRef } : {}),
          },
        });
      }
    }
    if (countItem(observeWorld(ctx, before), 'furnace') < 1) return undefined;
    crafted = true;
  }

  let observed = ctx.query<{ targets?: Array<{ kind?: string; ref?: string; position?: Point }> }>({
    type: 'observe_targets', placements: true, radius: 4, limit: 12,
  });
  let latest = observeWorld(ctx, before);
  let placements = (observed.targets ?? [])
    .filter(t => t.kind === 'placement' && t.ref && t.position)
    .sort((a, b) => distance(latest.position, a.position!) - distance(latest.position, b.position!));

  // If standing in water or on an uneven ledge with no immediate dry placement within 4 blocks,
  // step toward the nearest valid placement spot within 10 blocks first, then re-observe locally.
  if (!placements.length) {
    const wider = ctx.query<{ targets?: Array<{ kind?: string; ref?: string; position?: Point }> }>({
      type: 'observe_targets', placements: true, radius: Math.max(10, searchRadius), limit: 16,
    });
    const farPlacements = (wider.targets ?? [])
      .filter(t => t.kind === 'placement' && t.ref && t.position)
      .sort((a, b) => distance(latest.position, a.position!) - distance(latest.position, b.position!));
    for (const spot of farPlacements.slice(0, 3)) {
      ctx.check();
      try {
        ctx.report('移动到附近干燥平地放置熔炉', { position: spot.position });
        await navigateWithRecovery(ctx, spot.position!, 2, 12_000);
        observed = ctx.query<{ targets?: Array<{ kind?: string; ref?: string; position?: Point }> }>({
          type: 'observe_targets', placements: true, radius: 4, limit: 12,
        });
        latest = observeWorld(ctx, before);
        placements = (observed.targets ?? [])
          .filter(t => t.kind === 'placement' && t.ref && t.position)
          .sort((a, b) => distance(latest.position, a.position!) - distance(latest.position, b.position!));
        if (placements.length) break;
      } catch (error) {
        if (isHardControlFailure(error)) throw error;
      }
    }
  }
  if (!placements.length) return undefined;

  for (const candidate of placements.slice(0, 4)) {
    ctx.check();
    ctx.report('放置背包中的熔炉', { position: candidate.position });
    try {
      await stepAsideIfStandingOn(ctx, before, candidate.position!);
      ctx.check();
      await ctx.execute({ type: 'operate', operation: { type: 'equip', item: 'furnace', destination: 'hand' } });
      await ctx.execute({
        type: 'operate',
        operation: { type: 'place', targetRef: candidate.ref!, item: 'furnace', face: 'up' },
      });
      const placedBlock = ctx.query<BlockObservation>({ type: 'inspect_block', position: candidate.position! });
      if (placedBlock.known && placedBlock.ref && placedBlock.name === 'furnace') {
        return { ref: placedBlock.ref, position: candidate.position!, placed: true, crafted };
      }
    } catch (error) {
      if (isHardControlFailure(error)) throw error;
    }
  }
  return undefined;
}

type SmeltingFuelChoice = { item: string; count: number };
type FurnaceSlots = {
  input?: { name?: string } | null;
  fuel?: { name?: string } | null;
  output?: { name?: string } | null;
  fuelRemaining?: number | null;
};

function selectSmeltingFuel(snapshot: Snapshot, smeltCount: number): SmeltingFuelChoice | undefined {
  const totals = new Map<string, { item: string; normalized: string; count: number }>();
  for (const entry of snapshot.inventory) {
    if (!entry.name || !Number.isFinite(entry.count) || entry.count <= 0) continue;
    const normalized = entry.name.replace(/^minecraft:/, '');
    const existing = totals.get(entry.name);
    if (existing) existing.count += entry.count;
    else totals.set(entry.name, { item: entry.name, normalized, count: entry.count });
  }
  const groups: Array<{ match: (name: string) => boolean; perItem: number; minimum?: number }> = [
    { match: name => name === 'coal', perItem: 8 },
    { match: name => name === 'charcoal', perItem: 8 },
    { match: name => name === 'coal_block', perItem: 80 },
    { match: name => name === 'blaze_rod', perItem: 12 },
    { match: name => name === 'dried_kelp_block', perItem: 20 },
    { match: name => name.endsWith('_planks') || name.endsWith('_log') || name.endsWith('_wood'), perItem: 1.5 },
    { match: name => name === 'stick', perItem: 0.5, minimum: 2 },
  ];
  let fallback: SmeltingFuelChoice | undefined;
  for (const group of groups) {
    const candidates = [...totals.values()]
      .filter(entry => group.match(entry.normalized))
      .sort((a, b) => b.count - a.count);
    for (const candidate of candidates) {
      const required = Math.max(group.minimum ?? 1, Math.ceil(smeltCount / group.perItem));
      if (candidate.count >= required) return { item: candidate.item, count: required };
      if (!fallback && candidate.count >= (group.minimum ?? 1)) {
        fallback = { item: candidate.item, count: Math.max(1, Math.min(candidate.count, required)) };
      }
    }
  }
  return fallback;
}

export const v2SmeltItemsSkill: SkillDefinition<z.infer<typeof smeltItemsParams>> = {
  ...common,
  id: 'smelt_items',
  description: '在指定或附近熔炉（缺熔炉且原料足够时自动制作并放置熔炉）中检查槽位安全后装入原料与燃料、可取消等待烧炼并取出产物核对背包增量（单批上限 10 个）',
  inputSchema: smeltItemsParams,
  requiredCapabilities: ['observe', 'navigate', 'furnace', 'craft', 'equip', 'place'],
  async run(params, ctx) {
    ctx.check();
    const before = observeWorld(ctx);
    const inputAvailable = countItem(before, params.input);
    if (inputAvailable < params.count) {
      return {
        status: 'blocked',
        output: { input: params.input, output: params.output, requested: params.count, smelted: 0 },
        error: { code: 'INSUFFICIENT_INPUT', message: `背包中原料 ${params.input} 仅有 ${inputAvailable} 个，不足 ${params.count} 个` },
      };
    }
    if (params.fuel && params.fuelCount !== undefined) {
      const fuelAvailable = countItem(before, params.fuel);
      if (fuelAvailable < params.fuelCount) {
        return {
          status: 'blocked',
          output: { input: params.input, output: params.output, requested: params.count, smelted: 0 },
          error: { code: 'INSUFFICIENT_FUEL', message: `背包中燃料 ${params.fuel} 仅有 ${fuelAvailable} 个，不足 ${params.fuelCount} 个` },
        };
      }
    }
    const outputBefore = countItem(before, params.output);

    let activeFurnaceRef = params.furnaceRef;
    let furnacePosition: Point | undefined;
    let placedFurnace = false;
    let craftedFurnace = false;
    let furnace: FurnaceSlots = {};
    let existingInputName: string | undefined;

    const inspectFurnace = async (ref: string): Promise<FurnaceSlots> => {
      const result = await ctx.execute({ type: 'operate', operation: { type: 'furnace_inspect', targetRef: ref } });
      return (result.data ?? {}) as FurnaceSlots;
    };

    if (activeFurnaceRef) {
      ctx.report('前往指定熔炉', { input: params.input, output: params.output, count: params.count });
      await ctx.execute({ type: 'operate', operation: { type: 'navigate', targetRef: activeFurnaceRef, range: 2 } }, { timeoutMs: 15_000 });
      furnace = await inspectFurnace(activeFurnaceRef);
    } else {
      const visited = new Set<string>();
      let sawOccupied = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        ctx.check();
        const found = await findOrBuildFurnace(ctx, before, params.searchRadius, visited);
        if (!found) {
          if (sawOccupied) {
            return {
              status: 'blocked',
              output: { input: params.input, output: params.output, requested: params.count, smelted: 0, existingInput: existingInputName },
              error: { code: 'FURNACE_OCCUPIED', message: `附近熔炉输入槽均已被其他物品占用${existingInputName ? `（${existingInputName}）` : ''}，且无法自建新熔炉` },
            };
          }
          return {
            status: 'blocked',
            output: { input: params.input, output: params.output, requested: params.count, smelted: 0, requiresFurnace: true },
            error: { code: 'FURNACE_REQUIRED', message: `附近 ${params.searchRadius} 格内未发现熔炉，且背包缺少熔炉或制作熔炉所需材料（通常需 8 个圆石与工作台）` },
          };
        }
        const inspected = await inspectFurnace(found.ref);
        if (inspected.input?.name && inspected.input.name !== params.input) {
          sawOccupied = true;
          existingInputName = inspected.input.name;
          visited.add(blockCoordKey(found.position));
          ctx.report('熔炉输入槽被其他物品占用，尝试其他熔炉或新建熔炉', { furnace: found.position, existingInput: inspected.input.name });
          continue;
        }
        activeFurnaceRef = found.ref;
        furnacePosition = found.position;
        placedFurnace = found.placed;
        craftedFurnace = found.crafted;
        furnace = inspected;
        break;
      }
      if (!activeFurnaceRef) {
        return {
          status: 'blocked',
          output: { input: params.input, output: params.output, requested: params.count, smelted: 0, existingInput: existingInputName },
          error: { code: 'FURNACE_OCCUPIED', message: `附近熔炉输入槽均已被其他物品占用${existingInputName ? `（${existingInputName}）` : ''}` },
        };
      }
    }
    if (furnace.input?.name && furnace.input.name !== params.input) {
      return {
        status: 'blocked',
        output: { input: params.input, output: params.output, requested: params.count, smelted: 0, existingInput: furnace.input.name },
        error: { code: 'FURNACE_OCCUPIED', message: `熔炉输入槽已有其他物品（${furnace.input.name}）` },
      };
    }

    if (furnace.output?.name && furnace.output.name !== params.output) {
      const oldOutput = furnace.output.name;
      ctx.check();
      ctx.report(`清理熔炉输出槽残留成品 ${oldOutput}`, { existingOutput: oldOutput });
      try {
        await ctx.execute({
          type: 'operate',
          operation: {
            type: 'furnace_take',
            targetRef: activeFurnaceRef,
            slot: 'output',
            expectedItem: oldOutput,
            minCount: 1,
          },
        });
      } catch (error) {
        if (isHardControlFailure(error)) throw error;
        return {
          status: 'blocked',
          output: { input: params.input, output: params.output, requested: params.count, smelted: 0, existingOutput: oldOutput },
          error: { code: 'FURNACE_OCCUPIED', message: `熔炉输出槽已有其他产物（${oldOutput}），清理失败` },
        };
      }
    }

    const hasExistingFuel = Boolean(furnace.fuel?.name) || (typeof furnace.fuelRemaining === 'number' && furnace.fuelRemaining > 0);
    const autoFuel = !params.fuel && !hasExistingFuel
      ? selectSmeltingFuel(observeWorld(ctx, before), params.count)
      : undefined;
    if (!params.fuel && !hasExistingFuel && !autoFuel) {
      return {
        status: 'blocked',
        output: { input: params.input, output: params.output, requested: params.count, smelted: 0 },
        error: { code: 'FURNACE_NO_FUEL', message: '熔炉当前无燃料且未提供 fuel/fuelCount' },
      };
    }
    const effectiveFuel = params.fuel ?? autoFuel?.item ?? null;
    const effectiveFuelCount = params.fuelCount ?? autoFuel?.count ?? 0;

    await ctx.execute({
      type: 'operate',
      operation: { type: 'furnace_put', targetRef: activeFurnaceRef, slot: 'input', item: params.input, count: params.count },
    });
    if (params.fuel && params.fuelCount !== undefined) {
      await ctx.execute({
        type: 'operate',
        operation: { type: 'furnace_put', targetRef: activeFurnaceRef, slot: 'fuel', item: params.fuel, count: params.fuelCount },
      });
    } else if (autoFuel) {
      ctx.report(`自动选择并装填燃料 ${autoFuel.item} x${autoFuel.count}`, { smeltCount: params.count });
      await ctx.execute({
        type: 'operate',
        operation: { type: 'furnace_put', targetRef: activeFurnaceRef, slot: 'fuel', item: autoFuel.item, count: autoFuel.count },
      });
    }

    ctx.report(`等待熔炉烧炼并取出至少 ${params.count} 个 ${params.output}`, { output: params.output, count: params.count });
    await ctx.execute(
      {
        type: 'operate',
        operation: { type: 'furnace_take', targetRef: activeFurnaceRef, slot: 'output', expectedItem: params.output, minCount: params.count },
      },
      { timeoutMs: Math.min(115_000, params.count * 11_000 + 15_000) },
    );

    const after = observeWorld(ctx, before);
    const smelted = Math.max(0, countItem(after, params.output) - outputBefore);
    const output = {
      input: params.input,
      output: params.output,
      requested: params.count,
      smelted,
      fuel: effectiveFuel,
      fuelCount: effectiveFuelCount,
      existingOutputMayBeIncluded: true,
      ...(furnacePosition ? { furnace: furnacePosition } : {}),
      ...(placedFurnace ? { placedFurnace: true } : {}),
      ...(craftedFurnace ? { craftedFurnace: true } : {}),
    };
    if (smelted < params.count) {
      return {
        status: smelted > 0 ? 'partial' : 'failed',
        output,
        error: {
          code: 'SMELT_OUTPUT_UNCONFIRMED',
          message: `已从熔炉取出，但背包仅观测到新增 ${smelted}/${params.count} 个 ${params.output}`,
        },
      };
    }
    return { status: 'succeeded', output };
  },
};

// ---------------------------------------------------------------------------
// 5. deliver_to_player (V2 operate-syntax delivery with honest toss evidence)
// ---------------------------------------------------------------------------

function findObservedPlayer(snapshot: Snapshot, name: string) {
  return (snapshot.entities ?? []).find(
    entity => typeof entity.username === 'string' && entity.username.toLowerCase() === name.toLowerCase() && entity.ref && entity.position,
  );
}

function findDeliveryRetreatSpot(inspect: BlockInspector, botPos: Point, playerPos: Point): Point | undefined {
  const dx0 = botPos.x - playerPos.x;
  const dz0 = botPos.z - playerPos.z;
  const horizLen = Math.hypot(dx0, dz0);
  const ux = horizLen > 1e-3 ? dx0 / horizLen : 1;
  const uz = horizLen > 1e-3 ? dz0 / horizLen : 0;
  const curDist = horizLen;
  const botFootX = Math.floor(botPos.x);
  const botFootY = Math.floor(botPos.y);
  const botFootZ = Math.floor(botPos.z);
  const seen = new Set<string>();
  const candidates: Array<{ point: Point; score: number }> = [];
  const angles = [0, Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2];

  for (const angle of angles) {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const rxDir = ux * cos - uz * sin;
    const rzDir = ux * sin + uz * cos;
    for (const step of [2, 1.5]) {
      const gx = Math.floor(botPos.x + rxDir * step);
      const gz = Math.floor(botPos.z + rzDir * step);
      for (const dy of [0, 1, -1]) {
        const gy = botFootY + dy;
        if (gx === botFootX && gy === botFootY && gz === botFootZ) continue;
        const key = `${gx},${gy},${gz}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const playerDist = Math.hypot(gx + 0.5 - playerPos.x, gz + 0.5 - playerPos.z);
        if (playerDist < Math.max(2.2, curDist + 0.6)) continue;
        if (!isValidMiningStandSpot(inspect, gx, gy, gz)) continue;
        const retreatDist = Math.hypot(gx + 0.5 - botPos.x, gz + 0.5 - botPos.z);
        const score = Math.abs(angle) * 2 + Math.abs(retreatDist - 2) + (dy === 0 ? 0 : 0.4);
        candidates.push({ point: { x: gx, y: gy, z: gz }, score });
      }
    }
  }
  candidates.sort((a, b) => a.score - b.score);
  return candidates[0]?.point;
}

export const v2DeliverToPlayerSkill: SkillDefinition<z.infer<typeof deliverToPlayerParams>> = {
  id: 'deliver_to_player',
  description: '走向当前可见的指定玩家、面向对方并丢出指定数量物品，以背包真实减少量验收；不宣称对方已拾取',
  inputSchema: deliverToPlayerParams,
  supportedVersions: ['1.21.1'],
  risk: 'low',
  requiredCapabilities: ['observe', 'navigate', 'look', 'wait', 'toss'],
  idempotent: false,
  async run(params, ctx) {
    ctx.check();
    const before = observeWorld(ctx, undefined, 32);
    const available = countItem(before, params.item);
    if (available < params.count) {
      return {
        status: 'blocked',
        output: {
          player: params.player,
          item: params.item,
          requested: params.count,
          tossed: 0,
          available,
          recipientConfirmed: false,
        },
        error: { code: 'INSUFFICIENT_ITEMS', message: `背包仅有 ${available}/${params.count} 个 ${params.item}` },
      };
    }
    const target = findObservedPlayer(before, params.player);
    if (!target) {
      return {
        status: 'blocked',
        output: {
          player: params.player,
          item: params.item,
          requested: params.count,
          tossed: 0,
          recipientConfirmed: false,
        },
        error: { code: 'PLAYER_NOT_OBSERVED', message: `当前感知范围内未观察到玩家 ${params.player}` },
      };
    }

    const tossRange = Math.min(params.distance, 2.0);
    if (distance(before.position, target.position) > tossRange) {
      ctx.report('走向玩家交付物品', { player: params.player, item: params.item, count: params.count });
      const navTimeoutMs = Math.abs(target.position.y - before.position.y) >= 4 ? 35_000 : 15_000;
      await ctx.execute(
        { type: 'operate', operation: { type: 'navigate', targetRef: target.ref, range: 1 } },
        { timeoutMs: navTimeoutMs },
      );
    }

    ctx.check();
    const nearSnap = observeWorld(ctx, before, 32);
    const nearPlayer = findObservedPlayer(nearSnap, params.player);
    if (!nearPlayer) {
      return {
        status: 'blocked',
        output: {
          player: params.player,
          item: params.item,
          requested: params.count,
          tossed: 0,
          recipientConfirmed: false,
        },
        error: { code: 'PLAYER_NOT_OBSERVED', message: `接近后未能重新观察到玩家 ${params.player}，未丢出物品` },
      };
    }
    const actualDistance = distance(nearSnap.position, nearPlayer.position);
    if (actualDistance > tossRange + 0.5) {
      return {
        status: 'blocked',
        output: {
          player: params.player,
          item: params.item,
          requested: params.count,
          tossed: 0,
          finalDistance: actualDistance,
          recipientConfirmed: false,
        },
        error: { code: 'PLAYER_TOO_FAR', message: `与玩家 ${params.player} 距离过远（${actualDistance.toFixed(1)} 格），未丢出物品` },
      };
    }

    const beforeToss = countItem(nearSnap, params.item);
    if (beforeToss < params.count) {
      return {
        status: 'blocked',
        output: {
          player: params.player,
          item: params.item,
          requested: params.count,
          tossed: 0,
          available: beforeToss,
          recipientConfirmed: false,
        },
        error: { code: 'INSUFFICIENT_ITEMS', message: `接近后背包仅有 ${beforeToss}/${params.count} 个 ${params.item}` },
      };
    }

    await ctx.execute({
      type: 'operate',
      operation: { type: 'look_at_entity', targetRef: nearPlayer.ref, part: actualDistance <= 1.4 ? 'feet' : 'body' },
    });
    ctx.check();

    // Forced lookAt resolves before Mineflayer's next movement packet. Allow two
    // nominal ticks for the new pitch to reach the server before dropping the stack.
    await ctx.execute({ type: 'operate', operation: { type: 'wait', durationMs: 100 } });
    ctx.check();
    try {
      await ctx.execute({ type: 'operate', operation: { type: 'toss', item: params.item, count: params.count } });
    } catch (error) {
      if (error instanceof SkillRunError && error.code === 'CANCELLED') {
        return {
          status: 'cancelled',
          output: {
            player: params.player,
            item: params.item,
            requested: params.count,
            tossed: null,
            recipientConfirmed: false,
          },
          error: { code: 'CANCELLED', message: error.message },
        };
      }
      throw error;
    }

    const after = observeWorld(ctx, before);
    const removed = Math.max(0, beforeToss - countItem(after, params.item));
    let retreated = false;
    if (removed > 0) {
      const inspector = createBlockInspector(ctx);
      const retreatSpot = findDeliveryRetreatSpot(inspector.inspect, after.position, nearPlayer.position);
      if (retreatSpot) {
        try {
          await navigateToPosition(ctx, retreatSpot, 0, 4_000);
          retreated = true;
        } catch (error) {
          if (isHardControlFailure(error)) throw error;
        }
      }
      try {
        ctx.check();
        const postDelivery = observeWorld(ctx, before, 32);
        const postPlayer = findObservedPlayer(postDelivery, params.player);
        if (postPlayer) {
          await performArrivalGreeting(ctx, postPlayer.ref, {
            playerKey: params.player,
            crouches: 1,
            crouchMs: 120,
            lookFirst: true,
          });
        }
      } catch (error) {
        if (isHardControlFailure(error)) throw error;
      }
    }
    const output = {
      player: params.player,
      item: params.item,
      requested: params.count,
      tossed: removed,
      finalDistance: Number(actualDistance.toFixed(2)),
      retreated,
      recipientConfirmed: false as const,
      evidence: 'inventory_delta' as const,
      delivery: {
        player: params.player,
        item: params.item,
        count: removed,
        distance: Number(actualDistance.toFixed(2)),
        evidence: 'inventory_delta' as const,
        recipientConfirmed: false as const,
      },
    };
    if (removed < params.count) {
      return {
        status: removed > 0 ? 'partial' : 'failed',
        output,
        error: {
          code: 'INVENTORY_MISMATCH',
          message: `预期丢出 ${params.count} 个 ${params.item}，实际背包仅减少 ${removed} 个`,
        },
      };
    }
    return { status: 'succeeded', output };
  },
};

// ---------------------------------------------------------------------------
// 6. mine_blocks (V2 operate-syntax mining / quarrying with tool tier check)
// ---------------------------------------------------------------------------

const DEFAULT_DROP_FOR_BLOCK: Record<string, string> = {
  stone: 'cobblestone',
  deepslate: 'cobbled_deepslate',
  grass_block: 'dirt',
  coal_ore: 'coal',
  deepslate_coal_ore: 'coal',
  iron_ore: 'raw_iron',
  deepslate_iron_ore: 'raw_iron',
  copper_ore: 'raw_copper',
  deepslate_copper_ore: 'raw_copper',
  gold_ore: 'raw_gold',
  deepslate_gold_ore: 'raw_gold',
  nether_gold_ore: 'gold_nugget',
  nether_quartz_ore: 'quartz',
  diamond_ore: 'diamond',
  deepslate_diamond_ore: 'diamond',
  emerald_ore: 'emerald',
  deepslate_emerald_ore: 'emerald',
  lapis_ore: 'lapis_lazuli',
  deepslate_lapis_ore: 'lapis_lazuli',
  redstone_ore: 'redstone',
  deepslate_redstone_ore: 'redstone',
  clay: 'clay_ball',
};

const PICKAXE_TIERS: Array<{ name: string; tier: number }> = [
  { name: 'netherite_pickaxe', tier: 4 },
  { name: 'diamond_pickaxe', tier: 3 },
  { name: 'iron_pickaxe', tier: 2 },
  { name: 'stone_pickaxe', tier: 1 },
  { name: 'golden_pickaxe', tier: 0 },
  { name: 'wooden_pickaxe', tier: 0 },
];
const SHOVEL_PREFERENCE = ['netherite_shovel', 'diamond_shovel', 'iron_shovel', 'stone_shovel', 'golden_shovel', 'wooden_shovel'];
const SHOVEL_BLOCKS = new Set(['dirt', 'grass_block', 'sand', 'red_sand', 'gravel', 'clay', 'soul_sand', 'soul_soil', 'mycelium', 'podzol']);
const TIER_3_BLOCKS = new Set(['obsidian', 'crying_obsidian', 'ancient_debris', 'respawn_anchor']);
const TIER_2_BLOCKS = new Set([
  'diamond_ore', 'deepslate_diamond_ore', 'gold_ore', 'deepslate_gold_ore',
  'emerald_ore', 'deepslate_emerald_ore', 'redstone_ore', 'deepslate_redstone_ore',
]);
const TIER_1_BLOCKS = new Set([
  'iron_ore', 'deepslate_iron_ore', 'copper_ore', 'deepslate_copper_ore',
  'lapis_ore', 'deepslate_lapis_ore', 'iron_block', 'raw_iron_block', 'copper_block', 'lapis_block',
]);
const TIER_0_BLOCKS = new Set([
  'stone', 'cobblestone', 'deepslate', 'cobbled_deepslate', 'coal_ore', 'deepslate_coal_ore',
  'nether_quartz_ore', 'nether_gold_ore', 'andesite', 'diorite', 'granite', 'tuff', 'basalt',
  'blackstone', 'netherrack', 'sandstone', 'red_sandstone', 'end_stone', 'bricks', 'stone_bricks',
  'terracotta', 'calcite', 'dripstone_block', 'prismarine',
]);

function requiredPickaxeTier(block: string): number | undefined {
  const spec = normalizeBlockSpec(block);
  if (TIER_3_BLOCKS.has(spec)) return 3;
  if (TIER_2_BLOCKS.has(spec) || ['#diamond_ores', '#gold_ores', '#redstone_ores', '#emerald_ores'].includes(spec)) return 2;
  if (TIER_1_BLOCKS.has(spec) || ['#iron_ores', '#copper_ores', '#lapis_ores'].includes(spec)) return 1;
  if (TIER_0_BLOCKS.has(spec) || spec.endsWith('_ore') || spec === '#ores' || spec === '#coal_ores') return 0;
  return undefined;
}

const TIER_LABEL: Record<number, string> = {
  0: '任意镐（木镐及以上）',
  1: '石镐及以上',
  2: '铁镐及以上',
  3: '钻石镐及以上',
};

function selectMiningTool(snapshot: Snapshot, block: string): { ok: true; tool?: string } | { ok: false; message: string } {
  const minTier = requiredPickaxeTier(block);
  if (minTier !== undefined) {
    const best = PICKAXE_TIERS.find(entry => entry.tier >= minTier && countItem(snapshot, entry.name) > 0);
    if (!best) {
      return { ok: false, message: `挖掘 ${block} 至少需要${TIER_LABEL[minTier]}，当前背包没有可用镐` };
    }
    return { ok: true, tool: best.name };
  }
  if (SHOVEL_BLOCKS.has(block)) {
    const best = SHOVEL_PREFERENCE.find(name => countItem(snapshot, name) > 0);
    return { ok: true, tool: best };
  }
  return { ok: true };
}

const EXPOSED_NEIGHBOR_NAMES = new Set([
  'air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'grass', 'snow', 'fern', 'large_fern',
  'dead_bush', 'vine', 'glow_lichen', 'moss_carpet',
]);
const PASSABLE_SPACE_NAMES = new Set([
  ...EXPOSED_NEIGHBOR_NAMES,
  'torch', 'wall_torch', 'soul_torch', 'redstone_torch',
  'poppy', 'dandelion', 'oxeye_daisy', 'cornflower', 'azure_bluet', 'allium', 'blue_orchid',
  'brown_mushroom', 'red_mushroom',
]);
const HAZARD_LIQUID_NAMES = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire']);
const WATER_LIQUID_NAMES = new Set(['water', 'flowing_water', 'bubble_column']);
const SOFT_OVERBURDEN_NAMES = new Set([
  'grass_block', 'dirt', 'coarse_dirt', 'podzol', 'rooted_dirt',
  'snow_block', 'mud', 'clay', 'gravel', 'sand', 'red_sand', 'moss_block',
]);
const ORTHOGONAL_OFFSETS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];
const CARDINAL_2D_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
];

type BlockInspector = (x: number, y: number, z: number) => BlockObservation;

function createBlockInspector(ctx: SkillContext): { inspect: BlockInspector; clear: () => void } {
  const cache = new Map<string, BlockObservation>();
  return {
    inspect(x: number, y: number, z: number) {
      const bx = Math.floor(x);
      const by = Math.floor(y);
      const bz = Math.floor(z);
      const k = `${bx},${by},${bz}`;
      const hit = cache.get(k);
      if (hit) return hit;
      const obs = ctx.query<BlockObservation>({ type: 'inspect_block', position: { x: bx, y: by, z: bz } });
      cache.set(k, obs);
      return obs;
    },
    clear() {
      cache.clear();
    },
  };
}

function isPassableSpace(obs: BlockObservation): boolean {
  return Boolean(obs.known && typeof obs.name === 'string' && PASSABLE_SPACE_NAMES.has(obs.name));
}

function isSolidStandFloor(obs: BlockObservation): boolean {
  return Boolean(
    obs.known
    && typeof obs.name === 'string'
    && !PASSABLE_SPACE_NAMES.has(obs.name)
    && !UNSAFE_EXPLORE_FLOORS.has(obs.name)
    && !obs.name.endsWith('_leaves'),
  );
}

function isBlockExposed(inspect: BlockInspector, pos: Point): boolean {
  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);
  for (const [dx, dy, dz] of ORTHOGONAL_OFFSETS) {
    const nb = inspect(bx + dx, by + dy, bz + dz);
    if (nb.known && typeof nb.name === 'string' && EXPOSED_NEIGHBOR_NAMES.has(nb.name)) return true;
  }
  return false;
}

function hasMiningFluidHazard(inspect: BlockInspector, pos: Point): boolean {
  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);
  for (const [dx, dy, dz] of ORTHOGONAL_OFFSETS) {
    const nb = inspect(bx + dx, by + dy, bz + dz);
    if (nb.known && typeof nb.name === 'string' && HAZARD_LIQUID_NAMES.has(nb.name)) return true;
  }
  const above = inspect(bx, by + 1, bz);
  return Boolean(above.known && typeof above.name === 'string' && WATER_LIQUID_NAMES.has(above.name));
}

function isValidMiningStandSpot(inspect: BlockInspector, x: number, y: number, z: number): boolean {
  if (!isSolidStandFloor(inspect(x, y - 1, z))) return false;
  if (!isPassableSpace(inspect(x, y, z))) return false;
  if (!isPassableSpace(inspect(x, y + 1, z))) return false;
  // Never stand directly adjacent to lava/fire.
  for (const [dx, dz] of CARDINAL_2D_OFFSETS) {
    const side = inspect(x + dx, y, z + dz);
    if (side.known && typeof side.name === 'string' && HAZARD_LIQUID_NAMES.has(side.name)) return false;
    const belowSide = inspect(x + dx, y - 1, z + dz);
    if (belowSide.known && typeof belowSide.name === 'string' && HAZARD_LIQUID_NAMES.has(belowSide.name)) return false;
  }
  return true;
}

function findMiningStandSpot(
  inspect: BlockInspector,
  pos: Point,
  botPos: Point,
  hasFloorBelow: boolean,
  excludedStandSpots?: ReadonlySet<string>,
): Point | undefined {
  const bx = Math.floor(pos.x);
  const by = Math.floor(pos.y);
  const bz = Math.floor(pos.z);
  const candidates: Array<{ point: Point; tier: number; dist: number }> = [];
  const yOptions: Array<{ sy: number; tier: number }> = [
    { sy: by, tier: 0 },
    { sy: by - 1, tier: 1 },
    ...(hasFloorBelow ? [{ sy: by + 1, tier: 2 }] : []),
  ];
  for (const [dx, dz] of CARDINAL_2D_OFFSETS) {
    for (const { sy, tier } of yOptions) {
      const sx = bx + dx;
      const sz = bz + dz;
      if (excludedStandSpots?.has(`${sx},${sy},${sz}`)) continue;
      if (!isValidMiningStandSpot(inspect, sx, sy, sz)) continue;
      const point = { x: sx, y: sy, z: sz };
      candidates.push({ point, tier, dist: distance(botPos, { x: sx + 0.5, y: sy, z: sz + 0.5 }) });
    }
  }
  candidates.sort((a, b) => a.tier - b.tier || a.dist - b.dist);
  return candidates[0]?.point;
}

type OverburdenPlan = {
  target: Point;
  covers: Point[];
  standSpot: Point;
  dist: number;
};

function findShallowOverburdenPlan(
  inspect: BlockInspector,
  botPos: Point,
  buriedCandidates: BlockObservation[],
  skipped: Set<string>,
  failedNavZones: Point[],
  badDropZones: Point[],
  failedStandSpots: ReadonlySet<string>,
  underFeetKey: string,
): OverburdenPlan | undefined {
  const botX = Math.floor(botPos.x);
  const botZ = Math.floor(botPos.z);
  const plans: OverburdenPlan[] = [];

  for (const candidate of buriedCandidates.slice(0, 40)) {
    const pos = candidate.position;
    if (!pos) continue;
    const bx = Math.floor(pos.x);
    const by = Math.floor(pos.y);
    const bz = Math.floor(pos.z);
    const k = `${bx},${by},${bz}`;
    if (k === underFeetKey || skipped.has(k)) continue;
    if (bx === botX && bz === botZ) continue;
    if (failedNavZones.some(z => distance(z, pos) <= 3.5)) continue;
    if (badDropZones.some(z => distance(z, pos) <= 3.5)) continue;
    if (hasMiningFluidHazard(inspect, pos)) continue;

    // Pattern 1: 1-block horizontal soft cover on a hillside/slope (zero pit!).
    // Clear a full 2-block-tall walkable doorway (sy and sy+1) so the bot can step inside
    // and auto-pickup drops instead of creating a 1-block-tall mousehole.
    for (const [dx, dz] of CARDINAL_2D_OFFSETS) {
      const cx = bx + dx;
      const cz = bz + dz;
      const cover = inspect(cx, by, cz);
      if (!cover.known || !cover.name || !SOFT_OVERBURDEN_NAMES.has(cover.name)) continue;
      const coverPos = { x: cx, y: by, z: cz };
      if (hasMiningFluidHazard(inspect, coverPos)) continue;
      for (const sy of [by, by - 1]) {
        const sx = bx + dx * 2;
        const sz = bz + dz * 2;
        if (failedStandSpots.has(`${sx},${sy},${sz}`)) continue;
        if (!isValidMiningStandSpot(inspect, sx, sy, sz)) continue;
        // Require solid floor under the doorway cell so stepping in won't drop into a pit.
        if (!isSolidStandFloor(inspect(cx, sy - 1, cz))) continue;
        const covers: Point[] = [];
        let blockedHead = false;
        for (const cy of [sy + 1, sy]) {
          const cell = inspect(cx, cy, cz);
          if (isPassableSpace(cell)) continue;
          const cellPos = { x: cx, y: cy, z: cz };
          if (cell.known && cell.name && SOFT_OVERBURDEN_NAMES.has(cell.name) && !hasMiningFluidHazard(inspect, cellPos)) {
            covers.push(cellPos);
          } else {
            blockedHead = true;
            break;
          }
        }
        if (blockedHead || !covers.length) continue;
        plans.push({
          target: { x: bx, y: by, z: bz },
          covers,
          standSpot: { x: sx, y: sy, z: sz },
          dist: distance(botPos, { x: sx + 0.5, y: sy, z: sz + 0.5 }),
        });
        break;
      }
    }

    // Pattern 2: 1-block vertical soft cap where stand spot is on the cover's level
    // (after mining stone, hole is at most 1 block below stand spot — always jumpable!).
    const topCover = inspect(bx, by + 1, bz);
    if (
      topCover.known
      && topCover.name
      && SOFT_OVERBURDEN_NAMES.has(topCover.name)
      && isPassableSpace(inspect(bx, by + 2, bz))
      && isSolidStandFloor(inspect(bx, by - 1, bz))
    ) {
      const coverPos = { x: bx, y: by + 1, z: bz };
      if (!hasMiningFluidHazard(inspect, coverPos)) {
        for (const [dx, dz] of CARDINAL_2D_OFFSETS) {
          const sx = bx + dx;
          const sy = by + 1;
          const sz = bz + dz;
          if (failedStandSpots.has(`${sx},${sy},${sz}`)) continue;
          if (!isValidMiningStandSpot(inspect, sx, sy, sz)) continue;
          plans.push({
            target: { x: bx, y: by, z: bz },
            covers: [coverPos],
            standSpot: { x: sx, y: sy, z: sz },
            dist: distance(botPos, { x: sx + 0.5, y: sy, z: sz + 0.5 }),
          });
          break;
        }
      }
    }
  }

  plans.sort((a, b) => a.dist - b.dist || a.covers.length - b.covers.length);
  return plans[0];
}

const isNavigationTimeoutError = (error: unknown): boolean =>
  error instanceof SkillRunError && (
    error.code === 'TIMEOUT'
    || /took to long to decide path|timeout/iu.test(error.message)
  );

export const v2MineBlocksSkill: SkillDefinition<z.infer<typeof mineBlocksParams>> = {
  id: 'mine_blocks',
  description: '在已加载范围内自动装备合适工具（必要时检查镐等级）挖掘指定方块/矿石并拾取掉落物，以真实背包增量计入采集账本',
  inputSchema: mineBlocksParams,
  supportedVersions: ['1.21.1'],
  risk: 'low',
  requiredCapabilities: ['observe', 'navigate', 'dig', 'equip', 'wait'],
  idempotent: false,
  async run(params, ctx) {
    const dropItem = params.dropItem ?? DEFAULT_DROP_FOR_BLOCK[params.block] ?? params.block;
    const isTaggedDrop = normalizeBlockSpec(dropItem).startsWith('#');
    let mined = 0;
    let gained = 0;
    let baseline = 0;
    let baselineByItem: Record<string, number> = {};
    let collectedItems: Record<string, number> = {};
    let toolUsed: string | undefined;

    const refreshCollected = (snapshot: Snapshot) => {
      gained = Math.max(0, countItem(snapshot, dropItem) - baseline);
      if (isTaggedDrop) {
        const cur = matchingInventoryCounts(snapshot, dropItem);
        const next: Record<string, number> = {};
        for (const [k, v] of Object.entries(cur)) {
          const diff = v - (baselineByItem[k] ?? 0);
          if (diff > 0) next[k] = diff;
        }
        collectedItems = next;
      } else {
        collectedItems = gained > 0 ? { [dropItem]: gained } : {};
      }
    };

    const makeResult = (status: SkillStatus, code?: string, message?: string): SkillRunResult => ({
      status,
      output: {
        block: params.block,
        dropItem,
        requested: params.count,
        mined,
        collected: gained,
        ...(toolUsed ? { tool: toolUsed } : {}),
        collection: {
          source: 'mine_blocks' as const,
          items: collectedItems,
        },
      },
      ...(code && message ? { error: { code, message } } : {}),
    });

    try {
      ctx.check();
      const initial = observeWorld(ctx);
      const toolCheck = selectMiningTool(initial, params.block);
      if (!toolCheck.ok) {
        return makeResult('blocked', 'MISSING_REQUIRED_TOOL', toolCheck.message);
      }
      toolUsed = toolCheck.tool;
      if (toolUsed && initial.heldItem?.name !== toolUsed) {
        ctx.report(`装备挖掘工具 ${toolUsed}`, { tool: toolUsed, block: params.block });
        await ctx.execute({ type: 'operate', operation: { type: 'equip', item: toolUsed, destination: 'hand' } });
      }

      baseline = countItem(initial, dropItem);
      if (isTaggedDrop) baselineByItem = matchingInventoryCounts(initial, dropItem);
      const skipped = new Set<string>();
      const badDropZones: Point[] = [];
      const failedDropZones: Point[] = [];
      const failedNavZones: Point[] = [];
      const failedStandSpots = new Set<string>();
      const keyOf = (p: Point) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      let lastFailure: { code: string; message: string } | undefined;
      const inspector = createBlockInspector(ctx);

      const yieldAfterTimeout = async (error: unknown) => {
        if (error instanceof SkillRunError && error.code === 'TIMEOUT') {
          ctx.check();
          // Let mineflayer-pathfinder's goto() setTimeout(..., 0) settle before the next action so lease releases cleanly.
          await new Promise(resolve => setTimeout(resolve, 35));
          ctx.check();
        }
      };

      for (let round = 0; round < params.count * 2 + 6; round++) {
        ctx.check();
        inspector.clear();
        const current = observeWorld(ctx, initial);
        refreshCollected(current);
        if (gained >= params.count) return makeResult('succeeded');

        // Re-verify required tool still exists (e.g. broke mid-mining)
        const activeTool = selectMiningTool(current, params.block);
        if (!activeTool.ok) {
          return makeResult(gained > 0 ? 'partial' : 'blocked', 'MISSING_REQUIRED_TOOL', activeTool.message);
        }
        if (activeTool.tool && current.heldItem?.name !== activeTool.tool) {
          toolUsed = activeTool.tool;
          await ctx.execute({ type: 'operate', operation: { type: 'equip', item: toolUsed, destination: 'hand' } });
        }

        const feetY = Math.floor(current.position.y);
        const underFeetKey = `${Math.floor(current.position.x)},${feetY - 1},${Math.floor(current.position.z)}`;
        const exposedFound = findKnownBlocks(ctx, [params.block], params.searchRadius, 96, true)
          .filter(b => b.position && !skipped.has(keyOf(b.position)));
        const rawFound = (exposedFound.length
          ? exposedFound
          : findKnownBlocks(ctx, [params.block], params.searchRadius, 128, false)
            .filter(b => b.position && !skipped.has(keyOf(b.position))))
          .sort((a, b) => distance(current.position, a.position!) - distance(current.position, b.position!));

        type AnalyzedCandidate = {
          pos: Point;
          key: string;
          exposed: boolean;
          standSpot?: Point;
          hasFloorBelow: boolean;
          cliffDrop: boolean;
          headroomOpen: boolean;
          inFailedNavZone: boolean;
          inBadDropZone: boolean;
          levelTier: number;
          dist: number;
        };

        const analyzed: AnalyzedCandidate[] = [];
        for (const candidate of rawFound.slice(0, 48)) {
          const pos = candidate.position!;
          const key = keyOf(pos);
          if (hasMiningFluidHazard(inspector.inspect, pos)) continue;
          const exposed = isBlockExposed(inspector.inspect, pos);
          const hasFloorBelow = isSolidStandFloor(inspector.inspect(pos.x, pos.y - 1, pos.z));
          const cliffDrop = !hasFloorBelow && !isSolidStandFloor(inspector.inspect(pos.x, pos.y - 2, pos.z));
          const above = inspector.inspect(pos.x, pos.y + 1, pos.z);
          const headroomOpen = isPassableSpace(above) || (typeof above.name === 'string' && matchesBlockSpec(above.name, params.block));
          const standSpot = findMiningStandSpot(inspector.inspect, pos, current.position, hasFloorBelow, failedStandSpots);
          const refY = standSpot ? standSpot.y : feetY;
          const dy = Math.floor(pos.y) - refY;
          let levelTier = 4;
          if (key === underFeetKey) levelTier = 5;
          else if (dy === 1 || (dy === 0 && headroomOpen)) levelTier = 0; // eye-level or open-top wall: walkable & clean drops
          else if (dy === 0 || dy === 2) levelTier = 1;                    // lower/upper wall within easy reach
          else if (dy === 3) levelTier = 2;                                // overhead within 4.5-block eye reach
          else if (dy === -1 && hasFloorBelow) levelTier = 3;              // floor step with solid ground beneath

          analyzed.push({
            pos,
            key,
            exposed,
            standSpot,
            hasFloorBelow,
            cliffDrop,
            headroomOpen,
            inFailedNavZone: failedNavZones.some(z => distance(z, pos) <= 3.5),
            inBadDropZone: badDropZones.some(z => distance(z, pos) <= 3.5),
            levelTier,
            dist: distance(current.position, pos),
          });
        }

        analyzed.sort((a, b) => {
          if (a.inFailedNavZone !== b.inFailedNavZone) return a.inFailedNavZone ? 1 : -1;
          if (a.inBadDropZone !== b.inBadDropZone) return a.inBadDropZone ? 1 : -1;
          if (a.exposed !== b.exposed) return a.exposed ? -1 : 1;
          if (a.cliffDrop !== b.cliffDrop) return a.cliffDrop ? 1 : -1;
          const aStand = a.standSpot ? 0 : 1;
          const bStand = b.standSpot ? 0 : 1;
          if (aStand !== bStand) return aStand - bStand;
          if (a.levelTier !== b.levelTier) return a.levelTier - b.levelTier;
          return a.dist - b.dist;
        });

        // If no clean exposed target remains (e.g. grassy hillside with stone under 1 block of dirt),
        // safely peel 1 soft overburden block next to a walkable stand spot so the stone becomes exposed.
        const bestCandidate = analyzed[0];
        const hasCleanExposed = Boolean(
          bestCandidate
          && bestCandidate.exposed
          && !bestCandidate.inFailedNavZone
          && !bestCandidate.inBadDropZone
          && !bestCandidate.cliffDrop,
        );
        if (!hasCleanExposed) {
          const allLocal = findKnownBlocks(ctx, [params.block], Math.min(params.searchRadius, 12), 96, false)
            .sort((a, b) => distance(current.position, a.position!) - distance(current.position, b.position!));
          const peel = findShallowOverburdenPlan(
            inspector.inspect,
            current.position,
            allLocal,
            skipped,
            failedNavZones,
            badDropZones,
            failedStandSpots,
            underFeetKey,
          );
          if (peel) {
            const standDist = distance(current.position, {
              x: peel.standSpot.x + 0.5,
              y: peel.standSpot.y,
              z: peel.standSpot.z + 0.5,
            });
            try {
              if (standDist > 1.5 || Math.abs(current.position.y - peel.standSpot.y) > 0.5) {
                ctx.report(`接近表层覆土以露出 ${params.block}`, { covers: peel.covers, standSpot: peel.standSpot });
                await navigateWithRecovery(ctx, peel.standSpot, 1, 10_000);
              }
              let clearedAny = false;
              for (const coverPos of peel.covers) {
                ctx.check();
                const freshCover = ctx.query<BlockObservation>({ type: 'inspect_block', position: coverPos });
                if (isDiggableBlock(freshCover) && SOFT_OVERBURDEN_NAMES.has(freshCover.name)) {
                  ctx.report(`清理表层 ${freshCover.name} 打开可行走空间以露出 ${params.block}`, { position: coverPos });
                  await ctx.execute({ type: 'operate', operation: { type: 'dig', targetRef: freshCover.ref } });
                  clearedAny = true;
                }
              }
              if (clearedAny) continue;
            } catch (error) {
              if (isHardControlFailure(error)) throw error;
              await yieldAfterTimeout(error);
              failedStandSpots.add(keyOf(peel.standSpot));
              failedNavZones.push(peel.standSpot);
              failedNavZones.push(peel.target);
              skipped.add(keyOf(peel.target));
              lastFailure = {
                code: error instanceof SkillRunError ? error.code : 'NAVIGATE_FAILED',
                message: error instanceof Error ? error.message : String(error),
              };
              if (skipped.size >= 8) {
                return makeResult(gained > 0 ? 'partial' : 'blocked', 'NO_REACHABLE_TARGET', `连续 ${skipped.size} 个目标无法接近（${lastFailure.code}）`);
              }
              continue;
            }
          }
          if (!bestCandidate || bestCandidate.inFailedNavZone || bestCandidate.inBadDropZone || bestCandidate.cliffDrop) {
            return makeResult(
              gained > 0 ? 'partial' : 'blocked',
              'NO_REACHABLE_TARGET',
              `附近可发现的 ${params.block} 均不可达（${lastFailure?.code ?? 'UNREACHABLE'}），建议调用 explore_for_resource 换区域寻找`,
            );
          }
        }

        if (!bestCandidate) {
          if (lastFailure) {
            return makeResult(gained > 0 ? 'partial' : 'blocked', 'NO_REACHABLE_TARGET', `附近可发现的 ${params.block} 均不可达（${lastFailure.code}）`);
          }
          return makeResult(gained > 0 ? 'partial' : 'blocked', 'NO_ELIGIBLE_BLOCK', `当前范围内未发现更多 ${params.block}`);
        }

        const target = bestCandidate.pos;
        const targetKey = bestCandidate.key;
        const beforeCount = countItem(current, dropItem);

        // Walk right beside the block when a valid stand spot exists so mined drops auto-collect cleanly.
        if (bestCandidate.standSpot) {
          const standCenter = {
            x: bestCandidate.standSpot.x + 0.5,
            y: bestCandidate.standSpot.y,
            z: bestCandidate.standSpot.z + 0.5,
          };
          if (distance(current.position, standCenter) > 1.5 || Math.abs(current.position.y - bestCandidate.standSpot.y) > 0.5) {
            try {
              ctx.report(`接近目标方块 ${params.block}`, { position: target, standSpot: bestCandidate.standSpot });
              await navigateWithRecovery(ctx, bestCandidate.standSpot, 1, 10_000);
            } catch (error) {
              if (isHardControlFailure(error)) throw error;
              await yieldAfterTimeout(error);
              lastFailure = {
                code: error instanceof SkillRunError ? error.code : 'NAVIGATE_FAILED',
                message: error instanceof Error ? error.message : String(error),
              };
              skipped.add(targetKey);
              failedStandSpots.add(keyOf(bestCandidate.standSpot));
              failedNavZones.push(bestCandidate.standSpot);
              failedNavZones.push(target);
              if (skipped.size >= 8) {
                return makeResult(gained > 0 ? 'partial' : 'blocked', 'NO_REACHABLE_TARGET', `连续 ${skipped.size} 个目标无法接近（${lastFailure.code}）`);
              }
              continue;
            }
          }
        } else if (distance(current.position, target) > 3.2) {
          try {
            ctx.report(`接近目标方块 ${params.block}`, { position: target });
            try {
              await navigateWithRecovery(ctx, target, 2, 10_000);
            } catch (firstErr) {
              if (isHardControlFailure(firstErr)) throw firstErr;
              await yieldAfterTimeout(firstErr);
              if (isNavigationTimeoutError(firstErr)) throw firstErr;
              // Recessed wall/ceiling ore may not be standable within 2 blocks, while 3 blocks is still inside 4.5-block dig reach.
              await navigateWithRecovery(ctx, target, 3, 10_000);
            }
          } catch (error) {
            if (isHardControlFailure(error)) throw error;
            await yieldAfterTimeout(error);
            lastFailure = {
              code: error instanceof SkillRunError ? error.code : 'NAVIGATE_FAILED',
              message: error instanceof Error ? error.message : String(error),
            };
            skipped.add(targetKey);
            failedNavZones.push(target);
            if (skipped.size >= 8) {
              return makeResult(gained > 0 ? 'partial' : 'blocked', 'NO_REACHABLE_TARGET', `连续 ${skipped.size} 个目标无法接近（${lastFailure.code}）`);
            }
            continue;
          }
        }

        const fresh = ctx.query<BlockObservation>({ type: 'inspect_block', position: target });
        if (!isDiggableBlock(fresh) || !matchesBlockSpec(fresh.name, params.block)) {
          skipped.add(targetKey);
          continue;
        }
        const dugBlockName = fresh.name;
        if (normalizeBlockSpec(params.block).startsWith('#')) {
          const perBlockTool = selectMiningTool(current, dugBlockName);
          if (!perBlockTool.ok) {
            skipped.add(targetKey);
            continue;
          }
          if (perBlockTool.tool && current.heldItem?.name !== perBlockTool.tool) {
            toolUsed = perBlockTool.tool;
            await ctx.execute({ type: 'operate', operation: { type: 'equip', item: toolUsed, destination: 'hand' } });
          }
        }
        const expectedDropForDig = params.dropItem ?? DEFAULT_DROP_FOR_BLOCK[dugBlockName] ?? dugBlockName;

        try {
          await ctx.execute({ type: 'operate', operation: { type: 'dig', targetRef: fresh.ref } });
          mined++;
        } catch (error) {
          if (isHardControlFailure(error)) throw error;
          lastFailure = {
            code: error instanceof SkillRunError ? error.code : 'DIG_FAILED',
            message: error instanceof Error ? error.message : String(error),
          };
          skipped.add(targetKey);
          if (skipped.size >= 8) {
            return makeResult(gained > 0 ? 'partial' : 'blocked', 'NO_REACHABLE_TARGET', `连续 ${skipped.size} 个目标挖掘失败（${lastFailure.code}）`);
          }
          continue;
        }

        let afterObs = observeWorld(ctx, initial);
        let afterCount = countItem(afterObs, dropItem);
        if (afterCount <= beforeCount) {
          const concreteDropFilter = normalizeBlockSpec(expectedDropForDig).startsWith('#') ? [] : [expectedDropForDig];
          const observed = ctx.query<{
            targets?: Array<{ ref: string; entityKind?: string; position: Point; droppedItem?: { known: boolean; name?: string } }>;
          }>({
            type: 'observe_targets',
            entityKinds: ['item'],
            entities: true,
            ...(concreteDropFilter.length ? { itemNames: concreteDropFilter } : {}),
            radius: DROP_SWEEP_RADIUS,
            limit: 8,
          });
          const drops = (observed.targets ?? [])
            .filter(t => t.entityKind === 'item'
              && t.droppedItem?.known
              && typeof t.droppedItem.name === 'string'
              && (matchesDropItemSpec(t.droppedItem.name, expectedDropForDig) || matchesDropItemSpec(t.droppedItem.name, dropItem))
              && !failedDropZones.some(z => distance(z, t.position) <= 1.5))
            .sort((a, b) => distance(target, a.position) - distance(target, b.position));
          for (const drop of drops.slice(0, 2)) {
            const distToDrop = distance(afterObs.position, drop.position);
            // Avoid no-op range:2 when already ~2 blocks away; step onto the drop when within 1.9 blocks.
            const primaryRange = distToDrop <= 1.9 ? 0 : 1;
            let moved = false;
            try {
              try {
                await ctx.execute({ type: 'operate', operation: { type: 'navigate', targetRef: drop.ref, range: primaryRange } }, { timeoutMs: 6_000 });
                moved = true;
              } catch (firstErr) {
                if (isHardControlFailure(firstErr)) throw firstErr;
                await yieldAfterTimeout(firstErr);
                if (!isNavigationTimeoutError(firstErr)) {
                  const fallbackRange = primaryRange === 0 ? 1 : (distToDrop > 2.6 ? 2 : null);
                  if (fallbackRange !== null) {
                    await ctx.execute({ type: 'operate', operation: { type: 'navigate', targetRef: drop.ref, range: fallbackRange } }, { timeoutMs: 6_000 });
                    moved = true;
                  }
                }
              }
              if (moved) {
                await ctx.execute({ type: 'operate', operation: { type: 'wait', durationMs: 450 } });
                afterObs = observeWorld(ctx, initial);
                afterCount = countItem(afterObs, dropItem);
                if (afterCount > beforeCount) break;
              } else {
                failedDropZones.push(drop.position);
              }
            } catch (error) {
              if (isHardControlFailure(error)) throw error;
              await yieldAfterTimeout(error);
              failedDropZones.push(drop.position);
            }
          }
          if (afterCount <= beforeCount) {
            badDropZones.push(target);
          }
        }
        refreshCollected(afterObs);
        if (gained >= params.count) return makeResult('succeeded');
      }

      return makeResult(gained > 0 ? 'partial' : 'blocked', 'SKILL_ROUND_LIMIT', `已达到本轮挖掘上限，当前收集 ${gained}/${params.count} 个 ${dropItem}`);
    } catch (error) {
      if (error instanceof SkillRunError) {
        try {
          const latest = observeWorld(ctx, undefined);
          // Best-effort refresh if not aborted; ignore if context already cancelled.
          if (latest.inventory) refreshCollected(latest);
        } catch {}
        if (error.code === 'CANCELLED') {
          return makeResult('cancelled', 'CANCELLED', error.message);
        }
        if (['SKILL_ACTION_LIMIT', 'SKILL_ACTION_BUDGET', 'DEADLINE_EXCEEDED', 'TIMEOUT'].includes(error.code)) {
          return makeResult(gained >= params.count ? 'succeeded' : gained > 0 ? 'partial' : 'blocked', error.code, error.message);
        }
      }
      throw error;
    }
  },
};

// ---------------------------------------------------------------------------
// 7. explore_for_resource (V2 bounded outward terrain search for missing blocks)
// ---------------------------------------------------------------------------

const UNSAFE_EXPLORE_FLOORS = new Set([
  'air', 'cave_air', 'void_air', 'water', 'flowing_water', 'bubble_column',
  'lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block', 'cactus',
  'sweet_berry_bush', 'powder_snow', 'short_grass', 'tall_grass', 'grass', 'snow', 'fern',
]);

// 4-quadrant diamond around startPosition (covers East, South, West, North in 4 hops),
// then expanding outer ring when maxHops > 4.
const EXPLORE_PATTERN: ReadonlyArray<readonly [number, number]> = [
  [1, 0], [0, 1], [-1, 0], [0, -1],
  [1, -1], [2, 0], [1, 1], [0, 2], [-1, 1], [-2, 0], [-1, -1], [0, -2],
];

function findSurfaceWaypoint(ctx: SkillContext, origin: Point, dx: number, dz: number): Point | undefined {
  const tx = Math.floor(origin.x + dx);
  const tz = Math.floor(origin.z + dz);
  const baseY = Math.floor(origin.y);
  for (let y = baseY + 10; y >= baseY - 10; y--) {
    const floor = ctx.query<BlockObservation>({ type: 'inspect_block', position: { x: tx, y: y - 1, z: tz } });
    if (!floor.known || !floor.name || UNSAFE_EXPLORE_FLOORS.has(floor.name) || floor.name.endsWith('_leaves')) continue;
    const feet = ctx.query<BlockObservation>({ type: 'inspect_block', position: { x: tx, y, z: tz } });
    const head = ctx.query<BlockObservation>({ type: 'inspect_block', position: { x: tx, y: y + 1, z: tz } });
    if (feet.known && feet.name && EXPOSED_NEIGHBOR_NAMES.has(feet.name)
      && head.known && head.name && EXPOSED_NEIGHBOR_NAMES.has(head.name)) {
      return { x: tx, y, z: tz };
    }
  }
  return undefined;
}

function scanResourceMatches(ctx: SkillContext, origin: Point, blocks: readonly string[], radius: number, exposedOnly: boolean) {
  const raw = findKnownBlocks(ctx, [...blocks], radius, exposedOnly ? 64 : 128, exposedOnly)
    .filter(b => b.position && b.name)
    .sort((a, b) => distance(origin, a.position!) - distance(origin, b.position!));
  const inspector = createBlockInspector(ctx);
  const filtered = exposedOnly
    ? raw.slice(0, 64)
      .filter(b => Math.abs(b.position!.y - origin.y) <= 4 && isBlockExposed(inspector.inspect, b.position!))
      .sort((a, b) => {
        const aDy = Math.abs(a.position!.y - origin.y) <= 2 ? 0 : 1;
        const bDy = Math.abs(b.position!.y - origin.y) <= 2 ? 0 : 1;
        if (aDy !== bDy) return aDy - bDy;
        return distance(origin, a.position!) - distance(origin, b.position!);
      })
    : raw;
  return filtered.slice(0, 6).map(b => ({
    name: b.name!,
    position: b.position!,
    distance: Number(distance(origin, b.position!).toFixed(2)),
  }));
}

export const v2ExploreForResourceSkill: SkillDefinition<z.infer<typeof exploreForResourceParams>> = {
  ...common,
  id: 'explore_for_resource',
  description: '附近找不到目标方块（如原木、裸露石头、矿石）时，沿安全地面有界向外分站探索寻找并返回位置，不盲目原地死等',
  inputSchema: exploreForResourceParams,
  requiredCapabilities: ['observe', 'navigate'],
  async run(params, ctx) {
    ctx.check();
    const initial = observeWorld(ctx);
    const startPosition = { x: Math.floor(initial.position.x), y: Math.floor(initial.position.y), z: Math.floor(initial.position.z) };
    const exploredWaypoints: Point[] = [];

    // Zero-movement precheck: normalize item/category names to source blocks and
    // reject entity/mob or unknown targets BEFORE navigating anywhere.
    const resolution = resolveBlockSearchTargets(params.blocks);
    const resolvedBlocks = resolution.validBlocks;
    const targetMeta = {
      requestedBlocks: params.blocks,
      resolvedBlocks,
      mappingNotes: resolution.mappingNotes,
    };
    if (
      resolution.entityTargets.length > 0
      || resolution.unknownTargets.length > 0
      || resolution.unresolvedTargets.length > 0
      || resolvedBlocks.length === 0
    ) {
      return {
        status: 'failed',
        output: {
          blocks: params.blocks,
          ...targetMeta,
          exposedOnly: params.exposedOnly,
          found: false,
          hops: 0,
          exploredWaypoints,
          startPosition,
          currentPosition: initial.position,
          matches: [],
          ...(resolution.entityTargets.length > 0 ? { invalidEntities: resolution.entityTargets } : {}),
          ...(resolution.unknownTargets.length > 0 ? { unknownTargets: resolution.unknownTargets } : {}),
          ...(resolution.unresolvedTargets.length > 0 ? { unresolvedTargets: resolution.unresolvedTargets } : {}),
        },
        error: {
          code: 'INVALID_BLOCK_TARGET',
          message: resolution.guidance
            ?? `explore_for_resource 只能搜索方块，请传合法 1.21.1 方块名或标签（如 #logs/#ores）；寻找或狩猎生物请改用 combat_engage(mode: "hunt") 或 observe_targets(entityNames: [...])`,
        },
      };
    }

    try {
      const expanded = expandBlockSpecs(resolvedBlocks);
      for (let i = 0; i < expanded.length; i += 32) {
        ctx.query({
          type: 'find_blocks',
          names: expanded.slice(i, i + 32),
          radius: 1,
          limit: 1,
        });
      }
    } catch (error) {
      if (isHardControlFailure(error)) throw error;
      const rawMsg = error instanceof Error ? error.message : String(error);
      return {
        status: 'failed',
        output: {
          blocks: resolvedBlocks,
          ...targetMeta,
          exposedOnly: params.exposedOnly,
          found: false,
          hops: 0,
          exploredWaypoints,
          startPosition,
          currentPosition: initial.position,
          matches: [],
        },
        error: {
          code: 'INVALID_BLOCK_TARGET',
          message: `explore_for_resource 收到非法方块名（${rawMsg}）；若目标是生物请改用 combat_engage(mode: "hunt") 或 observe_targets(entityNames: [...])，若目标是方块请传合法 1.21.1 方块名或标签（如 #logs/#ores）`,
        },
      };
    }

    const effectiveMinHops = Math.min(params.minHops, params.maxHops);
    if (effectiveMinHops === 0) {
      const immediate = scanResourceMatches(ctx, initial.position, resolvedBlocks, params.searchRadius, params.exposedOnly);
      if (immediate.length > 0) {
        return {
          status: 'succeeded',
          output: {
            blocks: resolvedBlocks,
            ...targetMeta,
            exposedOnly: params.exposedOnly,
            found: true,
            hops: 0,
            exploredWaypoints,
            startPosition,
            currentPosition: initial.position,
            matches: immediate,
          },
        };
      }
    }

    let hops = 0;
    const visitedKeys = new Set<string>([`${Math.round(initial.position.x / 8)},${Math.round(initial.position.z / 8)}`]);

    for (let idx = 0; idx < EXPLORE_PATTERN.length && hops < params.maxHops; idx++) {
      ctx.check();
      const current = observeWorld(ctx, initial);
      const [px, pz] = EXPLORE_PATTERN[idx]!;
      const goalX = startPosition.x + px * params.stepDistance;
      const goalZ = startPosition.z + pz * params.stepDistance;
      let dx = goalX - current.position.x;
      let dz = goalZ - current.position.z;
      const horiz = Math.hypot(dx, dz);
      if (horiz < 4) continue;
      // Clamp per-hop delta inside 24 blocks so inspect_block/register_position stays strictly inside 32-block perception radius.
      const maxLeg = 24;
      if (horiz > maxLeg) {
        dx = (dx / horiz) * maxLeg;
        dz = (dz / horiz) * maxLeg;
      }
      const waypoint = findSurfaceWaypoint(ctx, current.position, dx, dz);
      if (!waypoint) continue;
      const cellKey = `${Math.round(waypoint.x / 8)},${Math.round(waypoint.z / 8)}`;
      if (visitedKeys.has(cellKey)) continue;

      let registeredRef: string | undefined;
      try {
        const reg = ctx.query<{ target?: { ref?: string } }>({ type: 'register_position', position: waypoint });
        registeredRef = reg.target?.ref;
      } catch (error) {
        if (isHardControlFailure(error)) throw error;
        continue;
      }
      if (!registeredRef) continue;

      ctx.report(`向外探索寻找 ${resolvedBlocks.join('/')}（第 ${hops + 1}/${params.maxHops} 站）`, { waypoint });
      try {
        await ctx.execute({ type: 'operate', operation: { type: 'navigate', targetRef: registeredRef, range: 3 } }, { timeoutMs: 18_000 });
      } catch (error) {
        if (isHardControlFailure(error)) throw error;
        continue;
      }

      hops++;
      visitedKeys.add(cellKey);
      exploredWaypoints.push(waypoint);

      const afterMove = observeWorld(ctx, initial);
      const matches = scanResourceMatches(ctx, afterMove.position, resolvedBlocks, params.searchRadius, params.exposedOnly);
      if (hops >= effectiveMinHops && matches.length > 0) {
        return {
          status: 'succeeded',
          output: {
            blocks: resolvedBlocks,
            ...targetMeta,
            exposedOnly: params.exposedOnly,
            found: true,
            hops,
            exploredWaypoints,
            startPosition,
            currentPosition: afterMove.position,
            matches,
          },
        };
      }
    }

    const finalSnap = observeWorld(ctx, initial);
    return {
      status: 'blocked',
      output: {
        blocks: resolvedBlocks,
        ...targetMeta,
        exposedOnly: params.exposedOnly,
        found: false,
        hops,
        exploredWaypoints,
        startPosition,
        currentPosition: finalSnap.position,
        matches: [],
      },
      error: {
        code: 'RESOURCE_NOT_FOUND_IN_EXPLORATION',
        message: `已向周围安全探索 ${hops} 站，当前范围内仍未发现 ${resolvedBlocks.join(' / ')}；不代表整个世界不存在，可换方向继续或询问玩家`,
      },
    };
  },
};

export const V2_WORK_SKILL_DEFINITIONS = [
  v2GatherWoodSkill,
  v2CraftItemSkill,
  v2StoreItemsSkill,
  v2FetchItemsSkill,
  v2SmeltItemsSkill,
  v2DeliverToPlayerSkill,
  v2MineBlocksSkill,
  v2ExploreForResourceSkill,
] as const;
