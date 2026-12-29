import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { ActionExecutor } from '../src/executor.js';
import { AgentBrain, brainPromptManifest } from '../src/agent-brain.js';
import { agentDecisionSchema, emptyAgentState, goalSchema } from '../src/agent-contract.js';
import { stationProblem } from '../src/agent-preflight.js';
import { farmersDecisionSchema } from '../src/agent-contract.js';
import { buildDecisionContext } from '../src/agent-context.js';
import { buildFactLedger, verifySpeechAgainstFacts } from '../src/cognitive/fact-ledger.js';
import { SocialResponder } from '../src/cognitive/social-stream.js';
import { companionSkillCatalog, createCompanionSkills } from '../src/companion-skills.js';
import { goalReceiptsFromEvents } from '../src/goal-receipts.js';
import { CompanionRuntime } from '../src/runtime.js';
import {
  compileRecipeDag, projectDagFrontier, reconcileTaskDag, FARMERS_DELIGHT_PLUGIN as plugin,
  InMemoryModBridge, ModBridgeClient, runtimeKnowledge, WebSocketModBridgeTransport,
  registerFarmersDelightSkills, type BridgeRequest, type GenericWindowState, type ModBridgeTransport,
} from '../src/modding/index.js';
import data from '../src/modding/packs/data/farmers-delight-1.21.1.json' with { type: 'json' };
import { fixture } from './fixtures.js';
import { loopbackBridge } from './loopback-bridge.js';

const fd = 'farmersdelight:', stew = fd + 'beef_stew', cider = fd + 'apple_cider', knife = fd + 'iron_knife';
const board = fd + 'cutting_board', pot = fd + 'cooking_pot', heat = '#' + fd + 'heat_sources';
const env = runtimeKnowledge({ loadedMods: ['farmersdelight'] });
const { tagRegistry, recipeProvider } = env;
const recipes = (type: string) => plugin.recipes.filter(r => r.recipeType === fd + type);
const position = { x: 1, y: 2, z: 3 };

test('V4.1 本机 1.3.4 静态数据逐域统计，保留真实标签、译名、容器与概率', () => {
  assert.equal(data.modVersion, '1.3.4');
  assert(!/[\\/]/.test(data.sourceJar));
  assert.equal(data.recipes.length + Object.keys(data.skipped).length, 333);
  assert.equal(plugin.recipes.length, 302);
  assert.equal(recipes('cooking').length, 28);
  assert.equal(recipes('cutting').length, 105);
  assert.equal(recipes('cutting').filter(r => r.recipeId?.includes(':salvaging/')).length, 33);
  assert.deepEqual(['item', 'block', 'entity'].map(k => Object.keys(data.tags[k as keyof typeof data.tags]).length), [105, 65, 3]);
  assert.equal(Object.keys(data.langZhCn).length, 237);
  assert.equal(tagRegistry.getDisplayName('item', stew), '牛肉炖');
  assert.equal(tagRegistry.getDisplayName('block', pot), '厨锅');
  assert(tagRegistry.matchesBlock('soul_campfire', heat));
  assert(tagRegistry.matchesItem(fd + 'onion', '#c:crops/onion'));
  assert.equal(tagRegistry.expandSpec('item', '#c:tools/knives').length, 5);
  for (const id of [...tagRegistry.expandSpec('item', '#c:tools/knives'), fd + 'skillet']) {
    const item = tagRegistry.getItemMeta(id);
    assert(item?.isTool && item.nonStashable);
  }
  assert(tagRegistry.getBlockMeta(fd + 'oak_cabinet')?.isContainer);
  assert.deepEqual(tagRegistry.getFoodProperty(stew), { nutrition: 12, saturation: 19.2 });
  assert.deepEqual(tagRegistry.getFoodProperty(fd + 'hamburger'), { nutrition: 11, saturation: 17.6 });
  assert.deepEqual(tagRegistry.getFoodProperty(cider), { nutrition: 0, saturation: 0 });
  assert.equal(recipeProvider.lookup(cider)[0].ingredients.find(i => i.role)?.spec, 'glass_bottle');
  assert.equal(recipeProvider.matchingInput(fd + 'cutting', 'gravel')[0].outputs[1].chance, 0.1);
  assert.equal(recipeProvider.lookup(fd + 'hamburger')[0].station.blockSpec, 'crafting_table');
  assert.equal(recipeProvider.lookup(stew)[0].cookingtime, 200);
  assert(Buffer.byteLength(plugin.promptHints) <= 360);
});

