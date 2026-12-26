// 生存反射实机探针（窒息）：用真实 CompanionRuntime + 桩模型装配 V2，
// 把 bot 导入湖中并下潜诱导 oxygen<=6，观察 checkSurvival->runReflex 经真实
// scheduler->controller->executor->mineflayer 执行 move jump 上浮、氧气恢复，并断言 0 模型调用。
// 诱导条件用 bot 控制状态（测试 setup）；保护动作必须经动作层（被测对象）。
// 用法：node scripts/probe-survival-reflex.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import mineflayer from 'mineflayer';
import { CompanionRuntime } from '../dist/src/index.js';

let protocolWarnings = 0;
const originalLog = console.log;
console.log = (...args) => {
  if (typeof args[0] === 'string' && /^(PartialReadError:|Chunk size is )/u.test(args[0])) {
    protocolWarnings++; originalLog('WARN: 协议解码跳过数据包。'); return;
  }
  originalLog(...args);
};
const log = (...a) => originalLog(...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const username = 'SIMSurvival';
const center = { x: 102, y: 81, z: 102 };
const rcon = (...commands) => execFileSync(process.execPath,
  [path.resolve('scripts/live-test-rcon.mjs'), 'command', ...commands],
  { encoding: 'utf8', windowsHide: true }).trim();
const bot = mineflayer.createBot({
  host: '127.0.0.1', port: 25565, username, auth: 'offline', version: '1.21.1', logErrors: false,
});

// 桩模型：反射应 0 调用；若被调用则记录（暴露缺陷），返回安全 respond。
let modelCalls = 0;
const stubModel = { complete: async () => { modelCalls++; log('!! 模型被调用（反射应为 0 LLM）'); return JSON.stringify({ kind: 'respond', text: 'stub' }); } };

let runtime;
const watchdog = setTimeout(() => { log('FAIL: 总超时 watchdog'); finish(1); }, 120_000);
const trajectory = [];
const reflexEvents = [];
let seenEventIds = new Set();

function captureEvents() {
  const loop = runtime?.interaction;
  if (!loop?.snapshot) return;
  for (const e of loop.snapshot.events) {
    if (seenEventIds.has(e.id)) continue;
    seenEventIds.add(e.id);
    if ((e.kind === 'memory' && e.data?.reason === 'survival_reflex') || e.kind === 'batch' || e.kind === 'error') {
      reflexEvents.push(e);
      log(`EVENT ${e.kind}: ${JSON.stringify(e.data).slice(0, 300)}`);
    }
  }
}
function readVitals(tag) {
  const p = bot.entity?.position;
  const headBlock = bot.blockAt(bot.entity.position.offset(0, 1.6, 0));
  const feetBlock = bot.blockAt(bot.entity.position.offset(0, 0.1, 0));
  const v = { t: Date.now(), tag, health: bot.health, food: bot.food, oxygen: bot.oxygenLevel ?? null,
    y: p ? +p.y.toFixed(2) : null,
    isInWater: bot.entity?.isInWater ?? null,
    headBlock: headBlock?.name ?? 'null/unknown', feetBlock: feetBlock?.name ?? 'null/unknown' };
  trajectory.push(v);
  return v;
}

async function finish(code, verification = null) {
  clearTimeout(watchdog);
  try { bot.setControlState('sneak', false); } catch { /* released */ }
  const summary = {
    kind: 'survival_reflex_live', username: bot.username, version: bot.version ?? null, protocolWarnings,
    modelCalls, reflexEvents, trajectory, verification,
    finalHealth: bot.health ?? null, finalOxygen: bot.oxygenLevel ?? null,
  };
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const output = path.resolve('logs/all-live', runId, 'survival.json');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(summary, null, 2));
  try { runtime?.stop(); } catch { /* stopped */ }
  bot.quit('reflex probe finished');
  await sleep(500);
  log(`\n总结: 模型调用 ${modelCalls} 次，反射事件 ${reflexEvents.filter(e => e.kind === 'memory').length} 个，最终 health=${summary.finalHealth} oxygen=${summary.finalOxygen}。结果已写入 ${output}`);
  process.exit(code);
}

