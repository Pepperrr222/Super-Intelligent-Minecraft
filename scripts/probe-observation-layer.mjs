// 观测与验证层实机完整检查：六维度 + 毕业考证据链。
// 写操作仅限：导航移动 + 在出生保护区外挖 1 个草方块（证据链必需）。
// 用法：node scripts/probe-observation-layer.mjs
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import mineflayer from 'mineflayer';
import { MinecraftActions } from '../dist/src/index.js';

let protocolWarnings = 0;
const originalLog = console.log;
console.log = (...args) => {
  if (typeof args[0] === 'string' && /^(PartialReadError:|Chunk size is )/u.test(args[0])) {
    protocolWarnings++; originalLog('WARN: 协议解码跳过数据包（上游 ArmorTrimMaterial 已知问题）。'); return;
  }
  originalLog(...args);
};

const config = fs.existsSync('.companion.local.json') ? JSON.parse(fs.readFileSync('.companion.local.json', 'utf8').replace(/^\uFEFF/u, '')) : {};
if ((process.env.MC_AUTH ?? config.auth ?? 'microsoft') !== 'offline') {
  console.log('SKIP: 仅用于已配置的离线测试服。'); process.exit(0);
}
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
const dirtCount = () => (actions.query({ type: 'snapshot' }).data?.inventory ?? [])
  .filter(i => i.name === 'dirt').reduce((n, i) => n + i.count, 0);
const expectCode = (fn, code) => { try { fn(); return { got: 'no-error' }; } catch (e) { return { got: e.code ?? e.message }; } };

