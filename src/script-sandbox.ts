import vm from 'node:vm';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { ActionError } from './executor.js';
import { SkillRunError, type SkillContext, type SkillDefinition, type SkillRunResult } from './skill-runtime.js';
import {
  extractSkillDependencies,
  learnedSkillNameSchema,
  learnedSkillSaveMetaSchema,
  MAX_LEARNED_SKILLS,
  type LearnedSkillStore,
} from './learned-skills.js';
import { approachContainer, collectContainerCandidates } from './containers.js';

export const runScriptParams = z.object({
  code: z.string().trim().min(1).max(8000),
  args: z.record(z.string(), z.json()).optional(),
  maxOps: z.number().int().min(1).max(48).default(20),
  timeoutMs: z.number().int().min(1000).max(60_000).default(45_000),
  saveAs: learnedSkillSaveMetaSchema.optional(),
}).strict();

export type RunScriptParams = z.infer<typeof runScriptParams>;

export const runLearnedSkillParams = z.object({
  name: learnedSkillNameSchema,
  args: z.record(z.string(), z.json()).optional(),
  maxOps: z.number().int().min(1).max(48).optional(),
  timeoutMs: z.number().int().min(1000).max(60_000).default(45_000),
}).strict();

export type RunLearnedSkillParams = z.infer<typeof runLearnedSkillParams>;

export const MAX_SKILL_CALL_DEPTH = 3;

const MAX_QUERIES = 400;
const MAX_SYNC_SLICE_MS = 1500;
const MAX_LOGS = 40;
const SCRIPT_HEADER_LINES = 2;

const TOOL_TIERS = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'] as const;
const FACES = new Set(['up', 'down', 'north', 'south', 'east', 'west']);
const FACE_VECTORS: Record<'up' | 'down' | 'north' | 'south' | 'east' | 'west', readonly [number, number, number]> = {
  up: [0, 1, 0],
  down: [0, -1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
};
const DESTINATIONS = new Set(['hand', 'off-hand', 'head', 'torso', 'legs', 'feet']);
const BUILTIN_SKILL_NAMES = new Set([
  'approach_player',
  'combat_engage',
  'gather_wood',
  'mine_blocks',
  'collect_items',
  'craft_item',
  'deliver_to_player',
  'fetch_items',
  'store_items',
  'explore_for_resource',
  'follow_player_for',
  'smelt_items',
  'enchant_item',
  'anvil_item',
  'blueprint_manage',
  'build_blueprint',
  'run_script',
  'run_learned_skill',
]);

function missingLearnedSkillMessage(name: string): string {
  if (BUILTIN_SKILL_NAMES.has(name)) {
    return `未找到已学习技能 "${name}"；注意 "${name}" 是系统内置技能，请直接通过 skill: { id: "${name}", params: ... } 调用（或在脚本中使用对应的 sim.* API），不要通过 run_learned_skill 调用`;
  }
  return `未找到已学习技能: ${name}`;
}

const PLACE_PASSABLE_BLOCKS = new Set([
  'air', 'cave_air', 'void_air',
  'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern',
  'dead_bush', 'vine', 'glow_lichen', 'moss_carpet', 'snow',
  'torch', 'wall_torch', 'soul_torch', 'redstone_torch',
  'poppy', 'dandelion', 'oxeye_daisy', 'cornflower', 'azure_bluet',
  'allium', 'blue_orchid', 'brown_mushroom', 'red_mushroom',
]);
const PLACE_REPLACEABLE_BLOCKS = new Set([
  'air', 'cave_air', 'void_air',
  'short_grass', 'tall_grass', 'grass', 'fern', 'dead_bush', 'glow_lichen', 'vine', 'snow',
]);
const PLACE_UNSAFE_FLOOR_BLOCKS = new Set([
  'air', 'cave_air', 'void_air',
  'water', 'flowing_water', 'bubble_column',
  'lava', 'flowing_lava', 'fire', 'soul_fire',
  'magma_block', 'campfire', 'soul_campfire',
  'cactus', 'sweet_berry_bush', 'wither_rose', 'powder_snow', 'pointed_dripstone',
]);
const PLACE_STEP_ASIDE_OFFSETS: ReadonlyArray<readonly [number, number, number]> = [
  // Prefer same elevation, 2 blocks orthogonal (guaranteed outside 0.8 AABB box even at block edge)
  [2, 0, 0], [-2, 0, 0], [0, 0, 2], [0, 0, -2],
  // Same elevation, 1 block orthogonal (handles compact platforms/ledges)
  [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
  // Same elevation, diagonals within 2 blocks
  [2, 0, 1], [2, 0, -1], [-2, 0, 1], [-2, 0, -1],
  [1, 0, 2], [-1, 0, 2], [1, 0, -2], [-1, 0, -2],
  [1, 0, 1], [1, 0, -1], [-1, 0, 1], [-1, 0, -1],
  // 1 block down/up fallback
  [2, -1, 0], [-2, -1, 0], [0, -1, 2], [0, -1, -2],
  [1, -1, 0], [-1, -1, 0], [0, -1, 1], [0, -1, -1],
  [2, 1, 0], [-2, 1, 0], [0, 1, 2], [0, 1, -2],
  [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1],
];
const COMMON_FOODS = [
  'golden_carrot',
  'cooked_beef',
  'cooked_porkchop',
  'cooked_mutton',
  'cooked_salmon',
  'baked_potato',
  'cooked_chicken',
  'cooked_rabbit',
  'cooked_cod',
  'bread',
  'pumpkin_pie',
  'mushroom_stew',
  'beetroot_soup',
  'rabbit_stew',
  'apple',
  'carrot',
  'melon_slice',
  'sweet_berries',
  'glow_berries',
  'cookie',
  'dried_kelp',
  'beef',
  'porkchop',
  'mutton',
  'chicken',
  'potato',
] as const;

const SANDBOX_API_HINT = [
  'sim.state() 含 32 格 entities 与自身坐标',
  'sim.findPlayer(name?) 返回 32 格内玩家 {username,position,distance,yawToPlayer,pitchToPlayer}（切勿手写 Math.atan2(-dx, dz)，正确朝向用 await sim.look(p.yawToPlayer, 0) 或 await sim.lookAt(p.position)）',
  'sim.moveToward(playerOrPos, {sprint?,jump?,durationMs?}) 自动精确面向目标并移动/跳跑（建议 durationMs=450~600 省步数）',
  'sim.move(controls, durationMs) / sim.sneak(ms) / sim.jump(ms) / sim.look(yaw, pitch)',
  'sim.inventory() 返回 {物品名:数量} 对象(如 inv.spruce_planks||0, 非数组)',
  'sim.findBlocks() 返回 [{name,x,y,z,position:{x,y,z},dist}]',
  'moveTo/dig/place/interact/blockAt/lookAt/enchant/anvil/smelt 支持 (x,y,z) 或 ({x,y,z})',
  'sim.place(item, refX, refY, refZ, face?, {half?, sneak?, lookYaw?, lookPitch?})（refX/Y/Z 为已有支撑方块坐标，在 (x,y,z) 放块需传 (item, x, y-1, z, "up")）',
  'sim.lookAt(x,y,z) 转向坐标',
  'sim.eat(item?) 吃食物',
  'sim.smelt(x,y,z,{item?,count?,fuel?,fuelCount?,waitMs?,takeOutput?,expectedOutput?}) 熔炉操作',
  'sim.enchant(x,y,z,{item?,choice?,maxLevelCost?}) 附魔',
  'sim.anvil(x,y,z,{item,second?,rename?,maxLevelCost?}) 用铁砧',
  'sim.useItem({durationMs?,offHand?}) 右键使用手持物品',
  'sim.fight({entityNames?,targetRef?,durationMs?}) 近战交战',
  'sim.till(x,y,z) 自动清雪/杂草并切锄头把草方块或泥土犁成耕地 farmland',
  'sim.plant(seed?,x,y,z) 在耕地(或可犁草/泥土)上自动播种 wheat_seeds/carrot/potato/beetroot_seeds',
  'sim.farm({count?,radius?,seed?}) 一键在水边(或附近)清雪、犁地并播种，种地任务直接调用最省步数',
  'sim.listSkills(query?) 查已学技能摘要',
  'sim.callSkill(name, args?) 组合调用已学技能',
].join('; ');

type Point = { x: number; y: number; z: number };

type SnapshotLike = {
  version?: string;
  sessionId?: string;
  dimension?: string;
  position?: Point;
  health?: number;
  food?: number;
  oxygenLevel?: number;
  heldItem?: { name?: string; count?: number } | null;
  equipment?: Array<{ slot?: number; destination?: string; item?: { name?: string; count?: number } | null }>;
  inventory?: Array<{ name?: string; count?: number }>;
  entities?: Array<{ ref?: string; username?: string; name?: string; entityKind?: string; position?: Point }>;
  feetBlock?: string;
  headBlock?: string;
  inWater?: boolean;
  inLava?: boolean;
  window?: { open?: boolean; type?: string };
};

type WorkerMessage =
  | { kind: 'rpc'; id: number; method: string; jsonArgs: string }
  | { kind: 'done'; jsonResult: string }
  | { kind: 'error'; syntaxError?: boolean; name?: string; message?: string; code?: string; stack?: string };

const WORKER_BOOTSTRAP_JS = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const vm = require('node:vm');

let dispatchFn = null;
const hostBridge = Object.create(null);
hostBridge.__sendRpc = function(id, method, jsonArgs) {
  parentPort.postMessage({ kind: 'rpc', id, method, jsonArgs });
};
hostBridge.__registerDispatch = function(fn) {
  dispatchFn = fn;
};

const ctx = vm.createContext(hostBridge, {
  name: 'sim-script-sandbox',
  codeGeneration: { strings: false, wasm: false },
});

const bootstrap = new vm.Script(\`
  (function() {
    'use strict';
    const send = __sendRpc;
    let nextId = 1;
    const pending = new Map();
    __registerDispatch(function(id, ok, jsonPayload) {
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      let payload;
      try { payload = jsonPayload ? JSON.parse(jsonPayload) : undefined; }
      catch (e) { entry.reject(new Error('Failed to parse RPC payload')); return; }
      if (ok) {
        entry.resolve(payload);
      } else {
        const err = new Error(payload && typeof payload.message === 'string' ? payload.message : 'RPC_FAILED');
        if (payload && typeof payload.code === 'string') err.code = payload.code;
        entry.reject(err);
      }
    });

    function call(method) {
      const args = [];
      for (let i = 1; i < arguments.length; i++) args.push(arguments[i]);
      return new Promise(function(resolve, reject) {
        const id = nextId++;
        pending.set(id, { resolve: resolve, reject: reject });
        try {
          send(id, method, JSON.stringify(args));
        } catch (err) {
          pending.delete(id);
          reject(err);
        }
      });
    }

    const methods = [
      'state', 'inventory', 'findBlocks', 'findEntities', 'findPlayer', 'blockAt',
      'localGrid', 'surroundings', 'recipes', 'containers', 'listSkills',
      'moveTo', 'move', 'moveToward', 'sneak', 'jump', 'look', 'follow', 'dig', 'place',
      'interact', 'till', 'plant', 'farm', 'equip', 'craft', 'enchant', 'anvil', 'useItem',
      'inspectContainer', 'withdraw', 'deposit', 'collectNearby',
      'fight', 'attack', 'tossTo', 'toss', 'drop', 'mount', 'dismount',
      'wait', 'lookAt', 'eat', 'smelt',
      'callSkill', 'log'
    ];
    const sim = Object.create(null);
    for (let i = 0; i < methods.length; i++) {
      const m = methods[i];
      sim[m] = function() {
        const a = [m];
        for (let j = 0; j < arguments.length; j++) a.push(arguments[j]);
        return call.apply(null, a);
      };
    }
    Object.freeze(sim);

    function formatLogArg(v) {
      if (typeof v === 'string') return v;
      if (v === undefined) return 'undefined';
      if (v === null) return 'null';
      if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
      if (v instanceof Error) return (v.name || 'Error') + ': ' + (v.message || '');
      try {
        const s = JSON.stringify(v);
        return s === undefined ? String(v) : s;
      } catch (_) {
        return String(v);
      }
    }
    function logFn() {
      const parts = [];
      for (let i = 0; i < arguments.length; i++) parts.push(formatLogArg(arguments[i]));
      const p = sim.log(parts.join(' '));
      if (p && typeof p.catch === 'function') p.catch(function() {});
      return p;
    }
    Object.freeze(logFn);
    const sandboxConsole = Object.freeze({
      log: logFn,
      info: logFn,
      warn: logFn,
      error: logFn,
    });
    Object.defineProperty(globalThis, 'log', {
      value: logFn,
      writable: false,
      configurable: false,
      enumerable: false,
    });
    Object.defineProperty(globalThis, 'console', {
      value: sandboxConsole,
      writable: false,
      configurable: false,
      enumerable: false,
    });

    return sim;
  })()
\`, { filename: 'sim-bootstrap.js' });

const simProxy = bootstrap.runInContext(ctx);
delete hostBridge.__sendRpc;
delete hostBridge.__registerDispatch;

parentPort.on('message', (msg) => {
  if (!msg || msg.kind !== 'rpc_reply' || typeof dispatchFn !== 'function') return;
  try {
    dispatchFn(msg.id, Boolean(msg.ok), String(msg.jsonPayload ?? 'null'));
  } catch (err) {
    parentPort.postMessage({
      kind: 'error',
      name: err && err.name ? String(err.name) : 'Error',
      message: err && err.message ? String(err.message) : String(err),
      stack: err && err.stack ? String(err.stack) : '',
    });
  }
});

(async () => {
  const wrapped = '(async function(sim, args) {\\n"use strict";\\n' + String(workerData.code || '') + '\\n})';
  let script;
  try {
    script = new vm.Script(wrapped, { filename: 'sim-script.js' });
  } catch (err) {
    parentPort.postMessage({
      kind: 'error',
      syntaxError: true,
      name: err && err.name ? String(err.name) : 'SyntaxError',
      message: err && err.message ? String(err.message) : String(err),
      stack: err && err.stack ? String(err.stack) : '',
    });
    return;
  }

  try {
    const entryFn = script.runInContext(ctx);
    const args = workerData.argsJson ? JSON.parse(workerData.argsJson) : {};
    const out = await entryFn(simProxy, args);
    let jsonResult = 'null';
    if (out !== undefined) {
      const encoded = JSON.stringify(out);
      jsonResult = encoded === undefined ? 'null' : encoded;
    }
    parentPort.postMessage({ kind: 'done', jsonResult });
  } catch (err) {
    parentPort.postMessage({
      kind: 'error',
      name: err && err.name ? String(err.name) : 'Error',
      message: err && err.message ? String(err.message) : String(err),
      code: err && typeof err.code === 'string' ? err.code : undefined,
      stack: err && err.stack ? String(err.stack) : '',
    });
  }
})();
`;

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(val)));
}

