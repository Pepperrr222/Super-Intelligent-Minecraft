import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFactLedger, verifySpeechAgainstFacts } from '../src/cognitive/fact-ledger.js';
import { evaluateGoalAssessment, areAllGoalCriteriaProgrammaticallyMet } from '../src/agent-assessment.js';
import { AgentLoop } from '../src/agent-loop.js';
import { ActionController } from '../src/controller.js';
import { SkillRegistry } from '../src/skill-runtime.js';
import { TaskScheduler } from '../src/scheduler.js';
import { loadCompanionPersona } from '../src/companion-persona.js';
import type { AgentEvent, AgentGoal } from '../src/agent-contract.js';
import { fixture } from './fixtures.js';

function baseGoal(overrides: Partial<AgentGoal> = {}): AgentGoal {
  return {
    id: 'goal-roast-chicken',
    owner: 'Doctor_Pepper',
    revision: 1,
    originalRequest: '我想吃一盘烤鸡',
    messages: [{ id: 'm1', text: '我想吃一盘烤鸡', at: 1000 }],
    objective: '为玩家 Doctor_Pepper 做一盘烤鸡并交给他',
    criteria: [
      { id: 'c1', text: '获得至少 1 份烤鸡', checks: [{ kind: 'inventory_at_least', item: 'cooked_chicken', count: 1 }] },
      { id: 'c2', text: '把烤鸡交给 Doctor_Pepper', checks: [{ kind: 'delivered_to_player', player: 'Doctor_Pepper', item: 'cooked_chicken', count: 1 }] },
    ],
    assumptions: [],
    remaining: ['获得至少 1 份烤鸡', '把烤鸡交给 Doctor_Pepper'],
    status: 'active',
    createdAt: 1000,
    deadline: Date.now() + 60_000,
    budget: { calls: 20, operations: 60, activeMs: 60_000 },
    noProgress: 0,
    lastState: '',
    collectionTotals: {},
    collectionBatches: [],
    ...overrides,
  };
}

test('Unified FactLedger recognizes smelted and delivered items after they leave bot inventory', () => {
  const ledger = buildFactLedger({
    snapshot: { inventory: [] },
    receipts: {
      smelts: [{ item: 'cooked_chicken', count: 1 }],
      deliveries: [{ player: 'Doctor_Pepper', item: 'cooked_chicken', count: 1, recipientConfirmed: false }],
    },
  });
  // Smelted & tossed to player's feet is truthful even though inventory is now 0.
  assert.equal(verifySpeechAgainstFacts('烤鸡已经烤好，放到您脚边了。', ledger, { player: 'Doctor_Pepper' }).ok, true);
  // Future-tense plan phrasing is also allowed.
  assert.equal(verifySpeechAgainstFacts('烤好后我会亲手交给您。', ledger, { player: 'Doctor_Pepper' }).ok, true);
  // Claiming the player already picked it up without confirmation is still caught.
  const overstated = verifySpeechAgainstFacts('您已经收到烤鸡啦！', ledger, { player: 'Doctor_Pepper' });
  assert.equal(overstated.ok, false);
  for (const text of ['先生已拾取。', '烤鸡已做好并交到先生手中。', '烤鸡已按配方做好并交到您手中，先生。']) {
    assert.equal(verifySpeechAgainstFacts(text, ledger, { player: 'Doctor_Pepper' }).ok, false);
  }
  // Fabricating an item never crafted, smelted, held, or delivered is still caught.
  const fake = verifySpeechAgainstFacts('已经做好铁镐了。', ledger, { player: 'Doctor_Pepper' });
  assert.equal(fake.ok, false);
});

test('Conservation-law goal verification credits delivered items toward inventory_at_least on the same goal', () => {
  const goal = baseGoal();
  const events: AgentEvent[] = [
    {
      id: 'ev-smelt',
      at: 2000,
      goalId: goal.id,
      revision: 1,
      kind: 'batch',
      data: {
        id: 'b-smelt',
        state: 'completed',
        stepResults: [{
          status: 'ok',
          data: { skillId: 'smelt_items', output: { output: 'cooked_chicken', smelted: 1 } },
          partialEffects: [{
            type: 'operate',
            status: 'succeeded',
            data: { operation: 'furnace_take', item: 'cooked_chicken', evidence: 'inventory_delta', gained: 1 },
          }],
        }],
      },
    },
    {
      id: 'ev-deliver',
      at: 3000,
      goalId: goal.id,
      revision: 1,
      kind: 'batch',
      data: {
        id: 'b-deliver',
        state: 'completed',
        stepResults: [{
          status: 'ok',
          data: {
            skillId: 'deliver_to_player',
            output: {
              delivery: {
                player: 'Doctor_Pepper',
                item: 'cooked_chicken',
                count: 1,
                evidence: 'inventory_delta',
                recipientConfirmed: false,
              },
            },
          },
          partialEffects: [{
            type: 'operate',
            status: 'succeeded',
            data: { operation: 'toss', item: 'cooked_chicken', evidence: 'inventory_delta', removed: 1 },
          }],
        }],
      },
    },
    {
      id: 'ev-obs',
      at: 4000,
      goalId: goal.id,
      revision: 1,
      kind: 'observation',
      data: { status: 'succeeded', data: { inventory: [] } },
    },
  ];
  const actions = {
    query: (q: { type: string }) => q.type === 'snapshot'
      ? { status: 'succeeded' as const, data: { inventory: [] } }
      : { status: 'succeeded' as const, data: { value: false } },
  };

  const prog = areAllGoalCriteriaProgrammaticallyMet({ goal, events, actions, controllerBusy: false });
  assert.equal(prog.met, true);

  const evalRes = evaluateGoalAssessment({
    goal,
    events,
    actions,
    controllerBusy: false,
    dialogueMode: 'natural',
    result: {
      verdicts: [
        { criterionId: 'c1', verdict: 'met', evidenceIds: ['ev-smelt', 'ev-obs'], explanation: '已烤出 1 份烤鸡' },
        { criterionId: 'c2', verdict: 'met', evidenceIds: ['ev-deliver', 'ev-obs'], explanation: '已丢到玩家脚边' },
      ],
      omittedRequirements: [],
      summary: '烤鸡已经烤好放到您脚边了。',
    },
  });
  assert.equal(evalRes.ok, true);
  if (evalRes.ok) {
    assert.equal(evalRes.passed, true);
    assert.equal(evalRes.nextStatus, 'completed');
  }
});

