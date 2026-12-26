// 侦察 + 备料 + 复验：导航到树区，广搜原木并砍伐补木板，再走动作层验证 shapeless 木板多批与工作台 shaped 木棍多批。
// 用法：node scripts/probe-craft-final.mjs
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
const record = (name, pass, detail) => {
  results.push({ name, pass, detail });
  originalLog(`${pass === 'skip' ? 'SKIP' : pass ? 'PASS' : 'FAIL'}: ${name}${detail !== undefined ? ' — ' + JSON.stringify(detail) : ''}`);
};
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
  const summary = { kind: 'craft_final_probe', username: bot.username, protocolWarnings,
    pass: results.filter(r => r.pass === true).length, fail: results.filter(r => r.pass === false).length,
    skip: results.filter(r => r.pass === 'skip').length, results };
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/craft-final-probe.json', JSON.stringify(summary, null, 2));
  try { actions?.dispose(); } catch {}
  bot.quit('probe finished');
  await sleep(500);
  originalLog(`\n总结: ${summary.pass} 通过 / ${summary.fail} 失败 / ${summary.skip} 跳过。结果已写入 logs/craft-final-probe.json`);
  process.exit(code);
}
async function multiCraft(item, reps, perBatch, table, label) {
  const before = count(item);
  const planksBefore = count('spruce_planks');
  const r = await actions.execute({ type: 'craft', item, repetitions: reps, ...(table ? { table } : {}) }, { timeoutMs: 90_000 });
  const ok = r.status === 'succeeded' && count(item) === before + reps * perBatch && r.data?.completed === reps && cursor() === null;
  record(label, ok, { status: r.status, gained: r.data?.gained, completed: r.data?.completed, expected: r.data?.expected, evidence: r.data?.evidence, cursor: cursor(), code: r.error?.code, planksBefore, planksAfter: count('spruce_planks'), itemBefore: before, itemAfter: count(item), window: bot.currentWindow?.type ?? null });
  return ok;
}
async function gatherLogs(need) {
  let guard = 0;
  while (count('spruce_log') < need && guard++ < 14) {
    const logs = (actions.query({ type: 'find_blocks', names: ['spruce_log'], radius: 40, limit: 60 }).data?.blocks ?? [])
      .map(b => ({ ...b, d: reach(b.position) })).sort((a, b) => a.d - b.d);
    if (!logs.length) { originalLog('  无可见原木，guard', guard); return false; }
    let dug = false;
    for (const target of logs.slice(0, 10)) {
      const nav = await actions.execute({ type: 'navigate', position: target.position, range: 2 }, { timeoutMs: 25_000 });
      if (reach(target.position) > 4.2) continue;
      const before = count('spruce_log');
      const dig = await actions.execute({ type: 'dig', position: target.position }, { timeoutMs: 25_000 });
      if (dig.status !== 'succeeded') continue;
      // 靠近拾取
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
  record('重连后光标已清空', cursor() === null, { cursor: cursor(), planks: count('spruce_planks'), logs: count('spruce_log'), sticks: count('stick'), tables: count('crafting_table') });

  // 导航到树区
  await actions.execute({ type: 'navigate', position: { x: 10, y: 64, z: -2 }, range: 3 }, { timeoutMs: 45_000 });
  const recon = actions.query({ type: 'find_blocks', names: ['spruce_log'], radius: 40, limit: 60 }).data?.blocks ?? [];
  originalLog('侦察：可见原木数', recon.length, '最近', recon.map(b => b.position).slice(0, 5));

  // 尽力补原木 → 木板
  const gotLogs = await gatherLogs(4);
  record('采集原木>=4', gotLogs || count('spruce_log') >= 4, { logs: count('spruce_log') });
  if (count('spruce_log') >= 1) {
    await actions.execute({ type: 'craft', item: 'spruce_planks', repetitions: Math.min(4, count('spruce_log')) }, { timeoutMs: 60_000 });
  }
  originalLog('备料后 planks=', count('spruce_planks'), 'logs=', count('spruce_log'));

  // 核心 1：shapeless 木板多批（原缺陷场景）
  if (count('spruce_log') >= 3) await multiCraft('spruce_planks', 3, 4, null, '多批徒手合成木板 repetitions:3（shapeless 原缺陷）');
  else record('多批徒手合成木板 repetitions:3（shapeless 原缺陷）', 'skip', '原木不足 3，logs=' + count('spruce_log'));

  // 核心 2：工作台 shaped 木棍多批（每批开/关窗口）——复用已放置工作台 (10,64,-4)
  let table = null;
  const existing = actions.query({ type: 'find_blocks', names: ['crafting_table'], radius: 16, limit: 8 }).data?.blocks ?? [];
  if (existing.length) {
    const t = existing.map(b => ({ ...b, d: reach(b.position) })).sort((a, b) => a.d - b.d)[0];
    await actions.execute({ type: 'navigate', position: t.position, range: 2 }, { timeoutMs: 20_000 });
    if (reach(t.position) <= 4.5) table = t.position;
  }
  record('找到工作台', Boolean(table), { position: table });
  if (table && count('spruce_planks') >= 6) {
    await multiCraft('stick', 3, 4, table, '多批工作台合成木棍 repetitions:3（shaped + 开关窗）');
    record('工作台合成后窗口已关闭', bot.currentWindow === null, { window: bot.currentWindow?.type ?? null });
  } else if (table && count('spruce_planks') >= 4) {
    await multiCraft('stick', 2, 4, table, '多批工作台合成木棍 repetitions:2（shaped + 开关窗，木板仅够2批）');
    record('工作台合成后窗口已关闭', bot.currentWindow === null, { window: bot.currentWindow?.type ?? null });
  } else {
    record('多批工作台合成木棍（shaped + 开关窗）', 'skip', table ? '木板不足 4' : '没有工作台');
  }

  // 核心 3：hand shaped 木棍多批再确认（若木板仍够）
  if (count('spruce_planks') >= 6) await multiCraft('stick', 3, 4, null, '多批徒手合成木棍 repetitions:3（shaped 再确认）');
  else if (count('spruce_planks') >= 4) await multiCraft('stick', 2, 4, null, '多批徒手合成木棍 repetitions:2（shaped 再确认）');
  else record('多批徒手合成木棍（shaped 再确认）', 'skip', '木板不足 4');

  await finish(results.every(r => r.pass !== false) ? 0 : 1);
} catch (error) {
  record('意外异常', false, { message: error.message, stack: error.stack });
  await finish(1);
}