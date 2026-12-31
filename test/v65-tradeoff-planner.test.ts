import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { brainPromptManifest } from '../src/agent-brain.js';
import { SkillRegistry, SkillRunner, type SkillContext } from '../src/skill-runtime.js';
import type { SnapshotExport } from '../src/modding/bridge-protocol.js';
import { IndustrialPlannerClient } from '../src/modding/planner-client.js';
import { registerPlannerSkills } from '../src/modding/skills/mekanism-planner.js';

const EXPECTED_PROMPT_HASH = 'b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505';

const liveSnapshot: SnapshotExport = {
  schema: 'sim-snapshot-export.v1',
  mcVersion: '1.21.1',
  loader: 'neoforge',
  loadedMods: ['mekanism'],
  dimension: 'minecraft:overworld',
  gameTime: 4321,
  configDigest: 'b'.repeat(64),
  mekanism: {
    energyUnit: 'J',
    feToJRatio: 2.5,
    machineUsageJPerTick: { 'mekanism:metallurgic_infuser': 10 },
    machineStorageJ: { 'mekanism:metallurgic_infuser': 20000 },
    generatorsJPerTick: {},
    transmitters: {},
  },
  assets: [{
    assetId: 'mekanism:metallurgic_infuser@0,64,0',
    machineType: 'mekanism:metallurgic_infuser',
    position: { x: 0, y: 64, z: 0 },
    dimension: 'minecraft:overworld',
    active: false,
    idleFraction: 1,
    energy: { stored: 3000, capacity: 20000, unit: 'J' },
  }],
};

type RecordedRequest = { method: string; url: string; body: any };
type MockResponse = { status?: number; body: unknown };

