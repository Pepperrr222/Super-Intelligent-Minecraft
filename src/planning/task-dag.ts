import { z } from 'zod';
import { goalCheckSchema, type GoalCheck } from '../goal-verification.js';
import { milestoneSchema, type GoalMilestone } from './milestone.js';
import { CompositeRecipeProvider, type UniversalRecipe } from '../modding/recipe-graph.js';
import { canonicalTagId, isTagSpec, resourceIdSchema, resourceSpecSchema, shortResourceId } from '../modding/resource-id.js';
import { TagRegistry, DEFAULT_TAG_REGISTRY } from '../modding/tag-registry.js';

export const taskDagNodeKindSchema = z.enum([
  'goal', 'acquire', 'craft', 'process', 'station', 'build', 'interact', 'explore', 'deliver', 'verify',
]);
export const taskDagCombinatorSchema = z.enum(['and', 'or']);
export const taskDagNodeStatusSchema = z.enum(['pending', 'ready', 'active', 'done', 'blocked', 'skipped', 'pruned']);
export type TaskDagNodeKind = z.infer<typeof taskDagNodeKindSchema>;
export type TaskDagCombinator = z.infer<typeof taskDagCombinatorSchema>;
export type TaskDagNodeStatus = z.infer<typeof taskDagNodeStatusSchema>;

const id = z.string().trim().min(1).max(64);
const reason = z.string().min(1).max(512);
const point = z.strictObject({ x: z.int(), y: z.int(), z: z.int() });
const location = z.strictObject({ position: point, dimension: resourceIdSchema });
const spec = resourceSpecSchema.max(100);
const count = z.int().positive().max(2304);
export const taskDagNodeSchema = milestoneSchema.extend({
  kind: taskDagNodeKindSchema,
  combinator: taskDagCombinatorSchema.default('and'),
  dependsOn: z.array(id).max(512).default([]),
  status: taskDagNodeStatusSchema.default('pending'),
  resourceSpec: spec.optional(), targetCount: count.optional(), stationSpec: spec.optional(),
  resourceKind: z.enum(['item', 'fluid', 'energy']).optional(),
  recipeRef: z.string().min(1).optional(), container: location.optional(),
  priority: z.number().optional(), failureReason: reason.optional(),
  blockedBy: id.optional(), selected: id.optional(),
});
export type TaskDagNode = z.infer<typeof taskDagNodeSchema>;
const fallbackSchema = z.strictObject({ parent: id, from: id, to: id });
const graph = z.strictObject({
  rootId: id, nodes: z.array(taskDagNodeSchema).min(1).max(512),
  recentFallbacks: z.array(fallbackSchema).max(8).optional(),
  milestoneRoot: z.literal(true).optional(),
});
export type TaskDag = z.infer<typeof graph>;

// Postorder is also the evaluation order: prerequisites always precede consumers.
function postorder({ nodes, rootId }: TaskDag, allowExternal = false): TaskDagNode[] {
  const index = new Map<string, TaskDagNode>();
  for (const node of nodes) {
    if (index.has(node.id)) throw new Error('Duplicate node id: ' + node.id);
    index.set(node.id, node);
  }
  if (!index.has(rootId)) throw new Error('Unknown rootId: ' + rootId);
  const path: string[] = [], visiting = new Set<string>(), done = new Set<string>(), order: TaskDagNode[] = [];
  function visit(node: TaskDagNode) {
    if (done.has(node.id)) return;
    if (visiting.has(node.id)) throw new Error('DAG cycle: ' + [...path.slice(path.indexOf(node.id)), node.id].join(' -> '));
    visiting.add(node.id);
    path.push(node.id);
    if (new Set(node.dependsOn).size !== node.dependsOn.length) throw new Error('Duplicate dependency: ' + node.id);
    if (node.combinator === 'or' && !node.dependsOn.length) throw new Error('Empty OR: ' + node.id);
    for (const dep of node.dependsOn) {
      const child = index.get(dep);
      if (!child && allowExternal) continue;
      if (!child) throw new Error('Dangling dependency: ' + node.id + ' -> ' + dep);
      visit(child);
    }
    path.pop();
    visiting.delete(node.id);
    done.add(node.id);
    order.push(node);
  }
  for (const node of nodes) visit(node);
  return order;
}

