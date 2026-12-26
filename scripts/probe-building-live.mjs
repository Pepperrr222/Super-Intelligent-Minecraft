// Run only against the disposable local Java 1.21.1 test world. Replaces each
// selected arena (origin - 4 through + 8, y=80..89) and clears the test bot.
// Usage: node scripts/probe-building-live.mjs [scenario ...]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import mineflayer from 'mineflayer';
import { MinecraftActions, CompanionRuntime, FileAgentStore, availableOperations } from '../dist/src/index.js';
import { ActionController } from '../dist/src/controller.js';
import { companionSkillBudget, companionSkillSchema, createCompanionSkills } from '../dist/src/companion-skills.js';
import { BlueprintCatalog, computeBlueprintDiff, createBlueprintSkills } from '../dist/src/building/index.js';
import { DiagnosticBus } from '../dist/src/diagnostics.js';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';
import { loadLlmFromSecrets, parseJsonObject } from '../dist/src/llm.js';
import { loadPromptApproval } from '../dist/src/prompt-approval.js';
import { brainPromptManifest } from '../dist/src/agent-brain.js';

const scenarios = {
  custom_orientation_live: orientation,
  parametric_cabin_restock_resume: cabin,
  online_catalog_search: online,
  real_llm_build_platform: platform,
};
const selected = new Set(process.argv.slice(2));
for (const name of selected) assert.ok(Object.hasOwn(scenarios, name), 'Unknown scenario: ' + name);
const version = '1.21.1';
const botName = 'SIMBuildBot';
const playerName = 'SIMBuildPlayer';
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outDir = path.resolve('logs/building-live', runId);
const dir = path.join(outDir, 'blueprints');
fs.mkdirSync(path.dirname(outDir), { recursive: true });
fs.mkdirSync(outDir);
fs.mkdirSync(dir);
const catalog = new BlueprintCatalog(dir);
const report = { runId, version, scenarios: [], errors: [] };
const cancel = new AbortController();
const { signal } = cancel;
const check = () => signal.throwIfAborted();
const pause = ms => sleep(ms, undefined, { signal });
for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => cancel.abort(new Error(event)));
const errorText = err => err?.stack ?? String(err);
function save() {
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report,
    (_, value) => typeof value === 'bigint' ? String(value) : value instanceof Map ? Object.fromEntries(value) : value, 2));
}

function rcon(record, ...commands) {
  const entry = { at: Date.now(), commands };
  record.rcon.push(entry);
  entry.response = execFileSync(process.execPath, [path.resolve('scripts/live-test-rcon.mjs'), 'command', ...commands],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 }).trim();
  return entry.response;
}

async function until(test, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  do {
    check();
    if (test()) return;
    await pause(150);
  } while (Date.now() < deadline);
  throw new Error('Timeout: ' + label);
}

async function connect(ctx, username) {
  check();
  const bot = mineflayer.createBot({
    ...protocolCompatibility(version), host: '127.0.0.1', port: 25565, username,
    auth: 'offline', version, logErrors: false, checkTimeoutInterval: 30000,
  });
  ctx.clients.push(bot);
  const log = (event, data) => ctx.record.connection.push({ username, at: Date.now(), event, data });
  bot.on('error', error => log('error', error.message));
  bot.on('kicked', reason => log('kicked', reason));
  bot.on('end', reason => log('end', reason));
  bot.on('chat', (sender, text) => log('chat', { sender, text }));
  await new Promise((resolve, reject) => {
    const done = err => {
      clearTimeout(timer);
      bot.off('spawn', spawned);
      bot.off('error', done);
      bot.off('end', ended);
      signal.removeEventListener('abort', aborted);
      if (err) reject(err); else resolve();
    };
    const timer = setTimeout(() => done(new Error(username + ' spawn timeout')), 45000);
    const spawned = () => done();
    const ended = () => done(new Error(username + ' disconnected before spawn'));
    const aborted = () => done(signal.reason);
    bot.once('spawn', spawned);
    bot.once('error', done);
    bot.once('end', ended);
    signal.addEventListener('abort', aborted, { once: true });
  });
  assert.equal(bot.version, version);
  log('spawn', { version: bot.version, dimension: bot.game.dimension });
  return bot;
}

