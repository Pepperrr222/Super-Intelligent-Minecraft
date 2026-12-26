import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import type { Bot } from 'mineflayer';
import { MinecraftActions } from '../src/actions.js';
import { registry, makeItem, tick } from './fixtures.js';

const tick0 = tick;
// A purpose-built inventory window mirroring prismarine-windows helpers so the
// no-drop recovery path is exercised exactly as on a real client.
function fixture() {
  const slots: Array<any> = Array(46).fill(null);
  let dropped = 0; let clicks = 0;
  const sameNbt = (a: any, b: any) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const inventory: any = {
    slots, inventoryStart: 9, inventoryEnd: 45, selectedItem: null,
    items: () => slots.filter(Boolean),
    firstEmptySlotRange(start: number, end: number) { for (let s = start; s < end; s++) if (!slots[s]) return s; return null; },
    findItemRange(start: number, end: number, type: number, metadata: number, partial: boolean, nbt: any) {
      for (let s = start; s < end; s++) { const it = slots[s];
        if (it && it.type === type && it.metadata === metadata && sameNbt(it.nbt, nbt) && (!partial || it.count < it.stackSize)) return it; }
      return null;
    },
  };
  const bot: any = Object.assign(new EventEmitter(), {
    registry, version: '1.21.6', health: 20, food: 20, entity: { id: 0, position: new Vec3(0, 0, 0), height: 1.62 },
    entities: {}, currentWindow: null, inventory, game: { dimension: 'overworld' },
    pathfinder: { setMovements: () => {}, setGoal: () => {} }, clearControlStates: () => {}, setControlState: () => {},
    blockAt: () => null, chat: () => {},
    clickWindow: async (slot: number, button: number, mode: number) => {
      clicks++;
      assert.equal(mode, 0); assert.equal(button, 0);
      if (slot === -999) { dropped++; inventory.selectedItem = null; return; }
      const target = slots[slot];
      if (inventory.selectedItem) {
        if (!target) { slots[slot] = inventory.selectedItem; slots[slot].slot = slot; inventory.selectedItem = null; }
        else if (target.type === inventory.selectedItem.type && target.metadata === inventory.selectedItem.metadata) {
          const move = Math.min(target.stackSize - target.count, inventory.selectedItem.count);
          target.count += move; inventory.selectedItem.count -= move;
          if (inventory.selectedItem.count <= 0) inventory.selectedItem = null;
        }
      } else if (target) { inventory.selectedItem = target; slots[slot] = null; }
    },
  });
  const actions = new MinecraftActions(bot as unknown as Bot);
  const fill = (name: string, count: number) => { for (let s = 9; s < 45; s++) { slots[s] = makeItem(name, count, s); } };
  return { bot, actions, slots, inventory, fill, counts: () => ({ dropped, clicks }) };
}

test('clear_cursor is idempotent when the cursor is already empty', async () => {
  const { actions, counts } = fixture();
  const r = await actions.execute({ type: 'clear_cursor' });
  assert.equal(r.status, 'succeeded');
  assert.equal((r.data as any).cleared, false);
  assert.equal((r.data as any).evidence, 'client_cursor_absent');
  assert.equal(counts().clicks, 0);
  actions.dispose();
});

test('clear_cursor deposits the held stack into an empty slot without dropping', async () => {
  const { actions, inventory, slots, counts } = fixture();
  inventory.selectedItem = makeItem('spruce_planks', 4, -1);
  const r = await actions.execute({ type: 'clear_cursor' });
  assert.equal(r.status, 'succeeded');
  assert.equal((r.data as any).cleared, true);
  assert.equal((r.data as any).item, 'spruce_planks');
  assert.equal((r.data as any).count, 4);
  assert.equal(inventory.selectedItem, null);
  assert.equal(slots.filter(Boolean).reduce((n, i) => n + i.count, 0), 4);
  assert.equal(counts().dropped, 0);
  actions.dispose();
});

