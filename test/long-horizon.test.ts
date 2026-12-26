import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AgentLoop } from '../src/agent-loop.js';
import { MemoryAgentStore } from '../src/agent-store.js';
import { packAgentContext, buildDecisionContext } from '../src/agent-context.js';
import { ActionController } from '../src/controller.js';
import { TaskScheduler } from '../src/scheduler.js';
import { SkillRegistry } from '../src/skill-runtime.js';
import { ActionExecutor } from '../src/executor.js';
import type { BasicOperation } from '../src/schema.js';
import type { AgentGoal } from '../src/agent-contract.js';
import {
  applyPlanProgress,
  buildLongHorizonAdvisory,
  evaluateAndAdvanceMilestones,
  evaluateLongHorizonMaintenance,
  injectMaintenanceMilestone,
  recordMilestoneAttempt,
  syncBuildCheckpointFromEvents,
} from '../src/long-horizon.js';
import { tick } from './fixtures.js';

function createLoopHarness(
  handler: (role: string, payload: any, signal?: AbortSignal) => unknown | Promise<unknown>,
  options: {
    maxCalls?: number;
    maxOperations?: number;
    activeMs?: number;
    lifetimeMs?: number;
    maxAutoRenewals?: number;
    subscribeWorld?: (wake: () => void) => () => void;
    survival?: false | Record<string, unknown>;
  } = {},
) {
  const sent: string[] = [];
  const operations: BasicOperation[] = [];
  const world: Record<string, any> = {
    position: { x: 0, y: 64, z: 0 },
    inventory: [] as any[],
    equipment: [] as any[],
    heldItem: null as any,
    health: 20,
    food: 20,
    oxygen: 20,
    inWater: false,
    inLava: false,
    onFire: false,
    combatThreat: null,
    safeEscape: null,
    version: '1.21.1',
    dimension: 'overworld',
    sessionId: 'sim-long-horizon',
  };

  let onOp: ((op: BasicOperation) => void | Promise<void>) | undefined;
  const executor = new ActionExecutor(async (action, ctx) => {
    assert.equal(action.type, 'operate');
    if (action.type !== 'operate') throw new Error('unexpected action');
    const op = action.operation;
    operations.push(op);
    if (onOp) await onOp(op);
    ctx.check();
    return { operation: op.type, evidence: 'client_observed', ...op };
  });
  const actions = {
    execute: executor.execute.bind(executor),
    stop: executor.stop.bind(executor),
    get busy() { return executor.busy; },
    query: (q: any) => {
      if (q?.type === 'verify' && q.condition?.kind === 'inventory_at_least') {
        const total = (world.inventory as Array<{ name?: string; count?: number }>)
          .filter(i => i?.name === q.condition.item)
          .reduce((s, i) => s + (i?.count ?? 0), 0);
        return { status: 'succeeded' as const, data: { value: total >= q.condition.count } };
      }
      return { status: 'succeeded' as const, data: structuredClone(world) };
    },
  };
  const registry = new SkillRegistry();
  const controller = new ActionController(actions, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  const llm = {
    async complete(input: any) {
      const packed = JSON.parse(input.user);
      const p = packed.input ?? packed;
      const role = p.trigger === 'player_message' ? 'route' : 'director';
      return JSON.stringify(await handler(role, p, input.signal));
    },
  };
  const store = new MemoryAgentStore();
  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: (_p, text) => { sent.push(text); } },
    actions,
    controller,
    scheduler,
    {
      owners: ['alice'],
      director: llm,
      store,
      survival: options.survival ?? false,
      maxCalls: options.maxCalls,
      maxOperations: options.maxOperations,
      activeMs: options.activeMs,
      lifetimeMs: options.lifetimeMs,
      maxAutoRenewals: options.maxAutoRenewals,
      subscribeWorld: options.subscribeWorld,
    },
  );
  const message = (text: string, player = 'alice') =>
    loop.handle({ id: randomUUID(), player, text, receivedAt: Date.now() });

  return {
    loop,
    sent,
    operations,
    world,
    actions,
    setOnOp: (fn: typeof onOp) => { onOp = fn; },
    message,
  };
}