const point = (origin, x, y, z) => ({ x: origin.x + x, y: origin.y + y, z: origin.z + z });
const coords = p => [p.x, p.y, p.z].join(' ');
function inspect(ctx, position) {
  const result = ctx.actions.query({ type: 'inspect_block', position });
  return result.status === 'succeeded' ? result.data : { known: false, result };
}
function inventory(bot) {
  const totals = {};
  for (const item of bot.inventory.items()) totals[item.name] = (totals[item.name] ?? 0) + item.count;
  return totals;
}

async function arena(ctx, x, z, llm) {
  const origin = ctx.record.origin = { x, y: 81, z };
  const bot = ctx.bot = await connect(ctx, botName);
  if (llm) ctx.player = await connect(ctx, playerName);
  check();
  // Each arena's build volume is in one chunk. Remove only a newly acquired ticket.
  const response = rcon(ctx.record, 'forceload add ' + x + ' ' + z);
  if (/Marked chunk|marked for force loading|已将区块|已标记区块/i.test(response)) ctx.ticket = x + ' ' + z;
  await pause(800);
  const start = point(origin, llm ? -2 : -4, -1, llm ? -1 : -4);
  const end = point(origin, 8, -1, 8);
  rcon(ctx.record,
    'fill ' + coords(point(start, 0, 1, 0)) + ' ' + coords(point(end, 0, 9, 0)) + ' air',
    'fill ' + coords(start) + ' ' + coords(end) + ' stone',
    'tp ' + botName + ' ' + coords(point(origin, 1.5, 0, llm ? -0.5 : -1.5)),
    'execute at ' + botName + ' run kill @e[type=minecraft:item,distance=0..40]',
    'clear ' + botName, 'gamemode survival ' + botName,
    ...(llm ? ['tp ' + playerName + ' ' + coords(point(origin, -1.5, 0, 3.5))] : []));
  if (llm) {
    const runtime = ctx.runtime = new CompanionRuntime(bot, {
      owners: [playerName], blueprintCatalog: catalog,
      diagnostics: new DiagnosticBus({ file: path.join(outDir, 'diagnostics.jsonl'), maxEvents: 4000 }),
      agent: {
        model: llm, simpleModel: false, store: new FileAgentStore(path.join(outDir, 'agent.jsonl')),
        callTimeoutMs: 40000, maxCalls: 30, maxOperations: 160, activeMs: 240000,
      },
    });
    ctx.actions = runtime.actions;
    ctx.controller = runtime.controller;
  } else {
    ctx.actions = new MinecraftActions(bot);
    ctx.controller = new ActionController(ctx.actions, createCompanionSkills(undefined, catalog));
  }
  await until(() => Math.abs(bot.entity.position.x - x - 1.5) < 0.6
    && Math.abs(bot.entity.position.z - z + (llm ? 0.5 : 1.5)) < 0.6 && bot.game.gameMode === 'survival'
    && inspect(ctx, point(origin, 0, -1, 0)).name === 'stone'
    && inspect(ctx, origin).name === 'air' && !bot.inventory.items().length, 'arena readiness');
  return origin;
}

async function supply(ctx, items) {
  check();
  rcon(ctx.record, ...items.map(({ item, count }) => 'give ' + botName + ' minecraft:' + item + ' ' + count));
  await until(() => items.every(({ item, count }) => inventory(ctx.bot)[item] === count), 'material delivery');
  ctx.record.initialInventory = inventory(ctx.bot);
}

async function invoke(ctx, id, params) {
  check();
  const skill = companionSkillSchema.parse({ id, params });
  const entry = { at: Date.now(), skill, before: inventory(ctx.bot) };
  const index = ctx.record.steps.push(entry);
  entry.result = await ctx.controller.execute({
    taskId: ctx.record.name + '-' + index, planRevision: index, deadline: Date.now() + 120000, signal,
    step: { id: 'step-' + index, actions: [], skill, operationPolicy: {
      maxActions: companionSkillBudget(skill), allowed: availableOperations(version).filter(op => op !== 'say'),
    } },
  });
  entry.after = inventory(ctx.bot);
  save();
  assert.ok(['ok', 'partial'].includes(entry.result.status), entry.result.error?.code ?? entry.result.status);
  assert.equal(entry.result.data?.skillId, id);
  return entry.result.data.output;
}

async function generate(ctx, params) {
  const summary = await invoke(ctx, 'blueprint_manage', { action: 'generate', name: ctx.record.name, ...params });
  ctx.record.blueprint = await catalog.load(summary.blueprintId);
  return summary.blueprintId;
}