for (const dish of ['beef_stew', 'fried_rice', 'apple_cider', 'dumplings', 'hamburger']) {
  test('V4.1 多层 DAG 与受阻 OR 切换 ' + dish, () => {
    const dag = reconcileTaskDag(compileRecipeDag({
      targetSpec: fd + dish, count: 2, inventory: [], maxNodes: 100, maxDepth: 9, tagRegistry, recipeProvider,
    }));
    assert(dag.nodes.some(n => n.kind === 'craft'));
    assert(dag.nodes.some(n => n.kind === 'process' || n.kind === 'interact'));
    const branch = dag.nodes.find(n => n.resourceSpec === heat)
      ?? dag.nodes.find(n => n.combinator === 'or' && n.dependsOn.length > 1);
    assert(branch && branch.dependsOn.length > 1);
    if (dish !== 'hamburger') assert.equal(branch.resourceSpec, heat);
    const next = reconcileTaskDag(dag, { markStatus: { id: branch.dependsOn[0], status: 'blocked', failureReason: '不可用' } });
    assert(next.recentFallbacks?.some(f => f.parent === branch.id && f.to === branch.dependsOn[1]));
    assert(Buffer.byteLength(JSON.stringify(projectDagFrontier(next))) <= 900);
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function socket(t: TestContext, backend: ModBridgeTransport, timeoutMs = 3000) {
  const server = await loopbackBridge(backend);
  const transport = new WebSocketModBridgeTransport(server.url);
  const client = new ModBridgeClient(transport, timeoutMs);
  t.after(async () => { client.close(); await server.close(); });
  return { client, server };
}

test('V4.1 TCP 并发乱序、快照、取消、忽略迟到回包和断线清理', async t => {
  const memory = new InMemoryModBridge();
  let stall = false;
  const { client, server } = await socket(t, { async request(m, s) {
    if (stall) return new Promise(() => {});
    if (m.method === 'bridge.handshake') await delay(40);
    return memory.request(m, s);
  } });
  const abort = new AbortController();
  const slow = client.handshake(abort.signal);
  const calls = Promise.all([client.snapshot(), client.inspectWindow(), client.handshake()]);
  await delay(10);
  abort.abort();
  await assert.rejects(slow, { name: 'AbortError' });
  const [snap, win, hello] = await calls;
  assert.deepEqual(hello.loadedMods, ['farmersdelight']);
  assert.equal(snap.recipes.length, 302);
  assert.equal(win.menuType, pot);
  stall = true;
  const inflight = [client.handshake(), client.snapshot()].map(p => assert.rejects(p, /disconnected|WebSocket/));
  server.disconnect();
  await Promise.all(inflight);
  await assert.rejects(client.inspectWindow(), /disconnected|WebSocket/);
});

type Stack = { item: string; count: number };
const stack = (item: string, count = 1) => ({ item, count });
const pantry = [stack('beef'), stack(knife), stack('carrot'), stack('potato'), stack('bowl'),
  stack('apple', 4), stack('sugar', 2), stack('glass_bottle', 2)];

async function session(t: TestContext, options: {
  stock?: Stack[]; heat?: string; conductor?: boolean; missing?: boolean;
  timeoutMs?: number;
  intercept?: (m: BridgeRequest, memory: InMemoryModBridge, signal: AbortSignal) => Promise<unknown>;
} = {}) {
  const stock = options.stock ?? pantry;
  const memory = new InMemoryModBridge(undefined, stock);
  const requests: BridgeRequest[] = [];
  const server = await loopbackBridge({ async request(m, s) {
    requests.push(m);
    const response = await options.intercept?.(m, memory, s);
    return response ?? memory.request(m, s);
  } });
  const h = fixture('1.21.1');
  h.actions.dispose();
  h.bot.username = 'SIMTest';
  const runtime = new CompanionRuntime(h.bot, { modBridge: { url: server.url, timeoutMs: options.timeoutMs }, agent: {
    model: { complete: async () => '{}' }, simpleModel: false,
  } });
  t.after(async () => { runtime.stop(); await runtime.whenStopped(); await server.close(); });
  await runtime.ready;
  const { scheduler, actions } = runtime;
  const observations: unknown[] = [];
  actions.query = ((q: any) => {
    observations.push(q);
    if (q.type === 'container_memory') return { status: 'succeeded', data: { containers: [] } };
    const data = q.type === 'snapshot' ? { version: '1.21.1', dimension: 'overworld', inventory: stock.map(s => ({ name: s.item, count: s.count })) }
      : q.type === 'find_blocks' ? { blocks: options.missing ? [] : [{ position, name: q.names[0] }] }
      : { known: true, name: q.position.y === 2 ? pot : q.position.y === 1 && options.conductor ? 'hopper' : options.heat ?? fd + 'stove' };
    return { status: 'succeeded', data };
  }) as typeof actions.query;
  let seq = 0;
  async function invoke(id: string, params: Record<string, unknown>) {
    const task = 'fd-' + ++seq;
    scheduler.submit({ id: task, steps: [{ id: 'run', actions: [], skill: { id, params },
      operationPolicy: { maxActions: 1, allowed: [id] } }] });
    await scheduler.runUntilIdle();
    return scheduler.get(task)!;
  }
  return { runtime, invoke, requests, observations, bot: h.bot };
}

test('V4.1 会话自动注水，动态决策与 pendingBatch 可解析，切牛肉只报告已生成掉落', async t => {
  const { runtime, invoke } = await session(t);
  const { knowledge } = runtime.actions.observations;
  assert.deepEqual(knowledge.loadedMods, ['farmersdelight']);
  assert.equal(knowledge.recipeProvider.lookup(stew).length, 1);
  assert.equal(knowledge.recipeProvider.lookup(stew)[0].source, 'mod_bridge_recipe_manager');
  const skills = runtime.controller.skills;
  assert.equal(companionSkillCatalog(skills, '1.21.1').filter(c => c.id.startsWith('fd_') && c.available).length, 2);
  const invocation = { id: 'fd_cut_board', params: { input: 'beef' } };
  const decision = { kind: 'skill', purpose: '切牛肉', invocation };
  assert(!agentDecisionSchema.safeParse(decision).success);
  const brain = new AgentBrain({ skills, model: { complete: async () => JSON.stringify(decision) } });
  const result = await brain.infer('decision', {}, new AbortController().signal);
  assert(result.result.ok);
  assert(goalSchema.shape.pendingBatch.safeParse({ id: 's', revision: 1, operations: [], skill: invocation, reservedActions: 1 }).success);
  const context = buildDecisionContext({ ...knowledge, state: emptyAgentState(), skills, actions: runtime.actions });
  assert.deepEqual(context.modContext, { promptHints: plugin.promptHints });
  const task = await invoke(invocation.id, invocation.params);
  assert.equal(task.state, 'completed', JSON.stringify(task.lastResult?.error));
  const output = task.lastResult?.data as { gained: number; spawnedDrops: Stack[] };
  assert.deepEqual(output.spawnedDrops, [stack(fd + 'minced_beef', 2)]);
  assert.equal(output.gained, 0);
  assert.deepEqual(goalReceiptsFromEvents([{ goalId: 'g', kind: 'batch', data: task }], 'g').crafts, []);
});

test('V4.1 错工具、缺料、无切菜板在写入前阻断', async t => {
  const { invoke, requests } = await session(t, { stock: [stack('beef'), stack('iron_axe'), stack('oak_log')], missing: true });
  for (const [input, code] of [['beef', 'MISSING_TOOL'], ['apple', 'MISSING_INPUT'], ['oak_log', 'CUTTING_BOARD_REQUIRED']]) {
    const task = await invoke('fd_cut_board', { input });
    assert.equal(task.state, 'blocked');
    assert.equal(task.lastResult?.error?.code, code);
  }
  assert.equal(requests.length, 2);
});

test('V4.1 取消时保留未结算写租约，禁止第二次切板', async t => {
  const gate = deferred<void>(), entered = deferred<void>();
  const { invoke, requests, runtime } = await session(t, { intercept: async m => {
    if (m.method === 'world.interact_face') { entered.resolve(); await gate.promise; }
  } });
  const task = invoke('fd_cut_board', { input: 'beef' });
  await entered.promise;
  runtime.scheduler.cancel('fd-1');
  assert.equal((await task).state, 'cancelled');
  assert(runtime.actions.busy);
  assert.equal((await runtime.actions.execute({ type: 'wait', durationMs: 1 })).status, 'busy');
  gate.resolve();
  await runtime.actions.executor.whenIdle();
  assert(!runtime.actions.busy);
  assert.equal(requests.filter(m => m.method === 'world.interact_face').length, 1);
});

test('V4.1 经导热块加热，连续煮牛肉炖与两瓶苹果酒，关窗并核验制作回执', async t => {
  const { invoke, requests } = await session(t, { conductor: true });
  for (const [output, count] of [[stew, 1], [cider, 2]] as const) {
    const task = await invoke('fd_cook_pot', { output, count, potPosition: position });
    assert.equal(task.state, 'completed', JSON.stringify(task.lastResult?.error));
    const receipts = goalReceiptsFromEvents([{ goalId: 'g', kind: 'batch', data: task }], 'g');
    assert.deepEqual(receipts.crafts, [stack(output, count)]);
    assert.equal(requests.at(-1)?.method, 'window.close');
  }
});

test('V4.1 无热源及缺瓶时禁止开锅', async t => {
  const cold = await session(t, { heat: 'stone' });
  const dry = await session(t, { stock: pantry.slice(0, -1) });
  for (const [h, code] of [[cold, 'HEAT_SOURCE_REQUIRED'], [dry, 'MISSING_CONTAINER']] as const) {
    const task = await h.invoke('fd_cook_pot', { output: cider });
    assert.equal(task.state, 'blocked');
    assert.equal(task.lastResult?.error?.code, code);
    assert.equal(h.requests.length, 2);
  }
});

test('V4.1 GUI 写异常后 finally 关窗，拒绝成功', async t => {
  const { invoke, requests } = await session(t, { intercept: async m => m.method === 'window.click'
    ? { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'denied' } } : undefined });
  const task = await invoke('fd_cook_pot', { output: stew });
  assert.equal(task.state, 'failed');
  assert.equal(requests.at(-1)?.method, 'window.close');
});

test('V4.1 开锅后的首次检查失败仍按实际窗口 ID 关窗，不重放开锅', async t => {
  for (const fault of ['rpc', 'schema', 'timeout', 'persistent']) {
    let attempts = 0;
    const { invoke, requests, runtime, bot } = await session(t, {
      timeoutMs: fault === 'timeout' ? 500 : undefined,
      intercept: async (m, memory, signal) => {
        if (m.method === 'world.interact_face') {
          // Original Java v1 returns the interacted block but no window ID.
          const reply = await memory.request(m, signal);
          if ('result' in reply) delete (reply.result as { windowId?: number }).windowId;
          if (fault === 'persistent') bot.currentWindow = { id: 1, type: pot };
          return reply;
        }
        if (m.method !== 'window.inspect') return;
        if (++attempts > (fault === 'persistent' ? 2 : 1)) return;
        if (fault === 'timeout') return new Promise(() => {});
        if (fault === 'schema') return { jsonrpc: '2.0', id: m.id, result: { windowId: 999 } };
        return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'inspect failed' } };
      },
    });
    const task = await invoke('fd_cook_pot', { output: stew });
    assert.equal(task.state, 'failed', fault);
    assert.deepEqual(requests.slice(2).map(m => m.method), [
      'world.interact_face', 'window.inspect', 'window.inspect', 'window.close',
    ], fault);
    assert.deepEqual(requests.at(-1)?.params, { windowId: 1 });
    await assert.rejects(runtime.modBridge!.inspectWindow(), /No matching open window/);
  }
});

