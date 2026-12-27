import type { TagRegistry } from '../modding/tag-registry.js';
import { isValidResourceOrTagSpec } from '../modding/resource-id.js';
/**
 * Deterministic Minecraft 1.21.1 survival knowledge and affordance engine.
 * No LLM calls, no world writes: callers use these mappings to normalise
 * searches and to rank already-observed survival options.
 */

export type ResourceKind = 'item' | 'block' | 'category';

export type ResourceKnowledgeEntry = {
  kind: ResourceKind;
  sourceBlocks: readonly string[];
  sourceEntities: readonly string[];
  edibleItems: readonly string[];
  craftableFrom: readonly string[];
  notes: string;
};

const entry = (
  kind: ResourceKind,
  sourceBlocks: readonly string[],
  sourceEntities: readonly string[],
  edibleItems: readonly string[],
  craftableFrom: readonly string[],
  notes: string,
): ResourceKnowledgeEntry => ({ kind, sourceBlocks, sourceEntities, edibleItems, craftableFrom, notes });

export const RESOURCE_KNOWLEDGE: Readonly<Record<string, ResourceKnowledgeEntry>> = {
  food: entry(
    'category',
    ['sweet_berry_bush', 'wheat', 'carrots', 'potatoes', 'beetroots', 'melon', 'pumpkin', 'hay_block'],
    ['cow', 'pig', 'sheep', 'chicken', 'rabbit', 'cod', 'salmon'],
    [
      'apple', 'bread', 'sweet_berries', 'glow_berries', 'melon_slice', 'carrot', 'potato',
      'baked_potato', 'beetroot', 'beetroot_soup', 'beef', 'cooked_beef', 'porkchop',
      'cooked_porkchop', 'mutton', 'cooked_mutton', 'chicken', 'cooked_chicken', 'rabbit',
      'cooked_rabbit', 'cod', 'cooked_cod', 'salmon', 'cooked_salmon', 'pumpkin_pie', 'cookie',
      'golden_apple', 'mushroom_stew', 'rabbit_stew', 'dried_kelp',
    ],
    ['bread', 'pumpkin_pie', 'beetroot_soup', 'rabbit_stew', 'mushroom_stew'],
    '食物来源包括浆果丛、农作物、干草块、南瓜/西瓜和可狩猎动物；搜索时用方块名而不是食物物品名。',
  ),
  wood: entry(
    'category',
    [
      'oak_log', 'spruce_log', 'birch_log', 'jungle_log', 'acacia_log', 'dark_oak_log',
      'mangrove_log', 'cherry_log', 'crimson_stem', 'warped_stem',
    ],
    [],
    [],
    ['#logs'],
    '原木来自对应树种原木方块（或菌柄）；也可用 #logs 标签搜索。',
  ),
  stone: entry(
    'block',
    ['stone', 'cobblestone', 'deepslate', 'cobbled_deepslate'],
    [],
    [],
    [],
    '石头可直接搜索 stone / deepslate；深层矿常见于 deepslate 层。',
  ),
  coal: entry(
    'item',
    ['coal_ore', 'deepslate_coal_ore', 'coal_block'],
    [],
    [],
    [],
    '煤炭由煤矿石掉落（需木镐以上），也可由木炭替代燃料。',
  ),
  iron: entry(
    'item',
    ['iron_ore', 'deepslate_iron_ore', 'raw_iron_block', 'iron_block'],
    [],
    [],
    [],
    '铁矿石需石镐以上，烧炼后得到铁锭。',
  ),
  fuel: entry(
    'category',
    ['coal_ore', 'deepslate_coal_ore', 'coal_block', '#logs', '#planks'],
    [],
    [],
    ['coal', 'charcoal', 'stick'],
    '常见燃料为煤/木炭/木板/原木/干草块；熔炉燃料与照明材料分开管理。',
  ),
  wool: entry(
    'category',
    [],
    ['sheep'],
    [],
    ['#wool'],
    '羊毛来自羊；获取方块羊毛可搜索 #wool 或剪/杀羊，合成床通常需 3 块对应颜色羊毛。',
  ),
  bed: entry(
    'category',
    [],
    [],
    [],
    ['#wool', '#planks'],
    '床是合成物，不是自然生成方块；需要 3 羊毛 + 3 木板在工作台合成。',
  ),
  torch: entry(
    'item',
    [],
    [],
    [],
    ['coal', 'charcoal', 'stick'],
    '火把由煤炭/木炭和木棍合成，不是可搜索方块。',
  ),
  wheat: entry(
    'block',
    ['wheat', 'hay_block'],
    [],
    [],
    ['bread'],
    '小麦作物方块为 wheat；干草块可拆成 9 小麦并合成面包。',
  ),
  bread: entry(
    'item',
    [],
    [],
    ['bread'],
    ['wheat'],
    '面包是合成食物，先找小麦/干草块或箱子，不能把 bread 当方块搜索。',
  ),
  apple: entry(
    'item',
    ['oak_leaves', 'dark_oak_leaves'],
    [],
    ['apple'],
    [],
    '苹果由橡树/深色橡树树叶掉落，不是方块名；搜索来源方块用 oak_leaves/dark_oak_leaves。',
  ),
  sweet_berries: entry(
    'item',
    ['sweet_berry_bush'],
    [],
    ['sweet_berries'],
    [],
    '甜浆果来自甜浆果丛 sweet_berry_bush；物品名 sweet_berries 不能直接用于方块搜索。',
  ),
  glow_berries: entry(
    'item',
    ['cave_vines', 'cave_vines_plant'],
    [],
    ['glow_berries'],
    [],
    '发光浆果来自洞穴藤蔓 cave_vines / cave_vines_plant；物品名 glow_berries 不是方块名。',
  ),
  melon_slice: entry(
    'item',
    ['melon'],
    [],
    ['melon_slice'],
    [],
    '西瓜片来自西瓜方块 melon；物品名 melon_slice 不是方块名。',
  ),
  carrot: entry(
    'item',
    ['carrots'],
    [],
    ['carrot'],
    [],
    '胡萝卜作物方块是 carrots（复数）；物品名是 carrot。',
  ),
  potato: entry(
    'item',
    ['potatoes'],
    [],
    ['potato', 'baked_potato'],
    [],
    '马铃薯作物方块是 potatoes（复数）；物品名是 potato。',
  ),
  beetroot: entry(
    'item',
    ['beetroots'],
    [],
    ['beetroot', 'beetroot_soup'],
    [],
    '甜菜根作物方块是 beetroots（复数）；物品名是 beetroot。',
  ),
  pumpkin: entry(
    'block',
    ['pumpkin'],
    [],
    [],
    ['pumpkin_pie'],
    '南瓜方块可直接搜索 pumpkin；南瓜本身不直接食用，可合成南瓜派。',
  ),
  beef: entry(
    'item',
    [],
    ['cow', 'mooshroom'],
    ['beef', 'cooked_beef'],
    [],
    '生牛肉由牛/蘑菇牛掉落；狩猎请用 combat_engage(mode: "hunt")。',
  ),
  porkchop: entry(
    'item',
    [],
    ['pig'],
    ['porkchop', 'cooked_porkchop'],
    [],
    '生猪排由猪掉落；狩猎请用 combat_engage(mode: "hunt")。',
  ),
  mutton: entry(
    'item',
    [],
    ['sheep'],
    ['mutton', 'cooked_mutton'],
    [],
    '生羊肉由羊掉落；狩猎请用 combat_engage(mode: "hunt")。',
  ),
  chicken: entry(
    'item',
    [],
    ['chicken'],
    ['chicken', 'cooked_chicken'],
    [],
    '生鸡肉由鸡掉落；狩猎请用 combat_engage(mode: "hunt")。',
  ),
  rabbit: entry(
    'item',
    [],
    ['rabbit'],
    ['rabbit', 'cooked_rabbit'],
    [],
    '生兔肉由兔子掉落；狩猎请用 combat_engage(mode: "hunt")。',
  ),
  cod: entry(
    'item',
    [],
    ['cod'],
    ['cod', 'cooked_cod'],
    [],
    '生鳕鱼来自水中鳕鱼；狩猎/钓鱼请用 combat_engage(mode: "hunt") 或钓鱼。',
  ),
  salmon: entry(
    'item',
    [],
    ['salmon'],
    ['salmon', 'cooked_salmon'],
    [],
    '生鲑鱼来自水中鲑鱼；狩猎/钓鱼请用 combat_engage(mode: "hunt") 或钓鱼。',
  ),
};

