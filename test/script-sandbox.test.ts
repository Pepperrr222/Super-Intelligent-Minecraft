import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { Vec3 } from 'vec3';
import { fixture, makeItem } from './fixtures.js';
import { companionSkillSchema, createCompanionSkills } from '../src/companion-skills.js';
import { ActionController } from '../src/controller.js';
import { availableOperations } from '../src/basic-operations.js';
import { collectionFromTask } from '../src/collection-ledger.js';
import { TaskScheduler } from '../src/scheduler.js';
import { AgentLoop } from '../src/agent-loop.js';
import { MemoryAgentStore } from '../src/agent-store.js';
import { MemoryLearnedSkillStore, type LearnedSkillStore } from '../src/learned-skills.js';
import { MAX_SKILL_CALL_DEPTH, validateScriptCode } from '../src/script-sandbox.js';

function addItem(bot: any, slots: Array<any>, name: string, delta: number) {
  const existing = slots.filter(i => i?.name === name).reduce((n, i) => n + i.count, 0);
  const total = existing + delta;
  let slot = slots.findIndex(item => item?.name === name);
  if (slot < 0) slot = slots.findIndex((item, i) => i >= 9 && i < 45 && !item);
  if (total <= 0) {
    if (slot >= 0) slots[slot] = null;
    return;
  }
  const type = bot.registry.itemsByName[name].id;
  slots[slot] = { name, count: total, slot, type, metadata: 0 };
}

function runSkill(
  actions: any,
  params: Record<string, unknown>,
  options?: { signal?: AbortSignal; maxActions?: number; deadline?: number; learnedSkills?: LearnedSkillStore; id?: 'run_script' | 'run_learned_skill' },
) {
  const skill = companionSkillSchema.parse({ id: options?.id ?? 'run_script', params });
  const controller = new ActionController(actions, createCompanionSkills(options?.learnedSkills));
  return {
    controller,
    promise: controller.execute({
      taskId: `script-${randomUUID()}`,
      planRevision: 1,
      deadline: options?.deadline ?? Date.now() + 30_000,
      signal: options?.signal,
      step: {
        id: 'skill-0',
        actions: [],
        skill,
        operationPolicy: {
          maxActions: options?.maxActions ?? (params.maxOps as number | undefined ?? 20),
          allowed: availableOperations('1.21.1').filter(t => t !== 'say'),
        },
      },
    }),
  };
}

test('run_script executes multi-step感知与动作 (findBlocks -> moveTo -> dig -> collectNearby) and aggregates collection without double counting', async () => {
  const f = fixture('1.21.1');
  const world = new Map<string, string>([
    ['2,64,0', 'stone'],
  ]);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  addItem(f.bot, f.slots, 'wooden_pickaxe', 1);

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    const name = world.get(`${x},${y},${z}`) ?? (y < 64 ? 'grass_block' : 'air');
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = ({ matching }: any) => {
    const stoneId = f.bot.registry.blocksByName.stone.id;
    return matching.includes(stoneId) && world.get('2,64,0') === 'stone' ? [new Vec3(2, 64, 0)] : [];
  };
  f.bot.pathfinder.goto = async (goal: any) => {
    f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
    // Walking near the loose emerald drop picks it up
    if (f.bot.entities[99] && f.bot.entity.position.distanceTo(f.bot.entities[99].position) <= 1.6) {
      delete f.bot.entities[99];
      addItem(f.bot, f.slots, 'emerald', 1);
    }
  };
  f.bot.canDigBlock = () => true;
  f.bot.recipesAll = () => [];
  f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
  f.bot.lookAt = async () => {};
  f.bot.stopDigging = () => {};
  f.bot.dig = async (block: any) => {
    world.set(`${block.position.x},${block.position.y},${block.position.z}`, 'air');
    // Immediate dig auto-pickup gives 1 cobblestone
    addItem(f.bot, f.slots, 'cobblestone', 1);
    // And spawns one nearby emerald drop entity to test collectNearby
    f.bot.entities[99] = {
      id: 99,
      name: 'item',
      type: 'object',
      isValid: true,
      position: new Vec3(3, 64, 0),
      metadata: [, , , , , , , , { itemCount: 1, itemId: f.bot.registry.itemsByName.emerald.id }],
    };
  };

  try {
    const code = `
      const blocks = await sim.findBlocks(['stone'], { radius: 12 });
      if (!blocks.length) throw new Error('NO_STONE');
      const b = blocks[0];
      await sim.moveTo(b.x - 1, b.y, b.z, { range: 1 });
      const dug = await sim.dig(b.x, b.y, b.z);
      const picked = await sim.collectNearby({ radius: 8, maxTargets: 2 });
      await sim.log('done mining and collecting');
      return { dug, picked };
    `;
    const { promise } = runSkill(f.actions, { code, maxOps: 10 });
    const stepResult = await promise;
    assert.equal(stepResult.status, 'ok', JSON.stringify(stepResult));
    const output = (stepResult.data as any).output;
    assert.equal(output.ok, true);
    assert.ok(output.opsExecuted >= 4);
    assert.deepEqual(output.logs, ['done mining and collecting']);
    assert.equal(output.inventoryDelta.cobblestone, 1);
    assert.equal(output.inventoryDelta.emerald, 1);

    // collectionFromTask must count cobblestone (from dig) = 1 and emerald (from run_script_pickup) = 1 without double counting
    const totals = collectionFromTask({ stepResults: [stepResult] });
    assert.equal(totals.cobblestone, 1);
    assert.equal(totals.emerald, 1);
  } finally {
    f.actions.dispose();
  }
});

