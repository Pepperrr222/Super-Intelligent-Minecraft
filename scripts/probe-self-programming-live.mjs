// 真服自我编程与脚本技能复用实机探针：真实 Minecraft 1.21.1 + 真实 DeepSeek LLM + 真实 FileLearnedSkillStore
// 场景：
//   1. sandbox_preflight_and_apis:
//      静态预检拒绝语法错误与漏 await 的 sim.moveTo（0 op 副作用）→ 真实 run_script 调用
//      sim.state/inventory/lookAt/place(oak_slab)/eat(bread)/containers/deposit/withdraw/smelt，
//      核对真实世界方块、箱子、熔炉与背包变化。
//   2. skill_composition_version_rollback:
//      run_script(saveAs place_marker) 入库 version 1 → place_pair 组合调用 place_marker 放两块木板并校验
//      dependencies → 全新 FileLearnedSkillStore 从磁盘加载后用 run_learned_skill(place_pair) 复用 →
//      一次失败调用记录 lastError → run_script(saveAs place_marker) 升级到 version 2 → store.rollback 回滚生效。
//   3. real_llm_self_program_and_reuse:
//      真实 LLM 按玩家要求写脚本并 saveAs 为 lay_plank_row，真实铺出 3 格木板；
//      再要求在同一世界另一行复用 lay_plank_row，核对 run_learned_skill/已学技能复用与真实落块。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import mineflayer from 'mineflayer';
import { CompanionRuntime, FileAgentStore, FileLearnedSkillStore } from '../dist/src/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { loadLlmFromSecrets } from '../dist/src/llm.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/self-programming-live', runId);
fs.mkdirSync(outDir, { recursive: true });
const skillDir = path.join(outDir, 'learned-skills');

const botName = 'SIMSelfBot';
const playerName = 'SIMSelfPlayer';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const terminal = status => ['completed', 'failed', 'cancelled', 'blocked'].includes(status);
const plain = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value, (_, item) => {
  if (typeof item === 'bigint') return item.toString();
  if (item instanceof Map) return Object.fromEntries(item);
  return item;
}));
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
console.log(`Learned skill dir: ${skillDir}`);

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

function blockIs(x, y, z, spec) {
  return /Test passed/i.test(rcon(`execute if block ${x} ${y} ${z} ${spec}`));
}

function allBlocks(positions, spec) {
  return positions.every(position => blockIs(position.x, position.y, position.z, spec));
}

function chestCountMatches(x, y, z, item, count) {
  const data = rcon(`data get block ${x} ${y} ${z} Items`);
  return data.includes(item) && new RegExp(`count:\\s*${count}\\b`).test(data);
}

function createRuntime(learnedSkills, diagnosticsName) {
  const diagnostics = new DiagnosticBus({ file: path.join(outDir, diagnosticsName), maxEvents: 5000 });
  const runtime = new CompanionRuntime(bot, {
    owners: [playerName],
    diagnostics,
    learnedSkills,
    agent: {
      model: primaryClient,
      simpleModel: false,
      // Each runtime owns an isolated agent journal; the learned-skill store is
      // the only state that intentionally crosses this probe's runtime restart.
      store: new FileAgentStore(path.join(outDir, `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jsonl`)),
      callTimeoutMs: 40_000,
      maxCalls: 40,
      maxOperations: 120,
      activeMs: 300_000,
      lifetimeMs: 86_400_000,
      survival: false,
    },
  });
  runtime.start();
  return runtime;
}

let bot;
let player;
let runtime;
const chat = [];
const scenarios = [];

