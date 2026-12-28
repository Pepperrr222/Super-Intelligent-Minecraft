import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Vec3 } from 'vec3';
import { fixture, makeItem } from './fixtures.js';
import { AgentLoop, type AgentLoopOptions } from '../src/agent-loop.js';
import { agentDecisionSchema, agentStateSchema, emptyAgentState } from '../src/agent-contract.js';
import { MemoryAgentStore } from '../src/agent-store.js';
import { ActionController } from '../src/controller.js';
import { TaskScheduler } from '../src/scheduler.js';
import { brainPromptManifest } from '../src/agent-brain.js';
import { verifyGoalCheck, type GoalCheck } from '../src/goal-verification.js';
import { applyPlanProgress, planProgressDecisionSchema, reconcileGoalMilestones } from '../src/long-horizon.js';
import { querySchema } from '../src/schema.js';
import { packCognitiveContext } from '../src/cognitive/context-projector.js';
import { analyzeSurvivalAffordances } from '../src/cognitive/mc-knowledge.js';
import { companionMemorySchema, retrieveCompanionMemory } from '../src/companion-memory.js';
import { SurvivalReflex } from '../src/survival.js';
import { buildFactLedger, verifySpeechAgainstFacts } from '../src/cognitive/fact-ledger.js';
import {
  InMemoryModBridge, ModBridgeClient, FARMERS_DELIGHT_PLUGIN, ModPackRegistry,
  runtimeKnowledge, queryTaskDag, type RuntimeKnowledgeOptions,
} from '../src/modding/index.js';

const fd = 'farmersdelight', heat = '#farmersdelight:heat_sources';
const tomato = fd + ':tomato', stew = fd + ':beef_stew';
const inventory = (item: string, count = 1): GoalCheck => ({ kind: 'inventory_at_least', item, count });
const goal = (...checks: GoalCheck[]) => ({
  kind: 'goal', mode: 'new', objective: '核对当前物品与设施',
  assumptions: [], criteria: [{ id: 'c1', text: '物品与设施符合要求', checks }],
});
const finish = (id: string) => ({ kind: 'finish', assessment: {
  verdicts: [{ criterionId: 'c1', verdict: 'met', evidenceIds: [id], explanation: '核对背包与现场' }],
  omittedRequirements: [], summary: '核对好了。',
} });
const pause = { kind: 'blocked', reason: '测试停在当前步骤' };
const progress = (target: string) => ({ kind: 'plan_progress', taskDag: { compileFor: { target } } });
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

async function farm() {
  const client = new ModBridgeClient(new InMemoryModBridge());
  const { loadedMods } = await client.handshake();
  const snapshot = await client.snapshot();
  const modPackRegistry = new ModPackRegistry([FARMERS_DELIGHT_PLUGIN]);
  return { ...modPackRegistry.activate(loadedMods, { snapshot }), loadedMods, modPackRegistry };
}

// Real loop, store, controller, scheduler and executor. Native bot methods and model replies are local fixtures.
function setup(t: TestContext, options: RuntimeKnowledgeOptions = {}, overrides: AgentLoopOptions = {}) {
  const { actions, slots, bot } = fixture('1.21.1', options);
  bot.recipesAll = () => [];
  const store = overrides.store ?? new MemoryAgentStore();
  const inputs: any[] = [];
  const script: unknown[] = [];
  const controller = new ActionController(actions);
  const scheduler = new TaskScheduler(controller, undefined, controller.skills);
  const loop = new AgentLoop({ onMessage: () => () => {}, send: () => {} }, actions, controller, scheduler, {
    owners: ['alice'], socialStream: false, survival: false, store,
    model: { async complete(req) {
      const p = JSON.parse(req.user);
      inputs.push(p);
      const next = script.shift() ?? pause;
      return JSON.stringify(typeof next === 'function' ? next(p) : next);
    } }, ...overrides,
  });
  t.after(() => { loop.stop(); actions.dispose(); });
  async function send(text = '请按要求检查材料并执行任务') {
    await loop.handle({ id: randomUUID(), player: 'alice', text, receivedAt: Date.now() });
    await loop.whenIdle();
  }
  const blocks = (world: string[]) => {
    bot.findBlocks = ({ matching }: { matching: number[] }) => world.flatMap((name, x) =>
      matching.includes(bot.registry.blocksByName[name].id) ? [new Vec3(x, 0, 0)] : []);
    bot.blockAt = (position: Vec3) => ({
      position, name: position.y === 0 ? world[position.x] ?? 'air' : 'air', stateId: 1,
      getProperties: () => ({ lit: true }),
    });
  };
  const data = (query: unknown) => {
    const result = actions.query(query);
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    return result.data as any;
  };
  return { loop, store, script, inputs, send, slots, bot, actions, blocks, data };
}