function clampNum(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function asFloorPoint(x: unknown, y: unknown, z: unknown, label = '坐标'): Point {
  if (typeof x !== 'number' || !Number.isFinite(x)
    || typeof y !== 'number' || !Number.isFinite(y)
    || typeof z !== 'number' || !Number.isFinite(z)) {
    throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', `${label} 必须是有限数值 (x, y, z) 或 {x, y, z}`);
  }
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function parsePointArgs(rawArgs: unknown[], startIdx: number, label = '坐标'): { point: Point; nextIdx: number } {
  const first = rawArgs[startIdx];
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    const obj = first as Record<string, unknown>;
    const src = obj.position && typeof obj.position === 'object' ? (obj.position as Record<string, unknown>) : obj;
    return { point: asFloorPoint(src.x, src.y, src.z, label), nextIdx: startIdx + 1 };
  }
  return {
    point: asFloorPoint(rawArgs[startIdx], rawArgs[startIdx + 1], rawArgs[startIdx + 2], label),
    nextIdx: startIdx + 3,
  };
}

function inventoryMap(snapshot: SnapshotLike | undefined): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of snapshot?.inventory ?? []) {
    if (!item?.name || !Number.isFinite(item.count) || item.count! <= 0) continue;
    counts[item.name] = (counts[item.name] ?? 0) + item.count!;
  }
  return counts;
}

function inventoryDeltaMap(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const delta: Record<string, number> = {};
  for (const key of keys) {
    const diff = (after[key] ?? 0) - (before[key] ?? 0);
    if (diff !== 0) delta[key] = diff;
  }
  return delta;
}

function chooseBestToolForBlock(blockName: string, inv: Record<string, number>): string | undefined {
  let family: 'pickaxe' | 'axe' | 'shovel' | undefined;
  if (
    blockName.includes('stone') || blockName.includes('_ore') || blockName.includes('deepslate')
    || blockName.includes('brick') || blockName.includes('terracotta') || blockName.includes('concrete')
    || blockName.includes('furnace') || blockName.includes('smoker') || blockName.includes('anvil')
    || ['netherrack', 'basalt', 'blackstone', 'obsidian', 'crying_obsidian', 'andesite', 'diorite', 'granite', 'tuff', 'calcite', 'sandstone', 'red_sandstone', 'quartz_block', 'prismarine', 'end_stone', 'coal_block', 'iron_block', 'gold_block', 'diamond_block', 'copper_block', 'raw_iron_block', 'raw_gold_block', 'raw_copper_block', 'ice', 'packed_ice', 'blue_ice'].includes(blockName)
  ) {
    family = 'pickaxe';
  } else if (
    blockName.includes('_log') || blockName.includes('_wood') || blockName.includes('_planks')
    || blockName.includes('_stem') || blockName.includes('_hyphae') || blockName.includes('_door')
    || blockName.includes('_fence') || blockName.includes('_sign')
    || ['crafting_table', 'chest', 'trapped_chest', 'barrel', 'bookshelf', 'lectern', 'loom', 'composter', 'jukebox', 'ladder', 'melon', 'pumpkin'].includes(blockName)
  ) {
    family = 'axe';
  } else if (
    blockName === 'dirt' || blockName === 'grass_block' || blockName === 'coarse_dirt'
    || blockName === 'rooted_dirt' || blockName === 'podzol' || blockName === 'mycelium'
    || blockName === 'mud' || blockName === 'sand' || blockName === 'red_sand'
    || blockName === 'gravel' || blockName === 'clay' || blockName === 'snow' || blockName === 'snow_block'
    || blockName === 'soul_sand' || blockName === 'soul_soil' || blockName === 'dirt_path' || blockName === 'farmland'
  ) {
    family = 'shovel';
  }
  if (!family) return undefined;
  for (const tier of TOOL_TIERS) {
    const candidate = `${tier}_${family}`;
    if ((inv[candidate] ?? 0) > 0) return candidate;
  }
  return undefined;
}

function extractErrorLine(stack: unknown): number | undefined {
  if (typeof stack !== 'string' || !stack) return undefined;
  const match = stack.match(/sim-script\.js:(\d+)(?::\d+)?/);
  if (!match) return undefined;
  const line = Number.parseInt(match[1]!, 10);
  return Number.isFinite(line) ? Math.max(1, line - SCRIPT_HEADER_LINES) : undefined;
}

export type ScriptValidationResult =
  | { ok: true }
  | {
      ok: false;
      code: 'SCRIPT_SYNTAX_ERROR' | 'SCRIPT_UNSAFE_PATTERN';
      message: string;
      errorLine?: number;
      hint?: string;
    };

function lineOfIndex(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'else', 'do', 'yield', 'await', 'new',
]);

function canStartRegex(out: string): boolean {
  let j = out.length - 1;
  while (j >= 0 && /\s/.test(out[j]!)) j--;
  if (j < 0) return true;
  const ch = out[j]!;
  if ('=([,;:?!&|^~+-*%{}<>'.includes(ch)) return true;
  if (/[a-zA-Z0-9_$]/.test(ch)) {
    let k = j;
    while (k >= 0 && /[a-zA-Z0-9_$]/.test(out[k]!)) k--;
    return REGEX_PREV_KEYWORDS.has(out.slice(k + 1, j + 1));
  }
  return false;
}

/**
 * Replace string/template text and comments with spaces while preserving exact line breaks
 * and code structure (including `${...}` expressions inside template literals).
 */
function maskJsStringsAndComments(code: string): string {
  const chars: string[] = [];
  let outStr = '';
  let i = 0;
  const len = code.length;
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;

  const push = (s: string) => {
    chars.push(s);
    outStr += s;
  };

  while (i < len) {
    const ch = code[i]!;
    const next = code[i + 1];

    // Single-line comment
    if (ch === '/' && next === '/') {
      push('  ');
      i += 2;
      while (i < len && code[i] !== '\n') {
        push(' ');
        i++;
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      push('  ');
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) {
        push(code[i] === '\n' ? '\n' : ' ');
        i++;
      }
      if (i < len) {
        push('  ');
        i += 2;
      }
      continue;
    }

    // String literal ('...' or "...")
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      push(quote);
      i++;
      while (i < len) {
        const c = code[i]!;
        i++;
        if (c === '\\' && i < len) {
          push(' ');
          push(code[i] === '\n' ? '\n' : ' ');
          i++;
        } else if (c === quote) {
          push(quote);
          break;
        } else {
          push(c === '\n' ? '\n' : ' ');
        }
      }
      continue;
    }

    // Template literal (`...`) or resuming template after closing `}` of `${...}`
    if (ch === '`' || (ch === '}' && templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === braceDepth)) {
      if (ch === '}') {
        templateBraceDepths.pop();
        push('}');
      } else {
        push('`');
      }
      i++;
      while (i < len) {
        const c = code[i]!;
        if (c === '\\' && i + 1 < len) {
          push(' ');
          push(code[i + 1] === '\n' ? '\n' : ' ');
          i += 2;
        } else if (c === '$' && code[i + 1] === '{') {
          templateBraceDepths.push(braceDepth);
          push('${');
          i += 2;
          break;
        } else if (c === '`') {
          push('`');
          i++;
          break;
        } else {
          push(c === '\n' ? '\n' : ' ');
          i++;
        }
      }
      continue;
    }

    // Regex literal
    if (ch === '/' && canStartRegex(outStr)) {
      push('/');
      i++;
      let inClass = false;
      while (i < len) {
        const c = code[i]!;
        i++;
        if (c === '\\' && i < len) {
          push(' ');
          push(code[i] === '\n' ? '\n' : ' ');
          i++;
        } else if (c === '[') {
          inClass = true;
          push(' ');
        } else if (c === ']' && inClass) {
          inClass = false;
          push(' ');
        } else if (c === '/' && !inClass) {
          push('/');
          break;
        } else if (c === '\n') {
          push('\n');
          break;
        } else {
          push(' ');
        }
      }
      continue;
    }

    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);

    push(ch);
    i++;
  }
  return chars.join('');
}

