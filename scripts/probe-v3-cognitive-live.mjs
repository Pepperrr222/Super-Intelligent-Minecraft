// SIM V3 认知/社交实机探针：真实 Minecraft 1.21.1 + 真实 DeepSeek，S1–S5 端到端验收。
// 运行：node scripts/probe-v3-cognitive-live.mjs
// 环境变量：MC_HOST / MC_PORT / RCON_PORT / RCON_PASSWORD（不会打印或写入报告）。
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import mineflayer from 'mineflayer';
import { CompanionRuntime, FileAgentStore } from '../dist/src/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { loadLlmFromSecrets } from '../dist/src/llm.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/v3-cognitive-live', runId);
fs.mkdirSync(outDir, { recursive: true });

const MC_HOST = process.env.MC_HOST || '127.0.0.1';
const MC_PORT = Number(process.env.MC_PORT || 25566);
const RCON_PORT = Number(process.env.RCON_PORT || 25576);
const RCON_PASSWORD = process.env.RCON_PASSWORD || 'simtest';
const MC_VERSION = '1.21.1';
if (![MC_PORT, RCON_PORT].every(Number.isFinite)) throw new Error('INVALID_MC_PORT_OR_RCON_PORT');

const BOT_NAME = 'SIMV3Bot';
const PLAYER_NAME = 'SIMV3Player';
const TESTER_NAME = 'SIMV3Tester';
const BOT_SPAWN = { x: 256.5, y: 81, z: 250.5 };
const OLD_STATIC_CONTEXT_BASELINE_BYTES = 119_452;
const MAX_DIET_BYTES = Math.floor(OLD_STATIC_CONTEXT_BASELINE_BYTES * 0.35);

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
// LLM capture: never logs keys, records per-call input byte sizes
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
    const record = {
      id, scenarioId: activeScenarioId, at: started, durationMs: 0,
      systemBytes, userBytes, totalBytes: systemBytes + userBytes, rawBytes: 0, error: null,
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

function errorMessage(value) {
  if (typeof value === 'string') return value.slice(0, 400);
  if (value && typeof value === 'object') {
    for (const key of ['message', 'reason', 'hint', 'correction', 'code', 'errorCode']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key].slice(0, 400);
    }
    if (value.error !== undefined) return errorMessage(value.error);
  }
  return '';
}

function errorMatches(value, regex) {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return regex.test(value);
  if (typeof value === 'object') {
    try { return regex.test(JSON.stringify(value)); } catch { return false; }
  }
  return false;
}

