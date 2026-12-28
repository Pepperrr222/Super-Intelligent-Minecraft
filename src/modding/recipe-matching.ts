import type { UniversalIngredient, UniversalRecipe } from './recipe-graph.js';
import type { TagRegistry } from './tag-registry.js';

type Stack = { item: string; count: number };

export function matchesIngredient(tags: TagRegistry, item: string, input: UniversalIngredient) {
  return tags.matchesItem(item, input.spec) && (!input.exclude || !tags.matchesItem(item, input.exclude));
}

export function matchingTool(tags: TagRegistry, item: string, recipe: UniversalRecipe) {
  const { toolSpec, toolAlternatives = [] } = recipe.station;
  return !!toolSpec && [toolSpec, ...toolAlternatives].some(spec => tags.matchesItem(item, spec));
}

/** Match units to stacks with augmenting paths. A broad tag mustn't consume the only
 * stack that also satisfies a later, narrower ingredient. Return in recipe order. */
export function allocateIngredients<T extends Stack>(
  tags: TagRegistry, inputs: UniversalIngredient[], stacks: T[], batches = 1,
): T[] | undefined {
  const need = inputs.reduce((n, i) => n + i.count, 0) * batches;
  if (need > 64) return;
  const units = inputs.flatMap(i => Array<UniversalIngredient>(i.count).fill(i));
  const assigned = stacks.map(() => [] as number[]);
  const result: T[] = [];
  function assign(index: number, visited: Set<number>): boolean {
    const ingredient = units[index % units.length];
    for (const [slot, stack] of stacks.entries()) {
      if (visited.has(slot) || !matchesIngredient(tags, stack.item, ingredient)) continue;
      visited.add(slot);
      const occupied = assigned[slot];
      if (occupied.length < stack.count) occupied.push(index);
      else {
        const prior = occupied.findIndex(other => assign(other, visited));
        if (prior < 0) continue;
        occupied[prior] = index;
      }
      result[index] = stack;
      return true;
    }
    return false;
  }
  for (let i = 0; i < need; i++) if (!assign(i, new Set())) return;
  return result;
}
