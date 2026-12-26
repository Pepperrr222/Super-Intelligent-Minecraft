// 自然矿洞一条龙 + 真服满血岩浆逃生专项压测（真实 Minecraft 1.21.1 + 真实 DeepSeek sim-v2-22）
// 场景：
//   1. natural_mine_stone_and_craft_pickaxe: 在原生自然岩壁/矿洞口，仅持木镐挖 3 块自然石头 → 用营地工作台合成石镐
//   2. natural_mine_iron_smelt_and_store: 用刚做的石镐挖 2 个铁矿石 → 营地熔炉烧成 2 个铁锭 → 存入营地箱子（含 RCON 服端核验）
//   3. live_lava_full_health_escape: 满血(20/20)踏入真实岩浆池 → 0 LLM 立即起跳脱离到干石地面 → 严格零死亡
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
const outDir = path.resolve('logs/real-llm-cave-lava', runId);
fs.mkdirSync(outDir, { recursive: true });

const botName = 'SIMCaveBot';
const playerName = 'SIMCavePlayer';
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
    };
  });
}

function isExposedToAir(bot, pos) {
  const offsets = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  return offsets.some(([dx, dy, dz]) => {
    const nb = bot.blockAt(pos.offset(dx, dy, dz));
    return nb && ['air', 'cave_air', 'void_air', 'short_grass', 'snow'].includes(nb.name);
  });
}

function findSafeStandingNear(bot, origin, minR = 1, maxR = 6) {
  for (let r = minR; r <= maxR; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (let dy = -3; dy <= 3; dy++) {
          const x = Math.floor(origin.x) + dx;
          const y = Math.floor(origin.y) + dy;
          const z = Math.floor(origin.z) + dz;
          const floor = bot.blockAt(bot.entity.position.offset(x - bot.entity.position.x, y - 1 - bot.entity.position.y, z - bot.entity.position.z));
          const feet = floor && bot.blockAt(floor.position.offset(0, 1, 0));
          const head = floor && bot.blockAt(floor.position.offset(0, 2, 0));
          if (floor && floor.boundingBox === 'block'
            && !['lava', 'flowing_lava', 'water', 'flowing_water', 'magma_block', 'cactus'].includes(floor.name)
            && !floor.name.includes('leaves')
            && feet && feet.boundingBox !== 'block' && !['water', 'lava'].includes(feet.name)
            && head && head.boundingBox !== 'block' && !['water', 'lava'].includes(head.name)) {
            return { x, y, z };
          }
        }
      }
    }
  }
  return null;
}

