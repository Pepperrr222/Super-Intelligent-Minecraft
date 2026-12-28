import { randomUUID } from 'node:crypto';
import { actionSchema, type Action, type ActionResult } from './schema.js';
import { RecipeKnowledgeError } from './recipes.js';

export class ActionError extends Error {
  constructor(public code: string, message: string, public data?: unknown) { super(message); }
}
/** Preserve program abort reasons; ordinary AbortController.abort() remains user cancellation. */
export function abortReason(signal: AbortSignal, fallback = '调用方取消'): ActionError {
  return signal.reason instanceof ActionError ? signal.reason : new ActionError('CANCELLED', fallback);
}
export interface Context {
  signal: AbortSignal;
  /** Wall-clock deadline (epoch ms) of this action's timeout; lets long-running primitives budget recovery work. */
  deadlineAt?: number;
  check(): void;
  cleanup(fn: () => void): void;
  sleep(ms: number): Promise<void>;
}
export interface ExecuteOptions { signal?: AbortSignal; timeoutMs?: number }
type Lease = { id: string; abort: AbortController; action?: Action; settled?: Promise<void> };

/** One actuator owner. Cancellation returns promptly; the lease remains until native work settles. */
export class ActionExecutor {
  private lease?: Lease;
  constructor(private run: (action: Action, context: Context) => Promise<unknown>, private ready = () => true) {}
  get busy() { return Boolean(this.lease); }
  async whenIdle() { await this.lease?.settled; }
  get waitingForDimension() {
    const action = this.lease?.action;
    const operation = action?.type === 'operate' ? action.operation : action;
    return operation?.type === 'wait_until' && operation.condition.kind === 'dimension_is';
  }
  stop(reason = '用户停止') { this.lease?.abort.abort(new ActionError('CANCELLED', reason)); }

  execute(input: unknown, options: ExecuteOptions = {}): Promise<ActionResult> {
    const id = randomUUID(), startedAt = Date.now();
    let type = 'unknown';
    const result = (status: ActionResult['status'], data?: unknown, error?: ActionResult['error']): ActionResult =>
      ({ id, type, status, startedAt, finishedAt: Date.now(), ...(data === undefined ? {} : { data }), ...(error ? { error } : {}) });
    const parsed = actionSchema.safeParse(input);
    if (!parsed.success) return Promise.resolve(result('invalid', undefined, { code: 'INVALID_ARGUMENT', message: parsed.error.message }));
    const action = parsed.data;
    type = action.type;
    return this.withLease(type, options, ctx => this.run(action, ctx), action, id, startedAt);
  }

  /** Internal session skills use the same lease, stop signal and settlement barrier as native actions. */
  executeBridge(type: string, work: (ctx: Context) => Promise<unknown>, options: ExecuteOptions = {}) {
    return this.withLease(type, options, work);
  }

  private async withLease(type: string, options: ExecuteOptions, execute: (ctx: Context) => Promise<unknown>,
    action?: Action, id = randomUUID(), startedAt = Date.now()): Promise<ActionResult> {
    const result = (status: ActionResult['status'], data?: unknown, error?: ActionResult['error']): ActionResult =>
      ({ id, type, status, startedAt, finishedAt: Date.now(), ...(data === undefined ? {} : { data }), ...(error ? { error } : {}) });
    const timed = action?.type === 'operate' ? action.operation : action;
    const timeout = options.timeoutMs ?? (timed && 'durationMs' in timed ? timed.durationMs + 5000 : 30_000);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300_000)
      return result('invalid', undefined, { code: 'INVALID_TIMEOUT', message: 'timeoutMs 必须在 1–300000 范围内' });
    if (options.signal?.aborted) {
      const reason = abortReason(options.signal, '请求已经取消');
      return result(reason.code === 'TIMEOUT' ? 'timed_out' : 'cancelled', reason.data, { code: reason.code, message: reason.message });
    }
    if (!this.ready()) return result('not_ready', undefined, { code: 'NOT_READY', message: '机器人未出生、已死亡或已断开连接' });
    if (this.lease) return result('busy', undefined, { code: 'BUSY', message: '前一个动作仍占用控制权；请等待其底层操作结束' });
    const lease: Lease = { id, abort: new AbortController(), action };
    this.lease = lease;
    const signal = lease.abort.signal;
    const cleanups: Array<() => void> = [];
    const clean = () => { while (cleanups.length) { try { cleanups.pop()!(); } catch { /* continue releasing other controls */ } } };
    const check = () => { if (signal.aborted) throw signal.reason; };
    const context: Context = {
      signal, check, deadlineAt: startedAt + timeout,
      cleanup(fn) { if (signal.aborted) fn(); else cleanups.push(fn); },
      sleep(ms) {
        check();
        return new Promise((resolve, reject) => {
          const finish = () => { signal.removeEventListener('abort', cancel); resolve(); };
          const timer = setTimeout(finish, ms);
          const cancel = () => { clearTimeout(timer); signal.removeEventListener('abort', cancel); reject(signal.reason); };
          signal.addEventListener('abort', cancel, { once: true });
        });
      }
    };
    const externalCancel = () => lease.abort.abort(abortReason(options.signal!));
    options.signal?.addEventListener('abort', externalCancel, { once: true });
    const timer = setTimeout(() => lease.abort.abort(new ActionError('TIMEOUT', '动作执行超时')), timeout);
    let onAbort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => { clean(); reject(signal.reason); };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const work = Promise.resolve().then(async () => { check(); const data = await execute(context); check(); return data; });
    // Do not release early: equip/craft/container requests may still be in flight after cancellation.
    const release = () => { clean(); if (this.lease === lease) this.lease = undefined; };
    lease.settled = work.then(release, release);
    try {
      const data = await Promise.race([work, cancelled]);
      check();
      return result('succeeded', data);
    } catch (error) {
      const cause = signal.aborted ? signal.reason : error;
      const code = cause instanceof ActionError || cause instanceof RecipeKnowledgeError ? cause.code : 'EXECUTION_FAILED';
      const message = cause instanceof Error ? cause.message : String(cause);
      return result(signal.aborted ? (code === 'TIMEOUT' ? 'timed_out' : 'cancelled') : 'failed',
        cause instanceof ActionError ? cause.data : undefined, { code, message });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      options.signal?.removeEventListener('abort', externalCancel);
    }
  }
}
