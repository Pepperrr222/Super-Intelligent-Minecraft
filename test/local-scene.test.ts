import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Vec3 } from 'vec3';
import { fixture } from './fixtures.js';
import { inspectLocalGrid } from '../src/local-scene.js';
import { evaluateReconciliation } from '../src/agent-assessment.js';
import type { AgentEvent, AgentGoal } from '../src/agent-contract.js';
import { modelQuerySchema, querySchema } from '../src/schema.js';
import { companionSkillSchema, createCompanionSkills } from '../src/companion-skills.js';
import { ActionController } from '../src/controller.js';
import { availableOperations } from '../src/basic-operations.js';
import { AgentLoop } from '../src/agent-loop.js';
import { MemoryAgentStore } from '../src/agent-store.js';
import { ActionError, ActionExecutor } from '../src/executor.js';
import { TaskScheduler } from '../src/scheduler.js';
import { SkillRegistry } from '../src/skill-runtime.js';

type BlockDef = { name: string; props?: Record<string, unknown> };

function makeGridBot(
  blocks: Map<string, BlockDef>,
  pos = new Vec3(0.5, 64, 0.5),
  defaultGround = 'grass_block',
  unloaded?: (p: Vec3) => boolean,
) {
  const f = fixture('1.21.1');
  f.bot.entity.position = pos;
  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    const z = Math.floor(p.z);
    if (unloaded?.(new Vec3(x, y, z))) return null;
    const key = `${x},${y},${z}`;
    const def = blocks.get(key) ?? (y < 64 ? { name: defaultGround } : { name: 'air' });
    return {
      name: def.name,
      position: new Vec3(x, y, z),
      stateId: f.bot.registry.blocksByName[def.name]?.minStateId ?? 1,
      boundingBox: def.name === 'air' ? 'empty' : 'block',
      diggable: def.name !== 'air',
      getProperties: () => def.props ?? {},
    };
  };
  return f;
}

test('inspectLocalGrid captures obstacle properties, botFeet/Head, top-12 summary, and focusNeighbors', () => {
  const blocks = new Map<string, BlockDef>();
  blocks.set('0,64,0', { name: 'snow', props: { layers: 3 } });
  blocks.set('1,64,0', { name: 'oak_door', props: { open: false, half: 'lower', facing: 'west' } });
  blocks.set('0,65,1', { name: 'stone_slab', props: { type: 'top' } });
  blocks.set('-1,64,0', { name: 'water', props: { level: 0 } });
  blocks.set('1,63,0', { name: 'stone' });
  blocks.set('2,64,0', { name: 'cobblestone' });
  // Ensure >12 distinct block types to check blockSummary cap
  const extras = ['oak_log', 'spruce_log', 'dirt', 'sand', 'gravel', 'oak_planks', 'glass', 'bricks', 'andesite', 'diorite'];
  extras.forEach((name, idx) => {
    blocks.set(`-2,${64 + (idx % 2)},${idx - 2}`, { name });
  });

  const f = makeGridBot(
    blocks,
    new Vec3(0.4, 64, 0.7),
    'grass_block',
    p => p.x === 2 && p.y === 64 && p.z === 2,
  );
  try {
    const scene = inspectLocalGrid(f.bot, {
      radius: 2,
      yDown: 1,
      yUp: 1,
      focusPoint: { x: 1, y: 64, z: 0 },
    });
    assert.ok(scene);
    assert.deepEqual(scene.botFeet, { x: 0, y: 64, z: 0 });
    assert.equal(scene.botFeetBlock, 'snow(layers=3)');
    assert.equal(scene.botHeadBlock, 'air');
    assert.equal(scene.layers.length, 3);
    assert.equal(scene.layers[1]!.dy, 0);
    // Center cell (col 2, row 2) is '@'
    assert.equal(scene.layers[1]!.rows[2]![2], '@');
    assert.equal(scene.legend['?'], 'unloaded');
    assert.ok(Object.values(scene.legend).includes('oak_door(open=false,half=lower,facing=west)'));
    assert.ok(Object.values(scene.legend).includes('stone_slab(type=top)'));
    assert.ok(Object.values(scene.legend).includes('water(level=0)'));
    assert.ok(scene.blockSummary.length <= 12);
    assert.equal(scene.focusBlock, 'oak_door(open=false,half=lower,facing=west)');
    assert.equal(scene.focusNeighbors?.length, 6);
    const down = scene.focusNeighbors?.find(n => n.direction === 'down');
    const west = scene.focusNeighbors?.find(n => n.direction === 'west');
    const east = scene.focusNeighbors?.find(n => n.direction === 'east');
    assert.equal(down?.label, 'stone');
    assert.equal(west?.label, 'snow(layers=3)');
    assert.equal(east?.label, 'cobblestone');
  } finally {
    f.actions.dispose();
  }
});

