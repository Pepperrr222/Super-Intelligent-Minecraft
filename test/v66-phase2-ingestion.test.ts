import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { brainPromptManifest } from '../src/agent-brain.js';
import { CompanionRuntime } from '../src/runtime.js';
import { fixture } from './fixtures.js';
import { SkillRegistry, SkillRunner, type SkillContext } from '../src/skill-runtime.js';
import {
  InMemoryModBridge,
  ModBridgeClient,
  bridgeRequestSchema,
  catalogExportSchema,
  isBridgeWrite,
  worldTopologyExportSchema,
  type BridgeRequest,
  type BridgeResponse,
  type CatalogExport,
  type ModBridgeTransport,
  type WorldTopologyExport,
} from '../src/modding/bridge-protocol.js';
import { IndustrialPlannerClient } from '../src/modding/planner-client.js';
import { registerPlannerSkills } from '../src/modding/skills/mekanism-planner.js';
import { modLookupKnowledgeParams } from '../src/modding/skills/mekanism-params.js';

const EXPECTED_PROMPT_HASH = 'b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505';

const catalogFixture: CatalogExport = {
  schema: 'sim-catalog-export.v1',
  mcVersion: '1.21.1',
  loader: 'neoforge',
  loadedMods: ['create', 'mekanism', 'minecraft'],
  catalogDigest: 'a'.repeat(64),
  items: [{
    id: 'mekanism:alloy_infused',
    modId: 'mekanism',
    stackSize: 64,
    tags: ['#c:alloys'],
  }],
  tags: { '#c:alloys': ['mekanism:alloy_infused'] },
  recipes: [{
    id: 'mekanism:metallurgic_infusing/alloy_infused',
    type: 'mekanism:metallurgic_infusing',
    modId: 'mekanism',
    data: { input: { item: 'mekanism:ingot_iron' }, output: { item: 'mekanism:alloy_infused' } },
  }],
  configs: { mekanism: { energyUnit: 'J' }, create: {} },
  dataGaps: [],
};

const topologyFixture: WorldTopologyExport = {
  schema: 'sim-world-topology.v1',
  mcVersion: '1.21.1',
  loader: 'neoforge',
  dimension: 'minecraft:overworld',
  gameTime: 12345,
  configDigest: 'c'.repeat(64),
  nodes: [
    {
      nodeId: 'mekanism:metallurgic_infuser@3,80,3',
      kind: 'machine',
      machineType: 'mekanism:metallurgic_infuser',
      label: 'metallurgic_infuser@(3,80,3)',
      position: { x: 3, y: 80, z: 3 },
      dimension: 'minecraft:overworld',
      powerGridId: 'grid-1',
      idleFraction: 1,
      energy: { stored: 4000, capacity: 20000, unit: 'J' },
    },
    {
      nodeId: 'mekanismgenerators:wind_generator@1,80,3',
      kind: 'generator',
      machineType: 'mekanismgenerators:wind_generator',
      label: 'wind_generator@(1,80,3)',
      position: { x: 1, y: 80, z: 3 },
      dimension: 'minecraft:overworld',
      powerGridId: 'grid-1',
      idleFraction: 1,
      energy: { stored: 100, capacity: 1000, unit: 'J' },
    },
    {
      nodeId: 'minecraft:barrel@4,80,3',
      kind: 'container',
      machineType: 'minecraft:barrel',
      label: 'barrel@(4,80,3)',
      position: { x: 4, y: 80, z: 3 },
      dimension: 'minecraft:overworld',
      idleFraction: 1,
    },
  ],
  edges: [{
    fromNode: 'mekanismgenerators:wind_generator@1,80,3',
    toNode: 'mekanism:metallurgic_infuser@3,80,3',
    medium: 'energy',
    powerGridId: 'grid-1',
    viaBlocks: 1,
  }],
  dataGaps: [],
};

type RecordedRequest = { method: string; url: string; body: any };
type MockResponse = { status?: number; body: unknown };

async function startPlanner(handler: (url: string, body: any) => MockResponse | Promise<MockResponse>) {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => {
      let body: any;
      if (raw) {
        try { body = JSON.parse(raw); } catch { body = raw; }
      }
      requests.push({ method: req.method ?? '', url: req.url ?? '', body });
      const response = await handler(req.url ?? '', body);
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
    async execute() { throw new Error('mod_lookup_knowledge must not execute actions'); },
    report() {},
  } as unknown as SkillContext;
}