const ITEM_ALIASES: Readonly<Record<string, string>> = {
  sweet_berry: 'sweet_berries',
  glow_berry: 'glow_berries',
  melon: 'melon',
  melon_block: 'melon',
  carrots: 'carrot',
  potatoes: 'potato',
  beetroots: 'beetroot',
  raw_beef: 'beef',
  raw_porkchop: 'porkchop',
  raw_mutton: 'mutton',
  raw_chicken: 'chicken',
  raw_rabbit: 'rabbit',
  raw_cod: 'cod',
  raw_salmon: 'salmon',
};

export const EDIBLE_ITEMS: ReadonlySet<string> = new Set(
  Object.values(RESOURCE_KNOWLEDGE).flatMap(item => item.edibleItems),
);

export const FOOD_SOURCE_ENTITIES: readonly string[] = Object.freeze([
  'cow', 'mooshroom', 'pig', 'sheep', 'chicken', 'rabbit', 'cod', 'salmon',
]);

export const KNOWN_ENTITY_NAMES: ReadonlySet<string> = new Set([
  'cow', 'pig', 'sheep', 'chicken', 'rabbit', 'mooshroom', 'goat', 'horse',
  'donkey', 'mule', 'llama', 'trader_llama', 'camel', 'wolf', 'fox', 'cat',
  'ocelot', 'parrot', 'bee', 'turtle', 'panda', 'polar_bear', 'frog', 'tadpole',
  'axolotl', 'sniffer', 'armadillo', 'bat', 'allay', 'strider', 'dolphin',
  'squid', 'glow_squid', 'cod', 'salmon', 'pufferfish', 'tropical_fish',
  'villager', 'wandering_trader', 'iron_golem', 'snow_golem',
  'zombie', 'husk', 'drowned', 'zombie_villager', 'skeleton', 'stray', 'bogged',
  'wither_skeleton', 'creeper', 'spider', 'cave_spider', 'enderman', 'witch',
  'slime', 'magma_cube', 'phantom', 'pillager', 'vindicator', 'evoker',
  'ravager', 'vex', 'blaze', 'ghast', 'hoglin', 'zoglin', 'piglin',
  'piglin_brute', 'zombified_piglin', 'silverfish', 'endermite', 'guardian',
  'elder_guardian', 'shulker', 'warden', 'breeze', 'wither', 'ender_dragon',
  'player',
]);