test('Observations.query inspect_local_grid validates schemas, bounds, and reconciliation eligibility', () => {
  const blocks = new Map<string, BlockDef>([
    ['0,64,0', { name: 'snow', props: { layers: 2 } }],
    ['1,64,0', { name: 'stone' }],
  ]);
  const f = makeGridBot(blocks, new Vec3(0.5, 64, 0.5));
  try {
    const parsedModel = modelQuerySchema.parse({ type: 'inspect_local_grid', radius: 3, yDown: 2, yUp: 2 });
    const parsedQuery = querySchema.parse({ type: 'inspect_local_grid' });
    assert.equal(parsedModel.type, 'inspect_local_grid');
    assert.equal(parsedQuery.type, 'inspect_local_grid');

    const res = f.actions.query({ type: 'inspect_local_grid', radius: 2, yDown: 1, yUp: 1 });
    assert.equal(res.status, 'succeeded');
    assert.equal((res.data as any).botFeetBlock, 'snow(layers=2)');

    const outOfRange = f.actions.query({ type: 'inspect_local_grid', center: { x: 100, y: 64, z: 0 } });
    assert.equal(outOfRange.status, 'invalid');
    assert.equal(outOfRange.error, 'OUTSIDE_PERCEPTION');

    const goal: AgentGoal = {
      id: 'g-1',
      revision: 1,
      owner: 'Doctor_Pepper',
      originalRequest: '测试局部网格对账',
      messages: [{ id: 'm1', text: '测试局部网格对账', at: 1000 }],
      objective: '测试局部网格对账',
      criteria: [{ id: 'c1', text: '测试', unverifiable: true }],
      assumptions: [],
      remaining: [],
      status: 'reconciling',
      createdAt: 1000,
      deadline: 100_000,
      lastState: '',
      pendingBatch: { id: 'b-1', revision: 1, operations: [{ type: 'wait', durationMs: 1 }] },
      reconciliationFailures: 0,
      budget: { calls: 10, operations: 10, activeMs: 60_000 },
      noProgress: 0,
    };
    const events: AgentEvent[] = [
      { id: 'sub-1', at: 1500, goalId: 'g-1', revision: 1, kind: 'submitted', data: { id: 'b-1' } },
      { id: 'bat-1', at: 2000, goalId: 'g-1', revision: 1, kind: 'batch', data: { id: 'b-1', state: 'failed', stepResults: [] } },
      {
        id: 'ev-grid',
        at: 2100,
        goalId: 'g-1',
        revision: 1,
        kind: 'query',
        data: { query: { type: 'inspect_local_grid', radius: 3 }, result: res },
      },
    ];
    const rec = evaluateReconciliation({
      goal,
      events,
      evidenceIds: ['ev-grid'],
      controllerBusy: false,
    });
    assert.equal(rec.ok, true);
  } finally {
    f.actions.dispose();
  }
});

test('explore_for_resource enforces minHops before accepting nearby resource matches', async () => {
  const f = fixture('1.21.1');
  const nearStone = new Vec3(2, 64, 0);
  const farStone = new Vec3(18, 64, 0);
  f.bot.entity.position = new Vec3(0, 64, 0);
  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    let name = 'air';
    if ((x === nearStone.x && y === nearStone.y && z === nearStone.z)
      || (x === farStone.x && y === farStone.y && z === farStone.z)) {
      name = 'stone';
    } else if (y <= 63) {
      name = 'grass_block';
    }
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => ({}),
    };
  };
  f.bot.findBlocks = ({ matching, maxDistance }: any) => {
    const id = f.bot.registry.blocksByName.stone.id;
    if (!matching.includes(id)) return [];
    return [nearStone, farStone]
      .filter(pt => f.bot.entity.position.distanceTo(pt) <= maxDistance)
      .map(pt => pt.clone());
  };
  f.bot.pathfinder.goto = async (goal: any) => {
    f.bot.entity.position = new Vec3(goal.x, goal.y, goal.z);
  };

  try {
    const controller = new ActionController(f.actions, createCompanionSkills());
    const runExplore = (params: Record<string, unknown>) =>
      controller.execute({
        taskId: `explore-${randomUUID()}`,
        planRevision: 1,
        deadline: Date.now() + 20_000,
        step: {
          id: 'skill-0',
          actions: [],
          skill: companionSkillSchema.parse({ id: 'explore_for_resource', params }),
          operationPolicy: {
            maxActions: 12,
            allowed: availableOperations('1.21.1').filter(t => t !== 'say'),
          },
        },
      });

    // minHops=0 returns immediate match at hops=0
    const zeroHop = await runExplore({
      blocks: ['stone'], exposedOnly: true, stepDistance: 12, maxHops: 3, minHops: 0, searchRadius: 10,
    });
    assert.equal(zeroHop.status, 'ok');
    assert.equal((zeroHop.data as any).output.hops, 0);

    // minHops=1 must relocate at least 1 hop instead of returning hops=0
    f.bot.entity.position = new Vec3(0, 64, 0);
    const forcedMove = await runExplore({
      blocks: ['stone'], exposedOnly: true, stepDistance: 12, maxHops: 3, minHops: 1, searchRadius: 10,
    });
    assert.equal(forcedMove.status, 'ok');
    assert.ok((forcedMove.data as any).output.hops >= 1);
    assert.ok((forcedMove.data as any).output.exploredWaypoints.length >= 1);
  } finally {
    f.actions.dispose();
  }
});

