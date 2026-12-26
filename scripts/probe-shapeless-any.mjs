// 用任意可燃料的 shapeless 配方复验多批路径（附近云杉已砍光，原木不可得）。
// 扫描背包，找一个材料够 repetitions:3 的 shapeless 配方，走动作层 craft 验证逐批循环。
// 用法：node scripts/probe-shapeless-any.mjs
import fs from 'node:fs';
import mineflayer from 'mineflayer';
import { MinecraftActions } from '../dist/src/index.js';

const originalLog = console.log;
console.log = (...args) => { if (typeof args[0] === 'string' && /^(PartialReadError:|Chunk size is )/u.test(args[0])) return; originalLog(...args); };
const config = fs.existsSync('.companion.local.json') ? JSON.parse(fs.readFileSync('.companion.local.json', 'utf8').replace(/^\uFEFF/u, '')) : {};
if ((process.env.MC_AUTH ?? config.auth ?? 'microsoft') !== 'offline') { console.log('SKIP: 仅用于离线测试服。'); process.exit(0); }
const bot = mineflayer.createBot({
  host: process.env.MC_HOST ?? config.host ?? '127.0.0.1', port: Number(process.env.MC_PORT ?? config.port ?? 25565),
  username: process.env.MC_USERNAME ?? 'SIMObsCheck', auth: 'offline', version: process.env.MC_VERSION ?? config.version ?? '1.21.1', logErrors: false,
});
let actions;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const inv = () => actions.query({ type: 'snapshot' }).data?.inventory ?? [];
const count = name => inv().filter(i => i.name === name).reduce((n, i) => n + i.count, 0);
const cursor = () => bot.inventory.selectedItem ? { name: bot.inventory.selectedItem.name, count: bot.inventory.selectedItem.count } : null;
const watchdog = setTimeout(() => { originalLog('FAIL: watchdog'); try { bot.quit(); } catch {} process.exit(1); }, 120_000);

try {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SPAWN_TIMEOUT')), 15_000);
    const done = e => { clearTimeout(timer); e ? reject(e) : resolve(); };
    bot.once('spawn', () => done()); bot.once('error', e => done(new Error(e.code ?? 'ERR')));
    bot.once('kicked', () => done(new Error('KICKED'))); bot.once('end', () => done(new Error('ENDED')));
  });
  await Promise.race([bot.waitForChunksToLoad(), sleep(5000)]);
  actions = new MinecraftActions(bot);
  originalLog('背包:', JSON.stringify(inv().map(i => `${i.name}x${i.count}`)));

  // 扫描所有物品，找 shapeless（无 inShape）且材料够 3 批的配方
  const registry = bot.registry;
  const candidates = [];
  for (const item of inv()) {
    // 以该物品为产物找配方
    const entry = registry.itemsByName[item.name];
    if (!entry) continue;
    const recipes = bot.recipesAll(entry.id, null, true);
    for (const r of recipes) {
      if (r.inShape) continue; // 只要 shapeless
      if (r.requiresTable) continue; // 徒手即可
      const inputs = r.ingredients ?? [];
      if (!inputs.length) continue;
      // 计算每批消耗与可支撑批数
      const need = {};
      for (const ing of inputs) { const nm = registry.items[ing.id]?.name; if (!nm) continue; need[nm] = (need[nm] ?? 0) + (ing.count ?? 1); }
      let maxBatches = Infinity;
      for (const [nm, n] of Object.entries(need)) maxBatches = Math.min(maxBatches, Math.floor(count(nm) / n));
      if (maxBatches >= 3) candidates.push({ item: item.name, resultCount: r.result.count, need, maxBatches });
    }
  }
  // 去重
  const seen = new Set(); const uniq = candidates.filter(c => seen.has(c.item) ? false : (seen.add(c.item), true));
  originalLog('可燃料 shapeless 候选（>=3批）:', JSON.stringify(uniq));

  if (!uniq.length) {
    originalLog('SKIP: 背包没有可支撑 3 批的徒手 shapeless 配方；shapeless 多批与 shaped 共用同一逐批循环，shaped 已实机通过。');
    clearTimeout(watchdog); bot.quit(); await sleep(400); process.exit(0);
  }
  const pick = uniq[0];
  const reps = 3; const perBatch = pick.resultCount;
  const before = count(pick.item);
  originalLog(`测试 shapeless 多批: ${pick.item} reps=${reps} perBatch=${perBatch} need=${JSON.stringify(pick.need)}`);
  const r = await actions.execute({ type: 'craft', item: pick.item, repetitions: reps }, { timeoutMs: 90_000 });
  const ok = r.status === 'succeeded' && count(pick.item) === before + reps * perBatch && r.data?.completed === reps && cursor() === null;
  originalLog(`${ok ? 'PASS' : 'FAIL'}: shapeless 多批 ${pick.item} repetitions:3 —`, JSON.stringify({ status: r.status, gained: r.data?.gained, completed: r.data?.completed, expected: r.data?.expected, evidence: r.data?.evidence, cursor: cursor(), code: r.error?.code, before, after: count(pick.item) }));
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/shapeless-any-probe.json', JSON.stringify({ pick, reps, perBatch, ok, result: r, before, after: count(pick.item) }, null, 2));
  clearTimeout(watchdog); bot.quit(); await sleep(400); process.exit(ok ? 0 : 1);
} catch (error) {
  originalLog('意外异常:', error.message);
  clearTimeout(watchdog); try { bot.quit(); } catch {} process.exit(1);
}