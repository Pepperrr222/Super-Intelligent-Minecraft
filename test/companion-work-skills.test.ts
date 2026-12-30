import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import { fixture, makeItem, tick } from './fixtures.js';
import {
  companionSkillBudget,
  companionSkillSchema,
  createCompanionSkills,
} from '../src/companion-skills.js';
import { ActionController } from '../src/controller.js';
import { CompanionRuntime } from '../src/runtime.js';
import { AgentLoop } from '../src/agent-loop.js';
import { brainPromptManifest } from '../src/agent-brain.js';
import { availableOperations } from '../src/basic-operations.js';
import { goalReceiptsFromEvents } from '../src/goal-receipts.js';

const require = createRequire(import.meta.url);
const native = createRequire(require.resolve('mineflayer'));

function putItem(bot: any, slots: Array<any>, name: string, count: number) {
  let slot = slots.findIndex(item => item?.name === name);
  if (slot < 0) slot = slots.findIndex((item, i) => i >= 9 && i < 45 && !item);
  if (count <= 0) {
    if (slot >= 0) slots[slot] = null;
    return;
  }
  const type = bot.registry.itemsByName[name].id;
  slots[slot] = { name, count, slot, type, metadata: 0 };
}

function addItem(bot: any, slots: Array<any>, name: string, delta: number) {
  const existing = slots.filter(i => i?.name === name).reduce((n, i) => n + i.count, 0);
  putItem(bot, slots, name, existing + delta);
}

function executeSkill(actions: any, input: unknown, deadline = Date.now() + 30_000) {
  const skill = companionSkillSchema.parse(input);
  const controller = new ActionController(actions, createCompanionSkills());
  return {
    controller,
    result: controller.execute({
      taskId: 'work-skill-test',
      planRevision: 1,
      deadline,
      step: {
        id: 'skill-0',
        actions: [],
        skill,
        operationPolicy: {
          allowed: availableOperations('1.21.1'),
          maxActions: companionSkillBudget(skill),
        },
      },
    }),
  };
}

function makeForestWorld(options: { blockDirectPath?: boolean } = {}) {
  const f = fixture('1.21.1');
  f.bot.whisper = () => {};
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.lookAt = async () => {};
  f.bot.canDigBlock = () => true;

  const blocks = new Map<string, { position: Vec3; name: string; stateId: number; diggable: boolean; getProperties: () => Record<string, unknown> }>();
  const key = (x: number, y: number, z: number) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
  const setBlock = (x: number, y: number, z: number, name: string, stateId = 1) => {
    blocks.set(key(x, y, z), {
      position: new Vec3(x, y, z),
      name,
      stateId,
      diggable: name !== 'air',
      getProperties: () => ({}),
    });
  };
  // An oak tree at (4, 64..66, 0) with surrounding canopy leaves
  setBlock(4, 64, 0, 'oak_log', 10);
  setBlock(4, 65, 0, 'oak_log', 11);
  setBlock(4, 66, 0, 'oak_log', 12);
  setBlock(4, 67, 0, 'oak_leaves', 20);
  setBlock(5, 65, 0, 'oak_leaves', 21);
  setBlock(6, 65, 0, 'oak_leaves', 22);
  setBlock(3, 66, 0, 'oak_leaves', 23);

  f.bot.blockAt = (p: Vec3) => blocks.get(key(p.x, p.y, p.z))
    ?? { position: p.floored(), name: 'air', stateId: 0, diggable: false, getProperties: () => ({}) };
  f.bot.findBlocks = ({ matching, maxDistance = 16, count = 64 }: any) => {
    const ids = new Set(Array.isArray(matching) ? matching : [matching]);
    const out: Vec3[] = [];
    for (const block of blocks.values()) {
      const id = f.bot.registry.blocksByName[block.name]?.id;
      if (id !== undefined && ids.has(id) && block.position.distanceTo(f.bot.entity.position) <= maxDistance) {
        out.push(block.position);
      }
    }
    return out.slice(0, count);
  };

  let directBlockedOnce = Boolean(options.blockDirectPath);
  const dug: string[] = [];
  f.bot.pathfinder.goto = async (goal: any) => {
    if (directBlockedOnce && goal.x === 4 && goal.z === 0) {
      directBlockedOnce = false;
      throw new Error('NoPath');
    }
    f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z);
  };
  f.bot.dig = async (block: any) => {
    dug.push(block.name);
    setBlock(block.position.x, block.position.y, block.position.z, 'air', 0);
    if (block.name === 'oak_log') {
      // Simulate immediate pickup into inventory inside the dig observation window
      addItem(f.bot, f.slots, 'oak_log', 1);
    }
  };

  return { ...f, dug, setBlock };
}

test('V2 gather_wood clears blocking canopy leaves and verifies collected logs', async () => {
  const f = makeForestWorld({ blockDirectPath: true });
  try {
    const result = await executeSkill(f.actions, {
      id: 'gather_wood',
      params: { count: 2, searchRadius: 16, maxTrees: 2 },
    }).result;
    assert.equal(result.status, 'ok', JSON.stringify(result));
    const output = (result.data as any).output;
    assert.equal(output.woodType, 'oak_log');
    assert.equal(output.gained, 2);
    assert.deepEqual(output.collection, { source: 'gather_wood', items: { oak_log: 2 } });
    assert.ok(f.dug.includes('oak_leaves'), 'should clear blocking leaves after canopy approach');
    assert.equal(f.dug.filter(n => n === 'oak_log').length, 2);
  } finally {
    f.actions.dispose();
  }
});

test('V2 gather_wood completes a collected_at_least goal in one skill decision without double counting', async () => {
  const f = makeForestWorld();
  f.actions.dispose();
  let calls = 0;
  const runtime = new CompanionRuntime(f.bot, {
    owners: ['alice'],
    agent: { subscribeWorld: () => () => {}, approvedPromptHash: brainPromptManifest().hash },
    llm: {
      complete: async req => {
        calls++;
        const p = JSON.parse(req.user);
        if (p.trigger === 'player_message') {
          return JSON.stringify({
            kind: 'goal',
            mode: 'new',
            objective: '砍 2 个橡木原木',
            criteria: [{
              id: 'logs',
              text: '本次至少采集 2 个橡木原木',
              checks: [{ kind: 'collected_at_least', item: 'oak_log', count: 2 }],
            }],
            assumptions: [],
          });
        }
        if (calls === 2) {
          assert.equal(p.skills.find((s: any) => s.id === 'gather_wood')?.available, true);
          return JSON.stringify({
            kind: 'skill',
            purpose: '一次性采集 2 个橡木原木',
            invocation: { id: 'gather_wood', params: { count: 2, woodType: 'oak_log' } },
          });
        }
        return JSON.stringify({
          kind: 'finish',
          assessment: {
            verdicts: [{ criterionId: 'logs', verdict: 'met', evidenceIds: [p.freshEvidenceId], explanation: '已采集 2 个橡木原木' }],
            omittedRequirements: [],
            summary: '已砍好 2 个橡木原木。',
          },
        });
      },
    },
  });
  try {
    await runtime.interaction.handle({ id: 'gw-1', player: 'alice', text: '帮我砍2个木头', receivedAt: Date.now() });
    await (runtime.interaction as AgentLoop).whenIdle();
    const state = (runtime.interaction as AgentLoop).snapshot;
    assert.equal(calls, 3);
    assert.equal(state.goal?.status, 'completed');
    assert.deepEqual(state.goal?.collectionTotals, { oak_log: 2 }, 'must not double-count inner dig effects');
  } finally {
    runtime.stop();
  }
});

