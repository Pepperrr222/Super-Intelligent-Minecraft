import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AgentLoop, type AgentLoopOptions } from '../src/agent-loop.js';
import { agentDecisionSchema, agentStateSchema, emptyAgentState } from '../src/agent-contract.js';
import { brainSystemPrompt, brainPromptManifest } from '../src/agent-brain.js';
import { MemoryAgentStore } from '../src/agent-store.js';
import { createCompanionSkills } from '../src/companion-skills.js';
import { WorldModel } from '../src/cognitive/world-model.js';
import { TaskScheduler } from '../src/scheduler.js';
import type { ControllerPort, ControllerResult, Task } from '../src/task.js';
import { fixture, makeItem } from './fixtures.js';

const goal = (objective: string, mode = 'new') => ({
  kind: 'goal', mode, objective, assumptions: [], criteria: [{ id: 'c1', text: objective, unverifiable: true }],
});
const stop = { kind: 'blocked', reason: '测试结束' };
const pos = { x: 2, y: 64, z: 3 };
const stand = { ...pos, x: 3 };
const build = (maxBlocks: number) => ({ kind: 'skill', purpose: '按蓝图续建', invocation: {
  id: 'build_blueprint', params: { blueprintId: 'house', origin: pos, maxBlocks },
} });

test('V3 validates optional cognitive fields strictly and reduces both approved system prompts by at least 75%', () => {
  const legacy = { kind: 'respond', text: '好' };
  for (const decision of [legacy, goal('砍树'), build(16), { kind: 'read_evidence', ids: ['e'] }]) {
    assert.ok(agentDecisionSchema.safeParse(decision).success);
    assert.ok(agentDecisionSchema.safeParse({ ...decision, thought: '附近有树', diagnosis: '被门挡住', hypothesis: '换站位' }).success);
    for (const key of ['thought', 'diagnosis', 'hypothesis']) {
      assert.equal(agentDecisionSchema.safeParse({ ...decision, [key]: '字'.repeat(301) }).success, false);
    }
    assert.equal(agentDecisionSchema.safeParse({ ...decision, invented: true }).success, false);
  }
  assert.ok(agentStateSchema.safeParse(emptyAgentState()).success);
  const manifest = brainPromptManifest();
  assert.equal(manifest.version, 'sim-v4-0');
  assert.equal(brainSystemPrompt('decision'), brainSystemPrompt('decision', 'goal_step'));
  for (const trigger of ['player_message', 'goal_step'] as const) {
    const system = brainSystemPrompt('decision', trigger);
    assert.equal(manifest.prompts.find(p => p.trigger === trigger)?.system, system);
    assert.ok(Buffer.byteLength(system) <= 85248 / 4); // measured sim-v2-37
    assert.ok(system.includes('trigger=' + trigger));
  }
});


// Real loop, validator, skill registry, snapshots and scheduler. Only the model and
// native controller are scripted. No network or Minecraft server is involved.
function harness(decide: (p: any) => unknown, hold = false, options: AgentLoopOptions = {}) {
  const { actions, bot, slots } = fixture('1.21.1');
  bot.entity.position.set(pos.x, pos.y, pos.z);
  slots[9] = makeItem('oak_log', 7);
  const store = new MemoryAgentStore();
  const inputs: any[] = [], submitted: Task[] = [];
  const replies: string[] = [], cancels: string[] = [];
  let begin!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const controller: ControllerPort = {
    busy: false, stop: release,
    async execute({ taskId, planRevision, step }) {
      begin();
      if (hold) await gate;
      const error = { code: 'NAV_NO_PROGRESS', message: '站位不可达' };
      return {
        taskId, planRevision, stepId: step.id, status: hold ? 'cancelled' : 'error', leaseState: 'free',
        error, partialEffects: Array.from({ length: 44 }, () => ({
          type: 'operate', status: 'failed', error, data: { operation: 'navigate', path: 'x'.repeat(960) },
        })) as ControllerResult['partialEffects'],
        data: { skillId: step.skill?.id, output: { doneBlocks: 167, totalBlocks: 404, failedStands: [stand] } },
      };
    },
  };
  const skills = createCompanionSkills();
  const scheduler = new TaskScheduler(controller, undefined, skills);
  const submit = scheduler.submit.bind(scheduler), cancel = scheduler.cancel.bind(scheduler);
  scheduler.submit = task => { submitted.push(task); return submit(task); };
  scheduler.cancel = (id, reason) => { cancels.push(id); return cancel(id, reason); };
  const loop = new AgentLoop({ onMessage: () => () => {}, send: (_, text) => { replies.push(text); } },
    actions, controller, scheduler, {
      owners: ['alice'], survival: false, skills, store, maxOperations: 256,
      model: { async complete(req) {
        const p = JSON.parse(req.user);
        inputs.push(p);
        return JSON.stringify(decide(p));
      } }, ...options,
    });
  const send = (text: string) => loop.handle({ id: randomUUID(), player: 'alice', text, receivedAt: Date.now() });
  return { loop, send, started, replies, inputs, cancels, submitted, store, position: bot.entity.position, actions, slots };
}

