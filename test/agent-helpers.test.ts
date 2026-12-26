import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceReadOnlyStepGuard,
  isLocomotionOperation,
  positionMovementStalled,
  updatePositionProgress,
} from '../src/agent-progress.js';
import {
  evaluateGoalAssessment,
  evaluateReconciliation,
  recordBatchCollection,
  syncCollectionLedger,
} from '../src/agent-assessment.js';
import { buildDecisionContext } from '../src/agent-context.js';
import { buildReflexSnapshot } from '../src/survival.js';
import { emptyAgentState, type AgentEvent, type AgentGoal } from '../src/agent-contract.js';

function makeGoal(overrides: Partial<AgentGoal> = {}): AgentGoal {
  return {
    id: 'goal-1',
    owner: 'alice',
    revision: 1,
    originalRequest: '去 (10, 64, 0)',
    messages: [{ id: 'm1', text: '去 (10, 64, 0)', at: 1000 }],
    objective: '导航到指定坐标',
    criteria: [{
      id: 'c1',
      text: '到达 (10, 64, 0) 附近',
      checks: [{ kind: 'position_near', position: { x: 10, y: 64, z: 0 }, dimension: 'overworld', distance: 2 }],
    }],
    assumptions: [],
    remaining: ['到达 (10, 64, 0) 附近'],
    status: 'active',
    createdAt: 1000,
    deadline: 60_000,
    budget: { calls: 20, operations: 40, activeMs: 60_000 },
    noProgress: 0,
    lastState: '',
    ...overrides,
  };
}

test('updatePositionProgress normalizes dimension aliases and tracks genuine stalls', () => {
  const goal = makeGoal();
  updatePositionProgress(goal, { position: { x: 0, y: 64, z: 0 }, dimension: 'minecraft:overworld' });
  assert.equal(goal.positionProgress?.['c1:0']?.bestDistance, 10);
  assert.equal(goal.positionProgress?.['c1:0']?.stalls, 0);

  // Moving away past bestDistance + 1 accumulates stalls
  for (let i = 0; i < 6; i++) {
    updatePositionProgress(goal, { position: { x: -2, y: 64, z: 0 }, dimension: 'overworld' });
  }
  assert.equal(positionMovementStalled(goal), true);

  // Genuine approach resets stalls, and arriving with normalized dimension clears tracking
  updatePositionProgress(goal, { position: { x: 4, y: 64, z: 0 }, dimension: 'minecraft:overworld' });
  assert.equal(positionMovementStalled(goal), false);
  assert.equal(goal.positionProgress?.['c1:0']?.bestDistance, 6);

  updatePositionProgress(goal, { position: { x: 9.5, y: 64, z: 0 }, dimension: 'minecraft:overworld' });
  assert.equal(goal.positionProgress?.['c1:0'], undefined);
});

test('advanceReadOnlyStepGuard counts non-advancing decisions and resets on real writes', () => {
  const goal = makeGoal();
  for (let i = 0; i < 8; i++) {
    const res = advanceReadOnlyStepGuard(goal, { kind: 'propose', purpose: 'look around', operations: [{ type: 'look', yaw: 0, pitch: 0 }] });
    assert.equal(res.exceeded, false);
  }
  const tripped = advanceReadOnlyStepGuard(goal, { kind: 'wait', reason: 'wait', milliseconds: 500 });
  assert.equal(tripped.exceeded, true);
  assert.ok(tripped.reason);

  const reset = advanceReadOnlyStepGuard(goal, { kind: 'propose', purpose: 'move', operations: [{ type: 'move', controls: ['forward'], durationMs: 200 }] });
  assert.equal(reset.exceeded, false);
  assert.equal(goal.readOnlySteps, 0);
  assert.equal(isLocomotionOperation({ type: 'navigate', targetRef: '00000000-0000-4000-8000-000000000000', range: 1 }), true);
});

