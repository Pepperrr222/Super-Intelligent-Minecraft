// Dedicated superflat test server only. Reset the floating test area and the test bot.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import mineflayer from 'mineflayer';
import { CompanionRuntime, MemoryAgentStore, ModBridgeClient, WebSocketModBridgeTransport,
  attachNeoForgeProtocolCompat, hydrateMineflayerRegistry, WIND, INFUSER, CABLE, PIPE } from '../dist/src/index.js';
import { loadLlmFromSecrets } from '../dist/src/llm.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { RconClient } from './probe-rcon.mjs';

const host = '127.0.0.1', username = 'SIMV52Bot', version = '1.21.1';
const dir = 'logs/v60-power-live/' + new Date().toISOString().replace(/[:.]/g, '-');
if (!process.env.RCON_PASSWORD || process.env.SIM_POWER_PROBE !== 'isolated-superflat') {
  throw Error('Set SIM_POWER_PROBE=isolated-superflat and RCON_PASSWORD for the dedicated probe');
}
const rcon = new RconClient(host, 25576, process.env.RCON_PASSWORD);
const bridge = new ModBridgeClient(new WebSocketModBridgeTransport('ws://127.0.0.1:4320'), 15000);
const realModel = process.argv.includes('--model');
const logistics = process.argv.includes('--logistics');
const owner = 'SIMV52Player';
const llm = realModel ? loadLlmFromSecrets() : undefined;
if (realModel && (!llm || loadPromptApproval() !== brainPromptManifest().hash)) throw Error('Check LLM and prompt approval');
const report = { server: host + ':25566', realModel, logistics, model: llm?.model, passed: false, steps: [] };
const fixed = { generator: { x: -2, y: 80, z: -1 }, infuser: { x: 2, y: 80, z: -1 } };
const count = name => bot.inventory.items().reduce((n, s) => n + (s.name === name ? s.count : 0), 0);
let bot, runtime, player;
mkdirSync(dir, { recursive: true });

async function run(id, params, allowed) {
  const task = 'probe-' + report.steps.length;
  runtime.scheduler.submit({ id: task, deadline: Date.now() + 60000,
    steps: [{ id: 'step', actions: [], skill: { id, params }, idempotent: false,
      operationPolicy: { allowed, maxActions: id === 'mek_logistics_line' ? 34 : 20 } }] });
  await runtime.scheduler.runUntilIdle();
  const result = runtime.scheduler.get(task);
  const step = result.lastResult;
  const output = step?.data?.output;
  const actions = step?.partialEffects?.map(e => ({
    op: e.data?.operation ?? e.type, item: e.data?.item, status: e.status, error: e.error?.code,
  }));
  report.steps.push({ id, params, state: result.state, error: step?.error, output, actions });
  console.log(id, params.mode, result.state, step?.error ?? output);
  assert.equal(result.state, 'completed');
  return output;
}

async function checkBarrels(plan) {
  const items = p => rcon.command('data get block ' + [p.x,p.y,p.z].join(' ') + ' Items');
  const readings = { source: await items(plan.source), hopper: await items(plan.hopper),
    destination: await items(plan.destination) };
  (report.barrels ??= []).push(readings);
  assert.match(readings.source, /\[\]\s*$/);
  assert.match(readings.hopper, /\[\]\s*$/);
  assert.match(readings.destination, /count: 1,.*minecraft:cobblestone/);
}

