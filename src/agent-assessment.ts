import type { AgentEvent, AgentGoal, Assessment } from './agent-contract.js';
import type { ActionPort, TaskSnapshot } from './task.js';
import type { TagRegistry } from './modding/tag-registry.js';
import { matchesItemSpec, verifyGoalCheck, type GoalCheck } from './goal-verification.js';
import { DEFAULT_TAG_REGISTRY } from './modding/tag-registry.js';
import { collectionFromTask, mergeCollectionTotals } from './collection-ledger.js';
import { goalReceiptsFromEvents, type GoalReceipts } from './goal-receipts.js';

export function syncCollectionLedger(
  goal: AgentGoal,
  events: readonly AgentEvent[],
): { totals: Record<string, number>; batches: string[] } {
  const totals: Record<string, number> = { ...(goal.collectionTotals ?? {}) };
  const batches: string[] = [...(goal.collectionBatches ?? [])];
  let migrated = !goal.collectionTotals || !goal.collectionBatches;
  // Lazily migrate old or partially upgraded goals. Revisions and duplicate batch/lastResult mirrors must not reset or double-count gains.
  for (const event of events) {
    if (event.goalId !== goal.id || event.kind !== 'batch') continue;
    const data = event.data as any;
    const batchId = typeof data?.id === 'string' ? data.id : event.id;
    if (batches.includes(batchId)) continue;
    mergeCollectionTotals(totals, collectionFromTask(data));
    batches.push(batchId);
    migrated = true;
  }
  if (batches.length > 2048) batches.splice(0, batches.length - 2048);
  if (migrated) {
    goal.collectionTotals = totals;
    goal.collectionBatches = batches;
  }
  return { totals, batches };
}

export function recordBatchCollection(
  goal: AgentGoal,
  events: readonly AgentEvent[],
  task: TaskSnapshot | undefined,
  fallbackBatchId: string,
): void {
  const ledger = syncCollectionLedger(goal, events);
  const batchId = task?.id ?? fallbackBatchId;
  if (ledger.batches.includes(batchId)) return;
  mergeCollectionTotals(ledger.totals, collectionFromTask(task));
  ledger.batches.push(batchId);
  if (ledger.batches.length > 2048) ledger.batches.splice(0, ledger.batches.length - 2048);
  goal.collectionTotals = ledger.totals;
  goal.collectionBatches = ledger.batches;
}

export function collectedTotalsForGoal(goal: AgentGoal, events: readonly AgentEvent[]): Record<string, number> {
  return { ...syncCollectionLedger(goal, events).totals };
}

export type ReconciliationCheckResult =
  | { ok: true }
  | { ok: false; code: 'RECONCILIATION_EVIDENCE_INVALID'; reason: string; eligibleFreshEvidenceIds: string[] };

export function evaluateReconciliation(input: {
  goal: AgentGoal;
  events: readonly AgentEvent[];
  evidenceIds: readonly string[];
  controllerBusy: boolean;
}): ReconciliationCheckResult {
  const { goal, events, evidenceIds, controllerBusy } = input;
  const pending = goal.pendingBatch;
  const submitted = events.find(e => e.kind === 'submitted' && (e.data as any)?.id === pending?.id);
  const batch = events.find(e => e.kind === 'batch' && (e.data as any)?.id === pending?.id);
  const fresh = events.filter(e => e.goalId === goal.id && e.revision === goal.revision
    && e.at >= Math.max(submitted?.at ?? goal.createdAt, batch?.at ?? 0)
    && (e.kind === 'observation' && (e.data as any)?.status === 'succeeded'
      || e.kind === 'query' && (e.data as any)?.result?.status === 'succeeded'
      && ['snapshot', 'scan_surroundings', 'inspect_local_grid', 'observe_inventory', 'observe_targets', 'inspect_block', 'find_blocks', 'verify'].includes((e.data as any)?.query?.type)));
  const valid = evidenceIds.every(id => events.some(e => e.id === id && e.goalId === goal.id
    && ['observation', 'query', 'batch'].includes(e.kind)));
  if (pending && !controllerBusy && valid && evidenceIds.some(id => fresh.some(e => e.id === id))) {
    return { ok: true };
  }
  return {
    ok: false,
    code: 'RECONCILIATION_EVIDENCE_INVALID',
    reason: '引用必须属于当前目标；允许历史事实/批次作为辅助，但至少需要一条当前修订、操作结束后的成功世界观察',
    eligibleFreshEvidenceIds: fresh.slice(-4).map(e => e.id),
  };
}