/** Search untouched natural world regions for a genuine cave mouth or exposed rocky cliff with stone & iron ore. */
async function locateNaturalCaveOrRockSite(bot) {
  const stoneId = bot.registry.blocksByName.stone?.id;
  const ironId = bot.registry.blocksByName.iron_ore?.id;
  const coalId = bot.registry.blocksByName.coal_ore?.id;
  const candidates = [
    [-320, 0], [-220, -220], [120, -120], [220, 220],
    [0, -320], [320, 0], [-220, 220], [0, 320],
  ];

  let best = null;
  for (const [cx, cz] of candidates) {
    rcon(`tp ${botName} ${cx + 0.5} 140 ${cz + 0.5}`, `effect give ${botName} minecraft:resistance 8 10 true`);
    // Wait until bot position actually updates to target chunk AND underground blocks at (cx, 30, cz) are loaded
    await waitUntil(() =>
      Math.hypot(bot.entity.position.x - (cx + 0.5), bot.entity.position.z - (cz + 0.5)) < 4
      && bot.blockAt(new Vec3(cx, 30, cz)) !== null
      && bot.blockAt(new Vec3(cx, 64, cz)) !== null,
      8_000, 150,
    );
    await sleep(400);

    // Find true surface Y
    let surfaceY = null;
    for (let y = 140; y >= 50; y--) {
      const b = bot.blockAt(new Vec3(cx, y, cz));
      if (b && b.boundingBox === 'block' && !b.name.includes('leaves') && !b.name.includes('log')) {
        surfaceY = y + 1;
        break;
      }
    }
    if (surfaceY === null) continue;
    rcon(`tp ${botName} ${cx + 0.5} ${surfaceY} ${cz + 0.5}`);
    await waitUntil(() => Math.abs(bot.entity.position.y - surfaceY) < 3, 4_000, 100);
    await sleep(300);

    const checkSpot = (label, sx, sy, sz) => {
      const exposedStones = [];
      const exposedIrons = [];
      const exposedCoals = [];
      for (let dx = -12; dx <= 12; dx++) {
        for (let dy = -3; dy <= 5; dy++) {
          for (let dz = -12; dz <= 12; dz++) {
            const p = new Vec3(sx + dx, sy + dy, sz + dz);
            const b = bot.blockAt(p);
            if (!b) continue;
            if (b.name === 'stone' && isExposedToAir(bot, p)) exposedStones.push(p);
            else if (b.name === 'iron_ore' && isExposedToAir(bot, p)) exposedIrons.push(p);
            else if (b.name === 'coal_ore' && isExposedToAir(bot, p)) exposedCoals.push(p);
          }
        }
      }
      const score = Math.min(exposedStones.length, 30) * 2 + Math.min(exposedIrons.length, 8) * 20 + Math.min(exposedCoals.length, 6) * 4;
      return { label, x: sx, y: sy, z: sz, exposedStones: exposedStones.length, exposedIrons: exposedIrons.length, exposedCoals: exposedCoals.length, score };
    };

    const surfaceRes = checkSpot('surface', cx, surfaceY, cz);
    console.log(`  Natural surface (${cx}, ${surfaceY}, ${cz}): exposedStone=${surfaceRes.exposedStones}, exposedIron=${surfaceRes.exposedIrons}, exposedCoal=${surfaceRes.exposedCoals}, score=${surfaceRes.score}`);
    if (!best || surfaceRes.score > best.score) best = surfaceRes;
    if (surfaceRes.exposedStones >= 12 && surfaceRes.exposedIrons >= 3) break;

    // Scan loaded chunk column for a genuine spacious natural underground cave (y=8..58)
    let bestCaveHere = null;
    for (let y = 56; y >= 8; y -= 2) {
      for (let dx = -16; dx <= 16; dx += 4) {
        for (let dz = -16; dz <= 16; dz += 4) {
          const sx = cx + dx, sz = cz + dz;
          const floor = bot.blockAt(new Vec3(sx, y - 1, sz));
          const feet = bot.blockAt(new Vec3(sx, y, sz));
          const head = bot.blockAt(new Vec3(sx, y + 1, sz));
          const head2 = bot.blockAt(new Vec3(sx, y + 2, sz));
          if (!floor || !feet || !head || !head2) continue;
          if (['stone', 'andesite', 'diorite', 'granite', 'gravel', 'tuff', 'deepslate', 'dirt'].includes(floor.name)
            && ['air', 'cave_air'].includes(feet.name)
            && ['air', 'cave_air'].includes(head.name)
            && ['air', 'cave_air'].includes(head2.name)) {
            const openNeighbors = [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]].filter(([ox, oz]) => {
              const nf = bot.blockAt(new Vec3(sx + ox, y, sz + oz));
              const nh = bot.blockAt(new Vec3(sx + ox, y + 1, sz + oz));
              const nfl = bot.blockAt(new Vec3(sx + ox, y - 1, sz + oz));
              return nf && ['air', 'cave_air'].includes(nf.name)
                && nh && ['air', 'cave_air'].includes(nh.name)
                && nfl && nfl.boundingBox === 'block' && !['lava', 'flowing_lava', 'water', 'flowing_water'].includes(nfl.name);
            }).length;
            if (openNeighbors >= 5) {
              const res = checkSpot('natural_cave', sx, y, sz);
              if (!bestCaveHere || res.score > bestCaveHere.score) bestCaveHere = res;
            }
          }
        }
      }
      if (bestCaveHere && bestCaveHere.exposedStones >= 15 && bestCaveHere.exposedIrons >= 3) break;
    }
    if (bestCaveHere) {
      console.log(`  Natural cave (${bestCaveHere.x}, ${bestCaveHere.y}, ${bestCaveHere.z}): exposedStone=${bestCaveHere.exposedStones}, exposedIron=${bestCaveHere.exposedIrons}, exposedCoal=${bestCaveHere.exposedCoals}, score=${bestCaveHere.score}`);
      if (!best || bestCaveHere.score > best.score) best = bestCaveHere;
      if (bestCaveHere.exposedStones >= 15 && bestCaveHere.exposedIrons >= 3) break;
    }
  }
  rcon(`effect clear ${botName}`);
  return best;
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
  await sleep(1_000);

  console.log('Searching untouched world for natural cave / exposed rock face...');
  const site = await locateNaturalCaveOrRockSite(companion);
  if (!site || site.exposedStones < 4) {
    throw new Error(`No suitable natural cave/stone site found: ${JSON.stringify(site)}`);
  }
  console.log(`Selected ${site.label} site: (${site.x}, ${site.y}, ${site.z}) exposedStones=${site.exposedStones} exposedIrons=${site.exposedIrons} exposedCoals=${site.exposedCoals}`);

  // Teleport bot to natural site and ensure safe standing spots for player + camp workbench/furnace/chest
  rcon(`tp ${botName} ${site.x + 0.5} ${site.y} ${site.z + 0.5}`);
  await sleep(1_200);
  await Promise.race([companion.waitForChunksToLoad(), sleep(3000)]);

  const campOrigin = companion.entity.position.floored();
  const findDistinctSpots = (count) => {
    const used = new Set([`${campOrigin.x},${campOrigin.y},${campOrigin.z}`]);
    const spots = [];
    for (let r = 1; r <= 7 && spots.length < count; r++) {
      for (let dx = -r; dx <= r && spots.length < count; dx++) {
        for (let dz = -r; dz <= r && spots.length < count; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          for (let dy = -2; dy <= 2; dy++) {
            const x = campOrigin.x + dx, y = campOrigin.y + dy, z = campOrigin.z + dz;
            const key = `${x},${y},${z}`;
            if (used.has(key)) continue;
            const floor = companion.blockAt(campOrigin.offset(dx, dy - 1, dz));
            const feet = companion.blockAt(campOrigin.offset(dx, dy, dz));
            const head = companion.blockAt(campOrigin.offset(dx, dy + 1, dz));
            if (floor && floor.boundingBox === 'block'
              && !['lava', 'flowing_lava', 'water', 'flowing_water', 'crafting_table', 'furnace', 'chest'].includes(floor.name)
              && !floor.name.includes('leaves')
              && feet && ['air', 'cave_air', 'snow', 'short_grass'].includes(feet.name)
              && head && ['air', 'cave_air'].includes(head.name)) {
              used.add(key);
              spots.push({ x, y, z });
              break;
            }
          }
        }
      }
    }
    return spots;
  };

  const spots = findDistinctSpots(4);
  if (spots.length < 4) throw new Error(`Not enough natural camp spots around (${campOrigin.x}, ${campOrigin.y}, ${campOrigin.z})`);
  const [tableSpot, furnaceSpot, chestSpot, playerSpot] = spots;

  // Record whether iron ore was naturally present or supplemented on the natural rock face
  let ironSource = 'natural_world_gen';
  const supplementedIronPositions = [];
  if (site.exposedIrons < 3) {
    ironSource = 'supplemented_on_natural_rock_face';
    // Embed 4 iron_ore blocks directly into existing exposed natural stone blocks near the camp (keeping terrain 100% natural shape)
    const nearbyExposedStones = [];
    for (let dx = -8; dx <= 8; dx++) {
      for (let dy = -2; dy <= 3; dy++) {
        for (let dz = -8; dz <= 8; dz++) {
          const p = campOrigin.offset(dx, dy, dz);
          if (Math.hypot(dx, dy, dz) < 2) continue;
          const b = companion.blockAt(p);
          if (b && b.name === 'stone' && isExposedToAir(companion, p)) nearbyExposedStones.push(p);
        }
      }
    }
    nearbyExposedStones.sort((a, b) => a.distanceTo(campOrigin) - b.distanceTo(campOrigin));
    for (const p of nearbyExposedStones.slice(0, 4)) {
      rcon(`setblock ${p.x} ${p.y} ${p.z} minecraft:iron_ore`);
      supplementedIronPositions.push({ x: p.x, y: p.y, z: p.z });
      cleanupCommands.push(`setblock ${p.x} ${p.y} ${p.z} minecraft:stone`);
    }
    console.log(`  Note: surface/cave mouth had ${site.exposedIrons} natural exposed iron_ore; embedded ${supplementedIronPositions.length} iron_ore onto existing natural stone face for Scenario 2.`);
  }

  // Place field camp crafting table, furnace, and chest on the natural ground
  rcon(
    `setblock ${tableSpot.x} ${tableSpot.y} ${tableSpot.z} minecraft:crafting_table`,
    `setblock ${furnaceSpot.x} ${furnaceSpot.y} ${furnaceSpot.z} minecraft:furnace`,
    `setblock ${chestSpot.x} ${chestSpot.y} ${chestSpot.z} minecraft:chest`,
    `tp ${playerName} ${playerSpot.x + 0.5} ${playerSpot.y} ${playerSpot.z + 0.5}`,
    `clear ${botName}`,
    `give ${botName} minecraft:wooden_pickaxe 1`,
    `give ${botName} minecraft:stick 4`,
    `give ${botName} minecraft:coal 4`,
  );
  cleanupCommands.push(
    `setblock ${tableSpot.x} ${tableSpot.y} ${tableSpot.z} minecraft:air`,
    `setblock ${furnaceSpot.x} ${furnaceSpot.y} ${furnaceSpot.z} minecraft:air`,
    `setblock ${chestSpot.x} ${chestSpot.y} ${chestSpot.z} minecraft:air`,
  );
  await sleep(1_200);

  const diagnostics = new DiagnosticBus({ file: path.join(outDir, 'diagnostics.jsonl'), maxEvents: 10000 });
  runtime = new CompanionRuntime(companion, {
    owners: [playerName],
    diagnostics,
    agent: {
      model: primaryClient,
      simpleModel: false,
      callTimeoutMs: 45_000,
      maxCalls: 35,
      maxOperations: 120,
      activeMs: 240_000,
      survival: { pollMs: 400, cooldownMs: 1200, escalationCount: 3, escalationWindowMs: 30_000, escalationCooldownMs: 30_000 },
    },
  });
  runtime.start();
  companion.on('chat', (user, message) => { if (user === botName) chat.push({ user, message, at: Date.now() }); });

  // =========================================================================
  // Scenario 1: Natural cave/rock-face: mine 3 natural stone -> craft stone_pickaxe
  // =========================================================================
  console.log('\n=== Scenario 1: natural_mine_stone_and_craft_pickaxe ===');
  {
    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = runtime.interaction.snapshot.goal?.id ?? null;
    player.chat('就在附近天然岩壁挖 3 块石头，再用挖到的圆石做一把石镐放到背包里');
    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== prevGoalId
        && (terminal(st.goal.status) || ['paused', 'waiting_player'].includes(st.goal.status))
        && activeCalls === 0;
    }, 150_000, 200);
    await sleep(600);

    const st = runtime.interaction.snapshot;
    const inv = inventoryMap(companion);
    const errors = st.events.filter(e => e.at >= started && e.kind === 'error').map(e => e.data);
    const checks = {
      completed: st.goal?.id !== prevGoalId && st.goal?.status === 'completed',
      minedCobblestone: (st.goal?.collectionTotals?.cobblestone ?? 0) >= 3,
      hasStonePickaxe: (inv.stone_pickaxe ?? 0) >= 1,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'natural_mine_stone_and_craft_pickaxe', passed, checks, elapsedMs: Date.now() - started,
      goalStatus: st.goal?.status, inventory: inv, collectionTotals: st.goal?.collectionTotals,
      decisions: summarizeCallsSince(started), errors, replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} natural_mine_stone_and_craft_pickaxe status=${st.goal?.status} calls=${summarizeCallsSince(started).length} inv=${JSON.stringify(inv)}`);
    if (!passed) console.log('  errors:', JSON.stringify(errors.slice(-5)));
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  // =========================================================================
  // Scenario 2: Natural cave/rock-face: mine 2 iron_ore -> smelt 2 iron_ingot -> store in camp chest
  // =========================================================================
  console.log('\n=== Scenario 2: natural_mine_iron_smelt_and_store ===');
  await stopBetween();
  // Ensure bot has stone_pickaxe even if Scenario 1 failed so Scenario 2 can be evaluated cleanly
  if ((inventoryMap(companion).stone_pickaxe ?? 0) < 1) {
    rcon(`give ${botName} minecraft:stone_pickaxe 1`);
    await sleep(500);
  }
  {
    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = runtime.interaction.snapshot.goal?.id ?? null;
    player.chat(`现在用石镐去旁边天然矿洞挖 2 个铁矿石，拿回营地 (${furnaceSpot.x},${furnaceSpot.y},${furnaceSpot.z}) 的熔炉用煤炭烧成 2 个铁锭，再把 2 个铁锭存进 (${chestSpot.x},${chestSpot.y},${chestSpot.z}) 的箱子里`);
    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== prevGoalId
        && (terminal(st.goal.status) || ['paused', 'waiting_player'].includes(st.goal.status))
        && activeCalls === 0;
    }, 180_000, 200);
    await sleep(600);

    const st = runtime.interaction.snapshot;
    const inv = inventoryMap(companion);
    const receipts = st.goal ? goalReceiptsFromEvents(st.events, st.goal.id) : null;
    const smeltedIronCount = (receipts?.smelts ?? []).filter(s => s.item === 'iron_ingot').reduce((n, s) => n + s.count, 0);
    const chestData = rcon(`data get block ${chestSpot.x} ${chestSpot.y} ${chestSpot.z} Items`);
    const errors = st.events.filter(e => e.at >= started && e.kind === 'error').map(e => e.data);
    const checks = {
      completed: st.goal?.id !== prevGoalId && st.goal?.status === 'completed',
      minedRawIron: (st.goal?.collectionTotals?.raw_iron ?? 0) >= 2,
      smeltedIronReceipt: smeltedIronCount >= 2,
      depositedIronServerConfirmed: /id:\s*"minecraft:iron_ingot"/u.test(chestData) && /count:\s*2\b/u.test(chestData),
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'natural_mine_iron_smelt_and_store', passed, checks, elapsedMs: Date.now() - started,
      ironSource, goalStatus: st.goal?.status, inventory: inv,
      collectionTotals: st.goal?.collectionTotals, receipts, chestData,
      decisions: summarizeCallsSince(started), errors, replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} natural_mine_iron_smelt_and_store status=${st.goal?.status} calls=${summarizeCallsSince(started).length} checks=${JSON.stringify(checks)}`);
    if (!passed) console.log('  errors:', JSON.stringify(errors.slice(-5)));
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  // =========================================================================
  // Scenario 3: Live full-health (20/20) lava escape (0 LLM calls, zero deaths)
  // =========================================================================
  console.log('\n=== Scenario 3: live_lava_full_health_escape ===');
  await stopBetween();
  // Use an isolated fireproof stone test pad at (260, 80, 250) away from the natural forest so lava cannot ignite trees
  const lx = 260, ly = 80, lz = 250;
  rcon(
    `forceload add ${lx - 16} ${lz - 16} ${lx + 16} ${lz + 16}`,
    `fill ${lx - 6} ${ly - 2} ${lz - 6} ${lx + 6} ${ly} ${lz + 6} minecraft:stone`,
    `fill ${lx - 6} ${ly + 1} ${lz - 6} ${lx + 6} ${ly + 5} ${lz + 6} minecraft:air`,
    // 2x2 shallow 1-block-deep lava pool recessed into the stone floor at y=80 (adjacent stone banks at y=80)
    `fill ${lx} ${ly} ${lz} ${lx + 1} ${ly} ${lz + 1} minecraft:lava`,
    'gamerule naturalRegeneration true',
    'difficulty peaceful',
    `effect give ${botName} minecraft:instant_health 1 10 true`,
    `effect give ${botName} minecraft:saturation 2 10 true`,
  );
  cleanupCommands.push(
    `fill ${lx} ${ly} ${lz} ${lx + 1} ${ly} ${lz + 1} minecraft:stone`,
    `forceload remove ${lx - 16} ${lz - 16} ${lx + 16} ${lz + 16}`,
  );
  await sleep(1_200);
  rcon(`effect clear ${botName}`);
  await sleep(300);

  {
    const started = Date.now();
    const callsBefore = calls.length;
    const chatMark = chat.length;
    let deaths = 0;
    const onDeath = () => { deaths++; };
    companion.on('death', onDeath);

    // Drop bot directly onto the edge of the lava pool at full health (20/20)
    rcon(`tp ${botName} ${lx + 0.5} ${ly + 0.2} ${lz + 0.5}`);
    const reflexFired = await waitUntil(() => runtime.interaction.snapshot.events.some(
      e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex',
    ), 6_000, 100);
    // Give the escape reflex time to finish climbing out onto dry stone
    await sleep(3_000);
    const endPos = companion.entity.position.clone();
    const endFeet = companion.blockAt(endPos.offset(0, 0.1, 0))?.name ?? null;
    const endFloor = companion.blockAt(endPos.offset(0, -0.5, 0))?.name ?? null;
    const endInLava = Boolean(companion.entity.isInLava) || endFeet === 'lava' || endFeet === 'flowing_lava';
    // Observe another 4s to confirm natural survival without death from afterburn
    await sleep(4_000);
    companion.off('death', onDeath);

    const st = runtime.interaction.snapshot;
    const reflexes = st.events.filter(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex');
    const firstSnap = reflexes[0]?.data?.triggerSnapshot ?? null;
    const llmCallsDuringLava = calls.length - callsBefore;
    const movedFromLava = Number(Math.hypot(endPos.x - (lx + 0.5), endPos.z - (lz + 0.5)).toFixed(2));
    const checks = {
      reflexFired,
      enteredRealLava: Boolean(firstSnap?.inLava === true || firstSnap?.feetBlock === 'lava' || firstSnap?.feetBlock === 'flowing_lava'),
      triggeredAboveLowHealthThreshold: typeof firstSnap?.health === 'number' && firstSnap.health > 6,
      exitedLavaToDryStone: !endInLava && movedFromLava >= 1.0 && endFloor === 'stone',
      zeroLlmCalls: llmCallsDuringLava === 0,
      noDeathDuringLavaEscape: deaths === 0 && (companion.health ?? 0) > 0,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'live_lava_full_health_escape', passed, checks, elapsedMs: Date.now() - started,
      triggerHealth: firstSnap?.health ?? null, finalHealth: companion.health, deaths,
      movedFromLava, endPos: { x: Number(endPos.x.toFixed(2)), y: Number(endPos.y.toFixed(2)), z: Number(endPos.z.toFixed(2)) },
      endFeet, endFloor, llmCallsDuringLava,
      reflexes: reflexes.map(r => ({
        stimulus: r.data?.stimulus,
        detail: r.data?.detail,
        ops: r.data?.operations,
        inLava: r.data?.triggerSnapshot?.inLava,
        feetBlock: r.data?.triggerSnapshot?.feetBlock,
        health: r.data?.triggerSnapshot?.health,
        escape: r.data?.triggerSnapshot?.safeEscape ?? null,
      })),
      replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} live_lava_full_health_escape triggerHp=${firstSnap?.health} finalHp=${companion.health} deaths=${deaths} moved=${movedFromLava} endFloor=${endFloor} checks=${JSON.stringify(checks)}`);
  }

  const passedCount = scenarios.filter(s => s.passed).length;
  const report = {
    runId,
    promptVersion: brainPromptManifest().version,
    promptHash: brainPromptManifest().hash,
    primaryModel: { provider: primarySetup.provider, model: primarySetup.model },
    serverVersion: companion.version,
    naturalSite: { label: site.label, x: site.x, y: site.y, z: site.z, exposedStones: site.exposedStones, exposedIrons: site.exposedIrons, exposedCoals: site.exposedCoals },
    ironSource,
    camp: { tableSpot, furnaceSpot, chestSpot, playerSpot },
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
  console.error('CAVE & LAVA STRESS FATAL:', error);
  fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify({ error: error instanceof Error ? error.stack : String(error), calls, scenarios }, null, 2));
  process.exitCode = 1;
} finally {
  try { if (cleanupCommands.length) rcon(...cleanupCommands); } catch {}
  try { rcon('gamerule naturalRegeneration true', 'difficulty peaceful'); } catch {}
  try { runtime?.stop(); } catch {}
  try { companion?.quit('cave-lava stress finished'); } catch {}
  try { player?.quit('cave-lava stress finished'); } catch {}
  await sleep(500);
}
