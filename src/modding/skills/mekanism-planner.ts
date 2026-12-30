import type { z } from 'zod';
import type { SkillContext, SkillRegistry, SkillRunResult } from '../../skill-runtime.js';
import {
  snapshotExportSchema,
  type ModBridgeClient,
  type SnapshotExport,
} from '../bridge-protocol.js';
import {
  IndustrialPlannerClient,
  type FactoryPlan,
  type PlannerFailure,
  type ResolveCandidate,
} from '../planner-client.js';
import { mekPlanFactoryParams } from './mekanism-params.js';

export const MEKANISM_STATIC_SNAPSHOT = 'mekanism-1.21.1';

export type PlannerBridge = Partial<Pick<ModBridgeClient, 'exportSnapshot'>>;
export type PlannerSkillOptions = { snapshotExport?: boolean };

type PlanParams = z.infer<typeof mekPlanFactoryParams>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function blocked(code: string, message: string, output?: unknown): SkillRunResult {
  return { status: 'blocked', reason: code, error: { code, message }, output };
}

function looksLikeResourceId(value: string) {
  return /^[a-z0-9_.-]+:[a-z0-9_./-]+$/u.test(value);
}

function normalizeImportId(value: string): string {
  const trimmed = value.trim();
  if (looksLikeResourceId(trimmed)) return trimmed;
  if (/^[a-z0-9_.-]+$/u.test(trimmed)) return `minecraft:${trimmed}`;
  return trimmed;
}

const DEFAULT_ORE_IMPORTS = [
  'minecraft:iron_ore',
  'minecraft:copper_ore',
  'minecraft:gold_ore',
  'mekanism:osmium_ore',
  'minecraft:redstone',
  'minecraft:coal',
  'mekanism:oxygen',
];

const DEFAULT_BASE_IMPORTS = [
  'minecraft:copper_ingot',
  'minecraft:iron_ingot',
  'minecraft:gold_ingot',
  'mekanism:ingot_osmium',
  'minecraft:redstone',
  'minecraft:coal',
  'mekanism:oxygen',
];

const BASE_INGOT_TARGETS = new Set([
  'minecraft:iron_ingot',
  'minecraft:copper_ingot',
  'minecraft:gold_ingot',
  'mekanism:ingot_osmium',
]);

function defaultImportsForTargets(targets: Record<string, number>): Record<string, number> {
  const targetIds = new Set(Object.keys(targets));
  const pool = [...targetIds].some(id => BASE_INGOT_TARGETS.has(id))
    ? DEFAULT_ORE_IMPORTS
    : DEFAULT_BASE_IMPORTS;
  const result: Record<string, number> = {};
  for (const id of pool) {
    if (!targetIds.has(id)) result[id] = 10_000;
  }
  return result;
}

function candidateId(candidate: ResolveCandidate | string | undefined): string | undefined {
  if (typeof candidate === 'string') return candidate.includes(':') ? candidate : undefined;
  if (!isRecord(candidate)) return undefined;
  for (const key of ['id', 'resource', 'item', 'target']) {
    const value = candidate[key];
    if (typeof value === 'string' && value.includes(':')) return value;
  }
  return undefined;
}

function plannerFailure(failure: PlannerFailure): SkillRunResult {
  return blocked(failure.error.code, failure.error.message, {
    code: failure.error.code,
    ...(failure.error.status === undefined ? {} : { status: failure.error.status }),
  });
}

function planNumber(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未知';
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/u, '');
}

function describeFix(fix: unknown): string {
  if (typeof fix === 'string') return fix;
  if (isRecord(fix)) {
    for (const key of ['message', 'summary', 'description', 'action', 'kind']) {
      if (typeof fix[key] === 'string') return fix[key] as string;
    }
  }
  try {
    return JSON.stringify(fix);
  } catch {
    return String(fix);
  }
}

function describeBuildHint(hint: unknown): string | undefined {
  if (typeof hint === 'string' && hint.trim()) return hint.trim();
  if (isRecord(hint)) {
    for (const key of ['blueprintId', 'blueprint_id', 'note', 'message']) {
      if (typeof hint[key] === 'string' && hint[key].trim()) return hint[key] as string;
    }
  }
  return undefined;
}

