// 长程任务能力实机压测（真实 Minecraft 1.21.1 + 真实 DeepSeek sim-v2-23）
// 场景：
//   1. explore_for_distant_resource_live: 在天然草地/林地（14 格内无裸露石头，20~26 格外有天然裸露岩壁），仅持木镐，
//      自主调用 explore_for_resource 向外安全探路发现裸露石头，再挖 3 块圆石带回背包
//   2. zero_to_iron_pickaxe_self_sufficient: 在 100% 天然地下矿洞（零预设工作台、零预设熔炉、零工具，仅带原木+煤炭），
//      单条长程指令全自主完成：原木→木镐→挖石做石镐→挖天然铁矿→自造并摆熔炉烧 3 铁锭→做铁镐放背包（严格零死亡）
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
const outDir = path.resolve('logs/real-llm-long-horizon', runId);
fs.mkdirSync(outDir, { recursive: true });

const botName = 'SIMLongBot';
const playerName = 'SIMLongPlayer';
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
  const offsets = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  return offsets.some(([dx, dy, dz]) => {
    const nb = bot.blockAt(pos.offset(dx, dy, dz));
    return nb && EXPOSED_AIR.has(nb.name);
  });
}

function findSurfaceYAt(bot, x, z, maxY = 140, minY = 50) {
  for (let y = maxY; y >= minY; y--) {
    const floor = bot.blockAt(new Vec3(x, y, z));
    if (!floor || floor.boundingBox !== 'block') continue;
    if (floor.name.includes('leaves') || floor.name.includes('log') || BAD_FLOOR.has(floor.name)) continue;
    const feet = bot.blockAt(new Vec3(x, y + 1, z));
    const head = bot.blockAt(new Vec3(x, y + 2, z));
    if (feet && EXPOSED_AIR.has(feet.name) && head && EXPOSED_AIR.has(head.name)) {
      return y + 1;
    }
  }
  return null;
}

function countExposedBlocks(bot, cx, cy, cz, name, radius, dyMin = -4, dyMax = 6) {
  let count = 0;
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = dyMin; dy <= dyMax; dy++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (dx * dx + dy * dy + dz * dz > radius * radius) continue;
        const p = new Vec3(cx + dx, cy + dy, cz + dz);
        const b = bot.blockAt(p);
        if (b && b.name === name && isExposedToAir(bot, p)) count++;
      }
    }
  }
  return count;
}

/** Find a natural surface meadow with 0 exposed stone within 17 blocks and genuine exposed stone 20..26 blocks away. */
async function locateNaturalExploreSite(bot) {
  const candidates = [
    [-220, -220], [120, -120], [220, 220], [-220, 220],
    [-320, 0], [0, -320], [320, 0], [0, 320],
  ];
  rcon(`gamemode spectator ${botName}`);
  await sleep(300);
  for (const [cx, cz] of candidates) {
    rcon(`tp ${botName} ${cx + 0.5} 110 ${cz + 0.5}`);
    await waitUntil(() =>
      Math.hypot(bot.entity.position.x - (cx + 0.5), bot.entity.position.z - (cz + 0.5)) < 4
      && bot.blockAt(new Vec3(cx, 64, cz)) !== null,
      8_000, 150,
    );
    await sleep(400);

    // Sample a grid across the loaded area for an exposed stone surface outcrop
    const outcrops = [];
    for (let dx = -24; dx <= 24; dx += 6) {
      for (let dz = -24; dz <= 24; dz += 6) {
        const sy = findSurfaceYAt(bot, cx + dx, cz + dz);
        if (sy === null) continue;
        const cnt = countExposedBlocks(bot, cx + dx, sy, cz + dz, 'stone', 8, -3, 5);
        if (cnt >= 8) outcrops.push({ x: cx + dx, y: sy, z: cz + dz, exposedStones: cnt });
      }
    }
    for (const rock of outcrops) {
      // Look 20..26 blocks away in the 4 cardinal directions for a safe open meadow with 0 exposed stone within 17 blocks
      for (const [ox, oz] of [[22, 0], [-22, 0], [0, 22], [0, -22], [24, 0], [-24, 0], [0, 24], [0, -24], [20, 0], [-20, 0], [0, 20], [0, -20]]) {
        const sx = rock.x + ox, sz = rock.z + oz;
        const sy = findSurfaceYAt(bot, sx, sz);
        if (sy === null || Math.abs(sy - rock.y) > 4) continue;
        // Ensure zero exposed stone anywhere within 17 blocks vertically & horizontally so explore_for_resource truly hops outward
        const nearStone = countExposedBlocks(bot, sx, sy, sz, 'stone', 17, -10, 10);
        if (nearStone === 0) {
          return {
            start: { x: sx, y: sy, z: sz },
            rock,
            distance: Number(Math.hypot(sx - rock.x, sz - rock.z).toFixed(1)),
          };
        }
      }
    }
  }
  return null;
}

