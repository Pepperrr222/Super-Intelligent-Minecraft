/** Dedicated, disposable 1.21.1 superflat server and isolated planner DB only. */
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import mineflayer from 'mineflayer';
import { ModBridgeClient, WebSocketModBridgeTransport, attachNeoForgeProtocolCompat } from '../dist/src/index.js';
import { RconClient } from './probe-rcon.mjs';

const host = '127.0.0.1';
const env = process.env;
assert.equal(env.SIM_POWER_PROBE, 'isolated-superflat');
assert.ok(env.RCON_PASSWORD && env.SIM_PROBE_MODS);
const bridge = new ModBridgeClient(new WebSocketModBridgeTransport(
  'ws://127.0.0.1:' + (env.SIM_PROBE_BRIDGE_PORT || 4320)), 30000);
const rcon = new RconClient(host, 25576, env.RCON_PASSWORD);
const report = {};

async function post(path, body) {
  const res = await fetch('http://127.0.0.1:4326/v1/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(90000),
  });
  const data = await res.json();
  if (!res.ok) throw Error(path + ' ' + res.status + ' ' + JSON.stringify(data).slice(0, 500));
  return data;
}

async function plan(pack_digest, bus, target, imports_max) {
  const snapshot = 'p25-' + bus + '-' + Object.keys(target)[0].split(':')[0];
  const { compiled_modes } = await post('moddb/ingest', {
    pack_digest, compile_snapshot_id: snapshot, energy_unit: bus,
  });
  const { plan } = await post('plans', { request: {
    snapshot, target, imports_max, allow_void: true,
    power: { bus, grid_max_per_tick: bus === 'FE' ? 1000 : 0, allow_generators: bus !== 'FE', storage_allowed: bus === 'J' },
  } });
  const result = { compiled_modes, solve: plan.solve, verify: plan.verify,
    groups: plan.groups.map(g => [g.machine_type, g.count, g.mode]), imports: plan.imports };
  console.log(snapshot, JSON.stringify(result));
  assert.equal(plan.solve, 'OPTIMAL', JSON.stringify(plan.diagnostics));
  assert.equal(plan.verify, 'PASS', JSON.stringify(plan.diagnostics));
  report[snapshot] = result;
}

async function catalogPlans() {
  const catalog = await bridge.exportCatalog({ includeTags: true, maxRecipes: 5000 });
  const jar_paths = readdirSync(env.SIM_PROBE_MODS)
    .filter(name => /^(create|Mekanism|MekanismGenerators|FarmersDelight)-.*\.jar$/i.test(name))
    .map(name => join(env.SIM_PROBE_MODS, name));
  assert.equal(jar_paths.length, 4);
  const { pack_digest, counts } = await post('moddb/ingest', { catalog_export: catalog, jar_paths });
  assert.equal(pack_digest, catalog.catalogDigest);
  report.catalog = { pack_digest, counts, dataGaps: catalog.dataGaps };
  console.log(report.catalog);
  await plan(pack_digest, 'SU', { 'create:precision_mechanism': 4 }, {
    'create:cogwheel': 40, 'create:large_cogwheel': 40, 'minecraft:iron_nugget': 40, 'create:golden_sheet': 10,
  });
  await plan(pack_digest, 'J', { 'mekanism:hydrogen_chloride': 1000 }, {
    'minecraft:water': 10000, 'mekanism:brine': 10000,
  });
  await plan(pack_digest, 'FE', { 'farmersdelight:beef_stew': 4 }, {
    'minecraft:beef': 10, 'minecraft:carrot': 10, 'minecraft:potato': 10, 'minecraft:bowl': 10,
  });
}

// Only synthetic recipes enter the optional model call. Never send the server catalog.
async function onboardFixture() {
  const mod_id = 'thermal_lab';
  const coil = 'thermal_lab:cryo_coil', core = 'thermal_lab:cryo_core';
  const iron = 'minecraft:iron_ingot', redstone = 'minecraft:redstone';
  const { pack_digest } = await post('moddb/ingest', { catalog_export: {
    schema: 'sim-catalog-export.v1', loadedMods: ['minecraft', mod_id],
    items: [
      ...[iron, redstone, coil, core].map(id => ({ id })),
      { id: 'thermal_lab:cryo_press', jeiInfo: ['Cryo pressing consumes 40 FE/t.'] },
      { id: 'thermal_lab:cryo_assembler', jeiInfo: ['Cryo assembling consumes 60 FE/t.'] },
    ],
    recipes: [
      { id: 'thermal_lab:press_coil', type: 'thermal_lab:cryo_pressing', data: {
        feed: { item: iron, count: 2 }, products: [{ item: coil }], duration_ticks: 100,
      } },
      { id: 'thermal_lab:assemble_core', type: 'thermal_lab:cryo_assembling', data: {
        primary_feed: { item: coil, count: 2 }, catalyst_feed: { item: redstone, count: 4 },
        products: [{ item: core }], duration_ticks: 200,
      } },
    ],
  } });
  const { status, source, validated, checked_recipes, warnings } = await post('moddb/onboard',
    { pack_digest, mod_id, use_llm: true });
  report.onboard = { status, source, validated, checked_recipes, warnings };
  assert.ok(validated && source === 'llm' && checked_recipes === 2, JSON.stringify(report.onboard));
  await plan(pack_digest, 'FE', { [core]: 4 }, { [iron]: 32, [redstone]: 32 });
  assert.deepEqual(report['p25-FE-thermal_lab'].imports, { [iron]: 16, [redstone]: 16 });
}

