import { applyTaskDagPatch, projectDagFrontier, reconcileTaskDag, taskDagPatchSchema, taskDagSchema,
  taskDagToMilestones, type TaskDag } from './planning/task-dag.js';
import { compileTaskDagParamsSchema, type CompileTaskDagParams } from './schema.js';
import type { TagRegistry } from './modding/tag-registry.js';
import { milestoneSchema, type GoalMilestone } from './planning/milestone.js';
import { formatCompanionNotice, type CompanionPersona } from './companion-persona.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { matchesItemSpec, verifyGoalCheck } from './goal-verification.js';
import { goalReceiptsFromEvents } from './goal-receipts.js';
import type { ActionPort } from './task.js';
import type { AgentEvent, AgentGoal } from './agent-contract.js';

export const goalHorizonSchema = z.enum(['standard', 'long', 'open_ended']);
export type GoalHorizon = z.infer<typeof goalHorizonSchema>;

export { milestoneSchema, type GoalMilestone } from './planning/milestone.js';

export const goalNotebookSchema = z.record(
  z.string().trim().min(1).max(48),
  z.string().trim().min(1).max(240),
).refine(v => Object.keys(v).length <= 24, 'notebook keys cannot exceed 24');
export type GoalNotebook = z.infer<typeof goalNotebookSchema>;

export const projectCheckpointSchema = z.object({
  blueprintId: z.string().trim().min(1).max(120),
  origin: z.object({
    x: z.number().int(),
    y: z.number().int(),
    z: z.number().int(),
  }).strict(),
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).default(0),
  doneBlocks: z.number().int().nonnegative(),
  totalBlocks: z.number().int().nonnegative(),
  completed: z.boolean(),
  updatedAt: z.number(),
}).strict();
export type ProjectCheckpoint = z.infer<typeof projectCheckpointSchema>;

export const longHorizonMetaSchema = z.object({
  renewals: z.number().int().nonnegative().default(0),
  maxRenewals: z.number().int().min(0).max(24).default(10),
  lastProgressSignature: z.string().max(128).optional(),
  lastCheckpointAt: z.number().optional(),
  lastCheckpointCollected: z.number().int().nonnegative().optional(),
  deathCount: z.number().int().nonnegative().default(0),
  lastDeathPosition: z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    z: z.number().finite(),
  }).strict().optional(),
  checkpointPrompted: z.boolean().optional(),
  cycleCount: z.number().int().nonnegative().optional(),
  maxCycles: z.number().int().min(1).max(20).optional(),
  projectCheckpoint: projectCheckpointSchema.optional(),
}).strict();
export type LongHorizonMeta = z.infer<typeof longHorizonMetaSchema>;

export const planProgressDecisionSchema = z.object({
  kind: z.literal('plan_progress'),
  taskDag: z.union([
    taskDagSchema,
    z.strictObject({ patch: taskDagPatchSchema }),
    z.strictObject({ compileFor: compileTaskDagParamsSchema }),
  ]).optional(),
  horizon: goalHorizonSchema.optional(),
  milestones: z.array(milestoneSchema).min(1).max(16)
    .refine(items => new Set(items.map(i => i.id)).size === items.length, 'milestone ids must be unique')
    .optional(),
  notebook: z.record(z.string().trim().min(1).max(48), z.string().max(240).nullable()).optional(),
  maxCycles: z.number().int().min(1).max(20).optional(),
  report: z.string().trim().min(1).max(240).optional(),
}).strict().refine(d => !d.milestones || !d.taskDag, 'Use one plan representation at a time');
export type PlanProgressDecision = z.infer<typeof planProgressDecisionSchema>;

const WORN_TOOL_RE = /(?:_pickaxe|_axe|_shovel|_sword|^shield)$/u;
const NON_STASHABLE_RE = /(?:_pickaxe|_axe|_shovel|_sword|_hoe|_helmet|_chestplate|_leggings|_boots|^shield$|^torch$|^bread$|^cooked_|^golden_apple$|^apple$|^baked_potato$|^golden_carrot$)/u;

export type LongHorizonMaintenancePlan = {
  needed: boolean;
  kind?: 'stash_inventory' | 'replace_tool';
  urgency?: 'high' | 'medium';
  freeSlots?: number;
  knownChests?: number;
  suggestedItems?: Array<{ item: string; count: number }>;
  wornTools?: Array<{ name: string; remaining: number }>;
  recommendation?: string;
};

