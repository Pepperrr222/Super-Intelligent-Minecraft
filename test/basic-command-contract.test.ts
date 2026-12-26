import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { fixture, makeItem } from './fixtures.js';
import { CompanionRuntime } from '../src/runtime.js';
import { AgentLoop } from '../src/agent-loop.js';
import { brainPromptManifest } from '../src/agent-brain.js';
import { goalReceiptsFromEvents } from '../src/goal-receipts.js';
import { bindOperation } from '../src/operation-gateway.js';
import { verifyGoalCheck } from '../src/goal-verification.js';

const overworld = 'overworld';

test('loaded coordinate targets beyond observation radius can be registered and resolved for navigate', async () => {
  const f = fixture('1.21.1');
  try {
    const query = f.actions.query({ type: 'register_position', position: { x: 40, y: 64, z: 0 } });
    assert.equal(query.status, 'succeeded');
    const ref = (query.data as any).target.ref;
    assert.equal((query.data as any).scope, 'loaded_client_chunks');
    assert.equal((query.data as any).reachable, 'unknown');
    f.bot.entity.position = new Vec3(70, 64, 0);
    const action = bindOperation({ type: 'navigate', targetRef: ref, range: 2 }, f.actions.observations, f.bot);
    assert.deepEqual(action, { type: 'navigate', position: { x: 40, y: 64, z: 0 }, range: 2 });
  } finally { f.actions.dispose(); }
});

test('unloaded coordinate targets fail honestly instead of issuing an invented reference', () => {
  const f = fixture('1.21.1');
  try {
    f.bot.blockAt = () => null;
    const result = f.actions.query({ type: 'register_position', position: { x: 40, y: 64, z: 0 } });
    assert.equal(result.status, 'failed');
    assert.match(String((result as any).error), /POSITION_NOT_OBSERVED/);
  } finally { f.actions.dispose(); }
});

test('goal checks normalize common and canonical Minecraft dimension names', () => {
  const f = fixture('1.21.1');
  try {
    assert.equal(verifyGoalCheck({ kind: 'dimension_is', dimension: 'minecraft:overworld' }, f.actions).value, true);
    assert.equal(verifyGoalCheck({ kind: 'dimension_is', dimension: 'the_end' }, f.actions).value, false);
    const receipts = { follows: [], deposits: [{ item: 'oak_log', count: 2,
      position: { x: 10, y: 64, z: -20 }, dimension: 'minecraft:overworld' }] };
    assert.equal(verifyGoalCheck({ kind: 'container_deposited_at_least', item: 'oak_log', count: 2,
      position: { x: 10, y: 64, z: -20 }, dimension: 'overworld' }, f.actions, undefined, receipts).value, true);
  } finally { f.actions.dispose(); }
});

test('container deposit receipts require matching client inventory and container deltas', async () => {
  const f = fixture('1.21.1');
  try {
    f.slots[9] = makeItem('oak_log', 2);
    f.bot.entity.position = new Vec3(10, 64, -20);
    f.bot.blockAt = (p: Vec3) => ({ position: p, name: 'chest', stateId: 1, getProperties: () => ({}) });
    const w = f.window('chest');
    w.deposit = async (_type: number, _metadata: unknown, count: number) => {
      const source = w.slots[3];
      assert.equal(source?.name, 'oak_log'); assert.equal(source.count, count);
      w.slots[3] = null;
      const stored = Object.assign(Object.create(Object.getPrototypeOf(source)), source, { count, slot: 0 });
      w.slots[0] = stored;
    };
    f.bot.openContainer = async () => { f.bot.currentWindow = w; return w; };
    f.bot.currentWindow = null;
    const result = await f.actions.execute({ type: 'container_transfer', position: { x: 10, y: 64, z: -20 },
      direction: 'deposit', item: 'oak_log', count: 2 });
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    assert.deepEqual((result.data as any).transfer, { direction: 'deposit', item: 'oak_log', count: 2,
      position: { x: 10, y: 64, z: -20 }, dimension: overworld, inventoryDelta: -2,
      containerBefore: 0, containerAfter: 2, containerDelta: 2 });
    assert.equal(f.slots[9], null);
  } finally { f.actions.dispose(); }
});

