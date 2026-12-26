// 真服 P-B（临场应变）实机探针：真实 Minecraft 1.21.1 + 真实 LLM（sim-v2-19）
// 场景：
//   1. preempt_and_auto_resume: 砍树途中临时插队过来找玩家，完成后自动恢复砍树直至完成
//   2. queue_and_auto_start: 砍树途中排入“做完再来找我”，不打断当前砍树，完成后自动启动队列任务
//   3. survival_escalation_real_damage: 任务执行中连续受非致命伤害触发多次低血反射，升级 survivalAlert 注入真实 LLM
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import mineflayer from 'mineflayer';
import { CompanionRuntime } from '../dist/src/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { loadLlmFromSecrets, loadSimpleLlmFromSecrets } from '../dist/src/llm.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/real-llm-pb', runId);
fs.mkdirSync(outDir, { recursive: true });

const botName = 'SIMPBBot';
const playerName = 'SIMPBPlayer';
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

function resetTreesAndArena() {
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
    'setblock 250 81 250 minecraft:oak_log',
    'setblock 250 82 250 minecraft:oak_log',
    'setblock 250 83 250 minecraft:oak_log',
    'fill 248 84 248 252 85 252 minecraft:oak_leaves',
    'setblock 254 81 254 minecraft:oak_log',
    'setblock 254 82 254 minecraft:oak_log',
    'setblock 254 83 254 minecraft:oak_log',
    'fill 252 84 252 256 85 256 minecraft:oak_leaves',
    `gamemode survival ${botName}`,
    `gamemode survival ${playerName}`,
    `clear ${botName}`,
    `clear ${playerName}`,
    `effect clear ${botName}`,
    `tp ${botName} 258.5 81 250.5`,
    `tp ${playerName} 265.5 81 250.5`,
    `execute at ${botName} run kill @e[type=minecraft:item,distance=0..50]`,
  );
}

async function stopBetween() {
  player.chat('停');
  await sleep(700);
  await waitUntil(() => !runtime.controller.busy && activeCalls === 0, 15_000, 80);
}

