// 现有能力打磨专项实机压测（真实 Minecraft 1.21.1 + 真实 DeepSeek sim-v2-23，0 提示词变更）
// 场景：
//   1. live_post_smelt_stick_and_iron_pickaxe_clean_craft:
//      精确复现 1.21.1 冶炼后 3 木板手搓木棍易遗留光标的边界——烧 3 铁锭并直接做铁镐，
//      核验 0 CURSOR_OCCUPIED、0 INVENTORY_MISMATCH、0 clear_cursor 兜底、一次干净完成
//   2. live_cave_mine_with_zombie_ambush_resume:
//      Easy 难度真实天然矿洞挖 5 块石头中途，在身旁 2.2 格突袭召唤铁盔僵尸，
//      核验：自动拔铁剑连续自卫击杀僵尸（连击冷却期间 0 浪费 LLM 调用）→ 自动对账保留已挖进度 → 自动续挖完 5 块圆石，严格零死亡
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import mineflayer from 'mineflayer';
import { Vec3 } from 'vec3';
import { CompanionRuntime } from '../dist/src/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { loadLlmFromSecrets } from '../dist/src/llm.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { goalReceiptsFromEvents } from '../dist/src/goal-receipts.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/real-llm-polish', runId);
fs.mkdirSync(outDir, { recursive: true });

const botName = 'SIMPolBot';
const playerName = 'SIMPolPlayer';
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
      calls.push({ id, at: started, finishedAt: Date.now(), durationMs: Date.now() - started, input: request.user, raw });
      return raw;
    } catch (error) {
      calls.push({ id, at: started, finishedAt: Date.now(), durationMs: Date.now() - started, input: request.user, error: String(error) });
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

function summarizeCallsSince(started) {
  return calls.filter(c => c.at >= started).map(c => {
    let parsed = null;
    try { parsed = c.raw ? JSON.parse(c.raw) : null; } catch {}
    return {
      id: c.id, at: c.at, finishedAt: c.finishedAt, durationMs: c.durationMs, error: c.error ?? null,
      kind: parsed?.kind ?? null, mode: parsed?.mode ?? null,
      skill: parsed?.invocation?.id ?? null,
      skillParams: parsed?.invocation?.params ?? null,
      query: parsed?.query?.type ?? null,
      ops: parsed?.operations?.map(o => o.type) ?? null,
      reason: parsed?.reason ?? null,
    };
  });
}

const EXPOSED_AIR = new Set(['air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'grass', 'snow', 'fern']);
const BAD_FLOOR = new Set(['lava', 'flowing_lava', 'water', 'flowing_water', 'magma_block', 'cactus', 'crafting_table', 'furnace', 'chest']);

function isExposedToAir(bot, pos) {
  return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([dx, dy, dz]) => {
    const nb = bot.blockAt(pos.offset(dx, dy, dz));
    return nb && EXPOSED_AIR.has(nb.name);
  });
}

async function landBotSafely(bot, pos) {
  rcon(`gamemode spectator ${botName}`, `tp ${botName} ${pos.x + 0.5} ${pos.y} ${pos.z + 0.5}`);
  await waitUntil(() =>
    Math.hypot(bot.entity.position.x - (pos.x + 0.5), bot.entity.position.z - (pos.z + 0.5)) < 2
    && Math.abs(bot.entity.position.y - pos.y) < 2
    && bot.blockAt(new Vec3(pos.x, pos.y - 1, pos.z)) !== null,
    8_000, 100,
  );
  rcon(
    `gamemode survival ${botName}`,
    `tp ${botName} ${pos.x + 0.5} ${pos.y} ${pos.z + 0.5}`,
    `effect give ${botName} minecraft:instant_health 1 10 true`,
    `effect give ${botName} minecraft:saturation 2 10 true`,
  );
  await waitUntil(() => bot.game?.gameMode === 'survival' && (bot.health ?? 0) >= 19, 6_000, 100);
  await sleep(500);
  rcon(`effect clear ${botName}`);
  await sleep(300);
}

async function locateNaturalCaveWithStone(bot) {
  const candidates = [[-320, 0], [-220, -220], [120, -120], [220, 220]];
  rcon(`gamemode spectator ${botName}`);
  await sleep(300);
  for (const [cx, cz] of candidates) {
    rcon(`tp ${botName} ${cx + 0.5} 70 ${cz + 0.5}`);
    await waitUntil(() =>
      Math.hypot(bot.entity.position.x - (cx + 0.5), bot.entity.position.z - (cz + 0.5)) < 4
      && bot.blockAt(new Vec3(cx, 40, cz)) !== null,
      8_000, 150,
    );
    await sleep(400);
    for (let y = 56; y >= 16; y -= 2) {
      for (let dx = -16; dx <= 16; dx += 4) {
        for (let dz = -16; dz <= 16; dz += 4) {
          const sx = cx + dx, sz = cz + dz;
          const floor = bot.blockAt(new Vec3(sx, y - 1, sz));
          const feet = bot.blockAt(new Vec3(sx, y, sz));
          const head = bot.blockAt(new Vec3(sx, y + 1, sz));
          const head2 = bot.blockAt(new Vec3(sx, y + 2, sz));
          if (!floor || !feet || !head || !head2) continue;
          if (['stone', 'andesite', 'diorite', 'granite', 'gravel', 'tuff', 'dirt'].includes(floor.name)
            && ['air', 'cave_air'].includes(feet.name)
            && ['air', 'cave_air'].includes(head.name)
            && ['air', 'cave_air'].includes(head2.name)) {
            const openNeighbors = [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]].filter(([ox, oz]) => {
              const nf = bot.blockAt(new Vec3(sx + ox, y, sz + oz));
              const nh = bot.blockAt(new Vec3(sx + ox, y + 1, sz + oz));
              const nfl = bot.blockAt(new Vec3(sx + ox, y - 1, sz + oz));
              return nf && ['air', 'cave_air'].includes(nf.name)
                && nh && ['air', 'cave_air'].includes(nh.name)
                && nfl && nfl.boundingBox === 'block' && !BAD_FLOOR.has(nfl.name);
            }).length;
            if (openNeighbors < 7) continue;
            let stones = 0;
            for (let ex = -8; ex <= 8; ex++) for (let ey = 0; ey <= 2; ey++) for (let ez = -8; ez <= 8; ez++) {
              const p = new Vec3(sx + ex, y + ey, sz + ez);
              const b = bot.blockAt(p);
              if (b && b.name === 'stone' && isExposedToAir(bot, p)) stones++;
            }
            if (stones >= 25) return { x: sx, y, z: sz, exposedWallStones: stones };
          }
        }
      }
    }
  }
  return null;
}

function findSafeSpotAtDistance(bot, origin, minR, maxR) {
  for (let r = minR; r <= maxR; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const x = Math.floor(origin.x) + dx, y = Math.floor(origin.y) + dy, z = Math.floor(origin.z) + dz;
          const fl = bot.blockAt(new Vec3(x, y - 1, z));
          const ft = bot.blockAt(new Vec3(x, y, z));
          const hd = bot.blockAt(new Vec3(x, y + 1, z));
          if (fl && fl.boundingBox === 'block' && !BAD_FLOOR.has(fl.name)
            && ft && EXPOSED_AIR.has(ft.name) && hd && EXPOSED_AIR.has(hd.name)) {
            return { x, y, z };
          }
        }
      }
    }
  }
  return null;
}

