import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, appendFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { Vec3 } from 'vec3';
import { AgentLoop, DIRECT_COMMAND_HELP, parseDirectCommand, type AgentLoopOptions } from '../src/agent-loop.js';
import { buildDecisionContext } from '../src/agent-context.js';
import { brainPromptManifest } from '../src/agent-brain.js';
import { FileAgentStore, MemoryAgentStore } from '../src/agent-store.js';
import { emptyAgentState } from '../src/agent-contract.js';
import { ActionController } from '../src/controller.js';
import { TaskScheduler } from '../src/scheduler.js';
import { SkillRegistry } from '../src/skill-runtime.js';
import { createCompanionSkills } from '../src/companion-skills.js';
import { ActionExecutor } from '../src/executor.js';
import type { BasicOperation } from '../src/schema.js';
import { basicOperationSchema } from '../src/schema.js';
import { fixture, tick } from './fixtures.js';
import { CompanionRuntime } from '../src/runtime.js';
import { handPrerequisite, stableFacts } from '../src/agent-preflight.js';
import { ContainerMemory } from '../src/resource-memory.js';
import { itemDetails } from '../src/observation.js';
import {stagePlanSchema} from '../src/stage-plan.js';

const verifiedRoute = () => ({...route(), criteria:[
  {id:'arrive',text:'到达玩家附近',checks:[{kind:'player_near',player:'alice',distance:2}]},
  {id:'wear',text:'胸甲穿在身上',checks:[{kind:'equipment_is',destination:'torso',item:'diamond_chestplate'}]},
]});
const route = (objective = '过来并穿上胸甲') => ({ kind: 'goal', mode: 'new', objective,
  criteria: [{ id: 'arrive', text: '到达玩家附近', unverifiable: true }, { id: 'wear', text: '胸甲穿在身上', unverifiable: true }], assumptions: [] });
const advance = (next: string) => ({ kind: 'advance', next, constraints: ['保持原要求'], expectedEvidence: ['当前实际状态'] });
const propose = (...operations: BasicOperation[]) => ({ kind: 'propose', purpose: '推进目标', operations });
const assess = (payload: any, met = true) => ({ verdicts: payload.criteria.map((c: any) => ({ criterionId: c.id,
  verdict: met ? 'met' : 'not_met', evidenceIds: [payload.evidence.at(-1).id], explanation: '依据客户端实际状态' })),
  omittedRequirements: [], summary: met ? '完整目标已完成。' : '还没有完成。' });
type Handler = (role: string, payload: any, signal?: AbortSignal) => unknown | Promise<unknown>;
async function pendingStore() {
  const store = new MemoryAgentStore();
  const h = harness(role => role === 'route' ? route() : { kind: 'blocked', reason: '准备恢复样本' }, { store });
  await h.message('制作工具'); await h.loop.whenIdle(); h.loop.stop();
  const state = store.load(); state.goal!.status = 'active';
  state.goal!.pendingBatch = { id: 'uncertain', revision: 1, operations: [{ type: 'wait', durationMs: 1 }] };
  state.events.push({ id: 'failed-batch-evidence', at: Date.now(), goalId: state.goal!.id, revision: 1, kind: 'batch',
    data: { id: 'uncertain', state: 'failed', stepResults: [] } });
  state.sequence++; store.save(state); return store;
}

test('preflight returns missing hand prerequisite to model, accepting an explicit equip-place correction', async () => {
  let proposals = 0;
  const h = harness((role, p) => {
    if (role === 'route') return route('放置工作台');
    if (role === 'director') return proposals >= 2 ? { kind: 'assess' } : advance('放工作台');
    if (role === 'executor') {
      proposals++;
      const place: BasicOperation = { type: 'place', targetRef: randomUUID(), item: 'crafting_table', face: 'up' };
      if (proposals === 1) return propose(place);
      assert.ok(p.results.some((r: any) => r.correction?.includes('equip')));
      return propose({ type: 'equip', item: 'crafting_table', destination: 'hand' }, place);
    }
    return assess(p);
  });
  await h.message('放工作台'); await h.loop.whenIdle();
  assert.deepEqual(h.operations.map(op => op.type), ['equip', 'place']);
  assert.equal(h.calls.filter(role => role === 'review').length, 0);
  assert.equal(h.loop.snapshot.goal?.status, 'waiting_player'); h.loop.stop();
});

test('hand preflight applies to any placeable item and invalidating hand operations', () => {
  const place: BasicOperation = { type: 'place_entity', targetRef: randomUUID(), item: 'oak_boat', face: 'up' };
  assert.equal(handPrerequisite([place], { heldItem: { name: 'oak_boat' } }), undefined);
  assert.ok(handPrerequisite([{ type: 'select_slot', slot: 2 }, place], { heldItem: { name: 'oak_boat' } }));
  assert.ok(handPrerequisite([{ type: 'equip', item: 'oak_boat', destination: 'off-hand' }, place], {}));
});

test('reconciliation accepts failed batch and historical context alongside fresh successful observation', async () => {
  const store = await pendingStore();
  const h = harness((role, p) => role === 'director' ? p.goal.pendingBatch
    ? { kind: 'reconcile', evidenceIds: ['failed-batch-evidence', p.evidence.at(-1).id], explanation: '对照失败批次和新观察核对' }
    : { kind: 'assess' } : assess(p), { store });
  h.loop.start(); await h.loop.whenIdle();
  assert.equal(h.loop.snapshot.goal?.status, 'waiting_player'); assert.equal(h.operations.length, 0); h.loop.stop();
});

test('reconciliation requires a fresh successful world observation and stops repeated protocol failures', async () => {
  const store = await pendingStore(); let tries = 0;
  const h = harness(() => {
    tries++;
    // Self-motion used to reset general noProgress and hide this loop.
    h.world.position.x++;
    return { kind: 'reconcile', evidenceIds: ['failed-batch-evidence'], explanation: '缺少新观察的错误对账' };
  }, { store });
  h.loop.start(); await h.loop.whenIdle();
  assert.equal(tries, 3); assert.equal(h.loop.snapshot.goal?.status, 'paused');
  assert.ok(h.loop.snapshot.goal?.pendingBatch); assert.equal(h.operations.length, 0);
  const error = h.loop.snapshot.events.filter(e => e.kind === 'error').at(-1)?.data as any;
  assert.ok(error.eligibleFreshEvidenceIds.length); h.loop.stop();
});

test('spent and expired task budget does not block inventory replies or explicit replacement', async () => {
  const store = await pendingStore(); const state = store.load();
  state.goal!.status = 'paused'; state.goal!.budget.calls = 0; state.goal!.deadline = Date.now() - 1;
  const oldId = state.goal!.id; state.sequence++; store.save(state);
  const h = harness((role, p) => {
    if (role === 'route') return p.message.text === '背包里有什么' ? { kind: 'respond', text: '背包有钻石胸甲。' } : { ...route('新目标'), mode: 'replace' };
    return { kind: 'blocked', reason: '新目标已进入主控' };
  }, { store });
  await h.message('背包里有什么'); await h.loop.whenIdle();
  assert.ok(h.sent.includes('背包有钻石胸甲。')); assert.equal(h.loop.snapshot.goal?.budget.calls, 0);
  assert.equal(h.loop.snapshot.goal?.id, oldId);
  await h.message('放弃旧任务改做新的'); await h.loop.whenIdle();
  assert.notEqual(h.loop.snapshot.goal?.id, oldId); assert.equal(h.loop.snapshot.goal?.originalRequest, '放弃旧任务改做新的'); h.loop.stop();
});

test('repeating a depleted task as amend renews a bounded window and preserves the goal without empty reconciliation',async()=>{
  const store=await pendingStore(),state=store.load();
  state.goal!.status='paused';state.goal!.budget={calls:0,operations:0,activeMs:0};state.goal!.deadline=Date.now()-1;
  state.goal!.pendingBatch=undefined;state.goal!.noProgress=8;const id=state.goal!.id,original=state.goal!.originalRequest;
  state.sequence++;store.save(state);
  let directed=false;
  const h=harness((role,p)=>{
    if(role==='route')return {...route('继续完整任务'),mode:'amend'};
    assert.equal(role,'director');directed=true;
    assert.equal(p.goal.id,id);assert.equal(p.goal.originalRequest,original);assert.equal(p.goal.status,'active');
    assert.equal(p.goal.budget.calls,5);assert.equal(p.goal.budget.operations,12);assert.ok(p.goal.deadline>Date.now());
    return {kind:'blocked',reason:'已到达新执行轮次'};
  },{store,maxCalls:6,maxOperations:12,activeMs:5000});
  await h.message('继续完整任务');await h.loop.whenIdle();assert.ok(directed);
  assert.equal(h.loop.snapshot.events.filter(e=>(e.data as any)?.reason==='execution_window_renewed').length,1);
  assert.equal(h.operations.length,0);h.loop.stop();
});

test('explicit resume renews depleted budget but retains uncertain operations and reconciles first',async()=>{
  const store=await pendingStore(),state=store.load();state.goal!.status='paused';state.goal!.budget.calls=0;
  state.sequence++;store.save(state);let checked=false;
  const h=harness((role,p)=>{
    assert.equal(role,'director');checked=true;assert.equal(p.goal.pendingBatch.id,'uncertain');
    assert.equal(p.goal.status,'reconciling');assert.equal(p.goal.budget.calls,5);
    return {kind:'blocked',reason:'必须先对账'};
  },{store,maxCalls:6});
  const message={id:'same-resume-id',player:'alice',text:'!继续',receivedAt:Date.now()};
  await h.loop.handle(message);await h.loop.whenIdle();assert.ok(checked);const calls=h.calls.length;
  await h.loop.handle(message);await h.loop.whenIdle();assert.equal(h.calls.length,calls);
  assert.equal(h.loop.snapshot.events.filter(e=>(e.data as any)?.reason==='execution_window_renewed').length,1);
  assert.equal(h.operations.length,0);h.loop.stop();
});

