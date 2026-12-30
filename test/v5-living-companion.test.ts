import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  createInitialInnerState,
  recordLivingMoment,
  updateInnerStateFromEvent,
  projectLivingState,
  MAX_LIVING_MOMENTS,
  LIVING_STATE_MAX_BYTES,
  type LivingInnerState,
} from '../src/living/inner-state.js';
import {
  LivingCompanionLoop,
  DEFAULT_LIVING_COOLDOWNS,
  LIVING_TRIGGER_COOLDOWN_RANGE,
  LIVING_SAFE_DISTANCE,
  type LivingActionPort,
  type LivingActionResult,
  type LivingCompanionLoopOptions,
  type LivingSnapshot,
  type LivingVec3,
  type LivingWorldSample,
} from '../src/living/living-loop.js';
import {
  applyPersonaCommand,
  formatCompanionNotice,
  loadCompanionPersona,
  resolvePersonaPresetAlias,
  PERSONA_PRESET_INFO,
  type CompanionPersona,
} from '../src/companion-persona.js';
import { loadLlmFromSecrets, loadProactiveLlmFromSecrets, loadSimpleLlmFromSecrets } from '../src/llm.js';
import { AgentLoop } from '../src/agent-loop.js';
import { ActionController } from '../src/controller.js';
import { SkillRegistry } from '../src/skill-runtime.js';
import { TaskScheduler } from '../src/scheduler.js';
import { buildDecisionContext, packAgentContext } from '../src/agent-context.js';
import { buildFactLedger, verifySpeechAgainstFacts } from '../src/cognitive/fact-ledger.js';
import { brainPromptManifest } from '../src/agent-brain.js';
import { CompanionRuntime } from '../src/runtime.js';
import type { AgentEvent, AgentGoal } from '../src/agent-contract.js';
import { fixture } from './fixtures.js';

const DEFAULT_PERSONA = loadCompanionPersona({ cwd: 'test', env: {}, botName: 'Bot' });

type RecordedCall = { action: any; signal?: AbortSignal; timeoutMs?: number };

const botPos = (x = 0, y = 64, z = 0): LivingVec3 => ({ x, y, z });

function snapshotWith(overrides: Partial<LivingSnapshot> = {}): LivingSnapshot {
  return {
    position: botPos(),
    health: 20,
    food: 20,
    dimension: 'overworld',
    inventory: [],
    entities: [],
    onGround: true,
    inWater: false,
    inLava: false,
    onFire: false,
    feetBlock: 'air',
    headBlock: 'air',
    belowBlock: 'stone',
    ...overrides,
  };
}

function playerEntity(name: string, position: LivingVec3, id = 1, health?: number) {
  return { id, username: name, type: 'player', position, ...(health !== undefined ? { health } : {}) };
}

function makeHarness(options: {
  clock?: { value: number };
  snapshot?: LivingSnapshot;
  world?: LivingWorldSample;
  execute?: (action: any, opts: { signal?: AbortSignal; timeoutMs?: number } | undefined, calls: RecordedCall[]) => LivingActionResult | Promise<LivingActionResult>;
  overrides?: Partial<LivingCompanionLoopOptions>;
} = {}) {
  const clock = options.clock ?? { value: 1000 };
  const snapshot = { current: options.snapshot ?? snapshotWith() };
  const world = { current: options.world ?? { timeOfDay: 6000, weather: 'clear' } };
  const calls: RecordedCall[] = [];
  const queries: unknown[] = [];
  const said: Array<{ player: string; text: string }> = [];
  const states: LivingInnerState[] = [];
  const port: LivingActionPort = {
    query: (input: unknown) => {
      queries.push(input);
      return { status: 'succeeded', data: snapshot.current };
    },
    execute: async (action, opts) => {
      calls.push({ action, signal: opts?.signal, timeoutMs: opts?.timeoutMs });
      if (options.execute) return await options.execute(action, opts, calls);
      return { status: 'succeeded' };
    },
  };
  const overrides = options.overrides ?? {};
  const loop = new LivingCompanionLoop({
    actions: overrides.actions ?? port,
    botName: 'Bot',
    owners: ['alice'],
    persona: DEFAULT_PERSONA,
    getWorld: () => world.current,
    now: () => clock.value,
    ...overrides,
    say: overrides.say ?? ((player, text) => { said.push({ player, text }); }),
    onLivingStateChange: overrides.onLivingStateChange ?? (state => { states.push(structuredClone(state)); }),
  });
  return { loop, calls, queries, said, states, clock, snapshot, world, port };
}

