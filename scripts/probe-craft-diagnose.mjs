// 诊断： shaped 配方（木棍）多批合成 desync 根因隔离。
// 对比策略，逐批记录光标/木板/木棍，并钩住 window_click 发送与 set_slot/window_items 接收的 stateId。
// 用法：node scripts/probe-craft-diagnose.mjs
import fs from 'node:fs';
import mineflayer from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
const { pathfinder, Movements, goals } = pathfinderPkg;

const originalLog = console.log;
console.log = (...args) => {
  if (typeof args[0] === 'string' && /^(PartialReadError:|Chunk size is )/u.test(args[0])) return;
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
bot.loadPlugin(pathfinder);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (p, ms, tag) => Promise.race([p, sleep(ms).then(() => { throw new Error('TIMEOUT:' + tag); })]);
const cursor = () => bot.inventory.selectedItem ? `${bot.inventory.selectedItem.name}x${bot.inventory.selectedItem.count}` : null;
const count = name => bot.inventory.items().filter(i => i.name === name).reduce((n, i) => n + i.count, 0);
const grid = () => [0, 1, 2, 3, 4].map(s => bot.inventory.slots[s] ? `${bot.inventory.slots[s].name}x${bot.inventory.slots[s].count}` : null);
const state = () => ({ cursor: cursor(), planks: count('spruce_planks'), sticks: count('stick'), grid: grid() });

let tracing = false;
const trace = [];
const origWrite = bot._client.write.bind(bot._client);
bot._client.write = (name, params) => {
  if (tracing && name === 'window_click') trace.push({ dir: 'OUT', name, stateId: params.stateId, slot: params.slot, mode: params.mode, btn: params.mouseButton, cursor: params.cursorItem ? `${params.cursorItem.itemId ?? '?'}x${params.cursorItem.itemCount ?? ''}` : null });
  return origWrite(name, params);
};
bot._client.on('set_slot', p => { if (tracing) trace.push({ dir: 'IN', name: 'set_slot', stateId: p.stateId, slot: p.slot, item: p.item ? `${p.item.itemId}x${p.item.itemCount}` : null }); });
bot._client.on('window_items', p => { if (tracing) trace.push({ dir: 'IN', name: 'window_items', stateId: p.stateId, n: p.items.length, cursor: p.carriedItem ? `${p.carriedItem.itemId}x${p.carriedItem.itemCount}` : null }); });

const watchdog = setTimeout(() => { originalLog('FAIL: watchdog'); try { bot.quit(); } catch {} process.exit(1); }, 170_000);

async function clearCursor() {
  if (!bot.inventory.selectedItem) return;
  const start = bot.inventory.inventoryStart, end = bot.inventory.inventoryEnd;
  let guard = 0;
  while (bot.inventory.selectedItem && guard++ < 40) {
    const empty = bot.inventory.firstEmptySlotRange(start, end);
    if (empty !== null) { await bot.clickWindow(empty, 0, 0); continue; }
    const it = bot.inventory.selectedItem;
    const join = bot.inventory.findItemRange(start, end, it.type, it.metadata, true, it.nbt);
    if (join && join.count < join.stackSize) { await bot.clickWindow(join.slot, 0, 0); continue; }
    break;
  }
  await bot._syncWindow(bot.inventory);
}

async function gatherLogs(need) {
  const mcData = bot.registry;
  bot.pathfinder.setMovements(new Movements(bot));
  while (count('spruce_log') < need) {
    let logs = bot.findBlocks({ matching: mcData.blocksByName.spruce_log.id, maxDistance: 32, count: 16 });
    if (!logs.length) {
      // 走向已知树区 (10,64,-2)
      try { await withTimeout(bot.pathfinder.goto(new goals.GoalNear(10, 64, -2, 3)), 25_000, 'goto-tree'); } catch (e) { originalLog('goto-tree failed:', e.message); }
      logs = bot.findBlocks({ matching: mcData.blocksByName.spruce_log.id, maxDistance: 32, count: 16 });
      if (!logs.length) return false;
    }
    const eye = () => bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0);
    logs.sort((a, b) => Math.hypot(eye().x - a.x, eye().y - a.y, eye().z - a.z) - Math.hypot(eye().x - b.x, eye().y - b.y, eye().z - b.z));
    let got = false;
    for (const lp of logs.slice(0, 6)) {
      try { await withTimeout(bot.pathfinder.goto(new goals.GoalNear(lp.x, lp.y, lp.z, 2)), 15_000, 'goto-log'); } catch { continue; }
      const blk = bot.blockAt(lp); if (!blk || blk.name !== 'spruce_log') continue;
      const before = count('spruce_log');
      try { await withTimeout(bot.dig(blk), 12_000, 'dig'); } catch { continue; }
      for (let i = 0; i < 10; i++) { await sleep(400); if (count('spruce_log') > before) { got = true; break; } }
      if (got) break;
    }
    if (!got) return false;
  }
  return true;
}

