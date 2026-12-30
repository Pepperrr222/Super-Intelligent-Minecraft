import { createHash } from 'node:crypto';
import type { Bot } from 'mineflayer';
import { extractItemEnchants } from './observation.js';
import { canonicalTagId, isTagSpec, shortResourceId } from './modding/resource-id.js';
import type { CompositeRecipeProvider, UniversalRecipe } from './modding/recipe-graph.js';
import type { TagRegistry } from './modding/tag-registry.js';

export type CraftingKnowledgeContext = {
  tagRegistry: TagRegistry;
  recipeProvider: CompositeRecipeProvider;
  loadedMods?: readonly string[];
};

const WORKBENCH_RECIPE_TYPES = new Set([
  'minecraft:crafting',
  'minecraft:crafting_shaped',
  'minecraft:crafting_shapeless',
  'mekanism:mek_data',
]);

export function isWorkbenchUniversalRecipe(recipe: UniversalRecipe, item: string): boolean {
  if (recipe.source === 'mineflayer_local_registry') return false;
  if (!WORKBENCH_RECIPE_TYPES.has(recipe.recipeType)) return false;
  if (recipe.station.kind !== 'inventory' && shortResourceId(recipe.station.blockSpec) !== 'crafting_table') return false;
  if (recipe.outputs.length !== 1) return false;
  return shortResourceId(recipe.outputs[0]!.item) === shortResourceId(item);
}

export function describeUniversalWorkbenchRecipe(
  recipe: UniversalRecipe,
  tagRegistry: TagRegistry,
  fallbackVersion = 'unknown',
): RecipeRecord {
  const counts = new Map<string, number>();
  for (const input of recipe.ingredients) {
    if (input.kind && input.kind !== 'item') continue;
    let key: string;
    if (isTagSpec(input.spec)) {
      const members = tagRegistry.expandSpec('item', input.spec);
      key = members.length === 1 ? members[0]! : canonicalTagId(input.spec);
    } else {
      key = shortResourceId(input.spec);
    }
    counts.set(key, (counts.get(key) ?? 0) + input.count);
  }
  const output = recipe.outputs[0]!;
  return {
    recipeRef: recipe.recipeRef,
    source: recipe.source,
    version: recipe.version ?? fallbackVersion,
    revision: recipe.revision ?? 'mod-bridge-v1',
    kind: 'crafting',
    result: { item: shortResourceId(output.item), count: output.count },
    ingredients: [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([item, count]) => ({ item, count })),
    facility: recipe.station.kind === 'inventory' ? 'inventory' : 'crafting_table',
  };
}

export type NativeRecipe = ReturnType<Bot['recipesAll']>[number];
export type RecipeIngredient = { item: string; count: number };
/** Name-only recipe matching cannot safely choose among decorated/damaged variants. */
export function specialMaterial(item:any):boolean {
  try {
    return !!(item?.nbt || item?.customName || extractItemEnchants(item).length > 0 || item?.durabilityUsed || item?.metadata
      || (item?.components && Object.keys(item.components).length)
      || (item?.componentMap instanceof Map && item.componentMap.size > 0));
  } catch { return true; }
}
export type RecipeRecord = {
  recipeRef: string;
  source: string;
  version: string;
  revision: string;
  kind: 'crafting';
  result: RecipeIngredient;
  ingredients: RecipeIngredient[];
  facility: 'inventory' | 'crafting_table';
};

/** Versioned knowledge, independent of inventory, observed facilities and execution. */
export interface RecipeProvider {
  readonly source: string;
  readonly version: string;
  readonly revision: string;
  lookup(item: string): readonly RecipeRecord[];
}

/** Read the active GUI inventory when present; the closed-window mirror may be stale. */
export function planningInventory(bot: Bot): RecipeIngredient[] {
  const window = bot.currentWindow;
  const items = window ? window.slots.slice(window.inventoryStart, window.inventoryEnd) : bot.inventory.items();
  return items.flatMap(item => item ? [{ item: item.name, count: item.count }] : []);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, canonical(entry)]),
  );
  return value;
}