const KNOWN_TAGS: ReadonlySet<string> = new Set([
  '#logs', '#planks', '#leaves', '#wool', '#ores', '#stone_ore_replaceables',
  '#deepslate_ore_replaceables', '#coal_ores', '#iron_ores', '#copper_ores',
  '#diamond_ores', '#gold_ores', '#redstone_ores', '#lapis_ores', '#emerald_ores',
  '#flowers', '#saplings', '#dirt', '#sand', '#base_stone_overworld',
]);

const KNOWN_BLOCK_NAMES: ReadonlySet<string> = new Set([
  'stone', 'cobblestone', 'mossy_cobblestone', 'deepslate', 'cobbled_deepslate',
  'granite', 'diorite', 'andesite', 'tuff', 'calcite', 'dripstone_block', 'pointed_dripstone',
  'bedrock', 'dirt', 'coarse_dirt', 'rooted_dirt', 'grass_block', 'podzol', 'mycelium',
  'farmland', 'dirt_path', 'mud', 'packed_mud', 'clay', 'gravel', 'sand', 'red_sand',
  'sandstone', 'red_sandstone', 'terracotta', 'obsidian', 'crying_obsidian',
  'netherrack', 'soul_sand', 'soul_soil', 'basalt', 'blackstone', 'end_stone', 'purpur_block',
  'water', 'lava', 'ice', 'packed_ice', 'blue_ice', 'snow', 'snow_block',
  'cactus', 'sugar_cane', 'bamboo', 'kelp', 'seagrass', 'vine', 'lily_pad', 'moss_block',
  'pumpkin', 'melon', 'hay_block', 'wheat', 'carrots', 'potatoes', 'beetroots',
  'sweet_berry_bush', 'cave_vines', 'cave_vines_plant', 'glow_lichen',
  'crafting_table', 'furnace', 'blast_furnace', 'smoker', 'chest', 'trapped_chest',
  'barrel', 'ender_chest', 'shulker_box', 'bookshelf', 'anvil', 'enchanting_table',
  'brewing_stand', 'torch', 'wall_torch', 'soul_torch', 'lantern', 'campfire',
  'glowstone', 'sea_lantern', 'shroomlight', 'spawner', 'trial_spawner', 'vault',
  'amethyst_block', 'budding_amethyst', 'copper_ore', 'deepslate_copper_ore',
  'diamond_ore', 'deepslate_diamond_ore', 'emerald_ore', 'deepslate_emerald_ore',
  'gold_ore', 'deepslate_gold_ore', 'lapis_ore', 'deepslate_lapis_ore',
  'redstone_ore', 'deepslate_redstone_ore', 'nether_gold_ore', 'nether_quartz_ore',
  'ancient_debris', 'coal_block', 'iron_block', 'gold_block', 'diamond_block',
  'redstone_block', 'lapis_block', 'emerald_block', 'copper_block', 'raw_iron_block',
  'quartz_block', 'smooth_quartz', 'chiseled_quartz_block', 'quartz_pillar', 'quartz_bricks',
  'smooth_stone', 'smooth_sandstone', 'chiseled_sandstone', 'cut_sandstone',
  'cobweb', 'ladder', 'scaffolding', 'rail', 'glass', 'glass_pane', 'tinted_glass',
]);