function summarize(plan: FactoryPlan, targets: Record<string, number>, liveSnapshotUsed: boolean): string {
  const targetText = Object.entries(targets).map(([id, rate]) => `${id} ${planNumber(rate)}/分钟`).join('、');
  const groups = Array.isArray(plan.groups) ? plan.groups : [];
  const groupText = groups.length
    ? groups.map(group => {
      const machine = typeof group.machine_type === 'string' ? group.machine_type : (typeof group.mode === 'string' ? group.mode : '机器');
      const count = planNumber(group.count);
      const added = planNumber(group.new_count ?? 0);
      const reused = planNumber(group.reuse ?? 0);
      return `${machine}×${count}（新建${added}/复用${reused}）`;
    }).join('、')
    : '无需机器';
  const power = isRecord(plan.power) ? plan.power : {};
  const powerText = `平均 ${planNumber(power.avg_load)} ${typeof power.bus === 'string' ? power.bus : 'J'}/t，`
    + `峰值 ${planNumber(power.peak_load)} ${typeof power.bus === 'string' ? power.bus : 'J'}/t`
    + (power.grid_max === null || power.grid_max === undefined ? '' : `，上限 ${planNumber(power.grid_max)}`);
  const solve = typeof plan.solve === 'string' ? plan.solve : 'UNKNOWN';
  const verify = typeof plan.verify === 'string' ? plan.verify : 'UNKNOWN';
  const stale = plan.stale === true ? '（快照已过期）' : '';
  const parts = [
    `目标 ${targetText || '未指定'}：求解 ${solve}，校验 ${verify}${stale}`,
    `机器 ${groupText}`,
    `功率 ${powerText}`,
  ];
  if (solve === 'INFEASIBLE') {
    const fixes = Array.isArray(plan.minimal_fixes) ? plan.minimal_fixes : [];
    parts.push(fixes.length
      ? `不可行，最小修复：${fixes.slice(0, 3).map(describeFix).join('；')}`
      : '不可行，规划器未给出最小修复建议');
  }
  const hint = describeBuildHint(plan.build_hint);
  if (hint) parts.push(`建议蓝图：${hint}`);
  if (!liveSnapshotUsed) parts.push('未使用实时桥接快照，按静态 Mekanism 1.21.1 快照计算');
  return parts.join('；') + '。';
}

async function exportLiveSnapshot(
  bridge: PlannerBridge | undefined,
  options: PlannerSkillOptions,
  radius: number,
  ctx: SkillContext,
): Promise<{ snapshot?: SnapshotExport; fallbackReason?: string }> {
  const supported = options.snapshotExport ?? Boolean(bridge?.exportSnapshot);
  if (!supported || typeof bridge?.exportSnapshot !== 'function') {
    return { fallbackReason: 'bridge snapshot.export unavailable' };
  }
  try {
    ctx.check();
    const raw = await bridge.exportSnapshot(radius, ctx.signal);
    ctx.check();
    const parsed = snapshotExportSchema.safeParse(raw);
    if (parsed.success) return { snapshot: parsed.data };
    return { fallbackReason: `invalid snapshot.export response: ${parsed.error.message.slice(0, 200)}` };
  } catch (error) {
    if (ctx.signal.aborted) ctx.check();
    return { fallbackReason: error instanceof Error ? error.message : String(error) };
  }
}

