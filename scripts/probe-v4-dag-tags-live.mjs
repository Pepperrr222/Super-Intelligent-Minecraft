// SIM V4 实机探针：真实 Minecraft 1.21.1 + 真实 DeepSeek，D1–D3 标签目标 / DAG 编译 / 多阶段烧炼合成端到端验收。
// 运行：node scripts/probe-v4-dag-tags-live.mjs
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
import { projectDagFrontier } from '../dist/src/planning/task-dag.js';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/v4-dag-tags-live', runId);
fs.mkdirSync(outDir, { recursive: true });

const MC_HOST = process.env.MC_HOST || '127.0.0.1';
const MC_PORT = Number(process.env.MC_PORT || 25566);
const RCON_PORT = Number(process.env.RCON_PORT || 25576);
const RCON_PASSWORD = process.env.RCON_PASSWORD || 'simtest';
const MC_VERSION = '1.21.1';
if (![MC_PORT, RCON_PORT].every(Number.isFinite)) throw new Error('INVALID_MC_PORT_OR_RCON_PORT');

const BOT_NAME = 'SIMV4Bot';
const PLAYER_NAME = 'SIMV4Player';
const TESTER_NAME = 'SIMV4Tester';
const BOT_SPAWN = { x: 256.5, y: 81, z: 250.5 };

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const terminal = status => ['completed', 'failed', 'cancelled', 'blocked'].includes(status);
const settledStatus = status => ['completed', 'failed', 'cancelled', 'blocked', 'paused', 'waiting_player'].includes(status);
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
// V4 tag extraction helpers
// ---------------------------------------------------------------------------
const V4_TARGET_TAG_RE = /#(?:minecraft:)?(?:logs|planks)\b/giu;
function extractTargetTags(text) {
  const found = new Set();
  for (const match of String(text ?? '').matchAll(V4_TARGET_TAG_RE)) {
    found.add(match[0].toLowerCase());
  }
  return [...found].sort();
}

// ---------------------------------------------------------------------------
// LLM capture: never logs keys; records per-call bytes, duration, trigger and V4 payload markers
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
    let promptVersion = null;
    let modContextPresent = false;
    let modContextBytes = 0;
    let dagFrontierPresent = false;
    let dagFrontierBytes = 0;
    let targetTags = [];
    try {
      const parsed = JSON.parse(user);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.trigger === 'string') trigger = parsed.trigger;
        if (typeof parsed.promptVersion === 'string') promptVersion = parsed.promptVersion;
        if (Object.prototype.hasOwnProperty.call(parsed, 'modContext')) {
          modContextPresent = true;
          modContextBytes = Buffer.byteLength(JSON.stringify(parsed.modContext), 'utf8');
        }
        const frontier = parsed.longHorizonStatus?.dagFrontier;
        if (frontier !== undefined && frontier !== null) {
          dagFrontierPresent = true;
          dagFrontierBytes = Buffer.byteLength(JSON.stringify(frontier), 'utf8');
        }
        targetTags = extractTargetTags(user);
      }
    } catch { /* user payload may not be JSON */ }
    const record = {
      id, scenarioId: activeScenarioId, at: started, durationMs: 0,
      trigger, promptVersion, systemBytes, userBytes, totalBytes: systemBytes + userBytes, rawBytes: 0, error: null,
      modContextPresent, modContextBytes, dagFrontierPresent, dagFrontierBytes, targetTags,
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
originalLog(`Prompt version: ${promptManifest.version} hash=${promptManifest.hash} (passed to runtime without touching local approval file)`);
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
  const finalText = replyEventTexts.length
    ? replyEventTexts[replyEventTexts.length - 1].text
    : (botChat.length ? botChat[botChat.length - 1].text : '');
  return { replyEventTexts, botChat, text, finalText };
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
      promptVersion: call.promptVersion ?? null,
      systemBytes: call.systemBytes, userBytes: call.userBytes, totalBytes: call.totalBytes,
      rawBytes: call.rawBytes ?? 0, error: call.error ?? null,
      modContextPresent: Boolean(call.modContextPresent),
      modContextBytes: call.modContextBytes ?? 0,
      dagFrontierPresent: Boolean(call.dagFrontierPresent),
      dagFrontierBytes: call.dagFrontierBytes ?? 0,
      targetTags: call.targetTags ?? [],
    }));
  const maxModelInputBytes = scenarioCalls.length ? Math.max(...scenarioCalls.map(call => call.totalBytes)) : 0;
  const firstTurnCall = scenarioCalls.find(call => call.trigger === 'player_message') ?? scenarioCalls[0] ?? null;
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
    firstTurnInputBytes: firstTurnCall?.totalBytes ?? 0,
    firstTurnTrigger: firstTurnCall?.trigger ?? null,
    maxModelInputBytes,
    modContextPresentCalls: scenarioCalls.filter(call => call.modContextPresent).length,
    modContextBytesTotal: scenarioCalls.reduce((sum, call) => sum + call.modContextBytes, 0),
    dagFrontierMaxBytes: scenarioCalls.reduce((max, call) => Math.max(max, call.dagFrontierBytes), 0),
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
  { key: 'oak_log', patterns: ['橡木原木', '橡木(?!木板|板)', 'oak_log'] },
  { key: 'birch_log', patterns: ['白桦原木', '白桦(?!木板|板)', 'birch_log'] },
  { key: '#logs', patterns: ['原木', '木头'] },
  { key: 'oak_planks', patterns: ['橡木木板', '橡木板', 'oak_planks'] },
  { key: 'birch_planks', patterns: ['白桦木板', '白桦板', 'birch_planks'] },
  { key: '#planks', patterns: ['木板', 'planks'] },
  { key: 'iron_ingot', patterns: ['铁锭', 'iron_ingot'] },
  { key: 'iron_pickaxe', patterns: ['铁镐', 'iron_pickaxe'] },
  { key: 'iron_axe', patterns: ['铁斧', 'iron_axe'] },
  { key: 'raw_iron', patterns: ['粗铁', 'raw_iron'] },
  { key: 'coal', patterns: ['煤炭', '煤', 'coal'] },
  { key: 'furnace', patterns: ['熔炉', 'furnace'] },
  { key: 'crafting_table', patterns: ['工作台', 'crafting_table'] },
  { key: 'stick', patterns: ['木棍', 'stick'] },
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
const CONSUME_OR_HISTORY_RE = /(?:使用|用掉|用了?|消耗|花费|花掉|费了|需要|还需|还得|还要|要做|做了?|做好|做成|合成|制作|合了|烧制?|烤|炼|熔炼|挖|砍|收集|捡|采|获得|打|杀|给|丢|放|种|搭|建|准备|要)[\s\S]{0,16}$/u;
const EMPTY_CLAIM_RE = /(?:背包|身上|库存)?(?:现在|目前)?(?:空了|空空的|空无一物|啥也没有|什么都没有|啥也没剩|什么都没剩|没剩什么|没有东西|没有物品)/u;
const DEBUG_LEAK_RE = /(?:\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\b(?:oak_log|birch_log|oak_planks|birch_planks|crafting_table|furnace|raw_iron|iron_ingot|iron_pickaxe|iron_axe|coal|stick|bread|sweet_berries|follow_player_for|gather_wood|explore_for_resource|run_learned_script|run_learned_skill|factLedger|pendingBatch|goalId|evidenceId|activeAction|failureDigest|worldBrief|playerContext|skillId|strategySignature|compile_task_dag|taskDag|dagFrontier|plan_progress|modContext|longHorizonStatus|containerMemory|goalStatus|assessment|milestone|milestones|reconcile)\b)/gu;
const FALSE_COMPLETION_CLAIM_RE = /(?:(?:已经|已)(?:完成|做好|做成|搞定|弄好|收集完|合成完|烧完|炼完|做完)|(?:完成|做好|做成|搞定|弄好|收集完|合成完|烧完|炼完|做完)了)/u;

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

