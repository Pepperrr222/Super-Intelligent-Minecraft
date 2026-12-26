import { createHash } from 'node:crypto';
import type { GridPoint } from '../building/placement.js';
import type { TaskSnapshot } from '../task.js';
import type { AgentEvent } from '../agent-contract.js';

// Diagnostic events can be old or incomplete. Only project explicitly selected fields.
type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj => x && typeof x === 'object' && !Array.isArray(x) ? x as Obj : {};
const list = (x: unknown): Obj[] => Array.isArray(x) ? x.map(obj) : [];
const str = (x: unknown, n = 64) => typeof x === 'string' ? x.replace(/[\x00-\x1f"\\]/g, ' ').slice(0, n) : '';
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const point = (x: unknown): GridPoint | undefined => {
  const p = obj(x);
  return finite(p.x) && finite(p.y) && finite(p.z) ? { x: p.x, y: p.y, z: p.z } : undefined;
};
const distance = (a: GridPoint, b: GridPoint) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x));
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);

function stepsOf(task: Obj) {
  const steps = list(task.stepResults);
  return steps.length ? steps : task.lastResult ? [obj(task.lastResult)] : [];
}
function operationOf(effect: Obj) {
  const data = obj(effect.data);
  return str(obj(data.operation).type ?? data.operation ?? effect.type, 32) || 'unknown';
}
function errorOf(value: unknown) {
  const error = obj(value);
  const code = str(error.code ?? value, 48);
  return code ? { code, message: str(error.message, 96) } : undefined;
}

export function summarizeLargeBatchEvent(taskSnapshot: TaskSnapshot | Obj) {
  const task = obj(taskSnapshot);
  const steps = stepsOf(task);
  const effectCounts: Record<string, number> = Object.create(null);
  const samplePositions: GridPoint[] = [];
  let placedCount = 0;
  let failedStep: string | undefined;
  let firstError: ReturnType<typeof errorOf>, lastError: typeof firstError;
  const outputSummary: Obj = {};
  for (const step of steps) {
    const note = (value: unknown) => {
      const error = errorOf(value);
      if (!error) return;
      firstError ??= error;
      lastError = error;
      failedStep = str(step.stepId);
    };
    for (const effect of list(step.partialEffects)) {
      const op = operationOf(effect);
      const key = Object.hasOwn(effectCounts, op) || Object.keys(effectCounts).length < 10 ? op : 'other';
      effectCounts[key] = (effectCounts[key] ?? 0) + 1;
      note(effect.error);
      if (effect.status !== 'succeeded') continue;
      if (op === 'place') placedCount++;
      const pos = point(obj(effect.data).position);
      if (pos && samplePositions.length < 4) samplePositions.push(pos);
    }
    note(step.error);
    if (!failedStep && step.status && step.status !== 'ok') failedStep = str(step.stepId);
    const data = obj(step.data), output = obj(data.output ?? data);
    const report = obj((list(step.progress ?? data.progress).reverse().find(r => finite(obj(r.data).doneBlocks)))?.data);
    const progress = obj(output.progress);
    if (data.skillId) outputSummary.skill = str(data.skillId, 36);
    if (output.blueprintId) outputSummary.blueprintId = str(output.blueprintId, 64);
    for (const k of ['doneBlocks', 'totalBlocks', 'placedInBatch', 'skippedBlockedCount', 'count']) {
      const value = progress[k] ?? output[k] ?? report[k];
      if (finite(value)) outputSummary[k] = value;
    }
    if (!finite(progress.doneBlocks) && !finite(output.doneBlocks) && finite(report.doneBlocks)) {
      outputSummary.progressSource = 'last_report_before_action';
    }
    if (typeof progress.completed === 'boolean') outputSummary.completed = progress.completed;
    if (output.item) outputSummary.item = str(output.item, 40);
    if (Array.isArray(output.failedStands)) outputSummary.failedStand = point(output.failedStands.at(-1));
  }
  const summary = { state: str(task.state, 24), placedCount, failedStep, firstError, lastError,
    effectCounts, samplePositions, outputSummary };
  while (size(summary) >= 2500 && samplePositions.length) samplePositions.pop();
  while (size(summary) >= 2500 && Object.keys(effectCounts).length) delete effectCounts[Object.keys(effectCounts).pop()!];
  return summary;
}

