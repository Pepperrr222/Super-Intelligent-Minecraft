// SIM V4.1 实机端到端探针：真实 NeoForge 1.21.1 + Farmer's Delight 1.3.4 + SIM-Bridge + 真实 DeepSeek。
// 验证 L1(模组配方问答不幻觉) / L2(开箱取模组材料+工作台合成烤鸡+交付) / L3(真实厨锅煮番茄酱) / L4(真实切菜板切生牛肉)。
// 独立测试服 25566 / 25576 / 4320，需设置 RCON_PASSWORD，重置出生点附近 17×17 测试区域。
// 运行：node scripts/probe-v41-fd-live.mjs
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import mineflayer from 'mineflayer';
import {
  CompanionRuntime,
  MemoryAgentStore,
  attachNeoForgeProtocolCompat,
  loadCompanionPersona,
} from '../dist/src/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { loadLlmFromSecrets } from '../dist/src/llm.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/v41-fd-live', runId);
fs.mkdirSync(outDir, { recursive: true });

// This probe resets a dedicated test arena. Never inherit the companion's server settings.
const MC_HOST = '127.0.0.1';
const MC_PORT = 25566;
const RCON_PORT = 25576;
const RCON_PASSWORD = process.env.RCON_PASSWORD;
if (!RCON_PASSWORD) throw new Error('Set RCON_PASSWORD for the isolated probe server');
const BRIDGE_URL = 'ws://127.0.0.1:4320';
const BOT_NAME = 'SIMV41Bot';
const PLAYER_NAME = 'SIMV41Player';
const MC_VERSION = '1.21.1';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const settledStatus = status => ['completed', 'failed', 'cancelled', 'blocked', 'paused', 'waiting_player'].includes(status);

function waitUntil(pred, timeoutMs, pollMs = 150) {
  return new Promise(resolve => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      let ok = false;
      try { ok = Boolean(pred()); } catch { ok = false; }
      if (ok) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(tick, pollMs);
    };
    tick();
  });
}

class RconClient {
  constructor(host, port, password) {
    this.host = host;
    this.port = port;
    this.password = password;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.authPending = null;
    this.tail = Promise.resolve();
  }
  sendPacket(id, type, body) {
    const bodyBuf = Buffer.from(body, 'utf8');
    const length = 4 + 4 + bodyBuf.length + 2;
    const packet = Buffer.alloc(4 + length);
    packet.writeInt32LE(length, 0);
    packet.writeInt32LE(id, 4);
    packet.writeInt32LE(type, 8);
    bodyBuf.copy(packet, 12);
    packet.writeUInt16LE(0, 12 + bodyBuf.length);
    this.socket.write(packet);
  }
  handleData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readInt32LE(0);
      if (this.buffer.length < 4 + length) return;
      const packet = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      const id = packet.readInt32LE(0);
      const type = packet.readInt32LE(4);
      const body = packet.subarray(8, Math.max(8, packet.length - 2)).toString('utf8');
      if (this.authPending && type === 2) {
        const pending = this.authPending;
        this.authPending = null;
        clearTimeout(pending.timer);
        if (id === -1) pending.reject(new Error('RCON_AUTH_FAILED'));
        else pending.resolve(body);
        continue;
      }
      const pending = this.pending.get(id);
      if (pending) {
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.resolve(body);
      }
    }
  }
  async connect() {
    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.on('data', chunk => this.handleData(chunk));
        resolve();
      });
    });
    const id = this.nextId++;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('RCON_AUTH_TIMEOUT')), 8000);
      this.authPending = { resolve, reject, timer };
      this.sendPacket(id, 3, this.password);
    });
  }
  command(cmd) {
    const run = async () => {
      const id = this.nextId++;
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`RCON_TIMEOUT: ${cmd}`)); }, 10000);
        this.pending.set(id, { resolve, reject, timer });
        this.sendPacket(id, 2, cmd);
      });
    };
    const next = this.tail.then(run, run);
    this.tail = next.then(() => {}, () => {});
    return next;
  }
  close() {
    try { this.socket?.destroy(); } catch {}
  }
}

async function spawnBot(username) {
  return await new Promise((resolve, reject) => {
    const bot = mineflayer.createBot({
      ...protocolCompatibility(MC_VERSION),
      host: MC_HOST,
      port: MC_PORT,
      username,
      auth: 'offline',
      version: MC_VERSION,
    });
    attachNeoForgeProtocolCompat(bot);
    const timer = setTimeout(() => { bot.quit(); reject(new Error(`SPAWN_TIMEOUT: ${username}`)); }, 25000);
    bot.once('spawn', () => { clearTimeout(timer); resolve(bot); });
    bot.once('kicked', reason => { clearTimeout(timer); reject(new Error(`KICKED ${username}: ${JSON.stringify(reason)}`)); });
    bot.once('error', err => { clearTimeout(timer); reject(err); });
  });
}