let companion;
let player;
let runtime;
const chat = [];
const scenarios = [];
const cleanupCommands = [];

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
  await sleep(800);

  const diagnostics = new DiagnosticBus({ file: path.join(outDir, 'diagnostics.jsonl'), maxEvents: 15000 });
  runtime = new CompanionRuntime(companion, {
    owners: [playerName],
    diagnostics,
    agent: {
      model: primaryClient,
      simpleModel: false,
      callTimeoutMs: 45_000,
      maxCalls: 30,
      maxOperations: 120,
      activeMs: 240_000,
      survival: { pollMs: 350, cooldownMs: 1200, selfDefenseCooldownMs: 750, escalationCount: 3, escalationWindowMs: 30_000, escalationCooldownMs: 30_000 },
    },
  });

  // =========================================================================
  // Scenario 1: Post-smelt 3-plank hand-craft stick + iron_pickaxe (0 CURSOR_OCCUPIED / INVENTORY_MISMATCH)
  // =========================================================================
  console.log('\n=== Scenario 1: live_post_smelt_stick_and_iron_pickaxe_clean_craft ===');
  const px = 260, py = 81, pz = 250;
  rcon(
    `forceload add ${px - 16} ${pz - 16} ${px + 16} ${pz + 16}`,
    `fill ${px - 5} ${py - 2} ${pz - 5} ${px + 5} ${py - 1} ${pz + 5} minecraft:stone`,
    `fill ${px - 5} ${py} ${pz - 5} ${px + 5} ${py + 4} ${pz + 5} minecraft:air`,
    `setblock ${px + 2} ${py} ${pz} minecraft:furnace`,
    `setblock ${px + 2} ${py} ${pz + 1} minecraft:crafting_table`,
  );
  cleanupCommands.push(
    `setblock ${px + 2} ${py} ${pz} minecraft:air`,
    `setblock ${px + 2} ${py} ${pz + 1} minecraft:air`,
    `forceload remove ${px - 16} ${pz - 16} ${px + 16} ${pz + 16}`,
  );
  await landBotSafely(companion, { x: px, y: py, z: pz });
  rcon(
    `tp ${playerName} ${px - 3.5} ${py} ${pz + 0.5}`,
    `clear ${botName}`,
    // Exact inventory that triggered 1.21.1 stick putAway(0) cursor desync after smelt_items in Rounds 3 & 5!
    `give ${botName} minecraft:raw_iron 3`,
    `give ${botName} minecraft:coal 2`,
    `give ${botName} minecraft:oak_planks 3`,
  );
  await sleep(800);
  companion.on('chat', (user, message) => { if (user === botName) chat.push({ user, message, at: Date.now() }); });
  runtime.start();

  {
    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = runtime.interaction.snapshot.goal?.id ?? null;
    let deaths = 0;
    const onDeath = () => { deaths++; };
    companion.on('death', onDeath);

    player.chat('请用旁边熔炉把背包里 3 个粗铁用煤炭烧成 3 个铁锭，再做出一把铁镐放到背包里');
    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== prevGoalId
        && (terminal(st.goal.status) || ['paused', 'waiting_player'].includes(st.goal.status))
        && activeCalls === 0;
    }, 150_000, 200);
    await sleep(600);
    companion.off('death', onDeath);

    const st = runtime.interaction.snapshot;
    const inv = inventoryMap(companion);
    const decisions = summarizeCallsSince(started);
    const receipts = st.goal ? goalReceiptsFromEvents(st.events, st.goal.id) : null;
    const smeltedIron = (receipts?.smelts ?? []).filter(s => s.item === 'iron_ingot').reduce((n, s) => n + s.count, 0);
    const diagEvents = (diagnostics.snapshot().events ?? []).filter(e => e.at >= started);
    const cursorOrMismatch = diagEvents.filter(e =>
      e.stage === 'action' && e.state === 'error'
      && ['CURSOR_OCCUPIED', 'INVENTORY_MISMATCH'].includes(e.data?.error?.code),
    );
    const usedClearCursor = decisions.some(d => (d.ops ?? []).includes('clear_cursor'));
    const checks = {
      completed: st.goal?.id !== prevGoalId && st.goal?.status === 'completed',
      smeltedIron3: smeltedIron >= 3,
      hasIronPickaxe: (inv.iron_pickaxe ?? 0) >= 1,
      zeroCursorOrMismatchErrors: cursorOrMismatch.length === 0,
      zeroClearCursorWorkarounds: !usedClearCursor,
      noDeath: deaths === 0,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'live_post_smelt_stick_and_iron_pickaxe_clean_craft', passed, checks, elapsedMs: Date.now() - started,
      goalStatus: st.goal?.status, inventory: inv, smeltedIron, cursorOrMismatchCount: cursorOrMismatch.length,
      usedClearCursor, deaths, decisions, replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} live_post_smelt_stick_and_iron_pickaxe_clean_craft status=${st.goal?.status} calls=${decisions.length} checks=${JSON.stringify(checks)}`);
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  // =========================================================================
  // Scenario 2: Easy-difficulty natural cave mining interrupted by live helmeted zombie ambush -> kill -> resume & complete!
  // =========================================================================
  console.log('\n=== Scenario 2: live_cave_mine_with_zombie_ambush_resume ===');
  await stopBetween();
  const cave = await locateNaturalCaveWithStone(companion);
  if (!cave) throw new Error('No suitable natural cave with exposed wall stone found');
  console.log(`Selected natural cave: (${cave.x},${cave.y},${cave.z}) exposedWallStones=${cave.exposedWallStones}`);

  await landBotSafely(companion, cave);
  const playerSpot = findSafeSpotAtDistance(companion, cave, 5, 8) ?? { x: cave.x + 6, y: cave.y, z: cave.z };
  rcon(
    'difficulty easy',
    `kill @e[type=minecraft:zombie,distance=..48]`,
    `tp ${playerName} ${playerSpot.x + 0.5} ${playerSpot.y} ${playerSpot.z + 0.5}`,
    `clear ${botName}`,
    `give ${botName} minecraft:wooden_pickaxe 1`,
    `give ${botName} minecraft:iron_sword 1`,
    `give ${botName} minecraft:iron_chestplate 1`,
  );
  await sleep(1_200);

  {
    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = runtime.interaction.snapshot.goal?.id ?? null;
    let deaths = 0;
    const onDeath = () => { deaths++; };
    companion.on('death', onDeath);

    player.chat('请在附近天然矿洞里挖 5 块天然石头，把挖到的至少 5 块圆石放进背包里');
    // Wait until mine_blocks actually starts running (or bot mines first block)
    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== prevGoalId
        && (runtime.controller.busy || (inventoryMap(companion).cobblestone ?? 0) >= 1);
    }, 25_000, 150);
    await sleep(1_200);

    // Ambush! Summon a real helmeted zombie 2 blocks away from the bot mid-mining!
    const botPos = companion.entity.position.clone();
    const zombieSpot = findSafeSpotAtDistance(companion, botPos, 2, 3) ?? { x: Math.floor(botPos.x) + 2, y: Math.floor(botPos.y), z: Math.floor(botPos.z) };
    const ambushAt = Date.now();
    rcon(`summon minecraft:zombie ${zombieSpot.x + 0.5} ${zombieSpot.y} ${zombieSpot.z + 0.5} {ArmorItems:[{},{},{},{id:"minecraft:iron_helmet",count:1b}]}`);
    console.log(`  Ambush summoned helmeted zombie at (${zombieSpot.x}, ${zombieSpot.y}, ${zombieSpot.z}) while bot at (${botPos.x.toFixed(1)}, ${botPos.y.toFixed(1)}, ${botPos.z.toFixed(1)})`);

    const zombieSeen = await waitUntil(() =>
      Object.values(companion.entities).some(e => e.name === 'zombie' && e.isValid !== false && e.position.distanceTo(companion.entity.position) <= 8),
      5_000, 100,
    );

    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== prevGoalId
        && (terminal(st.goal.status) || ['paused', 'waiting_player'].includes(st.goal.status))
        && activeCalls === 0;
    }, 150_000, 200);
    await sleep(600);
    companion.off('death', onDeath);

    const st = runtime.interaction.snapshot;
    const inv = inventoryMap(companion);
    const decisions = summarizeCallsSince(started);
    const reflexes = st.events
      .filter(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex')
      .map(e => ({ at: e.at, stimulus: e.data?.stimulus, detail: e.data?.detail }));
    const defenseSwings = reflexes.filter(r => r.stimulus === 'self_defense');
    const firstSwingAt = defenseSwings[0]?.at ?? 0;
    const lastSwingAt = defenseSwings.at(-1)?.at ?? 0;
    // Count LLM calls started strictly INSIDE the multi-swing self-defense combat burst!
    const midCombatLlmCalls = firstSwingAt && lastSwingAt > firstSwingAt
      ? decisions.filter(d => d.at > firstSwingAt && d.at < lastSwingAt).length
      : 0;
    const zombiesRemaining = Object.values(companion.entities)
      .filter(e => e.name === 'zombie' && e.isValid !== false && e.position.distanceTo(companion.entity.position) <= 12).length;
    const woreIronChestplate = companion.inventory.slots[6]?.name === 'iron_chestplate';
    const checks = {
      completed: st.goal?.id !== prevGoalId && st.goal?.status === 'completed',
      zombieSpawnedAndKilled: zombieSeen && zombiesRemaining === 0 && defenseSwings.length >= 2,
      woreIronChestplate,
      zeroMidCombatWastedLlmCalls: midCombatLlmCalls === 0,
      minedFiveCobblestone: (st.goal?.collectionTotals?.cobblestone ?? 0) >= 5 && (inv.cobblestone ?? 0) >= 5,
      noDeath: deaths === 0 && (companion.health ?? 0) > 0,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'live_cave_mine_with_zombie_ambush_resume', passed, checks, elapsedMs: Date.now() - started,
      cave, ambushAt, zombieSeen, zombiesRemaining, woreIronChestplate,
      defenseSwingCount: defenseSwings.length, midCombatLlmCalls, finalHealth: companion.health, deaths,
      goalStatus: st.goal?.status, inventory: inv, collectionTotals: st.goal?.collectionTotals,
      reflexes, decisions, replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} live_cave_mine_with_zombie_ambush_resume status=${st.goal?.status} swings=${defenseSwings.length} midCombatLlm=${midCombatLlmCalls} hp=${companion.health} cobble=${inv.cobblestone ?? 0} checks=${JSON.stringify(checks)}`);
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  const passedCount = scenarios.filter(s => s.passed).length;
  const report = {
    runId,
    promptVersion: brainPromptManifest().version,
    promptHash: brainPromptManifest().hash,
    primaryModel: { provider: primarySetup.provider, model: primarySetup.model },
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
  console.error('POLISH LIVE STRESS FATAL:', error);
  fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify({ error: error instanceof Error ? error.stack : String(error), calls, scenarios }, null, 2));
  process.exitCode = 1;
} finally {
  try { if (cleanupCommands.length) rcon(...cleanupCommands); } catch {}
  try { rcon('difficulty peaceful', 'gamerule naturalRegeneration true'); } catch {}
  try { runtime?.stop(); } catch {}
  try { companion?.quit('polish stress finished'); } catch {}
  try { player?.quit('polish stress finished'); } catch {}
  await sleep(500);
}
