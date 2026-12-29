import type { z } from 'zod';
import type { Context } from '../../executor.js';
import type { SkillContext, SkillRegistry, SkillRunResult } from '../../skill-runtime.js';
import type { GenericWindowState, ModBridgeClient } from '../bridge-protocol.js';
import type { CompositeRecipeProvider, UniversalRecipe } from '../recipe-graph.js';
import { allocateIngredients, matchingTool } from '../recipe-matching.js';
import { isTagSpec, shortResourceId } from '../resource-id.js';
import { fdCookPotParams, fdCutBoardParams } from './farmers-delight-params.js';

const board = 'farmersdelight:cutting_board', pot = 'farmersdelight:cooking_pot';
const cut = 'farmersdelight:cutting', cook = 'farmersdelight:cooking';
type Position = { x: number; y: number; z: number };
type Block = { name: string; position: Position; known?: boolean; properties?: { lit?: boolean | string } };
type Stack = { item: string; count: number };
type Slot = GenericWindowState['slots'][number];
type Session = {
  loadedMods: readonly string[];
  recipeProvider: CompositeRecipeProvider;
  modBridge?: ModBridgeClient;
  syncPotInventory?: (item: string, expected: number, check: () => void, lease: Context) => Promise<void>;
  currentPotWindowId?: () => number | undefined;
};
type Port = Session & { modBridge: ModBridgeClient };

function blocked(code: string, message: string): SkillRunResult {
  return { status: 'blocked', reason: code, error: { code, message } };
}

function inspect(ctx: SkillContext, position: Position) {
  return ctx.query<Block>({ type: 'inspect_block', position });
}

function locate(ctx: SkillContext, name: string, radius: number, position?: Position) {
  if (position) {
    const b = inspect(ctx, position);
    return b.known !== false && b.name === name ? position : undefined;
  }
  return ctx.query<{ blocks: Block[] }>({ type: 'find_blocks', names: [name], radius, limit: 16 })
    .blocks.find(b => b.known !== false && b.name === name)?.position;
}

function heated(ctx: SkillContext, graph: CompositeRecipeProvider, position: Position, heat: string) {
  const tags = graph.tagRegistry;
  let below = inspect(ctx, { ...position, y: position.y - 1 });
  if (below.known !== false && below.name && tags.matchesBlock(below.name, '#farmersdelight:heat_conductors')) {
    below = inspect(ctx, { ...position, y: position.y - 2 });
  }
  return below.known !== false && below.name && tags.matchesBlock(below.name, heat)
    && below.properties?.lit !== false && below.properties?.lit !== 'false';
}

// One action receipt covers the entire leased operation. In-flight mutations
// settle before lease release, even when cancellation stops the next step.
async function leased(ctx: SkillContext, bridge: ModBridgeClient, id: string, work: (check: () => void, lease: Context) => Promise<unknown>): Promise<SkillRunResult> {
  if (!ctx.executeBridge) return blocked('NO_EXECUTOR', '需要当前 Bot 的执行器');
  const action = await ctx.executeBridge(id, async lease => {
    try {
      return await work(() => { ctx.check(); lease.check(); }, lease);
    } finally {
      await bridge.settleWrites();
    }
  });
  if (action.status !== 'succeeded') {
    return { status: action.status === 'cancelled' ? 'cancelled' : 'failed',
      error: { code: action.error?.code ?? action.status, message: action.error?.message ?? action.status, actionStatus: action.status } };
  }
  return { status: 'succeeded', output: action.data };
}

function total(stacks: Stack[], name: string) {
  return stacks.reduce((n, s) => n + (shortResourceId(s.item) === shortResourceId(name) ? s.count : 0), 0);
}

