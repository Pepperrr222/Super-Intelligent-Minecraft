// Dedicated superflat test server only. Tests real SIM-Bridge snapshot.export + real mc-industrial-planner HTTP + real Mekanism 1.21.1 + real LLM.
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
import { IndustrialPlannerClient } from '../dist/src/modding/planner-client.js';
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
const plannerUrl = process.env.SIM_PLANNER_URL || 'http://127.0.0.1:4325';
const dir = 'logs/v64-planner-live/' + new Date().toISOString().replace(/[:.]/g, '-');
if (!process.env.RCON_PASSWORD || process.env.SIM_POWER_PROBE !== 'isolated-superflat') {
  throw Error('Set SIM_POWER_PROBE=isolated-superflat and RCON_PASSWORD for the dedicated probe');
}
const rcon = new RconClient(host, 25576, process.env.RCON_PASSWORD);
const bridge = new ModBridgeClient(new WebSocketModBridgeTransport('ws://127.0.0.1:4320'), 15000);
const plannerClient = new IndustrialPlannerClient({ baseUrl: plannerUrl, timeoutMs: 15_000 });
const realModel = process.argv.includes('--model');
const llm = realModel ? loadLlmFromSecrets() : undefined;
if (realModel && (!llm || loadPromptApproval() !== brainPromptManifest().hash)) {
  throw Error('Check LLM and prompt approval');
}
const report = {
  server: host + ':25566',
  plannerUrl,
  realModel,
  model: llm?.model,
  passed: false,
  checks: {},
};
const count = name => bot.inventory.items().reduce((n, s) => n + (s.name === name ? s.count : 0), 0);
let bot, runtime, player;
mkdirSync(dir, { recursive: true });

async function runSkill(id, params, allowed = []) {
  const task = 'probe-' + Object.keys(report.checks).length + '-' + Date.now();
  runtime.scheduler.submit({
    id: task,
    deadline: Date.now() + 180_000,
    steps: [{
      id: 'step',
      actions: [],
      skill: { id, params },
      idempotent: true,
      operationPolicy: { allowed, maxActions: 48 },
    }],
  });
  await runtime.scheduler.runUntilIdle();
  const result = runtime.scheduler.get(task);
  const step = result.lastResult;
  return { state: result.state, step, output: step?.data?.output, error: step?.error };
}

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
  console.log('RCON AUDIT:', JSON.stringify(readings));
  assert.match(readings.copperBarrel, /\[\]\s*$/);
  assert.match(readings.redstoneBarrel, /\[\]\s*$/);
  assert.match(readings.copperHopper, /\[\]\s*$/);
  assert.match(readings.redstoneHopper, /\[\]\s*$/);
  assert.match(readings.outputBarrel, new RegExp(`count: ${expectedCount},.*mekanism:alloy_infused`));
  assert.equal(infuserState.block, INFUSER);
  assert(infuserState.energy && infuserState.energy.stored > 0);
  assert.equal(infuserState.sideConfig?.item?.ejecting, true);
  return { readings, infuserState };
}