export const taskDagSchema = graph.superRefine((dag, ctx) => {
  try { postorder(dag); }
  catch (error) { ctx.addIssue({ code: 'custom', message: (error as Error).message }); }
});
export function validateTaskDag(dag: unknown): TaskDag { return taskDagSchema.parse(dag); }

const update = z.strictObject({ id, status: taskDagNodeStatusSchema, failureReason: reason.optional() });
export const taskDagPatchSchema = z.strictObject({
  upsertNodes: z.array(taskDagNodeSchema).max(512).superRefine((nodes, ctx) => {
    // A patch may reference existing nodes. Reject internal cycles now and
    // recheck the combined graph, including all external edges, before commit.
    if (!nodes.length) return;
    try { postorder({ rootId: nodes[0].id, nodes }, true); }
    catch (error) { ctx.addIssue({ code: 'custom', message: (error as Error).message }); }
  }).optional(),
  markStatus: z.union([update, z.array(update)]).optional(),
  pruneNode: z.union([id, z.array(id)]).optional(),
});
export type TaskDagPatch = z.input<typeof taskDagPatchSchema>;

function mark(index: Map<string, TaskDagNode>, change: z.infer<typeof update>) {
  const node = index.get(change.id);
  if (!node) throw new Error('Unknown node: ' + change.id);
  node.status = change.status;
  delete node.blockedBy;
  if (change.failureReason) node.failureReason = change.failureReason;
  else delete node.failureReason;
}

export function applyTaskDagPatch(dag: TaskDag, patch: TaskDagPatch): TaskDag {
  const copy = validateTaskDag(dag);
  const index = new Map(copy.nodes.map(n => [n.id, n]));
  const { upsertNodes = [], markStatus = [], pruneNode = [] } = taskDagPatchSchema.parse(patch);
  for (const node of upsertNodes) index.set(node.id, node);
  for (const change of [markStatus].flat()) mark(index, change);
  for (const key of [pruneNode].flat()) mark(index, { id: key, status: 'pruned' });
  return validateTaskDag({ ...copy, nodes: [...index.values()] });
}

const stack = z.strictObject({ item: resourceIdSchema, count: z.int().nonnegative() });
const compileOptions = z.strictObject({
  targetSpec: spec, count, recipeProvider: z.instanceof(CompositeRecipeProvider), tagRegistry: z.instanceof(TagRegistry),
  inventory: z.array(stack), containerMemory: z.array(location.extend({ items: z.array(stack) })).default([]),
  nearbyStations: z.array(resourceIdSchema).default([]),
  maxDepth: z.int().min(0).max(32).default(6), maxNodes: z.int().min(1).max(512).default(40),
  maxAlternatives: z.int().min(1).max(32).default(3),
});
export type CompileRecipeDagOptions = z.input<typeof compileOptions>;
const normalize = (s: string) => isTagSpec(s) ? canonicalTagId(s) : shortResourceId(s);
const inventoryCheck = (item: string, count: number): GoalCheck => ({ kind: 'inventory_at_least', item, count });
const nearbyCheck = (name: string): GoalCheck => ({ kind: 'block_nearby', name, radius: 8 });
type Stock = Map<string, number>;
type Route = { recipe: UniversalRecipe; output: number } | { chest: number; available: number } | { gather: true };

/** Budgets reserve one slot per mandatory sibling. Exhaustion leaves a verifiable
 * acquisition/station goal, never a craft with a silently missing prerequisite. */
