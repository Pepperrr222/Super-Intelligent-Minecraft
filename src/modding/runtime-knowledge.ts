import { z } from 'zod';
import type { RecipeProvider } from '../recipes.js';
import type { CompileTaskDagParams } from '../schema.js';
import type { ActionPort, QueryOutcome } from '../task.js';
import { sameDimension } from '../goal-verification.js';
import { compileRecipeDag, projectDagFrontier, reconcileTaskDag, validateTaskDag } from '../planning/task-dag.js';
import { ModPackRegistry } from './modpack-plugin.js';
import { FARMERS_DELIGHT_PLUGIN } from './packs/farmers-delight.js';
import { MEKANISM_GENERATORS_PLUGIN, MEKANISM_PLUGIN } from './packs/mekanism.js';
import { CompositeRecipeProvider } from './recipe-graph.js';
import { resourceIdSchema } from './resource-id.js';
import { TagRegistry } from './tag-registry.js';

export interface RuntimeKnowledgeOptions {
  tagRegistry?: TagRegistry;
  recipeProvider?: CompositeRecipeProvider;
  modPackRegistry?: ModPackRegistry;
  loadedMods?: readonly string[];
}

export const DEFAULT_MOD_PACKS = new ModPackRegistry([FARMERS_DELIGHT_PLUGIN, MEKANISM_PLUGIN, MEKANISM_GENERATORS_PLUGIN]);

export function runtimeKnowledge(options: RuntimeKnowledgeOptions = {}, vanilla?: RecipeProvider) {
  const loadedMods = options.loadedMods ?? [];
  const modPackRegistry = options.modPackRegistry ?? DEFAULT_MOD_PACKS;
  const base = options.tagRegistry ?? options.recipeProvider?.tagRegistry;
  const activated = loadedMods.length ? modPackRegistry.activate(loadedMods, { tagRegistry: base, vanilla }) : undefined;
  const tagRegistry = activated?.tagRegistry ?? base ?? TagRegistry.createDefault();
  const recipeProvider = options.recipeProvider
    ? options.recipeProvider.forConnection(tagRegistry, vanilla, activated?.active.flatMap(p => p.recipes))
    : activated?.recipeProvider ?? new CompositeRecipeProvider({ tagRegistry, vanilla });
  return { tagRegistry, recipeProvider, loadedMods, modPackRegistry };
}
export type RuntimeKnowledge = ReturnType<typeof runtimeKnowledge>;

const stack = z.object({ name: resourceIdSchema, count: z.int().nonnegative(), special: z.boolean().optional() });
const item = z.object({ item: resourceIdSchema, count: z.int().nonnegative() });
const position = z.object({ x: z.int(), y: z.int(), z: z.int() });
const memory = z.object({
  dimension: resourceIdSchema, position: position.optional(), positions: z.array(position).optional(),
  status: z.enum(['historical', 'discovered', 'invalidated']).optional(),
  slots: z.array(stack).optional(), items: z.array(item).optional(),
});

export function planFromObservation(
  params: CompileTaskDagParams, knowledge: RuntimeKnowledge, inventory: { item: string; count: number }[],
  dimension: string | undefined, containers: readonly unknown[], nearbyStations: string[],
) {
  const containerMemory = containers.flatMap(raw => {
    const entry = memory.safeParse(raw).data;
    if (!entry || (entry.status && entry.status !== 'historical') || !dimension || !sameDimension(entry.dimension, dimension)) return [];
    const position = entry.position ?? entry.positions?.[0];
    const items = entry.slots?.filter(s => !s.special).map(s => ({ item: s.name, count: s.count })) ?? entry.items ?? [];
    return position && items.length ? [{ position, dimension: entry.dimension, items }] : [];
  });
  const { tagRegistry, recipeProvider } = knowledge;
  const { target, count, maxDepth, maxNodes } = params;
  const dag = reconcileTaskDag(compileRecipeDag({
    targetSpec: target, count, maxDepth, maxNodes, recipeProvider, tagRegistry, inventory, containerMemory, nearbyStations,
  }));
  return { dag, frontier: projectDagFrontier(dag) };
}

/** Some legacy ActionPorts only expose snapshot and container_memory. Never
 * substitute a plan for a failed world write or an unavailable current inventory. */
export function queryTaskDag(actions: Pick<ActionPort, 'query'>, params: CompileTaskDagParams, knowledge: RuntimeKnowledge) {
  const query = (request: unknown): QueryOutcome | undefined => {
    try { return actions.query(request); } catch { return undefined; }
  };
  const result = query({ type: 'compile_task_dag', ...params });
  if (result?.status === 'succeeded' && result.data && typeof result.data === 'object' && 'dag' in result.data) {
    const dag = validateTaskDag(result.data.dag);
    return { dag, frontier: projectDagFrontier(dag) };
  }
  if (result?.status === 'not_ready') throw new Error('Bot not ready');
  if (result?.error) {
    const errText = typeof result.error === 'string'
      ? result.error
      : typeof result.error === 'object'
        ? [String((result.error as { code?: unknown }).code ?? ''), String((result.error as { message?: unknown }).message ?? '')].filter(Boolean).join(': ') || JSON.stringify(result.error)
        : String(result.error);
    if (!/unsupported|unimplemented|not implemented|unknown.query|未实现|不支持|未知查询/i.test(errText)) {
      throw new Error(errText);
    }
  }
  const snap = query({ type: 'snapshot' });
  if (snap?.status !== 'succeeded') throw new Error('DAG inventory unavailable');
  const data = z.object({ inventory: z.array(stack), dimension: z.string().optional() }).parse(snap.data);
  const mem = query({ type: 'container_memory', limit: 32 });
  const containers = mem?.status === 'succeeded' ? z.object({ containers: z.array(z.unknown()) }).safeParse(mem.data).data?.containers : [];
  const stations = new Set<string>();
  const names = knowledge.recipeProvider.stationBlocks();
  for (let i = 0; i < names.length; i += 32) {
    const result = query({ type: 'find_blocks', names: names.slice(i, i + 32), radius: 8, limit: 32 });
    if (result?.status !== 'succeeded') continue;
    const found = z.object({ blocks: z.array(z.object({ name: resourceIdSchema, known: z.boolean().optional() })) }).safeParse(result.data);
    for (const block of found.data?.blocks ?? []) if (block.known !== false) stations.add(block.name);
  }
  return planFromObservation(params, knowledge, data.inventory.filter(s => !s.special).map(s => ({ item: s.name, count: s.count })),
    data.dimension, containers ?? [], [...stations]);
}