async function directChecks() {
  // L1: Place 1 real Metallurgic Infuser in the world -> snapshot.export detects it -> planner reuses it!
  await rcon.command('fill -6 80 -6 6 87 6 minecraft:air');
  await rcon.command('setblock 3 80 3 mekanism:metallurgic_infuser');
  await sleep(400);

  const liveExport = await bridge.exportSnapshot(16);
  console.log('LIVE SNAPSHOT ASSETS:', JSON.stringify(liveExport.assets));
  assert.equal(liveExport.schema, 'sim-snapshot-export.v1');
  assert(liveExport.assets.some(a => a.machineType === INFUSER && a.position.x === 3 && a.position.y === 80 && a.position.z === 3));

  const reuseRun = await runSkill('mek_plan_factory', {
    target: '灌注合金',
    perMinute: 18,
    reuseExisting: true,
    scanRadius: 16,
  });
  console.log('L1 REUSE PLAN:', reuseRun.state, reuseRun.output?.summary);
  assert.equal(reuseRun.state, 'completed', JSON.stringify(reuseRun.error));
  assert.equal(reuseRun.output.liveSnapshotUsed, true);
  assert.equal(reuseRun.output.solve, 'OPTIMAL');
  assert.equal(reuseRun.output.verify, 'PASS');
  const infuserGroup = reuseRun.output.groups.find(g => g.machine_type === INFUSER);
  assert(infuserGroup && infuserGroup.count === 3 && infuserGroup.reuse === 1 && infuserGroup.new_count === 2,
    JSON.stringify(reuseRun.output.groups));
  report.checks.L1_liveReuse = {
    assetsCount: liveExport.assets.length,
    infuserGroup,
    power: reuseRun.output.power,
    summary: reuseRun.output.summary,
  };

  // L2a: Ambiguity check ("铁") -> AMBIGUOUS_TARGET
  const ambigRun = await runSkill('mek_plan_factory', { target: '铁', perMinute: 60 });
  console.log('L2a AMBIGUOUS:', ambigRun.state, ambigRun.error);
  assert.equal(ambigRun.error?.code, 'AMBIGUOUS_TARGET');
  assert(Array.isArray(ambigRun.output?.candidates) && ambigRun.output.candidates.length >= 2);
  report.checks.L2a_ambiguity = { error: ambigRun.error, candidates: ambigRun.output.candidates };

  // L2b: Supply deficit -> INFEASIBLE + quantitative minimal_fixes
  const deficitRun = await runSkill('mek_plan_factory', {
    target: ALLOY_INFUSED,
    perMinute: 12,
    importsMax: { copper_ingot: 6, redstone: 100 },
  });
  console.log('L2b DEFICIT:', deficitRun.state, deficitRun.output?.solve, JSON.stringify(deficitRun.output?.minimal_fixes));
  assert.equal(deficitRun.state, 'completed');
  assert.equal(deficitRun.output.solve, 'INFEASIBLE');
  assert(Array.isArray(deficitRun.output.minimal_fixes) && deficitRun.output.minimal_fixes.length >= 1);
  report.checks.L2b_deficit = { solve: deficitRun.output.solve, minimalFixes: deficitRun.output.minimal_fixes };

  // L2c: Single-machine alloy factory plan emits build_hint
  await rcon.command('setblock 3 80 3 minecraft:air');
  await sleep(300);
  const singleRun = await runSkill('mek_plan_factory', { target: ALLOY_INFUSED, perMinute: 6 });
  console.log('L2c SINGLE PLAN:', singleRun.output?.summary, JSON.stringify(singleRun.output?.build_hint));
  assert.equal(singleRun.state, 'completed');
  assert.equal(singleRun.output.solve, 'OPTIMAL');
  assert.equal(singleRun.output.verify, 'PASS');
  assert.equal(singleRun.output.build_hint?.blueprintId, FACTORY_BLUEPRINT);
  report.checks.L2c_buildHint = {
    groups: singleRun.output.groups,
    power: singleRun.output.power,
    buildHint: singleRun.output.build_hint,
  };
}

