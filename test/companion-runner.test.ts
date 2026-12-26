import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  backoffDelayMs,
  formatConnectionFailure,
  isNonRetryableConnectionError,
  startCompanionSupervisor,
  type ManagedBot,
  type ManagedRuntime,
} from '../src/companion-runner.js';
import { DiagnosticBus } from '../src/diagnostics.js';

class FakeBot extends EventEmitter implements ManagedBot {
  quitCalls: string[] = [];
  quit(reason?: string) { this.quitCalls.push(reason ?? ''); }
}

class FakeRuntime implements ManagedRuntime {
  started = 0;
  stopped = 0;
  waited = 0;
  private releaseStop?: () => void;
  constructor(private readonly asyncStop = false) {}
  start() { this.started++; }
  stop() { this.stopped++; }
  async whenStopped() {
    this.waited++;
    if (!this.asyncStop) return;
    await new Promise<void>(resolve => { this.releaseStop = resolve; });
  }
  finishStop() { this.releaseStop?.(); }
}

test('formatConnectionFailure explains common connection errors in actionable Chinese', () => {
  const target = { host: '127.0.0.1', port: 25565 };
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:25565'), { code: 'ECONNREFUSED' });
  assert.match(formatConnectionFailure(refused, target), /127\.0\.0\.1:25565.*连接被拒绝.*确认 Minecraft 服务器已启动/u);

  const dns = Object.assign(new Error('getaddrinfo ENOTFOUND mc.invalid'), { code: 'ENOTFOUND' });
  assert.match(formatConnectionFailure(dns, { host: 'mc.invalid', port: 25565 }), /无法解析服务器地址 mc\.invalid/u);

  const timeout = Object.assign(new Error('timed out'), { code: 'CONNECT_TIMEOUT' });
  assert.match(formatConnectionFailure(timeout, target), /超时/u);

  const auth = new Error('Authentication failed: invalid credentials');
  assert.equal(isNonRetryableConnectionError(auth), true);
  assert.match(formatConnectionFailure(auth, target), /无法自动重试/u);
});

test('backoffDelayMs scales exponentially and respects maxDelayMs', () => {
  const policy = {
    maxRetries: 5, initialDelayMs: 2000, maxDelayMs: 10_000, backoffFactor: 2,
    connectTimeoutMs: 20_000, stableRunResetMs: 30_000, retryOnKick: false,
  };
  assert.equal(backoffDelayMs(1, policy), 2000);
  assert.equal(backoffDelayMs(2, policy), 4000);
  assert.equal(backoffDelayMs(3, policy), 8000);
  assert.equal(backoffDelayMs(4, policy), 10_000);
  assert.equal(backoffDelayMs(5, policy), 10_000);
});

