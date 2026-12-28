import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { RecipeProvider, RecipeRecord } from '../recipes.js';
import { resourceIdSchema, resourceSpecSchema, resourceNamespace, shortResourceId } from './resource-id.js';
import { TagRegistry } from './tag-registry.js';

export const universalStationRequirementSchema = z.strictObject({
  kind: z.enum(['inventory', 'block_gui', 'world_interact', 'multiblock']),
  blockSpec: resourceSpecSchema, requiresHeatSource: resourceSpecSchema.optional(), toolSpec: resourceSpecSchema.optional(),
  toolAbility: z.string().optional(), toolAlternatives: z.array(resourceSpecSchema).optional(),
});
export const universalIngredientSchema = z.strictObject({
  spec: resourceSpecSchema, count: z.int().positive(), consumed: z.boolean().optional(),
  role: z.literal('catalyst').optional(), exclude: resourceSpecSchema.optional(),
  kind: z.enum(['item', 'fluid', 'energy']).optional(),
});
export const universalOutputSchema = z.strictObject({
  item: resourceIdSchema, count: z.int().positive(), chance: z.number().min(0).max(1).optional(),
});
const contentSchema = z.strictObject({
  recipeId: resourceIdSchema.optional(), cookingtime: z.int().positive().optional(),
  gridWidth: z.int().min(1).max(3).optional(), gridHeight: z.int().min(1).max(3).optional(),
  gridSlots: z.array(resourceSpecSchema.nullable()).optional(),
  recipeType: resourceIdSchema.refine(s => s.includes(':')),
  station: universalStationRequirementSchema,
  ingredients: z.array(universalIngredientSchema),
  outputs: z.array(universalOutputSchema).min(1),
  source: z.enum(['mineflayer_local_registry', 'mod_bridge_recipe_manager', 'modpack_plugin']),
  version: z.string().optional(), revision: z.string().optional(), providerSource: z.string().optional(),
});
export const universalRecipeSchema = contentSchema.extend({ recipeRef: z.string().min(1) });
export type UniversalStationRequirement = z.infer<typeof universalStationRequirementSchema>;
export type UniversalIngredient = z.infer<typeof universalIngredientSchema>;
export type UniversalOutput = z.infer<typeof universalOutputSchema>;
export type UniversalRecipe = z.infer<typeof universalRecipeSchema>;

// Strict object parsing gives a stable field order independent of JSON insertion order.
export function defineRecipe(input: z.input<typeof contentSchema>): UniversalRecipe {
  const content = contentSchema.parse(input);
  return { ...content, recipeRef: createHash('sha256').update(JSON.stringify(content)).digest('hex') };
}

export function fromVanillaRecipeRecord(record: RecipeRecord): UniversalRecipe {
  return universalRecipeSchema.parse({
    recipeRef: record.recipeRef, recipeType: 'minecraft:crafting', version: record.version, revision: record.revision,
    source: 'mineflayer_local_registry', providerSource: record.source,
    station: { kind: record.facility === 'inventory' ? 'inventory' : 'block_gui', blockSpec: record.facility },
    ingredients: record.ingredients.map(({ item, count }) => ({ spec: item, count })), outputs: [record.result],
  });
}

const furnaceInputs = [
  ...['iron', 'copper', 'gold'].flatMap(m => ['raw_' + m, m + '_ore', 'deepslate_' + m + '_ore'].map(i => [i, m + '_ingot'])),
  ['cobblestone', 'stone'], ['sand', 'glass'], ['clay_ball', 'brick'], ['#minecraft:logs', 'charcoal'],
];
export const VANILLA_SMELTING_RECIPES = furnaceInputs.map(([spec, item]) => defineRecipe({
  source: 'mineflayer_local_registry', version: '1.21.1', revision: 'sim-smelting-v1',
  recipeType: 'minecraft:smelting', station: { kind: 'block_gui', blockSpec: 'furnace' },
  ingredients: [{ spec, count: 1 }, { spec: '#minecraft:coals', count: 1 }],
  outputs: [{ item, count: 1 }],
}));

export interface CompositeRecipeOptions {
  tagRegistry?: TagRegistry;
  vanilla?: RecipeProvider;
  recipes?: readonly UniversalRecipe[];
  plugins?: readonly { recipes: readonly UniversalRecipe[] }[];
}

export class CompositeRecipeProvider {
  readonly tagRegistry: TagRegistry;
  private readonly vanilla?: RecipeProvider;
  private readonly byRef = new Map<string, UniversalRecipe>();
  private readonly byItem = new Map<string, UniversalRecipe[]>();
  private readonly native = new Map<string, UniversalRecipe[]>();
  private revision = '';
  private mutations = 0;

  get mutationVersion(): number { return this.mutations; }

  constructor(options: CompositeRecipeOptions = {}) {
    this.tagRegistry = options.tagRegistry ?? TagRegistry.createDefault();
    this.vanilla = options.vanilla;
    this.addRecipes([...VANILLA_SMELTING_RECIPES, ...options.recipes ?? [], ...options.plugins?.flatMap(p => p.recipes) ?? []]);
  }