async function chatPlanAndBuildTest(networkChannels) {
  player = mineflayer.createBot({ ...protocolCompatibility(version), host, port: 25566, username: owner, auth: 'offline', version });
  attachNeoForgeProtocolCompat(player, { networkChannels });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('player spawn timeout')), 25000);
    player.once('spawn', () => { clearTimeout(timer); resolve(); });
    player.once('error', err => { clearTimeout(timer); reject(err); });
  });
  hydrateMineflayerRegistry(player, await bridge.snapshot());
  await rcon.command('tp ' + owner + ' 0.5 80 4.5');
  await rcon.command('fill -6 80 -6 6 87 6 minecraft:air');
  await rcon.command('kill @e[type=minecraft:item,x=0,y=80,z=0,distance=..12]');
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

  const request = '先用工业规划器帮我算一下每分钟稳产 6 个灌注合金需要几台冶金灌注机和风机，确认可行后就用你背包里的材料就近建一条全自动灌注合金产线，自动产出 3 个灌注合金并存进成品木桶。';
  report.checks.L3_chat = { request };
  player.chat(request);

  const start = Date.now();
  while (Date.now() - start < 240_000) {
    await sleep(500);
    const { goal } = runtime.interaction.snapshot;
    if (goal && ['completed', 'paused', 'failed', 'cancelled', 'waiting_player'].includes(goal.status)
        && !runtime.interaction.hasActiveWork) break;
  }
  const { goal, events } = runtime.interaction.snapshot;
  const outputs = events
    .filter(e => e.kind === 'batch' && e.goalId === goal?.id)
    .flatMap(e => e.data.stepResults ?? [e.data.lastResult])
    .map(step => ({ skillId: step?.data?.skillId, output: step?.data?.output }))
    .filter(entry => entry.output);

  const planned = outputs.find(e => e.skillId === 'mek_plan_factory')?.output;
  const built = outputs.find(e => e.output?.evidence === 'factory_auto_production')?.output;
  console.log('L3 CHAT RESULT:', goal?.status, {
    plannedSolve: planned?.solve,
    plannedVerify: planned?.verify,
    builtProduced: built?.produced,
    energyGained: built?.energyGained,
  });

  assert(planned && planned.solve === 'OPTIMAL' && planned.verify === 'PASS', 'Expected mek_plan_factory OPTIMAL+PASS');
  assert(built && built.produced === 3 && built.outputItem === ALLOY_INFUSED && built.energyGained > 0, 'Expected mek_alloy_factory production');
  const audit = await auditFactory(built.plan, 3);

  // V6.4 roadmap check: compare planned steady rate (6/min) vs actual observed game-tick production window
  const elapsedTicks = Math.max(1, (built.finalInfuser?.gameTime ?? 0) - (built.before?.gameTime ?? 0));
  const observedRatePerMin = Number(((built.produced / elapsedTicks) * 1200).toFixed(2));
  const plannedRatePerMin = Number(planned.perMinute ?? 6);
  console.log('V6.4 RATE AUDIT:', { plannedRatePerMin, elapsedTicks, produced: built.produced, observedRatePerMin });

  report.checks.L3_chat = {
    request,
    status: goal?.status,
    planned: {
      solve: planned.solve,
      verify: planned.verify,
      liveSnapshotUsed: planned.liveSnapshotUsed,
      groups: planned.groups,
      power: planned.power,
      buildHint: planned.build_hint,
    },
    built: {
      produced: built.produced,
      energyGained: built.energyGained,
      elapsedTicks,
      plannedRatePerMin,
      observedRatePerMin,
    },
    audit,
  };
  assert(Object.keys(supplies).every(id => count(id) === 0));
  assert.equal(goal?.status, 'completed');
}

try {
  const health = await plannerClient.health();
  assert(health.ok && health.data.ok === true, 'Planner HTTP service must be running at ' + plannerUrl);
  await rcon.connect();
  assert.match(await rcon.command('list'), /There are 0 of a max/i);
  const hs = await bridge.handshake();
  assert(hs.machineInspection && hs.machineConfiguration && hs.snapshotExport && hs.networkChannels && hs.loadedMods.includes('mekanismgenerators'),
    'SIM-Bridge must support machineInspection, machineConfiguration, snapshotExport');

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
    plannerUrl,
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
        ? { approvedPromptHash: loadPromptApproval(), maxCalls: 20, maxOperations: 80, activeMs: 240_000, callTimeoutMs: 90_000 }
        : { model: { complete: async () => { throw Error('Unexpected LLM call'); } } }),
    },
  });
  await runtime.ready;
  assert(runtime.controller.skills.get('mek_plan_factory'), 'mek_plan_factory must be mounted');
  assert(runtime.controller.skills.get(FACTORY_BLUEPRINT), 'mek_alloy_factory must be mounted');

  if (realModel) {
    await chatPlanAndBuildTest(hs.networkChannels);
  } else {
    await directChecks();
  }
  report.passed = true;
} finally {
  writeFileSync(dir + '/report.json', JSON.stringify(report, null, 2));
  console.log(dir, report.passed ? 'PASS' : 'FAIL');
  try { await runtime?.stop?.(); } catch {}
  try { await bridge.close(); } catch {}
  player?.quit();
  bot?.quit();
  rcon.close();
}