function makeCraftingWorld(withTable = false) {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0, 64, 0);
  const { Recipe } = native('prismarine-recipe')(f.bot.registry);
  f.bot.recipesAll = (id: number, metadata: number | null, table: unknown) => Recipe.find(id, metadata)
    .filter((recipe: any) => !recipe.requiresTable || table);
  f.bot.recipesFor = (id: number, metadata: number | null, _minResultCount: unknown, table: unknown) =>
    f.bot.recipesAll(id, metadata, table);
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  f.bot._syncWindow = async () => {};

  const tablePos = new Vec3(3, 64, 0);
  f.bot.blockAt = (p: Vec3) => withTable && p.floored().equals(tablePos)
    ? { position: tablePos, name: 'crafting_table', stateId: 5, getProperties: () => ({}) }
    : { position: p.floored(), name: 'air', stateId: 0, getProperties: () => ({}) };
  f.bot.findBlocks = ({ matching }: any) => {
    const ids = new Set(Array.isArray(matching) ? matching : [matching]);
    const tableId = f.bot.registry.blocksByName.crafting_table?.id;
    return withTable && tableId !== undefined && ids.has(tableId) ? [tablePos] : [];
  };
  f.bot.craft = async (recipe: any, count: number) => {
    for (const delta of recipe.delta) {
      const name = f.bot.registry.items[delta.id]?.name;
      if (!name) continue;
      addItem(f.bot, f.slots, name, delta.count * count);
    }
  };
  return { ...f, tablePos };
}

test('V2 craft_item crafts inventory recipes, discovers nearby crafting table, and reports missing ingredients honestly', async () => {
  // 1. Hand crafting oak_planks
  const hand = makeCraftingWorld(false);
  try {
    putItem(hand.bot, hand.slots, 'oak_log', 1);
    const res = await executeSkill(hand.actions, { id: 'craft_item', params: { item: 'oak_planks', count: 4 } }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.equal((res.data as any).output.crafted, 4);
  } finally {
    hand.actions.dispose();
  }

  // 2. Requires table but none nearby -> CRAFTING_TABLE_REQUIRED
  const noTable = makeCraftingWorld(false);
  try {
    putItem(noTable.bot, noTable.slots, 'oak_planks', 3);
    putItem(noTable.bot, noTable.slots, 'stick', 2);
    const blocked = await executeSkill(noTable.actions, { id: 'craft_item', params: { item: 'wooden_pickaxe', count: 1 } }).result;
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.error?.code, 'CRAFTING_TABLE_REQUIRED');
    assert.equal(blocked.partialEffects.length, 0);
  } finally {
    noTable.actions.dispose();
  }

  // 3. Discovers nearby crafting table, navigates, crafts wooden_pickaxe
  const withTable = makeCraftingWorld(true);
  try {
    putItem(withTable.bot, withTable.slots, 'oak_planks', 3);
    putItem(withTable.bot, withTable.slots, 'stick', 2);
    const ok = await executeSkill(withTable.actions, { id: 'craft_item', params: { item: 'wooden_pickaxe', count: 1 } }).result;
    assert.equal(ok.status, 'ok', JSON.stringify(ok));
    assert.equal((ok.data as any).output.crafted, 1);
    assert.deepEqual((ok.data as any).output.table, { x: 3, y: 64, z: 0 });
  } finally {
    withTable.actions.dispose();
  }

  // 4. Missing materials -> INSUFFICIENT_MATERIALS with missing list and zero writes
  const missing = makeCraftingWorld(true);
  try {
    putItem(missing.bot, missing.slots, 'oak_planks', 1);
    const blocked = await executeSkill(missing.actions, { id: 'craft_item', params: { item: 'wooden_pickaxe', count: 1 } }).result;
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.error?.code, 'INSUFFICIENT_MATERIALS');
    assert.ok(Array.isArray((blocked.data as any).output.missing));
  } finally {
    missing.actions.dispose();
  }
});

test('V2 craft_item runs bounded dependency chain from oak_log and auto-places crafting_table', async () => {
  const f = makeCraftingWorld(false);
  const blocks = new Map<string, any>();
  const key = (x: number, y: number, z: number) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
  for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
    blocks.set(key(x, 63, z), {
      position: new Vec3(x, 63, z), name: 'stone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]],
      stateId: 1, getProperties: () => ({}),
    });
    blocks.set(key(x, 64, z), {
      position: new Vec3(x, 64, z), name: 'air', boundingBox: 'empty', shapes: [],
      stateId: 0, getProperties: () => ({}),
    });
  }
  f.bot.blockAt = (p: Vec3) => blocks.get(key(p.x, p.y, p.z))
    ?? { position: p.floored(), name: 'air', boundingBox: 'empty', stateId: 0, getProperties: () => ({}) };
  f.bot.findBlocks = ({ matching }: any) => {
    const ids = new Set(Array.isArray(matching) ? matching : [matching]);
    const out: Vec3[] = [];
    for (const b of blocks.values()) {
      const id = f.bot.registry.blocksByName[b.name]?.id;
      if (id !== undefined && ids.has(id)) out.push(b.position);
    }
    return out;
  };
  f.bot.equip = async (item: any, destination: string) => {
    if (destination === 'hand') f.bot.heldItem = item;
  };
  f.bot.placeBlock = async (reference: any, face: Vec3) => {
    const dest = reference.position.offset(face.x, face.y, face.z);
    const held = f.bot.heldItem;
    blocks.set(key(dest.x, dest.y, dest.z), {
      position: dest.floored(), name: held.name, boundingBox: 'block', stateId: 77, getProperties: () => ({}),
    });
    addItem(f.bot, f.slots, held.name, -1);
    f.bot.heldItem = null;
  };

  try {
    putItem(f.bot, f.slots, 'oak_log', 3);
    const res = await executeSkill(f.actions, { id: 'craft_item', params: { item: 'wooden_pickaxe', count: 1 } }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.equal((res.data as any).output.crafted, 1);
    assert.equal((res.data as any).output.placedTable, true);
    assert.equal(f.slots.filter(i => i?.name === 'wooden_pickaxe').reduce((n, i) => n + i!.count, 0), 1);
  } finally {
    f.actions.dispose();
  }
});

test('V2 zero-write blocked skill clears pendingBatch without forcing reconciliation', async () => {
  const f = makeCraftingWorld(false);
  f.actions.dispose();
  let calls = 0;
  const runtime = new CompanionRuntime(f.bot, {
    owners: ['alice'],
    agent: { subscribeWorld: () => () => {}, approvedPromptHash: brainPromptManifest().hash },
    llm: {
      complete: async req => {
        calls++;
        const p = JSON.parse(req.user);
        if (p.trigger === 'player_message') {
          return JSON.stringify({
            kind: 'goal', mode: 'new', objective: '做一把木镐',
            criteria: [{ id: 'pick', text: '做一把木镐', checks: [{ kind: 'inventory_at_least', item: 'wooden_pickaxe', count: 1 }] }],
            assumptions: [],
          });
        }
        if (calls === 2) {
          return JSON.stringify({
            kind: 'skill', purpose: '尝试合成木镐',
            invocation: { id: 'craft_item', params: { item: 'wooden_pickaxe', count: 1 } },
          });
        }
        // Zero-write blocked skill must have cleared pendingBatch already
        assert.equal(p.goal.pendingBatch, undefined);
        return JSON.stringify({ kind: 'blocked', reason: '缺少基础木材' });
      },
    },
  });
  try {
    await runtime.interaction.handle({ id: 'nw-1', player: 'alice', text: '做一把木镐', receivedAt: Date.now() });
    await (runtime.interaction as AgentLoop).whenIdle();
    assert.equal(calls, 3);
    assert.equal((runtime.interaction as AgentLoop).snapshot.goal?.status, 'paused');
  } finally {
    runtime.stop();
  }
});

