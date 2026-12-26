// 观测层补充检查：配方查询 + 制作证据 + 放置 + 工具耐久观测。
// 链条：挖 3 个原木 → 制作木板/木棍/工作台 → 放置工作台 → 制作木镐 → 挖 1 个方块 → 核对 durabilityUsed。
// 前置不满足（附近没有树等）时如实 SKIP。用法：node scripts/probe-craft-durability.mjs
import fs from 'node:fs';
import mineflayer from 'mineflayer';
import { MinecraftActions } from '../dist/src/index.js';

let protocolWarnings = 0;
const originalLog = console.log;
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
const watchdog = setTimeout(() => { originalLog('FAIL: 总超时 watchdog'); finish(1); }, 240_000);
async function finish(code) {
  clearTimeout(watchdog);
  const summary = { kind: 'craft_durability_probe', username: bot.username, protocolWarnings, health: bot.health ?? null,
    pass: results.filter(r => r.pass === true).length, fail: results.filter(r => r.pass === false).length,
    skip: results.filter(r => r.pass === 'skip').length, results };
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/craft-durability-probe.json', JSON.stringify(summary, null, 2));
  try { actions?.dispose(); } catch { /* released */ }
  bot.quit('probe finished');
  await sleep(500);
  originalLog(`\n总结: ${summary.pass} 通过 / ${summary.fail} 失败 / ${summary.skip} 跳过。结果已写入 logs/craft-durability-probe.json`);
  process.exit(code);
}
async function digAndCollect(position, label) {
  const before = count(label);
  const dig = await actions.execute({ type: 'dig', position }, { timeoutMs: 25_000 });
  if (dig.status !== 'succeeded') { record(`挖掘 ${label}`, false, { status: dig.status, code: dig.error?.code }); return false; }
  await actions.execute({ type: 'navigate', position, range: 1 }, { timeoutMs: 15_000 });
  let got = false;
  for (let i = 0; i < 12 && !got; i++) { await sleep(500); got = count(label) >= before + 1; }
  record(`挖掘并拾取 ${label}`, got, { before, after: count(label), evidence: dig.data?.evidence });
  return got;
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
  record('出生并连接', true, { position: pos(), health: bot.health });
  if (pos().distanceTo(bot.spawnPoint) < 18) {
    const t = { x: Math.floor(bot.spawnPoint.x) + 26, y: Math.floor(bot.spawnPoint.y), z: Math.floor(bot.spawnPoint.z) };
    await actions.execute({ type: 'navigate', position: t, range: 2 }, { timeoutMs: 25_000 });
  }

  // 1. 找树
  const logNames = ['oak_log', 'spruce_log', 'birch_log', 'dark_oak_log', 'jungle_log', 'acacia_log'];
  const logs = q({ type: 'find_blocks', names: logNames, radius: 32, limit: 32 }).data?.blocks ?? [];
  if (!logs.length) { record('附近 32 格里找到原木', 'skip', '没有树，链条中止'); await finish(0); }
  const base = logs.filter(b => b.position.y <= Math.floor(pos().y) + 1).sort((a, b) =>
    bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position))[0] ?? logs[0];
  const logName = base.name;
  const plankName = logName.replace('_log', '_planks');
  record('找到原木', true, { logName, position: base.position });
  const approach = await actions.execute({ type: 'navigate', position: base.position, range: 2 }, { timeoutMs: 25_000 });
  record('接近树干', approach.status === 'succeeded', { status: approach.status, code: approach.error?.code });
  if (approach.status !== 'succeeded') await finish(1);

  // 2. 挖 3 个原木（徒手，每个约 3 秒）并拾取
  for (let i = 0; i < 3; i++) {
    const target = { x: base.position.x, y: base.position.y + i, z: base.position.z };
    const block = q({ type: 'inspect_block', position: target });
    if (block.data?.name !== logName) { record(`第 ${i + 1} 个原木存在`, 'skip', { name: block.data?.name }); continue; }
    await digAndCollect(target, logName);
    if (bot.health < 8) { record('生命值过低，中止', false, { health: bot.health }); await finish(1); }
  }
  if (count(logName) < 3) { record('原木数量足够（3）', false, { have: count(logName) }); await finish(1); }
  record('原木数量足够（3）', true, { have: count(logName) });

  // 3. 配方查询（观测层只读入口）
  const recipes = q({ type: 'recipes', item: plankName });
  record('recipes 查询木板配方', recipes.status === 'succeeded' && Array.isArray(recipes.data) && recipes.data.length > 0, { count: recipes.data?.length });
  const lookup = q({ type: 'recipe_lookup', item: 'wooden_pickaxe', limit: 4 });
  const refOk = lookup.status === 'succeeded' && lookup.data?.recipes?.length > 0;
  record('recipe_lookup 带内容引用', refOk, { total: lookup.data?.total, serverRulesVerified: lookup.data?.serverRulesVerified });

  // 4. 制作：木板 ×3 批 → 木棍 → 工作台
  const craftPlanks = await actions.execute({ type: 'craft', item: plankName, repetitions: 3 }, { timeoutMs: 30_000 });
  record('制作木板（3 批）', craftPlanks.status === 'succeeded' && count(plankName) >= 12, { status: craftPlanks.status, evidence: craftPlanks.data?.evidence, planks: count(plankName), code: craftPlanks.error?.code });
  const craftSticks = await actions.execute({ type: 'craft', item: 'stick', repetitions: 1 }, { timeoutMs: 30_000 });
  record('制作木棍', craftSticks.status === 'succeeded' && count('stick') >= 4, { status: craftSticks.status, sticks: count('stick'), code: craftSticks.error?.code });
  const craftTable = await actions.execute({ type: 'craft', item: 'crafting_table', repetitions: 1 }, { timeoutMs: 30_000 });
  record('制作工作台', craftTable.status === 'succeeded' && count('crafting_table') >= 1, { status: craftTable.status, code: craftTable.error?.code });

  // 5. 放置工作台（ equip → place，检查客户端方块变化）
  const equip = await actions.execute({ type: 'equip', item: 'crafting_table', destination: 'hand' });
  record('装备工作台到主手', equip.status === 'succeeded', { status: equip.status, code: equip.error?.code });
  const feet = pos().floored();
  let placed = null;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [0, 2]]) {
    const reference = { x: feet.x + dx, y: feet.y - 1, z: feet.z + dz };
    const target = { x: reference.x, y: feet.y, z: reference.z };
    const below = q({ type: 'inspect_block', position: reference });
    const above = q({ type: 'inspect_block', position: target });
    if (below.data?.known && below.data?.name !== 'air' && above.data?.known && above.data?.name === 'air') {
      const place = await actions.execute({ type: 'place', reference, face: 'up' }, { timeoutMs: 15_000 });
      if (place.status === 'succeeded') { placed = target; record('放置工作台', true, { position: target, evidence: place.data?.evidence, block: place.data?.block }); break; }
      record('放置工作台', false, { status: place.status, code: place.error?.code });
    }
  }
  if (!placed) { record('放置工作台', 'skip', '周围没有合适的放置位'); await finish(1); }

  // 6. 用工作台制作木镐
  const craftPick = await actions.execute({ type: 'craft', item: 'wooden_pickaxe', repetitions: 1, table: placed }, { timeoutMs: 30_000 });
  record('工作台制作木镐', craftPick.status === 'succeeded' && count('wooden_pickaxe') >= 1, { status: craftPick.status, evidence: craftPick.data?.evidence, code: craftPick.error?.code });
  if (craftPick.status !== 'succeeded') await finish(1);

  // 7. 装备木镐挖 1 个方块，核对耐久观测
  await actions.execute({ type: 'equip', item: 'wooden_pickaxe', destination: 'hand' });
  const eye = pos().offset(0, bot.entity.height ?? 1.62, 0);
  const dirt = q({ type: 'find_blocks', names: ['grass_block', 'dirt', 'stone'], radius: 6, limit: 32 }).data.blocks
    .map(b => ({ ...b, dist: Math.hypot(eye.x - (b.position.x + 0.5), eye.y - (b.position.y + 0.5), eye.z - (b.position.z + 0.5)) }))
    .filter(b => b.dist <= 4.0 && b.position.y <= feet.y)
    .sort((a, b) => a.dist - b.dist)[0];
  if (!dirt) { record('耐久观测', 'skip', '没有可挖方块'); await finish(1); }
  const useDig = await actions.execute({ type: 'dig', position: dirt.position }, { timeoutMs: 25_000 });
  record('木镐挖掘成功', useDig.status === 'succeeded', { status: useDig.status, code: useDig.error?.code });
  const pick = q({ type: 'snapshot' }).data.inventory.find(i => i.name === 'wooden_pickaxe');
  record('毕业项：磨损工具 durabilityUsed 如实报告', Boolean(pick) && pick.durabilityUsed > 0 && pick.maxDurability > 0, { durabilityUsed: pick?.durabilityUsed, maxDurability: pick?.maxDurability });
  await finish(results.every(r => r.pass !== false) ? 0 : 1);
} catch (error) {
  record('意外异常', false, { message: error.message });
  await finish(1);
}