try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SPAWN_TIMEOUT')), 15_000);
    const done = e => { clearTimeout(timer); e ? reject(e) : resolve(); };
    bot.once('spawn', () => done());
    bot.once('error', e => done(new Error(e.code ?? 'CONNECTION_ERROR')));
    bot.once('kicked', () => done(new Error('KICKED')));
    bot.once('end', () => done(new Error('CONNECTION_ENDED')));
  });
  await Promise.race([bot.waitForChunksToLoad(), sleep(6000)]);

  runtime = new CompanionRuntime(bot, {
    owners: ['Doctor_Pepper'],
    agent: { model: stubModel, survival: { pollMs: 300, drowningOxygen: 6 } },
  });
  runtime.start();
  const base = readVitals('baseline');
  log('BASELINE: ' + JSON.stringify(base));

  // 1. 先传送加载目标区块，再布置真实深水池；导航进入并确认水体。
  rcon(`tp ${username} ${center.x + 0.5} ${center.y} ${center.z + 0.5}`);
  await sleep(1500);
  rcon(
    `fill ${center.x - 2} ${center.y - 1} ${center.z - 2} ${center.x + 2} ${center.y - 1} ${center.z + 2} minecraft:stone`,
    `fill ${center.x - 2} ${center.y} ${center.z - 2} ${center.x + 2} ${center.y + 2} ${center.z + 2} minecraft:water`,
    `fill ${center.x - 2} ${center.y - 1} ${center.z - 2} ${center.x + 2} ${center.y - 2} ${center.z - 2} minecraft:stone`,
    `fill ${center.x - 2} ${center.y - 1} ${center.z + 2} ${center.x + 2} ${center.y - 2} ${center.z + 2} minecraft:stone`,
    `fill ${center.x - 2} ${center.y - 1} ${center.z - 2} ${center.x - 2} ${center.y - 2} ${center.z + 2} minecraft:stone`,
    `fill ${center.x + 2} ${center.y - 1} ${center.z - 2} ${center.x + 2} ${center.y - 2} ${center.z + 2} minecraft:stone`,
  );
  await sleep(750);
  rcon(`tp ${username} ${center.x + 0.5} ${center.y + 3} ${center.z + 0.5}`);
  await sleep(1000);
  const inWater = () => bot.entity?.isInWater === true;
  let genuineSubmersion = false;
  let nav = await runtime.actions.execute({ type: 'navigate', position: { x: center.x, y: center.y, z: center.z }, range: 0.5 }, { timeoutMs: 45_000 });
  log('NAVIGATE 入水: ' + JSON.stringify({ status: nav.status, code: nav.error?.code, evidence: nav.data?.evidence, isInWater: inWater() }));
  await Promise.race([bot.waitForChunksToLoad(), sleep(6000)]); await sleep(1000);
  // 兜底：若不在水中，动态找最近水块并精确导航进去。
  if (!inWater()) {
    const q = runtime.actions.query({ type: 'find_blocks', names: ['water'], radius: 12, limit: 40 });
    const cands = (q.data?.blocks ?? []).sort((a, c) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(c.position)).slice(0, 4);
    log('SEEK 水块候选: ' + JSON.stringify(cands.map(b => b.position)));
    for (const c of cands) {
      nav = await runtime.actions.execute({ type: 'navigate', position: { x: c.position.x, y: c.position.y, z: c.position.z }, range: 0.5 }, { timeoutMs: 20_000 });
      await Promise.race([bot.waitForChunksToLoad(), sleep(3000)]);
      log(`SEEK navigate ${JSON.stringify(c.position)} -> ${nav.status} isInWater=${inWater()}`);
      if (inWater()) break;
    }
  }
  const wq = runtime.actions.query({ type: 'find_blocks', names: ['water'], radius: 6, limit: 12 });
  log('CONFIRM 水体: ' + JSON.stringify({ isInWater: inWater(), waterNearby: (wq.data?.blocks ?? []).map(b => b.position), head: bot.blockAt(bot.entity.position.offset(0, 1.6, 0))?.name ?? 'null' }));
  readVitals('after-navigate');
  captureEvents();
  if (inWater()) genuineSubmersion = true;
  if (!inWater()) log('WARN: 未确认在水中（isInWater=false），下潜诱导可能无效。');

  // 2. 若在水面（氧气满），用 sneak 下潜诱导真实 oxygen 下降。
  if (inWater() && (bot.oxygenLevel ?? 20) >= 20) {
    log('SETUP: 持 sneak 下潜诱导氧气下降…');
    bot.setControlState('sneak', true);
  }
  const induceEnd = Date.now() + 40_000;
  let reflexFired = false, released = false;
  while (Date.now() < induceEnd) {
    await sleep(200);
    const v = readVitals('monitor');
    if (v.isInWater) genuineSubmersion = true;
    captureEvents();
    if (reflexEvents.some(e => e.kind === 'memory' && e.data?.stimulus === 'drowning')) reflexFired = true;
    const oxy = bot.oxygenLevel ?? 20;
    // Keep the setup descent active until the actual reflex event exists. Otherwise
    // natural buoyancy could restore oxygen and make a no-op reflex look successful.
    if (!released && reflexFired) { bot.setControlState('sneak', false); released = true; log('SETUP: 已观测到 drowning 反射事件，松开 sneak，交保护动作上浮'); }
    if (reflexFired && oxy > 6) { log(`SUCCESS: 反射已触发且氧气恢复到 ${oxy}`); break; }
    if (bot.health <= 0) { log('FAIL: bot 死亡'); break; }
  }
  bot.setControlState('sneak', false);
  await sleep(1500);
  readVitals('final');
  captureEvents();

  const triggerIndex = reflexEvents.findIndex(e => e.kind === 'memory' && e.data?.stimulus === 'drowning');
  const trigger = triggerIndex >= 0 ? reflexEvents[triggerIndex] : undefined;
  const protectiveBatch = triggerIndex >= 0 ? reflexEvents.slice(triggerIndex + 1)
    .find(e => e.kind === 'batch' && String(e.data?.goal ?? '').startsWith('生存反射:drowning')) : undefined;
  const triggerSnapshot = trigger?.data?.triggerSnapshot;
  const nearestSample = trigger ? trajectory.reduce((best, sample) =>
    Math.abs(sample.t - trigger.at) < Math.abs(best.t - trigger.at) ? sample : best, trajectory[0]) : undefined;
  const headWaterObserved = Boolean(trigger && nearestSample && Math.abs(nearestSample.t - trigger.at) <= 1000
    && nearestSample.headBlock === 'water' && nearestSample.isInWater === true);
  const jumpPlanned = Array.isArray(trigger?.data?.operations) && trigger.data.operations.some(operation =>
    operation?.type === 'move' && Array.isArray(operation.controls) && operation.controls.includes('jump'));
  const batchCompleted = protectiveBatch?.data?.state === 'completed'
    && protectiveBatch.data.lastResult?.status === 'ok' && protectiveBatch.data.lastResult?.leaseState === 'free';
  const fired = Boolean(trigger);
  const recovered = (bot.oxygenLevel ?? 0) > 6;
  const ok = fired && recovered && batchCompleted && jumpPlanned && headWaterObserved
    && Number(triggerSnapshot?.oxygen) <= 6 && modelCalls === 0 && bot.health > 0 && genuineSubmersion;
  log(`\n判定: 真实入水=${genuineSubmersion} 触发时头部在水中=${headWaterObserved} 反射触发=${fired} 保护批次完成=${batchCompleted} 氧气恢复=${recovered} 模型调用=${modelCalls} 存活=${bot.health > 0} => ${ok ? 'PASS' : 'FAIL/部分'}`);
  await finish(ok ? 0 : 1, { passed: ok, fired, recovered, batchCompleted, jumpPlanned, headWaterObserved,
    triggerSnapshot, nearestSample, protectiveBatch: protectiveBatch?.data ?? null });
} catch (error) {
  log('FAIL: 探针异常 — ' + (error?.message ?? String(error)));
  await finish(1);
}