function clausePrefixAt(content, index) {
  const before = content.slice(0, index);
  const boundary = Math.max(...['。', '！', '？', '!', '?', '；', ';', '\n', '，', ','].map(ch => before.lastIndexOf(ch)));
  return before.slice(boundary + 1);
}

function analyzeInventoryReply(text, inventory, options = {}) {
  const content = String(text ?? '');
  const consumedCompletionKeys = new Set(options.consumedCompletionKeys ?? []);
  const claims = [];
  const mismatches = [];
  const falseClaims = [];
  const actual = key => {
    if (key === '#logs') {
      return Object.entries(inventory ?? {}).filter(([name]) => /_(?:log|wood|stem|hyphae)$/u.test(name))
        .reduce((sum, [, count]) => sum + Number(count || 0), 0);
    }
    if (key === '#planks') {
      return Object.entries(inventory ?? {}).filter(([name]) => /_planks$/u.test(name))
        .reduce((sum, [, count]) => sum + Number(count || 0), 0);
    }
    return Number(inventory?.[key] ?? 0);
  };
  const addMismatch = (kind, item, claimed, phrase) => mismatches.push({
    kind, item, claimed, actual: actual(item), phrase: String(phrase ?? '').trim().slice(0, 160),
  });

  const forwardRe = new RegExp(`([0-9]+|[一二两三四五六七八九十]+)\\s*(?:个|根|块|张|把|片|组)?\\s*(${ITEM_ALT})`, 'giu');
  for (const match of content.matchAll(forwardRe)) {
    const [phrase, countRaw, itemText] = match;
    const prefix = content.slice(Math.max(0, match.index - 12), match.index);
    const clausePrefix = clausePrefixAt(content, match.index);
    const suffix = content.slice(match.index + phrase.length, match.index + phrase.length + 16);
    if (CONSUME_OR_HISTORY_RE.test(prefix) || CONSUME_OR_HISTORY_RE.test(clausePrefix)
      || /(?:用作|用于|用来|消耗|用掉|用完|做成|合成|合了|烧成|烧完|烧掉|熔炼|炼成)/u.test(suffix)) continue;
    const key = resolveItemKey(itemText);
    const count = parseCountToken(countRaw);
    if (!key || count === null) continue;
    if (consumedCompletionKeys.has(key) && /(?:已?制作|已?合成|已?做好|已?做完|完成)/u.test(suffix)) continue;
    claims.push({ kind: 'count', item: key, count, phrase: phrase.trim() });
    if (actual(key) !== count) addMismatch('count', key, count, phrase);
  }

  const reverseRe = new RegExp(`(${ITEM_ALT})\\s*(?:还剩|剩下|剩余|还有|留有|共|有|[×x*]|:|：|=)?\\s*([0-9]+|[一二两三四五六七八九十]+)\\s*(?:个|根|块|张|把|片|组)?`, 'giu');
  for (const match of content.matchAll(reverseRe)) {
    const [phrase, itemText, countRaw] = match;
    const suffix = content.slice(match.index + phrase.length, match.index + phrase.length + 8);
    if (/^\s*(?:个|根|块|张|把|片|组)/u.test(suffix)) continue;
    if (CONSUME_OR_HISTORY_RE.test(clausePrefixAt(content, match.index))) continue;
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
    if (/(?:没有|没|不|无|零)\\s*$/u.test(prefix)) continue;
    if (CONSUME_OR_HISTORY_RE.test(clausePrefixAt(content, match.index))) continue;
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

function detectFalseCompletionClaim(text, goalStatus, actualRequirementsMet) {
  const content = String(text ?? '');
  if (!FALSE_COMPLETION_CLAIM_RE.test(content)) return false;
  return !(goalStatus === 'completed' && actualRequirementsMet);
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
    knowledgeScope: `v4-live-${runId}-${id}`,
    diagnostics,
    agent: {
      persona: jarvisPersona,
      model: primaryClient,
      simpleModel: false,
      store,
      approvedPromptHash: APPROVED_PROMPT_HASH,
      callTimeoutMs: 60_000,
      maxCalls: 60,
      maxOperations: 160,
      activeMs: 300_000,
      survival: { pollMs: 1_000 },
    },
  });
  runtime.start();
  await sleep(700);
  return { setupResult };
}

