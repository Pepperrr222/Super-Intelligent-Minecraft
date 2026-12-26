import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Vec3 } from 'vec3';
import { fixture } from './fixtures.js';
import { companionSkillBudget, companionSkillSchema, createCompanionSkills } from '../src/companion-skills.js';
import { ActionController } from '../src/controller.js';
import { availableOperations } from '../src/basic-operations.js';
import { MemoryLearnedSkillStore, type LearnedSkillStore } from '../src/learned-skills.js';
import { validateScriptCode } from '../src/script-sandbox.js';
import { matchesBlockSpec } from '../src/companion-work-skills.js';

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
  input: unknown,
  options?: { maxActions?: number; learnedSkills?: LearnedSkillStore; deadline?: number },
) {
  const skill = companionSkillSchema.parse(input);
  const controller = new ActionController(actions, createCompanionSkills(options?.learnedSkills));
  return controller.execute({
    taskId: `playtest-${randomUUID()}`,
    planRevision: 1,
    deadline: options?.deadline ?? Date.now() + 30_000,
    step: {
      id: 'skill-0',
      actions: [],
      skill,
      operationPolicy: {
        maxActions: options?.maxActions ?? companionSkillBudget(skill),
        allowed: availableOperations('1.21.1').filter(t => t !== 'say'),
      },
    },
  });
}

// ---------------------------------------------------------------------------
// Bug 1: global log() / console.{log,info,warn,error} + bare sim.log()
// ---------------------------------------------------------------------------

test('Bug 1: run_script supports log(), console.log(), and bare sim.log() while still rejecting bare sim.moveTo()', async () => {
  // Static validator: bare sim.log() passes, bare sim.moveTo() is still blocked
  assert.deepEqual(validateScriptCode("sim.log('x');\nreturn 1;"), { ok: true });
  assert.deepEqual(validateScriptCode("log('hello');\nconsole.log('a', 1);\nreturn 2;"), { ok: true });

  const bareMove = validateScriptCode('sim.moveTo(1, 64, 0);\nreturn 1;');
  assert.equal(bareMove.ok, false);
  if (!bareMove.ok) {
    assert.equal(bareMove.code, 'SCRIPT_UNSAFE_PATTERN');
    assert.equal(bareMove.errorLine, 1);
  }

  const f = fixture('1.21.1');
  try {
    const res = await runSkill(f.actions, {
      id: 'run_script',
      params: {
        maxOps: 4,
        code: `
          log('hello');
          console.log('a', 1);
          console.warn('w', { ok: true });
          sim.log('x');
          const awaited = await sim.log('awaited-log');
          return {
            awaited,
            consoleFrozen: Object.isFrozen(console),
            logFrozen: Object.isFrozen(log),
            hasHostProcess: typeof process !== 'undefined',
            hasConsoleTrace: typeof console.trace !== 'undefined',
          };
        `,
      },
    });
    assert.equal(res.status, 'ok', JSON.stringify(res));
    const output = (res.data as any).output;
    assert.equal(output.ok, true);
    assert.equal(output.opsExecuted, 0);
    assert.deepEqual(output.result, {
      awaited: true,
      consoleFrozen: true,
      logFrozen: true,
      hasHostProcess: false,
      hasConsoleTrace: false,
    });
    assert.deepEqual(output.logs, [
      'hello',
      'a 1',
      'w {"ok":true}',
      'x',
      'awaited-log',
    ]);
  } finally {
    f.actions.dispose();
  }
});

// ---------------------------------------------------------------------------
// Bug 2: sim.findEntities({ radius: 32 }) clamps radius to observe_targets max 16
// ---------------------------------------------------------------------------

