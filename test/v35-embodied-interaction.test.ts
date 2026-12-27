import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { AgentLoop, type AgentLoopOptions } from '../src/agent-loop.js';
import { agentDecisionSchema, agentStateSchema, emptyAgentState } from '../src/agent-contract.js';
import { brainPromptManifest } from '../src/agent-brain.js';
import { MemoryAgentStore } from '../src/agent-store.js';
import { createCompanionSkills } from '../src/companion-skills.js';
import { loadCompanionPersona } from '../src/companion-persona.js';
import { CompanionRuntime } from '../src/runtime.js';
import { CompanionPresence } from '../src/companion-presence.js';
import { computePlayerLookTarget } from '../src/observation.js';
import { WorldModel } from '../src/cognitive/world-model.js';
import { packCognitiveContext } from '../src/cognitive/context-projector.js';
import { classifyPlayerMessageFast, deterministicSocialReply, formatSteeringAck } from '../src/cognitive/social-stream.js';
import { DiagnosticBus } from '../src/diagnostics.js';
import { TaskScheduler } from '../src/scheduler.js';
import type { ControllerPort } from '../src/task.js';
import { fixture, makeItem } from './fixtures.js';

function scene(yaw = 0, pitch = 0) {
  const viewer: any = { id: 1, username: 'alice', position: new Vec3(0.5, 64, 0.5), yaw, pitch };
  const blocks = new Map<string, string>();
  const bot: any = { entities: { 1: viewer }, blockAt(p: Vec3) {
    const name = blocks.get(p.toString()) ?? 'air';
    return name === 'unknown' ? null : { name, position: p };
  } };
  return { bot, viewer, set: (x: number, y: number, z: number, name = 'oak_log') =>
    blocks.set(new Vec3(x, y, z).toString(), name), cast: (max?: number) => computePlayerLookTarget(bot, viewer, max) };
}

for (const [direction, yaw, pitch, x, y, z, face, distance] of [
  ['north', 0, 0, 0, 65, -3, 'south', 2.5],
  ['south', Math.PI, 0, 0, 65, 3, 'north', 2.5],
  ['west', Math.PI/2, 0, -3, 65, 0, 'east', 2.5],
  ['east', -Math.PI/2, 0, 3, 65, 0, 'west', 2.5],
  ['up', 0, Math.PI/2, 0, 69, 0, 'down', 3.38],
  ['down', 0, -Math.PI/2, 0, 62, 0, 'up', 2.62],
] as const) {
  test('Mineflayer gaze faces ' + direction, () => {
    const s = scene(yaw, pitch);
    s.set(x,y,z);
    const hit = s.cast()!;
    assert.deepEqual(hit.position, { x, y, z });
    assert.equal(hit.kind, 'block');
    assert.equal(hit.face, face);
    assert.equal(hit.name, 'oak_log');
    assert.ok(Math.abs(hit.distance - distance) < 1e-8);
  });
}

test('gaze respects loaded cells, liquid, range, crouching and invalid angles', () => {
  const s = scene();
  assert.equal(s.cast(), undefined);
  s.set(0,65,-11);
  assert.equal(s.cast(), undefined);
  s.set(0,65,-1,'water');
  s.set(0,65,-4);
  assert.equal(s.cast(3.49), undefined);
  assert.equal(s.cast(3.5)?.name, 'oak_log');
  s.set(0,65,-2,'unknown');
  assert.equal(s.cast(), undefined);
  s.viewer.pitch = -Math.PI/2;
  s.viewer.crouching = true;
  s.set(0,63,0);
  assert.ok(Math.abs(s.cast()!.distance - 1.27) < 1e-8);
  s.viewer.pitch = NaN;
  assert.equal(s.cast(), undefined);
});

test('gaze selects nearest entity AABB, never through walls or missing chunks', () => {
  const s = scene();
  s.bot.entities[2] = { id: 2, name: 'zombie', type: 'hostile', position: new Vec3(.5,64,-3), height: 1.9, width: .6 };
  s.bot.entities[3] = { id: 3, username: 'bob', type: 'player', position: new Vec3(.5,64,-2) };
  s.set(0,65,-5);
  assert.equal(s.cast()?.name, 'bob');
  assert.equal(s.cast()?.distance, 2.2);
  s.bot.entities[4] = { id: 4, name: 'item', position: new Vec3(.5,65.5,-1.5),
    getDroppedItem: () => ({ name: 'bread', count: 1 }) };
  assert.equal(s.cast()?.entityKind, 'item');
  assert.equal(s.cast()?.name, 'bread');
  s.set(0,65,-1,'stone');
  assert.equal(s.cast()?.name, 'stone');
  s.set(0,65,-1,'unknown');
  assert.equal(s.cast(), undefined);
});