test('V2 store_items navigates to explicit chest, deposits with dual-side receipt, and auto-verifies goal', async () => {
  const f = fixture('1.21.1');
  f.actions.dispose();
  const chestPos = { x: 6, y: 64, z: 0 };
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  f.slots[9] = makeItem('oak_log', 3);
  f.bot.blockAt = (p: Vec3) => ({ position: p, name: 'chest', stateId: 1, getProperties: () => ({}) });
  const w = f.window('chest');
  w.deposit = async (_type: number, _metadata: unknown, count: number) => {
    const source = w.slots[3];
    assert.equal(source?.name, 'oak_log');
    source.count -= count;
    if (source.count <= 0) w.slots[3] = null;
    w.slots[0] = Object.assign(Object.create(Object.getPrototypeOf(source)), source, { count, slot: 0 });
  };
  f.bot.openContainer = async () => { f.bot.currentWindow = w; return w; };
  f.bot.currentWindow = null;

  let calls = 0;
  const runtime = new CompanionRuntime(f.bot, {
    owners: ['alice'],
    agent: { subscribeWorld: () => () => {}, approvedPromptHash: brainPromptManifest().hash },
    llm: {
      complete: async req => {
        calls++;
        const p = JSON.parse(req.user);
        if (p.trigger === 'player_message') {
          return JSON.stringify({
            kind: 'goal',
            mode: 'new',
            objective: '存 2 个橡木原木到箱子',
            criteria: [{
              id: 'dep',
              text: '指定箱子存入 2 个橡木原木',
              checks: [{ kind: 'container_deposited_at_least', position: chestPos, dimension: 'overworld', item: 'oak_log', count: 2 }],
            }],
            assumptions: [],
          });
        }
        if (calls === 2) return JSON.stringify({ kind: 'query', query: { type: 'inspect_block', position: chestPos } });
        if (calls === 3) {
          const ref = p.lastTool.data.result.data.ref;
          return JSON.stringify({
            kind: 'skill',
            purpose: '走近指定箱子并存入 2 个橡木原木',
            invocation: { id: 'store_items', params: { containerRef: ref, item: 'oak_log', count: 2 } },
          });
        }
        return JSON.stringify({
          kind: 'finish',
          assessment: {
            verdicts: [{ criterionId: 'dep', verdict: 'met', evidenceIds: [p.freshEvidenceId], explanation: '双侧对账存入 2 个原木' }],
            omittedRequirements: [],
            summary: '已存入 2 个橡木原木。',
          },
        });
      },
    },
  });
  try {
    await runtime.interaction.handle({ id: 'st-1', player: 'alice', text: '把2个原木存到(6,64,0)箱子', receivedAt: Date.now() });
    await (runtime.interaction as AgentLoop).whenIdle();
    const state = (runtime.interaction as AgentLoop).snapshot;
    assert.equal(state.goal?.status, 'completed');
    const receipts = goalReceiptsFromEvents(state.events, state.goal!.id);
    assert.deepEqual(receipts.deposits, [{ dimension: 'overworld', position: chestPos, item: 'oak_log', count: 2 }]);
    assert.equal(f.slots[9]?.count, 1);
  } finally {
    runtime.stop();
  }
});

test('V2 smelt_items validates furnace occupancy/fuel and completes full smelt cycle', async () => {
  const f = fixture('1.21.1');
  const furnacePos = new Vec3(4, 64, 0);
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  f.bot.blockAt = (p: Vec3) => ({ position: p, name: 'furnace', stateId: 9, getProperties: () => ({ lit: false }) });

  let inputSlot: any = null;
  let fuelSlot: any = null;
  let outputSlot: any = null;
  let fuelRemaining: number | null = 0;

  const makeFurnaceWindow = () => {
    const w = f.window('minecraft:furnace', 3);
    const updateWindowSlot = (name: string, delta: number) => {
      let idx = w.slots.findIndex((item: any, i: number) => i >= w.inventoryStart && i < w.inventoryEnd && item?.name === name);
      if (idx < 0) idx = w.slots.findIndex((item: any, i: number) => i >= w.inventoryStart && i < w.inventoryEnd && !item);
      const next = (w.slots[idx]?.count ?? 0) + delta;
      if (next <= 0) {
        if (idx >= 0) w.slots[idx] = null;
      } else {
        w.slots[idx] = { name, count: next, slot: idx, type: f.bot.registry.itemsByName[name].id, metadata: 0 };
      }
    };
    Object.assign(w, {
      progress: 0,
      get fuel() { return fuelRemaining; },
      inputItem: () => inputSlot,
      fuelItem: () => fuelSlot,
      outputItem: () => outputSlot,
      putInput: async (_type: number, _meta: unknown, count: number) => {
        updateWindowSlot('raw_iron', -count);
        inputSlot = { name: 'raw_iron', count, type: f.bot.registry.itemsByName.raw_iron.id, metadata: 0 };
      },
      putFuel: async (_type: number, _meta: unknown, count: number) => {
        updateWindowSlot('coal', -count);
        fuelSlot = { name: 'coal', count, type: f.bot.registry.itemsByName.coal.id, metadata: 0 };
        fuelRemaining = 1;
        setTimeout(() => {
          outputSlot = { name: 'iron_ingot', count: inputSlot?.count ?? 0, type: f.bot.registry.itemsByName.iron_ingot.id, metadata: 0 };
          inputSlot = null;
          f.bot.currentWindow?.emit('update');
        }, 15);
      },
      takeOutput: async () => {
        const taken = outputSlot;
        outputSlot = null;
        if (taken) updateWindowSlot(taken.name, taken.count);
      },
    });
    return w;
  };
  f.bot.openFurnace = async () => makeFurnaceWindow();
  f.bot.currentWindow = null;

  try {
    // Reject mismatched fuel / fuelCount pair at schema layer
    assert.throws(() => companionSkillSchema.parse({
      id: 'smelt_items',
      params: { furnaceRef: '00000000-0000-4000-8000-000000000001', input: 'raw_iron', output: 'iron_ingot', count: 2, fuel: 'coal' },
    }));

    putItem(f.bot, f.slots, 'raw_iron', 2);
    putItem(f.bot, f.slots, 'coal', 1);

    const inspect1 = f.actions.query({ type: 'inspect_block', position: { x: 4, y: 64, z: 0 } }) as any;
    const furnaceRef = inspect1.data.ref;

    // Occupied furnace blocks without overwriting
    inputSlot = { name: 'cobblestone', count: 4 };
    const occupied = await executeSkill(f.actions, {
      id: 'smelt_items',
      params: { furnaceRef, input: 'raw_iron', output: 'iron_ingot', count: 2, fuel: 'coal', fuelCount: 1 },
    }).result;
    assert.equal(occupied.status, 'blocked');
    assert.equal(occupied.error?.code, 'FURNACE_OCCUPIED');
    inputSlot = null;

    // No explicit fuel and no usable fuel in inventory -> FURNACE_NO_FUEL
    putItem(f.bot, f.slots, 'coal', 0);
    const noFuel = await executeSkill(f.actions, {
      id: 'smelt_items',
      params: { furnaceRef, input: 'raw_iron', output: 'iron_ingot', count: 2 },
    }).result;
    assert.equal(noFuel.status, 'blocked');
    assert.equal(noFuel.error?.code, 'FURNACE_NO_FUEL');
    putItem(f.bot, f.slots, 'coal', 1);

    // Full smelt cycle succeeds and verifies inventory gain
    const ok = await executeSkill(f.actions, {
      id: 'smelt_items',
      params: { furnaceRef, input: 'raw_iron', output: 'iron_ingot', count: 2, fuel: 'coal', fuelCount: 1 },
    }).result;
    assert.equal(ok.status, 'ok', JSON.stringify(ok));
    assert.equal((ok.data as any).output.smelted, 2);
    assert.equal(f.slots.filter((i): i is NonNullable<typeof i> => i?.name === 'iron_ingot').reduce((n, i) => n + i.count, 0), 2);
  } finally {
    f.actions.dispose();
  }
});