test('V4 AgentLoop finish 独立实证通过原版、common 物品和热源标签，复查坐标与属性', async t => {
  const h = setup(t, await farm());
  h.slots[9] = makeItem('oak_log');
  h.slots[10] = makeItem('spruce_log', 2, 10);
  h.slots[11] = makeItem('charcoal', 1, 11);
  h.slots[12] = makeItem('iron_ingot', 1, 12);
  h.blocks(['air', 'campfire']);
  const calls: any[] = [];
  const query = h.actions.query.bind(h.actions);
  h.actions.query = input => { calls.push(input); return query(input); };
  const block: GoalCheck = { kind: 'block_is', name: heat, dimension: 'minecraft:overworld',
    position: { x: 1, y: 0, z: 0 }, properties: { lit: true } };
  h.script.push(goal(inventory('#minecraft:logs', 3), inventory('#minecraft:coals'), inventory('#c:ingots/iron'),
    { kind: 'block_nearby', name: heat, radius: 8 }, block), (p: any) => finish(p.freshEvidenceId));
  await h.send();
  assert.equal(h.loop.snapshot.goal?.status, 'completed');
  assert(calls.some(q => q.type === 'find_blocks' && q.names.includes('campfire') && q.names.includes('magma_block')));
  const assessment = h.loop.snapshot.events.find(e => e.kind === 'assessment')?.data as any;
  assert.deepEqual(assessment.verification[0].checks.map((c: any) => c.value), [true, true, true, true, true]);
  assert.equal(verifyGoalCheck({ ...block, name: 'minecraft:campfire', properties: { lit: false } }, h.actions).value, false);
});

test('V4 实际 find_blocks、observe_targets、verify 区分物品、实体和方块标签，空标签不放宽过滤', async t => {
  const { tagRegistry } = await farm();
  tagRegistry.hydrateFromSnapshot({ tags: { entity: { '#demo:monsters': ['demo:lich'] } },
    items: {}, blocks: {}, entities: { 'demo:lich': { hostile: true, boss: true, ranged: true } } });
  const h = setup(t, { tagRegistry });
  h.blocks(['air', 'campfire', 'oak_log']);
  h.slots[9] = makeItem('charcoal');
  h.bot.entities = {
    1: { id: 1, name: 'demo:lich', type: 'mob', position: new Vec3(4, 0, 0) },
    2: { id: 2, name: 'item', type: 'object', position: new Vec3(2, 0, 1), getDroppedItem: () => ({ name: tomato, count: 1 }) },
  };
  assert.deepEqual(h.data({ type: 'find_blocks', names: [heat, 'minecraft:oak_log'] }).blocks.map((b: any) => b.name),
    ['campfire', 'oak_log']);
  const targets = (args: object) => h.data({ type: 'observe_targets', ...args }).targets;
  assert.equal(targets({ blockNames: ['#minecraft:logs'] })[0].name, 'oak_log');
  assert.equal(targets({ entityNames: ['#demo:monsters'] })[0].name, 'demo:lich');
  assert.equal(targets({ itemNames: ['#c:crops/tomato'] })[0].droppedItem.name, tomato);
  assert.equal(targets({ entities: true, itemNames: ['#demo:missing'] }).length, 0);
  for (const item of ['#coals', 'minecraft:charcoal']) assert(h.data({ type: 'verify', condition: inventory(item) }).value);
  assert(h.data({ type: 'verify', condition: { kind: 'block_is', name: heat, position: { x: 1, y: 0, z: 0 } } }).value);
  const threat = h.data({ type: 'snapshot' }).combatThreat;
  assert(threat.hasExplosiveOrBoss && threat.bossClose && threat.nearbyHostileCount === 1);
  assert.equal(threat.rangedThreat.name, 'demo:lich');
});