test('V5 InnerState evolves from real events, keeps a 5-moment ring buffer, and projects within 400 UTF-8 bytes', () => {
  const initial = createInitialInnerState();
  assert.deepEqual(initial, { mood: 'relaxed', activity: 'hanging_out', recentMoments: [] });
  assert.equal(MAX_LIVING_MOMENTS, 5);
  assert.equal(LIVING_STATE_MAX_BYTES, 400);

  let state: LivingInnerState = initial;
  const chat = updateInnerStateFromEvent(state, { type: 'chat', player: 'alice' }, 1000);
  assert.equal(chat.activity, 'watching_player');
  assert.equal(chat.lastPlayerInteractionAt, 1000);
  assert.equal(state.recentMoments.length, 0, 'event updates must not mutate the previous state');

  state = updateInnerStateFromEvent(chat, { type: 'craft', item: 'bread', count: 2 }, 2000);
  assert.equal(state.mood, 'cheerful');
  assert.equal(state.activity, 'helping_player');
  assert.match(state.recentMoments.at(-1)!.text, /bread/);

  state = updateInnerStateFromEvent(state, { type: 'smelt', item: 'cooked_chicken', count: 1 }, 3000);
  assert.match(state.recentMoments.at(-1)!.text, /烤好了 cooked_chicken/);

  state = updateInnerStateFromEvent(state, { type: 'deliver', item: 'cooked_chicken', count: 1, player: 'alice' }, 4000);
  assert.equal(state.mood, 'cheerful');
  assert.match(state.recentMoments.at(-1)!.text, /alice/);
  assert.match(state.recentMoments.at(-1)!.text, /脚边/);

  state = updateInnerStateFromEvent(state, { type: 'hurt', health: 6 }, 5000);
  assert.equal(state.mood, 'cautious');
  assert.equal(state.activity, 'tending_self');
  assert.match(state.recentMoments.at(-1)!.text, /6/);

  state = updateInnerStateFromEvent(state, { type: 'death' }, 6000);
  assert.equal(state.activity, 'resting');
  assert.match(state.recentMoments.at(-1)!.text, /倒下了/);

  state = updateInnerStateFromEvent(state, { type: 'food_full' }, 7000);
  assert.equal(state.mood, 'annoyed');
  assert.match(state.recentMoments.at(-1)!.text, /塞不下/);

  state = updateInnerStateFromEvent(state, { type: 'self_eat', item: 'bread' }, 8000);
  assert.equal(state.activity, 'tending_self');
  assert.equal(state.lastSelfActivityAt, 8000);
  assert.match(state.recentMoments.at(-1)!.text, /bread/);

  state = updateInnerStateFromEvent(state, { type: 'dusk' }, 9000);
  assert.equal(state.mood, 'relaxed');
  assert.match(state.recentMoments.at(-1)!.text, /天色渐暗/);
  state = updateInnerStateFromEvent(state, { type: 'rain' }, 10_000);
  assert.match(state.recentMoments.at(-1)!.text, /雨/);
  state = updateInnerStateFromEvent(state, { type: 'wander' }, 11_000);
  assert.equal(state.activity, 'wandering');
  assert.equal(state.lastSelfActivityAt, 11_000);
  state = updateInnerStateFromEvent(state, { type: 'player_drifted' }, 12_000);
  assert.equal(state.activity, 'wandering');
  assert.equal(state.lastSelfActivityAt, 12_000);
  state = updateInnerStateFromEvent(state, { type: 'coactivity' }, 13_000);
  assert.equal(state.activity, 'watching_player');
  state = updateInnerStateFromEvent(state, { type: 'failure', reason: 'X' }, 14_000);
  assert.equal(state.mood, 'annoyed');
  state = updateInnerStateFromEvent(state, { type: 'survival_reflex', reason: 'lava' }, 15_000);
  assert.equal(state.mood, 'cautious');
  state = updateInnerStateFromEvent(state, { type: 'idle' }, 16_000);
  assert.equal(state.activity, 'wandering');
  state = updateInnerStateFromEvent(state, { type: 'task_completed' }, 17_000);
  assert.equal(state.mood, 'cheerful');
  assert.equal(state.activity, 'hanging_out');
  state = updateInnerStateFromEvent(state, { type: 'proactive_chat' }, 18_000);
  assert.equal(state.lastProactiveChatAt, 18_000);

  // Ring buffer cap.
  let ring = createInitialInnerState();
  for (let i = 1; i <= 8; i++) ring = recordLivingMoment(ring, `moment-${i}`, undefined, i);
  assert.equal(ring.recentMoments.length, MAX_LIVING_MOMENTS);
  assert.deepEqual(ring.recentMoments.map(m => m.text), ['moment-4', 'moment-5', 'moment-6', 'moment-7', 'moment-8']);

  // Projection trims/caps JSON to <= 400 UTF-8 bytes even with 5 long CJK moments.
  let verbose = createInitialInnerState();
  for (let i = 0; i < 8; i++) verbose = recordLivingMoment(verbose, `刚刚忙完一件特别长特别长的事情编号${i}并且还在回味其中细节`, 'cheerful', i * 1000);
  const projected = projectLivingState(verbose, 20_000);
  const serialized = JSON.stringify(projected);
  assert.ok(Buffer.byteLength(serialized, 'utf8') <= LIVING_STATE_MAX_BYTES, `projection was ${Buffer.byteLength(serialized, 'utf8')} bytes`);
  assert.equal(projected.mood, 'cheerful');
  assert.equal(projected.activity, 'hanging_out');
  const moments = projected.recentMoments as Array<{ ago: number; text: string }>;
  assert.ok(moments.length >= 1 && moments.length <= MAX_LIVING_MOMENTS);
  assert.ok(moments.every(m => typeof m.text === 'string' && typeof m.ago === 'number'));

  // Optional livingState injection keeps the decision context protected fields intact.
  const livingState = projectLivingState(state, 18_000);
  const minimalState = { version: 2, goal: null, events: [], recent: [], companionMemory: { preferences: [], episodes: [], landmarks: [], lessons: [] }, goalHistory: [] } as any;
  const actions = { query: () => ({ status: 'succeeded' as const, data: { containers: [] } }) } as any;
  const without = buildDecisionContext({ state: minimalState, actions }) as any;
  assert.equal('livingState' in without, false);
  const withLiving = buildDecisionContext({ state: minimalState, actions, livingState }) as any;
  assert.deepEqual(withLiving.livingState, livingState);
  assert.equal(withLiving.promptVersion, without.promptVersion);
  const packed = packAgentContext(withLiving, 12_000) as any;
  assert.deepEqual(packed.livingState, livingState);
  assert.equal(packed.promptVersion, without.promptVersion);
  assert.equal(brainPromptManifest().hash, 'b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505');
});

test('V5 LivingLoop self-eat uses actions.execute for equip+consume and honors its cooldown', async () => {
  const h = makeHarness({ snapshot: snapshotWith({ food: 12, inventory: [{ name: 'bread', count: 2, food: true, foodPoints: 5 }] }) });
  await h.loop.tick();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0]!.action.type, 'operate');
  assert.deepEqual(h.calls[0]!.action.operation, { type: 'equip', item: 'bread', destination: 'hand' });
  assert.deepEqual(h.calls[1]!.action.operation, { type: 'consume' });
  assert.ok(h.calls.every(c => c.signal instanceof AbortSignal && typeof c.timeoutMs === 'number' && c.timeoutMs! > 0));
  const living = h.loop.livingState;
  assert.equal(living.activity, 'tending_self');
  assert.equal(living.mood, 'cheerful');
  assert.equal(living.lastSelfActivityAt, 1000);
  assert.match(living.recentMoments.at(-1)!.text, /bread/);
  assert.ok(h.states.length >= 1, 'living state change callback should fire');

  h.clock.value = 2000;
  await h.loop.tick();
  assert.equal(h.calls.length, 2, 'self_eat must stay on cooldown');
  h.clock.value = 181_000;
  await h.loop.tick();
  assert.equal(h.calls.length, 4, 'self_eat becomes available after the cooldown window');

  const full = makeHarness({
    snapshot: snapshotWith({ food: 12, inventory: [{ name: 'bread', count: 1, food: true }] }),
    execute: action => action.operation?.type === 'consume'
      ? { status: 'failed', error: { code: 'FOOD_FULL', message: '当前饱食度已满' } }
      : { status: 'succeeded' },
  });
  await full.loop.tick();
  assert.equal(full.calls.length, 2);
  assert.equal(full.loop.livingState.mood, 'annoyed');
  assert.equal(full.loop.livingState.activity, 'tending_self');
  assert.match(full.loop.livingState.recentMoments.at(-1)!.text, /塞不下/);
});

