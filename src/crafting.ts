import type { Bot } from 'mineflayer';
import { ActionError, type Context } from './executor.js';
import {
  BotRecipeProvider,
  describeUniversalWorkbenchRecipe,
  evaluateRecipe,
  isWorkbenchUniversalRecipe,
  planningInventory,
  specialMaterial,
  type CraftingKnowledgeContext,
  type NativeRecipe,
} from './recipes.js';
import { shortResourceId } from './modding/resource-id.js';
import type { UniversalRecipe } from './modding/recipe-graph.js';
import type { TagRegistry } from './modding/tag-registry.js';

type CraftRequest = { item: string; recipeRef?: string; repetitions?: number; outputCount?: number };
type CraftingBot = Bot & { _syncWindow?: (window: Bot['inventory']) => Promise<void> };

type SynthesizedItem = { id: number; metadata: null; count: number };

/**
 * Synthesize a standard Mineflayer `Recipe`-compatible object from a server-exported
 * `UniversalRecipe` (`minecraft:crafting` shaped or shapeless) by allocating concrete
 * non-special items currently present in `bot.inventory.items()`.
 */
export function synthesizeNativeRecipe(
  universal: UniversalRecipe,
  bot: Bot,
  tagRegistry: TagRegistry,
): NativeRecipe | null {
  const output = universal.outputs[0];
  if (!output) return null;
  const resultName = shortResourceId(output.item);
  const resultEntry = bot.registry.itemsByName[resultName];
  if (!resultEntry) return null;

  const stock = new Map<string, number>();
  for (const item of bot.inventory.items()) {
    if (!item?.name || item.count <= 0 || specialMaterial(item)) continue;
    if (!bot.registry.itemsByName[item.name]) continue;
    stock.set(item.name, (stock.get(item.name) ?? 0) + item.count);
  }

  const consumedById = new Map<number, number>();
  const takeOne = (spec: string, exclude?: string): number | null => {
    const candidates = [...stock.entries()]
      .filter(([name, qty]) =>
        qty > 0
        && tagRegistry.matchesItem(name, spec)
        && (!exclude || !tagRegistry.matchesItem(name, exclude))
        && Boolean(bot.registry.itemsByName[name]))
      .sort(([a], [b]) => a.localeCompare(b));
    if (!candidates.length) return null;
    const [chosenName, qty] = candidates[0]!;
    stock.set(chosenName, qty - 1);
    const id = bot.registry.itemsByName[chosenName]!.id;
    consumedById.set(id, (consumedById.get(id) ?? 0) + 1);
    return id;
  };

  let inShape: SynthesizedItem[][] | null = null;
  let ingredients: SynthesizedItem[] | null = null;

  if (
    universal.gridWidth != null
    && universal.gridHeight != null
    && Array.isArray(universal.gridSlots)
    && universal.gridSlots.length === universal.gridWidth * universal.gridHeight
  ) {
    const excludeBySpec = new Map<string, string>();
    for (const ing of universal.ingredients) {
      if (ing.exclude) excludeBySpec.set(ing.spec, ing.exclude);
    }
    inShape = [];
    for (let row = 0; row < universal.gridHeight; row++) {
      const rowItems: SynthesizedItem[] = [];
      for (let col = 0; col < universal.gridWidth; col++) {
        const slotSpec = universal.gridSlots[row * universal.gridWidth + col];
        if (slotSpec == null) {
          rowItems.push({ id: -1, metadata: null, count: 1 });
          continue;
        }
        const id = takeOne(slotSpec, excludeBySpec.get(slotSpec));
        if (id == null) return null;
        rowItems.push({ id, metadata: null, count: 1 });
      }
      inShape.push(rowItems);
    }
  } else {
    ingredients = [];
    for (const ing of universal.ingredients) {
      if (ing.kind && ing.kind !== 'item') return null;
      for (let k = 0; k < ing.count; k++) {
        const id = takeOne(ing.spec, ing.exclude);
        if (id == null) return null;
        ingredients.push({ id, metadata: null, count: -1 });
      }
    }
    if (!ingredients.length) return null;
  }

  const delta: SynthesizedItem[] = [];
  for (const [id, used] of consumedById.entries()) {
    delta.push({ id, metadata: null, count: -used });
  }
  const existingResultDelta = delta.find(d => d.id === resultEntry.id);
  if (existingResultDelta) {
    existingResultDelta.count += output.count;
  } else {
    delta.push({ id: resultEntry.id, metadata: null, count: output.count });
  }

  const requiresTable = universal.station.kind !== 'inventory'
    || (universal.gridWidth != null && universal.gridWidth > 2)
    || (universal.gridHeight != null && universal.gridHeight > 2)
    || (ingredients != null && ingredients.length > 4);

  return {
    result: { id: resultEntry.id, metadata: null, count: output.count },
    inShape,
    outShape: null,
    ingredients,
    delta,
    requiresTable,
  } as unknown as NativeRecipe;
}