test('startup and world wakeups cannot refill execution budgets without a new player instruction',async()=>{
  const store=await pendingStore(),state=store.load();state.goal!.status='active';state.goal!.budget.calls=0;
  state.sequence++;store.save(state);let wake!:()=>void;
  const h=harness(()=>{throw new Error('no model budget');},{store,subscribeWorld:fn=>{wake=fn;return()=>{};}});
  h.loop.start();await h.loop.whenIdle();wake();await h.loop.whenIdle();
  assert.equal(h.loop.snapshot.goal!.budget.calls,0);assert.equal(h.calls.length,0);
  assert.equal(h.loop.snapshot.events.filter(e=>(e.data as any)?.reason==='execution_window_renewed').length,0);h.loop.stop();
});

test('resuming with remaining budget keeps the existing allowance and another owner cannot renew it',async()=>{
  const store=await pendingStore(),state=store.load();state.goal!.status='paused';state.goal!.budget.calls=9;
  state.sequence++;store.save(state);
  const h=harness(()=>({kind:'blocked',reason:'测试暂停'}),{store,owners:['alice','bob']});
  await h.message('!继续','bob');await h.loop.whenIdle();assert.equal(h.loop.snapshot.goal!.budget.calls,9);
  await h.message('!继续');await h.loop.whenIdle();assert.equal(h.loop.snapshot.goal!.budget.calls,8);
  assert.equal(h.loop.snapshot.events.filter(e=>(e.data as any)?.reason==='execution_window_renewed').length,0);h.loop.stop();
});

test('a self-contained new goal replaces a paused old goal and gets its own original request and allowance',async()=>{
  const store=await pendingStore(),state=store.load();state.goal!.status='paused';state.goal!.budget.calls=22;
  state.goal!.pendingBatch=undefined;state.goal!.originalRequest='挖20个圆石';const old=state.goal!.id;
  state.sequence++;store.save(state);
  const h=harness((role,p)=>{
    if(role==='route')return {kind:'goal',mode:'new',objective:'挖10个石头并做一把石镐',criteria:[{id:'mine',text:'挖10个石头',unverifiable:true},{id:'craft',text:'制作石镐',unverifiable:true}],assumptions:[]};
    assert.notEqual(p.goal.id,old);assert.equal(p.goal.originalRequest,'挖10个石头并做一把石镐');
    assert.equal(p.goal.budget.calls,59);assert.ok(!JSON.stringify(p.goal.criteria).includes('20'));
    return {kind:'blocked',reason:'新任务上下文已检查'};
  },{store});
  await h.message('挖10个石头并做一把石镐');await h.loop.whenIdle();
  assert.ok(!h.sent.some(s=>s.includes('请说明')));h.loop.stop();
});

test('an explicit amended instruction on a paused task gets a fresh window even with 22 calls left',async()=>{
  const store=await pendingStore(),state=store.load();state.goal!.status='paused';state.goal!.budget.calls=22;
  state.sequence++;store.save(state);
  const h=harness((role,p)=>{
    if(role==='route')return {...route('还要做石镐'),mode:'amend'};
    assert.equal(p.goal.budget.calls,59);assert.equal(p.goal.pendingBatch.id,'uncertain');
    return {kind:'blocked',reason:'仍须对账'};
  },{store});
  await h.message('还要做石镐'); await h.loop.whenIdle(); h.loop.stop();
});

test('splitting a checkable requirement into a bare criterion is rejected and corrected into one criterion', async () => {
  let routes = 0;
  const h = harness((role, _p) => {
    if (role === 'route') {
      routes++;
      if (routes === 1) return { kind: 'goal', mode: 'new', objective: '砍树并捡起来', criteria: [
        { id: 'chop_logs', text: '砍树获得云杉原木', checks: [{ kind: 'collected_at_least', item: 'spruce_log', count: 1 }] },
        { id: 'pickup_logs', text: '把砍下的云杉原木捡起来' },
      ], assumptions: [] };
      return { kind: 'goal', mode: 'new', objective: '砍树并捡起来', criteria: [
        { id: 'chop_logs', text: '砍树获得云杉原木并捡起', checks: [{ kind: 'collected_at_least', item: 'spruce_log', count: 1 }] },
      ], assumptions: [] };
    }
    return { kind: 'blocked', reason: 'schema 修正后进入正常执行' };
  });
  await h.message('砍树并捡起来'); await h.loop.whenIdle();
  const goal = h.loop.snapshot.goal!;
  assert.equal(routes, 2);
  assert.equal(goal.criteria.length, 1);
  assert.ok(goal.criteria.every((c: any) => Array.isArray(c.checks) && c.checks.length > 0));
  h.loop.stop();
});

test('stable query progress ignores renewed references and timestamps but preserves actual facts', () => {
  const a = { targets: [{ ref: 'old', position: { x: 1 }, name: 'stone', observedAt: 1, expiresAt: 2 }], timestamp: 1 };
  const b = { targets: [{ ref: 'new', position: { x: 1 }, name: 'stone', observedAt: 3, expiresAt: 4 }], timestamp: 3 };
  assert.deepEqual(stableFacts(a), stableFacts(b)); b.targets[0]!.name = 'air';
  assert.notDeepEqual(stableFacts(a), stableFacts(b));
});

function harness(handler: Handler, options: AgentLoopOptions = {}) {
  const sent: string[] = [], operations: BasicOperation[] = [], calls: string[] = [];
  const world = { position: { x: 0, y: 0, z: 0 }, inventory: [{ name: 'diamond_chestplate', count: 1 }],
    entities:[{username:'alice',position:{x:2,y:0,z:0}}], equipment: [] as any[], heldItem: null as any, version: '1.21.1', dimension: 'overworld', sessionId: 'sim-session' };
  let native: ((op: BasicOperation) => Promise<void>) | undefined;
  const engine = new ActionExecutor(async (action, ctx) => {
    assert.equal(action.type, 'operate'); if (action.type !== 'operate') throw new Error('unexpected action');
    const op = action.operation; operations.push(op);
    if (native) await native(op);
    ctx.check();
    if (op.type === 'navigate') world.position.x = 2;
    if (op.type === 'equip') {
      if (op.destination === 'hand') world.heldItem = { name: op.item, count: 1 };
      else world.equipment = [{ slot: 6, item: { name: op.item, count: 1 } }];
    }
    return { operation: op.type, evidence: 'client_observed', ...op };
  });
  const actions = { execute: engine.execute.bind(engine), stop: engine.stop.bind(engine), get busy() { return engine.busy; },
    query: (_q: unknown) => ({ status: 'succeeded', data: structuredClone(world) }) };
  const registry = new SkillRegistry();
  const controller = new ActionController(actions, registry), scheduler = new TaskScheduler(controller, undefined, registry);
  // Reuse the historical scenario scripts as a response builder, not as model calls.
  // The runtime MUST make only decision requests; calls counts actual complete() invocations.
  const llm = { async complete(input: any) {
    const role = input.system.match(/SIM_AGENT_ROLE=(\w+)/)[1]; assert.equal(role,'decision'); calls.push(role);
    const packed=JSON.parse(input.user), p=packed.input ?? packed;
    if(p.trigger==='player_message') return JSON.stringify(await handler('route',p,input.signal));
    const error=p.lastFailure?.data;
    const fixtureContext={...p,criteria:p.goal.criteria,originalRequest:p.goal.originalRequest,messages:p.goal.messages,
      currentRevision:p.goal.revision,results:error?[{correction:error.reason,...error}]:[]};
    let decision:any=await handler('director',fixtureContext,input.signal);
    if(decision.kind==='advance') decision=await handler('executor',{...fixtureContext,direction:decision},input.signal);
    if(decision.kind==='stage_done') decision=await handler('director',fixtureContext,input.signal);
    if(decision.kind==='assess') decision={kind:'finish',assessment:await handler('assessor',fixtureContext,input.signal)};
    if(decision.kind==='cannot_execute') decision={kind:'blocked',reason:decision.reason};
    return JSON.stringify(decision);
  } };
  const loop = new AgentLoop({ onMessage: () => () => {}, send: (_p, text) => { sent.push(text); } }, actions, controller, scheduler,
    { owners: ['alice'], director: llm, executor: llm, ...options });
  const message = (text: string, player = 'alice') => loop.handle({ id: randomUUID(), player, text, receivedAt: Date.now() });
  return { loop, sent, operations, calls, world, controller, scheduler, actions, message, setNative: (fn: typeof native) => { native = fn; } };
}
async function until(predicate: () => boolean) { for (let i = 0; i < 200; i++) { if (predicate()) return; await tick(); } throw new Error('wait failed'); }

test('V3 first player message includes fresh facts without execution catalogs', async () => {
  let routed = false;
  const h = harness((role, p) => {
    if (role !== 'route') throw new Error('ordinary reply must use only the routing decision');
    routed = true;
    assert.equal(p.message.text, '背包里有什么');
    assert.equal(p.goal, null);
    const observation = p.evidence.find((e: any) => e.kind === 'observation');
    assert.ok(observation, 'the pre-goal observation must not be filtered out');
    assert.equal(observation.data.status, 'succeeded');
    assert.equal(observation.data.data.version, '1.21.1');
    assert.equal(observation.data.data.dimension, 'overworld');
    assert.equal(observation.data.data.inventory[0].name, 'diamond_chestplate');
    assert.equal(p.catalog, undefined);
    assert.equal(p.queryContracts, undefined);
    assert.equal(p.skills, undefined);
    assert.equal(p.factLedger.inventory.diamond_chestplate, 1);
    return { kind: 'respond', text: '背包里有钻石胸甲。' };
  }, { capabilities: ['observe', 'navigate', 'wait'] });
  await h.message('背包里有什么'); await h.loop.whenIdle();
  assert.ok(routed);
  assert.deepEqual(h.calls, ['decision']);
  assert.equal(h.loop.snapshot.goal, null);
  assert.deepEqual(h.sent, ['背包里有钻石胸甲。']);
  h.loop.stop();
});

test('V2 pauses after nine consecutive read-only decisions without executing a write', async () => {
  let queries = 0;
  const h = harness((role) => {
    if (role === 'route') return route('观察周围并行动');
    // Keep changing self-position so the independent no-progress guard does
    // not mask the read-only loop this test is intended to exercise.
    h.world.position.x++;
    queries++;
    return { kind: 'query', query: { type: 'snapshot', radius: 8 } };
  });
  await h.message('观察周围并行动'); await h.loop.whenIdle();
  assert.equal(queries, 9);
  assert.equal(h.loop.snapshot.goal?.readOnlySteps, 9);
  assert.equal(h.loop.snapshot.goal?.status, 'paused');
  assert.equal(h.operations.length, 0);
  assert.ok(h.sent.some(text => text.includes('连续观察或等待')));
  h.loop.stop();
});