test('applyPlanProgress + evaluateAndAdvanceMilestones handles dependencies, notebook edits, and 1-line progress report', () => {
  const goal: AgentGoal = {
    id: 'g1',
    owner: 'alice',
    revision: 1,
    originalRequest: '从零制作铁镐',
    messages: [{ id: 'm1', text: '从零制作铁镐', at: 1 }],
    objective: '制作 1 把铁镐',
    criteria: [{ id: 'c1', text: '背包有铁镐', checks: [{ kind: 'inventory_at_least', item: 'iron_pickaxe', count: 1 }] }],
    assumptions: [],
    remaining: ['背包有铁镐'],
    status: 'active',
    createdAt: 1,
    deadline: 100_000,
    budget: { calls: 10, operations: 20, activeMs: 60_000 },
    noProgress: 0,
    lastState: '',
    horizon: 'long',
  };

  const applied = applyPlanProgress(goal, {
    kind: 'plan_progress',
    milestones: [
      {
        id: 'm1',
        title: '制作石镐',
        dependsOn: [],
        status: 'pending',
        attempts: 0,
        checks: [{ kind: 'inventory_at_least', item: 'stone_pickaxe', count: 1 }],
      },
      {
        id: 'm2',
        title: '获取3个铁锭',
        dependsOn: ['m1'],
        status: 'pending',
        attempts: 0,
        checks: [{ kind: 'inventory_at_least', item: 'iron_ingot', count: 3 }],
      },
      {
        id: 'm3',
        title: '合成铁镐',
        dependsOn: ['m2'],
        status: 'pending',
        attempts: 0,
        checks: [{ kind: 'inventory_at_least', item: 'iron_pickaxe', count: 1 }],
      },
    ],
    notebook: { baseChest: '(10,64,20)', staleNote: 'temp' },
  });

  assert.equal(applied.changed, true);
  assert.equal(applied.activeMilestone?.id, 'm1');

  const inv: Array<{ name: string; count: number }> = [{ name: 'stone_pickaxe', count: 1 }];
  const queryPort = {
    query: (q: any) => {
      if (q?.type === 'verify' && q.condition?.kind === 'inventory_at_least') {
        const total = inv.filter(i => i.name === q.condition.item).reduce((s, i) => s + i.count, 0);
        return { status: 'succeeded' as const, data: { value: total >= q.condition.count } };
      }
      return { status: 'succeeded' as const, data: { inventory: inv } };
    },
  };

  const step1 = evaluateAndAdvanceMilestones(goal, [], queryPort, 2000);
  assert.deepEqual(step1.advanced.map(m => m.id), ['m1']);
  assert.equal(step1.activeMilestone?.id, 'm2');
  assert.ok(step1.summaryLine?.includes('【进度 1/3】已完成「制作石镐」，接下来：获取3个铁锭'));

  // Upsert & delete notebook entry
  applyPlanProgress(goal, {
    kind: 'plan_progress',
    notebook: { staleNote: null, furnace: '(12,64,20)' },
  });
  assert.equal(goal.notebook?.staleNote, undefined);
  assert.equal(goal.notebook?.baseChest, '(10,64,20)');
  assert.equal(goal.notebook?.furnace, '(12,64,20)');

  // M2 + M3 chained satisfaction in one check pass
  inv.push({ name: 'iron_ingot', count: 3 }, { name: 'iron_pickaxe', count: 1 });
  const step2 = evaluateAndAdvanceMilestones(goal, [], queryPort, 4000);
  assert.deepEqual(step2.advanced.map(m => m.id), ['m2', 'm3']);
  assert.equal(step2.activeMilestone, undefined);
  assert.ok(step2.summaryLine?.includes('【进度 3/3】已完成「合成铁镐」，全部阶段已达成'));
});

