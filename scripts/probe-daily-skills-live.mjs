// 真服日常技能（sim-v2-21）+ 悬崖防踩空自保实机探针：真实 Minecraft 1.21.1 + 真实 LLM
// 场景：
//   1. mine_stone_and_iron_ore: 背包带石镐（未手持），真实 LLM 用 mine_blocks 自动装备石镐挖 3 圆石 + 2 铁矿并拾取验收
//   2. deliver_to_player_live: 真实 LLM 用 deliver_to_player 走近玩家、面向丢出 3 橡木原木，程序回执 + 玩家真实拾取双重验证
//   3. cliff_safe_retreat_live: 机器人背靠 80 格悬崖边缘受伤触发低血反射（0 LLM），实机确认侧移/前移保命不坠崖
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import mineflayer from 'mineflayer';
import { CompanionRuntime } from '../dist/src/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { loadLlmFromSecrets } from '../dist/src/llm.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { goalReceiptsFromEvents } from '../dist/src/goal-receipts.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/real-llm-daily-skills', runId);
fs.mkdirSync(outDir, { recursive: true });

const botName = 'SIMSkillBot';
const playerName = 'SIMSkillPlayer';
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

async function waitUntil(pred, timeoutMs, pollMs = 120) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(pollMs);
  }
  return false;
}

let companion;
let player;
let runtime;
const chat = [];
const scenarios = [];
const currentState = () => runtime.interaction.snapshot;

function resetArena() {
  rcon(
    'gamerule doDaylightCycle false',
    'gamerule doWeatherCycle false',
    'gamerule doMobSpawning false',
    'gamerule naturalRegeneration true',
    'time set day',
    'weather clear',
    'difficulty peaceful',
    'forceload add 240 240 280 280',
    'fill 240 80 240 280 80 280 minecraft:stone',
    'fill 240 81 240 280 92 280 minecraft:air',
    // Exposed stone + iron_ore wall at y=81..82 along x=250
    'setblock 250 81 248 minecraft:stone',
    'setblock 250 81 249 minecraft:stone',
    'setblock 250 81 250 minecraft:stone',
    'setblock 250 81 251 minecraft:stone',
    'setblock 250 81 252 minecraft:iron_ore',
    'setblock 250 81 253 minecraft:iron_ore',
    'setblock 250 81 254 minecraft:iron_ore',
    `gamemode survival ${botName}`,
    `gamemode survival ${playerName}`,
    `clear ${botName}`,
    `clear ${playerName}`,
    `effect clear ${botName}`,
    `tp ${botName} 254.5 81 251.5`,
    `tp ${playerName} 262.5 81 251.5`,
    `execute at ${botName} run kill @e[type=minecraft:item,distance=0..50]`,
  );
}

async function stopBetween() {
  player.chat('停');
  await sleep(600);
  await waitUntil(() => !runtime.controller.busy && activeCalls === 0, 15_000, 80);
}