function sumCollected(totals: Record<string, number> | undefined): number {
  let sum = 0;
  for (const val of Object.values(totals ?? {})) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) sum += val;
  }
  return sum;
}

function depsSatisfied(milestone: GoalMilestone, all: readonly GoalMilestone[]): boolean {
  if (!milestone.dependsOn.length) return true;
  const byId = new Map(all.map(m => [m.id, m]));
  return milestone.dependsOn.every(depId => {
    const dep = byId.get(depId);
    return Boolean(dep && (dep.status === 'done' || dep.status === 'skipped'));
  });
}

function ensureOneActiveMilestone(milestones: GoalMilestone[]): GoalMilestone | undefined {
  const active = milestones.find(m => m.status === 'active');
  if (active) return active;
  const ready = milestones.find(m => m.status === 'pending' && depsSatisfied(m, milestones));
  if (ready) {
    ready.status = 'active';
    return ready;
  }
  return undefined;
}

export function isLongHorizonGoal(goal: AgentGoal | null | undefined): boolean {
  if (!goal) return false;
  return !!goal.taskDag || goal.horizon === 'long'
    || goal.horizon === 'open_ended'
    || (goal.milestones?.length ?? 0) >= 2;
}

export function ensureLongHorizonMeta(goal: AgentGoal, maxRenewals = 10): LongHorizonMeta {
  if (!goal.longHorizon) {
    goal.longHorizon = {
      renewals: 0,
      maxRenewals,
      deathCount: 0,
    };
  }
  return goal.longHorizon;
}

// The durable V4 graph is authoritative. Keep the legacy view within the original
// 16-milestone limit, with the active node first and no dangling dependencies.
function setGoalDag(goal: AgentGoal, dag: TaskDag) {
  const view = taskDagToMilestones(dag);
  const sorted = view.sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active'));
  const visible = sorted.slice(0, 16);
  const ids = new Set(visible.map(m => m.id));
  for (const m of visible) m.dependsOn = m.dependsOn.filter(dep => ids.has(dep));
  goal.taskDag = dag;
  goal.milestones = visible;
}

export function reconcileGoalMilestones(
  goal: AgentGoal, events: readonly AgentEvent[], actions: Pick<ActionPort, 'query'>, tagRegistry?: TagRegistry,
) {
  if (!goal.taskDag) return;
  const receipts = goalReceiptsFromEvents(events, goal.id);
  // Share observations for this synchronous pass only. No stale snapshot across steps.
  const cache = new Map<string, ReturnType<ActionPort['query']>>();
  const port = { query(input: unknown) {
    const key = JSON.stringify(input);
    if (!cache.has(key)) cache.set(key, actions.query(input));
    return cache.get(key)!;
  } };
  const dag = reconcileTaskDag(goal.taskDag, {
    tagRegistry,
    evaluateCheck: check => {
      if (check.kind === 'inventory_at_least') {
        const snapshot = port.query({ type: 'snapshot' });
        const inventory = (snapshot.data as { inventory?: { name: string; count: number }[] })?.inventory;
        if (snapshot.status === 'succeeded' && Array.isArray(inventory)) {
          if (inventory.some(s => !Number.isSafeInteger(s.count) || s.count < 0)) return 'unknown';
          return inventory.reduce((sum, s) => sum + (matchesItemSpec(s.name, check.item, tagRegistry) ? s.count : 0), 0) >= check.count;
        }
      }
      return verifyGoalCheck(check, port, goal.collectionTotals, receipts, tagRegistry).value;
    },
  });
  setGoalDag(goal, dag);
}