test('V5 LivingLoop gate blocks busy/open-goal/reflex/dead/disabled states and serializes ticks', async () => {
  const foodSnapshot = snapshotWith({ food: 12, inventory: [{ name: 'bread', count: 1, food: true }] });
  const gates: Array<[string, Partial<LivingCompanionLoopOptions>]> = [
    ['isBusy', { isBusy: () => true }],
    ['hasOpenGoal', { hasOpenGoal: () => true }],
    ['inSurvivalReflex', { inSurvivalReflex: () => true }],
    ['isAlive', { isAlive: () => false }],
    ['disabled', { enabled: false }],
  ];
  for (const [label, overrides] of gates) {
    const h = makeHarness({ snapshot: foodSnapshot, overrides });
    await h.loop.tick();
    assert.equal(h.calls.length, 0, `${label} must block world writes`);
    assert.equal(h.queries.length, 0, `${label} must gate before reading snapshot`);
    h.loop.stop();
  }

  const busyPortCalls: any[] = [];
  const busyPort: LivingActionPort & { busy: boolean } = {
    busy: true,
    query: () => ({ status: 'succeeded', data: foodSnapshot }),
    execute: async action => { busyPortCalls.push(action); return { status: 'succeeded' }; },
  };
  const busyLoop = new LivingCompanionLoop({ actions: busyPort, owners: ['alice'], persona: DEFAULT_PERSONA, now: () => 1000 });
  await busyLoop.tick();
  assert.equal(busyPortCalls.length, 0, 'actions.busy fallback must gate the loop');

  const deadBody = makeHarness({ snapshot: snapshotWith({ health: 0, food: 12, inventory: [{ name: 'bread', count: 1, food: true }] }) });
  await deadBody.loop.tick();
  assert.equal(deadBody.calls.length, 0, 'zero health snapshot must not act');

  let release: (result: LivingActionResult) => void = () => {};
  const h = makeHarness({
    snapshot: foodSnapshot,
    execute: async (_action, _opts, calls) => calls.length === 1
      ? await new Promise<LivingActionResult>(resolve => { release = resolve; })
      : { status: 'succeeded' },
  });
  const first = h.loop.tick();
  while (h.calls.length < 1) await new Promise(resolve => setImmediate(resolve));
  const second = h.loop.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.length, 1, 'concurrent tick must not trigger another action while one is in flight');
  assert.equal(h.queries.length, 1, 'concurrent tick must not issue a second snapshot');
  release({ status: 'succeeded' });
  await Promise.all([first, second]);
  assert.equal(h.calls.length, 2, 'only the original equip+consume sequence runs');
});

test('V5 LivingLoop yield() aborts an in-flight action immediately (<50ms) and prevents further side effects', async () => {
  let aborted = false;
  const h = makeHarness({
    snapshot: snapshotWith({ food: 12, inventory: [{ name: 'bread', count: 1, food: true }] }),
    execute: async (_action, opts) => await new Promise<LivingActionResult>(resolve => {
      const onAbort = () => {
        aborted = true;
        resolve({ status: 'cancelled' });
      };
      if (opts?.signal?.aborted) onAbort();
      else opts?.signal?.addEventListener('abort', onAbort, { once: true });
    }),
  });
  const pending = h.loop.tick();
  while (h.calls.length < 1) await new Promise(resolve => setImmediate(resolve));
  const signal = h.calls[0]!.signal!;
  const before = performance.now();
  h.loop.yield();
  const elapsed = performance.now() - before;
  assert.equal(signal.aborted, true);
  assert.equal(aborted, true);
  assert.ok(elapsed < 50, `yield should abort in-flight work in <50ms, took ${elapsed.toFixed(2)}ms`);
  await pending;
  assert.equal(h.calls.length, 1, 'yield must stop the consume step');
  assert.equal(h.loop.livingState.recentMoments.length, 0);
  assert.equal(h.loop.livingState.activity, 'hanging_out');
  assert.equal(h.loop.livingState.lastPlayerInteractionAt, 1000);
});

test('V5 LivingLoop dusk trigger requires an authorized player nearby and fires only on entering dusk', async () => {
  const h = makeHarness({ snapshot: snapshotWith({ entities: [] }) });
  await h.loop.tick(); // baseline: noon, nobody nearby

  // Unauthorized player at dusk must not trigger speech or state changes.
  h.clock.value = 2000;
  h.world.current = { timeOfDay: 12_000, weather: 'clear' };
  h.snapshot.current = snapshotWith({ entities: [playerEntity('bob', botPos(5, 64, 0), 2)] });
  await h.loop.tick();
  assert.equal(h.said.length, 0);
  assert.equal(h.loop.livingState.recentMoments.length, 0);

  // Reset out of dusk, then enter dusk with authorized owner nearby.
  h.clock.value = 3000;
  h.snapshot.current = snapshotWith({ entities: [] });
  h.world.current = { timeOfDay: 6000, weather: 'clear' };
  await h.loop.tick();
  h.clock.value = 4000;
  h.world.current = { timeOfDay: 12_000, weather: 'clear' };
  h.snapshot.current = snapshotWith({ entities: [playerEntity('alice', botPos(5, 64, 0), 1)] });
  await h.loop.tick();

  assert.equal(h.said.length, 1);
  assert.equal(h.said[0]!.player, 'alice');
  assert.match(h.said[0]!.text, /天.*黑/);
  assert.doesNotMatch(h.said[0]!.text, /工单|错误码|任务状态|阶段状态/);
  assert.equal(h.loop.livingState.lastProactiveChatAt, 4000);
  assert.equal(h.loop.livingState.activity, 'hanging_out');
  assert.ok(h.loop.livingState.recentMoments.some(m => /天色渐暗/.test(m.text)));
});