test('V2 gather_wood cancellation keeps native lease until settled', async () => {
  const f = makeForestWorld();
  let release!: () => void;
  f.bot.pathfinder.goto = () => new Promise<void>(resolve => { release = resolve; });
  const { controller, result } = executeSkill(f.actions, {
    id: 'gather_wood',
    params: { count: 2, woodType: 'oak_log' },
  });
  try {
    await tick();
    controller.stop('测试取消');
    const cancelled = await result;
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(controller.busy, true);
    release();
    await tick();
    assert.equal(controller.busy, false);
  } finally {
    release?.();
    f.actions.dispose();
  }
});

test('V2 deliver_to_player blocks safely, tosses verified count with recipientConfirmed=false, and completes delivered_to_player goal', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.chat = () => {};
  f.bot.whisper = () => {};
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  f.bot.lookAt = async () => {};
  f.bot.toss = async (itemType: number, _meta: unknown, count: number) => {
    const slot = f.slots.find(item => item?.type === itemType);
    if (!slot || slot.count < count) throw new Error('not enough');
    slot.count -= count;
    if (slot.count <= 0) f.slots[slot.slot] = null;
  };

  try {
    // Missing items blocks with 0 writes
    const noItems = await executeSkill(f.actions, {
      id: 'deliver_to_player',
      params: { player: 'alice', item: 'oak_log', count: 3 },
    }).result;
    assert.equal(noItems.status, 'blocked');
    assert.equal(noItems.error?.code, 'INSUFFICIENT_ITEMS');

    // Missing player blocks with 0 writes
    putItem(f.bot, f.slots, 'oak_log', 4);
    const noPlayer = await executeSkill(f.actions, {
      id: 'deliver_to_player',
      params: { player: 'alice', item: 'oak_log', count: 3 },
    }).result;
    assert.equal(noPlayer.status, 'blocked');
    assert.equal(noPlayer.error?.code, 'PLAYER_NOT_OBSERVED');

    // Player visible -> end-to-end V2 goal verified by delivered_to_player receipt
    f.bot.entities[7] = { id: 7, username: 'alice', name: 'player', position: new Vec3(5, 64, 0) };
    f.actions.dispose();

    let step = 0;
    const runtime = new CompanionRuntime(f.bot, {
      owners: ['alice'],
      agent: {
        approvedPromptHash: brainPromptManifest().hash,
        subscribeWorld: () => () => {},
        survival: false,
      },
      llm: {
        complete: async request => {
          const payload = JSON.parse(request.user);
          step++;
          if (payload.trigger === 'player_message') {
            return JSON.stringify({
              kind: 'goal', mode: 'new', objective: '给 alice 丢 3 个橡木原木',
              criteria: [{ id: 'del', text: '递给 alice 3 个橡木原木', checks: [{ kind: 'delivered_to_player', player: 'alice', item: 'oak_log', count: 3 }] }],
              assumptions: [],
            });
          }
          if (step === 2) {
            return JSON.stringify({
              kind: 'skill', purpose: '走近玩家并丢出 3 个原木',
              invocation: { id: 'deliver_to_player', params: { player: 'alice', item: 'oak_log', count: 3 } },
            });
          }
          return JSON.stringify({
            kind: 'finish',
            assessment: {
              verdicts: [{ criterionId: 'del', verdict: 'met', evidenceIds: [payload.freshEvidenceId], explanation: '已走近并丢出 3 个橡木原木' }],
              omittedRequirements: [],
              summary: '已走到你面前并丢出 3 个橡木原木，请记得捡起。',
            },
          });
        },
      },
    });
    try {
      await runtime.interaction.handle({ id: 'del-1', player: 'alice', text: '给我 3 个橡木原木', receivedAt: Date.now() });
      await runtime.interaction.whenIdle();
      const state = runtime.interaction.snapshot;
      assert.equal(state.goal?.status, 'completed');
      const receipts = goalReceiptsFromEvents(state.events, state.goal!.id);
      assert.deepEqual(receipts.deliveries, [{ player: 'alice', item: 'oak_log', count: 3, recipientConfirmed: false }]);
      assert.equal(f.slots.filter((i): i is NonNullable<typeof i> => i?.name === 'oak_log').reduce((n, i) => n + i.count, 0), 1);
    } finally {
      runtime.stop();
    }
  } finally {
    f.actions.dispose();
  }
});

