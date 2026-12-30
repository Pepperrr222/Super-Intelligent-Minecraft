// Dedicated, empty superflat probe server ONLY. Resets a 17×17 arena and two test accounts.
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import mineflayer from 'mineflayer';
import {
  CompanionRuntime, MemoryAgentStore, ModBridgeClient, WebSocketModBridgeTransport,
  attachNeoForgeProtocolCompat, hydrateMineflayerRegistry,
} from '../dist/src/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { loadLlmFromSecrets } from '../dist/src/llm.js';
import { RconClient } from './probe-rcon.mjs';

const host = '127.0.0.1', port = 25566, bridgeUrl = 'ws://127.0.0.1:4320';
const botName = 'SIMV52Bot', playerName = 'SIMV52Player';
const timeoutMs = 480_000;
const llm = loadLlmFromSecrets(), approval = loadPromptApproval();
if (!llm || approval !== brainPromptManifest().hash) throw Error('Check LLM setup and prompt approval');
if (!process.env.RCON_PASSWORD) throw Error('Set RCON_PASSWORD for the isolated server');
const rcon = new RconClient(host, 25576, process.env.RCON_PASSWORD);
const bridge = new ModBridgeClient(new WebSocketModBridgeTransport(bridgeUrl), 15000);
const dir = 'logs/v52-mekanism-live/' + new Date().toISOString().replace(/[:.]/g, '-');
fs.mkdirSync(dir, { recursive: true });
const diagnostics = new DiagnosticBus({ file: dir + '/diagnostics.jsonl' });
const supplies = { iron_ingot: 8, copper_ingot: 8, gold_ingot: 8, 'mekanism:ingot_osmium': 8,
  redstone: 48, cobblestone: 20, oak_log: 6 };
const infuser = 'mekanism:metallurgic_infuser', target = 'mekanismgenerators:wind_generator';
const report = { server: host + ':' + port, bridgeUrl, provider: llm.provider, model: llm.model,
  approval, supplies, passed: false };
const count = (bot, item) => bot.inventory.items().reduce((n, s) => n + (s.name === item ? s.count : 0), 0);

async function spawn(username, networkChannels) {
  const bot = mineflayer.createBot({ ...protocolCompatibility('1.21.1'), username, host, port,
    auth: 'offline', version: '1.21.1' });
  attachNeoForgeProtocolCompat(bot, { networkChannels });
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('Spawn timeout')), 25000);
      bot.once('spawn', () => { clearTimeout(timeout); resolve(); });
      bot.once('kicked', () => { clearTimeout(timeout); reject(Error(username + ' kicked')); });
      bot.once('error', err => { clearTimeout(timeout); reject(err); });
    });
    return bot;
  } catch (err) { bot.quit(); throw err; }
}

