import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentBrain } from '../src/agent-brain.js';
import { goalReceiptsFromEvents } from '../src/goal-receipts.js';
import { verifyGoalCheck } from '../src/goal-verification.js';
import { SkillRegistry, SkillRunner, type SkillContext } from '../src/skill-runtime.js';
import { bridgeRequestSchema, machineStateSchema, type MachineState } from '../src/modding/bridge-protocol.js';
import { observedCharge, registerPowerSkills } from '../src/modding/skills/mekanism-power.js';
import { planPowerLine, planLogisticsLine, CABLE, INFUSER, WIND, PIPE, LOGISTICS_BLUEPRINT } from '../src/planning/power-line.js';
import type { LocalSceneSnapshot } from '../src/local-scene.js';

const pt = (x: number, z: number, y = 64) => ({ x, y, z });
const player = pt(0.5, 0.5);
const ends = { generator: pt(-2, -1), infuser: pt(2, -1) };
function site(obstacles: Record<string, string | undefined> = {}): LocalSceneSnapshot {
  const layers = [];
  for (let y = 63; y <= 68; y++) {
    const rows = [];
    for (let z = -4; z <= 4; z++) {
      let row = '';
      for (let x = -4; x <= 4; x++) {
        row += obstacles[[x,y,z].join(',')] ?? (y === 63 ? '#' : y === 64 && x === 0 && z === 0 ? '@' : '.');
      }
      rows.push(row);
    }
    layers.push({ y, dy: y - 64, rows });
  }
  return { layers, botFeet: pt(0,0), botFeetBlock: 'air', center: pt(0,0), radius: 4,
    botHeadBlock: 'air', yRange: { min: 63, max: 68 }, axes: '', blockSummary: [],
    legend: { '#': 'stone', '.': 'air', '?': 'unloaded', c: CABLE } };
}

test('V6.0 单层路径避开障碍和自身，按实际电缆长度算料', () => {
  const straight = planPowerLine(site(), player, ends)!;
  assert.equal(straight.facing, 'east');
  assert.equal(straight.materials[CABLE], 3);
  assert.equal(straight.turns, 0);
  const detour = planPowerLine(site({ '0,64,-1': '#' }), player, ends)!;
  assert.equal(detour.cables.length, 5);
  assert.equal(detour.turns, 2);
  assert(detour.cables.every(p => p.z === -2));
  assert.equal(planPowerLine(site(), player)!.cables.length, 1);
});

test('V6.0 不改指定地址，拒绝净空不足、未知支撑、旁路电网或超出可达范围', () => {
  for (const obstacles of [{ '-2,68,-1': '#' }, { '-2,63,-1': '?' }, { '3,64,-1': 'c' }]) {
    assert.equal(planPowerLine(site(obstacles), player, ends), undefined);
  }
  assert.equal(planPowerLine(site(), player, { generator: pt(4, 0) }), undefined);
  assert.equal(planPowerLine(site(), player, { ...ends, infuser: pt(1, 0, 65) }), undefined);
});

const state: MachineState = { block: INFUSER, dimension: 'minecraft:overworld', position: ends.infuser,
  gameTime: 1, energy: { stored: 0, capacity: 2000, unit: 'J' } };
test('V6.0 储能验证拒绝缺值、跨维度、时间倒退、换机、换单位、同刻和非法容量', () => {
  const after = { ...state, gameTime: 2, energy: { ...state.energy!, stored: 60 } };
  assert.equal(observedCharge(state, after), 60);
  for (const changed of [{ gameTime: 0 }, { gameTime: 1 }, { energy: undefined }, { dimension: 'nether' },
    { position: pt(0,0) }, { block: WIND }, { energy: { ...after.energy, unit: 'FE' as const } },
    { energy: { ...after.energy, capacity: 3000 } }]) assert.equal(observedCharge(state, { ...after, ...changed }), 0);
  assert(!machineStateSchema.safeParse({ ...after, energy: { ...after.energy, stored: 2001 } }).success);
  const rpc = { jsonrpc: '2.0', id: 1, method: 'machine.inspect', params: { position: pt(1,0) } };
  assert(bridgeRequestSchema.safeParse(rpc).success);
  assert(!bridgeRequestSchema.safeParse({ ...rpc, params: { ...rpc.params, update: true } }).success);
});