test('V4.1 pickup 后取消或放料失败，先归还光标物品，确认清空再关窗', async t => {
  for (const fault of ['cancel', 'place', 'occupied']) {
    let picked = false;
    let restored: GenericWindowState | undefined;
    const { runtime, invoke, requests } = await session(t, {
      intercept: async (m, memory, signal) => {
        if (m.method === 'window.inspect' && picked && fault === 'occupied') {
          const reply = await memory.request(m, signal);
          if ('result' in reply) (reply.result as GenericWindowState).slots[14].item = stack('stone');
          return reply;
        }
        if (m.method !== 'window.click') return;
        if (m.params.button === 'right') {
          return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'placement rejected' } };
        }
        const reply = await memory.request(m, signal);
        if (!('result' in reply)) return reply;
        if (!picked) {
          picked = true;
          // Pickup was applied on the server, but its response hasn't reached the client yet.
          if (fault === 'cancel') runtime.scheduler.cancel('fd-1');
        } else restored = reply.result as GenericWindowState;
        return reply;
      },
    });
    const task = await invoke('fd_cook_pot', { output: cider });
    await runtime.actions.executor.whenIdle();
    assert.equal(task.state, fault === 'cancel' ? 'cancelled' : 'failed');
    if (fault !== 'cancel') assert.match(task.lastResult!.error!.message, /placement rejected/);
    const clicks = requests.filter(m => m.method === 'window.click');
    assert.equal(clicks.length, fault === 'cancel' ? 2 : 3);
    assert.equal(clicks[0].params.slot, 14);
    const destination = clicks.at(-1)!.params.slot;
    assert.equal(destination, fault === 'occupied' ? 17 : 14);
    assert.equal(restored?.cursor, null);
    assert.deepEqual(restored?.slots[destination].item, stack('apple', 4));
    assert.equal(requests.at(-1)?.method, 'window.close');
    await assert.rejects(runtime.modBridge!.inspectWindow(), /No matching open window/);
  }
});