const BLOCKLIKE_SUFFIXES: readonly string[] = [
  '_ore', '_log', '_planks', '_leaves', '_wood', '_stem', '_hyphae', '_bricks',
  '_brick', '_stone', '_cobblestone', '_deepslate', '_dirt', '_grass', '_sand', '_gravel',
  '_clay', '_terracotta', '_glass', '_glass_pane', '_wool', '_carpet', '_bush', '_vines',
  '_vine', '_crop', '_flower', '_tulip', '_orchid', '_poppy', '_daisy', '_lily', '_pot',
  '_sign', '_fence', '_fence_gate', '_door', '_trapdoor', '_stairs', '_slab', '_wall',
  '_button', '_pressure_plate', '_rail', '_lantern', '_torch', '_table', '_furnace',
  '_chest', '_barrel', '_hopper', '_anvil', '_spawner', '_ice', '_snow', '_moss', '_mud',
  '_basalt', '_blackstone', '_tuff', '_calcite', '_dripstone', '_amethyst', '_copper',
  '_quartz', '_purpur', '_prismarine', '_netherrack', '_soul_sand', '_soul_soil',
  '_glowstone', '_shroomlight', '_magma', '_obsidian', '_bedrock', '_end_stone', '_cobweb',
  '_kelp', '_seagrass', '_sapling', '_cactus', '_sugar_cane',
];

function cleanName(raw: string): string {
  let name = raw.trim().toLowerCase();
  if (name.startsWith('#minecraft:')) name = `#${name.slice('#minecraft:'.length)}`;
  else if (name.startsWith('minecraft:')) name = name.slice('minecraft:'.length);
  return name;
}

function isBlockLike(name: string): boolean {
  if (KNOWN_BLOCK_NAMES.has(name)) return true;
  if (KNOWN_TAGS.has(name)) return true;
  return BLOCKLIKE_SUFFIXES.some(suffix => name.endsWith(suffix));
}

export type MappedBlockTarget = {
  requested: string;
  blocks: string[];
  entities: string[];
  note: string;
};

export type BlockSearchTargetResolution = {
  requested: string[];
  /** Legal block names/tags ready for find_blocks / block scanners. */
  validBlocks: string[];
  /** Source-block mappings inferred from item/category names. */
  mappedFromItems: MappedBlockTarget[];
  /** Entity names accidentally passed to a block search, including derived mob drops. */
  entityTargets: string[];
  /** Names that are neither legal blocks nor known item/mob targets. */
  unknownTargets: string[];
  /** Known items that cannot be found as a world block (e.g. bed, torch). */
  unresolvedTargets: string[];
  mappingNotes: string[];
  /** Actionable guidance when entityTargets/unknownTargets/unresolvedTargets exist. */
  guidance?: string;
};

export function entityTargetGuidance(entityTargets: readonly string[]): string {
  const names = JSON.stringify([...entityTargets]);
  return `explore_for_resource 只能搜索方块，不支持生物/实体名：${entityTargets.join(', ')}。寻找或狩猎生物请改用 combat_engage(mode: "hunt") 或 observe_targets(entityNames: ${names})`;
}

/**
 * Normalise a mixed list of block names, tags, item/category names and mob
 * names into deterministic legal block search targets.
 */
export function resolveBlockSearchTargets(requestedNames: string[]): BlockSearchTargetResolution {
  const requested = requestedNames.map(name => String(name).trim());
  const validBlocks: string[] = [];
  const mappedFromItems: MappedBlockTarget[] = [];
  const entityTargets: string[] = [];
  const unknownTargets: string[] = [];
  const unresolvedTargets: string[] = [];
  const mappingNotes: string[] = [];
  const seenValid = new Set<string>();
  const addBlock = (name: string) => {
    if (!seenValid.has(name)) {
      seenValid.add(name);
      validBlocks.push(name);
    }
  };
  const addEntity = (name: string) => {
    if (!entityTargets.includes(name)) entityTargets.push(name);
  };

  for (const raw of requested) {
    const normalized = cleanName(raw);
    if (!normalized) continue;

    // Tags and direct block names are already valid; do not rewrite them.
    if (normalized.startsWith('#') && KNOWN_TAGS.has(normalized)) {
      addBlock(normalized);
      continue;
    }
    if (KNOWN_BLOCK_NAMES.has(normalized) || (!KNOWN_ENTITY_NAMES.has(normalized) && isBlockLike(normalized))) {
      addBlock(normalized);
      continue;
    }

    if (KNOWN_ENTITY_NAMES.has(normalized)) {
      addEntity(normalized);
      mappingNotes.push(`${raw} 是生物/实体名而不是方块；请用 combat_engage(mode: "hunt") 或 observe_targets(entityNames: ${JSON.stringify([normalized])})`);
      continue;
    }

    const knowledgeKey = ITEM_ALIASES[normalized] && RESOURCE_KNOWLEDGE[ITEM_ALIASES[normalized]]
      ? ITEM_ALIASES[normalized]
      : RESOURCE_KNOWLEDGE[normalized] ? normalized : undefined;

    if (knowledgeKey) {
      const knowledge = RESOURCE_KNOWLEDGE[knowledgeKey]!;
      const blocks = knowledge.sourceBlocks
        .map(cleanName)
        .filter((block, index, all) => block && all.indexOf(block) === index);
      const entities = [...knowledge.sourceEntities];
      if (blocks.length > 0) {
        blocks.forEach(addBlock);
        const note = `${raw} 不是可直接搜索的方块名，已映射到来源方块：${blocks.join(', ')}。${knowledge.notes}`;
        mappedFromItems.push({ requested: raw, blocks, entities, note });
        mappingNotes.push(note);
        continue;
      }
      if (entities.length > 0) {
        entities.forEach(addEntity);
        const note = `${raw} 来自生物 ${entities.join(', ')}。${knowledge.notes}`;
        mappedFromItems.push({ requested: raw, blocks: [], entities, note });
        mappingNotes.push(note);
        continue;
      }
      unresolvedTargets.push(raw);
      const note = `${raw} 不是自然生成方块（${knowledge.notes}）`;
      mappedFromItems.push({ requested: raw, blocks: [], entities: [], note });
      mappingNotes.push(note);
      continue;
    }

    unknownTargets.push(raw);
  }

  let guidance: string | undefined;
  if (entityTargets.length > 0) {
    guidance = entityTargetGuidance(entityTargets);
    if (unknownTargets.length > 0) {
      guidance += `；未知目标：${unknownTargets.join(', ')}`;
    }
  } else if (unknownTargets.length > 0) {
    guidance = `explore_for_resource 收到未知目标：${unknownTargets.join(', ')}；请传合法 1.21.1 方块名或标签（如 #logs/#ores），物品名请改传其来源方块（如 sweet_berries→sweet_berry_bush, glow_berries→cave_vines, apple→oak_leaves）`;
  } else if (unresolvedTargets.length > 0) {
    guidance = `explore_for_resource 无法直接搜索：${unresolvedTargets.join(', ')}；${mappingNotes.join('；')}`;
  }
  if (unresolvedTargets.length > 0 && guidance && !guidance.includes(unresolvedTargets[0]!)) {
    guidance += `；${mappingNotes.join('；')}`;
  }

  return {
    requested,
    validBlocks,
    mappedFromItems,
    entityTargets,
    unknownTargets,
    unresolvedTargets,
    mappingNotes,
    ...(guidance ? { guidance } : {}),
  };
}