test('packAgentContext preserves goal.notebook, goal.milestones, and longHorizonStatus under tight byte budget', () => {
  const payload = {
    promptVersion: 'sim-v2-32',
    goal: {
      id: 'g1',
      horizon: 'long',
      notebook: { baseChest: '(100,64,-20)', furnace: '(102,64,-20)' },
      milestones: [{ id: 'm1', title: '挖铁', status: 'active', dependsOn: [], attempts: 0 }],
    },
    longHorizonStatus: {
      horizon: 'long',
      notebook: { baseChest: '(100,64,-20)', furnace: '(102,64,-20)' },
      progress: { done: 0, total: 1 },
    },
    recent: [{ player: 'alice', text: 'x'.repeat(800), at: 1 }],
    evidenceIndex: Array.from({ length: 20 }, (_, i) => ({ id: `e${i}`, at: i, kind: 'observation', revision: 1 })),
    lastEvents: Array.from({ length: 4 }, (_, i) => ({ id: `l${i}`, payload: 'y'.repeat(500) })),
  };

  const packed = packAgentContext(payload, 1200);
  assert.ok(packed.contextCompaction?.omitted);
  assert.deepEqual(packed.goal.notebook, payload.goal.notebook);
  assert.deepEqual(packed.goal.milestones, payload.goal.milestones);
  assert.deepEqual(packed.longHorizonStatus, payload.longHorizonStatus);
});

test('AgentLoop auto-renews long-horizon window on verified progress and pauses if stalled with no real progress', async () => {
  let step = 0;
  const h = createLoopHarness((role, p) => {
    if (role === 'route') {
      return {
        kind: 'goal',
        mode: 'new',
        horizon: 'long',
        objective: '从零打造铁镐',
        criteria: [{ id: 'pick', text: '持有铁镐', checks: [{ kind: 'inventory_at_least', item: 'iron_pickaxe', count: 1 }] }],
        assumptions: [],
      };
    }
    step++;
    if (step === 1) {
      return {
        kind: 'plan_progress',
        milestones: [
          {
            id: 'm1',
            title: '采集圆石做石镐',
            dependsOn: [],
            status: 'pending',
            attempts: 0,
            checks: [{ kind: 'inventory_at_least', item: 'stone_pickaxe', count: 1 }],
          },
          {
            id: 'm2',
            title: '制成铁镐',
            dependsOn: ['m1'],
            status: 'pending',
            attempts: 0,
            checks: [{ kind: 'inventory_at_least', item: 'iron_pickaxe', count: 1 }],
          },
        ],
        notebook: { base: '(0,64,0)' },
      };
    }
    if (step === 2) {
      // Uses up calls / operations and advances m1 -> triggers auto-renewal instead of pausing
      return { kind: 'propose', purpose: '装备石镐', operations: [{ type: 'wait', durationMs: 10 }] };
    }
    if (step === 3) {
      // Runs inside renewed window and completes m2
      return { kind: 'propose', purpose: '合成铁镐', operations: [{ type: 'wait', durationMs: 10 }] };
    }
    if (p.goal?.remaining?.length === 0 || (p.longHorizonStatus?.progress?.done ?? 0) === 2) {
      const obsId = p.freshEvidenceId ?? p.evidence.at(-1).id;
      return {
        kind: 'finish',
        assessment: {
          verdicts: [{ criterionId: 'pick', verdict: 'met', evidenceIds: [obsId], explanation: '铁镐已在背包' }],
          omittedRequirements: [],
          summary: '铁镐已制作完成。',
        },
      };
    }
    return { kind: 'blocked', reason: 'unexpected step' };
  }, { maxCalls: 2, maxOperations: 2, maxAutoRenewals: 4 });

  let waits = 0;
  h.setOnOp(op => {
    if (op.type === 'wait') {
      waits++;
      if (waits === 1) h.world.inventory = [{ name: 'stone_pickaxe', count: 1 }];
      if (waits === 2) h.world.inventory = [{ name: 'stone_pickaxe', count: 1 }, { name: 'iron_pickaxe', count: 1 }];
    }
  });

  try {
    await h.message('从零做把铁镐');
    await h.loop.whenIdle();

    const goal = h.loop.snapshot.goal;
    assert.equal(goal?.status, 'completed', 'long-horizon goal should complete across auto-renewed windows');
    assert.ok((goal?.longHorizon?.renewals ?? 0) >= 1, 'must auto-renew execution window on real milestone progress');
    assert.ok(h.sent.some(s => s.includes('【进度 1/2】已完成「采集圆石做石镐」')));
    assert.ok(!h.sent.some(s => s.includes('本轮执行额度已用完')), 'must not pause mid-progress to ask for 继续');

    // Now test zero-progress long-horizon goal still pauses safely without infinite renewal
    const hStuck = createLoopHarness((role) => {
      if (role === 'route') {
        return {
          kind: 'goal',
          mode: 'new',
          horizon: 'long',
          objective: '空手找根本不存在的矿',
          criteria: [{ id: 'c1', text: '找到钻石', checks: [{ kind: 'inventory_at_least', item: 'diamond', count: 1 }] }],
          assumptions: [],
        };
      }
      return { kind: 'propose', purpose: '等待但无实际收获', operations: [{ type: 'wait', durationMs: 10 }] };
    }, { maxCalls: 2, maxOperations: 2, maxAutoRenewals: 5 });

    try {
      await hStuck.message('挖颗钻石');
      await hStuck.loop.whenIdle();
      assert.equal(hStuck.loop.snapshot.goal?.status, 'paused', 'zero-progress long-horizon goal must still pause cleanly');
      assert.equal(hStuck.loop.snapshot.goal?.longHorizon?.renewals, 0, 'no real progress means zero auto-renewals');
    } finally {
      hStuck.loop.stop();
    }
  } finally {
    h.loop.stop();
  }
});

