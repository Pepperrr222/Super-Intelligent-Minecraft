// 定位耐久观测：重连读取服务器持久化的 damage 分量，再挖一个方块并轮询实时刷新。
// 区分「dig 返回时 item 更新包尚未到达」的时序问题与「实时耐久永不刷新」的真实缺口。
// 用法：node scripts/probe-durability.mjs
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
const pick = () => (actions.query({ type: 'snapshot' }).data?.inventory ?? []).find(i => i.name === 'wooden_pickaxe');
const rawPick = () => bot.inventory.items().find(i => i.name === 'wooden_pickaxe');
const watchdog = setTimeout(() => { originalLog('FAIL: 总超时 watchdog'); finish(1); }, 120_000);
async function finish(code) {
  clearTimeout(watchdog);
  const summary = { kind: 'durability_probe', username: bot.username, protocolWarnings,
    pass: results.filter(r => r.pass === true).length, fail: results.filter(r => r.pass === false).length,
    skip: results.filter(r => r.pass === 'skip').length, results };
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/durability-probe.json', JSON.stringify(summary, null, 2));
  try { actions?.dispose(); } catch { /* released */ }
  bot.quit('probe finished');
  await sleep(500);
  originalLog(`\n总结: ${summary.pass} 通过 / ${summary.fail} 失败 / ${summary.skip} 跳过。结果已写入 logs/durability-probe.json`);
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
  const q = input => actions.query(input);

  // 1. 重连后读取服务器持久化的耐久（上次探针挖了一格，服务器应已扣 1）
  const persisted = pick();
  const raw = rawPick();
  record('重连后持久化耐久已扣减', Boolean(persisted) && persisted.durabilityUsed > 0,
    { durabilityUsed: persisted?.durabilityUsed, maxDurability: persisted?.maxDurability,
      damageComponent: raw?.componentMap?.get?.('damage')?.data ?? null, nbtDamage: raw?.nbt?.value?.Damage?.value ?? null });

  // 2. 装备木镐，记录挖掘前实时耐久
  await actions.execute({ type: 'equip', item: 'wooden_pickaxe', destination: 'hand' });
  const before = pick()?.durabilityUsed ?? null;
  const beforeRaw = rawPick()?.componentMap?.get?.('damage')?.data ?? null;

  // 3. 挖一个可挖方块
  const feet = pos().floored();
  const eye = pos().offset(0, bot.entity.height ?? 1.62, 0);
  const target = q({ type: 'find_blocks', names: ['grass_block', 'dirt', 'stone', 'cobblestone'], radius: 6, limit: 32 }).data.blocks
    .map(b => ({ ...b, dist: Math.hypot(eye.x - (b.position.x + 0.5), eye.y - (b.position.y + 0.5), eye.z - (b.position.z + 0.5)) }))
    .filter(b => b.dist <= 4.0 && b.position.y <= feet.y)
    .sort((a, b) => a.dist - b.dist)[0];
  if (!target) { record('实时耐久刷新', 'skip', '没有可挖方块'); await finish(0); }
  const dig = await actions.execute({ type: 'dig', position: target.position }, { timeoutMs: 25_000 });
  record('挖掘成功', dig.status === 'succeeded', { status: dig.status, code: dig.error?.code, block: target.name });

  // 4. 轮询实时耐久 3 秒，记录何时刷新（区分时序 vs 永不刷新）
  let liveUpdated = false; let firstUpdateMs = null; const trace = [];
  const t0 = Date.now();
  for (let i = 0; i < 15; i++) {
    const p = pick(); const r = rawPick();
    const used = p?.durabilityUsed ?? null;
    const dmg = r?.componentMap?.get?.('damage')?.data ?? null;
    trace.push({ ms: Date.now() - t0, durabilityUsed: used, damageComponent: dmg });
    if (used !== null && before !== null && used > before) { liveUpdated = true; firstUpdateMs = Date.now() - t0; break; }
    await sleep(200);
  }
  record('挖掘后实时耐久刷新（轮询 3s）', liveUpdated,
    { before, beforeRaw, firstUpdateMs, final: pick()?.durabilityUsed, trace });

  // 5. 结论：若持久化已扣减但实时未刷新 → 时序/刷新缺口；若两者都扣减 → 观测正确，原探针读得太早
  const persistedOk = Boolean(persisted) && persisted.durabilityUsed > 0;
  if (persistedOk && liveUpdated) record('结论：耐久观测正确，原探针读取过早', true, { persisted: persisted.durabilityUsed, live: pick()?.durabilityUsed });
  else if (persistedOk && !liveUpdated) record('结论：服务器已扣耐久但客户端实时未刷新（观测时序缺口）', false, { persisted: persisted.durabilityUsed, live: pick()?.durabilityUsed });
  else record('结论：持久化耐久也未扣减（需进一步排查挖掘是否真消耗工具）', false, { persisted: persisted?.durabilityUsed, live: pick()?.durabilityUsed });

  await finish(results.every(r => r.pass !== false) ? 0 : 1);
} catch (error) {
  record('意外异常', false, { message: error.message });
  await finish(1);
}