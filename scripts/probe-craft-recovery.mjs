// 验证假设：1.21.1 徒手多批合成会客户端/服务器失步；单批合成是否稳定？
// 同时用单批路径完成耐久观测检查。用法：node scripts/probe-craft-recovery.mjs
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
const count = name => (actions.query({ type: 'snapshot' }).data?.inventory ?? [])
  .filter(i => i.name === name).reduce((n, i) => n + i.count, 0);
const cursor = () => bot.inventory.selectedItem ? { name: bot.inventory.selectedItem.name, count: bot.inventory.selectedItem.count } : null;
const watchdog = setTimeout(() => { originalLog('FAIL: 总超时 watchdog'); finish(1); }, 240_000);
async function finish(code) {
  clearTimeout(watchdog);
  const summary = { kind: 'craft_recovery_probe', username: bot.username, protocolWarnings, health: bot.health ?? null,
    pass: results.filter(r => r.pass === true).length, fail: results.filter(r => r.pass === false).length,
    skip: results.filter(r => r.pass === 'skip').length, results };
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/craft-recovery-probe.json', JSON.stringify(summary, null, 2));
  try { actions?.dispose(); } catch { /* released */ }
  bot.quit('probe finished');
  await sleep(500);
  originalLog(`\n总结: ${summary.pass} 通过 / ${summary.fail} 失败 / ${summary.skip} 跳过。结果已写入 logs/craft-recovery-probe.json`);
  process.exit(code);
}
async function singleCraft(item, label, table) {
  const before = count(item);
  const result = await actions.execute({ type: 'craft', item, repetitions: 1, ...(table ? { table } : {}) }, { timeoutMs: 30_000 });
  const ok = result.status === 'succeeded' && count(item) >= before + 1 && cursor() === null;
  record(`单批合成 ${label}`, ok, { status: result.status, before, after: count(item), cursor: cursor(), evidence: result.data?.evidence, code: result.error?.code });
  return ok;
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

  // 1. 重连后光标状态（上次失败合成遗留的光标物品，断线时服务器应已放回背包）
  record('重连后光标已清空', cursor() === null, { cursor: cursor(), logs: count('spruce_log'), planks: count('spruce_planks') });
  if (cursor() !== null) { record('光标占用无恢复动作（已知缺口）', false, { cursor: cursor() }); await finish(1); }

  // 2. 补足 3 个原木
  while (count('spruce_log') < 3) {
    const logs = q({ type: 'find_blocks', names: ['spruce_log'], radius: 16, limit: 16 }).data.blocks
      .sort((a, b) => pos().distanceTo(a.position) - pos().distanceTo(b.position));
    const target = logs[0];
    if (!target) { record('补足原木', 'skip', '附近没有更多原木'); break; }
    await actions.execute({ type: 'navigate', position: target.position, range: 2 }, { timeoutMs: 20_000 });
    const before = count('spruce_log');
    const dig = await actions.execute({ type: 'dig', position: target.position }, { timeoutMs: 25_000 });
    if (dig.status !== 'succeeded') { record('补足原木', false, { code: dig.error?.code }); break; }
    await actions.execute({ type: 'navigate', position: target.position, range: 1 }, { timeoutMs: 15_000 });
    let got = false;
    for (let i = 0; i < 12 && !got; i++) { await sleep(500); got = count('spruce_log') >= before + 1; }
    record('补足原木', got, { have: count('spruce_log') });
    if (!got) break;
  }
  if (count('spruce_log') < 3) { record('单批合成验证', 'skip', '原木不足 3'); await finish(0); }

  // 3. 核心假设验证：3 次独立单批合成木板，每次之间检查光标
  let allOk = true;
  for (let i = 0; i < 3; i++) allOk = (await singleCraft('spruce_planks', `木板 #${i + 1}`)) && allOk;
  record('单批路径稳定（3/3 且光标干净）', allOk, { planks: count('spruce_planks'), logs: count('spruce_log') });
  if (!allOk) await finish(1);

  // 4. 木棍 + 工作台（单批）
  if (!(await singleCraft('stick', '木棍'))) await finish(1);
  if (!(await singleCraft('crafting_table', '工作台'))) await finish(1);

  // 5. 放置工作台：这次核对 heldItem 身份与放置后的方块名
  await actions.execute({ type: 'equip', item: 'crafting_table', destination: 'hand' });
  const held = bot.heldItem?.name;
  record('放置前手持确为工作台', held === 'crafting_table', { held });
  const feet = pos().floored();
  let placed = null;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [0, 2], [-2, 0], [0, -2]]) {
    const reference = { x: feet.x + dx, y: feet.y - 1, z: feet.z + dz };
    const target = { x: reference.x, y: feet.y, z: reference.z };
    const below = q({ type: 'inspect_block', position: reference });
    const above = q({ type: 'inspect_block', position: target });
    if (below.data?.known && !['air', 'cave_air'].includes(below.data?.name) && above.data?.known && above.data?.name === 'air') {
      const place = await actions.execute({ type: 'place', reference, face: 'up' }, { timeoutMs: 15_000 });
      const after = q({ type: 'inspect_block', position: target });
      if (place.status === 'succeeded' && after.data?.name === 'crafting_table') {
        placed = target; record('放置工作台并核对身份', true, { position: target, block: after.data?.name }); break;
      }
      record('放置工作台并核对身份', false, { status: place.status, block: after.data?.name, code: place.error?.code });
    }
  }
  if (!placed) { record('放置工作台并核对身份', 'skip', '没有合适放置位'); await finish(1); }

  // 6. 工作台合成木镐（走 windowCraftingTable 路径，含 _syncWindow + closeWindow）
  if (!(await singleCraft('wooden_pickaxe', '木镐（工作台）', placed))) await finish(1);
  const windowClosed = bot.currentWindow === null;
  record('工作台合成后窗口已关闭', windowClosed, { window: bot.currentWindow?.type ?? null });

  // 7. 耐久观测
  await actions.execute({ type: 'equip', item: 'wooden_pickaxe', destination: 'hand' });
  const eye = pos().offset(0, bot.entity.height ?? 1.62, 0);
  const target = q({ type: 'find_blocks', names: ['grass_block', 'dirt', 'stone'], radius: 6, limit: 32 }).data.blocks
    .map(b => ({ ...b, dist: Math.hypot(eye.x - (b.position.x + 0.5), eye.y - (b.position.y + 0.5), eye.z - (b.position.z + 0.5)) }))
    .filter(b => b.dist <= 4.0 && b.position.y <= feet.y)
    .sort((a, b) => a.dist - b.dist)[0];
  if (!target) { record('耐久观测', 'skip', '没有可挖方块'); await finish(1); }
  const dig = await actions.execute({ type: 'dig', position: target.position }, { timeoutMs: 25_000 });
  record('木镐挖掘成功', dig.status === 'succeeded', { status: dig.status, code: dig.error?.code });
  const pick = q({ type: 'snapshot' }).data.inventory.find(i => i.name === 'wooden_pickaxe');
  record('毕业项：磨损工具 durabilityUsed 如实报告', Boolean(pick) && pick.durabilityUsed > 0 && pick.maxDurability > 0, { durabilityUsed: pick?.durabilityUsed, maxDurability: pick?.maxDurability });
  await finish(results.every(r => r.pass !== false) ? 0 : 1);
} catch (error) {
  record('意外异常', false, { message: error.message });
  await finish(1);
}