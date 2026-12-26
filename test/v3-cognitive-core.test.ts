import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeStrategySignature, extractFailureDigest, StrategyGuard, summarizeLargeBatchEvent, ThreeTierProgress,
} from '../src/cognitive/failure-memory.js';
import { WorldModel, SpatialFailureHotspots, SectorMap, type WorldObservation } from '../src/cognitive/world-model.js';
import { buildFactLedger, verifySpeechAgainstFacts } from '../src/cognitive/fact-ledger.js';

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
const p = (x: number, z = -10) => ({ x, y: 66, z });
const failure = { code: 'NAV_NO_PROGRESS', message: '导航未取得进展' };
const build = (maxBlocks: number) => ({
  kind: 'skill', purpose: '施工' + maxBlocks,
  invocation: { id: 'build_blueprint', params: {
    blueprintId: 'large_oak_cabin.nbt', origin: p(84), maxBlocks, clearSite: maxBlocks === 32,
    supplyChests: [p(maxBlocks)],
  } },
});
const effects = Array.from({ length: 44 }, (_, i) => i === 43
  ? { type: 'operate', status: 'failed', error: failure, data: { reason: 'NO_PROGRESS' } }
  : { type: 'operate', status: 'succeeded', data: {
    operation: i < 19 ? 'place' : 'equip', position: p(i), extra: 'z'.repeat(950),
  } });
const step = { stepId: 'skill-0', status: 'error', error: failure,
  data: { skillId: 'build_blueprint', output: { reason: 'NO_PROGRESS' } },
  progress: [{ data: { doneBlocks: 167, totalBlocks: 404 } }], partialEffects: effects };
const batch = { id: 'batch', state: 'failed', stepResults: [step], lastResult: step };
const event = { kind: 'batch', id: 'event', at: 123, goalId: 'house', data: batch };

test('large batch projects 44 effects once, preserving partial progress separately from completion', () => {
  assert.ok(bytes(step) > 42000);
  const summary = summarizeLargeBatchEvent(batch);
  assert.ok(bytes(summary) < 2500);
  assert.equal(summary.failedStep, 'skill-0');
  assert.equal(summary.placedCount, 19);
  assert.equal(summary.effectCounts.place, 19);
  assert.equal(summary.firstError?.code, failure.code);
  assert.equal(summary.lastError?.code, failure.code);
  assert.equal(summary.outputSummary.doneBlocks, 167);
  assert.equal(summary.outputSummary.progressSource, 'last_report_before_action');
  assert.equal(summary.outputSummary.completed, undefined);
  assert.ok(summary.samplePositions.length > 0);
  const digest = extractFailureDigest(event, { decision: build(32), targetPos: p(87), botPos: p(90),
    previousBotPos: p(90), observedObstacle: 'oak_door', worldFingerprint: 'door' })!;
  assert.equal(digest.errorCode, failure.code);
  assert.equal(digest.failedPhase, 'approach_stand');
  assert.equal(digest.displacement, 0);
  assert.equal(digest.skill, 'build_blueprint');
  assert.equal(digest.goalId, 'house');
  assert.ok(JSON.stringify(digest).length <= 1200);
  assert.equal(extractFailureDigest({ state: 'completed', stepResults: [{ status: 'ok' }] }), undefined);
});

test('same door, different superficial arguments: block until physical or goal evidence changes', () => {
  const guard = new StrategyGuard();
  const c = { botPos: p(90.36), targetPos: p(87), dimension: 'overworld', revision: 4,
    relevantBlocks: { oak_door: 'open' }, relevantInventory: { glass: 3 } };
  guard.record(build(32), event, c);
  for (const max of [24, 24, 24, 24, 24, 16]) {
    const blocked = guard.checkBeforeExecute(build(max), { ...c, botPos: p(89.9) });
    assert.ok(!blocked.allowed);
    assert.equal(blocked.code, 'STRATEGY_REPEAT_BLOCKED');
    assert.ok(blocked.suggestedAlternatives.some(x => x.includes('站位')));
  }
  for (const change of [{ targetPos: p(88) }, { approach: 'north' }, { revision: 5 },
    { relevantBlocks: { oak_door: 'closed' } }, { relevantInventory: { glass: 4 } }, { botPos: p(88.36) }]) {
    assert.equal(guard.checkBeforeExecute(build(24), { ...c, ...change }).allowed, true);
  }
});