test('AgentLoop injects failureScene on failed batch, clears on success, and prunes bloated old observations', async () => {
  const blocks = new Map<string, BlockDef>([
    ['0,64,0', { name: 'snow', props: { layers: 4 } }],
    ['1,64,0', { name: 'stone' }],
  ]);
  const f = makeGridBot(blocks, new Vec3(0.5, 64, 0.5));
  let attempt = 0;
  let sawFailureScene = false;
  let clearedAfterSuccess = false;
  let phase = 0;

  const engine = new ActionExecutor(async (action) => {
    if (action.type !== 'operate') throw new Error('unexpected');
    if (phase === 1) throw new Error('BLOCKED_BY_SNOW');
    return { operation: action.operation.type, evidence: 'client_observed', ...action.operation };
  });
  const actions = {
    execute: engine.execute.bind(engine),
    stop: engine.stop.bind(engine),
    get busy() { return engine.busy; },
    query: (q: any) => {
      if (q?.type === 'snapshot') {
        const res = f.actions.query(q);
        if (res.status === 'succeeded' && res.data && typeof res.data === 'object') {
          (res.data as any).surroundings = { bigPayload: 'x'.repeat(500) };
          (res.data as any).entities = [{ ref: 'e1', name: 'pig' }];
        }
        return res;
      }
      return f.actions.query(q);
    },
  };
  const registry = new SkillRegistry();
  const controller = new ActionController(actions, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  const store = new MemoryAgentStore();

  const llm = {
    async complete(input: any) {
      const p = JSON.parse(input.user);
      if (p.trigger === 'player_message') {
        if (p.message?.text === '现在怎样') {
          return JSON.stringify({ kind: 'respond', reply: '正常待命中' });
        }
        return JSON.stringify({
          kind: 'goal',
          mode: 'new',
          objective: '清理积雪并继续',
          criteria: [{ id: 'c1', text: '测试', unverifiable: true }],
          assumptions: [],
        });
      }
      attempt++;
      if (attempt === 1) {
        phase = 1;
        return JSON.stringify({
          kind: 'propose',
          purpose: '尝试第一步',
          operations: [{ type: 'wait', durationMs: 1 }],
        });
      }
      if (attempt === 2) {
        assert.ok(p.failureScene, 'expected failureScene after failed batch');
        assert.equal(p.failureScene.botFeetBlock, 'snow(layers=4)');
        sawFailureScene = true;
        if (p.goal.pendingBatch) {
          return JSON.stringify({
            kind: 'reconcile',
            evidenceIds: [p.freshEvidenceId ?? p.evidence.at(-1).id],
            explanation: '已核对失败状态',
          });
        }
        phase = 2;
        return JSON.stringify({
          kind: 'propose',
          purpose: '换策略观察周围',
          operations: [{ type: 'look', yaw: 0, pitch: 0 }],
        });
      }
      if (attempt === 3 && phase === 1) {
        phase = 2;
        return JSON.stringify({
          kind: 'propose',
          purpose: '换策略观察周围',
          operations: [{ type: 'look', yaw: 0, pitch: 0 }],
        });
      }
      assert.equal(p.failureScene, undefined, 'expected failureScene cleared after completed batch');
      clearedAfterSuccess = true;
      return JSON.stringify({
        kind: 'finish',
        assessment: {
          verdicts: [{
            criterionId: 'c1',
            verdict: 'met',
            evidenceIds: [p.freshEvidenceId ?? p.evidence.at(-1).id],
            explanation: '完成',
          }],
          omittedRequirements: [],
          summary: '完成',
        },
      });
    },
  };

  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: () => {} },
    actions,
    controller,
    scheduler,
    { owners: ['Doctor_Pepper'], director: llm, executor: llm, store },
  );

  try {
    await loop.handle({ id: randomUUID(), player: 'Doctor_Pepper', text: '清理积雪并继续', receivedAt: Date.now() });
    await loop.whenIdle();
    assert.equal(sawFailureScene, true);
    assert.equal(clearedAfterSuccess, true);

    // Seed >160 finished-goal events AND >12 observations on current goal to verify pruning & compaction
    const state = store.load();
    const currentGoalId = state.goal!.id;
    for (let i = 0; i < 165; i++) {
      state.events.unshift({
        id: `old-fin-${i}`,
        at: Date.now() - i * 1000,
        goalId: 'finished-goal',
        revision: 1,
        kind: 'observation',
        data: { status: 'succeeded', data: { surroundings: { huge: true }, entities: [{ id: i }] } },
      });
    }
    for (let i = 0; i < 14; i++) {
      state.events.push({
        id: `cur-obs-${i}`,
        at: Date.now() + i,
        goalId: currentGoalId,
        revision: 1,
        kind: 'observation',
        data: { status: 'succeeded', data: { surroundings: { seq: i }, entities: [{ id: i }] } },
      });
    }
    store.save(state);

    // Trigger record() + pruneStateEvents() while no active goal retains goalId=null observations
    const loop2 = new AgentLoop(
      { onMessage: () => () => {}, send: () => {} },
      actions,
      controller,
      scheduler,
      { owners: ['Doctor_Pepper'], director: llm, executor: llm, store },
    );
    await loop2.handle({ id: randomUUID(), player: 'Doctor_Pepper', text: '现在怎样', receivedAt: Date.now() });
    await loop2.whenIdle();
    loop2.stop();

    const pruned = store.load();
    const finishedCount = pruned.events.filter(e => e.goalId === 'finished-goal').length;
    assert.equal(finishedCount, 0, 'finished-goal events should be dropped when pruning');
    const obsEvents = pruned.events.filter(e => e.kind === 'observation');
    assert.ok(obsEvents.length > 10);
    const oldest = obsEvents[0]!.data as any;
    const newest = obsEvents.at(-1)!.data as any;
    assert.equal(oldest.data.surroundings, undefined);
    assert.deepEqual(oldest.data.entities, []);
    assert.ok(newest.data.surroundings !== undefined);
  } finally {
    loop.stop();
    f.actions.dispose();
  }
});