function findMatchingClose(text: string, openIdx: number, openChar: '(' | '{', closeChar: ')' | '}'): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingOpenParen(text: string, closeIdx: number): number {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const ch = text[i]!;
    if (ch === ')') depth++;
    else if (ch === '(') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function prevWordBefore(text: string, idx: number): string {
  let j = idx;
  while (j >= 0 && /\s/.test(text[j]!)) j--;
  if (j < 0 || !/[a-zA-Z0-9_$]/.test(text[j]!)) return '';
  let k = j;
  while (k >= 0 && /[a-zA-Z0-9_$]/.test(text[k]!)) k--;
  return text.slice(k + 1, j + 1);
}

const CONTINUATION_KEYWORDS = new Set([
  'await', 'return', 'throw', 'yield', 'case', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'new',
]);

function isBareStatementStart(masked: string, idx: number): boolean {
  let prevEnd = idx - 1;
  let sawNewline = false;
  while (prevEnd >= 0 && /\s/.test(masked[prevEnd]!)) {
    if (masked[prevEnd] === '\n') sawNewline = true;
    prevEnd--;
  }
  if (prevEnd < 0) return true;

  const ch = masked[prevEnd]!;
  if (ch === ';' || ch === '{' || ch === '}') return true;

  if (ch === ')') {
    const openIdx = findMatchingOpenParen(masked, prevEnd);
    if (openIdx >= 0) {
      const kw = prevWordBefore(masked, openIdx - 1);
      if (kw === 'if' || kw === 'for' || kw === 'while') return true;
    }
    return sawNewline;
  }

  if (/[a-zA-Z0-9_$]/.test(ch)) {
    const kw = prevWordBefore(masked, prevEnd);
    if (kw === 'else' || kw === 'do') return true;
    if (CONTINUATION_KEYWORDS.has(kw)) return false;
    return sawNewline;
  }

  if (!sawNewline) return false;

  // Across a newline: `++` / `--` end the previous statement; other operators continue it.
  if ((ch === '+' && masked[prevEnd - 1] === '+') || (ch === '-' && masked[prevEnd - 1] === '-')) {
    return true;
  }
  if ('=([,?:+-*/%&|^!~<>'.includes(ch)) return false;
  return true;
}

export function validateScriptCode(code: string): ScriptValidationResult {
  const userLineCount = Math.max(1, code.split('\n').length);
  const wrapped = `(async function(sim, args) {\n"use strict";\n${code}\n})`;
  try {
    new vm.Script(wrapped, { filename: 'sim-script.js' });
  } catch (err) {
    const rawLine = extractErrorLine(err instanceof Error ? err.stack : undefined);
    const errorLine = rawLine !== undefined ? Math.min(userLineCount, Math.max(1, rawLine)) : undefined;
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: 'SCRIPT_SYNTAX_ERROR',
      message,
      ...(errorLine !== undefined ? { errorLine } : {}),
    };
  }

  const masked = maskJsStringsAndComments(code);

  // 1) Check misusing sim.inventory() as an Array (.find/.filter/.map/.some/.forEach)
  const directInvArrayRe = /(?:\(\s*)?(?:await\s+)?\bsim\s*\.\s*inventory\s*\(\s*\)\s*\)?\s*\.\s*(find|filter|map|some|forEach)\s*\(/g;
  const directInvMatch = directInvArrayRe.exec(masked);
  if (directInvMatch) {
    const method = directInvMatch[1]!;
    const errorLine = lineOfIndex(masked, directInvMatch.index);
    return {
      ok: false,
      code: 'SCRIPT_UNSAFE_PATTERN',
      errorLine,
      message: `sim.inventory() 返回 { 物品名: 数量 } 对象（非数组），不能调用 .${method}()；请改用 inv['物品名'] || 0 或 Object.entries(inv)`,
      hint: 'sim.inventory() 返回 { 物品名: 数量 } 对象（如 inv.oak_log || 0），不是数组；如需遍历请用 Object.entries(inv)',
    };
  }

  const invAssignRe = /(?:(?:const|let|var)\s+|(?<![=!<>.\w$]))([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=(?!=)\s*(?:await\s+)?sim\s*\.\s*inventory\s*\(\s*\)/g;
  for (const m of masked.matchAll(invAssignRe)) {
    const varName = m[1];
    if (!varName) continue;
    const afterStart = (m.index ?? 0) + m[0].length;
    const tail = masked.slice(afterStart);
    const useRe = new RegExp(`(?<![.\\w$])${varName}\\s*\\.\\s*(find|filter|map|some|forEach)\\s*\\(`);
    const useMatch = useRe.exec(tail);
    if (useMatch) {
      const method = useMatch[1]!;
      const errorLine = lineOfIndex(masked, afterStart + useMatch.index);
      return {
        ok: false,
        code: 'SCRIPT_UNSAFE_PATTERN',
        errorLine,
        message: `变量 ${varName} 来自 sim.inventory()，它是 { 物品名: 数量 } 对象（非数组），不能调用 .${method}()；请改用 ${varName}['物品名'] || 0 或 Object.entries(${varName})`,
        hint: 'sim.inventory() 返回 { 物品名: 数量 } 对象（如 inv.oak_log || 0），不是数组；如需遍历请用 Object.entries(inv)',
      };
    }
  }

  // 2) Check explicit infinite loop (while (true) / while (1) / for (;;)) without any await in body
  const infLoopRe = /\b(?:while\s*\(\s*(?:true|1)\s*\)|for\s*\(\s*;\s*;\s*\))/g;
  for (const m of masked.matchAll(infLoopRe)) {
    const startIdx = m.index ?? 0;
    let bodyStart = startIdx + m[0].length;
    while (bodyStart < masked.length && /\s/.test(masked[bodyStart]!)) bodyStart++;
    let body = '';
    if (masked[bodyStart] === '{') {
      const closeIdx = findMatchingClose(masked, bodyStart, '{', '}');
      body = closeIdx >= 0 ? masked.slice(bodyStart, closeIdx + 1) : masked.slice(bodyStart);
    } else {
      const semi = masked.indexOf(';', bodyStart);
      const nl = masked.indexOf('\n', bodyStart);
      const end = semi >= 0 && (nl < 0 || semi < nl) ? semi : (nl >= 0 ? nl : masked.length);
      body = masked.slice(bodyStart, end);
    }
    if (!/\bawait\b/.test(body)) {
      const errorLine = lineOfIndex(masked, startIdx);
      return {
        ok: false,
        code: 'SCRIPT_UNSAFE_PATTERN',
        errorLine,
        message: '检测到不包含 await 的无限循环 (while(true)/for(;;))，会触发同步死循环超时；请在循环体内加入 await sim.* 调用并设置明确退出条件',
        hint: '无限循环必须包含 await sim.*（如 await sim.wait(200) 或动作调用）及 break 退出条件',
      };
    }
  }

  // 3) Check bare statement calls to sim.<method>(...) missing await
  const simCallRe = /(?<![.\w$])sim\s*\.\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g;
  for (const m of masked.matchAll(simCallRe)) {
    const callIdx = m.index ?? 0;
    const method = m[1]!;
    if (method === 'log') continue;
    if (!isBareStatementStart(masked, callIdx)) continue;
    const openParenIdx = callIdx + m[0].length - 1;
    const closeParenIdx = findMatchingClose(masked, openParenIdx, '(', ')');
    if (closeParenIdx >= 0) {
      const after = masked.slice(closeParenIdx + 1);
      if (/^\s*\.\s*(?:then|catch|finally)\b/.test(after)) continue;
    }
    const errorLine = lineOfIndex(masked, callIdx);
    return {
      ok: false,
      code: 'SCRIPT_UNSAFE_PATTERN',
      errorLine,
      message: `调用 sim.${method}(...) 遗漏了 await；裸异步语句不会等待动作完成，请改为 await sim.${method}(...)`,
      hint: `所有 sim.* 方法均为异步 Promise，单独调用时必须加 await（例如 await sim.${method}(...)）`,
    };
  }

  return { ok: true };
}

function safeJsonTruncate(value: unknown, maxBytes = 8192): unknown {
  if (value === undefined) return null;
  try {
    const encoded = JSON.stringify(value);
    if (encoded.length <= maxBytes) return value;
    return { truncated: true, preview: encoded.slice(0, maxBytes) };
  } catch {
    return String(value);
  }
}

function safeLocalGrid(ctx: SkillContext): unknown {
  try {
    return ctx.query({ type: 'inspect_local_grid', radius: 3, yDown: 2, yUp: 2 });
  } catch {
    return undefined;
  }
}

type SandboxSharedState = {
  opsExecuted: number;
  maxOps: number;
  queriesExecuted: number;
  maxQueries: number;
  deadlineMs: number;
  logs: string[];
  scriptPickupTotals: Record<string, number>;
  pendingActionRef: { current: Promise<unknown> | null };
};

export type ExecuteSandboxedScriptOptions = {
  learnedSkills?: LearnedSkillStore;
  callStack?: string[];
  callDepth?: number;
  sharedState?: SandboxSharedState;
};

export async function executeSandboxedScript(
  params: RunScriptParams,
  ctx: SkillContext,
  options?: ExecuteSandboxedScriptOptions,
): Promise<SkillRunResult> {
  ctx.check();

  const isTopLevel = !options?.sharedState;
  const learnedSkills = options?.learnedSkills;
  const callStack = options?.callStack ?? [];
  const callDepth = options?.callDepth ?? 0;

  const remainingDeadlineMs = ctx.deadline !== undefined ? Math.max(200, ctx.deadline - Date.now()) : params.timeoutMs;
  const topTimeoutMs = Math.min(params.timeoutMs, remainingDeadlineMs);
  const shared: SandboxSharedState = options?.sharedState ?? {
    opsExecuted: 0,
    maxOps: params.maxOps,
    queriesExecuted: 0,
    maxQueries: MAX_QUERIES,
    deadlineMs: Date.now() + topTimeoutMs,
    logs: [],
    scriptPickupTotals: {},
    pendingActionRef: { current: null },
  };

  // Static pre-check BEFORE launching Worker or issuing any game query/action.
  const validation = validateScriptCode(params.code);
  if (!validation.ok) {
    return {
      status: shared.opsExecuted > 0 ? 'partial' : 'failed',
      output: {
        ok: false,
        errorLine: validation.errorLine ?? null,
        errorMessage: validation.message,
        apiHint: validation.hint ? `${validation.hint} | ${SANDBOX_API_HINT}` : SANDBOX_API_HINT,
        opsExecuted: shared.opsExecuted,
        queriesExecuted: shared.queriesExecuted,
        logs: shared.logs,
        inventoryDelta: {},
      },
      error: {
        code: validation.code,
        message: validation.errorLine ? `第 ${validation.errorLine} 行: ${validation.message}` : validation.message,
      },
    };
  }

  let initialInv: Record<string, number> = {};
  if (isTopLevel) {
    const initialSnap = ctx.query<SnapshotLike>({ type: 'snapshot', radius: 16 });
    if (initialSnap.version && initialSnap.version !== '1.21.1') {
      throw new SkillRunError('UNSUPPORTED_VERSION', '沙箱脚本目前仅适配 1.21.1');
    }
    initialInv = inventoryMap(initialSnap);
  }

  let worker: Worker | null = null;
  let settled = false;
  let inFlightRpc = false;
  let syncTimer: ReturnType<typeof setTimeout> | undefined;
  let wallTimer: ReturnType<typeof setTimeout> | undefined;
  const forcedStopRef: { current: { code: string; message: string; isCancel?: boolean } | null } = { current: null };

  const trackQuery = <T = unknown>(q: unknown): T => {
    ctx.check();
    if (shared.queriesExecuted >= shared.maxQueries) {
      throw new SkillRunError('SCRIPT_QUERY_LIMIT', `脚本查询次数达到上限 (${shared.maxQueries})`);
    }
    shared.queriesExecuted++;
    return ctx.query<T>(q);
  };

  const trackExecute = async (action: Parameters<SkillContext['execute']>[0], execOptions?: { timeoutMs?: number }) => {
    ctx.check();
    if (shared.opsExecuted >= shared.maxOps) {
      throw new SkillRunError('SCRIPT_OP_LIMIT', `脚本动作次数已达本轮上限 (${shared.maxOps})`);
    }
    shared.opsExecuted++;
    const p = ctx.execute(action, execOptions);
    shared.pendingActionRef.current = p;
    try {
      return await p;
    } finally {
      if (shared.pendingActionRef.current === p) shared.pendingActionRef.current = null;
    }
  };

  const inspectRef = (pos: Point, label = '目标方块') => {
    const res = trackQuery<{ known?: boolean; name?: string; ref?: string; properties?: Record<string, unknown>; reason?: string }>({
      type: 'inspect_block',
      position: pos,
    });
    if (!res.known || !res.ref) {
      throw new SkillRunError('BLOCK_NOT_OBSERVED', `${label} (${pos.x},${pos.y},${pos.z}) 未观察到或不可操作: ${res.reason ?? 'UNKNOWN'}`);
    }
    return res as { known: true; name: string; ref: string; properties?: Record<string, unknown> };
  };

  const inspectBlockOptional = (pos: Point) => {
    try {
      const res = trackQuery<{ known?: boolean; name?: string; ref?: string; properties?: Record<string, unknown>; reason?: string }>({
        type: 'inspect_block',
        position: pos,
      });
      return res?.known && typeof res.name === 'string'
        ? (res as { known: true; name: string; ref?: string; properties?: Record<string, unknown> })
        : null;
    } catch {
      return null;
    }
  };

  const findInventoryItemRef = (
    itemName: string,
    opts?: { preferUnenchanted?: boolean; excludeRef?: string },
  ) => {
    const candidates: Array<{ itemRef: string; name: string; count: number; enchants: unknown[] }> = [];
    for (const page of [
      { offset: 0, limit: 16 },
      { offset: 16, limit: 16 },
      { offset: 32, limit: 4 },
    ]) {
      const inv = trackQuery<{
        items?: Array<{ itemRef?: string; name?: string; count?: number; enchants?: unknown[] }>;
      }>({
        type: 'observe_inventory',
        offset: page.offset,
        limit: page.limit,
      });
      for (const entry of inv.items ?? []) {
        if (!entry?.itemRef || entry.name !== itemName || entry.itemRef === opts?.excludeRef) continue;
        candidates.push({
          itemRef: entry.itemRef,
          name: entry.name,
          count: entry.count ?? 1,
          enchants: Array.isArray(entry.enchants) ? entry.enchants : [],
        });
      }
    }
    if (candidates.length === 0) {
      throw new SkillRunError('ITEM_NOT_FOUND', `背包中未找到 ${itemName}`);
    }
    if (opts?.preferUnenchanted) {
      const clean = candidates.find(entry => entry.enchants.length === 0);
      if (clean) return clean;
    }
    return candidates[0]!;
  };

  const handleRpc = async (method: string, rawArgs: unknown[]): Promise<unknown> => {
    switch (method) {
      case 'state': {
        const opts = (rawArgs[0] && typeof rawArgs[0] === 'object' ? rawArgs[0] : {}) as Record<string, unknown>;
        const radius = clampInt(opts.radius, 4, 32, 32);
        const s = trackQuery<SnapshotLike & {
          velocity?: Point | null;
          onGround?: boolean | null;
          entities?: Array<{
            ref?: string;
            type?: string;
            name?: string;
            username?: string;
            position?: Point;
          }>;
        }>({ type: 'snapshot', radius });
        const pos = s.position ?? { x: 0, y: 0, z: 0 };
        const entities = ((s.entities ?? []) as Array<{
          ref?: string;
          type?: string;
          name?: string;
          username?: string;
          position?: Point;
        }>)
          .filter(e => e && e.position)
          .map(e => {
            const p = e.position!;
            const isPlayerEntity = e.type === 'player' || Boolean(e.username);
            const entityKind = isPlayerEntity ? 'player' : e.name === 'item' ? 'item' : e.type === 'mob' || e.type === 'hostile' ? 'mob' : 'other';
            return {
              ref: e.ref ?? null,
              kind: entityKind,
              entityKind,
              type: e.type ?? entityKind,
              name: isPlayerEntity ? (e.username ?? e.name ?? 'player') : (e.name ?? 'unknown'),
              ...(e.username ? { username: e.username } : {}),
              position: { x: p.x, y: p.y, z: p.z },
              dist: Number(Math.hypot(p.x - pos.x, p.y - pos.y, p.z - pos.z).toFixed(2)),
            };
          });
        return {
          position: pos,
          floored: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
          velocity: s.velocity ?? null,
          onGround: s.onGround ?? null,
          health: s.health ?? null,
          food: s.food ?? null,
          oxygenLevel: s.oxygenLevel ?? null,
          dimension: s.dimension ?? null,
          heldItem: s.heldItem?.name ?? null,
          equipment: s.equipment ?? [],
          feetBlock: s.feetBlock ?? null,
          headBlock: s.headBlock ?? null,
          inWater: Boolean(s.inWater),
          inLava: Boolean(s.inLava),
          windowOpen: Boolean(s.window?.open),
          entities,
        };
      }
      case 'findPlayer': {
        const requestedName = typeof rawArgs[0] === 'string' && rawArgs[0].trim() ? rawArgs[0].trim() : undefined;
        const s = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 32 });
        const origin = s.position ?? { x: 0, y: 0, z: 0 };
        const players = (s.entities ?? [])
          .filter(e => e.username && e.position && e.ref)
          .filter(e => !requestedName || e.username!.toLowerCase() === requestedName.toLowerCase())
          .map(e => {
            const p = e.position!;
            const dx = p.x - origin.x;
            const dy = p.y - origin.y;
            const dz = p.z - origin.z;
            const horizontalDistance = Math.hypot(dx, dz);
            return {
              ref: e.ref!,
              username: e.username!,
              name: e.username!,
              position: { x: p.x, y: p.y, z: p.z },
              distance: Number(Math.hypot(dx, dy, dz).toFixed(2)),
              horizontalDistance: Number(horizontalDistance.toFixed(2)),
              dy: Number(dy.toFixed(2)),
              yawToPlayer: Number(Math.atan2(-dx, -dz).toFixed(4)),
              pitchToPlayer: Number(Math.atan2(dy, Math.max(0.001, horizontalDistance)).toFixed(4)),
            };
          })
          .sort((a, b) => a.distance - b.distance);
        return players[0] ?? null;
      }
      case 'inventory': {
        const s = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        return inventoryMap(s);
      }
      case 'findBlocks': {
        const rawNames = rawArgs[0];
        const names = (Array.isArray(rawNames) ? rawNames : typeof rawNames === 'string' ? [rawNames] : [])
          .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
          .slice(0, 12);
        if (names.length === 0) throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'findBlocks 需要至少一个方块名');
        const opts = (rawArgs[1] && typeof rawArgs[1] === 'object' ? rawArgs[1] : {}) as Record<string, unknown>;
        const radius = clampInt(opts.radius, 1, 32, 16);
        const limit = clampInt(opts.limit, 1, 32, 16);
        const exposedOnly = opts.exposedOnly === true;
        const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        const origin = snap.position ?? { x: 0, y: 0, z: 0 };
        const res = trackQuery<{ blocks?: Array<{ name?: string; position?: Point }> }>({
          type: 'find_blocks',
          names,
          radius,
          limit,
          exposedOnly,
        });
        return (res.blocks ?? [])
          .filter(b => b.position && b.name)
          .map(b => {
            const p = b.position!;
            return {
              name: b.name!,
              x: p.x,
              y: p.y,
              z: p.z,
              position: { x: p.x, y: p.y, z: p.z },
              dist: Number(Math.hypot(p.x - origin.x, p.y - origin.y, p.z - origin.z).toFixed(2)),
            };
          })
          .sort((a, b) => a.dist - b.dist);
      }
      case 'findEntities': {
        const opts = (rawArgs[0] && typeof rawArgs[0] === 'object' ? rawArgs[0] : {}) as Record<string, unknown>;
        const radius = clampInt(opts.radius, 1, 16, 16);
        const limit = clampInt(opts.limit, 1, 16, 12);
        const kind = typeof opts.kind === 'string' && ['player', 'item', 'mob', 'other'].includes(opts.kind) ? opts.kind : undefined;
        const itemName = typeof opts.itemName === 'string' && opts.itemName.trim() ? opts.itemName.trim() : undefined;
        const entityName = typeof opts.name === 'string' && opts.name.trim() ? opts.name.trim() : undefined;
        const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        const origin = snap.position ?? { x: 0, y: 0, z: 0 };
        const res = trackQuery<{
          targets?: Array<{
            ref?: string;
            entityKind?: string;
            username?: string;
            name?: string;
            position?: Point;
            droppedItem?: { known?: boolean; name?: string; count?: number };
          }>;
        }>({
          type: 'observe_targets',
          entities: true,
          radius,
          limit,
          ...(kind ? { entityKinds: [kind] } : {}),
          ...(itemName ? { itemNames: [itemName] } : {}),
          ...(entityName ? { entityNames: [entityName] } : {}),
        });
        return (res.targets ?? [])
          .filter(t => t.position && t.ref)
          .map(t => {
            const p = t.position!;
            return {
              ref: t.ref!,
              kind: t.entityKind ?? 'other',
              name: t.username ?? t.droppedItem?.name ?? t.name ?? 'unknown',
              ...(t.droppedItem ? { itemName: t.droppedItem.name, count: t.droppedItem.count } : {}),
              x: p.x,
              y: p.y,
              z: p.z,
              position: { x: p.x, y: p.y, z: p.z },
              dist: Number(Math.hypot(p.x - origin.x, p.y - origin.y, p.z - origin.z).toFixed(2)),
            };
          })
          .sort((a, b) => a.dist - b.dist);
      }
      case 'blockAt': {
        const { point: pos } = parsePointArgs(rawArgs, 0, 'blockAt');
        try {
          const b = trackQuery<{ known?: boolean; name?: string; properties?: Record<string, unknown> }>({
            type: 'inspect_block',
            position: pos,
          });
          return {
            name: b.known ? (b.name ?? 'unknown') : 'unloaded',
            loaded: Boolean(b.known),
            x: pos.x,
            y: pos.y,
            z: pos.z,
            properties: b.properties ?? {},
          };
        } catch (err) {
          if (err instanceof SkillRunError && err.code === 'SCRIPT_QUERY_LIMIT') throw err;
          return { name: 'unloaded', loaded: false, x: pos.x, y: pos.y, z: pos.z, properties: {} };
        }
      }
      case 'localGrid': {
        const opts = (rawArgs[0] && typeof rawArgs[0] === 'object' ? rawArgs[0] : {}) as Record<string, unknown>;
        const center = opts.center && typeof opts.center === 'object'
          ? asFloorPoint((opts.center as any).x, (opts.center as any).y, (opts.center as any).z, 'center')
          : undefined;
        const focusPoint = opts.focus && typeof opts.focus === 'object'
          ? asFloorPoint((opts.focus as any).x, (opts.focus as any).y, (opts.focus as any).z, 'focus')
          : undefined;
        return trackQuery({
          type: 'inspect_local_grid',
          radius: clampInt(opts.radius, 1, 6, 3),
          yDown: clampInt(opts.yDown, 1, 4, 2),
          yUp: clampInt(opts.yUp, 1, 4, 2),
          ...(center ? { center } : {}),
          ...(focusPoint ? { focusPoint } : {}),
        });
      }
      case 'surroundings': {
        const opts = (rawArgs[0] && typeof rawArgs[0] === 'object' ? rawArgs[0] : {}) as Record<string, unknown>;
        const focus = typeof opts.focus === 'string' && ['all', 'structures', 'terrain'].includes(opts.focus) ? opts.focus : 'all';
        return trackQuery({
          type: 'scan_surroundings',
          radius: clampInt(opts.radius, 4, 32, 16),
          verticalDown: clampInt(opts.verticalDown, 1, 16, 5),
          verticalUp: clampInt(opts.verticalUp, 2, 24, 12),
          maxStructures: clampInt(opts.maxStructures, 1, 12, 6),
          focus,
        });
      }
      case 'recipes': {
        const item = typeof rawArgs[0] === 'string' ? rawArgs[0].trim() : '';
        if (!item) throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'recipes 需要物品名');
        const opts = (rawArgs[1] && typeof rawArgs[1] === 'object' ? rawArgs[1] : {}) as Record<string, unknown>;
        const count = clampInt(opts.count, 1, 64, 1);
        const withTable = opts.withTable === true;
        return trackQuery({
          type: 'crafting_options',
          goals: [{ item, count }],
          mode: 'additional',
          facilities: withTable ? ['crafting_table'] : [],
          includeDependencies: true,
        });
      }
      case 'moveTo': {
        const { point: pos, nextIdx } = parsePointArgs(rawArgs, 0, 'moveTo');
        const opts = (rawArgs[nextIdx] && typeof rawArgs[nextIdx] === 'object' ? rawArgs[nextIdx] : {}) as Record<string, unknown>;
        const range = clampNum(opts.range, 0, 8, 1);
        const timeoutMs = clampInt(opts.timeoutMs, 1000, 45_000, 25_000);
        const reg = trackQuery<{ target?: { ref?: string } }>({ type: 'register_position', position: pos });
        if (!reg.target?.ref) throw new SkillRunError('POSITION_NOT_OBSERVED', `坐标 (${pos.x},${pos.y},${pos.z}) 未在已加载区块内`);
        await trackExecute({ type: 'operate', operation: { type: 'navigate', targetRef: reg.target.ref, range } }, { timeoutMs });
        const after = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        return { arrived: true, position: after.position ?? pos };
      }
      case 'dig': {
        const { point: pos, nextIdx } = parsePointArgs(rawArgs, 0, 'dig');
        const opts = (rawArgs[nextIdx] && typeof rawArgs[nextIdx] === 'object' ? rawArgs[nextIdx] : {}) as Record<string, unknown>;
        let block = inspectRef(pos, 'dig');
        if (block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air') {
          return {
            dug: null,
            skipped: true,
            reason: 'ALREADY_AIR',
            x: pos.x,
            y: pos.y,
            z: pos.z,
            collected: {},
          };
        }
        if (opts.autoTool !== false) {
          const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
          const best = chooseBestToolForBlock(block.name, inventoryMap(snap));
          if (best && snap.heldItem?.name !== best) {
            await trackExecute({ type: 'operate', operation: { type: 'equip', item: best, destination: 'hand' } });
            block = inspectRef(pos, 'dig');
          }
        }
        const res = await trackExecute({ type: 'operate', operation: { type: 'dig', targetRef: block.ref } });
        return {
          dug: block.name,
          x: pos.x,
          y: pos.y,
          z: pos.z,
          collected: (res.data as any)?.collection?.items ?? {},
        };
      }
      case 'place': {
        const item = typeof rawArgs[0] === 'string' ? rawArgs[0].trim() : '';
        if (!item) throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'place 需要物品名 item');
        const { point: pos, nextIdx } = parsePointArgs(rawArgs, 1, 'place');
        const faceRaw = rawArgs[nextIdx];
        let face: 'up' | 'down' | 'north' | 'south' | 'east' | 'west' = 'up';
        let optsIdx = nextIdx + 1;
        if (typeof faceRaw === 'string' && FACES.has(faceRaw)) {
          face = faceRaw as typeof face;
        } else if (faceRaw && typeof faceRaw === 'object' && !Array.isArray(faceRaw)) {
          optsIdx = nextIdx;
        }
        const opts = (rawArgs[optsIdx] && typeof rawArgs[optsIdx] === 'object' && !Array.isArray(rawArgs[optsIdx])
          ? rawArgs[optsIdx]
          : {}) as Record<string, unknown>;
        const half = opts.half === 'top' || opts.half === 'bottom' ? opts.half : undefined;
        const sneak = typeof opts.sneak === 'boolean' ? opts.sneak : undefined;
        const lookYaw = typeof opts.lookYaw === 'number' && Number.isFinite(opts.lookYaw)
          ? clampNum(opts.lookYaw, -Math.PI * 2, Math.PI * 2, 0)
          : undefined;
        const lookPitch = typeof opts.lookPitch === 'number' && Number.isFinite(opts.lookPitch)
          ? clampNum(opts.lookPitch, -Math.PI / 2, Math.PI / 2, 0)
          : undefined;
        const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        let refBlock = inspectRef(pos, 'place 基准方块');
        if (refBlock.name === 'air' || refBlock.name === 'cave_air' || refBlock.name === 'void_air') {
          throw new SkillRunError(
            'INVALID_PLACE_REFERENCE',
            `sim.place 参考坐标 (${pos.x},${pos.y},${pos.z}) 当前是空气(${refBlock.name})，不能作为支撑面；若想把方块放到 (${pos.x},${pos.y},${pos.z})，请传下方支撑块 sim.place('${item}', ${pos.x}, ${pos.y - 1}, ${pos.z}, 'up')`,
          );
        }
        if (snap.heldItem?.name !== item) {
          await trackExecute({ type: 'operate', operation: { type: 'equip', item, destination: 'hand' } });
          refBlock = inspectRef(pos, 'place 基准方块');
        }

        // If the destination cell is occupied ONLY by the bot itself (never other entities/players)
        // and we have at least 2 ops remaining (1 for step-aside + 1 for place), attempt a bounded step-aside.
        const [fx, fy, fz] = FACE_VECTORS[face];
        const dest: Point = { x: pos.x + fx, y: pos.y + fy, z: pos.z + fz };
        const botPos = snap.position;
        const isEntityOccupyingDest = (entityPos: Point | undefined): boolean => {
          if (!entityPos) return false;
          return Math.abs(entityPos.x - (dest.x + 0.5)) < 0.8
            && Math.abs(entityPos.z - (dest.z + 0.5)) < 0.8
            && entityPos.y < dest.y + 1
            && entityPos.y + 2 > dest.y;
        };
        const selfOccupying = isEntityOccupyingDest(botPos);
        const otherOccupying = (snap.entities ?? []).some(e =>
          e
          && e.entityKind !== 'item'
          && e.name !== 'item'
          && e.name !== 'experience_orb'
          && isEntityOccupyingDest(e.position),
        );

        if (selfOccupying && !otherOccupying && shared.maxOps - shared.opsExecuted >= 2 && botPos) {
          const blockCache = new Map<string, { known?: boolean; name?: string }>();
          const peekBlock = (bx: number, by: number, bz: number): { known?: boolean; name?: string } => {
            const key = `${bx},${by},${bz}`;
            const cached = blockCache.get(key);
            if (cached) return cached;
            if (shared.queriesExecuted >= shared.maxQueries - 4) {
              return { known: false };
            }
            const res = trackQuery<{ known?: boolean; name?: string }>({
              type: 'inspect_block',
              position: { x: bx, y: by, z: bz },
            });
            blockCache.set(key, res);
            return res;
          };

          const destBlock = peekBlock(dest.x, dest.y, dest.z);
          if (destBlock.known && typeof destBlock.name === 'string' && PLACE_REPLACEABLE_BLOCKS.has(destBlock.name)) {
            const baseY = Math.floor(botPos.y);
            let stepAsideTarget: Point | undefined;
            for (const [dx, dy, dz] of PLACE_STEP_ASIDE_OFFSETS) {
              const cx = dest.x + dx;
              const cy = baseY + dy;
              const cz = dest.z + dz;
              if (cx === dest.x && cz === dest.z && cy >= dest.y - 1 && cy <= dest.y) continue;
              const distToDest = Math.hypot(cx - dest.x, cy - dest.y, cz - dest.z);
              if (distToDest > 3.5) continue;
              const eyeDistToRef = Math.hypot(cx - pos.x, (cy + 1.62) - (pos.y + 0.5), cz - pos.z);
              if (eyeDistToRef > 4.5) continue;
              const floor = peekBlock(cx, cy - 1, cz);
              if (!floor.known || !floor.name || PLACE_UNSAFE_FLOOR_BLOCKS.has(floor.name) || PLACE_PASSABLE_BLOCKS.has(floor.name)) {
                continue;
              }
              const feet = peekBlock(cx, cy, cz);
              if (!feet.known || !feet.name || !PLACE_PASSABLE_BLOCKS.has(feet.name)) continue;
              const head = peekBlock(cx, cy + 1, cz);
              if (!head.known || !head.name || !PLACE_PASSABLE_BLOCKS.has(head.name)) continue;
              stepAsideTarget = { x: cx, y: cy, z: cz };
              break;
            }

            if (stepAsideTarget) {
              ctx.check();
              try {
                const reg = trackQuery<{ target?: { ref?: string } }>({
                  type: 'register_position',
                  position: stepAsideTarget,
                });
                if (reg.target?.ref) {
                  await trackExecute(
                    { type: 'operate', operation: { type: 'navigate', targetRef: reg.target.ref, range: 0 } },
                    { timeoutMs: 5_000 },
                  );
                  refBlock = inspectRef(pos, 'place 基准方块');
                }
              } catch (err) {
                if (
                  ctx.signal.aborted
                  || (err instanceof SkillRunError && ['CANCELLED', 'DEADLINE_EXCEEDED', 'SCRIPT_OP_LIMIT', 'SCRIPT_QUERY_LIMIT'].includes(err.code))
                ) {
                  throw err;
                }
                // Step-aside failed (e.g. unreachable/5s timeout): fall through so place throws the clear original error.
              }
            }
          }
        }

        await trackExecute({
          type: 'operate',
          operation: {
            type: 'place',
            targetRef: refBlock.ref,
            item,
            face,
            ...(half !== undefined ? { half } : {}),
            ...(sneak !== undefined ? { sneak } : {}),
            ...(lookYaw !== undefined ? { lookYaw } : {}),
            ...(lookPitch !== undefined ? { lookPitch } : {}),
          },
        });
        return {
          placed: item,
          reference: pos,
          face,
          ...(half !== undefined ? { half } : {}),
          ...(sneak !== undefined ? { sneak } : {}),
        };
      }
      case 'lookAt': {
        const { point: pos } = parsePointArgs(rawArgs, 0, 'lookAt');
        const reg = trackQuery<{ target?: { ref?: string } }>({ type: 'register_position', position: pos });
        if (!reg.target?.ref) {
          throw new SkillRunError('POSITION_NOT_OBSERVED', `坐标 (${pos.x},${pos.y},${pos.z}) 未在已加载区块内`);
        }
        await trackExecute({ type: 'operate', operation: { type: 'look_at', targetRef: reg.target.ref } });
        return { lookedAt: pos };
      }
      case 'eat': {
        const requestedItem = typeof rawArgs[0] === 'string' && rawArgs[0].trim() ? rawArgs[0].trim() : undefined;
        const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        const inv = inventoryMap(snap);
        let foodItem: string | undefined;
        if (requestedItem) {
          if ((inv[requestedItem] ?? 0) <= 0) {
            throw new SkillRunError('FOOD_NOT_FOUND', `背包中没有指定食物 ${requestedItem}`);
          }
          foodItem = requestedItem;
        } else {
          foodItem = COMMON_FOODS.find(name => (inv[name] ?? 0) > 0);
          if (!foodItem) {
            throw new SkillRunError('FOOD_NOT_FOUND', '背包中没有可自动食用的常见食物');
          }
        }
        if (snap.heldItem?.name !== foodItem) {
          await trackExecute({ type: 'operate', operation: { type: 'equip', item: foodItem, destination: 'hand' } });
        }
        await trackExecute({ type: 'operate', operation: { type: 'consume' } }, { timeoutMs: 8_000 });
        const after = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        return {
          ate: foodItem,
          health: after.health ?? null,
          food: after.food ?? null,
          healthBefore: snap.health ?? null,
          foodBefore: snap.food ?? null,
        };
      }
      case 'smelt': {
        const { point: pos, nextIdx } = parsePointArgs(rawArgs, 0, 'smelt');
        const opts = (rawArgs[nextIdx] && typeof rawArgs[nextIdx] === 'object' ? rawArgs[nextIdx] : {}) as Record<string, unknown>;
        const item = typeof opts.item === 'string' && opts.item.trim() ? opts.item.trim() : undefined;
        const count = clampInt(opts.count, 1, 64, 1);
        const fuel = typeof opts.fuel === 'string' && opts.fuel.trim() ? opts.fuel.trim() : undefined;
        const fuelCount = clampInt(opts.fuelCount, 1, 64, 1);
        const waitMs = typeof opts.waitMs === 'number' && Number.isFinite(opts.waitMs) && opts.waitMs > 0
          ? clampInt(opts.waitMs, 50, 30_000, 0)
          : 0;
        const takeOutput = opts.takeOutput === true;
        const expectedOutput = typeof opts.expectedOutput === 'string' && opts.expectedOutput.trim()
          ? opts.expectedOutput.trim()
          : undefined;
        const minCount = clampInt(opts.minCount, 1, 64, item ? count : 1);

        const initialBlock = inspectRef(pos, '熔炉');
        if (!['furnace', 'blast_furnace', 'smoker'].includes(initialBlock.name)) {
          throw new SkillRunError('NOT_FURNACE', `目标方块 (${pos.x},${pos.y},${pos.z}) 是 ${initialBlock.name}，不是熔炉`);
        }

        let inspected: unknown;
        let putInput: { item: string; count: number } | undefined;
        let putFuel: { item: string; count: number } | undefined;
        let taken: unknown;

        const inspectOnly = opts.inspect === true && !item && !fuel && !takeOutput && !expectedOutput;
        if (inspectOnly || (!item && !fuel && !takeOutput && !expectedOutput && waitMs <= 0)) {
          const res = await trackExecute({
            type: 'operate',
            operation: { type: 'furnace_inspect', targetRef: initialBlock.ref },
          });
          inspected = res.data ?? {};
          return { furnace: pos, inspected };
        }

        if (opts.inspect === true) {
          const res = await trackExecute({
            type: 'operate',
            operation: { type: 'furnace_inspect', targetRef: initialBlock.ref },
          });
          inspected = res.data ?? {};
        }

        if (item) {
          const ref = inspectRef(pos, '熔炉').ref;
          await trackExecute({
            type: 'operate',
            operation: { type: 'furnace_put', targetRef: ref, slot: 'input', item, count },
          });
          putInput = { item, count };
        }

        if (fuel) {
          const ref = inspectRef(pos, '熔炉').ref;
          await trackExecute({
            type: 'operate',
            operation: { type: 'furnace_put', targetRef: ref, slot: 'fuel', item: fuel, count: fuelCount },
          });
          putFuel = { item: fuel, count: fuelCount };
        }

        if (waitMs > 0) {
          await trackExecute({ type: 'operate', operation: { type: 'wait', durationMs: waitMs } });
        }

        if (takeOutput || expectedOutput) {
          let targetOutputItem = expectedOutput;
          if (!targetOutputItem) {
            const ref = inspectRef(pos, '熔炉').ref;
            const res = await trackExecute({
              type: 'operate',
              operation: { type: 'furnace_inspect', targetRef: ref },
            });
            inspected = res.data ?? {};
            const outName = (inspected as { output?: { name?: string } | null })?.output?.name;
            if (typeof outName === 'string' && outName.trim()) {
              targetOutputItem = outName.trim();
            } else {
              throw new SkillRunError('FURNACE_OUTPUT_EMPTY', '熔炉输出槽当前为空且未指定 expectedOutput');
            }
          }
          const ref = inspectRef(pos, '熔炉').ref;
          const remaining = Math.max(2000, shared.deadlineMs - Date.now());
          const takeTimeoutMs = Math.min(remaining, Math.max(10_000, minCount * 11_000 + 5_000));
          const res = await trackExecute({
            type: 'operate',
            operation: {
              type: 'furnace_take',
              targetRef: ref,
              slot: 'output',
              expectedItem: targetOutputItem,
              minCount,
            },
          }, { timeoutMs: takeTimeoutMs });
          taken = res.data ?? {};
        }

        return {
          furnace: pos,
          ...(putInput ? { putInput } : {}),
          ...(putFuel ? { putFuel } : {}),
          ...(waitMs > 0 ? { waitedMs: waitMs } : {}),
          ...(inspected !== undefined ? { inspected } : {}),
          ...(taken !== undefined ? { taken } : {}),
        };
      }
      case 'listSkills': {
        ctx.check();
        if (shared.queriesExecuted >= shared.maxQueries) {
          throw new SkillRunError('SCRIPT_QUERY_LIMIT', `脚本查询次数达到上限 (${shared.maxQueries})`);
        }
        shared.queriesExecuted++;
        if (!learnedSkills) return [];
        const query = typeof rawArgs[0] === 'string' ? rawArgs[0] : '';
        const limit = clampInt(rawArgs[1], 1, MAX_LEARNED_SKILLS, 16);
        return learnedSkills.retrieve(query, limit);
      }
      case 'callSkill': {
        const rawName = typeof rawArgs[0] === 'string' ? rawArgs[0].trim() : '';
        if (!rawName) {
          throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'sim.callSkill 需要目标技能名称 name');
        }
        if (!learnedSkills) {
          if (BUILTIN_SKILL_NAMES.has(rawName)) {
            throw new SkillRunError('LEARNED_SKILL_NOT_FOUND', missingLearnedSkillMessage(rawName));
          }
          throw new SkillRunError('LEARNED_SKILL_NOT_FOUND', '当前上下文未启用已学习技能库，无法调用 sim.callSkill');
        }
        if (callStack.includes(rawName)) {
          throw new SkillRunError(
            'SKILL_CYCLE_DETECTED',
            `检测到技能循环调用: ${[...callStack, rawName].join(' -> ')}`,
          );
        }
        if (callDepth >= MAX_SKILL_CALL_DEPTH) {
          throw new SkillRunError(
            'SKILL_RECURSION_LIMIT',
            `技能嵌套调用深度超过上限 (${MAX_SKILL_CALL_DEPTH}): ${[...callStack, rawName].join(' -> ')}`,
          );
        }
        const targetSkill = learnedSkills.get(rawName);
        if (!targetSkill) {
          throw new SkillRunError('LEARNED_SKILL_NOT_FOUND', missingLearnedSkillMessage(rawName));
        }
        const rawChildArgs = rawArgs[1];
        if (rawChildArgs !== undefined && (typeof rawChildArgs !== 'object' || rawChildArgs === null || Array.isArray(rawChildArgs))) {
          throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'sim.callSkill 的第二个参数 args 必须是普通对象');
        }
        const remainingMs = shared.deadlineMs - Date.now();
        if (remainingMs <= 100) {
          throw new SkillRunError('SCRIPT_TIMEOUT', '剩余超时预算不足以执行子技能');
        }
        const childRes = await executeSandboxedScript(
          {
            code: targetSkill.code,
            args: rawChildArgs as Record<string, z.infer<ReturnType<typeof z.json>>> | undefined,
            maxOps: Math.max(1, shared.maxOps),
            timeoutMs: Math.max(1000, Math.min(60_000, remainingMs)),
          },
          ctx,
          {
            learnedSkills,
            callStack: [...callStack, targetSkill.name],
            callDepth: callDepth + 1,
            sharedState: shared,
          },
        );
        if (childRes.status === 'cancelled') {
          throw new SkillRunError(childRes.error?.code ?? 'CANCELLED', childRes.error?.message ?? `子技能 ${rawName} 已取消`);
        }
        if (childRes.status === 'succeeded') {
          learnedSkills.recordOutcome(targetSkill.name, true);
          const out = childRes.output && typeof childRes.output === 'object'
            ? (childRes.output as Record<string, unknown>)
            : undefined;
          return out?.result ?? null;
        }
        const errCode = childRes.error?.code ?? 'SKILL_CALL_FAILED';
        const errMsg = childRes.error?.message ?? `子技能 ${rawName} 执行失败`;
        const nonSkillFault = [
          'SCRIPT_OP_LIMIT',
          'SCRIPT_QUERY_LIMIT',
          'SCRIPT_TIMEOUT',
          'TIMEOUT',
          'CANCELLED',
          'SKILL_CYCLE_DETECTED',
          'SKILL_RECURSION_LIMIT',
        ].includes(errCode);
        if (!nonSkillFault) {
          learnedSkills.recordOutcome(targetSkill.name, false, errMsg);
        }
        throw new SkillRunError(errCode, errMsg);
      }
      case 'interact': {
        const { point: pos } = parsePointArgs(rawArgs, 0, 'interact');
        const block = inspectRef(pos, 'interact');
        if (block.name === 'enchanting_table') {
          throw new SkillRunError('WINDOW_ACTION_REQUIRED', '附魔台不可用 sim.interact，请直接调用 sim.enchant(x, y, z, { item?, choice?, maxLevelCost? })');
        }
        if (['anvil', 'chipped_anvil', 'damaged_anvil'].includes(block.name)) {
          throw new SkillRunError('WINDOW_ACTION_REQUIRED', '铁砧不可用 sim.interact，请直接调用 sim.anvil(x, y, z, { item, second?, rename?, maxLevelCost? })');
        }
        if (['furnace', 'blast_furnace', 'smoker'].includes(block.name)) {
          throw new SkillRunError('WINDOW_ACTION_REQUIRED', '熔炉不可用 sim.interact，请直接调用 sim.smelt(x, y, z, { item?, count?, fuel?, fuelCount?, waitMs?, takeOutput?, expectedOutput? })');
        }
        await trackExecute({ type: 'operate', operation: { type: 'activate_block', targetRef: block.ref } });
        return { interacted: block.name, x: pos.x, y: pos.y, z: pos.z };
      }
      case 'till': {
        const { point: pos } = parsePointArgs(rawArgs, 0, 'till');
        const TILLABLE = new Set(['grass_block', 'dirt', 'dirt_path', 'coarse_dirt', 'rooted_dirt']);
        const HOES = ['netherite_hoe', 'diamond_hoe', 'iron_hoe', 'stone_hoe', 'golden_hoe', 'wooden_hoe'];
        const cur = inspectBlockOptional(pos);
        if (!cur || !cur.known) throw new SkillRunError('BLOCK_NOT_OBSERVED', `(${pos.x},${pos.y},${pos.z}) 未加载`);
        if (cur.name === 'farmland') return { tilled: true, alreadyFarmland: true, x: pos.x, y: pos.y, z: pos.z };
        if (!TILLABLE.has(cur.name)) {
          throw new SkillRunError('INVALID_BLOCK_TARGET', `(${pos.x},${pos.y},${pos.z}) 是 ${cur.name}，无法耕作`);
        }
        const abovePos = { x: pos.x, y: pos.y + 1, z: pos.z };
        const above = inspectBlockOptional(abovePos);
        if (above?.known && above.name !== 'air' && above.name !== 'cave_air') {
          if (!PLACE_PASSABLE_BLOCKS.has(above.name)) {
            throw new SkillRunError('BLOCK_OBSTRUCTED', `(${pos.x},${pos.y},${pos.z}) 上方被 ${above.name} 挡住`);
          }
          await handleRpc('dig', [abovePos]);
        }
        const invSnap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        const inv = inventoryMap(invSnap);
        const hoe = HOES.find(h => (inv[h] ?? 0) > 0);
        if (!hoe) throw new SkillRunError('MISSING_REQUIRED_TOOL', '背包里没有锄头（*_hoe），无法犁地');
        if (invSnap.heldItem?.name !== hoe) {
          await trackExecute({ type: 'operate', operation: { type: 'equip', item: hoe, destination: 'hand' } });
        }
        if (invSnap.position && Math.hypot(pos.x + 0.5 - invSnap.position.x, pos.y + 0.5 - invSnap.position.y, pos.z + 0.5 - invSnap.position.z) > 4.0) {
          await handleRpc('moveTo', [pos.x, pos.y + 1, pos.z, { range: 2 }]);
        }
        const ref = inspectRef(pos, 'till');
        await trackExecute({ type: 'operate', operation: { type: 'activate_block', targetRef: ref.ref } });
        const waitForBlock = async (targetNames: string[]) => {
          const deadline = Date.now() + 400;
          let latest = inspectBlockOptional(pos);
          while (Date.now() < deadline && (!latest || !targetNames.includes(latest.name))) {
            await new Promise(r => setTimeout(r, 50));
            ctx.check();
            latest = inspectBlockOptional(pos);
          }
          return latest;
        };
        // Coarse dirt turns to dirt first, then farmland on a second hoe click.
        let after = await waitForBlock(['farmland', 'dirt']);
        if (after?.name === 'dirt') {
          const ref2 = inspectRef(pos, 'till');
          await trackExecute({ type: 'operate', operation: { type: 'activate_block', targetRef: ref2.ref } });
          after = await waitForBlock(['farmland']);
        }
        return { tilled: after?.name === 'farmland', block: after?.name ?? null, x: pos.x, y: pos.y, z: pos.z };
      }
      case 'plant': {
        const SEEDS = ['wheat_seeds', 'carrot', 'potato', 'beetroot_seeds', 'pumpkin_seeds', 'melon_seeds', 'torchflower_seeds', 'pitcher_pod'];
        let seedArg: string | undefined;
        let coordIdx = 0;
        if (typeof rawArgs[0] === 'string' && rawArgs[0].trim()) {
          seedArg = rawArgs[0].trim();
          coordIdx = 1;
        }
        const { point: rawPos } = parsePointArgs(rawArgs, coordIdx, 'plant');
        const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        const inv = inventoryMap(snap);
        const seed = seedArg ?? SEEDS.find(s => (inv[s] ?? 0) > 0);
        if (!seed || (inv[seed] ?? 0) <= 0) {
          throw new SkillRunError('INSUFFICIENT_ITEMS', `背包里没有可种的种子${seedArg ? ` (${seedArg})` : ''}`);
        }
        let groundPos = rawPos;
        const atRaw = inspectBlockOptional(rawPos);
        if (atRaw?.known && (atRaw.name === 'air' || PLACE_PASSABLE_BLOCKS.has(atRaw.name))) {
          groundPos = { x: rawPos.x, y: rawPos.y - 1, z: rawPos.z };
        }
        const ground = inspectBlockOptional(groundPos);
        if (!ground?.known) throw new SkillRunError('BLOCK_NOT_OBSERVED', `(${groundPos.x},${groundPos.y},${groundPos.z}) 未加载`);
        if (ground.name !== 'farmland') {
          const tilled = await handleRpc('till', [groundPos]) as { tilled?: boolean };
          if (!tilled?.tilled) {
            throw new SkillRunError('TILL_FAILED', `(${groundPos.x},${groundPos.y},${groundPos.z}) 犁地未成功`);
          }
        }
        const cropPos = { x: groundPos.x, y: groundPos.y + 1, z: groundPos.z };
        const cropNow = inspectBlockOptional(cropPos);
        if (cropNow?.known && cropNow.name !== 'air' && cropNow.name !== 'cave_air') {
          if (PLACE_PASSABLE_BLOCKS.has(cropNow.name)) {
            await handleRpc('dig', [cropPos]);
          } else {
            return { planted: false, skipped: true, reason: 'OCCUPIED', block: cropNow.name, x: cropPos.x, y: cropPos.y, z: cropPos.z };
          }
        }
        await handleRpc('place', [seed, groundPos.x, groundPos.y, groundPos.z, 'up']);
        return { planted: true, seed, x: cropPos.x, y: cropPos.y, z: cropPos.z };
      }
      case 'farm': {
        const opts = (rawArgs[0] && typeof rawArgs[0] === 'object' ? rawArgs[0] : {}) as Record<string, unknown>;
        const SEEDS = ['wheat_seeds', 'carrot', 'potato', 'beetroot_seeds', 'pumpkin_seeds', 'melon_seeds', 'torchflower_seeds', 'pitcher_pod'];
        const HOES = ['netherite_hoe', 'diamond_hoe', 'iron_hoe', 'stone_hoe', 'golden_hoe', 'wooden_hoe'];
        const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 12 });
        const inv = inventoryMap(snap);
        const seed = typeof opts.seed === 'string' && opts.seed.trim() ? opts.seed.trim() : SEEDS.find(s => (inv[s] ?? 0) > 0);
        if (!seed || (inv[seed] ?? 0) <= 0) {
          throw new SkillRunError('INSUFFICIENT_ITEMS', '背包里没有可种的种子');
        }
        const hoe = HOES.find(h => (inv[h] ?? 0) > 0);
        const radius = clampInt(opts.radius, 2, 14, 7);
        const maxCount = Math.min(inv[seed] ?? 0, clampInt(opts.count, 1, 32, Math.min(inv[seed] ?? 0, 12)));
        const soilNames = hoe ? ['farmland', 'grass_block', 'dirt', 'coarse_dirt', 'dirt_path'] : ['farmland'];
        const foundSoil = trackQuery<{ blocks?: Array<{ name: string; position: Point }> }>({
          type: 'find_blocks',
          names: soilNames,
          radius,
          limit: 128,
        });
        const foundWater = trackQuery<{ blocks?: Array<{ name: string; position: Point }> }>({
          type: 'find_blocks',
          names: ['water'],
          radius: Math.min(16, radius + 4),
          limit: 64,
        });
        const waters = (foundWater.blocks ?? []).map(b => b.position);
        const botPos = snap.position ?? { x: 0, y: 64, z: 0 };
        const hydrated = (p: Point) => waters.some(w => Math.abs(w.x - p.x) <= 4 && Math.abs(w.z - p.z) <= 4 && (w.y === p.y || w.y === p.y + 1));
        const candidates = (foundSoil.blocks ?? [])
          .filter(b => {
            const above = inspectBlockOptional({ x: b.position.x, y: b.position.y + 1, z: b.position.z });
            return Boolean(above?.known && (above.name === 'air' || above.name === 'cave_air' || PLACE_PASSABLE_BLOCKS.has(above.name)));
          })
          .map(b => ({
            name: b.name,
            pos: b.position,
            isFarmland: b.name === 'farmland',
            isHydrated: hydrated(b.position),
            dist: Math.hypot(b.position.x + 0.5 - botPos.x, b.position.y - botPos.y, b.position.z + 0.5 - botPos.z),
          }))
          .sort((a, b) =>
            Number(b.isFarmland) - Number(a.isFarmland)
            || Number(b.isHydrated) - Number(a.isHydrated)
            || a.dist - b.dist,
          );
        // Phase 1: clear snow/grass & till up to maxCount tiles with hoe equipped once (saves ops).
        let tilledCount = 0;
        const readyFarmland: Point[] = [];
        for (const c of candidates) {
          if (readyFarmland.length >= maxCount) break;
          // Reserve enough ops to plant the tiles we already prepared.
          const opsNeededToPlant = readyFarmland.length + 2;
          if (shared.maxOps - shared.opsExecuted < opsNeededToPlant + 3) break;
          if (Date.now() > shared.deadlineMs - 4000) break;
          try {
            const cur = inspectBlockOptional(c.pos);
            if (!cur?.known) continue;
            if (cur.name === 'farmland') {
              readyFarmland.push(c.pos);
              continue;
            }
            const tRes = await handleRpc('till', [c.pos]) as { tilled?: boolean };
            if (tRes?.tilled) {
              tilledCount++;
              readyFarmland.push(c.pos);
            }
          } catch (err) {
            if (ctx.signal.aborted) throw err;
          }
        }
        // Phase 2: equip seed once and plant all ready farmland tiles.
        let plantedCount = 0;
        const plantedSpots: Point[] = [];
        for (const groundPos of readyFarmland) {
          if (plantedCount >= maxCount) break;
          if (shared.maxOps - shared.opsExecuted < 1) break;
          if (Date.now() > shared.deadlineMs - 1500) break;
          try {
            const pRes = await handleRpc('plant', [seed, groundPos]) as { planted?: boolean };
            if (pRes?.planted) {
              plantedCount++;
              plantedSpots.push({ x: groundPos.x, y: groundPos.y + 1, z: groundPos.z });
            }
          } catch (err) {
            if (ctx.signal.aborted) throw err;
          }
        }
        return {
          seed,
          tilledCount,
          plantedCount,
          remainingSeeds: Math.max(0, (inv[seed] ?? 0) - plantedCount),
          candidatesFound: candidates.length,
          hydratedWaterCount: waters.length,
          plantedSpots: plantedSpots.slice(0, 12),
        };
      }
      case 'enchant': {
        const { point: pos, nextIdx } = parsePointArgs(rawArgs, 0, 'enchant');
        const opts = (rawArgs[nextIdx] && typeof rawArgs[nextIdx] === 'object' ? rawArgs[nextIdx] : {}) as Record<string, unknown>;
        const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        const item = typeof opts.item === 'string' && opts.item.trim()
          ? opts.item.trim()
          : snap.heldItem?.name;
        if (!item) {
          throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'sim.enchant 需要指定 opts.item 或先手持待附魔物品');
        }
        const choice = clampInt(opts.choice, 0, 2, 0);
        const maxLevelCost = Math.max(choice + 1, clampInt(opts.maxLevelCost, 1, 3, 3));
        const block = inspectRef(pos, '附魔台');
        if (block.name !== 'enchanting_table') {
          throw new SkillRunError('NOT_ENCHANTING_TABLE', `目标方块 (${pos.x},${pos.y},${pos.z}) 是 ${block.name}，不是附魔台`);
        }
        const found = findInventoryItemRef(item, { preferUnenchanted: true });
        const res = await trackExecute({
          type: 'operate',
          operation: {
            type: 'enchant',
            targetRef: block.ref,
            itemRef: found.itemRef,
            choice,
            maxLevelCost,
          },
        }, { timeoutMs: 20_000 });
        return { enchanted: item, choice, data: res.data ?? {} };
      }
      case 'anvil': {
        const { point: pos, nextIdx } = parsePointArgs(rawArgs, 0, 'anvil');
        const opts = (rawArgs[nextIdx] && typeof rawArgs[nextIdx] === 'object' ? rawArgs[nextIdx] : {}) as Record<string, unknown>;
        const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        const item = typeof opts.item === 'string' && opts.item.trim()
          ? opts.item.trim()
          : snap.heldItem?.name;
        if (!item) {
          throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'sim.anvil 需要指定 opts.item 或先手持物品');
        }
        const secondName = typeof opts.second === 'string' && opts.second.trim() ? opts.second.trim() : undefined;
        const rename = typeof opts.rename === 'string' ? opts.rename : undefined;
        const maxLevelCost = clampInt(opts.maxLevelCost, 1, 39, 39);
        const block = inspectRef(pos, '铁砧');
        if (!['anvil', 'chipped_anvil', 'damaged_anvil'].includes(block.name)) {
          throw new SkillRunError('NOT_ANVIL', `目标方块 (${pos.x},${pos.y},${pos.z}) 是 ${block.name}，不是铁砧`);
        }
        const first = findInventoryItemRef(item);
        const second = secondName ? findInventoryItemRef(secondName, { excludeRef: first.itemRef }) : undefined;
        const res = await trackExecute({
          type: 'operate',
          operation: {
            type: 'anvil',
            targetRef: block.ref,
            itemRef: first.itemRef,
            ...(second ? { secondRef: second.itemRef } : {}),
            ...(rename !== undefined ? { rename } : {}),
            maxLevelCost,
          },
        }, { timeoutMs: 20_000 });
        return { item, data: res.data ?? {} };
      }
      case 'useItem': {
        const opts = (rawArgs[0] && typeof rawArgs[0] === 'object' ? rawArgs[0] : {}) as Record<string, unknown>;
        const rawDuration = typeof rawArgs[0] === 'number' ? rawArgs[0] : opts.durationMs;
        const durationMs = clampInt(rawDuration, 50, 5_000, 300);
        const offHand = Boolean(opts.offHand);
        const res = await trackExecute({
          type: 'operate',
          operation: {
            type: 'use_item',
            durationMs,
            offHand,
          },
        });
        return { used: true, durationMs, offHand, data: res.data ?? {} };
      }
      case 'containers': {
        const rawFilter = rawArgs[0];
        const filterItems = (Array.isArray(rawFilter) ? rawFilter : typeof rawFilter === 'string' ? [rawFilter] : [])
          .filter((n): n is string => typeof n === 'string' && n.trim().length > 0);
        const optsIdx = Array.isArray(rawFilter) || typeof rawFilter === 'string' ? 1 : 0;
        const opts = (rawArgs[optsIdx] && typeof rawArgs[optsIdx] === 'object' ? rawArgs[optsIdx] : {}) as Record<string, unknown>;
        const searchRadius = clampInt(opts.radius, 4, 32, 32);
        const sandboxCtx: SkillContext = { ...ctx, query: trackQuery as SkillContext['query'] };
        const candidates = collectContainerCandidates(sandboxCtx, { searchRadius });
        const filtered = filterItems.length > 0
          ? candidates.filter(c => filterItems.some(item => (c.items.get(item) ?? 0) > 0))
          : candidates;
        return filtered.map(c => ({
          position: c.positions[0],
          positions: c.positions,
          block: c.block,
          status: c.status,
          distance: Number.isFinite(c.distance) ? Number(c.distance.toFixed(1)) : null,
          items: Object.fromEntries(c.items.entries()),
        }));
      }
      case 'inspectContainer': {
        const { point: pos } = parsePointArgs(rawArgs, 0, 'inspectContainer');
        const sandboxCtx: SkillContext = { ...ctx, query: trackQuery as SkillContext['query'] };
        const execFn = (action: Parameters<SkillContext['execute']>[0], timeoutMs?: number) =>
          trackExecute(action, timeoutMs ? { timeoutMs } : undefined);
        const approached = await approachContainer(sandboxCtx, execFn, [pos], {
          opsLeft: () => Math.max(0, shared.maxOps - shared.opsExecuted),
        });
        if (!approached.ok) {
          throw new SkillRunError(approached.reason, approached.detail ?? '无法靠近并查看容器');
        }
        const res = await trackExecute({ type: 'operate', operation: { type: 'container_inspect', targetRef: approached.ref } });
        return res.data ?? {};
      }
      case 'withdraw':
      case 'deposit': {
        const { point: pos, nextIdx } = parsePointArgs(rawArgs, 0, method);
        const item = typeof rawArgs[nextIdx] === 'string' ? rawArgs[nextIdx]!.trim() : '';
        if (!item) throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', `${method} 需要物品名 item`);
        const count = clampInt(rawArgs[nextIdx + 1], 1, 2304, 1);
        const sandboxCtx: SkillContext = { ...ctx, query: trackQuery as SkillContext['query'] };
        const execFn = (action: Parameters<SkillContext['execute']>[0], timeoutMs?: number) =>
          trackExecute(action, timeoutMs ? { timeoutMs } : undefined);
        const approached = await approachContainer(sandboxCtx, execFn, [pos], {
          opsLeft: () => Math.max(0, shared.maxOps - shared.opsExecuted),
        });
        if (!approached.ok) {
          throw new SkillRunError(approached.reason, approached.detail ?? `无法靠近并访问容器 (${pos.x},${pos.y},${pos.z})`);
        }
        const res = await trackExecute({
          type: 'operate',
          operation: {
            type: 'container_transfer',
            targetRef: approached.ref,
            direction: method === 'withdraw' ? 'withdraw' : 'deposit',
            item,
            count,
          },
        });
        return res.data ?? {};
      }
      case 'equip': {
        const item = typeof rawArgs[0] === 'string' ? rawArgs[0].trim() : '';
        if (!item) throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'equip 需要物品名');
        const destination = typeof rawArgs[1] === 'string' && DESTINATIONS.has(rawArgs[1])
          ? rawArgs[1] as 'hand' | 'off-hand' | 'head' | 'torso' | 'legs' | 'feet'
          : 'hand';
        await trackExecute({ type: 'operate', operation: { type: 'equip', item, destination } });
        return { equipped: item, destination };
      }
      case 'craft': {
        const item = typeof rawArgs[0] === 'string' ? rawArgs[0].trim() : '';
        if (!item) throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'craft 需要目标物品名');
        const count = clampInt(rawArgs[1], 1, 64, 1);
        const opts = (rawArgs[2] && typeof rawArgs[2] === 'object' ? rawArgs[2] : {}) as Record<string, unknown>;
        let tablePos: Point | undefined;
        let tableRef: string | undefined;
        if (opts.table && typeof opts.table === 'object') {
          const tblObj = opts.table as Record<string, unknown>;
          const src = tblObj.position && typeof tblObj.position === 'object' ? (tblObj.position as Record<string, unknown>) : tblObj;
          tablePos = asFloorPoint(src.x, src.y, src.z, 'table');
          tableRef = inspectRef(tablePos, '工作台').ref;
        }
        const optionsRes = trackQuery<{
          goals?: Array<{
            alternatives?: Array<{ craftable?: boolean; recipe?: { recipeRef?: string; facility?: string } }>;
          }>;
        }>({
          type: 'crafting_options',
          goals: [{ item, count }],
          mode: 'additional',
          facilities: tableRef ? ['crafting_table'] : [],
          includeDependencies: false,
        });
        const alt = optionsRes.goals?.[0]?.alternatives?.find(a => a.craftable && a.recipe?.recipeRef);
        if (!alt?.recipe?.recipeRef) {
          const invSnap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
          const invSummary = Object.entries(inventoryMap(invSnap)).map(([k, v]) => `${k}x${v}`).join(', ') || '空';
          throw new SkillRunError('NO_CRAFTABLE_RECIPE', `当前背包[${invSummary}]无法直接合成 ${count} 个 ${item}（如需工作台请传 opts.table:{x,y,z}）`);
        }
        if (tablePos && !tableRef) {
          tableRef = inspectRef(tablePos, '工作台').ref;
        }
        const res = await trackExecute({
          type: 'operate',
          operation: {
            type: 'craft_output',
            item,
            outputCount: count,
            recipeRef: alt.recipe.recipeRef,
            ...(tableRef ? { tableRef } : {}),
          },
        });
        return { crafted: item, count, data: res.data ?? {} };
      }
      case 'collectNearby': {
        const opts = (rawArgs[0] && typeof rawArgs[0] === 'object' ? rawArgs[0] : {}) as Record<string, unknown>;
        const item = typeof opts.item === 'string' && opts.item.trim() ? opts.item.trim() : undefined;
        const radius = clampInt(opts.radius, 1, 16, 8);
        const maxTargets = clampInt(opts.maxTargets, 1, 6, 3);
        const beforeInv = inventoryMap(trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 }));
        const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        const origin = snap.position ?? { x: 0, y: 0, z: 0 };
        const observed = trackQuery<{
          targets?: Array<{ ref?: string; entityKind?: string; position?: Point; droppedItem?: { known?: boolean; name?: string } }>;
        }>({
          type: 'observe_targets',
          entityKinds: ['item'],
          entities: true,
          radius,
          limit: 16,
          ...(item ? { itemNames: [item] } : {}),
        });
        const drops = (observed.targets ?? [])
          .filter(t => t.entityKind === 'item' && t.ref && t.position && (!item || (t.droppedItem?.known && t.droppedItem.name === item)))
          .sort((a, b) => Math.hypot(a.position!.x - origin.x, a.position!.y - origin.y, a.position!.z - origin.z)
            - Math.hypot(b.position!.x - origin.x, b.position!.y - origin.y, b.position!.z - origin.z))
          .slice(0, maxTargets);
        let approached = 0;
        for (const drop of drops) {
          if (shared.opsExecuted >= shared.maxOps) break;
          const dist = Math.hypot(drop.position!.x - origin.x, drop.position!.y - origin.y, drop.position!.z - origin.z);
          try {
            await trackExecute({ type: 'operate', operation: { type: 'navigate', targetRef: drop.ref!, range: dist <= 2.2 ? 0 : 1 } }, { timeoutMs: 10_000 });
            approached++;
            if (shared.opsExecuted < shared.maxOps) {
              await trackExecute({ type: 'operate', operation: { type: 'wait', durationMs: 350 } });
            }
          } catch (err) {
            if (err instanceof SkillRunError && ['SCRIPT_OP_LIMIT', 'CANCELLED', 'TIMEOUT', 'DEADLINE_EXCEEDED'].includes(err.code)) throw err;
            break;
          }
        }
        const afterInv = inventoryMap(trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 }));
        const gained: Record<string, number> = {};
        for (const [k, v] of Object.entries(inventoryDeltaMap(beforeInv, afterInv))) {
          if (v > 0 && (!item || k === item)) {
            gained[k] = v;
            shared.scriptPickupTotals[k] = (shared.scriptPickupTotals[k] ?? 0) + v;
          }
        }
        return { approached, gained };
      }
      case 'tossTo': {
        const player = typeof rawArgs[0] === 'string' ? rawArgs[0].trim() : '';
        const item = typeof rawArgs[1] === 'string' ? rawArgs[1].trim() : '';
        const count = clampInt(rawArgs[2], 1, 64, 1);
        if (!player || !item) throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'tossTo 需要 (player, item, count)');
        const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 16 });
        const found = (snap.entities ?? []).find(e => e.username?.toLowerCase() === player.toLowerCase());
        if (!found?.ref || !found.position) throw new SkillRunError('PLAYER_NOT_OBSERVED', `感知范围内未找到玩家 ${player}`);
        const origin = snap.position ?? found.position;
        if (Math.hypot(origin.x - found.position.x, origin.y - found.position.y, origin.z - found.position.z) > 2.5) {
          await trackExecute({ type: 'operate', operation: { type: 'navigate', targetRef: found.ref, range: 1 } }, { timeoutMs: 12_000 });
        }
        const fresh = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 16 });
        const target = (fresh.entities ?? []).find(e => e.username?.toLowerCase() === player.toLowerCase());
        if (!target?.ref) throw new SkillRunError('PLAYER_NOT_OBSERVED', `靠近后未再观察到玩家 ${player}`);
        await trackExecute({ type: 'operate', operation: { type: 'look_at_entity', targetRef: target.ref, part: 'head' } });
        await trackExecute({ type: 'operate', operation: { type: 'toss', item, count } });
        return { tossed: item, count, player };
      }
      case 'move': {
        const VALID_CONTROLS = new Set(['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']);
        let rawControls: unknown;
        let rawDuration: unknown;
        if (rawArgs[0] && typeof rawArgs[0] === 'object' && !Array.isArray(rawArgs[0])) {
          const obj = rawArgs[0] as Record<string, unknown>;
          rawControls = obj.controls ?? obj.control;
          rawDuration = obj.durationMs ?? obj.duration ?? rawArgs[1];
        } else {
          rawControls = rawArgs[0];
          rawDuration = rawArgs[1];
        }
        const list = (Array.isArray(rawControls) ? rawControls : typeof rawControls === 'string' ? [rawControls] : [])
          .filter((c): c is 'forward' | 'back' | 'left' | 'right' | 'jump' | 'sprint' | 'sneak' =>
            typeof c === 'string' && VALID_CONTROLS.has(c));
        const controls = [...new Set(list)];
        if (controls.length === 0) {
          throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'sim.move 需要至少一个合法控制键（forward/back/left/right/jump/sprint/sneak）');
        }
        const durationMs = clampInt(rawDuration, 50, 10_000, 350);
        await trackExecute(
          { type: 'operate', operation: { type: 'move', controls, durationMs } },
          { timeoutMs: durationMs + 5_000 },
        );
        return { moved: true, controls, durationMs };
      }
      case 'moveToward': {
        let targetPos: Point | undefined;
        let opts: Record<string, unknown> = {};
        if (typeof rawArgs[0] === 'string' && rawArgs[0].trim()) {
          const playerName = rawArgs[0].trim();
          opts = (rawArgs[1] && typeof rawArgs[1] === 'object' ? rawArgs[1] : {}) as Record<string, unknown>;
          const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 32 });
          const found = (snap.entities ?? []).find(e => e.username?.toLowerCase() === playerName.toLowerCase() && e.position);
          if (!found?.position) throw new SkillRunError('PLAYER_NOT_OBSERVED', `32 格内未观察到玩家 ${playerName}`);
          targetPos = found.position;
        } else {
          const parsed = parsePointArgs(rawArgs, 0, 'moveToward');
          targetPos = parsed.point;
          opts = (rawArgs[parsed.nextIdx] && typeof rawArgs[parsed.nextIdx] === 'object' ? rawArgs[parsed.nextIdx] : {}) as Record<string, unknown>;
        }
        const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        const origin = snap.position ?? { x: 0, y: 0, z: 0 };
        const dx = targetPos.x - origin.x;
        const dz = targetPos.z - origin.z;
        const yaw = Math.atan2(-dx, -dz);
        const durationMs = clampInt(opts.durationMs, 100, 10_000, 500);
        const controls: Array<'forward' | 'sprint' | 'jump' | 'sneak'> = ['forward'];
        if (opts.sprint !== false && opts.sneak !== true) controls.push('sprint');
        if (opts.jump === true) controls.push('jump');
        if (opts.sneak === true) controls.push('sneak');
        await trackExecute({ type: 'operate', operation: { type: 'look', yaw, pitch: 0 } });
        await trackExecute(
          { type: 'operate', operation: { type: 'move', controls, durationMs } },
          { timeoutMs: durationMs + 5_000 },
        );
        const after = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 8 });
        const afterPos = after.position ?? origin;
        return {
          moved: true,
          yaw: Number(yaw.toFixed(4)),
          controls,
          durationMs,
          distance: Number(Math.hypot(targetPos.x - afterPos.x, targetPos.y - afterPos.y, targetPos.z - afterPos.z).toFixed(2)),
          position: afterPos,
        };
      }
      case 'sneak': {
        const durationMs = clampInt(rawArgs[0], 50, 10_000, 300);
        await trackExecute(
          { type: 'operate', operation: { type: 'move', controls: ['sneak'], durationMs } },
          { timeoutMs: durationMs + 5_000 },
        );
        return { sneaked: true, durationMs };
      }
      case 'jump': {
        const durationMs = clampInt(rawArgs[0], 50, 10_000, 350);
        await trackExecute(
          { type: 'operate', operation: { type: 'move', controls: ['jump'], durationMs } },
          { timeoutMs: durationMs + 5_000 },
        );
        return { jumped: true, durationMs };
      }
      case 'look': {
        let yaw: number;
        let pitch: number;
        if (rawArgs[0] && typeof rawArgs[0] === 'object') {
          const obj = rawArgs[0] as Record<string, unknown>;
          yaw = Number(obj.yaw);
          pitch = obj.pitch === undefined ? 0 : Number(obj.pitch);
        } else {
          yaw = Number(rawArgs[0]);
          pitch = rawArgs[1] === undefined ? 0 : Number(rawArgs[1]);
        }
        if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) {
          throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'sim.look 需要有限数值 yaw 与可选 pitch（弧度）');
        }
        const clampedPitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch));
        await trackExecute({ type: 'operate', operation: { type: 'look', yaw, pitch: clampedPitch } });
        return { yaw, pitch: clampedPitch };
      }
      case 'follow': {
        let targetRef: string | undefined;
        let playerName: string | undefined;
        let opts: Record<string, unknown> = {};
        if (typeof rawArgs[0] === 'string' && rawArgs[0].trim()) {
          const s = rawArgs[0].trim();
          opts = (rawArgs[1] && typeof rawArgs[1] === 'object' ? rawArgs[1] : {}) as Record<string, unknown>;
          if (/^[0-9a-f-]{32,36}$/i.test(s)) targetRef = s;
          else playerName = s;
        } else if (rawArgs[0] && typeof rawArgs[0] === 'object') {
          opts = rawArgs[0] as Record<string, unknown>;
          if (typeof opts.targetRef === 'string') targetRef = opts.targetRef.trim();
          if (typeof opts.player === 'string') playerName = opts.player.trim();
        }
        if (!targetRef) {
          const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 32 });
          const target = (snap.entities ?? []).find(e => e.ref && e.username
            && (!playerName || e.username.toLowerCase() === playerName.toLowerCase()));
          if (!target?.ref) throw new SkillRunError('PLAYER_NOT_OBSERVED', `32 格内未观察到玩家 ${playerName ?? ''}`.trim());
          targetRef = target.ref;
        }
        const distance = typeof opts.distance === 'number' && Number.isFinite(opts.distance)
          ? Math.max(1, Math.min(16, opts.distance)) : 2;
        const durationMs = clampInt(opts.durationMs, 500, 30_000, 6_000);
        const res = await trackExecute(
          { type: 'operate', operation: { type: 'follow', targetRef, distance, durationMs } },
          { timeoutMs: durationMs + 5_000 },
        );
        return res.data ?? { followed: true, distance, durationMs };
      }
      case 'attack': {
        const arg = typeof rawArgs[0] === 'string' ? rawArgs[0].trim() : '';
        if (!arg) throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'sim.attack 需要实体 ref 或生物名');
        let targetRef = /^[0-9a-f-]{32,36}$/i.test(arg) ? arg : undefined;
        if (!targetRef) {
          const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 16 });
          const origin = snap.position ?? { x: 0, y: 0, z: 0 };
          const found = (snap.entities ?? [])
            .filter(e => e.ref && e.position && (e.name?.toLowerCase() === arg.toLowerCase() || e.username?.toLowerCase() === arg.toLowerCase()))
            .sort((a, b) => Math.hypot(a.position!.x - origin.x, a.position!.y - origin.y, a.position!.z - origin.z)
              - Math.hypot(b.position!.x - origin.x, b.position!.y - origin.y, b.position!.z - origin.z))[0];
          if (!found?.ref) throw new SkillRunError('TARGET_NOT_FOUND', `附近未找到可攻击目标 ${arg}`);
          targetRef = found.ref;
        }
        await trackExecute({ type: 'operate', operation: { type: 'look_at_entity', targetRef, part: 'body' } });
        const res = await trackExecute({ type: 'operate', operation: { type: 'attack_once', targetRef } });
        return res.data ?? { attacked: true, targetRef };
      }
      case 'toss':
      case 'drop': {
        const item = typeof rawArgs[0] === 'string' ? rawArgs[0].trim() : '';
        if (!item) throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'sim.toss/drop 需要物品名 item');
        const count = clampInt(rawArgs[1], 1, 64, 1);
        await trackExecute({ type: 'operate', operation: { type: 'toss', item, count } });
        return { tossed: item, count };
      }
      case 'mount': {
        const arg = typeof rawArgs[0] === 'string' ? rawArgs[0].trim() : '';
        if (!arg) throw new SkillRunError('INVALID_SCRIPT_ARGUMENT', 'sim.mount 需要载具实体 ref 或名称');
        let targetRef = /^[0-9a-f-]{32,36}$/i.test(arg) ? arg : undefined;
        if (!targetRef) {
          const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 16 });
          const origin = snap.position ?? { x: 0, y: 0, z: 0 };
          const found = (snap.entities ?? [])
            .filter(e => e.ref && e.position && e.name?.toLowerCase() === arg.toLowerCase())
            .sort((a, b) => Math.hypot(a.position!.x - origin.x, a.position!.y - origin.y, a.position!.z - origin.z)
              - Math.hypot(b.position!.x - origin.x, b.position!.y - origin.y, b.position!.z - origin.z))[0];
          if (!found?.ref) throw new SkillRunError('TARGET_NOT_FOUND', `附近未找到载具 ${arg}`);
          targetRef = found.ref;
        }
        const res = await trackExecute({ type: 'operate', operation: { type: 'mount', targetRef } });
        return res.data ?? { mounted: true, targetRef };
      }
      case 'dismount': {
        const res = await trackExecute({ type: 'operate', operation: { type: 'dismount' } });
        return res.data ?? { dismounted: true };
      }
      case 'wait': {
        const durationMs = clampInt(rawArgs[0], 50, 10_000, 250);
        await trackExecute({ type: 'operate', operation: { type: 'wait', durationMs } });
        return { waitedMs: durationMs };
      }
      case 'fight': {
        const opts = (rawArgs[0] && typeof rawArgs[0] === 'object' ? rawArgs[0] : {}) as Record<string, unknown>;
        const targetRefArg = typeof opts.targetRef === 'string' && opts.targetRef.trim() ? opts.targetRef.trim() : undefined;
        let resolvedRef = targetRefArg;
        if (!resolvedRef) {
          const entityNames = Array.isArray(opts.entityNames)
            ? opts.entityNames.filter((n): n is string => typeof n === 'string' && n.trim().length > 0).slice(0, 8)
            : typeof opts.targetName === 'string' && opts.targetName.trim() ? [opts.targetName.trim()] : [];
          const snap = trackQuery<SnapshotLike>({ type: 'snapshot', radius: 16 });
          const origin = snap.position ?? { x: 0, y: 0, z: 0 };
          const observed = trackQuery<{
            targets?: Array<{ ref?: string; name?: string; position?: Point }>;
          }>({
            type: 'observe_targets',
            entities: true,
            radius: clampInt(opts.radius, 2, 16, 12),
            limit: 8,
            ...(entityNames.length ? { entityNames } : { entityKinds: ['mob'] }),
          });
          const cand = (observed.targets ?? [])
            .filter(t => t.ref && t.position && t.name !== 'player')
            .sort((a, b) => Math.hypot(a.position!.x - origin.x, a.position!.y - origin.y, a.position!.z - origin.z)
              - Math.hypot(b.position!.x - origin.x, b.position!.y - origin.y, b.position!.z - origin.z))[0];
          if (!cand?.ref) throw new SkillRunError('TARGET_NOT_FOUND', 'sim.fight 未找到可交战目标');
          resolvedRef = cand.ref;
        }
        const res = await trackExecute({
          type: 'operate',
          operation: {
            type: 'engage_entity',
            targetRef: resolvedRef,
            durationMs: clampInt(opts.durationMs, 500, 30_000, 10_000),
            retreatHealth: typeof opts.retreatHealth === 'number' && Number.isFinite(opts.retreatHealth)
              ? Math.max(0, Math.min(19, opts.retreatHealth)) : 6,
            allowShield: opts.allowShield !== false,
            allowEat: opts.allowEat !== false,
            allowPlayerTarget: opts.allowPlayerTarget === true,
            playerSweepGuardDistance: typeof opts.playerSweepGuardDistance === 'number' && Number.isFinite(opts.playerSweepGuardDistance)
              ? Math.max(0, Math.min(6, opts.playerSweepGuardDistance)) : 2,
          },
        }, { timeoutMs: 35_000 });
        return res.data ?? {};
      }
      case 'log': {
        const msg = rawArgs.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ').slice(0, 200);
        if (shared.logs.length < MAX_LOGS) shared.logs.push(msg);
        ctx.report(msg);
        return true;
      }
      default:
        throw new SkillRunError('UNKNOWN_SCRIPT_API', `未知沙箱接口 sim.${method}`);
    }
  };

  const cleanupTimers = () => {
    clearTimeout(syncTimer);
    clearTimeout(wallTimer);
    syncTimer = undefined;
    wallTimer = undefined;
  };

  const armSyncWatchdog = () => {
    clearTimeout(syncTimer);
    if (settled || inFlightRpc) return;
    syncTimer = setTimeout(() => {
      if (settled || forcedStopRef.current) return;
      forcedStopRef.current = { code: 'SCRIPT_SYNC_TIMEOUT', message: `脚本连续同步计算超过 ${MAX_SYNC_SLICE_MS}ms（疑似死循环），已强制终止` };
      void worker?.terminate();
    }, MAX_SYNC_SLICE_MS);
    syncTimer.unref?.();
  };

  const effectiveTimeoutMs = Math.max(50, shared.deadlineMs - Date.now());

  let outcome!:
    | { ok: true; value: unknown }
    | { ok: false; code: string; message: string; syntaxError?: boolean; errorLine?: number };

  await new Promise<void>((resolve) => {
    const argsJson = JSON.stringify(params.args ?? {});
    worker = new Worker(WORKER_BOOTSTRAP_JS, {
      eval: true,
      workerData: { code: params.code, argsJson },
    });

    const finish = (res: typeof outcome) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      ctx.signal.removeEventListener('abort', onAbort);
      outcome = res;
      void worker?.terminate().finally(() => resolve());
    };

    const onAbort = () => {
      const reason = ctx.signal.reason;
      const isTimeout = reason instanceof ActionError && reason.code === 'TIMEOUT';
      forcedStopRef.current = {
        code: isTimeout ? 'TIMEOUT' : 'CANCELLED',
        message: reason instanceof Error ? reason.message : '脚本已取消',
        isCancel: !isTimeout,
      };
      void worker?.terminate();
    };

    if (ctx.signal.aborted) {
      onAbort();
      finish({ ok: false, code: forcedStopRef.current!.code, message: forcedStopRef.current!.message });
      return;
    }
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    wallTimer = setTimeout(() => {
      if (settled || forcedStopRef.current) return;
      forcedStopRef.current = { code: 'SCRIPT_TIMEOUT', message: `脚本总执行时间超过 ${effectiveTimeoutMs}ms，已强制终止` };
      void worker?.terminate();
    }, effectiveTimeoutMs);
    wallTimer.unref?.();

    armSyncWatchdog();

    worker.on('message', async (msg: WorkerMessage) => {
      if (settled) return;
      if (msg.kind === 'done') {
        let parsed: unknown = null;
        try { parsed = msg.jsonResult ? JSON.parse(msg.jsonResult) : null; } catch { parsed = null; }
        finish({ ok: true, value: parsed });
        return;
      }
      if (msg.kind === 'error') {
        const line = extractErrorLine(msg.stack);
        const code = msg.syntaxError
          ? 'SCRIPT_SYNTAX_ERROR'
          : (typeof msg.code === 'string' ? msg.code : 'SCRIPT_RUNTIME_ERROR');
        finish({
          ok: false,
          code,
          message: msg.message ?? '脚本执行异常',
          syntaxError: msg.syntaxError,
          errorLine: line,
        });
        return;
      }
      if (msg.kind === 'rpc') {
        inFlightRpc = true;
        clearTimeout(syncTimer);
        let ok = true;
        let jsonPayload = 'null';
        try {
          const parsedArgs = msg.jsonArgs ? JSON.parse(msg.jsonArgs) : [];
          const result = await handleRpc(msg.method, Array.isArray(parsedArgs) ? parsedArgs : []);
          const encoded = result === undefined ? 'null' : JSON.stringify(result);
          jsonPayload = encoded ?? 'null';
        } catch (err) {
          ok = false;
          const code = err instanceof SkillRunError || err instanceof ActionError ? err.code : 'RPC_ERROR';
          const message = err instanceof Error ? err.message : String(err);
          jsonPayload = JSON.stringify({ code, message });
        } finally {
          inFlightRpc = false;
        }
        if (!settled) {
          armSyncWatchdog();
          try {
            worker?.postMessage({ kind: 'rpc_reply', id: msg.id, ok, jsonPayload });
          } catch {
            // Worker already exiting
          }
        }
      }
    });

    worker.on('error', (err) => {
      finish({
        ok: false,
        code: forcedStopRef.current?.code ?? 'SCRIPT_WORKER_ERROR',
        message: forcedStopRef.current?.message ?? (err instanceof Error ? err.message : String(err)),
      });
    });

    worker.on('exit', (code) => {
      if (settled) return;
      if (forcedStopRef.current) {
        finish({ ok: false, code: forcedStopRef.current.code, message: forcedStopRef.current.message });
      } else {
        finish({ ok: false, code: 'SCRIPT_WORKER_EXIT', message: `沙箱 Worker 异常退出 (code=${code})` });
      }
    });
  });

  if (shared.pendingActionRef.current) {
    await shared.pendingActionRef.current.catch(() => {});
  }

  let inventoryDelta: Record<string, number> = {};
  if (isTopLevel) {
    let finalInv = initialInv;
    try {
      const endSnap = ctx.query<SnapshotLike>({ type: 'snapshot', radius: 8 });
      finalInv = inventoryMap(endSnap);
    } catch {
      // Keep initialInv if cancelled / disconnected
    }
    inventoryDelta = inventoryDeltaMap(initialInv, finalInv);
  }
  const hasPickup = isTopLevel && Object.keys(shared.scriptPickupTotals).length > 0;
  const collectionPayload = hasPickup
    ? { collection: { source: 'run_script_pickup' as const, items: shared.scriptPickupTotals } }
    : {};

  if (ctx.signal.aborted || forcedStopRef.current?.isCancel) {
    return {
      status: 'cancelled',
      output: {
        ok: false,
        cancelled: true,
        opsExecuted: shared.opsExecuted,
        queriesExecuted: shared.queriesExecuted,
        logs: shared.logs,
        inventoryDelta,
        ...collectionPayload,
      },
      error: {
        code: forcedStopRef.current?.code ?? 'CANCELLED',
        message: forcedStopRef.current?.message ?? '脚本执行已取消',
      },
    };
  }

  if (outcome.ok) {
    return {
      status: 'succeeded',
      output: {
        ok: true,
        result: safeJsonTruncate(outcome.value),
        opsExecuted: shared.opsExecuted,
        queriesExecuted: shared.queriesExecuted,
        logs: shared.logs,
        inventoryDelta,
        ...collectionPayload,
      },
    };
  }

  const localGrid = !isTopLevel || outcome.code === 'CANCELLED' ? undefined : safeLocalGrid(ctx);
  return {
    status: shared.opsExecuted > 0 ? 'partial' : 'failed',
    output: {
      ok: false,
      errorLine: outcome.errorLine ?? null,
      errorMessage: outcome.message,
      apiHint: SANDBOX_API_HINT,
      opsExecuted: shared.opsExecuted,
      queriesExecuted: shared.queriesExecuted,
      logs: shared.logs,
      inventoryDelta,
      ...(localGrid ? { localGrid } : {}),
      ...collectionPayload,
    },
    error: {
      code: outcome.code,
      message: outcome.errorLine ? `第 ${outcome.errorLine} 行: ${outcome.message}` : outcome.message,
    },
  };
}