test('V4.1 WebSocket 在途写取消或超时，租约只在回包或断连后释放', { timeout: 12000 }, async t => {
  for (const end of ['reply', 'disconnect', 'timeout', 'lost']) {
    const entered = deferred<void>(), release = deferred<void>();
    const { client, server } = await socket(t, { async request(m) {
      if (m.method === 'window.close') {
        entered.resolve();
        await release.promise;
        return { jsonrpc: '2.0', id: m.id, result: { closed: true } };
      }
      return { jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, loadedMods: [] } };
    } }, end === 'timeout' ? 250 : 3000);
    await client.handshake();
    const executor = new ActionExecutor(async () => {});
    const abort = new AbortController(), rejected = deferred<unknown>();
    const action = executor.executeBridge('fd_cook_pot', async () => {
      try { await client.closeWindow(1, abort.signal); }
      catch (error) { rejected.resolve(error); throw error; }
      finally { await client.settleWrites(); }
    });
    await entered.promise;
    if (end !== 'timeout') abort.abort();
    const error = await rejected.promise;
    assert(error instanceof Error && error.name === (end === 'timeout' ? 'TimeoutError' : 'AbortError'));
    await delay(20);
    assert.equal((await executor.execute({ type: 'wait', durationMs: 1 })).status, 'busy', end);
    if (end === 'disconnect') server.disconnect();
    else if (end !== 'lost') release.resolve();
    assert.equal((await action).status, 'failed');
    assert(!executor.busy);
    if (end === 'lost') await assert.rejects(client.handshake(), /closed/);
    else if (end !== 'disconnect') await client.handshake();
    release.resolve();
  }
});