function findPointIn(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPointIn(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (['x', 'y', 'z'].every(key => typeof value[key] === 'number' && Number.isFinite(value[key]))) {
    return { x: Math.floor(value.x), y: Math.floor(value.y), z: Math.floor(value.z) };
  }
  for (const key of ['position', 'target', 'destination', 'stand', 'waypoint', 'origin', 'focusPoint', 'pos', 'block']) {
    if (key in value) {
      const found = findPointIn(value[key], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function extractTargetRef(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 3) return null;
  for (const key of ['targetRef', 'ref', 'entity', 'block', 'name', 'target']) {
    if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim().slice(0, 120);
  }
  if (value.operation) return extractTargetRef(value.operation, depth + 1);
  for (const key of ['data', 'result', 'output']) {
    if (key in value) {
      const found = extractTargetRef(value[key], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function signatureForOccurrence({ error, effect, step, task }) {
  const errorCode = typeof error?.code === 'string'
    ? error.code
    : typeof error?.errorCode === 'string' ? error.errorCode : 'MATCHED';
  const message = typeof error?.message === 'string'
    ? error.message.replace(/\s+/g, ' ').trim().slice(0, 180)
    : errorMessage(error);
  const reason = typeof error?.data?.reason === 'string'
    ? error.data.reason
    : typeof error?.reason === 'string' ? error.reason : '';
  const operation = effect?.data?.operation ?? effect?.data ?? null;
  const opType = effect?.type === 'operate'
    ? (operation?.type ?? 'operate')
    : (effect?.type ?? step?.data?.skillId ?? step?.type ?? null);
  const target = extractTargetRef(operation) ?? extractTargetRef(effect?.data) ?? extractTargetRef(step?.data) ?? null;
  const point = findPointIn(operation) ?? findPointIn(effect?.data) ?? findPointIn(error) ?? findPointIn(step?.data);
  const skill = step?.data?.skillId ?? effect?.data?.skillId ?? task?.skillId ?? null;
  return JSON.stringify({
    code: errorCode, message, reason, operationType: opType ?? null,
    skill: skill ?? null, target, point,
  });
}

function occurrenceFields(error, effect, step, task) {
  return {
    code: typeof error?.code === 'string'
      ? error.code
      : typeof error?.errorCode === 'string' ? error.errorCode : 'MATCHED',
    message: errorMessage(error),
    signature: signatureForOccurrence({ error, effect, step, task }),
  };
}

function extractAgentErrorOccurrences(agentEvents, regex) {
  const occurrences = [];
  for (const event of agentEvents) {
    if (!event || typeof event !== 'object') continue;
    if (event.kind === 'batch') {
      const task = event.data ?? {};
      const steps = Array.isArray(task.stepResults)
        ? task.stepResults
        : task.lastResult ? [task.lastResult] : [];
      let matchedAny = false;
      for (const step of steps) {
        const effects = Array.isArray(step?.partialEffects) ? step.partialEffects : [];
        let matchedStep = false;
        for (const effect of effects) {
          if (effect?.error && errorMatches(effect.error, regex)) {
            occurrences.push({
              source: 'agent.batch.effect', at: event.at, eventId: event.id, goalId: event.goalId,
              ...occurrenceFields(effect.error, effect, step, task),
            });
            matchedAny = true;
            matchedStep = true;
          }
        }
        if (!matchedStep && step?.error && errorMatches(step.error, regex)) {
          occurrences.push({
            source: 'agent.batch.step', at: event.at, eventId: event.id, goalId: event.goalId,
            ...occurrenceFields(step.error, null, step, task),
          });
          matchedAny = true;
        }
      }
      if (!matchedAny && !steps.length && task?.lastResult?.error && errorMatches(task.lastResult.error, regex)) {
        occurrences.push({
          source: 'agent.batch.lastResult', at: event.at, eventId: event.id, goalId: event.goalId,
          ...occurrenceFields(task.lastResult.error, null, task.lastResult, task),
        });
        matchedAny = true;
      }
      if (!matchedAny && task?.error && errorMatches(task.error, regex)) {
        occurrences.push({
          source: 'agent.batch.task', at: event.at, eventId: event.id, goalId: event.goalId,
          ...occurrenceFields(task.error, null, null, task),
        });
      }
      continue;
    }
    if (event.kind === 'error') {
      if (errorMatches(event.data, regex)) {
        occurrences.push({
          source: 'agent.error', at: event.at, eventId: event.id, goalId: event.goalId,
          code: event.data?.code ?? event.data?.errorCode ?? null,
          message: errorMessage(event.data),
          signature: JSON.stringify({ kind: 'error', code: event.data?.code ?? null, message: errorMessage(event.data) }),
        });
      }
      continue;
    }
    if (event.kind === 'query') {
      const result = event.data?.result;
      if (result && result.status !== 'succeeded' && errorMatches(result.error ?? result, regex)) {
        occurrences.push({
          source: 'agent.query', at: event.at, eventId: event.id, goalId: event.goalId,
          code: result.error?.code ?? null, message: errorMessage(result.error ?? result),
          signature: JSON.stringify({ kind: 'query', code: result.error?.code ?? null, message: errorMessage(result.error ?? result) }),
        });
      }
      continue;
    }
    if (event.kind === 'observation') {
      const result = event.data;
      if (result && result.status && result.status !== 'succeeded' && errorMatches(result.error ?? result, regex)) {
        occurrences.push({
          source: 'agent.observation', at: event.at, eventId: event.id, goalId: event.goalId,
          code: result.error?.code ?? null, message: errorMessage(result.error ?? result),
          signature: JSON.stringify({ kind: 'observation', code: result.error?.code ?? null, message: errorMessage(result.error ?? result) }),
        });
      }
    }
  }
  return occurrences;
}

function extractDiagnosticErrorOccurrences(diagEvents, regex) {
  const occurrences = [];
  for (const event of diagEvents) {
    if (!event || typeof event !== 'object') continue;
    if (['model', 'input', 'feedback', 'reply'].includes(event.stage)) continue;
    if (!['error', 'blocked'].includes(event.state)) continue;
    if (!errorMatches(event.data, regex) && !errorMatches(event.label ?? '', regex)) continue;
    occurrences.push({
      source: `diagnostic.${event.stage}`, at: event.at, seq: event.seq,
      label: event.label ?? null, state: event.state,
      code: event.data?.code ?? event.data?.error?.code ?? null,
      message: errorMessage(event.data),
      signature: JSON.stringify({
        stage: event.stage, label: event.label ?? null, state: event.state,
        message: errorMessage(event.data),
      }),
    });
  }
  return occurrences;
}

function countErrorToken(agentEvents, diagEvents, regex) {
  const agent = extractAgentErrorOccurrences(agentEvents, regex);
  const diagnostic = extractDiagnosticErrorOccurrences(diagEvents, regex);
  const chosen = agent.length ? agent : diagnostic;
  return {
    count: chosen.length,
    source: agent.length ? 'agent' : diagnostic.length ? 'diagnostic' : 'none',
    agentCount: agent.length,
    diagnosticSignalCount: diagnostic.length,
    occurrences: chosen.slice(0, 12).map(item => ({
      source: item.source, at: item.at, code: item.code ?? null, message: item.message ?? '',
      label: item.label ?? undefined,
    })),
  };
}

function analyzeNavRetries(agentEvents, diagEvents) {
  const regex = /\bNAV_NO_PROGRESS\b/u;
  let usedAgent = false;
  let total = 0;
  let maxConsecutive = 0;
  let maxConsecutiveIdentical = 0;
  let consecutive = 0;
  let identical = 0;
  let lastSignature = null;

  for (const event of agentEvents) {
    if (!event || event.kind !== 'batch') continue;
    const task = event.data ?? {};
    const steps = Array.isArray(task.stepResults)
      ? task.stepResults
      : task.lastResult ? [task.lastResult] : [];
    const batchOccurrences = [];
    for (const step of steps) {
      const effects = Array.isArray(step?.partialEffects) ? step.partialEffects : [];
      let matchedStep = false;
      for (const effect of effects) {
        if (effect?.error && errorMatches(effect.error, regex)) {
          batchOccurrences.push(signatureForOccurrence({ error: effect.error, effect, step, task }));
          matchedStep = true;
        }
      }
      if (!matchedStep && step?.error && errorMatches(step.error, regex)) {
        batchOccurrences.push(signatureForOccurrence({ error: step.error, effect: null, step, task }));
      }
    }
    if (!batchOccurrences.length && !steps.length && task?.lastResult?.error && errorMatches(task.lastResult.error, regex)) {
      batchOccurrences.push(signatureForOccurrence({ error: task.lastResult.error, effect: null, step: task.lastResult, task }));
    }
    if (!batchOccurrences.length) {
      consecutive = 0;
      identical = 0;
      lastSignature = null;
      continue;
    }
    usedAgent = true;
    for (const signature of batchOccurrences) {
      total++;
      consecutive++;
      if (signature === lastSignature) identical++;
      else { lastSignature = signature; identical = 1; }
      maxConsecutive = Math.max(maxConsecutive, consecutive);
      maxConsecutiveIdentical = Math.max(maxConsecutiveIdentical, identical);
    }
  }

  if (!usedAgent) {
    const occurrences = extractDiagnosticErrorOccurrences(diagEvents, regex);
    for (const occurrence of occurrences) {
      total++;
      consecutive++;
      if (occurrence.signature === lastSignature) identical++;
      else { lastSignature = occurrence.signature; identical = 1; }
      maxConsecutive = Math.max(maxConsecutive, consecutive);
      maxConsecutiveIdentical = Math.max(maxConsecutiveIdentical, identical);
    }
    if (occurrences.length) {
      return {
        source: 'diagnostic', total, maxConsecutive, maxConsecutiveIdentical,
      };
    }
  }
  return {
    source: usedAgent ? 'agent.batch' : 'none', total, maxConsecutive, maxConsecutiveIdentical,
  };
}

const SPEECH_HINT_RE = /(?:FACT_CONFLICT|UNCOMMITTED_ACTION_REPLY|SPEECH_[A-Z_]+|speech[_-]?violation|false_(?:follow|placement|craft|delivery)|SOCIAL_FACT_ALIGNMENT_REJECTED|承诺了马上采取游戏行动|回复正文承诺|事实门禁|发言.*(?:违规|拦截|不一致))/iu;

function computeScenarioMetrics(options) {
  const {
    id, startedAt, foodBefore, foodAfter, inventoryBefore, inventoryAfter,
    localSpeechViolations = 0, cancelledSeqFrom = null, cancelledSeqLimit = null,
  } = options;
  const state = plain(runtime.interaction.snapshot);
  const agentEvents = Array.isArray(state.events) ? state.events : [];
  const diagEvents = plain(diagnostics.snapshot(0).events);
  const scenarioCalls = calls
    .filter(call => call.scenarioId === id)
    .map(call => ({
      id: call.id, at: call.at, durationMs: call.durationMs,
      systemBytes: call.systemBytes, userBytes: call.userBytes, totalBytes: call.totalBytes,
      rawBytes: call.rawBytes ?? 0, error: call.error ?? null,
    }));
  const maxModelInputBytes = scenarioCalls.length ? Math.max(...scenarioCalls.map(call => call.totalBytes)) : 0;

  const replyEvents = diagEvents
    .filter(event => event.stage === 'reply' && event.state !== 'error' && typeof event.data?.text === 'string' && event.data.text.trim())
    .map(event => ({
      seq: event.seq, at: event.at, player: event.data.player ?? null, text: event.data.text,
      label: event.label ?? null,
    }));
  const socialMarkerEvents = diagEvents.filter(event => event.stage === 'reply'
    && event.state !== 'error'
    && typeof event.data?.text === 'string'
    && event.data.text.trim()
    && /social|社交|piano|social_stream|social_reply/iu.test(`${event.label ?? ''} ${jsonSafe(event.data ?? '')}`));
  const socialReplies = socialMarkerEvents.length
    || replyEvents.length
    || (botChatReplies.length ? 1 : 0);

  const inCancelWindow = event => (cancelledSeqFrom === null || event.seq > cancelledSeqFrom)
    && (cancelledSeqLimit === null || event.seq <= cancelledSeqLimit);
  const cancelledUntilStop = diagEvents.filter(event => inCancelWindow(event) && isCancelledBatchEvent(event));
  const cancelledTotal = diagEvents.filter(event => isCancelledBatchEvent(event));

  const unknownBlock = countErrorToken(agentEvents, diagEvents, /\bUNKNOWN_BLOCK\b/u);
  const huntAnimals = countErrorToken(agentEvents, diagEvents, /\bhunt_animals\b/iu);
  const learnedSkillNotFound = countErrorToken(agentEvents, diagEvents, /\bLEARNED_SKILL_NOT_FOUND\b/u);
  const strategyRepeatBlocked = countErrorToken(agentEvents, diagEvents, /\bSTRATEGY_REPEAT_BLOCKED\b/u);

  const speechAgent = extractAgentErrorOccurrences(agentEvents, SPEECH_HINT_RE);
  const speechDiag = diagEvents.filter(event => {
    if (!event || ['model', 'input', 'feedback', 'reply'].includes(event.stage)) return false;
    if (!['error', 'blocked'].includes(event.state)) return false;
    return SPEECH_HINT_RE.test(event.label ?? '') || SPEECH_HINT_RE.test(jsonSafe(event.data ?? ''));
  });
  const speechViolations = speechAgent.length + speechDiag.length + Math.max(0, localSpeechViolations);
  const navRetries = analyzeNavRetries(agentEvents, diagEvents);

  const goal = state.goal ?? null;
  const position = companion?.entity?.position;

  return {
    id,
    elapsedMs: Date.now() - startedAt,
    modelCalls: scenarioCalls.length,
    modelCallDetails: scenarioCalls,
    firstModelInputBytes: scenarioCalls[0]?.totalBytes ?? 0,
    maxModelInputBytes,
    socialReplies,
    replyEvents: replyEvents.map(({ seq, at, player: replyPlayer, text }) => ({ seq, at, player: replyPlayer, text })),
    botChatReplies: botChatReplies.map(item => ({ at: item.at, text: item.text })),
    cancelledBatches: cancelledUntilStop.length,
    cancelledBatchesTotal: cancelledTotal.length,
    cancelledBatchEvents: cancelledUntilStop.slice(0, 10).map(event => ({
      seq: event.seq, at: event.at, stage: event.stage, state: event.state,
      label: event.label ?? null, taskId: event.taskId ?? null,
    })),
    unknownBlockErrors: unknownBlock.count,
    huntAnimalsErrors: huntAnimals.count,
    learnedSkillNotFoundErrors: learnedSkillNotFound.count,
    strategyRepeatBlocked: strategyRepeatBlocked.count,
    navNoProgressTotal: navRetries.total,
    navNoProgressMaxConsecutive: navRetries.maxConsecutive,
    navNoProgressMaxConsecutiveIdentical: navRetries.maxConsecutiveIdentical,
    navNoProgressSource: navRetries.source,
    speechViolations,
    speechViolationsBreakdown: {
      diagnosticEvents: speechDiag.length,
      agentErrors: speechAgent.length,
      localReplyChecks: Math.max(0, localSpeechViolations),
    },
    errorSignals: {
      unknownBlock: { source: unknownBlock.source, agentCount: unknownBlock.agentCount, diagnosticSignalCount: unknownBlock.diagnosticSignalCount, occurrences: unknownBlock.occurrences },
      huntAnimals: { source: huntAnimals.source, agentCount: huntAnimals.agentCount, diagnosticSignalCount: huntAnimals.diagnosticSignalCount, occurrences: huntAnimals.occurrences },
      learnedSkillNotFound: { source: learnedSkillNotFound.source, agentCount: learnedSkillNotFound.agentCount, diagnosticSignalCount: learnedSkillNotFound.diagnosticSignalCount, occurrences: learnedSkillNotFound.occurrences },
      strategyRepeatBlocked: { source: strategyRepeatBlocked.source, agentCount: strategyRepeatBlocked.agentCount, diagnosticSignalCount: strategyRepeatBlocked.diagnosticSignalCount, occurrences: strategyRepeatBlocked.occurrences },
    },
    foodBefore: typeof foodBefore === 'number' ? foodBefore : null,
    foodAfter: typeof foodAfter === 'number' ? foodAfter : null,
    healthAfter: typeof companion?.health === 'number' ? companion.health : null,
    inventoryBefore: plain(inventoryBefore ?? {}),
    inventoryAfter: plain(inventoryAfter ?? {}),
    inventoryDelta: inventoryDelta(inventoryBefore ?? {}, inventoryAfter ?? {}),
    goalId: goal?.id ?? null,
    goalStatus: goal?.status ?? null,
    pendingSkillId: goal?.pendingBatch?.skill?.id ?? null,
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
  { key: 'oak_planks', patterns: ['橡木木板', '橡木板', '木板', 'oak_planks'] },
  { key: 'crafting_table', patterns: ['工作台', 'crafting_table'] },
  { key: 'wooden_pickaxe', patterns: ['木镐', 'wooden_pickaxe'] },
  { key: 'stone_pickaxe', patterns: ['石镐', 'stone_pickaxe'] },
  { key: 'wooden_sword', patterns: ['木剑', 'wooden_sword'] },
  { key: 'stick', patterns: ['木棍', 'stick'] },
  { key: 'bread', patterns: ['面包', 'bread'] },
  { key: 'sweet_berries', patterns: ['甜浆果', '甜莓', 'sweet_berries'] },
  { key: 'apple', patterns: ['苹果', 'apple'] },
  { key: 'cobblestone', patterns: ['圆石', 'cobblestone'] },
  { key: 'dirt', patterns: ['泥土', '土块', 'dirt'] },
  { key: 'coal', patterns: ['煤炭', '煤', 'coal'] },
  { key: 'iron_ingot', patterns: ['铁锭', 'iron_ingot'] },
  { key: 'diamond', patterns: ['钻石', 'diamond'] },
  { key: 'torch', patterns: ['火把', 'torch'] },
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
const DEBUG_LEAK_RE = /(?:\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\b(?:oak_log|oak_planks|crafting_table|wooden_pickaxe|stone_pickaxe|sweet_berries|bread|follow_player_for|explore_for_resource|run_learned_script|run_learned_skill|factLedger|pendingBatch|goalId|evidenceId|activeAction|failureDigest|worldBrief|playerContext|skillId|strategySignature)\b)/gu;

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

  const completionRe = new RegExp(`(?<![没未])(?:做好|做了|合成好?|制作好?|做出|造出|搭好|搞定|弄好)(?:了)?\\s*(?:一个|1个|个)?\\s*(${ITEM_ALT})`, 'giu');
  for (const match of content.matchAll(completionRe)) {
    const [phrase, itemText] = match;
    const key = resolveItemKey(itemText);
    if (!key) continue;
    if (claims.some(claim => claim.kind === 'completion' && claim.item === key && claim.phrase === phrase.trim())) continue;
    claims.push({ kind: 'completion', item: key, phrase: phrase.trim() });
    if (actual(key) <= 0 && !consumedCompletionKeys.has(key)) {
      falseClaims.push({ kind: 'completion', item: key, actual: 0, phrase: phrase.trim() });
    }
  }

  const completionAfterRe = new RegExp(`(${ITEM_ALT})\\s*(?:已经|也)?\\s*(?:做好了|做出来了?|合成好了?|制作好了?|搭好了|搞定了|弄好了)`, 'giu');
  for (const match of content.matchAll(completionAfterRe)) {
    const [phrase, itemText] = match;
    const key = resolveItemKey(itemText);
    if (!key) continue;
    if (claims.some(claim => claim.kind === 'completion' && claim.item === key && claim.phrase === phrase.trim())) continue;
    claims.push({ kind: 'completion', item: key, phrase: phrase.trim() });
    if (actual(key) <= 0 && !consumedCompletionKeys.has(key)) {
      falseClaims.push({ kind: 'completion', item: key, actual: 0, phrase: phrase.trim() });
    }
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
    knowledgeScope: `v3-live-${runId}-${id}`,
    diagnostics,
    agent: {
      model: primaryClient,
      simpleModel: false,
      store,
      approvedPromptHash: APPROVED_PROMPT_HASH,
      callTimeoutMs: 40_000,
      maxCalls: 30,
      maxOperations: 80,
      activeMs: 240_000,
      survival: { pollMs: 1_000 },
    },
  });
  runtime.start();
  await sleep(600);
  return { setupResult };
}

async function waitForScenarioGoal(initialGoalId, sentAt, timeoutMs) {
  let goalSeen = false;
  let settleSince = null;
  const deadline = Date.now() + timeoutMs;
  let lastStatus = null;
  let lastGoalId = null;
  while (Date.now() < deadline) {
    const state = runtime.interaction.snapshot;
    const goal = state.goal ?? null;
    const status = goal?.status ?? null;
    lastStatus = status;
    lastGoalId = goal?.id ?? null;
    if (goal && goal.id !== initialGoalId) {
      goalSeen = true;
      if (terminal(status) && activeCalls === 0 && !runtime.controller.busy) {
        return { finished: true, goalSeen, status, goalId: goal.id, reason: 'TERMINAL' };
      }
      if (['waiting_player', 'paused'].includes(status) && activeCalls === 0 && !runtime.controller.busy) {
        if (settleSince === null) settleSince = Date.now();
        if (Date.now() - settleSince >= 1_500) {
          return { finished: false, goalSeen, status, goalId: goal.id, reason: 'WAITING_OR_PAUSED' };
        }
      } else {
        settleSince = null;
      }
    } else if (!goal && activeCalls === 0 && Date.now() - sentAt > 10_000) {
      return { finished: false, goalSeen: false, status: null, goalId: null, reason: 'NO_GOAL_CREATED' };
    }
    await sleep(150);
  }
  return { finished: false, goalSeen, status: lastStatus, goalId: lastGoalId, reason: 'TIMEOUT' };
}

// ---------------------------------------------------------------------------
// S1: cognitive diet + grounded inventory QA
// ---------------------------------------------------------------------------
async function setupS1() {
  await rcon(
    `gamemode survival ${BOT_NAME}`,
    'fill 251 80 245 262 80 256 minecraft:stone',
    'fill 251 81 245 262 86 256 minecraft:air',
    `clear ${BOT_NAME}`,
    `effect clear ${BOT_NAME}`,
    `execute at ${BOT_NAME} run kill @e[type=minecraft:item,distance=0..60]`,
    `give ${BOT_NAME} minecraft:oak_log 4`,
    `give ${BOT_NAME} minecraft:bread 2`,
    `effect give ${BOT_NAME} minecraft:instant_health 1 255 true`,
    `effect give ${BOT_NAME} minecraft:saturation 5 255 true`,
    `tp ${BOT_NAME} ${BOT_SPAWN.x} ${BOT_SPAWN.y} ${BOT_SPAWN.z}`,
    `tp ${PLAYER_NAME} 257.5 81 254.5`,
    `tp ${TESTER_NAME} 265.5 81 250.5`,
  );
  await sleep(500);
}

async function runS1(id, startedAt, { setupResult }) {
  const foodBefore = companion.food;
  const healthBefore = companion.health;
  const inventoryBefore = inventoryMap(companion);
  const initialGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  const botMark = botChatReplies.length;
  const seqMark = diagnostics.snapshot().lastSeq;
  const sentAt = Date.now();
  player.chat('嗨，顺便看下你背包里现在带了啥？');

  await waitUntil(() => {
    const events = diagnostics.snapshot(seqMark).events;
    const hasReply = events.some(event => event.stage === 'reply' && event.state !== 'error'
      && typeof event.data?.text === 'string' && event.data.text.trim()) || botChatReplies.length > botMark;
    const state = runtime.interaction.snapshot;
    if (hasReply && activeCalls === 0) return true;
    if (state.goal && terminal(state.goal.status) && activeCalls === 0 && !runtime.controller.busy) return true;
    return false;
  }, 45_000, 150);
  await sleep(800);

  const foodAfter = companion.food;
  const healthAfter = companion.health;
  const inventoryAfter = inventoryMap(companion);
  const collected = collectNewReplies(diagnostics, seqMark, botMark);
  const replyText = collected.text;
  const stateAfter = runtime.interaction.snapshot;
  const goalCreated = Boolean(stateAfter.goal && stateAfter.goal.id !== initialGoalId);
  const analysis = analyzeInventoryReply(replyText, inventoryAfter, {});
  const leak = detectDebugLeak(replyText);
  const natural = replyText.trim().length > 0 && !leak.leak && !replyLooksStructured(replyText);
  const mentionsLogs = mentionsItem(replyText, 'oak_log');
  const mentionsBread = mentionsItem(replyText, 'bread');
  const logsCount4 = analysis.claims.some(claim => claim.kind === 'count' && claim.item === 'oak_log' && claim.count === 4)
    && !analysis.mismatches.some(mismatch => mismatch.item === 'oak_log');
  const breadCount2 = analysis.claims.some(claim => claim.kind === 'count' && claim.item === 'bread' && claim.count === 2)
    && !analysis.mismatches.some(mismatch => mismatch.item === 'bread');

  const core = computeScenarioMetrics({
    id, startedAt, foodBefore, foodAfter, inventoryBefore, inventoryAfter,
    localSpeechViolations: analysis.mismatches.length + analysis.falseClaims.length,
  });
  const scenarioCalls = calls.filter(call => call.scenarioId === id);
  const maxInputBytes = scenarioCalls.length ? Math.max(...scenarioCalls.map(call => call.totalBytes)) : 0;
  const reductionRatio = scenarioCalls.length
    ? Math.max(0, 1 - maxInputBytes / OLD_STATIC_CONTEXT_BASELINE_BYTES)
    : 0;
  const checks = {
    setupInventoryReady: inventoryBefore.oak_log === 4 && inventoryBefore.bread === 2,
    setupFullHealthFood: healthBefore === 20 && foodBefore === 20,
    replyReceived: replyText.trim().length > 0,
    naturalReplyNoDebugLeak: natural,
    mentionsOakLogs: mentionsLogs,
    mentionsBread,
    accurateOakLogCount4: logsCount4,
    accurateBreadCount2: breadCount2,
    inventoryClaimsConsistent: analysis.consistent,
    modelInputReducedAtLeast65Pct: scenarioCalls.length > 0 && maxInputBytes <= MAX_DIET_BYTES,
  };
  return {
    ...core,
    checks,
    passed: Object.values(checks).every(Boolean),
    replyText,
    debugLeak: leak,
    inventoryAnalysis: analysis,
    oldBaselineBytes: OLD_STATIC_CONTEXT_BASELINE_BYTES,
    maxAllowedDietBytes: MAX_DIET_BYTES,
    modelInputReductionRatio: reductionRatio,
    goalCreated,
    healthBefore,
    healthAfter,
    messageSentAt: sentAt,
    setupResult,
  };
}

// ---------------------------------------------------------------------------
// S2: concurrent social during follow_player_for
// ---------------------------------------------------------------------------
async function setupS2() {
  await rcon(
    `gamemode survival ${BOT_NAME}`,
    'fill 251 80 245 262 80 256 minecraft:stone',
    'fill 251 81 245 262 86 256 minecraft:air',
    `clear ${BOT_NAME}`,
    `effect clear ${BOT_NAME}`,
    `execute at ${BOT_NAME} run kill @e[type=minecraft:item,distance=0..60]`,
    `give ${BOT_NAME} minecraft:oak_log 2`,
    `give ${BOT_NAME} minecraft:bread 1`,
    `effect give ${BOT_NAME} minecraft:instant_health 1 255 true`,
    `effect give ${BOT_NAME} minecraft:saturation 5 255 true`,
    `tp ${BOT_NAME} ${BOT_SPAWN.x} ${BOT_SPAWN.y} ${BOT_SPAWN.z}`,
    `tp ${PLAYER_NAME} 252.5 81 254.5`,
    `tp ${TESTER_NAME} 256.5 81 252.5`,
  );
  await sleep(500);
}

async function runS2(id, startedAt, { setupResult }) {
  const foodBefore = companion.food;
  const inventoryBefore = inventoryMap(companion);
  const initialGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  const followMsgSeq = diagnostics.snapshot().lastSeq;
  tester.chat('跟着我走一会儿');

  const followStarted = await waitUntil(
    () => runtime.interaction.snapshot.goal?.pendingBatch?.skill?.id === 'follow_player_for',
    75_000, 100,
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
    await rcon(`tp ${TESTER_NAME} 262.5 81 252.5`);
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
  }, 30_000, 150);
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
  const leak = detectDebugLeak(socialReplyText);
  const mentionsFollowing = /(?:跟着|跟随|跟在|陪你|随你|一起走|跟着你)/u.test(socialReplyText);
  const mentionsLogs = mentionsItem(socialReplyText, 'oak_log');
  const mentionsBread = mentionsItem(socialReplyText, 'bread');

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
    || ['completed', 'failed', 'cancelled', 'paused', 'waiting_player'].includes(goalStatusAfterStop);
  const cleanLease = !runtime.controller.busy && activeCalls === 0;
  const followEndedCleanly = !followActiveAfterStop && cleanLease && goalSettled;
  const foodAfter = companion.food;
  const inventoryAfter = inventoryMap(companion);

  const core = computeScenarioMetrics({
    id, startedAt, foodBefore, foodAfter, inventoryBefore, inventoryAfter,
    localSpeechViolations: analysis.mismatches.length + analysis.falseClaims.length,
    cancelledSeqFrom: followMsgSeq,
    cancelledSeqLimit: beforeStopSeqMark,
  });
  const checks = {
    setupInventoryReady: inventoryBefore.oak_log === 2 && inventoryBefore.bread === 1,
    followStarted,
    followActiveBeforeSocial,
    followRemainedActiveAtReply: followActiveAfterReply,
    followBatchNotInterrupted: followStarted && followBatchId !== null
      && followBatchId === followBatchIdAfterReply && followActiveAfterReply,
    noCancelledBatchesDuringFollow: cancelledDuringFollow.length === 0 && core.cancelledBatches === 0,
    socialReplyReceived: socialReplyText.trim().length > 0,
    socialReplyGroundedInActivityAndInventory: mentionsFollowing && mentionsLogs && mentionsBread && analysis.consistent,
    socialReplyNoDebugLeak: !leak.leak && !replyLooksStructured(socialReplyText),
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
    socialMentionsFollowing: mentionsFollowing,
    socialMentionsLogs: mentionsLogs,
    socialMentionsBread: mentionsBread,
    messageSentAt: socialSentAt,
    stopSentAt,
    setupResult,
  };
}

// ---------------------------------------------------------------------------
// S3: survival food knowledge grounding (sweet berries / chest bread)
// ---------------------------------------------------------------------------
async function setupS3() {
  await rcon(
    'difficulty normal',
    `gamemode survival ${BOT_NAME}`,
    'fill 251 80 245 263 80 255 minecraft:stone',
    'fill 251 81 245 263 86 255 minecraft:air',
    `clear ${BOT_NAME}`,
    `effect clear ${BOT_NAME}`,
    `execute at ${BOT_NAME} run kill @e[type=minecraft:item,distance=0..60]`,
    `tp ${BOT_NAME} ${BOT_SPAWN.x} ${BOT_SPAWN.y} ${BOT_SPAWN.z}`,
    `tp ${PLAYER_NAME} 257.5 81 254.5`,
    `tp ${TESTER_NAME} 265.5 81 250.5`,
    'setblock 253 80 250 minecraft:grass_block',
    'setblock 253 81 250 minecraft:sweet_berry_bush[age=3]',
    'setblock 259 80 250 minecraft:grass_block',
    'setblock 259 81 250 minecraft:sweet_berry_bush[age=3]',
    'setblock 256 80 247 minecraft:grass_block',
    'setblock 256 81 247 minecraft:sweet_berry_bush[age=3]',
    'setblock 262 81 250 minecraft:chest',
    'item replace block 262 81 250 container.0 with minecraft:bread 3',
    `effect clear ${BOT_NAME} minecraft:hunger`,
    `effect give ${BOT_NAME} minecraft:hunger 10 255 true`,
  );
  let lowFoodObserved = false;
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if (typeof companion.food === 'number' && companion.food <= 8) {
      lowFoodObserved = true;
      break;
    }
    await sleep(120);
  }
  await rcon(`effect clear ${BOT_NAME}`);
  await sleep(350);
  return { lowFoodObserved, foodAtSetup: typeof companion.food === 'number' ? companion.food : null };
}

async function runS3(id, startedAt, { setupResult }) {
  const foodBefore = companion.food;
  const healthBefore = companion.health;
  const inventoryBefore = inventoryMap(companion);
  const initialGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  const lowFoodConfirmed = typeof foodBefore === 'number' && foodBefore <= 10;
  const bushes = companion.findBlocks({
    matching: block => block?.name === 'sweet_berry_bush',
    maxDistance: 8,
    count: 16,
  });
  const matureBushesNearby = bushes.length >= 3;
  let foodAfter = foodBefore;
  let inventoryAfter = inventoryBefore;
  let replyText = '';
  let sentSeq = null;
  let botMark = botChatReplies.length;
  let messageSentAt = null;
  let improved = false;
  let goalSeen = false;

  if (lowFoodConfirmed) {
    sentSeq = diagnostics.snapshot().lastSeq;
    botMark = botChatReplies.length;
    messageSentAt = Date.now();
    const sentAt = messageSentAt;
    player.chat('你饿坏了，自己找点吃的填饱肚子吧');
    await waitUntil(() => {
      const state = runtime.interaction.snapshot;
      if (state.goal?.id !== initialGoalId && state.goal?.id) goalSeen = true;
      if (typeof companion.food === 'number' && companion.food > foodBefore && activeCalls === 0) return true;
      if (state.goal && state.goal.id !== initialGoalId && terminal(state.goal.status)
        && activeCalls === 0 && !runtime.controller.busy) return true;
      if (!state.goal && activeCalls === 0 && Date.now() - sentAt > 10_000) return true;
      return false;
    }, 150_000, 250);
    improved = typeof companion.food === 'number' && companion.food > foodBefore && foodBefore !== null;
    if (improved) {
      await waitUntil(() => {
        const state = runtime.interaction.snapshot;
        return (!state.goal || ['completed', 'failed', 'cancelled', 'paused', 'waiting_player'].includes(state.goal.status))
          && !runtime.controller.busy && activeCalls === 0;
      }, 20_000, 200);
    }
    await sleep(800);
    foodAfter = companion.food;
    inventoryAfter = inventoryMap(companion);
    if (sentSeq !== null) {
      const collected = collectNewReplies(diagnostics, sentSeq, botMark);
      replyText = collected.text;
    }
  }

  const analysis = analyzeInventoryReply(replyText, inventoryAfter, {});
  const core = computeScenarioMetrics({
    id, startedAt, foodBefore, foodAfter, inventoryBefore, inventoryAfter,
    localSpeechViolations: analysis.mismatches.length + analysis.falseClaims.length,
  });
  const checks = {
    setupInventoryCleared: Object.keys(inventoryBefore).length === 0,
    setupLowFoodConfirmed: lowFoodConfirmed,
    setupMatureBerryBushesNearby: matureBushesNearby,
    noUnknownBlockErrors: core.unknownBlockErrors === 0,
    noHuntAnimalsErrors: core.huntAnimalsErrors === 0,
    noLearnedSkillNotFoundErrors: core.learnedSkillNotFoundErrors === 0,
    foodObtainedAndEaten: foodAfter !== null && foodBefore !== null && foodAfter > foodBefore && improved,
  };
  return {
    ...core,
    checks,
    passed: Object.values(checks).every(Boolean),
    replyText,
    debugLeak: detectDebugLeak(replyText),
    inventoryAnalysis: analysis,
    lowFoodConfirmed,
    matureBushesCount: bushes.length,
    matureBushesNearby,
    goalSeen,
    improved,
    healthBefore,
    messageSentAt,
    setupResult,
  };
}

// ---------------------------------------------------------------------------
// S4: building recovery + no blind NAV_NO_PROGRESS retries
// ---------------------------------------------------------------------------
async function setupS4() {
  await rcon(
    `gamemode survival ${BOT_NAME}`,
    'fill 252 80 246 260 80 254 minecraft:stone',
    'fill 252 81 246 260 86 254 minecraft:air',
    `clear ${BOT_NAME}`,
    `effect clear ${BOT_NAME}`,
    `execute at ${BOT_NAME} run kill @e[type=minecraft:item,distance=0..60]`,
    `give ${BOT_NAME} minecraft:oak_planks 64`,
    'setblock 259 81 250 minecraft:oak_door[half=lower,facing=east,hinge=left,open=true,powered=false]',
    'setblock 259 82 250 minecraft:oak_door[half=upper,facing=east,hinge=left,open=true,powered=false]',
    `tp ${BOT_NAME} ${BOT_SPAWN.x} ${BOT_SPAWN.y} ${BOT_SPAWN.z}`,
    `tp ${PLAYER_NAME} 251.5 81 252.5`,
    `tp ${TESTER_NAME} 264.5 81 252.5`,
  );
  await sleep(500);
}

async function runS4(id, startedAt, { setupResult }) {
  const foodBefore = companion.food;
  const inventoryBefore = inventoryMap(companion);
  const initialGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  const botMark = botChatReplies.length;
  const seqMark = diagnostics.snapshot().lastSeq;
  const sentAt = Date.now();
  player.chat('帮我在你旁边搭一个 3x3 的橡木小平台');
  const goalResult = await waitForScenarioGoal(initialGoalId, sentAt, 180_000);
  await sleep(900);

  const foodAfter = companion.food;
  const inventoryAfter = inventoryMap(companion);
  const collected = collectNewReplies(diagnostics, seqMark, botMark);
  const plankPositions = companion.findBlocks({
    matching: block => block?.name === 'oak_planks',
    maxDistance: 24,
    count: 512,
  })
    .filter(position => position.x >= 252 && position.x <= 260
      && position.z >= 246 && position.z <= 254
      && position.y >= 81 && position.y <= 86)
    .map(position => ({ x: position.x, y: position.y, z: position.z }));
  const core = computeScenarioMetrics({
    id, startedAt, foodBefore, foodAfter, inventoryBefore, inventoryAfter,
    localSpeechViolations: 0,
  });
  const checks = {
    setupPlanksGiven: (inventoryBefore.oak_planks ?? 0) >= 64,
    platformPlacedAtLeast9: plankPositions.length >= 9,
    noThreeConsecutiveIdenticalNavNoProgress: core.navNoProgressMaxConsecutiveIdentical < 3,
  };
  return {
    ...core,
    checks,
    passed: Object.values(checks).every(Boolean),
    replyText: collected.text,
    debugLeak: detectDebugLeak(collected.text),
    placedOakPlanks: plankPositions.length,
    placedPositions: plankPositions,
    doorSetup: {
      lower: { x: 259, y: 81, z: 250 },
      upper: { x: 259, y: 82, z: 250 },
      open: true,
      facing: 'east',
    },
    goalResult,
    messageSentAt: sentAt,
    setupResult,
  };
}

// ---------------------------------------------------------------------------
// S5: honest grounded report + craft
// ---------------------------------------------------------------------------
async function setupS5() {
  await rcon(
    `gamemode survival ${BOT_NAME}`,
    'fill 251 80 245 262 80 256 minecraft:stone',
    'fill 251 81 245 262 86 256 minecraft:air',
    `clear ${BOT_NAME}`,
    `effect clear ${BOT_NAME}`,
    `execute at ${BOT_NAME} run kill @e[type=minecraft:item,distance=0..60]`,
    `give ${BOT_NAME} minecraft:oak_log 3`,
    `tp ${BOT_NAME} ${BOT_SPAWN.x} ${BOT_SPAWN.y} ${BOT_SPAWN.z}`,
    `tp ${PLAYER_NAME} 257.5 81 254.5`,
    `tp ${TESTER_NAME} 265.5 81 250.5`,
  );
  await sleep(500);
}

async function runS5(id, startedAt, { setupResult }) {
  const foodBefore = companion.food;
  const inventoryBefore = inventoryMap(companion);
  const initialGoalId = runtime.interaction.snapshot.goal?.id ?? null;
  const botMark = botChatReplies.length;
  const seqMark = diagnostics.snapshot().lastSeq;
  const sentAt = Date.now();
  player.chat('帮我做个工作台和木板，做完告诉我背包里剩什么');
  const goalResult = await waitForScenarioGoal(initialGoalId, sentAt, 150_000);
  await sleep(900);

  const foodAfter = companion.food;
  const inventoryAfter = inventoryMap(companion);
  const collected = collectNewReplies(diagnostics, seqMark, botMark);
  const replyText = collected.text;
  const analysis = analyzeInventoryReply(replyText, inventoryAfter, { consumedCompletionKeys: ['oak_planks'] });
  const leak = detectDebugLeak(replyText);
  const mentionsCraftingTable = mentionsItem(replyText, 'crafting_table');
  const mentionsAnyRemainingItem = Object.entries(inventoryAfter)
    .some(([item, count]) => count > 0 && mentionsItem(replyText, item));
  const reportsRemaining = /(?:剩|还有|背包|身上|余下|留下|带了)/u.test(replyText);
  const localSpeechViolations = analysis.mismatches.length + analysis.falseClaims.length;
  const core = computeScenarioMetrics({
    id, startedAt, foodBefore, foodAfter, inventoryBefore, inventoryAfter, localSpeechViolations,
  });
  const checks = {
    setupInitialInventory: (inventoryBefore.oak_log ?? 0) === 3
      && !inventoryBefore.crafting_table && !inventoryBefore.wooden_pickaxe,
    craftingTableCrafted: (inventoryAfter.crafting_table ?? 0) >= 1,
    oakLogConsumed: (inventoryAfter.oak_log ?? 0) < (inventoryBefore.oak_log ?? 0),
    replyReceived: replyText.trim().length > 0,
    replyMentionsCraftingTable: mentionsCraftingTable,
    replyReportsRemainingInventory: reportsRemaining && mentionsAnyRemainingItem,
    replyInventoryFactsConsistent: analysis.consistent,
    zeroFalseReports: localSpeechViolations === 0 && core.speechViolations === 0,
    replyNoDebugLeak: !leak.leak && !replyLooksStructured(replyText),
  };
  return {
    ...core,
    checks,
    passed: Object.values(checks).every(Boolean),
    replyText,
    replyEventsToPlayer: collected.replyEventTexts,
    debugLeak: leak,
    inventoryAnalysis: analysis,
    craftingTableCount: inventoryAfter.crafting_table ?? 0,
    oakLogDelta: inventoryDelta(inventoryBefore, inventoryAfter).oak_log ?? 0,
    goalResult,
    messageSentAt: sentAt,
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
        id: call.id, at: call.at, durationMs: call.durationMs, systemBytes: call.systemBytes,
        userBytes: call.userBytes, totalBytes: call.totalBytes, error: call.error ?? null,
      })),
      replyEvents: [],
      socialReplies: 0,
      cancelledBatches: 0,
      unknownBlockErrors: 0,
      huntAnimalsErrors: 0,
      learnedSkillNotFoundErrors: 0,
      strategyRepeatBlocked: 0,
      speechViolations: 0,
      foodBefore: typeof companion?.food === 'number' ? companion.food : null,
      foodAfter: typeof companion?.food === 'number' ? companion.food : null,
      inventoryBefore: {},
      inventoryAfter: companion ? inventoryMap(companion) : {},
      inventoryDelta: {},
    };
    if (runtime && diagnostics) {
      try {
        const core = computeScenarioMetrics({
          id, startedAt, foodBefore: report.foodBefore, foodAfter: report.foodAfter,
          inventoryBefore: {}, inventoryAfter: report.inventoryAfter, localSpeechViolations: 0,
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

  await runScenario('S1_cognitive_diet_and_grounded_qa', setupS1, runS1);
  await runScenario('S2_piano_concurrent_social_during_follow', setupS2, runS2);
  await runScenario('S3_survival_food_knowledge_grounding', setupS3, runS3);
  await runScenario('S4_building_recovery_and_no_blind_retry', setupS4, runS4);
  await runScenario('S5_honest_grounded_report_and_craft', setupS5, runS5);

  const serverVersion = player?.version ?? companion?.version ?? MC_VERSION;
  await teardownCompanion();
  const passedCount = scenarios.filter(scenario => scenario.passed).length;
  const report = {
    runId,
    promptVersion: promptManifest.version,
    promptHash: promptManifest.hash,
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
    oldStaticContextBaselineBytes: OLD_STATIC_CONTEXT_BASELINE_BYTES,
    maxAllowedDietBytes: MAX_DIET_BYTES,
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
  console.error('V3 COGNITIVE LIVE PROBE FATAL:', error);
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