// ---------------------------------------------------------------------------
// Deterministic survival affordance analysis
// ---------------------------------------------------------------------------

export type AffordancePoint = { x: number; y: number; z: number };

export type AffordanceOption = {
  action: string;
  item?: string;
  block?: string;
  blocks?: string[];
  entity?: string;
  position?: AffordancePoint;
  count?: number;
  reason?: string;
  note?: string;
};

export type AffordanceBrief = {
  needs: string[];
  food?: number;
  health?: number;
  immediateOptions: AffordanceOption[];
  avoidTargets?: string[];
  note?: string;
};

export const AFFORDANCE_BRIEF_MAX_BYTES = 700;

const NEARBY_FOOD_BLOCKS: ReadonlySet<string> = new Set([
  'sweet_berry_bush', 'cave_vines', 'cave_vines_plant', 'wheat', 'carrots',
  'potatoes', 'beetroots', 'melon', 'pumpkin', 'hay_block',
]);

const FOOD_PRIORITY: readonly string[] = [
  'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'cooked_rabbit',
  'cooked_cod', 'cooked_salmon', 'bread', 'baked_potato', 'pumpkin_pie', 'rabbit_stew',
  'beetroot_soup', 'mushroom_stew', 'golden_apple', 'apple', 'carrot', 'beetroot',
  'sweet_berries', 'glow_berries', 'melon_slice', 'beef', 'porkchop', 'mutton', 'chicken',
  'rabbit', 'cod', 'salmon', 'potato', 'cookie', 'dried_kelp',
];

function foodRank(name: string, tags?: TagRegistry): number {
  if (name.includes(':') && isValidResourceOrTagSpec(name) && !name.startsWith('#')) {
    const food = tags?.getFoodProperty(name);
    if (food) return 8 - food.nutrition - Math.min(food.saturation, 20) / 100;
  }
  const index = FOOD_PRIORITY.indexOf(name);
  return index >= 0 ? index : 999;
}

function isEdibleName(name: string, tags?: TagRegistry): boolean {
  return EDIBLE_ITEMS.has(name) || !!(tags && isValidResourceOrTagSpec(name) && !name.startsWith('#') && tags.isEdible(name));
}

function cleanNameLoose(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return cleanName(raw);
}

function finitePoint(value: unknown): AffordancePoint | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const p = value as Record<string, unknown>;
  const x = Number(p.x);
  const y = Number(p.y);
  const z = Number(p.z);
  if (![x, y, z].every(Number.isFinite)) return undefined;
  return { x: Math.trunc(x), y: Math.trunc(y), z: Math.trunc(z) };
}

