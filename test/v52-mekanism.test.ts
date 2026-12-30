import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AgentBrain, brainPromptManifest } from '../src/agent-brain.js';
import { emptyAgentState } from '../src/agent-contract.js';
import { buildDecisionContext } from '../src/agent-context.js';
import { stationProblem } from '../src/agent-preflight.js';
import { fetchModBridgeNetworkChannels } from '../src/companion-runner.js';
import { goalReceiptsFromEvents } from '../src/goal-receipts.js';
import { loadLlmFromSecrets, OpenAiCompatibleClient } from '../src/llm.js';
import { CompanionRuntime } from '../src/runtime.js';
import {
  MEKANISM_PLUGIN,
  MEKANISM_GENERATORS_PLUGIN,
  compileRecipeDag,
  projectDagFrontier,
  reconcileTaskDag,
  runtimeKnowledge,
  mergeNeoForgeChannels,
  resolveNeoForgeChannels,
  encodeNeoForgeRegisterPayload,
  type BridgeRequest,
  type BridgeResponse,
  type GenericWindowState,
  type ModBridgeTransport,
} from '../src/modding/index.js';
import mekanismData from '../src/modding/packs/data/mekanism-1.21.1.json' with { type: 'json' };
import generatorsData from '../src/modding/packs/data/mekanismgenerators-1.21.1.json' with { type: 'json' };
import { fixture } from './fixtures.js';
import { loopbackBridge } from './loopback-bridge.js';

const MEK = 'mekanism:';
const GEN = 'mekanismgenerators:';
const INFUSER = MEK + 'metallurgic_infuser';
const ALLOY = MEK + 'alloy_infused';
const CIRCUIT = MEK + 'basic_control_circuit';
const TABLET = MEK + 'energy_tablet';
const OSMIUM = MEK + 'ingot_osmium';
const HEAT_GEN = GEN + 'heat_generator';
const WIND_GEN = GEN + 'wind_generator';

const env = runtimeKnowledge({ loadedMods: ['mekanism', 'mekanismgenerators'] });
const { tagRegistry, recipeProvider } = env;

test('V5.2 Mekanism 与 MekanismGenerators 静态数据包、配方与中文译名完整加载', () => {
  assert.equal(mekanismData.modId, 'mekanism');
  assert.equal(generatorsData.modId, 'mekanismgenerators');
  assert(!/[\\/]/.test(mekanismData.sourceJar));
  assert(!/[\\/]/.test(generatorsData.sourceJar));
  assert(MEKANISM_PLUGIN.recipes.length >= 300);
  assert(MEKANISM_GENERATORS_PLUGIN.recipes.length >= 25);

  assert.equal(tagRegistry.getDisplayName('item', INFUSER), '冶金灌注机');
  assert.equal(tagRegistry.getDisplayName('block', INFUSER), '冶金灌注机');
  assert.equal(tagRegistry.getDisplayName('item', HEAT_GEN), '热力发电机');
  assert.equal(tagRegistry.getDisplayName('item', WIND_GEN), '风力发电机');
  assert.equal(tagRegistry.getDisplayName('item', ALLOY), '灌注合金');
  assert.equal(tagRegistry.getDisplayName('item', CIRCUIT), '基础控制电路');
  assert.equal(tagRegistry.getDisplayName('item', TABLET), '能量板');

  const aliases = tagRegistry.itemAliases();
  assert.equal(aliases['热力发电'], HEAT_GEN);
  assert.equal(aliases['风力发电'], WIND_GEN);
  assert.equal(aliases['灌注机'], INFUSER);
  assert.equal(aliases['锇'], OSMIUM);

  // Verify exact 1.21.1 Mekanism 10.7 recipes & 3x3 gridSlots
  const heat = recipeProvider.lookup(HEAT_GEN)[0];
  assert.equal(heat?.recipeType, 'minecraft:crafting_shaped');
  assert.equal(heat?.gridWidth, 3);
  assert.equal(heat?.gridHeight, 3);
  assert.equal(heat?.gridSlots?.length, 9);

  const wind = recipeProvider.lookup(WIND_GEN)[0];
  assert.equal(wind?.recipeType, 'mekanism:mek_data');
  assert.equal(wind?.gridWidth, 3);
  assert.equal(wind?.gridHeight, 3);
  assert.equal(wind?.gridSlots?.length, 9);
  assert(wind?.ingredients.some(i => i.spec === TABLET && i.count === 2));

  const alloy = recipeProvider.lookup(ALLOY)[0];
  assert.equal(alloy?.recipeType, 'mekanism:metallurgic_infusing');
  assert.equal(alloy?.station.blockSpec, INFUSER);
  assert(alloy?.ingredients.some(i => !i.role && i.spec === '#c:ingots/copper' && i.count === 1));
  assert(alloy?.ingredients.some(i => i.role === 'catalyst' && i.spec === '#c:dusts/redstone' && i.count === 1));

  const circuit = recipeProvider.lookup(CIRCUIT)[0];
  assert.equal(circuit?.recipeType, 'mekanism:metallurgic_infusing');
  assert(circuit?.ingredients.some(i => !i.role && i.spec === '#c:ingots/osmium' && i.count === 1));
  assert(circuit?.ingredients.some(i => i.role === 'catalyst' && i.spec === '#c:dusts/redstone' && i.count === 2));

  // Vanilla zero-cost isolation: without mekanism loaded, no mekanism recipes or prompts leak
  const vanilla = runtimeKnowledge({ loadedMods: [] });
  assert.equal(vanilla.recipeProvider.lookup(WIND_GEN).length, 0);
  assert.equal(vanilla.recipeProvider.lookup(ALLOY).length, 0);
});