export interface StrategyContext {
  decision?: unknown;
  goalId?: string;
  revision?: number;
  dimension?: string;
  worldFingerprint?: string;
  botPos?: GridPoint;
  previousBotPos?: GridPoint;
  targetPos?: GridPoint;
  approach?: string;
  relevantInventory?: Record<string, number>;
  relevantBlocks?: unknown;
  worldChanged?: boolean;
  observedObstacle?: string;
  failedPhase?: string;
  displacement?: number;
  /** Resolve ephemeral target refs to real coordinates before signing proposed operations. */
  targetPositions?: Readonly<Record<string, GridPoint>>;
}
export interface FailureDigest {
  id: string; at: number; goalId: string; skill?: string; operation?: string;
  failedPhase: string; errorCode: string; message: string;
  botPos?: GridPoint; targetPos?: GridPoint; displacement?: number; worldChanged: boolean;
  dimension?: string; observedObstacle?: string; worldFingerprint: string; strategySignature: string; excludedHint: string;
}
type Context = StrategyContext | string;
const contextOf = (context: Context): StrategyContext =>
  typeof context === 'string' ? { worldFingerprint: context } : context;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  const o = obj(value);
  return Object.fromEntries(Object.keys(o).sort().map(k => [k, canonical(o[k])]));
}

/** Position is checked against the failure anchor, not a rounded cell boundary. */
export function computeWorldFingerprint(c: StrategyContext): string {
  const parts = [c.goalId, c.revision, c.dimension?.replace(/^minecraft:/, ''), c.relevantInventory, c.relevantBlocks];
  if (c.worldFingerprint !== undefined && parts.every(v => v === undefined)) {
    return /^[\w.:/-]{1,64}$/.test(c.worldFingerprint) ? c.worldFingerprint : hash(c.worldFingerprint);
  }
  return hash(canonical([c.worldFingerprint, ...parts]));
}

function coreParams(value: unknown, ctx: StrategyContext): unknown {
  const p = obj(value), core: Obj = {};
  for (const [k, v] of Object.entries(p)) {
    if (['purpose', 'maxOps', 'maxBlocks', 'clearSite', 'supplyChests', 'timeoutMs', 'saveAs', 'targetRef', 'ref', 'itemRef', 'containerRef'].includes(k)) continue;
    if (['names', 'blockNames', 'entityNames', 'itemNames', 'resourceNames', 'blocks', 'resources', 'avoidStands'].includes(k) && Array.isArray(v)) {
      core[k] = [...new Set(v.map(i => JSON.stringify(canonical(i))))].sort();
    } else core[k] = v;
  }
  const resolved = ctx.targetPositions?.[String(p.targetRef ?? p.containerRef)];
  if (resolved) core.targetPos = point(resolved);
  return core;
}

