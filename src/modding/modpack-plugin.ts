import type { RecipeProvider } from '../recipes.js';
import { CompositeRecipeProvider, type UniversalRecipe } from './recipe-graph.js';
import { TagRegistry, type RegistryData } from './tag-registry.js';

export interface ModPackPlugin extends RegistryData {
  readonly modId: string;
  readonly recipes: readonly UniversalRecipe[];
  readonly promptHints: string;
}

export interface ModPackEnvironment {
  vanilla?: RecipeProvider;
  snapshot?: RegistryData & { recipes: readonly UniversalRecipe[] };
  tagRegistry?: TagRegistry;
}

export class ModPackRegistry {
  constructor(private readonly plugins: readonly ModPackPlugin[] = []) {
    if (new Set(plugins.map(p => p.modId)).size !== plugins.length) throw new Error('Duplicate modId');
  }

  activePlugins(loadedMods: readonly string[]) {
    return this.plugins.filter(p => loadedMods.includes(p.modId));
  }

  hints(loadedMods: readonly string[]) {
    let text = '';
    for (const plugin of this.plugins) {
      if (!loadedMods.includes(plugin.modId)) continue;
      const next = [text, plugin.promptHints].filter(Boolean).join('\n');
      if (Buffer.byteLength(next) < 750 && Buffer.byteLength(JSON.stringify({ promptHints: next })) < 900) text = next;
    }
    return text;
  }

  // Each connection gets independent state. Server metadata wins over plugin defaults.
  activate(loadedMods: readonly string[], env: ModPackEnvironment = {}) {
    const active = this.activePlugins(loadedMods);
    const tagRegistry = env.tagRegistry?.clone() ?? TagRegistry.createDefault();
    const promptHints = this.hints(loadedMods);
    for (const plugin of active) tagRegistry.hydrateFromSnapshot(plugin, !!env.tagRegistry);
    if (env.snapshot) tagRegistry.hydrateFromSnapshot(env.snapshot);
    const recipeProvider = new CompositeRecipeProvider({
      tagRegistry, vanilla: env.vanilla, recipes: env.snapshot?.recipes, plugins: active,
    });
    return { active, tagRegistry, recipeProvider, promptHints };
  }
}