class FixtureTransport implements ModBridgeTransport {
  readonly requests: BridgeRequest[] = [];
  constructor(private readonly resultFor: (message: BridgeRequest) => unknown) { }
  async request(message: BridgeRequest, signal: AbortSignal) {
    signal.throwIfAborted();
    this.requests.push(message);
    return { jsonrpc: '2.0', id: message.id, result: this.resultFor(message) };
  }
}

function autoSyncBridgeTransport() {
  const memory = new InMemoryModBridge();
  const catalogRequests: BridgeRequest[] = [];
  const transport: ModBridgeTransport = {
    async request(message: BridgeRequest, signal: AbortSignal): Promise<BridgeResponse> {
      signal.throwIfAborted();
      if (message.method === 'bridge.handshake') {
        const response = await memory.request(message, signal);
        if ('error' in response) return response;
        return {
          ...response,
          result: { ...(response.result as Record<string, unknown>), catalogExport: true },
        };
      }
      if (message.method === 'catalog.export') {
        catalogRequests.push(message);
        return { jsonrpc: '2.0', id: message.id, result: structuredClone(catalogFixture) };
      }
      return memory.request(message, signal);
    },
  };
  return { transport, catalogRequests };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const searchResponse = {
  pack_digest: 'pack-1',
  query: '灌注',
  items: [
    {
      id: 'mekanism:alloy_infused',
      modId: 'mekanism',
      zhCn: '灌注合金',
      enUs: 'Infused Alloy',
      stackSize: 64,
      tags: ['#c:alloys'],
      tooltip: ['冶金灌注机产物'],
      jeiInfo: ['用冶金灌注机灌注红石与铁锭制得。'],
      ponderText: ['冶金灌注机需要能量与灌注类型。'],
    },
    {
      id: 'mekanism:metallurgic_infuser',
      modId: 'mekanism',
      zhCn: '冶金灌注机',
      enUs: 'Metallurgic Infuser',
      stackSize: 64,
      tags: [],
      tooltip: [],
      jeiInfo: ['将物品放入输入槽，并配置侧面输出。'],
      ponderText: [],
    },
  ],
  recipes: [{
    id: 'mekanism:metallurgic_infusing/alloy_infused',
    type: 'mekanism:metallurgic_infusing',
    modId: 'mekanism',
    data: {
      input: { item: 'mekanism:ingot_iron' },
      infuse: { item: 'minecraft:redstone' },
      output: { item: 'mekanism:alloy_infused' },
    },
  }],
  machines: [{
    recipeType: 'mekanism:metallurgic_infusing',
    title: '冶金灌注',
    catalysts: ['mekanism:metallurgic_infuser'],
    items: [{
      id: 'mekanism:metallurgic_infuser',
      zhCn: '冶金灌注机',
      enUs: 'Metallurgic Infuser',
      jeiInfo: ['将物品放入输入槽，并配置侧面输出。'],
      ponderText: ['冶金灌注机需要能量与灌注类型。'],
    }],
  }],
};

test('V6.6 catalog.export 与 world_topology.export 严格只读且仅接受标量参数', () => {
  assert.equal(isBridgeWrite('catalog.export'), false);
  assert.equal(isBridgeWrite('world_topology.export'), false);
  for (const write of ['world.interact_face', 'window.click', 'window.close', 'machine.configure'] as const) {
    assert.equal(isBridgeWrite(write), true);
  }

  for (const params of [
    {},
    { modFilter: 'minecraft,mekanism,create' },
    { modFilter: '', maxRecipes: 1, includeTags: true },
    { maxRecipes: 5000, includeTags: false },
  ]) {
    assert.equal(bridgeRequestSchema.safeParse({ jsonrpc: '2.0', id: 1, method: 'catalog.export', params }).success, true);
  }
  for (const params of [
    { maxRecipes: 0 },
    { maxRecipes: 5001 },
    { maxRecipes: 1.5 },
    { maxRecipes: '10' },
    { modFilter: ['mekanism'] },
    { modFilter: null },
    { includeTags: 'true' },
    { extra: 1 },
  ]) {
    assert.equal(bridgeRequestSchema.safeParse({ jsonrpc: '2.0', id: 1, method: 'catalog.export', params }).success, false);
  }
  for (const params of [{}, { radius: 1 }, { radius: 32 }]) {
    assert.equal(bridgeRequestSchema.safeParse({ jsonrpc: '2.0', id: 2, method: 'world_topology.export', params }).success, true);
  }
  for (const params of [{ radius: 0 }, { radius: 33 }, { radius: 24.5 }, { radius: [24] }, { radius: null }, { extra: 1 }]) {
    assert.equal(bridgeRequestSchema.safeParse({ jsonrpc: '2.0', id: 2, method: 'world_topology.export', params }).success, false);
  }
  assert.equal(catalogExportSchema.safeParse(catalogFixture).success, true);
  assert.equal(worldTopologyExportSchema.safeParse(topologyFixture).success, true);
});

test('V6.6 ModBridgeClient 支持 catalog.export / world_topology.export 及握手能力位', async () => {
  const transport = new FixtureTransport(message => {
    switch (message.method) {
      case 'bridge.handshake':
        return {
          protocolVersion: 1,
          loadedMods: ['mekanism'],
          snapshotExport: true,
          catalogExport: true,
          worldTopologyExport: true,
        };
      case 'catalog.export': return catalogFixture;
      case 'world_topology.export': return topologyFixture;
      default: throw new Error('unexpected method');
    }
  });
  const client = new ModBridgeClient(transport, 1000);
  const handshake = await client.handshake();
  assert.equal(handshake.catalogExport, true);
  assert.equal(handshake.worldTopologyExport, true);

  const catalog = await client.exportCatalog({ modFilter: 'mekanism', maxRecipes: 500, includeTags: false });
  assert.equal(catalog.schema, 'sim-catalog-export.v1');
  assert.equal(catalog.items[0]?.id, 'mekanism:alloy_infused');
  const catalogRequest = transport.requests.at(-1);
  assert.equal(catalogRequest?.method, 'catalog.export');
  assert.deepEqual(catalogRequest?.params, { modFilter: 'mekanism', maxRecipes: 500, includeTags: false });
  assert.equal(isBridgeWrite(catalogRequest!.method), false);

  const defaultCatalog = await client.exportCatalog();
  assert.deepEqual(transport.requests.at(-1)?.params, {});
  assert.equal(defaultCatalog.catalogDigest, catalogFixture.catalogDigest);

  const topology = await client.exportWorldTopology(16);
  assert.equal(topology.schema, 'sim-world-topology.v1');
  assert.equal(topology.nodes[0]?.powerGridId, 'grid-1');
  assert.deepEqual(transport.requests.at(-1), { jsonrpc: '2.0', id: transport.requests.at(-1)?.id, method: 'world_topology.export', params: { radius: 16 } });
  await client.exportWorldTopology();
  assert.deepEqual(transport.requests.at(-1)?.params, {});
  await assert.rejects(() => client.exportCatalog({ maxRecipes: 0 }), /Invalid input|Too small|>= 1/u);
  await assert.rejects(() => client.exportWorldTopology(33), /Too big|<= 32/u);
});

test('V6.6 planner-client 入库 ModDB、检索并透传拓扑与增量规划参数', async () => {
  const planner = await startPlanner((url, body) => {
    if (url === '/v1/moddb/ingest') {
      return {
        body: {
          pack_digest: 'pack-1',
          counts: { items: 1, tags: 1, recipes: 1, machines: 1 },
          compiled_snapshot_id: 'auto',
          compiled_modes: 1,
          warnings: [],
        },
      };
    }
    if (url.startsWith('/v1/moddb/search?')) return { body: searchResponse };
    if (url === '/v1/world-factory/ingest-topology') {
      assert.equal(body.snapshot, 'auto');
      assert.equal(body.world_topology.schema, 'sim-world-topology.v1');
      return { body: { nodes: [], edges: [], power_grids: [], message: 'ok' } };
    }
    if (url === '/v1/delta-plan') {
      return {
        body: {
          status: 'planned',
          delta_plan: { solve: 'OPTIMAL', verify: 'PASS' },
          machines_new: 2,
          machines_reuse: 1,
          grid_headroom_used: 120,
        },
      };
    }
    return { status: 404, body: { error: 'not found' } };
  });
  try {
    const client = new IndustrialPlannerClient({ baseUrl: planner.url, timeoutMs: 2000 });
    const ingested = await client.ingestModDb({
      catalog_export: catalogFixture,
      jei_dump: { schema: 'sim-jei-dump.v1', packDigest: catalogFixture.catalogDigest },
      compile_snapshot_id: 'auto',
    });
    assert.equal(ingested.ok, true);
    if (ingested.ok) {
      assert.equal(ingested.data.pack_digest, 'pack-1');
      assert.equal(ingested.data.counts.machines, 1);
      assert.equal(ingested.data.compiled_snapshot_id, 'auto');
    }
    const ingestRequest = planner.requests.find(request => request.url === '/v1/moddb/ingest');
    assert.equal(ingestRequest?.method, 'POST');
    assert.equal(ingestRequest?.body.compile_snapshot_id, 'auto');

    const searched = await client.searchModDb({ q: '灌注', pack_digest: 'pack-1', kind: 'machine', limit: 5 });
    assert.equal(searched.ok, true);
    if (searched.ok) {
      assert.equal(searched.data.query, '灌注');
      assert.equal(searched.data.machines.length, 1);
    }
    const searchRequest = planner.requests.find(request => request.url.startsWith('/v1/moddb/search?'));
    assert.equal(searchRequest?.method, 'GET');
    const query = new URL(`http://mock${searchRequest?.url}`).searchParams;
    assert.equal(query.get('q'), '灌注');
    assert.equal(query.get('pack_digest'), 'pack-1');
    assert.equal(query.get('kind'), 'machine');
    assert.equal(query.get('limit'), '5');

    const topology = await client.ingestWorldTopology({ world_topology: topologyFixture, snapshot: 'auto' });
    assert.equal(topology.ok, true);

    const delta = await client.createDeltaPlan({
      request: { schema: 'request.v1', snapshot: 'auto', target: { 'mekanism:alloy_infused': 6 } },
      target_grid_id: 'grid-1',
      simBridgeExport: topologyFixture,
    });
    assert.equal(delta.ok, true);
    if (delta.ok) {
      assert.equal(delta.data.status, 'planned');
      assert.equal(delta.data.machines_new, 2);
    }
    const deltaRequest = planner.requests.find(request => request.url === '/v1/delta-plan');
    assert.equal(deltaRequest?.body.target_grid_id, 'grid-1');
    assert.equal(deltaRequest?.body.credit_existing_output, true);
    assert.equal(deltaRequest?.body.use_grid_headroom, true);
    assert.equal(deltaRequest?.body.include_visualization, true);
    assert.deepEqual(deltaRequest?.body.sim_bridge_export, topologyFixture);
    assert.equal('simBridgeExport' in deltaRequest!.body, false);

    const disabled = await client.createDeltaPlan({
      request: { schema: 'request.v1', snapshot: 'auto', target: { 'mekanism:alloy_infused': 6 } },
      credit_existing_output: false,
      use_grid_headroom: false,
      include_visualization: false,
    });
    assert.equal(disabled.ok, true);
    const disabledRequest = planner.requests.at(-1);
    assert.equal(disabledRequest?.body.credit_existing_output, false);
    assert.equal(disabledRequest?.body.use_grid_headroom, false);
    assert.equal(disabledRequest?.body.include_visualization, false);
  } finally {
    await planner.close();
  }
});

test('V6.6 mod_lookup_knowledge 返回结构化条目与中文百科摘要', async () => {
  const planner = await startPlanner(url => {
    if (url.startsWith('/v1/moddb/search?')) return { body: searchResponse };
    return { status: 404, body: { error: 'not found' } };
  });
  try {
    const registry = new SkillRegistry();
    registerPlannerSkills(registry, undefined, ['mekanism'], new IndustrialPlannerClient({
      baseUrl: planner.url,
      timeoutMs: 2000,
    }));
    const definition = registry.get('mod_lookup_knowledge');
    assert.ok(definition);
    assert.equal(definition.risk, 'low');
    assert.equal(definition.idempotent, true);

    const result = await new SkillRunner(registry).run('mod_lookup_knowledge', {
      query: '灌注',
      kind: 'all',
      limit: 3,
      packDigest: 'pack-1',
    }, makeContext());
    assert.equal(result.status, 'succeeded', result.error?.message ?? '');
    const output = result.output as any;
    assert.equal(output.pack_digest, 'pack-1');
    assert.equal(output.kind, 'all');
    assert.equal(output.limit, 3);
    assert.equal(output.entries.length, 4);
    assert.equal(output.items.length, 2);
    assert.equal(output.recipes.length, 1);
    assert.equal(output.machines.length, 1);
    assert.equal(output.entries[0].kind, 'item');
    assert.equal(output.entries[0].name, '灌注合金（Infused Alloy，mekanism:alloy_infused）');
    assert.match(output.summary, /灌注合金/u);
    assert.match(output.summary, /Infused Alloy/u);
    assert.match(output.summary, /配方链路/u);
    assert.match(output.summary, /mekanism:ingot_iron/u);
    assert.match(output.summary, /mekanism:alloy_infused/u);
    assert.match(output.summary, /冶金灌注/u);
    assert.match(output.summary, /mekanism:metallurgic_infuser/u);
    assert.match(output.summary, /JEI\/Ponder\/用法提示/u);
    assert.match(output.summary, /配置侧面输出/u);

    assert.equal(planner.requests.length, 1);
    const request = planner.requests[0]!;
    assert.equal(request.method, 'GET');
    const query = new URL(`http://mock${request.url}`).searchParams;
    assert.equal(query.get('q'), '灌注');
    assert.equal(query.get('kind'), 'all');
    assert.equal(query.get('limit'), '3');
    assert.equal(query.get('pack_digest'), 'pack-1');

    const omitted = await new SkillRunner(registry).run('mod_lookup_knowledge', {
      query: '灌注',
    }, makeContext());
    assert.equal(omitted.status, 'succeeded');
    const omittedQuery = new URL(`http://mock${planner.requests.at(-1)!.url}`).searchParams;
    assert.equal(omittedQuery.get('kind'), 'all');
    assert.equal(omittedQuery.get('limit'), '6');
    assert.equal(omittedQuery.get('pack_digest'), null);
  } finally {
    await planner.close();
  }
});

test('V6.6 mod_lookup_knowledge 无结果与规划器离线均返回结构化状态', async () => {
  const planner = await startPlanner(url => {
    if (url.startsWith('/v1/moddb/search?')) {
      return { body: { pack_digest: null, query: '不存在的东西', items: [], recipes: [], machines: [] } };
    }
    return { status: 404, body: { error: 'not found' } };
  });
  try {
    const registry = new SkillRegistry();
    registerPlannerSkills(registry, undefined, ['create'], new IndustrialPlannerClient({
      baseUrl: planner.url,
      timeoutMs: 2000,
    }));
    const empty = await new SkillRunner(registry).run('mod_lookup_knowledge', {
      query: '不存在的东西',
      kind: 'item',
    }, makeContext());
    assert.equal(empty.status, 'succeeded');
    const output = empty.output as any;
    assert.equal(output.total, 0);
    assert.deepEqual(output.entries, []);
    assert.match(output.summary, /未找到/u);
    assert.match(output.summary, /不存在的东西/u);
  } finally {
    await planner.close();
  }

  const offlineRegistry = new SkillRegistry();
  registerPlannerSkills(offlineRegistry, undefined, ['create'], new IndustrialPlannerClient({
    baseUrl: 'http://127.0.0.1:1',
    timeoutMs: 500,
  }));
  const offline = await new SkillRunner(offlineRegistry).run('mod_lookup_knowledge', {
    query: '灌注合金',
  }, makeContext());
  assert.equal(offline.status, 'blocked');
  assert.equal(offline.reason, 'PLANNER_UNAVAILABLE');
  assert.equal(offline.error?.code, 'PLANNER_UNAVAILABLE');
});

test('V6.6 mod_lookup_knowledge 仅配置规划器即可挂载（不限于 Mekanism）且参数受限', () => {
  const client = new IndustrialPlannerClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 100 });
  const registry = new SkillRegistry();
  registerPlannerSkills(registry, undefined, ['create', 'farmersdelight'], client);
  assert.ok(registry.get('mod_lookup_knowledge'));
  assert.equal(registry.get('mek_plan_factory'), undefined);
  assert.equal(registry.get('mek_plan_tradeoff'), undefined);

  const withoutPlanner = new SkillRegistry();
  registerPlannerSkills(withoutPlanner, undefined, ['create'], undefined);
  assert.equal(withoutPlanner.get('mod_lookup_knowledge'), undefined);

  const defaults = modLookupKnowledgeParams.parse({ query: '灌注' });
  assert.equal(defaults.kind, 'all');
  assert.equal(defaults.limit, 6);
  assert.equal(modLookupKnowledgeParams.safeParse({ query: '' }).success, false);
  assert.equal(modLookupKnowledgeParams.safeParse({ query: 'x'.repeat(101) }).success, false);
  assert.equal(modLookupKnowledgeParams.safeParse({ query: 'x', kind: 'block' }).success, false);
  assert.equal(modLookupKnowledgeParams.safeParse({ query: 'x', limit: 0 }).success, false);
  assert.equal(modLookupKnowledgeParams.safeParse({ query: 'x', limit: 16 }).success, false);
  assert.equal(modLookupKnowledgeParams.safeParse({ query: 'x', limit: 1.5 }).success, false);
  assert.equal(modLookupKnowledgeParams.safeParse({ query: 'x', extra: true }).success, false);
});