export type AssessmentEvaluation =
  | { ok: false; code: 'PENDING_BATCH' | 'OBSERVATION_UNAVAILABLE'; reason: string }
  | {
    ok: true;
    assessment: Assessment;
    remaining: string[];
    verification: Array<{ criterionId: string; checks: Array<{ check: unknown; value: boolean | 'unknown'; observed?: unknown; reason?: string; query?: unknown; result?: unknown }> }>;
    protocolAccepted: boolean;
    passed: boolean;
    nextStatus: 'completed' | 'waiting_player' | 'active';
    playerMessage?: string;
  };

const NON_FACTUAL_QUERIES = new Set([
  'compile_task_dag', 'recipe_lookup', 'recipe_evaluate', 'requirements_expand', 'operation_schema', 'crafting_options', 'container_memory',
]);

const REPORTING_CLAUSE_RE = /(?:告诉|汇报|告知|回话|回复|反馈|通知|转告|报(?:一下|个?数|坐标|位置|进度|结果|给)|说明(?:用了|剩余|结果|情况|数量|一下|材料)|回我|喊我|叫我)/u;
const UNVERIFIED_PHYSICAL_ACTION_RE = /(?:放(?:下|在|好|到|置)|搭(?:好|建|出|平台)|建(?:好|造|成)|盖(?:好|房)|挖(?:掉|出|采|矿)|砍(?:树|伐|掉)|打(?:死|败|退|怪)|击(?:杀|退|败)|走(?:到|去|回)|跟(?:随|着)|存(?:入|进|放)|取(?:出|回)|丢(?:出|给)|递(?:给|到)|合成|制作|烧(?:制|熟)|熔炼|附魔|修理|捡(?:起|完|回)|吃(?:掉|食物)|睡(?:觉)|种(?:植))/u;

/**
 * Pure communication/reporting criteria (e.g. "完成后告诉玩家坐标/用了多少材料", "捡完如实汇报")
 * on a goal whose physical world/inventory criteria ALL have passing programmatic checks
 * are fulfilled by delivering a non-empty finish summary, and should not trap the goal in waiting_player.
 */
function isPureReportingCriterion(criterion: AgentGoal['criteria'][number]): boolean {
  if (criterion.checks?.length) return false;
  const text = criterion.text.trim();
  if (!text || !REPORTING_CLAUSE_RE.test(text)) return false;
  // Strip leading temporal trigger phrases like "完成后/砍完后/捡完后/搭完后" before checking for unverified physical work.
  const stripped = text.replace(/^(?:(?:在)?(?:完成|做完|砍完|挖完|捡完|搭完|建完|放完|存完|取完|交完|打完|烧完|合完|收集完|清理完|交付|处理完)(?:后|之后|时)?[，,\s]*)/u, '');
  return !UNVERIFIED_PHYSICAL_ACTION_RE.test(stripped);
}

/**
 * Evaluate a single check with conservation-of-mass credit:
 * When the SAME goal requires both obtaining (`inventory_at_least(X, n)`) AND transferring
 * (`delivered_to_player(X)` or `container_deposited_at_least(X)`), delivering/depositing X
 * removes it from the bot's inventory. Crediting verified transfer receipts from this goal
 * prevents a completed delivery from contradicting the "obtain X" criterion.
 */
