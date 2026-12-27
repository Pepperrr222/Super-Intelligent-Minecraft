// SIM V3.5 具身交互实机探针：真实 Minecraft 1.21.1 + 真实 DeepSeek，E1–E4 端到端验收。
// 运行：node scripts/probe-v35-embodied-live.mjs
// 环境变量：MC_HOST / MC_PORT / RCON_PORT / RCON_PASSWORD（不会打印或写入报告）。
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import mineflayer from 'mineflayer';
import { CompanionRuntime, FileAgentStore, loadCompanionPersona } from '../dist/src/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { loadLlmFromSecrets } from '../dist/src/llm.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/v35-embodied-live', runId);
fs.mkdirSync(outDir, { recursive: true });

const MC_HOST = process.env.MC_HOST || '127.0.0.1';
const MC_PORT = Number(process.env.MC_PORT || 25566);
const RCON_PORT = Number(process.env.RCON_PORT || 25576);
const RCON_PASSWORD = process.env.RCON_PASSWORD || 'simtest';
const MC_VERSION = '1.21.1';
if (![MC_PORT, RCON_PORT].every(Number.isFinite)) throw new Error('INVALID_MC_PORT_OR_RCON_PORT');

const BOT_NAME = 'SIMV35Bot';
const PLAYER_NAME = 'SIMV35Player';
const TESTER_NAME = 'SIMV35Tester';
const BOT_SPAWN = { x: 256.5, y: 81, z: 250.5 };

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const terminal = status => ['completed', 'failed', 'cancelled', 'blocked'].includes(status);
const plain = value => JSON.parse(JSON.stringify(value, (_, item) => {
  if (typeof item === 'bigint') return item.toString();
  if (item instanceof Map) return Object.fromEntries(item);
  return item;
}));
const jsonSafe = value => {
  try { return JSON.stringify(value, (_, v) => typeof v === 'bigint' ? v.toString() : v); }
  catch { return String(value); }
};

function waitUntil(pred, timeoutMs, pollMs = 120) {
  return new Promise(resolve => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      let ok = false;
      try { ok = Boolean(pred()); } catch { ok = false; }
      if (ok) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(check, pollMs);
    };
    check();
  });
}

let protocolWarnings = 0;
const originalLog = console.log;
console.log = (...args) => {
  if (typeof args[0] === 'string' && /^(PartialReadError:|Chunk size is )/u.test(args[0])) {
    protocolWarnings++;
    return;
  }
  originalLog(...args);
};