test('V6.6 无 bridge、仅配置 plannerClient 时 mod_lookup_knowledge 仍挂载且注册幂等', () => {
  const previousBridgeUrl = process.env.SIM_MOD_BRIDGE_URL;
  delete process.env.SIM_MOD_BRIDGE_URL;
  const { bot, actions } = fixture('1.21.1'); actions.dispose(); bot.whisper = () => {};
  const runtime = new CompanionRuntime(bot, {
    owners: ['alice'],
    plannerUrl: 'http://127.0.0.1:1',
    living: false,
    agent: { approvedPromptHash: brainPromptManifest().hash },
    llm: { complete: async () => '{}' },
  });
  try {
    assert.equal(runtime.modBridge, undefined);
    assert.ok(runtime.plannerClient);
    const registry = (runtime.interaction as unknown as { options: { skills: SkillRegistry } }).options.skills;
    assert.ok(registry.get('mod_lookup_knowledge'));
    assert.equal(registry.get('mek_plan_factory'), undefined);
    assert.equal(registry.get('mek_plan_tradeoff'), undefined);

    registerPlannerSkills(registry, undefined, ['mekanism'], runtime.plannerClient);
    registerPlannerSkills(registry, undefined, ['mekanism'], runtime.plannerClient);
    assert.ok(registry.get('mod_lookup_knowledge'));
    assert.ok(registry.get('mek_plan_factory'));
    assert.ok(registry.get('mek_plan_tradeoff'));
  } finally {
    runtime.stop();
    if (previousBridgeUrl === undefined) delete process.env.SIM_MOD_BRIDGE_URL;
    else process.env.SIM_MOD_BRIDGE_URL = previousBridgeUrl;
  }
});

