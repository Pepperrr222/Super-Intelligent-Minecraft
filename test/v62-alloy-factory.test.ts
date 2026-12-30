import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentBrain, brainPromptManifest } from '../src/agent-brain.js';
import { goalReceiptsFromEvents } from '../src/goal-receipts.js';
import { verifyGoalCheck } from '../src/goal-verification.js';
import { SkillRegistry, SkillRunner, type SkillContext } from '../src/skill-runtime.js';
import {
  bridgeRequestSchema,
  isBridgeWrite,
  machineStateSchema,
  type MachineConfigureParams,
  type MachineState,
} from '../src/modding/bridge-protocol.js';
import { registerPowerSkills } from '../src/modding/skills/mekanism-power.js';
import {
  planAlloyFactory,
  ALLOY_INFUSED,
  CABLE,
  FACTORY_BLUEPRINT,
  INFUSER,
  PIPE,
  WIND,
} from '../src/planning/power-line.js';
import type { LocalSceneSnapshot } from '../src/local-scene.js';

const pt = (x: number, z: number, y = 64) => ({ x, y, z });
const player = pt(0.5, 0.5);

function site(obstacles: Record<string, string | undefined> = {}): LocalSceneSnapshot {
  const layers = [];
  for (let y = 63; y <= 68; y++) {
    const rows = [];
    for (let z = -4; z <= 4; z++) {
      let row = '';
      for (let x = -4; x <= 4; x++) {
        row += obstacles[[x, y, z].join(',')] ?? (y === 63 ? '#' : y === 64 && x === 0 && z === 0 ? '@' : '.');
      }
      rows.push(row);
    }
    layers.push({ y, dy: y - 64, rows });
  }
  return {
    layers, botFeet: pt(0, 0), botFeetBlock: 'air', center: pt(0, 0), radius: 4,
    botHeadBlock: 'air', yRange: { min: 63, max: 68 }, axes: '', blockSummary: [],
    legend: { '#': 'stone', '.': 'air', '?': 'unloaded', c: CABLE },
  };
}

test('V6.2 machine.configure 协议归类为写操作并严格校验参数，sideConfig 解析正常', () => {
  assert.equal(isBridgeWrite('machine.configure'), true);
  assert.equal(isBridgeWrite('machine.inspect'), false);
  assert(bridgeRequestSchema.safeParse({
    jsonrpc: '2.0', id: 1, method: 'machine.configure',
    params: { position: pt(1, 0), transmission: 'item', sides: { up: 'input', east: 'output' }, ejecting: true },
  }).success);
  assert(!bridgeRequestSchema.safeParse({
    jsonrpc: '2.0', id: 2, method: 'machine.configure',
    params: { position: pt(1, 0), transmission: 'item' },
  }).success);
  assert(machineStateSchema.safeParse({
    position: pt(0, -1), dimension: 'minecraft:overworld', block: INFUSER, gameTime: 10,
    energy: { stored: 120, capacity: 20000, unit: 'J' },
    sideConfig: {
      item: {
        canEject: true, ejecting: true,
        sides: { north: 'extra', south: 'none', east: 'output', west: 'none', up: 'input', down: 'none' },
      },
    },
  }).success);
});

test('V6.2 planAlloyFactory 规划 6 格基底全自动灌注合金产线，校验净空、材料清单与隔离性', () => {
  const plan = planAlloyFactory(site(), player, 3)!;
  assert(plan);
  assert.equal(plan.count, 3);
  assert.equal(plan.faces.copper, 'up');
  assert.notEqual(plan.faces.redstone, plan.faces.output);
  assert.notEqual(plan.faces.redstone, plan.faces.power);
  assert.deepEqual(plan.materials, {
    [WIND]: 1, [INFUSER]: 1, [CABLE]: 1, [PIPE]: 2,
    barrel: 3, hopper: 2, copper_ingot: 3, redstone: 3,
  });
  // Flooding the whole grid with obstacles leaves no valid 6-cell factory site
  const blocked: Record<string, string> = {};
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) if (x !== 0 || z !== 0) blocked[`${x},64,${z}`] = '#';
  assert.equal(planAlloyFactory(site(blocked), player, 3), undefined);
});