test('AgentLoop completes cleanly when all checks pass even if finish prose overstates pickup or hits schema error', async t => {
  const { actions } = fixture();
  const registry = new SkillRegistry();
  const controller = new ActionController(actions, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  const sent: string[] = [];
  const persona = loadCompanionPersona({ cwd: 'test', preset: 'jarvis', env: {} });

  let turn = 0;
  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: (_, text) => sent.push(text) },
    actions,
    controller,
    scheduler,
    {
      botName: 'SIMCompanion',
      persona,
      survival: false,
      skills: registry,
      model: {
        async complete(req) {
          const parsed = JSON.parse(req.user);
          const input = parsed.input ?? parsed;
          if (input.trigger === 'player_message') {
            return JSON.stringify({
              kind: 'goal',
              mode: 'new',
              objective: '给玩家烤鸡',
              criteria: [
                { id: 'c1', text: '获得烤鸡', checks: [{ kind: 'inventory_at_least', item: 'cooked_chicken', count: 1 }] },
                { id: 'c2', text: '交给玩家', checks: [{ kind: 'delivered_to_player', player: 'Doctor_Pepper', item: 'cooked_chicken', count: 1 }] },
              ],
              assumptions: [],
              speech: '收到，先生。',
            });
          }
          turn++;
          if (turn === 1) {
            // Simulate a completed delivery batch directly in the event log via a look batch?
            // Easier: trigger finish with overstated pickup prose after injecting delivery receipt below.
            return JSON.stringify({
              kind: 'finish',
              assessment: {
                verdicts: [
                  { criterionId: 'c1', verdict: 'met', evidenceIds: [input.freshEvidenceId], explanation: 'ok' },
                  { criterionId: 'c2', verdict: 'met', evidenceIds: [input.freshEvidenceId], explanation: 'ok' },
                ],
                omittedRequirements: [],
                summary: '烤鸡已经烤好并交到您手里啦，您已经收到了！',
              },
            });
          }
          return 'not-valid-json';
        },
      },
    },
  );
  t.after(() => loop.stop());

  // Seed goal with a real delivery receipt before finish runs
  await loop.handle({ id: 'm-start', player: 'Doctor_Pepper', text: '给我一只烤鸡', receivedAt: Date.now() });
  await loop.whenIdle();

  // Inject real delivery batch into state events, reactivate, and let next turn either finish or hit schema error -> auto-settle!
  const internal = loop as any;
  const goal = internal.state.goal as AgentGoal;
  assert.ok(goal);
  internal.state.events.push({
    id: 'ev-deliv-1',
    at: Date.now(),
    goalId: goal.id,
    revision: goal.revision,
    kind: 'batch',
    data: {
      id: 'b-deliv-1',
      state: 'completed',
      stepResults: [{
        status: 'ok',
        data: {
          skillId: 'deliver_to_player',
          output: {
            delivery: {
              player: 'Doctor_Pepper',
              item: 'cooked_chicken',
              count: 1,
              evidence: 'inventory_delta',
              recipientConfirmed: false,
            },
          },
        },
        partialEffects: [{
          type: 'operate',
          status: 'succeeded',
          data: { operation: 'toss', item: 'cooked_chicken', evidence: 'inventory_delta', removed: 1 },
        }],
      }],
    },
  });
  goal.status = 'active';
  internal.kick();
  await loop.whenIdle();

  assert.equal(loop.snapshot.goal?.status, 'completed', `expected completed, got ${loop.snapshot.goal?.status}`);
  assert.ok(sent.some(line => line.includes('脚边') && !line.includes('试了几次没走通')), sent.join(' | '));
});