export function applyPlanProgress(
  goal: AgentGoal,
  decision: PlanProgressDecision,
  maxRenewals = 10,
  compile?: (params: CompileTaskDagParams) => TaskDag,
): { changed: boolean; activeMilestone?: GoalMilestone } {
  const request = decision.taskDag;
  let nextDag: TaskDag | undefined;
  if (request) {
    if (decision.milestones) throw new Error('Ambiguous plan');
    if ('compileFor' in request) {
      if (!compile) throw new Error('DAG compiler unavailable');
      nextDag = compile(compileTaskDagParamsSchema.parse(request.compileFor));
    } else if ('patch' in request) {
      if (!goal.taskDag) throw new Error('No DAG to patch');
      nextDag = applyTaskDagPatch(goal.taskDag, request.patch);
    } else nextDag = request;
    // Validate the entire proposed graph before touching goal or notebook state.
    nextDag = reconcileTaskDag(nextDag);
  }
  const before = JSON.stringify({
    taskDag: goal.taskDag,
    horizon: goal.horizon,
    milestones: goal.milestones,
    notebook: goal.notebook,
  });

  const meta = ensureLongHorizonMeta(goal, maxRenewals);

  if (decision.horizon) {
    goal.horizon = decision.horizon;
  }
  if (decision.maxCycles !== undefined) {
    meta.maxCycles = decision.maxCycles;
    meta.cycleCount = meta.cycleCount ?? 0;
  }

  if (nextDag) setGoalDag(goal, nextDag);
  if (decision.milestones) {
    delete goal.taskDag;
    const prevDoneAt = new Map<string, number>();
    for (const m of goal.milestones ?? []) {
      if (m.status === 'done' && typeof m.completedAt === 'number') {
        prevDoneAt.set(m.id, m.completedAt);
      }
    }
    const nextMilestones: GoalMilestone[] = decision.milestones.map(m => ({
      ...m,
      dependsOn: [...(m.dependsOn ?? [])],
      ...(m.status === 'done' && !m.completedAt && prevDoneAt.has(m.id) ? { completedAt: prevDoneAt.get(m.id) } : {}),
    }));
    ensureOneActiveMilestone(nextMilestones);
    goal.milestones = nextMilestones;
  }

  if (decision.notebook) {
    const nextBook: Record<string, string> = { ...(goal.notebook ?? {}) };
    for (const [rawKey, rawVal] of Object.entries(decision.notebook)) {
      const key = rawKey.trim();
      if (!key) continue;
      if (rawVal === null || rawVal.trim() === '') {
        delete nextBook[key];
      } else {
        nextBook[key] = rawVal.trim().slice(0, 240);
      }
    }
    const keys = Object.keys(nextBook);
    while (keys.length > 24) {
      const oldest = keys.shift();
      if (oldest) delete nextBook[oldest];
    }
    goal.notebook = nextBook;
  }

  meta.checkpointPrompted = false;

  const after = JSON.stringify({
    taskDag: goal.taskDag,
    horizon: goal.horizon,
    milestones: goal.milestones,
    notebook: goal.notebook,
  });
  const activeMilestone = goal.milestones?.find(m => m.status === 'active');
  return { changed: after !== before, activeMilestone };
}