test('V5.2 通用 NeoForge 1.21.1 通道合并、编码与 bridge.handshake 预取', async t => {
  const merged = mergeNeoForgeChannels(
    [{ id: 'neoforge:sync', version: '1', flow: 1, optional: true }],
    [{ id: 'custom:a', version: '1', optional: false }],
    [{ id: 'neoforge:sync', version: '2', flow: 1, optional: false }, { id: 'mekanism:batch_security', version: '1', flow: 1, optional: false }],
  );
  assert.equal(merged.find(c => c.id === 'neoforge:sync')?.version, '2');
  assert(merged.some(c => c.id === 'mekanism:batch_security'));

  const resolved = resolveNeoForgeChannels({
    networkChannels: {
      configuration: [{ id: 'mekanism:config_sync', version: '1', flow: 1, optional: false }],
      play: [{ id: 'mekanism:batch_security', version: '1', flow: 1, optional: false }],
    },
  });
  assert(resolved.configuration.some(c => c.id === 'mekanism:config_sync'));
  assert(resolved.play.some(c => c.id === 'mekanism:batch_security'));
  assert(!resolved.play.some(c => c.id === 'farmersdelight:flip_skillet'));

  const encoded = encodeNeoForgeRegisterPayload({ 4: resolved.configuration, 1: resolved.play });
  assert(encoded.includes(Buffer.from('mekanism:batch_security', 'utf8')));

  const server = await loopbackBridge({
    async request(m: BridgeRequest): Promise<BridgeResponse> {
      if (m.method === 'bridge.handshake') {
        return {
          jsonrpc: '2.0',
          id: m.id,
          result: {
            protocolVersion: 1,
            loadedMods: ['mekanism', 'mekanismgenerators'],
            networkChannels: {
              configuration: [{ id: 'mekanism:config_sync', version: '1', flow: 1, optional: false }],
              play: [{ id: 'mekanism:batch_security', version: '1', flow: 1, optional: false }],
            },
          },
        };
      }
      return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown' } };
    },
  });
  t.after(async () => { await server.close(); });
  const fetched = await fetchModBridgeNetworkChannels(server.url, 2000);
  assert.equal(fetched?.play?.[0]?.id, 'mekanism:batch_security');
});