// The builder counts only item-consuming blocks. Inspect the upper half of a door
// and every requested property independently, even when its receipt says complete.
function verifyWorld(ctx, blueprint, origin) {
  const evidence = ctx.record.world = { observations: [], mismatches: [], unexpected: [] };
  const expected = new Set();
  const read = p => inspect(ctx, p);
  for (const block of blueprint.blocks) {
    const position = point(origin, block.x, block.y, block.z);
    expected.add(coords(position));
    const actual = read(position);
    const row = { position, block, actual };
    evidence.observations.push(row);
    if (!actual.known || actual.name !== block.name ||
      Object.entries(block.properties).some(([k, v]) => String(actual.properties?.[k]) !== v)) evidence.mismatches.push(row);
  }
  evidence.diff = computeBlueprintDiff(blueprint, origin, read);
  for (let y = 0; y <= blueprint.size.y; y++) {
    for (let x = -1; x <= blueprint.size.x; x++) for (let z = -1; z <= blueprint.size.z; z++) {
      const position = point(origin, x, y, z);
      if (expected.has(coords(position))) continue;
      const actual = read(position);
      if (!actual.known || actual.name !== 'air') evidence.unexpected.push({ position, actual });
    }
  }
  assert.equal(evidence.mismatches.length, 0, 'World state mismatch');
  assert.equal(evidence.diff.remainingBlocks, 0);
  assert.equal(evidence.unexpected.length, 0, 'Unexpected blocks or unobserved cells');
}

async function orientation(ctx) {
  const origin = await arena(ctx, 308, 308);
  const blueprintId = await generate(ctx, { custom: {
    palette: {
      P: 'oak_planks', N: 'oak_stairs[facing=north,half=bottom]', S: 'oak_stairs[facing=south,half=top]',
      T: 'oak_slab[type=top]', B: 'oak_slab[type=bottom]', D: 'oak_slab[type=double]',
      X: 'oak_log[axis=x]', Y: 'oak_log[axis=y]', F: 'torch',
      L: 'oak_door[facing=north,half=lower]', U: 'oak_door[facing=north,half=upper]',
    },
    layers: [['PPPP', 'PPPP', 'PPPP'], ['NPSL', 'TYXF', 'BD..'], ['...U', '....', '....']],
  } });
  await supply(ctx, ctx.record.blueprint.materials);
  const result = await invoke(ctx, 'build_blueprint', { blueprintId, origin, maxBlocks: 32, allowScaffold: false });
  await pause(600);
  verifyWorld(ctx, ctx.record.blueprint, origin);
  assert.equal(result.progress.completed, true);
  assert.equal(result.progress.remainingBlocks, 0);
}

async function cabin(ctx) {
  const origin = await arena(ctx, 308, 324);
  const blueprintId = await generate(ctx, { template: 'cabin', width: 5, length: 5, height: 4, includeInterior: true });
  const { materials } = ctx.record.blueprint;
  const total = materials.reduce((sum, m) => sum + m.count, 0);
  let quota = Math.floor(total / 2);
  const carry = [], stock = [];
  for (const { item, count } of materials) {
    const take = Math.min(count, quota);
    if (take) carry.push({ item, count: take });
    if (count > take) stock.push({ item, count: count - take });
    quota -= take;
  }
  ctx.record.split = { total, carry, stock };
  const halves = [-3, -2].map(dx => point(origin, dx, 0, 1));
  const chest = halves.map(coords);
  check();
  rcon(ctx.record,
    'setblock ' + chest[0] + ' minecraft:chest[facing=north,type=left]',
    'setblock ' + chest[1] + ' minecraft:chest[facing=north,type=right]',
    ...stock.map(({ item, count }, i) =>
      'item replace block ' + chest[i % 2] + ' container.' + Math.floor(i / 2) + ' with minecraft:' + item + ' ' + count));
  await until(() => halves.every((p, i) => {
    const block = inspect(ctx, p);
    return block.name === 'chest' && block.properties?.type === ['left', 'right'][i];
  }), 'double chest');
  const chestData = () => rcon(ctx.record, ...chest.map(c => 'data get block ' + c + ' Items'));
  ctx.record.chestBefore = chestData();
  for (const { item } of stock) assert.ok(ctx.record.chestBefore.includes('minecraft:' + item), 'Unstocked: ' + item);
  await supply(ctx, carry);
  const batches = ctx.record.batches = [];
  for (let index = 0; index < 6; index++) {
    const output = await invoke(ctx, 'build_blueprint', {
      blueprintId, origin, maxBlocks: index === 0 ? 14 : 32, supplyChests: halves, allowScaffold: true,
    });
    batches.push(output);
    await pause(450);
    const { progress } = output;
    if (!index) {
      assert.ok(progress.doneBlocks > 0 && progress.remainingBlocks > 0 && !progress.completed, 'No partial checkpoint');
      assert.ok(output.placedInBatch <= 14);
      ctx.record.checkpoint = computeBlueprintDiff(ctx.record.blueprint, origin, p => inspect(ctx, p));
      assert.equal(ctx.record.checkpoint.remainingBlocks, progress.remainingBlocks);
    }
    if (progress.completed) break;
    if (index && progress.doneBlocks <= batches[index - 1].progress.doneBlocks) break;
  }
  check();
  ctx.record.chestAfter = chestData();
  verifyWorld(ctx, ctx.record.blueprint, origin);
  const final = batches.at(-1);
  assert.ok(batches.length > 1 && final.progress.completed && final.progress.remainingBlocks === 0);
  assert.equal(final.scaffoldsRemaining, 0);
  assert.ok(batches.some(b => Object.values(b.restocked).some(n => n > 0)), 'No withdrawal receipt');
  for (const { item } of stock) assert.ok(!ctx.record.chestAfter.includes('minecraft:' + item), 'Unused stock: ' + item);
}