export function createScriptSkills(learnedSkills?: LearnedSkillStore): {
  runScriptSkill: SkillDefinition<RunScriptParams>;
  runLearnedSkill: SkillDefinition<RunLearnedSkillParams>;
} {
  const runScriptSkill: SkillDefinition<RunScriptParams> = {
    id: 'run_script',
    description: '在隔离受控沙箱中执行一段异步 JS（含静态预检；sim.state() 含 32 格 entities 与坐标；sim.findPlayer(name?) 返回 32 格内玩家含 yawToPlayer/distance，切勿手写 Math.atan2(-dx,dz)；sim.moveToward(playerOrPos,{sprint?,jump?,durationMs?}) 自动精确面向目标移动/跳跑，每步建议 450~600ms 省步数；sim.farm({count?,radius?,seed?}) 一键在水边或附近清雪、用锄头犁草地并播种（种地首选，无需等现成农田），sim.till(x,y,z)/sim.plant(seed?,x,y,z) 可单格耕种；sim.inventory() 返回 {物品名:数量}；支持 move/sneak/jump/look/follow/moveTo/dig/place/lookAt/eat/smelt/enchant/anvil/useItem/attack/fight/toss/drop/mount/dismount/wait/callSkill/listSkills；若附 saveAs 沉淀技能，请用 args 参数化），支持超时/死循环强杀、单租约、自动自愈现场返回及 saveAs 验证后入库',
    inputSchema: runScriptParams,
    supportedVersions: ['1.21.1'],
    risk: 'low',
    requiredCapabilities: ['observe', 'navigate'],
    idempotent: false,
    async run(params, ctx) {
      const res = await executeSandboxedScript(params, ctx, { learnedSkills });
      if (res.status === 'succeeded' && params.saveAs && learnedSkills) {
        const dependencies = extractSkillDependencies(params.code);
        const saved = learnedSkills.upsert(
          {
            ...params.saveAs,
            code: params.code,
            defaultMaxOps: params.maxOps,
            dependencies,
          },
          { initialSuccess: true },
        );
        const prevOut = res.output && typeof res.output === 'object' ? res.output as Record<string, unknown> : {};
        return {
          ...res,
          output: {
            ...prevOut,
            savedSkill: {
              name: saved.name,
              version: saved.version,
              versionUpdated: true,
              ...(saved.dependencies.length > 0 ? { dependencies: saved.dependencies } : {}),
            },
          },
        };
      }
      return res;
    },
  };

  const runLearnedSkill: SkillDefinition<RunLearnedSkillParams> = {
    id: 'run_learned_skill',
    description: '按名称复用已沉淀并经验证的可学习脚本技能（自动跟踪成功/失败次数与 lastError，支持 sim.callSkill 组合调用，出错时返回源码、errorLine 与 localGrid 供修正升级）',
    inputSchema: runLearnedSkillParams,
    supportedVersions: ['1.21.1'],
    risk: 'low',
    requiredCapabilities: ['observe', 'navigate'],
    idempotent: false,
    async run(params, ctx) {
      const skill = learnedSkills?.get(params.name);
      if (!skill) {
        return {
          status: 'failed',
          error: {
            code: 'LEARNED_SKILL_NOT_FOUND',
            message: missingLearnedSkillMessage(params.name),
          },
          output: {
            ok: false,
            name: params.name,
          },
        };
      }
      const res = await executeSandboxedScript(
        {
          code: skill.code,
          args: params.args,
          maxOps: params.maxOps ?? skill.defaultMaxOps,
          timeoutMs: params.timeoutMs,
        },
        ctx,
        {
          learnedSkills,
          callStack: [skill.name],
          callDepth: 0,
        },
      );
      if (res.status === 'cancelled') return res;
      const succeeded = res.status === 'succeeded';
      const updated = learnedSkills?.recordOutcome(
        skill.name,
        succeeded,
        succeeded ? undefined : (res.error?.message ?? '执行失败'),
      );
      const learnedMeta = {
        name: skill.name,
        version: updated?.version ?? skill.version,
        successCount: updated?.successCount ?? (skill.successCount + (succeeded ? 1 : 0)),
        failCount: updated?.failCount ?? (skill.failCount + (succeeded ? 0 : 1)),
        ...(updated?.lastError ? { lastError: updated.lastError } : {}),
      };
      const prevOut = res.output && typeof res.output === 'object' ? res.output as Record<string, unknown> : {};
      return {
        ...res,
        output: {
          ...prevOut,
          learnedSkill: learnedMeta,
          ...(res.status !== 'succeeded' ? { sourceCode: skill.code } : {}),
        },
      };
    },
  };

  return { runScriptSkill, runLearnedSkill };
}

export const v2RunScriptSkill: SkillDefinition<RunScriptParams> = createScriptSkills().runScriptSkill;