async function cutBoard(p: z.infer<typeof fdCutBoardParams>, ctx: SkillContext, port: Port) {
  const { recipeProvider: graph, modBridge: bridge } = port, tags = graph.tagRegistry;
  const { inventory, dimension } = ctx.query<{ inventory: { name: string; count: number }[]; dimension?: string }>({ type: 'snapshot' });
  const stock = inventory.map(i => ({ item: i.name, count: i.count }));
  const inputs = [...new Set(inventory.filter(i => tags.matchesItem(i.name, p.input)).map(i => shortResourceId(i.name)))]
    .filter(name => total(stock, name) >= p.count);
  if (!inputs.length) return blocked('MISSING_INPUT', '背包缺少足量切菜原料');
  const choices = inputs.flatMap(input => graph.matchingInput(cut, input).map(recipe => ({
    input, recipe, tool: inventory.find(i => i.count > 0 && matchingTool(tags, i.name, recipe))?.name,
  })));
  if (!choices.length) return blocked('NO_CUTTING_RECIPE', '没有匹配的切菜板配方');
  const choice = choices.find(c => c.tool);
  if (!choice?.tool) return blocked('MISSING_TOOL', '需要工具 ' + choices[0].recipe.station.toolSpec);
  const { input, recipe, tool } = choice;
  const position = locate(ctx, board, p.searchRadius, p.boardPosition);
  if (!position) return blocked('CUTTING_BOARD_REQUIRED', '未观测到切菜板');
  return leased(ctx, bridge, 'fd_cut_board', async (check, lease) => {
    const inventoryDelta: Stack[] = [], spawnedDrops: Stack[] = [];
    const face = { position, dimension, face: 'up' as const };
    for (let i = 0; i < p.count; i++) {
      check();
      const placed = await bridge.interactFace({ ...face, heldItem: input }, lease.signal);
      if (placed.blockBefore.name !== board || placed.blockBefore.item || placed.blockAfter.name !== board
        || !placed.blockAfter.item || !tags.matchesItem(placed.blockAfter.item, input)
        || total(placed.inventoryDelta, input) !== -1) throw Error('BOARD_PLACEMENT_UNVERIFIED');
      inventoryDelta.push(...placed.inventoryDelta);
      check();
      const result = await bridge.interactFace({ ...face, heldItem: tool }, lease.signal);
      if (result.blockBefore.name !== board || !result.blockBefore.item || !tags.matchesItem(result.blockBefore.item, input)
        || result.blockAfter.name !== board || result.blockAfter.item) throw Error('BOARD_CUT_UNVERIFIED');
      inventoryDelta.push(...result.inventoryDelta);
      spawnedDrops.push(...result.spawnedDrops);
      const actual = [...result.inventoryDelta, ...result.spawnedDrops];
      if (!recipe.outputs.some(o => total(actual, o.item) > 0)
        || recipe.outputs.some(o => (o.chance ?? 1) === 1 && total(actual, o.item) < o.count)) throw Error('CUT_OUTPUT_UNVERIFIED');
      ctx.report('切菜板已加工', { completed: i + 1, inventoryDelta: result.inventoryDelta, spawnedDrops: result.spawnedDrops });
    }
    const item = recipe.outputs[0].item, gained = total(inventoryDelta, item);
    return { item, gained, evidence: gained > 0 ? 'inventory_delta' : 'spawned_drops', inventoryDelta, spawnedDrops };
  });
}

function players(window: GenericWindowState) {
  return window.slots.flatMap(s => s.role === 'player' && s.item ? [{ ...s.item, slot: s.slot }] : []);
}

type PotCleanup = {
  windowId?: number;
  pickupFrom?: number;
  cursorKnownEmpty: boolean;
};

async function cleanupPot(bridge: ModBridgeClient, state: PotCleanup, observedId?: () => number | undefined) {
  // The last click (or even the opening interaction) may have completed after
  // the task was cancelled. Observe its effect before issuing compensating writes.
  await bridge.settleWrites();
  const timeout = () => AbortSignal.timeout(1500);
  let id = state.windowId;
  try {
    if (id === undefined || !state.cursorKnownEmpty) {
      const current = await bridge.inspectWindow(id === undefined ? {} : { windowId: id }, timeout());
      if (current.menuType !== pot || (id !== undefined && current.windowId !== id)) throw Error('WINDOW_CHANGED');
      id = current.windowId;
      if (current.cursor) {
        const empty = current.slots.filter(s => s.role === 'player' && !s.item);
        const destination = empty.find(s => s.slot === state.pickupFrom) ?? empty[0];
        if (!destination) throw Error('NO_FREE_CURSOR_RETURN_SLOT');
        const restored = await bridge.clickWindow({ windowId: id, slot: destination.slot, button: 'left' }, timeout());
        const stack = restored.slots.find(s => s.slot === destination.slot && s.role === 'player')?.item;
        if (restored.windowId !== id || restored.menuType !== pot || restored.cursor || !stack
          || stack.item !== current.cursor.item || stack.count !== current.cursor.count) throw Error('CURSOR_RETURN_UNVERIFIED');
      }
    }
  } finally {
    await bridge.settleWrites();
    // v1 requires an explicit ID. Never guess it or close a different menu.
    id ??= observedId?.();
    if (id === undefined) throw Error('POT_WINDOW_ID_UNAVAILABLE');
    if (!(await bridge.closeWindow(id, timeout())).closed) throw Error('WINDOW_CLOSE_UNVERIFIED');
  }
}