// Search has no game operations, so this scenario also works with the server offline.
async function online(ctx) {
  const { blueprintManageSkill } = createBlueprintSkills(catalog);
  const params = blueprintManageSkill.inputSchema.parse({ action: 'search', query: 'small house', limit: 3 });
  ctx.record.params = params;
  const result = ctx.record.result = await blueprintManageSkill.run(params, { check, signal });
  check();
  assert.equal(result.status, 'succeeded');
  const { online: hits, error } = result.output;
  assert.ok(Array.isArray(hits) && hits.length <= 3);
  if (error) {
    if (/fetch failed|network|timed? ?out|timeout|ENOTFOUND|EAI_AGAIN|ECONN|unreachable/i.test(error)) {
      ctx.record.networkUnavailable = true;
      ctx.record.status = 'networkUnavailable';
    } else throw new Error(error);
  }
}

async function platform(ctx) {
  const { record } = ctx;
  const manifest = brainPromptManifest();
  record.prompt = { version: manifest.version, hash: manifest.hash };
  assert.equal(manifest.version, 'sim-v2-36');
  assert.ok(loadPromptApproval() === manifest.hash, 'BRAIN_PROMPTS_NOT_REVIEWED');
  const setup = loadLlmFromSecrets();
  assert.ok(setup && /deepseek/i.test(setup.model + ' ' + setup.provider), 'DeepSeek not configured');
  record.model = { provider: setup.provider, model: setup.model };
  record.calls = [];
  const origin = await arena(ctx, 322, 305, {
    async complete(request) {
      check();
      const call = { at: Date.now(), input: request.user };
      record.calls.push(call);
      try {
        call.raw = await setup.client.complete(request);
        try { call.decision = parseJsonObject(call.raw); } catch { /* record raw correction attempts */ }
        return call.raw;
      } catch (err) {
        call.error = errorText(err);
        throw err;
      } finally {
        call.durationMs = Date.now() - call.at;
      }
    },
  });
  await supply(ctx, [{ item: 'oak_planks', count: 32 }]);
  const cells = Array.from({ length: 9 }, (_, i) => point(origin, i % 3, 0, Math.floor(i / 3)));
  record.before = cells.map(p => inspect(ctx, p));
  assert.ok(record.before.every(b => b.known && b.name === 'air'));
  check();
  ctx.runtime.start();
  await pause(500);
  record.message = '请在坐标 (322, 81, 305) 用蓝图生成一个 3x3 橡木平台并直接帮我盖好';
  ctx.player.chat(record.message);
  const snapshot = () => ctx.runtime.interaction.snapshot;
  await until(() => ['completed', 'failed', 'cancelled', 'paused', 'waiting_player'].includes(snapshot().goal?.status)
    && !ctx.controller.busy, 'LLM goal', 300000);
  await pause(600);
  const state = record.state = snapshot();
  record.after = cells.map(p => inspect(ctx, p));
  assert.equal(state.goal.status, 'completed');
  const events = state.events.filter(e => e.goalId === state.goal.id);
  const skills = record.calls.map(c => c.decision).filter(d => d?.kind === 'skill').map(d => d.invocation);
  const gen = skills.findIndex(s => s.id === 'blueprint_manage' && s.params.action === 'generate');
  assert.ok(gen >= 0, 'No model generate decision');
  const submitted = new Map(events.filter(e => e.kind === 'submitted').map(e => [e.data.id, e.data.skill]));
  const steps = events.filter(e => e.kind === 'batch').flatMap(e =>
    (e.data.stepResults ?? [e.data.lastResult]).filter(Boolean).map(step => ({
      ...step, invocation: submitted.get(e.data.id),
    })));
  const generated = steps.findIndex(s => s.invocation?.id === 'blueprint_manage'
    && s.invocation.params.action === 'generate' && s.status === 'ok' && s.data?.skillId === 'blueprint_manage'
    && s.data.output?.blueprintId && s.data.output?.blockCount === 9);
  assert.ok(generated >= 0, 'No generated file receipt');
  const id = steps[generated].data.output.blueprintId;
  assert.ok(skills.slice(gen + 1).some(s => s.id === 'build_blueprint' && s.params.blueprintId === id), 'No matching build decision');
  const builds = steps.slice(generated + 1).filter(s => s.invocation?.id === 'build_blueprint'
    && s.invocation.params.blueprintId === id && s.data?.skillId === 'build_blueprint' && s.data.output?.blueprintId === id);
  assert.ok(builds.some(s => s.data.output.placedInBatch > 0), 'No placements recorded');
  const last = builds.at(-1);
  assert.equal(last.status, 'ok');
  assert.deepEqual(last.data.output.origin, origin);
  assert.equal(last.data.output.progress.completed, true);
  const blueprint = record.blueprint = await catalog.load(id, last.data.output.rotation);
  assert.deepEqual(blueprint.size, { x: 3, y: 1, z: 3 });
  assert.ok(record.after.every(b => b.known && b.name === 'oak_planks'));
  verifyWorld(ctx, blueprint, origin);
}

