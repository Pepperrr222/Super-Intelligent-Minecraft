// 隔离实验：CompanionRuntime + survival:false（反射禁用）+ 导航后不等区块 + sneak，
// 观察 oxygen 是否下降。用于判定反射探针里的缺氧是真实溺水还是客户端区块未加载的预测假象。
// 用法：node scripts/probe-survival-isolate.mjs
import fs from 'node:fs';
import mineflayer from 'mineflayer';
import { CompanionRuntime } from '../dist/src/index.js';
const originalLog = console.log;
console.log = (...a) => { if (typeof a[0] === 'string' && /^(PartialReadError:|Chunk size is )/u.test(a[0])) return; originalLog(...a); };
const log = (...a) => originalLog(...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const config = fs.existsSync('.companion.local.json') ? JSON.parse(fs.readFileSync('.companion.local.json', 'utf8').replace(/^\uFEFF/u, '')) : {};
if ((process.env.MC_AUTH ?? config.auth) !== 'offline') { log('SKIP'); process.exit(0); }
const bot = mineflayer.createBot({ host: config.host ?? '127.0.0.1', port: Number(config.port ?? 25565),
  username: 'SIMIsolate', auth: 'offline', version: config.version ?? '1.21.1', logErrors: false });
let runtime;
const watchdog = setTimeout(() => { log('TIMEOUT'); finish(1); }, 70_000);
const v = tag => { const o = { tag, oxygen: bot.oxygenLevel ?? null, health: bot.health, isInWater: bot.entity?.isInWater ?? null,
  y: +bot.entity.position.y.toFixed(2), x: +bot.entity.position.x.toFixed(2), z: +bot.entity.position.z.toFixed(2),
  head: bot.blockAt(bot.entity.position.offset(0, 1.6, 0))?.name ?? 'null' }; log(JSON.stringify(o)); return o; };
async function finish(code) { clearTimeout(watchdog); try { bot.setControlState('sneak', false); } catch {} try { runtime?.stop(); } catch {} bot.quit('isolate done'); await sleep(400); process.exit(code); }
try {
  await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('SPAWN_TIMEOUT')), 15_000);
    const d = e => { clearTimeout(t); e ? rej(e) : res(); };
    bot.once('spawn', () => d()); bot.once('error', e => d(new Error(e.code ?? 'ERR'))); bot.once('kicked', () => d(new Error('KICKED'))); bot.once('end', () => d(new Error('END'))); });
  await Promise.race([bot.waitForChunksToLoad(), sleep(6000)]);
  runtime = new CompanionRuntime(bot, { owners: ['Doctor_Pepper'], agent: { survival: false } });
  runtime.start();
  v('baseline');
  const nav = await runtime.actions.execute({ type: 'navigate', position: { x: -13, y: 68, z: 30 }, range: 0.5 }, { timeoutMs: 40_000 });
  log('navigate: ' + JSON.stringify({ status: nav.status, code: nav.error?.code }));
  // 故意不等区块（复现反射探针条件）
  v('after-nav-no-chunk-wait');
  log('=== sneak 8s（反射禁用，不等区块）===');
  bot.setControlState('sneak', true);
  const samples = [];
  for (let i = 0; i < 16; i++) { await sleep(500); samples.push(v('sneak')); if ((bot.oxygenLevel ?? 20) <= 1) { log('oxygen<=1 停止'); break; } }
  bot.setControlState('sneak', false);
  // 现在等区块，看真实位置/含水
  await Promise.race([bot.waitForChunksToLoad(), sleep(6000)]); await sleep(800);
  v('after-chunk-wait');
  const wq = runtime.actions.query({ type: 'find_blocks', names: ['water'], radius: 12, limit: 30 });
  log('water radius12: ' + JSON.stringify((wq.data?.blocks ?? []).map(b => b.position)));
  fs.mkdirSync('logs', { recursive: true });
  fs.writeFileSync('logs/survival-isolate.json', JSON.stringify({ samples }, null, 2));
  await finish(0);
} catch (e) { log('FAIL: ' + (e?.message ?? e)); await finish(1); }