async function planFactory(
  p: PlanParams,
  ctx: SkillContext,
  bridge: PlannerBridge | undefined,
  planner: IndustrialPlannerClient,
  options: PlannerSkillOptions,
): Promise<SkillRunResult> {
  ctx.check();
  let resolvedRequest: Record<string, unknown> = {};
  let targets: Record<string, number> = {};
  if (looksLikeResourceId(p.target)) {
    targets = { [p.target]: p.perMinute };
  } else {
    const resolved = await planner.resolve({ text: p.target, snapshot: MEKANISM_STATIC_SNAPSHOT }, ctx.signal);
    ctx.check();
    if (!resolved.ok) return plannerFailure(resolved);
    const data = resolved.data;
    const singleCandidate = data.candidates?.length === 1 ? candidateId(data.candidates[0]) : undefined;
    if (data.status === 'ambiguous' && !singleCandidate) {
      const question = data.question ?? `目标“${p.target}”存在多个候选，请明确物品 ID。`;
      return blocked('AMBIGUOUS_TARGET', question, {
        target: p.target,
        status: data.status,
        candidates: data.candidates ?? [],
        question,
      });
    }
    if (data.status === 'unsupported') {
      const question = data.question ?? `规划器不支持目标“${p.target}”。`;
      return blocked('UNSUPPORTED_TARGET', question, {
        target: p.target,
        status: data.status,
        candidates: data.candidates ?? [],
        question,
      });
    }
    const request = isRecord(data.request) ? data.request : {};
    resolvedRequest = request;
    const requestedTarget = isRecord(request.target) ? request.target : undefined;
    if (requestedTarget) {
      for (const id of Object.keys(requestedTarget)) {
        if (looksLikeResourceId(id)) targets[id] = p.perMinute;
      }
    }
    if (!Object.keys(targets).length && singleCandidate) {
      targets[singleCandidate] = p.perMinute;
    }
    if (!Object.keys(targets).length) {
      const id = candidateId(data.candidates?.[0]);
      if (id) targets[id] = p.perMinute;
    }
    if (!Object.keys(targets).length) {
      return blocked('UNSUPPORTED_TARGET', `规划器未能把“${p.target}”解析为物品 ID`, {
        target: p.target,
        status: data.status,
        candidates: data.candidates ?? [],
      });
    }
  }

  const normalizedImports = p.importsMax
    ? Object.fromEntries(Object.entries(p.importsMax).map(([k, v]) => [normalizeImportId(k), v]))
    : (isRecord(resolvedRequest.imports_max) && Object.keys(resolvedRequest.imports_max).length > 0
      ? resolvedRequest.imports_max
      : defaultImportsForTargets(targets));

  const request: Record<string, unknown> = {
    ...resolvedRequest,
    schema: 'request.v1',
    snapshot: MEKANISM_STATIC_SNAPSHOT,
    snapshot_digest: null,
    mode: 'steady',
    verify_mode: 'practical',
    period_ticks: typeof resolvedRequest.period_ticks === 'number' ? resolvedRequest.period_ticks : 1200,
    target: targets,
    imports_max: normalizedImports,
    power: {
      bus: 'J',
      grid_max_per_tick: p.gridMaxJPerTick ?? 0,
      storage_allowed: true,
      storage_capacity: null,
      charge_max_per_tick: null,
      discharge_max_per_tick: null,
      allow_generators: p.allowGenerators,
    },
    allow_void: p.allowVoid,
    initial_inventory: isRecord(resolvedRequest.initial_inventory) ? resolvedRequest.initial_inventory : {},
    objectives: Array.isArray(resolvedRequest.objectives) ? resolvedRequest.objectives : ['new_machines', 'usable_storage'],
    reuse_assets: p.reuseExisting,
    assets_override: null,
    network_limits: null,
    warmup_ticks: typeof resolvedRequest.warmup_ticks === 'number' ? resolvedRequest.warmup_ticks : 1200,
    check_periods: typeof resolvedRequest.check_periods === 'number' ? resolvedRequest.check_periods : 10,
  };

  const live = await exportLiveSnapshot(bridge, options, p.scanRadius, ctx);
  ctx.check();
  const created = await planner.createPlan({
    request,
    verify: true,
    ...(live.snapshot ? { sim_bridge_export: live.snapshot } : {}),
  }, ctx.signal);
  ctx.check();
  if (!created.ok) return plannerFailure(created);

  const plan = created.data.plan;
  const liveSnapshotUsed = Boolean(live.snapshot);
  const summary = summarize(plan, targets, liveSnapshotUsed);
  const output = {
    plan,
    plan_id: created.data.plan_id ?? plan.plan_id,
    solve: plan.solve,
    verify: plan.verify,
    verify_mode: plan.verify_mode,
    stale: plan.stale,
    groups: plan.groups ?? [],
    power: plan.power ?? {},
    edges: plan.edges ?? [],
    minimal_fixes: plan.minimal_fixes ?? [],
    build_hint: plan.build_hint ?? null,
    summary,
    target: targets,
    perMinute: p.perMinute,
    snapshot: MEKANISM_STATIC_SNAPSHOT,
    liveSnapshotUsed,
    ...(live.snapshot ? {
      assets: live.snapshot.assets,
      configDigest: live.snapshot.configDigest,
    } : {}),
    ...(live.fallbackReason ? { snapshotFallbackReason: live.fallbackReason } : {}),
  };
  return { status: 'succeeded', output };
}

export function registerPlannerSkills(
  registry: SkillRegistry,
  bridge: PlannerBridge | undefined,
  mods: readonly string[],
  plannerClient: IndustrialPlannerClient | undefined,
  snapshotExportOrOptions: boolean | PlannerSkillOptions = {},
): SkillRegistry {
  if (!mods.includes('mekanism') || !plannerClient) return registry;
  const options: PlannerSkillOptions = typeof snapshotExportOrOptions === 'boolean'
    ? { snapshotExport: snapshotExportOrOptions }
    : snapshotExportOrOptions;
  registry.register({
    id: 'mek_plan_factory',
    description: '只读调用本地工业生产规划器：解析目标产物、产能与电网约束，必要时合并 SIM-Bridge 实时机器快照，输出机器新建/复用、功率、物流、不可行原因与最小修复及建议蓝图。',
    inputSchema: mekPlanFactoryParams,
    supportedVersions: ['1.21.1'],
    risk: 'low',
    requiredCapabilities: [],
    idempotent: true,
    run: (p, ctx) => planFactory(p, ctx, bridge, plannerClient, options),
  });
  return registry;
}

export const registerMekanismPlannerSkills = registerPlannerSkills;