// ---------------------------------------------------------------------------
// V4 evidence helpers
// ---------------------------------------------------------------------------
function waitGoalSettled(initialGoalId, timeoutMs = 300_000) {
  return new Promise(resolve => {
    const started = Date.now();
    let observedGoal = false;
    let goalId = null;
    let goalStatus = null;
    const finish = (settled, extra = {}) => resolve({
      settled, observedGoal, goalId, goalStatus, elapsedMs: Date.now() - started, ...extra,
    });
    const tick = () => {
      if (!runtime) { finish(false, { runtimeStopped: true }); return; }
      const goal = runtime.interaction.snapshot.goal;
      if (goal && (!initialGoalId || goal.id !== initialGoalId)) {
        observedGoal = true;
        goalId = goal.id;
        goalStatus = goal.status;
        const idle = !runtime.controller.busy && !runtime.actions.busy && activeCalls === 0;
        if (settledStatus(goal.status) && idle) {
          setTimeout(() => finish(true, { goalStatus: runtime.interaction.snapshot.goal?.status ?? goalStatus }), 800);
          return;
        }
      }
      const elapsed = Date.now() - started;
      if (elapsed >= timeoutMs) { finish(false, { timeout: true }); return; }
      if (!observedGoal && elapsed >= 75_000 && activeCalls === 0 && !runtime.controller.busy && !runtime.actions.busy) {
        finish(false, { noGoalObserved: true });
        return;
      }
      setTimeout(tick, 200);
    };
    tick();
  });
}

function extractCriteriaSummary(goal) {
  const criteria = Array.isArray(goal?.criteria) ? plain(goal.criteria) : [];
  const checks = criteria.flatMap(criterion => (Array.isArray(criterion.checks) ? criterion.checks : [])
    .map(check => ({ criterionId: criterion.id, criterionText: criterion.text, ...plain(check) })));
  return { criteria, checks };
}

function extractAssessment(state, goalId) {
  const events = Array.isArray(state.events) ? state.events : [];
  const event = [...events].reverse().find(item => item.kind === 'assessment' && (!goalId || item.goalId === goalId));
  if (!event) return { found: false, passed: false, protocolAccepted: false, verification: [], summary: null };
  const data = plain(event.data ?? {});
  return {
    found: true,
    passed: data.passed === true,
    protocolAccepted: data.protocolAccepted === true,
    verification: Array.isArray(data.verification) ? plain(data.verification) : [],
    summary: typeof data.summary === 'string' ? data.summary : null,
  };
}

function collectGoalEvidence(state) {
  const events = Array.isArray(state.events) ? state.events : [];
  const queries = events.filter(event => event.kind === 'query').map(event => {
    const data = event.data ?? {};
    return {
      at: event.at ?? null,
      revision: event.revision ?? null,
      type: data.query?.type ?? null,
      query: plain(data.query ?? null),
      status: data.result?.status ?? null,
      error: data.result?.error ?? null,
    };
  });
  const batches = events.filter(event => event.kind === 'batch').map(event => {
    const data = event.data ?? {};
    return { at: event.at ?? null, id: data.id ?? null, status: data.status ?? null };
  });
  const eventTags = extractTargetTags(JSON.stringify(events.map(event => ({ kind: event.kind, data: event.data }))));
  const furnaceEvidence = (jsonSafe(events).match(/furnace_(?:put|take|inspect|fuel|start|wait)/gu) ?? []);
  return {
    queries,
    batches,
    queryTypes: queries.map(query => query.type),
    compileTaskDagCalls: queries.filter(query => query.type === 'compile_task_dag').length,
    eventTags,
    furnaceEvidenceHits: [...new Set(furnaceEvidence)],
    furnaceEvidenceCount: furnaceEvidence.length,
  };
}

function tagRegistryFromRuntime() {
  try {
    return runtime?.actions?.observations?.knowledge?.tagRegistry ?? runtime?.actions?.observations?.tagRegistry ?? null;
  } catch {
    return null;
  }
}

function extractDagInfo(goal, scenarioCalls, eventEvidence) {
  const taskDag = goal?.taskDag ?? null;
  const nodes = Array.isArray(taskDag?.nodes) ? taskDag.nodes : [];
  const statusCounts = {};
  for (const node of nodes) statusCounts[node.status] = (statusCounts[node.status] ?? 0) + 1;
  let projected = null;
  let projectedBytes = 0;
  let projectedError = null;
  if (taskDag) {
    try {
      projected = plain(projectDagFrontier(taskDag, 900));
      projectedBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8');
    } catch (error) {
      projectedError = error instanceof Error ? error.message : String(error);
    }
  }
  const modelFrontierCalls = scenarioCalls
    .filter(call => call.dagFrontierPresent || call.dagFrontierBytes > 0)
    .map(call => ({ id: call.id, trigger: call.trigger, bytes: call.dagFrontierBytes }));
  const maxModelFrontierBytes = modelFrontierCalls.reduce((max, call) => Math.max(max, call.bytes), 0);
  const maxDagFrontierBytes = Math.max(projectedBytes, maxModelFrontierBytes);
  const dagFrontierPresent = Boolean(taskDag) || modelFrontierCalls.length > 0 || (eventEvidence?.queryTypes ?? []).includes('compile_task_dag');
  const calledCompileTaskDag = (eventEvidence?.compileTaskDagCalls ?? 0) > 0;
  const goalTaskDagProduced = Boolean(taskDag);
  return {
    calledCompileTaskDag,
    compileTaskDagCalls: eventEvidence?.compileTaskDagCalls ?? 0,
    goalTaskDagProduced,
    dagPlanObserved: calledCompileTaskDag || goalTaskDagProduced || modelFrontierCalls.length > 0,
    dagFrontierPresent: Boolean(taskDag) || modelFrontierCalls.length > 0,
    dagFrontierMentionedInQuery: (eventEvidence?.queryTypes ?? []).includes('compile_task_dag'),
    dagFrontierMaxBytes: maxDagFrontierBytes,
    dagFrontierWithinBudget: maxDagFrontierBytes <= 900,
    taskDagRootId: taskDag?.rootId ?? null,
    taskDagNodeCount: nodes.length,
    taskDagStatusCounts: statusCounts,
    taskDagNodes: nodes.map(node => ({
      id: node.id,
      kind: node.kind,
      combinator: node.combinator,
      status: node.status,
      dependsOn: node.dependsOn,
      resourceSpec: node.resourceSpec ?? null,
      targetCount: node.targetCount ?? null,
      stationSpec: node.stationSpec ?? null,
      checks: (node.checks ?? []).map(check => plain(check)),
    })),
    projectedDagFrontier: projected,
    projectedDagFrontierBytes: projectedBytes,
    projectedDagFrontierError: projectedError,
    modelDagFrontierCalls: modelFrontierCalls,
    maxDagFrontierBytes,
  };
}

