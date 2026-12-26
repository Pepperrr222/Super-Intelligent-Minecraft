export type NavigationProfile = 'terrain' | 'careful' | 'pickup';

export type NavigationProfileConfig = {
  profile: NavigationProfile;
  allowNaturalTerrainDig: boolean;
  allowScaffolding: boolean;
  allowPillarUp: boolean;
  /** Dig a staircase into natural terrain when the goal is above and plain pathing fails. */
  allowDigAscent: boolean;
  /**
   * Let the pathfinder dig beneath sand/gravel: instead of forbidding it, the blocks that will fall
   * into the opened space and must be dug again are priced into the move cost (as Baritone does).
   */
  allowDigUnderFallingBlock: boolean;
  /** Cost added per falling block stacked above a block the path wants to break. */
  fallingBlockColumnCost: number;
  allowParkourOverSafeGaps: boolean;
  maxDropDown: number;
  digCost: number;
  placeCost: number;
  lavaBufferCost: number;
  thinkTimeoutMs: number;
  searchRadius: number;
};

export const LAVA_BLOCKS = new Set(['lava', 'flowing_lava', 'lava_cauldron']);

export const DANGER_BLOCKS = new Set([
  'lava',
  'flowing_lava',
  'lava_cauldron',
  'fire',
  'soul_fire',
  'magma_block',
  'campfire',
  'soul_campfire',
  'cactus',
  'sweet_berry_bush',
  'wither_rose',
  'powder_snow',
  'cobweb',
  'pointed_dripstone',
]);

export const HAZARD_AVOID_BLOCKS = [
  'sweet_berry_bush',
  'powder_snow',
  'cactus',
  'magma_block',
  'campfire',
  'soul_campfire',
  'wither_rose',
  'fire',
  'soul_fire',
  'cobweb',
  'pointed_dripstone',
  'lava',
  'flowing_lava',
] as const;

export const SOFT_COVER_EXACT = new Set([
  'cobweb',
  'vine',
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'dead_bush',
  'sweet_berry_bush',
  'azalea',
  'flowering_azalea',
  'glow_lichen',
  'moss_carpet',
  'pink_petals',
  'hanging_roots',
  'cave_vines',
  'cave_vines_plant',
  'weeping_vines',
  'weeping_vines_plant',
  'twisting_vines',
  'twisting_vines_plant',
  'bamboo_sapling',
  'seagrass',
  'tall_seagrass',
  'kelp',
  'kelp_plant',
  'dandelion',
  'poppy',
  'blue_orchid',
  'allium',
  'azure_bluet',
  'red_tulip',
  'orange_tulip',
  'white_tulip',
  'pink_tulip',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'sunflower',
  'lilac',
  'rose_bush',
  'peony',
  'pitcher_plant',
  'torchflower',
  'brown_mushroom',
  'red_mushroom',
  'crimson_roots',
  'warped_roots',
  'nether_sprouts',
]);

/** Blocks that fall once unsupported; digging upward beneath one buries the bot. */
const GRAVITY_BLOCKS = new Set([
  'sand', 'red_sand', 'gravel', 'suspicious_sand', 'suspicious_gravel',
  'anvil', 'chipped_anvil', 'damaged_anvil', 'pointed_dripstone', 'white_concrete_powder', 'orange_concrete_powder',
  'magenta_concrete_powder', 'light_blue_concrete_powder', 'yellow_concrete_powder', 'lime_concrete_powder',
  'pink_concrete_powder', 'gray_concrete_powder', 'light_gray_concrete_powder', 'cyan_concrete_powder',
  'purple_concrete_powder', 'blue_concrete_powder', 'brown_concrete_powder', 'green_concrete_powder',
  'red_concrete_powder', 'black_concrete_powder',
]);

/** Never breakable in survival; an ascent plan cannot pass through these. */
const UNBREAKABLE_BLOCKS = new Set([
  'bedrock', 'barrier', 'end_portal_frame', 'end_portal', 'nether_portal', 'reinforced_deepslate',
  'structure_block', 'structure_void', 'jigsaw', 'light', 'end_gateway', 'moving_piston', 'piston_head',
  'trial_spawner', 'vault', 'omen_banner',
]);

const SOFT_SOIL_TERRAIN = new Set([
  'dirt',
  'coarse_dirt',
  'rooted_dirt',
  'grass_block',
  'podzol',
  'mycelium',
  'mud',
  'muddy_mangrove_roots',
  'clay',
  'sand',
  'red_sand',
  'gravel',
  'snow_block',
  'soul_sand',
  'soul_soil',
  'moss_block',
  'dirt_path',
]);

