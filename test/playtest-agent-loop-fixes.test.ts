import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentLoop } from '../src/agent-loop.js';
import { detectUncommittedActionPromise } from '../src/agent-progress.js';
import { MemoryAgentStore } from '../src/agent-store.js';
import { ActionController } from '../src/controller.js';
import { TaskScheduler } from '../src/scheduler.js';
import { SkillRegistry } from '../src/skill-runtime.js';
import { fixture } from './fixtures.js';

function createMinimalLoop(decisions: Array<unknown>) {
  const { actions } = fixture();
  const registry = new SkillRegistry();
  const controller = new ActionController(actions, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  const replies: Array<{ player: string; text: string }> = [];
  let listener: ((msg: { id: string; player: string; text: string; receivedAt: number; channel: 'chat' }) => void) | undefined;
  const transport = {
    onMessage(cb: typeof listener) { listener = cb; return () => { listener = undefined; }; },
    send(player: string, text: string) { replies.push({ player, text }); },
  };
  let callIndex = 0;
  const llm = {
    async complete() {
      const next = decisions[Math.min(callIndex++, decisions.length - 1)];
      return JSON.stringify(next);
    },
  };
  const store = new MemoryAgentStore();
  const loop = new AgentLoop(transport, actions, controller, scheduler, {
    owners: ['alice'],
    botName: 'SIMCompanion',
    store,
    model: llm,
    requirePromptApproval: false,
    skills: registry,
  });
  loop.start();
  return {
    loop,
    replies,
    store,
    sendChat: (text: string, player = 'alice') => {
      listener?.({ id: `m-${Date.now()}-${Math.random()}`, player, text, receivedAt: Date.now(), channel: 'chat' });
    },
  };
}

test('detectUncommittedActionPromise catches multi-clause promises after past-tense clauses', () => {
  // Real Round 1A arc2#7 regression: past clause followed by immediate cancel promise
  assert.ok(
    detectUncommittedActionPromise('好的，那个砍树任务刚才自动恢复了，我现在就把它取消掉。'),
    'should catch immediate cancel promise even after a past-tense clause',
  );
  // Real Round 1A arc3#6 regression: past clause followed by immediate pickup+deliver promise
  assert.ok(
    detectUncommittedActionPromise('粗铁刚才掉地上了，我先把这5个粗铁重新捡回来，再靠近你交给你。'),
    'should catch immediate pickup promise even after a past-tense clause',
  );
  // Real Round 1B arc4#4 regression: past acknowledgement followed by "我这就带你过去看"
  assert.ok(
    detectUncommittedActionPromise('你说得对，我刚才说“搭好了”不准确——那 4 块云杉木板只是平铺在地上。我这就带你过去看，位置就在我旁边南侧一格。'),
    'should catch "我这就带你过去看" promise',
  );
  // Real live cabin regression: "好，我这就出来。" / "我马上过来。"
  assert.ok(
    detectUncommittedActionPromise('好，我这就出来。'),
    'should catch "好，我这就出来。" uncommitted movement promise',
  );
  assert.ok(
    detectUncommittedActionPromise('我马上过来。'),
    'should catch "我马上过来。" uncommitted movement promise',
  );
  // goal_step scope provides goal-step-specific guidance
  const stepHint = detectUncommittedActionPromise('我这就带你过去看。', 'goal_step');
  assert.ok(stepHint && stepHint.includes('propose/skill/plan'));
});

test('detectUncommittedActionPromise does not false-positive on past reports, status, or conditional questions', () => {
  assert.equal(detectUncommittedActionPromise('我已经把 5 个粗铁丢给你了。'), undefined);
  assert.equal(detectUncommittedActionPromise('刚才已经把 4 块云杉木板铺在地上了。'), undefined);
  assert.equal(detectUncommittedActionPromise('我背包里现在有 4 块云杉木板和 1 把铁镐。'), undefined);
  assert.equal(detectUncommittedActionPromise('需要我现在去砍树补木板吗？'), undefined);
  assert.equal(detectUncommittedActionPromise('告诉我你想搭在哪个位置，我这就去搭。'), undefined);
});

test('goal_step rejects redundant control(resume) on already active goal without spamming chat', async () => {
  const h = createMinimalLoop([
    // 1. player_message -> create active goal
    {
      kind: 'goal',
      mode: 'new',
      objective: '在前面空地搭一个小平台',
      criteria: [{ id: 'done', text: '完成平台', unverifiable: true }],
      assumptions: [],
    },
    // 2. goal_step attempt 1 -> mistakenly emits control(resume) while already active
    { kind: 'control', action: 'resume' },
    // 3. goal_step retry after validation rejection -> cleanly asks player
    { kind: 'ask', question: '请确认具体坐标后再搭。', reason: '需要玩家确认搭建位置' },
  ]);

  h.sendChat('帮我搭个平台');
  await h.loop.whenIdle();
  h.loop.stop();

  const resumeSpams = h.replies.filter(r => r.text.includes('继续前先核对当前状态'));
  assert.equal(resumeSpams.length, 0, 'must not spam "继续前先核对当前状态" when goal is already active');
  assert.ok(h.replies.some(r => r.text.includes('请确认具体坐标')));
});

test('goal_step catches uncommitted action promise in respond and retries before pausing', async () => {
  const h = createMinimalLoop([
    {
      kind: 'goal',
      mode: 'new',
      objective: '带玩家去看木板平台',
      criteria: [{ id: 'show', text: '走到平台附近', unverifiable: true }],
      assumptions: [],
    },
    // 2. goal_step attempt 1 -> mistakenly promises action in respond
    { kind: 'respond', text: '你说得对，刚才只是平铺。我这就带你过去看，位置在旁边。' },
    // 3. goal_step retry -> honest status without action promise
    { kind: 'ask', question: '平台在 (94,64,5)，需要我把它垫高一层吗？', reason: '等待玩家确认是否需要垫高' },
  ]);

  h.sendChat('带我去看平台');
  await h.loop.whenIdle();
  h.loop.stop();

  assert.ok(!h.replies.some(r => r.text.includes('我这就带你过去看')));
  assert.ok(h.replies.some(r => r.text.includes('需要我把它垫高一层吗')));
});

test('detectUncommittedActionPromise catches Round 2 colon-separated and continuation promises', () => {
  assert.ok(
    detectUncommittedActionPromise('说完就动手：我这就离开雪地。'),
    'should split on Chinese colon and catch 离开',
  );
  assert.ok(
    detectUncommittedActionPromise('下一步打算换个方向找牛、猪、羊。我继续在附近找动物。'),
    'should catch 我继续在附近找动物',
  );
  assert.ok(
    detectUncommittedActionPromise('现在按你说的来：用现有的4块云杉木板铺2x2，搭完喊你。'),
    'should catch 搭完喊你',
  );
  assert.equal(detectUncommittedActionPromise('已经离开雪地了，目前在平原。'), undefined);
});

test('OPERATION_UNAVAILABLE for say records clear disallowed list and respond/ask guidance', async () => {
  const { actions } = fixture();
  const registry = new SkillRegistry();
  const controller = new ActionController(actions, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  let listener: ((msg: { id: string; player: string; text: string; receivedAt: number; channel: 'chat' }) => void) | undefined;
  const transport = {
    onMessage(cb: typeof listener) { listener = cb; return () => { listener = undefined; }; },
    send() {},
  };
  let calls = 0;
  const decisions: unknown[] = [
    {
      kind: 'goal', mode: 'new', objective: '先报材料再搭平台',
      criteria: [{ id: 'done', text: '搭平台', unverifiable: true }], assumptions: [],
    },
    { kind: 'propose', purpose: '向玩家说明材料', operations: [{ type: 'say', message: '我有4块木板' }] },
    { kind: 'ask', question: '木板不够，要继续吗？', reason: '等待玩家确认' },
  ];
  const store = new MemoryAgentStore();
  const loop = new AgentLoop(transport, actions, controller, scheduler, {
    owners: ['alice'],
    botName: 'SIMCompanion',
    store,
    model: { async complete() { return JSON.stringify(decisions[Math.min(calls++, decisions.length - 1)]); } },
    requirePromptApproval: false,
    skills: registry,
    capabilities: ['observe', 'navigate', 'place'],
  });
  loop.start();
  listener?.({ id: 'm1', player: 'alice', text: '帮我搭个平台', receivedAt: Date.now(), channel: 'chat' });
  await loop.whenIdle();
  loop.stop();

  const errEvent = store.load().events.find(e => e.kind === 'error' && (e.data as any)?.code === 'OPERATION_UNAVAILABLE');
  assert.ok(errEvent, 'expected OPERATION_UNAVAILABLE event');
  assert.deepEqual((errEvent!.data as any).disallowed, ['say']);
  assert.match(String((errEvent!.data as any).reason ?? ''), /respond/);
});

test('player amend with changed objective clears stale pre-amend milestones', async () => {
  const store = new MemoryAgentStore();
  const h = createMinimalLoop([
    {
      kind: 'goal', mode: 'new', horizon: 'long', objective: '准备5份熟食',
      criteria: [{ id: 'food', text: '准备熟食', unverifiable: true }], assumptions: [],
    },
    {
      kind: 'plan_progress',
      milestones: [
        { id: 'm1', title: '确认可用武器', status: 'done', dependsOn: [] },
        { id: 'm2', title: '准备至少 5 份熟食', status: 'active', dependsOn: ['m1'] },
      ],
    },
    { kind: 'ask', question: '先确认一下方向？', reason: '等待确认' },
    {
      kind: 'goal', mode: 'amend', horizon: 'long', objective: '去伐木点砍木头做火把',
      criteria: [{ id: 'torch', text: '做火把', unverifiable: true }], assumptions: [],
    },
    { kind: 'ask', question: '需要多少根火把？', reason: '确认数量' },
  ]);

  h.sendChat('帮我准备5份熟食');
  await h.loop.whenIdle();
  assert.equal(h.loop.snapshot.goal?.milestones?.length, 2);

  h.sendChat('第一步改简单点，去做火把');
  await h.loop.whenIdle();
  h.loop.stop();

  assert.equal(h.loop.snapshot.goal?.objective, '去伐木点砍木头做火把');
  assert.equal(h.loop.snapshot.goal?.milestones, undefined, 'stale pre-amend milestones should be cleared');
});