test('run_script blocks host globals, eval/Function/constructor escape, and reports syntax errors with errorLine', async () => {
  const f = fixture('1.21.1');
  try {
    // 1) Host globals are undefined inside sandbox
    const probeGlobals = await runSkill(f.actions, {
      code: 'return { proc: typeof process, req: typeof require, buf: typeof Buffer };',
    }).promise;
    assert.equal(probeGlobals.status, 'ok');
    assert.deepEqual((probeGlobals.data as any).output.result, {
      proc: 'undefined',
      req: 'undefined',
      buf: 'undefined',
    });

    // 2) Code generation from strings via eval / Function / constructor is rejected
    for (const escapeCode of [
      'return eval("1+1");',
      'const F = new Function("return 1");\nreturn F();',
      'return ({}).constructor.constructor("return process")();',
    ]) {
      const escaped = await runSkill(f.actions, { code: escapeCode }).promise;
      assert.equal(escaped.status, 'error');
      assert.equal(escaped.error?.code, 'SCRIPT_RUNTIME_ERROR');
      const out = (escaped.data as any).output;
      assert.equal(out.ok, false);
      assert.ok(out.localGrid, 'expected failure output to carry localGrid');
    }

    // 3) Syntax error returns SCRIPT_SYNTAX_ERROR with errorLine and zero ops
    const badSyntax = await runSkill(f.actions, {
      code: 'const x = 1;\nconst y = (;\nreturn x;',
    }).promise;
    assert.equal(badSyntax.status, 'error');
    assert.equal(badSyntax.error?.code, 'SCRIPT_SYNTAX_ERROR');
    assert.equal((badSyntax.data as any).output.opsExecuted, 0);
    assert.equal((badSyntax.data as any).output.errorLine, 2);
  } finally {
    f.actions.dispose();
  }
});

test('run_script terminates sync infinite loops cleanly via watchdog', async () => {
  const f = fixture('1.21.1');
  try {
    const started = Date.now();
    // Use a non-literal loop condition so static pre-check lets it reach the Worker sync watchdog.
    const res = await runSkill(f.actions, {
      code: 'let keepSpinning = true; while (keepSpinning) {}',
      maxOps: 5,
      timeoutMs: 10_000,
    }).promise;
    const elapsed = Date.now() - started;
    assert.equal(res.status, 'error');
    assert.equal(res.error?.code, 'SCRIPT_SYNC_TIMEOUT');
    assert.ok(elapsed < 4000, `sync watchdog took ${elapsed}ms, expected <4000ms`);
    assert.equal(res.leaseState, 'free');
  } finally {
    f.actions.dispose();
  }
});

test('run_script handles external cancellation cleanly and releases single-writer lease', async () => {
  const f = fixture('1.21.1');
  try {
    const ac = new AbortController();
    const { promise } = runSkill(
      f.actions,
      { code: 'await sim.wait(5000); return "done";', maxOps: 5, timeoutMs: 20_000 },
      { signal: ac.signal },
    );
    setTimeout(() => ac.abort(), 60);
    const res = await promise;
    assert.equal(res.status, 'cancelled');
    assert.equal(res.leaseState, 'free');
  } finally {
    f.actions.dispose();
  }
});

test('run_script enforces maxOps limit cleanly', async () => {
  const f = fixture('1.21.1');
  try {
    const res = await runSkill(f.actions, {
      code: 'for (let i = 0; i < 5; i++) { await sim.wait(50); } return "all";',
      maxOps: 2,
    }).promise;
    assert.equal(res.status, 'partial');
    assert.equal(res.error?.code, 'SCRIPT_OP_LIMIT');
    assert.equal((res.data as any).output.opsExecuted, 2);
  } finally {
    f.actions.dispose();
  }
});