async function ensurePlanks(need) {
  let guard = 0;
  while (count('spruce_planks') < need && guard++ < 12) {
    if (count('spruce_log') < 1) { if (!await gatherLogs(2)) return false; }
    const r = bot.recipesFor(bot.registry.itemsByName.spruce_planks.id, null, 1, null)[0];
    if (!r) return false;
    await clearCursor();
    await bot.craft(r, 1, null); await bot._syncWindow(bot.inventory); await sleep(200);
  }
  return count('spruce_planks') >= need;
}

async function runStrategy(label, reps, { delay = 0, syncBetween = true, singleCall = false } = {}) {
  originalLog(`\n=== ${label} (reps=${reps}, delay=${delay}, syncBetween=${syncBetween}, singleCall=${singleCall}) ===`);
  await clearCursor(); await sleep(200);
  const recipe = bot.recipesFor(bot.registry.itemsByName.stick.id, null, 1, null)[0];
  if (!recipe) { originalLog('NO RECIPE for stick (planks=' + count('spruce_planks') + ')'); return; }
  originalLog('start:', JSON.stringify(state()));
  const before = count('stick');
  trace.length = 0; tracing = true;
  try {
    if (singleCall) {
      await withTimeout(bot.craft(recipe, reps, null), 30_000, 'craft-single');
      await bot._syncWindow(bot.inventory);
    } else {
      for (let i = 0; i < reps; i++) {
        if (delay) await sleep(delay);
        originalLog(` batch ${i + 1} pre:`, JSON.stringify(state()));
        await withTimeout(bot.craft(recipe, 1, null), 20_000, 'craft-batch');
        if (syncBetween) await bot._syncWindow(bot.inventory);
        originalLog(` batch ${i + 1} post:`, JSON.stringify(state()));
      }
    }
  } catch (e) { originalLog('THREW:', e.message); }
  tracing = false;
  await sleep(300);
  const gained = count('stick') - before;
  originalLog('final:', JSON.stringify(state()), 'gained=', gained, 'expected=', reps * 4);
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync(`logs/diag-${label.replace(/[^a-z0-9]/gi, '_')}.json`, JSON.stringify({ label, reps, delay, syncBetween, singleCall, gained, expected: reps * 4, final: state(), trace }, null, 2));
  originalLog(` trace packets: ${trace.length} (saved)`);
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
  await clearCursor();
  originalLog('spawned. planks=', count('spruce_planks'), 'logs=', count('spruce_log'), 'sticks=', count('stick'));

  // 需要 12 木板：A(3批=6) + B(3批=6)。C 用剩余/木棍回收。
  if (!await ensurePlanks(12)) { originalLog('无法补足木板，退出'); clearTimeout(watchdog); bot.quit(); process.exit(0); }
  originalLog('planks ready:', count('spruce_planks'));

  await runStrategy('A_separate_nodelay', 3, { delay: 0, syncBetween: true });
  await sleep(400);
  await runStrategy('B_separate_delay400', 3, { delay: 400, syncBetween: true });
  await sleep(400);
  // C：单次多批（原始缺陷）。木板可能不足，用 reps=2。
  if (count('spruce_planks') >= 4) await runStrategy('C_singlecall', 2, { singleCall: true });
  else originalLog('SKIP C: planks insufficient', count('spruce_planks'));

  clearTimeout(watchdog);
  bot.quit('diagnose finished');
  await sleep(500);
  process.exit(0);
} catch (error) {
  originalLog('意外异常:', error.message, error.stack);
  clearTimeout(watchdog);
  try { bot.quit(); } catch {}
  process.exit(1);
}