test('open_ended goal flags shouldEvaluateStop & inventoryPressure so bot asks player when milestone/bag fills', async () => {
  let step = 0;
  let sawEvaluateStop = false;
  let sawTightBag = false;
  let sawToolAlert = false;

  const h = createLoopHarness((role, p) => {
    if (role === 'route') {
      return {
        kind: 'goal',
        mode: 'new',
        horizon: 'open_ended',
        objective: '去挖铁矿并评估什么时候停',
        criteria: [{ id: 'mine', text: '阶段性采矿并汇报成果', unverifiable: true }],
        assumptions: [],
      };
    }
    step++;
    if (step === 1) {
      return {
        kind: 'plan_progress',
        milestones: [{
          id: 'batch1',
          title: '先挖一批粗铁并评估',
          dependsOn: [],
          status: 'pending',
          attempts: 0,
          checkpointKind: 'evaluate_stop',
          checks: [{ kind: 'inventory_at_least', item: 'raw_iron', count: 16 }],
        }],
      };
    }
    if (step === 2) {
      return { kind: 'propose', purpose: '挖矿回合', operations: [{ type: 'wait', durationMs: 10 }] };
    }
    sawEvaluateStop = p.longHorizonStatus?.shouldEvaluateStop === true;
    sawTightBag = p.longHorizonStatus?.inventoryPressure?.level === 'tight';
    sawToolAlert = Array.isArray(p.longHorizonStatus?.toolHealthAlert) && p.longHorizonStatus.toolHealthAlert[0]?.name === 'iron_pickaxe';
    return { kind: 'ask', question: '已挖到 16 个粗铁，背包只剩 1 格且铁镐快坏了，先回家存仓还是继续？', reason: '阶段评估停步' };
  });

  h.setOnOp(op => {
    if (op.type === 'wait') {
      h.world.inventory = [
        ...Array.from({ length: 33 }, (_, i) => ({ name: 'cobblestone', count: 64, slot: 9 + i })),
        { name: 'raw_iron', count: 16, slot: 42 },
        { name: 'iron_pickaxe', count: 1, slot: 43, durabilityUsed: 242, maxDurability: 250 },
      ];
    }
  });

  try {
    await h.message('去多挖点铁矿');
    await h.loop.whenIdle();
    assert.equal(sawEvaluateStop, true);
    assert.equal(sawTightBag, true);
    assert.equal(sawToolAlert, true);
    assert.equal(h.loop.snapshot.goal?.status, 'waiting_player');
    assert.ok(h.sent.some(s => s.includes('已挖到 16 个粗铁')));
  } finally {
    h.loop.stop();
  }
});