test('AgentLoop executes run_script, refunds unused reserved operations, and passes collected_at_least check', async () => {
  const f = fixture('1.21.1');
  const world = new Map<string, string>([['1,64,0', 'stone']]);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  addItem(f.bot, f.slots, 'wooden_pickaxe', 1);

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    const name = world.get(`${x},${y},${z}`) ?? (y < 64 ? 'grass_block' : 'air');
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => ({}),
    };
  };
  f.bot.canDigBlock = () => true;
  f.bot.recipesAll = () => [];
  f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
  f.bot.lookAt = async () => {};
  f.bot.stopDigging = () => {};
  f.bot.dig = async (block: any) => {
    world.set(`${block.position.x},${block.position.y},${block.position.z}`, 'air');
    addItem(f.bot, f.slots, 'cobblestone', 1);
  };

  const controller = new ActionController(f.actions, createCompanionSkills());
  const scheduler = new TaskScheduler(controller, undefined, controller.skills);
  const store = new MemoryAgentStore();
  let stepCount = 0;
  let observedOpsAfterRefund: number | undefined;

  const llm = {
    async complete(input: any) {
      const packed = JSON.parse(input.user);
      const p = packed.input ?? packed;
      if (p.trigger === 'player_message') {
        return JSON.stringify({
          kind: 'goal',
          mode: 'new',
          objective: '用脚本挖 1 个圆石',
          criteria: [{
            id: 'stone1',
            text: '挖出并捡起 1 个圆石',
            checks: [{ kind: 'collected_at_least', item: 'cobblestone', count: 1 }],
          }],
          assumptions: [],
        });
      }
      stepCount++;
      if (stepCount === 1) {
        return JSON.stringify({
          kind: 'skill',
          purpose: '用沙箱脚本装备木镐并挖面前石头',
          invocation: {
            id: 'run_script',
            params: {
              maxOps: 12,
              code: 'await sim.dig(1, 64, 0); return await sim.inventory();',
            },
          },
        });
      }
      observedOpsAfterRefund = p.goal.budget.operations;
      return JSON.stringify({
        kind: 'finish',
        assessment: {
          verdicts: [{
            criterionId: 'stone1',
            verdict: 'met',
            evidenceIds: [p.freshEvidenceId ?? p.evidence.at(-1).id],
            explanation: '已挖出并拾取 1 个圆石',
          }],
          omittedRequirements: [],
          summary: '脚本已挖回 1 个圆石。',
        },
      });
    },
  };

  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: () => {} },
    f.actions,
    controller,
    scheduler,
    { owners: ['Doctor_Pepper'], skills: controller.skills, director: llm, executor: llm, store },
  );

  try {
    await loop.handle({ id: randomUUID(), player: 'Doctor_Pepper', text: '挖一个圆石', receivedAt: Date.now() });
    await loop.whenIdle();
    const snap = loop.snapshot;
    assert.equal(snap.goal?.status, 'completed');
    assert.equal(snap.goal?.collectionTotals?.cobblestone, 1);
    // Initial budget.operations is 128; maxOps=12 reserved 12, script executed 2 actions (equip + dig), refunded 10 -> 126
    assert.equal(observedOpsAfterRefund, 126);
  } finally {
    loop.stop();
    f.actions.dispose();
  }
});

test('run_script accepts object/position coordinates across blockAt/moveTo/dig and attaches apiHint + inventory summary on errors', async () => {
  const f = fixture('1.21.1');
  const world = new Map<string, string>([['2,64,0', 'stone']]);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  addItem(f.bot, f.slots, 'spruce_planks', 3);
  addItem(f.bot, f.slots, 'wooden_pickaxe', 1);

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    const name = world.get(`${x},${y},${z}`) ?? (y < 64 ? 'grass_block' : 'air');
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = ({ matching }: any) => {
    const id = f.bot.registry.blocksByName.stone.id;
    return matching.includes(id) && world.get('2,64,0') === 'stone' ? [new Vec3(2, 64, 0)] : [];
  };
  f.bot.pathfinder.goto = async (goal: any) => {
    f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
  };
  f.bot.canDigBlock = () => true;
  f.bot.recipesAll = () => [];
  f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
  f.bot.lookAt = async () => {};
  f.bot.stopDigging = () => {};
  f.bot.dig = async (block: any) => {
    world.set(`${block.position.x},${block.position.y},${block.position.z}`, 'air');
    addItem(f.bot, f.slots, 'cobblestone', 1);
  };

  try {
    // 1) Object coordinates + b.position work cleanly in blockAt/moveTo/dig
    const ok = await runSkill(f.actions, {
      code: `
        const blocks = await sim.findBlocks(['stone']);
        const b = blocks[0];
        if (!b.position || b.position.x !== 2) throw new Error('MISSING_POSITION');
        const info = await sim.blockAt(b);
        await sim.moveTo(b, { range: 1 });
        const dug = await sim.dig(b.position);
        return { infoName: info.name, dug: dug.dug };
      `,
      maxOps: 8,
    }).promise;
    assert.equal(ok.status, 'ok', JSON.stringify(ok));
    assert.deepEqual((ok.data as any).output.result, { infoName: 'stone', dug: 'stone' });

    // 2) NO_CRAFTABLE_RECIPE includes inventory summary and error output carries apiHint
    const badCraft = await runSkill(f.actions, {
      code: 'await sim.craft("crafting_table", 1);',
      maxOps: 4,
    }).promise;
    assert.equal(badCraft.status, 'error');
    assert.equal(badCraft.error?.code, 'NO_CRAFTABLE_RECIPE');
    assert.ok(badCraft.error?.message.includes('spruce_planksx3'));
    assert.ok((badCraft.data as any).output.apiHint.includes('sim.inventory()'));
  } finally {
    f.actions.dispose();
  }
});