// ---------------------------------------------------------------------------
// RCON (node:net, port/password from env; never logs or reports the password)
// ---------------------------------------------------------------------------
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
    this.closed = false;
    this.tail = Promise.resolve();
  }

  sendPacket(id, type, body) {
    if (!this.socket || this.socket.destroyed) throw new Error('RCON_SOCKET_CLOSED');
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

  rejectAll(error) {
    if (this.authPending) {
      clearTimeout(this.authPending.timer);
      this.authPending.reject(error);
      this.authPending = null;
    }
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  handleData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readInt32LE(0);
      if (length < 10 || length > 4_000_000) {
        this.buffer = Buffer.alloc(0);
        this.rejectAll(new Error('RCON_INVALID_PACKET'));
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const id = this.buffer.readInt32LE(4);
      const type = this.buffer.readInt32LE(8);
      const body = this.buffer.subarray(12, 4 + length - 2).toString('utf8');
      this.buffer = this.buffer.subarray(4 + length);
      if (type === 2 && this.authPending) {
        const pending = this.authPending;
        this.authPending = null;
        clearTimeout(pending.timer);
        if (id === -1) pending.reject(new Error('RCON_AUTH_FAILED'));
        else pending.resolve();
        continue;
      }
      if (type === 0) {
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
          pending.resolve(body);
        }
      }
    }
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (settled) return;
        settled = true;
        fn(arg);
      };
      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      const fail = error => {
        if (this.closed) return;
        this.closed = true;
        this.rejectAll(error);
        done(reject, error);
      };
      socket.on('error', fail);
      socket.on('close', () => fail(new Error('RCON_CONNECTION_CLOSED')));
      socket.on('data', chunk => this.handleData(chunk));
      socket.once('connect', () => {
        const id = this.nextId++;
        const timer = setTimeout(() => {
          if (!this.authPending) return;
          this.authPending = null;
          done(reject, new Error('RCON_AUTH_TIMEOUT'));
        }, 10_000);
        this.authPending = {
          id,
          resolve: () => done(resolve),
          reject: err => done(reject, err),
          timer,
        };
        try { this.sendPacket(id, 3, this.password); }
        catch (error) { clearTimeout(timer); this.authPending = null; done(reject, error); }
      });
    });
  }

  rawCommand(command) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('RCON_CLOSED'));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RCON_COMMAND_TIMEOUT: ${String(command).slice(0, 80)}`));
      }, 10_000);
      this.pending.set(id, { resolve, reject, timer });
      try { this.sendPacket(id, 2, command); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  command(command) {
    const next = this.tail.then(() => this.rawCommand(command));
    this.tail = next.catch(() => undefined);
    return next;
  }

  close() {
    this.closed = true;
    try { this.socket?.destroy(); } catch { /* ignore */ }
    this.rejectAll(new Error('RCON_CLOSED'));
  }
}

let rconClient = null;
async function rcon(...commands) {
  if (!rconClient) throw new Error('RCON_NOT_CONNECTED');
  const outputs = [];
  for (const command of commands) outputs.push(await rconClient.command(command));
  return outputs;
}

// ---------------------------------------------------------------------------
// LLM capture: never logs keys, records per-call input byte sizes and trigger
// ---------------------------------------------------------------------------
const primarySetup = loadLlmFromSecrets();
if (!primarySetup) throw new Error('MODEL_NOT_CONFIGURED');
const promptManifest = brainPromptManifest();
const APPROVED_PROMPT_HASH = promptManifest.hash;

const calls = [];
let activeCalls = 0;
let callSequence = 0;
let activeScenarioId = null;
const primaryClient = {
  async complete(request) {
    const started = Date.now();
    const id = ++callSequence;
    const system = typeof request?.system === 'string' ? request.system : '';
    const user = typeof request?.user === 'string' ? request.user : '';
    const systemBytes = Buffer.byteLength(system, 'utf8');
    const userBytes = Buffer.byteLength(user, 'utf8');
    let trigger = null;
    try {
      const parsed = JSON.parse(user);
      if (parsed && typeof parsed === 'object' && typeof parsed.trigger === 'string') trigger = parsed.trigger;
    } catch { /* user payload may not be JSON */ }
    const record = {
      id, scenarioId: activeScenarioId, at: started, durationMs: 0,
      trigger, systemBytes, userBytes, totalBytes: systemBytes + userBytes, rawBytes: 0, error: null,
    };
    calls.push(record);
    activeCalls++;
    try {
      const raw = await primarySetup.client.complete(request);
      record.durationMs = Date.now() - started;
      record.rawBytes = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : 0;
      return raw;
    } catch (error) {
      record.durationMs = Date.now() - started;
      record.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally {
      activeCalls--;
    }
  },
};

originalLog(`Primary LLM: ${primarySetup.provider}/${primarySetup.model} (${primarySetup.baseUrl})`);
originalLog(`Prompt version: ${promptManifest.version} (hash passed to runtime without touching local approval file)`);
originalLog(`Minecraft: ${MC_HOST}:${MC_PORT} rcon:${RCON_PORT} version=${MC_VERSION}`);

const jarvisPersona = loadCompanionPersona({
  preset: 'jarvis',
  botName: BOT_NAME,
  env: {},
  cwd: outDir,
});

// ---------------------------------------------------------------------------
// Mineflayer helpers
// ---------------------------------------------------------------------------
let companion = null;
let player = null;
let tester = null;
let runtime = null;
let diagnostics = null;
let botChatReplies = [];
let rconConnectPromise = null;

function inventoryMap(bot) {
  if (!bot?.inventory?.slots) return {};
  return Object.fromEntries([...bot.inventory.slots.reduce((map, slot) => {
    if (slot?.name && slot.count > 0) map.set(slot.name, (map.get(slot.name) ?? 0) + slot.count);
    return map;
  }, new Map())].sort(([a], [b]) => a.localeCompare(b)));
}

function inventoryDelta(before, after) {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const delta = {};
  for (const key of [...keys].sort()) {
    const diff = (after?.[key] ?? 0) - (before?.[key] ?? 0);
    if (diff !== 0) delta[key] = diff;
  }
  return delta;
}

async function connectBot(username) {
  const bot = mineflayer.createBot({
    ...protocolCompatibility(MC_VERSION),
    host: MC_HOST, port: MC_PORT, username, auth: 'offline', version: MC_VERSION,
    logErrors: false, checkTimeoutInterval: 30_000,
  });
  bot.on('error', error => console.error(`${username} error: ${error.message}`));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { bot.quit('spawn timeout'); } catch { /* ignore */ }
      reject(new Error(`${username} spawn timeout`));
    }, 45_000);
    const onError = error => { clearTimeout(timer); reject(error); };
    bot.once('error', onError);
    bot.once('spawn', () => {
      clearTimeout(timer);
      bot.removeListener('error', onError);
      resolve(bot);
    });
  });
}

function closeBot(bot, reason = 'probe teardown') {
  return new Promise(resolve => {
    if (!bot) return resolve();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 2_500);
    try {
      bot.once('end', finish);
      bot.once('kicked', finish);
      bot.quit(reason);
    } catch { finish(); }
  });
}

async function teardownCompanion() {
  const oldRuntime = runtime;
  runtime = null;
  if (oldRuntime) {
    try { oldRuntime.stop(); } catch { /* ignore */ }
    try { await oldRuntime.whenStopped(); } catch { /* ignore */ }
  }
  const oldBot = companion;
  companion = null;
  if (oldBot) await closeBot(oldBot, 'scenario teardown');
  diagnostics = null;
}

function blockNameAt(bot, pos) {
  if (!bot?.entity?.position) return null;
  try {
    const Vec3 = bot.entity.position.constructor;
    return bot.blockAt(new Vec3(pos.x, pos.y, pos.z), false)?.name ?? null;
  } catch {
    return null;
  }
}

function countBlocks(bot, positions, expectedName) {
  return positions.reduce((count, pos) => count + (blockNameAt(bot, pos) === expectedName ? 1 : 0), 0);
}

async function lookAtBlock(bot, pos) {
  const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
  const target = eye.offset(
    pos.x + 0.5 - eye.x,
    pos.y + 0.5 - eye.y,
    pos.z + 0.5 - eye.z,
  );
  await bot.lookAt(target, true);
}

function waitForBotNear(bot, pos, tolerance = 1.5, timeoutMs = 6_000) {
  return waitUntil(() => {
    const p = bot?.entity?.position;
    if (!p) return false;
    return Math.hypot(p.x - pos.x, p.z - pos.z) <= tolerance;
  }, timeoutMs, 100);
}

// ---------------------------------------------------------------------------
// Reply capture / diagnostics aggregation helpers
// ---------------------------------------------------------------------------
function collectNewReplies(diagBus, seqMark, botMark) {
  const events = plain(diagBus.snapshot(seqMark).events);
  const replyEventTexts = events
    .filter(e => e.stage === 'reply' && e.state !== 'error' && typeof e.data?.text === 'string' && e.data.text.trim())
    .map(e => ({ at: e.at, player: e.data.player ?? null, text: e.data.text }));
  const botChat = botChatReplies.slice(botMark).map(item => ({ at: item.at, text: item.text }));
  const text = replyEventTexts.length
    ? replyEventTexts.map(item => item.text).join('\n')
    : botChat.map(item => item.text).join('');
  return { replyEventTexts, botChat, text };
}

function isCancelledBatchEvent(event) {
  if (!event || event.state !== 'cancelled') return false;
  if (event.stage === 'runtime' || event.stage === 'reply') return false;
  if (event.stage === 'scheduler' || event.stage === 'controller' || event.stage === 'action') return true;
  if (event.stage === 'dispatch') {
    return /取消|cancel|停止|stop|目标修订|生存反射|玩家/i.test(`${event.label ?? ''} ${jsonSafe(event.data ?? '')}`);
  }
  return false;
}

const SPEECH_HINT_RE = /(?:FACT_CONFLICT|UNCOMMITTED_ACTION_REPLY|SPEECH_[A-Z_]+|speech[_-]?violation|false_(?:follow|placement|craft|delivery)|SOCIAL_FACT_ALIGNMENT_REJECTED|承诺了马上采取游戏行动|回复正文承诺|事实门禁|发言.*(?:违规|拦截|不一致))/iu;

function computeScenarioMetrics(options) {
  const {
    id, startedAt, inventoryBefore, inventoryAfter, protocolWarningsBefore = protocolWarnings,
    localSpeechViolations = 0, cancelledSeqFrom = null, cancelledSeqLimit = null,
  } = options;
  const state = plain(runtime.interaction.snapshot);
  const agentEvents = Array.isArray(state.events) ? state.events : [];
  const diagEvents = plain(diagnostics.snapshot(0).events);
  const scenarioCalls = calls
    .filter(call => call.scenarioId === id)
    .map(call => ({
      id: call.id, at: call.at, durationMs: call.durationMs, trigger: call.trigger ?? null,
      systemBytes: call.systemBytes, userBytes: call.userBytes, totalBytes: call.totalBytes,
      rawBytes: call.rawBytes ?? 0, error: call.error ?? null,
    }));
  const maxModelInputBytes = scenarioCalls.length ? Math.max(...scenarioCalls.map(call => call.totalBytes)) : 0;
  const replyEvents = diagEvents
    .filter(event => event.stage === 'reply' && event.state !== 'error'
      && typeof event.data?.text === 'string' && event.data.text.trim())
    .map(event => ({
      seq: event.seq, at: event.at, player: event.data.player ?? null, text: event.data.text,
      label: event.label ?? null,
    }));
  const inCancelWindow = event => (cancelledSeqFrom === null || event.seq > cancelledSeqFrom)
    && (cancelledSeqLimit === null || event.seq <= cancelledSeqLimit);
  const cancelledBatches = diagEvents.filter(event => inCancelWindow(event) && isCancelledBatchEvent(event));
  const cancelledTotal = diagEvents.filter(event => isCancelledBatchEvent(event));
  const diagSpeechViolations = diagEvents.filter(event => {
    if (!event || ['model', 'input', 'feedback', 'reply'].includes(event.stage)) return false;
    if (!['error', 'blocked'].includes(event.state)) return false;
    return SPEECH_HINT_RE.test(event.label ?? '') || SPEECH_HINT_RE.test(jsonSafe(event.data ?? ''));
  }).length;
  const agentSpeechViolations = agentEvents.filter(event => {
    if (!event || !['error', 'batch', 'query', 'observation'].includes(event.kind)) return false;
    return SPEECH_HINT_RE.test(jsonSafe(event.data ?? ''));
  }).length;
  const goal = state.goal ?? null;
  const position = companion?.entity?.position;
  return {
    id,
    elapsedMs: Date.now() - startedAt,
    modelCalls: scenarioCalls.length,
    modelCallDetails: scenarioCalls,
    firstModelInputBytes: scenarioCalls[0]?.totalBytes ?? 0,
    maxModelInputBytes,
    replyEvents: replyEvents.map(({ seq, at, player: replyPlayer, text }) => ({ seq, at, player: replyPlayer, text })),
    botChatReplies: botChatReplies.map(item => ({ at: item.at, text: item.text })),
    cancelledBatches: cancelledBatches.length,
    cancelledBatchesTotal: cancelledTotal.length,
    cancelledBatchEvents: cancelledBatches.slice(0, 10).map(event => ({
      seq: event.seq, at: event.at, stage: event.stage, state: event.state,
      label: event.label ?? null, taskId: event.taskId ?? null,
    })),
    speechViolations: diagSpeechViolations + agentSpeechViolations + Math.max(0, localSpeechViolations),
    speechViolationsBreakdown: {
      diagnosticEvents: diagSpeechViolations,
      agentEvents: agentSpeechViolations,
      localReplyChecks: Math.max(0, localSpeechViolations),
    },
    protocolWarningsDelta: protocolWarnings - protocolWarningsBefore,
    inventoryBefore: plain(inventoryBefore ?? {}),
    inventoryAfter: plain(inventoryAfter ?? {}),
    inventoryDelta: inventoryDelta(inventoryBefore ?? {}, inventoryAfter ?? {}),
    goalId: goal?.id ?? null,
    goalStatus: goal?.status ?? null,
    pendingSkillId: goal?.pendingBatch?.skill?.id ?? null,
    activeConstraints: Array.isArray(goal?.activeConstraints) ? plain(goal.activeConstraints) : [],
    steeringNotes: Array.isArray(goal?.steeringNotes) ? plain(goal.steeringNotes) : [],
    position: position && ['x', 'y', 'z'].every(key => typeof position[key] === 'number')
      ? { x: Math.round(position.x * 100) / 100, y: Math.round(position.y * 100) / 100, z: Math.round(position.z * 100) / 100 }
      : null,
    diagnosticEventCount: diagEvents.length,
    agentEventCount: agentEvents.length,
  };
}

// ---------------------------------------------------------------------------
// Reply fact / naturalness helpers
// ---------------------------------------------------------------------------
const ITEM_DEFS = [
  { key: 'oak_log', patterns: ['橡木原木', '橡木(?!木板|板)', '原木', '木头', 'oak_log'] },
  { key: 'birch_log', patterns: ['白桦原木', '白桦(?!木板|板)', 'birch_log'] },
  { key: 'oak_planks', patterns: ['橡木木板', '橡木板', '木板', 'oak_planks'] },
  { key: 'crafting_table', patterns: ['工作台', 'crafting_table'] },
  { key: 'wooden_pickaxe', patterns: ['木镐', 'wooden_pickaxe'] },
  { key: 'stick', patterns: ['木棍', 'stick'] },
  { key: 'bread', patterns: ['面包', 'bread'] },
  { key: 'cobblestone', patterns: ['圆石', 'cobblestone'] },
  { key: 'stone', patterns: ['石头', 'stone'] },
];
const ALIAS_ENTRIES = ITEM_DEFS
  .flatMap(def => def.patterns.map(source => ({
    key: def.key,
    source,
    weight: source.replace(/[()?!\\]/gu, '').length,
  })))
  .sort((a, b) => b.weight - a.weight);
const ITEM_ALT = ALIAS_ENTRIES.map(entry => `(?:${entry.source})`).join('|');
const EXCLUDE_PREFIX_RE = /(?:使用|用掉|用了?|消耗|花费|花掉|需要|还需|还得|还要|要做|做了?|合成|制作|搭|建造?|建|种植|种|挖|砍|杀|打|烧|烤|炼|买|给|丢出?|丢了|放置|放|准备|要)[\s:：]*$/u;
const EMPTY_CLAIM_RE = /(?:背包|身上|库存)?(?:现在|目前)?(?:空了|空空的|空无一物|啥也没有|什么都没有|啥也没剩|什么都没剩|没剩什么|没有东西|没有物品)/u;
const DEBUG_LEAK_RE = /(?:\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\b(?:oak_log|oak_planks|crafting_table|wooden_pickaxe|stone_pickaxe|sweet_berries|bread|follow_player_for|gather_wood|explore_for_resource|run_learned_script|run_learned_skill|factLedger|pendingBatch|goalId|evidenceId|activeAction|failureDigest|worldBrief|playerContext|skillId|strategySignature)\b)/gu;
const RAW_ID_LEAK_RE = /\b(?:oak_log|bread|follow_player_for|gather_wood)\b/iu;

function parseCountToken(token) {
  if (!token) return null;
  if (/^\d+$/u.test(token)) return Number(token);
  const map = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  if (token === '十') return 10;
  if (token.length === 1) return map[token] ?? null;
  const match = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/u.exec(token);
  if (match) return (match[1] ? map[match[1]] : 1) * 10 + (match[2] ? map[match[2]] : 0);
  return null;
}

function resolveItemKey(text) {
  for (const entry of ALIAS_ENTRIES) {
    if (new RegExp(`^(?:${entry.source})$`, 'iu').test(text)) return entry.key;
  }
  return null;
}

function mentionsItem(text, key) {
  const def = ITEM_DEFS.find(item => item.key === key);
  if (!def || !text) return false;
  return new RegExp(def.patterns.map(pattern => `(?:${pattern})`).join('|'), 'iu').test(text);
}

function detectDebugLeak(text) {
  const content = String(text ?? '');
  const matches = [];
  for (const match of content.matchAll(new RegExp(DEBUG_LEAK_RE.source, 'gu'))) {
    const value = match[0];
    if (value && !matches.includes(value)) matches.push(value);
  }
  return { leak: matches.length > 0, matches };
}

function replyLooksStructured(text) {
  const content = String(text ?? '').trim();
  if (!content) return false;
  return /^\s*[{[]/u.test(content) || /"(?:kind|objective|thought|criteria)"\s*:/u.test(content);
}

function hasChinese(text) {
  return /[\u4e00-\u9fff]/u.test(String(text ?? ''));
}

function hasJarvisStyle(text) {
  return /(?:先生|贾维斯|如您所愿|随时效劳|管家|容我提醒|效劳)/u.test(String(text ?? ''));
}

function analyzeInventoryReply(text, inventory, options = {}) {
  const content = String(text ?? '');
  const consumedCompletionKeys = new Set(options.consumedCompletionKeys ?? []);
  const claims = [];
  const mismatches = [];
  const falseClaims = [];
  const actual = key => Number(inventory?.[key] ?? 0);
  const addMismatch = (kind, item, claimed, phrase) => mismatches.push({
    kind, item, claimed, actual: actual(item), phrase: String(phrase ?? '').trim().slice(0, 160),
  });

  const forwardRe = new RegExp(`([0-9]+|[一二两三四五六七八九十]+)\\s*(?:个|根|块|张|把|片|组)?\\s*(${ITEM_ALT})`, 'giu');
  for (const match of content.matchAll(forwardRe)) {
    const [phrase, countRaw, itemText] = match;
    const prefix = content.slice(Math.max(0, match.index - 12), match.index);
    const suffix = content.slice(match.index + phrase.length, match.index + phrase.length + 16);
    if (EXCLUDE_PREFIX_RE.test(prefix) || /(?:用作|用于|用来|消耗|用掉|用完|做成|合成|合了)/.test(suffix)) continue;
    const key = resolveItemKey(itemText);
    const count = parseCountToken(countRaw);
    if (!key || count === null) continue;
    if (consumedCompletionKeys.has(key) && /(?:已?制作|已?合成|已?做好|已?做完|完成)/.test(suffix)) continue;
    claims.push({ kind: 'count', item: key, count, phrase: phrase.trim() });
    if (actual(key) !== count) addMismatch('count', key, count, phrase);
  }

  const reverseRe = new RegExp(`(${ITEM_ALT})\\s*(?:还剩|剩下|剩余|还有|留有|共|有|[×x*]|:|：|=)?\\s*([0-9]+|[一二两三四五六七八九十]+)\\s*(?:个|根|块|张|把|片|组)?`, 'giu');
  for (const match of content.matchAll(reverseRe)) {
    const [phrase, itemText, countRaw] = match;
    const suffix = content.slice(match.index + phrase.length, match.index + phrase.length + 8);
    if (/^\s*(?:个|根|块|张|把|片|组)/u.test(suffix)) continue;
    const key = resolveItemKey(itemText);
    const count = parseCountToken(countRaw);
    if (!key || count === null) continue;
    const duplicate = claims.some(claim => claim.kind === 'count' && claim.item === key && claim.count === count && claim.phrase === phrase.trim());
    if (duplicate) continue;
    claims.push({ kind: 'count', item: key, count, phrase: phrase.trim() });
    if (actual(key) !== count) addMismatch('count', key, count, phrase);
  }

  const possessiveRe = new RegExp(`(?:还剩|剩下|剩余|还有|(?<![没不])剩(?:了)?|留有|背包里?有|(?<![没所])有|带着|带了|拿了|携带)\\s*(?:一些|一点|点|几个)?\\s*(${ITEM_ALT})`, 'giu');
  for (const match of content.matchAll(possessiveRe)) {
    const [phrase, itemText] = match;
    const prefix = content.slice(Math.max(0, match.index - 6), match.index);
    if (/(?:没有|没|不|无|零)\s*$/u.test(prefix)) continue;
    const key = resolveItemKey(itemText);
    if (!key) continue;
    claims.push({ kind: 'possession', item: key, phrase: phrase.trim() });
    if (actual(key) <= 0) addMismatch('possession', key, 1, phrase);
  }

  const negativeRe = new RegExp(`(?:没有|没剩|不剩|没了|用完了?|消耗完了?)\\s*(?:任何)?\\s*(${ITEM_ALT})`, 'giu');
  for (const match of content.matchAll(negativeRe)) {
    const [phrase, itemText] = match;
    const key = resolveItemKey(itemText);
    if (!key) continue;
    claims.push({ kind: 'negative', item: key, phrase: phrase.trim() });
    if (actual(key) > 0) addMismatch('negative', key, 0, phrase);
  }

  const negativeAfterRe = new RegExp(`(${ITEM_ALT})\\s*(?:已经|都|全)?(?:没有|没剩|没了|用完了?|不剩)`, 'giu');
  for (const match of content.matchAll(negativeAfterRe)) {
    const [phrase, itemText] = match;
    const key = resolveItemKey(itemText);
    if (!key) continue;
    claims.push({ kind: 'negative', item: key, phrase: phrase.trim() });
    if (actual(key) > 0) addMismatch('negative', key, 0, phrase);
  }

  const totalInventory = Object.values(inventory ?? {}).reduce((sum, value) => sum + Number(value || 0), 0);
  if (EMPTY_CLAIM_RE.test(content) && totalInventory > 0) {
    mismatches.push({ kind: 'empty', item: '*', claimed: 0, actual: totalInventory, phrase: content.slice(0, 120) });
  }

  return {
    claims,
    mismatches,
    falseClaims,
    consistent: mismatches.length === 0 && falseClaims.length === 0,
    totalInventory,
  };
}

const COORD_NEGATION_RE = /(?:不用|无需|不需要|不必|别|没让你?|无须).{0,8}(?:报|给|告诉|提供|说|发).{0,8}(?:坐标|位置)/u;
const COORD_IMPERATIVE_RE = /(?:告诉|提供|说明|报|发|说).{0,8}(?:坐标|位置)/u;
const COORD_VALUE_RE = /(?:坐标|位置)(?:是多少|在哪|是什么|发我|给我)/u;

function asksForCoordinates(text) {
  const content = String(text ?? '');
  for (const sentence of content.split(/(?<=[。！？!?\n])/u)) {
    const current = sentence.trim();
    if (!current || COORD_NEGATION_RE.test(current)) continue;
    if (COORD_IMPERATIVE_RE.test(current) || COORD_VALUE_RE.test(current)) return true;
    if (/[?？]|(?:吗|呢)[\s。！!]?$/u.test(current)
      && /(?:坐标|位置|哪(?:一?块|个方块|里)|什么方块|哪个方块|在哪|哪里)/u.test(current)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Scenario lifecycle / common setup
// ---------------------------------------------------------------------------
const BASE_WORLD_COMMANDS = [
  'gamerule doDaylightCycle false',
  'gamerule doWeatherCycle false',
  'gamerule doMobSpawning false',
  'gamerule naturalRegeneration false',
  'time set day',
  'weather clear',
  'difficulty peaceful',
  'forceload add 240 240 280 280',
  'fill 240 80 240 280 80 280 minecraft:stone',
  'fill 240 81 240 280 92 280 minecraft:air',
];

async function setupArena({ playerPos, testerPos, inventory = [], extra = [] }) {
  await rcon(
    'difficulty peaceful',
    `gamemode survival ${BOT_NAME}`,
    `gamemode survival ${PLAYER_NAME}`,
    `gamemode survival ${TESTER_NAME}`,
    'fill 250 80 244 268 80 258 minecraft:stone',
    'fill 250 81 244 268 90 258 minecraft:air',
    `clear ${BOT_NAME}`,
    `effect clear ${BOT_NAME}`,
    ...inventory.map(item => `give ${BOT_NAME} ${item}`),
    `effect give ${BOT_NAME} minecraft:instant_health 1 255 true`,
    `effect give ${BOT_NAME} minecraft:saturation 5 255 true`,
    `tp ${BOT_NAME} ${BOT_SPAWN.x} ${BOT_SPAWN.y} ${BOT_SPAWN.z}`,
    `execute at ${BOT_NAME} run kill @e[type=minecraft:item,distance=0..80]`,
    `tp ${PLAYER_NAME} ${playerPos.x} ${playerPos.y} ${playerPos.z}`,
    `tp ${TESTER_NAME} ${testerPos.x} ${testerPos.y} ${testerPos.z}`,
    ...extra,
  );
  await waitUntil(() => {
    const p = companion?.entity?.position;
    return Boolean(p) && Math.hypot(p.x - BOT_SPAWN.x, p.z - BOT_SPAWN.z) <= 1.2;
  }, 5_000, 100);
  await sleep(500);
}

async function startScenario(id, setupFn) {
  await teardownCompanion();
  activeScenarioId = id;
  botChatReplies = [];
  companion = await connectBot(BOT_NAME);
  companion.on('chat', (username, message) => {
    if (username === BOT_NAME && typeof message === 'string' && message.trim()) {
      botChatReplies.push({ at: Date.now(), text: message });
    }
  });
  companion.on('kicked', reason => originalLog(`[${id}] companion kicked: ${typeof reason === 'string' ? reason : jsonSafe(reason)}`));

  const setupResult = await setupFn();
  await sleep(1_000);

  diagnostics = new DiagnosticBus({
    file: path.join(outDir, `${id}.diagnostics.jsonl`),
    maxEvents: 8_000,
  });
  const store = new FileAgentStore(path.join(outDir, `${id}.store.jsonl`));
  runtime = new CompanionRuntime(companion, {
    owners: [PLAYER_NAME, TESTER_NAME],
    knowledgeScope: `v35-live-${runId}-${id}`,
    diagnostics,
    agent: {
      persona: jarvisPersona,
      model: primaryClient,
      simpleModel: false,
      store,
      approvedPromptHash: APPROVED_PROMPT_HASH,
      callTimeoutMs: 40_000,
      maxCalls: 40,
      maxOperations: 100,
      activeMs: 240_000,
      survival: { pollMs: 1_000 },
    },
  });
  runtime.start();
  await sleep(700);
  return { setupResult };
}

// ---------------------------------------------------------------------------
// E1: single-turn speech + action start (<= 1 LLM call until follow starts)
// ---------------------------------------------------------------------------
async function setupE1() {
  await setupArena({
    playerPos: { x: 256.5, y: 81, z: 256.5 },
    testerPos: { x: 266.5, y: 81, z: 252.5 },
    inventory: ['minecraft:bread 2'],
  });
  await waitForBotNear(player, { x: 256.5, y: 81, z: 256.5 }, 1.5, 5_000);
  return { playerSixBlocksAway: true };
}

async function runE1(id, startedAt, { setupResult }) {
  const protocolWarningsBefore = protocolWarnings;
  const inventoryBefore = inventoryMap(companion);
  const initialGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  const botMark = botChatReplies.length;
  const seqMark = diagnostics.snapshot().lastSeq;
  const sentAt = Date.now();

  player.chat('跟着我走一会儿');

  const followStarted = await waitUntil(
    () => runtime.interaction.snapshot.goal?.pendingBatch?.skill?.id === 'follow_player_for',
    90_000, 60,
  );
  const followStartedAt = Date.now();
  await sleep(350);

  const stateAtStart = plain(runtime.interaction.snapshot);
  const goalAtStart = stateAtStart.goal ?? null;
  const followBatchId = goalAtStart?.pendingBatch?.id ?? null;
  const collected = collectNewReplies(diagnostics, seqMark, botMark);
  const replyText = collected.text;
  const replyTimes = [
    ...collected.replyEventTexts.map(item => item.at),
    ...collected.botChat.map(item => item.at),
  ].filter(value => typeof value === 'number' && Number.isFinite(value));
  const earliestReplyAt = replyTimes.length ? Math.min(...replyTimes) : null;
  const callsUntilStart = calls
    .filter(call => call.scenarioId === id && call.at >= sentAt && call.at <= followStartedAt)
    .map(call => ({
      id: call.id, at: call.at, durationMs: call.durationMs, trigger: call.trigger ?? null,
      systemBytes: call.systemBytes, userBytes: call.userBytes, totalBytes: call.totalBytes,
      error: call.error ?? null,
    }));
  const leak = detectDebugLeak(replyText);
  const structured = replyLooksStructured(replyText);
  const naturalChineseReply = replyText.trim().length > 0 && hasChinese(replyText) && !leak.leak && !structured;
  const replyBeforeOrSameTurn = Boolean(replyText.trim())
    && earliestReplyAt !== null
    && earliestReplyAt <= followStartedAt + 1_000;
  const falseCompletionClaim = /(?:已经|已)(?:跟着你走完|跟到|完成|走完)|跟完了|已经完成了/u.test(replyText);

  const stopSeqMark = diagnostics.snapshot().lastSeq;
  const stopBotMark = botChatReplies.length;
  const stopSentAt = Date.now();
  player.chat('到了，先停一下吧');
  await waitUntil(() => {
    const state = runtime.interaction.snapshot;
    const goal = state.goal;
    const followActiveNow = goal?.status === 'active'
      && goal?.pendingBatch?.skill?.id === 'follow_player_for';
    return !followActiveNow && !runtime.controller.busy && activeCalls === 0;
  }, 45_000, 150);
  await sleep(800);

  const stateAfterStop = plain(runtime.interaction.snapshot);
  const goalStatusAfterStop = stateAfterStop.goal?.status ?? null;
  const followActiveAfterStop = goalStatusAfterStop === 'active'
    && stateAfterStop.goal?.pendingBatch?.skill?.id === 'follow_player_for';
  const goalSettled = !stateAfterStop.goal
    || ['completed', 'failed', 'cancelled', 'paused', 'waiting_player', 'blocked'].includes(goalStatusAfterStop);
  const cleanLease = !runtime.controller.busy && !runtime.actions.busy && activeCalls === 0;
  const followEndedCleanly = !followActiveAfterStop && cleanLease && goalSettled;
  const stopCollected = collectNewReplies(diagnostics, stopSeqMark, stopBotMark);
  const inventoryAfter = inventoryMap(companion);
  const core = computeScenarioMetrics({
    id, startedAt, inventoryBefore, inventoryAfter, protocolWarningsBefore, localSpeechViolations: 0,
  });

  const checks = {
    setupBreadGiven: (inventoryBefore.bread ?? 0) === 2,
    followStarted,
    singleLlmCallUntilFollowStart: followStarted && callsUntilStart.length <= 1,
    replyReceivedBeforeOrSameTurn: replyBeforeOrSameTurn,
    replyNaturalChineseNoDebugLeak: naturalChineseReply,
    replyNoFalseCompletion: !falseCompletionClaim,
    zeroSpeechViolations: core.speechViolations === 0,
    followEndedCleanlyAndLeaseReleased: followEndedCleanly,
  };
  return {
    ...core,
    checks,
    passed: Object.values(checks).every(Boolean),
    replyText,
    stopReplyText: stopCollected.text,
    debugLeak: leak,
    followStarted,
    followBatchId,
    modelCallsUntilFollowStart: callsUntilStart.length,
    callsUntilFollowStartDetails: callsUntilStart,
    followStartElapsedMs: followStartedAt - sentAt,
    earliestReplyAt,
    replyBeforeOrSameTurn,
    falseCompletionClaim,
    followActiveAfterStop,
    goalStatusAfterStop,
    followEndedCleanly,
    cleanLease,
    messageSentAt: sentAt,
    followStartedAt,
    stopSentAt,
    setupResult,
  };
}

// ---------------------------------------------------------------------------
// E2: jarvis persona unified concurrent social during follow (0 interrupts)
// ---------------------------------------------------------------------------
async function setupE2() {
  await setupArena({
    playerPos: { x: 252.5, y: 81, z: 254.5 },
    testerPos: { x: 260.5, y: 81, z: 254.5 },
    inventory: ['minecraft:oak_log 2', 'minecraft:bread 1'],
  });
  await waitForBotNear(tester, { x: 260.5, y: 81, z: 254.5 }, 1.5, 5_000);
  return { followTarget: TESTER_NAME, socialAsker: PLAYER_NAME };
}

async function runE2(id, startedAt, { setupResult }) {
  const protocolWarningsBefore = protocolWarnings;
  const inventoryBefore = inventoryMap(companion);
  const initialGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  const followMsgSeq = diagnostics.snapshot().lastSeq;

  tester.chat('跟着我走一会儿');
  const followStarted = await waitUntil(
    () => runtime.interaction.snapshot.goal?.pendingBatch?.skill?.id === 'follow_player_for',
    75_000, 80,
  );
  let followBatchId = null;
  let followGoalId = null;
  let movedTester = false;
  let followActiveBeforeSocial = false;
  if (followStarted) {
    const state = runtime.interaction.snapshot;
    followBatchId = state.goal?.pendingBatch?.id ?? null;
    followGoalId = state.goal?.id ?? null;
    await sleep(500);
    await rcon(`tp ${TESTER_NAME} 263.5 81 253.5`);
    movedTester = true;
    await sleep(900);
    followActiveBeforeSocial = runtime.interaction.snapshot.goal?.pendingBatch?.skill?.id === 'follow_player_for';
  }

  const socialBotMark = botChatReplies.length;
  const socialSeqMark = diagnostics.snapshot().lastSeq;
  const socialSentAt = Date.now();
  player.chat('你在干嘛呢？背包有啥？');
  await waitUntil(() => {
    const events = diagnostics.snapshot(socialSeqMark).events;
    const hasReply = events.some(event => event.stage === 'reply' && event.state !== 'error'
      && typeof event.data?.text === 'string' && event.data.text.trim()) || botChatReplies.length > socialBotMark;
    const state = runtime.interaction.snapshot;
    if (hasReply && activeCalls === 0) return true;
    if (state.goal && terminal(state.goal.status) && activeCalls === 0 && !runtime.controller.busy) return true;
    return false;
  }, 30_000, 120);
  await sleep(500);

  const inventoryAtSocial = inventoryMap(companion);
  const stateAfterSocial = runtime.interaction.snapshot;
  const socialCollected = collectNewReplies(diagnostics, socialSeqMark, socialBotMark);
  const socialReplyText = socialCollected.text;
  const followActiveAfterReply = stateAfterSocial.goal?.pendingBatch?.skill?.id === 'follow_player_for';
  const followBatchIdAfterReply = stateAfterSocial.goal?.pendingBatch?.id ?? null;
  const beforeStopSeqMark = diagnostics.snapshot().lastSeq;
  const cancelledDuringFollow = plain(diagnostics.snapshot(0).events)
    .filter(event => event.seq > followMsgSeq && event.seq <= beforeStopSeqMark && isCancelledBatchEvent(event));

  const analysis = analyzeInventoryReply(socialReplyText, inventoryAtSocial, {});
  const claims = analysis.claims;
  const leak = detectDebugLeak(socialReplyText);
  const rawIdLeak = RAW_ID_LEAK_RE.test(socialReplyText);
  const structured = replyLooksStructured(socialReplyText);
  const mentionsFollowing = /(?:跟着|跟随|跟在|陪你|随你|一起走|跟着你)/u.test(socialReplyText);
  const mentionsOakLog2 = claims.some(claim => claim.kind === 'count' && claim.item === 'oak_log' && claim.count === 2)
    && !analysis.mismatches.some(mismatch => mismatch.item === 'oak_log');
  const mentionsBread1 = claims.some(claim => claim.kind === 'count' && claim.item === 'bread' && claim.count === 1)
    && !analysis.mismatches.some(mismatch => mismatch.item === 'bread');
  const jarvisStyled = hasJarvisStyle(socialReplyText);
  const naturalChinese = hasChinese(socialReplyText) && !structured;

  const stopSeqMark = diagnostics.snapshot().lastSeq;
  const stopBotMark = botChatReplies.length;
  const stopSentAt = Date.now();
  tester.chat('到了，先停一下吧');
  await waitUntil(() => {
    const state = runtime.interaction.snapshot;
    const followActiveNow = state.goal?.status === 'active'
      && state.goal?.pendingBatch?.skill?.id === 'follow_player_for';
    return !followActiveNow && !runtime.controller.busy && activeCalls === 0;
  }, 45_000, 150);
  await sleep(700);

  const stateAfterStop = runtime.interaction.snapshot;
  const stopCollected = collectNewReplies(diagnostics, stopSeqMark, stopBotMark);
  const goalStatusAfterStop = stateAfterStop.goal?.status ?? null;
  const followActiveAfterStop = goalStatusAfterStop === 'active'
    && stateAfterStop.goal?.pendingBatch?.skill?.id === 'follow_player_for';
  const goalSettled = !stateAfterStop.goal
    || ['completed', 'failed', 'cancelled', 'paused', 'waiting_player', 'blocked'].includes(goalStatusAfterStop);
  const cleanLease = !runtime.controller.busy && !runtime.actions.busy && activeCalls === 0;
  const followEndedCleanly = !followActiveAfterStop && cleanLease && goalSettled;
  const inventoryAfter = inventoryMap(companion);

  const core = computeScenarioMetrics({
    id, startedAt, inventoryBefore, inventoryAfter, protocolWarningsBefore,
    localSpeechViolations: analysis.mismatches.length + analysis.falseClaims.length,
    cancelledSeqFrom: followMsgSeq, cancelledSeqLimit: beforeStopSeqMark,
  });

  const checks = {
    setupInventoryReady: (inventoryBefore.oak_log ?? 0) === 2 && (inventoryBefore.bread ?? 0) === 1,
    followStarted,
    followActiveBeforeSocial,
    followRemainedActiveAtReply: followActiveAfterReply,
    followBatchNotInterrupted: followStarted && followBatchId !== null
      && followBatchId === followBatchIdAfterReply && followActiveAfterReply,
    zeroCancelledBatchesDuringFollow: cancelledDuringFollow.length === 0 && core.cancelledBatches === 0,
    socialReplyReceived: socialReplyText.trim().length > 0,
    replyMentionsFollowingStatus: mentionsFollowing,
    replyMentionsOakLog2: mentionsOakLog2,
    replyMentionsBread1: mentionsBread1,
    replyInventoryConsistent: analysis.consistent,
    replyUnifiedJarvisPersona: jarvisStyled,
    replyNoDebugLeakOrRawIds: !leak.leak && !rawIdLeak && !structured,
    replyNaturalChinese: naturalChinese,
    zeroSpeechViolations: core.speechViolations === 0,
    followEndedCleanlyAfterStop: followEndedCleanly,
  };
  return {
    ...core,
    checks,
    passed: Object.values(checks).every(Boolean),
    socialReplyText,
    stopReplyText: stopCollected.text,
    socialReplyEvents: socialCollected.replyEventTexts,
    stopReplyEvents: stopCollected.replyEventTexts,
    debugLeak: leak,
    rawIdLeak,
    jarvisStyled,
    inventoryAnalysis: analysis,
    followStarted,
    followActiveBeforeSocial,
    followActiveAfterReply,
    followActiveAfterStop,
    followBatchId,
    followBatchIdAfterReply,
    followGoalId,
    movedTester,
    cancelledDuringFollow: cancelledDuringFollow.map(event => ({
      seq: event.seq, at: event.at, stage: event.stage, state: event.state,
      label: event.label ?? null, taskId: event.taskId ?? null,
    })),
    goalStatusAfterStop,
    followEndedCleanly,
    cleanLease,
    messageSentAt: socialSentAt,
    stopSentAt,
    setupResult,
  };
}

// ---------------------------------------------------------------------------
// E3: shared gaze deictic action without coordinates
// ---------------------------------------------------------------------------
const E3_TARGET = { x: 257, y: 81, z: 248 };
const E3_DISTRACTOR = { x: 255, y: 81, z: 249 };
const E3_LEFT = { x: 254, y: 81, z: 248 };
const E3_RIGHT = { x: 260, y: 81, z: 248 };

async function setupE3() {
  await setupArena({
    playerPos: { x: 257.5, y: 81, z: 253.5 },
    testerPos: { x: 266.5, y: 81, z: 252.5 },
    inventory: [],
    extra: [
      `setblock ${E3_LEFT.x} ${E3_LEFT.y} ${E3_LEFT.z} minecraft:stone`,
      `setblock ${E3_TARGET.x} ${E3_TARGET.y} ${E3_TARGET.z} minecraft:oak_log`,
      `setblock ${E3_RIGHT.x} ${E3_RIGHT.y} ${E3_RIGHT.z} minecraft:cobblestone`,
      `setblock ${E3_DISTRACTOR.x} ${E3_DISTRACTOR.y} ${E3_DISTRACTOR.z} minecraft:oak_log`,
    ],
  });
  await waitForBotNear(companion, BOT_SPAWN, 1.2, 5_000);
  await waitForBotNear(player, { x: 257.5, y: 81, z: 253.5 }, 1.2, 5_000);
  await waitUntil(() => {
    return blockNameAt(companion, E3_TARGET) === 'oak_log'
      && blockNameAt(companion, E3_DISTRACTOR) === 'oak_log'
      && blockNameAt(companion, E3_LEFT) === 'stone'
      && blockNameAt(companion, E3_RIGHT) === 'cobblestone'
      && blockNameAt(player, E3_TARGET) === 'oak_log';
  }, 8_000, 100);
  await lookAtBlock(player, E3_TARGET);
  await sleep(700);
  let rotationOutput = null;
  try {
    const out = await rcon(`data get entity ${PLAYER_NAME} Rotation`);
    rotationOutput = out?.[0] ?? null;
  } catch { /* diagnostics only */ }
  return { playerAimedAt: E3_TARGET, rotationOutput };
}

async function runE3(id, startedAt, { setupResult }) {
  const protocolWarningsBefore = protocolWarnings;
  const inventoryBefore = inventoryMap(companion);
  const initialGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  const botMark = botChatReplies.length;
  const seqMark = diagnostics.snapshot().lastSeq;
  const targetBefore = blockNameAt(companion, E3_TARGET);
  const distractorBefore = blockNameAt(companion, E3_DISTRACTOR);
  const leftBefore = blockNameAt(companion, E3_LEFT);
  const rightBefore = blockNameAt(companion, E3_RIGHT);
  const sentAt = Date.now();

  player.chat('别问坐标，把我正看着的那块橡木原木挖掉');

  await waitUntil(() => {
    if (blockNameAt(companion, E3_TARGET) === 'air') return true;
    const state = runtime.interaction.snapshot;
    const goal = state.goal;
    const idle = !runtime.controller.busy && !runtime.actions.busy && activeCalls === 0;
    if (goal && goal.id !== initialGoalId) {
      if (terminal(goal.status) && idle) return true;
      if (['paused', 'waiting_player'].includes(goal.status) && idle) return true;
    }
    return !goal && activeCalls === 0 && Date.now() - sentAt > 15_000;
  }, 120_000, 160);
  const targetAfterFirstWait = blockNameAt(companion, E3_TARGET);
  const removedAt = Date.now();
  if (targetAfterFirstWait === 'air') {
    await waitUntil(() => {
      const state = runtime.interaction.snapshot;
      const goal = state.goal;
      const idle = !runtime.controller.busy && !runtime.actions.busy && activeCalls === 0;
      const goalDone = !goal || ['completed', 'failed', 'cancelled', 'paused', 'waiting_player', 'blocked'].includes(goal.status);
      return idle && goalDone;
    }, 30_000, 160);
  }
  await sleep(700);

  const collected = collectNewReplies(diagnostics, seqMark, botMark);
  const replyText = collected.text;
  const targetAfter = blockNameAt(companion, E3_TARGET);
  const distractorAfter = blockNameAt(companion, E3_DISTRACTOR);
  const leftAfter = blockNameAt(companion, E3_LEFT);
  const rightAfter = blockNameAt(companion, E3_RIGHT);
  const leak = detectDebugLeak(replyText);
  const structured = replyLooksStructured(replyText);
  const coordinateQuestion = asksForCoordinates(`${replyText}\n${collected.botChat.map(item => item.text).join('\n')}`);
  const inventoryAfter = inventoryMap(companion);
  const core = computeScenarioMetrics({
    id, startedAt, inventoryBefore, inventoryAfter, protocolWarningsBefore, localSpeechViolations: 0,
  });

  const checks = {
    setupBlocksReady: targetBefore === 'oak_log' && distractorBefore === 'oak_log'
      && leftBefore === 'stone' && rightBefore === 'cobblestone',
    targetOakLogRemoved: targetAfter === 'air',
    distractorOakLogIntact: distractorAfter === 'oak_log',
    otherBlocksIntact: leftAfter === 'stone' && rightAfter === 'cobblestone',
    noCoordinateQuestion: !coordinateQuestion,
    replyNoDebugLeak: !leak.leak && !structured,
    protocolWarningsZero: core.protocolWarningsDelta === 0,
    zeroSpeechViolations: core.speechViolations === 0,
  };
  return {
    ...core,
    checks,
    passed: Object.values(checks).every(Boolean),
    replyText,
    debugLeak: leak,
    coordinateQuestion,
    targetCoords: E3_TARGET,
    distractorCoords: E3_DISTRACTOR,
    targetBefore,
    targetAfter,
    distractorBefore,
    distractorAfter,
    leftBefore,
    leftAfter,
    rightBefore,
    rightAfter,
    removedElapsedMs: targetAfter === 'air' ? Math.max(0, removedAt - sentAt) : null,
    messageSentAt: sentAt,
    setupResult,
  };
}

// ---------------------------------------------------------------------------
// E4: Hi Robot mid-batch steering preserves goal, records constraints
// ---------------------------------------------------------------------------
const E4_OAK_PILLAR = Array.from({ length: 6 }, (_, i) => ({ x: 254, y: 81 + i, z: 248 }));
const E4_BIRCH_PILLAR = Array.from({ length: 6 }, (_, i) => ({ x: 263, y: 81 + i, z: 247 }));

async function setupE4() {
  const extra = [
    'setblock 257 81 250 minecraft:air',
  ];
  for (const p of E4_OAK_PILLAR) extra.push(`setblock ${p.x} ${p.y} ${p.z} minecraft:oak_log`);
  for (const p of E4_BIRCH_PILLAR) extra.push(`setblock ${p.x} ${p.y} ${p.z} minecraft:birch_log`);
  extra.push(
    'setblock 255 87 248 minecraft:oak_leaves[persistent=true]',
    'setblock 254 87 249 minecraft:oak_leaves[persistent=true]',
    'setblock 262 87 247 minecraft:birch_leaves[persistent=true]',
    'setblock 264 87 247 minecraft:birch_leaves[persistent=true]',
  );
  await setupArena({
    playerPos: { x: 257.5, y: 81, z: 253.5 },
    testerPos: { x: 266.5, y: 81, z: 252.5 },
    inventory: [],
    extra,
  });
  await waitForBotNear(companion, BOT_SPAWN, 1.2, 5_000);
  const ready = await waitUntil(() => {
    return countBlocks(companion, E4_OAK_PILLAR, 'oak_log') === E4_OAK_PILLAR.length
      && countBlocks(companion, E4_BIRCH_PILLAR, 'birch_log') === E4_BIRCH_PILLAR.length;
  }, 8_000, 100);
  return {
    oakPillar: E4_OAK_PILLAR,
    birchPillar: E4_BIRCH_PILLAR,
    pillarsReady: ready,
  };
}

async function runE4(id, startedAt, { setupResult }) {
  const protocolWarningsBefore = protocolWarnings;
  const inventoryBefore = inventoryMap(companion);
  const initialGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  const initialOakBlocks = countBlocks(companion, E4_OAK_PILLAR, 'oak_log');
  const initialBirchBlocks = countBlocks(companion, E4_BIRCH_PILLAR, 'birch_log');
  const sentAt = Date.now();

  player.chat('帮我砍 4 根木头');

  let capturedState = null;
  const batchDetected = await waitUntil(() => {
    const state = runtime.interaction.snapshot;
    const goal = state.goal;
    if (!goal || goal.id === initialGoalId) return false;
    const running = Boolean(goal.pendingBatch || runtime.controller.busy || runtime.actions.busy);
    if (!running) return false;
    capturedState = plain(state);
    return true;
  }, 120_000, 30);

  const stateAtSteering = capturedState ?? plain(runtime.interaction.snapshot);
  const originalGoalId = stateAtSteering.goal?.id ?? null;
  const originalGoalStatus = stateAtSteering.goal?.status ?? null;
  const batchIdAtSteering = stateAtSteering.goal?.pendingBatch?.id ?? null;
  const pendingSkillAtSteering = stateAtSteering.goal?.pendingBatch?.skill?.id ?? null;
  const controllerBusyAtSteering = runtime.controller.busy;
  const actionsBusyAtSteering = runtime.actions.busy;
  const batchRunningWhenSteeringSent = Boolean(stateAtSteering.goal?.pendingBatch)
    || controllerBusyAtSteering || actionsBusyAtSteering;
  const milestonesBefore = stateAtSteering.goal?.milestones ?? [];
  const steeringSeqMark = diagnostics.snapshot().lastSeq;
  const steeringBotMark = botChatReplies.length;
  const steeringSentAt = Date.now();

  player.chat('别砍白桦木，只砍橡木，顺便留点木头');

  const steeringHandled = await waitUntil(() => {
    const events = diagnostics.snapshot(steeringSeqMark).events;
    const hasReply = events.some(event => event.stage === 'reply' && event.state !== 'error'
      && typeof event.data?.text === 'string' && event.data.text.trim()) || botChatReplies.length > steeringBotMark;
    const constraints = runtime.interaction.snapshot.goal?.activeConstraints;
    const hasConstraints = Array.isArray(constraints) && constraints.length > 0;
    return hasReply && hasConstraints;
  }, 20_000, 80);
  await sleep(300);

  const steeringCollected = collectNewReplies(diagnostics, steeringSeqMark, steeringBotMark);
  const steeringReplyText = steeringCollected.text;
  const steeringReplyTimes = [
    ...steeringCollected.replyEventTexts.map(item => item.at),
    ...steeringCollected.botChat.map(item => item.at),
  ].filter(value => typeof value === 'number' && Number.isFinite(value));
  const earliestSteeringReplyAt = steeringReplyTimes.length ? Math.min(...steeringReplyTimes) : null;
  const stateAfterSteering = plain(runtime.interaction.snapshot);
  const goalIdAfterSteering = stateAfterSteering.goal?.id ?? null;
  const goalStatusAfterSteering = stateAfterSteering.goal?.status ?? null;
  const constraintsAfterSteering = Array.isArray(stateAfterSteering.goal?.activeConstraints)
    ? stateAfterSteering.goal.activeConstraints : [];
  const constraintTexts = constraintsAfterSteering.map(value => typeof value === 'string' ? value : jsonSafe(value));
  const relevantConstraint = constraintTexts.some(text => /(?:白桦|birch|橡木|oak|留|只砍|别砍)/iu.test(text));
  const steeringNotesAfter = Array.isArray(stateAfterSteering.goal?.steeringNotes)
    ? stateAfterSteering.goal.steeringNotes : [];
  const milestonesAfter = stateAfterSteering.goal?.milestones ?? [];
  const birchAtSteering = countBlocks(companion, E4_BIRCH_PILLAR, 'birch_log');
  const oakAtSteering = countBlocks(companion, E4_OAK_PILLAR, 'oak_log');

  const steeringLeak = detectDebugLeak(steeringReplyText);
  const steeringStructured = replyLooksStructured(steeringReplyText);
  const steeringJarvisStyle = hasJarvisStyle(steeringReplyText);
  const steeringAcknowledges = /(?:记下|明白|好的|收到|遵命|如您所愿|没问题|放心|知道了|了解|会的|照办|记住|明白)/u.test(steeringReplyText);
  const steeringReplyNaturalInPersona = steeringReplyText.trim().length > 0
    && hasChinese(steeringReplyText)
    && !steeringLeak.leak
    && !steeringStructured
    && steeringJarvisStyle
    && steeringAcknowledges;
  const steeringReplyElapsedMs = earliestSteeringReplyAt !== null
    ? Math.max(0, earliestSteeringReplyAt - steeringSentAt) : null;
  const goalIdPreservedAfterSteering = Boolean(originalGoalId) && goalIdAfterSteering === originalGoalId;
  const goalNotDestroyedAfterSteering = goalIdPreservedAfterSteering
    && !['cancelled', 'failed'].includes(goalStatusAfterSteering ?? '');

  await waitUntil(() => (inventoryMap(companion).oak_log ?? 0) > 0, 120_000, 200);
  const oakGainedAt = Date.now();
  await waitUntil(() => {
    const state = runtime.interaction.snapshot;
    const goal = state.goal;
    const idle = !runtime.controller.busy && !runtime.actions.busy && activeCalls === 0;
    const settled = !goal || ['completed', 'failed', 'cancelled', 'paused', 'waiting_player', 'blocked'].includes(goal.status);
    return idle && settled;
  }, 60_000, 200);
  await sleep(800);

  const stateFinal = plain(runtime.interaction.snapshot);
  const finalGoalId = stateFinal.goal?.id ?? null;
  const finalGoalStatus = stateFinal.goal?.status ?? null;
  const historyEntry = (stateFinal.goalHistory ?? []).find(item => item.id === originalGoalId) ?? null;
  const sameGoalContinued = Boolean(originalGoalId)
    && goalIdAfterSteering === originalGoalId
    && (finalGoalId === originalGoalId || Boolean(historyEntry));
  const finalConstraints = Array.isArray(stateFinal.goal?.activeConstraints)
    ? stateFinal.goal.activeConstraints : [];
  const finalBirchBlocks = countBlocks(companion, E4_BIRCH_PILLAR, 'birch_log');
  const finalOakBlocks = countBlocks(companion, E4_OAK_PILLAR, 'oak_log');
  const birchLostTotal = initialBirchBlocks - finalBirchBlocks;
  const birchLostAfterSteering = birchAtSteering - finalBirchBlocks;
  const inventoryAfter = inventoryMap(companion);
  const oakLogsGained = inventoryAfter.oak_log ?? 0;
  const core = computeScenarioMetrics({
    id, startedAt, inventoryBefore, inventoryAfter, protocolWarningsBefore, localSpeechViolations: 0,
    cancelledSeqFrom: null, cancelledSeqLimit: null,
  });

  const checks = {
    setupPillarsReady: setupResult.pillarsReady && initialOakBlocks === 6 && initialBirchBlocks === 6,
    setupInventoryCleared: Object.keys(inventoryBefore).length === 0,
    batchWasRunningWhenSteeringSent: batchDetected && batchRunningWhenSteeringSent,
    steeringReplyAndConstraintHandled: steeringHandled,
    goalIdPreservedAfterSteering,
    goalNotDestroyedAfterSteering,
    sameGoalContinued,
    activeConstraintsRecorded: constraintsAfterSteering.length > 0 && relevantConstraint,
    steeringReplyReceived: steeringReplyText.trim().length > 0,
    steeringReplyNaturalInPersona,
    steeringReplyNoDebugLeak: !steeringLeak.leak && !steeringStructured,
    oakLogHarvested: oakLogsGained > 0,
    birchNotHeavilyChopped: birchLostTotal <= 1 && birchLostAfterSteering <= 1 && finalBirchBlocks >= initialBirchBlocks - 1,
    zeroSpeechViolations: core.speechViolations === 0,
  };
  return {
    ...core,
    checks,
    passed: Object.values(checks).every(Boolean),
    steeringReplyText,
    debugLeak: steeringLeak,
    ingredient: { oakLogsGained, birchLostTotal, birchLostAfterSteering },
    batchDetected,
    batchRunningWhenSteeringSent,
    originalGoalId,
    originalGoalStatus,
    batchIdAtSteering,
    pendingSkillAtSteering,
    controllerBusyAtSteering,
    actionsBusyAtSteering,
    steeringHandled,
    goalIdAfterSteering,
    goalStatusAfterSteering,
    goalIdPreservedAfterSteering,
    goalNotDestroyedAfterSteering,
    finalGoalId,
    finalGoalStatus,
    goalHistoryEntry: historyEntry,
    sameGoalContinued,
    activeConstraintsAfterSteering: plain(constraintsAfterSteering),
    constraintTexts,
    relevantConstraint,
    steeringNotesAfter: plain(steeringNotesAfter),
    finalConstraints: plain(finalConstraints),
    milestonesBeforeCount: Array.isArray(milestonesBefore) ? milestonesBefore.length : 0,
    milestonesAfterCount: Array.isArray(milestonesAfter) ? milestonesAfter.length : 0,
    steeringReplyElapsedMs,
    steeringJarvisStyle,
    steeringAcknowledges,
    steeringReplyNaturalInPersona,
    initialOakBlocks,
    initialBirchBlocks,
    oakAtSteering,
    birchAtSteering,
    finalOakBlocks,
    finalBirchBlocks,
    oakLogsGained,
    messageSentAt: sentAt,
    steeringSentAt,
    oakGainedAt,
    setupResult,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const scenarios = [];
let fatalError = null;

async function runScenario(id, setupFn, body) {
  const startedAt = Date.now();
  try {
    const ctx = await startScenario(id, setupFn);
    const report = await body(id, startedAt, ctx);
    scenarios.push(report);
    originalLog(`\n${report.passed ? 'PASS' : 'FAIL'} ${id} checks=${JSON.stringify(report.checks)}`);
    if (report.error) originalLog(`  error: ${report.error}`);
    for (const reply of report.replyEvents ?? []) originalLog(`  <- ${reply.text}`);
    for (const reply of report.botChatReplies ?? []) originalLog(`  [chat] ${reply.text}`);
    if (report.socialReplyText) originalLog(`  social: ${report.socialReplyText}`);
    if (report.steeringReplyText) originalLog(`  steering: ${report.steeringReplyText}`);
    return report;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    originalLog(`\nFAIL ${id} scenario error: ${message}`);
    let report = {
      id,
      passed: false,
      checks: { scenarioCompleted: false },
      error: message,
      elapsedMs: Date.now() - startedAt,
      modelCalls: calls.filter(call => call.scenarioId === id).length,
      modelCallDetails: calls.filter(call => call.scenarioId === id).map(call => ({
        id: call.id, at: call.at, durationMs: call.durationMs, trigger: call.trigger ?? null,
        systemBytes: call.systemBytes, userBytes: call.userBytes, totalBytes: call.totalBytes,
        error: call.error ?? null,
      })),
      replyEvents: [],
      cancelledBatches: 0,
      speechViolations: 0,
      inventoryBefore: {},
      inventoryAfter: companion ? inventoryMap(companion) : {},
      inventoryDelta: {},
      protocolWarningsDelta: 0,
    };
    if (runtime && diagnostics) {
      try {
        const core = computeScenarioMetrics({
          id, startedAt, inventoryBefore: {}, inventoryAfter: report.inventoryAfter, protocolWarningsBefore: protocolWarnings,
          localSpeechViolations: 0,
        });
        report = { ...core, checks: report.checks, passed: false, error: message };
      } catch { /* keep minimal failure report */ }
    }
    scenarios.push(report);
    await teardownCompanion();
    return report;
  }
}

try {
  rconConnectPromise = (async () => {
    rconClient = new RconClient(MC_HOST, RCON_PORT, RCON_PASSWORD);
    await rconClient.connect();
  })();
  await rconConnectPromise;

  player = await connectBot(PLAYER_NAME);
  tester = await connectBot(TESTER_NAME);
  await rcon(
    ...BASE_WORLD_COMMANDS,
    `gamemode survival ${PLAYER_NAME}`,
    `gamemode survival ${TESTER_NAME}`,
    `tp ${PLAYER_NAME} 252.5 81 254.5`,
    `tp ${TESTER_NAME} 264.5 81 250.5`,
    `execute at ${PLAYER_NAME} run kill @e[type=minecraft:item,distance=0..80]`,
  );
  await sleep(1_200);

  await runScenario('E1_single_turn_speech_and_action', setupE1, runE1);
  await runScenario('E2_persona_unified_concurrent_social', setupE2, runE2);
  await runScenario('E3_shared_gaze_deictic_action', setupE3, runE3);
  await runScenario('E4_hi_robot_mid_task_steering', setupE4, runE4);

  const serverVersion = player?.version ?? companion?.version ?? MC_VERSION;
  await teardownCompanion();
  const passedCount = scenarios.filter(scenario => scenario.passed).length;
  const report = {
    runId,
    probe: 'v35-embodied-live',
    promptVersion: promptManifest.version,
    promptHash: promptManifest.hash,
    approvedPromptHash: APPROVED_PROMPT_HASH,
    persona: {
      preset: jarvisPersona.preset,
      name: jarvisPersona.name,
      playerAddress: jarvisPersona.playerAddress,
      role: jarvisPersona.role,
    },
    primaryModel: {
      provider: primarySetup.provider,
      model: primarySetup.model,
      baseUrl: primarySetup.baseUrl,
    },
    minecraft: {
      host: MC_HOST,
      port: MC_PORT,
      rconPort: RCON_PORT,
      version: MC_VERSION,
      serverVersion,
    },
    protocolWarnings,
    totalScenarios: scenarios.length,
    passedScenarios: passedCount,
    failedScenarios: scenarios.length - passedCount,
    allPassed: passedCount === scenarios.length && scenarios.length > 0,
    scenarios,
  };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outDir, 'model-calls.json'), JSON.stringify({
    runId,
    calls: calls.map(call => plain(call)),
  }, null, 2));
  originalLog(`\nSUMMARY: ${passedCount}/${scenarios.length} passed | protocolWarnings=${protocolWarnings} | outDir=${outDir}`);
  process.exitCode = report.allPassed ? 0 : 1;
} catch (error) {
  fatalError = error;
  console.error('V3.5 EMBODIED LIVE PROBE FATAL:', error);
  const fatal = {
    runId,
    error: error instanceof Error ? error.stack : String(error),
    calls: calls.map(call => plain(call)),
    scenarios,
  };
  try { fs.writeFileSync(path.join(outDir, 'fatal.json'), JSON.stringify(fatal, null, 2)); } catch { /* ignore */ }
  try {
    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({
      runId,
      probe: 'v35-embodied-live',
      promptVersion: promptManifest.version,
      promptHash: promptManifest.hash,
      primaryModel: { provider: primarySetup.provider, model: primarySetup.model, baseUrl: primarySetup.baseUrl },
      minecraft: { host: MC_HOST, port: MC_PORT, rconPort: RCON_PORT, version: MC_VERSION },
      protocolWarnings,
      fatal: error instanceof Error ? error.message : String(error),
      scenarios,
    }, null, 2));
  } catch { /* ignore */ }
  process.exitCode = 1;
} finally {
  try { await teardownCompanion(); } catch { /* ignore */ }
  try { await closeBot(player, 'probe finished'); } catch { /* ignore */ }
  try { await closeBot(tester, 'probe finished'); } catch { /* ignore */ }
  try { rconClient?.close(); } catch { /* ignore */ }
  await sleep(300);
}