test('V4 标签验收覆盖收集、制作、冶炼、交付、存箱、装备和库存上限', t => {
  const h = setup(t);
  h.slots[9] = makeItem('iron_ingot', 2);
  h.bot.heldItem = h.slots[9];
  const item = '#c:ingots/iron', count = 2, position = { x: 1, y: 2, z: 3 };
  const stack = { item: 'minecraft:iron_ingot', count };
  const checks: GoalCheck[] = [
    { kind: 'inventory_at_most', item, count }, { kind: 'equipment_is', item, destination: 'hand' },
    { kind: 'crafted_at_least', item, count }, { kind: 'smelted_at_least', item, count },
    { kind: 'collected_at_least', item, count }, { kind: 'delivered_to_player', player: 'Alice', item, count },
    { kind: 'container_deposited_at_least', item, count, position, dimension: 'minecraft:overworld' },
  ];
  for (const check of checks) assert.equal(verifyGoalCheck(check, h.actions, { iron_ingot: count }, {
    follows: [], crafts: [stack], smelts: [stack], deliveries: [{ ...stack, player: 'alice', recipientConfirmed: false }],
    deposits: [{ ...stack, dimension: 'overworld', position }],
  }).value, true, check.kind);
  assert.equal(verifyGoalCheck(inventory('demo:iron_ingot'), h.actions).value, false);
});

test('V4 AgentLoop 查询预览、compileFor、取箱失败切至烧炼并由实时背包完成', async t => {
  const h = setup(t);
  h.blocks(['air', 'furnace', 'chest']);
  h.slots[9] = makeItem('raw_iron');
  h.slots[10] = makeItem('coal', 1, 10);
  h.actions.observations.containers.restore({ containers: [{
    id: 'chest', scope: 'local', dimension: 'overworld', block: 'chest', positions: [{ x: 2, y: 0, z: 0 }],
    observedAt: Date.now(), status: 'historical', slots: [{ slot: 0, name: 'iron_ingot', count: 1, special: false }],
  }] });
  const query = { type: 'compile_task_dag', target: 'iron_ingot' };
  const preview = h.data(query);
  assert.equal(preview.frontier.active.kind, 'acquire');
  const chest = preview.dag.nodes.find((n: any) => n.container);
  assert.equal(chest.id, preview.frontier.active.id);
  assert.equal(h.actions.busy, false);
  h.script.push(goal(inventory('#c:ingots/iron')), { kind: 'query', query }, progress('iron_ingot'),
    { kind: 'plan_progress', taskDag: { patch: { markStatus: { id: chest.id, status: 'blocked', failureReason: '箱子已空' } } } },
    () => {
      // A simulated external inventory update between observations, not a fabricated smelting receipt.
      h.slots[9] = makeItem('iron_ingot');
      return { kind: 'query', query: { type: 'snapshot' } };
    }, (p: any) => finish(p.freshEvidenceId));
  await h.send();
  assert.equal(h.inputs[2].lastTool.data.result.data.frontier.active.id, chest.id);
  assert.equal(h.inputs[2].lastTool.data.result.data.dag, undefined);
  assert.equal(h.inputs[3].longHorizonStatus.dagFrontier.active.id, chest.id);
  const next = h.inputs[4].longHorizonStatus.dagFrontier;
  assert.equal(next.active.kind, 'process');
  assert.equal(next.recentFallbacks[0].from, chest.id);
  assert(bytes(next) <= 900);
  const state = h.store.load();
  assert.equal(state.goal?.status, 'completed');
  assert.equal(state.goal!.taskDag!.nodes[0].status, 'done');
  assert.equal(state.goal!.taskDag!.nodes.find(n => n.id === chest.id)?.status, 'blocked');
  assert(!state.events.some(e => e.kind === 'submitted'));
  assert(h.inputs.every(p => !('modContext' in p) && !p.goal?.taskDag));
});