test('V6.2 mek_configure_machine 与 mek_alloy_factory 仅在支持配置时挂载，预览零写，取消守卫租约', async () => {
  const registryOff = new SkillRegistry();
  registerPowerSkills(registryOff, {
    inspectMachine: async () => ({ position: pt(0, 0), dimension: 'minecraft:overworld', block: INFUSER, gameTime: 1 }),
  }, ['mekanism', 'mekanismgenerators'], false);
  assert.equal(registryOff.get('mek_configure_machine'), undefined);
  assert.equal(registryOff.get('mek_alloy_factory'), undefined);

  const registryOn = new SkillRegistry();
  let configuredCalls = 0;
  let settled = 0;
  registerPowerSkills(registryOn, {
    inspectMachine: async ({ position }) => ({
      position, dimension: 'minecraft:overworld', block: INFUSER, gameTime: 1,
    }),
    configureMachine: async (params: MachineConfigureParams) => {
      configuredCalls++;
      return {
        position: params.position, dimension: 'minecraft:overworld', block: INFUSER, gameTime: 2,
        sideConfig: {
          item: {
            canEject: true, ejecting: Boolean(params.ejecting),
            sides: { north: 'none', south: 'none', east: 'output', west: 'none', up: 'input', down: 'none', ...params.sides },
          },
        },
      };
    },
    settleWrites: async () => { settled++; },
  }, ['mekanism', 'mekanismgenerators'], true);

  assert(registryOn.get('mek_configure_machine'));
  assert(registryOn.get('mek_alloy_factory'));

  const brain = new AgentBrain({
    skills: registryOn,
    model: {
      complete: async () => JSON.stringify({
        kind: 'skill', purpose: '建造全自动灌注合金产线',
        invocation: { id: FACTORY_BLUEPRINT, params: { mode: 'plan', count: 3 } },
      }),
    },
  });
  assert.equal((await brain.infer('decision', {}, new AbortController().signal)).result.ok, true);

  const writes: string[] = [];
  const cancel = new AbortController();
  const ctx = {
    signal: cancel.signal, progress: [], evidence: [],
    check() { cancel.signal.throwIfAborted(); },
    query(q: { type: string }) {
      if (q.type === 'inspect_local_grid') return site();
      if (q.type === 'snapshot') return { dimension: 'overworld', position: player, inventory: [] };
      return { known: true, name: 'air' };
    },
    async execute() { writes.push('op'); },
    async executeBridge(_id: string, fn: (lease: { signal: AbortSignal; check(): void }) => Promise<unknown>) {
      const data = await fn({ signal: cancel.signal, check: () => cancel.signal.throwIfAborted() });
      return { id: 'b1', type: 'bridge', status: 'succeeded', data };
    },
    report() {},
  } as unknown as SkillContext;

  const runner = new SkillRunner(registryOn);
  const preview = await runner.run(FACTORY_BLUEPRINT, { mode: 'plan', count: 3 }, ctx);
  assert.equal(preview.status, 'succeeded');
  assert.equal(writes.length, 0);
  const missing = await runner.run(FACTORY_BLUEPRINT, { mode: 'build', count: 3 }, ctx);
  assert.equal(missing.status, 'blocked');
  assert.equal(missing.error?.code, 'MISSING_INPUT');
  assert.equal(writes.length, 0);

  const cfg = await runner.run('mek_configure_machine', {
    position: pt(0, -1), transmission: 'item', sides: { up: 'input', east: 'output' }, ejecting: true,
  }, ctx);
  assert.equal(cfg.status, 'succeeded');
  assert.equal(configuredCalls, 1);
  assert.equal(settled, 1);
});