for (const command of ['到了，开始种地', '停下来去砍树']) {
  test('social answers leave follow running and the executive handles ' + command, { timeout: 6000 }, async t => {
    let started = false;
    const h = harness(p => {
      if (p.trigger === 'player_message') return goal(p.message.text, started ? 'amend' : 'new');
      if (started) return stop;
      started = true;
      return { kind: 'skill', purpose: '跟随', invocation: {
        id: 'follow_player_for', params: { player: 'alice', durationMs: 60000 },
      } };
    }, true);
    t.after(() => { h.loop.stop(); h.actions.dispose(); });
    await h.send('跟我走');
    await h.started;
    const count = h.inputs.length;
    const replies = h.replies.length;
    await h.send('你在干嘛？');
    await h.send('背包有啥？');
    await h.send('加油');
    assert.match(h.replies[replies]!, /跟着你/);
    assert.match(h.replies[replies + 1]!, /oak_log.*7/);
    assert.match(h.replies[replies + 2]!, /加油/);
    assert.equal(h.cancels.length, 0);
    assert.equal(h.inputs.length, count);
    await h.send(command);
    await h.loop.whenIdle();
    assert.ok(h.cancels.length);
    assert.equal(h.loop.snapshot.goal?.objective, command);
    assert.equal(h.inputs[count].factLedger.activeAction.isFollowing, true);
    assert.equal(h.inputs[count].catalog, undefined);
    assert.equal(h.inputs[count].queryContracts, undefined);
    assert.ok(h.inputs[1].skills.length);
    assert.ok(h.inputs[1].worldBrief);
  });
}

test('physical retries are blocked before submission until a world change, then failed stands are avoided', async t => {
  let turn = 0;
  const h = harness(p => {
    if (p.trigger === 'player_message') return goal('建房');
    switch (++turn) {
      case 1: return build(32);
      case 2: return build(24);
      case 3:
        h.position.x += 2;
        return { kind: 'query', query: { type: 'snapshot' } };
      case 4: return build(24);
      default: return stop;
    }
  });
  t.after(() => { h.loop.stop(); h.actions.dispose(); });
  await h.send('建房');
  await h.loop.whenIdle();
  const blocked = h.inputs.find(p => p.lastFailure?.data.code === 'STRATEGY_REPEAT_BLOCKED');
  assert.ok(blocked?.lastFailure.data.counterfactualGuidance);
  assert.ok(blocked.lastFailure.data.suggestedAlternatives.length);
  assert.equal(blocked.failureDigest[0].errorCode, 'NAV_NO_PROGRESS');
  assert.ok(blocked.bannedStrategies.length);
  assert.equal(h.submitted.length, 2);
  assert.equal(h.submitted[0].steps[0].skill!.params.maxBlocks, 32);
  assert.deepEqual(h.submitted[1].steps[0].skill!.params.avoidStands, [stand]);
  const saved = h.store.load();
  assert.ok(agentStateSchema.safeParse(saved).success);
  assert.ok((saved.worldModel as any).hotspots.some((v: any) => v.position.x === stand.x));
});