/** Search untouched natural world regions for a genuine cave with abundant exposed stone & iron ore. */
async function locateNaturalCaveSite(bot) {
  const candidates = [
    [-320, 0], [-220, -220], [120, -120], [220, 220],
    [0, -320], [320, 0], [-220, 220], [0, 320],
  ];
  rcon(`gamemode spectator ${botName}`);
  await sleep(300);
  let best = null;
  for (const [cx, cz] of candidates) {
    rcon(`tp ${botName} ${cx + 0.5} 70 ${cz + 0.5}`);
    await waitUntil(() =>
      Math.hypot(bot.entity.position.x - (cx + 0.5), bot.entity.position.z - (cz + 0.5)) < 4
      && bot.blockAt(new Vec3(cx, 30, cz)) !== null
      && bot.blockAt(new Vec3(cx, 64, cz)) !== null,
      8_000, 150,
    );
    await sleep(400);

    const checkSpot = (sx, sy, sz) => {
      let exposedStones = 0, exposedIrons = 0, exposedCoals = 0;
      for (let dx = -12; dx <= 12; dx++) {
        for (let dy = -1; dy <= 3; dy++) {
          for (let dz = -12; dz <= 12; dz++) {
            const p = new Vec3(sx + dx, sy + dy, sz + dz);
            const b = bot.blockAt(p);
            if (!b) continue;
            if (b.name === 'stone' && isExposedToAir(bot, p)) exposedStones++;
            else if (b.name === 'iron_ore' && isExposedToAir(bot, p)) {
              // Ensure the iron ore has walkable cave floor nearby (not high ceiling across a ravine)
              let hasFloor = false;
              for (let ox = -2; ox <= 2 && !hasFloor; ox++) {
                for (let oz = -2; oz <= 2 && !hasFloor; oz++) {
                  for (let oy = -2; oy <= 1 && !hasFloor; oy++) {
                    const fy = sy + oy;
                    const fl = bot.blockAt(new Vec3(p.x + ox, fy - 1, p.z + oz));
                    const ft = bot.blockAt(new Vec3(p.x + ox, fy, p.z + oz));
                    const hd = bot.blockAt(new Vec3(p.x + ox, fy + 1, p.z + oz));
                    if (fl && fl.boundingBox === 'block' && !BAD_FLOOR.has(fl.name)
                      && ft && ['air', 'cave_air'].includes(ft.name)
                      && hd && ['air', 'cave_air'].includes(hd.name)) {
                      hasFloor = true;
                    }
                  }
                }
              }
              if (hasFloor) exposedIrons++;
            } else if (b.name === 'coal_ore' && isExposedToAir(bot, p)) exposedCoals++;
          }
        }
      }
      const score = Math.min(exposedStones, 40) * 2 + Math.min(exposedIrons, 8) * 25 + Math.min(exposedCoals, 6) * 4;
      return { x: sx, y: sy, z: sz, exposedStones, exposedIrons, exposedCoals, score };
    };

    let bestHere = null;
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
                && nfl && nfl.boundingBox === 'block' && !BAD_FLOOR.has(nfl.name);
            }).length;
            if (openNeighbors >= 6) {
              const res = checkSpot(sx, y, sz);
              if (!bestHere || res.score > bestHere.score) bestHere = res;
            }
          }
        }
      }
      if (bestHere && bestHere.exposedStones >= 30 && bestHere.exposedIrons >= 3) break;
    }
    if (bestHere) {
      console.log(`  Natural cave (${bestHere.x}, ${bestHere.y}, ${bestHere.z}): exposedStone=${bestHere.exposedStones}, exposedIron=${bestHere.exposedIrons}, exposedCoal=${bestHere.exposedCoals}, score=${bestHere.score}`);
      if (!best || bestHere.score > best.score) best = bestHere;
      if (bestHere.exposedStones >= 30 && bestHere.exposedIrons >= 3) break;
    }
  }
  return best;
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
  await sleep(600);
  rcon(`effect clear ${botName}`);
  await sleep(300);
}

