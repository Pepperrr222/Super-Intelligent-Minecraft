import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import mineflayer from 'mineflayer';
import { Vec3 } from 'vec3';
import { MinecraftActions } from '../dist/src/actions.js';
import { actionJsonSchema, queryJsonSchema } from '../dist/src/schema.js';
import { operationCatalog } from '../dist/src/basic-operations.js';
import { createCompanionSkills } from '../dist/src/companion-skills.js';
import { ActionController } from '../dist/src/controller.js';
import { TaskScheduler } from '../dist/src/scheduler.js';
import { AgentLoop } from '../dist/src/agent-loop.js';
import { SkillRegistry } from '../dist/src/skill-runtime.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const phase = process.argv.includes('--phase=operate') ? 'operate'
  : process.argv.includes('--phase=native') ? 'native'
  : process.argv.includes('--phase=skills') ? 'skills'
  : process.argv.includes('--phase=agent') ? 'agent'
  : process.argv.includes('--phase=focus') ? 'focus' : 'native';
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/all-live', runId);
fs.mkdirSync(outDir, { recursive: true });
const jsonlPath = path.join(outDir, `${phase}.jsonl`);
const csvPath = path.join(outDir, `${phase}.csv`);
const summaryPath = path.join(outDir, `${phase}-summary.json`);
const rows = [];
const protocolWarnings = [];
const recordProtocolWarning = error => {
  if (error?.name !== 'PartialReadError') return;
  protocolWarnings.push({ at: Date.now(), name: error.name, message: error.message });
};
process.on('uncaughtExceptionMonitor', recordProtocolWarning);
// Protodef's FullPacketParser logs discarded partial login packets with
// console.log(e.stack), not through an error event. Capture that path too.
const writeConsole = console.log.bind(console);
console.log = (...args) => {
  const text = typeof args[0] === 'string' ? args[0] : '';
  if (/^PartialReadError:/m.test(text)) {
    protocolWarnings.push({ at: Date.now(), name: 'PartialReadError', message: text.split(/\r?\n/)[0] });
  }
  return writeConsole(...args);
};
// Mineflayer/protodef writes some decoder failures directly to stderr instead of
// emitting bot 'error'. Keep them in the run summary without hiding output.
const writeStderr = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...args) => {
  const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
  if (/^PartialReadError:/m.test(text)) {
    protocolWarnings.push({ at: Date.now(), name: 'PartialReadError', message: text.split(/\r?\n/)[0] });
  }
  return writeStderr(chunk, ...args);
};
const mainName = 'SIMAllLive';
const targetName = 'SIMAllTarget';
const center = { x: 100, y: 81, z: 100 };
const blocks = {
  table: { x: 95, y: 80, z: 100 },
  furnace: { x: 96, y: 80, z: 100 },
  chest: { x: 97, y: 80, z: 100 },
  anvil: { x: 98, y: 80, z: 100 },
  enchant: { x: 99, y: 80, z: 100 },
  brewing: { x: 100, y: 80, z: 100 },
  note: { x: 92, y: 80, z: 100 },
  log: { x: 94, y: 81, z: 100 },
  stairsSupport: { x: 103, y: 80, z: 105 },
  slabSupport: { x: 106, y: 80, z: 105 },
  cobbleA: { x: 104, y: 80, z: 102 },
  cobbleB: { x: 105, y: 80, z: 102 },
};
// The fixture keeps this zombie mortal (Health:10f, no Invulnerable) so the
// engage_entity probes can prove actual combat evidence instead of a timeout.
const combatZombie = { x: 102, y: 81, z: 96 };
const SKILL_COVERAGE_KINDS = [
  'gather_wood', 'mine_blocks', 'craft_item', 'smelt_items', 'store_items', 'fetch_items',
  'deliver_to_player', 'approach_player', 'follow_player_for', 'collect_items',
  'explore_for_resource', 'combat_engage', 'run_script',
  'task_graph', 'pause_resume', 'cancel', 'retry', 'deadline', 'dependency', 'stop',
];

const plain = value => JSON.parse(JSON.stringify(value, (_, item) => {
  if (typeof item === 'bigint') return item.toString();
  if (item instanceof Map) return Object.fromEntries(item);
  return item;
}));

function appendRow(row) {
  rows.push(row);
  fs.appendFileSync(jsonlPath, JSON.stringify(row) + '\n');
}

function saveCsvAndSummary() {
  const columns = ['category', 'name', 'kind', 'expected', 'actual', 'passed', 'durationMs', 'errorCode', 'errorMessage', 'detail'];
  const escape = value => `"${String(value ?? '').replaceAll('"', '""')}"`;
  fs.writeFileSync(csvPath, [columns.join(','), ...rows.map(row => columns.map(column =>
    escape(column === 'detail' ? JSON.stringify(row.result ?? row.error ?? '') : row[column])).join(','))].join('\n') + '\n');
  const summary = {
    runId, phase, server: '127.0.0.1:25565', version: '1.21.1', username: mainName,
    total: rows.length, passed: rows.filter(row => row.passed).length,
    failed: rows.filter(row => !row.passed && row.actual !== 'skipped').length,
    skipped: rows.filter(row => row.actual === 'skipped').length,
    failures: rows.filter(row => !row.passed).map(({ category, name, expected, actual, errorCode, errorMessage }) =>
      ({ category, name, expected, actual, errorCode, errorMessage })),
    protocolWarnings,
    coverage: phase === 'focus' ? { expected: [], observed: [], missing: [] }
      : phase === 'operate'
      ? { expected: operationCatalog().map(card => card.type),
        observed: [...new Set(rows.filter(row => row.category === 'operation').map(row => row.kind))],
        missing: operationCatalog().map(card => card.type).filter(type => !rows.some(row => row.category === 'operation' && row.kind === type)),
        versionGated: operationCatalog('1.21.1').filter(card => !card.available) }
      : phase === 'skills'
        ? { expected: SKILL_COVERAGE_KINDS,
          observed: [...new Set(rows.filter(row => ['skill', 'scheduler'].includes(row.category)).map(row => row.kind))],
          missing: SKILL_COVERAGE_KINDS
            .filter(kind => !rows.some(row => ['skill', 'scheduler'].includes(row.category) && row.kind === kind)) }
        : phase === 'agent'
          ? { expected: ['goal_acceptance', 'collected_at_least', 'pause_resume', 'stop',
            'hunger_reflex', 'low_health_reflex', 'drowning_reflex', 'stop_invalidates_reflex'],
            observed: [...new Set(rows.filter(row => row.category === 'agent').map(row => row.kind))],
            missing: ['goal_acceptance', 'collected_at_least', 'pause_resume', 'stop',
              'hunger_reflex', 'low_health_reflex', 'drowning_reflex', 'stop_invalidates_reflex']
              .filter(kind => !rows.some(row => row.category === 'agent' && row.kind === kind)) }
      : { expected: actionJsonSchema.oneOf.map(schema => schema.properties.type.const),
        observed: [...new Set(rows.filter(row => row.category === 'action').map(row => row.kind))],
        missing: actionJsonSchema.oneOf.map(schema => schema.properties.type.const).filter(type => !rows.some(row => row.category === 'action' && row.kind === type)) },
    ...(phase === 'native' ? {
      queryCoverage: {
        expected: queryJsonSchema.oneOf.map(schema => schema.properties.type.const),
        observed: [...new Set(rows.filter(row => row.category === 'query').map(row => row.kind))],
        missing: queryJsonSchema.oneOf.map(schema => schema.properties.type.const)
          .filter(type => !rows.some(row => row.category === 'query' && row.kind === type)),
      },
    } : {}),
    outputs: { jsonl: jsonlPath, csv: csvPath },
  };
  fs.writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + '\n');
  return summary;
}

function rcon(...commands) {
  const output = execFileSync(process.execPath, [path.resolve('scripts/live-test-rcon.mjs'), 'command', ...commands], {
    cwd: process.cwd(), encoding: 'utf8', windowsHide: true,
  });
  return output.trim();
}

function fixture() {
  const commands = [
    'gamerule doDaylightCycle false', 'gamerule doWeatherCycle false', 'gamerule doMobSpawning false', 'gamerule naturalRegeneration false', 'time set day', 'weather clear', 'difficulty normal',
    `execute at ${mainName} run kill @e[type=minecraft:item,distance=0..40]`,
    `execute at ${mainName} run kill @e[type=minecraft:zombie,distance=0..40]`,
    `execute at ${mainName} run kill @e[type=minecraft:villager,distance=0..40]`,
    `execute at ${mainName} run kill @e[type=minecraft:boat,distance=0..40]`,
    'fill 90 79 90 110 79 110 minecraft:stone',
    'fill 90 80 90 110 88 110 minecraft:air',
    // Invisible collision wall used only to bound survival hunger-exhaustion runs.
    'fill 111 80 90 111 84 110 minecraft:barrier',
    `setblock ${blocks.table.x} ${blocks.table.y} ${blocks.table.z} minecraft:crafting_table`,
    `setblock ${blocks.furnace.x} ${blocks.furnace.y} ${blocks.furnace.z} minecraft:furnace`,
    `setblock ${blocks.chest.x} ${blocks.chest.y} ${blocks.chest.z} minecraft:chest`,
    `setblock ${blocks.anvil.x} ${blocks.anvil.y} ${blocks.anvil.z} minecraft:anvil`,
    `setblock ${blocks.enchant.x} ${blocks.enchant.y} ${blocks.enchant.z} minecraft:enchanting_table`,
    `setblock ${blocks.brewing.x} ${blocks.brewing.y} ${blocks.brewing.z} minecraft:brewing_stand`,
    `setblock ${blocks.note.x} ${blocks.note.y} ${blocks.note.z} minecraft:note_block`,
    `setblock ${blocks.log.x} ${blocks.log.y} ${blocks.log.z} minecraft:oak_log`,
    // Placement fixtures for precision place probes (side face + half options).
    `setblock ${blocks.stairsSupport.x} ${blocks.stairsSupport.y} ${blocks.stairsSupport.z} minecraft:stone`,
    `setblock ${blocks.slabSupport.x} ${blocks.slabSupport.y} ${blocks.slabSupport.z} minecraft:stone`,
    // Exposed cobblestone targets for the V2 mine_blocks skill.
    `setblock ${blocks.cobbleA.x} ${blocks.cobbleA.y} ${blocks.cobbleA.z} minecraft:cobblestone`,
    `setblock ${blocks.cobbleB.x} ${blocks.cobbleB.y} ${blocks.cobbleB.z} minecraft:cobblestone`,
    // A real enchanted result needs available enchantment candidates; keep the
    // table approach open while surrounding the other sides with bookshelves.
    'fill 97 80 98 101 80 98 minecraft:bookshelf',
    'fill 97 80 102 101 80 102 minecraft:bookshelf',
    'fill 97 80 99 97 80 99 minecraft:bookshelf',
    'fill 97 80 101 97 80 101 minecraft:bookshelf',
    'fill 101 80 99 101 80 101 minecraft:bookshelf',
    'fill 97 81 98 101 81 102 minecraft:air',
    'fill 92 83 98 96 85 102 minecraft:oak_leaves',
    'setblock 105 80 100 minecraft:spruce_log',
    `item replace block ${blocks.chest.x} ${blocks.chest.y} ${blocks.chest.z} container.0 with minecraft:oak_log 8`,
    `item replace block ${blocks.chest.x} ${blocks.chest.y} ${blocks.chest.z} container.1 with minecraft:coal 8`,
    `summon minecraft:villager ${center.x + 3} ${center.y} ${center.z + 4} {NoAI:1b,VillagerData:{profession:"minecraft:armorer",level:5,type:"plains"}}`,
    `summon minecraft:zombie ${center.x + 1} ${center.y} ${center.z} {NoAI:1b,PersistenceRequired:1b,Invulnerable:1b}`,
    `summon minecraft:zombie ${combatZombie.x} ${combatZombie.y} ${combatZombie.z} {NoAI:1b,PersistenceRequired:1b,Health:10f,Fire:0s}`,
    `gamemode survival ${mainName}`, `gamemode survival ${targetName}`,
    `clear ${mainName}`, `clear ${targetName}`,
    `tp ${mainName} ${center.x + 0.5} ${center.y} ${center.z + 0.5}`,
    `tp ${targetName} ${center.x + 7.5} ${center.y} ${center.z + 0.5}`,
    `experience set ${mainName} 100 levels`,
    `effect give ${mainName} minecraft:instant_health 1 10 true`,
  ];
  const items = [
    'diamond_pickaxe 1', 'diamond_sword 2', 'bow 1', 'arrow 32', 'shield 1', 'fishing_rod 1',
    'oak_log 16', 'spruce_log 16', 'oak_planks 32', 'dirt 16', 'cobblestone 16',
    'oak_stairs 8', 'oak_slab 8',
    'coal 8', 'raw_iron 8', 'iron_ingot 16', 'gold_ingot 8', 'diamond 8', 'lapis_lazuli 8',
    'emerald 64', 'book 8', 'bread 8', 'golden_apple 4', 'obsidian 8', 'oak_boat 2',
    'glass_bottle 3', 'blaze_powder 4', 'potion 1',
  ];
  commands.push(...items.map(item => `give ${mainName} minecraft:${item}`));
  commands.push(`xp set ${mainName} 80 levels`);
  return rcon(...commands);
}