export function compileRecipeDag(options: CompileRecipeDagOptions): TaskDag {
  const { targetSpec, count, inventory, containerMemory, nearbyStations, recipeProvider, tagRegistry: tags,
    maxDepth, maxNodes, maxAlternatives } = compileOptions.parse(options);
  const nodes: TaskDagNode[] = [];
  const stock: Stock = new Map();
  for (const { item, count } of inventory) {
    const key = shortResourceId(item);
    stock.set(key, (stock.get(key) ?? 0) + count);
  }
  const initialStock = new Map(stock);
  const take = (pool: Stock, target: string, amount: number) => {
    for (const [item, available] of pool) {
      if (!amount) break;
      if (!available || !tags.matchesItem(item, target)) continue;
      const used = Math.min(available, amount);
      pool.set(item, available - used);
      amount -= used;
    }
    return amount;
  };
  function add(parent: TaskDagNode | undefined, kind: TaskDagNodeKind, resource: string, amount: number): TaskDagNode {
    const node: TaskDagNode = {
      id: 'n' + nodes.length, kind, resourceSpec: resource, targetCount: amount, title: resource + ' ×' + amount,
      dependsOn: [], status: 'pending', attempts: 0, combinator: 'and', checks: [inventoryCheck(resource, amount)],
    };
    nodes.push(node);
    parent?.dependsOn.push(node.id);
    return node;
  }

  const simpleStations = new Map<string, TaskDagNode>();
  function station(parent: TaskDagNode, target: string, depth: number, limit: number, path: string[], pool: Stock) {
    const shared = simpleStations.get(target);
    if (shared) {
      if (!parent.dependsOn.includes(shared.id)) parent.dependsOn.push(shared.id);
      return;
    }
    const node = add(parent, 'station', target, 1);
    node.stationSpec = target;
    node.checks = [nearbyCheck(target)];
    if (nearbyStations.some(actual => tags.matchesBlock(actual, target))) {
      node.status = 'done';
      simpleStations.set(target, node);
      return;
    }
    const variants = isTagSpec(target) ? 0 : recipeProvider.lookup(target).filter(r => !r.recipeId?.includes(':salvaging/')).length;
    const stored = containerMemory.some(c => c.items.some(s => tags.matchesItem(s.item, target)));
    if (!isTagSpec(target) && !variants && !stored) {
      simpleStations.set(target, node);
      return;
    }
    if (depth >= maxDepth || nodes.length >= limit) return;
    if (isTagSpec(target)) {
      const choices = tags.expandSpec('station', target).slice(0, Math.min(maxAlternatives, limit - nodes.length));
      if (!choices.length) return;
      node.combinator = 'or';
      // Reserve room for the main station and its ingredients before exploring
      // recipes for individual heat sources (campfire alone has 40 variants).
      const allowance = Math.max(1, Math.floor((limit - nodes.length) / (choices.length * (choices.length + 1))));
      alternatives(choices, pool, limit, (choice, branch, end) =>
        station(node, choice, depth + 1, Math.min(end, nodes.length + allowance), path, branch));
    } else if (!path.includes(target)) {
      // A held station still needs placing. Its item and the nearby block are different facts.
      if (variants > 1) {
        const allowance = Math.floor((limit - nodes.length) / (1 + Math.min(variants, maxAlternatives)));
        limit = nodes.length + allowance;
      }
      if (limit - nodes.length >= 3 || (stored && nodes.length < limit)) {
        acquire(node, target, 1, depth + 1, limit, path, pool);
      } else simpleStations.set(target, node);
    }
  }

  // Mutually exclusive branches may use the same stock. Later mandatory siblings
  // can rely only on the balance guaranteed to remain in every branch.
  function alternatives<T>(choices: T[], pool: Stock, limit: number, build: (choice: T, branch: Stock, end: number) => void) {
    const initial = new Map(pool);
    choices.forEach((choice, i) => {
      const branch = new Map(initial);
      build(choice, branch, limit - (choices.length - i - 1));
      for (const [key, left] of branch) pool.set(key, Math.min(pool.get(key)!, left));
    });
  }

  function acquire(parent: TaskDagNode | undefined, target: string, amount: number, depth: number, limit: number,
    path: string[], pool: Stock) {
    // An earlier mandatory input may already own matching stacks. A fresh
    // observation of that same stock must not finish this second input.
    let threshold = amount;
    for (const [item, total] of initialStock) {
      if (tags.matchesItem(item, target)) threshold += total - (pool.get(item) ?? 0);
    }
    const remaining = take(pool, target, amount);
    const node = add(parent, parent ? 'acquire' : 'goal', target, amount);
    node.checks = [inventoryCheck(target, threshold)];
    if (!remaining) { node.status = 'done'; return node; }
    if (depth >= maxDepth || path.includes(target) || nodes.length >= limit) return node;
    const next = [...path, target];
    const routes: Route[] = [];
    for (const [chest, memory] of containerMemory.entries()) {
      const available = memory.items.reduce((sum, s) => sum + (tags.matchesItem(s.item, target) ? s.count : 0), 0);
      if (available) { routes.push({ chest, available }); break; }
    }
    const candidates: Route[] = [];
    const signatures = new Set<string>();
    for (const recipe of recipeProvider.lookup(target)) {
      const output = recipe.outputs.filter(o => (o.chance ?? 1) === 1 && tags.matchesItem(o.item, target))
        .reduce((sum, o) => sum + o.count, 0);
      if (!output || recipe.ingredients.some(i => next.includes(normalize(i.spec)))) continue;
      if (recipe.station.kind !== 'inventory' && next.includes(normalize(recipe.station.blockSpec))) continue;
      // The bridge and an active plugin may describe the exact same process.
      const key = JSON.stringify([recipe.recipeType, recipe.station, recipe.ingredients, recipe.outputs]);
      if (signatures.has(key)) continue;
      signatures.add(key);
      candidates.push({ recipe, output });
    }
    // A tag can also be satisfied directly, e.g. coal instead of smelting charcoal.
    // Salvage is optional. Don't turn an ordinary furnace into a mandatory
    // furnace-minecart disassembly chain when gathering or building is possible.
    if (!candidates.length || isTagSpec(target) || candidates.every(r => 'recipe' in r
        && r.recipe.recipeId?.includes(':salvaging/'))) routes.push({ gather: true });
    routes.push(...candidates);
    // Admit only routes whose mandatory prerequisites fit. Reserve their
    // minimum costs up front so the first route cannot starve its siblings.
    let room = limit - nodes.length;
    const selected: { route: Route; cost: number }[] = [];
    for (const route of routes) {
      if (selected.length === maxAlternatives) break;
      let cost = 1;
      if ('recipe' in route) {
        const { station, ingredients } = route.recipe;
        cost += ingredients.length + Number(station.kind !== 'inventory')
          + Number(!!station.toolSpec) + Number(!!station.requiresHeatSource);
      } else if ('chest' in route && route.available < remaining) cost++;
      if (cost > room) continue;
      selected.push({ route, cost });
      room -= cost;
    }
    if (!selected.length || (selected.length === 1 && 'gather' in selected[0].route)) return node;
    if (selected.length > 1) node.combinator = 'or';

    let reservedRoutes = limit - nodes.length - room;
    alternatives(selected, pool, limit, ({ route, cost }, branch) => {
      reservedRoutes -= cost;
      const end = limit - reservedRoutes;
      const action = add(node, 'acquire', target, remaining);
      action.checks = [inventoryCheck(target, threshold)];
      if ('chest' in route) {
        const { position, dimension } = containerMemory[route.chest];
        const withdraw = Math.min(remaining, route.available);
        action.container = { position, dimension };
        action.title = '从已知箱子取出 ' + target + ' ×' + withdraw;
        action.targetCount = withdraw;
        if (withdraw < remaining) {
          // Leave the shortfall as a separate, measurable prerequisite. The
          // alternative production route already describes how to make it.
          acquire(action, target, remaining - withdraw, depth + 1, nodes.length + 1, path, branch);
        }
        return;
      }
      if ('gather' in route) return;
      const { recipe, output } = route;
      const { station: facility, recipeType } = recipe;
      // Multiple identical slots form one demand, including when inventory starts empty.
      const inputs = new Map<string, UniversalRecipe['ingredients'][number]>();
      for (const input of recipe.ingredients) {
        const key = [input.kind ?? 'item', normalize(input.spec), input.consumed ?? true].join(':');
        const prior = inputs.get(key);
        inputs.set(key, { ...input, count: (prior?.count ?? 0) + input.count });
      }
      const ingredients = [...inputs.values()];
      if (recipe.recipeId && (recipeType === 'minecraft:crafting_shaped' || recipeType === 'mekanism:mek_data')) {
        ingredients.sort((a, b) => b.count - a.count);
      }
      const stations = [facility.requiresHeatSource, facility.kind === 'inventory' ? undefined : facility.blockSpec]
        .filter((s): s is string => !!s).map(normalize);
      const required = ingredients.length + stations.length + Number(!!facility.toolSpec);
      if (end - nodes.length < required) throw new Error('Invalid recipe budget reservation');
      const craft = ['minecraft:crafting', 'minecraft:crafting_shaped', 'minecraft:crafting_shapeless', 'mekanism:mek_data'].includes(recipeType);
      action.kind = craft ? 'craft' : facility.kind === 'world_interact' ? 'interact' : 'process';
      action.recipeRef = recipe.recipeRef;
      action.stationSpec = facility.blockSpec;
      action.title = recipeType + ' → ' + target + ' ×' + remaining;
      if (craft || recipeType === 'minecraft:smelting') {
        action.checks = [{ kind: craft ? 'crafted_at_least' : 'smelted_at_least', item: target, count: remaining }];
      }
      const batches = Math.ceil(remaining / output);
      let reserved = required;
      const nextLimit = () => end - (reserved -= 1);
      for (const block of stations) station(action, block, depth + 1, nextLimit(), next, branch);
      if (facility.toolSpec) acquire(action, normalize(facility.toolSpec), 1, depth + 1, nextLimit(), next, new Map(branch));
      for (const input of ingredients) {
        const coalFuel = recipe.revision === 'sim-smelting-v1' && input.spec === '#minecraft:coals';
        const quantity = input.count * (input.consumed === false ? 1 : coalFuel ? Math.ceil(batches / 8) : batches);
        const name = normalize(input.spec);
        const available = nextLimit();
        // Share expansion space among a mod recipe's siblings so a recursive
        // recycling branch cannot exhaust the entire frontier.
        const cap = recipe.recipeId && reserved
          ? Math.min(available, nodes.length + Math.max(9, 1 + Math.ceil((available - nodes.length - 1) / (reserved + 1))))
          : available;
        if (input.kind && input.kind !== 'item') {
          const leaf = add(action, 'acquire', name, quantity);
          leaf.resourceKind = input.kind;
          delete leaf.checks;
        } else {
          acquire(action, name, quantity, depth + 1, cap, next, input.consumed === false ? new Map(branch) : branch);
        }
      }
    });
    return node;
  }
  const root = acquire(undefined, normalize(targetSpec), count, 0, maxNodes, [], stock);
  return validateTaskDag({ rootId: root.id, nodes });
}