test('V2 look and wait decisions cannot reset the non-advancing loop guard', async () => {
  let decisions = 0;
  const h = harness((role) => {
    if (role === 'route') return route('观察周围并行动');
    h.world.position.x++;
    decisions++;
    if (decisions % 2 === 1) return { kind: 'query', query: { type: 'snapshot', radius: 8 } };
    return propose({ type: 'look', yaw: 0, pitch: 0 });
  });
  await h.message('观察周围并行动'); await h.loop.whenIdle();
  assert.equal(decisions, 9);
  assert.equal(h.loop.snapshot.goal?.readOnlySteps, 9);
  assert.equal(h.loop.snapshot.goal?.status, 'paused');
  assert.ok(h.operations.every(operation => operation.type === 'look'));
  assert.ok(h.sent.some(text => text.includes('连续观察或等待')));
  h.loop.stop();
});

test('V2 pauses after nine waits that never produce a world change', async () => {
  let waits = 0;
  const h = harness((role) => {
    if (role === 'route') return route('等待世界变化');
    waits++;
    return { kind: 'wait', reason: '等待变化', milliseconds: 100 };
  });
  await h.message('等待世界变化');
  for (let i = 0; i < 600 && h.loop.snapshot.goal?.status !== 'paused'; i++) await new Promise<void>(resolve => setTimeout(resolve, 2));
  await h.loop.whenIdle();
  assert.equal(waits, 9);
  assert.equal(h.loop.snapshot.goal?.readOnlySteps, 9);
  assert.equal(h.loop.snapshot.goal?.status, 'paused');
  assert.equal(h.operations.length, 0);
  h.loop.stop();
});

test('V2 pauses when repeated locomotion moves away from an unmet coordinate target', async () => {
  let decisions = 0;
  const h = harness((role) => {
    if (role === 'route') return { kind: 'goal', mode: 'new', objective: '走到坐标 100 0 0',
      criteria: [{ id: 'arrive', text: '到达坐标 100 0 0 一格以内', checks: [{ kind: 'position_near', position: { x: 100, y: 0, z: 0 }, dimension: 'overworld', distance: 1 }] }],
      assumptions: [] };
    decisions++;
    // Model self-motion changes the general world signature every turn. It must
    // not hide movement that increases the distance to the declared target.
    h.world.position.x -= 4;
    return propose({ type: 'move', controls: ['forward'], durationMs: 100 });
  });
  await h.message('走到坐标 100 0 0'); await h.loop.whenIdle();
  assert.equal(decisions, 7);
  assert.equal(h.operations.length, 6);
  assert.equal(h.loop.snapshot.goal?.positionProgress?.['arrive:0']?.stalls, 6);
  assert.equal(h.loop.snapshot.goal?.status, 'paused');
  assert.ok(h.sent.some(text => text.includes('连续移动未接近目标位置')));
  h.loop.stop();
});

test('V2 coordinate progress guard allows genuine approaches and fresh completion', async () => {
  let decisions = 0;
  const h = harness((role, p) => {
    if (role === 'route') return { kind: 'goal', mode: 'new', objective: '走到坐标 8 0 0',
      criteria: [{ id: 'arrive', text: '到达坐标 8 0 0 一格以内', checks: [{ kind: 'position_near', position: { x: 8, y: 0, z: 0 }, dimension: 'overworld', distance: 1 }] }],
      assumptions: [] };
    decisions++;
    h.world.position.x += 2;
    if (decisions <= 3) return propose({ type: 'move', controls: ['forward'], durationMs: 100 });
    return { kind: 'finish', assessment: assess({ criteria: p.goal.criteria, evidence: p.evidence }) };
  });
  await h.message('走到坐标 8 0 0'); await h.loop.whenIdle();
  assert.equal(decisions, 4);
  assert.equal(h.operations.length, 3);
  assert.equal(h.loop.snapshot.goal?.status, 'completed');
  assert.equal(h.loop.snapshot.goal?.positionProgress?.['arrive:0']?.stalls ?? 0, 0);
  h.loop.stop();
});

test('V2 stage locomotion obeys the same coordinate stall guard', async () => {
  const plan = stagePlanSchema.parse({ purpose: '连续移动验证坐标停滞守卫', entry: 'loop', maxOperations: 8, maxDurationMs: 10000, nodes: [
    { id: 'loop', kind: 'repeat', maxIterations: 8, body: 'action', next: 'done' },
    { id: 'action', kind: 'act', operation: { type: 'move', params: { controls: ['forward'], durationMs: 100 } }, bindings: [], next: 'loop' },
    { id: 'done', kind: 'end', outcome: 'stage_complete', reason: '移动阶段结束' },
  ] });
  const h = harness((role) => {
    if (role === 'route') return { kind: 'goal', mode: 'new', objective: '走到坐标 100 0 0',
      criteria: [{ id: 'arrive', text: '到达坐标 100 0 0 一格以内', checks: [{ kind: 'position_near', position: { x: 100, y: 0, z: 0 }, dimension: 'overworld', distance: 1 }] }],
      assumptions: [] };
    return { kind: 'plan', plan };
  });
  h.setNative(async operation => { if (operation.type === 'move') h.world.position.x -= 4; });
  await h.message('走到坐标 100 0 0'); await h.loop.whenIdle();
  assert.deepEqual(h.calls, ['decision', 'decision']);
  assert.equal(h.operations.length, 6);
  assert.equal(h.loop.snapshot.goal?.status, 'paused');
  assert.ok(h.sent.some(text => text.includes('连续移动未接近目标位置')));
  h.loop.stop();
});

test('V2 completes a multi-batch goal without skills or a second player command', async () => {
  let steps = 0;
  const h = harness((role, p) => {
    if (role === 'route') return verifiedRoute();
    if (role === 'director') return steps < 2 ? advance(steps === 0 ? '到玩家附近' : '穿胸甲') : { kind: 'assess' };
    if (role === 'executor') return ++steps === 1 ? propose({ type: 'navigate', targetRef: randomUUID(), range: 2 })
      : propose({ type: 'equip', item: 'diamond_chestplate', destination: 'torso' });
    if (role === 'assessor') { assert.equal(p.evidence.filter((e: any) => e.kind === 'batch').length, 2); return assess(p); }
    throw new Error(role);
  });
  await h.message('过来并穿上胸甲'); await h.loop.whenIdle();
  assert.equal(h.loop.snapshot.goal?.status, 'completed');
  assert.equal(h.loop.snapshot.goal?.originalRequest, '过来并穿上胸甲');
  assert.deepEqual(h.operations.map(op => op.type), ['navigate', 'equip']);
  assert.equal(h.controller.skills.list().length, 0);
  assert.ok(h.calls.every(role => role === 'decision'));
  h.loop.stop();
});

const twelveStepPlan=()=>stagePlanSchema.parse({purpose:'在同一阶段执行明确的十二步',entry:'loop',maxOperations:12,maxDurationMs:10000,nodes:[
  {id:'loop',kind:'repeat',maxIterations:12,body:'action',next:'done'},
  {id:'action',kind:'act',operation:{type:'wait',params:{durationMs:1}},bindings:[],next:'loop'},
  {id:'done',kind:'end',outcome:'stage_complete',reason:'阶段结束，需要主控验收完整要求'}]});
test('V2 stage executes twelve operations with one plan decision and no model handoffs',async()=>{
  let planned=false;const checkpoints:number[]=[];
  const store=new MemoryAgentStore(),save=store.save.bind(store);
  store.save=s=>{if(s.goal?.stage)checkpoints.push(s.goal.stage.operations);save(s);};
  const h=harness((role,p)=>{
    if(role==='route')return route('执行阶段');
    if(role==='director')return planned?{kind:'assess'}:advance('执行明确阶段');
    if(role==='executor'){planned=true;return {kind:'plan',plan:twelveStepPlan()};}
    assert.equal(p.evidenceIndex.filter((e:any)=>e.kind==='batch').length,12);return assess(p);
  },{store});
  await h.message('执行阶段');await h.loop.whenIdle();
  assert.equal(h.operations.length,12);assert.equal(h.calls.filter(r=>r==='review').length,0);
  assert.deepEqual(h.calls,['decision','decision','decision']);
  assert.equal(h.loop.snapshot.goal?.budget.calls,58);
  assert.equal(h.loop.snapshot.goal?.stage?.cursor,'done');assert.equal(h.loop.snapshot.goal?.stage?.status,'stage_complete');
  assert.equal(h.loop.snapshot.goal?.status,'waiting_player');assert.ok(checkpoints.includes(1)&&checkpoints.includes(12));h.loop.stop();
});
test('V2 interrupted persisted stage is surfaced for replanning after restart and never automatically replayed',async()=>{
  const store=await pendingStore(),s=store.load();s.goal!.pendingBatch=undefined;
  const plan=twelveStepPlan();s.goal!.stage={id:'old-stage',revision:s.goal!.revision,plan,cursor:'action',status:'running',
    deadline:Date.now()+10000,transitions:4,operations:2,outputs:{},counts:{loop:2},frames:{},pendingNode:'action'};
  s.sequence++;store.save(s);
  const h=harness((role,p)=>{
    assert.equal(role,'director');assert.equal(p.goal.stage.status,'interrupted');assert.equal(p.goal.stage.pendingNode,'action');
    return {kind:'blocked',reason:'先根据旧动作记录重新制定剩余方案'};
  },{store});h.loop.start();await h.loop.whenIdle();assert.equal(h.operations.length,0);h.loop.stop();
});
test('V2 cancellation inside a stage retains native lease and prevents the following iteration',async()=>{
  let release!:()=>void;
  const h=harness(role=>role==='route'?route():role==='director'?advance('阶段'):{kind:'plan',plan:twelveStepPlan()});
  h.setNative(async()=>{await new Promise<void>(r=>release=r);});
  const work=h.message('执行阶段');await until(()=>!!release);
  await h.message('!停止');assert.equal(h.controller.busy,true);assert.equal(h.operations.length,1);
  release();await work;await h.loop.whenIdle();assert.equal(h.operations.length,1);assert.equal(h.loop.snapshot.goal?.status,'cancelled');
  assert.equal(h.loop.snapshot.goal?.stage?.status,'interrupted');h.loop.stop();
});
test('V2 world events can interrupt a running guarded stage before the native action completes',async()=>{
  let release!:()=>void,wake!:()=>void,unsubscribed=false,planned=false;
  const plan=twelveStepPlan();plan.guards=[{kind:'health_at_least',health:8}];
  const h=harness(role=>role==='route'?route():role==='director'?(planned?{kind:'blocked',reason:'约束已失效'}:advance('受约束的阶段')):
    (planned=true,{kind:'plan',plan}),
    {subscribeWorld:fn=>{wake=fn;return()=>{unsubscribed=true;};}});
  (h.world as any).value=true;
  h.setNative(async()=>{await new Promise<void>(r=>release=r);});
  const work=h.message('执行阶段');await until(()=>!!release);
  (h.world as any).value=false;wake();assert.equal(h.controller.busy,true);
  release();await work;await h.loop.whenIdle();
  assert.equal(h.operations.length,1);assert.equal(h.loop.snapshot.goal?.stage?.status,'interrupted');
  assert.match(h.loop.snapshot.goal?.stage?.reason??'',/GUARD/);assert.ok(unsubscribed);h.loop.stop();
});