test('V5.2 发电机 DAG 编译、配方递归注入（含灌注机自身配方）与 preflight 防呆', () => {
  for (const target of [HEAT_GEN, WIND_GEN]) {
    const dag = reconcileTaskDag(compileRecipeDag({
      targetSpec: target, count: 1, inventory: [], maxNodes: 120, maxDepth: 10, tagRegistry, recipeProvider,
    }));
    assert(dag.nodes.some(n => n.kind === 'craft'));
    if (target === WIND_GEN) {
      assert(dag.nodes.some(n => n.kind === 'process'));
    }
    assert(Buffer.byteLength(JSON.stringify(projectDagFrontier(dag))) <= 900);
  }

  const state = emptyAgentState();
  state.recent.push({ player: 'Doctor_Pepper', text: '帮我做一个风力发电机', at: 1 });
  const ctx = buildDecisionContext({
    ...env,
    state,
    actions: { query: () => ({ status: 'not_ready' }) } as never,
  });
  const modRecipes = Array.isArray(ctx.modRecipes) ? (ctx.modRecipes as string[]) : [];
  const recipesText = modRecipes.join('\n');
  assert(recipesText.includes(WIND_GEN), 'modRecipes should include wind_generator');
  assert(recipesText.includes(ALLOY), 'modRecipes should recurse to alloy_infused');
  assert(recipesText.includes(CIRCUIT), 'modRecipes should recurse to basic_control_circuit');
  assert(recipesText.includes(TABLET), 'modRecipes should recurse to energy_tablet');
  assert(recipesText.includes(INFUSER), 'modRecipes should include metallurgic_infuser station recipe');
  assert(recipesText.includes('mek_metallurgic_infuse'), 'modRecipes should hint mek_metallurgic_infuse');
  assert(!recipesText.includes('锇锭(mekanism:ingot_osmium)：工作站='), 'should not waste slot on trivial ingot unpack');

  // Preflight rejects calling mek_metallurgic_infuse on a crafting-table item
  const bad = stationProblem({
    kind: 'skill',
    purpose: '做风力发电机',
    invocation: { id: 'mek_metallurgic_infuse', params: { output: WIND_GEN, count: 1 } },
  } as never, env);
  assert(bad && bad.includes('craft_item'));
});

type Stack = { item: string; count: number };
type MockInfuserOptions = {
  hasInfuserBlock?: boolean;
  existingOutput?: Stack;
  menuType?: string;
  absorbCatalystInstantly?: boolean;
  stock?: Stack[];
  intercept?: (m: BridgeRequest) => Promise<BridgeResponse | undefined> | BridgeResponse | undefined;
};