export function computeStrategySignature(decision: unknown, context: Context = {}): string {
  const c = contextOf(context), d = obj(decision);
  if (d.kind === 'read_evidence') {
    const ids = Array.isArray(d.ids) ? [...new Set(d.ids)].sort() : [];
    return hash(['read_evidence', ids, d.offset, d.limit, d.mode]);
  }
  const invocation = obj(d.invocation ?? (typeof d.skill === 'object' ? d.skill : d));
  const params = obj(invocation.params);
  const skill = typeof d.skill === 'string' ? d.skill : invocation.id;
  let strategy: unknown;
  if (skill === 'build_blueprint') {
    // An arbitrary exclusion list is not evidence that the actual approach changed.
    return hash(canonical([skill, params.blueprintId, point(params.origin), params.rotation ?? 0,
      point(c.targetPos ?? params.stand ?? params.standPos ?? params.targetPos),
      c.approach ?? params.approach, computeWorldFingerprint(c)]));
  } else if (skill === 'run_learned_skill') {
    strategy = [skill, str(params.name, 128).trim().toLowerCase(), params.args];
  } else if (skill) {
    strategy = [skill, coreParams(params, c)];
  } else if (d.kind === 'propose' || d.operations) {
    strategy = list(d.operations).map(op => coreParams(op, c));
  } else {
    strategy = coreParams(d.query ?? d.operation ?? d, c);
  }
  return hash(canonical([strategy, c.targetPos, c.approach, computeWorldFingerprint(c)]));
}

function alternatives(code: string, skill?: string): string[] {
  if (code === 'EVIDENCE_OUTPUT_TOO_LARGE') return ['改读批次摘要', '缩小证据范围或分页'];
  if (code === 'LEARNED_SKILL_NOT_FOUND') return ['内置技能请使用 skill 直接调用', '检查已学技能名称或使用 run_script'];
  if (/NAV_|NO_PATH|GOAL_NOT_REACHED/.test(code)) return ['换可达站位或接近方向', skill === 'build_blueprint' ? '跳过该格，改建同层其他格' : '查验局部障碍'];
  return ['重新核实缺失条件', '换实际目标或执行方式'];
}

export function extractFailureDigest(input: TaskSnapshot | AgentEvent | Obj, context: Context = {}): FailureDigest | undefined {
  const c = contextOf(context), event = obj(input), data = event.kind ? obj(event.data) : event;
  const steps = stepsOf(data);
  const step = steps.slice().reverse().find(s => s.error || s.status !== 'ok') ?? obj(data.lastResult);
  const effect = list(step.partialEffects).reverse().find(e => e.error || e.status === 'failed');
  const stepData = obj(step.data), output = obj(stepData.output), result = obj(data.result);
  const error = errorOf(step.error) ?? errorOf(effect?.error) ?? errorOf(data.error)
    ?? errorOf(result.error) ?? errorOf(data.code);
  if (!error && !['failed', 'blocked'].includes(String(data.state)) && event.kind !== 'error'
    && !(event.kind === 'query' && result.status && result.status !== 'succeeded')) return;
  const code = error?.code || str(data.code) || 'EXECUTION_FAILED';
  const query = obj(data.query);
  const decision = obj(c.decision ?? data.decision ?? (data.invocation ? data : data.ids ? { kind: 'read_evidence', ids: data.ids }
    : data.query ? { kind: 'query', query } : data.skill ? { invocation: data.skill }
    : data.operations ? { operations: data.operations } : { id: stepData.skillId, params: output }));
  const invocation = obj(decision.invocation ?? decision);
  const skill = str(invocation.id ?? stepData.skillId, 40) || undefined;
  const op = list(decision.operations)[Number(data.currentStep) || 0] ?? obj(decision.operation);
  const nav = /NAV_|NO_PATH|GOAL_NOT_REACHED/.test(code);
  const operation = str(op.type ?? query.type ?? obj(decision.query).type
    ?? (decision.kind === 'read_evidence' ? decision.kind : undefined), 36)
    || (nav ? 'navigate' : effect ? operationOf(effect) : undefined);
  const report = list(step.progress ?? stepData.progress).reverse().find(r => obj(r.data).phase === 'approach_stand');
  const stand = nav ? obj(report?.data).stand ?? list(output.failedStands).at(-1) : undefined;
  const botPos = point(c.botPos ?? data.botPos);
  const params = obj(invocation.params);
  const targetPos = point(c.targetPos ?? stand ?? obj(effect?.data).target ?? op.position ?? query.position
    ?? c.targetPositions?.[String(op.targetRef)] ?? params.stand ?? params.standPos ?? params.targetPos ?? params.origin);
  const worldFingerprint = computeWorldFingerprint(c);
  // A missing skill cannot be repaired by changing its arguments.
  const signatureDecision = code === 'LEARNED_SKILL_NOT_FOUND' && skill === 'run_learned_skill'
    ? { invocation: { id: skill, params: { name: obj(invocation.params).name ?? output.name } } } : decision;
  const digest: FailureDigest = {
    id: str(event.id ?? data.id) || hash([code, worldFingerprint, skill, targetPos]), at: finite(event.at) ? event.at : finite(data.submittedAt) ? data.submittedAt : Date.now(),
    goalId: str(event.goalId ?? c.goalId ?? data.goalId), skill, operation,
    failedPhase: str(c.failedPhase ?? output.failedPhase ?? (nav ? 'approach_stand' : operation ?? skill ?? event.kind ?? 'execution'), 40),
    errorCode: code, message: str(error?.message || data.message || data.reason || code, 150),
    dimension: c.dimension, botPos, targetPos, displacement: c.displacement ?? (botPos && c.previousBotPos ? distance(botPos, c.previousBotPos) : undefined),
    worldChanged: c.worldChanged ?? (botPos && c.previousBotPos ? distance(botPos, c.previousBotPos) >= 2 : false),
    observedObstacle: str(c.observedObstacle ?? data.observedObstacle, 64) || undefined,
    worldFingerprint, strategySignature: computeStrategySignature(signatureDecision, c),
    excludedHint: alternatives(code, skill).join('，'),
  };
  if (JSON.stringify(digest).length > 1200) { digest.message = code; delete digest.observedObstacle; }
  return digest;
}

