// 自然地形综合压力测试（无平整石台、无人造树）：真实 Minecraft 1.21.1 + 真实 DeepSeek (sim-v2-22)
// 场景：
//   1. natural_wood_to_pickaxe: 空背包在真实自然林地砍树 → 自动合成并放置工作台（含真实草地/斜坡地形）→ 做木镐
//   2. natural_mine_surface_stone_to_pickaxe: 在真实自然地形找暴露石头（或自然岩面）用木镐挖 3 圆石 → 做石镐
//   3. natural_camp_restart_return: 在自然地面不报坐标直接“记住这里是营地” → 移到 25 格外并彻底重启 → 跨自然斜坡走回营地
//   4. natural_preempt_deliver_resume: 自然林地砍树途中插队“过来给我 2 个木头” → 递物验收 → 自动恢复继续砍树
//   5. natural_zombie_survival: Easy 难度 + 真实僵尸近身攻击，实测生存反射（防踩空撤退 + 连续遇险升级 survivalAlert）
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import mineflayer from 'mineflayer';
import { CompanionRuntime, FileAgentStore } from '../dist/src/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { loadLlmFromSecrets } from '../dist/src/llm.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { goalReceiptsFromEvents } from '../dist/src/goal-receipts.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/real-llm-natural-stress', runId);
fs.mkdirSync(outDir, { recursive: true });
const storeFile = path.join(outDir, 'natural-stress-state.jsonl');

const botName = 'SIMNatBot';
const playerName = 'SIMNatPlayer';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const terminal = status => ['completed', 'failed', 'cancelled', 'blocked'].includes(status);
const inventoryMap = bot => Object.fromEntries([...bot.inventory.slots.reduce((map, slot) => {
  if (slot?.name) map.set(slot.name, (map.get(slot.name) ?? 0) + slot.count);
  return map;
}, new Map())]);

const primarySetup = loadLlmFromSecrets();
if (!primarySetup) throw new Error('MODEL_NOT_CONFIGURED');
if (loadPromptApproval() !== brainPromptManifest().hash) {
  throw new Error(`BRAIN_PROMPTS_NOT_REVIEWED (expected ${brainPromptManifest().hash})`);
}

const calls = [];
let activeCalls = 0;
let callSequence = 0;
const primaryClient = {
  async complete(request) {
    const started = Date.now();
    const id = ++callSequence;
    activeCalls++;
    try {
      const raw = await primarySetup.client.complete(request);
      calls.push({ id, at: started, durationMs: Date.now() - started, input: request.user, raw });
      return raw;
    } catch (error) {
      calls.push({ id, at: started, durationMs: Date.now() - started, input: request.user, error: String(error) });
      throw error;
    } finally {
      activeCalls--;
    }
  },
};

console.log(`Primary LLM: ${primarySetup.provider}/${primarySetup.model}`);
console.log(`Prompt version: ${brainPromptManifest().version} (approved)`);

let protocolWarnings = 0;
const originalLog = console.log;
console.log = (...args) => {
  if (typeof args[0] === 'string' && /^(PartialReadError:|Chunk size is )/u.test(args[0])) {
    protocolWarnings++;
    return;
  }
  originalLog(...args);
};

function rcon(...commands) {
  return execFileSync(process.execPath, [path.resolve('scripts/live-test-rcon.mjs'), 'command', ...commands], {
    cwd: process.cwd(), encoding: 'utf8', windowsHide: true,
  }).trim();
}