test('V4.1 官方中文背包与事实核验，牛肉炖和炖牛肉均要求对应证据', async () => {
  const ledger = buildFactLedger({ snapshot: { inventory: { [stew]: 1, [fd + 'tomato_sauce']: 2, [knife]: 1 } }, tagRegistry });
  const reply = await new SocialResponder({ tagRegistry }).respond({ message: '背包里有什么？', factLedger: ledger });
  assert(reply.handled);
  assert.match(reply.reply, /牛肉炖×1、番茄酱×2、铁刀×1/);
  assert(!reply.reply.includes(fd));
  for (const name of ['炖牛肉', '牛肉炖', '铁刀', '番茄酱']) {
    assert(verifySpeechAgainstFacts('已做好' + name, ledger).ok);
    assert(!verifySpeechAgainstFacts('已做好' + name, buildFactLedger({ snapshot: { inventory: { [cider]: 1 } } }), { tagRegistry }).ok);
  }
  assert(!verifySpeechAgainstFacts('我有苹果酒', ledger).ok);
  assert(!verifySpeechAgainstFacts('我有番茄酱和苹果酒', ledger).ok);
  assert(!verifySpeechAgainstFacts('已做好番茄酱和苹果酒', ledger).ok);
  assert(!verifySpeechAgainstFacts('我有2份炖牛肉', ledger).ok);
});