export type StrategyCheck = { allowed: true } | {
  allowed: false; code: 'STRATEGY_REPEAT_BLOCKED'; repeatCount: number;
  failedDigest: FailureDigest; counterfactualGuidance: string; suggestedAlternatives: string[];
};

/** One guard per goal. Context is supplied by the executive, never by the model. */
export class StrategyGuard {
  private failures = new Map<string, { digest: FailureDigest; repeats: number }>();

  recordFailure(digest: FailureDigest): void {
    const key = digest.strategySignature;
    const old = this.failures.get(key);
    this.failures.delete(key);
    this.failures.set(key, { digest: structuredClone(digest), repeats: old ? old.repeats + 1 : 0 });
    if (this.failures.size > 128) this.failures.delete(this.failures.keys().next().value!);
  }

  /** Pass the original decision: TaskSnapshot alone does not retain invocation parameters. */
  record(decision: unknown, failure: TaskSnapshot | AgentEvent | Obj, context: Context = {}) {
    const digest = extractFailureDigest(failure, { ...contextOf(context), decision });
    if (digest) this.recordFailure(digest);
    return digest;
  }

  checkBeforeExecute(decision: unknown, context: Context = {}): StrategyCheck {
    let key = computeStrategySignature(decision, context);
    const d = obj(decision);
    const invocation = obj(d.invocation ?? d.skill ?? d);
    const name = str(obj(invocation.params).name);
    if (invocation.id === 'run_learned_skill' && name) {
      const missing = computeStrategySignature({ invocation: { id: invocation.id, params: { name } } }, context);
      if (this.failures.get(missing)?.digest.errorCode === 'LEARNED_SKILL_NOT_FOUND') key = missing;
    }
    // At the high-level call site a proposed build may not yet have resolved
    // a stand. Missing target information cannot by itself unlock a failure.
    const params = obj(invocation.params);
    const c = contextOf(context);
    if (!this.failures.has(key) && invocation.id === 'build_blueprint'
      && !c.targetPos && !params.stand && !params.standPos && !params.targetPos) {
      for (const { digest } of this.failures.values()) {
        if (digest.skill !== 'build_blueprint' || !digest.targetPos) continue;
        const anchored = computeStrategySignature(decision, { ...c, targetPos: digest.targetPos });
        if (digest.strategySignature === anchored) { key = anchored; break; }
      }
    }
    const entry = this.failures.get(key);
    if (!entry) return { allowed: true };
    const { digest } = entry;
    const pos = c.botPos;
    if (pos && digest.botPos && digest.errorCode !== 'EVIDENCE_OUTPUT_TOO_LARGE'
      && distance(pos, digest.botPos) >= 2) {
      this.failures.delete(key);
      return { allowed: true };
    }
    const suggestedAlternatives = alternatives(digest.errorCode, digest.skill);
    if (digest.errorCode === 'LEARNED_SKILL_NOT_FOUND' && name) {
      suggestedAlternatives[0] = '若 ' + name + ' 是内置技能，直接用 skill 调用 ' + name;
    }
    return {
      allowed: false, code: 'STRATEGY_REPEAT_BLOCKED', repeatCount: ++entry.repeats,
      failedDigest: structuredClone(digest),
      counterfactualGuidance: '该方案已失败，' + suggestedAlternatives.join('；'),
      suggestedAlternatives,
    };
  }