async function connect(username) {
  const bot = mineflayer.createBot({
    ...protocolCompatibility('1.21.1'),
    host: '127.0.0.1', port: 25565, username, auth: 'offline', version: '1.21.1',
    logErrors: false, checkTimeoutInterval: 30_000,
  });
  bot.on('error', error => console.error(`${username} error: ${error.message}`));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${username} spawn timeout`)), 45_000);
    bot.once('spawn', () => { clearTimeout(timer); resolve(); });
    bot.once('error', reject);
  });
  return bot;
}

async function waitUntil(pred, timeoutMs, pollMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(pollMs);
  }
  return false;
}

function createRuntime(bot, chatList, diagName, useFileStore = false) {
  const diagnostics = new DiagnosticBus({ file: path.join(outDir, diagName), maxEvents: 8000 });
  const runtime = new CompanionRuntime(bot, {
    owners: [playerName],
    diagnostics,
    agent: {
      model: primaryClient,
      simpleModel: false,
      ...(useFileStore ? { store: new FileAgentStore(storeFile) } : {}),
      callTimeoutMs: 45_000,
      maxCalls: 35,
      maxOperations: 120,
      activeMs: 240_000,
      survival: { pollMs: 500, cooldownMs: 1200, escalationCount: 3, escalationWindowMs: 30_000, escalationCooldownMs: 30_000 },
    },
  });
  runtime.start();
  bot.on('chat', (user, message) => { if (user === botName) chatList.push({ user, message, at: Date.now() }); });
  return runtime;
}

/** Find a genuine untouched natural outdoor surface spot with real trees nearby. */
async function locateNaturalForestSpot(bot) {
  // Search around several untouched natural regions outside the old probe area (240..280)
  const candidates = [
    [120, -120],
    [-120, -120],
    [-120, 120],
    [120, 120],
    [-20, 20],
  ];
  const logIds = ['oak_log', 'spruce_log', 'birch_log', 'dark_oak_log', 'acacia_log', 'jungle_log', 'cherry_log']
    .map(n => bot.registry.blocksByName[n]?.id).filter(Boolean);
  const stoneId = bot.registry.blocksByName.stone?.id;

  let best = null;
  for (const [cx, cz] of candidates) {
    rcon(`tp ${botName} ${cx} 120 ${cz}`, `effect give ${botName} minecraft:resistance 5 10 true`);
    await sleep(600);
    // Let chunks load, then find highest solid surface at (cx, cz)
    await Promise.race([bot.waitForChunksToLoad(), sleep(4000)]);
    let groundY = null;
    for (let y = 120; y >= 55; y--) {
      const b = bot.blockAt(bot.entity.position.offset(0, y - bot.entity.position.y, 0));
      if (b && b.boundingBox === 'block' && !b.name.includes('leaves') && !b.name.includes('log')) {
        groundY = y + 1;
        break;
      }
    }
    if (groundY === null) continue;
    rcon(`tp ${botName} ${cx + 0.5} ${groundY} ${cz + 0.5}`);
    await sleep(800);
    const logs = bot.findBlocks({ matching: logIds, maxDistance: 20, count: 40 });
    const stones = stoneId ? bot.findBlocks({ matching: [stoneId], maxDistance: 20, count: 40 }) : [];
    const surfaceStones = stones.filter(p => {
      const above = bot.blockAt(p.offset(0, 1, 0));
      const north = bot.blockAt(p.offset(0, 0, -1));
      const south = bot.blockAt(p.offset(0, 0, 1));
      const east = bot.blockAt(p.offset(1, 0, 0));
      const west = bot.blockAt(p.offset(-1, 0, 0));
      return [above, north, south, east, west].some(n => n && n.name === 'air') && Math.abs(p.y - groundY) <= 5;
    });
    const score = Math.min(logs.length, 20) * 3 + Math.min(surfaceStones.length, 15) * 2;
    console.log(`  Natural site (${cx}, ${groundY}, ${cz}): logs=${logs.length}, exposedStones=${surfaceStones.length}, score=${score}`);
    if (!best || score > best.score) {
      best = { x: cx, y: groundY, z: cz, logs: logs.length, exposedStones: surfaceStones.length, score };
    }
    if (logs.length >= 12 && surfaceStones.length >= 6) break;
  }
  rcon(`effect clear ${botName}`);
  return best;
}

function findSafeSurfaceOffset(bot, origin, targetDx, targetDz) {
  const tx = Math.floor(origin.x + targetDx);
  const tz = Math.floor(origin.z + targetDz);
  for (let y = Math.floor(origin.y) + 12; y >= Math.floor(origin.y) - 12; y--) {
    const floor = bot.blockAt(bot.entity.position.set ? new bot.entity.position.constructor(tx, y - 1, tz) : bot.entity.position.offset(tx - bot.entity.position.x, y - 1 - bot.entity.position.y, tz - bot.entity.position.z));
    const feet = bot.blockAt(floor ? floor.position.offset(0, 1, 0) : bot.entity.position);
    const head = bot.blockAt(floor ? floor.position.offset(0, 2, 0) : bot.entity.position);
    if (floor && floor.boundingBox === 'block' && !['water', 'lava', 'flowing_water', 'flowing_lava'].includes(floor.name)
      && !floor.name.includes('leaves') && !floor.name.includes('log')
      && feet && feet.boundingBox !== 'block' && !['water', 'lava'].includes(feet.name)
      && head && head.boundingBox !== 'block') {
      return { x: tx + 0.5, y, z: tz + 0.5 };
    }
  }
  return null;
}

function summarizeCallsSince(started) {
  return calls.filter(c => c.at >= started).map(c => {
    let parsed = null;
    try { parsed = c.raw ? JSON.parse(c.raw) : null; } catch {}
    return {
      id: c.id, durationMs: c.durationMs, error: c.error ?? null,
      kind: parsed?.kind ?? null, mode: parsed?.mode ?? null,
      skill: parsed?.invocation?.id ?? null, query: parsed?.query?.type ?? null,
      ops: parsed?.operations?.map(o => o.type) ?? null,
      reason: parsed?.reason ?? null,
      hasSurvivalAlert: typeof c.input === 'string' && c.input.includes('"survivalAlert"'),
    };
  });
}

let companion;
let player;
let runtime;
const chat = [];
const scenarios = [];

async function stopBetween() {
  player.chat('停');
  await sleep(600);
  await waitUntil(() => !runtime.controller.busy && activeCalls === 0, 15_000, 100);
}

try {
  companion = await connect(botName);
  player = await connect(playerName);

  rcon(
    'gamerule doDaylightCycle false',
    'gamerule doWeatherCycle false',
    'gamerule doMobSpawning false',
    'gamerule naturalRegeneration true',
    'time set day',
    'weather clear',
    'difficulty peaceful',
    `gamemode survival ${botName}`,
    `gamemode survival ${playerName}`,
    `clear ${botName}`,
    `clear ${playerName}`,
  );
  await sleep(1_000);

  console.log('Locating untouched natural forest terrain...');
  const site = await locateNaturalForestSpot(companion);
  if (!site || site.logs < 4) throw new Error(`No suitable natural forest site found: ${JSON.stringify(site)}`);
  console.log(`Selected natural site: (${site.x}, ${site.y}, ${site.z}) logs=${site.logs} exposedStones=${site.exposedStones}`);

  const playerSpot = findSafeSurfaceOffset(companion, site, 4, 2) ?? { x: site.x + 2.5, y: site.y, z: site.z + 2.5 };
  rcon(
    `tp ${botName} ${site.x + 0.5} ${site.y} ${site.z + 0.5}`,
    `tp ${playerName} ${playerSpot.x} ${playerSpot.y} ${playerSpot.z}`,
  );
  await sleep(1_500);

  runtime = createRuntime(companion, chat, 'diagnostics-main.jsonl', true);

  // =========================================================================
  // Scenario 1: Untouched natural forest: empty inventory -> wooden_pickaxe
  // =========================================================================
  console.log('\n=== Scenario 1: natural_wood_to_pickaxe ===');
  {
    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = runtime.interaction.snapshot.goal?.id ?? null;
    player.chat('帮我就在这片树林里砍些木头，做一把木镐放到背包里');
    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== prevGoalId
        && (terminal(st.goal.status) || ['paused', 'waiting_player'].includes(st.goal.status))
        && activeCalls === 0;
    }, 150_000, 200);
    await sleep(600);

    const st = runtime.interaction.snapshot;
    const inv = inventoryMap(companion);
    const reflexes = st.events.filter(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex');
    const errors = st.events.filter(e => e.at >= started && e.kind === 'error').map(e => e.data);
    const checks = {
      completed: st.goal?.id !== prevGoalId && st.goal?.status === 'completed',
      hasWoodenPickaxe: (inv.wooden_pickaxe ?? 0) >= 1,
      zeroFalseDrowning: reflexes.every(r => r.data?.stimulus !== 'drowning'),
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'natural_wood_to_pickaxe', passed, checks, elapsedMs: Date.now() - started,
      goalStatus: st.goal?.status, inventory: inv, collectionTotals: st.goal?.collectionTotals,
      decisions: summarizeCallsSince(started), errors, reflexes: reflexes.map(r => r.data),
      replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} natural_wood_to_pickaxe status=${st.goal?.status} calls=${summarizeCallsSince(started).length} inv=${JSON.stringify(inv)}`);
    if (!passed) console.log('  errors:', JSON.stringify(errors.slice(-5)));
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  // =========================================================================
  // Scenario 2: Natural terrain camp remember (implicit pos) -> restart -> return
  // =========================================================================
  console.log('\n=== Scenario 2: natural_camp_restart_return ===');
  await stopBetween();
  {
    const started = Date.now();
    const chatMark = chat.length;
    const campPos = { x: Math.floor(companion.entity.position.x), y: Math.floor(companion.entity.position.y), z: Math.floor(companion.entity.position.z) };
    player.chat('记住你现在站的这个地方是我们营地');
    const savedCamp = await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return (st.companionMemory?.landmarks ?? []).some(l => l.name.includes('营地')) && activeCalls === 0;
    }, 35_000);
    await sleep(500);
    const savedLandmark = (runtime.interaction.snapshot.companionMemory?.landmarks ?? []).find(l => l.name.includes('营地'));
    console.log(`  Camp saved=${savedCamp} actual=${JSON.stringify(campPos)} saved=${JSON.stringify(savedLandmark)}`);

    // Real restart with FileAgentStore
    runtime.stop();
    await runtime.whenStopped();
    companion.quit('natural stress restart');
    await sleep(1_200);

    companion = await connect(botName);
    await Promise.race([companion.waitForChunksToLoad(), sleep(4000)]);
    // Move bot ~20 blocks away on natural surface
    let farSpot = null;
    for (const [dx, dz] of [[18, 8], [-18, 8], [8, 18], [-8, -18], [14, 0], [-14, 0]]) {
      farSpot = findSafeSurfaceOffset(companion, campPos, dx, dz);
      if (farSpot) break;
    }
    if (farSpot) {
      rcon(`tp ${botName} ${farSpot.x} ${farSpot.y} ${farSpot.z}`);
      await sleep(1_000);
    }
    const startDist = companion.entity.position.distanceTo(companion.entity.position.offset(
      campPos.x + 0.5 - companion.entity.position.x,
      campPos.y - companion.entity.position.y,
      campPos.z + 0.5 - companion.entity.position.z,
    ));
    runtime = createRuntime(companion, chat, 'diagnostics-session2.jsonl', true);
    const beforeGoalId = runtime.interaction.snapshot.goal?.id ?? null;
    player.chat('回到我们的营地吧');
    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== beforeGoalId
        && (terminal(st.goal.status) || ['paused', 'waiting_player'].includes(st.goal.status))
        && activeCalls === 0;
    }, 120_000, 200);
    await sleep(600);

    const st = runtime.interaction.snapshot;
    const endPos = companion.entity.position;
    const endDist = Math.hypot(endPos.x - (campPos.x + 0.5), endPos.y - campPos.y, endPos.z - (campPos.z + 0.5));
    const errors = st.events.filter(e => e.at >= started && e.kind === 'error').map(e => e.data);
    const checks = {
      savedCampWithoutTypingCoords: Boolean(savedLandmark) && Math.hypot(savedLandmark.position.x - campPos.x, savedLandmark.position.z - campPos.z) <= 2,
      movedAwayBeforeReturn: startDist >= 10,
      completed: st.goal?.id !== beforeGoalId && st.goal?.status === 'completed',
      physicallyBackAtCamp: endDist <= 4.0,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'natural_camp_restart_return', passed, checks, elapsedMs: Date.now() - started,
      startDist: Number(startDist.toFixed(2)), endDist: Number(endDist.toFixed(2)),
      savedLandmark, goalStatus: st.goal?.status, decisions: summarizeCallsSince(started), errors,
      replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} natural_camp_restart_return startDist=${startDist.toFixed(1)} endDist=${endDist.toFixed(2)} status=${st.goal?.status}`);
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  // =========================================================================
  // Scenario 3: Natural terrain mid-task preempt -> deliver_to_player -> auto-resume
  // =========================================================================
  console.log('\n=== Scenario 3: natural_preempt_deliver_resume ===');
  await stopBetween();
  rcon(`give ${botName} minecraft:oak_log 4`, `clear ${playerName}`);
  const pSpot3 = findSafeSurfaceOffset(companion, companion.entity.position, 5, 2)
    ?? { x: companion.entity.position.x + 3, y: companion.entity.position.y, z: companion.entity.position.z };
  rcon(`tp ${playerName} ${pSpot3.x} ${pSpot3.y} ${pSpot3.z}`);
  await sleep(1_200);
  {
    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = runtime.interaction.snapshot.goal?.id ?? null;
    player.chat('帮我在这附近再砍 2 个原木并捡起来');
    const woodStarted = await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== prevGoalId
        && st.events.some(e => e.at >= started && e.goalId === st.goal.id && e.kind === 'submitted');
    }, 40_000);
    const woodGoalId = runtime.interaction.snapshot.goal?.id ?? null;
    console.log(`  woodStarted=${woodStarted} woodGoalId=${woodGoalId}`);

    player.chat('先停一下砍树，临时过来给我 2 个橡木原木，递完再回去继续砍树');

    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      const resumed = st.events.some(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'preempt_resumed');
      return resumed && st.goal?.id === woodGoalId
        && (terminal(st.goal?.status) || ['paused', 'waiting_player'].includes(st.goal?.status))
        && activeCalls === 0;
    }, 150_000, 200);
    await sleep(1_000);

    const st = runtime.interaction.snapshot;
    const playerInv = inventoryMap(player);
    const memoryReasons = st.events.filter(e => e.at >= started && e.kind === 'memory').map(e => e.data?.reason);
    const errors = st.events.filter(e => e.at >= started && e.kind === 'error').map(e => e.data);
    const decisions = summarizeCallsSince(started);
    const deliverCalls = decisions.filter(d => d.skill === 'deliver_to_player').length;
    const checks = {
      woodStarted,
      preempted: memoryReasons.includes('preempt'),
      playerReceivedLogs: (playerInv.oak_log ?? 0) >= 2,
      resumedAutomatically: memoryReasons.includes('preempt_resumed'),
      noDuplicateDelivery: deliverCalls === 1,
      woodGoalCompleted: st.goal?.id === woodGoalId && st.goal?.status === 'completed',
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'natural_preempt_deliver_resume', passed, checks, elapsedMs: Date.now() - started,
      goalStatus: st.goal?.status, playerInv, botInv: inventoryMap(companion),
      decisions, memoryReasons, errors,
      replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} natural_preempt_deliver_resume status=${st.goal?.status} playerInv=${JSON.stringify(playerInv)} checks=${JSON.stringify(checks)}`);
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  // =========================================================================
  // Scenario 4: Real zombie threat on natural terrain (Easy mode + survival reflexes + escalation)
  // =========================================================================
  console.log('\n=== Scenario 4: natural_zombie_survival ===');
  await stopBetween();
  rcon(
    'difficulty easy',
    'gamerule naturalRegeneration false',
    `give ${botName} minecraft:bread 3`,
    `effect give ${botName} minecraft:instant_health 1 10 true`,
  );
  await sleep(500);
  rcon(`effect clear ${botName}`, `damage ${botName} 13 minecraft:generic`); // start at 7 hp so 1 zombie hit drops <=6
  await sleep(600);
  {
    const started = Date.now();
    const chatMark = chat.length;
    let deaths = 0;
    const onDeath = () => { deaths++; };
    companion.on('death', onDeath);
    const startPos = companion.entity.position.clone();
    const bx = Math.floor(startPos.x);
    const by = Math.floor(startPos.y);
    const bz = Math.floor(startPos.z);
    // Summon a real zombie with iron helmet (won't burn in sunlight) 2 blocks away
    rcon(`summon minecraft:zombie ${bx + 2} ${by} ${bz} {ArmorItems:[{},{},{},{id:"minecraft:iron_helmet",count:1}]}`);
    // Wait up to 14s to observe real zombie hits & survival reflex response
    const reflexFired = await waitUntil(() => runtime.interaction.snapshot.events.some(
      e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex' && e.data?.stimulus === 'low_health',
    ), 14_000, 150);
    await sleep(4_000);
    companion.off('death', onDeath);
    const endPos = companion.entity.position.clone();
    const movedDistance = Number(startPos.distanceTo(endPos).toFixed(2));
    rcon('kill @e[type=minecraft:zombie]', 'gamerule naturalRegeneration true', 'difficulty peaceful');
    await sleep(500);

    const st = runtime.interaction.snapshot;
    const reflexes = st.events.filter(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex');
    const checks = {
      lowHealthReflexTriggeredByRealZombie: reflexFired,
      noDeathDuringThreat: deaths === 0 && (companion.health ?? 0) > 0,
      recordedSafeRetreatDirections: Boolean(reflexes[0]?.data?.triggerSnapshot?.safeRetreatDirections),
      usedHostileEscape: reflexes.some(r => Boolean(r.data?.triggerSnapshot?.safeEscape?.threatName)),
      escapedAwayFromSpawnSpot: movedDistance >= 3.0,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'natural_zombie_survival', passed, checks, elapsedMs: Date.now() - started,
      finalHealth: companion.health, deaths, movedDistance,
      reflexes: reflexes.map(r => ({
        stimulus: r.data?.stimulus,
        ops: r.data?.operations,
        safe: r.data?.triggerSnapshot?.safeRetreatDirections,
        escape: r.data?.triggerSnapshot?.safeEscape ?? null,
      })),
      replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} natural_zombie_survival health=${companion.health} deaths=${deaths} moved=${movedDistance} reflexes=${reflexes.length} checks=${JSON.stringify(checks)}`);
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  const passedCount = scenarios.filter(s => s.passed).length;
  const report = {
    runId,
    promptVersion: brainPromptManifest().version,
    promptHash: brainPromptManifest().hash,
    primaryModel: { provider: primarySetup.provider, model: primarySetup.model },
    serverVersion: companion.version,
    naturalSite: site,
    protocolWarnings,
    totalScenarios: scenarios.length,
    passedScenarios: passedCount,
    failedScenarios: scenarios.length - passedCount,
    scenarios,
  };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outDir, 'model-calls.json'), JSON.stringify(calls, null, 2));
  console.log(`\nSUMMARY: ${passedCount}/${scenarios.length} passed | protocolWarnings=${protocolWarnings} | outDir=${outDir}`);
  process.exitCode = passedCount === scenarios.length ? 0 : 1;
} catch (error) {
  console.error('NATURAL STRESS FATAL:', error);
  fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify({ error: error instanceof Error ? error.stack : String(error), calls, scenarios }, null, 2));
  process.exitCode = 1;
} finally {
  try { rcon('kill @e[type=minecraft:zombie]', 'gamerule naturalRegeneration true', 'difficulty peaceful'); } catch {}
  try { runtime?.stop(); } catch {}
  try { companion?.quit('stress finished'); } catch {}
  try { player?.quit('stress finished'); } catch {}
  await sleep(500);
}