async function cookPot(p: z.infer<typeof fdCookPotParams>, ctx: SkillContext, port: Port): Promise<SkillRunResult> {
  const { recipeProvider: graph, modBridge: bridge } = port;
  const recipe = graph.lookup(p.output).find(r => r.recipeType === cook
    && graph.tagRegistry.matchesItem(r.outputs[0].item, p.output));
  if (!recipe) {
    const alt = graph.lookup(p.output)[0];
    if (alt) {
      const station = isTagSpec(alt.station.blockSpec) ? alt.station.blockSpec : shortResourceId(alt.station.blockSpec);
      const hint = alt.recipeType === 'minecraft:crafting' || station === 'crafting_table' || alt.station.kind === 'inventory'
        ? '请改用 craft_item 在工作台合成'
        : alt.recipeType === cut
          ? '请改用 fd_cut_board 在切菜板加工'
          : `请在 ${station} 制作`;
      const ings = alt.ingredients.map(i => {
        const spec = isTagSpec(i.spec)
          ? (() => { const m = graph.tagRegistry.expandSpec('item', i.spec); return m.length === 1 ? m[0]! : i.spec; })()
          : shortResourceId(i.spec);
        return `${spec}×${i.count}`;
      }).join('、');
      return blocked('NO_COOKING_RECIPE', `${p.output} 不是厨锅配方；${hint}，所需原料：${ings}`);
    }
    return blocked('NO_COOKING_RECIPE', '没有匹配的厨锅配方');
  }
  const position = locate(ctx, pot, p.searchRadius, p.potPosition);
  if (!position) return blocked('COOKING_POT_REQUIRED', '未观测到厨锅');
  const heat = recipe.station.requiresHeatSource ?? '#farmersdelight:heat_sources';
  if (!heated(ctx, graph, position, heat)) return blocked('HEAT_SOURCE_REQUIRED', '厨锅下方需要可用热源');
  const { dimension, inventory } = ctx.query<{ dimension?: string; inventory: { name: string; count: number }[] }>({ type: 'snapshot' });
  const batches = Math.ceil(p.count / recipe.outputs[0].count);
  const stacks = inventory.map(i => ({ item: i.name, count: i.count }));
  if (!allocateIngredients(graph.tagRegistry, recipe.ingredients.filter(i => !i.role), stacks, batches)) {
    return blocked('MISSING_INPUT', '缺少厨锅原料');
  }
  if (!allocateIngredients(graph.tagRegistry, recipe.ingredients, stacks, batches)) {
    return blocked('MISSING_CONTAINER', '缺少盛装容器 ' + recipe.ingredients.find(i => i.role)?.spec);
  }
  return leased(ctx, bridge, 'fd_cook_pot', async (check, lease) => {
    check();
    const cleanup: PotCleanup = { cursorKnownEmpty: false };
    let cooked: Awaited<ReturnType<typeof serve>>;
    try {
      const open = await bridge.interactFace({ position, dimension, face: 'up', heldItem: null }, lease.signal);
      if (open.blockAfter.name !== pot) throw Error('WRONG_POT');
      cleanup.windowId = open.windowId;
      check();
      const window = await bridge.inspectWindow(open.windowId === undefined ? {} : { windowId: open.windowId }, lease.signal);
      if (window.menuType !== pot || (open.windowId !== undefined && open.windowId !== window.windowId)) throw Error('WRONG_MENU');
      cleanup.windowId = window.windowId;
      cleanup.cursorKnownEmpty = window.cursor === null;
      cooked = await serve(window, bridge, graph, recipe, batches, check, lease, cleanup);
    } finally {
      await cleanupPot(bridge, cleanup, port.currentPotWindowId);
    }
    check();
    await port.syncPotInventory?.(cooked.item, total(stacks, cooked.item) + cooked.gained, check, lease);
    check();
    return cooked;
  });
}