test('V4 内存桥接注水，L1 经既有执行器装备和吃番茄，随后模型推进厨锅 DAG', async t => {
  let wake!: () => void;
  const env = await farm();
  const h = setup(t, env, { survival: { pollMs: 0 }, subscribeWorld(fn) { wake = fn; return () => {}; } });
  h.blocks(['air']);
  h.bot.food = 5;
  h.slots[9] = Object.assign(makeItem('apple'), { name: tomato });
  const calls: string[] = [];
  h.bot.equip = async (item: { name: string }) => { calls.push('equip ' + item.name); h.bot.heldItem = item; };
  h.bot.consume = async () => {
    calls.push('consume ' + h.bot.heldItem.name);
    h.slots[9] = null;
    h.bot.heldItem = null;
    h.bot.food = 20;
  };
  const snap = h.data({ type: 'snapshot' });
  assert.equal(snap.inventory[0].foodPoints, 1);
  assert.equal(snap.inventory[0].food, true);
  assert.equal(analyzeSurvivalAffordances({ food: 5, inventory: [{ name: tomato, count: 1 }] }, undefined,
    undefined, env.tagRegistry).immediateOptions[0].item, tomato);
  const plan = new SurvivalReflex({ tagRegistry: env.tagRegistry }).detect({
    food: 5, health: 20, inventory: [{ name: tomato, count: 2 }, { name: stew, count: 1 }],
  });
  assert.deepEqual(plan?.operations[0], { type: 'equip', item: stew, destination: 'hand' });
  h.loop.start();
  wake();
  await h.loop.whenIdle();
  assert.deepEqual(calls, ['equip ' + tomato, 'consume ' + tomato]);
  assert.equal(h.inputs.length, 0);
  assert.equal(h.actions.busy, false);
  h.script.push(goal(inventory(stew)), progress(stew), pause);
  await h.send('请帮我炖牛肉');
  const state = h.store.load(), dag = state.goal!.taskDag!;
  assert(dag.nodes.some(n => n.stationSpec === heat && n.combinator === 'or'));
  assert(dag.nodes.some(n => n.kind === 'craft' && n.resourceSpec === fd + ':cooking_pot'));
  assert(dag.nodes.some(n => n.resourceSpec === '#c:ingots/iron'));
  assert(state.goal!.milestones!.length <= 16);
  assert.equal(state.goal!.milestones![0].id, dag.nodes.find(n => n.status === 'active')?.id);
  assert(agentStateSchema.safeParse(state).success);
  for (const p of h.inputs) {
    assert(bytes(p.modContext) < 500 && p.modContext.promptHints.includes(heat));
    assert(!p.goal?.taskDag && !p.goal?.milestones);
  }
  const frontier = h.inputs.at(-1).longHorizonStatus.dagFrontier;
  assert(bytes(frontier) <= 900);
  assert.equal(frontier.summary.total, dag.nodes.length);
  const packed = packCognitiveContext({ longHorizonStatus: { dagFrontier: frontier, extra: '大'.repeat(5000) },
    modContext: h.inputs[0].modContext, goal: { objective: '炖牛肉' }, factLedger: { food: 20 } }, 1700);
  assert.deepEqual(packed.longHorizonStatus.dagFrontier, frontier);
  assert.deepEqual(packed.modContext, h.inputs[0].modContext);
});

test('V4 旧 ActionPort 未提供 DAG 查询时仍可沿只读快照编译，拒绝离线凭空规划', async () => {
  const knowledge = runtimeKnowledge(await farm());
  const params = { target: stew, count: 1, maxNodes: 40, maxDepth: 6 };
  const provider = { query(q: any) {
    if (q.type === 'snapshot') return { status: 'succeeded', data: { dimension: 'overworld', inventory: [{ name: 'carrot', count: 1 }] } };
    if (q.type === 'find_blocks') return { status: 'succeeded', data: { blocks: [{ name: 'campfire' }] } };
    return { status: 'unimplemented' };
  } };
  const { dag } = queryTaskDag(provider, params, knowledge);
  assert(dag.nodes.some(n => n.resourceSpec === heat && n.status === 'done'));
  assert(dag.nodes.some(n => n.resourceSpec === '#c:crops/carrot' && n.status === 'done'));
  assert.throws(() => queryTaskDag({ query: () => ({ status: 'not_ready' }) }, params, knowledge));
});