const HARD_ROCK_TERRAIN = new Set([
  'stone',
  'deepslate',
  'cobblestone',
  'cobbled_deepslate',
  'granite',
  'diorite',
  'andesite',
  'tuff',
  'calcite',
  'dripstone_block',
  'sandstone',
  'red_sandstone',
  'netherrack',
  'basalt',
  'smooth_basalt',
  'blackstone',
  'end_stone',
  'terracotta',
  'ice',
  'packed_ice',
]);

/** Cheap structural blocks only: excludes gravity blocks (sand/gravel), ores, chests, and stations. */
export const SCAFFOLDING_PRIORITY: readonly string[] = [
  'dirt',
  'coarse_dirt',
  'cobblestone',
  'cobbled_deepslate',
  'netherrack',
  'tuff',
  'andesite',
  'diorite',
  'granite',
  'sandstone',
  'red_sandstone',
  'stone',
  'deepslate',
  'mud',
  'clay',
  'terracotta',
  'oak_planks',
  'spruce_planks',
  'birch_planks',
  'jungle_planks',
  'acacia_planks',
  'dark_oak_planks',
  'mangrove_planks',
  'cherry_planks',
  'bamboo_planks',
];

export function readBlockProps(block: unknown): Record<string, unknown> {
  if (!block || typeof block !== 'object') return {};
  const b = block as { getProperties?: () => Record<string, unknown>; _properties?: Record<string, unknown> };
  if (typeof b.getProperties === 'function') {
    try {
      const props = b.getProperties();
      if (props && typeof props === 'object') return props;
    } catch {
      return {};
    }
  }
  return b._properties && typeof b._properties === 'object' ? b._properties : {};
}

export function isWoodenDoor(name: string): boolean {
  return name.endsWith('_door') && name !== 'iron_door';
}

export function isFenceGate(name: string): boolean {
  return name.endsWith('_fence_gate');
}

export function isWoodenTrapdoor(name: string): boolean {
  return name.endsWith('_trapdoor') && name !== 'iron_trapdoor';
}

export function isPassageOrClimbableBlock(name: string | null | undefined): boolean {
  if (typeof name !== 'string') return false;
  return name === 'ladder'
    || name === 'scaffolding'
    || name === 'vine'
    || name === 'iron_door'
    || name === 'iron_trapdoor'
    || isWoodenDoor(name)
    || isFenceGate(name)
    || isWoodenTrapdoor(name);
}

const NON_SUFFOCATING_HEAD_EXACT = new Set([
  'air', 'cave_air', 'void_air',
  'water', 'flowing_water', 'bubble_column',
  'lava', 'flowing_lava', 'powder_snow', 'snow',
  'ladder', 'scaffolding', 'vine', 'glow_lichen', 'cobweb', 'bamboo', 'sugar_cane',
  'glass', 'tinted_glass', 'ice', 'frosted_ice', 'slime_block', 'honey_block',
  'beacon', 'spawner', 'trial_spawner', 'vault',
  'piston', 'sticky_piston', 'piston_head', 'moving_piston', 'tnt',
  'iron_bars', 'chain', 'lantern', 'soul_lantern',
  'chest', 'trapped_chest', 'ender_chest', 'bell', 'brewing_stand',
  'enchanting_table', 'end_portal_frame', 'anvil', 'chipped_anvil', 'damaged_anvil',
  'grindstone', 'stonecutter', 'lectern', 'composter',
  'cauldron', 'water_cauldron', 'lava_cauldron', 'powder_snow_cauldron',
  'campfire', 'soul_campfire', 'farmland', 'dirt_path', 'soul_sand', 'mud',
  'bedrock', 'barrier', 'structure_block', 'structure_void', 'jigsaw', 'light',
  'command_block', 'chain_command_block', 'repeating_command_block',
  'end_gateway', 'end_portal', 'nether_portal',
]);

const NON_SUFFOCATING_HEAD_SUFFIXES = [
  '_door', '_trapdoor', '_fence_gate', '_fence', '_wall', '_slab', '_stairs',
  '_leaves', '_glass', '_glass_pane', '_pane', '_bed', '_sign', '_hanging_sign',
  '_banner', '_carpet', '_button', '_pressure_plate', '_rail', '_torch',
  '_candle', '_sapling', '_vines', '_vines_plant', '_coral', '_coral_fan',
  '_skull', '_head', '_shulker_box', '_amethyst_bud', '_cluster', '_bars', '_grate',
] as const;

/** Blocks that never suffocate a player in Vanilla Minecraft (passages, climbables, transparent or partial blocks). */
export function isNonSuffocatingHeadBlockName(name: string | null | undefined): boolean {
  if (typeof name !== 'string' || !name) return true;
  if (NON_SUFFOCATING_HEAD_EXACT.has(name)) return true;
  return NON_SUFFOCATING_HEAD_SUFFIXES.some(suffix => name.endsWith(suffix));
}

