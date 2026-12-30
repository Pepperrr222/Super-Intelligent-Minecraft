import type { DiagnosticBus } from './diagnostics.js';
import { ModBridgeClient } from './modding/bridge-protocol.js';
import { WebSocketModBridgeTransport } from './modding/ws-bridge-transport.js';
import type { NeoForgeNetworkChannels } from './modding/neoforge-handshake.js';

export interface ManagedBot {
  on(event: 'spawn', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'kicked', listener: (reason: unknown, loggedIn?: boolean) => void): unknown;
  on(event: 'end', listener: (reason?: string) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  quit?(reason?: string): void;
  end?(reason?: string): void;
}

export interface ManagedRuntime {
  readonly ready?: Promise<void>;
  start(): (() => void) | void;
  stop(): void;
  whenStopped?(): Promise<void>;
}

export type ReconnectPolicy = {
  /** Maximum reconnect retries after an initial failed or dropped connection (0 disables retries). */
  maxRetries?: number;
  /** Initial backoff delay in milliseconds. */
  initialDelayMs?: number;
  /** Upper bound for exponential backoff delay in milliseconds. */
  maxDelayMs?: number;
  /** Backoff multiplier applied after each consecutive failure. */
  backoffFactor?: number;
  /** Connection/spawn timeout in milliseconds per attempt; 0 disables the timeout. */
  connectTimeoutMs?: number;
  /** After staying spawned at least this long, consecutive retry count resets to 0. */
  stableRunResetMs?: number;
  /** Whether a server kick should trigger automatic reconnect. Default false to avoid kick loops. */
  retryOnKick?: boolean;
};

export type CompanionTarget = { host: string; port: number };

export type CompanionExitReason = 'stopped' | 'kicked' | 'non_retryable_error' | 'retries_exhausted';

export type CompanionExitSummary = {
  reason: CompanionExitReason;
  attempts: number;
  spawnedSessions: number;
  lastError?: string;
  kickedReason?: unknown;
};

export type CompanionSupervisor = {
  readonly done: Promise<CompanionExitSummary>;
  stop(reason?: string): void;
};

export type CompanionRunnerOptions<TBot extends ManagedBot, TRuntime extends ManagedRuntime> = ReconnectPolicy & {
  target: CompanionTarget;
  createBot: () => TBot | Promise<TBot>;
  createRuntime: (bot: TBot) => TRuntime;
  diagnostics?: DiagnosticBus;
  onSpawn?: (context: { bot: TBot; runtime: TRuntime; attempt: number }) => void;
  log?: (message: string) => void;
  logError?: (message: string) => void;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
};

const DEFAULT_POLICY: Required<ReconnectPolicy> = {
  maxRetries: 5,
  initialDelayMs: 2_000,
  maxDelayMs: 30_000,
  backoffFactor: 2,
  connectTimeoutMs: 20_000,
  stableRunResetMs: 30_000,
  retryOnKick: false,
};

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : String(error ?? '');
}

/** Classify whether a connection/login error should stop retrying immediately. */
export function isNonRetryableConnectionError(error: unknown): boolean {
  const code = errorCode(error);
  if (code && ['AUTH_FAILED', 'UNSUPPORTED_VERSION', 'INVALID_CONFIG'].includes(code)) return true;
  const message = errorMessage(error);
  return /(?:invalid credentials|authentication failed|failed to authenticate|microsoft.*auth|unsupported version|not supported|invalid session|banned|whitelist)/iu.test(message);
}

/** Produce an actionable Chinese diagnostic message for common Minecraft connection failures. */
export function formatConnectionFailure(error: unknown, target: CompanionTarget): string {
  const code = errorCode(error);
  const message = errorMessage(error);
  const endpoint = `${target.host}:${target.port}`;
  if (code === 'ECONNREFUSED') {
    return `无法连接到 ${endpoint}（连接被拒绝）。请先确认 Minecraft 服务器已启动且地址端口正确。`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `无法解析服务器地址 ${target.host}（${code}）。请检查 MC_HOST 配置。`;
  }
  if (code === 'ETIMEDOUT' || code === 'CONNECT_TIMEOUT') {
    return `连接 ${endpoint} 超时（${code}）。请检查服务器状态、防火墙或网络。`;
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return `与 ${endpoint} 的网络连接异常（${code}）：${message || '连接中断'}`;
  }
  if (isNonRetryableConnectionError(error)) {
    return `连接 ${endpoint} 失败且无法自动重试：${message || code || '认证或版本不匹配'}`;
  }
  return `连接 ${endpoint} 异常${code ? `（${code}）` : ''}：${message || '未知错误'}`;
}

export function backoffDelayMs(retryIndex: number, policy: Required<ReconnectPolicy>): number {
  const exponent = Math.max(0, retryIndex - 1);
  return Math.min(policy.maxDelayMs, Math.round(policy.initialDelayMs * Math.pow(policy.backoffFactor, exponent)));
}