export function evaluateAndAdvanceMilestones(
  goal: AgentGoal,
  events: readonly AgentEvent[],
  actions: Pick<ActionPort, 'query'>,
  now = Date.now(),
  persona?: CompanionPersona,
  tagRegistry?: TagRegistry,
): {
  advanced: GoalMilestone[];
  activeMilestone?: GoalMilestone;
  checkpointTriggered: boolean;
  summaryLine?: string;
} {
  if (goal.taskDag) {
    const prior = new Set(goal.taskDag.nodes.filter(n => n.status === 'done').map(n => n.id));
    reconcileGoalMilestones(goal, events, actions, tagRegistry);
    const advanced = goal.milestones?.filter(m => m.status === 'done' && !prior.has(m.id)) ?? [];
    return { advanced, activeMilestone: goal.milestones?.find(m => m.status === 'active'), checkpointTriggered: false };
  }
  const milestones = goal.milestones;
  if (!milestones?.length) {
    return { advanced: [], checkpointTriggered: false };
  }

  const receipts = goalReceiptsFromEvents(events, goal.id);
  const advanced: GoalMilestone[] = [];

  ensureOneActiveMilestone(milestones);

  for (let pass = 0; pass < milestones.length; pass++) {
    let progressedThisPass = false;
    for (const m of milestones) {
      const eligible = m.status === 'active' || (m.status === 'pending' && depsSatisfied(m, milestones));
      if (!eligible || !m.checks?.length) continue;

      const allMet = m.checks.every(check => {
        const res = verifyGoalCheck(check, actions, goal.collectionTotals, receipts, tagRegistry);
        return res.value === true;
      });
      if (allMet) {
        m.status = 'done';
        m.completedAt = m.completedAt ?? now;
        advanced.push(m);
        progressedThisPass = true;
      }
    }
    ensureOneActiveMilestone(milestones);
    if (!progressedThisPass) break;
  }

  const activeMilestone = ensureOneActiveMilestone(milestones);
  if (advanced.length === 0) {
    return { advanced, activeMilestone, checkpointTriggered: false };
  }

  const meta = ensureLongHorizonMeta(goal);
  const totalCollected = sumCollected(goal.collectionTotals);
  meta.lastCheckpointAt = now;
  meta.lastCheckpointCollected = totalCollected;

  const checkpointTriggered = advanced.some(m => m.checkpointKind === 'evaluate_stop')
    || goal.horizon === 'open_ended';
  if (checkpointTriggered) {
    meta.checkpointPrompted = true;
  }

  const doneCount = milestones.filter(m => m.status === 'done' || m.status === 'skipped').length;
  const totalCount = milestones.length;
  const lastDone = advanced[advanced.length - 1]!;
  let summaryLine = `【进度 ${doneCount}/${totalCount}】已完成「${lastDone.title}」${activeMilestone ? `，接下来：${activeMilestone.title}` : '，全部阶段已达成'}`;

  // Bounded patrol/recurring cycle advancement when a patrol_cycle milestone completes.
  const completedPatrol = advanced.find(m => m.checkpointKind === 'patrol_cycle');
  if (completedPatrol && meta.maxCycles && meta.maxCycles > 1) {
    const nextCycle = (meta.cycleCount ?? 0) + 1;
    meta.cycleCount = nextCycle;
    if (nextCycle < meta.maxCycles) {
      completedPatrol.status = 'active';
      completedPatrol.completedAt = undefined;
      completedPatrol.attempts = 0;
      summaryLine = `【巡逻/循环 ${nextCycle}/${meta.maxCycles}】已完成本轮「${completedPatrol.title}」，进入下一轮`;
      return {
        advanced,
        activeMilestone: completedPatrol,
        checkpointTriggered: true,
        summaryLine: persona ? formatCompanionNotice('milestone_progress', summaryLine, persona) ?? undefined : summaryLine,
      };
    }
    summaryLine = `【巡逻/循环 ${nextCycle}/${meta.maxCycles}】已完成全部「${completedPatrol.title}」周期`;
  }

  return {
    advanced,
    activeMilestone,
    checkpointTriggered,
    summaryLine: persona ? formatCompanionNotice('milestone_progress', summaryLine, persona) ?? undefined : summaryLine,
  };
}

/** Track attempts on the currently active milestone so repeated failures surface recovery hints. */
export function recordMilestoneAttempt(
  goal: AgentGoal | null | undefined,
  succeeded: boolean,
): { milestone?: GoalMilestone; stalled: boolean } {
  const active = goal?.milestones?.find(m => m.status === 'active');
  if (!active) return { stalled: false };
  const taskNode = goal?.taskDag?.nodes.find(n => n.id === active.id);
  if (taskNode) taskNode.attempts = succeeded ? 0 : taskNode.attempts + 1;
  if (succeeded) {
    active.attempts = 0;
    return { milestone: active, stalled: false };
  }
  active.attempts = (active.attempts ?? 0) + 1;
  const threshold = active.maxAttempts ?? 3;
  return { milestone: active, stalled: active.attempts >= threshold };
}

