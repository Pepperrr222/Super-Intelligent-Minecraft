import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { ActionController } from '../src/controller.js';
import { collectionFromStep } from '../src/collection-ledger.js';
import {
  SkillRegistry,
  SkillRunner,
  createSkillContext,
} from '../src/skill-runtime.js';
import type { ActionPort, ControllerCommand, QueryOutcome } from '../src/task.js';
import type { ActionResult } from '../src/schema.js';

function succeeded(type = 'wait'): ActionResult {
  return { id: 'result', type, status: 'succeeded', startedAt: 0, finishedAt: 0,
    data: { evidence: 'client_observed' } };
}

class FakeActions implements ActionPort {
  busy = false;
  calls: unknown[] = [];
  queryOutcome: QueryOutcome = { status: 'succeeded', data: { value: 42 } };

  async execute(action: unknown): Promise<ActionResult> {
    this.calls.push(action);
    return succeeded((action as { type?: string }).type ?? 'wait');
  }

  query(): QueryOutcome {
    return this.queryOutcome;
  }

  stop(): void {}
}

function sampleRegistry(calls: string[]): SkillRegistry {
  return new SkillRegistry().register({
    id: 'sample',
    description: 'test-only skill',
    inputSchema: z.object({ count: z.number().int().min(1) }).strict(),
    supportedVersions: ['1.21.1'],
    risk: 'low',
    requiredCapabilities: [],
    idempotent: true,
    async run(input, context) {
      calls.push('run');
      context.report('observing');
      const observation = context.query<{ value: number }>({ type: 'snapshot', radius: 1 });
      const action = await context.execute({ type: 'wait', durationMs: 1 });
      return {
        status: 'succeeded',
        output: { count: input.count, observed: observation.value, action: action.type },
      };
    },
  });
}

test('runner validates input and normalises observation/action evidence', async () => {
  const actions = new FakeActions();
  const calls: string[] = [];
  const runner = new SkillRunner(sampleRegistry(calls));
  const context = createSkillContext(actions, { signal: new AbortController().signal });
  const result = await runner.run<{ count: number }, { count: number; observed: number; action: string }>(
    'sample',
    { count: 3 },
    context,
  );

  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.output, { count: 3, observed: 42, action: 'wait' });
  assert.equal(result.progress[0]?.message, 'observing');
  assert.deepEqual(result.evidence.map(item => item.kind), ['observation', 'action']);
  assert.equal(actions.calls.length, 1);
});

test('invalid skill input fails before running the skill', async () => {
  const calls: string[] = [];
  const runner = new SkillRunner(sampleRegistry(calls));
  const result = await runner.run('sample', { count: 0 }, createSkillContext(new FakeActions(), {
    signal: new AbortController().signal,
  }));

  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'INVALID_SKILL_INPUT');
  assert.deepEqual(calls, []);
});

test('unknown skill fails without touching the action port', async () => {
  const actions = new FakeActions();
  const runner = new SkillRunner(new SkillRegistry());
  const result = await runner.run('missing', {}, createSkillContext(actions, {
    signal: new AbortController().signal,
  }));

  assert.equal(result.error?.code, 'UNKNOWN_SKILL');
  assert.equal(actions.calls.length, 0);
});

test('pre-aborted context returns cancelled without running the skill', async () => {
  const abort = new AbortController();
  abort.abort(new Error('player stopped'));
  const calls: string[] = [];
  const runner = new SkillRunner(sampleRegistry(calls));
  const result = await runner.run('sample', { count: 1 }, createSkillContext(new FakeActions(), {
    signal: abort.signal,
  }));

  assert.equal(result.status, 'cancelled');
  assert.equal(result.error?.code, 'CANCELLED');
  assert.deepEqual(calls, []);
});

test('runner rejects a late success after cancellation even if the skill ignores its signal', async () => {
  const abort = new AbortController();
  let started!: () => void; const began = new Promise<void>(resolve => { started = resolve; });
  const registry = new SkillRegistry().register({
    id: 'ignores_cancel', description: 'test-only skill', inputSchema: z.object({}), supportedVersions: ['1.21.1'],
    risk: 'low', requiredCapabilities: [], idempotent: true,
    async run() { started(); await new Promise(resolve => setTimeout(resolve, 5)); return { status: 'succeeded' }; },
  });
  const pending = new SkillRunner(registry).run('ignores_cancel', {}, createSkillContext(new FakeActions(), { signal: abort.signal }));
  await began; abort.abort(new Error('player stopped'));
  const result = await pending;
  assert.equal(result.status, 'cancelled'); assert.equal(result.error?.code, 'CANCELLED');
});