test('Bug 2: sim.findEntities({ radius: 32 }) clamps radius to 16 and passes observe_targets schema validation', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.entities[11] = {
    id: 11,
    name: 'cow',
    type: 'animal',
    isValid: true,
    position: new Vec3(10.5, 64, 0.5),
  };

  const observedQueries: Array<Record<string, unknown>> = [];
  const originalQuery = f.actions.query.bind(f.actions);
  f.actions.query = ((q: any) => {
    if (q && q.type === 'observe_targets') {
      observedQueries.push({ ...q });
    }
    return originalQuery(q);
  }) as typeof f.actions.query;

  try {
    const res = await runSkill(f.actions, {
      id: 'run_script',
      params: {
        maxOps: 4,
        code: 'return await sim.findEntities({ radius: 32, limit: 50 });',
      },
    });
    assert.equal(res.status, 'ok', JSON.stringify(res));
    assert.equal(observedQueries.length, 1);
    assert.equal(observedQueries[0]!.radius, 16);
    assert.equal(observedQueries[0]!.limit, 16);
    const entities = (res.data as any).output.result;
    assert.equal(entities.length, 1);
    assert.equal(entities[0].name, 'cow');
  } finally {
    f.actions.dispose();
  }
});

// ---------------------------------------------------------------------------
// Bug 3: run_learned_skill / sim.callSkill clearly guides when given built-in skill names
// ---------------------------------------------------------------------------

test('Bug 3: run_learned_skill and sim.callSkill report explicit built-in skill hint when misinvoked', async () => {
  const f = fixture('1.21.1');
  const learned = new MemoryLearnedSkillStore();
  try {
    // 1) run_learned_skill({ name: 'collect_items' })
    const res1 = await runSkill(
      f.actions,
      { id: 'run_learned_skill', params: { name: 'collect_items' } },
      { learnedSkills: learned },
    );
    assert.equal(res1.status, 'error');
    assert.equal(res1.error?.code, 'LEARNED_SKILL_NOT_FOUND');
    assert.ok(res1.error?.message.includes('系统内置技能'), res1.error?.message);
    assert.ok(res1.error?.message.includes('skill: { id: "collect_items", params: ... }'), res1.error?.message);
    assert.ok(res1.error?.message.includes('不要通过 run_learned_skill 调用'), res1.error?.message);

    // 2) sim.callSkill('deliver_to_player')
    const res2 = await runSkill(
      f.actions,
      {
        id: 'run_script',
        params: {
          maxOps: 4,
          code: "return await sim.callSkill('deliver_to_player', { player: 'alice', item: 'oak_log', count: 1 });",
        },
      },
      { learnedSkills: learned },
    );
    assert.equal(res2.status, 'error');
    assert.equal(res2.error?.code, 'LEARNED_SKILL_NOT_FOUND');
    assert.ok(res2.error?.message.includes('系统内置技能'), res2.error?.message);
    assert.ok(res2.error?.message.includes('skill: { id: "deliver_to_player", params: ... }'), res2.error?.message);

    // 3) Truly unknown non-builtin skill does not falsely claim to be a built-in skill
    const res3 = await runSkill(
      f.actions,
      { id: 'run_learned_skill', params: { name: 'my_custom_missing_skill' } },
      { learnedSkills: learned },
    );
    assert.equal(res3.status, 'error');
    assert.equal(res3.error?.code, 'LEARNED_SKILL_NOT_FOUND');
    assert.ok(!res3.error?.message.includes('系统内置技能'), res3.error?.message);
  } finally {
    f.actions.dispose();
  }
});

// ---------------------------------------------------------------------------
// Bug 4: sim.place auto-steps aside ONLY when bot itself occupies dest; never for other entities
// ---------------------------------------------------------------------------