async function close(ctx) {
  const { record, runtime, actions } = ctx;
  try {
    if (runtime) record.state ??= runtime.interaction.snapshot;
    if (ctx.bot?.entity && actions) {
      record.finalInventory = inventory(ctx.bot);
      if (record.blueprint && !record.world) {
        try { verifyWorld(ctx, record.blueprint, record.origin); }
        catch (err) { record.worldError = errorText(err); }
      }
    }
  } finally {
    if (runtime) {
      runtime.stop();
      await runtime.whenStopped();
    } else if (actions) {
      ctx.controller?.stop('probe finished');
      actions.dispose();
    }
  }
}

async function run(name, scenario) {
  const record = { name, started: Date.now(), status: 'running', rcon: [], connection: [], steps: [] };
  report.scenarios.push(record);
  const ctx = { record, clients: [] };
  function fail(err) {
    record.status = 'failed';
    (record.errors ??= []).push(errorText(err));
    process.exitCode = 1;
  }
  try {
    await scenario(ctx);
    if (record.status === 'running') record.status = 'passed';
  } catch (err) {
    fail(err);
  } finally {
    try { await close(ctx); } catch (err) { fail(err); }
    for (const bot of ctx.clients) {
      try { bot.quit('probe finished'); } catch (err) { fail(err); }
    }
    if (ctx.ticket) {
      try { rcon(record, 'forceload remove ' + ctx.ticket); } catch (err) { fail(err); }
    }
    record.finished = Date.now();
    console.log(name, record.status, record.errors?.[0] ?? '');
    save();
  }
}

try {
  for (const [name, scenario] of Object.entries(scenarios)) {
    if (signal.aborted) break;
    if (!selected.size || selected.has(name)) await run(name, scenario);
  }
  check();
} catch (err) {
  report.errors.push(errorText(err));
  process.exitCode = 1;
} finally {
  try {
    assert.equal(path.dirname(dir), outDir);
    assert.equal(path.basename(dir), 'blueprints');
    fs.rmSync(dir, { recursive: true, force: true });
    report.blueprintsRemoved = !fs.existsSync(dir);
  } catch (err) {
    report.errors.push(errorText(err));
    process.exitCode = 1;
  }
  report.finished = Date.now();
  save();
  console.log(path.join(outDir, 'report.json'));
}