test('V2 continues a bounded stage without model reviews even when requestReview is true or parameters change',async()=>{
  let steps=0, finished=false;
  const h=harness((role,p)=>{
    if(role==='route') return verifiedRoute();
    if(role==='director') return finished?{kind:'assess'}:advance('移动并调整装备');
    if(role==='executor') {
      if(++steps===4) {finished=true;return {kind:'stage_done',summary:'阶段已完成'};}
      return {...propose(steps<=2?{type:'navigate',targetRef:randomUUID(),range:2}:{type:'equip',item:'diamond_chestplate',destination:'torso'}),
        continueStage:true,requestReview:true}; // Legacy field cannot restore the deleted review loop.
    }
    return assess(p);
  });
  await h.message('移动并穿胸甲');await h.loop.whenIdle();
  assert.equal(h.operations.length,3);assert.equal(h.calls.length,5);
  assert.equal(h.calls.filter(r=>r==='review').length,0);assert.equal(h.loop.snapshot.goal?.status,'completed');h.loop.stop();
});

test('V2 recipe preflight still returns a correction before any write',async()=>{
  let attempts=0;
  const h=harness((role,p)=>{
    if(role==='route')return route();
    if(role==='director')return attempts?{kind:'blocked',reason:'测试结束'}:advance('制作');
    if(role==='executor') {
      if(attempts++) {assert.ok(p.results.some((r:any)=>r.correction==='配方产物不匹配'));return {kind:'cannot_execute',reason:'重新查配方'};}
      return propose({type:'craft',item:'stick',count:4,recipeRef:'a'.repeat(64)});
    }
    throw new Error('不应调用复核或验收');
  },{validateOperations:()=> '配方产物不匹配'});
  await h.message('制作');await h.loop.whenIdle();assert.equal(h.operations.length,0);assert.ok(!h.calls.includes('review'));h.loop.stop();
});

test('V2 container memory is persisted immediately and restored before routing after restart',async()=>{
  const f=fixture('1.21.1'),store=new MemoryAgentStore();
  const memory=new ContainerMemory(f.bot,'test-world');
  const h=harness(()=>({kind:'blocked',reason:'test'}),{store,memory});
  memory.capture({x:1,y:0,z:0},{inventoryStart:1,slots:[{name:'oak_planks',count:8,metadata:0}]},itemDetails);
  assert.equal(store.load().resources!.containers[0]!.slots[0]!.count,8);h.loop.stop();await h.loop.whenIdle();
  const nextMemory=new ContainerMemory(f.bot,'test-world');
  const next=harness(()=>({kind:'blocked',reason:'test'}),{store,memory:nextMemory});
  assert.equal(nextMemory.query(['oak_planks']).containers[0]!.status,'historical');
  next.loop.stop();f.actions.dispose();
});

test('V2 final assessment can correct a semantic mistake after execution without restoring proposal review', async () => {
  let proposed = 0, assessed = 0;
  const h = harness((role, p) => {
    if (role === 'route') return {...route('穿胸甲'),criteria:[{id:'wear',text:'胸甲穿在身上',checks:[{kind:'equipment_is',destination:'torso',item:'diamond_chestplate'}]}]};
    if (role === 'director') return proposed === assessed ? advance('穿到胸甲槽') : { kind: 'assess' };
    if (role === 'executor') return propose({ type: 'equip', item: 'diamond_chestplate', destination: ++proposed === 1 ? 'hand' : 'torso' });
    assert.equal(role, 'assessor'); assessed++;
    return assess(p, h.world.equipment.length > 0);
  });
  await h.message('穿胸甲'); await h.loop.whenIdle();
  assert.deepEqual(h.operations.map(op => (op as any).destination), ['hand', 'torso']);
  assert.equal(assessed, 2); assert.ok(!h.calls.includes('review'));
  assert.equal(h.loop.snapshot.goal?.status, 'completed'); assert.equal(h.sent.some(t => t.includes('确认吗')), false);
  h.loop.stop();
});

test('V2 unmet natural-language assessment continues work; fabricated evidence cannot complete', async () => {
  let attempts = 0;
  const h = harness((role, p) => {
    if (role === 'route') return route();
    if (role === 'director') return attempts > 1 ? { kind: 'blocked', reason: '没有证据' } : { kind: 'assess' };
    if (role === 'assessor') { attempts++; const a = assess(p); a.verdicts[0].evidenceIds = ['invented']; return a; }
    throw new Error(role);
  });
  await h.message('完整要求'); await h.loop.whenIdle();
  assert.equal(attempts, 2); assert.equal(h.loop.snapshot.goal?.status, 'paused');
  assert.equal(h.sent.includes('完整目标已完成。'), false); h.loop.stop();
});

test('V2 stop invalidates an in-flight initial model response without resurrecting the request', async () => {
  let release!: (value: unknown) => void;
  const h = harness(() => new Promise(resolve => { release = resolve; }));
  const handling = h.message('执行任务'); await until(() => !!release);
  await h.message('!停'); release(route()); await handling; await h.loop.whenIdle();
  assert.equal(h.operations.length, 0); assert.equal(h.loop.snapshot.goal, null);
  assert.equal(h.calls.length, 1); h.loop.stop();
});

test('V2 stop during native work retains actuator lease and prevents remaining batch operations', async () => {
  let release!: () => void;
  const h = harness(role => role === 'route' ? route() : role === 'director' ? advance('穿戴') : propose({ type: 'equip', item: 'diamond_chestplate', destination: 'torso' }, { type: 'unequip', destination: 'torso' }));
  h.setNative(() => new Promise<void>(resolve => { release = resolve; }));
  await h.message('执行任务'); await until(() => !!release);
  await h.message('!停'); await h.loop.whenIdle();
  assert.equal(h.controller.busy, true); assert.equal(h.operations.length, 1);
  assert.equal(h.loop.snapshot.goal?.status, 'cancelled'); release(); await tick();
  assert.equal(h.controller.busy, false); h.loop.stop();
});

test('V2 storage failure at write intent prevents all game effects', async () => {
  class FailingStore extends MemoryAgentStore { override save(s: any) {
    if (s.events.at(-1)?.kind === 'submitted') throw new Error('disk full'); super.save(s);
  } }
  const h = harness(role => role === 'route' ? route() : role === 'director' ? advance('穿戴') : propose({ type: 'equip', item: 'diamond_chestplate', destination: 'torso' }), { store: new FailingStore() });
  await h.message('穿戴'); await h.loop.whenIdle(); assert.equal(h.operations.length, 0); h.loop.stop();
});

test('V2 recovery reconciles an uncertain write from new evidence and never replays it', async () => {
  const store = new MemoryAgentStore();
  const first = harness(role => role === 'route' ? {...route('穿戴'),criteria:[{id:'wear',text:'胸甲穿在身上',checks:[{kind:'equipment_is',destination:'torso',item:'diamond_chestplate'}]}]} : { kind: 'blocked', reason: '先暂停' }, { store });
  await first.message('穿戴'); await first.loop.whenIdle(); first.loop.stop();
  const state = store.load(); state.goal!.status = 'active';
  state.goal!.pendingBatch = { id: 'old-batch', revision: 1, operations: [{ type: 'equip', item: 'diamond_chestplate', destination: 'torso' }] };
  state.sequence++; store.save(state);
  const second = harness((role, p) => role === 'director' ? p.goal.pendingBatch
    ? { kind: 'reconcile', evidenceIds: [p.evidence.at(-1).id], explanation: '观察到胸甲槽已经穿戴，无需重复' }
    : { kind: 'assess' } : assess(p), { store });
  second.world.equipment = [{ slot: 6, item: { name: 'diamond_chestplate' } }];
  second.loop.start(); await second.loop.whenIdle();
  assert.equal(second.operations.length, 0); assert.equal(second.loop.snapshot.goal?.status, 'completed'); second.loop.stop();
});

test('V2 collection goal auto-completes only from program-recorded collect_items increments', async () => {
  const collectRoute = { kind: 'goal', mode: 'new', objective: '捡起附近的圆石',
    criteria: [{ id: 'pickup', text: '至少捡起4个圆石', checks: [{ kind: 'collected_at_least', item: 'cobblestone', count: 4 }] }], assumptions: [] };
  const seed = async (gained: number) => {
    const store = new MemoryAgentStore();
    const first = harness(role => role === 'route' ? collectRoute : { kind: 'blocked', reason: '先暂停' }, { store });
    await first.message('捡起附近的圆石'); await first.loop.whenIdle(); first.loop.stop();
    const state = store.load(); state.goal!.status = 'active';
    state.events.push({ id: 'collect-batch', at: Date.now(), goalId: state.goal!.id, revision: state.goal!.revision, kind: 'batch',
      data: { id: 'collect-batch', state: 'completed', stepResults: [{ status: 'ok', data: { item: 'cobblestone', mode: 'additional', gained } }] } });
    state.sequence++; store.save(state);
    const second = harness((role, p) => role === 'director' ? { kind: 'assess' } : assess(p), { store });
    second.loop.start(); await second.loop.whenIdle();
    const status = second.loop.snapshot.goal?.status; second.loop.stop(); return status;
  };
  assert.equal(await seed(4), 'completed');
  assert.notEqual(await seed(3), 'completed');
});

