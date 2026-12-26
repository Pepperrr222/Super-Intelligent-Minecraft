import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentBrain, brainPromptManifest, isSimpleDecisionPayload } from '../src/agent-brain.js';
import { loadLlmFromSecrets, loadSimpleLlmFromSecrets } from '../src/llm.js';
import { CompanionRuntime } from '../src/runtime.js';
import { AgentLoop } from '../src/agent-loop.js';
import { fixture } from './fixtures.js';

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

test('isSimpleDecisionPayload routes routine messages and clean single-criterion wrap-ups only', () => {
  assert.equal(isSimpleDecisionPayload({ trigger: 'player_message', goal: null, message: { text: '你好' } }), true);
  assert.equal(isSimpleDecisionPayload({ trigger: 'player_message', goal: null, message: { text: '帮我砍4个木头' } }), true);

  // Multi-step, building, active goal, or pending clarification stay on primary model
  assert.equal(isSimpleDecisionPayload({ trigger: 'player_message', goal: null, message: { text: '先砍10个原木再做工作台然后做木镐' } }), false);
  assert.equal(isSimpleDecisionPayload({ trigger: 'player_message', goal: null, message: { text: '帮我盖一栋小房子' } }), false);
  assert.equal(isSimpleDecisionPayload({ trigger: 'player_message', goal: { status: 'active' }, message: { text: '你好' } }), false);
  assert.equal(isSimpleDecisionPayload({ trigger: 'player_message', goal: null, pendingRequest: { text: '存哪个箱子' }, message: { text: '左边的' } }), false);

  // Clean single-criterion goal_step after a successful batch/query may use simple model
  const cleanGoal = { status: 'active', criteria: [{ id: 'c1', text: '砍木头' }], noProgress: 0, readOnlySteps: 0 };
  assert.equal(isSimpleDecisionPayload({
    trigger: 'goal_step',
    goal: cleanGoal,
    lastTool: { kind: 'batch', data: { state: 'completed' } },
  }), true);

  // Failures, pendingBatch, multi-criteria, or stage plans stay on primary model
  assert.equal(isSimpleDecisionPayload({
    trigger: 'goal_step',
    goal: cleanGoal,
    lastTool: { kind: 'batch', data: { state: 'completed' } },
    lastFailure: { data: { code: 'NO_PATH' } },
  }), false);
  assert.equal(isSimpleDecisionPayload({
    trigger: 'goal_step',
    goal: { ...cleanGoal, pendingBatch: { id: 'b1' } },
    lastTool: { kind: 'batch', data: { state: 'completed' } },
  }), false);
  assert.equal(isSimpleDecisionPayload({
    trigger: 'goal_step',
    goal: { ...cleanGoal, criteria: [{ id: 'c1' }, { id: 'c2' }] },
    lastTool: { kind: 'batch', data: { state: 'completed' } },
  }), false);

  // Active survivalAlert or goalBacklog always stay on primary reasoning model
  assert.equal(isSimpleDecisionPayload({
    trigger: 'goal_step',
    goal: cleanGoal,
    lastTool: { kind: 'batch', data: { state: 'completed' } },
    survivalAlert: { id: 'a1', dominantStimulus: 'low_health' },
  }), false);
  assert.equal(isSimpleDecisionPayload({
    trigger: 'goal_step',
    goal: cleanGoal,
    lastTool: { kind: 'batch', data: { state: 'completed' } },
    goalBacklog: { preempted: [{ id: 'g0', objective: '砍树', remaining: [], hasPendingBatch: false }], queued: [] },
  }), false);
  assert.equal(isSimpleDecisionPayload({
    trigger: 'player_message',
    goal: null,
    message: { text: '你好' },
    survivalAlert: { id: 'a1', dominantStimulus: 'low_health' },
  }), false);

  // Memory store/delete/recall prompts always stay on primary reasoning model
  assert.equal(isSimpleDecisionPayload({ trigger: 'player_message', goal: null, message: { text: '记住这里是我家' } }), false);
  assert.equal(isSimpleDecisionPayload({ trigger: 'player_message', goal: null, message: { text: '回家' } }), false);
  assert.equal(isSimpleDecisionPayload({ trigger: 'player_message', goal: null, message: { text: '忘掉矿洞地标' } }), false);
  assert.equal(isSimpleDecisionPayload({
    trigger: 'player_message',
    goal: null,
    message: { text: '你好' },
    companionMemory: { landmarks: [{ name: '家', position: { x: 0, y: 64, z: 0 }, dimension: 'minecraft:overworld' }], preferences: [] },
  }), true);
});