test('run_script supports sim.enchant (including hotbar items & preferUnenchanted), sim.anvil, sim.useItem, and guides sim.interact off enchanting_table', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.experience = { level: 30, points: 1000, progress: 0 };

  // Already-enchanted sword in main inventory slot 9; clean unenchanted sword in hotbar slot 38 (offset 29);
  // 1.21.1 stored_enchantments book in slot 39 (offset 30)
  const enchantedSword = makeItem('netherite_sword', 1, 9);
  (enchantedSword as any).componentMap.set('enchantments', {
    type: 'enchantments',
    data: { enchantments: [{ id: 34, level: 1 }], showTooltip: true },
  });
  f.slots[9] = enchantedSword;
  f.slots[10] = makeItem('lapis_lazuli', 6, 10);
  f.slots[38] = makeItem('netherite_sword', 1, 38);
  const enchantedBook = makeItem('enchanted_book', 1, 39);
  (enchantedBook as any).componentMap.set('stored_enchantments', {
    type: 'stored_enchantments',
    data: { enchantments: [{ id: 16, level: 3 }], showTooltip: true },
  });
  f.slots[39] = enchantedBook;
  f.bot.heldItem = f.slots[38];
  (f.bot.registry as any).enchantments = { ...(f.bot.registry as any).enchantments, 16: { name: 'sharpness' }, 34: { name: 'unbreaking' } };

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    if (x === 2 && y === 64 && z === 0) {
      return { name: 'enchanting_table', position: new Vec3(x, y, z), stateId: 1, boundingBox: 'block', diggable: true, getProperties: () => ({}) };
    }
    if (x === 2 && y === 64 && z === 1) {
      return { name: 'anvil', position: new Vec3(x, y, z), stateId: 2, boundingBox: 'block', diggable: true, getProperties: () => ({}) };
    }
    return { name: 'air', position: new Vec3(x, y, z), stateId: 0, boundingBox: 'empty', diggable: false, getProperties: () => ({}) };
  };

  let enchantedSlot = -1;
  let anvilCalls = 0;
  f.bot.openEnchantmentTable = async () => {
    const w = f.window('minecraft:enchantment', 2);
    w.enchantments = [{ level: 3 }, { level: 10 }, { level: 30 }];
    w.putTargetItem = async (i: any) => {
      enchantedSlot = i.slot - w.inventoryStart + 9;
      w.slots[0] = i;
      w.slots[i.slot] = null;
    };
    w.putLapis = async (i: any) => { w.slots[1] = i; w.slots[i.slot] = null; };
    w.enchant = async () => {
      w.enchantments = [{ level: 0 }, { level: 0 }, { level: 0 }];
      Object.defineProperty(w.slots[0], 'enchants', { value: [{ name: 'sharpness', lvl: 3 }], configurable: true });
      return w.slots[0];
    };
    w.takeTargetItem = async () => {
      w.slots[w.inventoryStart + enchantedSlot - 9] = w.slots[0];
      w.slots[0] = null;
    };
    return w;
  };
  const client = Object.assign(new EventEmitter(), { write: () => {}, writeChannel: () => {} });
  f.bot._client = client;
  f.bot.openBlock = async () => {
    anvilCalls++;
    const w = f.window('minecraft:anvil', 3);
    w.id = 11;
    f.bot.moveSlotItem = async (src: number, dst: number) => {
      w.slots[dst] = w.slots[src];
      if (w.slots[dst]) w.slots[dst].slot = dst;
      w.slots[src] = null;
      if (w.slots[0] && w.slots[1]) {
        const merged = makeItem('netherite_sword', 1, 2);
        (merged as any).componentMap.set('enchantments', {
          type: 'enchantments',
          data: { enchantments: [{ id: 16, level: 3 }], showTooltip: true },
        });
        w.slots[2] = merged;
        client.emit('craft_progress_bar', { windowId: 11, property: 0, value: 4 });
      }
    };
    f.bot.putAway = async (slot: number) => {
      const empty = w.slots.findIndex((s: any, idx: number) => idx >= w.inventoryStart && idx < w.inventoryEnd && !s);
      assert.ok(empty >= w.inventoryStart);
      w.slots[empty] = w.slots[slot];
      w.slots[empty].slot = empty;
      w.slots[slot] = null;
      w.slots[0] = null;
      w.slots[1] = null;
    };
    return w;
  };

  try {
    // 1) sim.interact on enchanting_table immediately fails with WINDOW_ACTION_REQUIRED pointing to sim.enchant
    const interactRes = await runSkill(f.actions, {
      code: 'await sim.interact(2, 64, 0);',
      maxOps: 4,
    }).promise;
    assert.equal(interactRes.status, 'error');
    assert.equal(interactRes.error?.code, 'WINDOW_ACTION_REQUIRED');
    assert.ok(interactRes.error?.message.includes('sim.enchant'));

    // 2) sim.enchant skips enchanted slot 9 and enchants unenchanted hotbar sword in slot 38 + sim.useItem works
    const enchantRes = await runSkill(f.actions, {
      code: `
        const enc = await sim.enchant(2, 64, 0, { choice: 0, maxLevelCost: 3 });
        const used = await sim.useItem({ durationMs: 60 });
        return { enc, used };
      `,
      maxOps: 6,
    }).promise;
    assert.equal(enchantRes.status, 'ok', JSON.stringify(enchantRes));
    assert.equal(enchantedSlot, 38);
    assert.equal((enchantRes.data as any).output.result.enc.enchanted, 'netherite_sword');
    assert.equal((enchantRes.data as any).output.result.used.used, true);

    // 3) sim.anvil combines netherite_sword + 1.21.1 stored_enchantments book cleanly via openBlock
    const anvilRes = await runSkill(f.actions, {
      code: 'return await sim.anvil(2, 64, 1, { item: "netherite_sword", second: "enchanted_book", maxLevelCost: 39 });',
      maxOps: 4,
    }).promise;
    assert.equal(anvilRes.status, 'ok', JSON.stringify(anvilRes));
    assert.equal(anvilCalls, 1);
    assert.equal((anvilRes.data as any).output.result.data.levelCost, 4);
    assert.deepEqual((anvilRes.data as any).output.result.data.enchants, [{ name: 'sharpness', lvl: 3 }]);
  } finally {
    f.actions.dispose();
  }
});