test('V5 LivingLoop rain trigger fires on clear->rain and clear->thunder transitions', async () => {
  for (const weather of ['rain', 'thunder']) {
    const h = makeHarness({ snapshot: snapshotWith({ entities: [] }) });
    await h.loop.tick(); // baseline clear weather
    h.clock.value = 2000;
    h.world.current = { timeOfDay: 6000, weather };
    h.snapshot.current = snapshotWith({ entities: [playerEntity('alice', botPos(5, 64, 0), 1)] });
    await h.loop.tick();
    assert.equal(h.said.length, 1, `${weather} should trigger one utterance`);
    assert.match(h.said[0]!.text, /雨/);
    assert.doesNotMatch(h.said[0]!.text, /工单|错误码|任务状态|阶段状态/);
    assert.equal(h.loop.livingState.lastProactiveChatAt, 2000);
    assert.ok(h.loop.livingState.recentMoments.some(m => /外头下起雨了/.test(m.text)));
  }
});

test('V5 LivingLoop player_hurt trigger reacts to a clear health drop or low health nearby', async () => {
  const dropped = makeHarness({
    snapshot: snapshotWith({ entities: [playerEntity('alice', botPos(40, 64, 0), 1, 20)] }),
  });
  await dropped.loop.tick(); // baseline health 20 while far away
  assert.equal(dropped.said.length, 0);
  dropped.clock.value = 2000;
  dropped.snapshot.current = snapshotWith({ entities: [playerEntity('alice', botPos(5, 64, 0), 1, 14)] });
  await dropped.loop.tick();
  assert.equal(dropped.said.length, 1);
  assert.match(dropped.said[0]!.text, /血/);
  assert.equal(dropped.loop.livingState.lastProactiveChatAt, 2000);

  const low = makeHarness({
    snapshot: snapshotWith({ entities: [playerEntity('alice', botPos(40, 64, 0), 1, 20)] }),
  });
  await low.loop.tick();
  low.clock.value = 2000;
  low.snapshot.current = snapshotWith({ entities: [playerEntity('alice', botPos(5, 64, 0), 1, 8)] });
  await low.loop.tick();
  assert.equal(low.said.length, 1, 'crossing into low health should trigger care speech');
  assert.match(low.said[0]!.text, /血/);
});

test('V5 LivingLoop player_drifted approaches an owner who walked 14-32 blocks away, without spam', async () => {
  const player = botPos(20, 64, 0);
  const h = makeHarness({
    snapshot: snapshotWith({ entities: [playerEntity('alice', player, 1, 20)] }),
  });
  await h.loop.tick();
  assert.equal(h.calls.length, 1);
  const navigate = h.calls[0]!.action as any;
  assert.equal(navigate.type, 'navigate');
  const target = navigate.position as LivingVec3;
  const distance = Math.hypot(target.x - player.x, target.z - player.z);
  assert.ok(distance >= LIVING_SAFE_DISTANCE.min && distance <= LIVING_SAFE_DISTANCE.max, `approach distance was ${distance}`);
  assert.equal(h.calls[0]!.timeoutMs, 10_000);
  assert.equal(h.said.length, 1);
  assert.doesNotMatch(h.said[0]!.text, /工单|错误码|任务状态|阶段状态/);
  assert.equal(h.loop.livingState.lastSelfActivityAt, 1000);
  assert.ok(h.loop.livingState.recentMoments.some(m => /跟过去/.test(m.text)));

  h.clock.value = 2000;
  await h.loop.tick();
  assert.equal(h.calls.length, 1, 'player_drifted must respect its cooldown');
  assert.equal(h.said.length, 1);
});

test('V5 LivingLoop player_coactivity approaches to 4-6 blocks, glances at the player, and chats low-frequency', async () => {
  const player = botPos(12, 64, 0);
  const h = makeHarness({
    snapshot: snapshotWith({ entities: [playerEntity('alice', player, 42, 20)] }),
  });
  await h.loop.tick();
  assert.equal(h.calls.length, 2);
  const navigate = h.calls[0]!.action as any;
  assert.equal(navigate.type, 'navigate');
  const target = navigate.position as LivingVec3;
  const distance = Math.hypot(target.x - player.x, target.z - player.z);
  assert.ok(distance >= 4 && distance <= 6, `coactivity approach distance was ${distance}`);
  assert.deepEqual(h.calls[1]!.action, { type: 'look_at_entity', entityId: 42, part: 'head' });
  assert.equal(h.said.length, 1);
  assert.equal(h.loop.livingState.activity, 'watching_player');
  assert.equal(h.loop.livingState.lastProactiveChatAt, 1000);
  assert.ok(h.loop.livingState.recentMoments.some(m => /凑近看了看/.test(m.text)));

  h.clock.value = 2000;
  await h.loop.tick();
  assert.equal(h.calls.length, 2, 'coactivity should not repeatedly glance during cooldown');

  const close = makeHarness({
    snapshot: snapshotWith({ entities: [playerEntity('alice', botPos(5, 64, 0), 7, 20)] }),
  });
  await close.loop.tick();
  assert.equal(close.calls.length, 1, 'already within 4-6 blocks should not navigate into the player');
  assert.deepEqual(close.calls[0]!.action, { type: 'look_at_entity', entityId: 7, part: 'head' });
});