function summarizeEventsSince(started) {
  const events = currentState().events.filter(e => e.at >= started);
  const memoryReasons = events.filter(e => e.kind === 'memory').map(e => e.data?.reason);
  const reflexes = events.filter(e => e.kind === 'memory' && e.data?.reason === 'survival_reflex').map(e => e.data);
  const decisions = calls.filter(c => c.at >= started).map(c => {
    let parsed = null;
    try { parsed = c.raw ? JSON.parse(c.raw) : null; } catch {}
    return {
      id: c.id, routeClient: c.routeClient, durationMs: c.durationMs,
      hasSurvivalAlert: typeof c.input === 'string' && c.input.includes('"survivalAlert"'),
      hasGoalBacklog: typeof c.input === 'string' && c.input.includes('"goalBacklog"'),
      kind: parsed?.kind ?? null, mode: parsed?.mode ?? null,
      objective: parsed?.objective ?? null, skill: parsed?.invocation?.id ?? null,
      reason: parsed?.reason ?? null,
    };
  });
  return { events, memoryReasons, reflexes, decisions };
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
      survival: {
        pollMs: 500,
        cooldownMs: 1200,
        escalationCount: 3,
        escalationWindowMs: 30_000,
        escalationCooldownMs: 30_000,
      },
    },
  });
  runtime.start();
  companion.on('chat', (user, message) => { if (user === botName) chat.push({ user, message, at: Date.now() }); });

  // =========================================================================
  // Scenario 1: Preempt mid-task and automatically resume original wood goal
  // =========================================================================
  console.log('\n=== Scenario 1: preempt_and_auto_resume ===');
  resetTreesAndArena();
  await sleep(1_500);
  await stopBetween();
  {
    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = currentState().goal?.id ?? null;
    player.chat('帮我砍 3 个橡木原木');
    const woodStarted = await waitUntil(() => {
      const st = currentState();
      return st.goal && st.goal.id !== prevGoalId
        && st.events.some(e => e.at >= started && e.goalId === st.goal.id && e.kind === 'submitted');
    }, 35_000);
    const woodGoalId = currentState().goal?.id ?? null;
    console.log(`  wood goal started=${woodStarted} id=${woodGoalId}`);

    // Interrupt mid-task!
    player.chat('先停一下手头砍树，临时先过来我身边一趟，完事再回去继续砍树');

    // Wait for preempt -> urgent complete -> preempt_resumed -> original wood goal completed
    await waitUntil(() => {
      const st = currentState();
      const resumed = st.events.some(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'preempt_resumed');
      return resumed && st.goal?.id === woodGoalId && terminal(st.goal?.status) && activeCalls === 0;
    }, 150_000, 200);
    await sleep(600);

    const st = currentState();
    const summary = summarizeEventsSince(started);
    const inv = inventoryMap(companion);
    const checks = {
      woodStarted,
      routedAsPreempt: summary.decisions.some(d => d.kind === 'goal' && d.mode === 'preempt'),
      sawPreemptEvent: summary.memoryReasons.includes('preempt'),
      sawAutoResumeEvent: summary.memoryReasons.includes('preempt_resumed'),
      originalGoalCompleted: st.goal?.id === woodGoalId && st.goal?.status === 'completed',
      collectedThreeOakLogs: (inv.oak_log ?? 0) >= 3 || (st.goal?.collectionTotals?.oak_log ?? 0) >= 3,
      stackCleared: (st.goalStack?.length ?? 0) === 0,
      zeroFalseDrowning: summary.reflexes.every(r => r.stimulus !== 'drowning'),
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'preempt_and_auto_resume', passed, checks, elapsedMs: Date.now() - started,
      goalStatus: st.goal?.status, inventory: inv, decisions: summary.decisions,
      memoryReasons: summary.memoryReasons, replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} preempt_and_auto_resume checks=${JSON.stringify(checks)}`);
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  // =========================================================================
  // Scenario 2: Queue follow-up goal mid-task without interrupting active goal
  // =========================================================================
  console.log('\n=== Scenario 2: queue_and_auto_start ===');
  await stopBetween();
  resetTreesAndArena();
  await sleep(1_500);
  {
    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = currentState().goal?.id ?? null;
    player.chat('帮我砍 2 个橡木原木');
    const woodStarted = await waitUntil(() => {
      const st = currentState();
      return st.goal && st.goal.id !== prevGoalId
        && st.events.some(e => e.at >= started && e.goalId === st.goal.id && e.kind === 'submitted');
    }, 35_000);
    const woodGoalId = currentState().goal?.id ?? null;
    console.log(`  wood goal started=${woodStarted} id=${woodGoalId}`);

    // Enqueue follow-up without interrupting
    player.chat('等你把木头砍完之后，再过来我身边');

    await waitUntil(() => {
      const st = currentState();
      const startedQueued = st.events.some(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'queue_started');
      return startedQueued && st.goal?.id !== woodGoalId && terminal(st.goal?.status) && activeCalls === 0;
    }, 150_000, 200);
    await sleep(600);

    const st = currentState();
    const summary = summarizeEventsSince(started);
    const inv = inventoryMap(companion);
    const dist = companion.entity.position.distanceTo(player.entity.position);
    const checks = {
      woodStarted,
      routedAsQueue: summary.decisions.some(d => d.kind === 'goal' && d.mode === 'queue'),
      didNotPreempt: !summary.memoryReasons.includes('preempt'),
      sawQueueStarted: summary.memoryReasons.includes('queue_started'),
      woodGathered: (inv.oak_log ?? 0) >= 2,
      endedNearPlayer: dist <= 4.5,
      queuedGoalCompleted: st.goal?.id !== woodGoalId && st.goal?.status === 'completed',
      queueEmpty: (st.goalQueue?.length ?? 0) === 0,
      zeroFalseDrowning: summary.reflexes.every(r => r.stimulus !== 'drowning'),
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'queue_and_auto_start', passed, checks, elapsedMs: Date.now() - started,
      goalStatus: st.goal?.status, inventory: inv, distanceToPlayer: Number(dist.toFixed(2)),
      decisions: summary.decisions, memoryReasons: summary.memoryReasons, replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} queue_and_auto_start checks=${JSON.stringify(checks)}`);
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
  }

  // =========================================================================
  // Scenario 3: Repeated real damage triggers survivalAlert into real LLM
  // =========================================================================
  console.log('\n=== Scenario 3: survival_escalation_real_damage ===');
  await stopBetween();
  resetTreesAndArena();
  rcon(
    'difficulty easy',
    'gamerule naturalRegeneration false',
    `tp ${botName} 245.5 81 250.5`,
    `tp ${playerName} 252.5 81 250.5`,
  );
  await sleep(1_500);
  {
    const started = Date.now();
    const chatMark = chat.length;
    const prevGoalId = currentState().goal?.id ?? null;
    player.chat('请去坐标 275 81 250 看看');
    const goalCreated = await waitUntil(() => {
      const st = currentState();
      return st.goal && st.goal.id !== prevGoalId;
    }, 30_000);
    console.log(`  explore goal created=${goalCreated} health=${companion.health}`);

    // Deliver 3 controlled non-lethal hits (20 -> 6 -> 5 -> 4) spaced > cooldownMs
    rcon(`damage ${botName} 14 minecraft:generic`);
    await sleep(1_800);
    rcon(`damage ${botName} 1 minecraft:generic`);
    await sleep(1_800);
    rcon(`damage ${botName} 1 minecraft:generic`);

    // Wait for escalation event and for LLM to receive survivalAlert and react
    await waitUntil(() => {
      const st = currentState();
      const escalated = st.events.some(e => e.at >= started && e.kind === 'memory' && e.data?.reason === 'survival_escalation');
      const llmSawAlert = calls.some(c => c.at >= started && typeof c.input === 'string' && c.input.includes('"survivalAlert"'));
      return escalated && llmSawAlert && activeCalls === 0;
    }, 60_000, 150);
    await sleep(800);

    const st = currentState();
    const summary = summarizeEventsSince(started);
    const alertCall = summary.decisions.find(d => d.hasSurvivalAlert);
    const checks = {
      goalCreated,
      botSurvived: (companion.health ?? 0) > 0,
      multipleLowHealthReflexes: summary.reflexes.filter(r => r.stimulus === 'low_health').length >= 2,
      sawSurvivalEscalation: summary.memoryReasons.includes('survival_escalation'),
      alertInjectedIntoRealLlm: Boolean(alertCall),
      zeroFalseDrowning: summary.reflexes.every(r => r.stimulus !== 'drowning'),
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'survival_escalation_real_damage', passed, checks, elapsedMs: Date.now() - started,
      finalHealth: companion.health, goalStatus: st.goal?.status,
      alertCall, decisions: summary.decisions, reflexes: summary.reflexes,
      memoryReasons: summary.memoryReasons, replies: chat.slice(chatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} survival_escalation_real_damage checks=${JSON.stringify(checks)} health=${companion.health}`);
    for (const r of chat.slice(chatMark)) console.log(`  <- ${r.message}`);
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
  console.error('PB LIVE PROBE FATAL:', error);
  fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify({ error: error instanceof Error ? error.stack : String(error), calls, scenarios }, null, 2));
  process.exitCode = 1;
} finally {
  try { runtime?.stop(); } catch {}
  try { companion?.quit('probe finished'); } catch {}
  try { player?.quit('probe finished'); } catch {}
  await sleep(500);
}