function pointDistance(a: AffordancePoint, b: AffordancePoint | undefined): number {
  if (!b) return Number.MAX_SAFE_INTEGER;
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function normalizeInventory(raw: unknown, tags?: TagRegistry): Array<{ name: string; count: number; food: boolean }> {
  const result: Array<{ name: string; count: number; food: boolean }> = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const name = cleanNameLoose(record.name ?? record.item ?? record.itemName);
      if (!name) continue;
      const count = Number(record.count ?? 1);
      if (!Number.isFinite(count) || count <= 0) continue;
      result.push({ name, count: Math.trunc(count), food: record.food === true || isEdibleName(name, tags) });
    }
  } else if (raw && typeof raw === 'object') {
    for (const [name, countRaw] of Object.entries(raw as Record<string, unknown>)) {
      const clean = cleanName(name);
      const count = Number(countRaw);
      if (clean && Number.isFinite(count) && count > 0) {
        result.push({ name: clean, count: Math.trunc(count), food: isEdibleName(clean, tags) });
      }
    }
  }
  return result;
}

function containerFoodCandidates(containerMemory: unknown, origin: AffordancePoint | undefined, tags?: TagRegistry): Array<{
  item: string;
  count: number;
  position?: AffordancePoint;
  rank: number;
}> {
  let rawContainers: unknown;
  if (Array.isArray(containerMemory)) rawContainers = containerMemory;
  else if (containerMemory && typeof containerMemory === 'object') {
    const record = containerMemory as Record<string, any>;
    rawContainers = record.containers ?? record.data?.containers ?? record.memory?.containers;
  }
  if (!Array.isArray(rawContainers)) return [];
  const candidates: Array<{ item: string; count: number; position?: AffordancePoint; rank: number }> = [];
  for (const container of rawContainers) {
    if (!container || typeof container !== 'object') continue;
    const record = container as Record<string, any>;
    if (record.status === 'invalidated') continue;
    const position = finitePoint(record.position)
      ?? (Array.isArray(record.positions) ? finitePoint(record.positions[0]) : undefined);
    const items = Array.isArray(record.slots) && record.slots.length > 0
      ? record.slots
      : Array.isArray(record.items) ? record.items : [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const name = cleanNameLoose(item.name ?? item.item);
      const count = Math.trunc(Number(item.count ?? 1));
      if (!name || !Number.isFinite(count) || count <= 0) continue;
      const isFood = isEdibleName(name, tags);
      const isIngredient = name === 'wheat' || name === 'hay_block';
      if (!isFood && !isIngredient) continue;
      candidates.push({
        item: name,
        count,
        ...(position ? { position } : {}),
        rank: isFood ? foodRank(name, tags) : 500 + (name === 'hay_block' ? 1 : 0),
      });
    }
  }
  return candidates.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const da = pointDistance(origin ?? { x: 0, y: 0, z: 0 }, a.position);
    const db = pointDistance(origin ?? { x: 0, y: 0, z: 0 }, b.position);
    return da - db;
  });
}

function entityNamesOf(entity: Record<string, any>): string[] {
  const names: string[] = [];
  for (const key of ['entityName', 'mobType', 'name', 'type', 'displayName']) {
    const value = entity[key];
    if (typeof value === 'string') {
      const name = cleanName(value);
      if (name && name !== 'mob' && name !== 'living' && name !== 'object' && name !== 'player') names.push(name);
    }
  }
  return [...new Set(names)];
}

function nearbyHuntTarget(
  entities: unknown,
  origin: AffordancePoint | undefined,
): { entity: string; count: number; position?: AffordancePoint } | undefined {
  if (!Array.isArray(entities)) return undefined;
  const huntable = new Set(FOOD_SOURCE_ENTITIES);
  const groups = new Map<string, { count: number; nearest?: AffordancePoint; nearestDistance: number }>();
  for (const raw of entities) {
    if (!raw || typeof raw !== 'object') continue;
    const entity = raw as Record<string, any>;
    if (entity.droppedItem || entity.username || entity.entityKind === 'player' || entity.type === 'player') continue;
    if (entity.entityKind === 'item' || entity.type === 'item' || entity.type === 'object') continue;
    const names = entityNamesOf(entity);
    const matched = names.find(name => huntable.has(name));
    if (!matched) continue;
    const position = finitePoint(entity.position);
    const dist = pointDistance(origin ?? { x: 0, y: 0, z: 0 }, position);
    const group = groups.get(matched) ?? { count: 0, nearestDistance: Number.MAX_SAFE_INTEGER };
    group.count++;
    if (position && dist < group.nearestDistance) {
      group.nearest = position;
      group.nearestDistance = dist;
    }
    groups.set(matched, group);
  }
  const ranked = [...groups.entries()].sort((a, b) => {
    if (a[1].nearestDistance !== b[1].nearestDistance) return a[1].nearestDistance - b[1].nearestDistance;
    return a[0].localeCompare(b[0]);
  });
  const first = ranked[0];
  if (!first) return undefined;
  return { entity: first[0], count: first[1].count, ...(first[1].nearest ? { position: first[1].nearest } : {}) };
}