test('V2 collection ledger survives revisions, deduplicates batches and ignores crafted gains', async () => {
  const store = new MemoryAgentStore();
  const collectRoute = { kind: 'goal', mode: 'new', objective: '采集圆石',
    criteria: [{ id: 'pickup', text: '至少采集4个圆石', checks: [{ kind: 'collected_at_least', item: 'cobblestone', count: 4 }] }], assumptions: [] };
  const first = harness(role => role === 'route' ? collectRoute : { kind: 'blocked', reason: '准备采集样本' }, { store });
  await first.message('采集圆石'); await first.loop.whenIdle(); first.loop.stop();
  const state = store.load(); state.goal!.status = 'active'; state.goal!.revision = 2;
  delete state.goal!.collectionTotals; delete state.goal!.collectionBatches;
  const goalId = state.goal!.id;
  state.events.push(
    { id: 'collect-batch', at: Date.now(), goalId, revision: 1, kind: 'batch', data: { id: 'collect-batch', state: 'completed',
      stepResults: [{ status: 'ok', data: { item: 'cobblestone', mode: 'additional', gained: 2 } }],
      lastResult: { status: 'ok', data: { item: 'cobblestone', mode: 'additional', gained: 2 } } } },
    { id: 'duplicate-collect', at: Date.now(), goalId, revision: 1, kind: 'batch', data: { id: 'collect-batch', state: 'completed',
      stepResults: [{ status: 'ok', data: { item: 'cobblestone', mode: 'additional', gained: 2 } }] } },
    { id: 'craft-batch', at: Date.now(), goalId, revision: 2, kind: 'batch', data: { id: 'craft-batch', state: 'completed',
      stepResults: [{ status: 'ok', data: { operation: 'craft', item: 'cobblestone', gained: 99 }, partialEffects: [] }] } },
    { id: 'dig-batch', at: Date.now(), goalId, revision: 2, kind: 'batch', data: { id: 'dig-batch', state: 'completed',
      stepResults: [{ status: 'ok', data: { operation: 'dig' }, partialEffects: [{ status: 'succeeded', type: 'operate',
        data: { operation: 'dig', dropsCollected: false, collection: { source: 'dig', items: { cobblestone: 2 } } } }] }] } },
  );
  state.sequence++; store.save(state);
  const second = harness((role, p) => role === 'director' ? { kind: 'assess' } : assess(p), { store });
  second.loop.start();
  try {
    await second.loop.whenIdle();
    assert.equal(second.loop.snapshot.goal?.status, 'completed');
    assert.equal(second.loop.snapshot.goal?.collectionTotals?.cobblestone, 4);
    assert.equal(second.loop.snapshot.goal?.collectionBatches?.length, 3);
  } finally { second.loop.stop(); await second.loop.whenIdle(); }
});

test('V2 enforces a goal-wide model budget across planning and schema retries', async () => {
  const h = harness(role => role === 'route' ? route() : role === 'director' ? advance('检查') : { kind: 'not_a_real_operation' }, { maxCalls: 3 });
  await h.message('检查'); await h.loop.whenIdle();
  assert.equal(h.loop.snapshot.goal?.budget.calls, 1); assert.equal(h.loop.snapshot.goal?.status, 'paused');
  assert.equal(h.operations.length, 0); h.loop.stop();
});

test('V2 ordinary replies use one call and cannot mutate goal completion or submit actions', async () => {
  const store = await pendingStore(); const state = store.load();
  state.goal!.status = 'paused'; state.sequence++; store.save(state);
  const h = harness(role => { assert.equal(role, 'route'); return { kind: 'respond', text: '已经完成。' }; }, { store });
  await h.message('你只拿到了手上'); await h.loop.whenIdle();
  assert.equal(h.sent.includes('已经完成。'), true); assert.deepEqual(h.calls, ['decision']);
  assert.equal(h.loop.snapshot.goal?.status, 'paused'); assert.equal(h.operations.length, 0); h.loop.stop();
});

test('V2 journal survives incomplete tail, detects corruption and prevents concurrent ownership', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-v2-store-')), file = join(dir, 'agent.jsonl');
  try {
    const one = new FileAgentStore(file), state = emptyAgentState(); state.sequence = 1; one.save(state);
    assert.throws(() => new FileAgentStore(file), /IN_USE/); one.close();
    appendFileSync(file, '{incomplete');
    const two = new FileAgentStore(file); assert.equal(two.load().sequence, 1); two.close();
    assert.equal(readFileSync(file, 'utf8').endsWith('\n'), true);
    writeFileSync(file, readFileSync(file, 'utf8').replace('"previous":""', '"previous":"tampered"'));
    assert.throws(() => new FileAgentStore(file), /CORRUPT/);
  } finally { assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep)); rmSync(dir, { recursive: true, force: true }); }
});

test('V2 durable checkpoints preserve chain and load only current journal after rotation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-v2-checkpoint-')), file = join(dir, 'agent.jsonl');
  try {
    const store = new FileAgentStore(file), state = emptyAgentState();
    for (let i = 1; i <= 65; i++) { state.sequence = i; store.save(state); }
    store.close();
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1);
    assert.ok(readFileSync(`${file}.64.archive`, 'utf8').length > 0);
    const recovered = new FileAgentStore(file); assert.equal(recovered.load().sequence, 65); recovered.close();
  } finally { assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep)); rmSync(dir, { recursive: true, force: true }); }
});

test('V2 chat while waiting does not lose wakeup or remaining goal', async () => {
  let waits = 0;
  const h = harness((role, p) => {
    if (role === 'route') return p.message.text === '进度？' ? { kind: 'respond', text: '正在等待世界更新。' } : route();
    if (role === 'director') return waits++ === 0 ? { kind: 'wait', reason: '等待加工', milliseconds: 100 } : { kind: 'assess' };
    return assess(p);
  });
  await h.message('任务'); await h.loop.whenIdle();
  assert.equal(h.loop.snapshot.goal?.status, 'waiting_world');
  await h.message('进度？'); await h.loop.whenIdle();
  await new Promise(resolve => setTimeout(resolve, 130)); await h.loop.whenIdle();
  assert.equal(h.loop.snapshot.goal?.status, 'waiting_player');
  assert.equal(h.loop.snapshot.goal?.originalRequest, '任务'); h.loop.stop();
});

test('V2 clarification preserves the original request alongside the answer', async () => {
  const h = harness((role, p) => {
    if (role === 'route') return p.message.text === '把东西放箱子' ? { kind: 'ask', question: '哪个箱子？', reason: '多个箱子都可能是目标' } : route('存进右边箱子');
    return { kind: 'blocked', reason: '测试保存目标' };
  });
  await h.message('把东西放箱子'); await h.loop.whenIdle(); await h.message('右边'); await h.loop.whenIdle();
  assert.equal(h.loop.snapshot.goal?.originalRequest, '把东西放箱子');
  assert.deepEqual(h.loop.snapshot.goal?.messages.map(m => m.text), ['把东西放箱子', '右边']); h.loop.stop();
});

test('V2 amendments invalidate an executing old batch and keep pending effects for reconciliation', async () => {
  let release!: () => void;
  const h = harness((role, p) => {
    if (role === 'route') return p.message.text === '改为拿着' ? { ...route('拿在手上'), mode: 'amend' } : route();
    if (role === 'director') return p.goal.revision > 1 ? { kind: 'blocked', reason: '等候核对旧操作' } : advance('穿戴');
    return propose({ type: 'equip', item: 'diamond_chestplate', destination: 'torso' }, { type: 'unequip', destination: 'torso' });
  });
  h.setNative(() => new Promise<void>(resolve => { release = resolve; }));
  await h.message('穿上胸甲'); await until(() => !!release); await h.message('改为拿着');
  assert.equal(h.loop.snapshot.goal?.revision, 2); assert.equal(h.operations.length, 1);
  release(); await h.loop.whenIdle(); assert.equal(h.operations.length, 1);
  assert.ok(h.loop.snapshot.goal?.pendingBatch); assert.equal(h.loop.snapshot.goal?.originalRequest, '穿上胸甲'); h.loop.stop();
});

test('V2 validates every original criterion before accepting a completion report', async () => {
  let done = false;
  const h = harness((role, p) => {
    if (role === 'route') return route();
    if (role === 'director') return done ? { kind: 'blocked', reason: '还有遗漏' } : { kind: 'assess' };
    const result = assess(p); result.verdicts.pop(); done = true; return result;
  });
  await h.message('过来再穿戴'); await h.loop.whenIdle();
  assert.equal(h.loop.snapshot.goal?.status, 'paused'); assert.equal(h.sent.includes('完整目标已完成。'), false); h.loop.stop();
});

test('loaded coordinate targets remain rechecked, bounded by lifetime and never accepted as block targets', () => {
  const { actions, bot } = fixture('1.21.1');
  const other = fixture('1.21.1');
  const targets = actions.observations.targets as any;
  const originalNow = targets.now;
  let now = 1_000_000;
  targets.now = () => now;
  try {
    bot.blockAt = (p: Vec3) => ({ name: 'air', stateId: 0, position: p });
    const query = actions.query({ type: 'register_position', position: { x: 100, y: 0, z: 0 } });
    assert.equal(query.status, 'succeeded');
    const ref = (query.data as any).target.ref;
    assert.deepEqual(actions.observations.targets.resolve(ref, ['position']).position, { x: 100, y: 0, z: 0 });
    assert.throws(() => actions.observations.targets.resolve(ref, ['block']), /种类/);
    assert.throws(() => other.actions.observations.targets.resolve(ref, ['position']), /不属于当前 Bot/);
    bot.blockAt = () => null;
    assert.throws(() => actions.observations.targets.resolve(ref, ['position']), /卸载/);
    assert.match(String(actions.query({ type: 'register_position', position: { x: 100, y: 0, z: 0 } }).error),
      /POSITION_NOT_OBSERVED/);
    bot.blockAt = (p: Vec3) => ({ name: 'air', stateId: 0, position: p });
    bot.game.dimension = 'the_nether';
    assert.throws(() => actions.observations.targets.resolve(ref, ['position']), /维度或版本/);
    bot.game.dimension = 'overworld';
    now += 30_001;
    assert.throws(() => actions.observations.targets.resolve(ref, ['position']), /过期/);
  } finally { targets.now = originalNow; actions.dispose(); other.actions.dispose(); }
});

