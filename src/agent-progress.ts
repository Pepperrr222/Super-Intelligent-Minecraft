import { createHash } from 'node:crypto';
import type { BasicOperation } from './schema.js';
import type { AgentDecision, AgentGoal } from './agent-contract.js';
import { sameDimension } from './goal-verification.js';

export const stateSignature = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const isLocomotionOperation = (operation: BasicOperation) =>
  ['move', 'move_ticks', 'navigate'].includes(operation.type);

const OBSERVATIONAL_OPERATIONS = new Set([
  'look', 'look_at', 'look_at_entity', 'wait', 'wait_ticks', 'say', 'select_slot', 'close_window',
]);

const xyz = (value: any): value is { x: number; y: number; z: number } =>
  value && ['x', 'y', 'z'].every(key => typeof value[key] === 'number' && Number.isFinite(value[key]));

const distance = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

export function observationStateHash(data: any): string {
  return stateSignature({
    position: data?.position,
    inventory: data?.inventory,
    equipment: data?.equipment,
    heldItem: data?.heldItem,
    dimension: data?.dimension,
  });
}

/**
 * Track only unmet coordinate criteria. Ordinary world changes can reset the
 * general no-progress guard, but walking away from a destination cannot.
 */
export function updatePositionProgress(goal: AgentGoal, data: any): void {
  if (!xyz(data?.position)) return;
  const dimension = typeof data?.dimension === 'string' ? data.dimension : '';
  const progress = goal.positionProgress ??= {};
  for (const criterion of goal.criteria) {
    (criterion.checks ?? []).forEach((check, index) => {
      if (check.kind !== 'position_near') return;
      const key = `${criterion.id}:${index}`;
      const observed = distance(data.position, check.position);
      if (dimension && sameDimension(dimension, check.dimension) && observed <= check.distance) {
        delete progress[key];
        return;
      }
      const previous = progress[key];
      if (!previous || !sameDimension(previous.dimension, dimension)) {
        progress[key] = { dimension, bestDistance: observed, stalls: 0 };
        return;
      }
      // Ignore small pathfinding jitter; a meaningful approach resets the
      // stall count. The best distance never moves backwards.
      if (observed + 0.25 < previous.bestDistance) {
        previous.bestDistance = observed;
        previous.stalls = 0;
      } else if (observed > previous.bestDistance + 1) {
        previous.stalls++;
      }
    });
  }
}

export function positionMovementStalled(goal: AgentGoal, maxStalls = 6): boolean {
  return Object.values(goal.positionProgress ?? {}).some(entry => entry.stalls >= maxStalls);
}

/**
 * Update read-only / non-advancing loop counter for a goal-step decision.
 * Looking, waiting and client-only housekeeping cannot reset the query-loop guard.
 */
export function advanceReadOnlyStepGuard(
  goal: AgentGoal,
  decision: AgentDecision,
  maxReadOnlySteps = 8,
): { exceeded: boolean; reason?: string } {
  const pauseMessage = '连续观察或等待仍未推进执行，已暂停；请补充目标、位置或可用材料等关键信息。';
  if (decision.kind === 'query' || decision.kind === 'read_evidence' || decision.kind === 'wait' || decision.kind === 'remember' || decision.kind === 'plan_progress' || decision.kind === 'search_memory') {
    goal.readOnlySteps = (goal.readOnlySteps ?? 0) + 1;
    return goal.readOnlySteps > maxReadOnlySteps ? { exceeded: true, reason: pauseMessage } : { exceeded: false };
  }
  if (decision.kind === 'propose') {
    const hasAdvancingAction = decision.operations.some(operation => !OBSERVATIONAL_OPERATIONS.has(operation.type));
    goal.readOnlySteps = hasAdvancingAction ? 0 : (goal.readOnlySteps ?? 0) + 1;
    return goal.readOnlySteps > maxReadOnlySteps ? { exceeded: true, reason: pauseMessage } : { exceeded: false };
  }
  if (decision.kind === 'plan' || decision.kind === 'skill' || decision.kind === 'reconcile') {
    goal.readOnlySteps = 0;
  }
  return { exceeded: false };
}