test('V2 mine_blocks checks required pickaxe tier, auto-equips tool, maps ore drops, and updates collection ledger once', async () => {
  const f = fixture('1.21.1');
  const blocks = new Map<string, string>([
    ['2,64,0', 'iron_ore'],
    ['3,64,0', 'iron_ore'],
  ]);
  const key = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.blockAt = (p: Vec3) => {
    const name = blocks.get(key(p)) ?? (p.y < 64 ? 'stone' : 'air');
    return {
      name, position: p.clone(), stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air', getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = ({ matching, count }: any) => [...blocks]
    .filter(([, name]) => matching.includes(f.bot.registry.blocksByName[name].id))
    .slice(0, count)
    .map(([coords]) => new Vec3(...coords.split(',').map(Number) as [number, number, number]));
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  f.bot.lookAt = async () => {};
  f.bot.canDigBlock = () => true;
  f.bot.stopDigging = () => {};
  f.bot.equip = async (item: any, dest: string) => { if (dest === 'hand') f.bot.heldItem = item; };
  f.bot.dig = async (block: any) => {
    blocks.delete(key(block.position));
    const existing = f.slots.find(i => i?.name === 'raw_iron');
    putItem(f.bot, f.slots, 'raw_iron', (existing?.count ?? 0) + 1);
  };

  try {
    // Wooden pickaxe is insufficient for iron_ore -> blocks with 0 writes
    putItem(f.bot, f.slots, 'wooden_pickaxe', 1);
    const underTier = await executeSkill(f.actions, {
      id: 'mine_blocks',
      params: { block: 'iron_ore', count: 2 },
    }).result;
    assert.equal(underTier.status, 'blocked');
    assert.equal(underTier.error?.code, 'MISSING_REQUIRED_TOOL');
    assert.equal(blocks.size, 2, 'must not dig iron_ore with wooden pickaxe');

    // Stone pickaxe qualifies -> auto-equips and mines 2 iron_ore -> 2 raw_iron
    putItem(f.bot, f.slots, 'stone_pickaxe', 1);
    const ok = await executeSkill(f.actions, {
      id: 'mine_blocks',
      params: { block: 'iron_ore', count: 2 },
    }).result;
    assert.equal(ok.status, 'ok', JSON.stringify(ok));
    assert.equal(f.bot.heldItem?.name, 'stone_pickaxe');
    assert.equal((ok.data as any).output.collected, 2);
    assert.equal((ok.data as any).output.dropItem, 'raw_iron');
    assert.deepEqual((ok.data as any).output.collection, { source: 'mine_blocks', items: { raw_iron: 2 } });
    assert.equal(f.slots.filter((i): i is NonNullable<typeof i> => i?.name === 'raw_iron').reduce((n, i) => n + i.count, 0), 2);
  } finally {
    f.actions.dispose();
  }
});

test('V2 mine_blocks prefers exposed rock-face blocks over closer buried underground blocks', async () => {
  const f = fixture('1.21.1');
  const dug: string[] = [];
  const key = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const buriedStone = new Vec3(0, 61, 0);   // distance 3 straight underground, all 6 neighbors solid dirt/stone
  const exposedStone = new Vec3(4, 64, 0);  // distance 4 on cliff face, adjacent to air
  const removed = new Set<string>();
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.blockAt = (p: Vec3) => {
    const k = key(p);
    let name = 'air';
    if (!removed.has(k)) {
      if (k === key(exposedStone)) name = 'stone';
      else if (p.y <= 63) name = p.y <= 61 ? 'stone' : 'dirt';
    }
    return {
      name, position: p.clone(), stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air', getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = () => [buriedStone, exposedStone].filter(p => !removed.has(key(p)));
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  f.bot.lookAt = async () => {};
  f.bot.canDigBlock = () => true;
  f.bot.stopDigging = () => {};
  f.bot.equip = async (item: any, dest: string) => { if (dest === 'hand') f.bot.heldItem = item; };
  f.bot.dig = async (block: any) => {
    dug.push(key(block.position));
    removed.add(key(block.position));
    const existing = f.slots.find(i => i?.name === 'cobblestone');
    putItem(f.bot, f.slots, 'cobblestone', (existing?.count ?? 0) + 1);
  };

  try {
    putItem(f.bot, f.slots, 'wooden_pickaxe', 1);
    const res = await executeSkill(f.actions, { id: 'mine_blocks', params: { block: 'stone', count: 1 } }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.deepEqual(dug, [key(exposedStone)], 'should dig exposed cliff stone before closer buried stone');
  } finally {
    f.actions.dispose();
  }
});

test('V2 smelt_items auto-crafts and places a furnace when furnaceRef is omitted and cobblestone >= 8', async () => {
  const f = makeCraftingWorld(true);
  const blocks = new Map<string, any>();
  const key = (x: number, y: number, z: number) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) {
    blocks.set(key(x, 63, z), {
      position: new Vec3(x, 63, z), name: 'stone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]],
      stateId: 1, getProperties: () => ({}),
    });
    blocks.set(key(x, 64, z), {
      position: new Vec3(x, 64, z), name: 'air', boundingBox: 'empty', shapes: [],
      stateId: 0, getProperties: () => ({}),
    });
  }
  blocks.set(key(3, 64, 0), {
    position: new Vec3(3, 64, 0), name: 'crafting_table', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]],
    stateId: 58, getProperties: () => ({}),
  });
  f.bot.blockAt = (p: Vec3) => blocks.get(key(p.x, p.y, p.z))
    ?? { position: p.floored(), name: 'air', boundingBox: 'empty', stateId: 0, getProperties: () => ({}) };
  f.bot.findBlocks = ({ matching }: any) => {
    const ids = new Set(Array.isArray(matching) ? matching : [matching]);
    const out: Vec3[] = [];
    for (const b of blocks.values()) {
      const id = f.bot.registry.blocksByName[b.name]?.id;
      if (id !== undefined && ids.has(id)) out.push(b.position);
    }
    return out;
  };
  f.bot.equip = async (item: any, dest: string) => { if (dest === 'hand') f.bot.heldItem = item; };
  f.bot.placeBlock = async (reference: any, face: Vec3) => {
    const dest = reference.position.offset(face.x, face.y, face.z);
    const held = f.bot.heldItem;
    blocks.set(key(dest.x, dest.y, dest.z), {
      position: dest.floored(), name: held.name, boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]],
      stateId: 61, getProperties: () => ({}),
    });
    addItem(f.bot, f.slots, held.name, -1);
    f.bot.heldItem = null;
  };
  let inputSlot: any = null, fuelSlot: any = null, outputSlot: any = null, fuelRemaining = 0;
  f.bot.openFurnace = async () => {
    const w = f.window('minecraft:furnace', 3);
    const updateWindowSlot = (name: string, delta: number) => {
      let idx = w.slots.findIndex((item: any, i: number) => i >= w.inventoryStart && i < w.inventoryEnd && item?.name === name);
      if (idx < 0) idx = w.slots.findIndex((item: any, i: number) => i >= w.inventoryStart && i < w.inventoryEnd && !item);
      const next = (w.slots[idx]?.count ?? 0) + delta;
      w.slots[idx] = next <= 0 ? null : { name, count: next, slot: idx, type: f.bot.registry.itemsByName[name].id, metadata: 0 };
    };
    Object.assign(w, {
      progress: 0,
      get fuel() { return fuelRemaining; },
      inputItem: () => inputSlot,
      fuelItem: () => fuelSlot,
      outputItem: () => outputSlot,
      putInput: async (_t: number, _m: unknown, count: number) => {
        updateWindowSlot('raw_iron', -count);
        inputSlot = { name: 'raw_iron', count, type: f.bot.registry.itemsByName.raw_iron.id, metadata: 0 };
      },
      putFuel: async (_t: number, _m: unknown, count: number) => {
        updateWindowSlot('coal', -count);
        fuelSlot = { name: 'coal', count, type: f.bot.registry.itemsByName.coal.id, metadata: 0 };
        fuelRemaining = 1;
        setTimeout(() => {
          outputSlot = { name: 'iron_ingot', count: inputSlot?.count ?? 0, type: f.bot.registry.itemsByName.iron_ingot.id, metadata: 0 };
          inputSlot = null;
          f.bot.currentWindow?.emit('update');
        }, 15);
      },
      takeOutput: async () => {
        const taken = outputSlot;
        outputSlot = null;
        if (taken) updateWindowSlot(taken.name, taken.count);
      },
    });
    return w;
  };
  f.bot.currentWindow = null;

  try {
    // No furnace and no cobblestone -> blocks cleanly with FURNACE_REQUIRED
    putItem(f.bot, f.slots, 'raw_iron', 2);
    putItem(f.bot, f.slots, 'coal', 1);
    const missing = await executeSkill(f.actions, {
      id: 'smelt_items',
      params: { input: 'raw_iron', output: 'iron_ingot', count: 2, fuel: 'coal', fuelCount: 1 },
    }).result;
    assert.equal(missing.status, 'blocked');
    assert.equal(missing.error?.code, 'FURNACE_REQUIRED');

    // Add 8 cobblestone -> auto-crafts furnace at crafting_table, places it, and smelts 2 iron_ingot
    putItem(f.bot, f.slots, 'cobblestone', 8);
    const ok = await executeSkill(f.actions, {
      id: 'smelt_items',
      params: { input: 'raw_iron', output: 'iron_ingot', count: 2, fuel: 'coal', fuelCount: 1 },
    }).result;
    assert.equal(ok.status, 'ok', JSON.stringify(ok));
    assert.equal((ok.data as any).output.craftedFurnace, true);
    assert.equal((ok.data as any).output.placedFurnace, true);
    assert.equal((ok.data as any).output.smelted, 2);
    assert.equal(f.slots.filter((i): i is NonNullable<typeof i> => i?.name === 'iron_ingot').reduce((n, i) => n + i.count, 0), 2);
  } finally {
    f.actions.dispose();
  }
});