const target = { kind: 'block' as const, position: { x: 0, y: 65, z: -4 }, name: 'oak_log', distance: 3.5, face: 'south' };
test('shared attention is compact, drops age independently and a missing gaze clears immediately', () => {
  let now = 100;
  const world = new WorldModel(['alice'], () => now);
  const player = { username: 'alice', position: target.position, velocity: target.position, yaw: .25, pitch: .1,
    heldItem: 'diamond_pickaxe', health: 20, lookTarget: target, recentDrop: { name: 'bread', at: now, position: target.position } };
  const snapshot = { dimension: 'overworld', position: target.position, entities: [player] };
  const p = world.recordObservation(snapshot)!;
  assert.ok(Buffer.byteLength(JSON.stringify(p)) < 450);
  assert.deepEqual(p.lookTarget, target);
  assert.equal(p.recentDrop?.name, 'bread');
  now += 14999;
  const moved = world.recordObservation({ ...snapshot, entities: [{ username: 'alice', position: target.position }] })!;
  assert.equal(moved.lookTarget, undefined);
  assert.equal(moved.recentDrop?.name, 'bread');
  now++;
  assert.equal(world.player.getContext()?.recentDrop, undefined);
});

test('steering requires a running goal and leaves control, memory and new tasks to the executive', () => {
  const classify = (messageText: string, extra = {}) => classifyPlayerMessageFast({
    messageText, hasActiveGoal: true, isRunningAction: true, ...extra,
  });
  for (const [mode, cases] of Object.entries({
    constraint: ['别砍白桦','只砍橡木','留点木头','别碰那个箱子','慢点','小心岩浆','离我近点','别用橡木','别砍白桦，只砍橡木','别砍白桦木，只砍橡木，顺便留点木头'],
    retarget: ['换我面前这棵','别挖这个','别放这','放我指的这里','往左移两格','换右边那个','别挖了挖这个'],
  })) for (const text of cases) {
    const result = classify(text);
    assert.equal(result.kind === 'steering' && result.mode, mode, text);
    for (const flags of [{ hasActiveGoal: false }, { isRunningAction: false }, { awaitingPlayerReply: true }]) {
      assert.notEqual(classify(text, flags).kind, 'steering');
    }
  }
  for (const text of ['停下来去砍树','到了，开始种地','继续','记住以后别砍白桦','暂停','别挖了','别砍白桦，然后去种地','顺便帮我挖5个铁矿']) {
    assert.equal(classify(text).kind, 'executive', text);
  }
  for (const text of ['你在干嘛','背包有啥','加油']) assert.equal(classify(text).kind, 'social_reply');
});

const follow = { kind: 'skill', purpose: '跟随', invocation: { id: 'follow_player_for', params: { player: 'alice', durationMs: 60000 } } };
const goal = { kind: 'goal', mode: 'new', objective: '跟我来', assumptions: [], criteria: [{ id: 'f', text: '跟随', unverifiable: true }] };
const stop = { kind: 'blocked', reason: '测试结束' };
const persona = (preset: 'jarvis' | 'knight' | 'tsundere' | 'default') =>
  loadCompanionPersona({ env: {}, cwd: 'test/absent-v35', preset });