test('model operations require intent-bearing choices while native compatibility stays isolated', () => {
  for (const op of [{ type: 'equip', item: 'diamond_chestplate' }, { type: 'navigate', targetRef: randomUUID() },
    { type: 'use_item', durationMs: 1 }, { type: 'place', targetRef: randomUUID(), item: 'stone' }]) {
    assert.equal(basicOperationSchema.safeParse(op).success, false);
  }
});

test('observations expose decoded item drops and held equipment, with unknown metadata kept unknown', () => {
  const { bot, actions } = fixture('1.21.1');
  bot.heldItem = { name: 'diamond_chestplate', count: 1 };
  bot.entities[7] = { id: 7, name: 'item', position: new Vec3(1, 0, 0), getDroppedItem: () => ({ name: 'spruce_log', count: 2 }) };
  bot.entities[8] = { id: 8, name: 'item', position: new Vec3(2, 0, 0), getDroppedItem: () => { throw new Error('unknown'); } };
  const snapshot = actions.query({ type: 'snapshot' }).data as any;
  assert.equal(snapshot.heldItem.name, 'diamond_chestplate');
  assert.deepEqual(snapshot.entities.find((e: any) => e.id === 7).droppedItem, { known: true, name: 'spruce_log', count: 2 });
  assert.deepEqual(snapshot.entities.find((e: any) => e.id === 8).droppedItem, { known: false });
  const targets = actions.query({ type: 'observe_targets', entities: true }).data as any;
  assert.equal(targets.targets[0].droppedItem.name, 'spruce_log'); actions.dispose();
});

test('V2 runtime exposes only audited companion skills and cannot fall back to legacy skills', async () => {
  const { bot, actions } = fixture('1.21.1'); actions.dispose(); bot.chat = () => {}; bot.whisper = () => {};
  const runtime = new CompanionRuntime(bot, { owners: ['alice'], agent: { approvedPromptHash: brainPromptManifest().hash }, llm: { complete: async () => JSON.stringify({ kind: 'skill', skill: 'navigate_to', params: {} }) } });
  assert.ok(runtime.interaction instanceof AgentLoop);
  assert.deepEqual(
    runtime.controller.skills.list().map(s => s.id),
    ['approach_player', 'follow_player_for', 'collect_items', 'gather_wood', 'craft_item', 'store_items', 'fetch_items', 'smelt_items', 'deliver_to_player', 'mine_blocks', 'explore_for_resource', 'combat_engage', 'blueprint_manage', 'build_blueprint', 'run_script', 'run_learned_skill'],
  );
  await runtime.interaction.handle({ id: 'v2', player: 'alice', text: '捡木头', receivedAt: Date.now() });
  await runtime.interaction.whenIdle(); assert.equal(runtime.scheduler.list().length, 0); runtime.stop();
});

test('V2 survival reflex protects an idle bot through the single lease with zero model calls', async () => {
  let wake!: () => void;
  const h = harness(() => { throw new Error('reflex must not call the model'); },
    { subscribeWorld: fn => { wake = fn; return () => {}; }, survival: { pollMs: 0 } });
  h.loop.start();
  (h.world as any).health = 4;
  wake(); await h.loop.whenIdle();
  assert.deepEqual(h.operations.map(op => op.type), ['move']);
  assert.deepEqual((h.operations[0] as any).controls, ['back']);
  assert.equal(h.calls.length, 0);
  const reflex = h.loop.snapshot.events.find(e => e.kind === 'memory' && (e.data as any)?.reason === 'survival_reflex');
  assert.equal((reflex?.data as any)?.stimulus, 'low_health');
  assert.equal(h.loop.snapshot.goal, null);
  h.loop.stop();
});

test('V2 drowning reflex surfaces an idle bot without a model call', async () => {
  let wake!: () => void;
  const h = harness(() => { throw new Error('reflex must not call the model'); },
    { subscribeWorld: fn => { wake = fn; return () => {}; }, survival: { pollMs: 0 } });
  h.loop.start();
  (h.world as any).health = 20; (h.world as any).oxygen = 3;
  wake(); await h.loop.whenIdle();
  assert.deepEqual(h.operations.map(op => op.type), ['move']);
  assert.deepEqual((h.operations[0] as any).controls, ['jump']);
  const reflex = h.loop.snapshot.events.find(e => e.kind === 'memory' && (e.data as any)?.reason === 'survival_reflex');
  assert.equal((reflex?.data as any)?.stimulus, 'drowning');
  assert.equal((reflex?.data as any)?.triggerSnapshot.health, 20);
  assert.equal((reflex?.data as any)?.triggerSnapshot.oxygen, 3);
  assert.deepEqual((reflex?.data as any)?.triggerSnapshot.position, { x:0, y:0, z:0 });
  assert.equal(typeof (reflex?.data as any)?.triggerSnapshot.timestamp, 'number');
  assert.equal(h.calls.length, 0);
  h.loop.stop();
});

test('V2 hunger reflex equips the best food and consumes it without a model call', async () => {
  let wake!: () => void;
  const h = harness(() => { throw new Error('reflex must not call the model'); },
    { subscribeWorld: fn => { wake = fn; return () => {}; }, survival: { pollMs: 0 } });
  h.loop.start();
  (h.world as any).health = 20; (h.world as any).food = 8;
  (h.world as any).inventory = [{ name: 'apple', count: 2, food: true, foodPoints: 4 }, { name: 'bread', count: 3, food: true, foodPoints: 5 }];
  wake(); await h.loop.whenIdle();
  assert.deepEqual(h.operations.map(op => op.type), ['equip', 'consume']);
  assert.equal((h.operations[0] as any).item, 'bread');
  assert.equal(h.calls.length, 0);
  h.loop.stop();
});

test('V2 a survival stimulus preempts a running batch, retains the native lease and preserves the goal', async () => {
  let release!: () => void, wake!: () => void, gated = false, directed = 0;
  const h = harness((role) => {
    if (role === 'route') return route();
    if (role === 'director') return ++directed === 1 ? advance('穿戴') : { kind: 'blocked', reason: '反射后暂停核对' };
    return propose({ type: 'equip', item: 'diamond_chestplate', destination: 'torso' });
  }, { subscribeWorld: fn => { wake = fn; return () => {}; }, survival: { pollMs: 0 } });
  h.loop.start();
  (h.world as any).health = 20;
  h.setNative(async () => { if (!gated) { gated = true; await new Promise<void>(r => { release = r; }); } });
  const work = h.message('穿上胸甲');
  await until(() => !!release);
  assert.equal(h.controller.busy, true);
  (h.world as any).health = 3;
  wake();
  // Cancel-aware preemption never force-releases an in-flight native action.
  assert.equal(h.controller.busy, true);
  release();
  await work; await h.loop.whenIdle();
  assert.deepEqual(h.operations.map(op => op.type), ['equip', 'move']);
  const goal = h.loop.snapshot.goal;
  assert.ok(goal && goal.status !== 'cancelled');
  assert.ok(goal!.pendingBatch, 'interrupted goal write stays durable for reconciliation');
  const reflex = h.loop.snapshot.events.find(e => e.kind === 'memory' && (e.data as any)?.reason === 'survival_reflex');
  assert.equal((reflex?.data as any)?.stimulus, 'low_health');
  h.loop.stop();
});

async function reflexWaitingForLease() {
  let wake!: () => void, release!: () => void;
  const h = harness(() => { throw new Error('reflex must not call the model'); },
    { subscribeWorld: fn => { wake = fn; return () => {}; }, survival: { pollMs: 0 } });
  h.loop.start();
  let gated = false;
  h.setNative(async () => { if (!gated) { gated = true; await new Promise<void>(resolve => { release = resolve; }); } });
  const held = h.controller.execute({ taskId: 'manual-hold', planRevision: 1,
    step: { id: 'hold', actions: [{ type: 'operate', operation: { type: 'equip', item: 'diamond_chestplate', destination: 'torso' } }] } });
  await until(() => !!release);
  (h.world as any).health = 4; wake();
  await until(() => h.loop.snapshot.events.some(e => e.kind === 'memory' && (e.data as any)?.reason === 'survival_reflex'));
  assert.equal(h.controller.busy, true);
  return { h, release, held };
}

for (const command of ['!暂停', '!停止']) {
  test(`V2 ${command} invalidates a survival reflex waiting for the old native lease`, async () => {
    const { h, release, held } = await reflexWaitingForLease();
    try {
      await h.message(command); release(); await held; await h.loop.whenIdle();
      assert.deepEqual(h.operations.map(op => op.type), ['equip']);
      assert.equal(h.calls.length, 0); assert.equal(h.controller.busy, false);
    } finally { release(); h.loop.stop(); await h.loop.whenIdle(); }
  });
}

test('V2 resume does not invalidate a legitimate survival reflex waiting for the lease', async () => {
  const { h, release, held } = await reflexWaitingForLease();
  try {
    await h.message('!继续'); release(); await held; await h.loop.whenIdle();
    assert.deepEqual(h.operations.map(op => op.type), ['equip', 'move']);
    assert.equal(h.calls.length, 0); assert.equal(h.controller.busy, false);
  } finally { release(); h.loop.stop(); await h.loop.whenIdle(); }
});