const verdict = z.union([z.boolean(), z.literal('unknown')]);
const reconcileOptions = z.strictObject({
  tagRegistry: z.instanceof(TagRegistry).optional(),
  inventory: z.array(stack).optional(), nearbyStations: z.array(resourceIdSchema).optional(),
  receipts: z.object({ crafts: z.array(stack).optional(), smelts: z.array(stack).optional() }).optional(),
  checkResults: z.record(id, verdict).optional(),
  markStatus: taskDagPatchSchema.shape.markStatus,
});
export type ReconcileTaskDagOptions = z.input<typeof reconcileOptions> & {
  evaluateCheck?: (check: GoalCheck, node: TaskDagNode) => boolean | 'unknown';
};

function evidence(options: ReconcileTaskDagOptions) {
  const { evaluateCheck, ...rest } = options;
  const { tagRegistry: tags = DEFAULT_TAG_REGISTRY, inventory, nearbyStations, receipts, checkResults } = reconcileOptions.parse(rest);
  return (node: TaskDagNode): boolean => {
    if (checkResults && Object.hasOwn(checkResults, node.id)) return checkResults[node.id] === true;
    return !!node.checks?.length && node.checks.every(check => {
      const result = evaluateCheck?.(check, node);
      if (result !== undefined && result !== 'unknown') return result === true;
      if (check.kind === 'block_nearby') return nearbyStations?.some(b => tags.matchesBlock(b, check.name));
      if (check.kind === 'inventory_at_least' || check.kind === 'inventory_at_most'
          || check.kind === 'crafted_at_least' || check.kind === 'smelted_at_least') {
        const stacks = check.kind === 'crafted_at_least' ? receipts?.crafts
          : check.kind === 'smelted_at_least' ? receipts?.smelts : inventory;
        if (!stacks) return false;
        const total = stacks.reduce((sum, s) => sum + (tags.matchesItem(s.item, check.item) ? s.count : 0), 0);
        return check.kind === 'inventory_at_most' ? total <= check.count : total >= check.count;
      }
      return false;
    });
  };
}