function verifyGoalCheckForGoal(
  check: GoalCheck,
  goal: AgentGoal,
  actions: Pick<ActionPort, 'query'>,
  collected: Record<string, number>,
  receipts: GoalReceipts,
  tagRegistry?: TagRegistry,
) {
  const base = verifyGoalCheck(check, actions, collected, receipts, tagRegistry);
  if (check.kind !== 'inventory_at_least' || base.value === true) return base;
  const registry = tagRegistry ?? DEFAULT_TAG_REGISTRY;
  const allChecks = goal.criteria.flatMap(c => c.checks ?? []);
  const hasTransferForItem = allChecks.some(other =>
    (other.kind === 'delivered_to_player' || other.kind === 'container_deposited_at_least')
    && (other.item === check.item
      || matchesItemSpec(other.item, check.item, registry)
      || matchesItemSpec(check.item, other.item, registry)),
  );
  // Only an explicit material acquisition milestone may be discharged by
  // crafting its requested product. A final stock or reserve must stay in the bag.
  const criterion = goal.criteria.find(c => c.checks?.includes(check));
  const acquisition = criterion && /取出|取得|取齐|拿到|备齐|备好|集齐|获取|收集|获得|准备/u.test(criterion.text)
    && !/保留|留在|剩余|还剩|至少留|留有|存量|持有/u.test(criterion.text);
  const consumed = acquisition ? (receipts.consumed ?? [])
    .filter(input => matchesItemSpec(input.item, check.item, registry)
      && allChecks.some(other => (other.kind === 'crafted_at_least' || other.kind === 'delivered_to_player')
        && matchesItemSpec(input.output, other.item, registry)))
    .reduce((sum, input) => sum + input.count, 0) : 0;
  if (!hasTransferForItem && !consumed) return base;

  const transferred = hasTransferForItem
    ? [
        ...(receipts.deliveries ?? []).map(d => ({ item: d.item, count: d.count })),
        ...receipts.deposits.map(d => ({ item: d.item, count: d.count })),
      ]
        .filter(entry => matchesItemSpec(entry.item, check.item, registry))
        .reduce((sum, entry) => sum + entry.count, 0)
    : 0;
  if (transferred + consumed <= 0) return base;

  const snap = actions.query({ type: 'snapshot' });
  if (snap.status !== 'succeeded' || !Array.isArray((snap.data as any)?.inventory)) return base;
  const inv = (snap.data as any).inventory as Array<{ name?: string; count?: number }>;
  const inBag = inv
    .filter(slot => typeof slot?.name === 'string' && matchesItemSpec(slot.name, check.item, registry))
    .reduce((sum, slot) => sum + (typeof slot.count === 'number' && slot.count > 0 ? slot.count : 0), 0);
  const total = inBag + transferred + consumed;
  if (total >= check.count) {
    return {
      ...base,
      value: true as const,
      observed: { inventory: inBag, transferred, consumed, total },
      reason: consumed > 0 && transferred === 0 ? 'CONSERVED_BY_GOAL_CONSUMPTION' : 'CONSERVED_BY_GOAL_TRANSFER',
    };
  }
  return base;
}

/**
 * Pure programmatic verification check: returns true when the goal has at least one checkable
 * criterion, no pending batch, every checkable criterion passes (with transfer conservation),
 * and any remaining criteria are pure reporting clauses.
 */
export function areAllGoalCriteriaProgrammaticallyMet(input: {
  goal: AgentGoal;
  events: readonly AgentEvent[];
  actions: Pick<ActionPort, 'query'>;
  controllerBusy: boolean;
  tagRegistry?: TagRegistry;
}): {
  met: boolean;
  verification: Array<{ criterionId: string; checks: Array<{ check: unknown; value: boolean | 'unknown'; observed?: unknown; reason?: string }> }>;
  receipts: GoalReceipts;
} {
  const { goal, events, actions, controllerBusy, tagRegistry } = input;
  const receipts = goalReceiptsFromEvents(events, goal.id);
  if (goal.pendingBatch || controllerBusy || !goal.criteria.length) {
    return { met: false, verification: [], receipts };
  }
  const collected = collectedTotalsForGoal(goal, events);
  const verification = goal.criteria.map(criterion => ({
    criterionId: criterion.id,
    checks: (criterion.checks ?? []).map(check => ({
      check,
      ...verifyGoalCheckForGoal(check, goal, actions, collected, receipts, tagRegistry),
    })),
  }));
  const checkable = verification.filter(entry => entry.checks.length > 0);
  if (!checkable.length) return { met: false, verification, receipts };
  const allChecksPass = checkable.every(entry => entry.checks.every(c => c.value === true));
  const noUnverifiablePhysical = goal.criteria.every(c => Boolean(c.checks?.length) || isPureReportingCriterion(c));
  return { met: allChecksPass && noUnverifiablePhysical, verification, receipts };
}