function countItem(bot, name) {
  return bot.inventory.items().filter(i => i.name === name).reduce((s, i) => s + i.count, 0);
}

const llmSetup = loadLlmFromSecrets();
if (!llmSetup) throw new Error('NO_LLM_CONFIGURED');
const promptHash = loadPromptApproval();
if (promptHash !== brainPromptManifest().hash) throw new Error('PROMPT_REVIEW_REQUIRED');

const rcon = new RconClient(MC_HOST, RCON_PORT, RCON_PASSWORD);
let playerBot, companionBot;
const baseX = 0, baseZ = 0, baseY = -60;

async function resetArena() {
  await rcon.command(`fill ${baseX - 8} ${baseY - 1} ${baseZ - 8} ${baseX + 8} ${baseY - 1} ${baseZ + 8} minecraft:stone`);
  await rcon.command(`fill ${baseX - 8} ${baseY} ${baseZ - 8} ${baseX + 8} ${baseY + 5} ${baseZ + 8} minecraft:air`);
  await rcon.command(`kill @e[type=minecraft:item,x=0,y=${baseY},z=0,distance=..10]`);
  await rcon.command(`clear ${BOT_NAME}`);
  await rcon.command(`clear ${PLAYER_NAME}`);
  await rcon.command(`tp ${BOT_NAME} ${baseX + 0.5} ${baseY} ${baseZ + 0.5}`);
  await rcon.command(`tp ${PLAYER_NAME} ${baseX + 0.5} ${baseY} ${baseZ + 3.5}`);
  await rcon.command(`effect give ${BOT_NAME} minecraft:saturation 30 5 true`);
  await rcon.command(`effect give ${BOT_NAME} minecraft:instant_health 1 5 true`);
  await sleep(800);
}

