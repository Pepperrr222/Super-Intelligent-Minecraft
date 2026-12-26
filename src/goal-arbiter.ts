import { isOpenGoal, type AgentGoal, type AgentState } from './agent-contract.js';

export const MAX_PREEMPT_STACK = 4;
export const MAX_GOAL_QUEUE = 8;

export type ArbiterResult<T = void> =
  | ({ ok: true } & (T extends void ? Record<string, never> : T))
  | { ok: false; code: 'GOAL_STACK_FULL' | 'GOAL_QUEUE_FULL'; reason: string };

/**
 * True when a goal has already finished execution and reported its assessment
 * summary to the player, and is only sitting in `waiting_player` for optional
 * human verification (no pending batch, no omitted requirements, no failed check).
 * When the player moves on to a new task instead of objecting, this goal should
 * close cleanly rather than being pushed onto the preempt stack or resumed later.
 */
export function isAwaitingPlayerVerification(goal: AgentGoal | null | undefined): boolean {
  if (!goal || goal.status !== 'waiting_player' || goal.pendingBatch || !goal.assessment) return false;
  if (goal.assessment.omittedRequirements.length > 0) return false;
  return !goal.assessment.verdicts.some(v => v.verdict === 'not_met');
}

function isAlreadyVerifiedZombie(goal: AgentGoal | null | undefined): boolean {
  if (!goal || goal.pendingBatch || !goal.assessment) return false;
  if (goal.assessment.omittedRequirements.length > 0) return false;
  return !goal.assessment.verdicts.some(v => v.verdict === 'not_met');
}

/**
 * Suspend the active goal onto the preempted stack (preserving its progress,
 * collection ledger, and any pendingBatch for later reconciliation) and switch
 * immediately to the interrupting goal.
 */
export function preemptCurrentGoal(
  state: AgentState,
  nextGoal: AgentGoal,
  maxStack = MAX_PREEMPT_STACK,
): ArbiterResult<{ suspended?: AgentGoal; finalized?: AgentGoal }> {
  const current = state.goal;
  if (!isOpenGoal(current)) {
    state.goal = nextGoal;
    return { ok: true };
  }
  if (isAwaitingPlayerVerification(current)) {
    current.status = 'completed';
    current.revision++;
    state.goal = nextGoal;
    return { ok: true, finalized: current };
  }
  const stack = state.goalStack ??= [];
  if (stack.length >= maxStack) {
    return {
      ok: false,
      code: 'GOAL_STACK_FULL',
      reason: `已有 ${stack.length} 个挂起中的插队任务，请先完成或取消部分任务再插队。`,
    };
  }
  current.status = 'preempted';
  current.revision++;
  if (current.stage?.status === 'running') {
    current.stage.status = 'interrupted';
    current.stage.reason = '被玩家新指令临时插队暂停；恢复后需重新观察再继续，不能重放未确认节点';
  }
  stack.push(current);
  state.goal = nextGoal;
  return { ok: true, suspended: current };
}

/**
 * Append a new goal to the FIFO waiting queue without interrupting the active goal.
 * If no open goal is currently running, starts the goal immediately.
 */
export function enqueueNextGoal(
  state: AgentState,
  nextGoal: AgentGoal,
  maxQueue = MAX_GOAL_QUEUE,
): ArbiterResult<{ queued: boolean; position?: number; finalized?: AgentGoal }> {
  if (!isOpenGoal(state.goal)) {
    nextGoal.status = 'active';
    state.goal = nextGoal;
    return { ok: true, queued: false };
  }
  if (isAwaitingPlayerVerification(state.goal)) {
    const finalized = state.goal;
    finalized.status = 'completed';
    finalized.revision++;
    nextGoal.status = 'active';
    state.goal = nextGoal;
    return { ok: true, queued: false, finalized };
  }
  const queue = state.goalQueue ??= [];
  if (queue.length >= maxQueue) {
    return {
      ok: false,
      code: 'GOAL_QUEUE_FULL',
      reason: `待办队列已满（最多 ${maxQueue} 个），请先完成或清理现有任务。`,
    };
  }
  nextGoal.status = 'queued';
  queue.push(nextGoal);
  return { ok: true, queued: true, position: queue.length };
}

/**
 * After the current goal cleanly completes, resume the most recently preempted
 * goal (LIFO stack) first, or start the next queued goal (FIFO queue).
 * Suspended goals with a pendingBatch enter `reconciling` so uncertain writes
 * are never replayed blindly.
 */
export function promoteNextGoal(
  state: AgentState,
): { goal: AgentGoal; source: 'stack' | 'queue' } | undefined {
  const stack = state.goalStack;
  let next: AgentGoal | undefined;
  let source: 'stack' | 'queue' | undefined;
  while (stack && stack.length > 0) {
    const candidate = stack.pop();
    if (candidate && isAlreadyVerifiedZombie(candidate)) {
      candidate.status = 'completed';
      continue;
    }
    if (candidate) {
      next = candidate;
      source = 'stack';
      break;
    }
  }
  if (!next && state.goalQueue && state.goalQueue.length > 0) {
    next = state.goalQueue.shift();
    source = 'queue';
  }
  if (!next || !source) return undefined;

  next.revision++;
  next.status = next.pendingBatch ? 'reconciling' : 'active';
  next.wakeAt = undefined;
  next.noProgress = 0;
  next.readOnlySteps = 0;
  next.reconciliationFailures = 0;
  next.positionProgress = {};
  state.goal = next;
  return { goal: next, source };
}

/** Hard player stop/cancel clears all suspended and queued goals so nothing resumes unexpectedly. */
export function clearGoalBacklog(state: AgentState): { clearedPreempted: number; clearedQueued: number } {
  const clearedPreempted = state.goalStack?.length ?? 0;
  const clearedQueued = state.goalQueue?.length ?? 0;
  if (state.goalStack) state.goalStack = [];
  if (state.goalQueue) state.goalQueue = [];
  return { clearedPreempted, clearedQueued };
}

/** Return all goal IDs whose durable event evidence must be protected from pruning. */
export function activeAndRetainedGoalIds(state: AgentState): Set<string> {
  const ids = new Set<string>();
  if (state.goal?.id) ids.add(state.goal.id);
  for (const g of state.goalStack ?? []) ids.add(g.id);
  for (const g of state.goalQueue ?? []) ids.add(g.id);
  return ids;
}

/** Compact summary exposed to the decision model so it can answer backlog queries and plan transitions. */
export function summarizeGoalBacklog(state: AgentState): {
  preempted: Array<{ id: string; objective: string; remaining: string[]; hasPendingBatch: boolean }>;
  queued: Array<{ id: string; objective: string; remaining: string[] }>;
} | undefined {
  const preempted = (state.goalStack ?? []).map(g => ({
    id: g.id,
    objective: g.objective,
    remaining: g.remaining,
    hasPendingBatch: Boolean(g.pendingBatch),
  }));
  const queued = (state.goalQueue ?? []).map(g => ({
    id: g.id,
    objective: g.objective,
    remaining: g.remaining,
  }));
  if (!preempted.length && !queued.length) return undefined;
  return { preempted, queued };
}