/** True only when prismarine-block collision shapes represent a full 1x1x1 solid cube. */
export function isFullCubeBlockShape(shapes: unknown): boolean {
  if (!Array.isArray(shapes) || shapes.length !== 1) return false;
  const s = shapes[0];
  return Array.isArray(s) && s.length === 6
    && s[0] === 0 && s[1] === 0 && s[2] === 0
    && s[3] === 1 && s[4] === 1 && s[5] === 1;
}

export function isSoftNaturalCover(name: string): boolean {
  return name === 'snow' || name.endsWith('_leaves') || SOFT_COVER_EXACT.has(name);
}

export function isSoftSoilTerrain(name: string): boolean {
  return SOFT_SOIL_TERRAIN.has(name);
}

export function isHardRockTerrain(name: string): boolean {
  return HARD_ROCK_TERRAIN.has(name);
}

export function isNaturalTerrainBlock(name: string): boolean {
  return SOFT_SOIL_TERRAIN.has(name) || HARD_ROCK_TERRAIN.has(name);
}

export function isGravityBlockName(name: string | null | undefined): boolean {
  return typeof name === 'string' && (GRAVITY_BLOCKS.has(name) || name.endsWith('_concrete_powder'));
}

export function isUnbreakableBlockName(name: string | null | undefined): boolean {
  return typeof name === 'string' && UNBREAKABLE_BLOCKS.has(name);
}

/** Gravity blocks that hurt or crush when they land on the bot; never dig straight beneath one. */
const DAMAGING_FALLERS = new Set([
  'anvil', 'chipped_anvil', 'damaged_anvil', 'pointed_dripstone',
]);

export function isDamagingFallerName(name: string | null | undefined): boolean {
  return typeof name === 'string' && DAMAGING_FALLERS.has(name);
}

export function isLavaBlockName(name: string | null | undefined): boolean {
  return typeof name === 'string' && LAVA_BLOCKS.has(name);
}

export function isDangerBlockName(name: string | null | undefined): boolean {
  return typeof name === 'string' && DANGER_BLOCKS.has(name);
}

export function snowLayerCount(block: unknown): number {
  if (!block || typeof block !== 'object') return 0;
  if ((block as { name?: unknown }).name !== 'snow') return 0;
  const raw = readBlockProps(block).layers;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number.parseInt(raw, 10) : NaN;
  return Number.isInteger(n) && n > 0 ? n : 0;
}

export function isEncapsulatingSoftCover(block: unknown): boolean {
  if (!block || typeof block !== 'object') return false;
  const name = (block as { name?: unknown }).name;
  if (typeof name !== 'string') return false;
  if (name === 'cobweb' || name === 'sweet_berry_bush' || name.endsWith('_leaves')) return true;
  return name === 'snow' && snowLayerCount(block) >= 5;
}

const PROFILE_CONFIGS: Record<NavigationProfile, NavigationProfileConfig> = {
  terrain: {
    profile: 'terrain',
    allowNaturalTerrainDig: true,
    allowScaffolding: true,
    allowPillarUp: true,
    allowDigAscent: true,
    allowParkourOverSafeGaps: true,
    allowDigUnderFallingBlock: true,
    fallingBlockColumnCost: 1,
    maxDropDown: 3,
    digCost: 2,
    placeCost: 4,
    lavaBufferCost: 25,
    thinkTimeoutMs: 3000,
    searchRadius: 64,
  },
  careful: {
    profile: 'careful',
    allowNaturalTerrainDig: false,
    allowScaffolding: false,
    allowPillarUp: false,
    allowDigAscent: false,
    allowParkourOverSafeGaps: true,
    allowDigUnderFallingBlock: false,
    fallingBlockColumnCost: 1,
    maxDropDown: 3,
    digCost: 2,
    placeCost: 4,
    lavaBufferCost: 25,
    thinkTimeoutMs: 2500,
    searchRadius: 64,
  },
  pickup: {
    profile: 'pickup',
    allowNaturalTerrainDig: true,
    allowScaffolding: true,
    allowPillarUp: true,
    allowDigAscent: true,
    allowParkourOverSafeGaps: true,
    allowDigUnderFallingBlock: true,
    fallingBlockColumnCost: 1,
    maxDropDown: 3,
    digCost: 2,
    placeCost: 4,
    lavaBufferCost: 30,
    thinkTimeoutMs: 3000,
    searchRadius: 64,
  },
};

export function getProfileConfig(profile: NavigationProfile): NavigationProfileConfig {
  return { ...PROFILE_CONFIGS[profile] };
}