function harness(stock = true, cancelAt?: string) {
  const registry = new SkillRegistry();
  const cancel = new AbortController();
  const writes: string[] = [];
  const blocks = new Map<string, string>();
  const id = (p: typeof player) => [p.x,p.y,p.z].join(',');
  const plan = planPowerLine(site(), player)!;
  const ctx = {
    signal: cancel.signal, progress: [], evidence: [],
    check() { cancel.signal.throwIfAborted(); },
    query(q: { type: string; position: typeof player }) {
      if (q.type === 'inspect_local_grid') return site();
      if (q.type === 'snapshot') return { dimension: 'overworld', position: player,
        inventory: stock ? [WIND, INFUSER, CABLE].map(name => ({ name, count: 1 })) : [] };
      return { known: true, name: q.position.y === 63 ? 'stone' : blocks.get(id(q.position)) ?? 'air', ref: id(q.position) };
    },
    async execute({ operation: op }: { operation: { type: string; item: string; targetRef: string } }) {
      writes.push(op.type);
      if (op.type === 'place') blocks.set(op.targetRef.replace(',63,', ',64,'), op.item);
      if (op.type === cancelAt) cancel.abort();
    },
    report() {},
  } as unknown as SkillContext;
  let tick = 0;
  const reader = { async inspectMachine({ position }: { position: typeof player }) {
    const block = blocks.get(id(position)) ?? 'minecraft:air';
    const charged = blocks.size === 3;
    return { ...state, block, position, facing: plan.facing, gameTime: ++tick,
      energy: { ...state.energy!, stored: charged ? 60 : 0 } };
  } };
  registerPowerSkills(registry, reader, ['mekanism', 'mekanismgenerators']);
  const run = (mode: string) => new SkillRunner(registry).run('mek_power_line', { mode }, ctx);
  return { run, writes, registry };
}

test('V6.0 仅已挂载的模型会话接受规划技能，施工模式必须明确', async () => {
  const { registry } = harness();
  for (const [skills, mode, ok] of [[registry, 'plan', true], [registry, undefined, false],
    [new SkillRegistry(), 'build', false]] as const) {
    const brain = new AgentBrain({ skills, model: { complete: async () => JSON.stringify({
      kind: 'skill', purpose: '规划供电', invocation: { id: 'mek_power_line', params: { mode } },
    }) } });
    assert.equal((await brain.infer('decision', {}, new AbortController().signal)).result.ok, ok);
  }
});

test('V6.0 预览和缺料均零写，取消后不再放置', async () => {
  const h = harness(false);
  assert.equal((await h.run('plan')).status, 'succeeded');
  assert.equal((await h.run('build')).error?.code, 'MISSING_INPUT');
  assert.deepEqual(h.writes, []);
  const c = harness(true, 'equip');
  assert.equal((await c.run('build')).status, 'cancelled');
  assert.deepEqual(c.writes, ['equip']);
});

test('V6.0 有界施工仅装备、放置，并等待收端能量增加', async () => {
  const h = harness();
  const result = await h.run('build');
  assert.equal(result.status, 'succeeded', JSON.stringify(result.error));
  assert.equal((result.output as { gained: number }).gained, 60);
  assert.deepEqual(h.writes, Array(3).fill(['equip', 'place']).flat());
});

test('V6.0 供电蓝图验收须有同目标逐格放置与充电证据，普通同名图纸不能代替', async () => {
  const result = await harness().run('build');
  const plan = planPowerLine(site(), player)!;
  const effects = [plan.generator, ...plan.cables, plan.infuser].map((position, i) => {
    const block = [WIND, CABLE, INFUSER][i];
    return { type: 'operate', status: 'succeeded', data: { operation: 'place', item: block, block,
      position, evidence: 'client_block_changed' } };
  });
  const actions = { query: () => { throw Error('no query'); } };
  const check = { kind: 'blueprint_completed' as const, blueprintId: 'mek_power_line' };
  function verify(changes = {}, partialEffects = effects, goalId = 'goal', blueprintId = check.blueprintId) {
    const output = { ...result.output as object, ...changes };
    const step = { status: 'ok', data: { skillId: check.blueprintId, output }, partialEffects };
    const receipts = goalReceiptsFromEvents([{ kind: 'batch', goalId, data: { lastResult: step } }], 'goal');
    return verifyGoalCheck({ ...check, blueprintId }, actions, {}, receipts).value;
  }
  assert.equal(verify(), true);
  assert.equal(verify({ built: false }), false);
  assert.equal(verify({ gained: 10 }), false);
  assert.equal(verify({ before: state }), false);
  assert.equal(verify({}, effects.slice(1)), false);
  assert.equal(verify({}, effects, 'other'), false);
  assert.equal(verify({}, effects, 'goal', 'power'), false);
  assert.equal(verifyGoalCheck(check, actions, {}, { follows: [], deposits: [], builds: [{
    blueprintId: check.blueprintId, origin: plan.generator, rotation: 0, totalBlocks: 3, doneBlocks: 3, completed: true,
  }] }).value, false);
});

