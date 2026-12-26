import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  MAX_GOAL_QUEUE,
  MAX_PREEMPT_STACK,
  activeAndRetainedGoalIds,
  clearGoalBacklog,
  enqueueNextGoal,
  preemptCurrentGoal,
  promoteNextGoal,
  summarizeGoalBacklog,
} from '../src/goal-arbiter.js';
import {
  emptyAgentState,
  type AgentGoal,
  type AgentState,
} from '../src/agent-contract.js';
import { AgentLoop, type AgentLoopOptions } from '../src/agent-loop.js';
import { ActionController } from '../src/controller.js';
import { TaskScheduler } from '../src/scheduler.js';
import { SkillRegistry } from '../src/skill-runtime.js';
import { MemoryAgentStore } from '../src/agent-store.js';
import type { BasicOperation } from '../src/schema.js';

function makeGoal(id: string, objective: string, overrides: Partial<AgentGoal> = {}): AgentGoal {
  return {
    id,
    owner: 'alice',
    revision: 1,
    originalRequest: objective,
    messages: [{ id: `m-${id}`, text: objective, at: 1000 }],
    objective,
    criteria: [{ id: 'c1', text: objective, checks: [{ kind: 'inventory_at_least', item: 'oak_log', count: 1 }] }],
    assumptions: [],
    remaining: [objective],
    status: 'active',
    createdAt: 1000,
    deadline: Date.now() + 60_000,
    budget: { calls: 20, operations: 40, activeMs: 60_000 },
    noProgress: 0,
    lastState: '',
    collectionTotals: {},
    collectionBatches: [],
    ...overrides,
  };
}