test('supervisor retries ECONNREFUSED with backoff, creates fresh bot/runtime on spawn and stops cleanly', async () => {
  const bots: FakeBot[] = [];
  const runtimes: FakeRuntime[] = [];
  const delays: number[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  const diagnostics = new DiagnosticBus();

  const supervisor = startCompanionSupervisor({
    target: { host: '127.0.0.1', port: 25565 },
    diagnostics,
    maxRetries: 3,
    initialDelayMs: 1000,
    maxDelayMs: 5000,
    connectTimeoutMs: 0,
    log: message => logs.push(message),
    logError: message => errors.push(message),
    sleep: async ms => { delays.push(ms); },
    createBot: () => {
      const bot = new FakeBot();
      const attempt = bots.push(bot);
      queueMicrotask(() => {
        if (attempt === 1) {
          const err = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
          bot.emit('error', err);
          bot.emit('end', 'socketClosed');
        } else {
          bot.emit('spawn');
        }
      });
      return bot;
    },
    createRuntime: () => {
      const runtime = new FakeRuntime();
      runtimes.push(runtime);
      return runtime;
    },
    onSpawn: () => {
      queueMicrotask(() => supervisor.stop('测试完成'));
    },
  });

  const summary = await supervisor.done;
  assert.equal(summary.reason, 'stopped');
  assert.equal(summary.attempts, 2);
  assert.equal(summary.spawnedSessions, 1);
  assert.equal(bots.length, 2);
  assert.equal(runtimes.length, 1);
  assert.equal(runtimes[0].started, 1);
  assert.equal(runtimes[0].stopped, 1);
  assert.equal(runtimes[0].waited, 1);
  assert.deepEqual(delays, [1000]);
  assert.ok(errors.some(line => line.includes('连接被拒绝')));
  assert.ok(logs.some(line => line.includes('第 1/3 次')));
  assert.ok(diagnostics.snapshot().events.some(e => e.stage === 'runtime' && e.state === 'error'));
});

test('supervisor waits for previous runtime shutdown before reconnecting and resets backoff after stable run', async () => {
  const bots: FakeBot[] = [];
  const runtimes: FakeRuntime[] = [];
  const delays: number[] = [];
  let clock = 10_000;
  let runtime1Released = false;

  const supervisor = startCompanionSupervisor({
    target: { host: '127.0.0.1', port: 25565 },
    maxRetries: 2,
    initialDelayMs: 500,
    maxDelayMs: 4000,
    stableRunResetMs: 30_000,
    connectTimeoutMs: 0,
    now: () => clock,
    log: () => {},
    logError: () => {},
    sleep: async ms => { delays.push(ms); },
    createBot: () => {
      const bot = new FakeBot();
      const attempt = bots.push(bot);
      if (attempt === 2) assert.equal(runtime1Released, true, 'must wait for previous runtime.whenStopped before opening a new session');
      queueMicrotask(() => {
        if (attempt === 1) {
          bot.emit('spawn');
          clock += 40_000; // stayed connected past stableRunResetMs
          bot.emit('end', 'disconnected');
          setTimeout(() => {
            runtime1Released = true;
            runtimes[0].finishStop();
          }, 15);
        } else if (attempt === 2) {
          bot.emit('error', Object.assign(new Error('transient reset'), { code: 'ECONNRESET' }));
        } else if (attempt === 3) {
          bot.emit('spawn');
        }
      });
      return bot;
    },
    createRuntime: () => {
      const runtime = new FakeRuntime(runtimes.length === 0);
      runtimes.push(runtime);
      return runtime;
    },
    onSpawn: ({ attempt }) => {
      if (attempt === 3) queueMicrotask(() => supervisor.stop('done'));
    },
  });

  const summary = await supervisor.done;
  assert.equal(summary.reason, 'stopped');
  assert.equal(summary.attempts, 3);
  assert.equal(summary.spawnedSessions, 2);
  assert.equal(runtimes.length, 2);
  // First disconnect after stable run resets retry counter -> retry 1 (500ms), then attempt 2 error -> retry 2 (1000ms)
  assert.deepEqual(delays, [500, 1000]);
});

test('supervisor exits with retries_exhausted after maxRetries failures', async () => {
  const delays: number[] = [];
  const errors: string[] = [];

  const supervisor = startCompanionSupervisor({
    target: { host: '127.0.0.1', port: 25565 },
    maxRetries: 2,
    initialDelayMs: 1000,
    maxDelayMs: 8000,
    connectTimeoutMs: 0,
    log: () => {},
    logError: msg => errors.push(msg),
    sleep: async ms => { delays.push(ms); },
    createBot: () => {
      const bot = new FakeBot();
      queueMicrotask(() => bot.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })));
      return bot;
    },
    createRuntime: () => { throw new Error('runtime must not be created when never spawned'); },
  });

  const summary = await supervisor.done;
  assert.equal(summary.reason, 'retries_exhausted');
  assert.equal(summary.attempts, 3);
  assert.equal(summary.spawnedSessions, 0);
  assert.deepEqual(delays, [1000, 2000]);
  assert.ok(errors.some(line => line.includes('已重试 2 次')));
});

test('supervisor does not reconnect after kick or non-retryable auth failure by default', async () => {
  const kicked = startCompanionSupervisor({
    target: { host: '127.0.0.1', port: 25565 },
    maxRetries: 3,
    connectTimeoutMs: 0,
    log: () => {},
    logError: () => {},
    createBot: () => {
      const bot = new FakeBot();
      queueMicrotask(() => bot.emit('kicked', '{"text":"duplicate login"}'));
      return bot;
    },
    createRuntime: () => new FakeRuntime(),
  });
  const kickSummary = await kicked.done;
  assert.equal(kickSummary.reason, 'kicked');
  assert.equal(kickSummary.attempts, 1);

  const authFailed = startCompanionSupervisor({
    target: { host: '127.0.0.1', port: 25565 },
    maxRetries: 3,
    connectTimeoutMs: 0,
    log: () => {},
    logError: () => {},
    createBot: () => {
      const bot = new FakeBot();
      queueMicrotask(() => bot.emit('error', new Error('Failed to authenticate Microsoft account')));
      return bot;
    },
    createRuntime: () => new FakeRuntime(),
  });
  const authSummary = await authFailed.done;
  assert.equal(authSummary.reason, 'non_retryable_error');
  assert.equal(authSummary.attempts, 1);
});

test('supervisor handles connect timeout and aborts pending backoff sleep when stopped', async () => {
  let attempts = 0;
  let sleepAborted = false;
  const supervisor = startCompanionSupervisor({
    target: { host: '127.0.0.1', port: 25565 },
    maxRetries: 3,
    initialDelayMs: 60_000,
    connectTimeoutMs: 20,
    log: () => {},
    logError: () => {},
    sleep: (_ms, signal) => new Promise<void>(resolve => {
      signal.addEventListener('abort', () => { sleepAborted = true; resolve(); }, { once: true });
      queueMicrotask(() => supervisor.stop('取消重连等待'));
    }),
    createBot: () => {
      attempts++;
      return new FakeBot(); // never emits spawn/error -> triggers connectTimeoutMs
    },
    createRuntime: () => new FakeRuntime(),
  });

  const summary = await supervisor.done;
  assert.equal(summary.reason, 'stopped');
  assert.equal(attempts, 1);
  assert.equal(sleepAborted, true);
});