async function runScenario(id, setupFn, playerMessage, verifyFn, timeoutMs = 140000) {
  console.log(`\n========== [${id}] START ==========`);
  await resetArena();
  await setupFn();
  await sleep(600);

  const diagFile = path.join(outDir, `${id}.diagnostics.jsonl`);
  const diagnostics = new DiagnosticBus({ file: diagFile });
  const replies = [];
  const toolCalls = [];
  const errors = [];
  const actions = [];
  const origEmit = diagnostics.emit.bind(diagnostics);
  diagnostics.emit = (stage, state, label, data, durationMs) => {
    const ev = origEmit(stage, state, label, data, durationMs);
    if (stage === 'action' && data?.status === 'succeeded') actions.push(data.data);
    if (stage === 'reply' && data?.text) {
      replies.push(data.text);
      console.log(`  [${id}] BOT REPLY: ${data.text}`);
    }
    if (stage === 'model' && state === 'ok' && label === 'V2 decision 输出') {
      try {
        const parsed = JSON.parse(data.text);
        toolCalls.push({ kind: parsed.kind, skill: parsed.invocation?.id ?? parsed.firstStep?.invocation?.id, query: parsed.query?.type, op: parsed.operations?.[0]?.type });
        console.log(`  [${id}] DECISION: kind=${parsed.kind} ${parsed.invocation?.id ?? parsed.query?.type ?? parsed.operations?.map(o => o.type).join(',') ?? ''}`);
      } catch {}
    }
    if (state === 'error' || state === 'blocked' || state === 'failed') {
      errors.push({ stage, state, label, data: JSON.stringify(data ?? '').slice(0, 300) });
    }
    return ev;
  };

  const store = new MemoryAgentStore();
  const knowledgeScope = `probe-${runId}-${id}`;
  if (id === 'L2c_resume') {
    // Synthetic paused state, real chat, model, chest, workstation and recipient.
    const state = store.load(), at = Date.now();
    const item = 'farmersdelight:roast_chicken_block';
    const texts = ['我想要的是农夫乐事的烤鸡', '材料在箱子里，厨锅摆好了', '厨锅就在你前面'];
    const criteria = [
      { id: 'c1', text: '获得至少 1 份农夫乐事的烤鸡', checks: [{ kind: 'inventory_at_least', item, count: 1 }] },
      { id: 'c2', text: '把烤鸡交给玩家', checks: [{ kind: 'delivered_to_player', item, count: 1, player: PLAYER_NAME }] },
    ];
    state.recent = texts.map(text => ({ text, at, player: PLAYER_NAME }));
    state.resources = { containers: [{ scope: knowledgeScope, id: 'probe-chest', dimension: companionBot.game.dimension,
      positions: [{ x: baseX + 2, y: baseY, z: baseZ }], block: 'chest', observedAt: at - 1000, status: 'invalidated', slots: [] }] };
    state.goal = {
      id: 'paused-roast', owner: PLAYER_NAME, revision: 1, originalRequest: texts[0],
      messages: texts.map((text, n) => ({ id: 'msg-' + n, at, text })),
      objective: `为玩家 ${PLAYER_NAME} 制作并交付一份农夫乐事的烤鸡。材料在身旁箱子里，玩家说厨锅就在前面，优先检查 (2,-60,0) 的箱子。`,
      criteria, assumptions: [], remaining: criteria.map(c => c.text), status: 'paused',
      createdAt: at, deadline: at + timeoutMs, budget: { calls: 30, operations: 120, activeMs: timeoutMs },
      noProgress: 9, readOnlySteps: 9, lastState: '',
    };
    store.save(state);
  }
  const runtime = new CompanionRuntime(companionBot, {
    modBridge: { url: BRIDGE_URL, timeoutMs: 12000 },
    owners: [PLAYER_NAME],
    diagnostics,
    knowledgeScope,
    llm: llmSetup.client,
    agent: {
      store,
      persona: loadCompanionPersona({ botName: BOT_NAME }),
      approvedPromptHash: promptHash,
      maxCalls: 30,
      maxOperations: 120,
      activeMs: timeoutMs,
      continuationAudit: true,
      maxContinuationAudits: 2,
    },
  });

  let stopRuntime;
  try {
    await runtime.ready;
    stopRuntime = runtime.start();
    await sleep(500);

    const startedAt = Date.now();
    playerBot.chat(playerMessage);
    console.log(`  [${id}] PLAYER CHAT: ${playerMessage}`);

    let settled = false;
    if (id === 'L1_recipe_qa') {
      settled = await waitUntil(() => replies.length > 0 && !runtime.interaction.hasActiveWork, timeoutMs);
    } else {
      settled = await waitUntil(() => {
        const g = runtime.interaction.snapshot.goal;
        return Boolean(g && (id !== 'L2c_resume' || g.revision > 1) && settledStatus(g.status) && !runtime.interaction.hasActiveWork);
      }, timeoutMs);
    }

    await sleep(600);
    const { goal, events } = runtime.interaction.snapshot;
    const completedSkills = events.filter(e => e.kind === 'batch').flatMap(e => e.data?.stepResults ?? [])
      .filter(step => step.status === 'ok').map(step => step.data?.skillId).filter(Boolean);
    const check = await verifyFn({ goal, actions, replies, completedSkills });

    const result = {
      id,
      passed: settled && check.passed,
      detail: check.detail,
      elapsedMs: Date.now() - startedAt,
      settled,
      goalStatus: goal?.status ?? null,
      replies,
      toolCalls, completedSkills,
      errors: errors.slice(-15),
      botInventory: companionBot.inventory.items().map(i => ({ name: i.name, count: i.count })),
      playerInventory: playerBot.inventory.items().map(i => ({ name: i.name, count: i.count })),
    };
    console.log(`========== [${id}] ${result.passed ? 'PASS' : 'FAIL'} (${result.elapsedMs}ms) :: ${result.detail} ==========`);
    return result;
  } finally {
    stopRuntime?.();
    runtime.stop();
    await runtime.whenStopped();
  }
}

const results = [];