test('V2 explore_for_resource hops outward across safe ground until discovering target block and blocks honestly if absent', async () => {
  const f = fixture('1.21.1');
  const ironPos = new Vec3(22, 64, 0);
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    let name = 'air';
    if (x === ironPos.x && y === ironPos.y && z === ironPos.z) name = 'iron_ore';
    else if (y <= 63) name = 'grass_block';
    return {
      name, position: new Vec3(x, y, z), stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air', getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = ({ matching, maxDistance }: any) => {
    const id = f.bot.registry.blocksByName.iron_ore.id;
    if (matching.includes(id) && f.bot.entity.position.distanceTo(ironPos) <= maxDistance) {
      return [ironPos.clone()];
    }
    return [];
  };
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };

  try {
    // At x=0, iron_ore at x=22 is beyond searchRadius=12 -> hops +X to x=12, discovers iron_ore at x=22
    const found = await executeSkill(f.actions, {
      id: 'explore_for_resource',
      params: { blocks: ['iron_ore'], exposedOnly: true, stepDistance: 12, maxHops: 4, searchRadius: 12 },
    }).result;
    assert.equal(found.status, 'ok', JSON.stringify(found));
    assert.equal((found.data as any).output.found, true);
    assert.equal((found.data as any).output.hops, 1);
    assert.equal((found.data as any).output.matches[0].name, 'iron_ore');

    // Search for absent block -> bounded exploration ends honestly with RESOURCE_NOT_FOUND_IN_EXPLORATION
    f.bot.entity.position = new Vec3(0, 64, 0);
    const missing = await executeSkill(f.actions, {
      id: 'explore_for_resource',
      params: { blocks: ['diamond_ore'], exposedOnly: true, stepDistance: 10, maxHops: 2, searchRadius: 10 },
    }).result;
    assert.equal(missing.status, 'blocked');
    assert.equal(missing.error?.code, 'RESOURCE_NOT_FOUND_IN_EXPLORATION');
    assert.equal((missing.data as any).output.hops, 2);
  } finally {
    f.actions.dispose();
  }
});

test('V2 explore_for_resource covers all four compass quadrants and ignores buried stone when exposedOnly is true', async () => {
  const f = fixture('1.21.1');
  const westExposedStone = new Vec3(-22, 64, 0);
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    let name = 'air';
    if (x === westExposedStone.x && y === westExposedStone.y && z === westExposedStone.z) name = 'stone';
    else if (y === 63) name = 'grass_block';
    else if (y === 62 || y === 61) name = 'dirt';
    else if (y <= 60) name = 'stone'; // solid buried underground stone everywhere!
    return {
      name, position: new Vec3(x, y, z), stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air', getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = ({ matching, maxDistance, useExtraInfo }: any) => {
    const stoneId = f.bot.registry.blocksByName.stone.id;
    if (!matching.includes(stoneId)) return [];
    const candidates = [
      new Vec3(Math.floor(f.bot.entity.position.x), 59, Math.floor(f.bot.entity.position.z)), // buried directly underneath
      westExposedStone.clone(),
    ].filter(p => f.bot.entity.position.distanceTo(p) <= maxDistance);
    if (typeof useExtraInfo === 'function') {
      return candidates.filter(p => useExtraInfo(f.bot.blockAt(p)));
    }
    return candidates;
  };
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };

  try {
    const res = await executeSkill(f.actions, {
      id: 'explore_for_resource',
      params: { blocks: ['stone'], exposedOnly: true, stepDistance: 12, maxHops: 4, searchRadius: 12 },
    }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.equal((res.data as any).output.found, true);
    assert.equal((res.data as any).output.hops, 3); // East -> South -> West!
    assert.deepEqual((res.data as any).output.matches[0].position, { x: -22, y: 64, z: 0 });
  } finally {
    f.actions.dispose();
  }
});

test('observe_targets placements supports 1-layer snow, short_grass, and 1-block ledges while rejecting deep snow', () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    let name = 'air';
    let layers = 1;
    if (y === 63) name = 'stone';
    else if (y === 64 && x === 1 && z === 0) { name = 'snow'; layers = 1; }
    else if (y === 64 && x === -1 && z === 0) { name = 'snow'; layers = 3; } // deep snow must be rejected!
    else if (y === 64 && x === 0 && z === 1) name = 'short_grass';
    else if (y === 64 && x === 2 && z === 0) name = 'stone'; // raised 1-block ledge
    else if ((y === 64 || y === 65) && !(x === 0 && z === 0) && !(x === 2 && z === 0)) name = 'stone'; // wall elsewhere
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: f.bot.registry.blocksByName[name].minStateId + (name === 'snow' ? layers - 1 : 0),
      boundingBox: ['air', 'short_grass', 'snow'].includes(name) ? 'empty' : 'block',
      shapes: name === 'stone' ? [[0, 0, 0, 1, 1, 1]] : [],
      diggable: name !== 'air',
      getProperties: () => (name === 'snow' ? { layers } : {}),
    };
  };
  try {
    const q = f.actions.query({ type: 'observe_targets', placements: true, radius: 4, limit: 16 });
    assert.equal(q.status, 'succeeded');
    const positions = ((q.data as any).targets as Array<{ position: { x: number; y: number; z: number } }>).map(t => `${t.position.x},${t.position.y},${t.position.z}`);
    assert.ok(positions.includes('1,64,0'), `expected 1-layer snow placement, got ${JSON.stringify(positions)}`);
    assert.ok(positions.includes('0,64,1'), `expected short_grass placement, got ${JSON.stringify(positions)}`);
    assert.ok(positions.includes('2,65,0'), `expected raised +1 ledge placement, got ${JSON.stringify(positions)}`);
    assert.ok(!positions.includes('-1,64,0'), `deep snow (layers=3) must not be offered as placement: ${JSON.stringify(positions)}`);
  } finally {
    f.actions.dispose();
  }
});

