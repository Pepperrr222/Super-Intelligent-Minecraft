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
  type ModDbItem,
  type ModDbMachine,
  type ModDbRecipe,
  type ModDbSearchResponse,
  type PlannerFailure,
  type ResolveCandidate,
  type TradeoffOption,
  type TradeoffResponse,
} from '../planner-client.js';
import { mekPlanFactoryParams, mekPlanTradeoffParams, modLookupKnowledgeParams } from './mekanism-params.js';

export const MEKANISM_STATIC_SNAPSHOT = 'mekanism-1.21.1';

export type PlannerBridge = Partial<Pick<ModBridgeClient, 'exportSnapshot'>>;
export type PlannerSkillOptions = { snapshotExport?: boolean; currentPackDigest?: () => string | undefined };

type PlanParams = z.infer<typeof mekPlanFactoryParams>;
type TradeoffParams = z.infer<typeof mekPlanTradeoffParams>;
type LookupParams = z.infer<typeof modLookupKnowledgeParams>;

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

async function resolveTargetContext(
  target: string,
  ctx: SkillContext,
  planner: IndustrialPlannerClient,
): Promise<{ ok: true; ids: string[]; resolvedRequest: Record<string, unknown> } | { ok: false; result: SkillRunResult }> {
  if (looksLikeResourceId(target)) {
    return { ok: true, ids: [target], resolvedRequest: {} };
  }
  const resolved = await planner.resolve({ text: target, snapshot: MEKANISM_STATIC_SNAPSHOT }, ctx.signal);
  ctx.check();
  if (!resolved.ok) return { ok: false, result: plannerFailure(resolved) };
  const data = resolved.data;
  const singleCandidate = data.candidates?.length === 1 ? candidateId(data.candidates[0]) : undefined;
  if (data.status === 'ambiguous' && !singleCandidate) {
    const question = data.question ?? `目标“${target}”存在多个候选，请明确物品 ID。`;
    return {
      ok: false,
      result: blocked('AMBIGUOUS_TARGET', question, {
        target,
        status: data.status,
        candidates: data.candidates ?? [],
        question,
      }),
    };
  }
  if (data.status === 'unsupported') {
    const question = data.question ?? `规划器不支持目标“${target}”。`;
    return {
      ok: false,
      result: blocked('UNSUPPORTED_TARGET', question, {
        target,
        status: data.status,
        candidates: data.candidates ?? [],
        question,
      }),
    };
  }
  const resolvedRequest = isRecord(data.request) ? data.request : {};
  const ids: string[] = [];
  const requestedTarget = isRecord(resolvedRequest.target) ? resolvedRequest.target : undefined;
  if (requestedTarget) {
    for (const id of Object.keys(requestedTarget)) {
      if (looksLikeResourceId(id)) ids.push(id);
    }
  }
  if (!ids.length && singleCandidate) ids.push(singleCandidate);
  if (!ids.length) {
    const id = candidateId(data.candidates?.[0]);
    if (id) ids.push(id);
  }
  if (!ids.length) {
    return {
      ok: false,
      result: blocked('UNSUPPORTED_TARGET', `规划器未能把“${target}”解析为物品 ID`, {
        target,
        status: data.status,
        candidates: data.candidates ?? [],
      }),
    };
  }
  return { ok: true, ids: [...new Set(ids)], resolvedRequest };
}

function numberRecord(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).filter(([, entry]) => typeof entry === 'number' && Number.isFinite(entry));
  return entries.length ? Object.fromEntries(entries) as Record<string, number> : undefined;
}

function normalizeItemMap(values: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(values).map(([id, value]) => [normalizeImportId(id), value]));
}