test('AgentLoop clears pendingBatch on non-mutating GOAL_NOT_REACHED failures and preserves noProgress across real reconcile', async () => {
  const f = makeGridBot(new Map(), new Vec3(0.5, 64, 0.5));
  let mode: 'nav_fail' | 'uncertain_fail' | 'succeed' = 'nav_fail';
  let noProgressBeforeReconcile = 0;
  let noProgressAfterReconcile = 0;

  const engine = new ActionExecutor(async (action) => {
    if (action.type !== 'operate') throw new Error('unexpected');
    if (mode === 'nav_fail') {
      throw new ActionError('GOAL_NOT_REACHED', '导航未到达目标');
    }
    if (mode === 'uncertain_fail') {
      throw new Error('INTERRUPTED_WRITE');
    }
    return { operation: action.operation.type, evidence: 'client_observed', ...action.operation };
  });
  const actions = {
    execute: engine.execute.bind(engine),
    stop: engine.stop.bind(engine),
    get busy() { return engine.busy; },
    query: (q: any) => f.actions.query(q),
  };
  const registry = new SkillRegistry();
  const controller = new ActionController(actions, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  const store = new MemoryAgentStore();
  let step = 0;

  const llm = {
    async complete(input: any) {
      const packed = JSON.parse(input.user);
      const p = packed.input ?? packed;
      if (p.trigger === 'player_message') {
        return JSON.stringify({
          kind: 'goal',
          mode: 'new',
          objective: '测试零写失败与对账计数',
          criteria: [{ id: 'c1', text: '完成', checks: [{ kind: 'health_at_least', health: 1 }] }],
          assumptions: [],
        });
      }
      step++;
      if (step === 1) {
        const reg = actions.query({ type: 'register_position', position: { x: 2, y: 64, z: 0 } }) as any;
        return JSON.stringify({
          kind: 'propose',
          purpose: '尝试导航失败',
          operations: [{ type: 'navigate', targetRef: reg.data.target.ref, range: 1 }],
        });
      }
      if (step === 2) {
        // Non-mutating navigate GOAL_NOT_REACHED must clear pendingBatch and stay active
        assert.equal(p.goal.pendingBatch, undefined);
        assert.equal(p.goal.status, 'active');
        mode = 'uncertain_fail';
        return JSON.stringify({
          kind: 'propose',
          purpose: '触发未知状态写失败',
          operations: [{ type: 'wait', durationMs: 1 }],
        });
      }
      if (step === 3) {
        // Uncertain failure MUST immediately set status='reconciling' and keep pendingBatch
        assert.ok(p.goal.pendingBatch);
        assert.equal(p.goal.status, 'reconciling');
        noProgressBeforeReconcile = p.goal.noProgress;
        return JSON.stringify({
          kind: 'reconcile',
          evidenceIds: [p.freshEvidenceId ?? p.evidence.at(-1).id],
          explanation: '已核对未确认操作',
        });
      }
      if (step === 4) {
        // Succeeding reconcile must not net-increment noProgress (undo the +1 from that turn, then +1 on this turn -> same value as step 3 + 0 net from reconcile)
        noProgressAfterReconcile = p.goal.noProgress;
        assert.equal(p.goal.pendingBatch, undefined);
        assert.equal(p.goal.status, 'active');
        mode = 'succeed';
        return JSON.stringify({
          kind: 'propose',
          purpose: '执行完成动作',
          operations: [{ type: 'wait', durationMs: 1 }],
        });
      }
      return JSON.stringify({
        kind: 'finish',
        assessment: {
          verdicts: [{
            criterionId: 'c1',
            verdict: 'met',
            evidenceIds: [p.freshEvidenceId ?? p.evidence.at(-1).id],
            explanation: '完成',
          }],
          omittedRequirements: [],
          summary: '完成',
        },
      });
    },
  };

  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: () => {} },
    actions,
    controller,
    scheduler,
    { owners: ['Doctor_Pepper'], director: llm, executor: llm, store },
  );

  try {
    await loop.handle({ id: randomUUID(), player: 'Doctor_Pepper', text: '开始测试', receivedAt: Date.now() });
    await loop.whenIdle();
    const snap = loop.snapshot;
    assert.equal(snap.goal?.status, 'completed');
    assert.equal(snap.events.some(e => e.kind === 'error' && (e.data as any)?.code === 'PENDING_BATCH'), false);
    assert.equal(noProgressAfterReconcile, noProgressBeforeReconcile);
  } finally {
    loop.stop();
    f.actions.dispose();
  }
});

