// 真服伙伴长期记忆（sim-v2-20）实机探针：真实 Minecraft 1.21.1 + 真实 LLM + 真实 FileAgentStore 重启
// 场景：
//   1. remember_restart_and_go_home:
//      Session 1 记住地标“家”(266, 81, 250) 与偏好“铁锭放右边箱子” → 彻底断开并重启全新伙伴实例（同存档文件）
//      Session 2 问答确认记忆仍在 → 指令“回家” → 模型自动调出地标坐标经 register_position + navigate 走回 (266, 81, 250) 并 completed
//   2. remember_mid_task_non_interrupting:
//      砍 2 个橡木原木中途让它顺手记住地标“林场”(250, 81, 250) → 不打断砍树且双双完成
//   3. lessons_episodes_passive_chest_restart:
//      放置 8 铁锭箱子并被动发现 → 记住避坑教训 → 完成简单任务触发自动情景记忆 →
//      彻底重启全新伙伴实例（同存档）→ 校验 lessons/episodes/container_memory 恢复 →
//      真实 LLM 回忆历史教训，并在不提供坐标的情况下直接用 fetch_items 取回 4 个铁锭。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import mineflayer from 'mineflayer';
import { CompanionRuntime, FileAgentStore } from '../dist/src/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { loadLlmFromSecrets } from '../dist/src/llm.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/real-llm-memory', runId);
fs.mkdirSync(outDir, { recursive: true });
const storeFile = path.join(outDir, 'companion-memory-live.jsonl');

const botName = 'SIMMemBot';
const playerName = 'SIMMemPlayer';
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

function createRuntime(bot, chatList, diagName) {
  const diagnostics = new DiagnosticBus({ file: path.join(outDir, diagName), maxEvents: 4000 });
  const runtime = new CompanionRuntime(bot, {
    owners: [playerName],
    diagnostics,
    agent: {
      model: primaryClient,
      simpleModel: false,
      store: new FileAgentStore(storeFile),
      callTimeoutMs: 40_000,
      maxCalls: 30,
      maxOperations: 80,
      activeMs: 240_000,
      survival: { pollMs: 1000 },
    },
  });
  runtime.start();
  bot.on('chat', (user, message) => { if (user === botName) chatList.push({ user, message, at: Date.now() }); });
  return runtime;
}

let player;
let companion;
let runtime;
const chat = [];
const scenarios = [];

