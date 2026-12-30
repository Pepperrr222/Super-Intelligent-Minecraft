// Dedicated superflat test server only. Resets the floating test area and test bots.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import mineflayer from 'mineflayer';
import {
  CompanionRuntime,
  MemoryAgentStore,
  ModBridgeClient,
  WebSocketModBridgeTransport,
  attachNeoForgeProtocolCompat,
  hydrateMineflayerRegistry,
  ALLOY_INFUSED,
  CABLE,
  FACTORY_BLUEPRINT,
  INFUSER,
  PIPE,
  WIND,
} from '../dist/src/index.js';
import { loadLlmFromSecrets } from '../dist/src/llm.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { RconClient } from './probe-rcon.mjs';

const host = '127.0.0.1';
const username = 'SIMV52Bot';
const owner = 'SIMV52Player';
const version = '1.21.1';
const dir = 'logs/v62-factory-live/' + new Date().toISOString().replace(/[:.]/g, '-');
if (!process.env.RCON_PASSWORD || process.env.SIM_POWER_PROBE !== 'isolated-superflat') {
  throw Error('Set SIM_POWER_PROBE=isolated-superflat and RCON_PASSWORD for the dedicated probe');
}
const rcon = new RconClient(host, 25576, process.env.RCON_PASSWORD);
const bridge = new ModBridgeClient(new WebSocketModBridgeTransport('ws://127.0.0.1:4320'), 15000);
const realModel = process.argv.includes('--model');
const llm = realModel ? loadLlmFromSecrets() : undefined;
if (realModel && (!llm || loadPromptApproval() !== brainPromptManifest().hash)) {
  throw Error('Check LLM and prompt approval');
}
const report = { server: host + ':25566', realModel, model: llm?.model, passed: false, steps: [] };
const count = name => bot.inventory.items().reduce((n, s) => n + (s.name === name ? s.count : 0), 0);
let bot, runtime, player;
mkdirSync(dir, { recursive: true });

async function auditFactory(plan, expectedCount) {
  const items = p => rcon.command('data get block ' + [p.x, p.y, p.z].join(' ') + ' Items');
  const readings = {
    copperBarrel: await items(plan.copperBarrel),
    redstoneBarrel: await items(plan.redstoneBarrel),
    copperHopper: await items(plan.copperHopper),
    redstoneHopper: await items(plan.redstoneHopper),
    outputBarrel: await items(plan.outputBarrel),
  };
  const infuserState = await bridge.inspectMachine({ position: plan.infuser });
  report.audit = { readings, infuserState };
  console.log('RCON AUDIT:', JSON.stringify(readings));
  console.log('INFUSER STATE:', JSON.stringify(infuserState));
  assert.match(readings.copperBarrel, /\[\]\s*$/);
  assert.match(readings.redstoneBarrel, /\[\]\s*$/);
  assert.match(readings.copperHopper, /\[\]\s*$/);
  assert.match(readings.redstoneHopper, /\[\]\s*$/);
  assert.match(readings.outputBarrel, new RegExp(`count: ${expectedCount},.*mekanism:alloy_infused`));
  assert.equal(infuserState.block, INFUSER);
  assert(infuserState.energy && infuserState.energy.stored > 0);
  assert.equal(infuserState.sideConfig?.item?.ejecting, true);
  assert.equal(infuserState.sideConfig?.item?.sides[plan.faces.copper], 'input');
  assert.equal(infuserState.sideConfig?.item?.sides[plan.faces.redstone], 'extra');
  assert.equal(infuserState.sideConfig?.item?.sides[plan.faces.output], 'output');
}