test('Bug 4: sim.place steps aside cleanly when bot itself stands on target cell, but does not move when another entity occupies it', async () => {
  // Case A: Bot itself stands on (0, 64, 0) and places on top of (0, 63, 0)
  {
    const f = fixture('1.21.1');
    const world = new Map<string, string>();
    const key = (x: number, y: number, z: number) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
    f.bot.entity.position = new Vec3(0.5, 64, 0.5);
    addItem(f.bot, f.slots, 'spruce_planks', 4);
    f.bot.heldItem = f.slots.find(i => i?.name === 'spruce_planks');

    f.bot.blockAt = (p: Vec3) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      const name = world.get(key(x, y, z)) ?? (y <= 63 ? 'stone' : 'air');
      return {
        name,
        position: new Vec3(x, y, z),
        stateId: f.bot.registry.blocksByName[name].minStateId,
        boundingBox: name === 'air' ? 'empty' : 'block',
        shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]],
        diggable: name !== 'air',
        getProperties: () => ({}),
      };
    };

    const navTargets: Array<{ x: number; y: number; z: number }> = [];
    f.bot.pathfinder.goto = async (goal: any) => {
      navTargets.push({ x: goal.x, y: goal.y, z: goal.z });
      f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
    };
    f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
    f.bot.placeBlock = async (ref: any, face: Vec3) => {
      const dest = ref.position.offset(face.x, face.y, face.z);
      world.set(key(dest.x, dest.y, dest.z), 'spruce_planks');
      addItem(f.bot, f.slots, 'spruce_planks', -1);
    };

    try {
      const res = await runSkill(f.actions, {
        id: 'run_script',
        params: {
          maxOps: 6,
          code: "return await sim.place('spruce_planks', 0, 63, 0, 'up');",
        },
      });
      assert.equal(res.status, 'ok', JSON.stringify(res));
      assert.equal(navTargets.length, 1, 'should execute 1 bounded step-aside navigate');
      assert.equal(world.get('0,64,0'), 'spruce_planks');
      assert.notDeepEqual(navTargets[0], { x: 0, y: 64, z: 0 });
      assert.equal((res.data as any).output.opsExecuted, 2);
    } finally {
      f.actions.dispose();
    }
  }

  // Case B: Another entity occupies (2, 64, 0) while bot is at (0.5, 64, 0.5) -> must NOT move and must fail with PLACEMENT_CHANGED
  {
    const f = fixture('1.21.1');
    f.bot.entity.position = new Vec3(0.5, 64, 0.5);
    f.bot.entities[55] = {
      id: 55,
      username: 'alice',
      name: 'player',
      type: 'player',
      height: 1.8,
      isValid: true,
      position: new Vec3(2.5, 64, 0.5),
    };
    addItem(f.bot, f.slots, 'spruce_planks', 4);
    f.bot.heldItem = f.slots.find(i => i?.name === 'spruce_planks');

    f.bot.blockAt = (p: Vec3) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      const name = y <= 63 ? 'stone' : 'air';
      return {
        name,
        position: new Vec3(x, y, z),
        stateId: f.bot.registry.blocksByName[name].minStateId,
        boundingBox: name === 'air' ? 'empty' : 'block',
        shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]],
        diggable: name !== 'air',
        getProperties: () => ({}),
      };
    };

    let navCalled = false;
    f.bot.pathfinder.goto = async () => { navCalled = true; };
    f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
    f.bot.placeBlock = async () => { throw new Error('should not reach placeBlock'); };

    try {
      const res = await runSkill(f.actions, {
        id: 'run_script',
        params: {
          maxOps: 6,
          code: "return await sim.place('spruce_planks', 2, 63, 0, 'up');",
        },
      });
      assert.equal(res.status, 'partial');
      assert.equal(res.error?.code, 'PLACEMENT_CHANGED');
      assert.equal(navCalled, false, 'must NOT step aside when another entity occupies the cell');
    } finally {
      f.actions.dispose();
    }
  }

  // Case C: Bot itself occupies (0, 64, 0), but surrounding floors are lava -> no safe spot -> does NOT step into lava, throws PLACEMENT_CHANGED
  {
    const f = fixture('1.21.1');
    f.bot.entity.position = new Vec3(0.5, 64, 0.5);
    addItem(f.bot, f.slots, 'spruce_planks', 4);
    f.bot.heldItem = f.slots.find(i => i?.name === 'spruce_planks');

    f.bot.blockAt = (p: Vec3) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      let name = 'air';
      if (x === 0 && y === 63 && z === 0) name = 'stone';
      else if (y <= 63) name = 'lava';
      return {
        name,
        position: new Vec3(x, y, z),
        stateId: f.bot.registry.blocksByName[name].minStateId,
        boundingBox: name === 'air' ? 'empty' : 'block',
        shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]],
        diggable: name !== 'air',
        getProperties: () => ({}),
      };
    };

    let navCalled = false;
    f.bot.pathfinder.goto = async () => { navCalled = true; };
    f.bot.equip = async (item: any) => { f.bot.heldItem = item; };

    try {
      const res = await runSkill(f.actions, {
        id: 'run_script',
        params: {
          maxOps: 6,
          code: "return await sim.place('spruce_planks', 0, 63, 0, 'up');",
        },
      });
      assert.equal(res.status, 'partial');
      assert.equal(res.error?.code, 'PLACEMENT_CHANGED');
      assert.equal(navCalled, false, 'must NOT step onto lava when no safe stand spot exists');
    } finally {
      f.actions.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// Bug 5: explore_for_resource & mine_blocks support #logs, #planks, #leaves, #wool, #ores
// ---------------------------------------------------------------------------

test('Bug 5: explore_for_resource and mine_blocks match spruce_log and canonical block tags like #logs/#planks/#leaves/#wool/#ores', async () => {
  // Unit-level tag matching verification
  assert.equal(matchesBlockSpec('spruce_log', '#logs'), true);
  assert.equal(matchesBlockSpec('stripped_oak_log', '#logs'), true);
  assert.equal(matchesBlockSpec('crimson_stem', '#logs'), true);
  assert.equal(matchesBlockSpec('warped_hyphae', '#logs'), true);
  assert.equal(matchesBlockSpec('stone', '#logs'), false);
  assert.equal(matchesBlockSpec('spruce_planks', '#planks'), true);
  assert.equal(matchesBlockSpec('bamboo_planks', '#planks'), true);
  assert.equal(matchesBlockSpec('spruce_leaves', '#leaves'), true);
  assert.equal(matchesBlockSpec('red_wool', '#wool'), true);
  assert.equal(matchesBlockSpec('deepslate_iron_ore', '#ores'), true);

  const f = fixture('1.21.1');
  const world = new Map<string, string>([
    ['3,64,0', 'spruce_log'],
    ['3,65,0', 'spruce_log'],
  ]);
  const key = (x: number, y: number, z: number) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    const name = world.get(key(x, y, z)) ?? (y <= 63 ? 'grass_block' : 'air');
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = ({ matching, maxDistance = 16, count = 64 }: any) => {
    const ids = new Set(Array.isArray(matching) ? matching : [matching]);
    const out: Vec3[] = [];
    for (const [coords, name] of world.entries()) {
      const id = f.bot.registry.blocksByName[name]?.id;
      if (id === undefined || !ids.has(id)) continue;
      const [x, y, z] = coords.split(',').map(Number) as [number, number, number];
      const pos = new Vec3(x, y, z);
      if (pos.distanceTo(f.bot.entity.position) <= maxDistance) out.push(pos);
    }
    return out.slice(0, count);
  };
  f.bot.pathfinder.goto = async (goal: any) => {
    f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
  };
  f.bot.lookAt = async () => {};
  f.bot.canDigBlock = () => true;
  f.bot.stopDigging = () => {};
  f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
  f.bot.dig = async (block: any) => {
    const k = key(block.position.x, block.position.y, block.position.z);
    const name = world.get(k);
    world.delete(k);
    if (name) addItem(f.bot, f.slots, name, 1);
  };

  try {
    // 1) explore_for_resource({ blocks: ['#logs'] }) finds spruce_log immediately
    const exploreRes = await runSkill(f.actions, {
      id: 'explore_for_resource',
      params: { blocks: ['#logs'], exposedOnly: true, searchRadius: 16 },
    });
    assert.equal(exploreRes.status, 'ok', JSON.stringify(exploreRes));
    const exploreOut = (exploreRes.data as any).output;
    assert.equal(exploreOut.found, true);
    assert.ok(exploreOut.matches.some((m: any) => m.name === 'spruce_log'), JSON.stringify(exploreOut.matches));

    // 2) mine_blocks({ block: '#logs', count: 2 }) mines both spruce_log blocks and reports concrete collection items
    const mineRes = await runSkill(f.actions, {
      id: 'mine_blocks',
      params: { block: '#logs', count: 2, searchRadius: 16 },
    });
    assert.equal(mineRes.status, 'ok', JSON.stringify(mineRes));
    const mineOut = (mineRes.data as any).output;
    assert.equal(mineOut.collected, 2);
    assert.equal(mineOut.mined, 2);
    assert.deepEqual(mineOut.collection, {
      source: 'mine_blocks',
      items: { spruce_log: 2 },
    });
  } finally {
    f.actions.dispose();
  }
});

// ---------------------------------------------------------------------------
// Round 2 Bug 1: gather_wood never digs air/undiggable blocks & skips y+6 OUT_OF_REACH canopy logs
// ---------------------------------------------------------------------------

test('Round 2 Bug 1: gather_wood skips air/undiggable leaves without CANNOT_DIG and prioritizes ground logs over y+6 canopy logs', async () => {
  // Case A: Leaf decays into air (diggable: false) before inspect_block -> skipped cleanly with zero CANNOT_DIG
  {
    const f = fixture('1.21.1');
    const blocks = new Map<string, string>([
      ['4,64,0', 'spruce_log'],
      ['4,65,0', 'spruce_log'],
      ['4,66,0', 'spruce_leaves'],
      ['5,65,0', 'spruce_leaves'],
      ['6,65,0', 'spruce_leaves'],
    ]);
    const key = (x: number, y: number, z: number) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
    f.bot.entity.position = new Vec3(0.5, 64, 0.5);
    f.bot.lookAt = async () => {};
    f.bot.canDigBlock = (b: any) => Boolean(b?.diggable && b?.name !== 'air');

    let leaf5Inspected = false;
    let directBlockedOnce = true;
    const dugAttempts: Array<{ pos: string; name: string }> = [];

    f.bot.blockAt = (p: Vec3) => {
      const k = key(p.x, p.y, p.z);
      // Simulate (5,65,0) decaying to air right after find_blocks returns it
      if (k === '5,65,0' && leaf5Inspected) {
        blocks.delete('5,65,0');
      }
      const name = blocks.get(k) ?? (p.y <= 63 ? 'grass_block' : 'air');
      return {
        name,
        position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
        stateId: f.bot.registry.blocksByName[name].minStateId,
        boundingBox: name === 'air' ? 'empty' : 'block',
        diggable: name !== 'air',
        getProperties: () => ({}),
      };
    };
    f.bot.findBlocks = ({ matching, maxDistance = 16, count = 64 }: any) => {
      const ids = new Set(Array.isArray(matching) ? matching : [matching]);
      const out: Vec3[] = [];
      for (const [coords, name] of blocks.entries()) {
        const id = f.bot.registry.blocksByName[name]?.id;
        if (id === undefined || !ids.has(id)) continue;
        const [x, y, z] = coords.split(',').map(Number) as [number, number, number];
        const pos = new Vec3(x, y, z);
        if (pos.distanceTo(f.bot.entity.position) <= maxDistance) out.push(pos);
      }
      if (ids.has(f.bot.registry.blocksByName.spruce_leaves.id) && !directBlockedOnce) {
        // Trigger decay right after clearBlockingLeaves runs findKnownBlocks
        leaf5Inspected = true;
      }
      return out.slice(0, count);
    };
    f.bot.pathfinder.goto = async (goal: any) => {
      if (directBlockedOnce && goal.x === 4 && goal.z === 0) {
        directBlockedOnce = false;
        throw new Error('NoPath');
      }
      f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
    };
    f.bot.dig = async (block: any) => {
      dugAttempts.push({ pos: key(block.position.x, block.position.y, block.position.z), name: block.name });
      assert.notEqual(block.name, 'air', 'must never call dig on air');
      assert.equal(block.diggable, true, 'must never call dig on undiggable block');
      blocks.delete(key(block.position.x, block.position.y, block.position.z));
      if (block.name === 'spruce_log') addItem(f.bot, f.slots, 'spruce_log', 1);
    };

    try {
      const res = await runSkill(f.actions, {
        id: 'gather_wood',
        params: { count: 2, woodType: 'spruce_log', searchRadius: 16, maxTrees: 2 },
      });
      assert.equal(res.status, 'ok', JSON.stringify(res));
      assert.equal((res.data as any).output.gained, 2);
      assert.ok(!dugAttempts.some(d => d.name === 'air'), `unexpected air dig: ${JSON.stringify(dugAttempts)}`);
      assert.ok(!dugAttempts.some(d => d.pos === '5,65,0'), 'decayed air leaf (5,65,0) must be skipped');
    } finally {
      f.actions.dispose();
    }
  }

  // Case B: High y+6 canopy logs closer in XZ vs ground-reachable logs -> harvests ground logs bottom-to-top, zero OUT_OF_REACH
  {
    const f = fixture('1.21.1');
    const blocks = new Map<string, string>([
      // Closer high canopy logs at y+6 / y+7 (eye height is 64.62 -> dist ~4.9 > 4.5!)
      ['1,69,0', 'spruce_log'],
      ['1,70,0', 'spruce_log'],
      ['1,71,0', 'spruce_leaves'],
      // Reachable ground tree at x=6 (plus a high canopy top at y=69)
      ['6,63,0', 'spruce_log'],
      ['6,64,0', 'spruce_log'],
      ['6,69,0', 'spruce_log'],
      ['6,66,0', 'spruce_leaves'],
      ['6,70,0', 'spruce_leaves'],
    ]);
    const key = (x: number, y: number, z: number) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
    f.bot.entity.position = new Vec3(0.5, 63, 0.5);
    f.bot.lookAt = async () => {};
    f.bot.canDigBlock = (b: any) => Boolean(b?.diggable && b?.name !== 'air');

    f.bot.blockAt = (p: Vec3) => {
      const k = key(p.x, p.y, p.z);
      const name = blocks.get(k) ?? (p.y <= 62 ? 'grass_block' : 'air');
      return {
        name,
        position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
        stateId: f.bot.registry.blocksByName[name].minStateId,
        boundingBox: name === 'air' ? 'empty' : 'block',
        diggable: name !== 'air',
        getProperties: () => ({}),
      };
    };
    f.bot.findBlocks = ({ matching, maxDistance = 16, count = 64 }: any) => {
      const ids = new Set(Array.isArray(matching) ? matching : [matching]);
      const out: Vec3[] = [];
      for (const [coords, name] of blocks.entries()) {
        const id = f.bot.registry.blocksByName[name]?.id;
        if (id === undefined || !ids.has(id)) continue;
        const [x, y, z] = coords.split(',').map(Number) as [number, number, number];
        const pos = new Vec3(x, y, z);
        if (pos.distanceTo(f.bot.entity.position) <= maxDistance) out.push(pos);
      }
      return out.slice(0, count);
    };
    f.bot.pathfinder.goto = async (goal: any) => {
      f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
    };
    const dugCoords: string[] = [];
    f.bot.dig = async (block: any) => {
      const eye = f.bot.entity.position.offset(0, 1.62, 0);
      const center = block.position.offset(0.5, 0.5, 0.5);
      assert.ok(eye.distanceTo(center) <= 4.5, `OUT_OF_REACH dig attempted at ${block.position} (eyeDist=${eye.distanceTo(center).toFixed(2)})`);
      dugCoords.push(key(block.position.x, block.position.y, block.position.z));
      blocks.delete(key(block.position.x, block.position.y, block.position.z));
      addItem(f.bot, f.slots, 'spruce_log', 1);
    };

    try {
      const res = await runSkill(f.actions, {
        id: 'gather_wood',
        params: { count: 2, woodType: 'spruce_log', searchRadius: 16, maxTrees: 3 },
      });
      assert.equal(res.status, 'ok', JSON.stringify(res));
      assert.deepEqual(dugCoords, ['6,63,0', '6,64,0'], 'should harvest ground logs bottom-to-top and skip high canopy logs');

      // Now only y+6 canopy logs remain -> blocks cleanly with NO_REACHABLE_TARGET and zero dig attempts
      const dugBefore = dugCoords.length;
      const onlyHighRes = await runSkill(f.actions, {
        id: 'gather_wood',
        params: { count: 1, woodType: 'spruce_log', searchRadius: 16, maxTrees: 3 },
      });
      assert.equal(onlyHighRes.status, 'blocked');
      assert.equal(onlyHighRes.error?.code, 'NO_REACHABLE_TARGET');
      assert.equal(dugCoords.length, dugBefore, 'must not issue OUT_OF_REACH dig on remaining y+6 canopy logs');
    } finally {
      f.actions.dispose();
    }
  }
});

// ---------------------------------------------------------------------------
// Round 2 Bug 2: explore_for_resource rejects entity/invalid block names with 0 moves
// ---------------------------------------------------------------------------

test('Round 2 Bug 2: explore_for_resource rejects entity names (cow, pig) with 0 navigate moves even when minHops > 0', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    const name = y <= 63 ? 'grass_block' : 'air';
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => ({}),
    };
  };
  let navCalls = 0;
  f.bot.pathfinder.goto = async (goal: any) => {
    navCalls++;
    f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
  };

  try {
    // 1) Mixed block + animal entity names with minHops: 2 -> immediate error, 0 moves
    const res = await runSkill(f.actions, {
      id: 'explore_for_resource',
      params: {
        blocks: ['sweet_berry_bush', 'cow', 'pig'],
        minHops: 2,
        maxHops: 4,
        stepDistance: 12,
      },
    });
    assert.equal(navCalls, 0, 'must NOT navigate before rejecting entity names');
    assert.equal(res.status, 'error');
    assert.equal(res.error?.code, 'INVALID_BLOCK_TARGET');
    assert.ok(res.error?.message.includes('cow') && res.error?.message.includes('pig'), res.error?.message);
    assert.ok(res.error?.message.includes('生物'), res.error?.message);
    assert.ok(res.error?.message.includes('combat_engage(mode: "hunt")'), res.error?.message);
    assert.ok(!res.error?.message.includes('hunt_animals'), res.error?.message);
    assert.ok(res.error?.message.includes('observe_targets'), res.error?.message);
    assert.equal((res.data as any).output.hops, 0);

    // 2) Unknown non-entity block name with minHops: 2 -> immediate error, 0 moves
    const badBlock = await runSkill(f.actions, {
      id: 'explore_for_resource',
      params: {
        blocks: ['definitely_not_a_block'],
        minHops: 2,
        maxHops: 4,
        stepDistance: 12,
      },
    });
    assert.equal(navCalls, 0, 'must NOT navigate before rejecting unknown block names');
    assert.equal(badBlock.status, 'error');
    assert.equal(badBlock.error?.code, 'INVALID_BLOCK_TARGET');
    assert.equal((badBlock.data as any).output.hops, 0);
  } finally {
    f.actions.dispose();
  }
});