test('runner preserves a deliberate cancellation receipt and partial effects', async () => {
  const abort = new AbortController();
  const registry = new SkillRegistry().register({
    id: 'reports_cancel', description: 'test-only skill', inputSchema: z.object({}), supportedVersions: ['1.21.1'],
    risk: 'low', requiredCapabilities: [], idempotent: false,
    async run(_input, context) {
      await context.execute({ type: 'wait', durationMs: 1 });
      abort.abort(new Error('player stopped'));
      return {
        status: 'cancelled',
        output: { tossed: null },
        partialEffects: ['投掷结果无法确认'],
        error: { code: 'CANCELLED', message: 'player stopped' },
      };
    },
  });
  const actions = new FakeActions();
  const result = await new SkillRunner(registry).run('reports_cancel', {}, createSkillContext(actions, {
    signal: abort.signal,
  }));

  assert.equal(result.status, 'cancelled');
  assert.deepEqual(result.output, { tossed: null });
  assert.deepEqual(result.partialEffects, ['投掷结果无法确认', '已完成动作: wait']);
  assert.equal(result.evidence.filter(item => item.kind === 'action').length, 1);
});

test('runner preserves cancellation output while mapping an elapsed deadline to timeout', async () => {
  const registry = new SkillRegistry().register({
    id: 'late_cancel', description: 'test-only skill', inputSchema: z.object({}), supportedVersions: ['1.21.1'],
    risk: 'low', requiredCapabilities: [], idempotent: false,
    async run() {
      await new Promise(resolve => setTimeout(resolve, 125));
      return {
        status: 'cancelled',
        output: { tossed: 0 },
        partialEffects: ['未开始投掷'],
        error: { code: 'CANCELLED', message: 'late cancellation' },
      };
    },
  });
  const result = await new SkillRunner(registry).run('late_cancel', {}, createSkillContext(new FakeActions(), {
    signal: new AbortController().signal, deadline: Date.now() + 100,
  }));

  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'DEADLINE_EXCEEDED');
  assert.deepEqual(result.output, { tossed: 0 });
  assert.deepEqual(result.partialEffects, ['未开始投掷']);
});

test('runner maps an elapsed deadline to a timeout after a late skill return', async () => {
  const registry = new SkillRegistry().register({
    id: 'misses_deadline', description: 'test-only skill', inputSchema: z.object({}), supportedVersions: ['1.21.1'],
    risk: 'low', requiredCapabilities: [], idempotent: true,
    async run() { await new Promise(resolve => setTimeout(resolve, 5)); return { status: 'succeeded' }; },
  });
  const result = await new SkillRunner(registry).run('misses_deadline', {}, createSkillContext(new FakeActions(), {
    signal: new AbortController().signal, deadline: Date.now() + 1,
  }));
  assert.equal(result.status, 'failed'); assert.equal(result.error?.code, 'DEADLINE_EXCEEDED');
});

test('controller keeps the registered skill identity over output fields', async () => {
  const registry = new SkillRegistry().register({
    id: 'registered_skill', description: 'test-only skill', inputSchema: z.object({}), supportedVersions: ['1.21.1'],
    risk: 'low', requiredCapabilities: [], idempotent: true,
    async run() {
      return {
        status: 'succeeded',
        output: { skillId: 'collect_items', collection: { source: 'collect_items', items: { stone: 99 } } },
      };
    },
  });
  const controller = new ActionController(new FakeActions(), registry);
  const result = await controller.execute({
    taskId: 'task', planRevision: 1,
    step: { id: 'step', actions: [], skill: { id: 'registered_skill', params: {} } },
  });

  assert.equal(result.status, 'ok');
  assert.equal((result.data as { skillId?: string }).skillId, 'registered_skill');
  assert.deepEqual(collectionFromStep(result), {});
});

test('controller executes a registered skill with progress and output', async () => {
  const actions = new FakeActions();
  const calls: string[] = [];
  const controller = new ActionController(actions, sampleRegistry(calls));
  const command: ControllerCommand = {
    taskId: 'task',
    planRevision: 1,
    step: { id: 'step', actions: [], skill: { id: 'sample', params: { count: 2 } } },
  };
  const result = await controller.execute(command);

  assert.equal(result.status, 'ok');
  assert.equal(result.progress?.[0]?.message, 'observing');
  assert.deepEqual(result.data, {
    skillId: 'sample',
    count: 2,
    observed: 42,
    action: 'wait',
    output: { count: 2, observed: 42, action: 'wait' },
    progress: result.progress,
    partialEffects: ['已完成动作: wait'],
  });
  assert.equal(actions.calls.length, 1);
});
