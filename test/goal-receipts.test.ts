import test from 'node:test';
import assert from 'node:assert/strict';
import { goalCheckSchema, verifyGoalCheck, type GoalCheck } from '../src/goal-verification.js';
import { goalReceiptsFromEvents, type GoalReceipts } from '../src/goal-receipts.js';

const position = { x: 10, y: 64, z: -20 };
const targetRef = '11111111-1111-4111-8111-111111111111';
const followEffect = (durationMs = 3000, ref = targetRef) => ({ status: 'succeeded', type: 'operate',
  data: { operation: 'follow', targetRef: ref, evidence: 'follow_interval_elapsed', durationMs } });
const followStep = (status = 'ok', durationMs = 3000, elapsedMs = durationMs) => ({ status,
  data: { skillId: 'follow_player_for', output: { follow: { player: 'Alice', targetRef, durationMs, elapsedMs,
    evidence: 'follow_interval_elapsed' } } }, partialEffects: [followEffect(durationMs)] });
const depositEffect = (overrides: Record<string, unknown> = {}) => ({ status: 'succeeded', type: 'operate',
  data: { operation: 'container_transfer', transfer: { direction: 'deposit', item: 'oak_log', count: 2,
    position, dimension: 'overworld', containerBefore: 0, containerAfter: 2,
    containerDelta: 2, inventoryDelta: -2, ...overrides } } });
const batch = (id: string, stepResults: unknown[]) => ({ id, stepResults });
const events = (...batches: unknown[]) => batches.map((data, index) => ({ goalId: 'goal', kind: 'batch', data,
  id: `event-${index}` }));
const noWorld = { query: () => { throw new Error('receipt checks must not query the world'); } };
const emptyReceipts: GoalReceipts = { follows: [], deposits: [] };

test('followed_for requires one completed skill interval, not a model claim or summed intervals', () => {
  const check: GoalCheck = { kind: 'followed_for', player: 'alice', durationMs: 3000 };
  assert.equal(verifyGoalCheck(check, noWorld).value, 'unknown');
  assert.equal(verifyGoalCheck(check, noWorld, {}, emptyReceipts).value, false);
  const short = goalReceiptsFromEvents(events(batch('a', [followStep('ok', 1500)]), batch('b', [followStep('ok', 1500)])), 'goal');
  assert.equal(verifyGoalCheck(check, noWorld, {}, short).value, false);
  const complete = goalReceiptsFromEvents(events(batch('a', [followStep('ok', 3000)])), 'goal');
  assert.equal(verifyGoalCheck(check, noWorld, {}, complete).value, true);
  assert.equal(verifyGoalCheck({ ...check, player: 'bob' }, noWorld, {}, complete).value, false);
});

test('cancelled, timed-out, partial, forged or receipt-only follow steps cannot pass', () => {
  const check: GoalCheck = { kind: 'followed_for', player: 'alice', durationMs: 3000 };
  for (const status of ['cancelled', 'timeout', 'partial', 'error']) {
    const receipts = goalReceiptsFromEvents(events(batch(status, [followStep(status)])), 'goal');
    assert.equal(verifyGoalCheck(check, noWorld, {}, receipts).value, false);
  }
  const missingNative = followStep();
  missingNative.partialEffects = [];
  assert.equal(goalReceiptsFromEvents(events(batch('missing', [missingNative])), 'goal').follows.length, 0);
  const wrongNative = followStep();
  wrongNative.partialEffects = [followEffect(2000)];
  assert.equal(goalReceiptsFromEvents(events(batch('wrong', [wrongNative])), 'goal').follows.length, 0);
  const wrongTarget = followStep();
  wrongTarget.partialEffects = [followEffect(3000, '22222222-2222-4222-8222-222222222222')];
  assert.equal(goalReceiptsFromEvents(events(batch('wrong-target', [wrongTarget])), 'goal').follows.length, 0);
  const shortElapsed = followStep('ok', 3000, 2999);
  assert.equal(goalReceiptsFromEvents(events(batch('short', [shortElapsed])), 'goal').follows.length, 0);
});

test('follow receipts are scoped to the goal and duplicate batch mirrors count once', () => {
  const step = followStep();
  const receipts = goalReceiptsFromEvents([
    ...events(batch('same', [step])), { goalId: 'other', kind: 'batch', data: batch('same', [step]) },
    { goalId: 'goal', kind: 'batch', data: batch('same', [step, step]) },
  ], 'goal');
  assert.equal(receipts.follows.length, 1);
});