test('checkSurvival death records lastDeathPosition and deathCount into long-horizon ledger without dropping goal', async () => {
  let emitWorld: (() => void) | undefined;
  let step = 0;
  let sawDeathRecovery: any;

  const h = createLoopHarness(async (role, p, signal) => {
    if (role === 'route') {
      return {
        kind: 'goal',
        mode: 'new',
        horizon: 'long',
        objective: '下矿挖铁并存仓',
        criteria: [{ id: 'c1', text: '带回铁矿', checks: [{ kind: 'inventory_at_least', item: 'raw_iron', count: 8 }] }],
        assumptions: [],
      };
    }
    step++;
    if (step === 1) {
      h.world.position = { x: -42, y: 12, z: 88 };
      h.world.health = 0;
      emitWorld?.();
      await tick();
      h.world.health = 20;
      return { kind: 'query', query: { type: 'snapshot' } };
    }
    sawDeathRecovery = p.longHorizonStatus?.deathRecovery;
    return { kind: 'blocked', reason: '已收到死亡坐标' };
  }, {
    survival: { pollMs: 0 },
    subscribeWorld: fn => { emitWorld = fn; return () => {}; },
  });

  try {
    h.loop.start();
    await h.message('下矿挖铁并存仓');
    await h.loop.whenIdle();

    assert.equal(sawDeathRecovery?.deathCount, 1);
    assert.deepEqual(sawDeathRecovery?.lastDeathPosition, { x: -42, y: 12, z: 88 });
    assert.ok(h.loop.snapshot.goal?.notebook?.lastDeath?.includes('(-42,12,88)'));
  } finally {
    h.loop.stop();
  }
});

test('buildDecisionContext exposes activeAction when a batch is currently running so status queries do not confuse stale lastTool', () => {
  const goalId = 'goal-active-1';
  const batchId = 'batch-nav-1';
  const now = Date.now();
  const state: any = {
    version: 2,
    sequence: 5,
    goal: {
      id: goalId,
      owner: 'Doctor_Pepper',
      revision: 1,
      originalRequest: '存进箱子',
      messages: [{ id: 'm1', text: '存进箱子', at: now - 10_000 }],
      objective: '存入箱子',
      criteria: [{ id: 'c1', text: '存箱', unverifiable: true }],
      assumptions: [],
      remaining: ['存箱'],
      status: 'active',
      createdAt: now - 10_000,
      deadline: now + 60_000,
      budget: { calls: 10, operations: 20, activeMs: 60_000 },
      noProgress: 0,
      lastState: '',
      pendingBatch: {
        id: batchId,
        revision: 1,
        operations: [],
        skill: { id: 'store_items', params: { position: { x: 90, y: 64, z: 1 }, item: 'raw_iron', count: 34 } },
      },
    },
    events: [
      { id: 'e-obs', at: now - 5000, goalId, revision: 1, kind: 'observation', data: { status: 'succeeded', data: { version: '1.21.1', position: { x: 98, y: 17, z: -5 }, inventory: [] } } },
      { id: 'e-old-q', at: now - 4000, goalId, revision: 1, kind: 'query', data: { result: 'no chest within 32' } },
      { id: 'e-sub', at: now - 2500, goalId, revision: 1, kind: 'submitted', data: { id: batchId, operations: [] } },
    ],
    recent: [{ player: 'Doctor_Pepper', text: '在干什么', at: now }],
  };
  const ctx = buildDecisionContext({
    state,
    actions: { query: () => ({ status: 'succeeded', data: { containers: [] } }) },
  }) as any;
  assert.equal(ctx.activeAction?.status, 'running');
  assert.equal(ctx.activeAction?.batchId, batchId);
  assert.equal(ctx.activeAction?.skill, 'store_items');
  assert.deepEqual(ctx.activeAction?.params?.position, { x: 90, y: 64, z: 1 });
  assert.ok(ctx.activeAction?.elapsedMs >= 2000);
});