const IMMEDIATE_ACTION_PROMISE_RE = /(?:(?:我)?(?:这就|现在就|立刻)(?:出来|出去|进来|进去|上来|上去|下来|下去|过来|过去|去|换个|继续|开始|开干|开种|干|种|帮你|把|动身|出发|找|挖|砍|捡|做|合成|烧|放|存|送|走|回|来|带|领|取消|停掉|挪|退|搭|建|盖|垫|铺|离开|动手|往|出|进|上|下|过)|(?:我)?马上(?:出来|出去|进来|进去|上来|上去|下来|下去|过来|过去|去|开始|开干|开种|种|干|继续|换个|带|取消|搭|建|放|铺|把|离开|动手)(?:捡|挖|砍|找|做|合成|烧|放|存|送|走|回|你|它|平台|木板|东西|地)?|(?:我)?继续(?:在|去|找|挖|砍|打|做|搭|铺|往|跟|种)|(?:搭|铺|做|砍|挖|存|取|放|种)完(?:喊|叫|告诉|回)你|(?:好(?:的|啦|吧|嘞)?[，,\s]*)?我(?:这就|先|来|会|给你|把|去|替你|帮你|为你)(?:出来|出去|进来|进去|上来|上去|下来|下去|过来|过去|去|把|将|拿|拿来|丢|扔|送|递|给|附魔|合|合成|取|放|存|挖|砍|找|修|做|打|带|领|取消|停掉|搭|建|盖|垫|铺|捡|离开|开干|开种|种)|好(?:的|啦|嘞)?[，,\s]*(?:我)?(?:现在|这就)?(?:出来|出去|进来|进去|上来|上去|下来|下去|过来|过去|去|来|给|丢|扔|拿|放|做|附|带|取消|搭|建|铺|离开|动手|开干|开种))/u;
const CONDITIONAL_OR_QUESTION_RE = /(?:告诉我|发给我|走近一点|走到我附近|请确认|等(?:你|我收到)|需要我.{0,12}[吗？?]|你定|可以吗|好不好|如果|只要|[？?]\s*$)/u;
const PAST_COMPLETED_RE = /(?:已经|已把|已将|刚才|刚刚|刚刚已|完成了)|[了过][。！!\s]*$/u;

/**
 * Guard against `respond` replies that promise immediate game actions without
 * committing an executable decision (`goal`/`control(resume)` in player_message,
 * or `propose`/`skill`/`plan` in goal_step).
 */
export function detectUncommittedActionPromise(
  text: string,
  scope: 'player_message' | 'goal_step' = 'player_message',
): string | undefined {
  if (CONDITIONAL_OR_QUESTION_RE.test(text)) return undefined;
  const clauses = text
    .split(/[。！？!；;，,：:\n]+/u)
    .map(part => part.trim())
    .filter(Boolean);
  const hasUncommittedPromise = clauses.some(clause =>
    IMMEDIATE_ACTION_PROMISE_RE.test(clause)
    && !PAST_COMPLETED_RE.test(clause)
    && !CONDITIONAL_OR_QUESTION_RE.test(clause),
  );
  if (!hasUncommittedPromise) return undefined;
  if (scope === 'goal_step') {
    return '你刚才在自主执行轮输出了 respond，但正文承诺了马上采取游戏行动（respond 会暂停并等待玩家，机器人会原地不动）。若要继续执行请直接输出 propose/skill/plan/query；若要取消任务请输出 control(cancel)；若确实需要停下来等玩家，请删去“我这就去/带你去看”等行动承诺。';
  }
  return '你刚才输出了 respond，但回复正文承诺了马上采取游戏行动（respond 不会执行任何动作，机器人会原地不动）。若要执行/修改/插队/排队行动请输出 kind:"goal"；若要取消或恢复任务请输出 kind:"control" 且 action:"cancel"/"resume"；若确实只是回复状态或等待玩家，请删去“我这就去/马上就去/现在就取消”等行动承诺并如实说明当前未行动。';
}
