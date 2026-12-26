// 生存反射实机侦察：连接本地离线测试服，报告出生点地形/水/岩浆/health/food/oxygen/背包/敌对实体，
// 用于决定非 op bot 能安全诱导哪种真实生存条件。只读，不做任何世界写操作。
// 用法：node scripts/probe-survival-recon.mjs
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
if (auth !== 'offline') { console.log('SKIP: 仅用于已配置的离线测试服。'); process.exit(0); }
const bot = mineflayer.createBot({
  host: process.env.MC_HOST ?? config.host ?? '127.0.0.1',
  port: Number(process.env.MC_PORT ?? config.port ?? 25565),
  username: process.env.MC_USERNAME ?? 'SIMSurvival',
  auth: 'offline', version: process.env.MC_VERSION ?? config.version ?? '1.21.1', logErrors: false,
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
const watchdog = setTimeout(() => { originalLog('FAIL: 总超时 watchdog'); finish(1); }, 60_000);
let actions;
async function finish(code) {
  clearTimeout(watchdog);
  try { actions?.dispose(); } catch { /* released */ }
  bot.quit('recon finished');
  await sleep(400);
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

  const snap = actions.query({ type: 'snapshot', radius: 16 });
  const d = snap.data ?? {};
  const p = bot.entity.position;
  const report = {
    kind: 'survival_recon', username: bot.username, version: bot.version ?? null, protocolWarnings,
    position: { x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2) },
    health: d.health, food: d.food, oxygen: d.oxygen, gameMode: d.gameMode, dimension: d.dimension, onGround: d.onGround,
    blockBelow: null, water: [], lava: [], foodItems: [], hostiles: [],
  };

  const below = bot.blockAt(p.offset(0, -1, 0));
  report.blockBelow = below ? { name: below.name, y: below.position.y } : null;

  for (const [key, names] of [['water', ['water']], ['lava', ['lava']]]) {
    const q = actions.query({ type: 'find_blocks', names, radius: 32, limit: 12 });
    report[key] = (q.data?.blocks ?? []).map(b => ({ name: b.name, position: b.position, distance: b.distance != null ? +Number(b.distance).toFixed(1) : null }));
  }

  report.foodItems = (d.inventory ?? []).filter(i => i.food).map(i => ({ name: i.name, count: i.count, foodPoints: i.foodPoints }));
  report.hostiles = (d.entities ?? []).filter(e => e.type === 'hostile' || /zombie|skeleton|creeper|spider|husk|drowned|phantom/i.test(e.name ?? '')).map(e => ({ name: e.name, type: e.type, position: e.position }));

  // 垂直扫描出生点附近，看是否有天然深坑/水体可诱导窒息或坠落。
  const column = [];
  for (let dy = 3; dy >= -6; dy--) {
    const b = bot.blockAt(p.offset(0, dy, 0));
    column.push({ dy, name: b?.name ?? 'unknown' });
  }
  report.verticalColumn = column;

  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/survival-recon.json', JSON.stringify(report, null, 2));
  originalLog('RECON: ' + JSON.stringify(report, null, 2));
  await finish(0);
} catch (error) {
  originalLog('FAIL: 侦察异常 — ' + (error?.message ?? String(error)));
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/survival-recon.json', JSON.stringify({ kind: 'survival_recon', error: error?.message ?? String(error) }, null, 2));
  await finish(1);
}