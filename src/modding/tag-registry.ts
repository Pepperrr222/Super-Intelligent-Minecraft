import { z } from 'zod';
import { canonicalTagId, isTagSpec, resourceIdSchema, resourceSpecSchema, shortResourceId, tagIdSchema } from './resource-id.js';
import { foodValues, miningTags } from './vanilla-data.js';

export const foodPropertySchema = z.strictObject({
  nutrition: z.int().nonnegative(), saturation: z.number().nonnegative(),
});
const base = { displayName: z.string().min(1).optional(), tags: z.array(tagIdSchema).optional() };
const flag = z.boolean().optional();
export const itemMetaSchema = z.strictObject({
  ...base,
  aliases: z.array(z.string().min(1)).optional(),
  food: foodPropertySchema.optional(),
  isTool: flag,
  nonStashable: flag,
  numericId: z.int().nonnegative().optional(),
  stackSize: z.int().positive().optional(),
});
export const blockMetaSchema = z.strictObject({
  ...base,
  hardness: z.number().optional(),
  mineableTag: tagIdSchema.optional(),
  isContainer: flag,
  isStation: flag,
  isHeatSource: flag,
  numericId: z.int().nonnegative().optional(),
  defaultStateId: z.int().nonnegative().optional(),
  minStateId: z.int().nonnegative().optional(),
  maxStateId: z.int().nonnegative().optional(),
  stateIds: z.array(z.int().nonnegative()).optional(),
  solid: flag,
});
export const entityMetaSchema = z.strictObject({
  ...base, hostile: flag, boss: flag, passive: flag, ranged: flag,
});
export type FoodProperty = z.infer<typeof foodPropertySchema>;
export type ItemMeta = z.infer<typeof itemMetaSchema>;
export type BlockMeta = z.infer<typeof blockMetaSchema>;
export type EntityMeta = z.infer<typeof entityMetaSchema>;
const domainTags = z.record(tagIdSchema, z.array(resourceSpecSchema)).optional();
export const registryDataSchema = z.strictObject({
  tags: z.strictObject({ item: domainTags, block: domainTags, entity: domainTags, station: domainTags }),
  items: z.record(resourceIdSchema, itemMetaSchema),
  blocks: z.record(resourceIdSchema, blockMetaSchema),
  entities: z.record(resourceIdSchema, entityMetaSchema),
});
export type RegistryData = z.infer<typeof registryDataSchema>;
export type TagDomain = keyof RegistryData['tags'];

