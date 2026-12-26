// 纯观测（不开反射）：确认 bot 在 (-13,68,30) 是否真在水下，sneak 时 oxygen/health 的原始变化。
// 用于解决"isInWater=false 但 oxygen 下降"的异常。只读 + sneak 控制，不做世界写操作。
// 用法：node scripts/probe-survival-water-check.mjs
import fs from 'node:fs';
import mineflayer from 'mineflayer';
import { MinecraftActions } from '../dist/src/index.js';

const originalLog = console.log;
console.log = (...a) => { if (typeof a[0] === 'string' && /^(PartialReadError:|Chunk size is )/u.test(a[0])) return; originalLog(...a); };
const log = (...a) => originalLog(...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const config = fs.existsSync('.companion.local.json') ? JSON.parse(fs.readFileSync('.companion.local.json', 'utf8').replace(/^\uFEFF/u, '')) : {};
if ((process.env.MC_AUTH ?? config.auth) !== 'offline') { log('SKIP'); process.exit(0); }
const bot = mineflayer.createBot({ host: config.host ?? '127.0.0.1', port: Number(config.port ?? 25565),
  username: 'SIMWaterCheck', auth: 'offline', version: config.version ?? '1.21.1', logErrors: false });

let actions;
const watchdog = setTimeout(() => { log('TIMEOUT'); finish(1); }, 70_000);
function cube() {
  const p = bot.entity.position.floored(); const out = [];
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 2; dy++) for (let dz = -1; dz <= 1; dz++) {
    const b = bot.blockAt(p.offset(dx, dy, dz));
    if (b && b.name !== 'air') out.push({ d: [dx, dy, dz], name: b.name });
  }
  return out;
}
function vitals(tag) {
  const v = { tag, oxygen: bot.oxygenLevel ?? null, health: bot.health, isInWater: bot.entity?.isInWater ?? null,
    y: +bot.entity.position.y.toFixed(2), head: bot.blockAt(bot.entity.position.offset(0, 1.6, 0))?.name ?? 'null',
    feet: bot.blockAt(bot.entity.position.offset(0, 0.1, 0))?.name ?? 'null' };
  log(JSON.stringify(v)); return v;
}
async function finish(code) {
  clearTimeout(watchdog);
  try { bot.setControlState('sneak', false); } catch {}
  try { actions?.dispose(); } catch {}
  bot.quit('water check done'); await sleep(400); process.exit(code);
}
try {
  await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('SPAWN_TIMEOUT')), 15_000);
    const d = e => { clearTimeout(t); e ? rej(e) : res(); };
    bot.once('spawn', () => d()); bot.once('error', e => d(new Error(e.code ?? 'ERR'))); bot.once('kicked', () => d(new Error('KICKED'))); bot.once('end', () => d(new Error('END'))); });
  await Promise.race([bot.waitForChunksToLoad(), sleep(8000)]);
  actions = new MinecraftActions(bot);
  log('=== baseline ==='); vitals('baseline'); log('cube: ' + JSON.stringify(cube()));
  const nav = await actions.execute({ type: 'navigate', position: { x: -13, y: 68, z: 30 }, range: 0.5 }, { timeoutMs: 40_000 });
  log('navigate: ' + JSON.stringify({ status: nav.status, code: nav.error?.code }));
  await Promise.race([bot.waitForChunksToLoad(), sleep(6000)]);
  await sleep(1000);
  log('=== after navigate (chunks loaded) ==='); vitals('after-nav'); log('cube: ' + JSON.stringify(cube()));
  const wq = actions.query({ type: 'find_blocks', names: ['water'], radius: 10, limit: 30 });
  log('water blocks (all Y, radius 10): ' + JSON.stringify((wq.data?.blocks ?? []).map(b => b.position)));
  log('=== sneak 8s 观测原始 oxygen/health ===');
  bot.setControlState('sneak', true);
  const samples = [];
  for (let i = 0; i < 16; i++) { await sleep(500); const v = vitals('sneak'); samples.push(v); if (bot.health < 20) { log('!! health 下降，停止 sneak'); break; } if ((bot.oxygenLevel ?? 20) <= 1) { log('!! oxygen<=1，停止 sneak 防溺毙'); break; } }
  bot.setControlState('sneak', false);
  await sleep(1500); vitals('after-release');
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/survival-water-check.json', JSON.stringify({ samples }, null, 2));
  await finish(0);
} catch (e) { log('FAIL: ' + (e?.message ?? e)); await finish(1); }