try {
  player = await connect(playerName);
  companion = await connect(botName);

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
    `tp ${botName} 262.5 81 250.5`,
    `tp ${playerName} 266.5 81 250.5`,
    `execute at ${botName} run kill @e[type=minecraft:item,distance=0..50]`,
  );
  await sleep(1_500);

  // =========================================================================
  // Scenario 1: Session 1 remember -> real restart -> Session 2 recall & go home
  // =========================================================================
  console.log('\n=== Scenario 1: remember_restart_and_go_home ===');
  runtime = createRuntime(companion, chat, 'diagnostics-session1.jsonl');
  const s1Start = Date.now();
  const s1ChatMark = chat.length;
  player.chat('请记住坐标 266 81 250 是我家，以后铁锭都放右边箱子');
  const rememberedInS1 = await waitUntil(() => {
    const st = runtime.interaction.snapshot;
    return (st.companionMemory?.landmarks?.length ?? 0) >= 1
      && (st.companionMemory?.preferences?.length ?? 0) >= 1
      && activeCalls === 0;
  }, 40_000);
  await sleep(600);
  const s1Memory = runtime.interaction.snapshot.companionMemory;
  console.log('  Session 1 saved memory:', JSON.stringify(s1Memory));

  // Real restart: stop runtime, wait for FileAgentStore lock release, disconnect bot
  runtime.stop();
  await runtime.whenStopped();
  companion.quit('simulated restart');
  await sleep(1_200);

  // Reconnect brand-new bot + brand-new runtime loading the SAME FileAgentStore file
  companion = await connect(botName);
  rcon(`tp ${botName} 248.5 81 250.5`, `tp ${playerName} 251.5 81 250.5`);
  await sleep(1_200);
  runtime = createRuntime(companion, chat, 'diagnostics-session2.jsonl');
  const reloadedMemory = runtime.interaction.snapshot.companionMemory;
  console.log('  Session 2 reloaded memory:', JSON.stringify(reloadedMemory));

  // Step 2a: Ask where home is & preference
  const qChatMark = chat.length;
  const qCallsMark = calls.length;
  player.chat('你还记得我家在哪，还有我铁锭习惯放哪吗？');
  await waitUntil(() => calls.length > qCallsMark && chat.length > qChatMark && activeCalls === 0, 40_000);
  await sleep(500);
  const recallReplies = chat.slice(qChatMark).map(c => c.message);
  console.log('  Recall replies:', recallReplies);

  // Step 2b: Ask companion to go home (using remembered landmark!)
  const goHomeStart = Date.now();
  const beforeGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  player.chat('那你现在回家吧');
  await waitUntil(() => {
    const st = runtime.interaction.snapshot;
    return st.goal && st.goal.id !== beforeGoalId && terminal(st.goal.status) && activeCalls === 0;
  }, 90_000, 200);
  await sleep(600);

  const st1 = runtime.interaction.snapshot;
  const posAfterHome = companion.entity.position;
  const distToHome = Math.hypot(posAfterHome.x - 266, posAfterHome.y - 81, posAfterHome.z - 250);
  const s1Checks = {
    rememberedInSession1: rememberedInS1,
    reloadedAcrossRestart: (reloadedMemory?.landmarks?.length ?? 0) >= 1 && (reloadedMemory?.preferences?.length ?? 0) >= 1,
    recalledHomeAndPref: recallReplies.some(m => m.includes('266') && m.includes('250') && m.includes('箱')),
    goHomeCompleted: st1.goal?.id !== beforeGoalId && st1.goal?.status === 'completed',
    physicallyNearHome: distToHome <= 3.5,
  };
  const s1Passed = Object.values(s1Checks).every(Boolean);
  scenarios.push({
    id: 'remember_restart_and_go_home',
    passed: s1Passed,
    checks: s1Checks,
    elapsedMs: Date.now() - s1Start,
    distanceToHome: Number(distToHome.toFixed(2)),
    reloadedMemory,
    replies: chat.slice(s1ChatMark),
  });
  console.log(`${s1Passed ? 'PASS' : 'FAIL'} remember_restart_and_go_home dist=${distToHome.toFixed(2)} checks=${JSON.stringify(s1Checks)}`);
  for (const r of chat.slice(s1ChatMark)) console.log(`  <- ${r.message}`);

  // =========================================================================
  // Scenario 2: Remember landmark mid-task without interrupting wood gathering
  // =========================================================================
  console.log('\n=== Scenario 2: remember_mid_task_non_interrupting ===');
  player.chat('停');
  await sleep(600);
  await waitUntil(() => !runtime.controller.busy && activeCalls === 0, 15_000);
  rcon(`clear ${botName}`, `tp ${botName} 256.5 81 250.5`, `tp ${playerName} 258.5 81 250.5`);
  await sleep(1_000);
  {
    const s2Start = Date.now();
    const s2ChatMark = chat.length;
    const prevGoalId = runtime.interaction.snapshot.goal?.id ?? null;
    player.chat('帮我砍 2 个橡木原木');
    const woodStarted = await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== prevGoalId
        && st.events.some(e => e.at >= s2Start && e.goalId === st.goal.id && e.kind === 'submitted');
    }, 35_000);
    const woodGoalId = runtime.interaction.snapshot.goal?.id ?? null;

    // Remember a landmark while bot is busy chopping wood
    player.chat('顺便记住坐标 250 81 250 是林场');

    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal?.id === woodGoalId && terminal(st.goal?.status) && activeCalls === 0;
    }, 90_000, 200);
    await sleep(500);

    const st2 = runtime.interaction.snapshot;
    const inv2 = inventoryMap(companion);
    const hasForestLandmark = (st2.companionMemory?.landmarks ?? []).some(
      l => l.name.includes('林场') && l.position.x === 250 && l.position.y === 81 && l.position.z === 250,
    );
    const s2Checks = {
      woodStarted,
      savedForestLandmark: hasForestLandmark,
      didNotInterruptWoodGoal: st2.goal?.id === woodGoalId && st2.goal?.status === 'completed',
      collectedTwoLogs: (inv2.oak_log ?? 0) >= 2,
    };
    const s2Passed = Object.values(s2Checks).every(Boolean);
    scenarios.push({
      id: 'remember_mid_task_non_interrupting',
      passed: s2Passed,
      checks: s2Checks,
      elapsedMs: Date.now() - s2Start,
      inventory: inv2,
      landmarks: st2.companionMemory?.landmarks,
      replies: chat.slice(s2ChatMark),
    });
    console.log(`${s2Passed ? 'PASS' : 'FAIL'} remember_mid_task_non_interrupting checks=${JSON.stringify(s2Checks)}`);
    for (const r of chat.slice(s2ChatMark)) console.log(`  <- ${r.message}`);
  }

  // =========================================================================
  // Scenario 3: lessons/episodes + passive chest discovery + restart + fetch
  // =========================================================================
  console.log('\n=== Scenario 3: lessons_episodes_passive_chest_restart ===');
  {
    player.chat('停');
    await sleep(600);
    await waitUntil(() => !runtime.controller.busy && activeCalls === 0, 15_000);
    const chestPos = { x: 256, y: 81, z: 250 };
    rcon(
      `clear ${botName}`,
      `setblock ${chestPos.x} ${chestPos.y} ${chestPos.z} minecraft:air`,
      `setblock ${chestPos.x} ${chestPos.y} ${chestPos.z} minecraft:chest`,
      `item replace block ${chestPos.x} ${chestPos.y} ${chestPos.z} container.0 with minecraft:iron_ingot 8`,
      `tp ${botName} 260.5 81 250.5`,
      `tp ${playerName} 266.5 81 250.5`,
    );
    await sleep(1_000);
    const s3Start = Date.now();
    const discoverySnap = runtime.actions.query({ type: 'snapshot', radius: 16 });
    const discoveredContainers = runtime.actions.query({ type: 'container_memory', items: [], limit: 32 });
    const chestDiscovered = (discoveredContainers?.data?.containers ?? []).some(container =>
      (container.positions ?? []).some(p => p.x === chestPos.x && p.y === chestPos.y && p.z === chestPos.z));
    const s3ChatMark = chat.length;

    player.chat('记住教训：挖深板岩矿洞时不要垂直下挖，先带水桶和火把');
    const lessonSaved = await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return (st.companionMemory?.lessons?.length ?? 0) >= 1 && activeCalls === 0;
    }, 40_000);
    await sleep(500);

    const beforeSimpleTask = runtime.interaction.snapshot;
    const episodesBefore = beforeSimpleTask.companionMemory?.episodes?.length ?? 0;
    const simpleGoalId = beforeSimpleTask.goal?.id ?? null;
    player.chat('走到我身边');
    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== simpleGoalId && terminal(st.goal.status) && activeCalls === 0;
    }, 90_000, 200);
    await sleep(500);

    const beforeRestartState = runtime.interaction.snapshot;
    const lessonsBeforeRestart = beforeRestartState.companionMemory?.lessons ?? [];
    const episodesBeforeRestart = beforeRestartState.companionMemory?.episodes ?? [];
    const autoEpisodeRecorded = episodesBeforeRestart.length > episodesBefore
      && episodesBeforeRestart.some(episode => episode.outcome === 'completed');

    // Full restart with the same FileAgentStore file but a brand-new runtime/bot.
    runtime.stop();
    await runtime.whenStopped();
    companion.quit('simulated restart for memory scenario 3');
    await sleep(1_200);
    companion = await connect(botName);
    rcon(`tp ${botName} 260.5 81 250.5`, `tp ${playerName} 266.5 81 250.5`);
    await sleep(1_200);
    runtime = createRuntime(companion, chat, 'diagnostics-session3.jsonl');

    const restoredState = runtime.interaction.snapshot;
    const restoredMemory = restoredState.companionMemory;
    const restoredLessons = restoredMemory?.lessons ?? [];
    const restoredEpisodes = restoredMemory?.episodes ?? [];
    const restoredContainers = runtime.actions.query({ type: 'container_memory', items: [], limit: 32 });
    const containerMemoryRestored = (restoredContainers?.data?.containers ?? []).some(container =>
      (container.positions ?? []).some(p => p.x === chestPos.x && p.y === chestPos.y && p.z === chestPos.z));

    const recallChatMark = chat.length;
    const recallCallMark = calls.length;
    player.chat('你还记得我之前让你记住的挖矿教训吗？');
    await waitUntil(() => calls.length > recallCallMark && chat.length > recallChatMark && activeCalls === 0, 40_000);
    await sleep(500);
    const recallReplies = chat.slice(recallChatMark).map(entry => entry.message);
    const recalledLesson = recallReplies.some(message => /(垂直|水桶|火把|板岩)/u.test(message));

    const fetchStart = Date.now();
    const fetchChatMark = chat.length;
    const fetchBeforeGoalId = runtime.interaction.snapshot.goal?.id ?? null;
    const inventoryBeforeFetch = inventoryMap(companion);
    player.chat('帮我从箱子里取 4 个铁锭');
    await waitUntil(() => {
      const st = runtime.interaction.snapshot;
      return st.goal && st.goal.id !== fetchBeforeGoalId && terminal(st.goal.status) && activeCalls === 0;
    }, 120_000, 200);
    await sleep(700);
    const fetchState = runtime.interaction.snapshot;
    const fetchDecisions = fetchState.events
      .filter(event => event.at >= fetchStart && event.kind === 'proposal')
      .map(event => event.data?.decision);
    const fetchSkillCalls = fetchDecisions
      .filter(decision => decision?.kind === 'skill')
      .map(decision => decision.invocation);
    const fetchReplies = chat.slice(fetchChatMark);
    const fetchAskedForHelp = fetchState.events.some(event =>
      event.at >= fetchStart && event.kind === 'control' && event.data?.kind === 'ask');
    const askedForHelp = fetchReplies.some(entry => /(在哪|哪里|坐标|哪个箱子|告诉我)/u.test(entry.message))
      || fetchDecisions.some(decision => decision?.kind === 'ask')
      || fetchAskedForHelp;
    const inventoryAfterFetch = inventoryMap(companion);
    const chestAfterFetch = rcon(`data get block ${chestPos.x} ${chestPos.y} ${chestPos.z} Items`);
    const checks = {
      observedForPassiveDiscovery: discoverySnap?.status === 'succeeded',
      chestPassivelyDiscovered: chestDiscovered,
      lessonSaved: lessonSaved && lessonsBeforeRestart.length >= 1,
      autoEpisodeRecorded,
      episodeRecordedBeforeRestart: episodesBeforeRestart.length >= 1,
      lessonsRestoredAfterRestart: restoredLessons.length === lessonsBeforeRestart.length && restoredLessons.length >= 1,
      episodesRestoredAfterRestart: restoredEpisodes.length === episodesBeforeRestart.length && restoredEpisodes.length >= 1,
      containerMemoryRestoredAfterRestart: containerMemoryRestored,
      historicalLessonRecalled: recalledLesson,
      fetchGoalCompleted: fetchState.goal?.id !== fetchBeforeGoalId && fetchState.goal?.status === 'completed',
      usedFetchItems: fetchSkillCalls.some(invocation => invocation?.id === 'fetch_items'),
      noClarificationAsked: !askedForHelp,
      fetchedFourIron: (inventoryAfterFetch.iron_ingot ?? 0) >= 4,
      chestReducedToFour: /iron_ingot/u.test(chestAfterFetch) && /count:\s*4\b/u.test(chestAfterFetch),
    };
    const passed = Object.values(checks).every(Boolean);
    scenarios.push({
      id: 'lessons_episodes_passive_chest_restart',
      passed,
      checks,
      elapsedMs: Date.now() - s3Start,
      chestPosition: chestPos,
      lessonsBeforeRestart,
      episodesBeforeRestart,
      restoredLessons,
      restoredEpisodes,
      restoredContainers: restoredContainers?.data?.containers,
      inventoryBeforeFetch,
      inventoryAfterFetch,
      fetchSkillCalls,
      replies: chat.slice(s3ChatMark),
    });
    console.log(`${passed ? 'PASS' : 'FAIL'} lessons_episodes_passive_chest_restart checks=${JSON.stringify(checks)}`);
    for (const r of chat.slice(s3ChatMark)) console.log(`  <- ${r.message}`);
  }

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
  console.error('MEMORY LIVE PROBE FATAL:', error);
  fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify({ error: error instanceof Error ? error.stack : String(error), calls, scenarios }, null, 2));
  process.exitCode = 1;
} finally {
  try { runtime?.stop(); } catch {}
  try { companion?.quit('probe finished'); } catch {}
  try { player?.quit('probe finished'); } catch {}
  await sleep(500);
}