async function createInfuserHarness(t: TestContext, opts: MockInfuserOptions = {}) {
  const infuserPos = { x: 2, y: 64, z: 2 };
  const initialStock: Stack[] = opts.stock ?? [
    { item: 'copper_ingot', count: 4 },
    { item: OSMIUM, count: 4 },
    { item: 'redstone', count: 16 },
  ];

  let opened = false;
  let cursor: Stack | null = null;
  let fuel: Stack | null = null;
  let input: Stack | null = null;
  let catalyst: Stack | null = null;
  let output: Stack | null = opts.existingOutput ?? null;
  let chemicalMb = 0;
  let energyJ = 0;
  let inspectTicks = 0;
  const playerSlots: Array<Stack | null> = Array.from({ length: 36 }, (_, i) =>
    initialStock[i] ? { ...initialStock[i]! } : null);

  const buildWindow = (): GenericWindowState => ({
    windowId: 7,
    menuType: opts.menuType ?? INFUSER,
    title: '冶金灌注机',
    cursor: cursor ? { ...cursor } : null,
    slots: [
      { slot: 0, role: 'unknown', acceptedTags: [], item: null },
      { slot: 1, role: 'unknown', acceptedTags: [], item: null },
      { slot: 2, role: 'catalyst', acceptedTags: [], item: catalyst ? { ...catalyst } : null },
      { slot: 3, role: 'input', acceptedTags: [], item: input ? { ...input } : null },
      { slot: 4, role: 'output', acceptedTags: [], item: output ? { ...output } : null },
      { slot: 5, role: 'fuel', acceptedTags: [], item: fuel ? { ...fuel } : null },
      ...playerSlots.map((item, i) => ({
        slot: 6 + i, role: 'player' as const, acceptedTags: [], item: item ? { ...item } : null,
      })),
    ],
  });

  const getSlot = (s: number) => {
    if (s === 2) return catalyst;
    if (s === 3) return input;
    if (s === 4) return output;
    if (s === 5) return fuel;
    if (s >= 6 && s < 42) return playerSlots[s - 6]!;
    return null;
  };
  const setSlot = (s: number, val: Stack | null) => {
    if (s === 2) catalyst = val;
    else if (s === 3) input = val;
    else if (s === 4) output = val;
    else if (s === 5) fuel = val;
    else if (s >= 6 && s < 42) playerSlots[s - 6] = val;
  };

  const currentInventory = () => {
    const merged = new Map<string, number>();
    for (const s of playerSlots) {
      if (s && s.count > 0) merged.set(s.item, (merged.get(s.item) ?? 0) + s.count);
    }
    return [...merged.entries()].map(([name, count]) => ({ name, count }));
  };

  const stepMachine = () => {
    if (fuel && fuel.item === 'redstone' && fuel.count > 0) {
      energyJ += fuel.count * 10_000;
      fuel = null;
    }
    if (opts.absorbCatalystInstantly && catalyst && catalyst.item === 'redstone' && catalyst.count > 0) {
      chemicalMb += catalyst.count * 10;
      catalyst = null;
    }
    if (input && input.count > 0 && energyJ >= 10_000) {
      const needChem = input.item === 'copper_ingot' ? 10 : input.item === OSMIUM ? 20 : 0;
      const availChem = chemicalMb + (catalyst?.item === 'redstone' ? catalyst.count * 10 : 0);
      if (needChem > 0 && availChem >= needChem && ++inspectTicks >= 1) {
        const outItem = input.item === 'copper_ingot' ? ALLOY : CIRCUIT;
        input.count -= 1;
        if (input.count <= 0) input = null;
        if (chemicalMb >= needChem) {
          chemicalMb -= needChem;
        } else if (catalyst) {
          const take = Math.ceil((needChem - chemicalMb) / 10);
          chemicalMb = 0;
          catalyst.count -= take;
          if (catalyst.count <= 0) catalyst = null;
        }
        energyJ -= 10_000;
        if (output && output.item === outItem) output.count += 1;
        else output = { item: outItem, count: 1 };
      }
    }
  };

  const requests: BridgeRequest[] = [];
  const transport: ModBridgeTransport = {
    async request(m: BridgeRequest): Promise<BridgeResponse> {
      requests.push(m);
      const custom = await opts.intercept?.(m);
      if (custom) return custom;
      switch (m.method) {
        case 'bridge.handshake':
          return { jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, loadedMods: ['mekanism', 'mekanismgenerators'] } };
        case 'registry.snapshot':
          return {
            jsonrpc: '2.0', id: m.id,
            result: {
              loadedMods: ['mekanism', 'mekanismgenerators'],
              items: {}, blocks: {}, entities: {},
              tags: { item: {}, block: {}, entity: {}, station: {} }, recipes: [],
            },
          };
        case 'world.interact_face':
          opened = true;
          return {
            jsonrpc: '2.0', id: m.id,
            result: {
              windowId: 7,
              blockBefore: { name: INFUSER, item: null },
              blockAfter: { name: INFUSER, item: null },
              inventoryDelta: [],
              spawnedDrops: [],
            },
          };
        case 'window.inspect':
          if (!opened) return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'No matching open window' } };
          stepMachine();
          return { jsonrpc: '2.0', id: m.id, result: buildWindow() };
        case 'window.click': {
          if (!opened) return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'No matching open window' } };
          const { slot: idx, button, shift } = m.params;
          const cur = getSlot(idx);
          if (shift && idx === 4 && cur) {
            const existing = playerSlots.find(s => s && s.item === cur.item);
            if (existing) existing.count += cur.count;
            else {
              const empty = playerSlots.findIndex(s => s === null);
              playerSlots[empty] = { ...cur };
            }
            setSlot(4, null);
          } else if (!cursor && cur) {
            cursor = { ...cur };
            setSlot(idx, null);
          } else if (cursor && button === 'right') {
            if (!cur) setSlot(idx, { item: cursor.item, count: 1 });
            else if (cur.item === cursor.item) cur.count += 1;
            cursor.count -= 1;
            if (cursor.count <= 0) cursor = null;
          } else if (cursor && button !== 'right') {
            if (!cur) { setSlot(idx, { ...cursor }); cursor = null; }
            else if (cur.item === cursor.item) { cur.count += cursor.count; cursor = null; }
          }
          if (opts.absorbCatalystInstantly && catalyst && catalyst.item === 'redstone') {
            chemicalMb += catalyst.count * 10;
            catalyst = null;
          }
          return { jsonrpc: '2.0', id: m.id, result: buildWindow() };
        }
        case 'window.close':
          opened = false;
          return { jsonrpc: '2.0', id: m.id, result: { closed: true } };
        default: {
          const unknown = m as { id: number; method: string };
          return { jsonrpc: '2.0', id: unknown.id, error: { code: -32601, message: 'unknown method ' + unknown.method } };
        }
      }
    },
  };

  const server = await loopbackBridge(transport);
  const h = fixture('1.21.1');
  h.actions.dispose();
  h.bot.username = 'SIMTest';
  const runtime = new CompanionRuntime(h.bot, {
    modBridge: { url: server.url, timeoutMs: 3000 },
    agent: { model: { complete: async () => '{}' }, simpleModel: false },
  });
  t.after(async () => { runtime.stop(); await runtime.whenStopped(); await server.close(); });
  await runtime.ready;

  const { scheduler, actions } = runtime;
  actions.query = ((q: any) => {
    if (q.type === 'container_memory') return { status: 'succeeded', data: { containers: [] } };
    if (q.type === 'snapshot') {
      return {
        status: 'succeeded',
        data: { version: '1.21.1', dimension: 'overworld', position: { x: 1, y: 64, z: 2 }, inventory: currentInventory() },
      };
    }
    if (q.type === 'find_blocks') {
      return {
        status: 'succeeded',
        data: { blocks: opts.hasInfuserBlock === false ? [] : [{ position: infuserPos, name: INFUSER }] },
      };
    }
    if (q.type === 'inspect_block') {
      const has = opts.hasInfuserBlock !== false
        && q.position.x === infuserPos.x && q.position.y === infuserPos.y && q.position.z === infuserPos.z;
      return { status: 'succeeded', data: { known: true, name: has ? INFUSER : 'air', position: q.position } };
    }
    return { status: 'succeeded', data: {} };
  }) as typeof actions.query;

  let seq = 0;
  async function invoke(params: Record<string, unknown>) {
    const id = 'mek-' + ++seq;
    scheduler.submit({
      id,
      steps: [{
        id: 'run',
        actions: [],
        skill: { id: 'mek_metallurgic_infuse', params } as never,
        operationPolicy: { maxActions: 12, allowed: ['mek_metallurgic_infuse', 'navigate', 'equip', 'place'] },
      }],
    });
    await scheduler.runUntilIdle();
    return scheduler.get(id)!;
  }

  return { runtime, invoke, requests };
}