function harness(t: TestContext, decisions: unknown[], options: AgentLoopOptions = {}, hold = true) {
  const { actions, bot, slots } = fixture('1.21.1');
  bot.entities[1] = { id: 1, type: 'player', username: 'alice', position: new Vec3(1,0,0), isValid: true };
  slots[9] = makeItem('oak_log', 2);
  slots[10] = makeItem('bread', 1);
  const store = new MemoryAgentStore(), diagnostics = new DiagnosticBus();
  const inputs: any[] = [], replies: string[] = [], order: string[] = [], glances: string[] = [];
  function latch() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const started = latch(), gate = latch();
  let cancelled = 0, busy = false, native = false, writes = 0;
  const controller: ControllerPort = {
    get busy() { return busy || native; },
    stop() { cancelled++; gate.resolve(); },
    async execute({ taskId, planRevision, step }) {
      busy = true;
      writes++;
      order.push(store.load().goal?.pendingBatch?.id === taskId ? 'durable' : 'missing');
      started.resolve();
      if (hold) await gate.promise;
      busy = false;
      return { taskId, planRevision, stepId: step.id, status: cancelled ? 'cancelled' : 'ok',
        leaseState: native ? 'held' : 'free', partialEffects: cancelled ? [{
          id: randomUUID(), type: 'operate', status: 'cancelled', startedAt: 0, finishedAt: 1,
        }] : [] };
    },
  };
  const skills = createCompanionSkills();
  const scheduler = new TaskScheduler(controller, undefined, skills);
  const loop = new AgentLoop({ onMessage: () => () => {}, send: (_, text) => { replies.push(text); order.push(text); } },
    actions, controller, scheduler, {
      owners: ['alice'], survival: false, skills, store, diagnostics, persona: persona('jarvis'),
      onInteractionGap: player => { glances.push(player); },
      playerDetails: () => ({ lookTarget: target }),
      model: { async complete(req) {
        inputs.push(JSON.parse(req.user));
        const next = decisions.shift() ?? stop;
        return JSON.stringify(typeof next === 'function' ? next() : next);
      } }, ...options,
    });
  t.after(() => { native = false; gate.resolve(); loop.stop(); actions.dispose(); });
  return { loop, inputs, replies, order, store, diagnostics, glances, started: started.promise, release: gate.resolve,
    setNative: (value: boolean) => { native = value; }, get writes() { return writes; }, get cancelled() { return cancelled; },
    send: (text: string) => loop.handle({ text, player: 'alice', receivedAt: Date.now(), id: randomUUID() }) };
}

test('constraint is durable and visible next step without interrupting the current skill', async t => {
  const h = harness(t, [goal, { kind: 'plan_progress', milestones: [{ id: 'a', title: '随行', status: 'active' }] }, follow]);
  await h.send('跟我来');
  await h.started;
  const before = h.store.load().goal!;
  await h.send('别砍白桦');
  await h.send('别砍白桦');
  const after = h.store.load().goal!;
  assert.deepEqual(after.activeConstraints, ['别砍白桦']);
  assert.deepEqual(after.pendingBatch, before.pendingBatch);
  assert.deepEqual(after.milestones, before.milestones);
  assert.deepEqual(after.budget, before.budget);
  assert.equal(h.cancelled, 0);
  assert.match(h.replies.at(-1)!, /先生/);
  assert.equal(h.inputs.length, 3);
  assert.equal(h.glances.length, 0);
  h.release();
  await h.loop.whenIdle();
  assert.deepEqual(h.inputs[3].goal.activeConstraints, ['别砍白桦']);
  assert.deepEqual(h.glances, ['alice']);
});

test('retarget snapshots current gaze, waits for native release, then redirects the same goal', async t => {
  let looking = target;
  const firstStep = { kind: 'propose', purpose: '走过去', operations: [{ type: 'navigate', targetRef: randomUUID(), range: 1 }] };
  const h = harness(t, [{ ...goal, firstStep }, follow], {
    playerDetails: () => ({ lookTarget: looking }), resolveTarget: () => target.position,
  });
  await h.send('跟我来');
  await h.started;
  const before = h.store.load().goal!;
  looking = { ...target, name: 'birch_log', position: { ...target.position, x: 4 } };
  h.setNative(true);
  await h.send('换我面前这棵');
  const after = h.store.load();
  assert.equal(h.cancelled, 1);
  assert.equal(after.goal?.id, before.id);
  assert.equal(after.goal?.revision, before.revision);
  assert.deepEqual(after.goal?.budget, before.budget);
  assert.deepEqual(after.goal?.steeringNotes?.[0]?.lookTarget, looking);
  assert.deepEqual(after.goal?.activeConstraints, ['换我面前这棵']);
  const event = after.events.find(e => e.kind === 'steering')!.data as any;
  assert.equal(event.activeTarget.operation, 'navigate');
  assert.deepEqual(event.activeTarget.position, target.position);
  assert.match(h.replies.at(-1)!, /先生.*调整/);
  await new Promise(resolve => setTimeout(resolve, 75));
  assert.equal(h.writes, 1);
  assert.equal(h.inputs.length, 1);
  assert.equal(h.store.load().goal?.pendingBatch?.id, before.pendingBatch?.id);
  looking = target;
  h.setNative(false);
  await h.loop.whenIdle();
  const next = h.inputs[1];
  assert.equal(next.trigger, 'goal_step');
  assert.equal(next.goal.status, 'active');
  assert.equal(next.goal.id, before.id);
  assert.equal(next.goal.pendingBatch, undefined);
  assert.equal(next.goal.steeringNotes[0].lookTarget.name, 'birch_log');
  assert.equal(next.playerContext.lookTarget.name, 'oak_log');
  assert.equal(h.writes, 2);
});