test('V4 旧存档无 taskDag，从持久目标恢复后仍以原有 checks 结算', async t => {
  const store = new MemoryAgentStore();
  const now = Date.now(), state = emptyAgentState();
  state.goal = {
    owner: 'alice', id: 'legacy', revision: 1, createdAt: now, deadline: now + 60_000, status: 'active',
    originalRequest: '检查背包原木', objective: '检查背包原木', messages: [], assumptions: [], remaining: ['原木'],
    criteria: [{ id: 'c1', text: '原木', checks: [inventory('#logs')] }],
    budget: { calls: 8, operations: 10, activeMs: 60_000 }, noProgress: 0, lastState: '',
    milestones: [{ id: 'm1', title: '查看背包', status: 'active', dependsOn: [], attempts: 0, checks: [inventory('#logs')] }],
  };
  store.save(state);
  const h = setup(t, { loadedMods: [] }, { store });
  h.slots[9] = makeItem('oak_log');
  h.script.push((p: any) => finish(p.freshEvidenceId));
  h.loop.start();
  await h.loop.whenIdle();
  assert.equal(h.inputs.length, 1);
  assert.equal(h.inputs[0].promptVersion, 'sim-v4-0');
  assert(!('modContext' in h.inputs[0]));
  assert.equal(store.load().goal?.status, 'completed');
  assert.equal(store.load().goal?.milestones?.[0].status, 'done');
  assert.equal(store.load().goal?.taskDag, undefined);
});

test('V4 计划契约严格、原子拒绝环补丁，计划状态无法代替最终验收', async t => {
  const query = { type: 'compile_task_dag', target: '#c:ingots/iron' };
  assert.deepEqual(querySchema.parse(query), { ...query, count: 1, maxDepth: 6, maxNodes: 40 });
  for (const invalid of [{ count: 0 }, { count: 2305 }, { maxDepth: 11 }, { maxNodes: 3 }, { maxNodes: 81 }, { target: '##logs' }]) {
    assert(!querySchema.safeParse({ ...query, ...invalid }).success);
  }
  const self = { id: 'a', kind: 'acquire', title: '取得铁锭', dependsOn: ['a'] };
  assert(!agentDecisionSchema.safeParse({ kind: 'plan_progress', taskDag: { rootId: 'a', nodes: [self] } }).success);
  assert(!agentDecisionSchema.safeParse({ kind: 'plan_progress', taskDag: { patch: { upsertNodes: [self] } } }).success);
  const full = { rootId: 'a', nodes: [
    { ...self, status: 'done', dependsOn: ['b'] }, { ...self, id: 'b', dependsOn: [] },
  ] };
  const h = setup(t);
  h.script.push(goal(inventory('#c:ingots/iron')), { kind: 'plan_progress', taskDag: full },
    (p: any) => finish(p.freshEvidenceId), pause);
  await h.send();
  const saved = h.store.load().goal!;
  assert.equal(saved.taskDag?.nodes[0].status, 'done');
  assert.notEqual(saved.status, 'completed');
  const before = structuredClone(saved);
  const cyclic = planProgressDecisionSchema.parse({ kind: 'plan_progress', notebook: { a: '不得写入' },
    taskDag: { patch: { upsertNodes: [{ ...self, id: 'b' }] } } });
  assert.throws(() => applyPlanProgress(saved, cyclic), /cycle/);
  assert.deepEqual(saved, before);
});

test('V4 记忆按加载的模组优先召回，空列表保持原排序', () => {
  const entries = [{ id: 'old', tags: [fd], owner: 'alice' }, { id: 'new', tags: [], owner: 'alice' }];
  const memory = companionMemorySchema.parse({ landmarks: [], preferences: [],
    lessons: entries.map((e, i) => ({ ...e, situation: '做饭', lesson: '检查厨锅', updatedAt: 100 + i })),
    episodes: entries.map((e, i) => ({ ...e, summary: '做饭', outcome: 'completed', at: 100 + i })),
  });
  const plain = retrieveCompanionMemory(memory);
  assert.deepEqual(retrieveCompanionMemory(memory, { loadedMods: [] }), plain);
  const mod = retrieveCompanionMemory(memory, { loadedMods: [fd] });
  for (const key of ['lessons', 'episodes'] as const) {
    assert.equal(plain![key][0].id, 'new');
    assert.equal(mod![key][0].id, 'old');
  }
});