test('V2 mine_blocks prefers eye-level wall blocks over closer below-feet floor blocks to avoid pit self-trapping', async () => {
  const f = fixture('1.21.1');
  const floorStone = new Vec3(1, 63, 0); // closer (dist 1.4), but floor level (dy = -1)
  const wallStone = new Vec3(3, 64, 0);  // slightly farther (dist 3.0), eye/wall level (dy = 0)
  const dug: string[] = [];
  const removed = new Set<string>();
  const key = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.blockAt = (p: Vec3) => {
    const k = key(p);
    let name = 'air';
    if (!removed.has(k)) {
      if (k === key(floorStone) || k === key(wallStone)) name = 'stone';
      else if (p.y <= 63) name = 'stone';
    }
    return {
      name, position: p.clone(), stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air', getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = () => [floorStone, wallStone].filter(p => !removed.has(key(p)));
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  f.bot.lookAt = async () => {};
  f.bot.canDigBlock = () => true;
  f.bot.stopDigging = () => {};
  f.bot.equip = async (item: any, dest: string) => { if (dest === 'hand') f.bot.heldItem = item; };
  f.bot.dig = async (block: any) => {
    dug.push(key(block.position));
    removed.add(key(block.position));
    const existing = f.slots.find(i => i?.name === 'cobblestone');
    putItem(f.bot, f.slots, 'cobblestone', (existing?.count ?? 0) + 1);
  };
  try {
    putItem(f.bot, f.slots, 'wooden_pickaxe', 1);
    const res = await executeSkill(f.actions, { id: 'mine_blocks', params: { block: 'stone', count: 1 } }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.deepEqual(dug, [key(wallStone)], 'should mine eye-level wall stone before digging into the floor');
  } finally {
    f.actions.dispose();
  }
});

test('V2 mine_blocks avoids lava-adjacent and cliff-drop stone and mines walkable stand-spot stone', async () => {
  const f = fixture('1.21.1');
  const lavaStone = new Vec3(2, 64, 0);
  const cliffStone = new Vec3(3, 64, 0);
  const safeStone = new Vec3(5, 64, 0);
  const dug: string[] = [];
  const removed = new Set<string>();
  const key = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.blockAt = (p: Vec3) => {
    const k = key(p);
    let name = 'air';
    if (!removed.has(k)) {
      if (k === '2,64,1') name = 'lava';
      else if (k === key(lavaStone) || k === key(cliffStone) || k === key(safeStone)) name = 'stone';
      else if (p.x === 3 && p.z === 0 && p.y <= 63 && p.y >= 61) name = 'air'; // cliff chasm below cliffStone
      else if (p.y <= 63) name = 'dirt';
    }
    return {
      name, position: p.clone(), stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' || name === 'lava' ? 'empty' : 'block', diggable: name !== 'air' && name !== 'lava', getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = () => [lavaStone, cliffStone, safeStone].filter(p => !removed.has(key(p)));
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  f.bot.lookAt = async () => {};
  f.bot.canDigBlock = () => true;
  f.bot.stopDigging = () => {};
  f.bot.equip = async (item: any, dest: string) => { if (dest === 'hand') f.bot.heldItem = item; };
  f.bot.dig = async (block: any) => {
    dug.push(key(block.position));
    removed.add(key(block.position));
    putItem(f.bot, f.slots, 'cobblestone', 1);
  };
  try {
    putItem(f.bot, f.slots, 'wooden_pickaxe', 1);
    const res = await executeSkill(f.actions, { id: 'mine_blocks', params: { block: 'stone', count: 1 } }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.deepEqual(dug, [key(safeStone)], 'must skip lava-adjacent and cliff-overhang stones');
  } finally {
    f.actions.dispose();
  }
});

test('V2 mine_blocks skips unreachable cliff cluster after one failure and jumps to walkable outcrop', async () => {
  const f = fixture('1.21.1');
  const cliffCluster = [
    new Vec3(4, 65, 0), new Vec3(4, 65, 1), new Vec3(4, 65, 2), new Vec3(5, 65, 0), new Vec3(5, 65, 1),
  ];
  const walkableOutcrop = [new Vec3(12, 70, 0), new Vec3(12, 70, 1)];
  const dug: string[] = [];
  const navTargets: Array<{ x: number; y: number; z: number }> = [];
  const removed = new Set<string>();
  const key = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  f.bot.entity.position = new Vec3(0, 65, 0);
  f.bot.blockAt = (p: Vec3) => {
    const k = key(p);
    let name = 'air';
    if (!removed.has(k)) {
      if ([...cliffCluster, ...walkableOutcrop].some(b => key(b) === k)) name = 'stone';
      else if (p.x >= 10 && p.y <= 69) name = 'dirt';
      else if (p.x < 10 && p.y <= 64) name = 'dirt';
    }
    return {
      name, position: p.clone(), stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air', getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = () => [...cliffCluster, ...walkableOutcrop].filter(p => !removed.has(key(p)));
  f.bot.pathfinder.goto = async (goal: any) => {
    navTargets.push({ x: goal.x, y: goal.y, z: goal.z });
    if (goal.x <= 6) {
      throw new Error('Took to long to decide path to goal!');
    }
    f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z);
  };
  f.bot.lookAt = async () => {};
  f.bot.canDigBlock = () => true;
  f.bot.stopDigging = () => {};
  f.bot.equip = async (item: any, dest: string) => { if (dest === 'hand') f.bot.heldItem = item; };
  f.bot.dig = async (block: any) => {
    dug.push(key(block.position));
    removed.add(key(block.position));
    const existing = f.slots.find(i => i?.name === 'cobblestone');
    putItem(f.bot, f.slots, 'cobblestone', (existing?.count ?? 0) + 1);
  };
  try {
    putItem(f.bot, f.slots, 'wooden_pickaxe', 1);
    const res = await executeSkill(f.actions, { id: 'mine_blocks', params: { block: 'stone', count: 2 } }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    const cliffAttempts = navTargets.filter(t => t.x <= 6).length;
    assert.equal(cliffAttempts, 1, `should fail cliff cluster once and jump to outcrop, got ${cliffAttempts} attempts`);
    assert.deepEqual(dug, walkableOutcrop.map(key));
  } finally {
    f.actions.dispose();
  }
});

test('V2 mine_blocks peels a 2-block-tall soft hillside doorway to expose buried stone without mousehole trapping', async () => {
  const f = fixture('1.21.1');
  const coverHead = new Vec3(2, 65, 0);
  const coverFoot = new Vec3(2, 64, 0);
  const buriedStone = new Vec3(3, 64, 0);
  const dug: Array<{ pos: string; name: string }> = [];
  const removed = new Set<string>();
  const key = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.blockAt = (p: Vec3) => {
    const k = key(p);
    let name = 'air';
    if (!removed.has(k)) {
      if (k === key(buriedStone)) name = 'stone';
      else if (k === key(coverFoot) || k === key(coverHead)) name = 'dirt';
      else if (p.x >= 3 && p.y >= 64 && p.y <= 66) name = 'dirt'; // buried inside hillside
      else if (p.y <= 63) name = 'dirt';
    }
    return {
      name, position: p.clone(), stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air', getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = () => removed.has(key(buriedStone)) ? [] : [buriedStone];
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  f.bot.lookAt = async () => {};
  f.bot.canDigBlock = () => true;
  f.bot.stopDigging = () => {};
  f.bot.equip = async (item: any, dest: string) => { if (dest === 'hand') f.bot.heldItem = item; };
  f.bot.dig = async (block: any) => {
    dug.push({ pos: key(block.position), name: block.name });
    removed.add(key(block.position));
    if (block.name === 'stone') putItem(f.bot, f.slots, 'cobblestone', 1);
  };
  try {
    putItem(f.bot, f.slots, 'wooden_pickaxe', 1);
    const res = await executeSkill(f.actions, { id: 'mine_blocks', params: { block: 'stone', count: 1 } }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.deepEqual(dug, [
      { pos: key(coverHead), name: 'dirt' },
      { pos: key(coverFoot), name: 'dirt' },
      { pos: key(buriedStone), name: 'stone' },
    ]);
  } finally {
    f.actions.dispose();
  }
});

test('V2 mine_blocks uses range:0 to step onto a close uncollected drop instead of a no-op range:2', async () => {
  const f = fixture('1.21.1');
  const wallStone = new Vec3(2, 64, 0);
  const removed = new Set<string>();
  const dropNavRanges: number[] = [];
  const key = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  f.bot.entity.position = new Vec3(1, 64, 0);
  f.bot.blockAt = (p: Vec3) => {
    const k = key(p);
    let name = 'air';
    if (!removed.has(k)) {
      if (k === key(wallStone)) name = 'stone';
      else if (p.y <= 63) name = 'stone';
    }
    return {
      name, position: p.clone(), stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air', getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = () => removed.has(key(wallStone)) ? [] : [wallStone];
  f.bot.pathfinder.goto = async (goal: any) => {
    dropNavRanges.push(goal.rangeSq);
    f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z);
    if (goal.rangeSq === 0 && f.bot.entities[77]) {
      delete f.bot.entities[77];
      putItem(f.bot, f.slots, 'cobblestone', 1);
    }
  };
  f.bot.lookAt = async () => {};
  f.bot.canDigBlock = () => true;
  f.bot.stopDigging = () => {};
  f.bot.equip = async (item: any, dest: string) => { if (dest === 'hand') f.bot.heldItem = item; };
  f.bot.dig = async (block: any) => {
    removed.add(key(block.position));
    // Spawn drop 1.6 blocks away (outside immediate auto-pickup, inside range<=1.9)
    f.bot.entities[77] = {
      id: 77, name: 'item', position: new Vec3(2.6, 64, 0),
      getDroppedItem: () => ({ name: 'cobblestone', count: 1 }),
    };
  };
  try {
    putItem(f.bot, f.slots, 'wooden_pickaxe', 1);
    const res = await executeSkill(f.actions, { id: 'mine_blocks', params: { block: 'stone', count: 1 } }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.deepEqual(dropNavRanges, [0], 'should step directly onto close drop with range:0');
  } finally {
    f.actions.dispose();
  }
});

test('V2 deliver_to_player retreats safely onto solid ground after tossing and skips retreat on cliffs', async () => {
  const f = fixture('1.21.1');
  const key = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  let cliffMode = false;
  const navTargets: Vec3[] = [];
  f.bot.entity.position = new Vec3(2, 64, 0);
  f.bot.entities[7] = { id: 7, username: 'alice', name: 'player', position: new Vec3(4, 64, 0) };
  f.bot.blockAt = (p: Vec3) => {
    const k = key(p);
    let name = 'air';
    if (p.y <= 63) {
      // In cliffMode, everything behind bot (x <= 1) is an open pit/cliff
      name = cliffMode && p.x <= 1 ? 'air' : 'grass_block';
    }
    return {
      name, position: p.clone(), stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air', getProperties: () => ({}),
    };
  };
  f.bot.pathfinder.goto = async (goal: any) => {
    const target = new Vec3(goal.x, goal.y, goal.z);
    navTargets.push(target);
    f.bot.entity.position = target;
  };
  f.bot.lookAt = async () => {};
  f.bot.toss = async (itemType: number, _meta: unknown, count: number) => {
    const slot = f.slots.find(item => item?.type === itemType);
    if (!slot || slot.count < count) throw new Error('not enough');
    slot.count -= count;
    if (slot.count <= 0) f.slots[slot.slot] = null;
  };
  try {
    putItem(f.bot, f.slots, 'oak_planks', 4);
    const safeRes = await executeSkill(f.actions, {
      id: 'deliver_to_player',
      params: { player: 'alice', item: 'oak_planks', count: 4 },
    }).result;
    assert.equal(safeRes.status, 'ok', JSON.stringify(safeRes));
    assert.equal((safeRes.data as any).output.retreated, true);
    assert.ok(f.bot.entity.position.x <= 1, `should retreat away from player at x=4, got x=${f.bot.entity.position.x}`);

    // Cliff behind bot -> skip retreat safely without falling off
    cliffMode = true;
    navTargets.length = 0;
    f.bot.entity.position = new Vec3(2, 64, 0);
    putItem(f.bot, f.slots, 'oak_planks', 4);
    const cliffRes = await executeSkill(f.actions, {
      id: 'deliver_to_player',
      params: { player: 'alice', item: 'oak_planks', count: 4 },
    }).result;
    assert.equal(cliffRes.status, 'ok', JSON.stringify(cliffRes));
    assert.equal((cliffRes.data as any).output.retreated, false);
    assert.equal(navTargets.length, 0, 'must not step onto cliff air');
  } finally {
    f.actions.dispose();
  }
});

test('V2 mine_blocks avoids retrying the same unreachable standSpot and stops early with NO_REACHABLE_TARGET', async () => {
  const f = fixture('1.21.1');
  const stonePos = new Vec3(5, 64, 0);
  const visitedStandSpots: string[] = [];
  const key = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.blockAt = (p: Vec3) => {
    const k = key(p);
    let name = 'air';
    if (k === key(stonePos)) name = 'stone';
    else if (p.y <= 63) name = 'dirt';
    return {
      name, position: p.clone(), stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air', getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = () => [stonePos];
  f.bot.pathfinder.goto = async (goal: any) => {
    visitedStandSpots.push(`${Math.floor(goal.x)},${Math.floor(goal.y)},${Math.floor(goal.z)}`);
    throw new Error('NoPath');
  };
  f.bot.equip = async (item: any, dest: string) => { if (dest === 'hand') f.bot.heldItem = item; };
  try {
    putItem(f.bot, f.slots, 'wooden_pickaxe', 1);
    const res = await executeSkill(f.actions, { id: 'mine_blocks', params: { block: 'stone', count: 2 } }).result;
    assert.equal(res.status, 'blocked');
    assert.equal(res.error?.code, 'NO_REACHABLE_TARGET');
    assert.equal(visitedStandSpots.length, 1, 'should fail once on the only candidate zone and stop early');
  } finally {
    f.actions.dispose();
  }
});

test('V2 store_items supports direct distant position (>32 blocks) without initial containerRef', async () => {
  const f = fixture('1.21.1');
  const chestPos = new Vec3(90, 64, 1);
  f.bot.entity.position = new Vec3(50, 64, 1); // 40 blocks away (> 32-block observation limit)
  putItem(f.bot, f.slots, 'raw_iron', 34);
  f.bot.blockAt = (p: Vec3) => {
    const isChest = p.x === 90 && p.y === 64 && p.z === 1;
    const isFloor = p.y <= 63;
    return {
      position: p.clone(),
      name: isChest ? 'chest' : isFloor ? 'stone' : 'air',
      stateId: f.bot.registry.blocksByName[isChest ? 'chest' : isFloor ? 'stone' : 'air'].minStateId,
      boundingBox: isChest || isFloor ? 'block' : 'empty',
      diggable: !isChest && isFloor,
      getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = () => [chestPos];
  f.bot.pathfinder.goto = async (goal: any) => {
    f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z);
  };
  const w = f.window('chest');
  w.deposit = async (_type: number, _metadata: unknown, count: number) => {
    const source = w.slots[3];
    assert.equal(source?.name, 'raw_iron');
    source.count -= count;
    if (source.count <= 0) w.slots[3] = null;
    w.slots[0] = Object.assign(Object.create(Object.getPrototypeOf(source)), source, { count, slot: 0 });
  };
  f.bot.openContainer = async () => { f.bot.currentWindow = w; return w; };
  f.bot.currentWindow = null;

  try {
    const res = await executeSkill(f.actions, {
      id: 'store_items',
      params: { position: { x: 90, y: 64, z: 1 }, item: 'raw_iron', count: 34 },
    }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.equal((res.data as any).output.deposited, 34);
    assert.deepEqual((res.data as any).output.position, { x: 90, y: 64, z: 1 });
  } finally {
    f.actions.dispose();
  }
});