test('V5.2 mek_metallurgic_infuse 制作灌注合金（兼容催化剂瞬间吸收）并核验回执与关窗', async t => {
  for (const absorbCatalystInstantly of [false, true]) {
    const { runtime, invoke, requests } = await createInfuserHarness(t, { absorbCatalystInstantly });
    if (!absorbCatalystInstantly) {
      const decision = {
        kind: 'skill',
        purpose: '制作灌注合金',
        invocation: { id: 'mek_metallurgic_infuse', params: { output: ALLOY, count: 2 } },
      };
      const brain = new AgentBrain({
        skills: runtime.controller.skills,
        model: { complete: async () => JSON.stringify(decision) },
      });
      const parsed = await brain.infer('decision', {}, new AbortController().signal);
      assert(parsed.result.ok, 'AgentBrain should accept mek_metallurgic_infuse when mounted');
      const vanillaBrain = new AgentBrain({ model: { complete: async () => JSON.stringify(decision) } });
      const vanillaParsed = await vanillaBrain.infer('decision', {}, new AbortController().signal);
      assert(!vanillaParsed.result.ok, 'Vanilla AgentBrain must reject mek_metallurgic_infuse');
    }
    const task = await invoke({ output: ALLOY, count: 2 });
    assert.equal(task.state, 'completed', JSON.stringify(task.lastResult?.error));
    const receipts = goalReceiptsFromEvents([{ goalId: 'g1', kind: 'batch', data: task }], 'g1');
    assert.deepEqual(receipts.crafts, [{ item: ALLOY, count: 2 }]);
    assert.equal(requests.at(-1)?.method, 'window.close');
  }
});

