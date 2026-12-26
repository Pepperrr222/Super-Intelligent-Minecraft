// 动作层实机冒烟：只读查询 + 安全移动动作 + 互斥/取消/超时验证。
// 不做挖掘、放置、攻击、聊天等写操作。用法：node scripts/smoke-action-layer.mjs
import fs from 'node:fs';
import mineflayer from 'mineflayer';
import { MinecraftActions } from '../dist/src/index.js';

let protocolWarnings = 0;
const originalLog = console.log;
console.log = (...args) => {
  if (typeof args[0] === 'string' && /^(PartialReadError:|Chunk size is )/u.test(args[0])) {
    protocolWarnings++; originalLog('WARN: 协议解码跳过数据包。'); return;
  }
  originalLog(...args);
};

const config = fs.existsSync('.companion.local.json') ? JSON.parse(fs.readFileSync('.companion.local.json', 'utf8').replace(/^\uFEFF/u, '')) : {};
const auth = process.env.MC_AUTH ?? config.auth ?? 'microsoft';
if (auth !== 'offline') {
  console.log('SKIP: 冒烟脚本仅用于已配置的离线测试服。');
  process.exit(0);
}
const bot = mineflayer.createBot({
  host: process.env.MC_HOST ?? config.host ?? '127.0.0.1',
  port: Number(process.env.MC_PORT ?? config.port ?? 25565),
  username: process.env.MC_USERNAME ?? 'SIMSmokeTest',
  auth: 'offline', version: process.env.MC_VERSION ?? config.version ?? '1.21.1', logErrors: false,
});

const results = [];
let actions;
const record = (name, pass, detail) => {
  results.push({ name, pass, detail });
  originalLog(`${pass ? 'PASS' : 'FAIL'}: ${name}${detail ? ' — ' + JSON.stringify(detail) : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitIdle(maxMs = 8000) {
  const end = Date.now() + maxMs;
  while (actions.busy && Date.now() < end) await sleep(100);
  return !actions.busy;
}
const pos = () => bot.entity.position.clone();

const watchdog = setTimeout(() => { originalLog('FAIL: 总超时 watchdog'); finish(1); }, 90_000);
async function finish(code) {
  clearTimeout(watchdog);
  const summary = {
    kind: 'action_layer_smoke', username: bot.username, version: bot.version ?? null,
    spawned: Boolean(actions), protocolWarnings,
    health: bot.health ?? null, position: bot.entity?.position ?? null,
    pass: results.filter(r => r.pass).length, fail: results.filter(r => !r.pass).length, results,
  };
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/smoke-action-layer.json', JSON.stringify(summary, null, 2));
  try { actions?.dispose(); } catch { /* already released */ }
  bot.quit('smoke finished');
  await sleep(500);
  originalLog(`\n总结: ${summary.pass} 通过 / ${summary.fail} 失败，协议告警 ${protocolWarnings} 次。结果已写入 logs/smoke-action-layer.json`);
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
  actions = new MinecraftActions(bot);
  record('出生并连接', true, { version: bot.version, position: pos(), health: bot.health });

  // 1. 只读入口
  const obs = actions.observe();
  record('observe 只读快照', obs.ready === true && obs.busy === false, { ready: obs.ready, busy: obs.busy });
  const snap = actions.query({ type: 'snapshot', radius: 8 });
  record('query snapshot', snap.status === 'succeeded', { status: snap.status });
  const blocks = actions.query({ type: 'find_blocks', names: ['grass_block', 'dirt', 'stone'], radius: 8, limit: 8 });
  record('query find_blocks', blocks.status === 'succeeded', { status: blocks.status, count: blocks.data?.blocks?.length ?? 0 });
  const verify = actions.query({ type: 'verify', condition: { kind: 'health_at_least', health: 1 } });
  record('query verify health>=1', verify.status === 'succeeded' && verify.data?.value === true, { status: verify.status, data: verify.data });
  const targets = actions.query({ type: 'observe_targets', placements: true, radius: 8, limit: 8 });
  record('query observe_targets 引用', targets.status === 'succeeded', { status: targets.status, count: targets.data?.targets?.length ?? 0 });

  // 2. 参数校验
  const invalid = await actions.execute({ type: 'navigate', position: { x: 1.5, y: 64, z: 2 } });
  record('非法参数 → invalid', invalid.status === 'invalid' && invalid.error?.code === 'INVALID_ARGUMENT', { status: invalid.status, code: invalid.error?.code });
  const conflict = await actions.execute({ type: 'move', controls: ['forward', 'back'], durationMs: 100 });
  record('相反方向 → failed CONFLICTING_CONTROLS', conflict.status === 'failed' && conflict.error?.code === 'CONFLICTING_CONTROLS', { status: conflict.status, code: conflict.error?.code });

  // 3. 安全动作
  const look = await actions.execute({ type: 'look', yaw: 0, pitch: 0 });
  record('look 转向', look.status === 'succeeded', { status: look.status });
  const before = pos();
  const move = await actions.execute({ type: 'move', controls: ['forward'], durationMs: 400 });
  const moved = pos().distanceTo(before);
  record('move 前进 400ms', move.status === 'succeeded' && move.data?.evidence === 'duration_elapsed', { status: move.status, evidence: move.data?.evidence, moved: Number(moved.toFixed(2)) });
  const p = pos().floored();
  const nav = await actions.execute({ type: 'navigate', position: { x: p.x + 2, y: p.y, z: p.z + 2 }, range: 1 }, { timeoutMs: 15_000 });
  record('navigate 近距离', nav.status === 'succeeded' && nav.data?.evidence === 'position_observed', { status: nav.status, code: nav.error?.code, evidence: nav.data?.evidence });

  // 4. 互斥 + 取消：租约在原生操作结束前不释放
  const far = pos().floored();
  const navPromise = actions.execute({ type: 'navigate', position: { x: far.x + 15, y: far.y, z: far.z + 15 }, range: 1 }, { timeoutMs: 20_000 });
  const busyResult = await actions.execute({ type: 'look', yaw: 1, pitch: 0 });
  record('执行中第二动作 → busy', busyResult.status === 'busy', { status: busyResult.status });
  actions.stop('冒烟测试取消');
  const cancelled = await navPromise;
  record('stop → cancelled', cancelled.status === 'cancelled', { status: cancelled.status, code: cancelled.error?.code });
  const released = await waitIdle();
  record('取消后租约最终释放', released, { busyAfter: actions.busy });

  // 5. 超时归类为 timed_out 而不是 cancelled
  const t = pos().floored();
  const timedOut = await actions.execute({ type: 'navigate', position: { x: t.x + 30, y: t.y, z: t.z + 30 }, range: 1 }, { timeoutMs: 1500 });
  record('运行中超时 → timed_out', timedOut.status === 'timed_out' && timedOut.error?.code === 'TIMEOUT', { status: timedOut.status, code: timedOut.error?.code });
  record('超时后租约最终释放', await waitIdle(), { busyAfter: actions.busy });

  // 6. 收尾
  const wait = await actions.execute({ type: 'wait', durationMs: 200 });
  record('wait 200ms', wait.status === 'succeeded', { status: wait.status });
  record('结束时健康', bot.health > 0, { health: bot.health, food: bot.food });
  await finish(results.every(r => r.pass) && protocolWarnings === 0 ? 0 : 1);
} catch (error) {
  record('意外异常', false, { message: error.message });
  await finish(1);
}