const satisfied = (n: TaskDagNode) => n.status === 'done' || n.status === 'skipped';
const unavailable = (n: TaskDagNode) => n.status === 'blocked' || n.status === 'pruned';
const priority = (a: TaskDagNode, b: TaskDagNode) => (b.priority ?? 0) - (a.priority ?? 0);

export function reconcileTaskDag(input: TaskDag, options: ReconcileTaskDagOptions = {}): TaskDag {
  const dag = validateTaskDag(input);
  const index = new Map(dag.nodes.map(n => [n.id, n]));
  const verified = evidence(options);
  for (const change of [options.markStatus ?? []].flat()) mark(index, change);
  const root = index.get(dag.rootId)!;
  const children = (n: TaskDagNode) => n.dependsOn.map(key => index.get(key)!);
  const fallbacks = dag.recentFallbacks ?? [];
  const previous = new Set(dag.nodes.filter(n => n.status === 'active').map(n => n.id));
  // A single aggregate receipt cannot certify every alternative producing
  // the same item. Only the selected producer may claim that evidence.
  const inactive = new Set<string>(), selected = new Set<string>();
  for (const parent of dag.nodes) {
    if (parent.combinator !== 'or') continue;
    const choices = children(parent).sort(priority);
    const choice = choices.find(n => n.id === parent.selected && !unavailable(n))
      ?? choices.find(n => previous.has(n.id) && !unavailable(n))
      ?? choices.find(n => !unavailable(n) && n.status !== 'skipped');
    for (const child of choices) {
      if (child === choice) selected.add(child.id);
      else if (child.resourceSpec === parent.resourceSpec && child.resourceSpec) inactive.add(child.id);
    }
  }
  const candidates = new Set<TaskDagNode>();
  const prune = new Set<TaskDagNode>();
  const edges = new Map<TaskDagNode, TaskDagNode[]>();
  for (const node of postorder(dag)) {
    const deps = children(node);
    if (deps.some(n => previous.has(n.id))) previous.add(node.id);
    if (node.blockedBy) {
      node.status = 'pending';
      delete node.blockedBy;
      delete node.failureReason;
    }
    if (node.status === 'pruned' || node.status === 'skipped') continue;
    const acceptsEvidence = !inactive.has(node.id) || selected.has(node.id) || options.checkResults?.[node.id] === true;
    if (node.status !== 'done' && acceptsEvidence && verified(node)) {
      node.status = 'done';
      delete node.failureReason;
    }
    if (node.status === 'blocked') continue;
    if (node.combinator === 'or') {
      const winner = deps.find(n => n.status === 'done');
      if (winner || node.status === 'done') {
        node.status = 'done';
        for (const dep of deps) if (dep !== winner) prune.add(dep);
        delete node.selected;
        continue;
      }
      const ordered = deps.sort(priority);
      const old = ordered.find(d => d.id === node.selected) ?? ordered.find(d => previous.has(d.id)) ?? ordered[0];
      const viable = (n: TaskDagNode) => !unavailable(n) && n.status !== 'skipped';
      const chosen = viable(old) ? old : ordered.find(viable);
      if (chosen) {
        if (chosen !== old && old.status === 'blocked') fallbacks.push({ parent: node.id, from: old.id, to: chosen.id });
        node.selected = chosen.id;
        node.status = 'pending';
        edges.set(node, [chosen]);
        continue;
      }
    } else if (node.status === 'done') continue;

    const blocker = deps.find(unavailable) ?? (node.combinator === 'or' ? deps[0] : undefined);
    if (blocker) {
      node.status = 'blocked';
      node.blockedBy = blocker.id;
      node.failureReason = ('Dependency ' + blocker.id + ': ' + (blocker.failureReason ?? blocker.status)).slice(0, 512);
    } else {
      node.status = 'pending';
      if (deps.every(satisfied)) candidates.add(node);
      else edges.set(node, deps);
    }
  }

  // Mark reachable nodes before pruning: a losing subtree can have shared prerequisites.
  const keep = new Set<TaskDagNode>();
  function protect(n: TaskDagNode) {
    if (keep.has(n) || n.status === 'pruned') return;
    keep.add(n);
    if (n.combinator !== 'or' || n.status !== 'done') children(n).forEach(protect);
  }
  protect(root);
  for (const n of prune) {
    if (keep.has(n) || satisfied(n) || n.status === 'blocked' || previous.has(n.id) || n.attempts) continue;
    n.status = 'pruned';
    for (const dep of children(n)) prune.add(dep);
  }

  const visited = new Set<TaskDagNode>(), frontier: TaskDagNode[] = [];
  function walk(n: TaskDagNode) {
    if (visited.has(n) || unavailable(n) || satisfied(n)) return;
    visited.add(n);
    if (candidates.has(n)) { n.status = 'ready'; frontier.push(n); }
    else edges.get(n)?.forEach(walk);
  }
  walk(root);
  frontier.sort((a, b) => priority(a, b) || Number(previous.has(b.id)) - Number(previous.has(a.id)));
  if (frontier.length) frontier[0].status = 'active';
  if (fallbacks.length) dag.recentFallbacks = fallbacks.slice(-8);
  return dag;
}