async function planFactory(
  p: PlanParams,
  ctx: SkillContext,
  bridge: PlannerBridge | undefined,
  planner: IndustrialPlannerClient,
  options: PlannerSkillOptions,
): Promise<SkillRunResult> {
  ctx.check();
  const resolution = await resolveTargetContext(p.target, ctx, planner);
  if (!resolution.ok) return resolution.result;
  const { resolvedRequest } = resolution;
  const targets: Record<string, number> = Object.fromEntries(resolution.ids.map(id => [id, p.perMinute]));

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

function pickRecommendedOption(data: TradeoffResponse, frontier: TradeoffOption[]): TradeoffOption | null {
  if (isRecord(data.recommended)) return data.recommended as TradeoffOption;
  if (typeof data.recommended_id === 'string') {
    const match = frontier.find(option => option.option_id === data.recommended_id || option.plan_id === data.recommended_id);
    if (match) return match;
  }
  return frontier[0] ?? null;
}

function pickExtremeOption(
  frontier: TradeoffOption[],
  key: 'total_time_seconds' | 'total_material_cost',
): TradeoffOption | undefined {
  let best: TradeoffOption | undefined;
  let bestValue: number | undefined;
  for (const option of frontier) {
    const value = option[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (bestValue === undefined || value < bestValue) {
      best = option;
      bestValue = value;
    }
  }
  return best;
}

function optionName(option: TradeoffOption | null | undefined, fallback: string): string {
  const label = typeof option?.label === 'string' && option.label.trim() ? option.label.trim() : undefined;
  const id = typeof option?.option_id === 'string' ? option.option_id : undefined;
  if (label) return id ? `${label}（${id}）` : label;
  return id ?? fallback;
}

function describeOption(option: TradeoffOption): string {
  const total = typeof option.total_material_cost === 'number' ? option.total_material_cost : undefined;
  const capex = typeof option.capex_cost === 'number' ? option.capex_cost : undefined;
  const opex = typeof option.opex_cost === 'number' ? option.opex_cost : undefined;
  const material = total !== undefined || capex !== undefined || opex !== undefined
    ? `${total !== undefined ? planNumber(total) : '未知'}（建机 CapEx ${capex !== undefined ? planNumber(capex) : '未知'} + 原料 OpEx ${opex !== undefined ? planNumber(opex) : '未知'}）`
    : '未知';
  const machines = typeof option.machines_total === 'number'
    ? `${planNumber(option.machines_total)} 台（新建 ${planNumber(option.machines_new ?? 0)}/复用 ${planNumber(option.machines_reuse ?? 0)}）`
    : `新建 ${planNumber(option.machines_new ?? 0)}/复用 ${planNumber(option.machines_reuse ?? 0)}`;
  const time = option.total_time_seconds !== undefined ? `${planNumber(option.total_time_seconds)} 秒` : '未知';
  return `总耗时 ${time}，总耗材 ${material}，机器 ${machines}`;
}

function describeDiagnostic(entry: unknown): string {
  if (typeof entry === 'string') return entry;
  if (isRecord(entry)) {
    const code = typeof entry.code === 'string' ? entry.code : undefined;
    const detail = typeof entry.message === 'string' ? entry.message
      : typeof entry.summary === 'string' ? entry.summary : undefined;
    if (code && detail) return `${code}：${detail}`;
    if (code) return code;
    if (detail) return detail;
  }
  return describeFix(entry);
}

function visualizeLinks(option: TradeoffOption | null): Record<string, string> {
  const visualization = option && isRecord(option.visualization) ? option.visualization : undefined;
  const links = visualization && isRecord(visualization.links) ? visualization.links : undefined;
  if (!links) return {};
  return Object.fromEntries(Object.entries(links).filter(([, value]) => typeof value === 'string')) as Record<string, string>;
}

function summarizeTradeoff(
  data: TradeoffResponse,
  params: TradeoffParams,
  targetQuantity: Record<string, number>,
  recommended: TradeoffOption | null,
  frontier: TradeoffOption[],
  workbenchUrl: string,
  visualizationLinks: Record<string, string>,
  liveSnapshotUsed: boolean,
): string {
  const targetText = Object.entries(targetQuantity)
    .map(([id, quantity]) => `${id}×${planNumber(quantity)}`)
    .join('、');
  const mode = typeof data.mode === 'string' ? data.mode : params.mode;
  const preference = typeof data.preference === 'string' ? data.preference : params.preference;
  const solve = typeof data.solve === 'string' ? data.solve : 'UNKNOWN';
  const modeLabel = mode === 'bootstrap' ? '耦合自举' : '两阶段建厂';
  const parts = [`目标 ${targetText || '未指定'}（${modeLabel}，偏好 ${preference}）：求解 ${solve}`];

  if (recommended) {
    parts.push(`推荐 ${optionName(recommended, '推荐方案')}：${describeOption(recommended)}`);
  } else {
    parts.push('推荐方案：暂无可行方案');
  }
  const minMaterial = pickExtremeOption(frontier, 'total_material_cost');
  if (minMaterial) {
    parts.push(`前沿最省耗材 ${optionName(minMaterial, '最省耗材')}：${describeOption(minMaterial)}`);
  }
  const fastest = pickExtremeOption(frontier, 'total_time_seconds');
  if (fastest) {
    parts.push(`前沿极速完工 ${optionName(fastest, '极速完工')}：${describeOption(fastest)}`);
  }
  if (frontier.length) parts.push(`帕累托前沿共 ${frontier.length} 个方案`);

  const diagnostics = Array.isArray(data.diagnostics) ? data.diagnostics : [];
  const fixes = Array.isArray(data.minimal_fixes) ? data.minimal_fixes : [];
  const diagnosticText = diagnostics.map(describeDiagnostic).filter(Boolean).join('；');
  const diagnosticCodes = diagnostics
    .map(entry => isRecord(entry) && typeof entry.code === 'string' ? entry.code : '')
    .filter(Boolean);
  const deadlockHint = diagnosticCodes.some(code => /BOOTSTRAP|DEADLOCK|CYCLE|COUPLING/u.test(code));
  const coupling = isRecord(data.coupling_analysis) ? data.coupling_analysis : undefined;
  const hasCoupling = Boolean(coupling && (
    coupling.has_cycles === true
    || coupling.bootstrap_required === true
    || (Array.isArray(coupling.notes) && coupling.notes.length > 0)
    || (Array.isArray(coupling.sccs) && coupling.sccs.some(() => true))
  ));
  if (hasCoupling || deadlockHint) {
    const details: string[] = [];
    if (coupling) {
      if (coupling.has_cycles === true) details.push('存在耦合环');
      if (coupling.bootstrap_required === true) details.push('需要冷启动自举');
      if (Array.isArray(coupling.sccs) && coupling.sccs.length) details.push(`${coupling.sccs.length} 个强连通分量`);
      const notes = Array.isArray(coupling.notes)
        ? coupling.notes.filter((note): note is string => typeof note === 'string')
        : [];
      details.push(...notes);
    }
    if (!details.length && diagnosticText) details.push(diagnosticText);
    parts.push(`耦合分析（coupling_analysis）：${details.filter(Boolean).join('；') || '检测到耦合环或死锁风险'}`);
  }

  if (solve === 'INFEASIBLE') {
    const budgets: string[] = [];
    if (typeof params.timeBudgetSeconds === 'number') budgets.push(`时间预算 ${planNumber(params.timeBudgetSeconds)} 秒`);
    if (typeof params.materialBudget === 'number') budgets.push(`材料预算 ${planNumber(params.materialBudget)}`);
    parts.push(budgets.length ? `不可行：在${budgets.join('、')}下无可行方案` : '求解不可行：当前约束下无可行方案');
  }
  if (diagnosticText) parts.push(`诊断：${diagnosticText}`);
  if (fixes.length) {
    parts.push(`最小修复（minimal_fixes）：${fixes.slice(0, 4).map(describeFix).join('；')}`);
  }
  parts.push(`本地可视化工作台：${workbenchUrl}`);
  if (visualizationLinks.mermaid_live) {
    parts.push(`Mermaid 实时预览：${visualizationLinks.mermaid_live}`);
  }
  if (!liveSnapshotUsed) parts.push('未使用实时桥接快照，按静态 Mekanism 1.21.1 快照计算');
  return parts.join('；') + '。';
}

async function planTradeoff(
  p: TradeoffParams,
  ctx: SkillContext,
  bridge: PlannerBridge | undefined,
  planner: IndustrialPlannerClient,
  options: PlannerSkillOptions,
): Promise<SkillRunResult> {
  ctx.check();
  const resolution = await resolveTargetContext(p.target, ctx, planner);
  if (!resolution.ok) return resolution.result;
  const { resolvedRequest } = resolution;
  const targetQuantity: Record<string, number> = Object.fromEntries(
    resolution.ids.map(id => [id, p.totalQuantity]),
  );
  const importsMax = p.importsMax
    ? normalizeItemMap(p.importsMax)
    : (() => {
      const fromRequest = numberRecord(resolvedRequest.imports_max);
      return fromRequest && Object.keys(fromRequest).length
        ? normalizeItemMap(fromRequest)
        : defaultImportsForTargets(targetQuantity);
    })();
  const initialInventory = p.initialInventory
    ? normalizeItemMap(p.initialInventory)
    : normalizeItemMap(numberRecord(resolvedRequest.initial_inventory) ?? {});

  const request: Record<string, unknown> = {
    schema: 'tradeoff.request.v1',
    snapshot: MEKANISM_STATIC_SNAPSHOT,
    mode: p.mode,
    target_quantity: targetQuantity,
    imports_max: importsMax,
    initial_inventory: initialInventory,
    power: {
      bus: 'J',
      grid_max_per_tick: p.gridMaxJPerTick ?? 0,
      storage_allowed: false,
      allow_generators: p.allowGenerators,
    },
    preference: p.preference,
    time_budget_seconds: p.timeBudgetSeconds ?? null,
    material_budget: p.materialBudget ?? null,
    pareto_points: 5,
    stages: 6,
    reuse_assets: p.reuseExisting,
    assets_override: null,
    allow_upgrades: p.allowUpgrades,
    allow_void: false,
    resource_weights: null,
  };

  const live = await exportLiveSnapshot(bridge, options, p.scanRadius, ctx);
  ctx.check();
  const created = await planner.createTradeoff({
    request,
    include_visualization: true,
    ...(live.snapshot ? { sim_bridge_export: live.snapshot } : {}),
  }, ctx.signal);
  ctx.check();
  if (!created.ok) return plannerFailure(created);

  const data = created.data;
  const frontier = Array.isArray(data.pareto_frontier) ? data.pareto_frontier : [];
  const recommended = pickRecommendedOption(data, frontier);
  const recommendedId = typeof data.recommended_id === 'string'
    ? data.recommended_id
    : (recommended?.option_id ?? null);
  const workbenchUrl = planner.baseUrl;
  const visualizationLinks = visualizeLinks(recommended);
  const liveSnapshotUsed = Boolean(live.snapshot);
  const summary = summarizeTradeoff(
    data, p, targetQuantity, recommended, frontier, workbenchUrl, visualizationLinks, liveSnapshotUsed,
  );
  const output = {
    tradeoff_id: data.tradeoff_id ?? null,
    mode: typeof data.mode === 'string' ? data.mode : p.mode,
    snapshot: typeof data.snapshot === 'string' ? data.snapshot : MEKANISM_STATIC_SNAPSHOT,
    snapshot_digest: data.snapshot_digest ?? null,
    solve: typeof data.solve === 'string' ? data.solve : 'UNKNOWN',
    preference: typeof data.preference === 'string' ? data.preference : p.preference,
    recommended_id: recommendedId,
    recommended,
    pareto_frontier: frontier,
    dominated_count: typeof data.dominated_count === 'number' ? data.dominated_count : 0,
    coupling_analysis: data.coupling_analysis ?? null,
    minimal_fixes: Array.isArray(data.minimal_fixes) ? data.minimal_fixes : [],
    diagnostics: Array.isArray(data.diagnostics) ? data.diagnostics : [],
    workbenchUrl,
    visualizationLinks,
    visualization: recommended?.visualization ?? null,
    summary,
    target: targetQuantity,
    requestedTarget: p.target,
    totalQuantity: p.totalQuantity,
    liveSnapshotUsed,
    ...(live.snapshot ? {
      assets: live.snapshot.assets,
      configDigest: live.snapshot.configDigest,
    } : {}),
    ...(live.fallbackReason ? { snapshotFallbackReason: live.fallbackReason } : {}),
  };
  return { status: 'succeeded', output };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asStringList(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map(entry => entry.trim());
}

function itemLabel(item: ModDbItem): string {
  const zh = asString(item.zhCn);
  const en = asString(item.enUs);
  const id = asString(item.id) ?? '未知物品';
  if (zh && en && zh !== en) return `${zh}（${en}，${id}）`;
  if (zh) return `${zh}（${id}）`;
  if (en) return `${en}（${id}）`;
  return id;
}

function itemTips(item: ModDbItem): string[] {
  return [...new Set([
    ...asStringList(item.tooltip),
    ...asStringList(item.jeiInfo),
    ...asStringList(item.ponderText),
  ])].slice(0, 6);
}

const ID_LIKE = /^#?[a-z0-9_.-]+:[a-z0-9_./-]+$/u;

function collectRecipeRefs(
  data: unknown,
  inputs: Set<string>,
  outputs: Set<string>,
  depth = 0,
  bucket: 'input' | 'output' = 'input',
) {
  if (depth > 5 || inputs.size + outputs.size >= 48) return;
  if (typeof data === 'string') {
    if (ID_LIKE.test(data)) (bucket === 'output' ? outputs : inputs).add(data);
    return;
  }
  if (Array.isArray(data)) {
    for (const entry of data) collectRecipeRefs(entry, inputs, outputs, depth + 1, bucket);
    return;
  }
  if (!isRecord(data)) return;
  for (const [key, value] of Object.entries(data)) {
    const lower = key.toLowerCase();
    let next = bucket;
    if (/(output|result|product|yield)/u.test(lower)) next = 'output';
    else if (/(input|ingredient|consume|require|tag|key)/u.test(lower)) next = 'input';
    if (ID_LIKE.test(key) && !key.startsWith('#')) {
      (next === 'output' ? outputs : inputs).add(key);
      continue;
    }
    collectRecipeRefs(value, inputs, outputs, depth + 1, next);
  }
}

function describeRecipe(recipe: ModDbRecipe): string {
  const id = asString(recipe.id) ?? '未知配方';
  const type = asString(recipe.type) ?? '未知类型';
  const inputs = new Set<string>();
  const outputs = new Set<string>();
  collectRecipeRefs(recipe.data, inputs, outputs);
  const inputText = inputs.size ? [...inputs].slice(0, 6).join('、') : '未知';
  const outputText = outputs.size ? [...outputs].slice(0, 6).join('、') : '未知';
  return `配方 ${id}（${type}）：输入/原料 ${inputText} -> 产出 ${outputText}`;
}

function describeMachine(machine: ModDbMachine): string {
  const type = asString(machine.recipeType) ?? '未知类型';
  const title = asString(machine.title) ?? type;
  const catalysts = asStringList(machine.catalysts);
  const items = Array.isArray(machine.items) ? machine.items : [];
  const catalystText = catalysts.length ? catalysts.slice(0, 6).join('、') : '无';
  const parts = [`机器/配方类型 ${title}（${type}）：催化剂 ${catalystText}`];
  const tips = new Set<string>();
  for (const item of items) {
    const label = itemLabel(item);
    for (const tip of itemTips(item)) tips.add(`${label}：${tip}`);
  }
  for (const tip of [
    ...asStringList(machine.tooltip),
    ...asStringList(machine.jeiInfo),
    ...asStringList(machine.ponderText),
  ]) tips.add(tip);
  if (tips.size) {
    parts.push(`JEI/Ponder/用法提示：${[...tips].slice(0, 4).join('；')}`);
  } else {
    parts.push('JEI/Ponder/用法提示：暂无，可用 machine.inspect/machine.configure 查看端口与侧向配置');
  }
  return parts.join('，');
}

function summarizeLookup(params: LookupParams, data: ModDbSearchResponse): string {
  const kindLabel = { all: '全部', item: '物品', recipe: '配方', machine: '机器' }[params.kind];
  const sections: string[] = [];
  if (data.items.length) {
    const texts = data.items.map(item => {
      const tags = asStringList(item.tags);
      const tips = itemTips(item);
      const tagText = tags.length ? ` 标签 ${tags.slice(0, 4).join('、')}` : '';
      const tipText = tips.length ? ` 提示：${tips.slice(0, 2).join('；')}` : '';
      return `${itemLabel(item)}${tagText}${tipText}`;
    });
    sections.push(`物品（${data.items.length}）：${texts.slice(0, 4).join('；')}${texts.length > 4 ? ' 等' : ''}`);
  }
  if (data.recipes.length) {
    const texts = data.recipes.map(describeRecipe);
    sections.push(`配方链路（${data.recipes.length}）：${texts.slice(0, 3).join('；')}${texts.length > 3 ? ' 等' : ''}`);
  }
  if (data.machines.length) {
    const texts = data.machines.map(describeMachine);
    sections.push(`机器（${data.machines.length}）：${texts.slice(0, 3).join('；')}${texts.length > 3 ? ' 等' : ''}`);
  }
  const pack = data.pack_digest ? `，pack=${data.pack_digest}` : '';
  if (!sections.length) {
    return `ModDB 未找到与“${params.query}”匹配的${kindLabel}条目（kind=${params.kind}${pack}）。`;
  }
  return `ModDB 检索“${params.query}”（${kindLabel}${pack}）：${sections.join('。')}。`;
}

async function planModLookup(
  p: LookupParams,
  ctx: SkillContext,
  planner: IndustrialPlannerClient,
  defaultPackDigest?: string,
): Promise<SkillRunResult> {
  ctx.check();
  const digest = p.packDigest ?? defaultPackDigest;
  const found = await planner.searchModDb({
    q: p.query,
    kind: p.kind,
    limit: p.limit,
    ...(digest ? { pack_digest: digest } : {}),
  }, ctx.signal);
  ctx.check();
  if (!found.ok) return plannerFailure(found);
  const data = found.data;
  const entries = [
    ...data.items.map(item => ({
      kind: 'item' as const,
      id: asString(item.id) ?? null,
      name: itemLabel(item),
      modId: asString(item.modId) ?? null,
      tags: asStringList(item.tags),
      zhCn: asString(item.zhCn) ?? null,
      enUs: asString(item.enUs) ?? null,
      tips: itemTips(item),
      raw: item,
    })),
    ...data.recipes.map(recipe => ({
      kind: 'recipe' as const,
      id: asString(recipe.id) ?? null,
      type: asString(recipe.type) ?? null,
      modId: asString(recipe.modId) ?? null,
      description: describeRecipe(recipe),
      raw: recipe,
    })),
    ...data.machines.map(machine => ({
      kind: 'machine' as const,
      recipeType: asString(machine.recipeType) ?? null,
      title: asString(machine.title) ?? null,
      catalysts: asStringList(machine.catalysts),
      tips: (Array.isArray(machine.items) ? machine.items : []).flatMap(item => itemTips(item)),
      description: describeMachine(machine),
      raw: machine,
    })),
  ];
  const summary = summarizeLookup(p, data);
  return {
    status: 'succeeded',
    output: {
      query: data.query,
      kind: p.kind,
      limit: p.limit,
      pack_digest: data.pack_digest,
      packDigest: data.pack_digest,
      requestedPackDigest: p.packDigest ?? null,
      items: data.items,
      recipes: data.recipes,
      machines: data.machines,
      entries,
      total: entries.length,
      summary,
    },
  };
}

export function registerPlannerSkills(
  registry: SkillRegistry,
  bridge: PlannerBridge | undefined,
  mods: readonly string[],
  plannerClient: IndustrialPlannerClient | undefined,
  snapshotExportOrOptions: boolean | PlannerSkillOptions = {},
): SkillRegistry {
  if (!plannerClient) return registry;
  const options: PlannerSkillOptions = typeof snapshotExportOrOptions === 'boolean'
    ? { snapshotExport: snapshotExportOrOptions }
    : snapshotExportOrOptions;
  if (!registry.get('mod_lookup_knowledge')) {
    registry.register({
      id: 'mod_lookup_knowledge',
      description: '只读查询本地规划器 ModDB 动态模组百科：按中英文名、物品/配方/机器 ID、Tag、JEI/Ponder 用法检索已入库模组，返回结构化条目与精炼中文知识摘要。',
      inputSchema: modLookupKnowledgeParams,
      supportedVersions: ['1.21.1'],
      risk: 'low',
      requiredCapabilities: [],
      idempotent: true,
      run: (p, ctx) => planModLookup(p, ctx, plannerClient, options.currentPackDigest?.()),
    });
  }
  if (!mods.includes('mekanism')) return registry;
  if (!registry.get('mek_plan_factory')) registry.register({
    id: 'mek_plan_factory',
    description: '只读调用本地工业生产规划器：解析目标产物、产能与电网约束，必要时合并 SIM-Bridge 实时机器快照，输出机器新建/复用、功率、物流、不可行原因与最小修复及建议蓝图。',
    inputSchema: mekPlanFactoryParams,
    supportedVersions: ['1.21.1'],
    risk: 'low',
    requiredCapabilities: [],
    idempotent: true,
    run: (p, ctx) => planFactory(p, ctx, bridge, plannerClient, options),
  });
  if (!registry.get('mek_plan_tradeoff')) registry.register({
    id: 'mek_plan_tradeoff',
    description: '只读调用本地工业生产规划器进行耗时–耗材帕累托权衡与耦合自举规划：比较建机 CapEx、原料 OpEx、总耗时与机器数，支持两阶段建厂与耦合环防死锁，输出前沿方案、最小修复与可视化链接。',
    inputSchema: mekPlanTradeoffParams,
    supportedVersions: ['1.21.1'],
    risk: 'low',
    requiredCapabilities: [],
    idempotent: true,
    run: (p, ctx) => planTradeoff(p, ctx, bridge, plannerClient, options),
  });
  return registry;
}

export const registerMekanismPlannerSkills = registerPlannerSkills;
