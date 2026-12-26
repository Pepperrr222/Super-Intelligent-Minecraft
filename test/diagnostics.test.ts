import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vec3 } from 'vec3';
import { DiagnosticBus, diagnosticData } from '../src/diagnostics.js';
import { startDiagnosticServer } from '../src/diagnostic-server.js';
import { CompanionRuntime } from '../src/runtime.js';
import { brainPromptManifest } from '../src/agent-brain.js';
import { fixture, tick } from './fixtures.js';

test('diagnostic records redact credentials before memory and disk and survive viewer reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-diagnostics-'));
  try {
    const file = join(dir, 'events.jsonl'), bus = new DiagnosticBus({ file });
    bus.message('alice', '捡木头', () => bus.emit('model', 'ok', 'response', { apiKey: 'private-key', raw: '{"apiKey":"another-secret"}', text: 'sk-verysecret123456789', nbt: { hidden: true } }));
    for (const content of [JSON.stringify(bus.snapshot()), readFileSync(file, 'utf8')]) {
      assert.ok(!content.includes('private-key')); assert.ok(!content.includes('another-secret')); assert.ok(!content.includes('sk-verysecret'));
    }
    const viewer = new DiagnosticBus({ file, readOnly: true });
    assert.equal(viewer.snapshot().events.length, 2);
    bus.emit('runtime', 'info', 'appended');
    assert.equal(viewer.snapshot().events.length, 3);
    assert.ok(JSON.stringify(diagnosticData({ authorization: 'value' })).includes('已脱敏'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('async input and queued task contexts stay correlated without mixing concurrent players', async () => {
  const bus = new DiagnosticBus({ maxEvents: 20 });
  await Promise.all(['alice', 'bob'].map(player => bus.message(player, player, async () => {
    bus.bindTask(player); await tick(); bus.task(player, () => bus.emit('action', 'ok', player));
  })));
  const events = bus.snapshot().events;
  for (const player of ['alice', 'bob']) {
    const input = events.find(e => (e.data as any)?.player === player)!;
    assert.equal(events.find(e => e.label === player)?.traceId, input.traceId);
  }
  assert.notEqual(events.find(e => e.label === 'alice')?.traceId, events.find(e => e.label === 'bob')?.traceId);
});

test('span reports errors and cancellation without changing operation results; memory is bounded', async () => {
  const bus = new DiagnosticBus({ maxEvents: 3 });
  const result = { status: 'cancelled', error: { code: 'CANCELLED' } };
  assert.equal(await bus.span('action', 'operation', {}, async () => result), result);
  assert.equal(bus.snapshot().events.at(-1)?.state, 'cancelled');
  await assert.rejects(bus.span('model', 'call', {}, async () => { throw new Error('LLM_TIMEOUT'); }));
  assert.equal(bus.snapshot().events.length, 3);
  assert.equal(bus.snapshot().events.at(-1)?.state, 'error');
});

test('read-only HTTP viewer serves actual events, rejects mutation and cross-origin access', async () => {
  const bus = new DiagnosticBus(); bus.emit('runtime', 'ok', 'test');
  const server = await startDiagnosticServer(bus, { port: 0 });
  try {
    const html = await (await fetch(server.url)).text(); assert.ok(html.includes('运行诊断台')); assert.ok(html.includes('演示数据'));
    const data = await (await fetch(server.url + '/api/events')).json() as any;
    assert.equal(data.events[0].label, 'test');
    assert.equal((await fetch(server.url + '/api/events', { method: 'POST' })).status, 405);
    assert.equal((await fetch(server.url + '/api/events', { headers: { origin: 'https://example.invalid' } })).status, 403);
    assert.equal((await fetch(server.url + '/api/events?after=bad')).status, 400);
  } finally { await server.close(); }
});

test('V2 runtime trace records input, model, observation, skill scheduling, action, feedback and reply stages', async () => {
  const { bot, actions } = fixture('1.21.1'); actions.dispose();
  bot.chat = () => {}; bot.whisper = () => {};
  bot.entities[7] = { id: 7, username: 'alice', position: new Vec3(4, 0, 0) };
  bot.pathfinder.goto = async () => { bot.entity.position = new Vec3(3.5, 0, 0); };
  const bus = new DiagnosticBus();
  let step = 0;
  const runtime = new CompanionRuntime(bot, {
    owners: ['alice'],
    diagnostics: bus,
    agent: {
      approvedPromptHash: brainPromptManifest().hash,
      subscribeWorld: () => () => {},
      survival: false,
    },
    llm: {
      complete: async request => {
        const payload = JSON.parse(request.user);
        step++;
        if (payload.trigger === 'player_message') {
          return JSON.stringify({
            kind: 'goal', mode: 'new', objective: '走到 alice 身边',
            criteria: [{ id: 'near', text: '靠近 alice', checks: [{ kind: 'player_near', player: 'alice', distance: 2 }] }],
            assumptions: [],
          });
        }
        if (step === 2) {
          return JSON.stringify({ kind: 'skill', purpose: '靠近玩家', invocation: { id: 'approach_player', params: { player: 'alice', distance: 2 } } });
        }
        return JSON.stringify({
          kind: 'finish',
          assessment: {
            verdicts: [{ criterionId: 'near', verdict: 'met', evidenceIds: [payload.freshEvidenceId], explanation: '已靠近 alice' }],
            omittedRequirements: [],
            summary: '我过来了。',
          },
        });
      },
    },
  });
  try {
    await runtime.interaction.handle({ id: 'test', player: 'alice', text: '过来一下', receivedAt: Date.now() });
    await runtime.interaction.whenIdle();
    const events = bus.snapshot().events;
    for (const stage of ['input', 'model', 'observation', 'scheduler', 'controller', 'action', 'feedback', 'reply', 'dispatch']) {
      assert.ok(events.some(e => e.stage === stage), `missing diagnostic stage: ${stage}`);
    }
    assert.equal(runtime.interaction.snapshot.goal?.status, 'completed');
  } finally { runtime.stop(); }
});

test('DiagnosticBus rotates log files when exceeding maxFileBytes and keeps readOnly viewer working', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-diag-rotate-'));
  try {
    const file = join(dir, 'events.jsonl');
    const bus = new DiagnosticBus({ file, maxFileBytes: 1200, maxRotatedFiles: 2 });
    const viewer = new DiagnosticBus({ file, readOnly: true });
    for (let i = 0; i < 40; i++) {
      bus.emit('runtime', 'info', `entry-${i}`, { seq: i, padding: 'x'.repeat(120) });
    }
    assert.ok(existsSync(file));
    assert.ok(existsSync(`${file}.1`), 'expected rotated .1 file');
    assert.ok(existsSync(`${file}.2`), 'expected rotated .2 file');
    assert.ok(statSync(file).size <= 1200 + 300);
    assert.equal(bus.storageNote, null);
    const seen = viewer.snapshot().events.map(e => e.label);
    assert.ok(seen.includes('entry-39'), 'viewer should still read latest event after rotation');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DiagnosticBus silentObservation drops noisy ok observations while keeping errors and actions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-diag-silent-'));
  try {
    const file = join(dir, 'events.jsonl');
    const bus = new DiagnosticBus({ file });
    bus.run({ traceId: 'survival', silentObservation: true }, () => {
      bus.emit('observation', 'ok', 'heartbeat', { health: 20 });
      bus.emit('observation', 'error', 'heartbeat-error', { code: 'FAIL' });
      bus.emit('action', 'ok', 'reflex', { op: 'eat' });
    });
    const labels = bus.snapshot().events.map(e => `${e.stage}:${e.state}:${e.label}`);
    assert.ok(!labels.includes('observation:ok:heartbeat'));
    assert.ok(labels.includes('observation:error:heartbeat-error'));
    assert.ok(labels.includes('action:ok:reflex'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