test('V4 实际决策提示词体积与契约版本', () => {
  const manifest = brainPromptManifest();
  assert.equal(manifest.version, 'sim-v4-0');
  for (const p of manifest.prompts) {
    assert(Buffer.byteLength(p.system) <= (p.trigger === 'goal_step' ? 13500 : 11500));
    for (const key of ['#minecraft:logs', '#minecraft:coals', '#c:ingots/iron', 'compile_task_dag', 'dagFrontier']) {
      assert(p.system.includes(key));
    }
  }
});

test('V4 直连 AgentLoop 注入同时保留服务端覆盖、原版 BotRecipeProvider 和熔炉', async t => {
  const env = await farm();
  env.tagRegistry.hydrateFromSnapshot({ tags: {}, blocks: {}, entities: {},
    items: { [tomato]: { food: { nutrition: 7, saturation: 3 } } } });
  const h = setup(t, {}, env);
  const id = (name: string) => h.bot.registry.itemsByName[name].id;
  h.bot.recipesAll = (target: number) => target === id('iron_pickaxe') ? [{
    requiresTable: true, result: { id: target, count: 1 },
    ingredients: [{ id: id('iron_ingot'), count: 3 }, { id: id('stick'), count: 2 }],
  }] : [];
  const { dag } = h.data({ type: 'compile_task_dag', target: 'minecraft:iron_pickaxe' });
  assert(dag.nodes.some((n: any) => n.kind === 'craft' && n.stationSpec === 'crafting_table'));
  assert(dag.nodes.some((n: any) => n.kind === 'process' && n.stationSpec === 'furnace'));
  assert.equal(h.actions.observations.knowledge.tagRegistry.getFoodProperty(tomato)?.nutrition, 7);
  h.script.push(goal(inventory(stew)), progress(stew), pause);
  await h.send();
  assert(h.loop.snapshot.goal?.taskDag?.nodes.some(n => n.resourceSpec === heat));
  assert(h.inputs.at(-1).modContext.promptHints.includes(heat));
});

test('V4 已持久化 DAG 从批次回执对账，忽略错误、其他目标和重复的烧炼回执', async t => {
  const h = setup(t);
  h.script.push(goal(inventory('iron_ingot')), { kind: 'plan_progress', taskDag: {
    rootId: 'smelt', nodes: [{ id: 'smelt', kind: 'process', title: '烧两块铁锭',
      checks: [{ kind: 'smelted_at_least', item: '#c:ingots/iron', count: 2 }] }],
  } }, pause);
  await h.send();
  const saved = h.store.load().goal!;
  const batch = (id: string, status = 'succeeded', goalId = saved.id) => ({
    id, revision: 1, at: 1, kind: 'batch' as const, goalId, data: { id, stepResults: [{ partialEffects: [{
      type: 'furnace_take', status, data: { item: 'minecraft:iron_ingot', evidence: 'inventory_delta', gained: 1 },
    }] }] },
  });
  const events = [batch('a'), batch('a'), batch('other', 'succeeded', 'other'), batch('failed', 'failed')];
  reconcileGoalMilestones(saved, events, h.actions);
  assert.equal(saved.taskDag!.nodes[0].status, 'active');
  reconcileGoalMilestones(saved, [...events, batch('b')], h.actions);
  assert.equal(saved.taskDag!.nodes[0].status, 'done');
  assert.equal(saved.milestones?.[0].status, 'done');
});

test('V4 FactLedger 识别工作台前置合成句中的真实产物，不误杀已做好的铁镐并仍拦虚假产物', () => {
  const ledger = buildFactLedger({
    snapshot: { inventory: [{ name: 'iron_pickaxe', count: 1 }] },
    receipts: { crafts: [{ item: 'iron_pickaxe', count: 1 }] },
  });
  const ok = verifySpeechAgainstFacts('已用箱中三枚铁锭和附近工作台制作出一把铁镐，背包中已确认持有。', ledger);
  assert.equal(ok.ok, true);
  const bad = verifySpeechAgainstFacts('已用箱中三枚铁锭和附近工作台制作出一把钻石镐。', ledger);
  assert.equal(bad.ok, false);
  const badStation = verifySpeechAgainstFacts('我已经把工作台做好了。', ledger);
  assert.equal(badStation.ok, false);
});