test('same oversize evidence: reject all four replays regardless of ID order or movement', () => {
  const guard = new StrategyGuard();
  const d = extractFailureDigest({ kind: 'error', data: { code: 'EVIDENCE_OUTPUT_TOO_LARGE', ids: ['a', 'b'] } })!;
  guard.recordFailure(d);
  for (let i = 1; i <= 4; i++) {
    const check = guard.checkBeforeExecute({ kind: 'read_evidence', ids: ['b','a'] }, 'state' + i);
    assert.ok(!check.allowed);
    assert.equal(check.repeatCount, i);
    assert.match(check.counterfactualGuidance, /摘要/);
  }
  assert.ok(guard.checkBeforeExecute({ kind: 'read_evidence', ids: ['a'] }).allowed);
  assert.equal(guard.getPromptDigest().recentFailures.length, 1);
  assert.deepEqual(guard.getPromptDigest(0).bannedStrategies, []);
});

test('guard distinguishes resolved targets, ignores refs, query order and script budgets', () => {
  const guard = new StrategyGuard();
  const nav = (targetRef: string) => ({ kind: 'propose', operations: [{ type: 'navigate', targetRef, range: 0 }] });
  const c = { targetPositions: { a: p(87), b: p(87), c: p(89) } };
  const digest = guard.record(nav('a'), { state: 'failed', lastResult: { error: failure } }, c);
  assert.equal(digest?.operation, 'navigate');
  assert.deepEqual(digest?.targetPos, p(87));
  assert.ok(!guard.checkBeforeExecute(nav('b'), c).allowed);
  assert.ok(guard.checkBeforeExecute(nav('c'), c).allowed);
  const q = { type: 'find_blocks', names: ['stone','coal_ore'] };
  const err = extractFailureDigest({ kind: 'query', data: { query: q, result: { status: 'error', error: 'UNKNOWN_BLOCK' } } })!;
  assert.equal(err.errorCode, 'UNKNOWN_BLOCK');
  guard.recordFailure(err);
  assert.ok(!guard.checkBeforeExecute({ kind: 'query', query: { ...q, names: [...q.names].reverse() } }).allowed);
  const script = (maxOps: number) => ({ invocation: { id: 'run_script', params: { code: 'await sim.state()', maxOps } } });
  assert.equal(computeStrategySignature(script(12)), computeStrategySignature(script(40)));
  const learned = { kind: 'skill', invocation: { id: 'run_learned_skill', params: { name: 'combat_engage' } } };
  guard.record(learned, { kind: 'error', data: { code: 'LEARNED_SKILL_NOT_FOUND' } });
  const denied = guard.checkBeforeExecute(learned);
  assert.ok(!denied.allowed);
  assert.match(denied.counterfactualGuidance, /combat_engage/);
});

test('only new verified maxima reset the stall counter; discovery and strategy credits are bounded', () => {
  const t = new ThreeTierProgress(2, 1);
  t.observe({ doneBlocks: 149, verifiedChecks: 0, targetItems: 0 });
  for (const key of ['a', 'a', 'b', 'c']) t.observe({ discovery: key, effectiveStrategy: key });
  assert.equal(t.noProgress, 5);
  assert.equal(t.infoProgress, 2);
  assert.equal(t.strategyProgress, 1);
  assert.equal(t.observe({ doneBlocks: 167 }).noProgress, 0);
  t.observe({ doneBlocks: 149 });
  assert.equal(t.observe({ doneBlocks: 167 }).noProgress, 2);
  assert.equal(t.observe({ verifiedChecks: 1 }).noProgress, 0);
  assert.equal(t.observe({ targetItems: 1 }).taskProgress, 3);
});

test('sectors: negative coordinates, LRU cap, dimension isolation and expiry', () => {
  let now = 100;
  const map = new SectorMap(() => now);
  for (let i = 0; i < 128; i++) map.recordObservation({ position: p(i * 16), dimension: 'overworld' });
  map.lookup('minecraft:overworld', p(0));
  map.recordObservation({ position: p(-1), dimension: 'overworld', biome: 'snowy_plains' });
  assert.equal(map.snapshot().sectors.length, 128);
  assert.equal(map.lookup('overworld', p(16)), undefined);
  assert.equal(map.lookup('overworld', p(-2))?.sectorX, -1);
  const first = map.suggestUnexploredDirection(p(-2), 'wood')!;
  assert.ok(first.unexplored);
  map.markResourceExhausted('overworld', first.target, 'wood');
  assert.ok(map.isSectorExhausted('overworld', first.target, 'wood'));
  assert.ok(!map.isSectorExhausted('the_end', first.target, 'wood'));
  assert.notEqual(map.suggestUnexploredDirection(p(-2), 'wood')!.direction, first.direction);
  now += 300000;
  assert.ok(!map.isSectorExhausted('overworld', first.target, 'wood'));
});