test('V6.6 CatalogExport 输出真实 items 数组且 schema 拒绝对象形态', () => {
  const objectItems = {
    ...catalogFixture,
    items: Object.fromEntries(catalogFixture.items.map(item => [item.id, item])),
  };
  assert.equal(catalogExportSchema.safeParse(objectItems).success, false);
  assert.equal(catalogExportSchema.safeParse(catalogFixture).success, true);

  const source = readFileSync(new URL(
    '../../mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/CatalogExport.java',
    import.meta.url,
  ), 'utf8');
  assert.match(source, /JsonArray items = new JsonArray\(\);/);
  assert.match(source, /itemsById\.values\(\)\.forEach\(items::add\);/);
  assert.doesNotMatch(source, /JsonObject items = new JsonObject\(\);/);
  assert.match(source, /holders\.removeIf\(holder -> !modFilter\.contains\(holder\.id\(\)\.getNamespace\(\)\)\);/);
  assert.match(source, /MAX_MOD_FILTER_LENGTH = 512/);
  assert.match(source, /MAX_MOD_FILTER_ENTRIES = 32/);
});

test('V6.6 worldTopologyExportSchema 接受实时输出、升级与 Create 动能遥测字段', () => {
  const liveTopology: WorldTopologyExport = {
    ...topologyFixture,
    nodes: [
      {
        ...topologyFixture.nodes[0]!,
        upgrades: { speed: 2, energy: 1, chemical: 3, filter: 1, muffling: 2 },
      },
      {
        ...topologyFixture.nodes[1]!,
        kind: 'generator',
        powerGridId: 'kinetic-42',
        generationPerTick: 2048,
        rpm: 16,
        stressCapacity: 128,
        stressImpact: 0,
      },
      {
        nodeId: 'create:mechanical_press@5,80,3',
        kind: 'machine',
        machineType: 'create:mechanical_press',
        label: 'mechanical_press@(5,80,3)',
        position: { x: 5, y: 80, z: 3 },
        dimension: 'minecraft:overworld',
        powerGridId: 'kinetic-42',
        idleFraction: 0,
        rpm: -32,
        stressCapacity: 0,
        stressImpact: 8,
      },
    ],
    edges: [{
      fromNode: topologyFixture.nodes[1]!.nodeId,
      toNode: 'create:mechanical_press@5,80,3',
      medium: 'kinetic',
      powerGridId: 'kinetic-42',
      viaBlocks: 2,
    }],
  };
  const parsed = worldTopologyExportSchema.parse(liveTopology);
  assert.equal(parsed.nodes[0]?.upgrades?.speed, 2);
  assert.equal(parsed.nodes[1]?.generationPerTick, 2048);
  assert.equal(parsed.nodes[1]?.stressCapacity, 128);
  assert.equal(parsed.nodes[2]?.rpm, -32);
  assert.equal(parsed.nodes[2]?.stressImpact, 8);
  assert.equal(parsed.edges[0]?.medium, 'kinetic');

  const reject = (node: Record<string, unknown>) => worldTopologyExportSchema.safeParse({
    ...liveTopology,
    nodes: [{ ...topologyFixture.nodes[0]!, ...node }],
  }).success;
  assert.equal(reject({ generationPerTick: -1 }), false);
  assert.equal(reject({ upgrades: { speed: -1 } }), false);
  assert.equal(reject({ upgrades: { speed: 1.5 } }), false);
  assert.equal(reject({ rpm: Number.POSITIVE_INFINITY }), false);
  assert.equal(reject({ stressCapacity: -1 }), false);
  assert.equal(reject({ stressImpact: -1 }), false);
});