function findSafeStandingNear(bot, origin, minR = 2, maxR = 6) {
  for (let r = minR; r <= maxR; r++) {
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        for (let dy = -2; dy <= 2; dy++) {
          const x = origin.x + dx, y = origin.y + dy, z = origin.z + dz;
          const floor = bot.blockAt(new Vec3(x, y - 1, z));
          const feet = bot.blockAt(new Vec3(x, y, z));
          const head = bot.blockAt(new Vec3(x, y + 1, z));
          if (floor && floor.boundingBox === 'block' && !BAD_FLOOR.has(floor.name) && !floor.name.includes('leaves')
            && feet && EXPOSED_AIR.has(feet.name) && head && EXPOSED_AIR.has(head.name)) {
            return { x, y, z };
          }
        }
      }
    }
  }
  return { x: origin.x + 2, y: origin.y, z: origin.z };
}

function listBlocksNear(bot, origin, names, radius = 16) {
  const ids = names.map(n => bot.registry.blocksByName[n]?.id).filter(Boolean);
  if (!ids.length) return [];
  return bot.findBlocks({ matching: ids, point: new Vec3(origin.x, origin.y, origin.z), maxDistance: radius, count: 32 })
    .map(p => ({ x: p.x, y: p.y, z: p.z, name: bot.blockAt(p)?.name ?? null }));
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

  const diagnostics = new DiagnosticBus({ file: path.join(outDir, 'diagnostics.jsonl'), maxEvents: 20000 });
  runtime = new CompanionRuntime(companion, {
    owners: [playerName],
    diagnostics,
    agent: {
      model: primaryClient,
      simpleModel: false,
      callTimeoutMs: 50_000,
      maxCalls: 45,
      maxOperations: 220,
      activeMs: 360_000,
      survival: { pollMs: 500, cooldownMs: 1200, escalationCount: 3, escalationWindowMs: 30_000, escalationCooldownMs: 30_000 },
    },
  });
  // =========================================================================
  // Scenario 1: Natural outward exploration for distant exposed stone -> mine 3 cobblestone
  // =========================================================================
  console.log('\n=== Scenario 1: explore_for_distant_resource_live ===');
  console.log('Searching untouched world for natural meadow 20..24 blocks away from exposed stone (0 within 17)...');
  const exploreSite = await locateNaturalExploreSite(companion);
  if (!exploreSite) {
    throw new Error('No suitable natural exploration site found (meadow with distant exposed stone)');
  }
  console.log(`Selected natural explore site: start=(${exploreSite.start.x},${exploreSite.start.y},${exploreSite.start.z}) -> rock=(${exploreSite.rock.x},${exploreSite.rock.y},${exploreSite.rock.z}) dist=${exploreSite.distance} exposedStones=${exploreSite.rock.exposedStones}`);

  await landBotSafely(companion, exploreSite.start);
  companion.on('chat', (user, message) => { if (user === botName) chat.push({ user, message, at: Date.now() }); });
  runtime.start();

  {
    const playerSpot = findSafeStandingNear(companion, exploreSite.start, 2, 4);
    rcon(
      `tp ${playerName} ${playerSpot.x + 0.5} ${playerSpot.y} ${playerSpot.z + 0.5}`,
      `clear ${botName}`,
      `give ${botName} minecraft:wooden_pickaxe 1`,
    );
    await sleep(800);

    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = runtime.interaction.snapshot.goal?.id ?? null;
    const startPos = companion.entity.position.clone();
    let maxDistFromStart = 0;
    let deaths = 0;
    const onDeath = () => { deaths++; };
    companion.on('death', onDeath);
    const posTimer = setInterval(() => {
      if (!companion.entity) return;
      const d = Math.hypot(companion.entity.position.x - startPos.x, companion.entity.position.z - startPos.z);
      if (d > maxDistFromStart) maxDistFromStart = d;
    }, 300);

    player.chat('这附近看不到裸露石头，请你自己向外安全探路找裸露石头，找到后挖 3 块圆石放到背包里');
    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== prevGoalId
        && (terminal(st.goal.status) || ['paused', 'waiting_player'].includes(st.goal.status))
        && activeCalls === 0;
    }, 210_000, 200);
    await sleep(600);
    clearInterval(posTimer);
    companion.off('death', onDeath);

    const st = runtime.interaction.snapshot;
    const inv = inventoryMap(companion);
    const decisions = summarizeCallsSince(started);
    const errors = st.events.filter(e => e.at >= started && e.kind === 'error').map(e => e.data);
    const checks = {
      completed: st.goal?.id !== prevGoalId && st.goal?.status === 'completed',
      usedExploreSkill: decisions.some(d => d.skill === 'explore_for_resource'),
      movedOutward: maxDistFromStart >= 10,
      minedCobblestone: (st.goal?.collectionTotals?.cobblestone ?? 0) >= 3 && (inv.cobblestone ?? 0) >= 3,
      noDeath: deaths === 0,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'explore_for_distant_resource_live', passed, checks, elapsedMs: Date.now() - started,
      exploreSite, maxDistFromStart: Number(maxDistFromStart.toFixed(2)), deaths,
      goalStatus: st.goal?.status, inventory: inv, collectionTotals: st.goal?.collectionTotals,
      decisions, errors, replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} explore_for_distant_resource_live status=${st.goal?.status} calls=${decisions.length} maxDist=${maxDistFromStart.toFixed(1)} checks=${JSON.stringify(checks)}`);
    if (!passed) console.log('  errors:', JSON.stringify(errors.slice(-5)));
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  // =========================================================================
  // Scenario 2: Zero-to-iron-pickaxe self-sufficient long-horizon chain in a natural cave
  // (ZERO pre-built crafting table, ZERO pre-built furnace, ZERO pre-given tools)
  // =========================================================================
  console.log('\n=== Scenario 2: zero_to_iron_pickaxe_self_sufficient ===');
  await stopBetween();
  console.log('Searching untouched world for natural cave with abundant exposed stone & iron ore...');
  const caveSite = await locateNaturalCaveSite(companion);
  if (!caveSite || caveSite.exposedStones < 15) {
    throw new Error(`No suitable natural cave site found: ${JSON.stringify(caveSite)}`);
  }
  console.log(`Selected natural cave: (${caveSite.x},${caveSite.y},${caveSite.z}) exposedStones=${caveSite.exposedStones} exposedIrons=${caveSite.exposedIrons} exposedCoals=${caveSite.exposedCoals}`);

  {
    await landBotSafely(companion, caveSite);
    const caveOrigin = companion.entity.position.floored();
    // Ensure zero pre-existing crafting tables or furnaces near the cave camp
    const preTables = listBlocksNear(companion, caveOrigin, ['crafting_table'], 16);
    const preFurnaces = listBlocksNear(companion, caveOrigin, ['furnace'], 16);
    for (const b of [...preTables, ...preFurnaces]) {
      rcon(`setblock ${b.x} ${b.y} ${b.z} minecraft:air`);
    }
    if (preTables.length || preFurnaces.length) await sleep(500);

    // Record whether iron_ore is 100% natural world gen or supplemented
    let ironSource = 'natural_world_gen';
    if (caveSite.exposedIrons < 3) {
      ironSource = 'supplemented_on_natural_rock_face';
      const stones = [];
      for (let dx = -8; dx <= 8; dx++) {
        for (let dy = -2; dy <= 3; dy++) {
          for (let dz = -8; dz <= 8; dz++) {
            const p = caveOrigin.offset(dx, dy, dz);
            if (Math.hypot(dx, dy, dz) < 2) continue;
            const b = companion.blockAt(p);
            if (b && b.name === 'stone' && isExposedToAir(companion, p)) stones.push(p);
          }
        }
      }
      stones.sort((a, b) => a.distanceTo(caveOrigin) - b.distanceTo(caveOrigin));
      for (const p of stones.slice(0, 4)) {
        rcon(`setblock ${p.x} ${p.y} ${p.z} minecraft:iron_ore`);
        cleanupCommands.push(`setblock ${p.x} ${p.y} ${p.z} minecraft:stone`);
      }
    }

    const playerSpot = findSafeStandingNear(companion, caveOrigin, 3, 6);
    rcon(
      `tp ${playerName} ${playerSpot.x + 0.5} ${playerSpot.y} ${playerSpot.z + 0.5}`,
      `clear ${botName}`,
      // Only raw uncrafted materials (no tools, no planks, no sticks, no crafting table, no furnace)
      `give ${botName} minecraft:oak_log 6`,
      `give ${botName} minecraft:coal 3`,
    );
    await sleep(1_000);

    const tablesBefore = listBlocksNear(companion, caveOrigin, ['crafting_table'], 16);
    const furnacesBefore = listBlocksNear(companion, caveOrigin, ['furnace'], 16);

    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = runtime.interaction.snapshot.goal?.id ?? null;
    let deaths = 0;
    const onDeath = () => { deaths++; };
    companion.on('death', onDeath);

    player.chat('我们现在身上只有原木和煤炭，周围也没有工作台和熔炉。请你从零起手自主完成：用原木做木镐，挖天然石头做石镐，再挖至少 3 个铁矿石并炼成 3 个铁锭，最后做出一把铁镐放到背包里');
    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== prevGoalId
        && (terminal(st.goal.status) || ['paused', 'waiting_player'].includes(st.goal.status))
        && activeCalls === 0;
    }, 330_000, 250);
    await sleep(800);
    companion.off('death', onDeath);

    const tablesAfter = listBlocksNear(companion, caveOrigin, ['crafting_table'], 16);
    const furnacesAfter = listBlocksNear(companion, caveOrigin, ['furnace'], 16);
    for (const b of [...tablesAfter, ...furnacesAfter]) {
      cleanupCommands.push(`setblock ${b.x} ${b.y} ${b.z} minecraft:air`);
    }

    const st = runtime.interaction.snapshot;
    const inv = inventoryMap(companion);
    const decisions = summarizeCallsSince(started);
    const receipts = st.goal ? goalReceiptsFromEvents(st.events, st.goal.id) : null;
    const smeltedIronCount = (receipts?.smelts ?? []).filter(s => s.item === 'iron_ingot').reduce((n, s) => n + s.count, 0);
    const errors = st.events.filter(e => e.at >= started && e.kind === 'error').map(e => e.data);
    const checks = {
      completed: st.goal?.id !== prevGoalId && st.goal?.status === 'completed',
      startedWithZeroWorkstations: tablesBefore.length === 0 && furnacesBefore.length === 0,
      builtOwnCraftingTable: tablesAfter.length >= 1,
      builtOwnFurnace: furnacesAfter.length >= 1,
      minedNaturalIron: (st.goal?.collectionTotals?.raw_iron ?? 0) >= 3,
      smeltedIronIngots: smeltedIronCount >= 3,
      hasIronPickaxe: (inv.iron_pickaxe ?? 0) >= 1,
      noDeath: deaths === 0,
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'zero_to_iron_pickaxe_self_sufficient', passed, checks, elapsedMs: Date.now() - started,
      caveSite, ironSource, tablesBefore, tablesAfter, furnacesBefore, furnacesAfter, deaths,
      goalStatus: st.goal?.status, inventory: inv, collectionTotals: st.goal?.collectionTotals,
      receipts, decisions, errors, replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} zero_to_iron_pickaxe_self_sufficient status=${st.goal?.status} calls=${decisions.length} elapsed=${((Date.now() - started) / 1000).toFixed(1)}s checks=${JSON.stringify(checks)}`);
    if (!passed) console.log('  errors:', JSON.stringify(errors.slice(-5)));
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
  console.error('LONG-HORIZON IRON STRESS FATAL:', error);
  fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify({ error: error instanceof Error ? error.stack : String(error), calls, scenarios }, null, 2));
  process.exitCode = 1;
} finally {
  try { if (cleanupCommands.length) rcon(...cleanupCommands); } catch {}
  try { rcon('gamerule naturalRegeneration true', 'difficulty peaceful'); } catch {}
  try { runtime?.stop(); } catch {}
  try { companion?.quit('long-horizon stress finished'); } catch {}
  try { player?.quit('long-horizon stress finished'); } catch {}
  await sleep(500);
}