test('spatial hot spots expire, invalidate on nearby block updates, and round-trip by value', () => {
  let now = 0;
  const clock = () => now;
  const hot = new SpatialFailureHotspots(clock);
  for (let i = 0; i < 65; i++) hot.recordSpatialFailure('overworld', p(i), 'stand', 'door');
  assert.equal(hot.snapshot().length, 64);
  assert.ok(!hot.isHotspot('overworld', p(0)));
  const model = new WorldModel([], clock);
  model.hotspots.restore(hot.snapshot());
  model.recordObservation({ position: p(5), dimension: 'overworld', blockUpdates: [p(4)] });
  assert.ok(!model.hotspots.isHotspot('overworld', p(6)));
  assert.ok(hot.isHotspot('overworld', p(6), 'stand'));
  const restored = new WorldModel([], clock);
  restored.restore(JSON.parse(JSON.stringify(model.snapshot())));
  assert.deepEqual(restored.snapshot(), model.snapshot());
  now = 300001;
  assert.equal(restored.hotspots.getNearbyHotspots('overworld', p(10)).length, 0);
});

test('joint attention prefers authorized owner, preserves unknown fields and caps brief size', () => {
  const model = new WorldModel(['Alex','Sam']);
  const snap = (x: number): WorldObservation => ({
    position: p(0), dimension: 'overworld', resourceBlocks: ['oak_log','coal_ore'], chestCount: 2,
    entities: [{ username: 'Other', position: p(1) }, { username: 'Sam', position: p(2) },
      { username: 'Alex', position: p(x), yaw: 1.2, velocity: p(0, 0), health: 6, heldItem: 'oak_planks' },
      { name: 'cow', position: p(0) }],
  });
  const player = model.recordObservation(snap(7))!;
  assert.equal(player.name, 'Alex');
  assert.equal(player.lowHealth, true);
  assert.equal(player.activity, 'building');
  assert.equal(model.recordObservation(snap(5))?.trend, 'approaching');
  assert.equal(model.recordObservation(snap(6))?.trend, 'moving_away');
  assert.equal(model.recordObservation(snap(6))?.trend, 'stationary');
  const brief = model.buildCompactBrief(p(0), 'overworld');
  assert.deepEqual(brief.animals, ['cow']);
  assert.equal(brief.chestCount, 2);
  assert.ok(bytes(brief) < 600 && bytes(player) < 300);
  const other = model.recordObservation({ ...snap(0), entities: [{ username: 'Sam', position: p(1) }] });
  assert.equal(other?.activity, 'unknown');
  assert.equal(other?.lowHealth, undefined);
  assert.equal(model.recordObservation({ ...snap(0), entities: [] }), undefined);
});

const deliveries = [{ player: 'Alex', item: 'spruce_planks', count: 2, recipientConfirmed: false as const }];
const facts = {
  snapshot: { position: p(1), dimension: 'overworld', health: 9, food: 0, inventory: [{ name: 'oak_log', count: 4 }] },
  baselineInventory: { oak_log: 1 },
  lastBatch: { state: 'failed', lastResult: { status: 'error', error: { code: 'PLACEMENT_CHANGED' },
    partialEffects: [{ type: 'operate', status: 'failed', data: { operation: 'place', item: 'crafting_table' } }] } },
  receipts: { deliveries },
};
test('ledger blocks four contradictory claims and accepts qualified statements', () => {
  const ledger = buildFactLedger(facts);
  assert.equal(ledger.inventoryDeltaSinceGoal.oak_log, 3);
  assert.equal(ledger.food, 0);
  assert.equal(ledger.recentUnconfirmedDeliveries[0].playerPickupConfirmed, false);
  for (const [claim, expected] of [
    ['正在跟着你呢', 'false_follow'], ['一直跟着', 'false_follow'],
    ['已经放好了工作台', 'false_placement'], ['已经做好了木镐', 'false_craft'],
    ['已经交到你手上', 'false_delivery'], ['你已经收到了', 'false_delivery'],
  ]) {
    const res = verifySpeechAgainstFacts(claim, ledger);
    assert.ok(!res.ok, claim);
    assert.equal(res.violations[0].kind, expected);
  }
  for (const honest of ['没做好木镐', '工作台还没放好', '我没在跟着你', '已丢出两块云杉木板，你收到了吗？', '不能确认你已经收到了']) {
    assert.ok(verifySpeechAgainstFacts(honest, ledger).ok, honest);
  }
});

