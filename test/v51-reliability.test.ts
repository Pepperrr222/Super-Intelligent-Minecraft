import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { Vec3 } from 'vec3';
import { fixture, tick, makeItem } from './fixtures.js';
import {
  LivingCompanionLoop,
  type LivingActionPort,
  type LivingCompanionLoopOptions,
  type LivingSnapshot,
  type LivingVec3,
} from '../src/living/living-loop.js';
import { loadCompanionPersona } from '../src/companion-persona.js';
import {
  companionSkillBudget,
  companionSkillSchema,
  createCompanionSkills,
} from '../src/companion-skills.js';
import { ActionController } from '../src/controller.js';
import { CompanionRuntime } from '../src/runtime.js';
import { AgentLoop } from '../src/agent-loop.js';
import { ActionExecutor } from '../src/executor.js';
import { SkillRegistry } from '../src/skill-runtime.js';
import { TaskScheduler } from '../src/scheduler.js';
import { brainPromptManifest } from '../src/agent-brain.js';
import { availableOperations } from '../src/basic-operations.js';
import { consumePrerequisite } from '../src/agent-preflight.js';
import type { BasicOperation } from '../src/schema.js';

const require = createRequire(import.meta.url);
const native = createRequire(require.resolve('mineflayer'));
const EXPECTED_PROMPT_HASH = 'b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505';
const DEFAULT_PERSONA = loadCompanionPersona({ cwd: 'test', env: {}, botName: 'Bot' });

type Point = { x: number; y: number; z: number };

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

function countSlot(slots: Array<any>, name: string) {
  return slots.filter(i => i?.name === name).reduce((n, i) => n + i.count, 0);
}