const watchdog = setTimeout(() => { originalLog('FAIL: 总超时 watchdog'); finish(1); }, 180_000);
async function finish(code) {
  clearTimeout(watchdog);
  const summary = {
    kind: 'observation_layer_probe', username: bot.username, version: bot.version ?? null,
    protocolWarnings, health: bot.health ?? null, position: bot.entity?.position ?? null,
    pass: results.filter(r => r.pass === true).length,
    fail: results.filter(r => r.pass === false).length,
    skip: results.filter(r => r.pass === 'skip').length, results,
  };
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/observation-probe.json', JSON.stringify(summary, null, 2));
  try { actions?.dispose(); } catch { /* already released */ }
  bot.quit('probe finished');
  await sleep(500);
  originalLog(`\n总结: ${summary.pass} 通过 / ${summary.fail} 失败 / ${summary.skip} 跳过，协议告警 ${protocolWarnings} 次。结果已写入 logs/observation-probe.json`);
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
  record('出生并连接', true, { version: bot.version, position: pos(), spawnPoint: bot.spawnPoint });

  // ===== 维度 1：三值逻辑 unknown ≠ false =====
  const far = pos().floored().offset(1000, 0, 0);
  const farInspect = q({ type: 'inspect_block', position: far });
  record('感知外 inspect_block → known:false', farInspect.data?.known === false && farInspect.data?.reason === 'OUTSIDE_PERCEPTION', farInspect.data);
  const farVerify = q({ type: 'verify', condition: { kind: 'block_is', position: far, name: 'stone' } });
  record('感知外 block_is → unknown', farVerify.data?.value === 'unknown', farVerify.data);
  const ghostEntity = q({ type: 'verify', condition: { kind: 'entity_near', entityId: 999999, distance: 8 } });
  record('未观测实体 entity_near → unknown', ghostEntity.data?.value === 'unknown' && ghostEntity.data?.evidence === 'ENTITY_NOT_OBSERVED', ghostEntity.data);
  const dimTrue = q({ type: 'verify', condition: { kind: 'dimension_is', dimension: 'overworld' } });
  const dimFalse = q({ type: 'verify', condition: { kind: 'dimension_is', dimension: 'the_nether' } });
  record('dimension_is 真/假分明', dimTrue.data?.value === true && dimFalse.data?.value === false, { actualFormat: bot.game.dimension, overworld: dimTrue.data?.value, nether: dimFalse.data?.value });
  const health = q({ type: 'verify', condition: { kind: 'health_at_least', health: 1 } });
  record('health_at_least 带证据与观测值', health.data?.value === true && health.data?.evidence === 'client_health' && health.data?.observed === bot.health, health.data);

  // ===== 维度 2：证据与观测值一致性 =====
  const dirt0 = dirtCount();
  const invVerify = q({ type: 'verify', condition: { kind: 'inventory_at_least', item: 'dirt', count: 1 } });
  record('inventory_at_least 与快照计数一致', invVerify.data?.observed === dirt0 && invVerify.data?.value === (dirt0 >= 1), { observed: invVerify.data?.observed, snapshotCount: dirt0, value: invVerify.data?.value });

  // ===== 维度 3：快照准确性 =====
  const snap = q({ type: 'snapshot', radius: 16 }).data;
  const samePos = snap.position.x === bot.entity.position.x && snap.position.y === bot.entity.position.y && snap.position.z === bot.entity.position.z;
  record('快照位置/生命/饥饿与客户端一致', samePos && snap.health === bot.health && snap.food === bot.food, { health: snap.health, food: snap.food });
  record('装备槽独立报告（5 槽）', Array.isArray(snap.equipment) && snap.equipment.length === 5 && JSON.stringify(snap.equipment.map(e => e.slot)) === JSON.stringify([5, 6, 7, 8, 45]), snap.equipment.map(e => e.slot));
  record('手持与窗口状态报告', snap.heldItem === null && snap.window?.open === false, { heldItem: snap.heldItem, window: snap.window });
  const distances = snap.entities.map(e => bot.entity.position.distanceTo(e.position));
  const sorted = distances.every((d, i) => i === 0 || d >= distances[i - 1] - 0.001);
  record('实体按距离排序且截断显式标注', sorted && typeof snap.entitiesTruncated === 'boolean', { count: snap.entities.length, truncated: snap.entitiesTruncated });
  record('感知半径封顶 32', snap.perceptionRadius <= 32, { perceptionRadius: snap.perceptionRadius });
  record('背包条目带 64 位指纹', snap.inventory.every(i => typeof i.fingerprint === 'string' && i.fingerprint.length === 64), { items: snap.inventory.length });

  // ===== 维度 4：感知边界 =====
  const unknownBlock = q({ type: 'find_blocks', names: ['unobtainium_block'], radius: 8 });
  record('未知方块名 → invalid', unknownBlock.status === 'invalid' && String(unknownBlock.error).includes('UNKNOWN_BLOCK'), { status: unknownBlock.status });
  const tooFar = q({ type: 'find_blocks', names: ['stone'], radius: 100 });
  record('超界半径 → schema 拒绝', tooFar.status === 'invalid', { status: tooFar.status });
  const blocks = q({ type: 'find_blocks', names: ['grass_block', 'dirt', 'stone'], radius: 8, limit: 16 });
  const allKnown = blocks.data?.blocks?.every(b => b.known === true && bot.entity.position.distanceTo(b.position) <= 8.01);
  record('find_blocks 只报告已加载范围内方块', blocks.status === 'succeeded' && blocks.data?.scope === 'loaded_client_chunks' && blocks.data?.completeWorldSearch === false && allKnown, { count: blocks.data?.blocks?.length, scope: blocks.data?.scope });

  // ===== 维度 5：引用生命周期 =====
  const observed = q({ type: 'observe_targets', blockNames: ['grass_block', 'dirt', 'stone'], radius: 8, limit: 8 });
  const r1 = observed.data?.targets?.[0]?.ref;
  if (!r1) { record('取得方块引用', false, observed); await finish(1); }
  const resolved = actions.observations.targets.resolve(r1, ['block']);
  record('引用可解析', resolved.position !== undefined, { name: resolved.name });
  const again = q({ type: 'observe_targets', blockNames: ['grass_block', 'dirt', 'stone'], radius: 8, limit: 8 });
  const reused = again.data.targets.find(t => t.position.x === resolved.position.x && t.position.y === resolved.position.y && t.position.z === resolved.position.z);
  record('重复观察复用引用且不续期', reused?.ref === r1 && reused?.expiresAt === observed.data.targets[0].expiresAt, { sameRef: reused?.ref === r1, sameExpiry: reused?.expiresAt === observed.data.targets[0].expiresAt });
  record('错误种类 → TARGET_KIND_MISMATCH', expectCode(() => actions.observations.targets.resolve(r1, ['entity']), 'TARGET_KIND_MISMATCH').got === 'TARGET_KIND_MISMATCH');
  record('陌生引用 → UNKNOWN_TARGET_REF', expectCode(() => actions.observations.targets.resolve(randomUUID(), ['block']), 'UNKNOWN_TARGET_REF').got === 'UNKNOWN_TARGET_REF');
  const dup = expectCode(() => actions.observations.validateTargets([{ type: 'dig', targetRef: r1 }, { type: 'dig', targetRef: r1 }]), 'DUPLICATE_DIG_TARGET');
  record('同批重复 dig → DUPLICATE_DIG_TARGET', String(dup.got).includes('DUPLICATE_DIG_TARGET'), dup);
  const mob = snap.entities.find(e => e.entityKind === 'mob' || e.entityKind === 'player');
  if (mob) {
    const mobRef = q({ type: 'observe_targets', entityKinds: [mob.entityKind], radius: 16, limit: 8 }).data.targets.find(t => t.name === mob.name);
    record('实体引用可解析', mobRef ? actions.observations.targets.resolve(mobRef.ref, ['entity']).entityId !== undefined : false, { name: mob.name });
  } else record('实体引用检查', 'skip', '附近没有实体');
  originalLog('…等待 31 秒验证引用过期（真实 TTL，不用假时钟）…');
  await sleep(31_000);
  record('31 秒后 → EXPIRED_TARGET_REF', expectCode(() => actions.observations.targets.resolve(r1, ['block']), 'EXPIRED_TARGET_REF').got === 'EXPIRED_TARGET_REF');

  // ===== 维度 6：只读与并发 =====
  const near = pos().floored();
  const navPromise = actions.execute({ type: 'navigate', position: { x: near.x + 8, y: near.y, z: near.z + 8 }, range: 1 }, { timeoutMs: 15_000 });
  const duringBusy = actions.busy;
  const s1 = q({ type: 'snapshot' }), v1 = q({ type: 'verify', condition: { kind: 'health_at_least', health: 1 } }), f1 = q({ type: 'find_blocks', names: ['dirt'], radius: 8 });
  record('动作执行中查询不占租约', duringBusy && s1.status === 'succeeded' && v1.status === 'succeeded' && f1.status === 'succeeded', { busy: duringBusy });
  const navResult = await navPromise;
  record('并发期间的导航本身完成', navResult.status === 'succeeded', { status: navResult.status, code: navResult.error?.code });

  // ===== 毕业考：挖方块 → 中间状态 → 拾取 → 背包增量 =====
  const spawn = bot.spawnPoint;
  let outside = false;
  for (const [dx, dz] of [[26, 0], [0, 26], [-26, 0], [0, -26], [20, 20]]) {
    const target = { x: Math.floor(spawn.x) + dx, y: Math.floor(spawn.y), z: Math.floor(spawn.z) + dz };
    const nav = await actions.execute({ type: 'navigate', position: target, range: 2 }, { timeoutMs: 25_000 });
    if (nav.status === 'succeeded' && pos().distanceTo(spawn) > 17) { outside = true; break; }
  }
  record('离开出生保护区（>17 格）', outside, { distanceFromSpawn: Number(pos().distanceTo(spawn).toFixed(1)), health: bot.health });
  if (!outside || bot.health < 10) { record('毕业考证据链', 'skip', outside ? '生命值过低，中止' : '无法离开保护区'); await finish(1); }

  const before = dirtCount();
  // 实际挖掘判定是“眼高到方块中心 ≤4.5”，按同一口径选目标，留 0.5 格余量。
  const eye = bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0);
  const candidates = q({ type: 'find_blocks', names: ['grass_block', 'dirt'], radius: 6, limit: 32 }).data.blocks
    .map(b => ({ ...b, dist: Math.hypot(eye.x - (b.position.x + 0.5), eye.y - (b.position.y + 0.5), eye.z - (b.position.z + 0.5)) }))
    .filter(b => b.dist >= 2 && b.dist <= 4.0 && b.position.y <= Math.floor(bot.entity.position.y))
    .sort((a, b) => b.dist - a.dist);
  const target = candidates[0];
  if (!target) { record('毕业考证据链', false, '附近没有可挖且距离合适的方块'); await finish(1); }
  const inspected = q({ type: 'inspect_block', position: target.position });
  const digRef = inspected.data?.ref;
  record('挖前 inspect_block 带引用', inspected.data?.known === true && typeof digRef === 'string', { name: inspected.data?.name, dist: Number(target.dist.toFixed(2)) });
  const dig = await actions.execute({ type: 'operate', operation: { type: 'dig', targetRef: digRef } }, { timeoutMs: 20_000 });
  record('operate dig 成功且声明未拾取', dig.status === 'succeeded' && dig.data?.evidence === 'client_block_changed' && dig.data?.dropsCollected === false, { status: dig.status, evidence: dig.data?.evidence, dropsCollected: dig.data?.dropsCollected, code: dig.error?.code });
  const after = q({ type: 'inspect_block', position: target.position });
  const airVerify = q({ type: 'verify', condition: { kind: 'block_is', position: target.position, name: 'air' } });
  record('挖后原位置变为空气', after.data?.name === 'air' && airVerify.data?.value === true, { name: after.data?.name });
  record('被挖方块引用 → STALE_TARGET_REF', expectCode(() => actions.observations.targets.resolve(digRef, ['block']), 'STALE_TARGET_REF').got === 'STALE_TARGET_REF');
  const midCount = dirtCount();
  const midVerify = q({ type: 'verify', condition: { kind: 'inventory_at_least', item: 'dirt', count: before + 1 } });
  record('中间状态如实报告（挖掉≠捡到）', midVerify.data?.observed === midCount, { immediatelyAfterDig: midCount, before, verifyValue: midVerify.data?.value });
  let pickedUp = midCount >= before + 1;
  if (!pickedUp) {
    // 掉落物实体生成有延迟，重试查询；同时用快照诊断实体是否可见、物品身份是否解码。
    let drop;
    for (let i = 0; i < 6 && !drop; i++) {
      await sleep(400);
      drop = q({ type: 'observe_targets', itemNames: ['dirt'], radius: 8, limit: 8 }).data?.targets?.[0];
    }
    const rawItems = q({ type: 'snapshot', radius: 8 }).data.entities.filter(e => e.name === 'item')
      .map(e => ({ name: e.name, droppedItem: e.droppedItem, position: e.position }));
    record('掉落物按物品内容可查询', Boolean(drop), { found: Boolean(drop), rawItemEntities: rawItems });
    const destination = drop ? drop.position : target.position;
    const approach = await actions.execute({ type: 'navigate', position: { x: Math.floor(destination.x), y: Math.floor(destination.y), z: Math.floor(destination.z) }, range: 1 }, { timeoutMs: 15_000 });
    record('导航接近掉落物/挖洞点', approach.status === 'succeeded', { status: approach.status, code: approach.error?.code });
    for (let i = 0; i < 12 && !pickedUp; i++) { await sleep(500); pickedUp = dirtCount() >= before + 1; }
    if (!pickedUp) {
      await actions.execute({ type: 'navigate', position: { x: Math.floor(destination.x), y: Math.floor(destination.y), z: Math.floor(destination.z) }, range: 0 }, { timeoutMs: 10_000 });
      for (let i = 0; i < 8 && !pickedUp; i++) { await sleep(500); pickedUp = dirtCount() >= before + 1; }
    }
  } else record('掉落物查询', 'skip', '挖掘后立刻拾取，无中间掉落物可查');
  const finalVerify = q({ type: 'verify', condition: { kind: 'inventory_at_least', item: 'dirt', count: before + 1 } });
  record('毕业考：拾取后背包增量验收', pickedUp && finalVerify.data?.value === true && finalVerify.data?.observed >= before + 1, { before, final: finalVerify.data?.observed, value: finalVerify.data?.value });

  // ===== 收尾：释放后只读入口 =====
  actions.dispose();
  const afterDispose = actions.query({ type: 'snapshot' });
  record('dispose 后查询 → not_ready', afterDispose.status === 'not_ready', { status: afterDispose.status });
  await finish(results.every(r => r.pass !== false) ? 0 : 1);
} catch (error) {
  record('意外异常', false, { message: error.message, stack: String(error.stack).split('\n')[1] });
  await finish(1);
}