test('AgentLoop no-progress pause names the failure that kept repeating', async () => {
  const f = makeGridBot(new Map(), new Vec3(0.5, 64, 0.5));
  const engine = new ActionExecutor(async () => { throw new ActionError('NO_PATH', '没有找到通往目标的路径', { reason: 'NO_PATH' }); });
  const actions = {
    execute: engine.execute.bind(engine), stop: engine.stop.bind(engine), get busy() { return engine.busy; },
    query: (q: any) => f.actions.query(q),
  };
  const registry = new SkillRegistry();
  const controller = new ActionController(actions, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  const sent: string[] = [];
  let step = 0;
  const llm = {
    async complete(input: any) {
      const parsed = JSON.parse(input.user);
      const p = parsed.input ?? parsed;
      if (p.trigger === 'player_message') {
        return JSON.stringify({ kind: 'goal', mode: 'new', objective: '测试暂停原因',
          criteria: [{ id: 'c1', text: '完成', checks: [{ kind: 'health_at_least', health: 1 }] }], assumptions: [] });
      }
      const reg = actions.query({ type: 'register_position', position: { x: 2, y: 64, z: 0 } }) as any;
      return JSON.stringify({ kind: 'propose', purpose: `第 ${++step} 次尝试`, operations: [{ type: 'navigate', targetRef: reg.data.target.ref, range: 1 }] });
    },
  };
  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: (_player: string, text: string) => { sent.push(text); } },
    actions, controller, scheduler,
    { owners: ['Doctor_Pepper'], director: llm, executor: llm, store: new MemoryAgentStore() },
  );
  try {
    await loop.handle({ id: randomUUID(), player: 'Doctor_Pepper', text: '开始测试', receivedAt: Date.now() });
    await loop.whenIdle();
    assert.equal(loop.snapshot.goal?.status, 'paused');
    const pause = sent.find(text => text.includes('连续尝试未产生有效进展'));
    assert.ok(pause, sent.join('\n'));
    assert.ok(pause.includes('没有找到通往目标的路径（NO_PATH）'), pause);
  } finally {
    loop.stop();
    f.actions.dispose();
  }
});