test('firstStep starts with a single model call, after speech and durable intent', async t => {
  const speech = '好，先生，我这就来。';
  const h = harness(t, [{ ...goal, speech, firstStep: follow }]);
  await h.send('跟我来');
  await h.started;
  assert.equal(h.inputs.length, 1);
  assert.deepEqual(h.order, [speech, 'durable']);
  assert.equal(h.store.load().goal?.pendingBatch?.skill?.id, 'follow_player_for');
  assert.deepEqual(h.inputs[0].playerContext.lookTarget, target);
  h.release();
  await h.loop.whenIdle();
});

test('unsupported success claims are silent and cannot suppress a valid first step', async t => {
  for (const speech of ['任务已完成。','工作台已经放好了。','已合成了木镐。','已经交给你了。','我正在跟着您。']) {
    const h = harness(t, [{ ...goal, speech, firstStep: follow }]);
    await h.send('跟我来');
    await h.started;
    assert.equal(h.inputs.length, 1);
    assert.equal(h.replies.includes(speech), false, speech);
    assert.ok(h.diagnostics.snapshot().events.some(e => e.stage === 'validation' && e.state === 'blocked'));
    assert.equal(h.writes, 1);
    h.release();
    await h.loop.whenIdle();
  }
});

test('first step preflight failure retains the goal and lets the model repair it', async t => {
  const place = { kind: 'propose', purpose: '放原木', operations: [{ type: 'place', item: 'oak_log', face: 'up', targetRef: randomUUID() }] };
  for (const [firstStep, options, code] of [
    [place, {}, 'OPERATION_PREFLIGHT'], [{ ...follow, invocation: { id: 'approach_player', params: { player: 'alice' } } }, { maxOperations: 1 }, 'SKILL_BUDGET_INSUFFICIENT'],
    [follow, { skills: undefined }, 'SKILL_UNAVAILABLE'],
  ] as const) {
    const h = harness(t, [{ ...goal, firstStep }], options, false);
    await h.send('跟我来');
    await h.loop.whenIdle();
    assert.equal(h.writes, 0);
    assert.equal(h.inputs[1].goal.status, 'active');
    assert.equal(h.inputs[1].lastFailure.data.code, code);
    assert.equal(h.inputs[1].goal.pendingBatch, undefined);
  }
});

test('progress speech observes a twelve second boundary and rejects consecutive duplicates', async t => {
  const base = Date.now();
  let now = base;
  t.mock.method(Date, 'now', () => now);
  const turn = (seconds: number, speech: string) => () => {
    now = base + seconds * 1000;
    return { kind: 'plan_progress', speech, notebook: { area: String(seconds) } };
  };
  const h = harness(t, [goal, turn(0, '我换片林子。'), turn(11.999, '我绕一下。'),
    turn(12, '我换片林子。'), turn(12, '木头不够了。')], {}, false);
  await h.send('跟我来');
  await h.loop.whenIdle();
  assert.deepEqual(h.replies.filter(x => /林子|绕一下|不够/.test(x)), ['我换片林子。','木头不够了。']);
});

for (const [preset, tone] of [['jarvis', /先生.*跟着您/], ['knight', /阁下.*随行/],
  ['tsundere', /哼.*跟着你/], ['default', /我正跟着你/]] as const) {
  test('concurrent ' + preset + ' social replies share one voice and never interrupt', async t => {
    const p = persona(preset);
    const h = harness(t, [{ ...goal, firstStep: follow }], { persona: p });
    await h.send('跟我来');
    await h.started;
    await h.send('你在干嘛？背包有啥？');
    const reply = h.replies.at(-1)!;
    assert.match(reply, tone);
    assert.match(reply, /橡木原木×2.*面包×1/);
    for (const text of ['你好','谢谢','你的坐标','多少血','加油','你记得基地在哪吗']) await h.send(text);
    assert.equal(h.replies.length, 7);
    for (const text of h.replies) {
      assert.doesNotMatch(text, /[A-Za-z_]|执行|数据|验收|回执/);
      if (p.playerAddress) assert.ok(text.includes(p.playerAddress));
    }
    assert.equal(h.inputs.length, 1);
    assert.equal(h.cancelled, 0);
    h.release();
    await h.loop.whenIdle();
  });
}