test('verified receipts, running action, matching item decrease and pickups support speech', () => {
  const ledger = buildFactLedger({ ...facts, baselineInventory: { crafting_table: 1 },
    activeAction: { status: 'running', skill: 'follow_player_for' },
    receipts: { deliveries, crafts: [{ item: 'wooden_pickaxe', count: 1 }] }, confirmedPickups: deliveries });
  assert.equal(ledger.recentUnconfirmedDeliveries.length, 0);
  assert.equal(ledger.inventoryDeltaSinceGoal.crafting_table, -1);
  assert.ok(verifySpeechAgainstFacts('正在跟着你，已经放好了工作台，已经做好了木镐，你已经收到了', ledger).ok);
  const unrelated = buildFactLedger({ ...facts, baselineInventory: { stone: 1 } });
  assert.ok(!verifySpeechAgainstFacts('工作台已经放好了', unrelated).ok);
  assert.ok(verifySpeechAgainstFacts('工作台已经放好了', unrelated, { confirmedBlocks: ['crafting_table'] }).ok);

  // P1-2 regression: honest plank/generic/house completions pass when backed; unbacked deliveries without receipts fail.
  const craftedPlanks = buildFactLedger({
    snapshot: { position: p(1), dimension: 'overworld', health: 20, food: 20, inventory: [{ name: 'oak_planks', count: 4 }] },
    baselineInventory: { oak_log: 1 },
    lastBatch: { state: 'completed', lastResult: { status: 'succeeded', data: { skillId: 'craft_item' } } },
    receipts: { crafts: [{ item: 'oak_planks', count: 4 }] },
  });
  for (const honest of ['已经做好了木板', '木板做好了', '已经做好了', '做完了', '房子造好了']) {
    assert.ok(verifySpeechAgainstFacts(honest, craftedPlanks).ok, `expected honest claim to pass: ${honest}`);
  }
  for (const unbackedDelivery of ['已经交到你手上', '你已经收到了', '已经交给你了', '交给你了', '我把木头交给你了', '给你了']) {
    const check = verifySpeechAgainstFacts(unbackedDelivery, craftedPlanks);
    assert.ok(!check.ok, `expected unbacked delivery to fail: ${unbackedDelivery}`);
    assert.equal(check.violations[0].kind, 'false_delivery');
  }
});

test('large inventory remains bounded without losing speech evidence outside the prompt', () => {
  const inventory = Array.from({ length: 90 }, (_, i) => ({ name: 'long_item_name_' + i, count: 10 }));
  inventory.push({ name: 'wooden_pickaxe', count: 1 });
  const ledger = buildFactLedger({ ...facts, snapshot: { inventory }, baselineInventory: {},
    containers: [{ position: p(12), items: inventory }] });
  assert.ok(bytes(ledger) < 1200);
  assert.ok(ledger.truncated);
  assert.ok(verifySpeechAgainstFacts('已经做好了木镐', ledger).ok);
});

test('unresolved high-level build cannot evade the recorded physical failure', () => {
  const guard = new StrategyGuard();
  guard.record(build(32), event, { targetPos: p(87), worldFingerprint: 'door' });
  assert.equal(guard.checkBeforeExecute(build(16), 'door').allowed, false);
  const next = build(16);
  assert.ok(guard.checkBeforeExecute({ ...next, invocation: {
    id: next.invocation.id, params: { ...next.invocation.params, standPos: p(88) },
  } }, 'door').allowed);
  assert.ok(guard.checkBeforeExecute(build(16), 'cleared').allowed);
});

test('missing skill cannot be repaired by changing args; resource order is immaterial', () => {
  const guard = new StrategyGuard();
  const learned = (count: number) => ({ kind: 'skill', invocation: {
    id: 'run_learned_skill', params: { name: 'explore_for_resource', args: { count } },
  } });
  guard.record(learned(1), { kind: 'error', data: { code: 'LEARNED_SKILL_NOT_FOUND' } });
  assert.ok(!guard.checkBeforeExecute(learned(5)).allowed);
  const builtin = (blocks: string[]) => ({ kind: 'skill', invocation: { id: 'explore_for_resource', params: { blocks } } });
  assert.ok(guard.checkBeforeExecute(builtin(['coal_ore'])).allowed);
  assert.equal(computeStrategySignature(builtin(['stone','coal_ore'])), computeStrategySignature(builtin(['coal_ore','stone'])));
});

test('ledger snapshots are immutable and partial pickup never certifies a full handoff', () => {
  const ledger = buildFactLedger({ ...facts, activeAction: { running: true, status: 'completed', skill: 'follow_player_for' },
    containers: [{ position: p(2), items: { carrot: 2 } }],
    confirmedPickups: [{ player: 'Alex', item: 'spruce_planks', count: 1 }] });
  assert.equal(ledger.activeAction.isFollowing, false);
  assert.equal(ledger.recentUnconfirmedDeliveries[0].count, 1);
  assert.equal(ledger.containers[0].items.carrot, 2);
  assert.throws(() => { ledger.activeAction.isFollowing = true; });
  assert.ok(!verifySpeechAgainstFacts('你已经收到了', ledger, { player: 'Alex' }).ok);
  assert.ok(verifySpeechAgainstFacts('已经丢出不代表你已经收到了', ledger).ok);
});
