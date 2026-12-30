import type { z } from 'zod';
import type { Context } from '../../executor.js';
import { SkillRunError, type SkillContext, type SkillRegistry, type SkillRunResult } from '../../skill-runtime.js';
import type { GenericWindowState, ModBridgeClient } from '../bridge-protocol.js';
import type { CompositeRecipeProvider } from '../recipe-graph.js';
import { isTagSpec, shortResourceId } from '../resource-id.js';
import { mekMetallurgicInfuseParams } from './mekanism-params.js';

const INFUSER = 'mekanism:metallurgic_infuser';
const INFUSE = 'mekanism:metallurgic_infusing';

type Position = { x: number; y: number; z: number };
type Block = { name: string; position: Position; known?: boolean; ref?: string };
type Stack = { item: string; count: number };
type Slot = GenericWindowState['slots'][number];
type Snapshot = {
  dimension?: string;
  position?: Position;
  inventory: { name: string; count: number }[];
};

type Session = {
  loadedMods: readonly string[];
  recipeProvider: CompositeRecipeProvider;
  modBridge?: ModBridgeClient;
  syncMekInventory?: (item: string, expected: number, check: () => void, lease: Context) => Promise<void>;
  currentMekWindowId?: () => number | undefined;
};
type Port = Session & { modBridge: ModBridgeClient };

const enrichedCatalysts: Record<string, string> = {
  '#c:dusts/redstone': 'mekanism:enriched_redstone',
  '#minecraft:coals': 'mekanism:enriched_carbon',
  '#c:dusts/diamond': 'mekanism:enriched_diamond',
  '#c:dusts/refined_obsidian': 'mekanism:enriched_refined_obsidian',
  '#c:dusts/gold': 'mekanism:enriched_gold',
  '#c:dusts/tin': 'mekanism:enriched_tin',
};

function blocked(code: string, message: string): SkillRunResult {
  return { status: 'blocked', reason: code, error: { code, message } };
}

function inspect(ctx: SkillContext, position: Position) {
  return ctx.query<Block>({ type: 'inspect_block', position });
}

function total(stacks: readonly Stack[], name: string) {
  return stacks.reduce((n, s) =>
    n + (shortResourceId(s.item) === shortResourceId(name) ? s.count : 0), 0);
}

function sameItem(a: string, b: string) {
  return shortResourceId(a) === shortResourceId(b);
}

function describeSpec(tags: CompositeRecipeProvider['tagRegistry'], spec: string) {
  if (!isTagSpec(spec)) return shortResourceId(spec);
  const members = tags.expandSpec('item', spec);
  return members.length === 1 ? members[0]! : spec;
}

function concreteItem(
  tags: CompositeRecipeProvider['tagRegistry'],
  stacks: readonly Stack[],
  spec: string,
  needed: number,
  exclude?: string,
) {
  const names = new Set<string>();
  for (const stack of stacks) {
    if (stack.count <= 0) continue;
    if (!tags.matchesItem(stack.item, spec)) continue;
    if (exclude && tags.matchesItem(stack.item, exclude)) continue;
    names.add(shortResourceId(stack.item));
  }
  return [...names].sort().find(name => total(stacks, name) >= needed);
}

function isHardFailure(error: unknown) {
  return error instanceof SkillRunError && (
    error.code === 'CANCELLED'
    || error.code === 'DEADLINE_EXCEEDED'
    || error.code === 'SKILL_ACTION_LIMIT'
    || error.code === 'SKILL_ACTION_BUDGET'
    || error.code === 'SKILL_OPERATION_FORBIDDEN'
    || error.actionStatus === 'busy'
  );
}

function distance(a: Position, b: Position) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function eyeDistanceToBlock(player: Position, block: Position) {
  return Math.hypot(player.x - (block.x + 0.5), player.y - (block.y + 0.5), player.z - (block.z + 0.5));
}

function isInfuserMenu(window: GenericWindowState) {
  return window.menuType === INFUSER;
}

async function navigateToPosition(ctx: SkillContext, position: Position, range: number, timeoutMs: number) {
  const registered = ctx.query<{ target?: { ref?: string } }>({
    type: 'register_position',
    position: { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) },
  });
  const ref = registered?.target?.ref;
  if (!ref) throw new SkillRunError('POSITION_NOT_OBSERVED', '无法登记目标坐标引用');
  await ctx.execute({ type: 'operate', operation: { type: 'navigate', targetRef: ref, range } }, { timeoutMs });
}