function nearbyFoodBlock(
  snapshot: Record<string, any>,
  origin: AffordancePoint | undefined,
): { block: string; position?: AffordancePoint } | undefined {
  const found: Array<{ block: string; position?: AffordancePoint; distance: number }> = [];
  const add = (rawName: unknown, rawPosition?: unknown) => {
    const name = cleanNameLoose(rawName);
    if (!NEARBY_FOOD_BLOCKS.has(name)) return;
    const position = finitePoint(rawPosition);
    const distance = position && origin ? pointDistance(origin, position) : Number.MAX_SAFE_INTEGER;
    if (found.some(entry => entry.block === name && entry.position?.x === position?.x
      && entry.position?.y === position?.y && entry.position?.z === position?.z)) return;
    found.push({ block: name, ...(position ? { position } : {}), distance });
  };
  for (const key of ['nearbyBlocks', 'blocks', 'blockObservations']) {
    const list = snapshot[key];
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (typeof raw === 'string') add(raw);
      else if (raw && typeof raw === 'object') {
        const record = raw as Record<string, any>;
        add(record.name ?? record.block ?? record.blockName, record.position);
      }
    }
  }
  const surroundings = snapshot.surroundings && typeof snapshot.surroundings === 'object'
    ? snapshot.surroundings as Record<string, any>
    : undefined;
  if (surroundings) {
    for (const structure of Array.isArray(surroundings.structures) ? surroundings.structures : []) {
      if (!structure || typeof structure !== 'object') continue;
      const position = structure.nearestPoint ?? structure.center;
      for (const material of Array.isArray(structure.materials) ? structure.materials : []) {
        add(material?.name ?? material, position);
      }
      for (const facility of Array.isArray(structure.facilities) ? structure.facilities : []) {
        add(facility?.name, facility?.position ?? position);
      }
    }
    for (const facility of Array.isArray(surroundings.standaloneFacilities) ? surroundings.standaloneFacilities : []) {
      add(facility?.name, facility?.position);
    }
    const terrain = surroundings.terrain && typeof surroundings.terrain === 'object'
      ? surroundings.terrain as Record<string, any>
      : undefined;
    for (const key of ['dominantSurface', 'trees', 'exposedStoneAndOres']) {
      for (const material of Array.isArray(terrain?.[key]) ? terrain[key] : []) {
        add(typeof material === 'string' ? material : material?.name ?? material?.type);
      }
    }
  }
  found.sort((a, b) => {
    if (a.distance !== b.distance) return a.distance - b.distance;
    return a.block.localeCompare(b.block);
  });
  const first = found[0];
  return first ? { block: first.block, ...(first.position ? { position: first.position } : {}) } : undefined;
}

function trimAffordanceBrief(brief: AffordanceBrief): AffordanceBrief {
  const fit = (value: AffordanceBrief) => Buffer.byteLength(JSON.stringify(value), 'utf8') <= AFFORDANCE_BRIEF_MAX_BYTES;
  let current = brief;
  if (fit(current)) return current;
  if (current.avoidTargets && current.avoidTargets.length > 3) {
    current = { ...current, avoidTargets: current.avoidTargets.slice(0, 3) };
    if (fit(current)) return current;
  }
  if (current.immediateOptions.some(option => option.note)) {
    current = {
      ...current,
      immediateOptions: current.immediateOptions.map(({ note: _note, ...option }) => option),
    };
    if (fit(current)) return current;
  }
  if (current.note !== undefined) {
    current = { ...current };
    delete current.note;
    if (fit(current)) return current;
  }
  if (current.avoidTargets !== undefined) {
    current = { ...current };
    delete current.avoidTargets;
    if (fit(current)) return current;
  }
  while (!fit(current) && current.immediateOptions.length > 1) {
    current = { ...current, immediateOptions: current.immediateOptions.slice(0, -1) };
  }
  if (!fit(current) && current.immediateOptions.length === 1) {
    const option = { ...current.immediateOptions[0]! };
    delete option.note;
    delete option.reason;
    // Last resort: keep the highest-priority option even if coordinates are long.
    current = { ...current, immediateOptions: [option] };
  }
  return current;
}

/**
 * Deterministically scan an observed snapshot for survival affordances.
 * Triggered by low food/health or objective keywords; the returned brief is
 * capped at 700 UTF-8 bytes and ranks concrete options without model calls.
 */
