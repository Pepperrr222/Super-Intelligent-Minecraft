// 实机复验修复：多批徒手合成、多批工作台合成现在稳定；clear_cursor 能从光标占用安全恢复且不丢弃。
// 核心多批路径用木棍（只需木板）验证，避免依赖砍树；若有原木再额外复验原始缺陷场景木板 repetitions:3。
// 用法：node scripts/probe-craft-fix.mjs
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
const total = () => inv().reduce((n, i) => n + i.count, 0);
const cursor = () => bot.inventory.selectedItem ? { name: bot.inventory.selectedItem.name, count: bot.inventory.selectedItem.count } : null;
const reach = p => { const e = eye(); return Math.hypot(e.x - (p.x + 0.5), e.y - (p.y + 0.5), e.z - (p.z + 0.5)); };
const watchdog = setTimeout(() => { originalLog('FAIL: 总超时 watchdog'); finish(1); }, 240_000);
async function finish(code) {
  clearTimeout(watchdog);
  const summary = { kind: 'craft_fix_probe', username: bot.username, protocolWarnings, health: bot.health ?? null,
    pass: results.filter(r => r.pass === true).length, fail: results.filter(r => r.pass === false).length,
    skip: results.filter(r => r.pass === 'skip').length, results };
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/craft-fix-probe.json', JSON.stringify(summary, null, 2));
  try { actions?.dispose(); } catch { /* released */ }
  bot.quit('probe finished');
  await sleep(500);
  originalLog(`\n总结: ${summary.pass} 通过 / ${summary.fail} 失败 / ${summary.skip} 跳过。结果已写入 logs/craft-fix-probe.json`);
  process.exit(code);
}
// 多批合成断言：成功、增量=批数×单批产量、completed=批数、光标干净。
async function multiCraft(item, reps, perBatch, table, label) {
  const before = count(item);
  const planksBefore = count('spruce_planks');
  const r = await actions.execute({ type: 'craft', item, repetitions: reps, ...(table ? { table } : {}) }, { timeoutMs: 60_000 });
  const ok = r.status === 'succeeded' && count(item) === before + reps * perBatch && r.data?.completed === reps && cursor() === null;
  record(label, ok, { status: r.status, gained: r.data?.gained, completed: r.data?.completed, expected: r.data?.expected, evidence: r.data?.evidence, cursor: cursor(), code: r.error?.code, planksBefore, planksAfter: count('spruce_planks'), itemBefore: before, itemAfter: count(item) });
  return ok;
}
async function digLogs(need) {
  while (count('spruce_log') < need) {
    const logs = (actions.query({ type: 'find_blocks', names: ['spruce_log'], radius: 16, limit: 32 }).data?.blocks ?? [])
      .map(b => ({ ...b, d: reach(b.position) })).sort((a, b) => a.d - b.d);
    let dug = false;
    for (const target of logs.slice(0, 6)) {
      await actions.execute({ type: 'navigate', position: target.position, range: 2 }, { timeoutMs: 20_000 });
      if (reach(target.position) > 4.0) continue;
      const before = count('spruce_log');
      const dig = await actions.execute({ type: 'dig', position: target.position }, { timeoutMs: 25_000 });
      if (dig.status !== 'succeeded') continue;
      await actions.execute({ type: 'navigate', position: target.position, range: 1 }, { timeoutMs: 15_000 });
      let got = false; for (let i = 0; i < 12 && !got; i++) { await sleep(500); got = count('spruce_log') >= before + 1; }
      if (got) { dug = true; break; }
    }
    if (!dug) return false;
  }
  return true;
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
  const q = input => actions.query(input);

  record('重连后光标已清空', cursor() === null, { cursor: cursor(), planks: count('spruce_planks'), logs: count('spruce_log'), sticks: count('stick') });

  // 确保有足够木板做多批合成（优先用已有木板；不足则砍原木补木板）
  if (count('spruce_planks') < 12) {
    if (count('spruce_log') < 3) await digLogs(3);
    if (count('spruce_log') >= 1) await actions.execute({ type: 'craft', item: 'spruce_planks', repetitions: Math.min(3, count('spruce_log')) }, { timeoutMs: 40_000 });
  }
  if (count('spruce_planks') < 6) { record('多批合成复验', 'skip', '木板不足且无法补足'); await finish(0); }

  // 核心复验 1：多批徒手合成木棍 repetitions:3（2 木板→4 木棍/批）
  await multiCraft('stick', 3, 4, null, '多批徒手合成木棍 repetitions:3');

  // 核心复验 2（原始缺陷场景）：若有原木，多批徒手合成木板 repetitions:3
  if (count('spruce_log') >= 3) await multiCraft('spruce_planks', 3, 4, null, '多批徒手合成木板 repetitions:3（原缺陷场景）');
  else record('多批徒手合成木板 repetitions:3（原缺陷场景）', 'skip', '原木不足 3，已用木棍验证同一多批路径');

  // 放置工作台（核对身份）
  if (count('crafting_table') < 1 && count('spruce_planks') >= 4) await actions.execute({ type: 'craft', item: 'crafting_table', repetitions: 1 }, { timeoutMs: 30_000 });
  let placed = null;
  if (count('crafting_table') >= 1) {
    await actions.execute({ type: 'equip', item: 'crafting_table', destination: 'hand' });
    const feet = pos().floored();
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [0, 2], [-2, 0], [0, -2]]) {
      const reference = { x: feet.x + dx, y: feet.y - 1, z: feet.z + dz };
      const target = { x: reference.x, y: feet.y, z: reference.z };
      const below = q({ type: 'inspect_block', position: reference });
      const above = q({ type: 'inspect_block', position: target });
      if (below.data?.known && !['air', 'cave_air'].includes(below.data?.name) && above.data?.known && above.data?.name === 'air') {
        const place = await actions.execute({ type: 'place', reference, face: 'up' }, { timeoutMs: 15_000 });
        const after = q({ type: 'inspect_block', position: target });
        if (place.status === 'succeeded' && after.data?.name === 'crafting_table') { placed = target; break; }
      }
    }
  }
  record('放置工作台', Boolean(placed), { position: placed });

  // 核心复验 3：多批工作台合成木棍 repetitions:3（每批开/关窗口）
  if (placed && count('spruce_planks') >= 6) await multiCraft('stick', 3, 4, placed, '多批工作台合成木棍 repetitions:3');
  else record('多批工作台合成木棍 repetitions:3', 'skip', placed ? '木板不足 6' : '没有放置位');
  record('工作台合成后窗口已关闭', bot.currentWindow === null, { window: bot.currentWindow?.type ?? null });

  // clear_cursor 复验 A：空光标幂等
  const e1 = await actions.execute({ type: 'clear_cursor' }, { timeoutMs: 15_000 });
  record('clear_cursor 空光标幂等', e1.status === 'succeeded' && e1.data?.cleared === false, { status: e1.status, cleared: e1.data?.cleared, evidence: e1.data?.evidence });

  // clear_cursor 复验 B：人为把整堆物品拿到光标，再安全放回（不丢弃）
  const stack = bot.inventory.items().find(i => i.count > 0);
  if (!stack) { record('clear_cursor 安全放回', 'skip', '背包没有物品'); await finish(results.every(r => r.pass !== false) ? 0 : 1); }
  const totalBefore = total();
  await bot.clickWindow(stack.slot, 0, 0);
  await sleep(300);
  record('人为制造光标占用', cursor() !== null, { cursor: cursor(), slot: stack.slot });
  const e2 = await actions.execute({ type: 'clear_cursor' }, { timeoutMs: 15_000 });
  await sleep(300);
  record('clear_cursor 安全放回且不丢弃', e2.status === 'succeeded' && e2.data?.cleared === true && cursor() === null && total() === totalBefore,
    { status: e2.status, cleared: e2.data?.cleared, item: e2.data?.item, count: e2.data?.count, cursor: cursor(), totalBefore, totalAfter: total(), code: e2.error?.code });

  await finish(results.every(r => r.pass !== false) ? 0 : 1);
} catch (error) {
  record('意外异常', false, { message: error.message });
  await finish(1);
}