function until(check: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - start > ms) return reject(new Error('TIMEOUT'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

type TestDecisionHandler = (payload: any) => unknown | Promise<unknown>;

function createV2Harness(handler: TestDecisionHandler, options: Partial<AgentLoopOptions> = {}) {
  const sent: Array<{ player: string; text: string }> = [];
  const operations: BasicOperation[] = [];
  const world: any = {
    version: '1.21.1',
    dimension: 'overworld',
    position: { x: 0, y: 64, z: 0 },
    health: 20,
    food: 20,
    oxygen: 20,
    inWater: false,
    inLava: false,
    headBlock: 'air',
    feetBlock: 'air',
    heldItem: null,
    equipment: { hand: null, 'off-hand': null, head: null, torso: null, legs: null, feet: null },
    inventory: [] as Array<{ name: string; count: number; food?: boolean; foodPoints?: number }>,
    entities: [{ id: 1, ref: randomUUID(), entityKind: 'player', name: 'alice', username: 'alice', position: { x: 1, y: 64, z: 0 } }],
    window: null,
  };

  let nativeHook: ((op: BasicOperation) => Promise<any> | any) | undefined;
  let actionsBusy = false;
  const actions: any = {
    get busy() { return actionsBusy; },
    stop() {},
    query(query: any) {
      if (query.type === 'snapshot') return { status: 'succeeded', data: structuredClone(world) };
      if (query.type === 'observe_inventory') return { status: 'succeeded', data: { items: structuredClone(world.inventory) } };
      if (query.type === 'container_memory') return { status: 'succeeded', data: { containers: [] } };
      if (query.type === 'verify') {
        const c = query.condition;
        if (c.kind === 'inventory_at_least') {
          const total = world.inventory.filter((i: any) => i.name === c.item).reduce((s: number, i: any) => s + i.count, 0);
          return { status: 'succeeded', data: { value: total >= c.count, observed: total } };
        }
        if (c.kind === 'player_near') {
          const p = world.entities.find((e: any) => e.username === c.player);
          if (!p) return { status: 'succeeded', data: { value: false } };
          const d = Math.hypot(p.position.x - world.position.x, p.position.y - world.position.y, p.position.z - world.position.z);
          return { status: 'succeeded', data: { value: d <= c.distance, observed: d } };
        }
        return { status: 'succeeded', data: { value: true } };
      }
      return { status: 'succeeded', data: {} };
    },
    async execute(action: any, _opts: any) {
      const op: BasicOperation = action.operation;
      operations.push(op);
      actionsBusy = true;
      try {
        const data = nativeHook ? await nativeHook(op) : { ok: true };
        return {
          action: 'operate',
          status: 'succeeded',
          evidence: 'api_complete',
          data: data ?? { ok: true },
          startedAt: Date.now(),
          finishedAt: Date.now(),
        };
      } finally {
        actionsBusy = false;
      }
    },
  };

  const controller = new ActionController(actions, new SkillRegistry());
  const scheduler = new TaskScheduler(controller);
  const listeners: Array<(m: any) => void> = [];
  const transport = {
    onMessage: (fn: (m: any) => void) => { listeners.push(fn); return () => {}; },
    send: (player: string, text: string) => { sent.push({ player, text }); },
  };
  const calls: any[] = [];
  const model = {
    async complete(req: any) {
      const parsed = JSON.parse(req.user);
      const payload = parsed.input ?? parsed;
      calls.push(payload);
      const out = await handler(payload);
      return JSON.stringify(out);
    },
  };
  const store = options.store ?? new MemoryAgentStore();
  const loop = new AgentLoop(transport, actions, controller, scheduler, {
    owners: ['alice'],
    model,
    store,
    validateOperations: () => undefined,
    survival: false,
    ...options,
  });

  let seq = 0;
  return {
    loop,
    world,
    sent,
    operations,
    calls,
    controller,
    scheduler,
    store,
    setNative(fn?: (op: BasicOperation) => Promise<any> | any) { nativeHook = fn; },
    async message(text: string, player = 'alice') {
      await loop.handle({ id: `msg-${++seq}`, player, text, receivedAt: Date.now() });
    },
  };
}

// ---------------------------------------------------------------------------
// Pure GoalArbiter unit tests
// ---------------------------------------------------------------------------

test('GoalArbiter preempts active goal, interrupts running stage, and enforces stack limit', () => {
  const state: AgentState = emptyAgentState();
  const g1 = makeGoal('g1', '砍 10 个木头', {
    collectionTotals: { oak_log: 4 },
    stage: {
      id: 'st1', revision: 1,
      plan: { purpose: 'gather', entry: 'n1', maxDurationMs: 10_000, maxOperations: 10, guards: [], nodes: [{ id: 'n1', kind: 'end', outcome: 'stage_complete', reason: 'ok' }] },
      cursor: 'n1', status: 'running', deadline: Date.now() + 10_000, transitions: 0, operations: 0, outputs: {}, counts: {}, frames: {},
    },
  });
  state.goal = g1;

  const g2 = makeGoal('g2', '临时给玩家扔一块面包');
  const res = preemptCurrentGoal(state, g2);
  assert.equal(res.ok, true);
  assert.equal(res.suspended?.id, 'g1');
  assert.equal(state.goal?.id, 'g2');
  assert.equal(state.goalStack?.length, 1);
  assert.equal(state.goalStack![0].status, 'preempted');
  assert.equal(state.goalStack![0].stage?.status, 'interrupted');
  assert.deepEqual(state.goalStack![0].collectionTotals, { oak_log: 4 });

  // Fill remaining stack slots up to MAX_PREEMPT_STACK
  for (let i = 0; i < MAX_PREEMPT_STACK - 1; i++) {
    const r = preemptCurrentGoal(state, makeGoal(`extra-${i}`, `插队-${i}`));
    assert.equal(r.ok, true);
  }
  assert.equal(state.goalStack?.length, MAX_PREEMPT_STACK);
  const overflow = preemptCurrentGoal(state, makeGoal('overflow', '超出上限'));
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, 'GOAL_STACK_FULL');
});

test('GoalArbiter enqueues FIFO when busy, starts immediately when idle, and promotes stack before queue', () => {
  const state: AgentState = emptyAgentState();
  const first = enqueueNextGoal(state, makeGoal('g1', '任务 1'));
  assert.equal(first.ok, true);
  assert.equal(first.queued, false);
  assert.equal(state.goal?.id, 'g1');

  const q1 = enqueueNextGoal(state, makeGoal('q1', '待办 1'));
  assert.equal(q1.ok, true);
  assert.equal(q1.queued, true);
  assert.equal(q1.position, 1);

  const q2 = enqueueNextGoal(state, makeGoal('q2', '待办 2'));
  assert.equal(q2.ok, true);
  assert.equal(q2.position, 2);

  // Preempt g1 with pendingBatch -> stack has g1, queue has [q1, q2]
  state.goal!.pendingBatch = { id: 'b-pending', revision: 1, operations: [{ type: 'wait', durationMs: 1 }] };
  const p = preemptCurrentGoal(state, makeGoal('p1', '紧急插队'));
  assert.equal(p.ok, true);

  const summary = summarizeGoalBacklog(state);
  assert.ok(summary);
  assert.equal(summary.preempted.length, 1);
  assert.equal(summary.preempted[0].hasPendingBatch, true);
  assert.deepEqual(summary.queued.map(q => q.id), ['q1', 'q2']);
  assert.deepEqual([...activeAndRetainedGoalIds(state)].sort(), ['g1', 'p1', 'q1', 'q2']);

  // Promote 1: LIFO stack comes first; pendingBatch forces reconciling
  const r1 = promoteNextGoal(state);
  assert.equal(r1?.source, 'stack');
  assert.equal(r1?.goal.id, 'g1');
  assert.equal(r1?.goal.status, 'reconciling');

  // Promote 2 & 3: FIFO queue
  const r2 = promoteNextGoal(state);
  assert.equal(r2?.source, 'queue');
  assert.equal(r2?.goal.id, 'q1');
  assert.equal(r2?.goal.status, 'active');

  const r3 = promoteNextGoal(state);
  assert.equal(r3?.source, 'queue');
  assert.equal(r3?.goal.id, 'q2');

  assert.equal(promoteNextGoal(state), undefined);
  assert.equal(summarizeGoalBacklog(state), undefined);

  // Enforce MAX_GOAL_QUEUE
  for (let i = 0; i < MAX_GOAL_QUEUE; i++) {
    assert.equal(enqueueNextGoal(state, makeGoal(`lim-${i}`, `队列-${i}`)).ok, true);
  }
  const full = enqueueNextGoal(state, makeGoal('lim-overflow', '超队'));
  assert.equal(full.ok, false);
  assert.equal(full.code, 'GOAL_QUEUE_FULL');

  const cleared = clearGoalBacklog(state);
  assert.equal(cleared.clearedQueued, MAX_GOAL_QUEUE);
  assert.equal(state.goalQueue?.length, 0);
});

// ---------------------------------------------------------------------------
// End-to-end V2 AgentLoop integration tests for P-B
// ---------------------------------------------------------------------------

test('V2 preempt suspends active goal with progress, finishes urgent goal, then auto-resumes and finishes original goal', async () => {
  let stepA = 0;
  let preemptedOnce = false;
  const h = createV2Harness(async (p) => {
    if (p.trigger === 'player_message') {
      if (p.message.text === '帮我收集 2 个木头') {
        return {
          kind: 'goal', mode: 'new', objective: '收集 2 个橡木原木',
          criteria: [{ id: 'wood', text: '背包至少有 2 个橡木原木', checks: [{ kind: 'inventory_at_least', item: 'oak_log', count: 2 }] }],
          assumptions: [],
        };
      }
      if (p.message.text === '先停一下，过来帮我看看') {
        return {
          kind: 'goal', mode: 'preempt', objective: '临时走到玩家身边',
          criteria: [{ id: 'near', text: '靠近 alice', checks: [{ kind: 'player_near', player: 'alice', distance: 3 }] }],
          assumptions: [],
        };
      }
    }
    // goal_step
    if (p.goal.objective === '临时走到玩家身边') {
      // Model sees suspended wood goal in goalBacklog
      assert.equal(p.goalBacklog?.preempted?.length, 1);
      assert.equal(p.goalBacklog.preempted[0].objective, '收集 2 个橡木原木');
      return {
        kind: 'finish',
        assessment: {
          verdicts: [{ criterionId: 'near', verdict: 'met', evidenceIds: [p.freshEvidenceId], explanation: '已在玩家身边' }],
          omittedRequirements: [],
          summary: '已经过来了！',
        },
      };
    }
    if (p.goal.objective === '收集 2 个橡木原木') {
      if (p.goal.pendingBatch) {
        return { kind: 'reconcile', evidenceIds: [p.freshEvidenceId], explanation: '恢复后核对当前背包' };
      }
      const logs = h.world.inventory.find((i: any) => i.name === 'oak_log')?.count ?? 0;
      if (logs >= 2) {
        return {
          kind: 'finish',
          assessment: {
            verdicts: [{ criterionId: 'wood', verdict: 'met', evidenceIds: [p.freshEvidenceId], explanation: '已有 2 个橡木原木' }],
            omittedRequirements: [],
            summary: '2 个橡木原木已收集完成！',
          },
        };
      }
      stepA++;
      return { kind: 'propose', purpose: `收集第 ${stepA} 个木头`, operations: [{ type: 'wait', durationMs: 1 }] };
    }
    return { kind: 'blocked', reason: 'unexpected' };
  });

  h.setNative(async () => {
    const existing = h.world.inventory.find((i: any) => i.name === 'oak_log');
    if (existing) existing.count += 1;
    else h.world.inventory.push({ name: 'oak_log', count: 1 });
    if (!preemptedOnce) {
      preemptedOnce = true;
      // Inject player's urgent preempt request while Goal A's first batch is running
      void h.message('先停一下，过来帮我看看');
      await new Promise(r => setTimeout(r, 30));
    }
    return { ok: true };
  });

  await h.message('帮我收集 2 个木头');
  await h.loop.whenIdle();
  h.loop.stop();

  const texts = h.sent.map(s => s.text);
  assert.ok(texts.some(t => t.includes('已暂时挂起「收集 2 个橡木原木」')), `missing suspend notice: ${texts.join(' | ')}`);
  assert.ok(texts.some(t => t.includes('已经过来了！')), `missing urgent completion: ${texts.join(' | ')}`);
  assert.ok(texts.some(t => t.includes('已自动恢复刚才挂起的任务：收集 2 个橡木原木')), `missing auto-resume notice: ${texts.join(' | ')}`);
  assert.ok(texts.some(t => t.includes('2 个橡木原木已收集完成！')), `missing resumed goal completion: ${texts.join(' | ')}`);
  assert.equal(h.loop.snapshot.goal?.objective, '收集 2 个橡木原木');
  assert.equal(h.loop.snapshot.goal?.status, 'completed');
  assert.equal(h.loop.snapshot.goalStack?.length ?? 0, 0);
  const resumedEvent = h.loop.snapshot.events.find(e => e.kind === 'memory' && (e.data as any)?.reason === 'preempt_resumed');
  assert.equal((resumedEvent?.data as any)?.completedObjective, '临时走到玩家身边');
  assert.equal((resumedEvent?.data as any)?.completedSummary, '已经过来了！');
});

test('V2 preempt during in-flight native action retains lease, keeps pendingBatch for reconciliation upon resume', async () => {
  let releaseFirst!: () => void;
  let reconciledResumedGoal = false;
  const h = createV2Harness(async (p) => {
    if (p.trigger === 'player_message') {
      if (p.message.text === '任务A') {
        return {
          kind: 'goal', mode: 'new', objective: '任务A',
          criteria: [{ id: 'a', text: '获得木头', checks: [{ kind: 'inventory_at_least', item: 'oak_log', count: 1 }] }],
          assumptions: [],
        };
      }
      return {
        kind: 'goal', mode: 'preempt', objective: '任务B',
        criteria: [{ id: 'b', text: '靠近 alice', checks: [{ kind: 'player_near', player: 'alice', distance: 3 }] }],
        assumptions: [],
      };
    }
    if (p.goal.objective === '任务B') {
      assert.equal(p.goalBacklog?.preempted?.[0]?.hasPendingBatch, true);
      return {
        kind: 'finish',
        assessment: {
          verdicts: [{ criterionId: 'b', verdict: 'met', evidenceIds: [p.freshEvidenceId], explanation: 'ok' }],
          omittedRequirements: [],
          summary: '任务B完成',
        },
      };
    }
    if (p.goal.pendingBatch) {
      assert.equal(p.goal.status, 'reconciling');
      reconciledResumedGoal = true;
      return { kind: 'reconcile', evidenceIds: [p.freshEvidenceId], explanation: '恢复任务A前先对账' };
    }
    if (h.world.inventory.some((i: any) => i.name === 'oak_log' && i.count >= 1)) {
      return {
        kind: 'finish',
        assessment: {
          verdicts: [{ criterionId: 'a', verdict: 'met', evidenceIds: [p.freshEvidenceId], explanation: '已有木头' }],
          omittedRequirements: [],
          summary: '任务A完成',
        },
      };
    }
    return { kind: 'propose', purpose: '执行A', operations: [{ type: 'wait', durationMs: 1 }, { type: 'wait', durationMs: 1 }] };
  });

  let gated = false;
  h.setNative(async () => {
    if (!gated) {
      gated = true;
      await new Promise<void>(resolve => { releaseFirst = resolve; });
      h.world.inventory.push({ name: 'oak_log', count: 1 });
    }
    return { ok: true };
  });

  const startA = h.message('任务A');
  await until(() => Boolean(releaseFirst));
  assert.equal(h.controller.busy, true);

  const preemptB = h.message('先帮我做任务B');
  // Wait until preempt has moved Task A to goalStack while native op is STILL busy
  await until(() => (h.loop.snapshot.goalStack?.length ?? 0) === 1);
  assert.equal(h.controller.busy, true, 'must never force-release in-flight native lease on preempt');
  assert.equal(h.operations.length, 1, 'second operation in cancelled batch must not start');

  releaseFirst();
  await Promise.all([startA, preemptB]);
  await h.loop.whenIdle();
  h.loop.stop();

  assert.equal(reconciledResumedGoal, true, 'resumed goal with pendingBatch must reconcile first');
  assert.equal(h.operations.length, 1, 'must not blindly replay the second operation after reconciling');
  assert.equal(h.loop.snapshot.goal?.objective, '任务A');
  assert.equal(h.loop.snapshot.goal?.status, 'completed');
});

test('V2 queue appends follow-up goal without disturbing active batch and auto-starts it after completion', async () => {
  let releaseOp1!: () => void;
  let queuedMidBatch = false;
  const h = createV2Harness(async (p) => {
    if (p.trigger === 'player_message') {
      if (p.message.text === '先拿木头') {
        return {
          kind: 'goal', mode: 'new', objective: '收集 1 个木头',
          criteria: [{ id: 'w', text: '1 个木头', checks: [{ kind: 'inventory_at_least', item: 'oak_log', count: 1 }] }],
          assumptions: [],
        };
      }
      return {
        kind: 'goal', mode: 'queue', objective: '再去靠近玩家',
        criteria: [{ id: 'p', text: '靠近 alice', checks: [{ kind: 'player_near', player: 'alice', distance: 3 }] }],
        assumptions: [],
      };
    }
    if (p.goal.objective === '收集 1 个木头') {
      if (h.world.inventory.some((i: any) => i.name === 'oak_log' && i.count >= 1)) {
        assert.equal(p.goalBacklog?.queued?.length, 1);
        return {
          kind: 'finish',
          assessment: {
            verdicts: [{ criterionId: 'w', verdict: 'met', evidenceIds: [p.freshEvidenceId], explanation: '已有木头' }],
            omittedRequirements: [],
            summary: '木头任务完成',
          },
        };
      }
      return { kind: 'propose', purpose: '分两步拿木头', operations: [{ type: 'wait', durationMs: 1 }, { type: 'wait', durationMs: 1 }] };
    }
    if (p.goal.objective === '再去靠近玩家') {
      return {
        kind: 'finish',
        assessment: {
          verdicts: [{ criterionId: 'p', verdict: 'met', evidenceIds: [p.freshEvidenceId], explanation: '已靠近' }],
          omittedRequirements: [],
          summary: '队列任务也完成了',
        },
      };
    }
    return { kind: 'blocked', reason: 'unexpected' };
  });

  let opCount = 0;
  h.setNative(async () => {
    opCount++;
    if (opCount === 1) {
      await new Promise<void>(resolve => { releaseOp1 = resolve; });
    }
    if (opCount === 2) {
      h.world.inventory.push({ name: 'oak_log', count: 1 });
    }
    return { ok: true };
  });

  const first = h.message('先拿木头');
  await until(() => Boolean(releaseOp1));
  const second = h.message('做完这个再去靠近我');
  await until(() => (h.loop.snapshot.goalQueue?.length ?? 0) === 1);
  queuedMidBatch = true;
  releaseOp1();

  await Promise.all([first, second]);
  await h.loop.whenIdle();
  h.loop.stop();

  assert.equal(queuedMidBatch, true);
  assert.equal(h.operations.length, 2, 'active batch must run both steps uninterrupted when another goal is queued');
  const texts = h.sent.map(s => s.text);
  assert.ok(texts.some(t => t.includes('已加入待办队列（第 1 位）：再去靠近玩家')));
  assert.ok(texts.some(t => t.includes('木头任务完成')));
  assert.ok(texts.some(t => t.includes('开始执行待办队列中的下一项任务：再去靠近玩家')));
  assert.ok(texts.some(t => t.includes('队列任务也完成了')));
  assert.equal(h.loop.snapshot.goal?.objective, '再去靠近玩家');
  assert.equal(h.loop.snapshot.goal?.status, 'completed');
  assert.equal(h.loop.snapshot.goalQueue?.length ?? 0, 0);
});

test('V2 hard cancel clears both preempt stack and waiting queue so nothing auto-resumes', async () => {
  const h = createV2Harness(async (p) => {
    if (p.trigger === 'player_message') {
      if (p.message.text === '任务1') {
        return {
          kind: 'goal', mode: 'new', objective: '任务1',
          criteria: [{ id: 'c1', text: '等', checks: [{ kind: 'inventory_at_least', item: 'diamond', count: 1 }] }],
          assumptions: [],
        };
      }
      if (p.message.text === '插队任务2') {
        return {
          kind: 'goal', mode: 'preempt', objective: '任务2',
          criteria: [{ id: 'c2', text: '等', checks: [{ kind: 'inventory_at_least', item: 'emerald', count: 1 }] }],
          assumptions: [],
        };
      }
      return {
        kind: 'goal', mode: 'queue', objective: '任务3',
        criteria: [{ id: 'c3', text: '等', checks: [{ kind: 'inventory_at_least', item: 'gold_ingot', count: 1 }] }],
        assumptions: [],
      };
    }
    return { kind: 'wait', reason: '等待条件', milliseconds: 5000 };
  });

  await h.message('任务1');
  await h.loop.whenIdle();
  await h.message('插队任务2');
  await h.loop.whenIdle();
  await h.message('做完再做任务3');
  await h.loop.whenIdle();

  assert.equal(h.loop.snapshot.goal?.objective, '任务2');
  assert.equal(h.loop.snapshot.goalStack?.length, 1);
  assert.equal(h.loop.snapshot.goalQueue?.length, 1);

  await h.message('!停');
  await h.loop.whenIdle();
  h.loop.stop();

  assert.equal(h.loop.snapshot.goal?.status, 'cancelled');
  assert.equal(h.loop.snapshot.goalStack?.length ?? 0, 0);
  assert.equal(h.loop.snapshot.goalQueue?.length ?? 0, 0);
  assert.ok(h.sent.some(s => s.text.includes('清空 2 个挂起/待办任务')));
});

test('V2 repeated survival reflexes escalate survivalAlert into active goal context and clear once acted upon', async () => {
  let seenAlertOnQuery = false;
  let seenAlertOnBlocked = false;
  let goalSteps = 0;

  const h = createV2Harness(async (p) => {
    if (p.trigger === 'player_message') {
      return {
        kind: 'goal', mode: 'new', objective: '外出探索',
        criteria: [{ id: 'c1', text: '到达目的地', checks: [{ kind: 'inventory_at_least', item: 'diamond', count: 1 }] }],
        assumptions: [],
      };
    }
    goalSteps++;
    if (goalSteps === 1) {
      return { kind: 'wait', reason: '等待观察', milliseconds: 30_000 };
    }
    if (goalSteps === 2) {
      // Woken specifically by survival escalation (reflexes 1 & 2 via poll must not have burned LLM calls)
      seenAlertOnQuery = Boolean(p.survivalAlert && p.survivalAlert.dominantStimulus === 'low_health' && p.survivalAlert.countInWindow >= 3);
      return { kind: 'query', query: { type: 'observe_inventory' } };
    }
    seenAlertOnBlocked = Boolean(p.survivalAlert && p.survivalAlert.dominantStimulus === 'low_health');
    return { kind: 'blocked', reason: '连续遇险已停止前进，请来支援' };
  }, {
    survival: { pollMs: 15, cooldownMs: 0, escalationCount: 3, escalationWindowMs: 30_000, escalationCooldownMs: 30_000 },
  });

  h.loop.start();
  await h.message('出去探索一下');
  await until(() => h.loop.snapshot.goal?.status === 'waiting_world');

  // Drop health while waiting_world: survivalTimer triggers 3 reflexes -> 3rd escalates and wakes waiting_world
  let reflexOps = 0;
  h.setNative(() => {
    reflexOps++;
    if (reflexOps >= 3) h.world.health = 10;
    return { ok: true };
  });
  h.world.health = 5;

  await until(() => h.loop.snapshot.goal?.status === 'paused', 3000);
  await h.loop.whenIdle();
  h.loop.stop();

  assert.equal(reflexOps, 3, 'exactly 3 reflexes should fire before health recovers');
  assert.equal(goalSteps, 3, 'reflexes 1 & 2 must not wake waiting_world; escalation on reflex 3 wakes it');
  assert.equal(seenAlertOnQuery, true, 'survivalAlert must be visible when goal wakes');
  assert.equal(seenAlertOnBlocked, true, 'survivalAlert must survive read-only query until substantive action/blocked');
  assert.equal(h.loop.snapshot.survivalAlert, undefined, 'survivalAlert must clear after blocked response');
  assert.ok(h.sent.some(s => s.text.includes('连续遇险已停止前进')));
});

test('V2 repeated survival reflexes while idle send deterministic distress warning with zero model calls', async () => {
  let wake!: () => void;
  const h = createV2Harness(() => {
    throw new Error('idle survival escalation must not invoke LLM');
  }, {
    owners: ['alice'],
    subscribeWorld: fn => { wake = fn; return () => {}; },
    survival: { pollMs: 0, cooldownMs: 0, escalationCount: 3, escalationWindowMs: 30_000, escalationCooldownMs: 30_000 },
  });

  h.loop.start();
  h.world.health = 5;
  h.world.position = { x: 12, y: 64, z: -8 };
  wake(); await h.loop.whenIdle();
  wake(); await h.loop.whenIdle();
  assert.equal(h.sent.length, 0);
  wake(); await h.loop.whenIdle();
  h.loop.stop();

  assert.equal(h.calls.length, 0);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].player, 'alice');
  assert.match(h.sent[0].text, /【安全警告】/);
  assert.match(h.sent[0].text, /连续触发 3 次生存反射/);
});

