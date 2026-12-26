// 复验原始缺陷场景：shapeless 木板多批 repetitions:3。附近树已砍光，先向外探索寻找云杉原木。
// 用法：node scripts/probe-craft-shapeless.mjs
import fs from 'node:fs';
import mineflayer from 'mineflayer';
import { MinecraftActions } from '../dist/src/index.js';

const originalLog = console.log;
let protocolWarnings = 0;
console.log = (...args) => {
  if (typeof args[0] === 'string' && /^(PartialReadError:|Chunk size is )/u.test(args[0])) { protocolWarnings++; return; }
  originalLog(...args);
};
const config = fs.existsSync('.companion.local.json') ? JSON.parse(fs.readFileSync('.companion.local.json', 'utf8').replace(/^\uFEFF/u, '')) : {};
if ((process.env.MC_AUTH ?? config.auth ?? 'microsoft') !== 'offline') { console.log('SKIP: 仅用于离线测试服。'); process.exit(0); }
const bot = mineflayer.createBot({
  host: process.env.MC_HOST ?? config.host ?? '127.0.0.1',
  port: Number(process.env.MC_PORT ?? config.port ?? 25565),
  username: process.env.MC_USERNAME ?? 'SIMObsCheck',
  auth: 'offline', version: process.env.MC_VERSION ?? config.version ?? '1.21.1', logErrors: false,
});
const results = [];
let actions;
const record = (name, pass, detail) => { results.push({ name, pass, detail }); originalLog(`${pass === 'skip' ? 'SKIP' : pass ? 'PASS' : 'FAIL'}: ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail) : ''}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pos = () => bot.entity.position.clone();
const eye = () => pos().offset(0, bot.entity.height ?? 1.62, 0);
const inv = () => actions.query({ type: 'snapshot' }).data?.inventory ?? [];
const count = name => inv().filter(i => i.name === name).reduce((n, i) => n + i.count, 0);
const cursor = () => bot.inventory.selectedItem ? { name: bot.inventory.selectedItem.name, count: bot.inventory.selectedItem.count } : null;
const reach = p => { const e = eye(); return Math.hypot(e.x - (p.x + 0.5), e.y - (p.y + 0.5), e.z - (p.z + 0.5)); };
const watchdog = setTimeout(() => { originalLog('FAIL: 总超时 watchdog'); finish(1); }, 300_000);
async function finish(code) {
  clearTimeout(watchdog);
  const summary = { kind: 'craft_shapeless_probe', username: bot.username, protocolWarnings,
    pass: results.filter(r => r.pass === true).length, fail: results.filter(r => r.pass === false).length,
    skip: results.filter(r => r.pass === 'skip').length, results };
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/craft-shapeless-probe.json', JSON.stringify(summary, null, 2));
  try { actions?.dispose(); } catch {}
  bot.quit('probe finished'); await sleep(500);
  originalLog(`\n总结: ${summary.pass} 通过 / ${summary.fail} 失败 / ${summary.skip} 跳过。结果已写入 logs/craft-shapeless-probe.json`);
  process.exit(code);
}
function visibleLogs() {
  return (actions.query({ type: 'find_blocks', names: ['spruce_log'], radius: 48, limit: 80 }).data?.blocks ?? [])
    .map(b => ({ ...b, d: reach(b.position) })).sort((a, b) => a.d - b.d);
}
async function exploreForLogs() {
  //  outward 候选点（相对当前树区），逐个导航并广搜
  const base = pos().floored();
  const candidates = [
    { x: base.x + 45, y: 64, z: base.z }, { x: base.x - 45, y: 64, z: base.z },
    { x: base.x, y: 64, z: base.z + 45 }, { x: base.x, y: 64, z: base.z - 45 },
    { x: base.x + 35, y: 64, z: base.z + 35 }, { x: base.x - 35, y: 64, z: base.z - 35 },
    { x: -16, y: 67, z: 16 }, { x: base.x + 70, y: 64, z: base.z + 20 },
  ];
  for (const c of candidates) {
    let logs = visibleLogs();
    if (logs.length) return logs;
    originalLog('  探索导航至', c);
    await actions.execute({ type: 'navigate', position: c, range: 4 }, { timeoutMs: 40_000 });
    await Promise.race([bot.waitForChunksToLoad(), sleep(3000)]);
    logs = visibleLogs();
    if (logs.length) { originalLog('  发现原木', logs.length, '于', pos().floored()); return logs; }
  }
  return [];
}
async function digFrom(logs, need) {
  let guard = 0;
  while (count('spruce_log') < need && guard++ < 12) {
    const cur = visibleLogs();
    if (!cur.length) return false;
    let dug = false;
    for (const target of cur.slice(0, 10)) {
      await actions.execute({ type: 'navigate', position: target.position, range: 2 }, { timeoutMs: 25_000 });
      if (reach(target.position) > 4.2) continue;
      const before = count('spruce_log');
      const dig = await actions.execute({ type: 'dig', position: target.position }, { timeoutMs: 25_000 });
      if (dig.status !== 'succeeded') continue;
      await actions.execute({ type: 'navigate', position: target.position, range: 1 }, { timeoutMs: 15_000 });
      let got = false; for (let i = 0; i < 14 && !got; i++) { await sleep(500); got = count('spruce_log') >= before + 1; }
      if (got) { dug = true; originalLog('  砍得原木', target.position, 'now', count('spruce_log')); break; }
    }
    if (!dug) return false;
  }
  return count('spruce_log') >= need;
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
  record('重连后光标已清空', cursor() === null, { cursor: cursor(), planks: count('spruce_planks'), logs: count('spruce_log') });

  let logs = visibleLogs();
  if (!logs.length) logs = await exploreForLogs();
  record('找到云杉原木', logs.length > 0, { visible: logs.length, nearest: logs.slice(0, 3).map(b => b.position) });
  if (!logs.length) { record('多批徒手合成木板 repetitions:3（shapeless 原缺陷）', 'skip', '探索后仍无可见原木（附近已砍光）'); await finish(0); }

  const got = await digFrom(logs, 4);
  record('采集原木>=4', got || count('spruce_log') >= 4, { logs: count('spruce_log') });
  if (count('spruce_log') < 3) { record('多批徒手合成木板 repetitions:3（shapeless 原缺陷）', 'skip', '原木不足 3'); await finish(0); }

  // 核心：shapeless 木板多批 repetitions:3（原始缺陷场景，1 原木→4 木板/批）
  const before = count('spruce_planks');
  const logsBefore = count('spruce_log');
  const r = await actions.execute({ type: 'craft', item: 'spruce_planks', repetitions: 3 }, { timeoutMs: 90_000 });
  const ok = r.status === 'succeeded' && count('spruce_planks') === before + 12 && r.data?.completed === 3 && cursor() === null;
  record('多批徒手合成木板 repetitions:3（shapeless 原缺陷）', ok,
    { status: r.status, gained: r.data?.gained, completed: r.data?.completed, expected: r.data?.expected, evidence: r.data?.evidence, cursor: cursor(), code: r.error?.code, logsBefore, logsAfter: count('spruce_log'), planksBefore: before, planksAfter: count('spruce_planks') });

  await finish(results.every(r => r.pass !== false) ? 0 : 1);
} catch (error) {
  record('意外异常', false, { message: error.message, stack: error.stack });
  await finish(1);
}