test('technical replies, strict legacy JSON, protected steering and compact sim-v3-2 prompts', () => {
  assert.equal(deterministicSocialReply('inventory_query', { inventory: { oak_log: 2 } }), '背包里有：oak_log×2。');
  assert.match(formatSteeringAck('constraint','慢点',persona('knight')), /阁下/);
  const manifest = brainPromptManifest();
  assert.equal(manifest.version, 'sim-v3-2');
  for (const { system } of manifest.prompts) {
    assert.ok(Buffer.byteLength(system) <= 13_000);
    assert.match(system, /playerContext.lookTarget/);
    assert.match(system, /speech/);
  }
  assert.ok(agentStateSchema.safeParse(emptyAgentState()).success);
  for (const legacy of [goal, follow, { ...follow, purpose: '字'.repeat(2000) }, { kind: 'plan_progress' }]) {
    assert.ok(agentDecisionSchema.safeParse(legacy).success);
  }
  for (const invalid of [{ speech: ' ' }, { speech: '字'.repeat(121) }, { firstStep: { ...follow, purpose: '字'.repeat(201) } },
    { firstStep: { ...follow, speech: '多余字段' } }, { firstStep: { kind: 'propose', purpose: '无操作', operations: [] } }]) {
    assert.ok(!agentDecisionSchema.safeParse({ ...goal, ...invalid }).success);
  }
  const protectedGoal = { activeConstraints: ['小心岩浆'], steeringNotes: [{ at: 1, text: '换这棵', lookTarget: target }] };
  const packed = packCognitiveContext({ goal: protectedGoal, goalHistory: ['x'.repeat(20000)] }, 3000);
  assert.deepEqual(packed.goal, protectedGoal);
});

test('gap glance uses a cancellable head look, yield signals without awaiting native work', async t => {
  const { actions, bot } = fixture();
  t.after(() => actions.dispose());
  bot.players = { alice: { entity: { id: 1, position: new Vec3(1,0,0) } } };
  const presence = new CompanionPresence(bot, { isBusy: () => false });
  let cancelled = false;
  const looking = presence.glanceAtSpeaker('alice', async (id, signal) => {
    assert.equal(id, 1);
    await new Promise<void>(resolve => signal.addEventListener('abort', () => { cancelled = true; resolve(); }));
  });
  presence.yield();
  assert.ok(cancelled);
  await looking;
});

test('runtime projects an actual local ray and the first nearby item event only', async t => {
  const { bot, actions } = fixture('1.21.1');
  actions.dispose();
  const s = scene();
  s.set(0,65,-4);
  bot.inventory = Object.assign(new EventEmitter(), bot.inventory);
  bot.entity.position.set(1,64,0);
  bot.blockAt = s.bot.blockAt;
  bot.entities[1] = s.viewer;
  bot.players = { alice: { entity: s.viewer } };
  const inputs: any[] = [];
  const runtime = new CompanionRuntime(bot, { owners: ['alice'], agent: { survival: false,
    approvedPromptHash: brainPromptManifest().hash, persona: persona('jarvis'),
    model: { async complete(req) {
      inputs.push(JSON.parse(req.user));
      return JSON.stringify({ kind: 'respond', text: '我看到了。' });
    } },
  } });
  t.after(() => runtime.stop());
  runtime.interaction.start();
  const drop = (x: number, name: string) => ({ name: 'item', position: new Vec3(x,64,.5),
    getDroppedItem: () => ({ name, count: 1 }) });
  const bread = drop(4.5, 'bread');
  bot.emit('itemDrop', bread);
  bot.emit('itemDrop', drop(4.51, 'apple'));
  await runtime.interaction.handle({ player: 'alice', text: '我看着什么？', receivedAt: Date.now(), id: randomUUID() });
  const p = inputs[0].playerContext;
  assert.deepEqual(p.lookTarget, target);
  assert.equal(p.recentDrop.name, 'bread');
  bot.emit('itemDrop', bread);
  await runtime.interaction.handle({ player: 'alice', text: '现在呢？', receivedAt: Date.now(), id: randomUUID() });
  assert.equal(inputs[1].playerContext.recentDrop.at, p.recentDrop.at);
});