/** Sync the latest verified build_blueprint batch progress into longHorizon.projectCheckpoint & notebook. */
export function syncBuildCheckpointFromEvents(
  goal: AgentGoal | null | undefined,
  events: readonly AgentEvent[],
  now = Date.now(),
): ProjectCheckpoint | undefined {
  if (!goal) return undefined;
  let latest: ProjectCheckpoint | undefined;
  for (const event of events) {
    if (event.goalId !== goal.id || event.kind !== 'batch') continue;
    const batch = event.data as { stepResults?: Array<{ data?: Record<string, any> }> } | undefined;
    for (const step of batch?.stepResults ?? []) {
      const data = step?.data;
      if (data?.skillId !== 'build_blueprint') continue;
      const out = (data.output && typeof data.output === 'object' ? data.output : data) as Record<string, any>;
      const prog = out.progress as Record<string, any> | undefined;
      const origin = out.origin as Record<string, any> | undefined;
      if (typeof out.blueprintId !== 'string' || !prog || !origin) continue;
      if (!Number.isInteger(origin.x) || !Number.isInteger(origin.y) || !Number.isInteger(origin.z)) continue;
      const rot = out.rotation === 90 || out.rotation === 180 || out.rotation === 270 ? out.rotation : 0;
      const doneBlocks = Number.isFinite(Number(prog.doneBlocks)) ? Math.max(0, Math.floor(Number(prog.doneBlocks))) : 0;
      const totalBlocks = Number.isFinite(Number(prog.totalBlocks)) ? Math.max(0, Math.floor(Number(prog.totalBlocks))) : 0;
      latest = {
        blueprintId: out.blueprintId,
        origin: { x: origin.x, y: origin.y, z: origin.z },
        rotation: rot,
        doneBlocks,
        totalBlocks,
        completed: Boolean(prog.completed),
        updatedAt: typeof event.at === 'number' ? event.at : now,
      };
    }
  }
  if (!latest) return goal.longHorizon?.projectCheckpoint;
  const meta = ensureLongHorizonMeta(goal);
  meta.projectCheckpoint = latest;
  const pct = latest.totalBlocks > 0 ? Math.round((latest.doneBlocks / latest.totalBlocks) * 100) : 100;
  const nextBook: Record<string, string> = { ...(goal.notebook ?? {}) };
  nextBook.buildProgress = `${latest.blueprintId} @ (${latest.origin.x},${latest.origin.y},${latest.origin.z}) rot=${latest.rotation} ${latest.doneBlocks}/${latest.totalBlocks} (${pct}%)`;
  const keys = Object.keys(nextBook);
  while (keys.length > 24) {
    const oldest = keys.shift();
    if (oldest) delete nextBook[oldest];
  }
  goal.notebook = nextBook;
  return latest;
}

/** Phase 2 maintenance evaluator: detects full bag / worn tools and outputs an actionable sub-plan. */
export function evaluateLongHorizonMaintenance(
  goal: AgentGoal | null | undefined,
  latestObservationData: any,
  containerMemory: any,
): LongHorizonMaintenancePlan {
  if (!goal || !isLongHorizonGoal(goal) || !Array.isArray(latestObservationData?.inventory)) {
    return { needed: false };
  }
  const invList: any[] = latestObservationData.inventory;
  const occupiedMainSlots = new Set<number>();
  let unslottedCount = 0;
  const stashableCounts = new Map<string, number>();
  const wornTools: Array<{ name: string; remaining: number }> = [];

  for (const item of invList) {
    if (typeof item?.slot === 'number') {
      if (item.slot >= 9 && item.slot <= 44) occupiedMainSlots.add(item.slot);
    } else if (item?.name) {
      unslottedCount++;
    }
    if (typeof item?.name === 'string') {
      if (WORN_TOOL_RE.test(item.name) && typeof item.maxDurability === 'number' && typeof item.durabilityUsed === 'number') {
        const remaining = Math.max(0, item.maxDurability - item.durabilityUsed);
        if (remaining <= 12) wornTools.push({ name: item.name, remaining });
      }
      if (!NON_STASHABLE_RE.test(item.name) && typeof item.count === 'number' && item.count > 0) {
        stashableCounts.set(item.name, (stashableCounts.get(item.name) ?? 0) + item.count);
      }
    }
  }

  const occupied = occupiedMainSlots.size > 0
    ? Math.min(36, occupiedMainSlots.size)
    : Math.min(36, unslottedCount);
  const freeSlots = Math.max(0, 36 - occupied);
  const knownChests = Array.isArray(containerMemory?.data?.containers) ? containerMemory.data.containers.length : 0;

  if (freeSlots <= 1 && stashableCounts.size > 0) {
    const suggestedItems = [...stashableCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([item, count]) => ({ item, count }));
    return {
      needed: true,
      kind: 'stash_inventory',
      urgency: freeSlots === 0 ? 'high' : 'medium',
      freeSlots,
      knownChests,
      suggestedItems,
      recommendation: knownChests > 0
        ? `背包剩余 ${freeSlots} 格，请先调用 store_items 归仓大宗物品（如 ${suggestedItems[0]!.item}x${suggestedItems[0]!.count}），清空后再续跑主里程碑。`
        : `背包剩余 ${freeSlots} 格且暂无已知箱子，请就近放置箱子或合成箱子后存货再续跑主里程碑。`,
    };
  }

  if (wornTools.length > 0) {
    const critical = wornTools.some(t => t.remaining <= 6);
    return {
      needed: true,
      kind: 'replace_tool',
      urgency: critical ? 'high' : 'medium',
      wornTools: wornTools.slice(0, 4),
      recommendation: `关键工具即将耗尽（${wornTools.map(t => `${t.name}剩${t.remaining}`).join('、')}），请先用 fetch_items 补领或 craft_item 补做新工具再继续。`,
    };
  }

  return { needed: false };
}