test('container deposits are bound to item, stable position and dimension with strict deltas', () => {
  const check: GoalCheck = { kind: 'container_deposited_at_least', item: 'oak_log', count: 2, position, dimension: 'overworld' };
  assert.equal(verifyGoalCheck(check, noWorld).value, 'unknown');
  const receipts = goalReceiptsFromEvents(events(batch('deposit', [{ status: 'ok', partialEffects: [depositEffect()] }])), 'goal');
  assert.equal(verifyGoalCheck(check, noWorld, {}, receipts).value, true);
  assert.equal(verifyGoalCheck({ ...check, position: { ...position, x: 11 } }, noWorld, {}, receipts).value, false);
  assert.equal(verifyGoalCheck({ ...check, dimension: 'the_nether' }, noWorld, {}, receipts).value, false);
  assert.equal(verifyGoalCheck({ ...check, item: 'spruce_log' }, noWorld, {}, receipts).value, false);
  assert.equal(verifyGoalCheck({ ...check, count: 3 }, noWorld, {}, receipts).value, false);
});

test('container receipt rejects inconsistent, failed and unrelated transfer evidence', () => {
  for (const overrides of [
    { direction: 'withdraw' }, { containerDelta: 1 }, { inventoryDelta: -1 },
    { containerBefore: 1, containerAfter: 2, containerDelta: 1 },
    { position: { x: 1.5, y: 64, z: 2 } }, { count: 0 }, { dimension: '' },
  ]) {
    const receipts = goalReceiptsFromEvents(events(batch('bad', [{ status: 'ok', partialEffects: [depositEffect(overrides)] }])), 'goal');
    assert.deepEqual(receipts.deposits, []);
  }
  const failed = depositEffect(); failed.status = 'cancelled';
  assert.equal(goalReceiptsFromEvents(events(batch('failed', [{ status: 'ok', partialEffects: [failed] }])), 'goal').deposits.length, 0);
  const unrelated = { status: 'succeeded', type: 'craft', data: { operation: 'craft', transfer: depositEffect().data.transfer } };
  assert.equal(goalReceiptsFromEvents(events(batch('craft', [{ status: 'ok', partialEffects: [unrelated] }])), 'goal').deposits.length, 0);
});

test('multiple successful deposits aggregate, but unrelated goals do not', () => {
  const receipts = goalReceiptsFromEvents([
    ...events(batch('one', [{ status: 'ok', partialEffects: [depositEffect()] }]),
      batch('two', [{ status: 'ok', partialEffects: [depositEffect({ containerBefore: 2, containerAfter: 4 })] }])),
    { goalId: 'other', kind: 'batch', data: batch('other', [{ status: 'ok', partialEffects: [depositEffect()] }]) },
  ], 'goal');
  assert.equal(verifyGoalCheck({ kind: 'container_deposited_at_least', item: 'oak_log', count: 4, position, dimension: 'overworld' },
    noWorld, {}, receipts).value, true);
});

test('inventory_at_most is a fresh total-inventory check and malformed observations stay unknown', () => {
  const check: GoalCheck = { kind: 'inventory_at_most', item: 'oak_log', count: 0 };
  assert.equal(verifyGoalCheck(check, { query: () => ({ status: 'succeeded', data: { inventory: [{ name: 'oak_log', count: 1 }] } }) }).value, false);
  assert.equal(verifyGoalCheck(check, { query: () => ({ status: 'succeeded', data: { inventory: [] } }) }).value, true);
  assert.equal(verifyGoalCheck(check, { query: () => ({ status: 'succeeded', data: { inventory: [{ name: 'oak_log', count: -1 }] } }) }).value, 'unknown');
  assert.equal(verifyGoalCheck(check, { query: () => ({ status: 'failed' }) }).value, 'unknown');
  assert.equal(verifyGoalCheck(check, { query: () => ({ status: 'succeeded', data: {} }) }).value, 'unknown');
});

test('new durable check schema enforces bounds and required stable destination', () => {
  for (const check of [
    { kind: 'inventory_at_most', item: 'oak_log', count: 0 },
    { kind: 'followed_for', player: 'alice', durationMs: 30_000 },
    { kind: 'container_deposited_at_least', item: 'oak_log', count: 1, position, dimension: 'overworld' },
    { kind: 'smelted_at_least', item: 'iron_ingot', count: 2 },
  ]) assert.equal(goalCheckSchema.safeParse(check).success, true);
  for (const check of [
    { kind: 'inventory_at_most', item: 'oak_log', count: -1 },
    { kind: 'followed_for', player: 'alice', durationMs: 99 },
    { kind: 'container_deposited_at_least', item: 'oak_log', count: 1, position },
    { kind: 'container_deposited_at_least', item: 'oak_log', count: 1, position: { x: 1.5, y: 64, z: 2 }, dimension: 'overworld' },
    { kind: 'smelted_at_least', item: 'iron_ingot', count: 0 },
  ]) assert.equal(goalCheckSchema.safeParse(check).success, false);
});