test('firstStep clamps script maxOps and never registers an invalid write', async t => {
  const firstStep = { kind: 'skill', purpose: '查看四周', invocation: { id: 'run_script',
    params: { code: 'await sim.state()', maxOps: 48 } } };
  const h = harness(t, [{ ...goal, firstStep }], { maxOperations: 6 });
  await h.send('看看周围');
  await h.started;
  const pending = h.store.load().goal!.pendingBatch!;
  assert.equal(pending.reservedActions, 6);
  assert.equal(pending.skill?.id === 'run_script' && pending.skill.params.maxOps, 6);
  h.release();
  await h.loop.whenIdle();
});

test('a rejected write proposal is guarded on a repeated first-step strategy', async t => {
  const firstStep = { kind: 'propose', purpose: '放原木', operations: [{ type: 'place', item: 'oak_log', face: 'up', targetRef: randomUUID() }] };
  const h = harness(t, [{ ...goal, firstStep }, firstStep], {}, false);
  await h.send('放原木');
  await h.loop.whenIdle();
  assert.equal(h.writes, 0);
  assert.ok(h.inputs[1].failureDigest?.length);
  assert.equal(h.inputs[2].lastFailure.data.code, 'STRATEGY_REPEAT_BLOCKED');
  assert.equal(h.inputs[1].goal.status, 'active');
});

test('retarget never clears an uncertain dig and never submits a second write before reconciliation', async t => {
  const firstStep = { kind: 'propose', purpose: '挖这一块', operations: [{ type: 'dig', targetRef: randomUUID() }] };
  const h = harness(t, [{ ...goal, firstStep }, follow]);
  await h.send('挖这块');
  await h.started;
  const id = h.store.load().goal?.pendingBatch?.id;
  await h.send('别挖这个');
  await h.loop.whenIdle();
  assert.equal(h.cancelled, 1);
  assert.equal(h.inputs[1].goal.status, 'reconciling');
  assert.equal(h.inputs[1].goal.pendingBatch.id, id);
  assert.equal(h.inputs[1].goal.steeringNotes[0].text, '别挖这个');
  assert.equal(h.writes, 1);
  assert.equal(h.inputs[2].lastFailure.data.code, 'PENDING_BATCH');
});

test('only the last six unique constraints persist without refreshing the execution budget', async t => {
  const h = harness(t, [{ ...goal, firstStep: follow }]);
  await h.send('跟我来');
  await h.started;
  const before = h.store.load().goal!;
  const constraints = ['别砍白桦','只砍橡木','慢点','小心岩浆','留点木头','离我近点','别碰箱子'];
  for (const text of constraints) await h.send(text);
  const after = h.store.load().goal!;
  assert.deepEqual(after.activeConstraints, constraints.slice(-6));
  assert.deepEqual(after.budget, before.budget);
  assert.equal(h.cancelled, 0);
  h.release();
  await h.loop.whenIdle();
});

test('AgentBrain rejects invalid firstStep on first attempt and degrades gracefully to valid goal on correction retry', async () => {
  const { AgentBrain } = await import('../src/agent-brain.js');
  const badFirstStep = JSON.stringify({
    ...goal,
    speech: '如您所愿，先生。',
    firstStep: { kind: 'skill', purpose: '挖掉目标', invocation: { id: 'nonexistent_dig_skill', params: {} } },
  });
  const brain = new AgentBrain({
    model: { async complete() { return badFirstStep; } },
  });
  const first = await brain.infer('decision', { trigger: 'player_message', message: { text: '挖掉它' } }, new AbortController().signal);
  assert.equal(first.result.ok, false);
  const retry = await brain.infer('decision', { trigger: 'player_message', message: { text: '挖掉它' } }, new AbortController().signal, 'fix firstStep');
  assert.equal(retry.result.ok, true);
  if (retry.result.ok && retry.result.value.kind === 'goal') {
    assert.equal(retry.result.value.speech, '如您所愿，先生。');
    assert.equal(retry.result.value.firstStep, undefined);
  }
});