test('Long-Horizon Phase 2 maintenance evaluates full bag, injects deduplicated stash milestone, and resumes original milestone after check passes', () => {
  const goal: AgentGoal = {
    id: 'g-maint',
    owner: 'alice',
    revision: 1,
    originalRequest: '长期挖矿并归仓',
    messages: [{ id: 'm1', text: '长期挖矿并归仓', at: 1 }],
    objective: '持续挖矿',
    criteria: [{ id: 'c1', text: '持续挖矿', unverifiable: true }],
    assumptions: [],
    remaining: ['持续挖矿'],
    status: 'active',
    createdAt: 1,
    deadline: 100_000,
    budget: { calls: 10, operations: 20, activeMs: 60_000 },
    noProgress: 0,
    lastState: '',
    horizon: 'open_ended',
    milestones: [
      { id: 'mine-iron', title: '挖 32 个粗铁', dependsOn: [], status: 'active', attempts: 0 },
    ],
  };

  const fullInv = [
    ...Array.from({ length: 34 }, (_, i) => ({ name: 'cobblestone', count: 64, slot: 9 + i })),
    { name: 'iron_pickaxe', count: 1, slot: 43, durabilityUsed: 50, maxDurability: 250 },
    { name: 'bread', count: 8, slot: 44 },
  ];
  const obs = { inventory: fullInv };
  const chests = { data: { containers: [{ position: { x: 10, y: 64, z: 10 } }] } };

  const plan = evaluateLongHorizonMaintenance(goal, obs, chests);
  assert.equal(plan.needed, true);
  assert.equal(plan.kind, 'stash_inventory');
  assert.equal(plan.urgency, 'high');
  assert.equal(plan.suggestedItems?.[0]?.item, 'cobblestone');

  const first = injectMaintenanceMilestone(goal, plan, 5000);
  assert.equal(first.injected, true);
  assert.equal(goal.milestones?.[0]?.checkpointKind, 'maintenance');
  assert.equal(goal.milestones?.[0]?.status, 'active');
  assert.equal(goal.milestones?.[1]?.status, 'pending');

  // Second injection deduplicates cleanly
  const dup = injectMaintenanceMilestone(goal, plan, 6000);
  assert.equal(dup.injected, false);

  // After stashing cobblestone, evaluateAndAdvanceMilestones marks maintenance done & re-activates mine-iron
  const afterQuery = {
    query: () => ({ status: 'succeeded' as const, data: { inventory: [{ name: 'cobblestone', count: 10 }] } }),
  };
  const adv = evaluateAndAdvanceMilestones(goal, [], afterQuery, 7000);
  assert.equal(adv.advanced.length, 1);
  assert.equal(adv.advanced[0]?.checkpointKind, 'maintenance');
  assert.equal(adv.activeMilestone?.id, 'mine-iron');
  assert.equal(goal.milestones?.find(m => m.id === 'mine-iron')?.status, 'active');
});