try {
  await rcon.connect();
  if (!/There are 0 of a max/i.test(await rcon.command('list'))) throw new Error('Probe server must be empty');
  playerBot = await spawnBot(PLAYER_NAME);
  companionBot = await spawnBot(BOT_NAME);
  if (Math.abs(companionBot.entity.position.y - baseY) > 2) throw new Error('Expected isolated superflat probe world');
  console.log(`[probe] ${MC_HOST}:${MC_PORT} / ${BRIDGE_URL} / ${llmSetup.model}`);

  // L1: Recipe Q&A grounding (must say crafting table, NOT cooking pot!)
  results.push(await runScenario(
    'L1_recipe_qa',
    async () => {},
    '你知道农夫乐事烤鸡的配方吗？需要什么工作站和哪些材料？',
    async ({ replies }) => {
      const text = replies.join('\n');
      const hasTable = /工作台|crafting_table/u.test(text);
      const saysPot = /厨锅|cooking_pot/u.test(text) && !/不是厨锅|不用厨锅|不需要厨锅|并非厨锅/u.test(text);
      const hasOnion = /洋葱|onion/u.test(text);
      const hasCookedChicken = /熟鸡(?:肉)?|烤鸡肉|cooked_chicken/u.test(text);
      const hasBread = /面包|bread/u.test(text);
      const rest = [/鸡蛋|egg/u, /胡萝卜|carrot/u, /烤马铃薯|烤土豆|baked_potato/u, /碗|bowl/u].every(re => re.test(text));
      const twoEach = ['胡萝卜|carrot', '烤马铃薯|烤土豆|baked_potato'].every(names =>
        new RegExp(`(?:2|两|二)[个根份块只颗条枚\\s×*]*(?:${names})|(?:${names})[\\s×*xX：:]*(?:2|两|二)`, 'u').test(text));
      const passed = hasTable && !saysPot && hasOnion && hasCookedChicken && hasBread && rest && twoEach;
      return {
        passed,
        detail: `hasTable=${hasTable} saysPot=${saysPot} hasOnion=${hasOnion} hasCookedChicken=${hasCookedChicken} hasBread=${hasBread} rest=${rest} twoEach=${twoEach}`,
      };
    },
    60000,
  ));

  // L2: Real chest fetch modded item + crafting table craft roast_chicken_block + deliver (with distractor cooking pot!)
  const deliverRoast = (id, message) => runScenario(
    id,
    async () => {
      // Real chest with all roast_chicken_block ingredients including modded farmersdelight:onion
      await rcon.command(`setblock ${baseX + 2} ${baseY} ${baseZ} minecraft:chest[facing=west]`);
      await rcon.command(`item replace block ${baseX + 2} ${baseY} ${baseZ} container.0 with farmersdelight:onion 2`);
      await rcon.command(`item replace block ${baseX + 2} ${baseY} ${baseZ} container.1 with minecraft:egg 2`);
      await rcon.command(`item replace block ${baseX + 2} ${baseY} ${baseZ} container.2 with minecraft:bread 2`);
      await rcon.command(`item replace block ${baseX + 2} ${baseY} ${baseZ} container.3 with minecraft:carrot 4`);
      await rcon.command(`item replace block ${baseX + 2} ${baseY} ${baseZ} container.4 with minecraft:cooked_chicken 2`);
      await rcon.command(`item replace block ${baseX + 2} ${baseY} ${baseZ} container.5 with minecraft:baked_potato 4`);
      await rcon.command(`item replace block ${baseX + 2} ${baseY} ${baseZ} container.6 with minecraft:bowl 2`);
      // Real crafting table
      await rcon.command(`setblock ${baseX - 2} ${baseY} ${baseZ} minecraft:crafting_table`);
      // Distractor cooking pot on lit stove + cutting board (just like user's world!)
      await rcon.command(`setblock ${baseX} ${baseY} ${baseZ - 3} farmersdelight:stove[lit=true]`);
      await rcon.command(`setblock ${baseX} ${baseY + 1} ${baseZ - 3} farmersdelight:cooking_pot`);
      await rcon.command(`setblock ${baseX + 1} ${baseY} ${baseZ - 3} farmersdelight:cutting_board`);
    },
    message,
    async ({ goal, actions, completedSkills, replies }) => {
      // Wait 1s for player pickup of tossed item if delivered right at finish
      await sleep(1000);
      const playerHas = countItem(playerBot, 'farmersdelight:roast_chicken_block');
      const botHas = countItem(companionBot, 'farmersdelight:roast_chicken_block');
      // Also check via RCON if player has it (in case playerBot didn't hydrate modded item names!)
      const rconCheck = await rcon.command(`clear ${PLAYER_NAME} farmersdelight:roast_chicken_block 0`);
      const rconMatch = rconCheck.match(/Found (\d+)/i);
      const serverPlayerCount = rconMatch ? Number(rconMatch[1]) : 0;
      const ingredients = { 'farmersdelight:onion': 1, egg: 1, bread: 1, carrot: 2, cooked_chicken: 1, baked_potato: 2, bowl: 1 };
      const withdrawn = Object.entries(ingredients).every(([item, count]) =>
        actions.filter(a => a?.transfer?.direction === 'withdraw' && a.transfer.item === item)
          .reduce((sum, a) => sum + a.transfer.inventoryDelta, 0) >= count);
      const crafted = actions.some(a => a?.operation === 'craft_output' && a.item === 'farmersdelight:roast_chicken_block' && a.gained === 1);
      const passed = goal?.status === 'completed' && withdrawn && crafted && completedSkills.includes('deliver_to_player')
        && replies.some(text => text.includes('丢出') && text.includes('还没确认')) && serverPlayerCount === 1 && botHas === 0;
      return {
        passed,
        detail: `goal=${goal?.status} withdrawn=${withdrawn} crafted=${crafted} serverPlayerRoast=${serverPlayerCount} playerBotRoast=${playerHas} botRoast=${botHas} rcon="${rconCheck.trim()}"`,
      };
    },
    150000,
  );
  results.push(await deliverRoast('L2_chest_mod_craft_deliver', '帮我做一盘农夫乐事烤鸡并交给我，材料都在旁边的箱子里'));
  results.push(await deliverRoast('L2b_station_hint', '厨锅就在你前面。帮我做一盘农夫乐事烤鸡给我，材料都在旁边的箱子里，按实际配方做。'));

  results.push(await deliverRoast('L2c_resume', '!继续'));

  // L3: Real Farmer's Delight cooking pot E2E (tomato_sauce = 2 tomatoes + bowl)
  results.push(await runScenario(
    'L3_real_cooking_pot',
    async () => {
      await rcon.command(`setblock ${baseX} ${baseY} ${baseZ - 2} farmersdelight:stove[lit=true]`);
      await rcon.command(`setblock ${baseX} ${baseY + 1} ${baseZ - 2} farmersdelight:cooking_pot`);
      await rcon.command(`give ${BOT_NAME} farmersdelight:tomato 2`);
      await rcon.command(`give ${BOT_NAME} minecraft:bowl 1`);
    },
    '用旁边的厨锅帮我煮一份农夫乐事番茄酱（farmersdelight:tomato_sauce），煮好留在你背包里就行',
    async ({ goal, completedSkills }) => {
      const botSauce = countItem(companionBot, 'farmersdelight:tomato_sauce');
      const rconCheck = await rcon.command(`clear ${BOT_NAME} farmersdelight:tomato_sauce 0`);
      const rconMatch = rconCheck.match(/Found (\d+)/i);
      const serverBotSauce = rconMatch ? Number(rconMatch[1]) : 0;
      const passed = goal?.status === 'completed' && botSauce === 1 && serverBotSauce === 1 && completedSkills.includes('fd_cook_pot');
      return {
        passed,
        detail: `goal=${goal?.status} botSauce=${botSauce} serverBotSauce=${serverBotSauce}`,
      };
    },
    120000,
  ));

  // L4: Real Farmer's Delight cutting board E2E (beef + iron_knife -> 2 minced_beef)
  results.push(await runScenario(
    'L4_real_cutting_board',
    async () => {
      await rcon.command(`setblock ${baseX + 2} ${baseY} ${baseZ} farmersdelight:cutting_board`);
      await rcon.command(`give ${BOT_NAME} farmersdelight:iron_knife 1`);
      await rcon.command(`give ${BOT_NAME} minecraft:beef 1`);
    },
    '用旁边的切菜板和铁刀把背包里的生牛肉切成肉末（farmersdelight:minced_beef），切好捡起来留在你背包里就行',
    async ({ goal, completedSkills }) => {
      const botMinced = countItem(companionBot, 'farmersdelight:minced_beef');
      const rconCheck = await rcon.command(`clear ${BOT_NAME} farmersdelight:minced_beef 0`);
      const rconMatch = rconCheck.match(/Found (\d+)/i);
      const serverBotMinced = rconMatch ? Number(rconMatch[1]) : 0;
      const passed = goal?.status === 'completed' && botMinced === 2 && serverBotMinced === 2 && completedSkills.includes('fd_cut_board');
      return {
        passed,
        detail: `goal=${goal?.status} botMinced=${botMinced} serverBotMinced=${serverBotMinced}`,
      };
    },
    120000,
  ));
} finally {
  const report = {
    runId, promptHash,
    server: `${MC_HOST}:${MC_PORT}`,
    bridge: BRIDGE_URL,
    llm: `${llmSetup.provider}/${llmSetup.model}`,
    passedCount: results.filter(r => r.passed).length,
    totalCount: results.length,
    results,
  };
  const reportPath = path.join(outDir, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`\n[probe] Summary: ${report.passedCount}/${report.totalCount} passed -> ${reportPath}`);
  companionBot?.quit();
  playerBot?.quit();
  rcon.close();
  if (report.totalCount !== 6 || report.passedCount !== report.totalCount) process.exitCode = 1;
}