async function startPlanner(handler: (url: string, body: any) => MockResponse) {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let body: any;
      if (raw) {
        try { body = JSON.parse(raw); } catch { body = raw; }
      }
      requests.push({ method: req.method ?? '', url: req.url ?? '', body });
      const response = handler(req.url ?? '', body);
      res.writeHead(response.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(response.body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('mock planner has no port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

function makeContext(signal = new AbortController().signal): SkillContext {
  return {
    signal,
    progress: [],
    evidence: [],
    check() { signal.throwIfAborted(); },
    query() { return {}; },
    async execute() { throw new Error('mek_plan_tradeoff must not execute actions'); },
    report() {},
  } as unknown as SkillContext;
}

function option(id: string, label: string, total: number, capex: number, opex: number, machines: { total: number; added: number; reused: number }, seconds: number) {
  return {
    option_id: id,
    label,
    plan_id: `plan-${id}`,
    total_time_seconds: seconds,
    build_time_seconds: Math.round(seconds * 0.4),
    warmup_time_seconds: Math.round(seconds * 0.1),
    production_time_seconds: Math.round(seconds * 0.5),
    total_material_cost: total,
    capex_cost: capex,
    opex_cost: opex,
    rate_per_minute: 18,
    machines_total: machines.total,
    machines_new: machines.added,
    machines_reuse: machines.reused,
    avg_power: 40,
    peak_power: 50,
    verify: 'PASS',
    sccs: [],
    stages: [],
    plan: { schema: 'plan.v1', plan_id: `plan-${id}`, solve: 'SAT' },
    visualization: id === 'opt-balanced'
      ? { links: { mermaid_live: 'https://mermaid.live/edit#mock-balanced', graph: '/mock-balanced.svg' } }
      : undefined,
  };
}

test('V6.5 two_phase 返回多点帕累托前沿，按偏好选推荐，汇总 CapEx/OpEx 并合并实时快照', async () => {
  const fast = option('opt-fast', '极速完工', 9800, 7600, 2200, { total: 8, added: 6, reused: 2 }, 300);
  const balanced = option('opt-balanced', '均衡方案', 7000, 4600, 2400, { total: 6, added: 4, reused: 2 }, 480);
  const cheap = option('opt-cheap', '最省耗材', 5200, 2400, 2800, { total: 4, added: 2, reused: 2 }, 900);

  const planner = await startPlanner((url, body) => {
    if (url !== '/v1/tradeoff') return { status: 404, body: { error: 'not found' } };
    return {
      body: {
        schema: 'tradeoff.v1',
        tradeoff_id: 'tradeoff-1',
        mode: 'two_phase',
        snapshot: body.request.snapshot,
        snapshot_digest: body.sim_bridge_export?.configDigest ?? null,
        solve: 'SAT',
        preference: body.request.preference,
        recommended_id: balanced.option_id,
        recommended: balanced,
        pareto_frontier: [fast, balanced, cheap],
        dominated_count: 4,
        coupling_analysis: { has_cycles: false, sccs: [], bootstrap_required: false, notes: [] },
        minimal_fixes: [],
        diagnostics: [],
      },
    };
  });
  try {
    const bridgeCalls: Array<number | undefined> = [];
    const registry = new SkillRegistry();
    registerPlannerSkills(registry, {
      exportSnapshot: async (radius) => {
        bridgeCalls.push(radius);
        return liveSnapshot;
      },
    }, ['mekanism'], new IndustrialPlannerClient({ baseUrl: planner.url, timeoutMs: 2000 }), {
      snapshotExport: true,
    });

    const result = await new SkillRunner(registry).run('mek_plan_tradeoff', {
      target: 'mekanism:alloy_infused',
      totalQuantity: 180,
      mode: 'two_phase',
      preference: 'balanced',
      importsMax: { iron_ingot: 5000, 'minecraft:coal': 2000 },
      initialInventory: { 'mekanism:alloy_infused': 10 },
      scanRadius: 16,
    }, makeContext());
    assert.equal(result.status, 'succeeded', result.error?.message ?? '');
    const output = result.output as any;
    assert.equal(output.tradeoff_id, 'tradeoff-1');
    assert.equal(output.mode, 'two_phase');
    assert.equal(output.solve, 'SAT');
    assert.equal(output.preference, 'balanced');
    assert.equal(output.recommended_id, 'opt-balanced');
    assert.equal(output.recommended.option_id, 'opt-balanced');
    assert.equal(output.pareto_frontier.length, 3);
    assert.equal(output.dominated_count, 4);
    assert.equal(output.workbenchUrl, planner.url);
    assert.equal(output.visualizationLinks.mermaid_live, 'https://mermaid.live/edit#mock-balanced');
    assert.equal(output.liveSnapshotUsed, true);
    assert.equal(output.snapshot_digest, liveSnapshot.configDigest);
    assert.deepEqual(output.assets, liveSnapshot.assets);
    assert.deepEqual(output.target, { 'mekanism:alloy_infused': 180 });
    assert.equal(output.totalQuantity, 180);

    assert.match(output.summary, /mekanism:alloy_infused×180/u);
    assert.match(output.summary, /两阶段建厂/u);
    assert.match(output.summary, /推荐 均衡方案（opt-balanced）/u);
    assert.match(output.summary, /建机 CapEx 4600 \+ 原料 OpEx 2400/u);
    assert.match(output.summary, /前沿最省耗材 最省耗材（opt-cheap）/u);
    assert.match(output.summary, /前沿极速完工 极速完工（opt-fast）/u);
    assert.match(output.summary, /帕累托前沿共 3 个方案/u);
    assert.match(output.summary, new RegExp(planner.url.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'));
    assert.match(output.summary, /Mermaid 实时预览：https:\/\/mermaid\.live/u);

    assert.deepEqual(bridgeCalls, [16]);
    assert.equal(planner.requests.length, 1);
    const request = planner.requests[0]!;
    assert.equal(request.method, 'POST');
    assert.equal(request.body.include_visualization, true);
    assert.deepEqual(request.body.sim_bridge_export, liveSnapshot);
    assert.equal(request.body.request.schema, 'tradeoff.request.v1');
    assert.equal(request.body.request.mode, 'two_phase');
    assert.deepEqual(request.body.request.target_quantity, { 'mekanism:alloy_infused': 180 });
    assert.deepEqual(request.body.request.imports_max, { 'minecraft:iron_ingot': 5000, 'minecraft:coal': 2000 });
    assert.deepEqual(request.body.request.initial_inventory, { 'mekanism:alloy_infused': 10 });
    assert.equal(request.body.request.preference, 'balanced');
    assert.equal(request.body.request.pareto_points, 5);
    assert.equal(request.body.request.stages, 6);
    assert.equal(request.body.request.reuse_assets, true);
    assert.equal(request.body.request.allow_upgrades, true);
    assert.equal(request.body.request.allow_void, false);
    assert.equal(request.body.request.power.bus, 'J');
    assert.equal(request.body.request.power.storage_allowed, false);
    assert.equal(request.body.request.power.allow_generators, true);
  } finally {
    await planner.close();
  }
});

test('V6.5 默认 imports/initialInventory 与预算参数透传到 /v1/tradeoff', async () => {
  const planner = await startPlanner((url, body) => {
    if (url !== '/v1/tradeoff') return { status: 404, body: { error: 'not found' } };
    return {
      body: {
        schema: 'tradeoff.v1',
        tradeoff_id: 'tradeoff-2',
        mode: body.request.mode,
        snapshot: 'mekanism-1.21.1',
        solve: 'SAT',
        preference: body.request.preference,
        recommended_id: null,
        recommended: null,
        pareto_frontier: [],
        diagnostics: [],
        minimal_fixes: [],
      },
    };
  });
  try {
    const registry = new SkillRegistry();
    registerPlannerSkills(registry, undefined, ['mekanism'], new IndustrialPlannerClient({
      baseUrl: planner.url,
      timeoutMs: 2000,
    }));
    const result = await new SkillRunner(registry).run('mek_plan_tradeoff', {
      target: 'mekanism:alloy_infused',
      totalQuantity: 90,
      mode: 'bootstrap',
      preference: 'min_time',
      timeBudgetSeconds: 600,
      materialBudget: 4200,
      gridMaxJPerTick: 80,
      allowGenerators: false,
      allowUpgrades: false,
      reuseExisting: false,
    }, makeContext());
    assert.equal(result.status, 'succeeded', result.error?.message ?? '');
    const output = result.output as any;
    assert.equal(output.liveSnapshotUsed, false);
    assert.match(String(output.snapshotFallbackReason), /snapshot\.export unavailable/u);
    assert.match(output.summary, /耦合自举/u);
    assert.match(output.summary, /偏好 min_time/u);
    assert.match(output.summary, /静态 Mekanism 1.21\.1/u);

    const request = planner.requests[0]!.body.request;
    assert.equal(request.mode, 'bootstrap');
    assert.equal(request.preference, 'min_time');
    assert.equal(request.time_budget_seconds, 600);
    assert.equal(request.material_budget, 4200);
    assert.equal(request.power.grid_max_per_tick, 80);
    assert.equal(request.power.allow_generators, false);
    assert.equal(request.allow_upgrades, false);
    assert.equal(request.reuse_assets, false);
    assert.deepEqual(request.initial_inventory, {});
    assert.equal(request.imports_max['minecraft:copper_ingot'], 10_000);
    assert.equal(request.imports_max['mekanism:oxygen'], 10_000);
    assert.equal(request.imports_max['mekanism:alloy_infused'], undefined);
  } finally {
    await planner.close();
  }
});

test('V6.5 中文目标“铁”有歧义时返回 AMBIGUOUS_TARGET，不调用 /v1/tradeoff', async () => {
  const candidates = [
    { id: 'minecraft:iron_ingot', name: '铁锭' },
    { id: 'mekanism:ingot_steel', name: '钢锭' },
  ];
  const planner = await startPlanner((url) => {
    if (url === '/v1/resolve') {
      return {
        body: {
          status: 'ambiguous',
          candidates,
          question: '“铁”可能指铁锭或钢锭，请指定准确物品 ID。',
          request: null,
          defaults_applied: {},
        },
      };
    }
    return { status: 404, body: { error: 'unexpected request' } };
  });
  try {
    let bridgeCalls = 0;
    const registry = new SkillRegistry();
    registerPlannerSkills(registry, {
      exportSnapshot: async () => { bridgeCalls++; return liveSnapshot; },
    }, ['mekanism'], new IndustrialPlannerClient({ baseUrl: planner.url, timeoutMs: 2000 }), { snapshotExport: true });

    const result = await new SkillRunner(registry).run('mek_plan_tradeoff', {
      target: '铁',
      totalQuantity: 180,
    }, makeContext());
    assert.equal(result.status, 'blocked');
    assert.equal(result.reason, 'AMBIGUOUS_TARGET');
    assert.equal(result.error?.code, 'AMBIGUOUS_TARGET');
    const output = result.output as any;
    assert.deepEqual(output.candidates, candidates);
    assert.match(output.question, /铁锭/u);
    assert.equal(planner.requests.length, 1);
    assert.equal(planner.requests[0]!.url, '/v1/resolve');
    assert.equal(planner.requests[0]!.body.text, '铁');
    assert.equal(planner.requests.some(request => request.url === '/v1/tradeoff'), false);
    assert.equal(bridgeCalls, 0);
  } finally {
    await planner.close();
  }
});

test('V6.5 bootstrap 耦合死锁返回 INFEASIBLE + BOOTSTRAP_DEADLOCK + minimal_fixes 与预算摘要', async () => {
  const fixes = [
    { kind: 'seed_material', message: '先手动提供 16 个 mekanism:alloy_infused 作为冷启动种子' },
    { kind: 'relax_budget', message: '或将材料预算提高到至少 6400' },
  ];
  const coupling = {
    has_cycles: true,
    sccs: [['mekanism:alloy_infused', 'mekanism:enriched_iron']],
    bootstrap_required: true,
    notes: ['灌注合金产线依赖合金自身，需要先提供种子材料才能自举'],
  };
  const planner = await startPlanner((url, body) => {
    if (url !== '/v1/tradeoff') return { status: 404, body: { error: 'not found' } };
    return {
      body: {
        schema: 'tradeoff.v1',
        tradeoff_id: 'tradeoff-deadlock',
        mode: body.request.mode,
        snapshot: 'mekanism-1.21.1',
        snapshot_digest: null,
        solve: 'INFEASIBLE',
        preference: body.request.preference,
        recommended_id: null,
        recommended: null,
        pareto_frontier: [],
        dominated_count: 0,
        coupling_analysis: coupling,
        minimal_fixes: fixes,
        diagnostics: [{
          code: 'BOOTSTRAP_DEADLOCK',
          severity: 'error',
          message: '耦合环缺少可用初始库存，所有阶段均无法启动',
        }],
      },
    };
  });
  try {
    const registry = new SkillRegistry();
    registerPlannerSkills(registry, undefined, ['mekanism'], new IndustrialPlannerClient({
      baseUrl: planner.url,
      timeoutMs: 2000,
    }));
    const result = await new SkillRunner(registry).run('mek_plan_tradeoff', {
      target: 'mekanism:alloy_infused',
      totalQuantity: 180,
      mode: 'bootstrap',
      preference: 'min_material',
      timeBudgetSeconds: 900,
      materialBudget: 3000,
    }, makeContext());
    assert.equal(result.status, 'succeeded', result.error?.message ?? '');
    const output = result.output as any;
    assert.equal(output.mode, 'bootstrap');
    assert.equal(output.solve, 'INFEASIBLE');
    assert.equal(output.recommended, null);
    assert.deepEqual(output.coupling_analysis, coupling);
    assert.deepEqual(output.minimal_fixes, fixes);
    assert.equal(output.diagnostics[0].code, 'BOOTSTRAP_DEADLOCK');
    assert.deepEqual(output.pareto_frontier, []);

    assert.match(output.summary, /耦合自举/u);
    assert.match(output.summary, /求解 INFEASIBLE/u);
    assert.match(output.summary, /推荐方案：暂无可行方案/u);
    assert.match(output.summary, /耦合分析（coupling_analysis）/u);
    assert.match(output.summary, /存在耦合环/u);
    assert.match(output.summary, /需要冷启动自举/u);
    assert.match(output.summary, /BOOTSTRAP_DEADLOCK/u);
    assert.match(output.summary, /时间预算 900 秒/u);
    assert.match(output.summary, /材料预算 3000/u);
    assert.match(output.summary, /最小修复（minimal_fixes）/u);
    assert.match(output.summary, /冷启动种子/u);
    assert.match(output.summary, /本地可视化工作台/u);

    assert.equal(planner.requests.length, 1);
    assert.equal(planner.requests[0]!.body.request.mode, 'bootstrap');
    assert.equal(planner.requests[0]!.body.request.time_budget_seconds, 900);
    assert.equal(planner.requests[0]!.body.request.material_budget, 3000);
  } finally {
    await planner.close();
  }
});

test('V6.5 规划器离线返回 PLANNER_UNAVAILABLE，未配置规划器或未加载 Mekanism 时不挂载', async () => {
  const offline = await startPlanner(() => ({ body: { ok: true } }));
  const deadUrl = offline.url;
  await offline.close();

  const registry = new SkillRegistry();
  registerPlannerSkills(registry, undefined, ['mekanism'], new IndustrialPlannerClient({
    baseUrl: deadUrl,
    timeoutMs: 500,
  }));
  const skill = registry.get('mek_plan_tradeoff');
  assert.equal(skill?.risk, 'low');
  assert.equal(skill?.idempotent, true);
  const result = await new SkillRunner(registry).run('mek_plan_tradeoff', {
    target: 'mekanism:alloy_infused',
    totalQuantity: 180,
  }, makeContext());
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'PLANNER_UNAVAILABLE');
  assert.equal(result.error?.code, 'PLANNER_UNAVAILABLE');

  const withoutPlanner = new SkillRegistry();
  registerPlannerSkills(withoutPlanner, undefined, ['mekanism'], undefined);
  assert.equal(withoutPlanner.get('mek_plan_tradeoff'), undefined);
  assert.equal(withoutPlanner.get('mek_plan_factory'), undefined);

  const withoutMekanism = new SkillRegistry();
  registerPlannerSkills(withoutMekanism, undefined, ['minecraft'], new IndustrialPlannerClient({
    baseUrl: 'http://127.0.0.1:1',
  }));
  assert.equal(withoutMekanism.get('mek_plan_tradeoff'), undefined);
});

test('V6.5 接入权衡自举技能后 sim-v4-0 提示词哈希保持不变', () => {
  assert.equal(brainPromptManifest().hash, EXPECTED_PROMPT_HASH);
});