export function projectDagFrontier(input: TaskDag, maxBytes = 900) {
  const dag = validateTaskDag(input);
  const { rootId, nodes } = dag;
  const compact = (node: TaskDagNode) => ({
    id: node.id, kind: node.kind, title: node.title, resourceSpec: node.resourceSpec, targetCount: node.targetCount,
  });
  const active = nodes.find(n => n.status === 'active');
  const total = (status: TaskDagNodeStatus) => nodes.filter(n => n.status === status).length;
  const projection = {
    rootId, summary: { total: nodes.length, done: total('done'), ready: total('ready'), blocked: total('blocked'), pruned: total('pruned') },
    active: active ? compact(active) : null,
    readyFrontier: nodes.filter(n => n.status === 'ready').sort(priority).slice(0, 4).map(compact),
    recentFallbacks: dag.recentFallbacks?.slice(-2) ?? [],
    blockedReasons: nodes.filter(n => n.status === 'blocked' && n.failureReason)
      .sort((a, b) => Number(!!a.blockedBy) - Number(!!b.blockedBy)).slice(0, 3)
      .map(n => ({ id: n.id, reason: n.failureReason!.slice(0, 72) })),
  };
  const over = () => Buffer.byteLength(JSON.stringify(projection)) > maxBytes;
  if (!Number.isSafeInteger(maxBytes)) throw new RangeError('Invalid byte budget');
  if (over()) {
    for (const node of [...projection.readyFrontier, projection.active]) {
      if (node) node.title = node.resourceSpec ? '' : [...node.title].slice(0, 16).join('');
    }
  }
  while (over() && projection.blockedReasons.length > 1) projection.blockedReasons.pop();
  while (over() && projection.recentFallbacks.length > 1) projection.recentFallbacks.shift();
  while (over() && projection.readyFrontier.length) projection.readyFrontier.pop();
  if (over()) projection.blockedReasons.length = 0;
  if (over()) projection.recentFallbacks.length = 0;
  if (over()) throw new RangeError('Budget cannot fit DAG root, summary and active node');
  return projection;
}