/**
 * Gap between single-repetition batches. mineflayer 4.39.0 sends inventory
 * clicks fire-and-forget (no server ack for slots outside the crafting grid),
 * so back-to-back crafts race the 1.21.1 server's stateId: the server rejects
 * the stale clicks, the client model drifts, and a shaped recipe lands as the
 * wrong output (e.g. a button) with the cursor left occupied. Verified live on
 * 1.21.1: a 0ms gap desyncs shaped sticks on batch 2 (gained 4/12); a 400ms gap
 * is stable (gained 12/12, cursor clean). The gap lets the server settle its
 * grid and stateId before the next batch's clicks.
 */
const CRAFT_SETTLE_MS = 400;

/**
 * Craft the requested batch as a loop of single-repetition native crafts.
 * mineflayer's multi-repetition craft desyncs its client-side slot prediction
 * from the 1.21.1 server, so we issue one repetition per native call, reconcile
 * the inventory after each batch, and pause CRAFT_SETTLE_MS before each batch so
 * the server settles before new clicks. We stop honestly at the first shortfall
 * or occupied cursor — no automatic retry and no recipe substitution.
 * Cancellation is checked before every batch's side effects. `completed`
 * reports how many batches actually ran.
 */
/**
 * Safely deposit an already-crafted output left on the mouse cursor by mineflayer's
 * fire-and-forget putAway(0) click racing 1.21.1's stateId. Never drops to world
 * (-999), never retries bot.craft(), and only touches the cursor when it holds
 * the exact requested output item.
 */
async function depositCraftedCursor(
  bot: Bot,
  c: Context,
  allowedItems: ReadonlySet<string>,
  sync?: (window: Bot['inventory']) => Promise<void>,
): Promise<boolean> {
  const window = bot.inventory;
  if (bot.currentWindow || !window.selectedItem || !allowedItems.has(window.selectedItem.name)) return false;
  if (typeof bot.clickWindow !== 'function' || typeof window.firstEmptySlotRange !== 'function') return false;
  const start = window.inventoryStart;
  const end = window.inventoryEnd;
  let deposited = false;
  let guard = 0;
  while (window.selectedItem && allowedItems.has(window.selectedItem.name)) {
    c.check();
    if (guard++ >= 16) break;
    const empty = window.firstEmptySlotRange(start, end);
    if (empty !== null) {
      await bot.clickWindow(empty, 0, 0);
      c.check();
      deposited = true;
      continue;
    }
    const join = typeof window.findItemRange === 'function'
      ? window.findItemRange(start, end, window.selectedItem.type, window.selectedItem.metadata, true, window.selectedItem.nbt)
      : null;
    if (join && join.count < join.stackSize) {
      await bot.clickWindow(join.slot, 0, 0);
      c.check();
      deposited = true;
      continue;
    }
    break;
  }
  if (deposited && sync) {
    c.check();
    await sync.call(bot, window);
    c.check();
  }
  return deposited && !window.selectedItem;
}