test('V4.1 原版零注册、零模组上下文与 sim-v4-0 哈希不变', () => {
  const vanilla = runtimeKnowledge({ loadedMods: [] });
  const skills = registerFarmersDelightSkills(createCompanionSkills(), {
    ...vanilla, modBridge: new ModBridgeClient(new InMemoryModBridge()),
  });
  registerFarmersDelightSkills(skills, env);
  assert(!skills.list().some(s => s.id.startsWith('fd_')));
  assert(!companionSkillCatalog(skills, '1.21.1').some(s => s.id.startsWith('fd_')));
  const context = buildDecisionContext({ ...vanilla, skills, state: emptyAgentState(), actions: { query: () => ({ status: 'not_ready' }) } });
  assert(!('modContext' in context));
  assert.equal(brainPromptManifest().hash, 'b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505');
});

test('V4.1 逐条模拟全部厨锅配方的原料、替代项和容器', async () => {
  for (const recipe of recipes('cooking')) {
    const stacks = recipe.ingredients.flatMap(i => {
      const name = tagRegistry.expandSpec('item', i.spec).find(n => !i.exclude || !tagRegistry.matchesItem(n, i.exclude));
      assert(name, recipe.recipeId!);
      return Array.from({ length: i.count }, () => ({ ...stack(name), role: i.role }));
    });
    const client = new ModBridgeClient(new InMemoryModBridge(undefined, stacks.map(({ item }) => stack(item))));
    let next = 0;
    for (const [index, input] of stacks.entries()) {
      await client.clickWindow({ windowId: 1, slot: index + 9 });
      await client.clickWindow({ windowId: 1, slot: input.role ? 7 : next++ });
    }
    const window = await client.inspectWindow();
    assert.deepEqual(window.slots[8].item, recipe.outputs[0], recipe.recipeId!);
    assert(window.slots.slice(0, 8).every(s => !s.item), recipe.recipeId!);
    await client.closeWindow(1);
  }
});

test('V4.1 逐条模拟全部切菜板加工与拆解，概率产物按可注入随机样本结算', async () => {
  const client = new ModBridgeClient(new InMemoryModBridge(undefined, undefined, () => 0));
  const use = (heldItem: string) => client.interactFace({ position, face: 'up', heldItem });
  for (const recipe of recipes('cutting')) {
    const source = tagRegistry.expandSpec('item', recipe.ingredients[0].spec)[0];
    const tool = tagRegistry.expandSpec('item', recipe.station.toolSpec!)[0];
    assert(source && tool, recipe.recipeId!);
    await use(source);
    const result = await use(tool);
    assert.deepEqual(result.spawnedDrops, recipe.outputs.map(({ item, count }) => ({ item, count })), recipe.recipeId!);
  }
});

test('V4.1 错误回执没有产物，即使服务端返回 RPC 成功也不能算切割成功', async t => {
  const { invoke } = await session(t, { intercept: async m => {
    if (m.method === 'world.interact_face' && m.params.heldItem === knife) {
      return { id: m.id, jsonrpc: '2.0', result: {
        blockBefore: { name: board, item: 'beef' }, blockAfter: { name: board, item: null },
        inventoryDelta: [], spawnedDrops: [stack('dirt')],
      } };
    }
  } });
  const task = await invoke('fd_cut_board', { input: '#c:foods/raw_beef' });
  assert.equal(task.state, 'failed');
  assert.match(task.lastResult!.error!.message, /CUT_OUTPUT_UNVERIFIED/);
});

test('V4.1 显式注入空模组桥时不挂载 FD，握手与快照不一致时拒绝启动', async t => {
  const empty = { loadedMods: [], tags: {}, items: {}, blocks: {}, entities: {}, recipes: [] };
  for (const inconsistent of [false, true]) {
    const h = fixture('1.21.1');
    h.actions.dispose();
    h.bot.username = 'SIMTest';
    const memory = new InMemoryModBridge(empty);
    const bridge = new ModBridgeClient({ async request(m, s) {
      if (inconsistent && m.method === 'bridge.handshake') {
        return { jsonrpc: '2.0', id: m.id, result: { loadedMods: ['farmersdelight'], protocolVersion: 1 } };
      }
      return memory.request(m, s);
    } });
    const runtime = new CompanionRuntime(h.bot, { modBridge: bridge, agent: { model: { complete: async () => '{}' }, simpleModel: false } });
    t.after(() => runtime.stop());
    if (inconsistent) await assert.rejects(runtime.ready!, /mod list changed/);
    else await runtime.ready;
    assert(!runtime.controller.skills.get('fd_cut_board'));
    assert.deepEqual(runtime.actions.observations.knowledge.loadedMods, []);
  }
});