test('V2 event pruning preserves evidence for preempted and queued goals while dropping finished goals', async () => {
  const store = new MemoryAgentStore();
  const state = emptyAgentState();
  const suspended = makeGoal('goal-suspended', '挂起中的挖矿任务', { status: 'preempted' });
  const active = makeGoal('goal-active', '当前插队任务', { status: 'active' });
  state.goal = active;
  state.goalStack = [suspended];
  // Seed 1995 old finished-goal events + 10 critical events for suspended goal
  for (let i = 0; i < 1995; i++) {
    state.events.push({ id: `old-${i}`, at: 100 + i, goalId: 'goal-finished-old', revision: 1, kind: 'observation', data: {} });
  }
  for (let i = 0; i < 10; i++) {
    state.events.push({ id: `sus-${i}`, at: 5000 + i, goalId: suspended.id, revision: 1, kind: 'batch', data: { id: `b-${i}` } });
  }
  store.save(state);

  const h = createV2Harness(async () => ({ kind: 'blocked', reason: '触发事件裁剪检查' }), { store });
  h.loop.start();
  await h.loop.whenIdle();
  h.loop.stop();

  const events = h.loop.snapshot.events;
  assert.ok(events.length < 2000, 'old finished-goal events should have been pruned');
  assert.equal(events.filter(e => e.goalId === suspended.id).length, 10, 'all preempted goal events must remain intact');
  assert.equal(events.filter(e => e.goalId === 'goal-finished-old').length, 0, 'old finished goal events should be dropped');
});