function locateInfuser(ctx: SkillContext, radius: number, position?: Position): Position | undefined {
  if (position) {
    const block = inspect(ctx, position);
    return block.known !== false && block.name === INFUSER ? position : undefined;
  }
  return ctx.query<{ blocks: Block[] }>({ type: 'find_blocks', names: [INFUSER], radius, limit: 16 })
    .blocks.find(b => b.known !== false && b.name === INFUSER)?.position;
}

function placementTargets(ctx: SkillContext, from: Position | undefined, radius: number) {
  const observed = ctx.query<{ targets?: Array<{ kind?: string; ref?: string; position?: Position }> }>({
    type: 'observe_targets', placements: true, radius, limit: 12,
  });
  return (observed.targets ?? [])
    .filter((t): t is { kind: 'placement'; ref: string; position: Position } =>
      t.kind === 'placement' && Boolean(t.ref) && Boolean(t.position))
    .sort((a, b) => (from ? distance(from, a.position) - distance(from, b.position) : 0));
}

async function stepAsideIfStandingOn(ctx: SkillContext, before: Position, target: Position) {
  const current = ctx.query<Snapshot>({ type: 'snapshot', radius: 8 });
  const player = current.position ?? before;
  const feet = { x: Math.floor(player.x), y: Math.floor(player.y), z: Math.floor(player.z) };
  if (feet.x !== Math.floor(target.x) || feet.y !== Math.floor(target.y) || feet.z !== Math.floor(target.z)) return;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    ctx.check();
    try {
      await navigateToPosition(ctx, { x: feet.x + dx, y: feet.y, z: feet.z + dz }, 1, 6_000);
      return;
    } catch (error) {
      if (isHardFailure(error)) throw error;
    }
  }
}

async function findOrPlaceInfuser(
  ctx: SkillContext,
  p: z.infer<typeof mekMetallurgicInfuseParams>,
): Promise<{ position: Position; placed: boolean } | { blocked: SkillRunResult }> {
  const found = locateInfuser(ctx, p.searchRadius, p.infuserPosition);
  if (found) return { position: found, placed: false };
  if (p.infuserPosition) {
    return { blocked: blocked('METALLURGIC_INFUSER_REQUIRED', '指定位置未观测到冶金灌注机') };
  }
  const snapshot = ctx.query<Snapshot>({ type: 'snapshot' });
  const stock = snapshot.inventory.map(i => ({ item: i.name, count: i.count }));
  if (total(stock, INFUSER) < 1) {
    return { blocked: blocked('METALLURGIC_INFUSER_REQUIRED',
      '未观测到冶金灌注机且背包中没有，请先用 craft_item 合成 mekanism:metallurgic_infuser') };
  }
  let from = snapshot.position;
  let spots = placementTargets(ctx, from, 4);
  if (!spots.length) {
    const wider = placementTargets(ctx, from, Math.max(10, p.searchRadius));
    for (const spot of wider.slice(0, 3)) {
      ctx.check();
      try {
        ctx.report('移动到附近可放置冶金灌注机的平地', { position: spot.position });
        await navigateToPosition(ctx, spot.position, 2, 12_000);
        from = ctx.query<Snapshot>({ type: 'snapshot' }).position ?? from;
        spots = placementTargets(ctx, from, 4);
        if (spots.length) break;
      } catch (error) {
        if (isHardFailure(error)) throw error;
      }
    }
  }
  for (const candidate of spots.slice(0, 4)) {
    ctx.check();
    try {
      ctx.report('放置背包中的冶金灌注机', { position: candidate.position });
      if (from) await stepAsideIfStandingOn(ctx, from, candidate.position);
      else {
        const current = ctx.query<Snapshot>({ type: 'snapshot' });
        if (current.position) await stepAsideIfStandingOn(ctx, current.position, candidate.position);
      }
      ctx.check();
      await ctx.execute({
        type: 'operate', operation: { type: 'equip', item: INFUSER, destination: 'hand' },
      });
      ctx.check();
      await ctx.execute({
        type: 'operate', operation: { type: 'place', targetRef: candidate.ref, item: INFUSER, face: 'up' },
      });
      const placedBlock = inspect(ctx, candidate.position);
      if (placedBlock.known !== false && placedBlock.name === INFUSER) {
        return { position: candidate.position, placed: true };
      }
    } catch (error) {
      if (isHardFailure(error)) throw error;
    }
  }
  return { blocked: blocked('METALLURGIC_INFUSER_REQUIRED',
    '未能找到或放置冶金灌注机；请先确认背包中有 mekanism:metallurgic_infuser 并站在可放置的平地上') };
}