test('V2 ignores stale low-oxygen readings on confirmed dry land and records water evidence when genuinely submerged', async () => {
  let wake!: () => void;
  const h = harness(() => { throw new Error('reflex must not call the model'); },
    { subscribeWorld: fn => { wake = fn; return () => {}; }, survival: { pollMs: 0 } });
  h.loop.start();
  (h.world as any).health = 20;
  (h.world as any).oxygen = 2;
  (h.world as any).inWater = false;
  (h.world as any).inLava = false;
  (h.world as any).headBlock = 'air';
  (h.world as any).feetBlock = 'air';
  wake(); await h.loop.whenIdle();
  assert.equal(h.operations.length, 0);

  (h.world as any).inWater = true;
  (h.world as any).headBlock = 'water';
  (h.world as any).feetBlock = 'water';
  wake(); await h.loop.whenIdle();
  assert.deepEqual(h.operations.map(op => op.type), ['move']);
  assert.deepEqual((h.operations[0] as any).controls, ['jump']);
  const reflex = h.loop.snapshot.events.find(e => e.kind === 'memory' && (e.data as any)?.reason === 'survival_reflex');
  assert.equal((reflex?.data as any)?.triggerSnapshot.inWater, true);
  assert.equal((reflex?.data as any)?.triggerSnapshot.headBlock, 'water');
  assert.equal((reflex?.data as any)?.triggerSnapshot.feetBlock, 'water');
  assert.equal((reflex?.data as any)?.triggerSnapshot.inLava, false);
  h.loop.stop();
});

test('V2 self_defense combat settle finishes consecutive swings during an active goal without burning mid-combat LLM calls, then resumes cleanly', async () => {
  let wake!: () => void;
  let release!: () => void;
  let gated = false;
  let swings = 0;
  let postCombatSteps = 0;
  const zombieRef = randomUUID();
  const h = harness((role, payload) => {
    if (role === 'route') return route();
    if (role === 'director') {
      if (swings === 0) return advance('穿戴');
      postCombatSteps++;
      // Must NOT be called while the zombie is still alive (swings < 2)!
      assert.equal(swings, 2, 'must wait for combat settle before resuming LLM reconciliation');
      return { kind: 'blocked', reason: '击退僵尸后已恢复对账' };
    }
    return propose({ type: 'equip', item: 'diamond_chestplate', destination: 'torso' });
  // Keep the self-defense settle window comfortably wider than the strike
  // cooldown. With a 30ms cooldown the settle deadline had only a 30ms margin,
  // so a single delayed timer under parallel test load let the loop resume the
  // LLM before the second swing and turned the count into 1 instead of 2.
  }, { subscribeWorld: fn => { wake = fn; return () => {}; }, survival: { pollMs: 0, selfDefenseCooldownMs: 500 } });

  h.loop.start();
  (h.world as any).health = 20;
  (h.world as any).inventory = [{ name: 'iron_sword', count: 1 }];
  h.setNative(async (op: any) => {
    if (!gated && op.type === 'equip' && op.item === 'diamond_chestplate') {
      gated = true;
      await new Promise<void>(r => { release = r; });
    }
    if (op.type === 'attack_once') {
      swings++;
      if (swings >= 2) {
        (h.world as any).combatThreat = null; // zombie killed on 2nd swing!
      }
    }
  });

  const work = h.message('穿上胸甲');
  await until(() => !!release);
  (h.world as any).combatThreat = {
    nearbyHostileCount: 1,
    hasExplosiveOrBoss: false,
    creeperClose: false,
    loneTarget: { ref: zombieRef, name: 'zombie', distance: 2.0, playerTooClose: false },
  };
  wake();
  release();
  await work;
  await h.loop.whenIdle();

  assert.equal(swings, 2, 'both self-defense swings should execute back-to-back');
  assert.equal(postCombatSteps, 1, 'LLM should only be called once after the zombie is defeated');
  h.loop.stop();
});

test('V2 unauthorized chat ignores refusal loops, other-player mentions, and rate-limits repeat rejections', async () => {
  const h = harness(() => { throw new Error('unauthorized messages must not call the model'); },
    { botName: 'SIMBot', owners: ['alice'], survival: false });
  h.loop.start();
  try {
    await h.message('@SIMBot 当前只接受已授权玩家的指令。', 'SIMCompanion');
    await h.message('@OtherPlayer 你好', 'stranger');
    assert.equal(h.sent.length, 0, 'must not ping-pong bot refusals or reply to messages addressed to another player');

    await h.message('帮我砍树', 'stranger');
    await h.message('再帮我挖矿', 'stranger');
    assert.equal(h.sent.length, 1, 'repeat unauthorized messages from same sender within 30s must be rate-limited');
    assert.equal(h.sent[0], '当前只接受已授权玩家的指令。');
  } finally {
    h.loop.stop();
  }
});

test('V2 player_message rejects uncommitted action promises in respond and passes conditional questions', async () => {
  let routeCalls = 0;
  let lastPayload: any;
  const h = harness((role, payload) => {
    if (role !== 'route') return { kind: 'blocked', reason: 'stop' };
    routeCalls++;
    lastPayload = payload;
    if (routeCalls === 1) {
      return { kind: 'respond', text: '好，我这就去捡旁边那块圆石并继续挖石头。' };
    }
    if (routeCalls === 2) {
      assert.ok(payload !== undefined);
      return { kind: 'goal', mode: 'new', objective: '去挖石头', criteria: [{ id: 's', text: '挖石头', unverifiable: true }], assumptions: [] };
    }
    if (routeCalls === 3) {
      return { kind: 'respond', text: '我在 16 格范围内看不到你，告诉我你的坐标，我马上过去。' };
    }
    if (routeCalls === 4) {
      return { kind: 'respond', text: '好，我把附魔书丢给你。' };
    }
    if (routeCalls === 5) {
      return { kind: 'goal', mode: 'new', objective: '把附魔书丢给玩家', criteria: [{ id: 'toss', text: '丢出附魔书', unverifiable: true }], assumptions: [] };
    }
    if (routeCalls === 6) {
      return { kind: 'respond', text: '我已经把附魔书丢给你了。' };
    }
    return { kind: 'respond', text: '要我把附魔书丢给你吗？' };
  }, { survival: false });

  try {
    await h.message('咱俩一起挖石头吧');
    assert.equal(routeCalls, 2, 'uncommitted action promise in respond must trigger correction re-decision');
    assert.equal(h.loop.snapshot.goal?.objective, '去挖石头');
    assert.ok(!h.sent.some(t => t.includes('我这就去捡旁边那块圆石')));

    await h.message('你过来找我');
    assert.equal(routeCalls, 3, 'conditional/question reply must pass without re-decision');
    assert.ok(h.sent.some(t => t.includes('告诉我你的坐标')));

    await h.message('把书给我');
    assert.equal(routeCalls, 5, '"好，我把附魔书丢给你。" must trigger correction re-decision');
    assert.equal(h.loop.snapshot.goal?.objective, '把附魔书丢给玩家');
    assert.ok(!h.sent.some(t => t.includes('好，我把附魔书丢给你。')));

    await h.message('刚才给了吗');
    assert.equal(routeCalls, 6, 'past completed reply must not trigger correction');
    assert.ok(h.sent.some(t => t.includes('我已经把附魔书丢给你了')));

    await h.message('怎么处理');
    assert.equal(routeCalls, 7, 'question reply must pass without correction');
    assert.ok(h.sent.some(t => t.includes('要我把附魔书丢给你吗')));
  } finally {
    h.loop.stop();
  }
});

test('V2 records durable goalHistory across completed/paused/cancelled goals and deduplicates rapid repeat replies', async () => {
  let stage = 0;
  let sawHistoryInContext: any;
  const h = harness((role, payload) => {
    if (role === 'route') {
      stage++;
      if (stage === 1) {
        return { kind: 'goal', mode: 'new', objective: '靠近玩家', criteria: [{ id: 'near', text: '到达玩家附近', checks: [{ kind: 'player_near', player: 'alice', distance: 2 }] }], assumptions: [] };
      }
      if (stage === 2) {
        return { kind: 'goal', mode: 'new', objective: '去挖黑曜石', criteria: [{ id: 'obs', text: '黑曜石', unverifiable: true }], assumptions: [] };
      }
      sawHistoryInContext = payload.goalHistory;
      return { kind: 'respond', text: '今天只完成了靠近玩家，挖黑曜石暂停了。' };
    }
    if (role === 'director') {
      if (payload.goal.objective === '靠近玩家') {
        const nearMet = (payload.world?.position?.x ?? h.world.position.x) >= 2;
        return nearMet ? { kind: 'assess' } : advance('走到玩家身边');
      }
      return { kind: 'blocked', reason: '没有钻石镐' };
    }
    if (role === 'executor') return propose({ type: 'navigate', targetRef: randomUUID(), range: 1 });
    return assess(payload, true);
  }, { survival: false });

  try {
    await h.message('过来');
    await h.loop.whenIdle();
    await h.message('去挖黑曜石');
    await h.loop.whenIdle();
    await h.message('今天干了啥？');
    await h.loop.whenIdle();

    assert.ok(Array.isArray(sawHistoryInContext));
    assert.equal(sawHistoryInContext.find((g: any) => g.objective === '靠近玩家')?.status, 'completed');
    assert.equal(sawHistoryInContext.find((g: any) => g.objective === '去挖黑曜石')?.status, 'paused');

    // Rapid duplicate reply dedup check (via private say)
    const beforeLen = h.sent.length;
    (h.loop as any).say('alice', '重复消息测试');
    (h.loop as any).say('alice', '重复消息测试');
    assert.equal(h.sent.length, beforeLen + 1);
  } finally {
    h.loop.stop();
  }
});