test('collection ledger lazily migrates batch events, deduplicates and persists new batch gains', () => {
  const goal = makeGoal();
  const makeStep = (count: number) => ({ data: { skillId: 'collect_items', collection: { source: 'collect_items', items: { oak_log: count } } } });
  const events: AgentEvent[] = [{
    id: 'e1', at: 1500, goalId: goal.id, revision: 1, kind: 'batch',
    data: { id: 'b1', stepResults: [makeStep(3)] },
  }];
  const migrated = syncCollectionLedger(goal, events);
  assert.deepEqual(migrated.totals, { oak_log: 3 });
  assert.deepEqual(goal.collectionTotals, { oak_log: 3 });

  // Duplicate batch id must not double count
  recordBatchCollection(goal, events, { id: 'b1', stepResults: [makeStep(3)] } as any, 'fallback');
  assert.deepEqual(goal.collectionTotals, { oak_log: 3 });

  // Distinct batch id persists onto goal.collectionTotals
  recordBatchCollection(goal, events, { id: 'b2', stepResults: [makeStep(2)] } as any, 'fallback');
  assert.deepEqual(goal.collectionTotals, { oak_log: 5 });
  assert.deepEqual(goal.collectionBatches, ['b1', 'b2']);
});

test('evaluateReconciliation requires a fresh post-action successful observation', () => {
  const goal = makeGoal({ pendingBatch: { id: 'b1', revision: 1, operations: [{ type: 'wait', durationMs: 10 }] } });
  const events: AgentEvent[] = [
    { id: 'obs-old', at: 1100, goalId: goal.id, revision: 1, kind: 'observation', data: { status: 'succeeded' } },
    { id: 'sub-1', at: 1200, goalId: goal.id, revision: 1, kind: 'submitted', data: { id: 'b1' } },
    { id: 'obs-new', at: 1300, goalId: goal.id, revision: 1, kind: 'observation', data: { status: 'succeeded' } },
  ];
  const bad = evaluateReconciliation({ goal, events, evidenceIds: ['obs-old'], controllerBusy: false });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.deepEqual(bad.eligibleFreshEvidenceIds, ['obs-new']);

  const ok = evaluateReconciliation({ goal, events, evidenceIds: ['obs-old', 'obs-new'], controllerBusy: false });
  assert.equal(ok.ok, true);
});