/** Lightweight pre-connect handshake for NeoForge modded channel lists. Never throws. */
export async function fetchModBridgeNetworkChannels(
  url: string,
  timeoutMs = 3000,
): Promise<NeoForgeNetworkChannels | undefined> {
  let client: ModBridgeClient | undefined;
  try {
    client = new ModBridgeClient(new WebSocketModBridgeTransport(url), timeoutMs);
    const handshake = await client.handshake(AbortSignal.timeout(timeoutMs));
    return handshake.networkChannels;
  } catch {
    return undefined;
  } finally {
    try { client?.close(); } catch { /* best-effort close */ }
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

type AttemptOutcome = {
  kind: 'stopped' | 'kicked' | 'error' | 'ended';
  spawned: boolean;
  spawnedDurationMs: number;
  error?: unknown;
  kickedReason?: unknown;
};

/**
 * Supervise a Minecraft companion connection with bounded exponential backoff.
 * Every reconnect creates a brand-new Bot and brand-new runtime/controller so
 * no stale actuator lease or durable store lock is ever reused across sessions.
 */
export function startCompanionSupervisor<TBot extends ManagedBot, TRuntime extends ManagedRuntime>(
  options: CompanionRunnerOptions<TBot, TRuntime>,
): CompanionSupervisor {
  const policy: Required<ReconnectPolicy> = {
    maxRetries: Math.max(0, options.maxRetries ?? DEFAULT_POLICY.maxRetries),
    initialDelayMs: Math.max(0, options.initialDelayMs ?? DEFAULT_POLICY.initialDelayMs),
    maxDelayMs: Math.max(0, options.maxDelayMs ?? DEFAULT_POLICY.maxDelayMs),
    backoffFactor: Math.max(1, options.backoffFactor ?? DEFAULT_POLICY.backoffFactor),
    connectTimeoutMs: Math.max(0, options.connectTimeoutMs ?? DEFAULT_POLICY.connectTimeoutMs),
    stableRunResetMs: Math.max(0, options.stableRunResetMs ?? DEFAULT_POLICY.stableRunResetMs),
    retryOnKick: options.retryOnKick ?? DEFAULT_POLICY.retryOnKick,
  };
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? abortableSleep;
  const log = options.log ?? (message => console.log(message));
  const logError = options.logError ?? (message => console.error(message));

  const abortController = new AbortController();
  let stopped = false;
  let stopAttempt: ((reason?: string) => void) | undefined;

  const stop = (reason = '进程停止') => {
    if (stopped) return;
    stopped = true;
    abortController.abort();
    stopAttempt?.(reason);
  };

  const runAttempt = async (attempt: number): Promise<AttemptOutcome> => {
    if (stopped) return { kind: 'stopped', spawned: false, spawnedDurationMs: 0 };

    let bot: TBot;
    try {
      const created = options.createBot();
      bot = created && typeof (created as Promise<TBot>).then === 'function' ? await created : created as TBot;
    } catch (error) {
      return { kind: 'error', spawned: false, spawnedDurationMs: 0, error };
    }
    if (stopped) {
      try { bot.quit?.('stopped'); } catch { /* already closed */ }
      return { kind: 'stopped', spawned: false, spawnedDurationMs: 0 };
    }

    let runtime: TRuntime | undefined;
    let spawned = false;
    let spawnedAt: number | undefined;
    let settled = false;
    let cleaned = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanupPromise: Promise<void> | undefined;

    const cleanup = (quitReason?: string): Promise<void> => {
      if (cleanupPromise) return cleanupPromise;
      cleaned = true;
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = undefined; }
      bot.removeListener?.('spawn', onSpawn);
      bot.removeListener?.('error', onError);
      bot.removeListener?.('kicked', onKicked);
      bot.removeListener?.('end', onEnd);
      const activeRuntime = runtime;
      runtime = undefined;
      cleanupPromise = (async () => {
        if (activeRuntime) {
          try { activeRuntime.stop(); } catch { /* best-effort stop */ }
          try { await activeRuntime.whenStopped?.(); } catch { /* best-effort drain */ }
        }
        if (quitReason) {
          try { bot.quit?.(quitReason); } catch {
            try { bot.end?.(quitReason); } catch { /* already closed */ }
          }
        }
      })();
      return cleanupPromise;
    };

    let finish!: (outcome: AttemptOutcome) => void;
    const settledPromise = new Promise<AttemptOutcome>(resolve => { finish = resolve; });

    const settle = (kind: AttemptOutcome['kind'], detail: { error?: unknown; kickedReason?: unknown; quitReason?: string } = {}) => {
      if (settled) return;
      settled = true;
      stopAttempt = undefined;
      const spawnedDurationMs = spawnedAt !== undefined ? Math.max(0, now() - spawnedAt) : 0;
      void cleanup(detail.quitReason).finally(() => {
        finish({ kind, spawned, spawnedDurationMs, error: detail.error, kickedReason: detail.kickedReason });
      });
    };

    const onSpawn = async () => {
      if (settled || stopped || spawned) return;
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = undefined; }
      spawned = true;
      spawnedAt = now();
      try {
        runtime = options.createRuntime(bot);
        if (runtime.ready) await runtime.ready;
        if (settled || stopped) return;
        runtime.start();
        options.onSpawn?.({ bot, runtime, attempt });
      } catch (error) {
        const message = `运行时初始化失败：${errorMessage(error)}`;
        options.diagnostics?.emit('runtime', 'error', message, error);
        logError(message);
        settle('error', { error: Object.assign(new Error(message), { code: 'INVALID_CONFIG', cause: error }), quitReason: 'runtime init failed' });
      }
    };

    const onError = (error: Error) => {
      const formatted = formatConnectionFailure(error, options.target);
      options.diagnostics?.emit('runtime', 'error', formatted, { code: errorCode(error), message: error.message });
      logError(formatted);
      if (!settled) settle('error', { error, quitReason: 'connection error' });
    };

    const onKicked = (reason: unknown) => {
      options.diagnostics?.emit('runtime', 'error', '服务器断开连接（kicked）', reason);
      logError(`被服务器断开：${typeof reason === 'string' ? reason : JSON.stringify(reason)}`);
      if (!settled) settle('kicked', { kickedReason: reason });
    };

    const onEnd = (reason?: string) => {
      if (!cleaned) {
        options.diagnostics?.emit('runtime', 'info', '游戏连接已关闭', { reason: reason ?? null });
      }
      if (!settled) settle(stopped ? 'stopped' : 'ended');
    };

    stopAttempt = (reason?: string) => {
      settle('stopped', { quitReason: reason ?? 'stopped' });
    };

    bot.on('spawn', onSpawn);
    bot.on('error', onError);
    bot.on('kicked', onKicked);
    bot.on('end', onEnd);

    if (policy.connectTimeoutMs > 0) {
      connectTimer = setTimeout(() => {
        if (settled || spawned) return;
        const timeoutError = Object.assign(
          new Error(`连接或出生超时（${policy.connectTimeoutMs}ms）`),
          { code: 'CONNECT_TIMEOUT' },
        );
        const formatted = formatConnectionFailure(timeoutError, options.target);
        options.diagnostics?.emit('runtime', 'error', formatted, { timeoutMs: policy.connectTimeoutMs });
        logError(formatted);
        settle('error', { error: timeoutError, quitReason: 'connect timeout' });
      }, policy.connectTimeoutMs);
    }

    return settledPromise;
  };

  const done = (async (): Promise<CompanionExitSummary> => {
    let attempts = 0;
    let spawnedSessions = 0;
    let consecutiveRetries = 0;
    let lastError: string | undefined;
    let kickedReason: unknown;

    while (!stopped) {
      attempts++;
      const outcome = await runAttempt(attempts);
      if (outcome.spawned) spawnedSessions++;
      if (outcome.error !== undefined) lastError = formatConnectionFailure(outcome.error, options.target);
      if (outcome.kickedReason !== undefined) kickedReason = outcome.kickedReason;

      if (stopped || outcome.kind === 'stopped') {
        return { reason: 'stopped', attempts, spawnedSessions, lastError, kickedReason };
      }
      if (outcome.kind === 'kicked' && !policy.retryOnKick) {
        return { reason: 'kicked', attempts, spawnedSessions, lastError, kickedReason };
      }
      if (outcome.kind === 'error' && isNonRetryableConnectionError(outcome.error)) {
        return { reason: 'non_retryable_error', attempts, spawnedSessions, lastError, kickedReason };
      }

      if (outcome.spawned && outcome.spawnedDurationMs >= policy.stableRunResetMs) {
        consecutiveRetries = 0;
      }

      if (consecutiveRetries >= policy.maxRetries) {
        const exhaustedMessage = policy.maxRetries === 0
          ? '连接已结束且已禁用自动重连，伙伴退出。'
          : `已重试 ${policy.maxRetries} 次仍无法保持连接，伙伴退出。请确认服务器状态后重新启动。`;
        options.diagnostics?.emit('runtime', 'error', exhaustedMessage, { attempts, maxRetries: policy.maxRetries });
        logError(exhaustedMessage);
        return { reason: 'retries_exhausted', attempts, spawnedSessions, lastError, kickedReason };
      }

      consecutiveRetries++;
      const delayMs = backoffDelayMs(consecutiveRetries, policy);
      const retryMessage = `连接中断，将在 ${(delayMs / 1000).toFixed(delayMs % 1000 === 0 ? 0 : 1)} 秒后重建连接重试（第 ${consecutiveRetries}/${policy.maxRetries} 次）...`;
      options.diagnostics?.emit('runtime', 'info', retryMessage, { retry: consecutiveRetries, maxRetries: policy.maxRetries, delayMs });
      log(retryMessage);
      await sleep(delayMs, abortController.signal);
    }

    return { reason: 'stopped', attempts, spawnedSessions, lastError, kickedReason };
  })();

  return { done, stop };
}