test('V5 LivingLoop casual_stroll only moves after idle threshold and picks safe destination within 3-8 blocks', async () => {
  const rngValues = [0, 0, 0.25, 0.5];
  let rngIndex = 0;
  const checked: LivingVec3[] = [];
  const h = makeHarness({
    overrides: {
      idleStrollMs: 5000,
      rng: () => rngValues[rngIndex++] ?? 0,
      isSafeDestination: position => {
        checked.push({ ...position });
        return !(position.x === 3 && position.z === 0);
      },
    },
  });
  h.clock.value = 2000;
  await h.loop.tick();
  assert.equal(h.calls.length, 0, 'must stay still before idle threshold');
  h.clock.value = 6000;
  await h.loop.tick();
  assert.equal(h.calls.length, 1);
  assert.equal(checked.length, 2, 'first candidate was unsafe, second should be accepted');
  assert.deepEqual(checked[0], { x: 3, y: 64, z: 0 });
  const action = h.calls[0]!.action as any;
  assert.equal(action.type, 'navigate');
  const chosen = action.position as LivingVec3;
  assert.ok(!(chosen.x === 3 && chosen.z === 0), 'must avoid the rejected unsafe candidate');
  const distance = Math.hypot(chosen.x, chosen.z);
  assert.ok(distance >= 2 && distance <= 8, `stroll distance was ${distance}`);
  assert.equal(h.loop.livingState.activity, 'wandering');
  assert.equal(h.loop.livingState.lastSelfActivityAt, 6000);
  assert.ok(h.loop.livingState.recentMoments.some(m => /溜达/.test(m.text)));
  assert.equal(h.said.length, 0, 'no player nearby means no ambient chatter during stroll');

  // Stroll remains silent even when an authorized player is nearby and chat is available.
  const nearby = makeHarness({
    snapshot: snapshotWith({ entities: [playerEntity('alice', botPos(4, 64, 0), 7, 20)] }),
    overrides: {
      idleStrollMs: 5000,
      coactivityIdleMs: 9000,
      rng: () => 0,
      isSafeDestination: () => true,
    },
  });
  nearby.clock.value = 6000;
  await nearby.loop.tick();
  assert.equal(nearby.calls.length, 1);
  assert.equal((nearby.calls[0]!.action as any).type, 'navigate');
  assert.ok(Math.hypot((nearby.calls[0]!.action as any).position.x - 4, (nearby.calls[0]!.action as any).position.z) <= 8);
  assert.equal(nearby.said.length, 0, 'silent stroll must not chat-spam with a player nearby');
  assert.equal(nearby.loop.livingState.activity, 'wandering');
  assert.equal(nearby.loop.livingState.lastSelfActivityAt, 6000);
  assert.ok(nearby.loop.livingState.recentMoments.some(m => /溜达/.test(m.text)));

  const lava = makeHarness({
    snapshot: snapshotWith({ inLava: true }),
    overrides: { idleStrollMs: 0 },
  });
  await lava.loop.tick();
  assert.equal(lava.calls.length, 0, 'must not stroll while standing in lava');
});

test('V5 LivingLoop enforces the 60s global speech throttle and 180-300s event cooldown defaults', async () => {
  assert.equal(LIVING_TRIGGER_COOLDOWN_RANGE.min, 180_000);
  assert.equal(LIVING_TRIGGER_COOLDOWN_RANGE.max, 300_000);
  for (const [trigger, cooldown] of Object.entries(DEFAULT_LIVING_COOLDOWNS)) {
    assert.ok(cooldown >= 180_000 && cooldown <= 300_000, `${trigger} cooldown ${cooldown} out of range`);
  }
  const h = makeHarness({ snapshot: snapshotWith({ entities: [] }) });
  await h.loop.tick(); // baseline clear noon
  h.clock.value = 2000;
  h.world.current = { timeOfDay: 12_000, weather: 'clear' };
  h.snapshot.current = snapshotWith({ entities: [playerEntity('alice', botPos(5, 64, 0), 1, 20)] });
  await h.loop.tick();
  assert.equal(h.said.length, 1);

  // One second later rain arrives; global 60s throttle must prevent a second utterance.
  h.clock.value = 3000;
  h.world.current = { timeOfDay: 12_000, weather: 'rain' };
  await h.loop.tick();
  assert.equal(h.said.length, 1, 'global chat interval should suppress back-to-back proactive speech');
  assert.equal(h.loop.livingState.lastProactiveChatAt, 2000);
});

test('V5 LivingLoop proactive LLM speech is verified against FactLedger and falls back on hallucination, system tone, or timeout', async () => {
  const runDusk = async (overrides: Partial<LivingCompanionLoopOptions>) => {
    const h = makeHarness({ snapshot: snapshotWith({ entities: [] }), overrides });
    await h.loop.tick();
    h.clock.value = 2000;
    h.world.current = { timeOfDay: 12_000, weather: 'clear' };
    h.snapshot.current = snapshotWith({ entities: [playerEntity('alice', botPos(5, 64, 0), 1, 20)] });
    await h.loop.tick();
    return h;
  };

  const requests: any[] = [];
  const hallucinated = await runDusk({
    proactiveLlm: {
      async complete(req) {
        requests.push(req);
        return '烤鸡做好了，已经放到你脚边啦！';
      },
    },
  });
  assert.equal(requests.length, 1);
  assert.match(requests[0]!.system, /最多 50 字/);
  assert.match(requests[0]!.user, /已知事实/);
  assert.equal(requests[0]!.maxTokens, 80);
  assert.equal(hallucinated.said.length, 1);
  assert.equal(hallucinated.said[0]!.text, '天快黑了，差不多该找个地方歇脚啦。', 'hallucinated claim must fall back to persona line');
  assert.doesNotMatch(hallucinated.said[0]!.text, /烤鸡|脚边/);

  const valid = await runDusk({
    proactiveLlm: {
      async complete() {
        return '天快黑了，咱找个地方歇会儿吧。';
      },
    },
  });
  assert.equal(valid.said.length, 1);
  assert.equal(valid.said[0]!.text, '天快黑了，咱找个地方歇会儿吧。');

  const systemTone = await runDusk({
    proactiveLlm: {
      async complete() {
        return '任务状态：阶段已完成，错误码 E42';
      },
    },
  });
  assert.equal(systemTone.said.length, 1);
  assert.equal(systemTone.said[0]!.text, '天快黑了，差不多该找个地方歇脚啦。');

  const timedOut = await runDusk({
    proactiveTimeoutMs: 25,
    proactiveLlm: {
      async complete() {
        return await new Promise<string>(() => {});
      },
    },
  });
  assert.equal(timedOut.said.length, 1);
  assert.equal(timedOut.said[0]!.text, '天快黑了，差不多该找个地方歇脚啦。');
});

