// 野外自动穿护甲 + 落单怪物自卫反击 + 苦力怕满血疾跑脱战真服专项压测（0 LLM，真实 Minecraft 1.21.1）
// 场景：
//   1. live_auto_equip_and_upgrade_armor: 空装备给皮甲/铁甲/盾牌 → 自动穿齐 5 槽位 → 再给钻石胸甲 → 自动升阶替换且保留旧皮甲
//   2. live_lone_zombie_self_defense_kill: Easy 难度自然地面，铁剑在背包未手持，召唤 1 只铁盔真实僵尸 → 自动拔剑反击并击杀，0 死亡
//   3. live_creeper_full_health_flee: Easy 难度满血(20/20)持剑遇 3 格外真实苦力怕 → 绝不挥剑硬刚，立即疾跑脱战，0 爆炸 0 死亡
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import mineflayer from 'mineflayer';
import { CompanionRuntime } from '../dist/src/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/real-llm-combat-armor', runId);
fs.mkdirSync(outDir, { recursive: true });

const botName = 'SIMGuardBot';
const playerName = 'SIMGuardPlayer';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let llmCalls = 0;
const stubNeverCalledModel = {
  async complete() {
    llmCalls++;
    throw new Error('SURVIVAL_REFLEX_MUST_NOT_CALL_LLM');
  },
};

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

const equippedSlots = bot => ({
  head: bot.inventory.slots[5]?.name ?? null,
  torso: bot.inventory.slots[6]?.name ?? null,
  legs: bot.inventory.slots[7]?.name ?? null,
  feet: bot.inventory.slots[8]?.name ?? null,
  offHand: bot.inventory.slots[45]?.name ?? null,
});

const inventoryMap = bot => Object.fromEntries([...bot.inventory.slots.reduce((map, slot) => {
  if (slot?.name) map.set(slot.name, (map.get(slot.name) ?? 0) + slot.count);
  return map;
}, new Map())]);

let companion;
let player;
let runtime;
const scenarios = [];
const cleanupCommands = [];