async function topology(hs) {
  await rcon.connect();
  const cmd = command => rcon.command(command);
  const bot = mineflayer.createBot({ host, port: 25566, username: 'SIMCompanion', auth: 'offline', version: '1.21.1' });
  attachNeoForgeProtocolCompat(bot, { networkChannels: hs.networkChannels });
  const clear = 'fill 16 -60 16 28 -50 28 minecraft:air';
  let prepared = false;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('spawn timeout')), 30000);
      bot.once('spawn', () => { clearTimeout(timer); resolve(); });
      bot.once('error', reject);
    });
    await cmd('tp SIMCompanion 20 -60 20');
    await sleep(700);
    await cmd(clear);
    prepared = true;
    for (const line of [
      'setblock 22 -60 18 mekanismgenerators:wind_generator',
      'setblock 23 -60 18 mekanism:basic_universal_cable',
      'setblock 24 -60 18 mekanism:metallurgic_infuser',
      'data merge block 24 -60 18 {component_upgrade:{upgrades:[{amount:4,type:0},{amount:2,type:1}]}}',
      'fill 21 -60 21 23 -56 23 minecraft:stone',
      'fill 22 -59 22 22 -56 22 minecraft:air',
      'setblock 22 -59 23 create:water_wheel[facing=east]',
      'setblock 23 -59 23 create:shaft[axis=x]',
      'setblock 24 -59 23 create:mechanical_press[facing=east]',
      'setblock 22 -56 22 minecraft:water',
    ]) console.log(await cmd(line));
    await sleep(3000);
    console.log(await cmd('data get block 24 -60 18 component_upgrade'));
    const topo = await bridge.exportWorldTopology(16);
    console.log(JSON.stringify(topo));
    const find = id => topo.nodes.find(n => n.machineType === id);
    const wind = find('mekanismgenerators:wind_generator');
    const infuser = find('mekanism:metallurgic_infuser');
    const wheel = find('create:water_wheel');
    const press = find('create:mechanical_press');
    assert.ok(wind.generationPerTick > 0 && wind.powerGridId);
    assert.equal(infuser.powerGridId, wind.powerGridId);
    assert.deepEqual(infuser.upgrades, { speed: 4, energy: 2 });
    assert.ok(Math.abs(wheel.rpm) > 0 && wheel.stressCapacity > 0);
    assert.equal(wheel.generationPerTick, Math.abs(wheel.rpm) * wheel.stressCapacity);
    assert.ok(wheel.powerGridId.startsWith('kinetic-'));
    assert.equal(wheel.powerGridId, press.powerGridId);
    assert.equal(wheel.rpm, press.rpm);
    assert.notEqual(wheel.powerGridId, wind.powerGridId);
    report.topology = topo;
    for (const [bus, source, consumer] of [['J', wind, infuser], ['SU', wheel, press]]) {
      const nodes = [source, consumer];
      const ids = new Set(nodes.map(n => n.nodeId));
      const edges = topo.edges.filter(e => ids.has(e.fromNode) && ids.has(e.toNode));
      assert.ok(edges.some(e => e.powerGridId === source.powerGridId));
      const baseline = await post('world-factory/ingest-topology', {
        snapshot: bus === 'J' ? 'p25-J-mekanism' : 'p25-SU-create', world_topology: { ...topo, nodes, edges },
      });
      assert.equal(baseline.headroom, source.generationPerTick);
      report[bus] = baseline.power_grids;
    }
    await cmd('setblock 22 -56 22 minecraft:air');
    await sleep(3500);
    const stopped = (await bridge.exportWorldTopology(16)).nodes.find(n => n.nodeId === wheel.nodeId);
    assert.equal(stopped.rpm, 0);
    assert.equal(stopped.generationPerTick, 0);
    const stoppedBaseline = await post('world-factory/ingest-topology', {
      snapshot: 'p25-SU-create', world_topology: { ...topo, nodes: [stopped], edges: [] },
    });
    assert.equal(stoppedBaseline.headroom, 0);
    report.stopped = stopped;
  } finally {
    if (prepared) await cmd(clear);
    bot.quit();
  }
}

try {
  const hs = await bridge.handshake();
  assert.ok(hs.catalogExport && hs.worldTopologyExport);
  await catalogPlans();
  await topology(hs);
  if (process.argv.includes('--model')) await onboardFixture();
  mkdirSync('logs/v66-live', { recursive: true });
  writeFileSync('logs/v66-live/' + Date.now() + '.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  rcon.close();
  bridge.close();
}