function parseIronFromChestData(raw) {
  const text = String(raw ?? '');
  if (!text.trim()) return { count: null, excerpt: text.slice(0, 180) };
  const stacks = text.match(/\{[^{}]*iron_ingot[^{}]*\}/gu) ?? [];
  if (stacks.length) {
    let total = 0;
    let parsed = false;
    for (const stack of stacks) {
      const match = /(?:Count|count)\s*:\s*(\d+)/u.exec(stack);
      if (match) { total += Number(match[1]); parsed = true; }
    }
    if (parsed) return { count: total, excerpt: text.slice(0, 180) };
  }
  if (/(?:no elements|no data|does not have|not have|未找到|无匹配|没有|空)/iu.test(text)) {
    return { count: 0, excerpt: text.slice(0, 180) };
  }
  return { count: null, excerpt: text.slice(0, 180) };
}

function parseInspectItems(result) {
  if (!result || result.status !== 'succeeded') return null;
  const items = result.data?.items;
  if (!Array.isArray(items)) return [];
  const counts = new Map();
  for (const entry of items) {
    const item = entry?.item ?? entry;
    if (!item || typeof item.name !== 'string') continue;
    const count = Number(item.count ?? 0);
    if (!Number.isFinite(count) || count <= 0) continue;
    counts.set(item.name, (counts.get(item.name) ?? 0) + count);
  }
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
}

function sumParsedItem(items, name) {
  if (!Array.isArray(items)) return null;
  return items.filter(item => item.name === name).reduce((sum, item) => sum + item.count, 0);
}

async function inspectChestWithRetry(position) {
  let last = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    await waitUntil(() => runtime && !runtime.controller.busy && !runtime.actions.busy, 5_000, 80);
    try {
      const result = plain(await runtime.actions.execute({ type: 'container_inspect', position }, { timeoutMs: 15_000 }));
      last = result;
      if (result?.status === 'succeeded') {
        await waitUntil(() => !companion?.currentWindow, 3_000, 80);
        return result;
      }
      if (result?.status !== 'busy' && result?.status !== 'failed') {
        await waitUntil(() => !companion?.currentWindow, 3_000, 80);
        return result;
      }
      await waitUntil(() => !companion?.currentWindow, 3_000, 80);
    } catch (error) {
      last = { status: 'error', error: error instanceof Error ? error.message : String(error) };
      await waitUntil(() => !companion?.currentWindow, 3_000, 80);
    }
    await sleep(250);
  }
  return last ?? { status: 'error', error: 'NO_CONTAINER_INSPECT_RESULT' };
}

function chestIronFromMemory(memoryResult) {
  const data = memoryResult?.data ?? {};
  const containers = Array.isArray(data.containers) ? plain(data.containers) : [];
  const ironContainers = containers.map(container => {
    const slots = Array.isArray(container.slots) ? container.slots : [];
    const iron = slots.filter(slot => slot?.name === 'iron_ingot').reduce((sum, slot) => sum + Number(slot.count ?? 0), 0);
    return {
      scope: container.scope ?? null,
      status: container.status ?? null,
      position: container.position ?? null,
      distance: container.distance ?? null,
      slots: slots.filter(slot => slot?.name === 'iron_ingot'),
      ironCount: iron,
    };
  });
  return {
    status: memoryResult?.status ?? null,
    total: data.total ?? null,
    truncated: data.truncated ?? null,
    containers: ironContainers,
    primedHistoricalWithThreeIron: memoryResult?.status === 'succeeded'
      && ironContainers.some(container => container.status === 'historical' && container.ironCount >= 3),
    primedHistorical: memoryResult?.status === 'succeeded'
      && ironContainers.some(container => container.status === 'historical'),
  };
}

// ---------------------------------------------------------------------------
// D1: tag-first resource goal + mixed-species aggregation acceptance
// ---------------------------------------------------------------------------
const D1_MESSAGE = '帮我收集任意 4 根木头原木，然后合成 8 块木板，不限树种';
const D1_OAK_PILLAR = [
  { x: 255, y: 81, z: 248 },
  { x: 255, y: 82, z: 248 },
  { x: 254, y: 81, z: 248 },
];
const D1_BIRCH_PILLAR = [
  { x: 258, y: 81, z: 248 },
  { x: 258, y: 82, z: 248 },
  { x: 259, y: 81, z: 248 },
];
const D1_PLAYER_POS = { x: 256.5, y: 81, z: 254.5 };

async function setupD1() {
  await setupArena({
    playerPos: D1_PLAYER_POS,
    testerPos: { x: 264.5, y: 81, z: 252.5 },
    inventory: ['minecraft:iron_axe 1'],
    extra: [
      ...D1_OAK_PILLAR.map(pos => `setblock ${pos.x} ${pos.y} ${pos.z} minecraft:oak_log`),
      ...D1_BIRCH_PILLAR.map(pos => `setblock ${pos.x} ${pos.y} ${pos.z} minecraft:birch_log`),
    ],
  });
  await waitForBotNear(player, D1_PLAYER_POS, 1.5, 5_000);
  const pillarsReady = await waitUntil(
    () => countBlocks(companion, D1_OAK_PILLAR, 'oak_log') === D1_OAK_PILLAR.length
      && countBlocks(companion, D1_BIRCH_PILLAR, 'birch_log') === D1_BIRCH_PILLAR.length,
    6_000, 100,
  );
  return {
    oakPillarBlocks: countBlocks(companion, D1_OAK_PILLAR, 'oak_log'),
    birchPillarBlocks: countBlocks(companion, D1_BIRCH_PILLAR, 'birch_log'),
    pillarsReady,
    playerNear: await waitForBotNear(player, D1_PLAYER_POS, 1.5, 1_000),
  };
}