/** A content reference changes with the recipe, provider revision or Minecraft version. */
export function recipeReference(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export class RecipeKnowledgeError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export class BotRecipeProvider implements RecipeProvider {
  private cache = new Map<string, RecipeRecord[]>();
  private cacheVersion = '';
  readonly source = 'mineflayer_local_registry';
  readonly revision = 'mineflayer-4.39.0/crafting-v1';
  get version() { return this.bot.version ?? 'unknown'; }
  constructor(private readonly bot: Bot, private readonly getKnowledge?: () => CraftingKnowledgeContext | undefined) {}

  /** `true` describes a theoretical crafting facility; it is never an observed block. */
  private native(item: string): NativeRecipe[] {
    const shortItem = shortResourceId(item);
    const entry = this.bot.registry.itemsByName[shortItem];
    if (!entry) return [];
    if (typeof this.bot.recipesAll !== 'function') return [];
    return this.bot.recipesAll(entry.id, null, true);
  }

  private universalWorkbench(item: string): UniversalRecipe[] {
    const knowledge = this.getKnowledge?.();
    if (!knowledge) return [];
    const shortItem = shortResourceId(item);
    return knowledge.recipeProvider.lookupNonNative(shortItem).filter(r => isWorkbenchUniversalRecipe(r, shortItem));
  }

  private describe(native: NativeRecipe): RecipeRecord {
    const name = (id: number) => {
      const entry = this.bot.registry.items[id];
      if (!entry) throw new RecipeKnowledgeError('UNSUPPORTED_RECIPE', `配方含未知物品编号: ${id}`);
      return entry.name;
    };
    // Count required input slots, not net deltas that can hide reusable inputs.
    // Returned containers/byproducts are not yet added to planning inventory.
    const inputs = native.inShape ? native.inShape.flat() : native.ingredients;
    const counts = new Map<string, number>();
    for (const input of inputs ?? []) {
      if (input.id < 0) continue;
      // Native crafting matches metadata, but the v1 planning inventory is name-only.
      if (input.metadata != null && input.metadata !== 0) {
        throw new RecipeKnowledgeError('UNSUPPORTED_RECIPE', '当前知识接口不支持带特殊 metadata 的配方');
      }
      const item = name(input.id);
      const count = Math.abs(input.count);
      if (!Number.isSafeInteger(count) || count < 1) throw new RecipeKnowledgeError('UNSUPPORTED_RECIPE', '配方原料数量无效');
      counts.set(item, (counts.get(item) ?? 0) + count);
    }
    if (!Number.isSafeInteger(native.result.count) || native.result.count < 1) {
      throw new RecipeKnowledgeError('UNSUPPORTED_RECIPE', '配方产量无效');
    }
    const base = {
      source: this.source, version: this.version, revision: this.revision,
      kind: 'crafting' as const,
      result: { item: name(native.result.id), count: native.result.count },
      ingredients: [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([item, count]) => ({ item, count })),
      facility: native.requiresTable ? 'crafting_table' as const : 'inventory' as const,
    };
    return { ...base, recipeRef: recipeReference({ ...base, native }) };
  }

  lookup(item: string): RecipeRecord[] {
    const knowledge = this.getKnowledge?.();
    const knowledgeKey = knowledge
      ? `${knowledge.recipeProvider.mutationVersion}:${(knowledge.loadedMods ?? []).join(',')}`
      : '0';
    const version = `${this.source}:${this.version}:${this.revision}:${knowledgeKey}`;
    if (version !== this.cacheVersion) { this.cache.clear(); this.cacheVersion = version; }
    const shortItem = shortResourceId(item);
    if (!this.cache.has(shortItem)) {
      if (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value!);
      const hasRegistryItem = Boolean(this.bot.registry.itemsByName[shortItem]);
      const universal = this.universalWorkbench(shortItem);
      if (!hasRegistryItem && universal.length === 0) {
        throw new RecipeKnowledgeError('UNKNOWN_ITEM', `未知物品: ${item}`);
      }
      const merged = new Map<string, RecipeRecord>();
      for (const recipe of this.native(shortItem)) {
        const record = this.describe(recipe);
        merged.set(record.recipeRef, record);
      }
      if (knowledge) {
        for (const recipe of universal) {
          if (!merged.has(recipe.recipeRef)) {
            merged.set(recipe.recipeRef, describeUniversalWorkbenchRecipe(recipe, knowledge.tagRegistry, this.version));
          }
        }
      }
      this.cache.set(shortItem, [...merged.values()]);
    }
    return structuredClone(this.cache.get(shortItem)!);
  }

  resolve(item: string, recipeRef: string): { native?: NativeRecipe; universal?: UniversalRecipe; record: RecipeRecord } {
    const shortItem = shortResourceId(item);
    const hasRegistryItem = Boolean(this.bot.registry.itemsByName[shortItem]);
    const universal = this.universalWorkbench(shortItem);
    if (!hasRegistryItem && universal.length === 0) {
      throw new RecipeKnowledgeError('UNKNOWN_ITEM', `未知物品: ${item}`);
    }
    for (const native of this.native(shortItem)) {
      const record = this.describe(native);
      if (record.recipeRef === recipeRef) return { native, record };
    }
    const knowledge = this.getKnowledge?.();
    if (knowledge) {
      for (const candidate of universal) {
        if (candidate.recipeRef === recipeRef) {
          return {
            universal: candidate,
            record: describeUniversalWorkbenchRecipe(candidate, knowledge.tagRegistry, this.version),
          };
        }
      }
    }
    throw new RecipeKnowledgeError('STALE_RECIPE', '配方引用不属于当前物品、版本或配方修订，请重新查询');
  }
}

export function evaluateRecipe(
  recipe: RecipeRecord,
  count: number,
  inventory: readonly RecipeIngredient[],
  facilities: readonly string[],
  tagRegistry?: TagRegistry,
) {
  const batches = Math.ceil(count / recipe.result.count);
  const remaining = new Map<string, number>();
  for (const item of inventory) remaining.set(item.item, (remaining.get(item.item) ?? 0) + item.count);
  const ingredients = recipe.ingredients.map(input => {
    const required = input.count * batches;
    let available = 0;
    if (tagRegistry && isTagSpec(input.item)) {
      const matching = [...remaining.entries()]
        .filter(([invItem, qty]) => qty > 0 && tagRegistry.matchesItem(invItem, input.item))
        .sort(([a], [b]) => a.localeCompare(b));
      available = matching.reduce((sum, [, qty]) => sum + qty, 0);
      let left = required;
      for (const [invItem, qty] of matching) {
        if (left <= 0) break;
        const take = Math.min(qty, left);
        remaining.set(invItem, qty - take);
        left -= take;
      }
    } else {
      available = remaining.get(input.item) ?? 0;
      remaining.set(input.item, Math.max(0, available - required));
    }
    return {
      item: input.item,
      required,
      available,
      missing: Math.max(0, required - available),
    };
  });
  const missingFacility = recipe.facility !== 'inventory' && !facilities.includes(recipe.facility)
    ? recipe.facility : null;
  return { recipe, requested: count, batches, outputCount: batches * recipe.result.count,
    ingredients, missingFacility, craftable: !missingFacility && ingredients.every(input => input.missing === 0) };
}