export function analyzeSurvivalAffordances(
  snapshot: unknown,
  containerMemory?: unknown,
  objectiveText?: string,
  tagRegistry?: TagRegistry,
): AffordanceBrief {
  const snap: Record<string, any> = snapshot && typeof snapshot === 'object'
    ? snapshot as Record<string, any>
    : {};
  const origin = finitePoint(snap.position);
  const food = typeof snap.food === 'number' && Number.isFinite(snap.food) ? snap.food : undefined;
  const health = typeof snap.health === 'number' && Number.isFinite(snap.health) ? snap.health : undefined;
  const objective = typeof objectiveText === 'string' ? objectiveText : '';
  const lower = objective.toLowerCase();

  const foodKeyword = /(吃|食物|饥饿|饿|补给|觅食|food|eat|hungry)/u.test(lower);
  const woodKeyword = /(砍树|木头|原木|木材|wood|logs?)/u.test(lower);
  const miningKeyword = /(挖矿|矿石|采矿|mine|mining|ore)/u.test(lower);
  const ironKeyword = /(铁|iron)/u.test(lower);
  const coalKeyword = /(煤|coal)/u.test(lower);
  const bedKeyword = /(床|bed)/u.test(lower);
  const torchKeyword = /(火把|torch)/u.test(lower);

  const needs: string[] = [];
  if (food !== undefined && food <= 12) needs.push('food_urgent');
  if (health !== undefined && health <= 12) needs.push('health_low');
  if (foodKeyword && !needs.includes('food_urgent')) needs.push('food_needed');
  if (woodKeyword) needs.push('wood_needed');
  if (miningKeyword) needs.push('mining_needed');
  if (ironKeyword && !needs.includes('iron_needed')) needs.push('iron_needed');
  if (coalKeyword && !needs.includes('coal_needed')) needs.push('coal_needed');
  if (bedKeyword) needs.push('bed_needed');
  if (torchKeyword) needs.push('torch_needed');

  const triggerFood = (food !== undefined && food <= 12)
    || (health !== undefined && health <= 12)
    || foodKeyword;
  const triggerResource = woodKeyword || miningKeyword || ironKeyword || coalKeyword || bedKeyword || torchKeyword;

  if (!triggerFood && !triggerResource) {
    return {
      needs,
      ...(food !== undefined ? { food } : {}),
      ...(health !== undefined ? { health } : {}),
      immediateOptions: [],
    };
  }

  const options: AffordanceOption[] = [];
  let avoidTargets: string[] | undefined;
  let note: string | undefined;

  if (triggerFood) {
    const inventory = normalizeInventory(snap.inventory, tagRegistry);
    const edible = inventory
      .filter(item => item.food)
      .sort((a, b) => foodRank(a.name, tagRegistry) - foodRank(b.name, tagRegistry));
    if (edible.length > 0) {
      const item = edible[0]!;
      options.push({ action: 'eat', item: item.name, count: item.count, reason: 'inventory' });
    }

    const containerFoods = containerFoodCandidates(containerMemory, origin, tagRegistry);
    if (containerFoods.length > 0) {
      const pick = containerFoods[0]!;
      options.push({
        action: 'fetch_items',
        item: pick.item,
        count: pick.count,
        ...(pick.position ? { position: pick.position } : {}),
        reason: 'container',
      });
    }

    const hunt = nearbyHuntTarget(snap.entities, origin);
    if (hunt) {
      options.push({
        action: 'combat_engage(mode: "hunt")',
        entity: hunt.entity,
        count: hunt.count,
        ...(hunt.position ? { position: hunt.position } : {}),
        reason: 'nearby_animal',
      });
    }

    const block = nearbyFoodBlock(snap, origin);
    if (block) {
      options.push({
        action: 'collect_block',
        block: block.block,
        ...(block.position ? { position: block.position } : {}),
        reason: 'nearby_food_block',
      });
    }

    if (options.length === 0) {
      options.push({
        action: 'explore_for_resource',
        blocks: ['sweet_berry_bush', 'hay_block', 'wheat', 'pumpkin', 'melon'],
        reason: 'no_food_found',
        note: '勿搜物品名 apple/glow_berries/melon_slice；去草地、村庄或水边',
      });
      avoidTargets = ['apple', 'glow_berries', 'melon_slice'];
      note = '没有可见食物来源时搜索合法来源方块，不要搜索 apple/glow_berries 物品名';
    }
  } else {
    if (bedKeyword) {
      options.push({ action: 'craft_item', item: 'bed', reason: 'objective' });
    } else if (torchKeyword) {
      options.push({ action: 'craft_item', item: 'torch', reason: 'objective' });
    } else if (woodKeyword) {
      options.push({ action: 'gather_wood', block: '#logs', reason: 'objective' });
    } else if (ironKeyword) {
      options.push({ action: 'explore_for_resource', blocks: ['iron_ore', 'deepslate_iron_ore'], reason: 'objective' });
    } else if (coalKeyword) {
      options.push({ action: 'explore_for_resource', blocks: ['coal_ore', 'deepslate_coal_ore'], reason: 'objective' });
    } else if (miningKeyword) {
      options.push({
        action: 'explore_for_resource',
        blocks: ['stone', 'deepslate', 'coal_ore', 'iron_ore'],
        reason: 'objective',
      });
    }
  }

  const brief: AffordanceBrief = {
    needs,
    ...(food !== undefined ? { food } : {}),
    ...(health !== undefined ? { health } : {}),
    immediateOptions: options,
    ...(avoidTargets ? { avoidTargets } : {}),
    ...(note ? { note } : {}),
  };
  return trimAffordanceBrief(brief);
}
