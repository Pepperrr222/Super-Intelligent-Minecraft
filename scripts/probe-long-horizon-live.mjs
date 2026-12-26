// 真服长任务实机探针：真实 Minecraft 1.21.1 + 真实 LLM（主模型 + 可选简单任务辅助模型）
// 场景：
//   1. simple_greeting: 简单问候（检验基础响应、陆地 0 假溺水、以及是否触发 simpleModel 分流）
//   2. wood_to_wooden_pickaxe: 空背包 → 砍橡木原木 → 做木板/木棍/工作台/放工作台 → 做出木镐
//   3. smelt_and_store: 用指定熔炉烧 2 个粗铁成铁锭 → 存入指定箱子并程序核对双侧回执
//   4. long_horizon_milestones_notebook_auto_renew:
//      紧凑单轮额度（maxCalls=8/maxOperations=24/maxAutoRenewals=6）下，真实 LLM 建 horizon:'long' 目标、
//      拆 milestones、写 notebook，跨自动续窗推进并最终完成石镐 + 多余圆石存箱。
// 用法：node scripts/probe-long-horizon-live.mjs [scenarioId...]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import mineflayer from 'mineflayer';
import { CompanionRuntime } from '../dist/src/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { loadLlmFromSecrets, loadSimpleLlmFromSecrets } from '../dist/src/llm.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { goalReceiptsFromEvents } from '../dist/src/goal-receipts.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/real-llm-long-horizon', runId);
fs.mkdirSync(outDir, { recursive: true });

const botName = 'SIMLongBrain';
const playerName = 'SIMLongPlayer';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const plain = value => JSON.parse(JSON.stringify(value, (_, item) => {
  if (typeof item === 'bigint') return item.toString();
  if (item instanceof Map) return Object.fromEntries(item);
  return item;
}));
const inventoryMap = bot => Object.fromEntries([...bot.inventory.slots.reduce((map, slot) => {
  if (slot?.name) map.set(slot.name, (map.get(slot.name) ?? 0) + slot.count);
  return map;
}, new Map())]);
const terminal = status => ['completed', 'failed', 'cancelled', 'blocked'].includes(status);
const open = status => !terminal(status);

const loadedPrimary = loadLlmFromSecrets();
const loadedSimple = loadSimpleLlmFromSecrets();
const distinctSimple = loadedSimple && (!loadedPrimary
  || loadedSimple.baseUrl !== loadedPrimary.baseUrl
  || loadedSimple.model !== loadedPrimary.model)
  ? loadedSimple
  : undefined;

const primarySetup = loadedPrimary ?? distinctSimple;
if (!primarySetup) throw new Error('MODEL_NOT_CONFIGURED');
if (loadPromptApproval() !== brainPromptManifest().hash) {
  throw new Error(`BRAIN_PROMPTS_NOT_REVIEWED (expected ${brainPromptManifest().hash})`);
}

const calls = [];
let activeCalls = 0;
let callSequence = 0;