export async function craftWithEvidence(
  bot: Bot,
  c: Context,
  request: CraftRequest,
  table?: NonNullable<ReturnType<Bot['blockAt']>>,
  knowledge?: CraftingKnowledgeContext,
) {
  c.check();
  if (bot.currentWindow) throw new ActionError('WINDOW_BUSY', '合成前必须关闭已有窗口');
  if (bot.inventory.selectedItem) throw new ActionError('CURSOR_OCCUPIED', '合成前光标不能持有物品');
  const shortItem = shortResourceId(request.item);
  const type = bot.registry.itemsByName[shortItem]?.id;
  if (type == null) throw new ActionError('UNKNOWN_ITEM', `未知物品: ${request.item}`);
  const provider = new BotRecipeProvider(bot, knowledge ? () => knowledge : undefined);
  const selected = request.recipeRef ? provider.resolve(shortItem, request.recipeRef) : undefined;
  let nativeRecipe = selected?.native ?? (!selected ? bot.recipesFor(type, null, 1, table ?? null)[0] : undefined);
  let universalRecipe = selected?.universal;
  const tagRegistry = knowledge?.tagRegistry;
  if (!nativeRecipe && !universalRecipe && knowledge) {
    const beforePreview = planningInventory(bot);
    const facilities = table ? ['crafting_table'] : [];
    const candidates = knowledge.recipeProvider.lookupNonNative(shortItem).filter(r => isWorkbenchUniversalRecipe(r, shortItem));
    universalRecipe = candidates.find(candidate => {
      const rec = describeUniversalWorkbenchRecipe(candidate, knowledge.tagRegistry, bot.version ?? 'unknown');
      return evaluateRecipe(rec, rec.result.count, beforePreview, facilities, knowledge.tagRegistry).craftable;
    }) ?? candidates[0];
  }
  if (!nativeRecipe && !universalRecipe) throw new ActionError('NO_RECIPE', '材料不足或没有可用配方/工作台');
  const selectedRecord = selected?.record ?? (universalRecipe && tagRegistry
    ? describeUniversalWorkbenchRecipe(universalRecipe, tagRegistry, bot.version ?? 'unknown')
    : undefined);
  const requiresTable = nativeRecipe
    ? nativeRecipe.requiresTable
    : (selectedRecord?.facility === 'crafting_table' || universalRecipe!.station.kind !== 'inventory');
  if (requiresTable && !table) throw new ActionError('CRAFTING_TABLE_REQUIRED', '选定配方需要已观测到的工作台');
  const resultCount = nativeRecipe ? nativeRecipe.result.count : universalRecipe!.outputs[0]!.count;
  const repetitions = request.repetitions ?? Math.ceil(request.outputCount! / resultCount);
  const expected = repetitions * resultCount;
  const before = planningInventory(bot);
  if (selectedRecord) {
    const hasSpecialConflict = bot.inventory.items().some(i => specialMaterial(i) && (
      universalRecipe && tagRegistry
        ? universalRecipe.ingredients.some(ing => tagRegistry.matchesItem(i.name, ing.spec) && (!ing.exclude || !tagRegistry.matchesItem(i.name, ing.exclude)))
        : selectedRecord.ingredients.some(r => tagRegistry ? tagRegistry.matchesItem(i.name, r.item) : r.item === i.name)
    ));
    if (hasSpecialConflict) {
      throw new ActionError('SPECIAL_MATERIAL_SELECTION_REQUIRED', '原料存在特殊属性；名称级合成无法保证不消耗它，请先将需要保留的物品分开存放');
    }
    if (!evaluateRecipe(selectedRecord, expected, before, table ? ['crafting_table'] : [], tagRegistry).craftable) {
      throw new ActionError('INSUFFICIENT_MATERIALS', '指定配方的材料不足，未发送合成请求');
    }
  }
  // Check the entire batch even on the compatibility path, not only one repetition.
  if (nativeRecipe) {
    for (const delta of nativeRecipe.delta ?? []) {
      if (delta.count >= 0) continue;
      const available = bot.inventory.items().filter(item => item.type === delta.id
        && (delta.metadata == null || item.metadata === delta.metadata)).reduce((sum, item) => sum + item.count, 0);
      if (available < -delta.count * repetitions) throw new ActionError('INSUFFICIENT_MATERIALS', '整批合成所需材料不足，未发送合成请求');
    }
  } else if (universalRecipe && tagRegistry) {
    if (!synthesizeNativeRecipe(universalRecipe, bot, tagRegistry)) {
      throw new ActionError('INSUFFICIENT_MATERIALS', '整批合成所需材料不足，未发送合成请求');
    }
  }
  const amount = (items: ReturnType<typeof planningInventory>) => items.filter(item => shortResourceId(item.item) === shortItem)
    .reduce((sum, item) => sum + item.count, 0);
  const beforeAmount = amount(before);
  const sync = (bot as CraftingBot)._syncWindow;
  let apiComplete = false;
  let reconciled = false;
  let completed = 0;
  const recipeInputs = new Map<string, number>();
  const receipt = () => {
    const after = planningInventory(bot);
    return { evidence: 'client_inventory', requestSent: true, apiComplete, reconciled,
      item: request.item, repetitions, completed, expected, gained: amount(after) - beforeAmount,
      inventoryBefore: before, inventoryAfter: after,
      ...(request.recipeRef ? { recipeRef: request.recipeRef } : {}) };
  };
  c.check();
  try {
    for (let i = 0; i < repetitions; i++) {
      c.check();
      const stepRecipe = nativeRecipe ?? (universalRecipe && tagRegistry
        ? synthesizeNativeRecipe(universalRecipe, bot, tagRegistry)
        : null);
      if (!stepRecipe) break;
      // Let the server settle before each batch's clicks — including the first,
      // which may follow a previous craft action whose grid/stateId is still
      // settling. mineflayer's inventory clicks are fire-and-forget; without
      // this gap shaped recipes race the stateId and desync.
      await c.sleep(CRAFT_SETTLE_MS); c.check();
      apiComplete = false;
      await bot.craft(stepRecipe, 1, table); c.check();
      apiComplete = true;
      completed = i + 1;
      for (const delta of stepRecipe.delta ?? []) {
        const item = bot.registry.items[delta.id]?.name;
        if (item && delta.count < 0) recipeInputs.set(item, (recipeInputs.get(item) ?? 0) - delta.count);
      }
      // Reconcile the player inventory after every single batch. Hand craft's
      // last click may only be predicted; table craft already syncs its window.
      if (sync) {
        c.check(); await sync.call(bot, bot.inventory); c.check(); reconciled = true;
        // On 1.21.1, delayed set_slot echoes and stateId updates settle 1-3 ticks
        // after _syncWindow resolves. Always wait briefly before inspecting or
        // clicking to deposit a leftover cursor stack so the click never races stateId.
        await c.sleep(150); c.check();
      }
      // On 1.21.1, putAway occasionally leaves either the crafted output OR a
      // leftover split ingredient stack (e.g., 1 remaining oak_log from a stack of 2)
      // on the mouse cursor when fire-and-forget clicks race stateId. Safely deposit
      // only the expected output or this recipe's ingredients into an empty/mergeable
      // inventory slot (never drop to world, never recraft).
      const allowedCursor = new Set<string>([shortItem]);
      for (const delta of stepRecipe.delta ?? []) {
        if (delta.count < 0) {
          const name = bot.registry.items[delta.id]?.name;
          if (name) allowedCursor.add(name);
        }
      }
      const cursor = bot.inventory.selectedItem as { name?: string } | null;
      if (cursor?.name && allowedCursor.has(cursor.name)) {
        await depositCraftedCursor(bot, c, allowedCursor, sync);
      }
      // An occupied cursor after reconciliation means the batch desynced; stop
      // honestly rather than compounding it into the next batch.
      if (bot.inventory.selectedItem) break;
      // On 1.21.1, the server's set_slot echo for the deposited slot can arrive
      // 1-2 game ticks (~50-100ms) after _syncWindow resolves. Wait briefly
      // (bounded, cancel-checked) before declaring a shortfall.
      const expectedSoFar = completed * resultCount;
      if (amount(planningInventory(bot)) - beforeAmount < expectedSoFar) {
        const settleDeadline = Date.now() + 250;
        while (Date.now() < settleDeadline && amount(planningInventory(bot)) - beforeAmount < expectedSoFar) {
          await c.sleep(25); c.check();
        }
      }
      // Stop at the first shortfall rather than compounding a desync.
      if (amount(planningInventory(bot)) - beforeAmount < expectedSoFar) break;
    }
  } catch (error) {
    c.check();
    throw new ActionError(apiComplete ? 'CRAFT_RECONCILIATION_FAILED' : 'CRAFT_API_FAILED',
      apiComplete ? '合成 API 已结束，但背包对账失败；请重新观察后再决定下一步' : '合成 API 失败，可能已有部分效果；请先检查背包',
      { ...receipt(), needsReconciliation: true });
  }
  const data = receipt();
  if (data.gained < expected) throw new ActionError('INVENTORY_MISMATCH', '合成后的背包增量未达到预期',
    { ...data, needsReconciliation: !reconciled });
  // Credit only recipe inputs actually missing after a successful craft.
  const consumed = [...recipeInputs].flatMap(([item, required]) => {
    const count = (items: typeof before) => items.reduce((n, s) => n + (s.item === item ? s.count : 0), 0);
    const used = Math.min(required, count(before) - count(data.inventoryAfter));
    return used > 0 ? [{ item, count: used }] : [];
  });
  return { ...data, consumed, evidence: 'inventory_delta', ...(request.outputCount ? { requested: request.outputCount } : {}) };
}