test('V6.6 CompanionRuntime 启动后非阻塞自动同步 ModDB 并记录 digest', async () => {
  let releaseIngest!: () => void;
  const ingestGate = new Promise<void>(resolve => { releaseIngest = resolve; });
  const planner = await startPlanner(async (url, body) => {
    if (url.startsWith('/v1/moddb/search?')) {
      return { body: { ...searchResponse, pack_digest: new URL(url, 'http://mock').searchParams.get('pack_digest') } };
    }
    if (url === '/v1/moddb/ingest') {
      assert.deepEqual(body, { catalog_export: catalogFixture });
      await ingestGate;
      return {
        body: {
          pack_digest: 'pack-auto',
          counts: { items: 1, tags: 1, recipes: 1, machines: 1 },
          compiled_snapshot_id: 'auto',
          compiled_modes: 1,
          warnings: [],
        },
      };
    }
    return { status: 404, body: { error: 'not found' } };
  });
  const { transport, catalogRequests } = autoSyncBridgeTransport();
  const previousBridgeUrl = process.env.SIM_MOD_BRIDGE_URL;
  delete process.env.SIM_MOD_BRIDGE_URL;
  const { bot, actions } = fixture('1.21.1');
  actions.dispose();
  bot.whisper = () => {};
  const runtime = new CompanionRuntime(bot, {
    owners: ['alice'],
    modBridge: new ModBridgeClient(transport, 2000),
    plannerUrl: planner.url,
    living: false,
    agent: { approvedPromptHash: brainPromptManifest().hash },
    llm: { complete: async () => '{}' },
  });
  try {
    await runtime.ready;
    await waitUntil(() => planner.requests.some(request => request.url === '/v1/moddb/ingest'));
    assert.equal(runtime.lastModDbSyncDigest, undefined);
    assert.equal(catalogRequests.length, 1);
    assert.deepEqual(catalogRequests[0]?.params, { includeTags: true, maxRecipes: 5000 });
    releaseIngest();
    await waitUntil(() => runtime.lastModDbSyncDigest === 'pack-auto');
    assert.equal(catalogRequests.length, 1);
    const events = runtime.diagnostics.snapshot().events;
    const synced = events.find(event => event.stage === 'runtime' && event.label === 'ModDB 自动同步完成');
    assert.equal(synced?.state, 'info');
    assert.deepEqual((synced?.data as { packDigest?: string; counts?: unknown } | undefined)?.counts, {
      items: 1, tags: 1, recipes: 1, machines: 1,
    });
    assert.equal((synced?.data as { packDigest?: string } | undefined)?.packDigest, 'pack-auto');
    const registry = (runtime.interaction as unknown as { options: { skills: SkillRegistry } }).options.skills;
    for (const packDigest of [undefined, 'pack-explicit']) {
      const result = await new SkillRunner(registry).run('mod_lookup_knowledge', { query: '灌注', packDigest }, makeContext());
      assert.equal(result.status, 'succeeded');
      assert.equal((result.output as { pack_digest: string }).pack_digest, packDigest ?? 'pack-auto');
    }
  } finally {
    releaseIngest();
    runtime.stop();
    await runtime.whenStopped();
    await planner.close();
    if (previousBridgeUrl === undefined) delete process.env.SIM_MOD_BRIDGE_URL;
    else process.env.SIM_MOD_BRIDGE_URL = previousBridgeUrl;
  }
});