test('AgentBrain uses simpleModel for simple payloads and falls back seamlessly to primary on error or correction', async () => {
  const calls: string[] = [];
  const brain = new AgentBrain({
    model: {
      complete: async () => {
        calls.push('primary');
        return JSON.stringify({ kind: 'respond', text: '主模型回复' });
      },
    },
    simpleModel: {
      complete: async () => {
        calls.push('simple');
        return JSON.stringify({ kind: 'respond', text: '辅助模型回复' });
      },
    },
  });

  // Simple turn -> simpleModel
  const r1 = await brain.infer('decision', { trigger: 'player_message', goal: null, message: { text: '你好' } }, new AbortController().signal);
  assert.equal(r1.route, 'simple');
  assert.equal(r1.result.ok, true);
  assert.deepEqual(calls, ['simple']);

  // Complex turn -> primary
  const r2 = await brain.infer('decision', { trigger: 'player_message', goal: null, message: { text: '先砍树再做木镐然后挖矿' } }, new AbortController().signal);
  assert.equal(r2.route, 'primary');
  assert.deepEqual(calls, ['simple', 'primary']);

  // Schema correction turn -> always primary even for simple payload
  const r3 = await brain.infer('decision', { trigger: 'player_message', goal: null, message: { text: '你好' } }, new AbortController().signal, 'schema error');
  assert.equal(r3.route, 'primary');
  assert.deepEqual(calls, ['simple', 'primary', 'primary']);

  // Simple model error -> transparent fallback to primary
  const fallbackCalls: string[] = [];
  const fallbackBrain = new AgentBrain({
    model: {
      complete: async () => {
        fallbackCalls.push('primary');
        return JSON.stringify({ kind: 'respond', text: '主模型兜底成功' });
      },
    },
    simpleModel: {
      complete: async () => {
        fallbackCalls.push('simple');
        throw new Error('LLM_HTTP_503');
      },
    },
  });
  const r4 = await fallbackBrain.infer('decision', { trigger: 'player_message', goal: null, message: { text: '你好' } }, new AbortController().signal);
  assert.equal(r4.route, 'primary');
  assert.equal(r4.fallbackFromSimple, true);
  assert.equal(r4.result.ok, true);
  assert.deepEqual(fallbackCalls, ['simple', 'primary']);
});

test('AgentBrain does not fall back to primary when externally cancelled', async () => {
  let primaryCalls = 0;
  const abort = new AbortController();
  const brain = new AgentBrain({
    model: { complete: async () => { primaryCalls++; return '{"kind":"respond","text":"should not run"}'; } },
    simpleModel: {
      complete: async () => {
        abort.abort();
        throw new Error('LLM_CANCELLED');
      },
    },
  });
  await assert.rejects(
    brain.infer('decision', { trigger: 'player_message', goal: null, message: { text: '你好' } }, abort.signal),
    /LLM_CANCELLED/,
  );
  assert.equal(primaryCalls, 0);
});

test('loadSimpleLlmFromSecrets detects Intern-AI Discovery env keys and explicit simple overrides', () => {
  withEnv({
    LLM_PROVIDER: undefined,
    LLM_API_KEY: undefined,
    DEEPSEEK_API_KEY: undefined,
    SILICONFLOW_API_KEY: undefined,
    LLM_SIMPLE_API_KEY: undefined,
    LLM_SIMPLE_BASE_URL: undefined,
    LLM_SIMPLE_MODEL: undefined,
    INTERN_API_KEY: 'fake-intern-token',
    INTERN_AI_API_KEY: undefined,
    DISCOVERY_API_KEY: undefined,
    INTERN_DISCOVERY_API_KEY: undefined,
    INTERNLM_API_KEY: undefined,
    INTERN_BASE_URL: undefined,
    INTERN_MODEL: undefined,
  }, () => {
    const simple = loadSimpleLlmFromSecrets();
    assert.ok(simple);
    assert.equal(simple.provider, 'intern');
    assert.equal(simple.baseUrl, 'https://discovery-api.intern-ai.org.cn/v1');
    assert.equal(simple.model, 'intern-latest');

    process.env.LLM_PROVIDER = 'intern';
    const asPrimary = loadLlmFromSecrets();
    assert.ok(asPrimary);
    assert.equal(asPrimary.provider, 'intern');
    assert.equal(asPrimary.baseUrl, 'https://discovery-api.intern-ai.org.cn/v1');
  });

  withEnv({
    LLM_SIMPLE_API_KEY: 'fake-custom-token',
    LLM_SIMPLE_BASE_URL: 'https://discovery-api.intern-ai.org.cn/v1',
    LLM_SIMPLE_MODEL: 'intern-s2',
    INTERN_API_KEY: undefined,
  }, () => {
    const simple = loadSimpleLlmFromSecrets();
    assert.ok(simple);
    assert.equal(simple.provider, 'simple');
    assert.equal(simple.baseUrl, 'https://discovery-api.intern-ai.org.cn/v1');
    assert.equal(simple.model, 'intern-s2');
  });
});

test('CompanionRuntime records simple vs primary route in diagnostics during V2 conversation', async () => {
  const { bot, actions } = fixture('1.21.1');
  actions.dispose();
  bot.whisper = () => {};
  const used: string[] = [];
  const runtime = new CompanionRuntime(bot, {
    owners: ['alice'],
    agent: {
      approvedPromptHash: brainPromptManifest().hash,
      subscribeWorld: () => () => {},
      simpleModel: {
        complete: async () => {
          used.push('simple');
          return JSON.stringify({ kind: 'respond', text: '我在，有什么事？' });
        },
      },
    },
    llm: {
      complete: async () => {
        used.push('primary');
        return JSON.stringify({ kind: 'respond', text: '这是复杂任务回复。' });
      },
    },
  });
  try {
    assert.ok(runtime.simpleLlmInfo);
    await runtime.interaction.handle({ id: 's1', player: 'alice', text: '你好', receivedAt: Date.now() });
    await (runtime.interaction as AgentLoop).whenIdle();
    await runtime.interaction.handle({ id: 's2', player: 'alice', text: '先砍树再做木镐然后去挖矿', receivedAt: Date.now() });
    await (runtime.interaction as AgentLoop).whenIdle();
    assert.deepEqual(used, ['simple', 'primary']);
    const modelEvents = runtime.diagnostics.snapshot().events.filter(e => e.stage === 'model' && e.state === 'ok');
    assert.equal((modelEvents[0]?.data as any)?.route, 'simple');
    assert.equal((modelEvents[1]?.data as any)?.route, 'primary');
  } finally {
    runtime.stop();
  }
});