  addRecipes(recipes: readonly UniversalRecipe[]): void {
    const additions = new Map<string, UniversalRecipe>();
    for (const r of z.array(universalRecipeSchema).parse(recipes)) {
      const previous = additions.get(r.recipeRef) ?? this.byRef.get(r.recipeRef);
      if (!previous) additions.set(r.recipeRef, r);
      else if (JSON.stringify(previous) !== JSON.stringify(r)) throw new Error('Conflicting recipeRef: ' + r.recipeRef);
    }
    const managed = new Set([...additions.values(), ...this.byRef.values()]
      .filter(r => r.source === 'mod_bridge_recipe_manager' && r.recipeId).map(r => r.recipeId));
    let added = 0;
    for (const recipe of additions.values()) {
      if (recipe.source === 'modpack_plugin' && recipe.recipeId && managed.has(recipe.recipeId)) continue;
      if (!this.byRef.has(recipe.recipeRef)) added++;
      this.byRef.set(recipe.recipeRef, recipe);
      for (const output of recipe.outputs) {
        const key = shortResourceId(output.item);
        const entries = this.byItem.get(key) ?? [];
        entries.push(recipe);
        this.byItem.set(key, entries);
      }
    }
    if (added > 0) this.mutations++;
  }

  private refresh() {
    if (!this.vanilla) return;
    const revision = JSON.stringify([this.vanilla.source, this.vanilla.version, this.vanilla.revision]);
    if (revision !== this.revision) {
      this.native.clear();
      this.revision = revision;
    }
  }

  lookup(targetSpec: string): readonly UniversalRecipe[] {
    this.refresh();
    const result = new Map<string, UniversalRecipe>();
    for (const item of this.tagRegistry.expandSpec('item', targetSpec)) {
      if (this.vanilla && resourceNamespace(item) === 'minecraft' && !this.native.has(item)) {
        try {
          this.native.set(item, this.vanilla.lookup(item).map(fromVanillaRecipeRecord));
        } catch (err) {
          if (!(err instanceof Error && 'code' in err && err.code === 'UNKNOWN_ITEM')) throw err;
          this.native.set(item, []);
        }
      }
      for (const recipe of [...this.byItem.get(item) ?? [], ...this.native.get(item) ?? []]) {
        result.set(recipe.recipeRef, recipe);
      }
    }
    return structuredClone([...result.values()]);
  }

  /** Lookup only explicitly added non-native recipes (bridge/plugin), avoiding re-entry into vanilla providers. */
  lookupNonNative(targetSpec: string): readonly UniversalRecipe[] {
    const result = new Map<string, UniversalRecipe>();
    for (const item of this.tagRegistry.expandSpec('item', targetSpec)) {
      for (const recipe of this.byItem.get(item) ?? []) {
        result.set(recipe.recipeRef, recipe);
      }
    }
    return structuredClone([...result.values()]);
  }

  /** Bind connection-local tags and the bot's native crafting source without mutating the injected provider. */
  forConnection(tagRegistry: TagRegistry, vanilla?: RecipeProvider, recipes: readonly UniversalRecipe[] = []) {
    return new CompositeRecipeProvider({
      tagRegistry, vanilla: vanilla ?? this.vanilla, recipes: [...this.byRef.values(), ...recipes],
    });
  }

  matchingInput(recipeType: string, item: string): UniversalRecipe[] {
    return structuredClone([...this.byRef.values()].filter(r => r.recipeType === recipeType
      && r.ingredients.some(i => this.tagRegistry.matchesItem(item, i.spec)
        && (!i.exclude || !this.tagRegistry.matchesItem(item, i.exclude)))));
  }

  stationBlocks(): string[] {
    const blocks = new Set<string>(['crafting_table', 'furnace']);
    for (const { station } of this.byRef.values()) {
      if (station.kind !== 'inventory') {
        for (const name of this.tagRegistry.expandSpec('station', station.blockSpec)) blocks.add(name);
      }
      if (station.requiresHeatSource) {
        for (const name of this.tagRegistry.expandSpec('block', station.requiresHeatSource)) blocks.add(name);
      }
    }
    return [...blocks];
  }

  listStationTypes(): string[] {
    this.refresh();
    const types = new Set(this.vanilla ? ['inventory', 'crafting_table'] : []);
    for (const recipe of this.byRef.values()) types.add(recipe.station.blockSpec);
    return [...types];
  }

  resolveByRef(recipeRef: string): UniversalRecipe | undefined {
    this.refresh();
    const fixed = this.byRef.get(recipeRef);
    if (fixed) return structuredClone(fixed);
    for (const recipes of this.native.values()) {
      const found = recipes.find(r => r.recipeRef === recipeRef);
      if (found) return structuredClone(found);
    }
    return undefined;
  }
}