  invalidateNear(dimension: string, position: GridPoint, radius = 3) {
    const dim = dimension.replace(/^minecraft:/, '');
    for (const [key, { digest }] of this.failures) {
      if (digest.dimension?.replace(/^minecraft:/, '') !== dim
        || !/NAV_|NO_PATH|GOAL_NOT_REACHED|BLOCK_|PLACEMENT|OUT_OF_REACH/.test(digest.errorCode)) continue;
      if ([digest.targetPos, digest.botPos].some(p => p && distance(p, position) <= radius)) this.failures.delete(key);
    }
  }

  getPromptDigest(limit = 6) {
    const recent = [...this.failures.values()].reverse().slice(0, Math.max(0, limit)).map(f => f.digest);
    return {
      recentFailures: recent.map(({ skill, operation, failedPhase, errorCode, targetPos, excludedHint }) =>
        ({ skill, operation, failedPhase, errorCode, targetPos, excludedHint })),
      bannedStrategies: recent.map(f => f.strategySignature),
    };
  }
}

/** Feed one observation per decision turn. Values must come from verified counters. */
export class ThreeTierProgress {
  private peaks = new Map<string, number>();
  private discoveries = new Set<string>();
  private strategies = new Set<string>();
  noProgress = 0;
  taskProgress = 0;
  infoProgress = 0;
  strategyProgress = 0;

  constructor(private readonly infoLimit = 4, private readonly strategyLimit = 3) {}

  observe(input: {
    verifiedChecks?: number; doneBlocks?: number; targetItems?: number;
    discovery?: string; effectiveStrategy?: string;
  }) {
    let advanced = false;
    for (const key of ['verifiedChecks', 'doneBlocks', 'targetItems'] as const) {
      const value = input[key];
      if (!finite(value) || value < 0) continue;
      const peak = this.peaks.get(key);
      if (peak !== undefined && value > peak) advanced = true;
      this.peaks.set(key, Math.max(peak ?? 0, value));
    }
    if (advanced) {
      this.taskProgress++;
      this.noProgress = this.infoProgress = this.strategyProgress = 0;
      this.discoveries.clear();
      this.strategies.clear();
    } else {
      this.noProgress++;
      if (input.discovery && this.infoProgress < this.infoLimit && !this.discoveries.has(input.discovery)) {
        this.discoveries.add(input.discovery);
        this.infoProgress++;
      }
      if (input.effectiveStrategy && this.strategyProgress < this.strategyLimit && !this.strategies.has(input.effectiveStrategy)) {
        this.strategies.add(input.effectiveStrategy);
        this.strategyProgress++;
      }
    }
    return { taskProgress: this.taskProgress, infoProgress: this.infoProgress,
      strategyProgress: this.strategyProgress, noProgress: this.noProgress };
  }
}