try {
  companion = await connect(botName);
  player = await connect(playerName);
  const diagnostics = new DiagnosticBus({ file: path.join(outDir, 'diagnostics.jsonl'), maxEvents: 6000 });
  runtime = new CompanionRuntime(companion, {
    owners: [playerName],
    diagnostics,
    agent: {
      model: primaryClient,
      simpleModel: false,
      callTimeoutMs: 40_000,
      maxCalls: 30,
      maxOperations: 120,
      activeMs: 240_000,
      survival: { pollMs: 500, cooldownMs: 1200 },
    },
  });
  runtime.start();
  companion.on('chat', (user, message) => { if (user === botName) chat.push({ user, message, at: Date.now() }); });

  // =========================================================================
  // Scenario 1: mine_stone_and_iron_ore (auto-equip stone_pickaxe + collect)
  // =========================================================================
  console.log('\n=== Scenario 1: mine_stone_and_iron_ore ===');
  resetArena();
  // Put stone_pickaxe in non-selected slot (give stick first so slot 0 is stick, slot 1 is stone_pickaxe)
  rcon(`give ${botName} minecraft:stick 1`, `give ${botName} minecraft:stone_pickaxe 1`);
  await sleep(1_500);
  await stopBetween();
  {
    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = currentState().goal?.id ?? null;
    player.chat('帮我挖 3 个圆石和 2 个粗铁（面前有石头和铁矿）');
    await waitUntil(() => {
      const st = currentState();
      return st.goal && st.goal.id !== prevGoalId && terminal(st.goal.status) && activeCalls === 0;
    }, 120_000, 200);
    await sleep(600);

    const st = currentState();
    const inv = inventoryMap(companion);
    const usedMineSkill = st.events.some(
      e => e.at >= started && e.kind === 'proposal' && e.data?.decision?.kind === 'skill' && e.data.decision.invocation?.id === 'mine_blocks',
    );
    const reflexes = st.events.filter(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex');
    const checks = {
      completed: st.goal?.id !== prevGoalId && st.goal?.status === 'completed',
      usedMineBlocksSkill: usedMineSkill,
      collectedThreeCobblestone: (inv.cobblestone ?? 0) >= 3,
      collectedTwoRawIron: (inv.raw_iron ?? 0) >= 2,
      zeroFalseDrowning: reflexes.every(r => r.data?.stimulus !== 'drowning'),
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'mine_stone_and_iron_ore', passed, checks, elapsedMs: Date.now() - started,
      goalStatus: st.goal?.status, inventory: inv, collectionTotals: st.goal?.collectionTotals,
      replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} mine_stone_and_iron_ore checks=${JSON.stringify(checks)} inv=${JSON.stringify(inv)}`);
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  // =========================================================================
  // Scenario 2: deliver_to_player_live (approach, aim, toss, verify receipt)
  // =========================================================================
  console.log('\n=== Scenario 2: deliver_to_player_live ===');
  await stopBetween();
  resetArena();
  rcon(`give ${botName} minecraft:oak_log 4`);
  await sleep(1_500);
  {
    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = currentState().goal?.id ?? null;
    player.chat('请走过来给我 3 个橡木原木');
    await waitUntil(() => {
      const st = currentState();
      return st.goal && st.goal.id !== prevGoalId && terminal(st.goal.status) && activeCalls === 0;
    }, 90_000, 200);
    await sleep(1_200); // give server time to let player pick up the dropped oak_log

    const st = currentState();
    const botInv = inventoryMap(companion);
    const playerInv = inventoryMap(player);
    const receipts = st.goal?.id ? goalReceiptsFromEvents(st.events, st.goal.id) : { deliveries: [] };
    const deliveredCount = (receipts.deliveries ?? [])
      .filter(d => d.player.toLowerCase() === playerName.toLowerCase() && d.item === 'oak_log')
      .reduce((s, d) => s + d.count, 0);
    const usedDeliverSkill = st.events.some(
      e => e.at >= started && e.kind === 'proposal' && e.data?.decision?.kind === 'skill' && e.data.decision.invocation?.id === 'deliver_to_player',
    );
    const checks = {
      completed: st.goal?.id !== prevGoalId && st.goal?.status === 'completed',
      usedDeliverSkill,
      boundDeliveryReceipt: deliveredCount >= 3,
      botInventoryReducedToOne: (botInv.oak_log ?? 0) === 1,
      playerActuallyPickedUpLogs: (playerInv.oak_log ?? 0) >= 3,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'deliver_to_player_live', passed, checks, elapsedMs: Date.now() - started,
      goalStatus: st.goal?.status, botInventory: botInv, playerInventory: playerInv,
      deliveries: receipts.deliveries, replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} deliver_to_player_live checks=${JSON.stringify(checks)} botInv=${JSON.stringify(botInv)} playerInv=${JSON.stringify(playerInv)}`);
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  // =========================================================================
  // Scenario 3: cliff_safe_retreat_live (0 LLM, back to 80-block cliff edge!)
  // =========================================================================
  console.log('\n=== Scenario 3: cliff_safe_retreat_live ===');
  await stopBetween();
  resetArena();
  rcon(
    'difficulty easy',
    'gamerule naturalRegeneration false',
    // Teleport bot 1.5 blocks from west cliff edge (x=240), facing East (-90 yaw in MC command => +X, so back is -X cliff!)
    `tp ${botName} 241.5 81 251.5 -90 0`,
    `tp ${playerName} 252.5 81 251.5`,
  );
  await sleep(1_500);
  {
    const started = Date.now();
    const callsBefore = calls.length;
    const preSnap = runtime.actions.query({ type: 'snapshot', radius: 8 }).data;
    console.log(`  pre-hit pos=${JSON.stringify(preSnap.position)} yaw=${companion.entity.yaw.toFixed(2)} safeRetreat=${JSON.stringify(preSnap.safeRetreatDirections)}`);

    // Inflict non-lethal damage 20 -> 5 while idle (must NOT call LLM and must NOT back off x<240 cliff!)
    rcon(`damage ${botName} 15 minecraft:generic`);
    const reflexFired = await waitUntil(() => currentState().events.some(
      e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex' && e.data?.stimulus === 'low_health',
    ), 10_000, 100);
    await sleep(1_500);

    const st = currentState();
    const reflexEvent = st.events.find(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex');
    const ops = reflexEvent?.data?.operations ?? [];
    const controls = ops[0]?.controls ?? [];
    const pos = companion.entity.position;
    const checks = {
      detectedBackCliffUnsafe: preSnap.safeRetreatDirections?.back === false,
      reflexFired,
      avoidedBlindBack: !controls.includes('back'),
      zeroLlmCalls: calls.length === callsBefore,
      stayedOnPlatform: pos.x >= 240 && pos.y >= 80,
      survivedUnbroken: (companion.health ?? 0) > 0 && (companion.health ?? 0) <= 6,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'cliff_safe_retreat_live', passed, checks, elapsedMs: Date.now() - started,
      preSafeRetreat: preSnap.safeRetreatDirections, chosenControls: controls,
      finalPosition: { x: Number(pos.x.toFixed(2)), y: Number(pos.y.toFixed(2)), z: Number(pos.z.toFixed(2)) },
      finalHealth: companion.health,
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} cliff_safe_retreat_live controls=${JSON.stringify(controls)} pos=(${pos.x.toFixed(2)},${pos.y.toFixed(2)},${pos.z.toFixed(2)}) health=${companion.health} checks=${JSON.stringify(checks)}`);
  }

  rcon('gamerule naturalRegeneration true', 'difficulty peaceful');

  const passedCount = scenarios.filter(s => s.passed).length;
  const report = {
    runId,
    promptVersion: brainPromptManifest().version,
    promptHash: brainPromptManifest().hash,
    primaryModel: { provider: primarySetup.provider, model: primarySetup.model, baseUrl: primarySetup.baseUrl },
    serverVersion: companion.version,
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
  console.error('DAILY SKILLS LIVE PROBE FATAL:', error);
  fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify({ error: error instanceof Error ? error.stack : String(error), calls, scenarios }, null, 2));
  process.exitCode = 1;
} finally {
  try { runtime?.stop(); } catch {}
  try { companion?.quit('probe finished'); } catch {}
  try { player?.quit('probe finished'); } catch {}
  await sleep(500);
}
