import type { Bot } from 'mineflayer';
import { ActionError, type Context } from './executor.js';
import { BotRecipeProvider, evaluateRecipe, planningInventory, specialMaterial } from './recipes.js';

type CraftRequest = { item: string; recipeRef?: string; repetitions?: number; outputCount?: number };
type CraftingBot = Bot & { _syncWindow?: (window: Bot['inventory']) => Promise<void> };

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

export async function craftWithEvidence(bot: Bot, c: Context, request: CraftRequest, table?: NonNullable<ReturnType<Bot['blockAt']>>) {
  c.check();
  if (bot.currentWindow) throw new ActionError('WINDOW_BUSY', '合成前必须关闭已有窗口');
  if (bot.inventory.selectedItem) throw new ActionError('CURSOR_OCCUPIED', '合成前光标不能持有物品');
  const type = bot.registry.itemsByName[request.item]?.id;
  if (type == null) throw new ActionError('UNKNOWN_ITEM', `未知物品: ${request.item}`);
  const selected = request.recipeRef ? new BotRecipeProvider(bot).resolve(request.item, request.recipeRef) : undefined;
  const recipe = selected?.native ?? bot.recipesFor(type, null, 1, table ?? null)[0];
  if (!recipe) throw new ActionError('NO_RECIPE', '材料不足或没有可用配方/工作台');
  if (recipe.requiresTable && !table) throw new ActionError('CRAFTING_TABLE_REQUIRED', '选定配方需要已观测到的工作台');
  const repetitions = request.repetitions ?? Math.ceil(request.outputCount! / recipe.result.count);
  const expected = repetitions * recipe.result.count;
  const before = planningInventory(bot);
  if (selected && bot.inventory.items().some(i=>selected.record.ingredients.some(r=>r.item===i.name) && specialMaterial(i)))
    throw new ActionError('SPECIAL_MATERIAL_SELECTION_REQUIRED','原料存在特殊属性；名称级合成无法保证不消耗它，请先将需要保留的物品分开存放');
  if (selected && !evaluateRecipe(selected.record, expected, before, table ? ['crafting_table'] : []).craftable) {
    throw new ActionError('INSUFFICIENT_MATERIALS', '指定配方的材料不足，未发送合成请求');
  }
  // Check the entire batch even on the compatibility path, not only one repetition.
  for (const delta of recipe.delta ?? []) {
    if (delta.count >= 0) continue;
    const available = bot.inventory.items().filter(item => item.type === delta.id
      && (delta.metadata == null || item.metadata === delta.metadata)).reduce((sum, item) => sum + item.count, 0);
    if (available < -delta.count * repetitions) throw new ActionError('INSUFFICIENT_MATERIALS', '整批合成所需材料不足，未发送合成请求');
  }
  const amount = (items: ReturnType<typeof planningInventory>) => items.filter(item => item.item === request.item)
    .reduce((sum, item) => sum + item.count, 0);
  const beforeAmount = amount(before);
  const sync = (bot as CraftingBot)._syncWindow;
  let apiComplete = false;
  let reconciled = false;
  let completed = 0;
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
      // Let the server settle before each batch's clicks — including the first,
      // which may follow a previous craft action whose grid/stateId is still
      // settling. mineflayer's inventory clicks are fire-and-forget; without
      // this gap shaped recipes race the stateId and desync.
      await c.sleep(CRAFT_SETTLE_MS); c.check();
      apiComplete = false;
      await bot.craft(recipe, 1, table); c.check();
      apiComplete = true;
      completed = i + 1;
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
      const allowedCursor = new Set<string>([request.item]);
      for (const delta of recipe.delta ?? []) {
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
      const expectedSoFar = completed * recipe.result.count;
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
  return { ...data, evidence: 'inventory_delta', ...(request.outputCount ? { requested: request.outputCount } : {}) };
}