/**
 * Phase 2 maintenance preemption helper: safely prepends a bounded maintenance milestone
 * ahead of the current active milestone without losing existing progress or exceeding 16 milestones.
 */
export function injectMaintenanceMilestone(
  goal: AgentGoal,
  plan: LongHorizonMaintenancePlan,
  now = Date.now(),
): { injected: boolean; milestone?: GoalMilestone } {
  if (!plan.needed || !plan.kind || !isLongHorizonGoal(goal)) return { injected: false };
  const milestones = goal.milestones ??= [];
  if (milestones.length >= 16) return { injected: false };
  const idPrefix = plan.kind === 'stash_inventory' ? 'maint-stash-' : 'maint-tool-';
  const alreadyOpen = milestones.some(
    m => m.checkpointKind === 'maintenance' && m.id.startsWith(idPrefix) && (m.status === 'active' || m.status === 'pending'),
  );
  if (alreadyOpen) return { injected: false };

  for (const m of milestones) {
    if (m.status === 'active') m.status = 'pending';
  }

  const topItem = plan.suggestedItems?.[0];
  const milestone: GoalMilestone = plan.kind === 'stash_inventory'
    ? {
        id: `${idPrefix}${now.toString(36).slice(-6)}`,
        title: topItem ? `维护归仓：存入 ${topItem.item} 等大宗物品腾出背包` : '维护归仓：清理背包腾出空位',
        dependsOn: [],
        status: 'active',
        checkpointKind: 'maintenance',
        attempts: 0,
        ...(topItem ? { checks: [{ kind: 'inventory_at_most', item: topItem.item, count: Math.max(0, topItem.count - Math.min(topItem.count, 32)) }] } : {}),
        summary: plan.recommendation?.slice(0, 240),
      }
    : {
        id: `${idPrefix}${now.toString(36).slice(-6)}`,
        title: `维护补工具：替换低耐久 ${plan.wornTools?.[0]?.name ?? '工具'}`,
        dependsOn: [],
        status: 'active',
        checkpointKind: 'maintenance',
        attempts: 0,
        summary: plan.recommendation?.slice(0, 240),
      };

  milestones.unshift(milestone);
  return { injected: true, milestone };
}

export function computeLongHorizonProgressStats(
  goal: AgentGoal,
  events: readonly AgentEvent[],
): { signature: string; buildOpsTotal: number } {
  const receipts = goalReceiptsFromEvents(events, goal.id);
  const sumCounts = (entries?: ReadonlyArray<{ count: number }>) =>
    (entries ?? []).reduce((s, e) => s + (e.count ?? 0), 0);

  let buildOpsTotal = 0;
  for (const event of events) {
    if (event.goalId !== goal.id || event.kind !== 'batch') continue;
    const batch = event.data as { stepResults?: Array<{ data?: Record<string, any> }> } | undefined;
    for (const step of batch?.stepResults ?? []) {
      const data = step?.data;
      if (data?.skillId === 'build_blueprint') {
        const out = (data.output && typeof data.output === 'object' ? data.output : data) as Record<string, any>;
        buildOpsTotal += Number(out.placedInBatch ?? 0) + Number(out.dugInBatch ?? 0);
      }
    }
  }

  const payload = {
    doneMilestones: (goal.milestones ?? [])
      .filter(m => m.status === 'done' || m.status === 'skipped')
      .map(m => m.id),
    collectionTotals: goal.collectionTotals ?? {},
    crafts: sumCounts(receipts.crafts),
    smelts: sumCounts(receipts.smelts),
    deposits: sumCounts(receipts.deposits),
    deliveries: sumCounts(receipts.deliveries),
    buildOpsTotal,
    notebook: goal.notebook ?? {},
  };
  return {
    signature: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
    buildOpsTotal,
  };
}