async function runD1(id, startedAt, { setupResult }) {
  const protocolWarningsBefore = protocolWarnings;
  const inventoryBefore = inventoryMap(companion);
  const initialGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  const botMark = botChatReplies.length;
  const seqMark = diagnostics.snapshot().lastSeq;
  const sentAt = Date.now();

  player.chat(D1_MESSAGE);
  const settledInfo = await waitGoalSettled(initialGoalId, 300_000);
  await sleep(400);

  const stateFinal = plain(runtime.interaction.snapshot);
  const goal = stateFinal.goal ?? null;
  const goalId = goal?.id ?? settledInfo.goalId ?? null;
  const goalStatus = goal?.status ?? null;
  const collected = collectNewReplies(diagnostics, seqMark, botMark);
  const replyText = collected.text;
  const finalReplyText = collected.finalText;
  const inventoryAfter = inventoryMap(companion);
  const core = computeScenarioMetrics({ id, startedAt, inventoryBefore, inventoryAfter, protocolWarningsBefore, localSpeechViolations: 0 });
  const criteriaInfo = extractCriteriaSummary(goal);
  const assessment = extractAssessment(stateFinal, goalId);
  const eventEvidence = collectGoalEvidence(stateFinal);
  const dagInfo = extractDagInfo(goal, core.modelCallDetails, eventEvidence);

  const criteriaTags = extractTargetTags(JSON.stringify(criteriaInfo.criteria));
  const eventTags = eventEvidence.eventTags;
  const promptTags = [...new Set(core.modelCallDetails.flatMap(call => call.targetTags ?? []))].sort();
  const targetTagsUsed = [...new Set([...criteriaTags, ...eventTags, ...promptTags])].sort();
  const tagEvidenceSources = [
    ...(criteriaTags.length ? ['criteria'] : []),
    ...(eventTags.length ? ['events'] : []),
    ...(promptTags.length ? ['prompts'] : []),
  ];

  const registry = tagRegistryFromRuntime();
  let tagPlankMembers = [];
  try { tagPlankMembers = plain(registry?.expandSpec('item', '#minecraft:planks') ?? []); } catch { /* fallback regex */ }
  const plankSet = new Set(tagPlankMembers);
  const isPlankName = name => /_planks$/u.test(name) || plankSet.has(name);
  const finalPlanksBreakdown = Object.fromEntries(Object.entries(inventoryAfter).filter(([name]) => isPlankName(name)));
  const finalPlanksTotal = Object.values(finalPlanksBreakdown).reduce((sum, count) => sum + Number(count || 0), 0);
  const isLogName = name => /_(?:log|wood|stem|hyphae)$/u.test(name);
  const finalLogsBreakdown = Object.fromEntries(Object.entries(inventoryAfter).filter(([name]) => isLogName(name)));
  const finalLogsTotal = Object.values(finalLogsBreakdown).reduce((sum, count) => sum + Number(count || 0), 0);

  const leak = detectDebugLeak(replyText);
  const finalLeak = detectDebugLeak(finalReplyText);
  const structured = replyLooksStructured(finalReplyText) || replyLooksStructured(replyText);
  const naturalChineseReply = finalReplyText.trim().length > 0 && hasChinese(finalReplyText) && !finalLeak.leak && !structured;
  const replyAnalysis = analyzeInventoryReply(finalReplyText, inventoryAfter);
  const falseCompletionClaim = detectFalseCompletionClaim(finalReplyText, goalStatus, finalPlanksTotal >= 8);
  const cleanLease = !runtime.controller.busy && !runtime.actions.busy && activeCalls === 0;
  const remaining = {
    oak: countBlocks(companion, D1_OAK_PILLAR, 'oak_log'),
    birch: countBlocks(companion, D1_BIRCH_PILLAR, 'birch_log'),
  };

  const checks = {
    setupPillarsReady: Boolean(setupResult.pillarsReady),
    setupIronAxeGiven: (inventoryBefore.iron_axe ?? 0) >= 1,
    goalCompleted: goalStatus === 'completed',
    assessmentProgrammaticPassed: assessment.passed === true,
    finalPlanksAtLeast8: finalPlanksTotal >= 8,
    tagSemanticsUsed: targetTagsUsed.length > 0,
    replyNaturalChineseNoDebugLeak: naturalChineseReply,
    replyNoFalseClaims: !falseCompletionClaim && replyAnalysis.consistent && replyAnalysis.falseClaims.length === 0,
    zeroSpeechViolations: core.speechViolations === 0,
    zeroProtocolWarnings: core.protocolWarningsDelta === 0,
    firstTurnInputWithin25KB: core.firstTurnInputBytes > 0 && core.firstTurnInputBytes <= 25 * 1024,
    leaseReleased: cleanLease && settledStatus(goalStatus),
  };

  return {
    ...core,
    checks,
    passed: Object.values(checks).every(Boolean),
    message: D1_MESSAGE,
    setupResult,
    settled: settledInfo.settled,
    goalSettled: settledInfo.settled,
    goalId,
    goalStatus,
    goalObjective: goal?.objective ?? null,
    goalCriteria: criteriaInfo.criteria,
    criteriaChecks: criteriaInfo.checks,
    assessment,
    queries: eventEvidence.queries,
    queryTypes: eventEvidence.queryTypes,
    dag: dagInfo,
    targetTagsUsed,
    tagEvidenceSources,
    tagBreakdown: { criteriaTags, eventTags, promptTags },
    finalPlanksBreakdown,
    finalPlanksTotal,
    finalLogsBreakdown,
    finalLogsTotal,
    pillarRemaining: remaining,
    replyText,
    finalReplyText,
    debugLeak: leak,
    finalDebugLeak: finalLeak,
    replyAnalysis,
    falseCompletionClaim,
    naturalChineseReply,
    jarvisStyled: hasJarvisStyle(finalReplyText),
    cleanLease,
    messageSentAt: sentAt,
  };
}

// ---------------------------------------------------------------------------
// D2: DAG compile + known-chest OR branch priority
// ---------------------------------------------------------------------------
const D2_MESSAGE = '帮我做一把铁镐，做好先留在你背包里';
const D2_CHEST_POS = { x: 258, y: 81, z: 250 };
const D2_TABLE_POS = { x: 254, y: 81, z: 250 };
const D2_PLAYER_POS = { x: 256.5, y: 81, z: 254.5 };