test('clear_cursor merges into an nbt-identical partial stack when no slot is empty', async () => {
  const { actions, inventory, slots, fill, counts } = fixture();
  fill('stone', 64); slots[20] = makeItem('spruce_planks', 60, 20);
  inventory.selectedItem = makeItem('spruce_planks', 4, -1);
  const r = await actions.execute({ type: 'clear_cursor' });
  assert.equal(r.status, 'succeeded');
  assert.equal(inventory.selectedItem, null);
  assert.equal(slots[20].count, 64);
  assert.equal(counts().dropped, 0);
  actions.dispose();
});

test('clear_cursor refuses to drop when the inventory is full and reports INVENTORY_FULL', async () => {
  const { actions, inventory, fill, counts } = fixture();
  fill('spruce_planks', 64); // every slot a full stack: no empty, no joinable room
  inventory.selectedItem = makeItem('spruce_planks', 4, -1);
  const r = await actions.execute({ type: 'clear_cursor' });
  assert.equal(r.status, 'failed');
  assert.equal(r.error?.code, 'INVENTORY_FULL');
  assert.equal(counts().dropped, 0);
  assert.ok(inventory.selectedItem); // item preserved on the cursor, nothing lost
  assert.equal(inventory.selectedItem.count, 4);
  actions.dispose();
});

test('clear_cursor will not merge a different-nbt stack and never drops it', async () => {
  const { actions, inventory, slots, fill, counts } = fixture();
  fill('stone', 64);
  const special: any = makeItem('spruce_planks', 60, 20); special.nbt = { value: { Enchantments: { type: 'list', value: [] } } };
  slots[20] = special;
  const cursor = makeItem('spruce_planks', 4, -1); // plain planks, different nbt
  inventory.selectedItem = cursor;
  const r = await actions.execute({ type: 'clear_cursor' });
  assert.equal(r.status, 'failed');
  assert.equal(r.error?.code, 'INVENTORY_FULL');
  assert.equal(slots[20].count, 60); // special stack untouched
  assert.equal(counts().dropped, 0);
  assert.equal(inventory.selectedItem.count, 4);
  actions.dispose();
});

test('clear_cursor requires the container window to be closed first', async () => {
  const { bot, actions, inventory } = fixture();
  inventory.selectedItem = makeItem('spruce_planks', 4, -1);
  bot.currentWindow = { type: 'minecraft:generic_9x3' };
  const r = await actions.execute({ type: 'clear_cursor' });
  assert.equal(r.error?.code, 'WINDOW_BUSY');
  actions.dispose();
});

test('clear_cursor cancellation mid-deposit keeps the lease and never drops', async () => {
  const { bot, actions, inventory, counts } = fixture();
  inventory.selectedItem = makeItem('spruce_planks', 4, -1);
  let release!: () => void;
  bot.clickWindow = () => new Promise<void>(r => { release = r; });
  const pending = actions.execute({ type: 'clear_cursor' });
  await tick0(); actions.stop();
  assert.equal((await pending).status, 'cancelled');
  assert.equal(actions.busy, true);
  assert.equal((await actions.execute({ type: 'wait', durationMs: 1 })).status, 'busy');
  release(); await tick0();
  assert.equal(actions.busy, false);
  assert.equal(counts().dropped, 0);
  actions.dispose();
});

test('clear_cursor is reachable through the operate gateway', async () => {
  const { actions, inventory, counts } = fixture();
  inventory.selectedItem = makeItem('dirt', 2, -1);
  const r = await actions.execute({ type: 'operate', operation: { type: 'clear_cursor' } });
  assert.equal(r.status, 'succeeded');
  assert.equal((r.data as any).cleared, true);
  assert.equal((r.data as any).operation, 'clear_cursor');
  assert.equal(inventory.selectedItem, null);
  assert.equal(counts().dropped, 0);
  actions.dispose();
});