test('V5.2 补充配方标签匹配的合金后能重提能量板，拾取无关物品不会解除限制', async t => {
  const craft = { kind: 'skill', purpose: '制作能量板', invocation: {
    id: 'craft_item', params: { item: 'mekanism:energy_tablet', count: 2 },
  } };
  let turn = 0;
  const h = harness(p => {
    if (p.trigger === 'player_message') return goal('制作能量板');
    switch (++turn) {
      case 1: return craft;
      case 2: h.slots[11] = makeItem('dirt', 1, 11); return { kind: 'query', query: { type: 'snapshot' } };
      case 3: return craft;
      case 4: h.slots[10]!.count++; return { kind: 'query', query: { type: 'snapshot' } };
      case 5: return craft;
      default: return stop;
    }
  }, false, { loadedMods: ['mekanism'] });
  t.after(() => { h.loop.stop(); h.actions.dispose(); });
  h.slots[10] = Object.assign(makeItem('iron_ingot', 3, 10), { name: 'mekanism:alloy_infused' });
  await h.send('制作能量板');
  await h.loop.whenIdle();
  assert.equal(h.inputs[4].lastFailure?.data.code, 'STRATEGY_REPEAT_BLOCKED');
  assert.equal(h.submitted.length, 2);
});

test('read_evidence returns a summarized batch while the original large event stays durable', async t => {
  let step = 0;
  const h = harness(p => {
    if (p.trigger === 'player_message') return goal('建房');
    if (++step === 1) return build(32);
    if (step === 2) return { kind: 'read_evidence', ids: [p.lastTool.id] };
    return stop;
  });
  t.after(() => { h.loop.stop(); h.actions.dispose(); });
  await h.send('建房');
  await h.loop.whenIdle();
  const events = h.loop.snapshot.events;
  const original = events.find(e => e.kind === 'batch');
  assert.ok(Buffer.byteLength(JSON.stringify(original)) > 42000);
  const record = h.inputs.at(-1).lastTool.data.records[0];
  assert.equal(record.summarized, true);
  assert.equal(record.data.lastError.code, 'NAV_NO_PROGRESS');
  assert.equal(record.data.outputSummary.doneBlocks, 167);
  assert.ok(Buffer.byteLength(JSON.stringify(record)) < 2500);
  assert.ok(!events.some(e => (e.data as any)?.code === 'EVIDENCE_OUTPUT_TOO_LARGE'));
});

test('false following receives one correction and a second false answer is never sent', async t => {
  const h = harness(() => ({ kind: 'respond', text: '正在跟着你呢' }));
  t.after(() => { h.loop.stop(); h.actions.dispose(); });
  await h.send('你跟着我吗？');
  await h.loop.whenIdle();
  assert.equal(h.inputs.length, 2);
  assert.match(h.inputs[1].correction, /FACT_CONFLICT/);
  assert.equal(h.replies.some(r => r.includes('正在跟着')), false);
  assert.match(h.replies.at(-1)!, /确认/);
});

for (const kind of ['finish', 'respond']) {
  test('failed build corrects false placement in ' + kind, async t => {
    let step = 0;
    const h = harness(p => {
      if (p.trigger === 'player_message') return goal('搭建工作台');
      if (++step === 1) return build(32);
      if (p.correction) return { kind: 'respond', text: '工作台还没放好。' };
      const summary = '已经放好了工作台';
      return kind === 'respond' ? { kind, text: summary } : { kind, assessment: {
        verdicts: [{ criterionId: 'c1', verdict: 'met', evidenceIds: [p.lastTool.id], explanation: summary }],
        omittedRequirements: [], summary,
      } };
    });
    t.after(() => { h.loop.stop(); h.actions.dispose(); });
    await h.send('搭建工作台');
    await h.loop.whenIdle();
    assert.match(h.inputs.at(-1).correction, /FACT_CONFLICT/);
    assert.match(h.replies.at(-1)!, /还没放好/);
    assert.ok(!h.replies.some(r => r.includes('已经放好了')));
  });
}

test('a large non-batch evidence id produces only one size error across four reads', async t => {
  let id = '', step = 0;
  const h = harness(p => {
    if (p.trigger === 'player_message') return goal('了解周围');
    if (++step === 1) return { kind: 'query', query: { type: 'operation_schema', types: ['place'] } };
    id ||= p.lastTool.id;
    return step <= 5 ? { kind: 'read_evidence', ids: [id] } : stop;
  });
  t.after(() => { h.loop.stop(); h.actions.dispose(); });
  const query = h.actions.query.bind(h.actions);
  h.actions.query = q => {
    const result = query(q);
    if ((q as any).type === 'operation_schema' && result.status === 'succeeded') {
      Object.assign(result.data as object, { extra: '字'.repeat(5000) });
    }
    return result;
  };
  await h.send('了解周围');
  await h.loop.whenIdle();
  const codes = h.loop.snapshot.events.filter(e => e.kind === 'error').map(e => (e.data as any).code);
  assert.equal(codes.filter(c => c === 'EVIDENCE_OUTPUT_TOO_LARGE').length, 1);
  assert.equal(codes.filter(c => c === 'STRATEGY_REPEAT_BLOCKED').length, 3);
  assert.equal(h.submitted.length, 0);
});