export function computeLongHorizonProgressSignature(
  goal: AgentGoal,
  events: readonly AgentEvent[],
): string {
  return computeLongHorizonProgressStats(goal, events).signature;
}

export function canAutoRenewLongHorizonWindow(
  goal: AgentGoal,
  events: readonly AgentEvent[],
  maxAutoRenewals = 10,
): {
  allowed: boolean;
  reason?: string;
  signature: string;
  renewals: number;
  maxRenewals: number;
} {
  const meta = ensureLongHorizonMeta(goal, maxAutoRenewals);
  const { signature, buildOpsTotal } = computeLongHorizonProgressStats(goal, events);

  if (!isLongHorizonGoal(goal) || goal.noProgress >= 4) {
    return {
      allowed: false,
      reason: !isLongHorizonGoal(goal) ? 'NOT_LONG_HORIZON' : 'NO_PROGRESS_LIMIT',
      signature,
      renewals: meta.renewals,
      maxRenewals: meta.maxRenewals,
    };
  }
  if (meta.renewals >= meta.maxRenewals) {
    return {
      allowed: false,
      reason: 'MAX_RENEWALS_REACHED',
      signature,
      renewals: meta.renewals,
      maxRenewals: meta.maxRenewals,
    };
  }

  const receipts = goalReceiptsFromEvents(events, goal.id);
  const hasDoneMilestone = (goal.milestones ?? []).some(m => m.status === 'done');
  const totalCollected = sumCollected(goal.collectionTotals);
  const totalReceipts = (receipts.crafts?.length ?? 0)
    + (receipts.smelts?.length ?? 0)
    + (receipts.deposits?.length ?? 0)
    + (receipts.deliveries?.length ?? 0);
  const hasNotebookEntries = Object.keys(goal.notebook ?? {}).length > 0;

  const hasProgress = meta.lastProgressSignature
    ? signature !== meta.lastProgressSignature
    : (hasDoneMilestone || totalCollected > 0 || totalReceipts > 0 || buildOpsTotal > 0 || hasNotebookEntries);

  return {
    allowed: hasProgress,
    ...(!hasProgress ? { reason: 'NO_NEW_VERIFIED_PROGRESS' } : {}),
    signature,
    renewals: meta.renewals,
    maxRenewals: meta.maxRenewals,
  };
}

export function recordGoalDeath(goal: AgentGoal, position: unknown, now = Date.now()): void {
  const meta = ensureLongHorizonMeta(goal);
  meta.deathCount += 1;
  meta.checkpointPrompted = false;

  const p = position as { x?: unknown; y?: unknown; z?: unknown } | null | undefined;
  let posText = 'unknown';
  if (p && typeof p.x === 'number' && Number.isFinite(p.x)
    && typeof p.y === 'number' && Number.isFinite(p.y)
    && typeof p.z === 'number' && Number.isFinite(p.z)) {
    const rounded = {
      x: Math.round(p.x * 10) / 10,
      y: Math.round(p.y * 10) / 10,
      z: Math.round(p.z * 10) / 10,
    };
    meta.lastDeathPosition = rounded;
    posText = `(${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)})`;
  }

  const nextBook: Record<string, string> = { ...(goal.notebook ?? {}) };
  nextBook.lastDeath = `${posText} count=${meta.deathCount} at=${now}`;
  const keys = Object.keys(nextBook);
  while (keys.length > 24) {
    const oldest = keys.shift();
    if (oldest) delete nextBook[oldest];
  }
  goal.notebook = nextBook;
}