test('V6.0 物流线规划避障、校验进料塔净空，并仅接受同目标完整试运回执', async () => {
  const straight = planLogisticsLine(site(), player, { source: pt(-2, -1, 66), destination: pt(2, -1) })!;
  assert.equal(straight.pipes.length, 4);
  assert.equal(straight.turns, 0);
  assert.equal(straight.materials[PIPE], 4);
  const detour = planLogisticsLine(site({ '0,64,-1': '#' }), player, { source: pt(-2, -1, 66), destination: pt(2, -1) })!;
  assert.equal(detour.pipes.length, 6);
  assert.equal(detour.turns, 2);
  // Source tower clearance blocked at y+3 (67) -> rejected
  assert.equal(planLogisticsLine(site({ '-2,67,-1': '#' }), player, { source: pt(-2, -1, 66), destination: pt(2, -1) }), undefined);

  const { registry } = harness();
  const mountedBrain = new AgentBrain({ skills: registry, model: { complete: async () => JSON.stringify({
    kind: 'skill', purpose: '规划物流线', invocation: { id: LOGISTICS_BLUEPRINT, params: { mode: 'plan' } },
  }) } });
  assert.equal((await mountedBrain.infer('decision', {}, new AbortController().signal)).result.ok, true);
  const vanillaBrain = new AgentBrain({ skills: new SkillRegistry(), model: { complete: async () => JSON.stringify({
    kind: 'skill', purpose: '规划物流线', invocation: { id: LOGISTICS_BLUEPRINT, params: { mode: 'build' } },
  }) } });
  assert.equal((await vanillaBrain.infer('decision', {}, new AbortController().signal)).result.ok, false);

  // Logistics blueprint verification requires exact placements + source deposit + destination arrival receipt
  const plan = planLogisticsLine(site(), player)!;
  const placeEffects = [
    ...plan.pipes.map(position => ({ position, block: PIPE })),
    { position: plan.destination, block: 'barrel' },
    { position: plan.hopper, block: 'hopper' },
    { position: plan.source, block: 'barrel' },
  ].map(({ position, block }) => ({
    type: 'operate', status: 'succeeded',
    data: { operation: 'place', item: block, block, position, evidence: 'client_block_changed' },
  }));
  const depositEffect = {
    type: 'operate', status: 'succeeded',
    data: {
      operation: 'container_transfer',
      transfer: {
        direction: 'deposit', item: 'cobblestone', count: 1,
        position: plan.source, containerBefore: 0, containerAfter: 1,
        containerDelta: 1, inventoryDelta: -1, dimension: 'minecraft:overworld',
      },
    },
  };
  const inspectEffect = (position: typeof player, count: number) => ({
    type: 'operate', status: 'succeeded',
    data: {
      operation: 'container_inspect', evidence: 'client_window', position,
      items: Array.from({ length: 27 }, (_, slot) => ({
        slot, item: slot === 0 && count ? { name: 'cobblestone', count } : null,
      })),
    },
  });
  const fullEffects = [
    ...placeEffects,
    inspectEffect(plan.source, 0),
    inspectEffect(plan.destination, 0),
    depositEffect,
    inspectEffect(plan.source, 0),
    inspectEffect(plan.destination, 1),
  ];
  const output = { plan, built: true, evidence: 'barrel_transfer', item: 'cobblestone', arrived: 1, remaining: 0 };
  const actions = { query: () => { throw Error('no query'); } };
  const check = { kind: 'blueprint_completed' as const, blueprintId: LOGISTICS_BLUEPRINT };
  const verify = (changes = {}, partialEffects = fullEffects, goalId = 'goal') => {
    const step = { status: 'ok', data: { skillId: LOGISTICS_BLUEPRINT, output: { ...output, ...changes } }, partialEffects };
    const receipts = goalReceiptsFromEvents([{ kind: 'batch', goalId, data: { lastResult: step } }], 'goal');
    return verifyGoalCheck(check, actions, {}, receipts).value;
  };
  assert.equal(verify(), true);
  assert.equal(verify({ arrived: 0 }), false);
  assert.equal(verify({ built: false }), false);
  assert.equal(verify({}, fullEffects, 'other-goal'), false);
  assert.equal(verifyGoalCheck(check, actions, {}, { follows: [], deposits: [], builds: [{
    blueprintId: LOGISTICS_BLUEPRINT, origin: plan.source, rotation: 0, totalBlocks: 4, doneBlocks: 4, completed: true,
  }] }).value, false);
});