test('V5 persona buddy preset aliases, live commands, and FOOD_FULL natural refusal', async t => {
  assert.equal(resolvePersonaPresetAlias('搭子'), 'buddy');
  assert.equal(resolvePersonaPresetAlias('buddy'), 'buddy');
  assert.equal(resolvePersonaPresetAlias('bro'), 'buddy');
  const defaultInfo = PERSONA_PRESET_INFO.find(p => p.id === 'default');
  assert.ok(defaultInfo && !defaultInfo.aliases.includes('搭子'), '搭子 must migrate from default aliases to buddy');
  const buddy = loadCompanionPersona({ cwd: 'test', preset: 'buddy', env: {}, botName: 'SIM' });
  assert.equal(buddy.preset, 'buddy');
  assert.match(buddy.role, /搭子|平等/);
  assert.notEqual(buddy.speakingStyle, DEFAULT_PERSONA.speakingStyle);

  const direct = applyPersonaCommand(DEFAULT_PERSONA, '搭子', { botName: 'SIM' });
  assert.equal(direct.changed, true);
  assert.equal(direct.persona.preset, 'buddy');

  const { actions } = fixture();
  const registry = new SkillRegistry();
  const controller = new ActionController(actions, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  const sent: string[] = [];
  const changes: CompanionPersona[] = [];
  let llmCalls = 0;
  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: (_player, text) => sent.push(text) },
    actions, controller, scheduler,
    {
      botName: 'SIM',
      owners: ['alice'],
      survival: false,
      persona: DEFAULT_PERSONA,
      onPersonaChange: next => changes.push(next),
      model: { async complete() { llmCalls++; return JSON.stringify({ kind: 'respond', text: 'ok' }); } },
    },
  );
  t.after(() => loop.stop());
  await loop.handle({ id: 'p1', player: 'alice', text: '!人设 搭子', receivedAt: Date.now() });
  assert.equal(changes.at(-1)?.preset, 'buddy');
  assert.ok(sent.some(line => /搭子|平起平坐/.test(line)), sent.join('|'));
  await loop.handle({ id: 'p2', player: 'alice', text: '!人设 骑士', receivedAt: Date.now() + 1 });
  assert.equal(changes.at(-1)?.preset, 'knight');
  await loop.handle({ id: 'p3', player: 'alice', text: '!persona buddy', receivedAt: Date.now() + 2 });
  assert.equal(changes.at(-1)?.preset, 'buddy');
  await loop.handle({ id: 'p4', player: 'alice', text: '!人设 buddy', receivedAt: Date.now() + 3 });
  assert.equal(changes.at(-1)?.preset, 'buddy');
  assert.equal(llmCalls, 0, 'persona commands must be handled without LLM calls');

  for (const preset of ['default', 'buddy', 'chill', 'jarvis', 'knight'] as const) {
    const persona = loadCompanionPersona({ cwd: 'test', preset, env: {}, botName: 'SIM' });
    const notice = formatCompanionNotice('food_full', '', persona) ?? '';
    assert.match(notice, /20\/20/);
    assert.doesNotMatch(notice, /试了几次没走通|错误码|FOOD_FULL/);
  }
  const pausedFull = formatCompanionNotice('paused_no_progress', '技能失败：FOOD_FULL 当前饱食度已满', buddy) ?? '';
  assert.match(pausedFull, /饱得慌（20\/20）|塞不下/);
  assert.doesNotMatch(pausedFull, /试了几次没走通/);
});

test('V5 natural mode keeps milestone progress silent while technical mode still announces it', () => {
  const makeMilestoneLoop = (persona: CompanionPersona) => {
    const { actions } = fixture();
    (actions as any).query = (q: any) => {
      if (q?.type === 'verify') return { status: 'succeeded', data: { value: true } };
      if (q?.type === 'container_memory') return { status: 'succeeded', data: { containers: [] } };
      return {
        status: 'succeeded',
        data: {
          inventory: [{ name: 'stone_pickaxe', count: 1 }],
          position: { x: 0, y: 64, z: 0 },
          dimension: 'overworld',
        },
      };
    };
    const registry = new SkillRegistry();
    const controller = new ActionController(actions, registry);
    const scheduler = new TaskScheduler(controller, undefined, registry);
    const sent: string[] = [];
    const loop = new AgentLoop(
      { onMessage: () => () => {}, send: (_player, text) => sent.push(text) },
      actions, controller, scheduler,
      {
        botName: 'SIM',
        owners: ['alice'],
        survival: false,
        persona,
        skills: registry,
        model: { async complete() { return JSON.stringify({ kind: 'respond', text: 'ok' }); } },
      },
    );
    const internal = loop as any;
    const goal: AgentGoal = {
      id: 'goal-milestone',
      owner: 'alice',
      revision: 1,
      originalRequest: '做一把石镐',
      messages: [{ id: 'm1', text: '做一把石镐', at: 1 }],
      objective: '做一把石镐',
      criteria: [{ id: 'c1', text: '持有石镐', checks: [{ kind: 'inventory_at_least', item: 'stone_pickaxe', count: 1 }] }],
      assumptions: [],
      remaining: ['持有石镐'],
      status: 'active',
      createdAt: 1,
      deadline: Date.now() + 60_000,
      budget: { calls: 10, operations: 20, activeMs: 60_000 },
      noProgress: 4,
      lastState: '',
      horizon: 'long',
      milestones: [{
        id: 'm1',
        title: '准备石镐',
        dependsOn: [],
        status: 'pending',
        attempts: 0,
        checks: [{ kind: 'inventory_at_least', item: 'stone_pickaxe', count: 1 }],
      }],
    };
    internal.state.goal = goal;
    internal.state.events.push({
      id: 'ev-milestone-obs',
      at: Date.now(),
      goalId: goal.id,
      revision: 1,
      kind: 'observation',
      data: {
        status: 'succeeded',
        data: {
          inventory: [{ name: 'stone_pickaxe', count: 1 }],
          position: { x: 0, y: 64, z: 0 },
          dimension: 'overworld',
        },
      },
    });
    return { loop, internal, goal, sent };
  };

  const natural = makeMilestoneLoop(loadCompanionPersona({ cwd: 'test', preset: 'buddy', env: {}, botName: 'SIM' }));
  try {
    natural.internal.syncLongHorizonMilestones(natural.goal);
    assert.equal(natural.goal.milestones?.[0]?.status, 'done');
    assert.equal(natural.goal.noProgress, 0, 'progress reset must still happen in natural mode');
    assert.ok(natural.internal.state.events.some((e: AgentEvent) =>
      e.kind === 'memory' && (e.data as any)?.reason === 'milestone_completed' && (e.data as any)?.milestoneId === 'm1'));
    assert.deepEqual(natural.sent, [], 'natural mode must not broadcast mechanical milestone completion lines');
  } finally {
    natural.loop.stop();
  }

  const technicalPersona: CompanionPersona = { ...loadCompanionPersona({ cwd: 'test', env: {}, botName: 'SIM' }), dialogueMode: 'technical' };
  const technical = makeMilestoneLoop(technicalPersona);
  try {
    technical.internal.syncLongHorizonMilestones(technical.goal);
    assert.equal(technical.goal.milestones?.[0]?.status, 'done');
    assert.ok(technical.sent.some(line => line.includes('已完成「准备石镐」')), technical.sent.join('|'));
  } finally {
    technical.loop.stop();
  }
});