function baseline(): RegistryData {
  const trees = 'oak spruce birch jungle acacia dark_oak mangrove cherry'.split(' ');
  const stems = ['crimson', 'warped'];
  const woods = [...trees.flatMap(t => [t + '_log', t + '_wood']), ...stems.flatMap(t => [t + '_stem', t + '_hyphae'])];
  const common: Record<string, string[]> = {
    '#logs': [...woods, ...woods.map(w => 'stripped_' + w)],
    '#planks': [...trees, ...stems, 'bamboo'].map(t => t + '_planks'),
    '#wool': 'white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black'
      .split(' ').map(c => c + '_wool'),
    '#c:chests': ['chest', 'trapped_chest', 'ender_chest'], '#c:barrels': ['barrel'],
    '#c:storage_blocks/iron': ['iron_block'], '#c:storage_blocks/coal': ['coal_block'],
  };
  for (const ore of 'iron coal copper gold diamond redstone lapis emerald'.split(' ')) {
    common['#c:ores/' + ore] = [ore + '_ore', 'deepslate_' + ore + '_ore'];
  }
  common['#c:ores/gold'].push('nether_gold_ore');
  const raw = ['beef', 'porkchop', 'chicken', 'mutton', 'rabbit'];
  const item: Record<string, string[]> = {
    ...common, '#coals': ['coal', 'charcoal'], '#c:tools/knives': [],
    '#stone_crafting_materials': ['cobblestone', 'blackstone', 'cobbled_deepslate'],
    '#stone_tool_materials': ['#stone_crafting_materials'],
    '#c:foods/raw_meat': raw, '#c:foods/cooked_meat': raw.map(m => 'cooked_' + m),
    '#c:foods/vegetables': ['carrot', 'potato', 'beetroot'],
    '#c:foods/fruits': ['apple', 'melon_slice', 'sweet_berries', 'glow_berries', 'chorus_fruit'],
    '#c:foods': ['#c:foods/raw_meat', '#c:foods/cooked_meat', '#c:foods/vegetables', '#c:foods/fruits',
      ...Object.keys(foodValues)],
  };
  const items: RegistryData['items'] = {};
  for (const [id, [nutrition, saturation]] of Object.entries(foodValues)) items[id] = { food: { nutrition, saturation } };
  for (const metal of ['iron', 'copper', 'gold']) item['#c:ingots/' + metal] = [metal + '_ingot'];
  for (const tool of ['pickaxe', 'axe', 'shovel', 'sword', 'hoe']) {
    const ids = ['wooden', 'stone', 'iron', 'golden', 'diamond', 'netherite'].map(t => t + '_' + tool);
    item['#' + tool + 's'] = ids;
    for (const id of ids) items[id] = { isTool: true, nonStashable: true };
  }
  const entities: RegistryData['entities'] = {};
  const mobs = 'zombie husk drowned zombie_villager skeleton stray bogged wither_skeleton creeper spider cave_spider '
    + 'witch slime magma_cube blaze ghast phantom guardian elder_guardian silverfish endermite shulker hoglin zoglin '
    + 'piglin_brute pillager vindicator evoker ravager vex warden breeze ender_dragon wither';
  for (const id of mobs.split(' ')) entities[id] = { hostile: true, boss: ['wither', 'ender_dragon'].includes(id) };
  const stations = ['crafting_table', 'furnace', 'blast_furnace', 'smoker', 'stonecutter', 'smithing_table'];
  return {
    tags: { item, block: { ...common, ...miningTags }, station: { '#stations': stations } },
    items, entities, blocks: Object.fromEntries(stations.map(id => [id, { isStation: true }])),
  };
}

type TagMap = Map<string, Set<string>>;
type Domain = Exclude<TagDomain, 'station'>;

export class TagRegistry {
  #tags: Record<TagDomain, TagMap> = { item: new Map(), block: new Map(), entity: new Map(), station: new Map() };
  #meta = { item: new Map<string, ItemMeta>(), block: new Map<string, BlockMeta>(), entity: new Map<string, EntityMeta>() };
  #cache = new Map<string, Set<string>>();
  #locked = false;

  static createDefault(): TagRegistry { return DEFAULT_TAG_REGISTRY.clone(); }

  static baseline(): TagRegistry {
    const registry = new TagRegistry();
    registry.hydrateFromSnapshot(baseline());
    registry.#locked = true;
    Object.freeze(registry);
    return registry;
  }

  clone(): TagRegistry {
    const copy = new TagRegistry();
    copy.#tags = structuredClone(this.#tags);
    copy.#meta = structuredClone(this.#meta);
    return copy;
  }