async function runSkill(id, params, label, deadlineMs = 120_000) {
  await waitUntil(() => !runtime.controller.busy, 10_000);
  const started = Date.now();
  const result = await runtime.controller.execute({
    taskId: `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    planRevision: 1,
    step: { id: 'step', actions: [], skill: { id, params }, idempotent: false },
    deadline: Date.now() + deadlineMs,
  });
  return { ...plain(result), elapsedMs: Date.now() - started };
}

async function lowerFood() {
  rcon(`effect give ${botName} minecraft:hunger 10 255 true`);
  await waitUntil(() => (bot.food ?? 20) < 20, 15_000);
  rcon(`effect clear ${botName} minecraft:hunger`);
  await sleep(400);
  return bot.food;
}

function skillInvocationsSince(started) {
  return runtime.interaction.snapshot.events
    .filter(event => event.at >= started && event.kind === 'proposal' && event.data?.decision?.kind === 'skill')
    .map(event => event.data.decision.invocation);
}

async function sendInstruction(text, timeoutMs = 240_000) {
  const started = Date.now();
  const chatMark = chat.length;
  const callMark = calls.length;
  const beforeGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  player.chat(text);
  let sawGoal = false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = runtime.interaction.snapshot;
    if (state.goal && state.goal.id !== beforeGoalId) sawGoal = true;
    if (sawGoal && (terminal(state.goal.status) || ['waiting_player', 'paused'].includes(state.goal.status)) && activeCalls === 0) {
      await sleep(600);
      break;
    }
    // A plain reply arrives as chat; wait for that before concluding the model
    // chose respond/ask instead of creating a goal. Without this guard the
    // ~900ms window right after a slow route call could return before the goal
    // was materialised.
    if (!sawGoal && activeCalls === 0 && chat.length > chatMark && calls.length > callMark && Date.now() - started > 900) {
      await sleep(500);
      break;
    }
    await sleep(150);
  }
  await sleep(400);
  const state = runtime.interaction.snapshot;
  return {
    input: text,
    started,
    elapsedMs: Date.now() - started,
    timedOut: Date.now() >= deadline && (sawGoal || state.goal?.id !== beforeGoalId) && !terminal(state.goal?.status),
    beforeGoalId,
    goalId: state.goal?.id ?? null,
    goalStatus: state.goal?.status ?? null,
    replies: chat.slice(chatMark),
    skillInvocations: skillInvocationsSince(started),
    callCount: calls.length - callMark,
  };
}

const API_SCRIPT = `const startState = await sim.state();
const startInventory = await sim.inventory();
const looked = await sim.lookAt(350, 81, 350);
const placed = await sim.place('oak_slab', 350, 80, 350, 'up', { half: 'bottom' });
const ate = await sim.eat('bread');
const found = await sim.containers({ radius: 16 });
const deposited = await sim.deposit(352, 81, 350, 'iron_ingot', 1);
const withdrawn = await sim.withdraw(352, 81, 350, 'iron_ingot', 2);
const smelted = await sim.smelt(354, 81, 350, { item: 'raw_iron', count: 1, fuel: 'coal', fuelCount: 1, waitMs: 1000, takeOutput: true, expectedOutput: 'iron_ingot', minCount: 1 });
return {
  start: { position: startState.position, health: startState.health, food: startState.food, dimension: startState.dimension },
  startInventory,
  finalInventory: await sim.inventory(),
  looked, placed, ate,
  containerCount: found.length,
  containerPositions: found.map(c => c.position),
  deposited: { direction: deposited.transfer?.direction, item: deposited.transfer?.item, count: deposited.transfer?.count, delta: deposited.delta, containerDelta: deposited.transfer?.containerDelta },
  withdrawn: { direction: withdrawn.transfer?.direction, item: withdrawn.transfer?.item, count: withdrawn.transfer?.count, delta: withdrawn.delta, containerDelta: withdrawn.transfer?.containerDelta },
  smelted: { furnace: smelted.furnace, putInput: smelted.putInput, putFuel: smelted.putFuel, taken: smelted.taken ? { item: smelted.taken.item, gained: smelted.taken.gained } : null },
};`;

const MARKER_V1 = `const x = Number(args.x);
const z = Number(args.z);
await sim.lookAt(x, 81, z);
await sim.place('oak_planks', x, 80, z, 'up');
return { x, y: 81, z };`;

const PAIR_V1 = `const x = Number(args.x);
const z = Number(args.z);
await sim.callSkill('place_marker', { x, z });
await sim.callSkill('place_marker', { x: x + 2, z });
return { placed: 2, x, z };`;

const MARKER_V2 = `const x = Number(args.x);
const z = Number(args.z);
if (!Number.isFinite(x) || !Number.isFinite(z)) {
  throw new Error('place_marker 需要有限坐标 args.x / args.z');
}
await sim.place('oak_planks', x, 80, z, 'up');
return { x, y: 81, z, upgraded: true };`;

try {
  bot = await connect(botName);
  player = await connect(playerName);
  bot.on('chat', (user, message) => { if (user === botName) chat.push({ user, message, at: Date.now() }); });

  rcon(
    'gamerule doDaylightCycle false',
    'gamerule doWeatherCycle false',
    'gamerule doMobSpawning false',
    'time set day',
    'weather clear',
    'difficulty normal',
    'forceload add 330 330 380 380',
    'fill 330 80 330 380 80 380 minecraft:stone',
    'fill 330 81 330 380 92 380 minecraft:air',
    `gamemode survival ${botName}`,
    `gamemode survival ${playerName}`,
    `clear ${botName}`,
    `clear ${playerName}`,
    `tp ${botName} 351.5 81 351.5`,
    `tp ${playerName} 345.5 81 355.5`,
    `execute at ${botName} run kill @e[type=minecraft:item,distance=0..50]`,
  );
  await sleep(1_500);

  let skillStore = new FileLearnedSkillStore(skillDir);
  runtime = createRuntime(skillStore, 'diagnostics-runtime1.jsonl');

  // =========================================================================
  // Scenario 1: static preflight + real sandbox APIs
  // =========================================================================
  console.log('\n=== Scenario 1: sandbox_preflight_and_apis ===');
  {
    const started = Date.now();
    rcon(
      'setblock 348 81 350 minecraft:air',
      'setblock 350 81 350 minecraft:air',
      'setblock 352 81 350 minecraft:air',
      'setblock 352 81 350 minecraft:chest',
      'setblock 354 81 350 minecraft:air',
      'setblock 354 81 350 minecraft:furnace',
      `item replace block 352 81 350 container.0 with minecraft:iron_ingot 4`,
      `clear ${botName}`,
      `give ${botName} minecraft:oak_slab 2`,
      `give ${botName} minecraft:bread 2`,
      `give ${botName} minecraft:iron_ingot 2`,
      `give ${botName} minecraft:raw_iron 1`,
      `give ${botName} minecraft:coal 1`,
      `tp ${botName} 351.5 81 351.5`,
      `tp ${playerName} 345.5 81 355.5`,
    );
    await sleep(1_000);
    const foodBefore = await lowerFood();
    const preflightTargetBefore = blockIs(348, 81, 350, 'minecraft:air');

    const syntaxResult = await runSkill('run_script', {
      code: 'const broken = ;\nawait sim.wait(1);',
      maxOps: 4,
      timeoutMs: 5_000,
    }, 'preflight-syntax', 30_000);
    const missingAwaitResult = await runSkill('run_script', {
      code: `await sim.place('oak_slab', 348, 80, 350, 'up');
sim.moveTo(349, 81, 350);
return { done: true };`,
      maxOps: 4,
      timeoutMs: 5_000,
    }, 'preflight-missing-await', 30_000);
    const preflightTargetAfter = blockIs(348, 81, 350, 'minecraft:air');

    const apiResult = await runSkill('run_script', {
      code: API_SCRIPT,
      maxOps: 32,
      timeoutMs: 60_000,
    }, 'sandbox-apis', 90_000);
    await sleep(500);
    const apiOutput = apiResult.data?.output?.result ?? null;
    const botInventory = inventoryMap(bot);
    const chestData = rcon('data get block 352 81 350 Items');
    const furnaceData = rcon('data get block 354 81 350');
    const checks = {
      syntaxErrorRejected: syntaxResult.status !== 'ok' && syntaxResult.error?.code === 'SCRIPT_SYNTAX_ERROR',
      syntaxPreflightZeroOps: syntaxResult.data?.output?.opsExecuted === 0,
      missingAwaitRejected: missingAwaitResult.status !== 'ok' && missingAwaitResult.error?.code === 'SCRIPT_UNSAFE_PATTERN',
      missingAwaitPreflightZeroOps: missingAwaitResult.data?.output?.opsExecuted === 0,
      preflightLeftWorldUntouched: preflightTargetBefore && preflightTargetAfter,
      runScriptSucceeded: apiResult.status === 'ok' && apiResult.data?.output?.ok === true,
      slabPlacedBottom: blockIs(350, 81, 350, 'minecraft:oak_slab[type=bottom]'),
      breadConsumed: apiOutput?.ate?.ate === 'bread'
        && Number(apiOutput?.ate?.food ?? apiOutput?.ate?.foodAfter) > Number(apiOutput?.ate?.foodBefore)
        && (botInventory.bread ?? 0) === 1,
      containersListed: (apiOutput?.containerCount ?? 0) >= 1
        && Array.isArray(apiOutput?.containerPositions)
        && apiOutput.containerPositions.some(p => p?.x === 352 && p?.y === 81 && p?.z === 350),
      depositAndWithdrawConfirmed: apiOutput?.deposited?.direction === 'deposit'
        && apiOutput?.deposited?.delta === -1
        && apiOutput?.withdrawn?.direction === 'withdraw'
        && apiOutput?.withdrawn?.delta === 2
        && chestCountMatches(352, 81, 350, 'iron_ingot', 3),
      smeltedIronConfirmed: Number(apiOutput?.smelted?.taken?.gained ?? 0) >= 1
        && (botInventory.raw_iron ?? 0) === 0
        && (botInventory.coal ?? 0) === 0
        && (botInventory.iron_ingot ?? 0) === 4,
      furnacePresent: blockIs(354, 81, 350, 'minecraft:furnace'),
      worldChestConfirmed: /iron_ingot/u.test(chestData) && /count:\s*3\b/u.test(chestData),
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'sandbox_preflight_and_apis',
      passed,
      checks,
      elapsedMs: Date.now() - started,
      foodBefore,
      foodAfter: bot.food,
      inventory: botInventory,
      apiOutput,
      chestData,
      furnaceData,
      syntaxResult: { status: syntaxResult.status, error: syntaxResult.error, opsExecuted: syntaxResult.data?.output?.opsExecuted },
      missingAwaitResult: { status: missingAwaitResult.status, error: missingAwaitResult.error, opsExecuted: missingAwaitResult.data?.output?.opsExecuted },
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} sandbox_preflight_and_apis checks=${JSON.stringify(checks)}`);
    if (apiResult.status !== 'ok') console.log('  api error:', JSON.stringify(apiResult.error));
  }

  // =========================================================================
  // Scenario 2: skill composition, failure tracking, upgrade, rollback
  // =========================================================================
  console.log('\n=== Scenario 2: skill_composition_version_rollback ===');
  {
    const started = Date.now();
    await waitUntil(() => !runtime.controller.busy, 10_000);
    rcon(
      'fill 340 81 350 350 81 350 minecraft:air',
      `clear ${botName}`,
      `give ${botName} minecraft:oak_planks 64`,
      `tp ${botName} 341.5 81 352.5`,
      `tp ${playerName} 345.5 81 355.5`,
    );
    await sleep(800);

    const markerV1Result = await runSkill('run_script', {
      code: MARKER_V1,
      args: { x: 340, z: 350 },
      maxOps: 6,
      timeoutMs: 30_000,
      saveAs: {
        name: 'place_marker',
        description: '在指定地面坐标 (x,z) 上方放置一块橡木木板',
        tags: ['place', 'planks'],
        argsHint: '{x,z}',
      },
    }, 'marker-v1', 60_000);
    const markerV1Meta = plain(skillStore.get('place_marker'));

    rcon('setblock 340 81 350 minecraft:air', `tp ${botName} 341.5 81 352.5`);
    await sleep(400);

    const pairResult = await runSkill('run_script', {
      code: PAIR_V1,
      args: { x: 340, z: 350 },
      maxOps: 12,
      timeoutMs: 40_000,
      saveAs: {
        name: 'place_pair',
        description: '调用 place_marker 在相邻两处各放置一块橡木木板',
        tags: ['compose', 'planks'],
        argsHint: '{x,z}',
      },
    }, 'pair-v1', 70_000);
    const pairMeta = plain(skillStore.get('place_pair'));

    runtime.stop();
    await runtime.whenStopped();
    await sleep(300);
    skillStore = new FileLearnedSkillStore(skillDir);
    const reloadedPairMeta = plain(skillStore.get('place_pair'));
    runtime = createRuntime(skillStore, 'diagnostics-runtime2.jsonl');
    await sleep(500);
    rcon(
      'setblock 344 81 350 minecraft:air',
      'setblock 346 81 350 minecraft:air',
      `clear ${botName}`,
      `give ${botName} minecraft:oak_planks 64`,
      `tp ${botName} 345.5 81 352.5`,
    );
    await sleep(800);

    const pairReuseResult = await runSkill('run_learned_skill', {
      name: 'place_pair',
      args: { x: 344, z: 350 },
    }, 'pair-reuse', 70_000);

    const failureResult = await runSkill('run_learned_skill', {
      name: 'place_marker',
      args: {},
    }, 'marker-failure', 60_000);
    const markerAfterFailureMeta = plain(skillStore.get('place_marker'));

    const markerV2Result = await runSkill('run_script', {
      code: MARKER_V2,
      args: { x: 348, z: 350 },
      maxOps: 6,
      timeoutMs: 30_000,
      saveAs: {
        name: 'place_marker',
        description: '在指定地面坐标 (x,z) 上方放置一块橡木木板（显式校验坐标）',
        tags: ['place', 'planks', 'validated'],
        argsHint: '{x,z}',
      },
    }, 'marker-v2', 60_000);
    const markerV2Meta = plain(skillStore.get('place_marker'));

    const rollbackResult = plain(skillStore.rollback('place_marker'));
    const persistedAfterRollback = plain(new FileLearnedSkillStore(skillDir).get('place_marker'));

    const checks = {
      markerSavedV1: markerV1Result.status === 'ok' && markerV1Meta?.version === 1,
      markerWorldPlaced: blockIs(340, 81, 350, 'minecraft:oak_planks'),
      pairSavedWithDependency: pairResult.status === 'ok'
        && pairMeta?.version === 1
        && Array.isArray(pairMeta?.dependencies)
        && pairMeta.dependencies.includes('place_marker'),
      pairWorldPlaced: blockIs(340, 81, 350, 'minecraft:oak_planks') && blockIs(342, 81, 350, 'minecraft:oak_planks'),
      crossRestartLoadedFromDisk: reloadedPairMeta?.version === 1
        && Array.isArray(reloadedPairMeta?.dependencies)
        && reloadedPairMeta.dependencies.includes('place_marker'),
      pairReuseSucceeded: pairReuseResult.status === 'ok' && blockIs(344, 81, 350, 'minecraft:oak_planks') && blockIs(346, 81, 350, 'minecraft:oak_planks'),
      failureTracked: failureResult.status !== 'ok'
        && (markerAfterFailureMeta?.failCount ?? 0) >= 1
        && Boolean(markerAfterFailureMeta?.lastError),
      markerUpgradedV2: markerV2Result.status === 'ok'
        && markerV2Meta?.version === 2
        && markerV2Meta?.previousVersion === 1
        && markerV2Meta?.failCount === 0,
      rollbackRestoredV1: rollbackResult?.version === 1 && rollbackResult?.code === MARKER_V1.trim(),
      rollbackPersistedToDisk: persistedAfterRollback?.version === 1 && persistedAfterRollback?.code === MARKER_V1.trim(),
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'skill_composition_version_rollback',
      passed,
      checks,
      elapsedMs: Date.now() - started,
      markerV1: markerV1Meta,
      pair: pairMeta,
      reloadedPair: reloadedPairMeta,
      markerAfterFailure: markerAfterFailureMeta,
      markerV2: markerV2Meta,
      rollback: rollbackResult,
      persistedAfterRollback,
      results: {
        markerV1: { status: markerV1Result.status, error: markerV1Result.error },
        pair: { status: pairResult.status, error: pairResult.error },
        pairReuse: { status: pairReuseResult.status, error: pairReuseResult.error },
        failure: { status: failureResult.status, error: failureResult.error },
        markerV2: { status: markerV2Result.status, error: markerV2Result.error },
      },
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} skill_composition_version_rollback checks=${JSON.stringify(checks)}`);
  }

  // =========================================================================
  // Scenario 3: real LLM writes a reusable script, then reuses it
  // =========================================================================
  console.log('\n=== Scenario 3: real_llm_self_program_and_reuse ===');
  {
    const started = Date.now();
    await waitUntil(() => !runtime.controller.busy, 10_000);
    rcon(
      'fill 360 81 360 362 81 363 minecraft:air',
      `clear ${botName}`,
      `give ${botName} minecraft:oak_planks 64`,
      `tp ${botName} 361.5 81 361.5`,
      `tp ${playerName} 355.5 81 355.5`,
    );
    await sleep(1_000);
    const firstRow = [{ x: 360, y: 81, z: 360 }, { x: 361, y: 81, z: 360 }, { x: 362, y: 81, z: 360 }];
    const secondRow = [{ x: 360, y: 81, z: 363 }, { x: 361, y: 81, z: 363 }, { x: 362, y: 81, z: 363 }];

    const first = await sendInstruction(
      '请写一段用 args 接收起点 (x,y,z) 和 length 参数的可复用脚本，在 (360, 81, 360) 到 (362, 81, 360) 铺一条 3 格长的橡木木板小路，并保存为 lay_plank_row',
      240_000,
    );
    await waitUntil(() => allBlocks(firstRow, 'minecraft:oak_planks'), 20_000, 200);
    const learnedAfterFirst = plain(skillStore.get('lay_plank_row'));
    const skillFile = path.join(skillDir, 'lay_plank_row.json');
    const skillOnDiskAfterFirst = fs.existsSync(skillFile);

    const second = await sendInstruction(
      '用刚才学会的 lay_plank_row 技能在 (360, 81, 363) 到 (362, 81, 363) 再铺一条 3 格长的橡木木板小路',
      300_000,
    );
    await waitUntil(() => allBlocks(secondRow, 'minecraft:oak_planks'), 30_000, 200);
    const learnedAfterSecond = plain(skillStore.get('lay_plank_row'));

    const checks = {
      firstGoalSettled: first.goalStatus === 'completed' || (first.goalStatus === 'waiting_player' && Boolean(learnedAfterFirst)),
      firstUsedRunScriptWithSaveAs: first.skillInvocations.some(invocation =>
        invocation?.id === 'run_script' && invocation?.params?.saveAs?.name === 'lay_plank_row'),
      firstRowPlaced: allBlocks(firstRow, 'minecraft:oak_planks'),
      skillSavedAndPersisted: Boolean(learnedAfterFirst) && skillOnDiskAfterFirst,
      secondGoalCompleted: second.goalStatus === 'completed',
      secondRowPlaced: allBlocks(secondRow, 'minecraft:oak_planks'),
      secondReusedLearnedSkill: second.skillInvocations.some(invocation =>
        invocation?.id === 'run_learned_skill' && invocation?.params?.name === 'lay_plank_row')
        || second.skillInvocations.some(invocation =>
          invocation?.id === 'run_script'
          && typeof invocation?.params?.code === 'string'
          && /sim\s*\.\s*callSkill\s*\(\s*['"]lay_plank_row['"]/u.test(invocation.params.code)),
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'real_llm_self_program_and_reuse',
      passed,
      checks,
      elapsedMs: Date.now() - started,
      first: {
        goalStatus: first.goalStatus,
        timedOut: first.timedOut,
        replies: first.replies,
        skillInvocations: first.skillInvocations,
        callCount: first.callCount,
      },
      second: {
        goalStatus: second.goalStatus,
        timedOut: second.timedOut,
        replies: second.replies,
        skillInvocations: second.skillInvocations,
        callCount: second.callCount,
      },
      learnedAfterFirst,
      learnedAfterSecond,
      skillDirFiles: fs.existsSync(skillDir) ? fs.readdirSync(skillDir) : [],
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} real_llm_self_program_and_reuse checks=${JSON.stringify(checks)}`);
    for (const r of [...first.replies, ...second.replies]) console.log(`  <- ${r.message}`);
  }

  const passedCount = scenarios.filter(s => s.passed).length;
  const report = {
    runId,
    promptVersion: brainPromptManifest().version,
    promptHash: brainPromptManifest().hash,
    primaryModel: { provider: primarySetup.provider, model: primarySetup.model, baseUrl: primarySetup.baseUrl },
    serverVersion: bot.version,
    learnedSkillDir: skillDir,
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
  console.error('SELF-PROGRAMMING LIVE PROBE FATAL:', error);
  fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify({ error: error instanceof Error ? error.stack : String(error), calls, scenarios }, null, 2));
  process.exitCode = 1;
} finally {
  try { runtime?.stop(); } catch {}
  try { bot?.quit('probe finished'); } catch {}
  try { player?.quit('probe finished'); } catch {}
  await sleep(500);
}