test('V5 natural delivery completion message stays honest, mentions 脚边, and passes FactLedger', () => {
  const { actions } = fixture();
  const registry = new SkillRegistry();
  const controller = new ActionController(actions, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  const sent: string[] = [];
  const buddy = loadCompanionPersona({ cwd: 'test', preset: 'buddy', env: {}, botName: 'SIM' });
  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: (_player, text) => sent.push(text) },
    actions, controller, scheduler,
    {
      botName: 'SIM',
      owners: ['Doctor_Pepper'],
      survival: false,
      persona: buddy,
      skills: registry,
      model: { async complete() { return JSON.stringify({ kind: 'respond', text: 'ok' }); } },
    },
  );
  try {
    const internal = loop as any;
    const goal: AgentGoal = {
      id: 'goal-deliver-natural',
      owner: 'Doctor_Pepper',
      revision: 1,
      originalRequest: '我想吃一盘烤鸡',
      messages: [{ id: 'm1', text: '我想吃一盘烤鸡', at: 1 }],
      objective: '为玩家 Doctor_Pepper 做一盘烤鸡并交给他',
      criteria: [
        { id: 'c1', text: '获得至少 1 份烤鸡', checks: [{ kind: 'inventory_at_least', item: 'cooked_chicken', count: 1 }] },
        { id: 'c2', text: '把烤鸡交给 Doctor_Pepper', checks: [{ kind: 'delivered_to_player', player: 'Doctor_Pepper', item: 'cooked_chicken', count: 1 }] },
      ],
      assumptions: [],
      remaining: ['获得至少 1 份烤鸡', '把烤鸡交给 Doctor_Pepper'],
      status: 'active',
      createdAt: 1,
      deadline: Date.now() + 60_000,
      budget: { calls: 10, operations: 20, activeMs: 60_000 },
      noProgress: 0,
      lastState: '',
    };
    const deliveryEvent: AgentEvent = {
      id: 'ev-deliv-natural',
      at: Date.now(),
      goalId: goal.id,
      revision: 1,
      kind: 'batch',
      data: {
        id: 'b-deliv-natural',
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
    };
    internal.state.goal = goal;
    internal.state.events.push(deliveryEvent);
    const settled = internal.tryAutoSettleGoal(goal, 'unit-delivery', true);
    assert.equal(settled, true);
    assert.equal(goal.status, 'completed');
    const message = sent.at(-1) ?? '';
    assert.match(message, /脚边/);
    assert.doesNotMatch(message, /试了几次没走通|还没确认是否拾取/);
    assert.doesNotMatch(message, /已经收到|交到你手里/);
    const ledger = buildFactLedger({
      snapshot: { inventory: [] },
      receipts: {
        deliveries: [{ player: 'Doctor_Pepper', item: 'cooked_chicken', count: 1, recipientConfirmed: false }],
      },
    });
    assert.equal(verifySpeechAgainstFacts(message, ledger, { narration: true, player: 'Doctor_Pepper' }).ok, true);
  } finally {
    loop.stop();
  }
});

const LLM_ENV_KEYS = [
  'LLM_PROVIDER', 'LLM_MODEL', 'LLM_API_KEY', 'LLM_BASE_URL', 'LLM_CUSTOM_API_KEY', 'LLM_CUSTOM_BASE_URL', 'LLM_CUSTOM_MODEL',
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL',
  'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_MODEL',
  'SILICONFLOW_API_KEY', 'SILICONFLOW_BASE_URL', 'SILICONFLOW_MODEL',
  'INTERN_API_KEY', 'INTERN_AI_API_KEY', 'DISCOVERY_API_KEY', 'INTERN_DISCOVERY_API_KEY', 'INTERNLM_API_KEY', 'INTERN_BASE_URL', 'INTERN_MODEL',
  'LLM_SIMPLE_PROVIDER', 'LLM_SIMPLE_API_KEY', 'LLM_SIMPLE_BASE_URL', 'LLM_SIMPLE_MODEL', 'LLM_SIMPLE_TIMEOUT_MS',
  'LLM_PROACTIVE_PROVIDER', 'LLM_PROACTIVE_API_KEY', 'LLM_PROACTIVE_BASE_URL', 'LLM_PROACTIVE_MODEL', 'LLM_PROACTIVE_TIMEOUT_MS',
  'LLM_PLANNER_MODEL', 'LLM_TIMEOUT_MS',
] as const;