  // Accept the registry portion of a bridge snapshot without importing its RPC layer.
  hydrateFromSnapshot<T extends RegistryData>({ tags, items, blocks, entities }: T, defaultsOnly = false): void {
    if (this.#locked) throw new Error('Read-only baseline. Use TagRegistry.createDefault().');
    const data = registryDataSchema.parse({ tags, items, blocks, entities });
    this.#cache.clear();
    const add = (domain: TagDomain, tag: string, members: string[]) => {
      const key = canonicalTagId(tag);
      const values = this.#tags[domain].get(key) ?? new Set<string>();
      for (const member of members) values.add(isTagSpec(member) ? canonicalTagId(member) : shortResourceId(member));
      this.#tags[domain].set(key, values);
    };
    for (const domain of Object.keys(data.tags) as TagDomain[]) {
      for (const [tag, members] of Object.entries(data.tags[domain] ?? {})) add(domain, tag, members);
    }
    const merge = <M extends ItemMeta | BlockMeta | EntityMeta>(domain: Domain, map: Map<string, M>, records: Record<string, M>) => {
      for (const [key, meta] of Object.entries(records)) {
        const id = shortResourceId(key);
        const old = map.get(id);
        const tags = new Set([...(old?.tags ?? []), ...(meta.tags ?? [])]);
        for (const tag of tags) add(domain, tag, [id]);
        if ('mineableTag' in meta && meta.mineableTag) add('block', meta.mineableTag, [id]);
        const merged = defaultsOnly ? { ...meta, ...old } : { ...old, ...meta };
        map.set(id, { ...merged, ...(tags.size && { tags: [...tags] }) });
      }
    };
    merge('item', this.#meta.item, data.items);
    merge('block', this.#meta.block, data.blocks);
    merge('entity', this.#meta.entity, data.entities);
  }

  #members(domain: TagDomain, spec: string): Set<string> {
    const tag = canonicalTagId(spec);
    const key = domain + tag;
    const cached = this.#cache.get(key);
    if (cached) return cached;
    const result = new Set<string>(), seen = new Set<string>(), todo = [tag];
    // Cache only complete expansions. A cycle may still have exits in either direction.
    while (todo.length) {
      const current = todo.pop()!;
      if (!isTagSpec(current)) { result.add(current); continue; }
      if (seen.has(current)) continue;
      seen.add(current);
      const sources: TagDomain[] = domain === 'station' ? ['station', 'block'] : domain === 'block' ? ['block', 'station'] : [domain];
      const entries = sources.flatMap(source => [...this.#tags[source].get(current) ?? []]);
      for (let i = entries.length - 1; i >= 0; i--) todo.push(entries[i]);
    }
    if (result.size) this.#cache.set(key, result);
    return result;
  }

  expandSpec(domain: TagDomain, spec: string): string[] {
    return isTagSpec(spec) ? [...this.#members(domain, spec)] : [shortResourceId(spec)];
  }
  #matches(domain: TagDomain, actual: string, spec: string) {
    const id = shortResourceId(actual);
    return isTagSpec(spec) ? this.#members(domain, spec).has(id) : id === shortResourceId(spec);
  }
  matchesItem(actual: string, spec: string): boolean { return this.#matches('item', actual, spec); }
  matchesBlock(actual: string, spec: string): boolean { return this.#matches('block', actual, spec); }
  matchesEntity(actual: string, spec: string): boolean { return this.#matches('entity', actual, spec); }
  matchesStation(actual: string, spec: string): boolean { return this.#matches('station', actual, spec); }
  getItemMeta(id: string) { return structuredClone(this.#meta.item.get(shortResourceId(id))); }
  getBlockMeta(id: string) { return structuredClone(this.#meta.block.get(shortResourceId(id))); }
  getEntityMeta(id: string) { return structuredClone(this.#meta.entity.get(shortResourceId(id))); }
  getFoodProperty(id: string) { return this.getItemMeta(id)?.food; }
  isEdible(id: string) { return !!this.getFoodProperty(id) || this.matchesItem(id, '#c:foods'); }
  isHostileEntity(id: string) { return this.getEntityMeta(id)?.hostile === true; }
  isBossEntity(id: string) { return this.getEntityMeta(id)?.boss === true; }
  itemAliases(): Record<string, string> {
    const aliases: Record<string, string> = {};
    for (const [id, meta] of this.#meta.item) {
      if (meta.displayName) aliases[meta.displayName] = id;
      for (const name of meta.aliases ?? []) aliases[name] = id;
    }
    return aliases;
  }

  getDisplayName(domain: TagDomain, id: string): string | undefined {
    return this.#meta[domain === 'station' ? 'block' : domain].get(shortResourceId(id))?.displayName;
  }
}

export const DEFAULT_TAG_REGISTRY: Omit<TagRegistry, 'hydrateFromSnapshot'> = TagRegistry.baseline();