test('smelted_at_least trusts only succeeded furnace_take inventory_delta receipts', () => {
  const check: GoalCheck = { kind: 'smelted_at_least', item: 'iron_ingot', count: 2 };
  assert.equal(verifyGoalCheck(check, noWorld).value, 'unknown');
  assert.equal(verifyGoalCheck(check, noWorld, {}, emptyReceipts).value, false);

  const smeltEffect = (gained = 2, overrides: Record<string, unknown> = {}) => ({
    status: 'succeeded',
    type: 'operate',
    data: { operation: 'furnace_take', evidence: 'inventory_delta', item: 'iron_ingot', gained, ...overrides },
  });
  const okReceipts = goalReceiptsFromEvents(events(batch('smelt-1', [{ status: 'ok', partialEffects: [smeltEffect(2)] }])), 'goal');
  assert.equal(verifyGoalCheck(check, noWorld, {}, okReceipts).value, true);
  assert.equal(verifyGoalCheck({ kind: 'smelted_at_least', item: 'gold_ingot', count: 1 }, noWorld, {}, okReceipts).value, false);

  // Reject craft/dig or non-succeeded effects
  const rejected = goalReceiptsFromEvents(events(batch('bad-smelt', [{
    status: 'ok',
    partialEffects: [
      { status: 'failed', type: 'operate', data: { operation: 'furnace_take', evidence: 'inventory_delta', item: 'iron_ingot', gained: 2 } },
      { status: 'succeeded', type: 'operate', data: { operation: 'craft', evidence: 'inventory_delta', item: 'iron_ingot', gained: 2 } },
    ],
  }])), 'goal');
  assert.equal(verifyGoalCheck(check, noWorld, {}, rejected).value, false);
});

test('delivered_to_player requires deliver_to_player skill ok plus matching native toss inventory_delta', () => {
  const check = { kind: 'delivered_to_player' as const, player: 'Alice', item: 'oak_log', count: 3 };
  const valid = goalReceiptsFromEvents(events(
    batch('d1', [{
      status: 'ok',
      data: {
        skillId: 'deliver_to_player',
        output: { delivery: { player: 'alice', item: 'oak_log', count: 2, evidence: 'inventory_delta', recipientConfirmed: false } },
      },
      partialEffects: [
        { status: 'succeeded', type: 'operate', data: { operation: 'toss', item: 'oak_log', evidence: 'inventory_delta', removed: 2 } },
      ],
    }]),
    batch('d2', [{
      status: 'ok',
      data: {
        skillId: 'deliver_to_player',
        output: { delivery: { player: 'alice', item: 'oak_log', count: 1, evidence: 'inventory_delta', recipientConfirmed: false } },
      },
      partialEffects: [
        { status: 'succeeded', type: 'operate', data: { operation: 'toss', item: 'oak_log', evidence: 'inventory_delta', removed: 1 } },
      ],
    }]),
  ), 'goal');
  assert.equal(verifyGoalCheck(check, noWorld, {}, valid).value, true);

  // Forged without native toss effect, or wrong skillId, or recipientConfirmed=true -> rejected
  const spoofed = goalReceiptsFromEvents(events(
    batch('d-fake', [{
      status: 'ok',
      data: {
        skillId: 'deliver_to_player',
        output: { delivery: { player: 'alice', item: 'oak_log', count: 3, evidence: 'inventory_delta', recipientConfirmed: false } },
      },
      partialEffects: [
        { status: 'failed', type: 'operate', data: { operation: 'toss', item: 'oak_log', evidence: 'inventory_delta', removed: 3 } },
      ],
    }]),
  ), 'goal');
  assert.equal(verifyGoalCheck(check, noWorld, {}, spoofed).value, false);
});

