// Real MC 1.21.1 live regression probe for all bugs found in Round 1A/1B live chat playtests.
// Deterministic (zero external LLM API calls): connects OP4 player Doctor_Pepper + test bot SIMRegBot
// to the running Vanilla 1.21.1 server on 127.0.0.1:25565 and verifies every fix against live game state.
import fs from 'node:fs';
import path from 'node:path';
import mineflayer from 'mineflayer';
import { Vec3 } from 'vec3';
import { MinecraftActions } from '../dist/src/actions.js';
import { ActionController } from '../dist/src/controller.js';
import { TaskScheduler } from '../dist/src/scheduler.js';
import { createCompanionSkills } from '../dist/src/companion-skills.js';
import { MemoryLearnedSkillStore } from '../dist/src/learned-skills.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const HOST = process.env.MC_HOST ?? '127.0.0.1';
const PORT = Number(process.env.MC_PORT ?? 25565);
const VERSION = process.env.MC_VERSION ?? '1.21.1';
const OP_PLAYER = 'Doctor_Pepper';
const BOT_NAME = 'SIMRegBot';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/playtest-regressions-live', runId);
fs.mkdirSync(outDir, { recursive: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const compat = protocolCompatibility(VERSION);

let protocolWarnings = 0;
const protocolWarningSamples = [];
const origLog = console.log;
console.log = (...args) => {
  if (typeof args[0] === 'string' && /^(PartialReadError:|Chunk size is )/u.test(args[0])) {
    protocolWarnings++;
    protocolWarningSamples.push(args.map(a => String(a)).join(' ').slice(0, 200));
    return;
  }
  origLog(...args);
};

function connectBot(username) {
  return new Promise((resolve, reject) => {
    const bot = mineflayer.createBot({
      host: HOST,
      port: PORT,
      username,
      version: VERSION,
      auth: 'offline',
      ...compat,
    });
    const timer = setTimeout(() => reject(new Error(`Timeout spawning ${username}`)), 25_000);
    bot.once('spawn', () => {
      clearTimeout(timer);
      resolve(bot);
    });
    bot.once('error', err => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function runOp(opBot, cmd, waitMs = 300) {
  opBot.chat(cmd);
  await sleep(waitMs);
}

async function waitForBlock(bot, x, y, z, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const b = bot.blockAt(new Vec3(x, y, z));
    if (b && predicate(b)) return b;
    await sleep(100);
  }
  return bot.blockAt(new Vec3(x, y, z));
}

async function waitForItem(bot, itemName, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (bot.inventory.items().some(i => i.name === itemName)) return true;
    await sleep(100);
  }
  return false;
}

const results = [];
function record(name, passed, details) {
  results.push({ name, passed, details });
  origLog(`[${passed ? 'PASS' : 'FAIL'}] ${name} ${JSON.stringify(details).slice(0, 300)}`);
}

let opBot;
let testBot;

// Isolated high-altitude temporary glass/stone test platform so we never disturb the survival area
const BASE_X = 240;
const BASE_Y = 120;
const BASE_Z = 240;

try {
  opBot = await connectBot(OP_PLAYER);
  testBot = await connectBot(BOT_NAME);
  await sleep(800);

  // Build clean 11x11 stone test platform at y=BASE_Y-1, clear 6 blocks of air above
  await runOp(opBot, `/gamemode survival ${BOT_NAME}`, 250);
  await runOp(opBot, `/fill ${BASE_X - 5} ${BASE_Y - 1} ${BASE_Z - 5} ${BASE_X + 5} ${BASE_Y - 1} ${BASE_Z + 5} stone`, 350);
  await runOp(opBot, `/fill ${BASE_X - 5} ${BASE_Y} ${BASE_Z - 5} ${BASE_X + 5} ${BASE_Y + 5} ${BASE_Z + 5} air`, 350);
  await runOp(opBot, `/tp ${OP_PLAYER} ${BASE_X + 4} ${BASE_Y} ${BASE_Z + 4}`, 300);
  await runOp(opBot, `/tp ${BOT_NAME} ${BASE_X} ${BASE_Y} ${BASE_Z}`, 500);
  await runOp(opBot, `/clear ${BOT_NAME}`, 300);
  await sleep(600);

  const actions = new MinecraftActions(testBot, `reg-probe-${runId}`);
  const learnedSkills = new MemoryLearnedSkillStore();
  const registry = createCompanionSkills(learnedSkills);
  const controller = new ActionController(actions, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);

  async function runSkill(id, params, timeoutMs = 30_000) {
    const taskId = `reg-${id}-${Date.now()}`;
    scheduler.submit({
      id: taskId,
      goal: `regression:${id}`,
      deadline: Date.now() + timeoutMs,
      steps: [{ id: 's0', actions: [], skill: { id, params }, idempotent: false }],
    });
    const task = await scheduler.runNext();
    return task;
  }

  // -------------------------------------------------------------------------
  // Scenario 1: MC 1.21.1 Enchanted tool + Enchanted helmet digTime & dig
  // -------------------------------------------------------------------------
  try {
    await runOp(opBot, `/setblock ${BASE_X + 2} ${BASE_Y} ${BASE_Z} spruce_log`, 300);
    await runOp(opBot, `/setblock ${BASE_X + 2} ${BASE_Y + 1} ${BASE_Z} spruce_log`, 300);
    await runOp(
      opBot,
      `/give ${BOT_NAME} minecraft:netherite_sword[minecraft:enchantments={levels:{"minecraft:sharpness":5,"minecraft:unbreaking":3}}] 1`,
      300,
    );
    await runOp(
      opBot,
      `/give ${BOT_NAME} minecraft:diamond_helmet[minecraft:enchantments={levels:{"minecraft:aqua_affinity":1}}] 1`,
      300,
    );
    await runOp(
      opBot,
      `/give ${BOT_NAME} minecraft:iron_axe[minecraft:enchantments={levels:{"minecraft:efficiency":4}}] 1`,
      300,
    );
    await waitForItem(testBot, 'netherite_sword');
    await waitForItem(testBot, 'diamond_helmet');
    await waitForItem(testBot, 'iron_axe');
    await waitForBlock(testBot, BASE_X + 2, BASE_Y, BASE_Z, b => b.name === 'spruce_log');

    const eqHelmet = await actions.execute({ type: 'operate', operation: { type: 'equip', item: 'diamond_helmet', destination: 'head' } });
    const eqSword = await actions.execute({ type: 'operate', operation: { type: 'equip', item: 'netherite_sword', destination: 'hand' } });

    const block1 = actions.query({ type: 'inspect_block', position: { x: BASE_X + 2, y: BASE_Y, z: BASE_Z } });
    const rawBlock1 = testBot.blockAt(new Vec3(BASE_X + 2, BASE_Y, BASE_Z));
    const swordDigTime = testBot.digTime(rawBlock1);
    const dig1 = await actions.execute({ type: 'operate', operation: { type: 'dig', targetRef: block1.data.ref } });
    const after1 = await waitForBlock(testBot, BASE_X + 2, BASE_Y, BASE_Z, b => b.name === 'air');

    const eqAxe = await actions.execute({ type: 'operate', operation: { type: 'equip', item: 'iron_axe', destination: 'hand' } });
    const block2 = actions.query({ type: 'inspect_block', position: { x: BASE_X + 2, y: BASE_Y + 1, z: BASE_Z } });
    const rawBlock2 = testBot.blockAt(new Vec3(BASE_X + 2, BASE_Y + 1, BASE_Z));
    const axeDigTime = testBot.digTime(rawBlock2);
    const dig2 = await actions.execute({ type: 'operate', operation: { type: 'dig', targetRef: block2.data.ref } });
    const after2 = await waitForBlock(testBot, BASE_X + 2, BASE_Y + 1, BASE_Z, b => b.name === 'air');

    const abortedListeners = testBot.listenerCount('diggingAborted');
    const completedListeners = testBot.listenerCount('diggingCompleted');
    const ok = eqHelmet.status === 'succeeded'
      && eqSword.status === 'succeeded'
      && Number.isFinite(swordDigTime) && swordDigTime > 0
      && dig1.status === 'succeeded' && after1?.name === 'air'
      && eqAxe.status === 'succeeded'
      && Number.isFinite(axeDigTime) && axeDigTime > 0 && axeDigTime < swordDigTime
      && dig2.status === 'succeeded' && after2?.name === 'air'
      && abortedListeners <= 2 && completedListeners <= 2;

    record('enchanted_dig_and_helmet_1_21_1', ok, {
      swordDigTime, axeDigTime, dig1: dig1.status, dig2: dig2.status,
      after1: after1?.name, after2: after2?.name, abortedListeners, completedListeners,
      err1: dig1.error, err2: dig2.error,
    });
  } catch (err) {
    record('enchanted_dig_and_helmet_1_21_1', false, { error: String(err?.stack || err) });
  }

  // -------------------------------------------------------------------------
  // Scenario 2: #logs / #planks block tag expansion + validateTargets kind check
  // -------------------------------------------------------------------------
  try {
    await runOp(opBot, `/setblock ${BASE_X - 2} ${BASE_Y} ${BASE_Z} spruce_log`, 300);
    await runOp(opBot, `/setblock ${BASE_X - 2} ${BASE_Y} ${BASE_Z + 1} oak_planks`, 300);
    await waitForBlock(testBot, BASE_X - 2, BASE_Y, BASE_Z, b => b.name === 'spruce_log');

    const findLogs = actions.query({ type: 'find_blocks', names: ['#logs'], radius: 12, limit: 8 });
    const obsPlanks = actions.query({ type: 'observe_targets', blockNames: ['#planks'], radius: 12, limit: 8 });
    const badTag = actions.query({ type: 'find_blocks', names: ['#not_a_real_tag'], radius: 12, limit: 8 });

    const exploreRes = await runSkill('explore_for_resource', {
      blocks: ['#logs'], maxHops: 1, minHops: 0, searchRadius: 12, exposedOnly: false,
    });

    const regPos = actions.query({ type: 'register_position', position: { x: BASE_X + 1, y: BASE_Y, z: BASE_Z } });
    let kindRejected = false;
    let kindErrMsg = '';
    try {
      actions.observations.validateTargets([{ type: 'dig', targetRef: regPos.data.target.ref }]);
    } catch (e) {
      kindRejected = true;
      kindErrMsg = String(e?.message || e);
    }

    const ok = findLogs.status === 'succeeded'
      && (findLogs.data?.blocks ?? []).some(b => b.name === 'spruce_log')
      && obsPlanks.status === 'succeeded'
      && (obsPlanks.data?.targets ?? []).some(t => t.name === 'oak_planks')
      && badTag.status !== 'succeeded' && String(badTag.error ?? '').includes('UNKNOWN_BLOCK')
      && exploreRes.state === 'completed'
      && exploreRes.lastResult?.data?.output?.found === true
      && kindRejected && kindErrMsg.includes('TARGET_KIND_MISMATCH');

    record('block_tags_and_target_kind_preflight', ok, {
      findLogsCount: findLogs.data?.blocks?.length,
      obsPlanksCount: obsPlanks.data?.targets?.length,
      badTagError: badTag.error,
      exploreState: exploreRes.state,
      exploreFound: exploreRes.lastResult?.data?.output?.found,
      kindRejected,
      kindErrMsg,
    });
  } catch (err) {
    record('block_tags_and_target_kind_preflight', false, { error: String(err?.stack || err) });
  }

  // -------------------------------------------------------------------------
  // Scenario 3: Sandbox log/console.log/bare sim.log + findEntities(radius:32)
  //             + run_learned_skill built-in hint + sim.place self-step-aside
  // -------------------------------------------------------------------------
  try {
    const scriptTask = await runSkill('run_script', {
      code: [
        `log('hello-global-log');`,
        `console.log('hello-console-log', 123);`,
        `sim.log('hello-bare-sim-log');`,
        `const ents = await sim.findEntities({ radius: 32, limit: 8 });`,
        `return { entityCount: ents.length };`,
      ].join('\n'),
      maxOps: 8,
    });
    const scriptOut = scriptTask.lastResult?.data?.output;
    const logsArr = Array.isArray(scriptOut?.logs) ? scriptOut.logs : [];

    const builtinTask = await runSkill('run_learned_skill', { name: 'collect_items' });
    const builtinErr = builtinTask.lastResult?.error?.message ?? '';

    // Place test: bot stands directly at (BASE_X, BASE_Y, BASE_Z) and asks sim.place to place spruce_planks AT (BASE_X, BASE_Y, BASE_Z)
    await runOp(opBot, `/tp ${BOT_NAME} ${BASE_X} ${BASE_Y} ${BASE_Z}`, 400);
    await runOp(opBot, `/give ${BOT_NAME} minecraft:spruce_planks 4`, 300);
    await waitForItem(testBot, 'spruce_planks');

    const placeTask = await runSkill('run_script', {
      code: `return await sim.place('spruce_planks', ${BASE_X}, ${BASE_Y - 1}, ${BASE_Z}, 'up');`,
      maxOps: 8,
    });
    const placedBlock = await waitForBlock(testBot, BASE_X, BASE_Y, BASE_Z, b => b.name === 'spruce_planks', 3000);

    const ok = scriptTask.state === 'completed'
      && logsArr.some(l => String(l).includes('hello-global-log'))
      && logsArr.some(l => String(l).includes('hello-console-log'))
      && logsArr.some(l => String(l).includes('hello-bare-sim-log'))
      && typeof scriptOut?.result?.entityCount === 'number'
      && builtinTask.state !== 'completed'
      && builtinErr.includes('内置技能')
      && placeTask.state === 'completed'
      && placedBlock?.name === 'spruce_planks';

    record('sandbox_log_findEntities_builtin_and_self_place', ok, {
      scriptState: scriptTask.state,
      logsArr,
      entityCount: scriptOut?.result?.entityCount,
      builtinState: builtinTask.state,
      builtinErr,
      placeState: placeTask.state,
      placeErr: placeTask.lastResult?.error,
      placedBlock: placedBlock?.name,
    });
  } catch (err) {
    record('sandbox_log_findEntities_builtin_and_self_place', false, { error: String(err?.stack || err) });
  }

  // Clean up temporary platform
  await runOp(opBot, `/fill ${BASE_X - 5} ${BASE_Y - 1} ${BASE_Z - 5} ${BASE_X + 5} ${BASE_Y + 5} ${BASE_Z + 5} air`, 400);
  await runOp(opBot, `/tp ${OP_PLAYER} 93 64 6`, 300);
} finally {
  const passedCount = results.filter(r => r.passed).length;
  const report = {
    runId,
    server: `${HOST}:${PORT}`,
    version: VERSION,
    protocolWarnings,
    protocolWarningSamples,
    passed: passedCount,
    total: results.length,
    allPassed: results.length > 0 && passedCount === results.length,
    results,
  };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  origLog(`SUMMARY: ${passedCount}/${results.length} passed, protocolWarnings=${protocolWarnings}, report=${path.join(outDir, 'report.json')}`);
  try { testBot?.quit(); } catch {}
  try { opBot?.quit(); } catch {}
  await sleep(400);
  process.exit(report.allPassed ? 0 : 1);
}