async function connect(username) {
  const bot = mineflayer.createBot({
    ...protocolCompatibility('1.21.1'),
    host: '127.0.0.1', port: 25565, username, auth: 'offline', version: '1.21.1',
    logErrors: false, checkTimeoutInterval: 30_000,
  });
  bot.on('error', error => protocolWarnings.push({ username, at: Date.now(), name: error.name, message: error.message }));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${username} spawn timeout`)), 45_000);
    bot.once('spawn', () => { clearTimeout(timer); resolve(); });
    bot.once('error', reject);
  });
  bot._client.on('error', recordProtocolWarning);
  return bot;
}

async function query(actions, name, input, expected = 'succeeded', predicate = () => true) {
  const startedAt = Date.now();
  let result, error;
  try { result = await actions.query(input); } catch (caught) { error = caught; }
  const actual = error ? 'threw' : result?.status ?? 'missing';
  const passed = actual === expected && predicate(result?.data, result);
  appendRow({ category: 'query', name, kind: input.type, input, expected, actual, passed,
    durationMs: Date.now() - startedAt, errorCode: error?.code ?? result?.error?.code,
    errorMessage: error?.message ?? (typeof result?.error === 'string' ? result.error : result?.error?.message), result: plain(result ?? error) });
  return result;
}

async function act(actions, name, input, expected = 'succeeded', options = {}) {
  const startedAt = Date.now();
  let result, error;
  try { result = await actions.execute(input, options.executeOptions); } catch (caught) { error = caught; }
  const actual = error ? 'threw' : result?.status ?? 'missing';
  const predicate = options.predicate ?? (() => true);
  const passed = (Array.isArray(expected) ? expected.includes(actual) : actual === expected) && predicate(result?.data, result);
  if (options.record !== false) {
    appendRow({ category: options.category ?? 'action', name, kind: options.category === 'operation' ? input.operation.type : input.type, input, expected, actual, passed,
      durationMs: Date.now() - startedAt, errorCode: error?.code ?? result?.error?.code,
      errorMessage: error?.message ?? result?.error?.message, result: plain(result ?? error) });
  }
  // A timeout/cancel receipt may arrive before its native operation settles. Drain
  // after recording the result so later independent probes do not inherit BUSY.
  if (actions.busy) {
    const settleStarted = Date.now();
    while (actions.busy && Date.now() - settleStarted < 12_000) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    appendRow({ category: 'harness', name: `${name} lease settlement`, kind: 'lease_settlement',
      expected: 'released', actual: actions.busy ? 'held' : 'released', passed: !actions.busy,
      durationMs: Date.now() - settleStarted, result: { busy: actions.busy } });
  }
  return result;
}

/**
 * Test driver policy, not product behavior: a ready window may legally contain
 * only zero-level offers. Record every attempt, preserve the product's
 * INSUFFICIENT_LEVEL rejection, close/reobserve, then let the driver explicitly
 * choose another offer. Never silently substitute an offer inside enchant.
 */
async function enchantWithAvailableOffer(actions, name, createInput, options = {}) {
  const startedAt = Date.now();
  const attempts = [];
  let result;
  for (const choice of [2, 1, 0]) {
    const input = await createInput(choice);
    result = await act(actions, `${name} offer ${choice}`, input, 'succeeded', {
      ...options, category: options.category ?? 'action', record: false,
    });
    attempts.push({ choice, input, result: plain(result) });
    if (result?.status === 'succeeded') break;
    if (result?.error?.code !== 'INSUFFICIENT_LEVEL') break;
    if (choice !== 0) await new Promise(resolve => setTimeout(resolve, 500));
  }
  const passed = result?.status === 'succeeded';
  const last = attempts.at(-1);
  appendRow({ category: options.category ?? 'action', name, kind: last?.input?.operation?.type ?? last?.input?.type ?? 'enchant',
    input: last?.input, expected: 'succeeded', actual: result?.status ?? 'missing', passed,
    durationMs: Date.now() - startedAt, errorCode: result?.error?.code,
    errorMessage: result?.error?.message, result: { attempts, accepted: passed, chosenOffer: passed ? last?.choice : null } });
  return result;
}

function skip(name, reason, category = 'action') {
  appendRow({ category, name, kind: 'prerequisite', expected: 'runnable', actual: 'skipped', passed: false,
    durationMs: 0, errorCode: 'PREREQUISITE_MISSING', errorMessage: reason, result: null });
}

async function navigate(actions, position, name = `navigate ${JSON.stringify(position)}`) {
  return act(actions, name, { type: 'navigate', position, range: 1 }, 'succeeded', { executeOptions: { timeoutMs: 20_000 } });
}

async function prepareConsumption(bot) {
  // Use a temporary server-side hunger effect so the consume action runs from a
  // reproducible non-full food state; clear it as soon as the client observes it.
  const output = rcon(`gamemode survival ${mainName}`,
    `effect give ${mainName} minecraft:hunger 10 255 true`);
  const deadline = Date.now() + 15_000;
  while (bot.food >= 20 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const hungry = bot.food < 20;
  rcon(`effect clear ${mainName} minecraft:hunger`);
  appendRow({ category: 'harness', name: 'consume fixture vitals', kind: 'fixture', expected: 'food < 20',
    actual: `food=${bot.food}/saturation=${bot.foodSaturation}/gameMode=${bot.game.gameMode}`, passed: hungry, durationMs: 0,
    result: { food: bot.food, saturation: bot.foodSaturation, gameMode: bot.game.gameMode, rcon: output } });
  return hungry;
}

async function waitForBot(bot, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (!predicate()) throw new Error(`Timed out waiting for ${label}`);
}

async function prepareHungerReflex(bot) {
  const output = rcon(`gamemode survival ${mainName}`,
    `effect give ${mainName} minecraft:hunger 10 255 true`);
  await waitForBot(bot, () => bot.food <= 14, 15_000, 'food <= 14');
  rcon(`effect clear ${mainName} minecraft:hunger`);
  await new Promise(resolve => setTimeout(resolve, 600));
  const food = bot.food, saturation = bot.foodSaturation;
  appendRow({ category: 'harness', name: 'hunger reflex fixture vitals', kind: 'fixture', expected: 'food <= 14',
    actual: `food=${food}/saturation=${saturation}/gameMode=${bot.game.gameMode}`,
    passed: food <= 14 && bot.game.gameMode === 'survival', durationMs: 0,
    result: { food, saturation, gameMode: bot.game.gameMode, rcon: output } });
}

async function snapshotSlotRef(actions, name) {
  const snapshot = actions.query({ type: 'snapshot' });
  const item = snapshot.data?.inventory?.find(entry => entry.name === name);
  if (!item) throw new Error(`No snapshot item for ${name}`);
  return { slot: item.slot, fingerprint: item.fingerprint };
}

function nearestEntity(bot, name, excludedIds = new Set()) {
  return Object.values(bot.entities)
    .filter(entry => !excludedIds.has(entry.id) && entry.isValid !== false && (entry.name === name || entry.username === name))
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0];
}

async function entityId(bot, name) {
  const entity = nearestEntity(bot, name);
  if (!entity) throw new Error(`Entity ${name} not observed`);
  return entity.id;
}

async function waitForEntityId(bot, name, timeoutMs = 5_000, excludedIds = new Set()) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entity = nearestEntity(bot, name, excludedIds);
    if (entity) return entity.id;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const entity = nearestEntity(bot, name, excludedIds);
  if (!entity) throw new Error(`Entity ${name} not observed`);
  return entity.id;
}

function nearestEntityAt(bot, name, spot, tolerance = 2) {
  return Object.values(bot.entities)
    .filter(entry => entry.isValid !== false && (entry.name === name || entry.username === name)
      && Math.hypot(entry.position.x - spot.x, entry.position.z - spot.z) <= tolerance)
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0];
}

async function waitForEntityIdAt(bot, name, spot, timeoutMs = 5_000, tolerance = 2) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const entity = nearestEntityAt(bot, name, spot, tolerance);
    if (entity) return entity.id;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const entity = nearestEntityAt(bot, name, spot, tolerance);
  if (!entity) throw new Error(`Entity ${name} not observed near ${JSON.stringify(spot)}`);
  return entity.id;
}

function entityRefAt(actions, name, spot, tolerance = 2) {
  const result = actions.query({ type: 'observe_targets', entityNames: [name], radius: 16, limit: 16 });
  if (result.status !== 'succeeded') throw new Error(`Entity observation failed: ${JSON.stringify(result)}`);
  const target = result.data.targets.find(entry => entry.kind === 'entity' && entry.name === name
    && Math.hypot(entry.position.x - spot.x, entry.position.z - spot.z) <= tolerance);
  if (!target) throw new Error(`No observed entity reference for ${name} near ${JSON.stringify(spot)}`);
  return target.ref;
}

function inspectRef(actions, position) {
  const result = actions.query({ type: 'inspect_block', position });
  if (result.status !== 'succeeded' || !result.data?.ref) {
    throw new Error(`No inspected block reference at ${JSON.stringify(position)}`);
  }
  return result.data.ref;
}

function registerPositionRef(actions, position) {
  const result = actions.query({ type: 'register_position', position });
  if (result.status !== 'succeeded' || !result.data?.target?.ref) {
    throw new Error(`Position registration failed at ${JSON.stringify(position)}`);
  }
  return result.data.target.ref;
}

function recordEngageCleanup(bot, name) {
  const controls = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'];
  const held = controls.filter(control => bot.getControlState(control));
  const usingItem = bot.usingHeldItem === true;
  appendRow({ category: 'harness', name, kind: 'combat_cleanup',
    expected: 'no movement/sneak control held and item use lowered',
    actual: `controls=${held.join(',') || 'none'};usingHeldItem=${usingItem}`,
    passed: held.length === 0 && !usingItem, durationMs: 0,
    result: { controls: Object.fromEntries(controls.map(control => [control, bot.getControlState(control)])),
      usingHeldItem: bot.usingHeldItem, offhand: bot.inventory.slots[45]?.name ?? null } });
}

function nearbyDropSpot(bot) {
  const base = bot.entity.position.floored();
  for (const [dx, dz] of [[3, 0], [-3, 0], [0, 3], [0, -3]]) {
    const x = base.x + dx, z = base.z + dz;
    const feet = bot.blockAt(new Vec3(x, base.y, z));
    const below = bot.blockAt(new Vec3(x, base.y - 1, z));
    if (feet && ['air', 'cave_air', 'void_air'].includes(feet.name)
        && below && !['air', 'cave_air', 'void_air', 'water', 'lava'].includes(below.name)) {
      return { x: x + 0.5, y: base.y + 0.2, z: z + 0.5 };
    }
  }
  return { x: center.x + 0.5, y: center.y + 0.2, z: center.z + 0.5 };
}

async function runFocus(bot, actions) {
  await query(actions, 'enchant bookshelf fixture', { type: 'find_blocks', names: ['bookshelf'], radius: 8, limit: 32 }, 'succeeded', data => (data?.blocks?.length ?? 0) >= 10);
  await navigate(actions, { x: 99, y: 81, z: 101 }, 'focus navigate to enchant table');
  rcon(`xp set ${mainName} 100 levels`);
  const xpDeadline = Date.now() + 5_000;
  while (bot.experience.level < 100 && Date.now() < xpDeadline) await new Promise(resolve => setTimeout(resolve, 50));
  const observations = [];
  const recordWindow = (label, w) => observations.push({ event: label, at: Date.now(),
    levels: w.enchantments?.map(offer => offer.level) ?? [],
    target: plain(w.slots?.[0] ?? null), lapis: plain(w.slots?.[1] ?? null),
    lapisInventory: bot.inventory.items().filter(item => item.name === 'lapis_lazuli').map(item => ({ slot: item.slot, count: item.count })) });
  const onWindowOpen = w => {
    if (!w.type?.startsWith('minecraft:enchant')) return;
    w.on('ready', () => recordWindow('ready', w));
    w.on('updateSlot', slot => { if (slot === 0 || slot === 1) recordWindow(`slot:${slot}`, w); });
  };
  const onProgress = packet => { if (bot.currentWindow?.id === packet.windowId) recordWindow(`property:${packet.property}=${packet.value}`, bot.currentWindow); };
  bot.on('windowOpen', onWindowOpen); bot._client.on('craft_progress_bar', onProgress);
  const enchanted = await enchantWithAvailableOffer(actions, 'focus enchant',
    async choice => ({ type: 'enchant', position: blocks.enchant, target: await snapshotSlotRef(actions, 'diamond_sword'), choice, maxLevelCost: 3 }),
    { executeOptions: { timeoutMs: 20_000 } });
  bot.removeListener('windowOpen', onWindowOpen); bot._client.removeListener('craft_progress_bar', onProgress);
  appendRow({ category: 'harness', name: 'enchant window observations', kind: 'enchantment_events', expected: 'positive chosen offer',
    actual: enchanted?.data?.requiredLevel ?? 'no result', passed: (enchanted?.data?.requiredLevel ?? 0) > 0,
    durationMs: 0, result: observations });

  await act(actions, 'equip bread', { type: 'equip', item: 'bread', destination: 'hand' });
  await prepareConsumption(bot);
  await act(actions, 'focus consume', { type: 'consume' }, 'succeeded', { executeOptions: { timeoutMs: 10_000 } });
}

async function runNative(bot, actions) {
  const position = bot.entity.position.floored();
  await query(actions, 'snapshot baseline', { type: 'snapshot', radius: 16 });
  await query(actions, 'observe_inventory baseline', { type: 'observe_inventory', offset: 0, limit: 16 });
  await query(actions, 'register_position', { type: 'register_position', position });
  await query(actions, 'inspect_block', { type: 'inspect_block', position: blocks.table });
  await query(actions, 'find_blocks', { type: 'find_blocks', names: ['crafting_table', 'furnace', 'chest', 'oak_log'], radius: 16, limit: 32 });
  await query(actions, 'observe_targets blocks/entities', { type: 'observe_targets', blockNames: ['crafting_table'], entityKinds: ['mob', 'player'], radius: 16, limit: 16 });
  await query(actions, 'operation_schema', { type: 'operation_schema', types: ['dig', 'place', 'craft'] });
  await query(actions, 'recipes', { type: 'recipes', item: 'oak_planks' });
  const lookup = await query(actions, 'recipe_lookup', { type: 'recipe_lookup', item: 'oak_planks' });
  const recipeRef = lookup?.data?.recipes?.[0]?.recipeRef;
  if (recipeRef) await query(actions, 'recipe_evaluate', { type: 'recipe_evaluate', item: 'oak_planks', recipeRef, count: 4 });
  else skip('recipe_evaluate', 'No recipe reference returned', 'query');
  await query(actions, 'requirements_expand', { type: 'requirements_expand', goals: [{ item: 'crafting_table', count: 1 }], mode: 'total' });
  await query(actions, 'crafting_options', { type: 'crafting_options', goals: [{ item: 'crafting_table', count: 1 }], mode: 'total', includeDependencies: true });
  await query(actions, 'container_memory', { type: 'container_memory', items: ['oak_log'], limit: 16 });
  await query(actions, 'verify inventory false', { type: 'verify', condition: { kind: 'inventory_at_least', item: 'dirt', count: 1000 } }, 'succeeded', data => data?.value === false);
  await query(actions, 'verify dimension', { type: 'verify', condition: { kind: 'dimension_is', dimension: 'overworld' } }, 'succeeded', data => data?.value === true);
  await query(actions, 'verify block', { type: 'verify', condition: { kind: 'block_is', position: blocks.table, name: 'crafting_table' } }, 'succeeded', data => data?.value === true);
  await query(actions, 'verify health', { type: 'verify', condition: { kind: 'health_at_least', health: 10 } }, 'succeeded', data => data?.value === true);
  await query(actions, 'scan_surroundings', { type: 'scan_surroundings', radius: 16, verticalDown: 4, verticalUp: 8, maxStructures: 6, focus: 'all' },
    'succeeded', data => data?.scope === 'loaded_client_chunks' && Array.isArray(data?.structures)
      && (data?.terrain?.dominantSurface?.length ?? 0) > 0);
  await query(actions, 'inspect_local_grid', { type: 'inspect_local_grid', radius: 3, yDown: 2, yUp: 2 },
    'succeeded', data => Array.isArray(data?.layers) && data.layers.length > 0
      && Array.isArray(data?.blockSummary) && Boolean(data?.botFeet));

  {
    let zombieId;
    try { zombieId = await waitForEntityIdAt(bot, 'zombie', combatZombie, 5_000); }
    catch (error) { skip('engage_entity normal zombie', error.message); }
    if (zombieId !== undefined) {
      await act(actions, 'engage_entity normal zombie', {
        type: 'engage_entity', entityId: zombieId, durationMs: 8_000, retreatHealth: 6,
      }, 'succeeded', {
        predicate: data => data?.evidence === 'combat_engagement_completed'
          && data?.swings >= 1 && data?.targetGone === true,
        executeOptions: { timeoutMs: 20_000 },
      });
      recordEngageCleanup(bot, 'engage_entity cleanup');
    }
  }

  await act(actions, 'wait', { type: 'wait', durationMs: 50 });
  await act(actions, 'wait_ticks', { type: 'wait_ticks', ticks: 5 });
  await act(actions, 'look', { type: 'look', yaw: 0.2, pitch: 0 });
  await act(actions, 'look_at', { type: 'look_at', position: { x: 100, y: 82, z: 104 } });
  const targetPlayer = await entityId(bot, targetName);
  await query(actions, 'verify entity near', { type: 'verify', condition: { kind: 'entity_near', entityId: targetPlayer, distance: 10 } }, 'succeeded', data => data?.value === true);
  await act(actions, 'look_at_entity', { type: 'look_at_entity', entityId: targetPlayer, part: 'head' });
  await act(actions, 'follow', { type: 'follow', entityId: targetPlayer, distance: 2, durationMs: 500 }, 'succeeded', { executeOptions: { timeoutMs: 15_000 } });
  await act(actions, 'select_slot', { type: 'select_slot', slot: 0 });
  await act(actions, 'move_ticks', { type: 'move_ticks', controls: ['forward'], ticks: 5 });
  await act(actions, 'move', { type: 'move', controls: ['forward'], durationMs: 100 });
  await act(actions, 'wait_until', { type: 'wait_until', condition: { kind: 'health_at_least', health: 10 } });
  await act(actions, 'say', { type: 'say', message: 'SIM all-live native probe' });
  await act(actions, 'close_window idle', { type: 'close_window' });
  await act(actions, 'clear_cursor idle', { type: 'clear_cursor' });
  await act(actions, 'conflicting controls rejected', { type: 'move', controls: ['forward', 'back'], durationMs: 10 }, 'failed', { predicate: (_, result) => result?.error?.code === 'CONFLICTING_CONTROLS' });

  const cancel = new AbortController();
  const pending = actions.execute({ type: 'wait', durationMs: 5000 }, { signal: cancel.signal });
  setTimeout(() => cancel.abort(new Error('live probe cancellation')), 50);
  const cancelled = await pending;
  appendRow({ category: 'action', name: 'cancel wait', kind: 'wait', input: { type: 'wait', durationMs: 5000 }, expected: 'cancelled',
    actual: cancelled.status, passed: cancelled.status === 'cancelled', durationMs: cancelled.finishedAt - cancelled.startedAt,
    errorCode: cancelled.error?.code, errorMessage: cancelled.error?.message, result: plain(cancelled) });
  await pending;
  while (actions.busy) await new Promise(resolve => setTimeout(resolve, 20));
  await act(actions, 'timeout wait', { type: 'wait', durationMs: 5000 }, 'timed_out', { executeOptions: { timeoutMs: 50 } });
  while (actions.busy) await new Promise(resolve => setTimeout(resolve, 20));
  const busyPending = actions.execute({ type: 'wait', durationMs: 300 });
  await act(actions, 'busy exclusion', { type: 'wait', durationMs: 1 }, 'busy');
  await busyPending;
  while (actions.busy) await new Promise(resolve => setTimeout(resolve, 20));

  await navigate(actions, { x: 95, y: 80, z: 100 }, 'navigate to log');
  await act(actions, 'dig', { type: 'dig', position: blocks.log });
  await new Promise(resolve => setTimeout(resolve, 500));
  await navigate(actions, { x: 93, y: 80, z: 100 }, 'navigate to placement');
  await act(actions, 'equip dirt', { type: 'equip', item: 'dirt', destination: 'hand' });
  await act(actions, 'look at placement support', { type: 'look_at', position: { x: 93.5, y: 79.5, z: 101.5 } });
  await act(actions, 'place', { type: 'place', reference: { x: 93, y: 79, z: 101 }, face: 'up' });
  await act(actions, 'unequip hand', { type: 'unequip', destination: 'hand' });
  await act(actions, 'equip pickaxe', { type: 'equip', item: 'diamond_pickaxe', destination: 'hand' });
  await act(actions, 'unequip hand after pickaxe', { type: 'unequip', destination: 'hand' });
  await act(actions, 'make inventory room', { type: 'toss', item: 'cobblestone', count: 8 });

  await navigate(actions, { x: 101, y: 81, z: 103 }, 'navigate to stairs placement');
  await act(actions, 'equip stairs', { type: 'equip', item: 'oak_stairs', destination: 'hand' });
  await act(actions, 'place stairs precise', {
    type: 'place', reference: blocks.stairsSupport, face: 'north', half: 'top',
    lookYaw: Math.PI / 2, lookPitch: 0.2,
  }, 'succeeded', { executeOptions: { timeoutMs: 10_000 } });
  appendRow({ category: 'harness', name: 'place stairs look state', kind: 'look_state',
    expected: 'yaw≈π/2 pitch≈0.2', actual: `yaw=${bot.entity.yaw.toFixed(4)} pitch=${bot.entity.pitch.toFixed(4)}`,
    passed: Math.abs(bot.entity.yaw - Math.PI / 2) <= 0.02 && Math.abs(bot.entity.pitch - 0.2) <= 0.02,
    durationMs: 0, result: { yaw: bot.entity.yaw, pitch: bot.entity.pitch } });
  await query(actions, 'inspect stairs half/facing', {
    type: 'inspect_block', position: { x: blocks.stairsSupport.x, y: blocks.stairsSupport.y, z: blocks.stairsSupport.z - 1 },
  }, 'succeeded', data => data?.known === true && data?.name === 'oak_stairs'
    && data?.properties?.half === 'top' && data?.properties?.facing === 'west');
  await navigate(actions, { x: 108, y: 81, z: 103 }, 'navigate to slab placement');
  await act(actions, 'equip slab', { type: 'equip', item: 'oak_slab', destination: 'hand' });
  await act(actions, 'place slab precise', {
    type: 'place', reference: blocks.slabSupport, face: 'north', half: 'top',
  }, 'succeeded', { executeOptions: { timeoutMs: 10_000 } });
  await query(actions, 'inspect slab top', {
    type: 'inspect_block', position: { x: blocks.slabSupport.x, y: blocks.slabSupport.y, z: blocks.slabSupport.z - 1 },
  }, 'succeeded', data => data?.name === 'oak_slab' && data?.properties?.type === 'top');

  await act(actions, 'craft planks', { type: 'craft', item: 'oak_planks', repetitions: 2 });
  await navigate(actions, { x: 96, y: 81, z: 101 }, 'navigate to crafting table');
  await act(actions, 'craft_output sticks', { type: 'craft_output', item: 'stick', outputCount: 8, table: blocks.table }, 'succeeded', { executeOptions: { timeoutMs: 20_000 } });
  await act(actions, 'toss', { type: 'toss', item: 'cobblestone', count: 1 });

  await navigate(actions, { x: 96, y: 81, z: 101 }, 'navigate to chest');
  await act(actions, 'container_inspect', { type: 'container_inspect', position: blocks.chest });
  await act(actions, 'container_transfer deposit', { type: 'container_transfer', position: blocks.chest, direction: 'deposit', item: 'oak_log', count: 4 });
  await act(actions, 'container_transfer withdraw', { type: 'container_transfer', position: blocks.chest, direction: 'withdraw', item: 'oak_log', count: 2 });
  await query(actions, 'container_memory after transfer', { type: 'container_memory', items: ['oak_log'], limit: 16 });
  const chest = bot.blockAt(new Vec3(blocks.chest.x, blocks.chest.y, blocks.chest.z));
  if (!chest) throw new Error('Chest fixture block is not loaded');
  await bot.openContainer(chest);
  await new Promise(resolve => setTimeout(resolve, 500));
  await act(actions, 'close_window open chest', { type: 'close_window' });
  await bot.openContainer(chest);
  await new Promise(resolve => setTimeout(resolve, 500));
  await act(actions, 'close_window cursor fixture', { type: 'close_window' });
  // clear_cursor intentionally operates on the player's inventory window only.
  // Seed its client-side cursor stack deterministically; the action still sends
  // real clicks and verifies the resulting cursor state.
  const cursorItem = bot.inventory.slots[bot.inventory.inventoryStart];
  if (cursorItem) {
    bot.inventory.selectedItem = new cursorItem.constructor(cursorItem.type, cursorItem.count, cursorItem.metadata, cursorItem.nbt);
    await act(actions, 'clear_cursor occupied', { type: 'clear_cursor' }, 'succeeded', {
      predicate: data => data?.cleared === true && data?.count === cursorItem.count,
    });
  } else skip('clear_cursor occupied', 'No player inventory stack available for cursor fixture');
  if (bot.currentWindow) await bot.closeWindow(bot.currentWindow);

  const source = await snapshotSlotRef(actions, 'oak_planks');
  const snapshot = actions.query({ type: 'snapshot' });
  const occupied = new Set(snapshot.data.inventory.map(item => item.slot));
  const destinationSlot = Array.from({ length: 36 }, (_, index) => index + 9).find(slot => !occupied.has(slot) && slot !== source.slot);
  if (destinationSlot !== undefined) {
    await act(actions, 'inventory_move', { type: 'inventory_move', source, destinationSlot });
  } else skip('inventory_move', 'No empty inventory slot available');

  await navigate(actions, { x: 95, y: 81, z: 101 }, 'navigate to chest top placement');
  await act(actions, 'equip dirt for chest top', { type: 'equip', item: 'dirt', destination: 'hand' });
  await act(actions, 'place dirt sneaking on chest', {
    type: 'place', reference: blocks.chest, face: 'up', sneak: true,
  }, 'succeeded', { executeOptions: { timeoutMs: 10_000 } });
  await new Promise(resolve => setTimeout(resolve, 250));
  appendRow({ category: 'harness', name: 'sneak placement kept chest closed', kind: 'window_state',
    expected: 'no window open', actual: bot.currentWindow ? bot.currentWindow.type ?? 'window' : 'none',
    passed: bot.currentWindow == null, durationMs: 0,
    result: bot.currentWindow ? plain({ type: bot.currentWindow.type, title: bot.currentWindow.title }) : null });
  await query(actions, 'inspect chest top dirt', {
    type: 'inspect_block', position: { x: blocks.chest.x, y: blocks.chest.y + 1, z: blocks.chest.z },
  }, 'succeeded', data => data?.name === 'dirt');

  await navigate(actions, { x: 96, y: 81, z: 101 }, 'navigate to furnace');
  await act(actions, 'furnace_inspect', { type: 'furnace_inspect', position: blocks.furnace });
  await act(actions, 'furnace_put input', { type: 'furnace_put', position: blocks.furnace, slot: 'input', item: 'raw_iron', count: 1 });
  await act(actions, 'furnace_put fuel', { type: 'furnace_put', position: blocks.furnace, slot: 'fuel', item: 'coal', count: 1 });
  await new Promise(resolve => setTimeout(resolve, 12_000));
  await act(actions, 'furnace_take output', { type: 'furnace_take', position: blocks.furnace, slot: 'output', expectedItem: 'iron_ingot', minCount: 1 }, 'succeeded', { executeOptions: { timeoutMs: 20_000 } });

  await act(actions, 'brewing_inspect version gate', { type: 'brewing_inspect', position: blocks.brewing }, 'failed', { predicate: (_, result) => result?.error?.code === 'VERSION_MISMATCH' });
  await act(actions, 'brewing_put version gate', { type: 'brewing_put', position: blocks.brewing, source: { slot: 9, fingerprint: '0'.repeat(64) }, destinationSlot: 0 }, 'failed', { predicate: (_, result) => result?.error?.code === 'VERSION_MISMATCH' });
  await act(actions, 'brewing_take version gate', { type: 'brewing_take', position: blocks.brewing, slot: 0, fingerprint: '0'.repeat(64) }, 'failed', { predicate: (_, result) => result?.error?.code === 'VERSION_MISMATCH' });

  await act(actions, 'navigate to villager', { type: 'navigate', position: { x: 102, y: 81, z: 103 }, range: 0.5 }, 'succeeded', { executeOptions: { timeoutMs: 20_000 } });
  const villager = await entityId(bot, 'villager');
  const trades = await act(actions, 'trade_inspect', { type: 'trade_inspect', entityId: villager });
  const offer = [...(trades?.data?.offers ?? [])].filter(entry => entry.input?.name === 'emerald' && entry.output?.name !== 'emerald')
    .sort((a, b) => a.price - b.price)[0];
  if (offer) await act(actions, 'trade', { type: 'trade', entityId: villager, offerFingerprint: offer.fingerprint, repetitions: 1 });
  else skip('trade', 'No emerald-input villager offer observed');

  await navigate(actions, { x: 99, y: 81, z: 101 }, 'navigate to enchant table');
  rcon(`xp set ${mainName} 100 levels`);
  await enchantWithAvailableOffer(actions, 'enchant',
    async choice => ({ type: 'enchant', position: blocks.enchant, target: await snapshotSlotRef(actions, 'diamond_sword'), choice, maxLevelCost: 3 }),
    { executeOptions: { timeoutMs: 45_000 } });
  await navigate(actions, { x: 98, y: 81, z: 101 }, 'navigate to anvil');
  const anvilRef = await snapshotSlotRef(actions, 'diamond_pickaxe');
  await act(actions, 'anvil rename', { type: 'anvil', position: blocks.anvil, target: anvilRef, rename: 'SIM Live Pick', maxLevelCost: 5 }, 'succeeded', { executeOptions: { timeoutMs: 20_000 } });
  const bookGive = rcon(`give ${mainName} minecraft:enchanted_book[stored_enchantments={levels:{"minecraft:sharpness":1}}] 1`);
  appendRow({ category: 'harness', name: 'anvil enchanted book fixture', kind: 'fixture', expected: 'give accepted',
    actual: bookGive, passed: !/error|unknown|failed/iu.test(bookGive), durationMs: 0, result: { rcon: bookGive } });
  await new Promise(resolve => setTimeout(resolve, 300));
  try {
    const swordRef = await snapshotSlotRef(actions, 'diamond_sword');
    const bookRef = await snapshotSlotRef(actions, 'enchanted_book');
    await act(actions, 'anvil enchant combine', {
      type: 'anvil', position: blocks.anvil, target: swordRef, second: bookRef, maxLevelCost: 39,
    }, 'succeeded', {
      predicate: data => data?.evidence === 'client_anvil_output'
        && Array.isArray(data?.enchants) && data.enchants.some(enchant => enchant.name === 'sharpness' && enchant.lvl >= 1),
      executeOptions: { timeoutMs: 20_000 },
    });
  } catch (error) {
    skip('anvil enchant combine', `enchanted book fixture unavailable: ${error.message}`);
  }

  await act(actions, 'equip bread', { type: 'equip', item: 'bread', destination: 'hand' });
  await prepareConsumption(bot);
  await act(actions, 'consume', { type: 'consume' }, 'succeeded', { executeOptions: { timeoutMs: 10_000 } });
  await act(actions, 'equip bow', { type: 'equip', item: 'bow', destination: 'hand' });
  await act(actions, 'look upward before bow', { type: 'look', yaw: 0, pitch: -1.2 });
  await act(actions, 'use_item bow', { type: 'use_item', durationMs: 100 });
  await act(actions, 'use_item_ticks bow', { type: 'use_item_ticks', ticks: 20 });
  await act(actions, 'equip shield offhand', { type: 'equip', item: 'shield', destination: 'off-hand' });
  await act(actions, 'use_item offhand shield', { type: 'use_item', durationMs: 100, offHand: true });
  await act(actions, 'use_item_ticks offhand shield', { type: 'use_item_ticks', ticks: 10, offHand: true });

  rcon('fill 97 78 93 106 80 106 minecraft:water',
    `tp ${mainName} 96.5 81 104.5`);
  await new Promise(resolve => setTimeout(resolve, 750));
  await act(actions, 'equip fishing rod', { type: 'equip', item: 'fishing_rod', destination: 'hand' });
  await act(actions, 'look at fishing water', { type: 'look_at', position: { x: 101, y: 81, z: 103 } });
  const fishingEvents = [];
  const fishingParticles = [];
  const onBobberSpawn = entity => { if (entity.name === 'fishing_bobber') fishingEvents.push({ event: 'spawn', at: Date.now(), id: entity.id, position: plain(entity.position) }); };
  const onBobberGone = entity => { if (entity.name === 'fishing_bobber') fishingEvents.push({ event: 'gone', at: Date.now(), id: entity.id, position: plain(entity.position) }); };
  const onParticle = packet => { fishingParticles.push({ at: Date.now(), x: packet.x, y: packet.y, z: packet.z,
    particle: packet.particle?.type, particleId: packet.particleId, amount: packet.amount ?? packet.particles }); };
  bot.on('entitySpawn', onBobberSpawn); bot.on('entityGone', onBobberGone); bot._client.on('world_particles', onParticle);
  await act(actions, 'fish_once', { type: 'fish_once' }, 'succeeded', { executeOptions: { timeoutMs: 90_000 } });
  bot.removeListener('entitySpawn', onBobberSpawn); bot.removeListener('entityGone', onBobberGone); bot._client.removeListener('world_particles', onParticle);
  appendRow({ category: 'harness', name: 'fishing bobber observations', kind: 'fishing_events', expected: 'spawn observed',
    actual: fishingEvents.length ? fishingEvents.map(event => event.event).join(',') : 'none', passed: fishingEvents.some(event => event.event === 'spawn'),
    durationMs: 0, result: { events: fishingEvents, particles: fishingParticles } });

  // Leave the fishing lane before pathfinding; navigation itself is already
  // exercised repeatedly on dry routes above.
  rcon('fill 97 78 93 106 80 106 minecraft:air',
    'fill 97 79 93 106 79 106 minecraft:stone');
  await new Promise(resolve => setTimeout(resolve, 250));
  rcon(`tp ${mainName} 100.5 81 97.5`);
  await new Promise(resolve => setTimeout(resolve, 750));
  await navigate(actions, { x: 100, y: 81, z: 97 }, 'navigate to zombie');
  const oldZombieIds = new Set(Object.values(bot.entities).filter(entity => entity.name === 'zombie').map(entity => entity.id));
  const zombieSpawn = rcon(`execute at ${mainName} run kill @e[type=minecraft:zombie,distance=0..12]`,
    `summon minecraft:zombie 99 81 97 {NoAI:1b,PersistenceRequired:1b,Invulnerable:1b,Fire:0s}`);
  appendRow({ category: 'harness', name: 'zombie summon command', kind: 'fixture', expected: 'summon accepted',
    actual: zombieSpawn, passed: !/error|unknown|failed/iu.test(zombieSpawn), durationMs: 0, result: { rcon: zombieSpawn } });
  let zombie;
  try {
    zombie = await waitForEntityId(bot, 'zombie', 5_000, oldZombieIds);
  } catch (error) {
    const zombieCount = rcon('execute unless entity @e[type=minecraft:zombie,limit=1] run return 1');
    skip('attack_once zombie', `${error.message}; rcon=${zombieCount}; botHealth=${bot.health}; position=${JSON.stringify(plain(bot.entity.position))}; entities=${Object.values(bot.entities).map(entity => entity.name).join(',')}`, 'action');
  }
  if (zombie !== undefined) {
    const observedZombie = bot.entities[zombie];
    const eye = bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0);
    appendRow({ category: 'harness', name: 'zombie attack reach', kind: 'fixture', expected: 'eye distance <= 3',
      actual: observedZombie ? eye.distanceTo(observedZombie.position).toFixed(3) : 'missing',
      passed: !!observedZombie && eye.distanceTo(observedZombie.position) <= 3, durationMs: 0,
      result: { botPosition: plain(bot.entity.position), entityPosition: observedZombie ? plain(observedZombie.position) : null } });
    await act(actions, 'equip sword', { type: 'equip', item: 'diamond_sword', destination: 'hand' });
    await act(actions, 'attack_once zombie', { type: 'attack_once', entityId: zombie });
  }
  rcon(`tp ${mainName} 103.5 80 103.5`);
  await new Promise(resolve => setTimeout(resolve, 500));
  await navigate(actions, { x: 103, y: 80, z: 103 }, 'navigate back to villager');
  const currentVillager = await entityId(bot, 'villager');
  await act(actions, 'activate_entity villager', { type: 'activate_entity', entityId: currentVillager }, 'failed',
    { predicate: (_, result) => result?.error?.code === 'WINDOW_ACTION_REQUIRED' });
  if (bot.currentWindow) await act(actions, 'close_window villager', { type: 'close_window' });

  await navigate(actions, { x: 107, y: 80, z: 108 }, 'navigate to boat placement');
  await act(actions, 'equip boat', { type: 'equip', item: 'oak_boat', destination: 'hand' });
  rcon(`execute at ${mainName} run kill @e[type=minecraft:item,distance=0..6]`);
  const placementEvents = [];
  const onPlacementSpawn = entity => placementEvents.push({ event: 'spawn', id: entity.id, name: entity.name, position: plain(entity.position) });
  const onPlacementGone = entity => placementEvents.push({ event: 'gone', id: entity.id, name: entity.name, position: plain(entity.position) });
  bot.on('entitySpawn', onPlacementSpawn); bot.on('entityGone', onPlacementGone);
  const placedBoat = await act(actions, 'place_entity boat', { type: 'place_entity', reference: { x: 108, y: 79, z: 108 }, face: 'up' });
  bot.removeListener('entitySpawn', onPlacementSpawn); bot.removeListener('entityGone', onPlacementGone);
  appendRow({ category: 'harness', name: 'boat placement observations', kind: 'entity_events', expected: 'matching boat spawn observed',
    actual: placementEvents.length ? placementEvents.map(event => `${event.event}:${event.name}`).join(',') : 'none',
    passed: placementEvents.some(event => event.event === 'spawn' && /boat|raft/.test(event.name)), durationMs: 0,
    result: { events: placementEvents, heldItem: bot.heldItem?.name ?? null,
      boatCount: bot.inventory.items().filter(item => item.name === 'oak_boat').reduce((sum, item) => sum + item.count, 0),
      boats: Object.values(bot.entities).filter(entity => /boat|raft/.test(entity.name)).map(entity => ({ id: entity.id, name: entity.name, position: plain(entity.position), isValid: entity.isValid })) } });
  const boatId = placedBoat?.data?.entityId;
  if (boatId !== undefined) {
    const vehicleEvents = [];
    const onVehicleMount = () => vehicleEvents.push({ event: 'mount', at: Date.now(), vehicleId: bot.vehicle?.id ?? null });
    const onVehicleDismount = vehicle => vehicleEvents.push({ event: 'dismount', at: Date.now(), vehicleId: vehicle?.id ?? null });
    const writeVehiclePacket = bot._client.write.bind(bot._client);
    bot._client.write = (name, packet) => {
      if (name === 'steer_vehicle') vehicleEvents.push({ event: 'steer_vehicle', at: Date.now(), packet: plain(packet) });
      return writeVehiclePacket(name, packet);
    };
    bot.on('mount', onVehicleMount); bot.on('dismount', onVehicleDismount);
    await act(actions, 'activate_entity_at boat', { type: 'activate_entity_at', entityId: boatId, offset: { x: 0, y: 0.5, z: 0 } });
    if (bot.vehicle) await act(actions, 'dismount after entity_at', { type: 'dismount' });
    await act(actions, 'mount boat', { type: 'mount', entityId: boatId });
    await act(actions, 'vehicle_control', { type: 'vehicle_control', left: 0, forward: 1, ticks: 10 });
    await act(actions, 'dismount', { type: 'dismount' });
    bot.removeListener('mount', onVehicleMount); bot.removeListener('dismount', onVehicleDismount); bot._client.write = writeVehiclePacket;
    appendRow({ category: 'harness', name: 'vehicle relation observations', kind: 'vehicle_events', expected: 'mount and dismount observed',
      actual: vehicleEvents.map(event => event.event).join(','), passed: vehicleEvents.some(event => event.event === 'dismount') && !bot.vehicle,
      durationMs: 0, result: { events: vehicleEvents, vehicleId: bot.vehicle?.id ?? null } });
  } else skip('mount/vehicle_control/dismount', 'Boat placement did not return an entity id');

  await navigate(actions, { x: 93, y: 81, z: 101 }, 'navigate to note block');
  await act(actions, 'activate_block note', { type: 'activate_block', position: blocks.note });
  await act(actions, 'activate_block crafting table rejected', { type: 'activate_block', position: blocks.table }, 'failed', { predicate: (_, result) => result?.error?.code === 'WINDOW_ACTION_REQUIRED' });
  await act(actions, 'operate gateway wait', { type: 'operate', operation: { type: 'wait', durationMs: 20 } });
}

async function settleLease(actions, name = 'lease settlement', timeoutMs = 15_000) {
  const startedAt = Date.now();
  while (actions.busy && Date.now() - startedAt < timeoutMs) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  appendRow({ category: 'harness', name, kind: 'lease_settlement', expected: 'released',
    actual: actions.busy ? 'held' : 'released', passed: !actions.busy,
    durationMs: Date.now() - startedAt, result: { busy: actions.busy } });
  return !actions.busy;
}

async function controllerSkill(actions, controller, name, skill, params, predicate = () => true) {
  const startedAt = Date.now();
  const result = await controller.execute({
    taskId: `live-${name}`, planRevision: 1,
    step: { id: `${name}-step`, actions: [], skill: { id: skill, params }, timeoutMs: 90_000 },
  });
  appendRow({ category: 'skill', name, kind: skill, input: params, expected: 'ok', actual: result.status,
    passed: result.status === 'ok' && predicate(result.data, result), durationMs: Date.now() - startedAt,
    errorCode: result.error?.code, errorMessage: result.error?.message, result: plain(result) });
  await settleLease(actions);
  return result;
}

async function runSkills(bot, actions) {
  const registry = createCompanionSkills();
  const controller = new ActionController(actions, registry);

  {
    let zombieRef;
    try { zombieRef = entityRefAt(actions, 'zombie', combatZombie, 2); }
    catch (error) { skip('combat_engage target zombie', error.message, 'skill'); }
    if (zombieRef) {
      await controllerSkill(actions, controller, 'combat_engage target zombie', 'combat_engage', {
        mode: 'target', targetRef: zombieRef, count: 1, radius: 16, durationMs: 10_000, collectDrops: false,
      }, data => data?.output?.defeated >= 1
        && data?.output?.engagedTargets?.includes('zombie') === true);
      recordEngageCleanup(bot, 'skill combat_engage cleanup');
    }
  }

  await controllerSkill(actions, controller, 'gather_wood', 'gather_wood', {
    woodType: 'oak_log', count: 1, searchRadius: 16, maxTrees: 2,
  }, data => data?.output?.collected >= 1);

  await controllerSkill(actions, controller, 'mine_blocks cobblestone', 'mine_blocks', {
    block: 'cobblestone', count: 1, searchRadius: 16,
  }, data => data?.output?.collected >= 1);

  await controllerSkill(actions, controller, 'craft_item', 'craft_item', {
    item: 'oak_planks', count: 4, searchRadius: 8,
  }, data => data?.output?.crafted >= 4);

  const furnaceRef = inspectRef(actions, blocks.furnace);
  await controllerSkill(actions, controller, 'smelt_items raw_iron', 'smelt_items', {
    furnaceRef, input: 'raw_iron', output: 'iron_ingot', count: 1, fuel: 'coal', fuelCount: 1,
  }, data => data?.output?.smelted >= 1);

  await controllerSkill(actions, controller, 'store_items explicit chest position', 'store_items', {
    position: blocks.chest, item: 'cobblestone', count: 4, searchRadius: 16,
  }, data => data?.output?.deposited >= 4);

  await controllerSkill(actions, controller, 'fetch_items explicit chest', 'fetch_items', {
    items: [{ item: 'cobblestone', count: 4 }], positions: [blocks.chest], searchRadius: 16,
  }, data => (data?.output?.withdrawn?.cobblestone ?? 0) >= 4 && (data?.output?.missing?.length ?? 1) === 0);

  await controllerSkill(actions, controller, 'store_items auto container', 'store_items', {
    item: 'dirt', count: 2, searchRadius: 16, maxContainers: 4,
  }, data => data?.output?.deposited >= 2);

  await controllerSkill(actions, controller, 'fetch_items auto container', 'fetch_items', {
    items: [{ item: 'dirt', count: 2 }], searchRadius: 16,
  }, data => (data?.output?.withdrawn?.dirt ?? 0) >= 2 && (data?.output?.missing?.length ?? 1) === 0);

  await controllerSkill(actions, controller, 'deliver_to_player', 'deliver_to_player', {
    player: targetName, item: 'cobblestone', count: 1, distance: 2.5,
  }, data => data?.output?.tossed === 1 && data?.output?.recipientConfirmed === false);

  await controllerSkill(actions, controller, 'approach_player', 'approach_player', {
    player: targetName, distance: 2,
  }, data => data?.output?.distance <= 2);

  await controllerSkill(actions, controller, 'follow_player_for', 'follow_player_for', {
    player: targetName, distance: 2, durationMs: 500,
  }, data => data?.output?.durationMs === 500 && data?.output?.continuousDistanceConfirmed === false);

  {
    const drop = nearbyDropSpot(bot);
    rcon(`summon minecraft:item ${drop.x} ${drop.y} ${drop.z} {Item:{id:"minecraft:golden_apple",count:1}}`);
    await new Promise(resolve => setTimeout(resolve, 300));
    await controllerSkill(actions, controller, 'collect_items', 'collect_items', {
      item: 'golden_apple', count: 1, mode: 'additional', radius: 8, maxTargets: 2,
    }, data => data?.output?.gained >= 1 && data?.output?.collection?.source === 'collect_items');
  }

  await controllerSkill(actions, controller, 'explore_for_resource spruce_log', 'explore_for_resource', {
    blocks: ['spruce_log'], exposedOnly: true, stepDistance: 8, maxHops: 2, minHops: 0, searchRadius: 16,
  }, data => data?.output?.found === true
    && data?.output?.matches?.some(match => match.name === 'spruce_log') === true);

  await controllerSkill(actions, controller, 'run_script', 'run_script', {
    code: [
      'const state = await sim.state();',
      'const inventory = await sim.inventory();',
      'await sim.moveTo(104, 80, 100, { range: 1 });',
      'await sim.wait(100);',
      "return { dimension: state.dimension, position: state.position, goldenApple: inventory.golden_apple || 0, waited: true };",
    ].join('\n'),
    maxOps: 12,
    timeoutMs: 30_000,
  }, data => data?.output?.ok === true && data?.output?.result?.dimension === 'overworld'
    && data?.output?.result?.waited === true && (data?.output?.opsExecuted ?? 0) >= 1);

  // Controller/scheduler integration uses only real native waits and a real
  // inventory precondition; no fake controller is substituted in this phase.
  const bareRegistry = new SkillRegistry();
  const schedulerController = new ActionController(actions, bareRegistry);
  const scheduler = new TaskScheduler(schedulerController, undefined, bareRegistry);
  const task = (id, extra = {}) => ({
    id, steps: [{ id: `${id}-step`, actions: [{ type: 'wait', durationMs: 30 }] }], ...extra,
  });
  scheduler.submitAll([
    task('dependent', { dependsOn: ['base'], priority: 1 }),
    task('base', { priority: 5 }),
    task('low', { priority: 0 }),
  ]);
  const snapshots = await scheduler.runUntilIdle();
  const states = Object.fromEntries(snapshots.map(item => [item.id, item.state]));
  appendRow({ category: 'scheduler', name: 'priority dependencies completion', kind: 'task_graph', expected: 'base,dependent,low completed',
    actual: snapshots.map(item => `${item.id}:${item.state}`).join(','),
    passed: snapshots.map(item => item.id).join(',') === 'base,dependent,low' && Object.values(states).every(state => state === 'completed'),
    durationMs: 0, result: plain(scheduler.list()) });

  scheduler.submit(task('paused'));
  const pausedCount = scheduler.pause('paused');
  const beforeResume = await scheduler.runNext();
  const resumedCount = scheduler.resume('paused');
  const afterResume = await scheduler.runUntilIdle();
  appendRow({ category: 'scheduler', name: 'pause and resume queued task', kind: 'pause_resume', expected: 'completed',
    actual: scheduler.get('paused')?.state, passed: pausedCount === 1 && beforeResume === undefined && resumedCount === 1
      && scheduler.get('paused')?.state === 'completed' && afterResume.some(item => item.id === 'paused'),
    durationMs: 0, result: plain(scheduler.get('paused')) });

  scheduler.submit({ id: 'cancelled-running', steps: [{ id: 'cancel-step', actions: [{ type: 'wait', durationMs: 5000 }] }] });
  const running = scheduler.runNext();
  await new Promise(resolve => setTimeout(resolve, 80));
  const heldAtCancel = schedulerController.busy;
  const cancelled = scheduler.cancel('cancelled-running', 'live cancellation');
  const cancelSnapshot = scheduler.get('cancelled-running');
  const settled = await running;
  await settleLease(actions);
  appendRow({ category: 'scheduler', name: 'running cancellation retains lease', kind: 'cancel', expected: 'cancelled/free',
    actual: `${scheduler.get('cancelled-running')?.state}/${actions.busy ? 'held' : 'free'}`,
    passed: heldAtCancel && cancelled && cancelSnapshot?.state === 'cancelling' && settled.state === 'cancelled' && !actions.busy,
    durationMs: 0, result: { heldAtCancel, cancelSnapshot: plain(cancelSnapshot), settled: plain(settled) } });

  scheduler.submit({ id: 'retry-timeout', steps: [{ id: 'retry-step', idempotent: true, timeoutMs: 20,
    actions: [{ type: 'wait', durationMs: 500 }], retry: { maxAttempts: 2, retryOn: ['timeout'] } }] });
  await scheduler.runUntilIdle();
  const leaseReleased = await settleLease(actions, 'retry native lease settlement');
  if (leaseReleased) await scheduler.runUntilIdle();
  const retried = scheduler.get('retry-timeout');
  appendRow({ category: 'scheduler', name: 'bounded timeout retry', kind: 'retry', expected: 'failed after 2 attempts',
    actual: `${retried?.state}/${retried?.attempts}`, passed: retried?.state === 'failed' && retried.attempts === 2,
    durationMs: 0, result: plain(retried) });

  scheduler.submit({ id: 'deadline', deadline: Date.now() - 1, steps: [{ id: 'deadline-step', actions: [{ type: 'wait', durationMs: 1 }] }] });
  const expired = await scheduler.runNext();
  appendRow({ category: 'scheduler', name: 'expired deadline rejects work', kind: 'deadline', expected: 'DEADLINE_EXCEEDED',
    actual: expired?.lastResult?.error?.code, passed: expired?.state === 'failed' && expired.lastResult?.error?.code === 'DEADLINE_EXCEEDED',
    durationMs: 0, result: plain(expired) });

  scheduler.submit({ id: 'missing-item', steps: [{ id: 'missing-step', idempotent: true, actions: [{ type: 'equip', item: 'not_a_real_item', destination: 'hand' }] }] });
  scheduler.submit({ id: 'after-missing', dependsOn: ['missing-item'], steps: [{ id: 'after-step', actions: [{ type: 'wait', durationMs: 1 }] }] });
  await scheduler.runUntilIdle();
  const failedDependency = scheduler.get('missing-item'), blockedDependency = scheduler.get('after-missing');
  appendRow({ category: 'scheduler', name: 'failed dependency blocks successor', kind: 'dependency', expected: 'failed/blocked',
    actual: `${failedDependency?.state}/${blockedDependency?.state}`,
    passed: failedDependency?.state === 'failed' && blockedDependency?.state === 'blocked'
      && blockedDependency.lastResult?.error?.code === 'DEPENDENCY_FAILED', durationMs: 0,
    result: { failedDependency: plain(failedDependency), blockedDependency: plain(blockedDependency) } });

  scheduler.submit(task('stopped'));
  scheduler.submit(task('also-stopped'));
  scheduler.stop('live stop');
  appendRow({ category: 'scheduler', name: 'stop cancels queued tasks', kind: 'stop', expected: 'cancelled',
    actual: `${scheduler.get('stopped')?.state}/${scheduler.get('also-stopped')?.state}`,
    passed: scheduler.get('stopped')?.state === 'cancelled' && scheduler.get('also-stopped')?.state === 'cancelled',
    durationMs: 0, result: plain(scheduler.list()) });
}

function agentHarness(actions, handler, survival = false, companionSkills = false) {
  const operations = [], calls = [], sent = [];
  let worldListener;
  const port = {
    query: input => actions.query(input),
    execute: (input, options) => { operations.push(plain(input)); return actions.execute(input, options); },
    stop: reason => actions.stop(reason),
    get busy() { return actions.busy; },
  };
  const registry = new SkillRegistry();
  if (companionSkills) for (const definition of createCompanionSkills().list()) registry.register(definition);
  const controller = new ActionController(port, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  const model = {
    async complete(request) {
      const role = request.system.match(/SIM_AGENT_ROLE=(\w+)/u)?.[1];
      if (role !== 'decision') throw new Error(`Unexpected role ${role}`);
      const packed = JSON.parse(request.user);
      const payload = packed.input ?? packed;
      calls.push({ role, trigger: payload.trigger });
      const decision = await handler(payload);
      return JSON.stringify(decision);
    },
  };
  const loop = new AgentLoop({ onMessage: () => () => {}, send: (_player, text) => { sent.push(text); } },
    port, controller, scheduler, { owners: ['live-owner'], botName: mainName, model, survival, skills: registry,
      subscribeWorld: listener => { worldListener = listener; return () => { worldListener = undefined; }; } });
  return { loop, operations, calls, sent, controller, world: () => worldListener?.() };
}

function latestAgentObservation(payload) {
  return payload.evidence.filter(event => event.kind === 'observation').at(-1)?.data?.data;
}

function assessment(payload, met) {
  return {
    verdicts: payload.goal.criteria.map(criterion => ({
      criterionId: criterion.id, verdict: met ? 'met' : 'not_met',
      evidenceIds: [payload.evidence.at(-1)?.id].filter(Boolean), explanation: met ? '客户端证据满足条件' : '客户端证据尚未满足条件',
    })),
    omittedRequirements: [], summary: met ? '目标已完成' : '目标尚未完成',
  };
}

function afterOperation(payload, met) {
  if (payload.goal.pendingBatch) {
    const fresh = payload.evidence.filter(event => event.kind === 'observation' && event.data?.status === 'succeeded').at(-1);
    return { kind: 'reconcile', evidenceIds: [fresh?.id].filter(Boolean), explanation: '操作已结束，引用最新成功世界观测进行对账' };
  }
  return { kind: 'finish', assessment: assessment(payload, met) };
}

function reflexEvidence(harness, stimulus) {
  const events = harness.loop.snapshot.events;
  const memory = events.find(event => event.kind === 'memory' && event.data?.reason === 'survival_reflex'
    && event.data?.stimulus === stimulus)?.data;
  const batch = events.find(event => event.kind === 'batch' && event.data?.id?.startsWith('reflex-'))?.data;
  return { memory, batch, operationTypes: harness.operations.map(operation => operation.operation?.type ?? operation.type) };
}

async function runAgent(bot, actions) {
  {
    let proposed = false;
    const h = agentHarness(actions, payload => {
      if (payload.trigger === 'player_message') return {
        kind: 'goal', mode: 'new', objective: '靠近 SIMAllTarget',
        criteria: [{ id: 'near', text: '靠近 SIMAllTarget', checks: [{ kind: 'player_near', player: targetName, distance: 2 }] }],
        assumptions: [],
      };
      if (!proposed) {
        proposed = true;
        const target = latestAgentObservation(payload)?.entities?.find(entity => entity.username === targetName);
        if (!target?.ref) throw new Error('Target player reference missing from agent observation');
        return { kind: 'propose', purpose: '靠近目标玩家', operations: [{ type: 'navigate', targetRef: target.ref, range: 1 }] };
      }
      return afterOperation(payload, true);
    });
    const work = h.loop.handle({ id: randomUUID(), player: 'live-owner', text: '靠近 SIMAllTarget', receivedAt: Date.now() });
    await work; await h.loop.whenIdle();
    const goal = h.loop.snapshot.goal;
    appendRow({ category: 'agent', name: 'goal navigation and player_near acceptance', kind: 'goal_acceptance',
      expected: 'completed', actual: goal?.status, passed: goal?.status === 'completed'
        && h.operations.length === 1 && h.operations[0].operation?.type === 'navigate' && goal.assessment?.verdicts?.[0]?.verdict === 'met',
      durationMs: 0, model: 'injected_stub_no_network', result: { goal, operations: h.operations, calls: h.calls, sent: h.sent } });
    h.loop.stop();
  }

  {
    let queried = false, proposed = false;
    const h = agentHarness(actions, payload => {
      if (payload.trigger === 'player_message') return {
        kind: 'goal', mode: 'new', objective: '挖掘并拾取一个云杉原木',
        criteria: [{ id: 'collect', text: '采集一个云杉原木', checks: [{ kind: 'collected_at_least', item: 'spruce_log', count: 1 }] }],
        assumptions: [],
      };
      if (!queried) {
        queried = true;
        return { kind: 'query', query: { type: 'observe_targets', blockNames: ['spruce_log'], radius: 16, limit: 8 } };
      }
      if (payload.goal.pendingBatch) {
        const fresh = payload.evidence.filter(event => event.kind === 'observation' && event.data?.status === 'succeeded').at(-1);
        return { kind: 'reconcile', evidenceIds: [fresh?.id].filter(Boolean), explanation: '操作已结束，引用最新成功世界观测进行对账' };
      }
      const batches = payload.evidence.filter(event => event.kind === 'batch').length;
      if (batches === 0 && !proposed) {
        const target = payload.lastTool?.data?.result?.data?.targets?.find(item => item.name === 'spruce_log');
        if (!target?.ref) throw new Error('Spruce log reference missing from query result');
        proposed = true;
        return { kind: 'propose', purpose: '接近并挖掘，掉落拾取由后续技能显式执行', operations: [
          { type: 'navigate', targetRef: target.ref, range: 1 },
          { type: 'dig', targetRef: target.ref },
        ] };
      }
      if (batches === 1) return { kind: 'skill', purpose: '观察并拾取刚挖出的云杉原木',
        invocation: { id: 'collect_items', params: { item: 'spruce_log', count: 1, mode: 'additional', radius: 8, maxTargets: 1 } } };
      if ((payload.goal.collectionTotals?.spruce_log ?? 0) < 1) {
        return { kind: 'blocked', reason: '挖掘和拾取技能已结束，但可信采集账本未观测到原木入包' };
      }
      return { kind: 'finish', assessment: assessment(payload, true) };
    }, false, true);
    await h.loop.handle({ id: randomUUID(), player: 'live-owner', text: '采集一个云杉原木', receivedAt: Date.now() });
    await h.loop.whenIdle();
    const goal = h.loop.snapshot.goal;
    appendRow({ category: 'agent', name: 'dig then pickup collection ledger acceptance', kind: 'collected_at_least',
      expected: 'completed with spruce_log >= 1', actual: `${goal?.status}/${goal?.collectionTotals?.spruce_log ?? 0}`,
      passed: goal?.status === 'completed' && (goal.collectionTotals?.spruce_log ?? 0) >= 1
        && h.operations.length >= 2 && h.operations[0].operation?.type === 'navigate' && h.operations[1].operation?.type === 'dig', durationMs: 0,
      model: 'injected_stub_no_network', result: { goal, operations: h.operations, calls: h.calls,
        batches: h.loop.snapshot.events.filter(event => event.kind === 'batch'),
        errors: h.loop.snapshot.events.filter(event => event.kind === 'error') } });
    h.loop.stop();
  }

  {
    const h = agentHarness(actions, payload => {
      if (payload.trigger === 'player_message') return {
        kind: 'goal', mode: 'new', objective: '执行一个可暂停的等待',
        criteria: [{ id: 'wait', text: '等待一段时间', unverifiable: true }], assumptions: [],
      };
      if (payload.goal.revision > 1) return { kind: 'blocked', reason: '恢复后等待新的明确指令' };
      return { kind: 'propose', purpose: '验证暂停和恢复', operations: [{ type: 'wait', durationMs: 5000 }] };
    });
    const work = h.loop.handle({ id: randomUUID(), player: 'live-owner', text: '开始等待', receivedAt: Date.now() });
    const deadline = Date.now() + 5000;
    while (!h.controller.busy && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    await h.loop.handle({ id: randomUUID(), player: 'live-owner', text: '!pause', receivedAt: Date.now() });
    const paused = h.loop.snapshot.goal;
    await work; await h.loop.whenIdle(); await settleLease(actions);
    const pausedAfterSettle = h.loop.snapshot.goal;
    await h.loop.handle({ id: randomUUID(), player: 'live-owner', text: '!resume', receivedAt: Date.now() });
    const resumed = h.loop.snapshot.goal;
    await h.loop.whenIdle();
    appendRow({ category: 'agent', name: 'pause and resume preserve goal', kind: 'pause_resume',
      expected: 'paused then active/reconciling', actual: `${paused?.status}/${pausedAfterSettle?.status}/${resumed?.status}`,
      passed: paused?.status === 'paused' && pausedAfterSettle?.status === 'paused'
        && ['active', 'reconciling'].includes(resumed?.status ?? '') && h.operations.length === 1,
      durationMs: 0, model: 'injected_stub_no_network', result: { paused, pausedAfterSettle, resumed, operations: h.operations } });
    h.loop.stop();
  }

  {
    const h = agentHarness(actions, payload => payload.trigger === 'player_message' ? {
      kind: 'goal', mode: 'new', objective: '执行一个可停止的等待',
      criteria: [{ id: 'wait', text: '等待一段时间', unverifiable: true }], assumptions: [],
    } : { kind: 'propose', purpose: '验证停止', operations: [{ type: 'wait', durationMs: 5000 }] });
    const work = h.loop.handle({ id: randomUUID(), player: 'live-owner', text: '开始等待', receivedAt: Date.now() });
    const deadline = Date.now() + 5000;
    while (!h.controller.busy && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    await h.loop.handle({ id: randomUUID(), player: 'live-owner', text: '!stop', receivedAt: Date.now() });
    const stopped = h.loop.snapshot.goal;
    await work; await h.loop.whenIdle(); await settleLease(actions);
    const final = h.loop.snapshot.goal;
    appendRow({ category: 'agent', name: 'stop cancels active goal without late success', kind: 'stop',
      expected: 'cancelled with one operation', actual: `${stopped?.status}/${final?.status}`,
      passed: stopped?.status === 'cancelled' && final?.status === 'cancelled' && h.operations.length === 1,
      durationMs: 0, model: 'injected_stub_no_network', result: { stopped, final, operations: h.operations } });
    h.loop.stop();
  }

  {
    rcon(`execute at ${mainName} run kill @e[type=minecraft:zombie,distance=0..40]`);
    await new Promise(resolve => setTimeout(resolve, 400));
    // Pre-equip shield so idle equip_armor reflex does not consume the single manual world tick before hunger/low_health/drowning tests.
    await actions.execute({ type: 'equip', item: 'shield', destination: 'off-hand' });
    await prepareHungerReflex(bot);
    const foodBefore = bot.food;
    const startedAt = Date.now();
    const h = agentHarness(actions, () => { throw new Error('Survival reflex must not call the model'); }, { pollMs: 0 });
    const dispose = h.loop.start();
    h.world();
    await h.loop.whenIdle();
    const evidence = reflexEvidence(h, 'hunger');
    if (bot.food <= foodBefore) {
      await waitForBot(bot, () => bot.food > foodBefore, 5_000, `hunger reflex food recovery (ops=${evidence.operationTypes.join(',')}, batch=${evidence.batch?.state}, food=${bot.food}, before=${foodBefore})`).catch(() => {});
    }
    const passed = h.calls.length === 0 && evidence.batch?.state === 'completed'
      && evidence.memory?.triggerSnapshot?.food <= 14
      && evidence.operationTypes.includes('equip') && evidence.operationTypes.includes('consume')
      && bot.food > foodBefore;
    appendRow({ category: 'agent', name: 'hunger reflex eats without model', kind: 'hunger_reflex',
      expected: 'completed equip+consume, food increases, 0 model calls',
      actual: `${evidence.batch?.state}/${evidence.operationTypes.join('+')}/food ${foodBefore}->${bot.food}/calls ${h.calls.length}`,
      passed, durationMs: Date.now() - startedAt, model: 'injected_stub_no_network',
      result: { foodBefore, foodAfter: bot.food, ...plain(evidence), calls: h.calls, events: plain(h.loop.snapshot.events.slice(-6)) } });
    dispose();
  }

  {
    rcon(`effect give ${mainName} minecraft:instant_health 1 10 true`,
      `effect give ${mainName} minecraft:saturation 2 20 true`,
      `tp ${mainName} 100.5 80 100.5`,
      `summon minecraft:zombie 100.5 80 103.5 {NoAI:1b,PersistenceRequired:1b,Invulnerable:1b}`);
    await waitForBot(bot, () => bot.health >= 20 && bot.food >= 20, 5_000, 'health & food recovery before damage fixture');
    const damageOutput = rcon(`damage ${mainName} 16 minecraft:generic`);
    await waitForBot(bot, () => bot.health <= 6, 5_000, 'health <= 6');
    const healthBefore = bot.health;
    appendRow({ category: 'harness', name: 'low-health reflex fixture vitals', kind: 'fixture',
      expected: 'health <= 6', actual: `health=${healthBefore}/gameMode=${bot.game.gameMode}`,
      passed: healthBefore <= 6 && healthBefore > 0 && bot.game.gameMode === 'survival', durationMs: 0,
      result: { healthBefore, gameMode: bot.game.gameMode, rcon: damageOutput } });
    const startedAt = Date.now();
    const h = agentHarness(actions, () => { throw new Error('Survival reflex must not call the model'); }, { pollMs: 0 });
    const dispose = h.loop.start();
    h.world();
    await h.loop.whenIdle();
    const evidence = reflexEvidence(h, 'low_health');
    const passed = h.calls.length === 0 && evidence.batch?.state === 'completed'
      && evidence.memory?.triggerSnapshot?.health <= 6
      && evidence.operationTypes.includes('move') && bot.health > 0;
    appendRow({ category: 'agent', name: 'low-health reflex retreats without model', kind: 'low_health_reflex',
      expected: 'completed move back, health > 0, 0 model calls',
      actual: `${evidence.batch?.state}/${evidence.operationTypes.join('+')}/health ${healthBefore}/calls ${h.calls.length}`,
      passed, durationMs: Date.now() - startedAt, model: 'injected_stub_no_network',
      result: { healthBefore, healthAfter: bot.health, ...plain(evidence), calls: h.calls } });
    dispose();
    rcon(`execute at ${mainName} run kill @e[type=minecraft:zombie,distance=0..40]`,
      `effect give ${mainName} minecraft:instant_health 1 10 true`);
    await waitForBot(bot, () => bot.health >= 20, 5_000, 'health recovery');
  }

  {
    rcon('fill 100 75 104 104 75 108 minecraft:stone',
      'fill 100 76 104 104 79 108 minecraft:water',
      `tp ${mainName} 101.5 76.5 106.5`);
    await waitForBot(bot, () => bot.blockAt(bot.entity.position)?.name === 'water'
      && bot.blockAt(bot.entity.position.offset(0, 1.5, 0))?.name === 'water'
      && bot.oxygenLevel < 20, 5_000, 'submerged oxygen decline');
    await waitForBot(bot, () => bot.oxygenLevel <= 6, 25_000, 'oxygen <= 6');
    const oxygenBefore = bot.oxygenLevel;
    const startedAt = Date.now();
    const h = agentHarness(actions, () => { throw new Error('Survival reflex must not call the model'); }, { pollMs: 0 });
    const dispose = h.loop.start();
    h.world();
    await h.loop.whenIdle();
    await waitForBot(bot, () => bot.oxygenLevel > oxygenBefore, 8_000, 'oxygen recovery');
    const head = bot.blockAt(bot.entity.position.offset(0, 1.5, 0));
    const evidence = reflexEvidence(h, 'drowning');
    const passed = h.calls.length === 0 && evidence.batch?.state === 'completed'
      && evidence.memory?.triggerSnapshot?.oxygen <= 6
      && evidence.operationTypes.includes('move') && bot.oxygenLevel > oxygenBefore
      && head?.name === 'air';
    appendRow({ category: 'agent', name: 'drowning reflex surfaces without model', kind: 'drowning_reflex',
      expected: 'completed jump, head air, oxygen increases, 0 model calls',
      actual: `${evidence.batch?.state}/${evidence.operationTypes.join('+')}/oxygen ${oxygenBefore}->${bot.oxygenLevel}/head ${head?.name}/calls ${h.calls.length}`,
      passed, durationMs: Date.now() - startedAt, model: 'injected_stub_no_network',
      result: { oxygenBefore, oxygenAfter: bot.oxygenLevel, head: head?.name, ...plain(evidence), calls: h.calls } });
    dispose();
    rcon('fill 100 76 104 104 78 108 minecraft:air',
      'fill 100 79 104 104 79 108 minecraft:stone',
      `tp ${mainName} 100.5 81 100.5`);
  }

  {
    rcon(`execute at ${mainName} run kill @e[type=minecraft:zombie,distance=0..40]`);
    await new Promise(resolve => setTimeout(resolve, 400));
    // Pre-equip shield so idle equip_armor reflex does not consume the single manual world tick before hunger/low_health/drowning tests.
    await actions.execute({ type: 'equip', item: 'shield', destination: 'off-hand' });
    await prepareHungerReflex(bot);
    const startedAt = Date.now();
    const h = agentHarness(actions, () => { throw new Error('Cancelled reflex must not call the model'); }, { pollMs: 0 });
    const dispose = h.loop.start();
    const nativeWait = actions.execute({ type: 'wait', durationMs: 5000 });
    await waitForBot(bot, () => actions.busy, 1_000, 'native lease held');
    h.world();
    await h.loop.handle({ id: randomUUID(), player: 'live-owner', text: '!stop', receivedAt: Date.now() });
    const cancelled = await nativeWait;
    await h.loop.whenIdle();
    await settleLease(actions, 'cancelled reflex native lease settlement');
    const evidence = reflexEvidence(h, 'hunger');
    const passed = cancelled.status === 'cancelled' && h.operations.length === 0 && h.calls.length === 0
      && !evidence.batch && !actions.busy;
    appendRow({ category: 'agent', name: 'stop invalidates pending reflex before side effects', kind: 'stop_invalidates_reflex',
      expected: 'native cancelled, 0 reflex operations, lease free',
      actual: `${cancelled.status}/operations ${h.operations.length}/batch ${evidence.batch?.state ?? 'none'}/lease ${actions.busy ? 'held' : 'free'}`,
      passed, durationMs: Date.now() - startedAt, model: 'injected_stub_no_network',
      result: { cancelled: plain(cancelled), operations: h.operations, calls: h.calls, evidence: plain(evidence), busy: actions.busy } });
    dispose();
  }
}

async function operation(actions, name, op, expected = 'succeeded', options = {}) {
  return act(actions, name, { type: 'operate', operation: op }, expected, { category: 'operation', ...options });
}

function blockRefs(actions, names) {
  const result = actions.query({ type: 'observe_targets', blockNames: names, radius: 16, limit: 16 });
  if (result.status !== 'succeeded') throw new Error(`Block observation failed: ${JSON.stringify(result)}`);
  const refs = Object.fromEntries(result.data.targets.map(target => [target.name, target.ref]));
  for (const name of names) if (!refs[name]) throw new Error(`No observed block reference for ${name}`);
  return refs;
}

// Model references expire after 30 seconds and observations do not renew them.
// Resolve on every access so long furnace/enchant/fishing phases cannot reuse a
// stale reference merely because it was present at phase start.
function freshBlockRefs(actions, names) {
  blockRefs(actions, names);
  return new Proxy({}, { get: (_target, name) => blockRefs(actions, [String(name)])[String(name)] });
}

function entityRef(actions, name) {
  const result = actions.query({ type: 'observe_targets', entityNames: [name], radius: 16, limit: 16 });
  if (result.status !== 'succeeded') throw new Error(`Entity observation failed: ${JSON.stringify(result)}`);
  const target = result.data.targets.find(entry => entry.name === name || entry.entityKind === 'mob');
  if (!target) throw new Error(`No observed entity reference for ${name}`);
  return target.ref;
}

function inventoryRefs(actions) {
  const items = [], emptySlots = [];
  for (const offset of [0, 16, 32]) {
    const result = actions.query({ type: 'observe_inventory', offset, limit: 16 });
    if (result.status !== 'succeeded') throw new Error(`Inventory observation failed: ${JSON.stringify(result)}`);
    items.push(...result.data.items); emptySlots.push(...result.data.emptySlots);
  }
  return {
    items, emptySlots,
    item(name) { const found = items.find(entry => entry.name === name); if (!found) throw new Error(`No item reference for ${name}`); return found.itemRef; },
  };
}

async function operateNavigate(actions, name, targetRef, range = 2) {
  return operation(actions, name, { type: 'navigate', targetRef, range }, 'succeeded', { executeOptions: { timeoutMs: 20_000 } });
}

async function runOperate(bot, actions) {
  const refs = freshBlockRefs(actions, ['crafting_table', 'furnace', 'chest', 'anvil', 'enchanting_table', 'brewing_stand', 'note_block', 'oak_log']);
  const playerRef = entityRef(actions, targetName);
  const positionResult = actions.query({ type: 'register_position', position: { x: 101, y: 81, z: 104 } });
  if (positionResult.status !== 'succeeded') throw new Error(`Position registration failed: ${JSON.stringify(positionResult)}`);
  const positionRef = positionResult.data.target.ref;
  let inv = inventoryRefs(actions);

  {
    let zombieRef;
    try { zombieRef = entityRefAt(actions, 'zombie', combatZombie, 2); }
    catch (error) { skip('engage_entity', error.message, 'operation'); }
    if (zombieRef) {
      await operation(actions, 'engage_entity normal zombie', {
        type: 'engage_entity', targetRef: zombieRef, durationMs: 8_000, retreatHealth: 6,
      }, 'succeeded', {
        predicate: data => data?.evidence === 'combat_engagement_completed'
          && data?.swings >= 1 && data?.targetGone === true,
        executeOptions: { timeoutMs: 20_000 },
      });
      recordEngageCleanup(bot, 'operate engage_entity cleanup');
    }
  }

  await operation(actions, 'move', { type: 'move', controls: ['forward'], durationMs: 80 });
  await operation(actions, 'look', { type: 'look', yaw: 0.2, pitch: 0 });
  await operation(actions, 'look_at', { type: 'look_at', targetRef: positionRef });
  await operation(actions, 'look_at_entity', { type: 'look_at_entity', targetRef: playerRef, part: 'head' });
  await operation(actions, 'select_slot', { type: 'select_slot', slot: 0 });
  await operation(actions, 'wait', { type: 'wait', durationMs: 30 });
  await operation(actions, 'wait_ticks', { type: 'wait_ticks', ticks: 3 });
  await operation(actions, 'move_ticks', { type: 'move_ticks', controls: ['forward'], ticks: 3 });
  await operation(actions, 'wait_until', { type: 'wait_until', condition: { kind: 'inventory_at_least', item: 'dirt', count: 1 } });
  await operation(actions, 'follow', { type: 'follow', targetRef: playerRef, distance: 2, durationMs: 300 }, 'succeeded', { executeOptions: { timeoutMs: 15_000 } });
  await operateNavigate(actions, 'navigate', refs['oak_log']);

  await operation(actions, 'equip pickaxe', { type: 'equip', item: 'diamond_pickaxe', destination: 'hand' });
  await operation(actions, 'dig', { type: 'dig', targetRef: refs['oak_log'] });
  await new Promise(resolve => setTimeout(resolve, 500));
  await operateNavigate(actions, 'navigate to placement area', refs['note_block']);
  const placements = actions.query({ type: 'observe_targets', placements: true, radius: 8, limit: 16 });
  const placement = placements.data?.targets?.find(target => target.kind === 'placement' && Math.hypot(target.position.x - bot.entity.position.x, target.position.z - bot.entity.position.z) < 3);
  if (!placement) throw new Error('No local supported placement candidate');
  await operation(actions, 'equip dirt', { type: 'equip', item: 'dirt', destination: 'hand' });
  await operation(actions, 'place', { type: 'place', targetRef: placement.ref, item: 'dirt', face: 'up' });
  await operation(actions, 'unequip', { type: 'unequip', destination: 'hand' });

  const stairsSupportRef = inspectRef(actions, blocks.stairsSupport);
  await operateNavigate(actions, 'navigate to stairs approach', registerPositionRef(actions, { x: 101, y: 80, z: 103 }), 1);
  await operation(actions, 'equip stairs', { type: 'equip', item: 'oak_stairs', destination: 'hand' });
  await operation(actions, 'place stairs precise', {
    type: 'place', targetRef: stairsSupportRef, item: 'oak_stairs', face: 'north', half: 'top',
    lookYaw: Math.PI / 2, lookPitch: 0.2, sneak: true,
  }, 'succeeded', { executeOptions: { timeoutMs: 10_000 } });
  appendRow({ category: 'harness', name: 'operate place stairs look state', kind: 'look_state',
    expected: 'yaw≈π/2 pitch≈0.2', actual: `yaw=${bot.entity.yaw.toFixed(4)} pitch=${bot.entity.pitch.toFixed(4)}`,
    passed: Math.abs(bot.entity.yaw - Math.PI / 2) <= 0.02 && Math.abs(bot.entity.pitch - 0.2) <= 0.02,
    durationMs: 0, result: { yaw: bot.entity.yaw, pitch: bot.entity.pitch } });
  await query(actions, 'operate inspect stairs half/facing', {
    type: 'inspect_block', position: { x: blocks.stairsSupport.x, y: blocks.stairsSupport.y, z: blocks.stairsSupport.z - 1 },
  }, 'succeeded', data => data?.name === 'oak_stairs'
    && data?.properties?.half === 'top' && data?.properties?.facing === 'west');

  const slabSupportRef = inspectRef(actions, blocks.slabSupport);
  await operateNavigate(actions, 'navigate to slab approach', registerPositionRef(actions, { x: 108, y: 81, z: 103 }));
  await operation(actions, 'equip slab', { type: 'equip', item: 'oak_slab', destination: 'hand' });
  await operation(actions, 'place slab precise', {
    type: 'place', targetRef: slabSupportRef, item: 'oak_slab', face: 'north', half: 'top',
  }, 'succeeded', { executeOptions: { timeoutMs: 10_000 } });
  await query(actions, 'operate inspect slab top', {
    type: 'inspect_block', position: { x: blocks.slabSupport.x, y: blocks.slabSupport.y, z: blocks.slabSupport.z - 1 },
  }, 'succeeded', data => data?.name === 'oak_slab' && data?.properties?.type === 'top');

  await operateNavigate(actions, 'navigate back toward note block', registerPositionRef(actions, { x: 93, y: 80, z: 101 }), 1);
  await operation(actions, 'activate_block', { type: 'activate_block', targetRef: refs['note_block'] });
  await operation(actions, 'activate_block window rejection', { type: 'activate_block', targetRef: refs['crafting_table'] }, 'failed', { predicate: (_, result) => result?.error?.code === 'WINDOW_ACTION_REQUIRED' });
  await operation(actions, 'close_window', { type: 'close_window' });
  await operation(actions, 'clear_cursor', { type: 'clear_cursor' });
  await operation(actions, 'say', { type: 'say', message: 'SIM all-live operate probe' });
  await operation(actions, 'toss for inventory room', { type: 'toss', item: 'cobblestone', count: 8 });

  const planksLookup = actions.query({ type: 'recipe_lookup', item: 'oak_planks' });
  const planksRecipe = planksLookup.data?.recipes?.[0]?.recipeRef;
  if (!planksRecipe) throw new Error('No oak_planks recipe reference');
  await operation(actions, 'craft', { type: 'craft', item: 'oak_planks', count: 4, recipeRef: planksRecipe });
  const stickLookup = actions.query({ type: 'recipe_lookup', item: 'stick', limit: 32 });
  const stickRecipe = stickLookup.data?.recipes?.find(recipe =>
    recipe.ingredients?.some(ingredient => ingredient.item === 'oak_planks'))?.recipeRef;
  if (!stickRecipe) throw new Error('No oak-plank stick recipe reference');
  await operateNavigate(actions, 'navigate to crafting table', refs['crafting_table']);
  await operation(actions, 'craft_output', { type: 'craft_output', item: 'stick', outputCount: 8, recipeRef: stickRecipe, tableRef: refs['crafting_table'] }, 'succeeded', { executeOptions: { timeoutMs: 20_000 } });

  await operateNavigate(actions, 'navigate to chest', refs['chest']);
  await operation(actions, 'container_inspect', { type: 'container_inspect', targetRef: refs['chest'] });
  await operation(actions, 'container_transfer deposit', { type: 'container_transfer', targetRef: refs['chest'], direction: 'deposit', item: 'oak_log', count: 4 });
  await operation(actions, 'container_transfer withdraw', { type: 'container_transfer', targetRef: refs['chest'], direction: 'withdraw', item: 'oak_log', count: 2 });
  inv = inventoryRefs(actions);
  await operation(actions, 'inventory_move', { type: 'inventory_move', sourceRef: inv.item('oak_planks'), destinationRef: inv.emptySlots[0].destinationRef });

  await operateNavigate(actions, 'navigate to chest top approach', registerPositionRef(actions, { x: 95, y: 81, z: 101 }));
  await operation(actions, 'equip dirt for chest top', { type: 'equip', item: 'dirt', destination: 'hand' });
  await operation(actions, 'place dirt sneaking on chest', {
    type: 'place', targetRef: refs['chest'], item: 'dirt', face: 'up', sneak: true,
  }, 'succeeded', { executeOptions: { timeoutMs: 10_000 } });
  await new Promise(resolve => setTimeout(resolve, 250));
  appendRow({ category: 'harness', name: 'operate sneak placement kept chest closed', kind: 'window_state',
    expected: 'no window open', actual: bot.currentWindow ? bot.currentWindow.type ?? 'window' : 'none',
    passed: bot.currentWindow == null, durationMs: 0,
    result: bot.currentWindow ? plain({ type: bot.currentWindow.type, title: bot.currentWindow.title }) : null });
  await query(actions, 'operate inspect chest top dirt', {
    type: 'inspect_block', position: { x: blocks.chest.x, y: blocks.chest.y + 1, z: blocks.chest.z },
  }, 'succeeded', data => data?.name === 'dirt');

  await operateNavigate(actions, 'navigate to furnace', refs['furnace']);
  await operation(actions, 'furnace_inspect', { type: 'furnace_inspect', targetRef: refs['furnace'] });
  await operation(actions, 'furnace_put', { type: 'furnace_put', targetRef: refs['furnace'], slot: 'input', item: 'raw_iron', count: 1 });
  await operation(actions, 'furnace_put fuel', { type: 'furnace_put', targetRef: refs['furnace'], slot: 'fuel', item: 'coal', count: 1 });
  await new Promise(resolve => setTimeout(resolve, 12_000));
  await operation(actions, 'furnace_take', { type: 'furnace_take', targetRef: refs['furnace'], slot: 'output', expectedItem: 'iron_ingot', minCount: 1 }, 'succeeded', { executeOptions: { timeoutMs: 20_000 } });

  const dummyRef = '00000000-0000-0000-0000-000000000000';
  await operation(actions, 'brewing_inspect version gate', { type: 'brewing_inspect', targetRef: refs['brewing_stand'] }, 'failed', { predicate: (_, result) => result?.error?.code === 'UNSUPPORTED_VERSION' });
  await operation(actions, 'brewing_put version gate', { type: 'brewing_put', targetRef: refs['brewing_stand'], sourceRef: dummyRef, destinationSlot: 0 }, 'failed', { predicate: (_, result) => result?.error?.code === 'UNSUPPORTED_VERSION' });
  await operation(actions, 'brewing_take version gate', { type: 'brewing_take', targetRef: refs['brewing_stand'], itemRef: dummyRef }, 'failed', { predicate: (_, result) => result?.error?.code === 'UNSUPPORTED_VERSION' });

  const villagerRef = entityRef(actions, 'villager');
  await operateNavigate(actions, 'navigate to villager', villagerRef);
  const freshVillagerRef = entityRef(actions, 'villager');
  const trades = await operation(actions, 'trade_inspect', { type: 'trade_inspect', targetRef: freshVillagerRef });
  const offer = [...(trades?.data?.offers ?? [])].filter(entry => entry.input?.name === 'emerald' && entry.output?.name !== 'emerald')
    .sort((a, b) => a.price - b.price)[0];
  if (offer) await operation(actions, 'trade', { type: 'trade', targetRef: entityRef(actions, 'villager'), offerRef: offer.offerRef, repetitions: 1 });
  else throw new Error('No emerald-input offer returned through gateway');

  await query(actions, 'operate enchant bookshelf fixture', { type: 'find_blocks', names: ['bookshelf'], radius: 8, limit: 32 }, 'succeeded', data => (data?.blocks?.length ?? 0) >= 10);
  await operateNavigate(actions, 'navigate to enchant table', refs['enchanting_table']);
  const enchantObservations = [];
  const recordEnchantWindow = (label, w) => enchantObservations.push({ event: label, at: Date.now(),
    levels: w.enchantments?.map(offer => offer.level) ?? [], target: plain(w.slots?.[0] ?? null), lapis: plain(w.slots?.[1] ?? null),
    lapisInventory: bot.inventory.items().filter(item => item.name === 'lapis_lazuli').map(item => ({ slot: item.slot, count: item.count })) });
  const onEnchantWindowOpen = w => {
    if (!w.type?.startsWith('minecraft:enchant')) return;
    w.on('ready', () => recordEnchantWindow('ready', w));
    w.on('updateSlot', slot => { if (slot === 0 || slot === 1) recordEnchantWindow(`slot:${slot}`, w); });
  };
  const onEnchantProgress = packet => { if (bot.currentWindow?.id === packet.windowId) recordEnchantWindow(`property:${packet.property}=${packet.value}`, bot.currentWindow); };
  bot.on('windowOpen', onEnchantWindowOpen); bot._client.on('craft_progress_bar', onEnchantProgress);
  const enchanted = await enchantWithAvailableOffer(actions, 'enchant',
    async choice => ({ type: 'operate', operation: { type: 'enchant', targetRef: refs['enchanting_table'], itemRef: inventoryRefs(actions).item('diamond_sword'), choice, maxLevelCost: 3 } }),
    { category: 'operation', executeOptions: { timeoutMs: 20_000 } });
  bot.removeListener('windowOpen', onEnchantWindowOpen); bot._client.removeListener('craft_progress_bar', onEnchantProgress);
  appendRow({ category: 'harness', name: 'operate enchant window observations', kind: 'enchantment_events',
    expected: 'positive chosen offer', actual: enchanted?.data?.requiredLevel ?? 'no result',
    passed: (enchanted?.data?.requiredLevel ?? 0) > 0, durationMs: 0, result: enchantObservations });
  await operateNavigate(actions, 'navigate to anvil', refs['anvil']);
  inv = inventoryRefs(actions);
  await operation(actions, 'anvil', { type: 'anvil', targetRef: refs['anvil'], itemRef: inv.item('diamond_pickaxe'), rename: 'SIM Gateway Pick', maxLevelCost: 5 }, 'succeeded', { executeOptions: { timeoutMs: 20_000 } });

  await operation(actions, 'equip bread', { type: 'equip', item: 'bread', destination: 'hand' });
  await prepareConsumption(bot);
  await operation(actions, 'consume', { type: 'consume' }, 'succeeded', { executeOptions: { timeoutMs: 10_000 } });
  await operation(actions, 'equip bow', { type: 'equip', item: 'bow', destination: 'hand' });
  await operation(actions, 'look before bow', { type: 'look', yaw: 0, pitch: -1.2 });
  await operation(actions, 'use_item', { type: 'use_item', durationMs: 100, offHand: false });
  await operation(actions, 'use_item_ticks', { type: 'use_item_ticks', ticks: 10, offHand: false });
  await operation(actions, 'equip shield', { type: 'equip', item: 'shield', destination: 'off-hand' });
  await operation(actions, 'use_item offhand', { type: 'use_item', durationMs: 100, offHand: true });
  await operation(actions, 'use_item_ticks offhand', { type: 'use_item_ticks', ticks: 5, offHand: true });

  rcon('fill 97 78 93 106 80 106 minecraft:water',
    `tp ${mainName} 96.5 81 104.5`);
  await new Promise(resolve => setTimeout(resolve, 750));
  await operation(actions, 'equip fishing rod', { type: 'equip', item: 'fishing_rod', destination: 'hand' });
  const fishingAim = actions.query({ type: 'register_position', position: { x: 101, y: 81, z: 103 } });
  if (fishingAim.status !== 'succeeded' || !fishingAim.data.target?.ref) throw new Error('Fishing aim registration failed');
  await operation(actions, 'look at water', { type: 'look_at', targetRef: fishingAim.data.target.ref });
  const fishingEvents = [];
  const onBobberSpawn = entity => { if (entity.name === 'fishing_bobber') fishingEvents.push({ event: 'spawn', at: Date.now(), id: entity.id, position: plain(entity.position) }); };
  const onBobberGone = entity => { if (entity.name === 'fishing_bobber') fishingEvents.push({ event: 'gone', at: Date.now(), id: entity.id, position: plain(entity.position) }); };
  bot.on('entitySpawn', onBobberSpawn); bot.on('entityGone', onBobberGone);
  await operation(actions, 'fish_once', { type: 'fish_once' }, 'succeeded', { executeOptions: { timeoutMs: 90_000 } });
  bot.removeListener('entitySpawn', onBobberSpawn); bot.removeListener('entityGone', onBobberGone);
  appendRow({ category: 'harness', name: 'operate fishing bobber observations', kind: 'fishing_events', expected: 'spawn observed',
    actual: fishingEvents.length ? fishingEvents.map(event => event.event).join(',') : 'none', passed: fishingEvents.some(event => event.event === 'spawn'),
    durationMs: 0, result: fishingEvents });

  rcon('fill 97 78 93 106 80 106 minecraft:air',
    'fill 97 79 93 106 79 106 minecraft:stone');
  await new Promise(resolve => setTimeout(resolve, 250));
  rcon(`tp ${mainName} 100.5 81 97.5`,
    `execute at ${mainName} run kill @e[type=minecraft:zombie,distance=0..12]`,
    `summon minecraft:zombie 99 81 97 {NoAI:1b,PersistenceRequired:1b,Invulnerable:1b,Fire:0s}`);
  await new Promise(resolve => setTimeout(resolve, 750));
  const zombieRef = entityRef(actions, 'zombie');
  await operateNavigate(actions, 'navigate to zombie', zombieRef);
  const freshZombieRef = entityRef(actions, 'zombie');
  await operation(actions, 'equip sword', { type: 'equip', item: 'diamond_sword', destination: 'hand' });
  await operation(actions, 'attack_once', { type: 'attack_once', targetRef: freshZombieRef });
  rcon(`tp ${mainName} 103.5 81 104.5`);
  await new Promise(resolve => setTimeout(resolve, 500));
  await operateNavigate(actions, 'navigate back to villager', entityRef(actions, 'villager'));
  await operation(actions, 'activate_entity window rejection', { type: 'activate_entity', targetRef: entityRef(actions, 'villager') }, 'failed',
    { predicate: (_, result) => result?.error?.code === 'WINDOW_ACTION_REQUIRED' });
  if (bot.currentWindow) await operation(actions, 'close villager window', { type: 'close_window' });

  const boatSupport = actions.query({ type: 'inspect_block', position: { x: 108, y: 79, z: 108 } });
  if (boatSupport.status !== 'succeeded' || !boatSupport.data.ref) throw new Error('No boat support block reference');
  const boatApproach = actions.query({ type: 'register_position', position: { x: 107, y: 80, z: 108 } });
  if (boatApproach.status !== 'succeeded' || !boatApproach.data.target?.ref) throw new Error('Boat approach registration failed');
  await operateNavigate(actions, 'navigate to boat area', boatApproach.data.target.ref, 1);
  await operation(actions, 'equip boat', { type: 'equip', item: 'oak_boat', destination: 'hand' });
  rcon(`execute at ${mainName} run kill @e[type=minecraft:item,distance=0..6]`);
  const placedBoat = await operation(actions, 'place_entity', { type: 'place_entity', targetRef: boatSupport.data.ref, item: 'oak_boat', face: 'up' });
  // The gateway intentionally hides native entity IDs. Observe the newly placed
  // entity by its actual protocol name ("boat", not the inventory item name).
  await waitForBot(bot, () => Object.values(bot.entities).some(entity => entity.name === 'boat' && entity.position.distanceTo(bot.entity.position) < 12), 5_000, 'placed boat');
  appendRow({ category: 'harness', name: 'operate boat placement observations', kind: 'entity_events',
    expected: 'matching boat spawn observed', actual: 'entity present',
    passed: Object.values(bot.entities).some(entity => entity.name === 'boat' && entity.position.distanceTo(bot.entity.position) < 12),
    durationMs: 0, result: { placement: placedBoat.data, heldItem: bot.heldItem?.name ?? null,
      boatCount: bot.inventory.items().filter(item => item.name === 'oak_boat').reduce((sum, item) => sum + item.count, 0),
      boats: Object.values(bot.entities).filter(entity => /boat|raft/.test(entity.name)).map(entity => ({ id: entity.id, name: entity.name, position: plain(entity.position), isValid: entity.isValid })) } });
  let boatRef;
  try { boatRef = entityRef(actions, 'boat'); }
  catch {
    skip('activate_entity_at/mount/vehicle_control/dismount', 'Boat placement did not produce an observed entity reference', 'operation');
    return;
  }
  await operation(actions, 'activate_entity_at', { type: 'activate_entity_at', targetRef: boatRef, offset: { x: 0, y: 0.5, z: 0 } });
  if (bot.vehicle) await operation(actions, 'dismount after activation', { type: 'dismount' });
  await operation(actions, 'mount', { type: 'mount', targetRef: entityRef(actions, 'boat') });
  await operation(actions, 'vehicle_control', { type: 'vehicle_control', left: 0, forward: 1, ticks: 5 });
  await operation(actions, 'dismount', { type: 'dismount' });
}

async function disconnect(bot) {
  if (!bot) return;
  await new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      bot.removeListener('end', finish);
      resolve();
    };
    const timer = setTimeout(finish, 2_000);
    bot.once('end', finish);
    try { bot.quit(); } catch { finish(); }
  });
}

async function main() {
  let bot, target, actions;
  try {
    bot = await connect(mainName);
    target = await connect(targetName);
    // Load the destination chunks before asking RCON to replace terrain.
    const preload = rcon(`tp ${mainName} ${center.x + 0.5} ${center.y} ${center.z + 0.5}`,
      `tp ${targetName} ${center.x + 7.5} ${center.y} ${center.z + 0.5}`);
    await new Promise(resolve => setTimeout(resolve, 2000));
    const fixtureOutput = fixture();
    if (/not loaded|No entity was found|Unknown command|unexpected error/i.test(fixtureOutput)) {
      throw new Error(`Fixture command rejected: ${fixtureOutput}`);
    }
    await new Promise(resolve => setTimeout(resolve, 2500));
    actions = new MinecraftActions(bot);
    appendRow({ category: 'baseline', name: 'server and bot', kind: 'connection', expected: 'spawned', actual: 'spawned', passed: true,
      durationMs: 0, result: { username: bot.username, version: bot.version, position: plain(bot.entity.position), dimension: bot.game.dimension,
        fixtureOutput, inventory: bot.inventory.items().map(item => ({ name: item.name, count: item.count, slot: item.slot })) } });
    if (phase === 'focus') await runFocus(bot, actions);
    else if (phase === 'native') await runNative(bot, actions);
    else if (phase === 'operate') await runOperate(bot, actions);
    else if (phase === 'skills') await runSkills(bot, actions);
    else if (phase === 'agent') await runAgent(bot, actions);
    else throw new Error(`Unsupported phase: ${phase}`);
  } catch (error) {
    appendRow({ category: 'harness', name: 'fatal harness error', kind: 'exception', expected: 'none', actual: 'threw', passed: false,
      durationMs: 0, errorCode: error.code, errorMessage: error.stack ?? error.message, result: null });
  } finally {
    if (actions) actions.dispose();
    // Decoder errors can be emitted while the client processes logout packets.
    // Finish both disconnects before freezing protocolWarnings into the summary.
    await Promise.all([disconnect(bot), disconnect(target)]);
    const summary = saveCsvAndSummary();
    console.log(JSON.stringify(summary, null, 2));
    if (summary.failed || summary.skipped) process.exitCode = 1;
  }
}

main();