async function serve(window: GenericWindowState, bridge: ModBridgeClient, graph: CompositeRecipeProvider,
  recipe: UniversalRecipe, batches: number, check: () => void, lease: Context, cleanup: PotCleanup) {
  const { windowId } = window, product = recipe.outputs[0];
  const accept = (next: GenericWindowState) => {
    if (next.windowId !== windowId || next.menuType !== pot) throw Error('WINDOW_CHANGED');
    window = next;
    cleanup.cursorKnownEmpty = next.cursor === null;
  };
  const click = async (slot: number, button: 'left' | 'right' = 'left', shift = false) => {
    check();
    cleanup.cursorKnownEmpty = false;
    accept(await bridge.clickWindow({ windowId, slot, button, shift }, lease.signal));
    return window.cursor;
  };
  const destinations: Slot['role'][] = recipe.ingredients.flatMap(i => Array(i.count).fill(i.role ?? 'input'));
  const stock = () => total(players(window), product.item);
  const initial = stock();
  const outputs = window.slots.filter(s => s.role === 'output');
  // FD slot 6 is a read-only preview. Slot 8 is the actual served stack.
  const output = outputs.length === 1 ? outputs[0] : outputs.find(s => s.slot === 8);
  if (!output) throw Error('NO_OUTPUT_SLOT');
  for (let batch = 0; batch < batches; batch++) {
    check();
    if (window.cursor || window.slots.some(s => s.role !== 'player' && s.item)) throw Error('POT_OCCUPIED');
    const plan = allocateIngredients(graph.tagRegistry, recipe.ingredients, players(window), batches - batch);
    if (!plan) throw Error('WINDOW_INVENTORY_MISMATCH');
    const used = new Set<number>();
    for (const [i, role] of destinations.entries()) {
      const source = plan[i];
      const dest = window.slots.find(s => s.role === role && !s.item && !used.has(s.slot));
      if (!dest) throw Error('NO_FREE_' + role.toUpperCase() + '_SLOT');
      used.add(dest.slot);
      // Set before dispatch: pickup may succeed remotely even if its reply is lost.
      cleanup.pickupFrom = source.slot;
      const cursor = await click(source.slot);
      if (!cursor || !graph.tagRegistry.matchesItem(cursor.item, source.item)) throw Error('PICKUP_UNVERIFIED');
      const remaining = await click(dest.slot, 'right');
      if ((remaining?.count ?? 0) !== cursor.count - 1) throw Error('DEPOSIT_UNVERIFIED');
      if (remaining && await click(source.slot)) throw Error('CURSOR_OCCUPIED');
      cleanup.pickupFrom = undefined;
    }
    const deadline = Date.now() + (recipe.cookingtime ?? 200) * 50 + 5000;
    while (true) {
      check();
      const served = window.slots.find(s => s.slot === output.slot && s.role === 'output')?.item;
      if (served) {
        if (!graph.tagRegistry.matchesItem(served.item, product.item) || served.count !== product.count) throw Error('WRONG_OUTPUT');
        break;
      }
      if (Date.now() >= deadline) throw Error('COOK_TIMEOUT');
      await lease.sleep(200);
      check();
      accept(await bridge.inspectWindow({ windowId }, lease.signal));
    }
    const before = stock();
    await click(output.slot, 'left', true);
    if (window.cursor || window.slots.find(s => s.slot === output.slot)?.item || stock() - before !== product.count) {
      throw Error('OUTPUT_DELTA_UNVERIFIED');
    }
  }
  const gained = stock() - initial;
  if (gained !== batches * product.count) throw Error('TOTAL_DELTA_UNVERIFIED');
  return { item: product.item, gained, evidence: 'inventory_delta', windowId };
}

export function registerFarmersDelightSkills(registry: SkillRegistry, session: Session): SkillRegistry {
  if (!session.loadedMods.includes('farmersdelight') || !session.modBridge) return registry;
  const port = { ...session, modBridge: session.modBridge };
  const base = { supportedVersions: ['1.21.1'], risk: 'low' as const, requiredCapabilities: [], idempotent: false };
  return registry.register({ ...base, id: 'fd_cut_board', description: '切菜板加工指定原料，需对应工具，掉落未必入包',
    inputSchema: fdCutBoardParams, run: (p, ctx) => cutBoard(p, ctx, port) })
    .register({ ...base, id: 'fd_cook_pot', description: '用加热厨锅烹制指定成品，按实际入包数量验收',
      inputSchema: fdCookPotParams, run: (p, ctx) => cookPot(p, ctx, port) });
}