test('container deposit cannot claim success when only inventory changed', async () => {
  const f = fixture('1.21.1');
  try {
    f.slots[9] = makeItem('oak_log', 2);
    f.bot.entity.position = new Vec3(10, 64, -20);
    const w = f.window('chest');
    w.deposit = async () => { w.slots[3] = null; };
    f.bot.openContainer = async () => { f.bot.currentWindow = w; return w; };
    f.bot.currentWindow = null;
    const result = await f.actions.execute({ type: 'container_transfer', position: { x: 10, y: 64, z: -20 },
      direction: 'deposit', item: 'oak_log', count: 2 });
    assert.equal(result.status, 'failed');
    assert.equal(result.error?.code, 'INVENTORY_MISMATCH');
    assert.equal((result.data as any)?.transfer, undefined);
  } finally { f.actions.dispose(); }
});

test('V2 coordinate command uses register_position then navigate and completes only after arrival', async () => {
  const f = fixture('1.21.1'); f.actions.dispose();
  f.bot.entities[1] = { id: 1, name: 'player', username: 'alice', position: new Vec3(2, 0, 0) };
  f.bot.pathfinder.goto = async (goal: any) => { f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  const kinds: string[] = []; let registeredRef = '';
  const runtime = new CompanionRuntime(f.bot, { owners: ['alice'],
    agent: { subscribeWorld: () => () => {}, approvedPromptHash: brainPromptManifest().hash }, llm: { complete: async request => {
      const p = JSON.parse(request.user);
      if (p.trigger === 'player_message') {
        kinds.push('goal');
        return JSON.stringify({ kind: 'goal', mode: 'new', objective: '去坐标 (8,64,0)',
          criteria: [{ id: 'arrive', text: '到达坐标 (8,64,0)', checks: [{ kind: 'position_near',
            position: { x: 8, y: 64, z: 0 }, dimension: overworld, distance: 1 }] }], assumptions: [] });
      }
      if (kinds.length === 1) {
        kinds.push('register');
        return JSON.stringify({ kind: 'query', query: { type: 'register_position', position: { x: 8, y: 64, z: 0 } } });
      }
      if (kinds.length === 2) {
        kinds.push('navigate');
        registeredRef = p.lastTool.data.result.data.target.ref;
        assert.ok(registeredRef);
        return JSON.stringify({ kind: 'propose', purpose: '寻路到已登记坐标', operations: [
          { type: 'navigate', targetRef: registeredRef, range: 1 }] });
      }
      kinds.push('finish');
      return JSON.stringify({ kind: 'finish', assessment: { verdicts: [{ criterionId: 'arrive', verdict: 'met',
        evidenceIds: [p.freshEvidenceId], explanation: '导航后已到达目标坐标' }], omittedRequirements: [], summary: '已到达' } });
    } } });
  try {
    await runtime.interaction.handle({ id: 'coordinate', text: '去坐标 (8,64,0)', player: 'alice', receivedAt: Date.now() });
    await (runtime.interaction as AgentLoop).whenIdle();
    const loop = runtime.interaction as AgentLoop;
    assert.deepEqual(kinds, ['goal', 'register', 'navigate', 'finish'], JSON.stringify({ goal: loop.snapshot.goal,
      evidence: loop.snapshot.events.filter(e => ['error', 'batch', 'submitted'].includes(e.kind)) }));
    assert.equal(loop.snapshot.goal?.status, 'completed');
    assert.equal(loop.snapshot.goal?.positionProgress?.['arrive:0']?.stalls ?? 0, 0);
  } finally { runtime.stop(); }
});

test('V2 timed-follow goal completes from the skill receipt without unverifiable criteria', async () => {
  const f = fixture('1.21.1'); f.actions.dispose();
  f.bot.entities[1] = { id: 1, name: 'player', username: 'alice', position: new Vec3(2, 0, 0) };
  f.bot.pathfinder.setGoal = () => {};
  let calls = 0;
  const runtime = new CompanionRuntime(f.bot, { owners: ['alice'],
    agent: { subscribeWorld: () => () => {}, approvedPromptHash: brainPromptManifest().hash }, llm: { complete: async request => {
      const p = JSON.parse(request.user); calls++;
      if (p.trigger === 'player_message') return JSON.stringify({ kind: 'goal', mode: 'new', objective: '跟随 alice 0.1 秒',
        criteria: [{ id: 'follow', text: '跟随 alice 0.1 秒', checks: [{ kind: 'followed_for', player: 'alice', durationMs: 100 }] }],
        assumptions: [] });
      if (calls === 2) return JSON.stringify({ kind: 'skill', purpose: '执行有界跟随', invocation: {
        id: 'follow_player_for', params: { player: 'alice', durationMs: 100 } } });
      return JSON.stringify({ kind: 'finish', assessment: { verdicts: [{ criterionId: 'follow', verdict: 'met',
        evidenceIds: [p.freshEvidenceId], explanation: '跟随区间回执已完成' }], omittedRequirements: [], summary: '跟随完成' } });
    } } });
  try {
    await runtime.interaction.handle({ id: 'follow', text: '跟随 alice 0.1 秒', player: 'alice', receivedAt: Date.now() });
    await (runtime.interaction as AgentLoop).whenIdle();
    assert.equal(calls, 3);
    const loop = runtime.interaction as AgentLoop;
    assert.equal(loop.snapshot.goal?.status, 'completed');
    assert.equal(loop.snapshot.goal?.assessment?.verdicts[0].verdict, 'met');
    assert.equal(runtime.scheduler.list()[0].stepResults?.[0].status, 'ok');
    const receipts = goalReceiptsFromEvents(loop.snapshot.events, loop.snapshot.goal!.id);
    assert.equal(receipts.follows.length, 1);
    assert.equal(receipts.follows[0].player, 'alice');
    assert.ok(receipts.follows[0].targetRef);
  } finally { runtime.stop(); }
});

test('V2 container deposit completes only from the bound program receipt', async () => {
  const f = fixture('1.21.1'); f.actions.dispose();
  const position = { x: 10, y: 64, z: -20 };
  f.slots[9] = makeItem('oak_log', 2);
  f.bot.entity.position = new Vec3(position.x, position.y, position.z);
  f.bot.entities[1] = { id: 1, name: 'player', username: 'alice', position: new Vec3(2, 0, 0) };
  f.bot.blockAt = (p: Vec3) => ({ position: p, name: 'chest', stateId: 1, getProperties: () => ({}) });
  const w = f.window('chest');
  w.deposit = async (_type: number, _metadata: unknown, count: number) => {
    const source = w.slots[3];
    assert.equal(source?.name, 'oak_log'); assert.equal(source.count, count);
    w.slots[3] = null;
    w.slots[0] = Object.assign(Object.create(Object.getPrototypeOf(source)), source, { count, slot: 0 });
  };
  f.bot.openContainer = async () => { f.bot.currentWindow = w; return w; };
  f.bot.currentWindow = null;
  let calls = 0;
  const runtime = new CompanionRuntime(f.bot, { owners: ['alice'],
    agent: { subscribeWorld: () => () => {}, approvedPromptHash: brainPromptManifest().hash }, llm: { complete: async request => {
      const p = JSON.parse(request.user); calls++;
      if (p.trigger === 'player_message') return JSON.stringify({ kind: 'goal', mode: 'new',
        objective: '把 2 个原木存入坐标 (10,64,-20) 的箱子', criteria: [{ id: 'deposit', text: '指定箱子收到 2 个原木',
          checks: [{ kind: 'container_deposited_at_least', item: 'oak_log', count: 2, position, dimension: 'minecraft:overworld' }] }],
        assumptions: [] });
      if (calls === 2) return JSON.stringify({ kind: 'query', query: { type: 'inspect_block', position } });
      if (calls === 3) {
        const ref = p.lastTool.data.result.data.ref;
        assert.ok(ref);
        return JSON.stringify({ kind: 'propose', purpose: '存入已观察的指定箱子', operations: [
          { type: 'container_transfer', targetRef: ref, direction: 'deposit', item: 'oak_log', count: 2 }] });
      }
      return JSON.stringify({ kind: 'finish', assessment: { verdicts: [{ criterionId: 'deposit', verdict: 'met',
        evidenceIds: [p.freshEvidenceId], explanation: '背包与指定容器窗口增量已对账' }], omittedRequirements: [], summary: '已存入' } });
    } } });
  try {
    await runtime.interaction.handle({ id: 'deposit', text: '把2个原木存到(10,64,-20)的箱子', player: 'alice', receivedAt: Date.now() });
    await (runtime.interaction as AgentLoop).whenIdle();
    const loop = runtime.interaction as AgentLoop;
    assert.equal(calls, 4, JSON.stringify(loop.snapshot.events.filter(e => ['error', 'batch'].includes(e.kind))));
    assert.equal(loop.snapshot.goal?.status, 'completed');
    const receipts = goalReceiptsFromEvents(loop.snapshot.events, loop.snapshot.goal!.id);
    assert.deepEqual(receipts.deposits, [{ item: 'oak_log', count: 2, position, dimension: overworld }]);
    assert.equal(f.slots[9], null);
  } finally { runtime.stop(); }
});