test('reloading the world cache preserves stands, respects explicit exclusions and invalidates on a nearby change', async t => {
  const store = new MemoryAgentStore();
  const initial = emptyAgentState();
  const world = new WorldModel(['alice']);
  world.hotspots.recordSpatialFailure('overworld', stand, 'navigation', 'NAV_NO_PROGRESS');
  initial.worldModel = world.snapshot();
  store.save(initial);
  let changed!: (dimension: string, p: typeof pos) => void;
  let step = 0;
  const h = harness(p => {
    if (p.trigger === 'player_message') return goal('建房');
    if (++step === 1) return build(32);
    if (step === 2) {
      changed('minecraft:overworld', stand);
      return build(24);
    }
    if (step === 3) {
      const decision = build(8);
      return { ...decision, invocation: { ...decision.invocation, params: {
        ...decision.invocation.params, origin: { ...pos, x: 5 }, avoidStands: [pos],
      } } };
    }
    return stop;
  }, false, { store, subscribeWorld: (_, update) => { changed = update!; return () => {}; } });
  h.loop.start();
  t.after(() => { h.loop.stop(); h.actions.dispose(); });
  await h.send('建房');
  await h.loop.whenIdle();
  assert.deepEqual(h.submitted.map(s => s.steps[0].skill!.params.avoidStands), [[stand], undefined, [pos]]);
});

test('failed query reaches the next prompt, a player amendment clears the ban', async t => {
  let turn = 0;
  const h = harness(p => {
    if (p.trigger === 'player_message') return goal(p.message.text, turn ? 'amend' : 'new');
    return ++turn === 3 || turn === 5 ? stop : { kind: 'query', query: { type: 'find_blocks', names: ['definitely_unknown_block'] } };
  });
  t.after(() => { h.loop.stop(); h.actions.dispose(); });
  await h.send('找资源');
  await h.loop.whenIdle();
  assert.ok(h.inputs[2].failureDigest.length);
  assert.equal(h.inputs[3].lastFailure.data.code, 'STRATEGY_REPEAT_BLOCKED');
  await h.send('改变方向再找');
  await h.loop.whenIdle();
  assert.equal(h.inputs[5].bannedStrategies, undefined);
  assert.equal(h.inputs[5].lastFailure, undefined);
  assert.equal(h.loop.snapshot.events.filter(e => e.kind === 'query').length, 2);
});

test('social LLM rejection or failure during active work falls back deterministically without interrupting the batch', { timeout: 6000 }, async t => {
  let startedFollow = false;
  const h = harness((p: any) => {
    if (p.trigger === 'player_message') return goal(p.message.text, 'new');
    if (startedFollow) return stop;
    startedFollow = true;
    return { kind: 'skill', purpose: '跟随', invocation: { id: 'follow_player_for', params: { player: 'alice', durationMs: 60_000 } } };
  }, true, {
    simpleRoute: () => false,
    simpleModel: {
      async complete() {
        // Fabricated claim that SocialResponder will reject with SOCIAL_FACT_ALIGNMENT_REJECTED.
        return '我已经做好了木镐并交到你手上了！';
      },
    },
  });
  t.after(() => { h.loop.stop(); h.actions.dispose(); });
  await h.send('跟着我');
  await h.started;
  const execCount = h.inputs.length;
  const replyStart = h.replies.length;
  await h.send('今天天气真不错呀');
  await h.send('你在干嘛呢？背包有啥？');
  assert.equal(h.cancels.length, 0, 'social rejection must never cancel active batch');
  assert.equal(h.inputs.length, execCount, 'social message must never fall through to executive loop');
  assert.equal(h.replies.length, replyStart + 2, 'deterministic fallback replies should still be sent');
  assert.ok(!h.replies.slice(replyStart).some(r => r.includes('木镐')), 'fabricated social claim must not be sent');
  assert.match(h.replies[replyStart + 1]!, /跟着你.*oak_log.*7/);
});