test('V2 skill budget insufficient warns model once to shrink scope, and resume after budget pause refills execution window', async () => {
  const store = await pendingStore();
  const state = store.load();
  state.goal!.status = 'active';
  state.goal!.pendingBatch = undefined;
  state.goal!.budget = { calls: 10, operations: 11, activeMs: 60_000 };
  state.sequence++;
  store.save(state);

  let step = 0;
  let sawInsufficientError = false;
  let renewedOps = 0;
  const h = harness((_role, p) => {
    step++;
    if (step <= 2) {
      if (step === 2 && p.lastFailure?.data?.code === 'SKILL_BUDGET_INSUFFICIENT') {
        sawInsufficientError = p.lastFailure.data.remainingOperations === 11;
      }
      return {
        kind: 'skill',
        purpose: '挖铁',
        invocation: { id: 'mine_blocks', params: { block: 'iron_ore', count: 3 } },
      };
    }
    renewedOps = p.goal.budget.operations;
    return { kind: 'blocked', reason: '已确认恢复满额度' };
  }, { store, skills: createCompanionSkills(), maxCalls: 20, maxOperations: 40, survival: false });

  try {
    h.loop.start();
    await until(() => h.loop.snapshot.goal?.status === 'paused');
    await h.loop.whenIdle();

    assert.equal(sawInsufficientError, true, 'first oversized skill must return SKILL_BUDGET_INSUFFICIENT instead of immediate pause');
    assert.ok(h.sent.some(s => s.includes('本轮动作额度不足以预留整个技能')));
    assert.equal(h.loop.snapshot.goal?.budget.operations, 11);

    await h.message('!继续');
    await h.loop.whenIdle();

    assert.equal(renewedOps, 40, 'resuming from a budget-shortage pause must refill operations even when remaining >= 4');
    assert.equal(
      h.loop.snapshot.events.filter(e => (e.data as any)?.reason === 'execution_window_renewed').length,
      1,
    );
  } finally {
    h.loop.stop();
  }
});

test('V2 STALE_AGENT_TURN aborted by reflex does not burn noProgress, and inCombat shields against low_health interrupt', async () => {
  let emitWorld: (() => void) | undefined;
  let inCombat = false;
  let directorCalls = 0;
  let nonUrgentReflexChecked = false;
  let abortedDecisionOnce = false;
  let notifyFirstEntered: (() => void) | undefined;
  const firstEntered = new Promise<void>(r => { notifyFirstEntered = r; });

  const h = harness(async (role, _p, signal) => {
    if (role === 'route') return route();
    if (role === 'director') {
      directorCalls++;
      if (directorCalls === 1) {
        notifyFirstEntered?.();
        await new Promise<void>((_, reject) => {
          signal?.addEventListener('abort', () => {
            abortedDecisionOnce = true;
            reject(new Error('ABORTED'));
          }, { once: true });
        });
      }
      if (directorCalls === 2) {
        // Clear lava, simulate active CombatEngine with low health (no lava/drowning) and ensure reflex does not interrupt
        Object.assign(h.world, {
          health: 4,
          inLava: false,
          onFire: false,
          combatThreat: { nearbyHostileCount: 1, hasExplosiveOrBoss: false, creeperClose: false, loneTarget: null },
        });
        inCombat = true;
        emitWorld?.();
        await tick();
        nonUrgentReflexChecked = true;
        inCombat = false;
        assert.equal(h.loop.snapshot.goal?.noProgress, 0, 'aborted turn must not increment goal.noProgress');
      }
      return { kind: 'blocked', reason: '测试完成' };
    }
    return { kind: 'blocked', reason: 'unexpected' };
  }, {
    survival: { pollMs: 0 },
    subscribeWorld: fn => { emitWorld = fn; return () => {}; },
  });
  Object.defineProperty(h.actions, 'inCombat', { get: () => inCombat });

  try {
    h.loop.start();
    await h.message('打怪');
    await firstEntered;
    Object.assign(h.world, { health: 2, inLava: true, inWater: false, oxygen: 20, safeRetreatDirections: { back: true } });
    emitWorld!();
    await h.loop.whenIdle();

    assert.equal(abortedDecisionOnce, true, 'first in-flight decision was aborted by urgent lava reflex');
    assert.equal(nonUrgentReflexChecked, true, 'second decision ran while inCombat suppressed low_health reflex');
    assert.ok(h.sent.some(s => s.includes('测试完成')), 'second decision cleanly reached blocked pause instead of noProgress exhaustion');
  } finally {
    h.loop.stop();
  }
});

test('V2 natural-language "继续" after completed goal routes through LLM with prior reply context instead of local control error', async () => {
  const store = new MemoryAgentStore();
  const state = emptyAgentState();
  const prevGoalId = randomUUID();
  state.goal = {
    id: prevGoalId,
    owner: 'alice',
    revision: 2,
    originalRequest: '把粗铁放进箱子',
    messages: [{ id: 'm0', text: '把粗铁放进箱子', at: Date.now() - 5000 }],
    objective: '把背包里的粗铁存进箱子',
    criteria: [{ id: 'stored', text: '粗铁已存箱', unverifiable: true }],
    assumptions: [],
    remaining: [],
    status: 'completed',
    createdAt: Date.now() - 5000,
    deadline: Date.now() + 60_000,
    budget: { calls: 10, operations: 20, activeMs: 60_000 },
    noProgress: 0,
    lastState: '',
    collectionTotals: {},
    collectionBatches: [],
  };
  state.events.push({
    id: randomUUID(),
    at: Date.now() - 1000,
    goalId: prevGoalId,
    revision: 2,
    kind: 'reply',
    data: { player: 'alice', text: '刚把背包里的34个粗铁全存进你指定的箱子了，现在我在箱子附近待命，需要我继续去挖铁吗？' },
  });
  state.sequence = 1;
  store.save(state);

  let seenContinuePayload: Record<string, any> | undefined;
  let routedSecondGoal = false;
  const h = harness((role, payload) => {
    if (role === 'route' && payload.message?.text === '继续') {
      seenContinuePayload = payload;
      routedSecondGoal = true;
      return {
        kind: 'goal',
        mode: 'new',
        objective: '继续去挖铁矿并存回箱子',
        criteria: [{ id: 'mine', text: '挖铁矿', unverifiable: true }],
        assumptions: [],
      };
    }
    return { kind: 'blocked', reason: '已按上下文语义创建新挖铁任务' };
  }, { store });

  try {
    await h.message('继续');
    await h.loop.whenIdle();

    assert.equal(routedSecondGoal, true, 'plain "继续" must reach LLM router instead of being intercepted locally');
    assert.equal(h.sent.some(s => s.includes('当前没有可继续或暂停的活动目标')), false);
    assert.ok(seenContinuePayload, 'route payload should be captured');
    assert.equal(seenContinuePayload!.trigger, 'player_message');
    const lastReplies = (seenContinuePayload!.lastEvents as any[])?.filter(e => e.kind === 'reply') ?? [];
    assert.ok(lastReplies.some(e => String(e.data?.text ?? '').includes('需要我继续去挖铁吗')), 'lastEvents should retain previous bot reply');
    assert.equal(h.loop.snapshot.goal?.objective, '继续去挖铁矿并存回箱子');
  } finally {
    h.loop.stop();
  }
});

test('V2 natural-language words and plain punctuation bypass direct command interception and go to LLM', async () => {
  const routedTexts: string[] = [];
  const h = harness((role, payload) => {
    if (role === 'route') {
      routedTexts.push(payload.message.text);
      return { kind: 'respond', text: `收到：${payload.message.text}` };
    }
    return { kind: 'blocked', reason: 'unexpected' };
  });

  const inputs = ['停', '暂停', '等一下', '不做了', '!!!', '!?'];
  try {
    for (const text of inputs) {
      assert.equal(parseDirectCommand(text), undefined);
      await h.message(text);
    }
    await h.loop.whenIdle();
    assert.deepEqual(routedTexts, inputs);
  } finally {
    h.loop.stop();
  }
});

test('V2 explicit halfwidth and fullwidth ! commands run locally without LLM and non-cancel commands do not interrupt active goals', async () => {
  let releaseNative!: () => void;
  const h = harness(
    role => (role === 'route' ? route('长时挖矿') : role === 'director' ? advance('挖矿') : propose({ type: 'equip', item: 'diamond_chestplate', destination: 'torso' })),
  );
  h.setNative(() => new Promise<void>(resolve => { releaseNative = resolve; }));

  try {
    await h.message('开始挖矿');
    await until(() => !!releaseNative);
    const callsBeforeCommands = h.calls.length;

    await h.message('!status');
    await h.message('！状态');
    await h.message('!help');
    await h.message('！帮助');
    await h.message('!unknowncmd');

    assert.equal(h.calls.length, callsBeforeCommands, 'status/help/unknown commands must not invoke LLM');
    assert.equal(h.loop.snapshot.goal?.status, 'active', 'non-cancel commands must not interrupt running goal');
    assert.ok(h.sent.some(s => s.includes('当前任务【执行中】：长时挖矿')));
    assert.ok(h.sent.some(s => s === DIRECT_COMMAND_HELP));
    assert.ok(h.sent.some(s => s.includes('未知指令：!unknowncmd')));

    await h.message('！暂停');
    releaseNative();
    await h.loop.whenIdle();
    assert.equal(h.calls.length, callsBeforeCommands, '！暂停 must not invoke LLM');
    assert.equal(h.loop.snapshot.goal?.status, 'paused');

    await h.message('!resume');
    await h.loop.whenIdle();
    assert.ok(h.calls.length > callsBeforeCommands, '!resume should resume execution cleanly');

    await h.message('！停');
    await h.loop.whenIdle();
    assert.equal(h.loop.snapshot.goal?.status, 'cancelled');

    const callsBeforeIdleStop = h.calls.length;
    await h.message('!stop');
    await h.message('!pause');
    await h.message('！继续');
    assert.equal(h.calls.length, callsBeforeIdleStop, 'explicit ! commands must run locally even when idle');
  } finally {
    releaseNative?.();
    h.loop.stop();
  }
});

test('V2 buildDecisionContext preserves goalId=null reply events in lastEvents when no goal is open', () => {
  const { actions } = fixture('1.21.1');
  try {
    const state = emptyAgentState();
    state.events.push(
      { id: 'msg-1', at: 1000, goalId: null, revision: 0, kind: 'message', data: { id: 'm1', player: 'alice', text: '去看看箱子' } },
      { id: 'rep-1', at: 2000, goalId: null, revision: 0, kind: 'reply', data: { player: 'alice', text: '箱子就在旁边，需要我继续去挖铁吗？' } },
    );
    const ctx = buildDecisionContext({ state, actions });
    const lastEvents = ctx.lastEvents as Array<{ id: string; kind: string }>;
    assert.ok(lastEvents.some(e => e.id === 'rep-1' && e.kind === 'reply'));
    assert.ok(lastEvents.some(e => e.id === 'msg-1' && e.kind === 'message'));
  } finally {
    actions.dispose();
  }
});