test('validateScriptCode catches syntax errors, missing await, inventory array misuse, and await-less infinite loops with zero side effects', async () => {
  // 1) Valid patterns must pass static pre-check (including exclusions)
  for (const validCode of [
    'await sim.moveTo(1, 64, 0);',
    'return sim.dig(1, 64, 0);',
    'const [a, b] = await Promise.all([sim.blockAt(0, 64, 0), sim.blockAt(1, 64, 0)]); return { a, b };',
    'const p = sim.moveTo(1, 64, 0);\nawait p;',
    'const inv = await sim.inventory();\nreturn Object.entries(inv).filter(([, n]) => n > 0);',
    'while (true) {\n  await sim.wait(50);\n  break;\n}',
    '// sim.moveTo(1, 64, 0);\nreturn "sim.dig(1,2,3)";',
  ]) {
    assert.deepEqual(validateScriptCode(validCode), { ok: true }, `expected valid: ${validCode}`);
  }

  // 2) Missing await on bare sim.* statement
  const missingAwait = validateScriptCode('const x = 1;\nsim.moveTo(1, 64, 0);\nreturn x;');
  assert.equal(missingAwait.ok, false);
  if (!missingAwait.ok) {
    assert.equal(missingAwait.code, 'SCRIPT_UNSAFE_PATTERN');
    assert.equal(missingAwait.errorLine, 2);
    assert.ok(missingAwait.message.includes('await'));
  }

  const missingAwaitInBlock = validateScriptCode('if (true) {\n  sim.craft("stick", 4);\n}');
  assert.equal(missingAwaitInBlock.ok, false);
  if (!missingAwaitInBlock.ok) {
    assert.equal(missingAwaitInBlock.code, 'SCRIPT_UNSAFE_PATTERN');
    assert.equal(missingAwaitInBlock.errorLine, 2);
  }

  // 3) sim.inventory() misused as an array (direct & via variable)
  const directInv = validateScriptCode('const found = (await sim.inventory()).find(i => i.name === "oak_log");\nreturn found;');
  assert.equal(directInv.ok, false);
  if (!directInv.ok) {
    assert.equal(directInv.code, 'SCRIPT_UNSAFE_PATTERN');
    assert.equal(directInv.errorLine, 1);
    assert.ok(directInv.message.includes('sim.inventory()'));
  }

  const varInv = validateScriptCode('const inv = await sim.inventory();\nconst logs = inv.filter(x => x);\nreturn logs;');
  assert.equal(varInv.ok, false);
  if (!varInv.ok) {
    assert.equal(varInv.code, 'SCRIPT_UNSAFE_PATTERN');
    assert.equal(varInv.errorLine, 2);
  }

  // 4) Infinite loops without await
  const infWhile = validateScriptCode('let i = 0;\nwhile (true) { i++; }');
  assert.equal(infWhile.ok, false);
  if (!infWhile.ok) {
    assert.equal(infWhile.code, 'SCRIPT_UNSAFE_PATTERN');
    assert.equal(infWhile.errorLine, 2);
  }

  const infFor = validateScriptCode('for (;;) {\n  const a = 1;\n}');
  assert.equal(infFor.ok, false);
  if (!infFor.ok) {
    assert.equal(infFor.code, 'SCRIPT_UNSAFE_PATTERN');
    assert.equal(infFor.errorLine, 1);
  }

  // 5) Through run_script, static pre-check rejects before issuing any game action (opsExecuted === 0)
  const f = fixture('1.21.1');
  let digCalled = false;
  f.bot.dig = async () => { digCalled = true; };
  try {
    const res = await runSkill(f.actions, {
      code: 'await sim.dig(1, 64, 0);\nsim.place("stone", 1, 63, 0);',
      maxOps: 6,
    }).promise;
    assert.equal(res.status, 'error');
    assert.equal(res.error?.code, 'SCRIPT_UNSAFE_PATTERN');
    assert.equal(digCalled, false);
    assert.equal((res.data as any).output.opsExecuted, 0);
    assert.equal((res.data as any).output.errorLine, 2);
    assert.ok((res.data as any).output.apiHint);
  } finally {
    f.actions.dispose();
  }
});