export function buildLongHorizonAdvisory(
  goal: AgentGoal | null,
  latestObservationData: any,
  containerMemory: any,
): Record<string, unknown> | undefined {
  if (!goal || (!isLongHorizonGoal(goal) && !goal.notebook && !(goal.longHorizon?.deathCount))) {
    return undefined;
  }

  const meta = goal.longHorizon;
  const milestones = goal.milestones ?? [];
  const active = milestones.find(m => m.status === 'active');
  const completed = milestones
    .filter(m => m.status === 'done' || m.status === 'skipped')
    .slice(-6)
    .map(m => ({ id: m.id, title: m.title, ...(m.summary ? { summary: m.summary } : {}) }));

  const invList: any[] = Array.isArray(latestObservationData?.inventory) ? latestObservationData.inventory : [];
  let inventoryPressure: Record<string, unknown> | undefined;
  if (latestObservationData && Array.isArray(latestObservationData.inventory)) {
    const occupiedMainSlots = new Set<number>();
    let unslottedCount = 0;
    for (const item of invList) {
      if (typeof item?.slot === 'number') {
        if (item.slot >= 9 && item.slot <= 44) occupiedMainSlots.add(item.slot);
      } else if (item?.name) {
        unslottedCount++;
      }
    }
    const occupied = occupiedMainSlots.size > 0
      ? Math.min(36, occupiedMainSlots.size)
      : Math.min(36, unslottedCount);
    const freeSlots = Math.max(0, 36 - occupied);
    if (freeSlots <= 2) {
      inventoryPressure = {
        level: freeSlots === 0 ? 'full' : 'tight',
        freeSlots,
        knownChests: Array.isArray(containerMemory?.data?.containers) ? containerMemory.data.containers.length : 0,
      };
    }
  }

  const wornTools: Array<{ name: string; remaining: number }> = [];
  for (const item of invList) {
    if (typeof item?.name !== 'string' || !WORN_TOOL_RE.test(item.name)) continue;
    if (typeof item.maxDurability === 'number' && typeof item.durabilityUsed === 'number') {
      const remaining = item.maxDurability - item.durabilityUsed;
      if (remaining <= 15) {
        wornTools.push({ name: item.name, remaining: Math.max(0, remaining) });
      }
    }
  }
  const toolHealthAlert = wornTools.slice(0, 4);

  const totalCollected = sumCollected(goal.collectionTotals);
  const maintenancePlan = evaluateLongHorizonMaintenance(goal, latestObservationData, containerMemory);
  const stallThreshold = active?.maxAttempts ?? 3;
  const milestoneStallWarning = active && active.attempts >= stallThreshold
    ? {
        milestoneId: active.id,
        title: active.title,
        attempts: active.attempts,
        hint: '当前里程碑已多次失败，请调整方案、拆细里程碑、先补充材料/工具，或改用 run_script 绕开卡点。',
      }
    : undefined;
  const shouldEvaluateStop = goal.horizon === 'open_ended' && (
    meta?.checkpointPrompted === true
    || inventoryPressure?.level === 'full'
    || (totalCollected - (meta?.lastCheckpointCollected ?? 0)) >= 24
  );

  return {
    horizon: goal.horizon ?? 'standard',
    ...(goal.taskDag ? { dagFrontier: projectDagFrontier(goal.taskDag, 900) } : {}),
    ...(!goal.taskDag && milestones.length > 0 ? {
      progress: {
        done: milestones.filter(m => m.status === 'done' || m.status === 'skipped').length,
        total: milestones.length,
      },
    } : {}),
    ...(active ? {
      activeMilestone: {
        id: active.id,
        title: active.title,
        ...(active.checkpointKind ? { checkpointKind: active.checkpointKind } : {}),
        attempts: active.attempts,
        checksCount: active.checks?.length ?? 0,
      },
    } : {}),
    ...(completed.length > 0 ? { completedMilestones: completed } : {}),
    notebook: goal.notebook ?? {},
    ...(meta ? { renewals: { used: meta.renewals, max: meta.maxRenewals } } : {}),
    ...(meta?.maxCycles ? { patrolCycle: { completed: meta.cycleCount ?? 0, max: meta.maxCycles } } : {}),
    ...(meta?.projectCheckpoint ? { projectCheckpoint: meta.projectCheckpoint } : {}),
    ...(inventoryPressure ? { inventoryPressure } : {}),
    ...(toolHealthAlert.length > 0 ? { toolHealthAlert } : {}),
    ...(maintenancePlan.needed ? { maintenancePlan } : {}),
    ...(milestoneStallWarning ? { milestoneStallWarning } : {}),
    ...(meta && meta.deathCount > 0 ? {
      deathRecovery: {
        deathCount: meta.deathCount,
        ...(meta.lastDeathPosition ? { lastDeathPosition: meta.lastDeathPosition } : {}),
      },
    } : {}),
    ...(shouldEvaluateStop ? {
      shouldEvaluateStop: true,
      stopEvaluationHint: '当前开放式任务已达到阶段收获或背包上限：请结合当前收获与工具/背包状态，决定先存仓继续、直接 finish 收尾，或用 ask 向玩家汇报当前成果并询问是否继续。',
    } : {}),
  };
}