function executeSkill(actions: any, input: unknown, deadline = Date.now() + 30_000) {
  const skill = companionSkillSchema.parse(input);
  const controller = new ActionController(actions, createCompanionSkills());
  return {
    controller,
    result: controller.execute({
      taskId: 'v51-skill-test',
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

function makeSnapshot(position: Point, inventory: Array<{ name: string; count: number }>, heldItem?: { name: string }) {
  return {
    version: '1.21.1',
    sessionId: 'v51-session',
    dimension: 'overworld',
    position,
    inventory,
    heldItem: heldItem ?? null,
  };
}

function registerFakePosition(state: any, position: Point) {
  const floored = { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
  const ref = `pos:${floored.x},${floored.y},${floored.z}:${state.refs.size}`;
  state.refs.set(ref, floored);
  return { target: { ref } };
}

function makeFakePort(handlers: {
  state?: Record<string, any>;
  query: (input: any, state: any) => any;
  execute?: (action: any, state: any, opts?: any) => any | Promise<any>;
}) {
  const state: any = { operations: [], queries: [], refs: new Map(), ...(handlers.state ?? {}) };
  const port: any = {
    busy: false,
    executor: undefined,
    stop() {},
    query(input: any) {
      state.queries.push(input);
      try {
        return { status: 'succeeded', data: handlers.query(input, state) };
      } catch (error) {
        return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
      }
    },
    async execute(action: any, opts?: any) {
      state.operations.push(action);
      const result = await (handlers.execute ? handlers.execute(action, state, opts) : undefined);
      return result ?? { status: 'succeeded', data: { evidence: 'client_observed' } };
    },
  };
  return { port, state };
}

const botPos = (x = 0, y = 64, z = 0): LivingVec3 => ({ x, y, z });
function snapshotWith(overrides: Partial<LivingSnapshot> = {}): LivingSnapshot {
  return {
    position: botPos(),
    health: 20,
    food: 20,
    dimension: 'overworld',
    inventory: [],
    entities: [],
    onGround: true,
    inWater: false,
    inLava: false,
    onFire: false,
    feetBlock: 'air',
    headBlock: 'air',
    belowBlock: 'stone',
    ...overrides,
  };
}

test('V5.1 prompt hash remains pinned to sim-v4-0', () => {
  assert.equal(brainPromptManifest().hash, EXPECTED_PROMPT_HASH);
});

test('V5.1 LivingLoop silent stroll records wander without speech and readSnapshot bypasses action queries', async () => {
  const queries: unknown[] = [];
  const calls: any[] = [];
  const said: Array<{ player: string; text: string }> = [];
  let readCalls = 0;
  const snapshot = snapshotWith({
    entities: [{ id: 7, username: 'alice', type: 'player', position: botPos(4, 64, 0), health: 20 }],
  });
  const port: LivingActionPort = {
    query: input => {
      queries.push(input);
      return { status: 'succeeded', data: snapshot };
    },
    execute: async action => {
      calls.push(action);
      return { status: 'succeeded' };
    },
  };
  const loop = new LivingCompanionLoop({
    actions: port,
    readSnapshot: () => {
      readCalls++;
      return snapshot;
    },
    botName: 'Bot',
    owners: ['alice'],
    persona: DEFAULT_PERSONA,
    getWorld: () => ({ timeOfDay: 6000, weather: 'clear' }),
    now: () => 6000,
    idleStrollMs: 0,
    coactivityIdleMs: Number.MAX_SAFE_INTEGER,
    rng: () => 0,
    isSafeDestination: () => true,
    say: (player, text) => { said.push({ player, text }); },
  });
  await loop.tick();
  assert.equal(readCalls, 1);
  assert.equal(queries.length, 0, 'readSnapshot must not trigger diagnostics-heavy actions.query');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'navigate');
  assert.equal(said.length, 0, 'casual_stroll must stay silent even with a nearby authorized player');
  assert.equal(loop.livingState.activity, 'wandering');
  assert.equal(loop.livingState.lastSelfActivityAt, 6000);
  assert.ok(loop.livingState.recentMoments.some(m => /溜达/.test(m.text)));

  const undefinedQueries: unknown[] = [];
  const noSnapshot = new LivingCompanionLoop({
    actions: {
      query: input => { undefinedQueries.push(input); return { status: 'succeeded', data: snapshot }; },
      execute: async () => ({ status: 'succeeded' }),
    },
    readSnapshot: () => undefined,
    botName: 'Bot',
    owners: ['alice'],
    persona: DEFAULT_PERSONA,
    now: () => 6000,
    idleStrollMs: 0,
  });
  await noSnapshot.tick();
  assert.equal(undefinedQueries.length, 0, 'a provided readSnapshot returning undefined should not fall back to query spam');
});

test('V5.1 CompanionRuntime configures 3.5s living tick and lightweight snapshot reader', async () => {
  const { bot, actions } = fixture('1.21.1');
  actions.dispose();
  (bot as any).whisper = () => {};
  const runtime = new CompanionRuntime(bot as any, {
    owners: ['alice'],
    living: true,
    proactiveLlm: false,
    agent: {
      persona: DEFAULT_PERSONA,
      survival: false,
      approvedPromptHash: brainPromptManifest().hash,
      model: { complete: async () => JSON.stringify({ kind: 'respond', text: '嗯' }) },
    },
  });
  try {
    const options = (runtime.living as any).options as LivingCompanionLoopOptions;
    assert.equal(options.tickMs, 3500);
    assert.equal(typeof options.readSnapshot, 'function');
    let queryCalls = 0;
    const originalQuery = runtime.actions.query.bind(runtime.actions);
    runtime.actions.query = ((input: any) => {
      queryCalls++;
      return originalQuery(input);
    }) as any;
    const snapshot = await options.readSnapshot!();
    assert.equal(queryCalls, 0, 'runtime readSnapshot must read observations directly rather than query');
    assert.ok(snapshot === undefined || typeof snapshot === 'object');
  } finally {
    runtime.stop();
  }
});

test('V5.1 consumePrerequisite blocks ordinary food at full hunger and exempts always-consumable items', () => {
  const full = { food: 20, heldItem: { name: 'cooked_beef' } };
  const consume = (extra: any[] = []): any => ({
    kind: 'propose',
    purpose: '吃点东西',
    operations: [{ type: 'consume' }, ...extra],
  });
  const hint = consumePrerequisite(consume(), full);
  assert.ok(hint);
  assert.match(hint!, /^FACT_CONFLICT: 当前饱食度已满（20\/20）/);
  assert.match(hint!, /respond/);
  assert.match(consumePrerequisite({ ...consume(), operations: [{ type: 'equip', item: 'apple', destination: 'hand' }, { type: 'consume' }] }, { food: 20 }) ?? '', /FACT_CONFLICT/);
  assert.match(consumePrerequisite({ ...consume(), operations: [{ type: 'consume' }] }, { food: 20 }) ?? '', /FACT_CONFLICT/);
  assert.equal(consumePrerequisite(consume(), { food: 19, heldItem: { name: 'cooked_beef' } }), undefined);
  assert.equal(consumePrerequisite({ kind: 'propose', purpose: '看看', operations: [{ type: 'look', yaw: 0, pitch: 0 }] }, full), undefined);

  for (const item of [
    'golden_apple', 'minecraft:golden_apple', 'enchanted_golden_apple', 'chorus_fruit', 'milk_bucket',
    'honey_bottle', 'potion', 'suspicious_stew', 'farmersdelight:milk_bottle',
    'farmersdelight:apple_cider', 'farmersdelight:hot_cocoa', 'farmersdelight:melon_juice',
  ]) {
    assert.equal(consumePrerequisite(consume(), { food: 20, heldItem: { name: item } }), undefined, `${item} should be allowed`);
    assert.equal(
      consumePrerequisite({
        kind: 'propose', purpose: '喝点东西',
        operations: [{ type: 'equip', item, destination: 'hand' }, { type: 'consume' }],
      }, { food: 20 }),
      undefined,
      `equipped ${item} should be allowed`,
    );
  }

  const goal = {
    kind: 'goal', mode: 'new', objective: '吃点东西', assumptions: [],
    criteria: [{ id: 'eat', text: '吃掉', unverifiable: true }],
    firstStep: { kind: 'propose', purpose: '吃', operations: [{ type: 'consume' }] },
  } as any;
  assert.match(consumePrerequisite(goal, full) ?? '', /FACT_CONFLICT/);
  assert.equal(consumePrerequisite({ ...goal, firstStep: { kind: 'skill', purpose: '做', invocation: { id: 'craft_item', params: { item: 'bread', count: 1 } } } }, full), undefined);
  assert.match(
    consumePrerequisite({
      kind: 'skill', purpose: '脚本喝汤',
      invocation: { id: 'run_script', params: { code: "await sim.eat('farmersdelight:onion_soup');" } },
    } as any, full) ?? '',
    /FACT_CONFLICT/,
  );
  assert.equal(
    consumePrerequisite({
      kind: 'skill', purpose: '脚本喝苹果酒',
      invocation: { id: 'run_script', params: { code: "await sim.eat('farmersdelight:apple_cider');" } },
    } as any, full),
    undefined,
  );
});

test('V5.1 AgentLoop preflights full-hunger consume before any write and repairs on retry', async () => {
  const sent: string[] = [];
  const operations: BasicOperation[] = [];
  const world: any = {
    position: { x: 0, y: 0, z: 0 }, inventory: [{ name: 'cooked_beef', count: 1 }],
    entities: [], equipment: [], heldItem: null, food: 20, health: 20,
    version: '1.21.1', dimension: 'overworld', sessionId: 'sim-session',
  };
  const engine = new ActionExecutor(async (action, ctx) => {
    assert.equal(action.type, 'operate');
    if (action.type !== 'operate') throw new Error('unexpected action');
    operations.push(action.operation);
    ctx.check();
    return { operation: action.operation.type, evidence: 'client_observed' };
  });
  const actions = {
    execute: engine.execute.bind(engine), stop: engine.stop.bind(engine),
    get busy() { return engine.busy; },
    query: () => ({ status: 'succeeded', data: structuredClone(world) }),
  };
  const registry = new SkillRegistry();
  const controller = new ActionController(actions as any, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  let proposals = 0;
  const goal = {
    kind: 'goal', mode: 'new', objective: '吃点东西', assumptions: [],
    criteria: [{ id: 'eat', text: '吃掉食物', unverifiable: true }],
  };
  const llm = {
    async complete(input: any) {
      assert.equal(input.system.match(/SIM_AGENT_ROLE=(\w+)/)[1], 'decision');
      const packed = JSON.parse(input.user);
      const p = packed.input ?? packed;
      if (p.trigger === 'player_message') return JSON.stringify(goal);
      if (packed.correction && String(packed.correction).includes('FACT_CONFLICT')) {
        return JSON.stringify({ kind: 'respond', text: '我现在已经吃饱了，先收着等饿了再吃。' });
      }
      proposals++;
      return JSON.stringify({ kind: 'propose', purpose: '吃牛肉', operations: [{ type: 'consume' }] });
    },
  };
  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: (_p: string, text: string) => { sent.push(text); } },
    actions as any, controller, scheduler,
    { owners: ['alice'], director: llm as any, executor: llm as any },
  );
  try {
    await loop.handle({ id: randomUUID(), player: 'alice', text: '吃点东西', receivedAt: Date.now() });
    await loop.whenIdle();
    assert.equal(operations.some(op => op.type === 'consume'), false, 'consume must be blocked before execution');
    assert.equal(proposals, 1, 'should attempt consume once then self-correct via preflight');
    assert.ok(sent.some(text => text.includes('吃饱')), JSON.stringify(sent));
  } finally {
    loop.stop();
    engine.stop();
  }
});

// ---------- Furnace fixtures and smelt tests ----------

type FurnaceState = {
  input: any;
  fuel: any;
  output: any;
  fuelRemaining: number;
  outputName: string;
  putInputCalls: Array<{ item: string; count: number }>;
  putFuelCalls: Array<{ item: string; count: number }>;
  takenOutputs: string[];
  timer?: ReturnType<typeof setTimeout>;
};

function makeFurnaceWorld(config: {
  furnaces?: Array<{ x: number; y: number; z: number; input?: any; fuel?: any; output?: any; fuelRemaining?: number; outputName?: string }>;
  outputName?: string;
} = {}) {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  f.bot.lookAt = async () => {};
  f.bot.canDigBlock = () => true;
  const key = (p: { x: number; y: number; z: number }) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const namesByType = new Map<number, string>();
  for (const [name, item] of Object.entries(f.bot.registry.itemsByName as Record<string, any>)) {
    namesByType.set(item.id, name);
  }
  const states = new Map<string, FurnaceState>();
  const furnaceBlocks: any[] = [];
  for (const entry of config.furnaces ?? []) {
    const pos = { x: entry.x, y: entry.y, z: entry.z };
    states.set(key(pos), {
      input: entry.input ?? null,
      fuel: entry.fuel ?? null,
      output: entry.output ?? null,
      fuelRemaining: entry.fuelRemaining ?? 0,
      outputName: entry.outputName ?? config.outputName ?? 'iron_ingot',
      putInputCalls: [],
      putFuelCalls: [],
      takenOutputs: [],
    });
    furnaceBlocks.push({
      position: new Vec3(entry.x, entry.y, entry.z),
      name: 'furnace',
      stateId: 9,
      boundingBox: 'block',
      shapes: [[0, 0, 0, 1, 1, 1]],
      getProperties: () => ({ lit: false }),
    });
  }
  f.bot.blockAt = (p: Vec3) => {
    const k = key(p);
    const state = states.get(k);
    if (state) {
      return {
        position: p.floored(), name: 'furnace', stateId: 9, boundingBox: 'block',
        shapes: [[0, 0, 0, 1, 1, 1]], getProperties: () => ({ lit: false }),
      };
    }
    return {
      position: p.floored(), name: 'air', stateId: 0, boundingBox: 'empty', shapes: [],
      getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = ({ matching, maxDistance = 64 }: any) => {
    const ids = new Set(Array.isArray(matching) ? matching : [matching]);
    const furnaceId = f.bot.registry.blocksByName.furnace.id;
    if (!ids.has(furnaceId)) return [];
    return furnaceBlocks
      .filter(block => block.position.distanceTo(f.bot.entity.position) <= maxDistance)
      .map(block => block.position.clone());
  };
  const scheduleOutput = (state: FurnaceState) => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      if (state.input) {
        const type = f.bot.registry.itemsByName[state.outputName]?.id ?? 0;
        state.output = { name: state.outputName, count: state.input.count, type, metadata: 0 };
        state.input = null;
      }
      f.bot.currentWindow?.emit('update');
    }, 25);
    state.timer.unref?.();
  };
  f.bot.openFurnace = async (block: any) => {
    const state = states.get(key(block.position));
    assert.ok(state, `unknown furnace at ${key(block.position)}`);
    const w = f.window('minecraft:furnace', 3);
    const updateWindowSlot = (name: string, delta: number, type?: number) => {
      let idx = w.slots.findIndex((item: any, i: number) => i >= w.inventoryStart && i < w.inventoryEnd && item?.name === name);
      if (idx < 0) idx = w.slots.findIndex((item: any, i: number) => i >= w.inventoryStart && i < w.inventoryEnd && !item);
      const next = (w.slots[idx]?.count ?? 0) + delta;
      if (next <= 0) {
        if (idx >= 0) w.slots[idx] = null;
      } else {
        w.slots[idx] = {
          name, count: next, slot: idx,
          type: type ?? f.bot.registry.itemsByName[name].id, metadata: 0,
        };
      }
    };
    Object.assign(w, {
      progress: 0,
      get fuel() { return state.fuelRemaining; },
      inputItem: () => state.input,
      fuelItem: () => state.fuel,
      outputItem: () => state.output,
      putInput: async (type: number, _meta: unknown, count: number) => {
        const name = namesByType.get(type) ?? '';
        updateWindowSlot(name, -count, type);
        state.input = { name, count, type, metadata: 0 };
        state.putInputCalls.push({ item: name, count });
        if (state.fuelRemaining > 0) scheduleOutput(state);
      },
      putFuel: async (type: number, _meta: unknown, count: number) => {
        const name = namesByType.get(type) ?? '';
        updateWindowSlot(name, -count, type);
        state.fuel = { name, count, type, metadata: 0 };
        state.fuelRemaining = 1;
        state.putFuelCalls.push({ item: name, count });
        scheduleOutput(state);
      },
      takeOutput: async () => {
        const taken = state.output;
        state.output = null;
        if (taken) {
          state.takenOutputs.push(taken.name);
          updateWindowSlot(taken.name, taken.count, taken.type);
        }
      },
    });
    return w;
  };
  f.bot.currentWindow = null;
  return { ...f, states, key };
}

test('V5.1 smelt_items auto-selects fuel by priority and minimum needed count', async () => {
  const cases: Array<{
    name: string; count: number; inventory: Record<string, number>; expectedFuel: string; expectedCount: number;
  }> = [
    { name: 'charcoal before planks', count: 2, inventory: { raw_iron: 2, charcoal: 1, oak_planks: 3 }, expectedFuel: 'charcoal', expectedCount: 1 },
    { name: 'coal before charcoal', count: 2, inventory: { raw_iron: 2, coal: 1, charcoal: 2 }, expectedFuel: 'coal', expectedCount: 1 },
    { name: 'coal block', count: 4, inventory: { raw_iron: 4, coal_block: 1 }, expectedFuel: 'coal_block', expectedCount: 1 },
    { name: 'blaze rod before dried kelp', count: 4, inventory: { raw_iron: 4, blaze_rod: 1, dried_kelp_block: 1 }, expectedFuel: 'blaze_rod', expectedCount: 1 },
    { name: 'dried kelp block', count: 4, inventory: { raw_iron: 4, dried_kelp_block: 1 }, expectedFuel: 'dried_kelp_block', expectedCount: 1 },
    { name: 'planks ceiling', count: 4, inventory: { raw_iron: 4, oak_planks: 10 }, expectedFuel: 'oak_planks', expectedCount: 3 },
    { name: 'log ceiling', count: 2, inventory: { raw_iron: 2, oak_log: 5 }, expectedFuel: 'oak_log', expectedCount: 2 },
    { name: 'sticks minimum two', count: 1, inventory: { raw_iron: 1, stick: 3 }, expectedFuel: 'stick', expectedCount: 2 },
  ];
  for (const entry of cases) {
    const f = makeFurnaceWorld({ furnaces: [{ x: 4, y: 64, z: 0 }], outputName: 'iron_ingot' });
    try {
      for (const [name, count] of Object.entries(entry.inventory)) {
        if (count > 0) putItem(f.bot, f.slots, name, count);
      }
      const inspect = f.actions.query({ type: 'inspect_block', position: { x: 4, y: 64, z: 0 } }) as any;
      const res = await executeSkill(f.actions, {
        id: 'smelt_items',
        params: { furnaceRef: inspect.data.ref, input: 'raw_iron', output: 'iron_ingot', count: entry.count },
      }).result;
      assert.equal(res.status, 'ok', `${entry.name}: ${JSON.stringify(res)}`);
      const output = (res.data as any).output;
      assert.equal(output.fuel, entry.expectedFuel, entry.name);
      assert.equal(output.fuelCount, entry.expectedCount, entry.name);
      const state = f.states.get('4,64,0')!;
      assert.deepEqual(state.putFuelCalls, [{ item: entry.expectedFuel, count: entry.expectedCount }], entry.name);
      assert.equal(countSlot(f.slots, 'iron_ingot'), entry.count, entry.name);
    } finally {
      f.actions.dispose();
    }
  }

  const oneStick = makeFurnaceWorld({ furnaces: [{ x: 4, y: 64, z: 0 }] });
  try {
    putItem(oneStick.bot, oneStick.slots, 'raw_iron', 1);
    putItem(oneStick.bot, oneStick.slots, 'stick', 1);
    const inspect = oneStick.actions.query({ type: 'inspect_block', position: { x: 4, y: 64, z: 0 } }) as any;
    const res = await executeSkill(oneStick.actions, {
      id: 'smelt_items',
      params: { furnaceRef: inspect.data.ref, input: 'raw_iron', output: 'iron_ingot', count: 1 },
    }).result;
    assert.equal(res.status, 'blocked');
    assert.equal(res.error?.code, 'FURNACE_NO_FUEL');
  } finally {
    oneStick.actions.dispose();
  }

  const lit = makeFurnaceWorld({ furnaces: [{ x: 4, y: 64, z: 0, fuelRemaining: 4 }] });
  try {
    putItem(lit.bot, lit.slots, 'raw_iron', 2);
    const inspect = lit.actions.query({ type: 'inspect_block', position: { x: 4, y: 64, z: 0 } }) as any;
    const res = await executeSkill(lit.actions, {
      id: 'smelt_items',
      params: { furnaceRef: inspect.data.ref, input: 'raw_iron', output: 'iron_ingot', count: 2 },
    }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.equal((res.data as any).output.fuel, null);
    assert.deepEqual(lit.states.get('4,64,0')!.putFuelCalls, [], 'residual fire should not reload fuel');
  } finally {
    lit.actions.dispose();
  }
});

test('V5.1 smelt_items clears stale output slot before smelting target product', async () => {
  const f = makeFurnaceWorld({
    furnaces: [{
      x: 4, y: 64, z: 0,
      output: { name: 'copper_ingot', count: 2, type: 0, metadata: 0 },
      outputName: 'iron_ingot',
    }],
  });
  try {
    putItem(f.bot, f.slots, 'raw_iron', 2);
    putItem(f.bot, f.slots, 'coal', 1);
    const inspect = f.actions.query({ type: 'inspect_block', position: { x: 4, y: 64, z: 0 } }) as any;
    const res = await executeSkill(f.actions, {
      id: 'smelt_items',
      params: { furnaceRef: inspect.data.ref, input: 'raw_iron', output: 'iron_ingot', count: 2, fuel: 'coal', fuelCount: 1 },
    }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.equal((res.data as any).output.smelted, 2);
    assert.equal(countSlot(f.slots, 'copper_ingot'), 2, 'old output must be safely taken into inventory');
    assert.equal(countSlot(f.slots, 'iron_ingot'), 2);
    assert.deepEqual(f.states.get('4,64,0')!.takenOutputs, ['copper_ingot', 'iron_ingot']);
  } finally {
    f.actions.dispose();
  }
});

test('V5.1 smelt_items skips occupied furnace and falls back to another known furnace or reports occupied', async () => {
  const f = makeFurnaceWorld({
    furnaces: [
      { x: 4, y: 64, z: 0, input: { name: 'cobblestone', count: 5, type: 0, metadata: 0 } },
      { x: 8, y: 64, z: 0 },
    ],
  });
  try {
    putItem(f.bot, f.slots, 'raw_iron', 2);
    putItem(f.bot, f.slots, 'coal', 1);
    const res = await executeSkill(f.actions, {
      id: 'smelt_items',
      params: { input: 'raw_iron', output: 'iron_ingot', count: 2 },
    }).result;
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.deepEqual((res.data as any).output.furnace, { x: 8, y: 64, z: 0 });
    const occupied = f.states.get('4,64,0')!;
    assert.equal(occupied.input?.name, 'cobblestone');
    assert.deepEqual(occupied.putInputCalls, [], 'occupied furnace must not be modified');
    assert.equal(countSlot(f.slots, 'iron_ingot'), 2);
  } finally {
    f.actions.dispose();
  }

  const onlyOccupied = makeFurnaceWorld({
    furnaces: [{ x: 4, y: 64, z: 0, input: { name: 'cobblestone', count: 5, type: 0, metadata: 0 } }],
  });
  try {
    putItem(onlyOccupied.bot, onlyOccupied.slots, 'raw_iron', 2);
    putItem(onlyOccupied.bot, onlyOccupied.slots, 'coal', 1);
    const res = await executeSkill(onlyOccupied.actions, {
      id: 'smelt_items',
      params: { input: 'raw_iron', output: 'iron_ingot', count: 2 },
    }).result;
    assert.equal(res.status, 'blocked');
    assert.equal(res.error?.code, 'FURNACE_OCCUPIED');
  } finally {
    onlyOccupied.actions.dispose();
  }
});

// ---------- Crafting tests ----------

function removeInventory(inventory: Array<{ name: string; count: number }>, name: string, count: number) {
  let left = count;
  for (const entry of inventory) {
    if (entry.name !== name || left <= 0) continue;
    const take = Math.min(entry.count, left);
    entry.count -= take;
    left -= take;
  }
  return inventory.filter(entry => entry.count > 0);
}

async function runAutoTableScenario(initialInventory: Array<{ name: string; count: number }>) {
  const target = 'farmersdelight:roast_chicken_block';
  const placement = { x: 0, y: 64, z: 0 };
  const { port, state } = makeFakePort({
    state: {
      position: { x: 0, y: 64, z: 0 },
      inventory: initialInventory.map(entry => ({ ...entry })),
      placement,
      target,
      placed: false,
    },
    query(q, s) {
      if (q.type === 'snapshot') return makeSnapshot(s.position, s.inventory);
      if (q.type === 'find_blocks') return { blocks: [] };
      if (q.type === 'register_position') return registerFakePosition(s, q.position);
      if (q.type === 'inspect_block') {
        return { known: true, ref: 'table-ref', name: 'crafting_table', position: q.position, diggable: false };
      }
      if (q.type === 'observe_targets') {
        return s.placed ? { targets: [] } : { targets: [{ kind: 'placement', ref: 'placement-0', position: { ...s.placement } }] };
      }
      if (q.type === 'container_memory') return { containers: [] };
      if (q.type === 'crafting_options') {
        const goal = q.goals[0];
        if (goal.item === 'oak_planks') {
          return {
            goals: [{
              item: 'oak_planks', requested: goal.count, materialsReady: true,
              alternatives: [{ craftable: true, outputCount: 4, ingredients: [], recipe: { recipeRef: 'recipe:planks', facility: 'inventory' } }],
            }],
            dependencies: { status: 'resolved', operations: [], missing: [] },
          };
        }
        if (goal.item === 'crafting_table') {
          return {
            goals: [{
              item: 'crafting_table', requested: 1, materialsReady: true,
              alternatives: [{ craftable: true, outputCount: 1, ingredients: [], recipe: { recipeRef: 'recipe:table', facility: 'inventory' } }],
            }],
            dependencies: { status: 'resolved', operations: [], missing: [] },
          };
        }
        if (goal.item === target) {
          const hasTable = (q.facilities ?? []).includes('crafting_table');
          return {
            goals: [{
              item: target, requested: goal.count, materialsReady: hasTable,
              alternatives: [{
                craftable: hasTable, outputCount: 1,
                ingredients: [{ item: 'farmersdelight:chicken', required: 1, available: 1, missing: 0 }],
                recipe: { recipeRef: 'recipe:roast', facility: 'crafting_table' },
              }],
            }],
            dependencies: { status: 'resolved', operations: [], missing: [] },
          };
        }
      }
      return {};
    },
    execute(action, s) {
      const op = action.operation;
      if (op.type === 'register_position') return { status: 'succeeded', data: { evidence: 'client_observed' } };
      if (op.type === 'craft_output') {
        if (op.item === 'oak_planks') {
          s.inventory = removeInventory(s.inventory, 'oak_log', 1);
          const existing = s.inventory.find((e: any) => e.name === 'oak_planks');
          if (existing) existing.count += op.outputCount;
          else s.inventory.push({ name: 'oak_planks', count: op.outputCount });
        } else if (op.item === 'crafting_table') {
          s.inventory = removeInventory(s.inventory, 'oak_planks', 4);
          s.inventory.push({ name: 'crafting_table', count: 1 });
        } else if (op.item === s.target) {
          const existing = s.inventory.find((e: any) => e.name === s.target);
          if (existing) existing.count += op.outputCount;
          else s.inventory.push({ name: s.target, count: op.outputCount });
        }
        return { status: 'succeeded', data: { evidence: 'inventory_delta' } };
      }
      if (op.type === 'navigate') {
        const pos = s.refs.get(op.targetRef);
        if (pos) s.position = { ...pos };
        return { status: 'succeeded', data: { evidence: 'client_observed' } };
      }
      if (op.type === 'equip') {
        s.heldItem = { name: op.item };
        return { status: 'succeeded', data: { evidence: 'client_observed' } };
      }
      if (op.type === 'place') {
        s.placed = true;
        s.inventory = removeInventory(s.inventory, 'crafting_table', 1).filter((e: any) => e.name !== 'crafting_table');
        return { status: 'succeeded', data: { evidence: 'client_observed' } };
      }
      return { status: 'succeeded', data: { evidence: 'client_observed' } };
    },
  });
  const { result } = executeSkill(port, {
    id: 'craft_item',
    params: { item: target, count: 1 },
  });
  const res = await result;
  return { res, state };
}

test('V5.1 craft_item hand-crafts planks/table from logs, steps aside, and crafts mod table recipe', async () => {
  const { res, state } = await runAutoTableScenario([{ name: 'oak_log', count: 1 }]);
  assert.equal(res.status, 'ok', JSON.stringify(res));
  const output = (res.data as any).output;
  assert.equal(output.crafted, 1);
  assert.equal(output.placedTable, true);
  assert.deepEqual(output.table, { x: 0, y: 64, z: 0 });
  const ops = state.operations.map((action: any) => action.operation);
  const craftOps = ops.filter((op: any) => op.type === 'craft_output');
  assert.deepEqual(craftOps.map((op: any) => op.item), ['oak_planks', 'crafting_table', 'farmersdelight:roast_chicken_block']);
  assert.equal(craftOps.at(-1).tableRef, 'table-ref');
  const navigateOp = ops.find((op: any) => op.type === 'navigate');
  assert.ok(navigateOp, 'standing on placement cell must step aside first');
  assert.deepEqual(state.refs.get(navigateOp.targetRef), { x: 1, y: 64, z: 0 });
  const navigateIndex = ops.findIndex((op: any) => op.type === 'navigate');
  const equipIndex = ops.findIndex((op: any) => op.type === 'equip');
  const placeIndex = ops.findIndex((op: any) => op.type === 'place');
  assert.ok(navigateIndex < equipIndex && equipIndex < placeIndex, JSON.stringify(ops));
  assert.equal(countSlotFromInventory(state.inventory, 'farmersdelight:roast_chicken_block'), 1);
});

function countSlotFromInventory(inventory: Array<{ name: string; count: number }>, name: string) {
  return inventory.filter(entry => entry.name === name).reduce((sum, entry) => sum + entry.count, 0);
}

test('V5.1 craft_item hand-crafts table directly from four planks when no nearby table exists', async () => {
  const { res, state } = await runAutoTableScenario([{ name: 'oak_planks', count: 4 }]);
  assert.equal(res.status, 'ok', JSON.stringify(res));
  const ops = state.operations.map((action: any) => action.operation);
  const craftOps = ops.filter((op: any) => op.type === 'craft_output');
  assert.deepEqual(craftOps.map((op: any) => op.item), ['crafting_table', 'farmersdelight:roast_chicken_block']);
  assert.equal((res.data as any).output.placedTable, true);
});

test('V5.1 craft_item supports dependency chains up to 16 steps and rejects 17', async () => {
  const runChain = async (length: number) => {
    const target = 'demo:long_chain';
    const depOps = Array.from({ length }, (_, index) => ({
      kind: 'craft',
      item: index === length - 1 ? target : `demo:step_${index}`,
      recipeRef: `recipe:step_${index}`,
      batches: 1,
      outputCount: 1,
      facility: 'inventory' as const,
    }));
    const { port, state } = makeFakePort({
      state: { position: { x: 0, y: 64, z: 0 }, inventory: [] as Array<{ name: string; count: number }>, target, depOps },
      query(q, s) {
        if (q.type === 'snapshot') return makeSnapshot(s.position, s.inventory);
        if (q.type === 'container_memory') return { containers: [] };
        if (q.type === 'crafting_options') {
          return {
            goals: [{
              item: s.target, requested: 1, materialsReady: false,
              alternatives: [{
                craftable: false, outputCount: 1,
                ingredients: [{ item: 'demo:raw', required: 1, available: 0, missing: 1 }],
                recipe: { recipeRef: 'recipe:base', facility: 'inventory' },
              }],
            }],
            dependencies: { status: 'resolved', operations: s.depOps, missing: [] },
          };
        }
        if (q.type === 'find_blocks') return { blocks: [] };
        return {};
      },
      execute(action, s) {
        const op = action.operation;
        if (op.type === 'craft_output' && op.item === s.target) {
          s.inventory.push({ name: s.target, count: op.outputCount });
        }
        return { status: 'succeeded', data: { evidence: 'inventory_delta' } };
      },
    });
    const { result } = executeSkill(port, { id: 'craft_item', params: { item: target, count: 1 } });
    const res = await result;
    return { res, state };
  };

  const sixteen = await runChain(16);
  assert.equal(sixteen.res.status, 'ok', JSON.stringify(sixteen.res));
  assert.equal((sixteen.res.data as any).output.dependencySteps, 16);
  assert.equal(sixteen.state.operations.length, 16);

  const seventeen = await runChain(17);
  assert.equal(seventeen.res.status, 'blocked');
  assert.equal(seventeen.res.error?.code, 'INSUFFICIENT_MATERIALS');
  assert.equal(seventeen.state.operations.length, 0, '17-step chain must not execute partial writes');
});

test('V5.1 craft_item missing materials includes nearby known chest coordinates and stock hints', async () => {
  let containerQuery: any;
  const { port, state } = makeFakePort({
    state: { position: { x: 0, y: 64, z: 0 }, inventory: [{ name: 'oak_planks', count: 1 }] },
    query(q) {
      if (q.type === 'snapshot') return makeSnapshot({ x: 0, y: 64, z: 0 }, [{ name: 'oak_planks', count: 1 }]);
      if (q.type === 'find_blocks') return { blocks: [] };
      if (q.type === 'container_memory') {
        containerQuery = q;
        return {
          containers: [{
            position: { x: 6, y: 64, z: 2 }, dimension: 'overworld', distance: 6.3,
            slots: [
              { name: 'oak_planks', count: 5 },
              { name: 'stick', count: 4 },
              { name: 'dirt', count: 1 },
            ],
          }],
        };
      }
      if (q.type === 'crafting_options') {
        return {
          goals: [{
            item: 'wooden_pickaxe', requested: 1, materialsReady: false,
            alternatives: [{
              craftable: false, outputCount: 1,
              ingredients: [
                { item: 'oak_planks', required: 3, available: 1, missing: 2 },
                { item: 'stick', required: 2, available: 0, missing: 2 },
              ],
              recipe: { recipeRef: 'recipe:pick', facility: 'crafting_table' },
            }],
          }],
          dependencies: { status: 'blocked', operations: [], missing: [{ item: 'stick', count: 2 }] },
        };
      }
      return {};
    },
  });
  const { result } = executeSkill(port, { id: 'craft_item', params: { item: 'wooden_pickaxe', count: 1 } });
  const res = await result;
  assert.equal(res.status, 'blocked');
  assert.equal(res.error?.code, 'INSUFFICIENT_MATERIALS');
  assert.deepEqual(containerQuery?.items?.sort(), ['oak_planks', 'stick']);
  assert.equal(containerQuery?.limit, 8);
  const output = (res.data as any).output;
  assert.equal(output.nearbyChestHints.length, 1);
  assert.deepEqual(output.nearbyChestHints[0].position, { x: 6, y: 64, z: 2 });
  assert.deepEqual(output.nearbyChestHints[0].items, [
    { item: 'oak_planks', count: 5 },
    { item: 'stick', count: 4 },
  ]);
  assert.match(res.error?.message ?? '', /\(6,64,2\)/);
  assert.match(res.error?.message ?? '', /fetch_items/);
  assert.equal(state.operations.length, 0);
});

// ---------- Navigation recovery and drop sweep tests ----------

function makeRecoveryCraftPort(options: {
  codes?: Array<string | undefined>;
  obstacle?: boolean;
} = {}) {
  const tablePos = { x: 3, y: 64, z: 0 };
  const leafPos = { x: 4, y: 64, z: 1 };
  const codes = [...(options.codes ?? ['NO_PATH'])];
  let navIndex = 0;
  const { port, state } = makeFakePort({
    state: {
      position: { x: 0, y: 64, z: 0 },
      inventory: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }],
      leafPresent: options.obstacle === true,
      navigateCalls: [] as Point[],
      tablePos,
      leafPos,
    },
    query(q, s) {
      if (q.type === 'snapshot') return makeSnapshot(s.position, s.inventory);
      if (q.type === 'register_position') return registerFakePosition(s, q.position);
      if (q.type === 'find_blocks') {
        const names: string[] = q.names ?? [];
        if (names.includes('crafting_table')) {
          return {
            blocks: [{
              known: true, ref: 'table-block', name: 'crafting_table',
              position: { ...s.tablePos }, diggable: false,
            }],
          };
        }
        if (names.includes('oak_leaves')) {
          return s.leafPresent
            ? { blocks: [{ known: true, ref: 'leaf-ref', name: 'oak_leaves', position: { ...s.leafPos }, diggable: true }] }
            : { blocks: [] };
        }
        return { blocks: [] };
      }
      if (q.type === 'inspect_block') {
        const pos = q.position;
        if (s.leafPresent && pos.x === s.leafPos.x && pos.y === s.leafPos.y && pos.z === s.leafPos.z) {
          return { known: true, ref: 'leaf-ref', name: 'oak_leaves', position: pos, diggable: true };
        }
        if (pos.x === s.tablePos.x && pos.y === s.tablePos.y && pos.z === s.tablePos.z) {
          return { known: true, ref: 'table-ref', name: 'crafting_table', position: pos, diggable: false };
        }
        return { known: false, name: 'air', position: pos, diggable: false };
      }
      if (q.type === 'crafting_options') {
        const hasTable = (q.facilities ?? []).includes('crafting_table');
        return {
          goals: [{
            item: 'wooden_pickaxe', requested: 1, materialsReady: hasTable,
            alternatives: [{
              craftable: hasTable, outputCount: 1,
              ingredients: [{ item: 'oak_planks', required: 3, available: 3, missing: 0 }],
              recipe: { recipeRef: 'recipe:pick', facility: 'crafting_table' },
            }],
          }],
          dependencies: { status: 'resolved', operations: [], missing: [] },
        };
      }
      return {};
    },
    execute(action, s) {
      const op = action.operation;
      if (op.type === 'dig') {
        if (op.targetRef === 'leaf-ref') s.leafPresent = false;
        return { status: 'succeeded', data: { evidence: 'client_observed' } };
      }
      if (op.type === 'navigate') {
        const pos = s.refs.get(op.targetRef) ?? (op.targetRef === 'table-block' ? s.tablePos : undefined);
        if (pos) s.navigateCalls.push({ ...pos });
        const code = codes[Math.min(navIndex, codes.length - 1)];
        navIndex++;
        if (code) return { status: 'failed', error: { code, message: `navigation failed: ${code}` } };
        if (pos) s.position = { ...pos };
        return { status: 'succeeded', data: { evidence: 'client_observed' } };
      }
      if (op.type === 'craft_output' && op.item === 'wooden_pickaxe') {
        s.inventory.push({ name: 'wooden_pickaxe', count: op.outputCount });
        return { status: 'succeeded', data: { evidence: 'inventory_delta' } };
      }
      return { status: 'succeeded', data: { evidence: 'client_observed' } };
    },
  });
  return { port, state };
}

test('V5.1 navigation recovery retries NO_PATH/NAV_NO_PROGRESS/GOAL_NOT_REACHED via cleared leaves and adjacent stand spot', async () => {
  for (const code of ['NO_PATH', 'NAV_NO_PROGRESS', 'GOAL_NOT_REACHED']) {
    const { port, state } = makeRecoveryCraftPort({ codes: [code, undefined], obstacle: true });
    const { result } = executeSkill(port, { id: 'craft_item', params: { item: 'wooden_pickaxe', count: 1 } });
    const res = await result;
    assert.equal(res.status, 'ok', `${code}: ${JSON.stringify(res)}`);
    const ops = state.operations.map((action: any) => action.operation);
    assert.deepEqual(ops.map((op: any) => op.type), ['navigate', 'dig', 'navigate', 'craft_output'], code);
    assert.deepEqual(state.navigateCalls, [
      { x: 3, y: 64, z: 0 },
      { x: 4, y: 64, z: 0 },
    ], code);
    assert.equal(countSlotFromInventory(state.inventory, 'wooden_pickaxe'), 1);
  }
});

test('V5.1 navigation recovery makes at most two degraded attempts then stops', async () => {
  const { port, state } = makeRecoveryCraftPort({ codes: ['NO_PATH'], obstacle: false });
  const { result } = executeSkill(port, { id: 'craft_item', params: { item: 'wooden_pickaxe', count: 1 } });
  const res = await result;
  assert.equal(res.status, 'blocked');
  assert.equal(res.error?.code, 'CRAFTING_TABLE_REQUIRED');
  assert.equal(state.navigateCalls.length, 3, 'one primary + two degraded attempts');
  assert.deepEqual(state.navigateCalls, [
    { x: 3, y: 64, z: 0 },
    { x: 4, y: 64, z: 0 },
    { x: 3, y: 64, z: 1 },
  ]);
  assert.equal(state.operations.filter((action: any) => action.operation.type === 'navigate').length, 3);
});

test('V5.1 navigation recovery honors cancellation immediately without issuing degraded retries', async () => {
  const tablePos = { x: 3, y: 64, z: 0 };
  const { port, state } = makeFakePort({
    state: { position: { x: 0, y: 64, z: 0 } },
    query(q, s) {
      if (q.type === 'snapshot') return makeSnapshot(s.position, [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }]);
      if (q.type === 'register_position') return registerFakePosition(s, q.position);
      if (q.type === 'find_blocks') {
        if ((q.names ?? []).includes('crafting_table')) {
          return {
            blocks: [{
              known: true, ref: 'table-block', name: 'crafting_table',
              position: { ...tablePos }, diggable: false,
            }],
          };
        }
        return { blocks: [] };
      }
      if (q.type === 'crafting_options') {
        return {
          goals: [{
            item: 'wooden_pickaxe', requested: 1, materialsReady: false,
            alternatives: [{
              craftable: false, outputCount: 1, ingredients: [],
              recipe: { recipeRef: 'recipe:pick', facility: 'crafting_table' },
            }],
          }],
          dependencies: { status: 'resolved', operations: [], missing: [] },
        };
      }
      if (q.type === 'inspect_block') {
        return { known: true, ref: 'table-ref', name: 'crafting_table', position: q.position, diggable: false };
      }
      return {};
    },
    execute(action, s, opts) {
      const op = action.operation;
      if (op.type === 'navigate') {
        return new Promise(resolve => {
          opts?.signal?.addEventListener('abort', () => {
            resolve({ status: 'cancelled', error: { code: 'CANCELLED', message: 'cancelled by test' } });
          }, { once: true });
        });
      }
      return { status: 'succeeded', data: { evidence: 'client_observed' } };
    },
  });
  const { controller, result } = executeSkill(port, { id: 'craft_item', params: { item: 'wooden_pickaxe', count: 1 } });
  for (let i = 0; i < 200 && !state.operations.some((action: any) => action.operation.type === 'navigate'); i++) {
    await tick();
  }
  assert.equal(state.operations.filter((action: any) => action.operation.type === 'navigate').length, 1);
  controller.stop('测试取消');
  const res = await result;
  assert.equal(res.status, 'cancelled');
  await tick();
  assert.equal(state.operations.filter((action: any) => action.operation.type === 'navigate').length, 1);
  assert.equal(state.operations.some((action: any) => action.operation.type === 'dig'), false);
});

test('V5.1 gather_wood drop sweep uses stable radius 6 and collects dropped log', async () => {
  const logPos = { x: 4, y: 64, z: 0 };
  const leafPos = { x: 4, y: 65, z: 0 };
  const dropPos = { x: 9, y: 64, z: 0 };
  const { port, state } = makeFakePort({
    state: {
      position: { x: 0, y: 64, z: 0 },
      inventory: [] as Array<{ name: string; count: number }>,
      logDug: false,
      observeTargets: [] as any[],
    },
    query(q, s) {
      if (q.type === 'snapshot') return makeSnapshot(s.position, s.inventory);
      if (q.type === 'register_position') return registerFakePosition(s, q.position);
      if (q.type === 'find_blocks') {
        const names: string[] = q.names ?? [];
        if (names.includes('oak_log')) {
          return s.logDug ? { blocks: [] } : {
            blocks: [{ known: true, ref: 'log-ref', name: 'oak_log', position: { ...logPos }, diggable: true }],
          };
        }
        if (names.includes('oak_leaves')) {
          return { blocks: [{ known: true, ref: 'leaf-ref', name: 'oak_leaves', position: { ...leafPos }, diggable: true }] };
        }
        return { blocks: [] };
      }
      if (q.type === 'inspect_block') {
        return { known: true, ref: 'log-ref', name: 'oak_log', position: q.position, diggable: true };
      }
      if (q.type === 'observe_targets') {
        s.observeTargets.push(q);
        return {
          targets: [{
            ref: 'drop-ref', entityKind: 'item', position: { ...dropPos },
            droppedItem: { known: true, name: 'oak_log' },
          }],
        };
      }
      return {};
    },
    execute(action, s) {
      const op = action.operation;
      if (op.type === 'navigate') {
        if (op.targetRef === 'drop-ref') s.position = { ...dropPos };
        else {
          const pos = s.refs.get(op.targetRef);
          if (pos) s.position = { ...pos };
        }
        return { status: 'succeeded', data: { evidence: 'client_observed' } };
      }
      if (op.type === 'dig') {
        s.logDug = true;
        return { status: 'succeeded', data: { evidence: 'client_observed' } };
      }
      if (op.type === 'wait') {
        s.inventory.push({ name: 'oak_log', count: 1 });
        return { status: 'succeeded', data: { evidence: 'elapsed' } };
      }
      return { status: 'succeeded', data: { evidence: 'client_observed' } };
    },
  });
  const { result } = executeSkill(port, {
    id: 'gather_wood',
    params: { count: 1, woodType: 'oak_log', searchRadius: 16, maxTrees: 1 },
  });
  const res = await result;
  assert.equal(res.status, 'ok', JSON.stringify(res));
  assert.equal(state.observeTargets.length, 1);
  assert.equal(state.observeTargets[0].radius, 6);
  assert.deepEqual(state.observeTargets[0].itemNames, ['oak_log']);
  assert.ok(state.operations.some((action: any) => action.operation.type === 'navigate' && action.operation.targetRef === 'drop-ref'));
  assert.equal(countSlotFromInventory(state.inventory, 'oak_log'), 1);
});

test('V5.1 mine_blocks drop sweep queries radius 6 after digging', async () => {
  const f = fixture('1.21.1');
  const wallStone = new Vec3(3, 64, 0);
  const removed = new Set<string>();
  const key = (p: Vec3) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  f.bot.entity.position = new Vec3(0, 64, 0);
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
  f.bot.findBlocks = () => (removed.has(key(wallStone)) ? [] : [wallStone]);
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  f.bot.lookAt = async () => {};
  f.bot.canDigBlock = () => true;
  f.bot.stopDigging = () => {};
  f.bot.equip = async (item: any, dest: string) => { if (dest === 'hand') f.bot.heldItem = item; };
  f.bot.dig = async (block: any) => {
    removed.add(key(block.position));
  };
  const observeTargetsQueries: any[] = [];
  const originalQuery = f.actions.query.bind(f.actions);
  f.actions.query = ((input: any) => {
    if (input?.type === 'observe_targets') observeTargetsQueries.push(input);
    return originalQuery(input);
  }) as any;
  try {
    putItem(f.bot, f.slots, 'wooden_pickaxe', 1);
    await executeSkill(f.actions, {
      id: 'mine_blocks',
      params: { block: 'stone', count: 1 },
      },
    ).result;
    assert.ok(
      observeTargetsQueries.some(q => q.radius === 6 && Array.isArray(q.itemNames) && q.itemNames.includes('cobblestone')),
      `expected radius-6 cobblestone drop sweep, got ${JSON.stringify(observeTargetsQueries)}`,
    );
  } finally {
    f.actions.dispose();
  }
});

test('V5.1 gather_wood cancellation keeps single-writer lease until native navigation settles', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.lookAt = async () => {};
  f.bot.canDigBlock = () => true;
  const blocks = new Map<string, any>();
  const key = (x: number, y: number, z: number) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
  const setBlock = (x: number, y: number, z: number, name: string, stateId = 1, diggable = name !== 'air') => {
    blocks.set(key(x, y, z), { position: new Vec3(x, y, z), name, stateId, diggable, getProperties: () => ({}) });
  };
  setBlock(4, 64, 0, 'oak_log', 10);
  setBlock(4, 65, 0, 'oak_leaves', 21);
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
  let release!: () => void;
  f.bot.pathfinder.goto = () => new Promise<void>(resolve => { release = resolve; });
  const { controller, result } = executeSkill(f.actions, {
    id: 'gather_wood',
    params: { count: 1, woodType: 'oak_log', searchRadius: 16, maxTrees: 1 },
  });
  try {
    await tick();
    controller.stop('v5.1 取消测试');
    const cancelled = await result;
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(controller.busy, true, 'lease must remain held until native navigation settles');
    release();
    await tick();
    await tick();
    assert.equal(controller.busy, false);
  } finally {
    release?.();
    f.actions.dispose();
  }
});