test('evaluateGoalAssessment enforces programmatic checks and blocks pending batches', () => {
  const goal = makeGoal();
  const events: AgentEvent[] = [
    { id: 'obs-1', at: 2000, goalId: goal.id, revision: 1, kind: 'observation', data: { status: 'succeeded', data: { position: { x: 0, y: 64, z: 0 }, dimension: 'overworld' } } },
  ];
  const assessment = {
    verdicts: [{ criterionId: 'c1', verdict: 'met' as const, evidenceIds: ['obs-1'], explanation: '已到达' }],
    omittedRequirements: [],
    summary: '已到达目标位置。',
  };

  // Unmet check overrides model met -> active
  const farActions = {
    query: () => ({ status: 'succeeded' as const, data: { position: { x: 0, y: 64, z: 0 }, dimension: 'minecraft:overworld' } }),
  };
  const rejected = evaluateGoalAssessment({ goal, events, result: assessment, actions: farActions, controllerBusy: false });
  assert.equal(rejected.ok, true);
  if (rejected.ok) {
    assert.equal(rejected.passed, false);
    assert.equal(rejected.nextStatus, 'active');
    assert.equal(rejected.assessment.verdicts[0].verdict, 'not_met');
  }

  // Met check completes goal
  const nearActions = {
    query: () => ({ status: 'succeeded' as const, data: { position: { x: 10, y: 64, z: 1 }, dimension: 'minecraft:overworld' } }),
  };
  const passed = evaluateGoalAssessment({ goal, events, result: assessment, actions: nearActions, controllerBusy: false });
  assert.equal(passed.ok, true);
  if (passed.ok) {
    assert.equal(passed.passed, true);
    assert.equal(passed.nextStatus, 'completed');
  }

  // Pending batch blocks assessment
  const blocked = evaluateGoalAssessment({
    goal: makeGoal({ pendingBatch: { id: 'b1', revision: 1, operations: [] } }),
    events, result: assessment, actions: nearActions, controllerBusy: false,
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.code, 'PENDING_BATCH');

  // Unverifiable criterion preserves model summary in playerMessage while keeping waiting_player status
  const unverifiableGoal = makeGoal({
    criteria: [{ id: 'c1', text: '查看并汇报周围有什么', unverifiable: true }],
  });
  const unverifiableRes = evaluateGoalAssessment({
    goal: unverifiableGoal,
    events,
    result: {
      verdicts: [{ criterionId: 'c1', verdict: 'met', evidenceIds: ['obs-1'], explanation: '已观察' }],
      omittedRequirements: [],
      summary: '周围有雪地、羊和 3 个村民。',
    },
    actions: nearActions,
    controllerBusy: false,
  });
  assert.equal(unverifiableRes.ok, true);
  if (unverifiableRes.ok) {
    assert.equal(unverifiableRes.passed, false);
    assert.equal(unverifiableRes.nextStatus, 'waiting_player');
    assert.ok(unverifiableRes.playerMessage?.includes('周围有雪地、羊和 3 个村民。'));
    assert.ok(unverifiableRes.playerMessage?.includes('请你核实'));
  }

  // Hybrid goal: programmatic physical check passes + pure reporting criterion ("完成后告诉玩家") -> completes cleanly!
  const hybridReportingGoal = makeGoal({
    criteria: [
      { id: 'c1', text: '到达目标点', checks: [{ kind: 'position_near', position: { x: 10, y: 64, z: 0 }, distance: 2, dimension: 'overworld' }] },
      { id: 'c2', text: '到达后告诉玩家当前位置并如实汇报', unverifiable: true },
    ],
  });
  const hybridReportingRes = evaluateGoalAssessment({
    goal: hybridReportingGoal,
    events,
    result: {
      verdicts: [
        { criterionId: 'c1', verdict: 'met', evidenceIds: ['obs-1'], explanation: '已到达' },
        { criterionId: 'c2', verdict: 'met', evidenceIds: ['obs-1'], explanation: '已汇报' },
      ],
      omittedRequirements: [],
      summary: '已到达 (10,64,0)。',
    },
    actions: nearActions,
    controllerBusy: false,
  });
  assert.equal(hybridReportingRes.ok, true);
  if (hybridReportingRes.ok) {
    assert.equal(hybridReportingRes.passed, true);
    assert.equal(hybridReportingRes.nextStatus, 'completed');
    assert.equal(hybridReportingRes.playerMessage, '已到达 (10,64,0)。');
  }

  // Hybrid goal with an unverified PHYSICAL criterion ("在门口放个好看的装饰") still stays waiting_player
  const hybridPhysicalGoal = makeGoal({
    criteria: [
      { id: 'c1', text: '到达目标点', checks: [{ kind: 'position_near', position: { x: 10, y: 64, z: 0 }, distance: 2, dimension: 'overworld' }] },
      { id: 'c2', text: '在门口搭好一个美观的花坛并告诉玩家', unverifiable: true },
    ],
  });
  const hybridPhysicalRes = evaluateGoalAssessment({
    goal: hybridPhysicalGoal,
    events,
    result: {
      verdicts: [
        { criterionId: 'c1', verdict: 'met', evidenceIds: ['obs-1'], explanation: '已到达' },
        { criterionId: 'c2', verdict: 'met', evidenceIds: ['obs-1'], explanation: '已搭好' },
      ],
      omittedRequirements: [],
      summary: '已到达并搭好花坛。',
    },
    actions: nearActions,
    controllerBusy: false,
  });
  assert.equal(hybridPhysicalRes.ok, true);
  if (hybridPhysicalRes.ok) {
    assert.equal(hybridPhysicalRes.passed, false);
    assert.equal(hybridPhysicalRes.nextStatus, 'waiting_player');
  }
});

test('buildDecisionContext includes goalId=null observations before first goal and summarizes containers', () => {
  const state = emptyAgentState();
  state.events.push({
    id: 'obs-init', at: 1000, goalId: null, revision: 0, kind: 'observation',
    data: { status: 'succeeded', data: { version: '1.21.1', position: { x: 1, y: 64, z: 1 } } },
  });
  const slots = Array.from({ length: 14 }, (_, i) => ({ name: `item_${i}`, count: 2, special: false }));
  const ctx = buildDecisionContext({
    state,
    actions: {
      query: (q: any) => q.type === 'container_memory'
        ? { status: 'succeeded', data: { containers: [{ position: { x: 1, y: 64, z: 2 }, slots }] } }
        : { status: 'succeeded', data: {} },
    },
    extra: { trigger: 'player_message' },
  }) as any;
  assert.equal(ctx.freshEvidenceId, 'obs-init');
  assert.equal(ctx.trigger, 'player_message');
  assert.equal(ctx.containerMemory.data.containers[0].items.length, 12);
  assert.equal(ctx.containerMemory.data.containers[0].itemsTruncated, true);

  const reflex = buildReflexSnapshot({ health: 18, oxygen: 4, inWater: true, headBlock: 'water', feetBlock: 'water', position: { x: 1, y: 62, z: 3 } }, 9999);
  assert.equal(reflex.inWater, true);
  assert.equal(reflex.headBlock, 'water');
  assert.equal(reflex.timestamp, 9999);
});