/** The old strict milestone schema has no OR, recipe or pruning fields.
 * Keep its JSON shape intact. Persist sourceDag separately for V4 round trips. */
export type MilestoneProjection = GoalMilestone[] & { readonly sourceDag: TaskDag };

export function milestonesToTaskDag(
  milestones: readonly GoalMilestone[] & { readonly sourceDag?: TaskDag },
  sourceDag = milestones.sourceDag,
): TaskDag {
  if (sourceDag) {
    const dag = validateTaskDag(sourceDag);
    const prior = legacyView(dag);
    if (milestones.length !== prior.length) throw new Error('Milestones do not match source DAG');
    const index = new Map(dag.nodes.map(n => [n.id, n]));
    milestones.forEach((value, i) => {
      const m = milestoneSchema.parse(value);
      if (m.id !== prior[i].id) throw new Error('Mismatched milestone id: ' + m.id);
      const original = index.get(m.id)!;
      const status = m.status === prior[i].status ? original.status : m.status;
      const dependsOn = JSON.stringify(m.dependsOn) === JSON.stringify(prior[i].dependsOn) ? original.dependsOn : m.dependsOn;
      Object.assign(original, m, { status, dependsOn });
    });
    return validateTaskDag(dag);
  }
  const nodes: TaskDagNode[] = milestones.map(m => ({ ...milestoneSchema.parse(m), kind: 'goal', combinator: 'and' }));
  const dependencies = new Set(nodes.flatMap(n => n.dependsOn));
  const roots = nodes.filter(n => !dependencies.has(n.id));
  if (roots.length === 1) return validateTaskDag({ rootId: roots[0].id, nodes });
  let rootId = 'milestones';
  while (nodes.some(n => n.id === rootId)) rootId += '_';
  nodes.push({ id: rootId, title: '里程碑汇总', kind: 'verify', combinator: 'and',
    dependsOn: roots.map(n => n.id), status: 'pending', attempts: 0 });
  return validateTaskDag({ rootId, nodes, milestoneRoot: true });
}

function legacyView(dag: TaskDag): GoalMilestone[] {
  return dag.nodes.filter(n => !(dag.milestoneRoot && n.id === dag.rootId))
    .map(n => {
      const status = n.status === 'ready' ? 'pending' : n.status === 'pruned' ? 'skipped' : n.status;
      const legacy = Object.fromEntries(Object.entries(n).filter(([key]) => Object.hasOwn(milestoneSchema.shape, key)));
      // A legacy consumer can follow only the currently selected OR route.
      const dependsOn = n.combinator === 'or' ? [n.selected ?? n.dependsOn[0]] : n.dependsOn;
      return milestoneSchema.parse({ ...legacy, status, dependsOn: dependsOn.slice(0, 8) });
    });
}

export function taskDagToMilestones(input: TaskDag): MilestoneProjection {
  const sourceDag = validateTaskDag(input);
  const view = legacyView(sourceDag);
  return Object.defineProperty(view, 'sourceDag', { value: sourceDag }) as MilestoneProjection;
}