try {
  companion = await connect(botName);
  player = await connect(playerName);

  // Use an open flat stone clearing at (260, 81, 250) for clean, reproducible mob combat & creeper spacing
  const sx = 260, sy = 80, sz = 250;
  rcon(
    'gamerule doDaylightCycle false',
    'gamerule doWeatherCycle false',
    'gamerule doMobSpawning false',
    'gamerule naturalRegeneration true',
    'time set day',
    'weather clear',
    'difficulty peaceful',
    `forceload add ${sx - 16} ${sz - 16} ${sx + 16} ${sz + 16}`,
    `fill ${sx - 14} ${sy - 1} ${sz - 14} ${sx + 14} ${sy} ${sz + 14} minecraft:stone`,
    `fill ${sx - 14} ${sy + 1} ${sz - 14} ${sx + 14} ${sy + 6} ${sz + 14} minecraft:air`,
    `gamemode survival ${botName}`,
    `gamemode survival ${playerName}`,
    `clear ${botName}`,
    `clear ${playerName}`,
    `tp ${botName} ${sx + 0.5} ${sy + 1} ${sz + 0.5}`,
    // Park player 12 blocks away so PLAYER_DAMAGE_RISK splash guard does not block self-defense
    `tp ${playerName} ${sx + 12.5} ${sy + 1} ${sz + 0.5}`,
    `effect give ${botName} minecraft:instant_health 1 10 true`,
    `effect give ${botName} minecraft:saturation 2 10 true`,
  );
  cleanupCommands.push(
    'kill @e[type=minecraft:zombie]',
    'kill @e[type=minecraft:creeper]',
    'difficulty peaceful',
    `forceload remove ${sx - 16} ${sz - 16} ${sx + 16} ${sz + 16}`,
  );
  await sleep(1_200);
  rcon(`effect clear ${botName}`);
  await sleep(300);

  const diagnostics = new DiagnosticBus({ file: path.join(outDir, 'diagnostics.jsonl'), maxEvents: 8000 });
  runtime = new CompanionRuntime(companion, {
    owners: [playerName],
    diagnostics,
    agent: {
      model: stubNeverCalledModel,
      simpleModel: false,
      approvedPromptHash: loadPromptApproval() ?? brainPromptManifest().hash,
      survival: {
        pollMs: 350,
        cooldownMs: 1200,
        selfDefenseCooldownMs: 750,
        armorCooldownMs: 1000,
        escalationCount: 3,
      },
    },
  });
  runtime.start();

  // =========================================================================
  // Scenario 1: Auto-equip full armor + shield + upgrade chestplate without dropping old gear
  // =========================================================================
  console.log('\n=== Scenario 1: live_auto_equip_and_upgrade_armor ===');
  {
    const started = Date.now();
    const callsBefore = llmCalls;
    rcon(
      `give ${botName} minecraft:leather_chestplate 1`,
      `give ${botName} minecraft:iron_helmet 1`,
      `give ${botName} minecraft:iron_leggings 1`,
      `give ${botName} minecraft:iron_boots 1`,
      `give ${botName} minecraft:shield 1`,
    );
    const equippedInitial = await waitUntil(() => {
      const eq = equippedSlots(companion);
      return eq.head === 'iron_helmet'
        && eq.torso === 'leather_chestplate'
        && eq.legs === 'iron_leggings'
        && eq.feet === 'iron_boots'
        && eq.offHand === 'shield';
    }, 10_000, 150);
    const afterInitial = equippedSlots(companion);

    // Now give diamond_chestplate and verify automatic upgrade while retaining leather_chestplate in inventory
    rcon(`give ${botName} minecraft:diamond_chestplate 1`);
    const upgraded = await waitUntil(() => equippedSlots(companion).torso === 'diamond_chestplate', 10_000, 150);
    await sleep(400);

    const afterUpgrade = equippedSlots(companion);
    const inv = inventoryMap(companion);
    const st = runtime.interaction.snapshot;
    const alerts = st.events.filter(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_escalation');
    const checks = {
      equippedAllFiveSlots: equippedInitial,
      upgradedTorsoToDiamond: upgraded && afterUpgrade.torso === 'diamond_chestplate',
      keptOldLeatherChestplate: (inv.leather_chestplate ?? 0) >= 1,
      zeroDistressAlerts: alerts.length === 0,
      zeroLlmCalls: llmCalls - callsBefore === 0,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'live_auto_equip_and_upgrade_armor', passed, checks, elapsedMs: Date.now() - started,
      afterInitial, afterUpgrade, inventory: inv,
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} live_auto_equip_and_upgrade_armor afterInitial=${JSON.stringify(afterInitial)} afterUpgrade=${JSON.stringify(afterUpgrade)} checks=${JSON.stringify(checks)}`);
  }

  // =========================================================================
  // Scenario 2: Armed & armored vs lone helmeted zombie -> pulls iron_sword from bag and kills it
  // =========================================================================
  console.log('\n=== Scenario 2: live_lone_zombie_self_defense_kill ===');
  {
    const started = Date.now();
    const callsBefore = llmCalls;
    let deaths = 0;
    const onDeath = () => { deaths++; };
    companion.on('death', onDeath);

    rcon(
      'difficulty easy',
      `give ${botName} minecraft:iron_sword 1`,
      `tp ${botName} ${sx + 0.5} ${sy + 1} ${sz + 0.5}`,
      `effect give ${botName} minecraft:instant_health 1 10 true`,
    );
    await sleep(600);
    // Ensure sword is NOT currently held in hand (put something else or empty hotbar slot)
    companion.setQuickBarSlot(8);
    await sleep(200);
    rcon(`effect clear ${botName}`);
    await sleep(200);

    // Summon 1 helmeted zombie 2 blocks away
    rcon(`summon minecraft:zombie ${sx + 2.5} ${sy + 1} ${sz + 0.5} {ArmorItems:[{},{},{},{id:"minecraft:iron_helmet",count:1}]}`);
    const zombieAppeared = await waitUntil(
      () => Object.values(companion.entities).some(e => e.name === 'zombie' && e.isValid !== false),
      5_000, 100,
    );
    // Wait up to 20s for self_defense strikes to kill the lone zombie
    const zombieKilled = zombieAppeared && await waitUntil(
      () => !Object.values(companion.entities).some(e => e.name === 'zombie' && e.isValid !== false),
      20_000, 200,
    );
    await sleep(500);
    companion.off('death', onDeath);
    rcon('kill @e[type=minecraft:zombie]', 'difficulty peaceful');
    await sleep(400);

    const st = runtime.interaction.snapshot;
    const strikes = st.events.filter(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex' && e.data?.stimulus === 'self_defense');
    const checks = {
      zombieAppeared,
      selfDefenseTriggered: strikes.length >= 1,
      equippedIronSword: companion.heldItem?.name === 'iron_sword',
      zombieKilledByBot: zombieKilled,
      noDeath: deaths === 0 && (companion.health ?? 0) >= 10,
      zeroLlmCalls: llmCalls - callsBefore === 0,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'live_lone_zombie_self_defense_kill', passed, checks, elapsedMs: Date.now() - started,
      strikes: strikes.length, finalHealth: companion.health, heldItem: companion.heldItem?.name ?? null, deaths,
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} live_lone_zombie_self_defense_kill strikes=${strikes.length} finalHp=${companion.health} deaths=${deaths} checks=${JSON.stringify(checks)}`);
  }

  // =========================================================================
  // Scenario 3: Full-health armed bot vs close Creeper -> refuses melee, immediately sprints away, zero explosion/death
  // =========================================================================
  console.log('\n=== Scenario 3: live_creeper_full_health_flee ===');
  {
    const started = Date.now();
    const callsBefore = llmCalls;
    let deaths = 0;
    const onDeath = () => { deaths++; };
    companion.on('death', onDeath);

    rcon(
      'difficulty easy',
      `tp ${botName} ${sx + 0.5} ${sy + 1} ${sz + 0.5}`,
      `effect give ${botName} minecraft:instant_health 1 10 true`,
      `effect give ${botName} minecraft:saturation 2 10 true`,
    );
    await sleep(600);
    rcon(`effect clear ${botName}`);
    await sleep(200);

    const startPos = companion.entity.position.clone();
    rcon(`summon minecraft:creeper ${sx + 3.0} ${sy + 1} ${sz + 0.5}`);
    const fled = await waitUntil(() => runtime.interaction.snapshot.events.some(
      e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex' && e.data?.stimulus === 'low_health',
    ), 6_000, 100);
    await sleep(2_500);
    const endPos = companion.entity.position.clone();
    const movedDistance = Number(startPos.distanceTo(endPos).toFixed(2));
    const creeperStillAlive = Object.values(companion.entities).some(e => e.name === 'creeper' && e.isValid !== false);
    companion.off('death', onDeath);
    rcon('kill @e[type=minecraft:creeper]', 'difficulty peaceful');
    await sleep(400);

    const st = runtime.interaction.snapshot;
    const reflexes = st.events.filter(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex');
    const swungAtCreeper = reflexes.some(r => r.data?.stimulus === 'self_defense');
    const checks = {
      fleeReflexFiredAtFullHealth: fled,
      didNotMeleeCreeper: !swungAtCreeper,
      sprintedAway: movedDistance >= 3.5,
      noCreeperExplosionDamage: deaths === 0 && (companion.health ?? 0) === 20,
      creeperDidNotExplode: creeperStillAlive,
      zeroLlmCalls: llmCalls - callsBefore === 0,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'live_creeper_full_health_flee', passed, checks, elapsedMs: Date.now() - started,
      finalHealth: companion.health, deaths, movedDistance, creeperStillAlive,
      reflexes: reflexes.map(r => ({ stimulus: r.data?.stimulus, detail: r.data?.detail, ops: r.data?.operations })),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} live_creeper_full_health_flee moved=${movedDistance} finalHp=${companion.health} deaths=${deaths} checks=${JSON.stringify(checks)}`);
  }

  const passedCount = scenarios.filter(s => s.passed).length;
  const report = {
    runId,
    promptVersion: brainPromptManifest().version,
    promptHash: brainPromptManifest().hash,
    serverVersion: companion.version,
    protocolWarnings,
    llmCalls,
    totalScenarios: scenarios.length,
    passedScenarios: passedCount,
    failedScenarios: scenarios.length - passedCount,
    scenarios,
  };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\nSUMMARY: ${passedCount}/${scenarios.length} passed | llmCalls=${llmCalls} | protocolWarnings=${protocolWarnings} | outDir=${outDir}`);
  process.exitCode = passedCount === scenarios.length ? 0 : 1;
} catch (error) {
  console.error('COMBAT & ARMOR STRESS FATAL:', error);
  fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify({ error: error instanceof Error ? error.stack : String(error), scenarios }, null, 2));
  process.exitCode = 1;
} finally {
  try { if (cleanupCommands.length) rcon(...cleanupCommands); } catch {}
  try { runtime?.stop(); } catch {}
  try { companion?.quit('combat-armor test finished'); } catch {}
  try { player?.quit('combat-armor test finished'); } catch {}
  await sleep(500);
}