test('合成消耗只抵扣同一目标的取料检查，不抵扣保留库存、无关产物、失败或重复回执', () => {
  const roast = 'farmersdelight:roast_chicken_block', onion = 'farmersdelight:onion';
  const goal = baseGoal({ criteria: [
    { id: 'a', text: '从箱子取得洋葱', checks: [{ kind: 'inventory_at_least', item: onion, count: 1 }] },
    { id: 'b', text: '制作烤鸡', checks: [{ kind: 'crafted_at_least', item: roast, count: 1 }] },
  ] });
  const craft = (id: string, item: string, status = 'succeeded'): AgentEvent => ({
    id, kind: 'batch', goalId: goal.id, at: 2000, revision: 1, data: {
      id, stepResults: [{ status: 'ok', partialEffects: [{ type: 'operate', status,
        data: { operation: 'craft_output', evidence: 'inventory_delta', item, gained: 1, consumed: [{ item: onion, count: 1 }] } }] }],
    },
  });
  const actions = { query: () => ({ status: 'succeeded' as const, data: { inventory: [] } }) };
  const check = (...events: AgentEvent[]) => areAllGoalCriteriaProgrammaticallyMet({ goal, events, actions, controllerBusy: false });
  const success = craft('success', roast);
  assert.equal(check(success).met, true);
  assert.equal(check(craft('wrong', 'bread')).verification[0].checks[0].value, false);
  assert.equal(check(craft('fail', roast, 'failed')).receipts.consumed?.length, 0);
  assert.equal(check({ ...success, goalId: 'another' }).receipts.consumed?.length, 0);
  assert.equal(check(success, success).receipts.consumed?.length, 1);
  goal.criteria[0].text = '取得并保留一颗洋葱';
  assert.equal(check(success).met, false);
});

test('AgentLoop exposes criteriaStatus and auto-settles instead of pausing when model loops after delivery already satisfies all checks', async (t) => {
  const { actions } = fixture();
  const registry = new SkillRegistry();
  const controller = new ActionController(actions, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  const sent: string[] = [];
  const persona = loadCompanionPersona({ cwd: 'test', preset: 'jarvis', env: {} });
  let seenCriteriaStatus: unknown = undefined;

  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: (_, text) => sent.push(text) },
    actions,
    controller,
    scheduler,
    {
      botName: 'SIMCompanion',
      persona,
      survival: false,
      skills: registry,
      model: {
        async complete(req) {
          const parsed = JSON.parse(req.user);
          const input = parsed.input ?? parsed;
          if (input.trigger === 'player_message') {
            return JSON.stringify({
              kind: 'goal',
              mode: 'new',
              objective: '做一盘烤鸡交给 Doctor_Pepper',
              criteria: [
                { id: 'c1', text: '获得至少 1 份烤鸡', checks: [{ kind: 'inventory_at_least', item: 'cooked_chicken', count: 1 }] },
                { id: 'c2', text: '把烤鸡交给 Doctor_Pepper', checks: [{ kind: 'delivered_to_player', player: 'Doctor_Pepper', item: 'cooked_chicken', count: 1 }] },
              ],
              assumptions: [],
              speech: '收到，先生。',
            });
          }
          if (input.criteriaStatus) seenCriteriaStatus = input.criteriaStatus;
          // Simulate a hesitant model that keeps querying observe_targets instead of calling finish.
          return JSON.stringify({
            kind: 'query',
            query: { type: 'observe_targets', itemNames: ['cooked_chicken'], radius: 8, limit: 8 },
          });
        },
      },
    },
  );
  t.after(() => loop.stop());

  await loop.handle({ id: 'm-start', player: 'Doctor_Pepper', text: '做一盘烤鸡给我', receivedAt: Date.now() });
  await loop.whenIdle();

  const internal = loop as any;
  const goal = internal.state.goal as AgentGoal;
  assert.ok(goal);
  internal.state.events.push({
    id: 'ev-deliv-rc',
    at: Date.now(),
    goalId: goal.id,
    revision: goal.revision,
    kind: 'batch',
    data: {
      id: 'b-deliv-rc',
      state: 'completed',
      stepResults: [{
        status: 'ok',
        data: {
          skillId: 'deliver_to_player',
          output: {
            delivery: {
              player: 'Doctor_Pepper',
              item: 'cooked_chicken',
              count: 1,
              evidence: 'inventory_delta',
              recipientConfirmed: false,
            },
          },
        },
        partialEffects: [{
          type: 'operate',
          status: 'succeeded',
          data: { operation: 'toss', item: 'cooked_chicken', evidence: 'inventory_delta', removed: 1 },
        }],
      }],
    },
  });
  goal.status = 'active';
  goal.noProgress = 0;
  goal.readOnlySteps = 0;
  internal.kick();
  await loop.whenIdle();

  assert.equal((seenCriteriaStatus as any)?.allProgrammaticChecksMet, true);
  assert.equal(loop.snapshot.goal?.status, 'completed', `expected completed, got ${loop.snapshot.goal?.status}`);
  assert.ok(sent.some(line => line.includes('脚边')), sent.join(' | '));
});