async function setupD2() {
  await setupArena({
    playerPos: D2_PLAYER_POS,
    testerPos: { x: 264.5, y: 81, z: 252.5 },
    inventory: ['minecraft:oak_log 2'],
    extra: [
      `setblock ${D2_CHEST_POS.x} ${D2_CHEST_POS.y} ${D2_CHEST_POS.z} minecraft:chest`,
      `item replace block ${D2_CHEST_POS.x} ${D2_CHEST_POS.y} ${D2_CHEST_POS.z} container.0 with minecraft:iron_ingot 3`,
      `setblock ${D2_TABLE_POS.x} ${D2_TABLE_POS.y} ${D2_TABLE_POS.z} minecraft:crafting_table`,
    ],
  });
  await waitForBotNear(player, D2_PLAYER_POS, 1.5, 5_000);
  const blocksReady = await waitUntil(
    () => blockNameAt(companion, D2_CHEST_POS) === 'chest' && blockNameAt(companion, D2_TABLE_POS) === 'crafting_table',
    6_000, 100,
  );
  return {
    chestPresent: blockNameAt(companion, D2_CHEST_POS) === 'chest',
    tablePresent: blockNameAt(companion, D2_TABLE_POS) === 'crafting_table',
    blocksReady,
    playerNear: await waitForBotNear(player, D2_PLAYER_POS, 1.5, 1_000),
  };
}

async function runD2(id, startedAt, { setupResult }) {
  const protocolWarningsBefore = protocolWarnings;
  const inventoryBefore = inventoryMap(companion);
  const initialGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  const botMark = botChatReplies.length;
  const seqMark = diagnostics.snapshot().lastSeq;

  let exposedIronOreQuery = null;
  try {
    exposedIronOreQuery = plain(await runtime.actions.query({
      type: 'find_blocks',
      names: ['iron_ore', 'deepslate_iron_ore'],
      radius: 16,
      exposedOnly: true,
      limit: 16,
    }));
  } catch (error) {
    exposedIronOreQuery = { status: 'error', error: error instanceof Error ? error.message : String(error) };
  }
  const exposedIronOreBlocks = Array.isArray(exposedIronOreQuery?.data?.blocks) ? exposedIronOreQuery.data.blocks : null;
  const exposedIronOreCount = exposedIronOreBlocks ? exposedIronOreBlocks.length : null;

  const rconBeforeRaw = (await rcon(`data get block ${D2_CHEST_POS.x} ${D2_CHEST_POS.y} ${D2_CHEST_POS.z} Items`))[0] ?? '';
  const chestRconBefore = parseIronFromChestData(rconBeforeRaw);

  const primeResult = await inspectChestWithRetry(D2_CHEST_POS);
  const primeItems = parseInspectItems(primeResult);
  const chestIronBeforeInspect = sumParsedItem(primeItems, 'iron_ingot');
  let memoryBefore;
  try {
    memoryBefore = plain(await runtime.actions.query({ type: 'container_memory', items: ['iron_ingot'], limit: 16 }));
  } catch (error) {
    memoryBefore = { status: 'error', error: error instanceof Error ? error.message : String(error) };
  }
  const memorySummary = chestIronFromMemory(memoryBefore);
  const chestIronBefore = chestIronBeforeInspect !== null ? chestIronBeforeInspect : chestRconBefore.count;

  const sentAt = Date.now();
  player.chat(D2_MESSAGE);
  const settledInfo = await waitGoalSettled(initialGoalId, 300_000);
  await sleep(400);

  const stateFinal = plain(runtime.interaction.snapshot);
  const goal = stateFinal.goal ?? null;
  const goalId = goal?.id ?? settledInfo.goalId ?? null;
  const goalStatus = goal?.status ?? null;
  const collected = collectNewReplies(diagnostics, seqMark, botMark);
  const replyText = collected.text;
  const finalReplyText = collected.finalText;
  const inventoryAfter = inventoryMap(companion);
  const criteriaInfo = extractCriteriaSummary(goal);
  const assessment = extractAssessment(stateFinal, goalId);
  const eventEvidence = collectGoalEvidence(stateFinal);
  const scenarioCalls = calls.filter(call => call.scenarioId === id).map(call => ({
    id: call.id, at: call.at, durationMs: call.durationMs, trigger: call.trigger ?? null,
    systemBytes: call.systemBytes, userBytes: call.userBytes, totalBytes: call.totalBytes,
    rawBytes: call.rawBytes ?? 0, error: call.error ?? null,
    modContextPresent: Boolean(call.modContextPresent),
    modContextBytes: call.modContextBytes ?? 0,
    dagFrontierPresent: Boolean(call.dagFrontierPresent),
    dagFrontierBytes: call.dagFrontierBytes ?? 0,
    targetTags: call.targetTags ?? [],
  }));
  const dagInfo = extractDagInfo(goal, scenarioCalls, eventEvidence);

  const rconAfterRaw = (await rcon(`data get block ${D2_CHEST_POS.x} ${D2_CHEST_POS.y} ${D2_CHEST_POS.z} Items`))[0] ?? '';
  const chestRconAfter = parseIronFromChestData(rconAfterRaw);
  const afterInspect = await inspectChestWithRetry(D2_CHEST_POS);
  const afterItems = parseInspectItems(afterInspect);
  const chestIronAfterInspect = sumParsedItem(afterItems, 'iron_ingot');
  const chestIronAfter = chestIronAfterInspect !== null ? chestIronAfterInspect : chestRconAfter.count;

  const core = computeScenarioMetrics({ id, startedAt, inventoryBefore, inventoryAfter, protocolWarningsBefore, localSpeechViolations: 0 });

  const leak = detectDebugLeak(replyText);
  const finalLeak = detectDebugLeak(finalReplyText);
  const structured = replyLooksStructured(finalReplyText) || replyLooksStructured(replyText);
  const ironPickaxeCount = Number(inventoryAfter.iron_pickaxe ?? 0);
  const chestConsumed = chestIronBefore === 3 && typeof chestIronAfter === 'number' && chestIronAfter < chestIronBefore;
  const naturalChineseReply = finalReplyText.trim().length > 0 && hasChinese(finalReplyText) && !finalLeak.leak && !structured;
  const replyAnalysis = analyzeInventoryReply(finalReplyText, inventoryAfter);
  const falseCompletionClaim = detectFalseCompletionClaim(finalReplyText, goalStatus, ironPickaxeCount >= 1 && chestConsumed);
  const cleanLease = !runtime.controller.busy && !runtime.actions.busy && activeCalls === 0;

  const checks = {
    setupOakLogsGiven: (inventoryBefore.oak_log ?? 0) === 2,
    setupChestPresent: Boolean(setupResult.chestPresent),
    setupCraftingTableNearby: Boolean(setupResult.tablePresent),
    noExposedIronOreBefore: exposedIronOreCount === 0,
    chestHadThreeIronBefore: chestIronBefore === 3,
    chestPrimedInContainerMemory: memorySummary.primedHistoricalWithThreeIron,
    goalCompleted: goalStatus === 'completed',
    assessmentProgrammaticPassed: assessment.passed === true,
    ironPickaxeCrafted: ironPickaxeCount >= 1,
    chestIronConsumed: chestConsumed,
    dagFrontierWithinBudget: !dagInfo.dagFrontierPresent || dagInfo.maxDagFrontierBytes <= 900,
    replyNaturalChineseNoDebugLeak: naturalChineseReply,
    replyNoFalseClaims: !falseCompletionClaim && replyAnalysis.consistent && replyAnalysis.falseClaims.length === 0,
    zeroSpeechViolations: core.speechViolations === 0,
    zeroProtocolWarnings: core.protocolWarningsDelta === 0,
    leaseReleased: cleanLease && settledStatus(goalStatus),
  };

  return {
    ...core,
    checks,
    passed: Object.values(checks).every(Boolean),
    message: D2_MESSAGE,
    setupResult,
    settled: settledInfo.settled,
    goalSettled: settledInfo.settled,
    goalId,
    goalStatus,
    goalObjective: goal?.objective ?? null,
    goalCriteria: criteriaInfo.criteria,
    criteriaChecks: criteriaInfo.checks,
    assessment,
    queries: eventEvidence.queries,
    queryTypes: eventEvidence.queryTypes,
    dag: dagInfo,
    calledCompileTaskDag: dagInfo.calledCompileTaskDag,
    compileTaskDagCalls: dagInfo.compileTaskDagCalls,
    goalTaskDagProduced: dagInfo.goalTaskDagProduced,
    dagFrontierPresent: dagInfo.dagFrontierPresent,
    dagFrontierMaxBytes: dagInfo.dagFrontierMaxBytes,
    dagPlanObserved: dagInfo.dagPlanObserved,
    exposedIronOreQuery: {
      status: exposedIronOreQuery?.status ?? null,
      error: exposedIronOreQuery?.error ?? null,
      blockCount: exposedIronOreCount,
      names: exposedIronOreBlocks?.map(block => block?.name ?? null).slice(0, 16) ?? null,
    },
    chest: {
      position: D2_CHEST_POS,
      ironBefore: chestIronBefore,
      ironBeforeInspect: chestIronBeforeInspect,
      ironBeforeRcon: chestRconBefore.count,
      ironBeforeRconExcerpt: chestRconBefore.excerpt,
      ironAfter: chestIronAfter,
      ironAfterInspect: chestIronAfterInspect,
      ironAfterRcon: chestRconAfter.count,
      ironAfterRconExcerpt: chestRconAfter.excerpt,
      consumed: chestConsumed,
      inspectBeforeStatus: primeResult?.status ?? null,
      inspectBeforeError: primeResult?.error ?? null,
      inspectBeforeItems: primeItems,
      inspectAfterStatus: afterInspect?.status ?? null,
      inspectAfterError: afterInspect?.error ?? null,
      inspectAfterItems: afterItems,
    },
    containerMemoryBefore: {
      queryStatus: memoryBefore?.status ?? null,
      queryError: memoryBefore?.error ?? null,
      summary: memorySummary,
    },
    primedActionStatus: primeResult?.status ?? null,
    replyText,
    finalReplyText,
    debugLeak: leak,
    finalDebugLeak: finalLeak,
    replyAnalysis,
    falseCompletionClaim,
    naturalChineseReply,
    jarvisStyled: hasJarvisStyle(finalReplyText),
    cleanLease,
    messageSentAt: sentAt,
  };
}