async function runSkill(id, params, allowed) {
  const task = 'probe-' + report.steps.length;
  runtime.scheduler.submit({
    id: task,
    deadline: Date.now() + 180_000,
    steps: [{
      id: 'step',
      actions: [],
      skill: { id, params },
      idempotent: false,
      operationPolicy: { allowed, maxActions: 48 },
    }],
  });
  await runtime.scheduler.runUntilIdle();
  const result = runtime.scheduler.get(task);
  const step = result.lastResult;
  const output = step?.data?.output;
  report.steps.push({ id, params, state: result.state, error: step?.error, output });
  console.log(id, params.mode ?? '', result.state, step?.error ?? { produced: output?.produced, energyGained: output?.energyGained });
  assert.equal(result.state, 'completed', JSON.stringify(step?.error));
  return output;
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
  const supplies = {
    [WIND]: 1, [INFUSER]: 1, [CABLE]: 1, [PIPE]: 2,
    barrel: 3, hopper: 2, copper_ingot: 3, redstone: 3,
  };
  for (const [item, n] of Object.entries(supplies)) await rcon.command('give ' + username + ' ' + item + ' ' + n);
  await sleep(700);
  assert(Object.entries(supplies).every(([item, n]) => count(item) === n));
  runtime.start();
  player.on('chat', (name, text) => console.log(name, text));
  report.request = '用你背包里的风力发电机、通用线缆、冶金灌注机、3个木桶、2个漏斗、2个基础物流管道、3个铜锭和3个红石粉，就近建一条全自动灌注合金产线，自动产出 3 个灌注合金并存进成品木桶。';
  player.chat(report.request);
  const start = Date.now();
  while (Date.now() - start < 240_000) {
    await sleep(500);
    const { goal } = runtime.interaction.snapshot;
    if (goal && ['completed', 'paused', 'failed', 'cancelled', 'waiting_player'].includes(goal.status)
        && !runtime.interaction.hasActiveWork) break;
  }
  const { goal, events } = runtime.interaction.snapshot;
  report.status = goal?.status;
  report.steps = events.filter(e => e.kind === 'batch' && e.goalId === goal?.id)
    .flatMap(e => e.data.stepResults ?? [e.data.lastResult]).map(step => step?.data?.output).filter(Boolean);
  const factory = report.steps.find(s => s.evidence === 'factory_auto_production');
  console.log('CHAT RESULT:', report.status, factory?.produced, factory?.energyGained);
  assert(factory && factory.produced === 3 && factory.outputItem === ALLOY_INFUSED && factory.energyGained > 0);
  await auditFactory(factory.plan, 3);
  assert(Object.keys(supplies).every(id => count(id) === 0));
  assert.equal(report.status, 'completed');
}

try {
  await rcon.connect();
  assert.match(await rcon.command('list'), /There are 0 of a max/i);
  const hs = await bridge.handshake();
  assert(hs.machineInspection && hs.machineConfiguration && hs.networkChannels && hs.loadedMods.includes('mekanismgenerators'));
  bot = mineflayer.createBot({ ...protocolCompatibility(version), host, port: 25566, username, auth: 'offline', version });
  attachNeoForgeProtocolCompat(bot, { networkChannels: hs.networkChannels });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('spawn timeout')), 25000);
    bot.once('spawn', () => { clearTimeout(timer); resolve(); });
    bot.once('kicked', () => { clearTimeout(timer); reject(Error('kicked')); });
    bot.once('error', err => { clearTimeout(timer); reject(err); });
  });
  await rcon.command('fill -6 79 -6 6 79 6 minecraft:stone');
  await rcon.command('tp ' + username + ' 0.5 80 0.5');
  await sleep(750);
  runtime = new CompanionRuntime(bot, {
    modBridge: bridge,
    diagnostics: new DiagnosticBus({ file: dir + '/diagnostics.jsonl' }),
    living: false,
    proactiveLlm: false,
    owners: [owner],
    knowledgeScope: dir,
    llm: llm?.client,
    agent: {
      store: new MemoryAgentStore(),
      simpleModel: false,
      ...(realModel
        ? { approvedPromptHash: loadPromptApproval(), maxCalls: 16, maxOperations: 80, activeMs: 240_000, callTimeoutMs: 90_000 }
        : { model: { complete: async () => { throw Error('Unexpected LLM call'); } } }),
    },
  });
  await runtime.ready;
  assert(runtime.controller.skills.get('mek_configure_machine'));
  assert(runtime.controller.skills.get(FACTORY_BLUEPRINT));

  if (realModel) {
    await chatTest(hs.networkChannels);
  } else {
    await rcon.command('fill -5 80 -5 5 87 5 minecraft:air');
    await rcon.command('kill @e[type=minecraft:item,x=0,y=80,z=0,distance=..10]');
    await rcon.command('clear ' + username);
    await sleep(600);
    const preview = await runSkill(FACTORY_BLUEPRINT, { mode: 'plan', count: 3 }, []);
    assert.equal(preview.built, false);
    for (const [item, n] of Object.entries(preview.plan.materials)) {
      await rcon.command('give ' + username + ' ' + item + ' ' + n);
    }
    await sleep(600);
    const built = await runSkill(FACTORY_BLUEPRINT, { mode: 'build', count: 3 },
      ['equip', 'place', 'container_inspect', 'container_transfer', 'mek_configure_machine']);
    assert.equal(built.built, true);
    assert.equal(built.produced, 3);
    assert(built.energyGained > 0);
    await auditFactory(built.plan, 3);
    assert(Object.keys(preview.plan.materials).every(id => count(id) === 0));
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