async function chatTest(networkChannels) {
  player = mineflayer.createBot({ ...protocolCompatibility(version), host, port: 25566, username: owner, auth: 'offline', version });
  attachNeoForgeProtocolCompat(player, { networkChannels });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('player spawn timeout')), 25000);
    player.once('spawn', () => { clearTimeout(timer); resolve(); });
    player.once('error', err => { clearTimeout(timer); reject(err); });
  });
  hydrateMineflayerRegistry(player, await bridge.snapshot());
  await rcon.command('tp ' + owner + ' 0.5 80 4.5');
  await rcon.command('fill -5 80 -5 5 87 5 minecraft:air');
  await rcon.command('kill @e[type=minecraft:item,x=0,y=80,z=0,distance=..10]');
  await rcon.command('clear ' + username);
  const supplies = logistics ? { barrel: 2, hopper: 1, [PIPE]: 1, cobblestone: 1 } : { [WIND]: 1, [INFUSER]: 1, [CABLE]: 1 };
  for (const [item, n] of Object.entries(supplies)) await rcon.command('give ' + username + ' ' + item + ' ' + n);
  await sleep(700);
  assert(Object.entries(supplies).every(([item, n]) => count(item) === n));
  runtime.start();
  player.on('chat', (name, text) => console.log(name, text));
  report.request = logistics
    ? '用你背包里的两个木桶、漏斗和基础物流管道，就近选址建条物流线，送一块圆石试运，确认到达出料桶。'
    : '用你背包里的风力发电机、基础通用线缆和冶金灌注机，在你身边自动选址建一条供电线，确认灌注机充上电就完成。';
  player.chat(report.request);
  const start = Date.now();
  while (Date.now() - start < 180000) {
    await sleep(500);
    const { goal } = runtime.interaction.snapshot;
    if (goal && ['completed','paused','failed','cancelled','waiting_player'].includes(goal.status)
        && !runtime.interaction.hasActiveWork) break;
  }
  const { goal, events } = runtime.interaction.snapshot;
  report.status = goal?.status;
  report.steps = events.filter(e => e.kind === 'batch' && e.goalId === goal?.id)
    .flatMap(e => e.data.stepResults ?? [e.data.lastResult]).map(step => step?.data?.output).filter(Boolean);
  const line = report.steps.find(s => s.evidence === (logistics ? 'barrel_transfer' : 'receiver_energy_delta'));
  console.log(report.status, line);
  if (logistics) {
    assert(line && line.arrived === 1 && line.remaining === 0);
    await checkBarrels(line.plan);
    assert(Object.keys(supplies).every(id => count(id) === 0));
    assert.equal(report.status, 'completed');
    return;
  }
  assert(line && line.before.energy.stored === 0 && line.gained > 0);
  assert.equal(count(CABLE) + count(INFUSER) + count(WIND), 0);
  const now = await bridge.inspectMachine({ position: line.plan.infuser });
  assert(now.block === INFUSER && now.energy.stored >= line.after.energy.stored);
  assert.equal(report.status, 'completed');
}

