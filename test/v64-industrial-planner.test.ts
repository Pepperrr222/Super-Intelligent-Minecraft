import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { brainPromptManifest } from '../src/agent-brain.js';
import { SkillRegistry, SkillRunner, type SkillContext } from '../src/skill-runtime.js';
import {
  ModBridgeClient,
  bridgeRequestSchema,
  isBridgeWrite,
  snapshotExportSchema,
  type SnapshotExport,
} from '../src/modding/bridge-protocol.js';
import { IndustrialPlannerClient } from '../src/modding/planner-client.js';
import { registerPlannerSkills } from '../src/modding/skills/mekanism-planner.js';

const EXPECTED_PROMPT_HASH = 'b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505';

const liveSnapshot: SnapshotExport = {
  schema: 'sim-snapshot-export.v1',
  mcVersion: '1.21.1',
  loader: 'neoforge',
  loadedMods: ['mekanism', 'mekanismgenerators'],
  dimension: 'minecraft:overworld',
  gameTime: 1234,
  configDigest: 'a'.repeat(64),
  mekanism: {
    energyUnit: 'J',
    feToJRatio: 2.5,
    machineUsageJPerTick: { 'mekanism:metallurgic_infuser': 10 },
    machineStorageJ: { 'mekanism:metallurgic_infuser': 20000 },
    generatorsJPerTick: { 'mekanismgenerators:wind_generator': { min: 60, max: 60 } },
    transmitters: { 'mekanism:basic_universal_cable': { transfer: 8000 } },
  },
  assets: [{
    assetId: 'mekanism:metallurgic_infuser@0,64,0',
    machineType: 'mekanism:metallurgic_infuser',
    position: { x: 0, y: 64, z: 0 },
    dimension: 'minecraft:overworld',
    active: false,
    idleFraction: 1,
    energy: { stored: 1500, capacity: 20000, unit: 'J' },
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
    async execute() { throw new Error('readonly planner skill must not execute actions'); },
    report() {},
  } as unknown as SkillContext;
}

test('V6.4 snapshot.export 是严格只读 RPC，参数只接受整数半径 1..32', async () => {
  assert.equal(isBridgeWrite('snapshot.export'), false);
  assert.equal(isBridgeWrite('machine.configure'), true);
  assert(snapshotExportSchema.safeParse(liveSnapshot).success);

  for (const params of [{}, { radius: 1 }, { radius: 24 }, { radius: 32 }]) {
    assert(bridgeRequestSchema.safeParse({
      jsonrpc: '2.0', id: 1, method: 'snapshot.export', params,
    }).success, `valid params rejected: ${JSON.stringify(params)}`);
  }
  for (const params of [
    { radius: 0 }, { radius: 33 }, { radius: 24.5 }, { radius: '24' }, { radius: null }, { radius: 24, extra: true },
  ]) {
    assert(!bridgeRequestSchema.safeParse({
      jsonrpc: '2.0', id: 2, method: 'snapshot.export', params,
    }).success, `invalid params accepted: ${JSON.stringify(params)}`);
  }

  const calls: unknown[] = [];
  const client = new ModBridgeClient({
    request: async (message) => {
      calls.push(message);
      return { jsonrpc: '2.0', id: message.id, result: liveSnapshot };
    },
  });
  const exported = await client.exportSnapshot(24);
  assert.equal(exported.configDigest, liveSnapshot.configDigest);
  assert.deepEqual(calls, [{
    jsonrpc: '2.0', id: 1, method: 'snapshot.export', params: { radius: 24 },
  }]);
  await client.settleWrites();
});

test('V6.4 正常规划合并实时快照资产与复用数量，并透传 build_hint', async () => {
  const planner = await startPlanner((url, body) => {
    if (url !== '/v1/plans') return { status: 404, body: { error: 'not found' } };
    const liveAssets = Array.isArray(body.sim_bridge_export?.assets) ? body.sim_bridge_export.assets.length : 0;
    return {
      body: {
        plan_id: 'plan-live',
        status: 'ok',
        plan: {
          schema: 'plan.v1',
          plan_id: 'plan-live',
          snapshot: 'mekanism-1.21.1',
          snapshot_digest: body.sim_bridge_export?.configDigest ?? null,
          solve: 'SAT',
          verify: 'PASS',
          verify_mode: 'practical',
          stale: false,
          groups: [{
            machine_type: 'mekanism:metallurgic_infuser',
            mode: 'normal',
            count: 1,
            new_count: liveAssets ? 0 : 1,
            reuse: liveAssets,
          }],
          power: { bus: 'J', avg_load: 10, peak_load: 10, grid_max: null },
          edges: [],
          minimal_fixes: [],
          build_hint: { blueprintId: 'mek_alloy_factory', note: '复用现有灌注机并接电' },
        },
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
    }, ['mekanism', 'mekanismgenerators'], new IndustrialPlannerClient({ baseUrl: planner.url, timeoutMs: 2000 }), {
      snapshotExport: true,
    });

    const result = await new SkillRunner(registry).run('mek_plan_factory', {
      target: 'mekanism:alloy_infused',
      perMinute: 18,
    }, makeContext());
    assert.equal(result.status, 'succeeded', result.error?.message ?? '');
    const output = result.output as any;
    assert.equal(output.liveSnapshotUsed, true);
    assert.equal(output.snapshot, 'mekanism-1.21.1');
    assert.equal(output.solve, 'SAT');
    assert.equal(output.verify, 'PASS');
    assert.equal(output.plan.groups[0].reuse, 1);
    assert.equal(output.plan.groups[0].new_count, 0);
    assert.deepEqual(output.build_hint, { blueprintId: 'mek_alloy_factory', note: '复用现有灌注机并接电' });
    assert.deepEqual(output.assets, liveSnapshot.assets);
    assert.match(output.summary, /复用1/u);
    assert.match(output.summary, /建议蓝图/u);

    assert.deepEqual(bridgeCalls, [24]);
    assert.equal(planner.requests.length, 1);
    const request = planner.requests[0]!;
    assert.equal(request.method, 'POST');
    assert.equal(request.body.verify, true);
    assert.equal(request.body.request.verify_mode, 'practical');
    assert.equal(request.body.request.snapshot, 'mekanism-1.21.1');
    assert.deepEqual(request.body.request.target, { 'mekanism:alloy_infused': 18 });
    assert.equal(request.body.request.reuse_assets, true);
    assert.equal(request.body.request.allow_void, false);
    assert.equal(request.body.request.power.allow_generators, true);
    assert.deepEqual(request.body.sim_bridge_export, liveSnapshot);
  } finally {
    await planner.close();
  }
});

test('V6.4 中文目标“铁”有歧义时返回 AMBIGUOUS_TARGET 与候选，不猜测也不请求规划', async () => {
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

    const result = await new SkillRunner(registry).run('mek_plan_factory', {
      target: '铁',
      perMinute: 60,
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
    assert.equal(bridgeCalls, 0);
  } finally {
    await planner.close();
  }
});

test('V6.4 不可行规划返回 INFEASIBLE 与 minimal_fixes，并标记未使用实时快照', async () => {
  const fixes = [{ kind: 'increase_power', message: '将电网上限提高到至少 120 J/t' }];
  const planner = await startPlanner((url) => {
    if (url !== '/v1/plans') return { status: 404, body: { error: 'not found' } };
    return {
      body: {
        plan_id: 'plan-infeasible',
        status: 'ok',
        plan: {
          schema: 'plan.v1',
          plan_id: 'plan-infeasible',
          snapshot: 'mekanism-1.21.1',
          solve: 'INFEASIBLE',
          verify: 'FAIL',
          verify_mode: 'practical',
          stale: false,
          groups: [],
          power: { bus: 'J', avg_load: 0, peak_load: 0, grid_max: 40 },
          edges: [],
          minimal_fixes: fixes,
          build_hint: null,
        },
      },
    };
  });
  try {
    const registry = new SkillRegistry();
    registerPlannerSkills(registry, undefined, ['mekanism'], new IndustrialPlannerClient({
      baseUrl: planner.url,
      timeoutMs: 2000,
    }));
    const result = await new SkillRunner(registry).run('mek_plan_factory', {
      target: 'mekanism:alloy_infused',
      perMinute: 90,
      gridMaxJPerTick: 40,
    }, makeContext());
    assert.equal(result.status, 'succeeded', result.error?.message ?? '');
    const output = result.output as any;
    assert.equal(output.solve, 'INFEASIBLE');
    assert.equal(output.verify, 'FAIL');
    assert.deepEqual(output.minimal_fixes, fixes);
    assert.equal(output.liveSnapshotUsed, false);
    assert.match(String(output.snapshotFallbackReason), /snapshot\.export unavailable/u);
    assert.match(output.summary, /不可行/u);
    assert.match(output.summary, /最小修复/u);
    assert.equal(planner.requests.length, 1);
    assert.equal(planner.requests[0]!.body.request.power.grid_max_per_tick, 40);
  } finally {
    await planner.close();
  }
});

test('V6.4 规划器离线返回 PLANNER_UNAVAILABLE，未配置规划器或未加载 Mekanism 时不挂载技能', async () => {
  const offline = await startPlanner(() => ({ body: { ok: true } }));
  const deadUrl = offline.url;
  await offline.close();

  const registry = new SkillRegistry();
  registerPlannerSkills(registry, undefined, ['mekanism'], new IndustrialPlannerClient({
    baseUrl: deadUrl,
    timeoutMs: 500,
  }));
  const result = await new SkillRunner(registry).run('mek_plan_factory', {
    target: 'mekanism:alloy_infused',
    perMinute: 18,
  }, makeContext());
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'PLANNER_UNAVAILABLE');
  assert.equal(result.error?.code, 'PLANNER_UNAVAILABLE');

  const withoutPlanner = new SkillRegistry();
  registerPlannerSkills(withoutPlanner, undefined, ['mekanism'], undefined);
  assert.equal(withoutPlanner.get('mek_plan_factory'), undefined);

  const withoutMekanism = new SkillRegistry();
  registerPlannerSkills(withoutMekanism, undefined, ['minecraft'], new IndustrialPlannerClient({
    baseUrl: 'http://127.0.0.1:1',
  }));
  assert.equal(withoutMekanism.get('mek_plan_factory'), undefined);
});

test('V6.4 接入工业规划器后 sim-v4-0 提示词哈希保持不变', () => {
  assert.equal(brainPromptManifest().hash, EXPECTED_PROMPT_HASH);
});