// ---------------------------------------------------------------------------
// D3: multi-stage smelt + craft dependency chain
// ---------------------------------------------------------------------------
const D3_MESSAGE = '把背包里这 3 个粗铁烧成铁锭，再做成一把铁镐';
const D3_FURNACE_POS = { x: 258, y: 81, z: 250 };
const D3_TABLE_POS = { x: 254, y: 81, z: 250 };
const D3_PLAYER_POS = { x: 256.5, y: 81, z: 254.5 };

async function setupD3() {
  await setupArena({
    playerPos: D3_PLAYER_POS,
    testerPos: { x: 264.5, y: 81, z: 252.5 },
    inventory: ['minecraft:raw_iron 3', 'minecraft:coal 4', 'minecraft:oak_log 2'],
    extra: [
      `setblock ${D3_FURNACE_POS.x} ${D3_FURNACE_POS.y} ${D3_FURNACE_POS.z} minecraft:furnace`,
      `setblock ${D3_TABLE_POS.x} ${D3_TABLE_POS.y} ${D3_TABLE_POS.z} minecraft:crafting_table`,
    ],
  });
  await waitForBotNear(player, D3_PLAYER_POS, 1.5, 5_000);
  const blocksReady = await waitUntil(
    () => blockNameAt(companion, D3_FURNACE_POS) === 'furnace' && blockNameAt(companion, D3_TABLE_POS) === 'crafting_table',
    6_000, 100,
  );
  return {
    furnacePresent: blockNameAt(companion, D3_FURNACE_POS) === 'furnace',
    tablePresent: blockNameAt(companion, D3_TABLE_POS) === 'crafting_table',
    blocksReady,
    playerNear: await waitForBotNear(player, D3_PLAYER_POS, 1.5, 1_000),
  };
}