test('Long-Horizon Phase 2/3 tracks milestone stall attempts, syncs blueprint checkpoint, and advances bounded patrol cycles', () => {
  const goal: AgentGoal = {
    id: 'g-phase3',
    owner: 'alice',
    revision: 1,
    originalRequest: '建造小屋并巡逻两轮',
    messages: [{ id: 'm1', text: '建造小屋并巡逻两轮', at: 1 }],
    objective: '建造与巡逻',
    criteria: [{ id: 'c1', text: '完成', unverifiable: true }],
    assumptions: [],
    remaining: ['完成'],
    status: 'active',
    createdAt: 1,
    deadline: 100_000,
    budget: { calls: 10, operations: 20, activeMs: 60_000 },
    noProgress: 0,
    lastState: '',
    horizon: 'long',
  };

  applyPlanProgress(goal, {
    kind: 'plan_progress',
    maxCycles: 2,
    milestones: [
      {
        id: 'patrol',
        title: '巡逻基地一圈',
        dependsOn: [],
        status: 'pending',
        checkpointKind: 'patrol_cycle',
        attempts: 0,
        checks: [{ kind: 'inventory_at_least', item: 'torch', count: 1 }],
      },
    ],
  });

  // Track 3 failed attempts -> stall warning appears in advisory
  assert.equal(recordMilestoneAttempt(goal, false).stalled, false);
  assert.equal(recordMilestoneAttempt(goal, false).stalled, false);
  assert.equal(recordMilestoneAttempt(goal, false).stalled, true);

  // Sync build checkpoint from batch events
  const events: any[] = [{
    id: 'ev1',
    at: 12345,
    goalId: 'g-phase3',
    revision: 1,
    kind: 'batch',
    data: {
      stepResults: [{
        data: {
          skillId: 'build_blueprint',
          output: {
            blueprintId: 'cabin.nbt',
            origin: { x: 100, y: 80, z: 100 },
            rotation: 90,
            placedInBatch: 12,
            dugInBatch: 0,
            progress: { totalBlocks: 40, doneBlocks: 12, remainingBlocks: 28, completed: false },
          },
        },
      }],
    },
  }];
  const cp = syncBuildCheckpointFromEvents(goal, events, 12345);
  assert.equal(cp?.blueprintId, 'cabin.nbt');
  assert.equal(cp?.doneBlocks, 12);
  assert.ok(goal.notebook?.buildProgress?.includes('cabin.nbt @ (100,80,100) rot=90 12/40 (30%)'));

  const adv = buildLongHorizonAdvisory(goal, { inventory: [] }, { data: { containers: [] } }) as any;
  assert.equal(adv.milestoneStallWarning?.milestoneId, 'patrol');
  assert.equal(adv.projectCheckpoint?.blueprintId, 'cabin.nbt');
  assert.deepEqual(adv.patrolCycle, { completed: 0, max: 2 });

  // Patrol cycle 1 completes -> re-arms active milestone for cycle 2
  const queryPort = {
    query: () => ({ status: 'succeeded' as const, data: { value: true } }),
  };
  const c1 = evaluateAndAdvanceMilestones(goal, events, queryPort, 20000);
  assert.equal(goal.longHorizon?.cycleCount, 1);
  assert.equal(c1.activeMilestone?.id, 'patrol');
  assert.equal(goal.milestones?.[0]?.status, 'active');
  assert.ok(c1.summaryLine?.includes('【巡逻/循环 1/2】'));

  // Patrol cycle 2 completes -> finishes cleanly
  const c2 = evaluateAndAdvanceMilestones(goal, events, queryPort, 25000);
  assert.equal(goal.longHorizon?.cycleCount, 2);
  assert.equal(c2.activeMilestone, undefined);
  assert.equal(goal.milestones?.[0]?.status, 'done');
  assert.ok(c2.summaryLine?.includes('【巡逻/循环 2/2】已完成全部'));
});