test('sim.callSkill and sim.listSkills compose learned skills under shared budget, cycle detection, recursion limit, and cancellation', async () => {
  const f = fixture('1.21.1');
  const learned = new MemoryLearnedSkillStore();
  learned.upsert({
    name: 'wait_once',
    description: '等待一次并返回回执',
    tags: ['wait', 'timing'],
    code: 'await sim.wait(args.ms ?? 50); return { tag: args.tag ?? "ok" };',
    defaultMaxOps: 4,
  }, { initialSuccess: true });
  learned.upsert({
    name: 'cycle_a',
    description: '循环 A',
    code: "return await sim.callSkill('cycle_b');",
  }, { initialSuccess: true });
  learned.upsert({
    name: 'cycle_b',
    description: '循环 B',
    code: "return await sim.callSkill('cycle_a');",
  }, { initialSuccess: true });
  learned.upsert({
    name: 'depth_3',
    description: '深度 3',
    code: "if (args.goDeeper) return await sim.callSkill('wait_once', { ms: 50 }); return 'reached_3';",
  }, { initialSuccess: true });
  learned.upsert({
    name: 'depth_2',
    description: '深度 2',
    code: "return await sim.callSkill('depth_3', args);",
  }, { initialSuccess: true });
  learned.upsert({
    name: 'depth_1',
    description: '深度 1',
    code: "return await sim.callSkill('depth_2', args);",
  }, { initialSuccess: true });

  try {
    // 1) sim.listSkills is read-only (0 ops, increments queries)
    const listRes = await runSkill(f.actions, {
      code: 'const skills = await sim.listSkills("wait"); return skills;',
      maxOps: 4,
    }, { learnedSkills: learned }).promise;
    assert.equal(listRes.status, 'ok', JSON.stringify(listRes));
    const listOut = (listRes.data as any).output;
    assert.equal(listOut.opsExecuted, 0);
    assert.ok(listOut.queriesExecuted >= 1);
    assert.equal(listOut.result[0].name, 'wait_once');

    // 2) Sequential calls to the same helper succeed and share parent opsExecuted
    const seqRes = await runSkill(f.actions, {
      code: `
        const a = await sim.callSkill('wait_once', { ms: 50, tag: 'first' });
        const b = await sim.callSkill('wait_once', { ms: 50, tag: 'second' });
        return [a, b];
      `,
      maxOps: 4,
    }, { learnedSkills: learned }).promise;
    assert.equal(seqRes.status, 'ok', JSON.stringify(seqRes));
    assert.deepEqual((seqRes.data as any).output.result, [{ tag: 'first' }, { tag: 'second' }]);
    assert.equal((seqRes.data as any).output.opsExecuted, 2);

    // 3) Child skill shares parent's maxOps and cannot exceed it
    const budgetRes = await runSkill(f.actions, {
      code: `
        await sim.wait(50);
        await sim.callSkill('wait_once', { ms: 50 });
        await sim.callSkill('wait_once', { ms: 50 });
        return 'never';
      `,
      maxOps: 2,
    }, { learnedSkills: learned }).promise;
    assert.equal(budgetRes.status, 'partial');
    assert.equal(budgetRes.error?.code, 'SCRIPT_OP_LIMIT');
    assert.equal((budgetRes.data as any).output.opsExecuted, 2);

    // 4) Missing skill returns LEARNED_SKILL_NOT_FOUND
    const missingRes = await runSkill(f.actions, {
      code: "return await sim.callSkill('does_not_exist');",
      maxOps: 4,
    }, { learnedSkills: learned }).promise;
    assert.equal(missingRes.status, 'error');
    assert.equal(missingRes.error?.code, 'LEARNED_SKILL_NOT_FOUND');

    // 5) Cycle detection (A -> B -> A) returns SKILL_CYCLE_DETECTED
    const cycleRes = await runSkill(f.actions, {
      code: "return await sim.callSkill('cycle_a');",
      maxOps: 6,
    }, { learnedSkills: learned }).promise;
    assert.equal(cycleRes.status, 'error');
    assert.equal(cycleRes.error?.code, 'SKILL_CYCLE_DETECTED');

    // 6) Recursion depth: depth 3 succeeds, depth 4 (> MAX_SKILL_CALL_DEPTH) returns SKILL_RECURSION_LIMIT
    assert.equal(MAX_SKILL_CALL_DEPTH, 3);
    const depthOk = await runSkill(f.actions, {
      code: "return await sim.callSkill('depth_1', { goDeeper: false });",
      maxOps: 6,
    }, { learnedSkills: learned }).promise;
    assert.equal(depthOk.status, 'ok', JSON.stringify(depthOk));
    assert.equal((depthOk.data as any).output.result, 'reached_3');

    const depthExceeded = await runSkill(f.actions, {
      code: "return await sim.callSkill('depth_1', { goDeeper: true });",
      maxOps: 6,
    }, { learnedSkills: learned }).promise;
    assert.equal(depthExceeded.status, 'error');
    assert.equal(depthExceeded.error?.code, 'SKILL_RECURSION_LIMIT');

    // 7) External AbortSignal cancels nested sim.callSkill and frees single-writer lease
    const ac = new AbortController();
    const { promise: cancelPromise } = runSkill(f.actions, {
      code: "return await sim.callSkill('wait_once', { ms: 5000 });",
      maxOps: 4,
      timeoutMs: 20_000,
    }, { learnedSkills: learned, signal: ac.signal });
    setTimeout(() => ac.abort(), 80);
    const cancelRes = await cancelPromise;
    assert.equal(cancelRes.status, 'cancelled');
    assert.equal(cancelRes.leaseState, 'free');
  } finally {
    f.actions.dispose();
  }
});