function withEnv(overrides: Record<string, string | undefined>, fn: () => void) {
  const keys = Object.keys(overrides);
  const previous = new Map<string, string | undefined>(keys.map(k => [k, process.env[k]]));
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const clearLlmEnv = (): Record<string, string | undefined> =>
  Object.fromEntries(LLM_ENV_KEYS.map(key => [key, undefined]));

test('V5 loadProactiveLlmFromSecrets supports SiliconFlow models, explicit providers/custom endpoints, and no-key fallback', () => {
  const fakeKey = 'sk-v5-test-secret-never-print';
  withEnv({ ...clearLlmEnv(), SILICONFLOW_API_KEY: fakeKey }, () => {
    const auto = loadProactiveLlmFromSecrets();
    assert.ok(auto);
    assert.equal(auto.provider, 'siliconflow');
    assert.equal(auto.model, 'zai-org/GLM-5.3-Flash');
    assert.equal(auto.baseUrl, 'https://api.siliconflow.cn/v1');
    const serializable = JSON.stringify({ ...auto, client: '[redacted]' });
    assert.ok(!serializable.includes(fakeKey), 'API key must never be returned or printed');
    assert.ok(!Object.keys(auto).includes('apiKey'));
  });

  for (const model of [
    'Pro/moonshotai/Kimi-K2.6',
    'zai-org/GLM-5.3',
    'zai-org/GLM-5.3-Flash',
    'deepseek-ai/DeepSeek-V3.2',
    'Qwen/Qwen3.8-27B',
  ]) {
    withEnv({ ...clearLlmEnv(), SILICONFLOW_API_KEY: fakeKey, LLM_PROACTIVE_MODEL: model }, () => {
      const setup = loadProactiveLlmFromSecrets();
      assert.ok(setup, `expected setup for ${model}`);
      assert.equal(setup.provider, 'siliconflow');
      assert.equal(setup.model, model);
    });
  }

  withEnv({
    ...clearLlmEnv(),
    DEEPSEEK_API_KEY: 'sk-v5-deepseek',
    LLM_PROACTIVE_PROVIDER: 'deepseek',
    LLM_PROACTIVE_MODEL: 'deepseek-chat',
  }, () => {
    const setup = loadProactiveLlmFromSecrets();
    assert.ok(setup);
    assert.equal(setup.provider, 'deepseek');
    assert.equal(setup.model, 'deepseek-chat');
    assert.equal(setup.baseUrl, 'https://api.deepseek.com');
  });

  withEnv({
    ...clearLlmEnv(),
    LLM_PROACTIVE_PROVIDER: 'custom',
    LLM_PROACTIVE_API_KEY: 'sk-v5-custom',
    LLM_PROACTIVE_BASE_URL: 'https://llm.example.test/v1',
    LLM_PROACTIVE_MODEL: 'zai-org/GLM-5.3',
  }, () => {
    const setup = loadProactiveLlmFromSecrets();
    assert.ok(setup);
    assert.equal(setup.provider, 'custom');
    assert.equal(setup.model, 'zai-org/GLM-5.3');
    assert.equal(setup.baseUrl, 'https://llm.example.test/v1');
  });

  withEnv({
    ...clearLlmEnv(),
    LLM_PROACTIVE_API_KEY: 'sk-v5-proactive',
    LLM_PROACTIVE_BASE_URL: 'https://proactive.example.test/v1',
    LLM_PROACTIVE_MODEL: 'Qwen/Qwen3.8-27B',
  }, () => {
    const setup = loadProactiveLlmFromSecrets();
    assert.ok(setup);
    assert.equal(setup.provider, 'proactive');
    assert.equal(setup.model, 'Qwen/Qwen3.8-27B');
    assert.equal(setup.baseUrl, 'https://proactive.example.test/v1');
  });

  // Primary and simple routes also support SiliconFlow model ids, custom OpenAI-compatible endpoints, and deepseek fallback.
  withEnv({
    ...clearLlmEnv(),
    SILICONFLOW_API_KEY: fakeKey,
    LLM_PROVIDER: 'siliconflow',
    LLM_MODEL: 'Pro/moonshotai/Kimi-K2.6',
  }, () => {
    const setup = loadLlmFromSecrets();
    assert.ok(setup);
    assert.equal(setup.provider, 'siliconflow');
    assert.equal(setup.model, 'Pro/moonshotai/Kimi-K2.6');
  });
  withEnv({
    ...clearLlmEnv(),
    SILICONFLOW_API_KEY: fakeKey,
    LLM_SIMPLE_PROVIDER: 'siliconflow',
    LLM_SIMPLE_MODEL: 'Qwen/Qwen3.8-27B',
  }, () => {
    const setup = loadSimpleLlmFromSecrets();
    assert.ok(setup);
    assert.equal(setup.provider, 'siliconflow');
    assert.equal(setup.model, 'Qwen/Qwen3.8-27B');
  });
  withEnv({
    ...clearLlmEnv(),
    OPENAI_API_KEY: 'sk-v5-openai',
    LLM_PROVIDER: 'custom',
    OPENAI_BASE_URL: 'https://custom.example.test/v1',
    OPENAI_MODEL: 'deepseek-ai/DeepSeek-V3.2',
  }, () => {
    const setup = loadLlmFromSecrets();
    assert.ok(setup);
    assert.equal(setup.provider, 'custom');
    assert.equal(setup.model, 'deepseek-ai/DeepSeek-V3.2');
    assert.equal(setup.baseUrl, 'https://custom.example.test/v1');
  });
  withEnv({
    ...clearLlmEnv(),
    DEEPSEEK_API_KEY: 'sk-v5-deepseek',
    LLM_MODEL: 'deepseek-chat',
  }, () => {
    const setup = loadLlmFromSecrets();
    assert.ok(setup);
    assert.equal(setup.provider, 'deepseek');
    assert.equal(setup.model, 'deepseek-chat');
  });

  // With no keys at all (and no .secrets directory in cwd), proactive LLM is disabled cleanly.
  const originalCwd = process.cwd();
  const emptyDir = mkdtempSync(join(tmpdir(), 'sim-v5-nosecret-'));
  try {
    process.chdir(emptyDir);
    withEnv(clearLlmEnv(), () => {
      assert.equal(loadProactiveLlmFromSecrets(), undefined);
    });
  } finally {
    process.chdir(originalCwd);
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('V5 CompanionRuntime mounts the living loop in natural mode and toggles it with living:false or persona mode', async () => {
  const natural = loadCompanionPersona({ cwd: 'test', preset: 'buddy', env: {}, botName: 'SIMCompanion' });
  const makeRuntime = (options: { persona?: CompanionPersona; living?: boolean } = {}) => {
    const { bot, actions } = fixture('1.21.1');
    actions.dispose();
    (bot as any).whisper = () => {};
    const runtime = new CompanionRuntime(bot as any, {
      owners: ['alice'],
      living: options.living,
      proactiveLlm: false,
      agent: {
        persona: options.persona ?? natural,
        survival: false,
        approvedPromptHash: brainPromptManifest().hash,
        model: { complete: async () => JSON.stringify({ kind: 'respond', text: '嗯' }) },
      },
    });
    return runtime;
  };

  const runtime = makeRuntime();
  try {
    assert.equal(runtime.livingLoop, runtime.living);
    assert.equal(runtime.living.isEnabled, true);
    await runtime.interaction.handle({ id: 'mode-1', player: 'alice', text: '!人设 模式 调试', receivedAt: Date.now() });
    assert.equal(runtime.living.isEnabled, false, 'technical dialogue mode should pause the living loop');
    await runtime.interaction.handle({ id: 'mode-2', player: 'alice', text: '!人设 模式 自然', receivedAt: Date.now() + 1 });
    assert.equal(runtime.living.isEnabled, true, 'returning to natural mode re-enables the living loop');
  } finally {
    runtime.stop();
  }

  const disabled = makeRuntime({ living: false });
  try {
    assert.equal(disabled.living.isEnabled, false);
  } finally {
    disabled.stop();
  }

  const technical = makeRuntime({ persona: { ...natural, dialogueMode: 'technical' } });
  try {
    assert.equal(technical.living.isEnabled, false);
  } finally {
    technical.stop();
  }
});