test('V2 survival reflexes do not un-pause a paused goal or spam player warnings after paused/death', async () => {
  const store = new MemoryAgentStore();
  const state = emptyAgentState();
  state.goal = makeGoal('goal-paused', '挖铁矿', {
    status: 'paused',
    pendingBatch: {
      id: 'b-pending',
      revision: 1,
      operations: [{ type: 'dig', targetRef: '11111111-1111-4111-8111-111111111111' }],
    },
  });
  store.save(state);

  let wake!: () => void;
  let llmCalls = 0;
  const h = createV2Harness(() => {
    llmCalls++;
    return { kind: 'blocked', reason: '不应被再次唤醒' };
  }, {
    store,
    owners: ['alice'],
    subscribeWorld: fn => { wake = fn; return () => {}; },
    survival: { pollMs: 0, cooldownMs: 0, escalationCount: 2, escalationWindowMs: 30_000, escalationCooldownMs: 0, criticalHealth: 4 },
  });

  h.loop.start();
  h.world.health = 4;
  h.world.position = { x: 10, y: 64, z: 10 };
  wake(); await h.loop.whenIdle();
  wake(); await h.loop.whenIdle();

  assert.equal(h.loop.snapshot.goal?.status, 'paused', 'paused goal with pendingBatch must stay paused');
  assert.equal(llmCalls, 0, 'paused goal must not wake LLM after reflex');
  assert.equal(h.sent.length, 0, 'must not send duplicate player warnings while already paused');
  assert.ok(h.loop.snapshot.events.some(e => e.kind === 'memory' && (e.data as any)?.reason === 'survival_escalation_suppressed_while_paused'));

  // Simulate death with a stale alert present -> dead check resets reflex and clears stale survivalAlert
  h.loop.stop();
  const deadStore = new MemoryAgentStore();
  const deadState = emptyAgentState();
  deadState.survivalAlert = {
    id: 'stale-alert',
    at: 1000,
    countInWindow: 3,
    windowMs: 30_000,
    dominantStimulus: 'low_health',
    stimuli: { drowning: 0, low_health: 3, hunger: 0 },
    health: 2,
    food: 18,
    oxygen: 20,
    position: { x: 10, y: 64, z: 10 },
    summary: 'stale',
  };
  deadStore.save(deadState);
  let deadWake!: () => void;
  const hDead = createV2Harness(() => {
    throw new Error('dead state must not invoke LLM');
  }, {
    store: deadStore,
    owners: ['alice'],
    subscribeWorld: fn => { deadWake = fn; return () => {}; },
    survival: { pollMs: 0, cooldownMs: 0, escalationCount: 2, escalationWindowMs: 30_000, escalationCooldownMs: 0 },
  });

  hDead.loop.start();
  hDead.world.health = 0;
  deadWake(); await hDead.loop.whenIdle();
  hDead.loop.stop();

  assert.equal(hDead.loop.snapshot.survivalAlert, undefined, 'dead state must clear stale survivalAlert');
  assert.equal(hDead.sent.length, 0, 'dead state must not send post-death warnings');
});