// One action receipt covers the entire leased operation. In-flight mutations
// settle before lease release, even when cancellation stops the next step.
async function leased(ctx: SkillContext, bridge: ModBridgeClient, id: string,
  work: (check: () => void, lease: Context) => Promise<unknown>): Promise<SkillRunResult> {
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

type InfuserCleanup = {
  windowId?: number;
  pickupFrom?: number;
  cursorKnownEmpty: boolean;
  opened: boolean;
};

function players(window: GenericWindowState) {
  return window.slots.flatMap(s => s.role === 'player' && s.item ? [{ ...s.item, slot: s.slot }] : []);
}

async function cleanupInfuser(
  bridge: ModBridgeClient,
  state: InfuserCleanup,
  observedId?: () => number | undefined,
) {
  await bridge.settleWrites();
  const timeout = () => AbortSignal.timeout(1500);
  let id = state.windowId;
  try {
    if (id === undefined || !state.cursorKnownEmpty) {
      let current: GenericWindowState | undefined;
      try {
        current = await bridge.inspectWindow(id === undefined ? {} : { windowId: id }, timeout());
      } catch (error) {
        // Nothing was observed as open; preserve the original failure instead of
        // masking it with "No matching open window".
        if (!state.opened && id === undefined) return;
        throw error;
      }
      if (!current) return;
      if (!isInfuserMenu(current) || (id !== undefined && current.windowId !== id)) throw Error('WINDOW_CHANGED');
      id = current.windowId;
      state.opened = true;
      if (current.cursor) {
        const empty = current.slots.filter(s => s.role === 'player' && !s.item);
        const destination = empty.find(s => s.slot === state.pickupFrom) ?? empty[0];
        if (!destination) throw Error('NO_FREE_CURSOR_RETURN_SLOT');
        const restored = await bridge.clickWindow({ windowId: id, slot: destination.slot, button: 'left' }, timeout());
        const stack = restored.slots.find(s => s.slot === destination.slot && s.role === 'player')?.item;
        if (restored.windowId !== id || !isInfuserMenu(restored) || restored.cursor || !stack
          || !sameItem(stack.item, current.cursor.item) || stack.count !== current.cursor.count) {
          throw Error('CURSOR_RETURN_UNVERIFIED');
        }
      }
    }
  } finally {
    await bridge.settleWrites();
    if (state.opened || id !== undefined) {
      // v1 requires an explicit ID. Never guess it or close a different menu.
      id ??= observedId?.();
      if (id === undefined) throw Error('INFUSER_WINDOW_ID_UNAVAILABLE');
      if (!(await bridge.closeWindow(id, timeout())).closed) throw Error('WINDOW_CLOSE_UNVERIFIED');
    }
  }
}

async function metallurgicInfuse(
  p: z.infer<typeof mekMetallurgicInfuseParams>,
  ctx: SkillContext,
  port: Port,
): Promise<SkillRunResult> {
  const { recipeProvider: graph, modBridge: bridge } = port;
  const tags = graph.tagRegistry;
  const recipe = graph.lookup(p.output).find(r => r.recipeType === INFUSE
    && tags.matchesItem(r.outputs[0].item, p.output));
  if (!recipe) {
    const alt = graph.lookup(p.output)[0];
    if (alt) {
      const station = isTagSpec(alt.station.blockSpec)
        ? alt.station.blockSpec : shortResourceId(alt.station.blockSpec);
      const craft = alt.recipeType === 'minecraft:crafting'
        || alt.recipeType === 'minecraft:crafting_shaped'
        || alt.recipeType === 'minecraft:crafting_shapeless'
        || alt.recipeType === 'mekanism:mek_data'
        || alt.station.kind === 'inventory' || station === 'crafting_table';
      const hint = craft
        ? '请改用 craft_item 在工作台合成'
        : alt.recipeType === 'farmersdelight:cooking'
          ? '请改用 fd_cook_pot 在厨锅烹制'
          : alt.recipeType === 'farmersdelight:cutting'
            ? '请改用 fd_cut_board 在切菜板加工'
            : `请在 ${station} 制作`;
      const ings = alt.ingredients.map(i => {
        const spec = isTagSpec(i.spec)
          ? (() => { const m = tags.expandSpec('item', i.spec); return m.length === 1 ? m[0]! : i.spec; })()
          : shortResourceId(i.spec);
        return `${spec}×${i.count}${i.role === 'catalyst' ? '(催化剂)' : ''}`;
      }).join('、');
      return blocked('NO_INFUSING_RECIPE', `${p.output} 不是冶金灌注配方；${hint}，所需原料：${ings}`);
    }
    return blocked('NO_INFUSING_RECIPE', '没有匹配的冶金灌注配方');
  }

  const stacks = ctx.query<Snapshot>({ type: 'snapshot' }).inventory.map(i => ({ item: i.name, count: i.count }));
  const product = recipe.outputs[0]!;
  const batches = Math.ceil(p.count / product.count);
  const mainIng = recipe.ingredients.find(i => !i.role);
  if (!mainIng) return blocked('NO_INFUSING_RECIPE', '冶金灌注配方缺少主原料');
  const mainNeed = mainIng.count * batches;
  const mainItem = concreteItem(tags, stacks, mainIng.spec, mainNeed, mainIng.exclude);
  if (!mainItem) {
    return blocked('MISSING_INPUT',
      `缺少冶金灌注主原料 ${describeSpec(tags, mainIng.spec)}×${mainNeed}`);
  }

  const catalystIng = recipe.ingredients.find(i => i.role === 'catalyst');
  let catalystPlan: { item: string; count: number } | undefined;
  if (catalystIng) {
    const needUnits = catalystIng.count * batches;
    const normal = concreteItem(tags, stacks, catalystIng.spec, needUnits, catalystIng.exclude);
    if (normal) {
      catalystPlan = { item: normal, count: needUnits };
    } else {
      const enriched = enrichedCatalysts[catalystIng.spec]
        ?? (isTagSpec(catalystIng.spec) ? undefined : enrichedCatalysts['#' + shortResourceId(catalystIng.spec)]);
      const enrichedNeed = Math.ceil(needUnits / 8);
      if (enriched && total(stacks, enriched) >= enrichedNeed) {
        catalystPlan = { item: enriched, count: enrichedNeed };
      } else {
        const label = describeSpec(tags, catalystIng.spec);
        const suffix = enriched ? `（或 ${enriched}×${enrichedNeed}，1 个可替代 8 个）` : '';
        return blocked('MISSING_INPUT',
          `缺少冶金灌注催化剂 ${label}×${needUnits}${suffix}`);
      }
    }
  }

  const redstoneItem = concreteItem(tags, stacks, '#c:dusts/redstone', 1) ?? 'redstone';
  const redstoneStock = total(stacks, redstoneItem) || total(stacks, 'redstone');
  let reservedRedstone = 0;
  if (sameItem(mainItem, 'redstone')) reservedRedstone += mainNeed;
  if (catalystPlan && sameItem(catalystPlan.item, 'redstone')) reservedRedstone += catalystPlan.count;
  const extraRedstone = Math.max(0, redstoneStock - reservedRedstone);
  // Mekanism 10.7 metallurgic_infuser uses 50 J/t × 200 t = 10,000 J per item,
  // and 1 redstone dust yields 10,000 J in the POWER slot -> 1 redstone per batch.
  const fuelRedstone = Math.min(extraRedstone, Math.max(1, batches));

  ctx.check();
  const located = await findOrPlaceInfuser(ctx, p);
  if ('blocked' in located) return located.blocked;
  const { position: infuserPosition } = located;
  let snapshot = ctx.query<Snapshot>({ type: 'snapshot' });
  if (snapshot.position) {
    const d = eyeDistanceToBlock(snapshot.position, infuserPosition);
    if (d > 3.5) {
      ctx.check();
      ctx.report('前往冶金灌注机', { position: infuserPosition });
      await navigateToPosition(ctx, infuserPosition, 2, 12_000);
      snapshot = ctx.query<Snapshot>({ type: 'snapshot' });
    }
  }
  const dimension = snapshot.dimension;

  return leased(ctx, bridge, 'mek_metallurgic_infuse', async (check, lease) => {
    check();
    const cleanup: InfuserCleanup = { cursorKnownEmpty: false, opened: false };
    let result: { item: string; gained: number; evidence: string; windowId: number };
    try {
      const open = await bridge.interactFace({
        position: infuserPosition, ...(dimension ? { dimension } : {}), face: 'up', heldItem: null,
      }, lease.signal);
      cleanup.opened = true;
      if (open.blockAfter.name !== INFUSER) throw Error('WRONG_INFUSER_BLOCK');
      cleanup.windowId = open.windowId;
      check();
      const window = await bridge.inspectWindow(
        open.windowId === undefined ? {} : { windowId: open.windowId }, lease.signal);
      if (!isInfuserMenu(window) || (open.windowId !== undefined && open.windowId !== window.windowId)) {
        throw Error('WRONG_MENU');
      }
      cleanup.windowId = window.windowId;
      cleanup.cursorKnownEmpty = window.cursor === null;
      result = await serve(ctx, window, bridge, tags, mainItem, mainNeed,
        catalystPlan, redstoneItem, fuelRedstone, batches, product, p.count, check, lease, cleanup);
    } finally {
      await cleanupInfuser(bridge, cleanup, port.currentMekWindowId);
    }
    check();
    await port.syncMekInventory?.(result.item, total(stacks, result.item) + result.gained, check, lease);
    check();
    return result;
  });
}

async function serve(
  ctx: SkillContext,
  initialWindow: GenericWindowState,
  bridge: ModBridgeClient,
  tags: CompositeRecipeProvider['tagRegistry'],
  mainItem: string,
  mainNeed: number,
  catalystPlan: { item: string; count: number } | undefined,
  redstoneItem: string,
  fuelRedstone: number,
  batches: number,
  product: { item: string; count: number },
  requested: number,
  check: () => void,
  lease: Context,
  cleanup: InfuserCleanup,
) {
  let window = initialWindow;
  const { windowId } = window;
  const accept = (next: GenericWindowState) => {
    if (next.windowId !== windowId || !isInfuserMenu(next)) throw Error('WINDOW_CHANGED');
    window = next;
    cleanup.cursorKnownEmpty = next.cursor === null;
  };
  const click = async (slot: number, button: 'left' | 'right' = 'left', shift = false) => {
    check();
    cleanup.cursorKnownEmpty = false;
    accept(await bridge.clickWindow({ windowId, slot, button, shift }, lease.signal));
    return window.cursor;
  };
  const slot = (role: Slot['role']) => window.slots.find(s => s.role === role);
  const inputSlot = slot('input');
  const catalystSlot = slot('catalyst');
  const fuelSlot = slot('fuel');
  const outputSlot = slot('output');
  if (!inputSlot || !outputSlot) throw Error('NO_INFUSER_SLOT');
  if (catalystPlan && !catalystSlot) throw Error('NO_CATALYST_SLOT');
  // A shared machine's existing contents may belong to another player.
  if (window.cursor || inputSlot.item || outputSlot.item || catalystSlot?.item) {
    throw Error('INFUSER_OCCUPIED');
  }

  const initialStock = total(players(window), product.item);
  const same = (a: string, b: string) => sameItem(a, b);

  async function moveInto(destSlot: number, item: string, amount: number) {
    let remaining = amount;
    while (remaining > 0) {
      const source = window.slots.find(s => s.role === 'player' && s.item
        && same(s.item.item, item) && s.item.count > 0);
      if (!source?.item) throw Error('MATERIAL_SHORTFALL');
      cleanup.pickupFrom = source.slot;
      const cursor = await click(source.slot);
      if (!cursor || !same(cursor.item, item)) throw Error('PICKUP_UNVERIFIED');
      const take = Math.min(remaining, cursor.count);
      if (take === cursor.count) {
        const after = await click(destSlot, 'left');
        if (after) throw Error('CURSOR_OCCUPIED');
      } else {
        for (let i = 0; i < take; i++) {
          const after = await click(destSlot, 'right');
          if ((after?.count ?? 0) !== cursor.count - (i + 1)) throw Error('DEPOSIT_UNVERIFIED');
        }
        if (window.cursor) {
          const back = await click(source.slot, 'left');
          if (back) throw Error('CURSOR_OCCUPIED');
        }
      }
      cleanup.pickupFrom = undefined;
      remaining -= take;
    }
  }

  if (fuelSlot && fuelRedstone > 0) {
    const fuel = window.slots.find(s => s.slot === fuelSlot.slot)?.item;
    if (!fuel || same(fuel.item, redstoneItem)) {
      const have = fuel?.count ?? 0;
      if (have < fuelRedstone) await moveInto(fuelSlot.slot, redstoneItem, fuelRedstone - have);
    }
  }
  await moveInto(inputSlot.slot, mainItem, mainNeed);
  if (catalystPlan && catalystSlot) {
    const beforeCatalystStock = total(players(window), catalystPlan.item);
    await moveInto(catalystSlot.slot, catalystPlan.item, catalystPlan.count);
    // Mekanism absorbs catalysts from the EXTRA slot into its internal chemical tank on the next tick,
    // so verify exact player-inventory consumption plus (if still unabsorbed) matching slot contents.
    const consumedCatalyst = beforeCatalystStock - total(players(window), catalystPlan.item);
    const loadedCatalyst = window.slots.find(s => s.slot === catalystSlot.slot)?.item;
    if (consumedCatalyst !== catalystPlan.count
      || (loadedCatalyst && (!same(loadedCatalyst.item, catalystPlan.item) || loadedCatalyst.count > catalystPlan.count))) {
      throw Error('CATALYST_LOAD_UNVERIFIED');
    }
  }

  const loadedInput = window.slots.find(s => s.slot === inputSlot.slot)?.item;
  if (!loadedInput || !same(loadedInput.item, mainItem) || loadedInput.count !== mainNeed) {
    throw Error('INPUT_LOAD_UNVERIFIED');
  }

  const expectedTotal = batches * product.count;
  const deadline = Date.now() + Math.max(30_000, batches * 16_000);
  let gained = 0;
  let lastProgressAt = Date.now();
  let lastInput = window.slots.find(s => s.slot === inputSlot.slot)?.item?.count ?? 0;
  let lastCatalyst = catalystSlot
    ? window.slots.find(s => s.slot === catalystSlot.slot)?.item?.count ?? 0 : 0;
  while (gained < expectedTotal) {
    check();
    const outItem = window.slots.find(s => s.slot === outputSlot.slot)?.item;
    if (outItem) {
      if (!tags.matchesItem(outItem.item, product.item)) throw Error('WRONG_OUTPUT');
      const before = total(players(window), product.item);
      await click(outputSlot.slot, 'left', true);
      const afterOut = window.slots.find(s => s.slot === outputSlot.slot)?.item;
      const delta = total(players(window), product.item) - before;
      if (window.cursor || afterOut || delta !== outItem.count) throw Error('OUTPUT_DELTA_UNVERIFIED');
      gained += delta;
      lastProgressAt = Date.now();
      ctx.report('冶金灌注产出', { item: product.item, collected: gained, requested });
      continue;
    }
    const currentInput = window.slots.find(s => s.slot === inputSlot.slot)?.item;
    const currentCatalyst = catalystSlot
      ? window.slots.find(s => s.slot === catalystSlot.slot)?.item : undefined;
    if ((currentInput?.count ?? 0) !== lastInput || (currentCatalyst?.count ?? 0) !== lastCatalyst) {
      lastProgressAt = Date.now();
      lastInput = currentInput?.count ?? 0;
      lastCatalyst = currentCatalyst?.count ?? 0;
    }
    const now = Date.now();
    if (now - lastProgressAt > 18_000 && currentInput && currentInput.count > 0 && !outItem) {
      throw Error('INFUSER_NO_POWER_OR_STALLED: 冶金灌注机 18 秒无进展（可能缺少电力或红石燃料）');
    }
    if (now >= deadline) throw Error('INFUSER_TIMEOUT');
    await lease.sleep(400);
    check();
    accept(await bridge.inspectWindow({ windowId }, lease.signal));
  }
  const gainedFromStock = total(players(window), product.item) - initialStock;
  if (gainedFromStock !== expectedTotal) throw Error('TOTAL_DELTA_UNVERIFIED');
  return { item: product.item, gained: gainedFromStock, evidence: 'inventory_delta', windowId };
}

export function registerMekanismSkills(registry: SkillRegistry, session: Session): SkillRegistry {
  if (!session.loadedMods.includes('mekanism') || !session.modBridge) return registry;
  const port = { ...session, modBridge: session.modBridge };
  const base = { supportedVersions: ['1.21.1'], risk: 'low' as const, requiredCapabilities: [], idempotent: false };
  return registry.register({
    ...base,
    id: 'mek_metallurgic_infuse',
    description: '用已放置或背包中的冶金灌注机灌注指定物品：自动供给红石燃料、主原料和化学催化剂，按实际入包数量验收',
    inputSchema: mekMetallurgicInfuseParams,
    run: (p, ctx) => metallurgicInfuse(p, ctx, port),
  });
}