test('V5.2 三批合金分别预留红石供电和催化，跨堆取用后精确验收', async t => {
  const { invoke } = await createInfuserHarness(t, {
    absorbCatalystInstantly: true,
    stock: [{ item: 'copper_ingot', count: 3 }, { item: 'redstone', count: 2 }, { item: 'redstone', count: 4 }],
  });
  const task = await invoke({ output: ALLOY, count: 3 });
  assert.equal(task.state, 'completed', JSON.stringify(task.lastResult?.error));
  assert.deepEqual(goalReceiptsFromEvents([{ goalId: 'g', kind: 'batch', data: task }], 'g').crafts,
    [{ item: ALLOY, count: 3 }]);
});

test('V5.2 不取用已有成品，也不操作槽位结构相同的其他模组窗口', async t => {
  for (const opts of [{ existingOutput: { item: ALLOY, count: 1 } }, { menuType: 'farmersdelight:cooking_pot' }]) {
    const { invoke, requests } = await createInfuserHarness(t, opts);
    const task = await invoke({ output: ALLOY });
    assert.equal(task.state, 'failed');
    assert(!requests.some(r => r.method === 'window.click'));
    assert.equal(requests.at(-1)?.method, 'window.close');
  }
});

test('V5.2 指定坐标没有灌注机时不另选地址，不开窗', async t => {
  const { invoke, requests } = await createInfuserHarness(t, {
    stock: [{ item: INFUSER, count: 1 }, { item: 'redstone', count: 4 }, { item: 'copper_ingot', count: 1 }],
  });
  const task = await invoke({ output: ALLOY, infuserPosition: { x: 1, y: 64, z: 3 } });
  assert.equal(task.state, 'blocked');
  assert.match(task.lastResult?.error?.message ?? '', /指定位置/);
  assert(!requests.some(r => r.method === 'world.interact_face'));
});

test('V5.2 deepseek-flash 关闭思考并保留调用方的 token 预算', async () => {
  for (const model of ['deepseek-flash', 'deepseek-reasoner']) {
    const client = new OpenAiCompatibleClient({
      apiKey: 'test', baseUrl: 'http://localhost', model,
      fetcher: async (_, init) => {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.max_tokens, 160);
        assert.deepEqual(body.thinking, model === 'deepseek-flash' ? { type: 'disabled' } : undefined);
        return Response.json({ choices: [{ message: { content: 'ok' } }] });
      },
    });
    assert.equal(await client.complete({ system: '', user: '', maxTokens: 160 }), 'ok');
  }
});