let player, bot, runtime;
try {
  await rcon.connect();
  if (!/There are 0 of a max/i.test(await rcon.command('list'))) throw Error('Expected empty test server');
  const { networkChannels, loadedMods } = await bridge.handshake();
  if (!networkChannels || !['mekanism', 'mekanismgenerators'].every(id => loadedMods.includes(id))) {
    throw Error('Mekanism and updated SIM-Bridge required');
  }
  const registry = await bridge.snapshot();
  player = await spawn(playerName, networkChannels);
  hydrateMineflayerRegistry(player, registry);
  bot = await spawn(botName, networkChannels);
  if (Math.abs(bot.entity.position.y + 60) > 2) throw Error('Expected superflat world');
  await rcon.command('tp ' + botName + ' 0.5 -60 0.5');
  await rcon.command('tp ' + playerName + ' 0.5 -60 3.5');
  await sleep(1000);
  await rcon.command('fill -8 -61 -8 8 -61 8 minecraft:stone');
  await rcon.command('fill -8 -60 -8 8 -55 8 minecraft:air');
  await rcon.command('kill @e[type=minecraft:item,x=0,y=-60,z=0,distance=..10]');
  for (const name of [botName, playerName]) await rcon.command('clear ' + name);
  for (const [item, n] of Object.entries(supplies)) await rcon.command('give ' + botName + ' ' + item + ' ' + n);
  await sleep(700);
  runtime = new CompanionRuntime(bot, {
    modBridge: { url: bridgeUrl, timeoutMs: 15000 }, owners: [playerName], diagnostics,
    llm: llm.client, proactiveLlm: false, living: false, knowledgeScope: dir,
    agent: { store: new MemoryAgentStore(), simpleModel: false, approvedPromptHash: approval,
      maxCalls: 40, maxOperations: 240, activeMs: timeoutMs, callTimeoutMs: 90000 },
  });
  await runtime.ready;
  const nearby = name => bot.findBlocks({ matching: b => b?.name === name, maxDistance: 32, count: 4 });
  report.before = count(player, target);
  report.initialMachines = nearby(infuser);
  report.initialTables = nearby('crafting_table');
  if (report.before || report.initialMachines.length || report.initialTables.length ||
      bot.inventory.items().some(i => !Object.hasOwn(supplies, i.name)) ||
      Object.entries(supplies).some(([id, n]) => count(bot, id) !== n)) throw Error('Fixture mismatch');
  runtime.start();
  player.on('chat', (name, text) => console.log(name, text));
  const start = Date.now();
  player.chat('用你背包里的基础材料帮我做一个 Mekanism 的风力发电机，然后交给我');
  while (Date.now() - start < timeoutMs) {
    await sleep(500);
    const { goal } = runtime.interaction.snapshot;
    if (goal && ['completed', 'paused', 'failed', 'cancelled', 'waiting_player'].includes(goal.status)
        && !runtime.interaction.hasActiveWork) break;
  }
  await sleep(2000);
  const { goal, events } = runtime.interaction.snapshot;
  const effects = events.filter(e => e.kind === 'batch' && e.goalId === goal?.id)
    .flatMap(e => e.data.stepResults ?? [e.data.lastResult]).flatMap(step => step?.partialEffects ?? []);
  const unique = [...new Map(effects.map(e => [e.id, e])).values()];
  report.receipts = unique.filter(e => e.status === 'succeeded' && e.data?.evidence === 'inventory_delta')
    .map(e => ({ op: e.data.operation ?? e.type, item: e.data.item, gained: e.data.gained, removed: e.data.removed }));
  const made = (item, op) => report.receipts.filter(r => r.item === item && (op ? r.op === op :
    ['craft_output', 'craft'].includes(r.op))).reduce((n, r) => n + r.gained, 0);
  report.elapsedMs = Date.now() - start;
  report.status = goal?.status;
  report.after = count(player, target);
  report.placedMachines = nearby(infuser);
  report.placedTables = nearby('crafting_table');
  report.errors = diagnostics.snapshot().events.filter(e => e.state === 'error' || e.label === 'V2 error')
    .map(e => ({ seq: e.seq, label: e.label, code: e.data?.data?.code ?? e.data?.error?.code }));
  report.passed = report.status === 'completed' && report.after === report.before + 1 &&
    report.placedMachines.length > 0 && report.placedTables.length > 0 &&
    made('crafting_table') >= 1 && made(infuser) >= 1 &&
    made('mekanism:alloy_infused', 'mek_metallurgic_infuse') >= 5 &&
    made('mekanism:basic_control_circuit', 'mek_metallurgic_infuse') >= 1 &&
    made('mekanism:energy_tablet') >= 2 && made(target) === 1 &&
    report.receipts.some(r => r.op === 'toss' && r.item === target && r.removed === 1);
} finally {
  fs.writeFileSync(dir + '/report.json', JSON.stringify(report, null, 2) + '\n');
  console.log(dir, report);
  runtime?.stop();
  await runtime?.whenStopped();
  bot?.quit();
  player?.quit();
  bridge.close();
  rcon.close();
  if (!report.passed) process.exitCode = 1;
}