test('V6.6 停止运行时取消尚未完成的自动入库且不发布成功事件', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const planner = await startPlanner(async () => {
    await gate;
    return { body: { pack_digest: 'late', counts: {}, warnings: [] } };
  });
  const { transport } = autoSyncBridgeTransport();
  const { bot, actions } = fixture('1.21.1');
  actions.dispose();
  bot.whisper = () => {};
  const runtime = new CompanionRuntime(bot, {
    owners: ['alice'], living: false, plannerUrl: planner.url,
    modBridge: new ModBridgeClient(transport, 2000),
    agent: { approvedPromptHash: brainPromptManifest().hash },
    llm: { complete: async () => '{}' },
  });
  try {
    await runtime.ready;
    await waitUntil(() => planner.requests.length === 1);
    runtime.stop();
    await runtime.whenStopped();
    assert.equal(runtime.lastModDbSyncDigest, undefined);
    assert.equal(runtime.diagnostics.snapshot().events.some(event => event.label.startsWith('ModDB 自动同步')), false);
  } finally {
    release();
    runtime.stop();
    await planner.close();
  }
});

test('V6.6 CompanionRuntime 自动同步在规划器离线时静默降级且不阻塞启动', async () => {
  const { transport, catalogRequests } = autoSyncBridgeTransport();
  const previousBridgeUrl = process.env.SIM_MOD_BRIDGE_URL;
  delete process.env.SIM_MOD_BRIDGE_URL;
  const { bot, actions } = fixture('1.21.1');
  actions.dispose();
  bot.whisper = () => {};
  const runtime = new CompanionRuntime(bot, {
    owners: ['alice'],
    modBridge: new ModBridgeClient(transport, 2000),
    plannerUrl: 'http://127.0.0.1:1',
    living: false,
    agent: { approvedPromptHash: brainPromptManifest().hash },
    llm: { complete: async () => '{}' },
  });
  try {
    await runtime.ready;
    assert.ok(runtime.ready);
    await waitUntil(() => runtime.diagnostics.snapshot().events.some(
      event => event.stage === 'runtime' && event.label === 'ModDB 自动同步未完成',
    ));
    assert.equal(runtime.lastModDbSyncDigest, undefined);
    assert.equal(catalogRequests.length, 1);
    const events = runtime.diagnostics.snapshot().events;
    const failed = events.find(event => event.stage === 'runtime' && event.label === 'ModDB 自动同步未完成');
    assert.equal(failed?.state, 'blocked');
    assert.equal((failed?.data as { code?: string } | undefined)?.code, 'PLANNER_UNAVAILABLE');
  } finally {
    runtime.stop();
    await runtime.whenStopped();
    if (previousBridgeUrl === undefined) delete process.env.SIM_MOD_BRIDGE_URL;
    else process.env.SIM_MOD_BRIDGE_URL = previousBridgeUrl;
  }
});

test('V6.6 Phase 2 数据接入后 sim-v4-0 提示词哈希保持不变', () => {
  assert.equal(brainPromptManifest().hash, EXPECTED_PROMPT_HASH);
});