/** Programmatic verification gate for a model finish assessment. Model met never overrides failed/missing checks. */
export function evaluateGoalAssessment(input: {
  goal: AgentGoal;
  events: readonly AgentEvent[];
  result: Assessment;
  actions: Pick<ActionPort, 'query'>;
  controllerBusy: boolean;
  tagRegistry?: TagRegistry;
  dialogueMode?: 'natural' | 'technical';
}): AssessmentEvaluation {
  const { goal, events, result, actions, controllerBusy } = input;
  if (goal.pendingBatch || controllerBusy) {
    return { ok: false, code: 'PENDING_BATCH', reason: '仍有未确认操作，不能结算' };
  }
  const fresh = events.filter(e => e.goalId === goal.id && e.revision === goal.revision && e.kind === 'observation').at(-1);
  if ((fresh?.data as any)?.status !== 'succeeded') {
    return { ok: false, code: 'OBSERVATION_UNAVAILABLE', reason: '缺少当前成功观测，不能结算' };
  }
  const evidence = events.filter(e => e.goalId === goal.id && ['observation', 'query', 'batch'].includes(e.kind));
  const ids = new Set(result.verdicts.map(v => v.criterionId));
  const completeCoverage = ids.size === goal.criteria.length
    && ids.size === result.verdicts.length
    && goal.criteria.every(c => ids.has(c.id));
  const factual = (event: AgentEvent) => {
    const data = event.data as any;
    if (event.kind === 'observation') return data?.status === 'succeeded';
    if (event.kind === 'query') return data?.result?.status === 'succeeded' && !NON_FACTUAL_QUERIES.has(data?.query?.type);
    return event.kind === 'batch' && data?.stepResults?.some((step: any) =>
      Boolean(step.partialEffects?.length)
      || (step.status === 'ok' && typeof step.data?.skillId === 'string' && step.data?.output !== undefined),
    );
  };
  const validEvidence = result.verdicts.every(v => v.verdict !== 'met' || v.evidenceIds.length > 0
    && v.evidenceIds.every(id => evidence.some(e => e.id === id))
    && v.evidenceIds.some(id => evidence.some(e => e.id === id && factual(e))));
  const protocolAccepted = completeCoverage && validEvidence;
  const collected = collectedTotalsForGoal(goal, events);
  const receipts = goalReceiptsFromEvents(events, goal.id);
  const verification = protocolAccepted ? goal.criteria.map(criterion => ({
    criterionId: criterion.id,
    checks: (criterion.checks ?? []).map(check => ({ check, ...verifyGoalCheckForGoal(check, goal, actions, collected, receipts, input.tagRegistry) })),
  })) : [];
  const checkableCriteria = verification.filter(entry => entry.checks.length > 0);
  const allProgrammaticChecksPassed = protocolAccepted
    && checkableCriteria.length > 0
    && checkableCriteria.every(entry => entry.checks.every(c => c.value === true));
  const hasNonEmptySummary = result.summary.trim().length > 0;

  const assessment: Assessment = {
    ...result,
    verdicts: result.verdicts.map(verdict => {
      if (verdict.verdict !== 'met') return verdict;
      const criterion = goal.criteria.find(c => c.id === verdict.criterionId);
      const checks = verification.find(v => v.criterionId === verdict.criterionId)?.checks;
      if (checks?.length && checks.every(c => c.value === true)) return verdict;
      if (allProgrammaticChecksPassed && hasNonEmptySummary && criterion && isPureReportingCriterion(criterion)) {
        return verdict;
      }
      return {
        ...verdict,
        verdict: checks?.some(c => c.value === false) ? 'not_met' as const : 'unknown' as const,
        explanation: checks?.length ? '程序重新观测，目标条件未全部成立' : '缺少可执行验收条件，模型判断不能单独证明完成',
      };
    }),
  };
  const remaining = protocolAccepted
    ? [
      ...assessment.verdicts.filter(v => v.verdict !== 'met').map(v => goal.criteria.find(c => c.id === v.criterionId)?.text ?? v.explanation),
      ...result.omittedRequirements,
    ]
    : goal.criteria.map(c => c.text);
  const passed = protocolAccepted && !result.omittedRequirements.length && assessment.verdicts.every(v => v.verdict === 'met');

  if (passed) {
    return { ok: true, assessment, remaining, verification, protocolAccepted, passed, nextStatus: 'completed', playerMessage: result.summary };
  }
  if (protocolAccepted && result.verdicts.every(v => v.verdict === 'met') && goal.criteria.some(c => !c.checks?.length)) {
    const summary = result.summary.trim();
    return {
      ok: true, assessment, remaining, verification, protocolAccepted, passed, nextStatus: 'waiting_player',
      playerMessage: input.dialogueMode === 'natural' ? (summary || '这事我还拿不准，你帮我看看？') : summary
        ? `${summary}（注：部分要求无法由程序自动验收，请你核实）`
        : '尚不能确认完成：部分要求没有可执行的验收条件。已保留进度与证据，需要补充可检查的目标或人工核实。',
    };
  }
  return { ok: true, assessment, remaining, verification, protocolAccepted, passed, nextStatus: 'active' };
}