test('V6.2 全自动产线蓝图验收须含 10 格放置、风电增量、侧面自动输出配置与成品桶到货，且提示词哈希不变', () => {
  assert.equal(
    brainPromptManifest().hash,
    'b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505',
  );
  const plan = planAlloyFactory(site(), player, 3)!;
  const placements: Array<[typeof player, string]> = [
    [plan.generator, WIND], [plan.cable, CABLE], [plan.infuser, INFUSER],
    [plan.outputPipe, PIPE], [plan.outputBarrel, 'barrel'],
    [plan.redstonePipe, PIPE], [plan.redstoneHopper, 'hopper'], [plan.redstoneBarrel, 'barrel'],
    [plan.copperHopper, 'hopper'], [plan.copperBarrel, 'barrel'],
  ];
  const placeEffects = placements.map(([position, block]) => ({
    type: 'operate', status: 'succeeded',
    data: { operation: 'place', item: block, block, position, evidence: 'client_block_changed' },
  }));
  const inspectEffect = (position: typeof player, itemName: string, count: number) => ({
    type: 'operate', status: 'succeeded',
    data: {
      operation: 'container_inspect', evidence: 'client_window', position,
      items: Array.from({ length: 27 }, (_, slot) => ({
        slot, item: slot === 0 && count ? { name: itemName, count } : null,
      })),
    },
  });
  const depositEffect = (position: typeof player, item: string, count: number) => ({
    type: 'operate', status: 'succeeded',
    data: {
      operation: 'container_transfer',
      transfer: {
        direction: 'deposit', item, count, position,
        containerBefore: 0, containerAfter: count,
        containerDelta: count, inventoryDelta: -count,
        dimension: 'minecraft:overworld',
      },
    },
  });
  const fullEffects = [
    ...placeEffects,
    inspectEffect(plan.outputBarrel, ALLOY_INFUSED, 0),
    inspectEffect(plan.copperBarrel, 'copper_ingot', 0),
    inspectEffect(plan.redstoneBarrel, 'redstone', 0),
    depositEffect(plan.redstoneBarrel, 'redstone', 3),
    depositEffect(plan.copperBarrel, 'copper_ingot', 3),
    inspectEffect(plan.copperBarrel, 'copper_ingot', 0),
    inspectEffect(plan.redstoneBarrel, 'redstone', 0),
    inspectEffect(plan.outputBarrel, ALLOY_INFUSED, 3),
  ];
  const baseInfuser: MachineState = {
    block: INFUSER, dimension: 'minecraft:overworld', position: plan.infuser,
    gameTime: 10, energy: { stored: 0, capacity: 20000, unit: 'J' },
  };
  const output = {
    plan, built: true, evidence: 'factory_auto_production',
    outputItem: ALLOY_INFUSED, produced: 3, remainingCopper: 0, remainingRedstone: 0,
    source: { block: WIND, dimension: 'minecraft:overworld', position: plan.generator, gameTime: 40, facing: plan.facing },
    isolated: baseInfuser,
    before: { ...baseInfuser, gameTime: 20 },
    after: { ...baseInfuser, gameTime: 30, energy: { stored: 3840, capacity: 20000, unit: 'J' } },
    energyGained: 3840, unit: 'J',
    sideConfig: {
      item: {
        canEject: true, ejecting: true,
        sides: Object.assign(
          { north: 'none', south: 'none', east: 'none', west: 'none', up: 'none', down: 'none' },
          { [plan.faces.copper]: 'input', [plan.faces.redstone]: 'extra', [plan.faces.output]: 'output' },
        ),
      },
    },
  };
  const actions = { query: () => { throw Error('no query'); } };
  const check = { kind: 'blueprint_completed' as const, blueprintId: FACTORY_BLUEPRINT };
  const verify = (changes = {}, partialEffects = fullEffects, goalId = 'g1') => {
    const step = { status: 'ok', data: { skillId: FACTORY_BLUEPRINT, output: { ...output, ...changes } }, partialEffects };
    const receipts = goalReceiptsFromEvents([{ kind: 'batch', goalId, data: { lastResult: step } }], 'g1');
    return verifyGoalCheck(check, actions, {}, receipts).value;
  };
  assert.equal(verify(), true);
  assert.equal(verify({ built: false }), false);
  assert.equal(verify({ produced: 2 }), false);
  assert.equal(verify({ energyGained: 0 }), false);
  assert.equal(verify({ sideConfig: { item: { canEject: true, ejecting: false, sides: output.sideConfig.item.sides } } }), false);
  assert.equal(verify({}, fullEffects.slice(1)), false);
  assert.equal(verify({}, fullEffects, 'other-goal'), false);
  assert.equal(verifyGoalCheck(check, actions, {}, {
    follows: [], deposits: [], builds: [{
      blueprintId: FACTORY_BLUEPRINT, origin: plan.infuser, rotation: 0, totalBlocks: 10, doneBlocks: 10, completed: true,
    }],
  }).value, false);
});