try {
  await rcon.connect();
  assert.match(await rcon.command('list'), /There are 0 of a max/i);
  const hs = await bridge.handshake();
  assert(hs.machineInspection && hs.networkChannels && hs.loadedMods.includes('mekanismgenerators'));
  bot = mineflayer.createBot({ ...protocolCompatibility(version), host, port: 25566, username, auth: 'offline', version });
  attachNeoForgeProtocolCompat(bot, { networkChannels: hs.networkChannels });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('spawn timeout')), 25000);
    bot.once('spawn', () => { clearTimeout(timer); resolve(); });
    bot.once('kicked', () => { clearTimeout(timer); reject(Error('kicked')); });
    bot.once('error', err => { clearTimeout(timer); reject(err); });
  });
  assert([80, -60].some(y => Math.abs(bot.entity.position.y - y) <= 2), 'Unexpected probe world');
  // RCON prepares fixtures and independently audits barrels. It never builds or powers the line.
  await rcon.command('fill -6 79 -6 6 79 6 minecraft:stone');
  await rcon.command('tp ' + username + ' 0.5 80 0.5');
  await sleep(750);
  runtime = new CompanionRuntime(bot, {
    modBridge: bridge, diagnostics: new DiagnosticBus({ file: dir + '/diagnostics.jsonl' }),
    living: false, proactiveLlm: false,
    owners: [owner], knowledgeScope: dir, llm: llm?.client,
    agent: { store: new MemoryAgentStore(), simpleModel: false, ...(realModel
      ? { approvedPromptHash: loadPromptApproval(), maxCalls: 16, maxOperations: 80, activeMs: 180000, callTimeoutMs: 90000 }
      : { model: { complete: async () => { throw Error('Unexpected LLM call'); } } }) },
  });
  await runtime.ready;
  assert(runtime.controller.skills.get('mek_power_line'));
  if (realModel) await chatTest(hs.networkChannels);
  else for (const anchors of [{}, fixed]) {
    await rcon.command('fill -5 80 -5 5 87 5 minecraft:air');
    await rcon.command('kill @e[type=minecraft:item,x=0,y=80,z=0,distance=..10]');
    await rcon.command('clear ' + username);
    if (anchors.generator) await rcon.command('setblock 0 80 -1 minecraft:stone');
    await sleep(600);
    if (logistics) {
      const pins = anchors.generator ? { source: { ...fixed.generator, y: 82 }, destination: fixed.infuser } : {};
      const preview = await run('mek_logistics_line', { mode: 'plan', ...pins }, []);
      assert.equal(preview.built, false);
      assert.equal(report.steps.at(-1).actions.length, 0);
      assert.equal(preview.plan.pipes.length, anchors.generator ? 6 : 1);
      for (const [item, n] of Object.entries(preview.plan.materials)) {
        await rcon.command('give ' + username + ' ' + item + ' ' + n);
      }
      await sleep(500);
      const line = await run('mek_logistics_line', { mode: 'build', ...pins },
        ['equip', 'place', 'container_inspect', 'container_transfer']);
      assert.deepEqual(line.plan, preview.plan);
      assert.equal(line.arrived, 1);
      assert.equal(line.remaining, 0);
      await checkBarrels(line.plan);
      assert(Object.keys(line.plan.materials).every(id => count(id) === 0));
      assert.equal(report.steps.at(-1).actions.filter(a => a.op === 'container_transfer').length, 1);
      continue;
    }
    const preview = await run('mek_power_line', { mode: 'plan', ...anchors }, []);
    assert.equal(preview.built, false);
    assert.equal(report.steps.at(-1).actions.length, 0);
    assert.equal(preview.plan.cables.length, anchors.generator ? 5 : 1);
    for (const item of [WIND, INFUSER, CABLE]) {
      await rcon.command('give ' + username + ' ' + item + ' ' + preview.plan.materials[item]);
    }
    await sleep(500);
    const line = await run('mek_power_line', { mode: 'build', ...anchors }, ['equip','place']);
    assert.deepEqual(line.plan, preview.plan);
    assert.equal(line.isolated.energy.stored, 0);
    assert.equal(line.before.energy.stored, 0);
    assert(line.gained > 0 && line.after.energy.stored === line.gained);
    assert.equal(count(CABLE) + count(INFUSER) + count(WIND), 0);
    const measured = await run('mek_inspect_machine', { position: line.plan.infuser }, []);
    assert.equal(measured.block, INFUSER);
    assert(measured.energy.stored >= line.after.energy.stored);
    // Supply exactly one catalyst. There is no second redstone available for the power slot.
    await rcon.command('give ' + username + ' copper_ingot 1');
    await rcon.command('give ' + username + ' redstone 1');
    await sleep(450);
    const alloy = 'mekanism:alloy_infused';
    assert.equal(count('redstone'), 1);
    assert.equal(count(alloy), 0);
    const infusion = await run('mek_metallurgic_infuse', { output: alloy, count: 1,
      infuserPosition: line.plan.infuser }, ['mek_metallurgic_infuse']);
    assert.equal(infusion.gained, 1);
    assert.equal(count(alloy), 1);
    assert.equal(count('redstone'), 0);
    assert.equal(count('copper_ingot'), 0);
  }
  report.passed = true;
} finally {
  writeFileSync(dir + '/report.json', JSON.stringify(report, null, 2) + '\n');
  console.log(dir, report.passed ? 'PASS' : 'FAIL');
  runtime?.stop();
  await runtime?.whenStopped();
  bot?.quit();
  player?.quit();
  bridge.close();
  rcon.close();
}