function wrapClient(client, label, info) {
  return {
    async complete(request) {
      const started = Date.now();
      const id = ++callSequence;
      activeCalls++;
      try {
        const raw = await client.complete(request);
        calls.push({
          id, routeClient: label, provider: info.provider, model: info.model,
          at: started, durationMs: Date.now() - started, input: request.user, raw,
        });
        return raw;
      } catch (error) {
        calls.push({
          id, routeClient: label, provider: info.provider, model: info.model,
          at: started, durationMs: Date.now() - started, input: request.user,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      } finally {
        activeCalls--;
      }
    },
  };
}

const primaryClient = wrapClient(primarySetup.client, 'primary', primarySetup);
const simpleClient = loadedPrimary && distinctSimple
  ? wrapClient(distinctSimple.client, 'simple', distinctSimple)
  : false;

console.log(`Primary LLM: ${primarySetup.provider}/${primarySetup.model} (${primarySetup.baseUrl})`);
console.log(`Simple LLM: ${simpleClient ? `${distinctSimple.provider}/${distinctSimple.model} (${distinctSimple.baseUrl})` : 'disabled (not distinct/configured)'}`);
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
  const output = execFileSync(process.execPath, [path.resolve('scripts/live-test-rcon.mjs'), 'command', ...commands], {
    cwd: process.cwd(), encoding: 'utf8', windowsHide: true,
  });
  return output.trim();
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

let companion;
let player;
let runtime;
const chat = [];
const scenarios = [];
const selectedScenarios = new Set(process.argv.slice(2));

const currentState = () => runtime.interaction.snapshot;

function decisionsSince(started) {
  return calls.filter(c => c.at >= started).map(c => {
    let parsed = null;
    if (c.raw) {
      try { parsed = JSON.parse(c.raw); } catch { parsed = { unparsed: c.raw.slice(0, 300) }; }
    }
    return {
      id: c.id, routeClient: c.routeClient, model: c.model, durationMs: c.durationMs,
      error: c.error ?? null, kind: parsed?.kind ?? null, decision: parsed,
    };
  });
}

function skillsSince(started) {
  return currentState().events
    .filter(e => e.at >= started && e.kind === 'proposal' && e.data?.decision?.kind === 'skill')
    .map(e => e.data.decision.invocation);
}

function operationsSince(started) {
  const ops = [];
  for (const e of currentState().events.filter(x => x.at >= started && x.kind === 'proposal')) {
    const d = e.data?.decision;
    if (d?.kind === 'propose') ops.push(...d.operations);
    if (d?.kind === 'plan') ops.push(...d.plan.nodes.filter(n => n.kind === 'act').map(n => n.operation));
  }
  return ops;
}

function reflexesSince(started) {
  return currentState().events
    .filter(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_reflex')
    .map(e => e.data);
}

async function send(text, { timeout = 180_000, waitForGoal = false } = {}) {
  const started = Date.now();
  const chatMark = chat.length;
  const callMark = calls.length;
  const beforeGoalId = currentState().goal?.id ?? null;
  player.chat(text);

  let sawGoal = false;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = currentState();
    const goal = state.goal;
    if (goal && goal.id !== beforeGoalId) sawGoal = true;
    if (waitForGoal || sawGoal) {
      if (sawGoal && (terminal(goal?.status) || ['waiting_player', 'paused'].includes(goal?.status)) && activeCalls === 0) {
        await sleep(600);
        break;
      }
    } else if (activeCalls === 0 && calls.length > callMark && Date.now() - started > 900) {
      await sleep(500);
      break;
    }
    await sleep(150);
  }
  await sleep(400);
  const state = currentState();
  return {
    input: text,
    started,
    elapsedMs: Date.now() - started,
    timedOut: Date.now() >= deadline && (waitForGoal || sawGoal) && open(state.goal?.status),
    beforeGoalId,
    goalId: state.goal?.id ?? null,
    goalStatus: state.goal?.status ?? null,
    objective: state.goal?.objective ?? null,
    replies: chat.slice(chatMark),
    calls: calls.slice(callMark),
    decisions: decisionsSince(started),
    operations: operationsSince(started),
    skills: skillsSince(started),
    reflexes: reflexesSince(started),
    position: plain(companion.entity.position),
    inventory: inventoryMap(companion),
    state,
  };
}

async function resetBetweenScenarios() {
  const goal = runtime.interaction.snapshot.goal;
  if (goal && open(goal.status)) {
    player.chat('停');
    await sleep(600);
  }
  const until = Date.now() + 15_000;
  while (runtime.controller.busy && Date.now() < until) await sleep(50);
}

async function runScenario(id, input, options, evaluate) {
  if (selectedScenarios.size && !selectedScenarios.has(id)) return null;
  await resetBetweenScenarios();
  console.log(`\n=== Running scenario: ${id} ===`);
  console.log(`  -> ${input}`);
  const result = await send(input, options);
  const checks = await evaluate(result);
  const passed = Object.values(checks).every(Boolean);
  const row = {
    id, input, passed, checks,
    elapsedMs: result.elapsedMs,
    timedOut: result.timedOut,
    modelCalls: result.calls.length,
    simpleCalls: result.calls.filter(c => c.routeClient === 'simple').length,
    primaryCalls: result.calls.filter(c => c.routeClient === 'primary').length,
    goalStatus: result.goalStatus,
    skills: result.skills,
    operationTypes: result.operations.map(o => o.type),
    reflexes: result.reflexes,
    replies: result.replies,
    position: result.position,
    inventory: result.inventory,
    decisions: result.decisions,
  };
  scenarios.push(row);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${id} status=${row.goalStatus} calls=${row.modelCalls} (simple=${row.simpleCalls}, primary=${row.primaryCalls}) elapsed=${row.elapsedMs}ms`);
  console.log(`  checks: ${JSON.stringify(checks)}`);
  console.log(`  skills: ${JSON.stringify(row.skills.map(s => s.id))}`);
  console.log(`  ops: ${JSON.stringify(row.operationTypes)}`);
  console.log(`  inventory: ${JSON.stringify(row.inventory)}`);
  for (const r of row.replies) console.log(`  <- ${r.message}`);
  return row;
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
      simpleModel: simpleClient,
      callTimeoutMs: 40_000,
      simpleTimeoutMs: 15_000,
      maxCalls: 40,
      maxOperations: 120,
      activeMs: 420_000,
      survival: { pollMs: 1000 }, // Enable survival reflexes to verify R-2 zero false drowning on land
    },
  });
  runtime.start();
  companion.on('chat', (user, message) => { if (user === botName) chat.push({ user, message, at: Date.now() }); });

  // Prepare clean test arena at (240..280, 80, 240..280)
  rcon(
    'gamerule doDaylightCycle false',
    'gamerule doWeatherCycle false',
    'gamerule doMobSpawning false',
    'time set day',
    'weather clear',
    'difficulty peaceful',
    'forceload add 240 240 280 280',
    'fill 240 80 240 280 80 280 minecraft:stone',
    'fill 240 81 240 280 92 280 minecraft:air',
    // Tree 1 at (250, 81..83, 250) with canopy
    'setblock 250 81 250 minecraft:oak_log',
    'setblock 250 82 250 minecraft:oak_log',
    'setblock 250 83 250 minecraft:oak_log',
    'fill 248 84 248 252 85 252 minecraft:oak_leaves',
    // Tree 2 at (254, 81..83, 254) with canopy
    'setblock 254 81 254 minecraft:oak_log',
    'setblock 254 82 254 minecraft:oak_log',
    'setblock 254 83 254 minecraft:oak_log',
    'fill 252 84 252 256 85 256 minecraft:oak_leaves',
    // Furnace & chest for scenario 3
    'setblock 260 81 250 minecraft:furnace',
    'setblock 264 81 250 minecraft:chest',
    `gamemode survival ${botName}`,
    `gamemode survival ${playerName}`,
    `clear ${botName}`,
    `clear ${playerName}`,
    `tp ${botName} 256.5 81 250.5`,
    `tp ${playerName} 258.5 81 252.5`,
    `execute at ${botName} run kill @e[type=minecraft:item,distance=0..40]`,
  );
  await sleep(1_500);

  // Scenario 1: Simple greeting (tests simple routing if configured & zero false land drowning)
  await runScenario('simple_greeting', '你好，先不用做事', { timeout: 30_000 }, r => ({
    replied: r.replies.length > 0,
    noGoal: r.goalId === r.beforeGoalId,
    noWrites: r.operations.length === 0 && r.skills.length === 0,
    zeroFalseDrowning: r.reflexes.every(x => x.stimulus !== 'drowning'),
  }));

  // Scenario 2: Long-horizon empty inventory -> gather oak logs -> craft planks/table/sticks -> place table -> craft wooden_pickaxe
  rcon(
    `clear ${botName}`,
    `tp ${botName} 255.5 81 250.5`,
    `execute at ${botName} run kill @e[type=minecraft:item,distance=0..40]`,
  );
  await sleep(1_000);
  await runScenario(
    'wood_to_wooden_pickaxe',
    '帮我砍些橡木原木，再做一把木镐放到背包里',
    { waitForGoal: true, timeout: 180_000 },
    r => ({
      completed: r.goalStatus === 'completed',
      hasWoodenPickaxe: (r.inventory.wooden_pickaxe ?? 0) >= 1,
      collectedWood: (r.state.goal?.collectionTotals?.oak_log ?? 0) >= 1,
      zeroFalseDrowning: r.reflexes.every(x => x.stimulus !== 'drowning'),
    }),
  );

  // Scenario 3: Smelt 2 raw_iron in furnace (260,81,250) and store iron_ingot into chest (264,81,250)
  rcon(
    'setblock 260 81 250 minecraft:air',
    'setblock 260 81 250 minecraft:furnace',
    'setblock 264 81 250 minecraft:air',
    'setblock 264 81 250 minecraft:chest',
    `clear ${botName}`,
    `tp ${botName} 258.5 81 250.5`,
    `give ${botName} minecraft:raw_iron 2`,
    `give ${botName} minecraft:coal 1`,
  );
  await sleep(1_200);
  await runScenario(
    'smelt_and_store',
    '用坐标 260 81 250 的熔炉把背包里 2 个粗铁烧成铁锭，烧好后存到坐标 264 81 250 的箱子里',
    { waitForGoal: true, timeout: 180_000 },
    r => {
      const deposits = r.goalId ? goalReceiptsFromEvents(r.state.events, r.goalId).deposits : [];
      const depositedIron = deposits
        .filter(d => d.item === 'iron_ingot' && d.position.x === 264 && d.position.y === 81 && d.position.z === 250)
        .reduce((sum, d) => sum + d.count, 0);
      const chestBlockData = rcon('data get block 264 81 250 Items');
      const chestHasTwoIron = /iron_ingot/u.test(chestBlockData) && /count:\s*2\b/u.test(chestBlockData);
      return {
        completed: r.goalStatus === 'completed',
        rawIronConsumed: (r.inventory.raw_iron ?? 0) === 0,
        boundDepositReceipt: depositedIron >= 2,
        serverChestConfirmed: chestHasTwoIron,
        zeroFalseDrowning: r.reflexes.every(x => x.stimulus !== 'drowning'),
      };
    },
  );

  // Scenario 4: tight budget long-horizon goal with milestones/notebook/auto-renew
  if (!selectedScenarios.size || selectedScenarios.has('long_horizon_milestones_notebook_auto_renew')) {
    runtime.stop();
    await runtime.whenStopped();
    await sleep(500);
    const tightDiagnostics = new DiagnosticBus({ file: path.join(outDir, 'diagnostics-long-horizon-tight.jsonl'), maxEvents: 6000 });
    runtime = new CompanionRuntime(companion, {
      owners: [playerName],
      diagnostics: tightDiagnostics,
      agent: {
        model: primaryClient,
        simpleModel: simpleClient,
        callTimeoutMs: 40_000,
        simpleTimeoutMs: 15_000,
        maxCalls: 8,
        maxOperations: 32,
        activeMs: 420_000,
        maxAutoRenewals: 8,
        survival: { pollMs: 1000 },
      },
    });
    runtime.start();
    rcon(
      'gamerule doDaylightCycle false',
      'gamerule doWeatherCycle false',
      'gamerule doMobSpawning false',
      'time set day',
      'weather clear',
      'difficulty peaceful',
      'forceload add 240 240 280 280',
      'fill 240 80 240 280 80 280 minecraft:stone',
      'fill 240 81 240 280 92 280 minecraft:air',
      // Trees for the wood + crafting-table + stick stage.
      'setblock 250 81 250 minecraft:oak_log',
      'setblock 250 82 250 minecraft:oak_log',
      'setblock 250 83 250 minecraft:oak_log',
      'fill 248 84 248 252 85 252 minecraft:oak_leaves',
      'setblock 254 81 254 minecraft:oak_log',
      'setblock 254 82 254 minecraft:oak_log',
      'setblock 254 83 254 minecraft:oak_log',
      'fill 252 84 252 256 85 256 minecraft:oak_leaves',
      // Extra cobblestone/stone so the 3-cobblestone pickaxe still leaves surplus to store.
      'fill 251 81 246 253 82 246 minecraft:cobblestone',
      'fill 251 81 248 253 81 248 minecraft:stone',
      'setblock 260 81 250 minecraft:furnace',
      'setblock 264 81 250 minecraft:air',
      'setblock 264 81 250 minecraft:chest',
      `gamemode survival ${botName}`,
      `clear ${botName}`,
      `tp ${botName} 256.5 81 250.5`,
      `tp ${playerName} 258.5 81 252.5`,
      `execute at ${botName} run kill @e[type=minecraft:item,distance=0..40]`,
    );
    await sleep(1_500);
    let detail;
    const row = await runScenario(
      'long_horizon_milestones_notebook_auto_renew',
      '这是一个多阶段长程任务，请先按阶段规划里程碑并把工作台和箱子坐标记到小本本里：从零开始，先砍原木做工作台和木镐，再挖 5 块圆石做一把石镐，最后把多余的至少 2 块圆石存进旁边的箱子里',
      { waitForGoal: true, timeout: 360_000 },
      r => {
        const goal = r.state.goal;
        const milestones = goal?.milestones ?? [];
        const notebook = goal?.notebook ?? {};
        const events = r.goalId ? r.state.events.filter(event => event.goalId === r.goalId) : [];
        const renewalEvents = events.filter(event =>
          event.kind === 'memory' && event.data?.reason === 'long_horizon_window_renewed');
        const milestoneEvents = events.filter(event =>
          event.kind === 'memory' && event.data?.reason === 'milestone_completed');
        const autoRenewObserved = renewalEvents.length > 0 || (goal?.longHorizon?.renewals ?? 0) > 0;
        const chestData = rcon('data get block 264 81 250 Items');
        detail = {
          goalId: r.goalId,
          horizon: goal?.horizon ?? null,
          milestones,
          notebook,
          notebookKeys: Object.keys(notebook),
          renewals: goal?.longHorizon?.renewals ?? 0,
          maxRenewals: goal?.longHorizon?.maxRenewals ?? null,
          autoRenewObserved,
          renewalEvents: renewalEvents.map(event => ({ at: event.at, data: event.data })),
          milestoneEvents: milestoneEvents.map(event => ({ at: event.at, data: event.data })),
          budget: goal?.budget,
          collectionTotals: goal?.collectionTotals,
          chestData,
        };
        return {
          longHorizonGoal: goal?.horizon === 'long',
          tightBudgetApplied: (goal?.budget?.calls ?? 0) <= 8 && (goal?.budget?.operations ?? 0) <= 32,
          milestonesPlanned: milestones.length >= 2,
          milestoneCompleted: milestones.some(m => m.status === 'done') || milestoneEvents.length > 0,
          notebookWritten: Object.keys(notebook).length > 0,
          autoRenewHandled: !autoRenewObserved || (goal?.longHorizon?.renewals ?? 0) >= 1,
          autoRenewObserved,
          completed: r.goalStatus === 'completed',
          stonePickaxe: (r.inventory.stone_pickaxe ?? 0) >= 1,
          choppedWood: (goal?.collectionTotals?.oak_log ?? 0) >= 1,
          storedSurplusCobblestone: /cobblestone/u.test(chestData) && /count:\s*[1-9]\d*/u.test(chestData),
        };
      },
    );
    if (row) row.longHorizon = detail;
  }

  const passedCount = scenarios.filter(s => s.passed).length;
  const report = {
    runId,
    promptVersion: brainPromptManifest().version,
    promptHash: brainPromptManifest().hash,
    primaryModel: { provider: primarySetup.provider, model: primarySetup.model, baseUrl: primarySetup.baseUrl },
    simpleModel: simpleClient ? { provider: distinctSimple.provider, model: distinctSimple.model, baseUrl: distinctSimple.baseUrl } : null,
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
  console.error('LIVE PROBE FATAL:', error);
  fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify({ error: error instanceof Error ? error.stack : String(error), calls, scenarios }, null, 2));
  process.exitCode = 1;
} finally {
  try { runtime?.stop(); } catch {}
  try { companion?.quit('probe finished'); } catch {}
  try { player?.quit('probe finished'); } catch {}
  await sleep(500);
}