test('sim.place(opts), sim.lookAt, sim.eat, and sim.smelt execute through single executor lease', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.food = 12;
  f.bot.health = 16;

  const world = new Map<string, { name: string; stateId: number }>([
    ['1,63,0', { name: 'stone', stateId: 1 }],
    ['2,64,0', { name: 'furnace', stateId: 10 }],
  ]);

  addItem(f.bot, f.slots, 'oak_slab', 4);
  addItem(f.bot, f.slots, 'apple', 2);
  addItem(f.bot, f.slots, 'cooked_beef', 2);
  addItem(f.bot, f.slots, 'raw_iron', 3);
  addItem(f.bot, f.slots, 'coal', 2);

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    const entry = world.get(`${x},${y},${z}`);
    const name = entry?.name ?? (y < 64 ? 'grass_block' : 'air');
    const stateId = entry?.stateId ?? (name === 'air' ? 0 : 1);
    return {
      name,
      position: new Vec3(x, y, z),
      stateId,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => ({}),
    };
  };

  let genericPlaceArgs: { half?: string; forceLook?: unknown } | undefined;
  let sneakStates: boolean[] = [];
  let lookAngles: Array<{ yaw: number; pitch: number }> = [];
  let lookedAtPositions: PointLike[] = [];
  let consumedItems: string[] = [];

  type PointLike = { x: number; y: number; z: number };

  f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
  f.bot.setControlState = (ctrl: string, val: boolean) => {
    if (ctrl === 'sneak') sneakStates.push(val);
  };
  f.bot.look = async (yaw: number, pitch: number) => {
    lookAngles.push({ yaw, pitch });
  };
  f.bot.lookAt = async (pos: Vec3) => {
    lookedAtPositions.push({ x: pos.x, y: pos.y, z: pos.z });
  };
  f.bot._genericPlace = async (ref: any, faceVec: Vec3, opts: any) => {
    genericPlaceArgs = opts;
    const tx = ref.position.x + faceVec.x;
    const ty = ref.position.y + faceVec.y;
    const tz = ref.position.z + faceVec.z;
    world.set(`${tx},${ty},${tz}`, { name: 'oak_slab', stateId: 99 });
  };
  f.bot.consume = async () => {
    const held = f.bot.heldItem;
    assert.ok(held);
    consumedItems.push(held.name);
    addItem(f.bot, f.slots, held.name, -1);
    f.bot.food = Math.min(20, f.bot.food + 6);
  };

  const furnaceState: { input: any; fuel: any; output: any; lit: boolean } = {
    input: null,
    fuel: null,
    output: null,
    lit: false,
  };
  const furnaceOps: string[] = [];
  f.bot.openFurnace = async () => {
    const w = f.window('minecraft:furnace', 3);
    w.progress = 0;
    w.fuel = furnaceState.lit ? 1 : 0;
    w.inputItem = () => furnaceState.input;
    w.fuelItem = () => furnaceState.fuel;
    w.outputItem = () => furnaceState.output;
    w.putInput = async (_type: number, _meta: any, count: number) => {
      furnaceOps.push(`putInput:${count}`);
      addItem(f.bot, f.slots, 'raw_iron', -count);
      furnaceState.input = makeItem('raw_iron', count, 0);
      for (let i = 9; i < 45; i++) w.slots[w.inventoryStart + i - 9] = f.slots[i];
    };
    w.putFuel = async (_type: number, _meta: any, count: number) => {
      furnaceOps.push(`putFuel:${count}`);
      addItem(f.bot, f.slots, 'coal', -count);
      furnaceState.fuel = makeItem('coal', count, 1);
      furnaceState.lit = true;
      // Simulate furnace stateId changing when lit becomes true!
      world.set('2,64,0', { name: 'furnace', stateId: 11 });
      furnaceState.output = makeItem('iron_ingot', 2, 2);
      for (let i = 9; i < 45; i++) w.slots[w.inventoryStart + i - 9] = f.slots[i];
    };
    w.takeOutput = async () => {
      furnaceOps.push('takeOutput');
      const out = furnaceState.output;
      furnaceState.output = null;
      const empty = f.slots.findIndex((item, i) => i >= 9 && i < 45 && !item);
      assert.ok(empty >= 9);
      f.slots[empty] = makeItem(out.name, out.count, empty);
      for (let i = 9; i < 45; i++) w.slots[w.inventoryStart + i - 9] = f.slots[i];
    };
    return w;
  };

  try {
    // 1) sim.place with half/sneak/lookYaw/lookPitch + sim.lookAt + sim.eat (auto & explicit)
    const res1 = await runSkill(f.actions, {
      code: `
        const placed = await sim.place('oak_slab', { x: 1, y: 63, z: 0 }, 'up', {
          half: 'top',
          sneak: true,
          lookYaw: 1.25,
          lookPitch: -0.25,
        });
        const looked = await sim.lookAt(2, 64, 0);
        const autoAte = await sim.eat();
        const appleAte = await sim.eat('apple');
        return { placed, looked, autoAte, appleAte };
      `,
      maxOps: 12,
    }).promise;
    assert.equal(res1.status, 'ok', JSON.stringify(res1));
    const out1 = (res1.data as any).output.result;
    assert.equal(out1.placed.half, 'top');
    assert.equal(out1.placed.sneak, true);
    assert.equal(genericPlaceArgs?.half, 'top');
    assert.ok(sneakStates.includes(true) && sneakStates.includes(false));
    assert.ok(lookAngles.some(a => Math.abs(a.yaw - 1.25) < 1e-6 && Math.abs(a.pitch - (-0.25)) < 1e-6));
    assert.deepEqual(out1.looked.lookedAt, { x: 2, y: 64, z: 0 });
    assert.ok(lookedAtPositions.some(p => p.x === 2 && p.y === 64 && p.z === 0));
    // Auto-select prefers cooked_beef over apple
    assert.deepEqual(consumedItems, ['cooked_beef', 'apple']);
    assert.equal(out1.autoAte.ate, 'cooked_beef');
    assert.equal(out1.appleAte.ate, 'apple');

    // 2) sim.smelt puts input & fuel (handling furnace lit stateId change), waits, and takes output
    const smeltRes = await runSkill(f.actions, {
      code: `
        const inspect0 = await sim.smelt(2, 64, 0);
        const smelted = await sim.smelt(2, 64, 0, {
          item: 'raw_iron',
          count: 2,
          fuel: 'coal',
          fuelCount: 1,
          waitMs: 50,
          takeOutput: true,
          expectedOutput: 'iron_ingot',
        });
        return { inspect0, smelted };
      `,
      maxOps: 10,
    }).promise;
    assert.equal(smeltRes.status, 'ok', JSON.stringify(smeltRes));
    const smeltOut = (smeltRes.data as any).output.result;
    assert.ok(smeltOut.inspect0.inspected);
    assert.deepEqual(furnaceOps, ['putInput:2', 'putFuel:1', 'takeOutput']);
    assert.equal(smeltOut.smelted.taken.gained, 2);
    assert.equal((smeltRes.data as any).output.inventoryDelta.iron_ingot, 2);

    // 3) sim.interact on furnace guides caller to sim.smelt
    const badInteract = await runSkill(f.actions, {
      code: 'await sim.interact(2, 64, 0);',
      maxOps: 4,
    }).promise;
    assert.equal(badInteract.status, 'error');
    assert.equal(badInteract.error?.code, 'WINDOW_ACTION_REQUIRED');
    assert.ok(badInteract.error?.message.includes('sim.smelt'));
  } finally {
    f.actions.dispose();
  }
});