test('canonical #logs and #planks tags match any wood species across collection, inventory, and receipts', () => {
  const actions = {
    query: (q: any) => q.type === 'snapshot'
      ? { status: 'succeeded', data: { inventory: [{ name: 'spruce_log', count: 2 }, { name: 'birch_log', count: 1 }, { name: 'spruce_planks', count: 4 }, { name: 'stone', count: 10 }] } }
      : { status: 'failed' },
  };
  assert.equal(verifyGoalCheck({ kind: 'collected_at_least', item: '#logs', count: 3 }, noWorld, { spruce_log: 2, birch_log: 1, stone: 9 }).value, true);
  assert.equal(verifyGoalCheck({ kind: 'collected_at_least', item: '#logs', count: 4 }, noWorld, { spruce_log: 2, birch_log: 1, stone: 9 }).value, false);
  assert.equal(verifyGoalCheck({ kind: 'inventory_at_least', item: '#logs', count: 3 }, actions).value, true);
  assert.equal(verifyGoalCheck({ kind: 'inventory_at_least', item: '#planks', count: 4 }, actions).value, true);
  assert.equal(verifyGoalCheck({ kind: 'inventory_at_most', item: '#logs', count: 3 }, actions).value, true);
  assert.equal(verifyGoalCheck({ kind: 'inventory_at_most', item: '#logs', count: 2 }, actions).value, false);

  const receipts = goalReceiptsFromEvents(events(
    batch('dl1', [{
      status: 'ok',
      data: { skillId: 'deliver_to_player', output: { delivery: { player: 'alice', item: 'spruce_log', count: 2, evidence: 'inventory_delta', recipientConfirmed: false } } },
      partialEffects: [{ status: 'succeeded', type: 'operate', data: { operation: 'toss', item: 'spruce_log', evidence: 'inventory_delta', removed: 2 } }],
    }]),
  ), 'goal');
  assert.equal(verifyGoalCheck({ kind: 'delivered_to_player', player: 'alice', item: '#logs', count: 2 }, noWorld, {}, receipts).value, true);
});

test('crafted_at_least verifies crafted crafting_table/tools from craft receipts even after placing table on ground', () => {
  const check: GoalCheck = { kind: 'crafted_at_least', item: 'crafting_table', count: 1 };
  assert.equal(goalCheckSchema.safeParse(check).success, true);

  const receipts = goalReceiptsFromEvents(events(
    batch('c1', [{
      status: 'ok',
      partialEffects: [
        { status: 'succeeded', type: 'operate', data: { operation: 'craft_output', item: 'oak_planks', evidence: 'inventory_delta', gained: 4 } },
        { status: 'succeeded', type: 'operate', data: { operation: 'craft', item: 'crafting_table', evidence: 'inventory_delta', gained: 1 } },
      ],
    }]),
  ), 'goal');
  // Empty inventory (table placed on ground) still passes crafted_at_least
  assert.equal(verifyGoalCheck(check, noWorld, {}, receipts).value, true);
  assert.equal(verifyGoalCheck({ kind: 'crafted_at_least', item: '#planks', count: 4 }, noWorld, {}, receipts).value, true);
  assert.equal(verifyGoalCheck({ kind: 'crafted_at_least', item: 'furnace', count: 1 }, noWorld, {}, receipts).value, false);
});

test('block_nearby verifies presence of placed blocks via find_blocks without fixed coordinates', () => {
  const check: GoalCheck = { kind: 'block_nearby', name: 'chest', radius: 8 };
  assert.equal(goalCheckSchema.safeParse(check).success, true);

  let seenQuery: any;
  const withChest = {
    query: (q: any) => {
      seenQuery = q;
      if (q.type === 'find_blocks') return { status: 'succeeded', data: { blocks: [{ name: 'chest', position: { x: 2, y: 64, z: 0 } }] } };
      return { status: 'failed' };
    },
  };
  assert.equal(verifyGoalCheck(check, withChest).value, true);
  assert.deepEqual(seenQuery, { type: 'find_blocks', names: ['chest'], radius: 8, limit: 4 });

  const noChest = {
    query: (q: any) => q.type === 'find_blocks' ? { status: 'succeeded', data: { blocks: [] } } : { status: 'failed' },
  };
  assert.equal(verifyGoalCheck(check, noChest).value, false);
});

test('blueprint_completed matches placeholder template name against generated .nbt receipt while rejecting mismatched names', () => {
  const receipts: GoalReceipts = {
    follows: [],
    deposits: [],
    builds: [{
      blueprintId: 'oak_cabin_5x5.nbt',
      origin: { x: 93, y: 64, z: 4 },
      rotation: 0,
      doneBlocks: 81,
      totalBlocks: 81,
      completed: true,
    }],
  };
  assert.equal(verifyGoalCheck({ kind: 'blueprint_completed', blueprintId: 'cabin' }, noWorld, {}, receipts).value, true);
  assert.equal(verifyGoalCheck({ kind: 'blueprint_completed', blueprintId: 'oak_cabin_5x5' }, noWorld, {}, receipts).value, true);
  assert.equal(verifyGoalCheck({ kind: 'blueprint_completed', blueprintId: 'oak_cabin_5x5.nbt' }, noWorld, {}, receipts).value, true);
  assert.equal(verifyGoalCheck({ kind: 'blueprint_completed', blueprintId: 'tower' }, noWorld, {}, receipts).value, false);
  assert.equal(verifyGoalCheck({ kind: 'blueprint_completed', blueprintId: 'other_cabin.nbt' }, noWorld, {}, receipts).value, false);
});