test('V4.1 厨锅位置不会挤掉菜品配方，工作台成品不能走厨锅或冒充已学技能', async t => {
  const { runtime } = await session(t);
  const knowledge = runtime.actions.observations.knowledge;
  const state = emptyAgentState();
  state.recent.push({ player: 'alice', text: '厨锅、炉灶、切菜板就在你前面。做一盘农夫乐事烤鸡给我', at: 1 });
  const context = buildDecisionContext({ ...knowledge, state, actions: runtime.actions });
  const recipes = context.modRecipes as string[];
  assert.match(recipes[0], /烤鸡.*工作台.*craft_item.*roast_chicken_block.*洋葱/u);
  assert.equal(recipes.length, 1);
  const skill = (output: string) => ({ kind: 'skill', purpose: '制作', invocation: { id: 'fd_cook_pot', params: { output } } });
  const goal = farmersDecisionSchema.parse({
    kind: 'goal', mode: 'new', objective: '做烤鸡', assumptions: [], firstStep: skill(fd + 'roast_chicken_block'),
    criteria: [{ id: 'c', text: '制作烤鸡', checks: [{ kind: 'crafted_at_least', item: fd + 'roast_chicken_block', count: 1 }] }],
  });
  assert.match(stationProblem(goal, knowledge) ?? '', /FACT_CONFLICT.*craft_item/u);
  assert(goal.kind === 'goal');
  const withoutStep = { ...goal, firstStep: undefined };
  assert.match(stationProblem({ ...withoutStep, speech: '我去取料，再按配方下锅。' }, knowledge) ?? '', /工作台/u);
  assert.match(stationProblem({ ...withoutStep, objective: '在厨锅里做烤鸡' }, knowledge) ?? '', /工作台/u);
  assert.equal(stationProblem({ ...withoutStep, objective: '厨锅就在前面，做烤鸡不用厨锅' }, knowledge), undefined);
  assert.equal(stationProblem(farmersDecisionSchema.parse(skill(stew)), knowledge), undefined);
  const script = farmersDecisionSchema.parse({ kind: 'skill', purpose: '切肉', invocation: { id: 'run_script',
    params: { code: "await sim.interact(2, 64, 0); await sim.callSkill('fd_cut_board', {});" } } });
  assert.match(stationProblem(script, knowledge) ?? '', /FACT_CONFLICT.*fd_cut_board/u);
});

test('V4.1 切菜板参数错误准确反馈 input，首次执行和普通步骤均不误报技能未注册', async t => {
  const { runtime } = await session(t);
  const state = emptyAgentState();
  state.recent.push({ player: 'alice', text: '切牛肉做 farmersdelight:minced_beef', at: 2 });
  const context = buildDecisionContext({ ...runtime.actions.observations.knowledge, state, actions: runtime.actions });
  assert.match((context.modRecipes as string[])[0], /fd_cut_board.*"input":"(?:minecraft:)?beef"/u);
  const bad = { kind: 'skill', purpose: '切牛肉', invocation: { id: 'fd_cut_board', params: { item: 'beef' } } };
  for (const request of [bad, { kind: 'goal', mode: 'new', objective: '切牛肉', assumptions: [], firstStep: bad,
    criteria: [{ id: 'c', text: '牛肉馅', checks: [{ kind: 'inventory_at_least', item: fd + 'minced_beef', count: 2 }] }] }]) {
    const brain = new AgentBrain({ skills: runtime.controller.skills, model: { complete: async () => JSON.stringify(request) } });
    const { result } = await brain.infer('decision', {}, new AbortController().signal);
    assert(!result.ok);
    assert.match(result.correction, /"input"/u);
    assert.doesNotMatch(result.correction, /Invalid discriminator/u);
  }
});

test('V4.1 厨锅旧桥接关窗后等背包同步，取消期间仍占用原生租约', async t => {
  const { invoke, runtime, bot, requests } = await session(t);
  const entered = deferred<void>(), release = deferred<void>();
  bot._syncWindow = async () => { entered.resolve(); await release.promise; };
  const task = invoke('fd_cook_pot', { output: stew });
  await entered.promise;
  try {
    assert.equal(requests.at(-1)?.method, 'window.close');
    runtime.scheduler.cancel('fd-1');
    assert.equal((await task).state, 'cancelled');
    assert(runtime.actions.busy);
  } finally {
    release.resolve();
    await runtime.actions.executor.whenIdle();
  }
  assert(!runtime.actions.busy);
});