test('sim sandbox exposes state.entities, findPlayer, move/sneak/jump/look for expressive skills', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.entities[77] = {
    id: 77,
    type: 'player',
    name: 'player',
    username: 'Doctor_Pepper',
    isValid: true,
    position: new Vec3(6.5, 64, 0.5),
  } as any;

  const controlsSeen: Array<string> = [];
  const looksSeen: Array<{ yaw: number; pitch: number }> = [];
  f.bot.look = async (yaw: number, pitch: number) => {
    looksSeen.push({ yaw, pitch });
  };
  f.bot.setControlState = (ctrl: string, val: boolean) => {
    if (val) controlsSeen.push(ctrl);
    if (ctrl === 'forward' && val) {
      f.bot.entity.position = new Vec3(5.5, 64, 0.5);
    }
  };

  const learned = new MemoryLearnedSkillStore();
  try {
    const res = await runSkill(f.actions, {
      code: `
        const s0 = await sim.state();
        const foundInState = s0.entities.find(e => e.kind === 'player' && e.name === 'Doctor_Pepper');
        const p = await sim.findPlayer(args.player || 'Doctor_Pepper');
        if (!p || !foundInState) throw new Error('player missing');
        await sim.moveToward(args.player || 'Doctor_Pepper', { sprint: true, jump: true, durationMs: 120 });
        for (let i = 0; i < 3; i++) {
          await sim.sneak(60);
        }
        return { username: p.username, yaw: p.yawToPlayer, stateHasPlayer: true };
      `,
      args: { player: 'Doctor_Pepper' },
      maxOps: 32,
      timeoutMs: 45_000,
      saveAs: {
        name: 'run_jump_crouch_probe',
        description: '跳跑接近玩家并下蹲三次',
        tags: ['player', 'jump', 'sneak'],
      },
    }, { learnedSkills: learned }).promise;

    assert.equal(res.status, 'ok', JSON.stringify(res));
    const out = (res.data as any).output;
    assert.equal(out.result.username, 'Doctor_Pepper');
    assert.equal(out.result.stateHasPlayer, true);
    assert.ok(looksSeen.length >= 1);
    assert.ok(controlsSeen.includes('sprint') && controlsSeen.includes('jump'));
    assert.equal(controlsSeen.filter(c => c === 'sneak').length, 3);
    assert.ok(learned.get('run_jump_crouch_probe'));
  } finally {
    f.actions.dispose();
  }
});

test('AgentLoop auto-clamps run_script maxOps to remaining operations instead of pausing on budget mismatch', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  const store = new MemoryAgentStore();
  const learned = new MemoryLearnedSkillStore();
  const skills = createCompanionSkills(learned);
  const controller = new ActionController(f.actions, skills);
  const scheduler = new TaskScheduler(controller);
  const sent: string[] = [];
  let step = 0;

  const llm = {
    complete: async (req: { user: string }) => {
      const payload = JSON.parse(req.user);
      step++;
      if (step === 1) {
        return JSON.stringify({
          kind: 'goal',
          mode: 'new',
          objective: '运行自编程脚本',
          criteria: [{ id: 'c1', text: '脚本运行完成', unverifiable: true }],
          assumptions: [],
        });
      }
      if (step === 2) {
        // Request maxOps: 48 when goal only has maxOperations: 20 -> must auto-clamp to 20 and run!
        return JSON.stringify({
          kind: 'skill',
          purpose: '执行脚本并自动适配剩余额度',
          invocation: {
            id: 'run_script',
            params: {
              code: 'await sim.sneak(60); return { ok: true };',
              maxOps: 48,
            },
          },
        });
      }
      return JSON.stringify({
        kind: 'finish',
        assessment: {
          verdicts: [{ criterionId: 'c1', verdict: 'met', evidenceIds: [payload.freshEvidenceId], explanation: '已完成下蹲脚本' }],
          omittedRequirements: [],
          summary: '脚本已执行完成',
        },
      });
    },
  };

  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: (_p, text) => sent.push(text) },
    f.actions,
    controller,
    scheduler,
    {
      owners: ['alice'],
      skills,
      learnedSkills: learned,
      director: llm,
      executor: llm,
      store,
      maxCalls: 10,
      maxOperations: 20,
      survival: false,
    },
  );

  try {
    await loop.handle({ id: 'm1', player: 'alice', text: '写个脚本下蹲一下', receivedAt: Date.now() });
    await loop.whenIdle();
    assert.ok(!sent.some(m => m.includes('本轮动作额度不足以预留整个技能')), `unexpected budget pause: ${JSON.stringify(sent)}`);
    assert.ok(sent.some(m => m.includes('脚本已执行完成')));
  } finally {
    loop.stop();
    f.actions.dispose();
  }
});