test('V5.2 mek_metallurgic_infuse 缺灌注机或错配方在写入前阻断', async t => {
  const noInfuser = await createInfuserHarness(t, { hasInfuserBlock: false });
  const t1 = await noInfuser.invoke({ output: ALLOY, count: 1 });
  assert.equal(t1.state, 'blocked');
  assert.equal(t1.lastResult?.error?.code, 'METALLURGIC_INFUSER_REQUIRED');
  assert(!noInfuser.requests.some(r => r.method === 'world.interact_face'));

  const wrongRecipe = await createInfuserHarness(t, { hasInfuserBlock: true });
  const t2 = await wrongRecipe.invoke({ output: WIND_GEN, count: 1 });
  assert.equal(t2.state, 'blocked');
  assert.equal(t2.lastResult?.error?.code, 'NO_INFUSING_RECIPE');
  assert.match(t2.lastResult?.error?.message ?? '', /craft_item/);
});

test('V5.2 取消时等待在途点击完成，只归还光标物品并关窗后释放控制权', { timeout: 8000 }, async t => {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const { invoke, runtime, requests } = await createInfuserHarness(t, {
    intercept: async m => {
      if (m.method === 'window.click') { entered(); await gate; }
      return undefined;
    },
  });
  const task = invoke({ output: ALLOY });
  await started;
  try {
    runtime.scheduler.cancel('mek-1');
    assert.equal((await task).state, 'cancelled');
    assert(runtime.actions.busy);
    assert.equal((await runtime.actions.execute({ type: 'wait', durationMs: 1 })).status, 'busy');
  } finally { release(); }
  await runtime.actions.executor.whenIdle();
  const clicks = requests.flatMap(m => m.method === 'window.click' ? [m.params.slot] : []);
  assert.deepEqual(clicks, [8, 8]);
  assert.equal(requests.at(-1)?.method, 'window.close');
  assert(!runtime.actions.busy);
});

test('V5.2 mek_metallurgic_infuse GUI 写异常后 finally 关窗且拒绝成功', async t => {
  const { invoke, requests } = await createInfuserHarness(t, {
    intercept: m => m.method === 'window.click'
      ? { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'click denied' } }
      : undefined,
  });
  const task = await invoke({ output: ALLOY, count: 1 });
  assert.equal(task.state, 'failed');
  assert.equal(requests.at(-1)?.method, 'window.close');
});

test('V5.2 sim-v4-0 提示词哈希不变，且 TokensAnywhere provider 默认配置正确', () => {
  assert.equal(
    brainPromptManifest().hash,
    'b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505',
  );
  const prevProvider = process.env.LLM_PROVIDER;
  const prevKey = process.env.TOKENSANYWHERE_API_KEY;
  const prevModel = process.env.LLM_MODEL;
  const prevBase = process.env.LLM_BASE_URL;
  try {
    process.env.LLM_PROVIDER = 'tokensanywhere';
    process.env.TOKENSANYWHERE_API_KEY = 'test-key';
    delete process.env.LLM_MODEL;
    delete process.env.LLM_BASE_URL;
    const setup = loadLlmFromSecrets();
    assert(setup);
    assert.equal(setup.provider, 'tokensanywhere');
    assert.equal(setup.baseUrl, 'https://tokens-anywhere.com/v1');
    assert.equal(setup.model, 'deepseek-flash');
  } finally {
    if (prevProvider === undefined) delete process.env.LLM_PROVIDER; else process.env.LLM_PROVIDER = prevProvider;
    if (prevKey === undefined) delete process.env.TOKENSANYWHERE_API_KEY; else process.env.TOKENSANYWHERE_API_KEY = prevKey;
    if (prevModel === undefined) delete process.env.LLM_MODEL; else process.env.LLM_MODEL = prevModel;
    if (prevBase === undefined) delete process.env.LLM_BASE_URL; else process.env.LLM_BASE_URL = prevBase;
  }
});