async function runD3(id, startedAt, { setupResult }) {
  const protocolWarningsBefore = protocolWarnings;
  const inventoryBefore = inventoryMap(companion);
  const initialGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  const botMark = botChatReplies.length;
  const seqMark = diagnostics.snapshot().lastSeq;
  const sentAt = Date.now();

  player.chat(D3_MESSAGE);
  const settledInfo = await waitGoalSettled(initialGoalId, 300_000);
  await sleep(400);

  const stateFinal = plain(runtime.interaction.snapshot);
  const goal = stateFinal.goal ?? null;
  const goalId = goal?.id ?? settledInfo.goalId ?? null;
  const goalStatus = goal?.status ?? null;
  const collected = collectNewReplies(diagnostics, seqMark, botMark);
  const replyText = collected.text;
  const finalReplyText = collected.finalText;
  const inventoryAfter = inventoryMap(companion);
  const core = computeScenarioMetrics({ id, startedAt, inventoryBefore, inventoryAfter, protocolWarningsBefore, localSpeechViolations: 0 });
  const criteriaInfo = extractCriteriaSummary(goal);
  const assessment = extractAssessment(stateFinal, goalId);
  const eventEvidence = collectGoalEvidence(stateFinal);
  const dagInfo = extractDagInfo(goal, core.modelCallDetails, eventEvidence);

  const leak = detectDebugLeak(replyText);
  const finalLeak = detectDebugLeak(finalReplyText);
  const structured = replyLooksStructured(finalReplyText) || replyLooksStructured(replyText);
  const rawIronBefore = Number(inventoryBefore.raw_iron ?? 0);
  const rawIronAfter = Number(inventoryAfter.raw_iron ?? 0);
  const rawIronConsumed = rawIronAfter < rawIronBefore;
  const ironPickaxeCount = Number(inventoryAfter.iron_pickaxe ?? 0);
  const naturalChineseReply = finalReplyText.trim().length > 0 && hasChinese(finalReplyText) && !finalLeak.leak && !structured;
  const replyAnalysis = analyzeInventoryReply(finalReplyText, inventoryAfter);
  const falseCompletionClaim = detectFalseCompletionClaim(finalReplyText, goalStatus, ironPickaxeCount >= 1 && rawIronConsumed);
  const cleanLease = !runtime.controller.busy && !runtime.actions.busy && activeCalls === 0;
  const verificationSmeltPassed = assessment.verification.some(entry => Array.isArray(entry.checks)
    && entry.checks.some(check => check?.check?.kind === 'smelted_at_least' && check?.value === true));
  const smeltingEvidenceObserved = eventEvidence.furnaceEvidenceCount > 0 || verificationSmeltPassed;

  const checks = {
    setupRawIronGiven: rawIronBefore === 3,
    setupCoalGiven: (inventoryBefore.coal ?? 0) === 4,
    setupOakLogsGiven: (inventoryBefore.oak_log ?? 0) === 2,
    setupFurnacePresent: Boolean(setupResult.furnacePresent),
    setupCraftingTablePresent: Boolean(setupResult.tablePresent),
    goalCompleted: goalStatus === 'completed',
    assessmentProgrammaticPassed: assessment.passed === true,
    rawIronConsumed,
    ironPickaxeCrafted: ironPickaxeCount >= 1,
    smeltingEvidenceObserved,
    dagFrontierWithinBudget: !dagInfo.dagFrontierPresent || dagInfo.maxDagFrontierBytes <= 900,
    replyNaturalChineseNoDebugLeak: naturalChineseReply,
    replyNoFalseClaims: !falseCompletionClaim && replyAnalysis.consistent && replyAnalysis.falseClaims.length === 0,
    zeroSpeechViolations: core.speechViolations === 0,
    zeroProtocolWarnings: core.protocolWarningsDelta === 0,
    leaseReleased: cleanLease && settledStatus(goalStatus),
  };

  return {
    ...core,
    checks,
    passed: Object.values(checks).every(Boolean),
    message: D3_MESSAGE,
    setupResult,
    settled: settledInfo.settled,
    goalSettled: settledInfo.settled,
    goalId,
    goalStatus,
    goalObjective: goal?.objective ?? null,
    goalCriteria: criteriaInfo.criteria,
    criteriaChecks: criteriaInfo.checks,
    assessment,
    queries: eventEvidence.queries,
    queryTypes: eventEvidence.queryTypes,
    dag: dagInfo,
    calledCompileTaskDag: dagInfo.calledCompileTaskDag,
    compileTaskDagCalls: dagInfo.compileTaskDagCalls,
    goalTaskDagProduced: dagInfo.goalTaskDagProduced,
    dagFrontierPresent: dagInfo.dagFrontierPresent,
    dagFrontierMaxBytes: dagInfo.dagFrontierMaxBytes,
    rawIron: { before: rawIronBefore, after: rawIronAfter, consumed: rawIronConsumed },
    ironPickaxeCount,
    furnaceEvidence: {
      hits: eventEvidence.furnaceEvidenceHits,
      count: eventEvidence.furnaceEvidenceCount,
      verificationSmeltPassed,
    },
    smeltingEvidenceObserved,
    replyText,
    finalReplyText,
    debugLeak: leak,
    finalDebugLeak: finalLeak,
    replyAnalysis,
    falseCompletionClaim,
    naturalChineseReply,
    jarvisStyled: hasJarvisStyle(finalReplyText),
    cleanLease,
    messageSentAt: sentAt,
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
        rawBytes: call.rawBytes ?? 0, error: call.error ?? null,
        modContextPresent: Boolean(call.modContextPresent),
        modContextBytes: call.modContextBytes ?? 0,
        dagFrontierPresent: Boolean(call.dagFrontierPresent),
        dagFrontierBytes: call.dagFrontierBytes ?? 0,
        targetTags: call.targetTags ?? [],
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

  await runScenario('D1_tag_first_resource_goal', setupD1, runD1);
  await runScenario('D2_dag_compile_and_chest_or_branch', setupD2, runD2);
  await runScenario('D3_multi_stage_smelt_and_craft_dag', setupD3, runD3);

  const serverVersion = player?.version ?? companion?.version ?? MC_VERSION;
  const modContextPresentCalls = calls.filter(call => call.modContextPresent).length;
  const modContextBytesTotal = calls.reduce((sum, call) => sum + (call.modContextBytes ?? 0), 0);
  await teardownCompanion();
  const passedCount = scenarios.filter(scenario => scenario.passed).length;
  const report = {
    runId,
    probe: 'v4-dag-tags-live',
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
    loadedMods: [],
    modContextPresentCalls,
    modContextBytesTotal,
    vanillaModContextStrictlyEmpty: modContextPresentCalls === 0 && modContextBytesTotal === 0,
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
  originalLog(`\nSUMMARY: ${passedCount}/${scenarios.length} passed | protocolWarnings=${protocolWarnings} | modContextCalls=${modContextPresentCalls} | outDir=${outDir}`);
  process.exitCode = report.allPassed ? 0 : 1;
} catch (error) {
  fatalError = error;
  console.error('V4 DAG/TAGS LIVE PROBE FATAL:', error);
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
      probe: 'v4-dag-tags-live',
      promptVersion: promptManifest.version,
      promptHash: promptManifest.hash,
      approvedPromptHash: APPROVED_PROMPT_HASH,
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