test('preemptCurrentGoal and enqueueNextGoal finalize already-assessed waiting_player goals instead of suspending them', () => {
  const state: AgentState = emptyAgentState();
  const assessedDone = makeGoal('g-done', '捡起地上掉落物并汇报', {
    status: 'waiting_player',
    criteria: [{ id: 'c1', text: '捡完汇报', unverifiable: true }],
    assessment: {
      verdicts: [{ criterionId: 'c1', verdict: 'unknown', evidenceIds: ['obs-1'], explanation: '待核实' }],
      omittedRequirements: [],
      summary: '掉落物已全部捡完。',
    },
  });
  state.goal = assessedDone;

  // 1. Preempting an already-assessed waiting_player goal closes it as completed without pushing onto goalStack
  const next1 = makeGoal('g-fight', '攻击附近僵尸');
  const pRes = preemptCurrentGoal(state, next1);
  assert.equal(pRes.ok, true);
  if (pRes.ok) {
    assert.equal(pRes.suspended, undefined, 'must not suspend an already-assessed goal');
    assert.equal(pRes.finalized?.id, 'g-done');
    assert.equal(pRes.finalized?.status, 'completed');
  }
  assert.equal(state.goalStack?.length ?? 0, 0);
  assert.equal(state.goal?.id, 'g-fight');

  // 2. Enqueueing behind an already-assessed waiting_player goal starts immediately and closes the old goal
  const state2: AgentState = emptyAgentState();
  state2.goal = makeGoal('g-done-2', '汇报背包', {
    status: 'waiting_player',
    assessment: {
      verdicts: [{ criterionId: 'c1', verdict: 'unknown', evidenceIds: ['obs-1'], explanation: '待核实' }],
      omittedRequirements: [],
      summary: '已汇报。',
    },
  });
  const next2 = makeGoal('g-next', '去砍树');
  const qRes = enqueueNextGoal(state2, next2);
  assert.equal(qRes.ok, true);
  if (qRes.ok) {
    assert.equal(qRes.queued, false);
    assert.equal(qRes.finalized?.id, 'g-done-2');
    assert.equal(qRes.finalized?.status, 'completed');
  }
  assert.equal(state2.goal?.id, 'g-next');
  assert.equal(state2.goalQueue?.length ?? 0, 0);

  // 3. Genuine mid-task waiting_player (asked player a clarifying question, NO assessment) STILL preempts normally
  const state3: AgentState = emptyAgentState();
  state3.goal = makeGoal('g-asking', '帮我搭个木屋', { status: 'waiting_player', assessment: undefined });
  const urgent = makeGoal('g-urgent', '先帮我打僵尸');
  const pRes3 = preemptCurrentGoal(state3, urgent);
  assert.equal(pRes3.ok, true);
  if (pRes3.ok) {
    assert.equal(pRes3.suspended?.id, 'g-asking');
  }
  assert.equal(state3.goalStack?.length, 1);

  // 4. promoteNextGoal skips any stale already-assessed zombie goal persisted on goalStack
  const state4: AgentState = emptyAgentState();
  state4.goalStack = [
    makeGoal('g-real', '砍 10 个原木', { status: 'preempted' }),
    makeGoal('g-zombie', '已完成的旧汇报任务', {
      status: 'preempted',
      assessment: {
        verdicts: [{ criterionId: 'c1', verdict: 'unknown', evidenceIds: ['obs-1'], explanation: '待核实' }],
        omittedRequirements: [],
        summary: '已完成。',
      },
    }),
  ];
  const promoted = promoteNextGoal(state4);
  assert.equal(promoted?.goal.id, 'g-real');
  assert.equal(state4.goal?.id, 'g-real');
});

