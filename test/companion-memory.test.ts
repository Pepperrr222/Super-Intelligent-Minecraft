import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  AUTO_EPISODE_DEDUPE_WINDOW_MS,
  MAX_LANDMARKS,
  MAX_EPISODES,
  MAX_LESSONS,
  MAX_PREFERENCES,
  applyCompanionMemoryOp,
  companionMemorySchema,
  companionMemoryOpSchema,
  emptyCompanionMemory,
  recordAutoEpisode,
  recordAutoLesson,
  retrieveCompanionMemory,
  searchCompanionMemory,
  summarizeCompanionMemory,
} from '../src/companion-memory.js';
import { AgentLoop } from '../src/agent-loop.js';
import { FileAgentStore, MemoryAgentStore } from '../src/agent-store.js';
import { packAgentContext } from '../src/agent-context.js';
import { ActionController } from '../src/controller.js';
import { TaskScheduler } from '../src/scheduler.js';
import { SkillRegistry } from '../src/skill-runtime.js';
import type { BasicOperation } from '../src/schema.js';

function until(check: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - start > ms) return reject(new Error('TIMEOUT'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function createMemoryHarness(
  handler: (payload: any) => unknown | Promise<unknown>,
  store: FileAgentStore | MemoryAgentStore = new MemoryAgentStore(),
) {
  const sent: Array<{ player: string; text: string }> = [];
  const operations: BasicOperation[] = [];
  const world: any = {
    version: '1.21.1',
    dimension: 'minecraft:overworld',
    position: { x: 120, y: 64, z: -30 },
    health: 20,
    food: 20,
    oxygen: 20,
    inWater: false,
    inLava: false,
    headBlock: 'air',
    feetBlock: 'air',
    heldItem: null,
    equipment: { hand: null, 'off-hand': null, head: null, torso: null, legs: null, feet: null },
    inventory: [] as Array<{ name: string; count: number }>,
    entities: [{ id: 1, ref: randomUUID(), entityKind: 'player', name: 'alice', username: 'alice', position: { x: 121, y: 64, z: -30 } }],
    window: null,
  };
  let nativeHook: ((op: BasicOperation) => Promise<any> | any) | undefined;
  let busy = false;
  const actions: any = {
    get busy() { return busy; },
    stop() {},
    query(query: any) {
      if (query.type === 'snapshot') return { status: 'succeeded', data: structuredClone(world) };
      if (query.type === 'container_memory') return { status: 'succeeded', data: { containers: [] } };
      if (query.type === 'verify') {
        const c = query.condition;
        if (c.kind === 'inventory_at_least') {
          const total = world.inventory.filter((i: any) => i.name === c.item).reduce((s: number, i: any) => s + i.count, 0);
          return { status: 'succeeded', data: { value: total >= c.count, observed: total } };
        }
        return { status: 'succeeded', data: { value: true } };
      }
      return { status: 'succeeded', data: {} };
    },
    async execute(action: any) {
      const op: BasicOperation = action.operation;
      operations.push(op);
      busy = true;
      try {
        const data = nativeHook ? await nativeHook(op) : { ok: true };
        return { action: 'operate', status: 'succeeded', evidence: 'api_complete', data: data ?? { ok: true }, startedAt: Date.now(), finishedAt: Date.now() };
      } finally {
        busy = false;
      }
    },
  };
  const controller = new ActionController(actions, new SkillRegistry());
  const scheduler = new TaskScheduler(controller);
  const transport = {
    onMessage: () => () => {},
    send: (player: string, text: string) => { sent.push({ player, text }); },
  };
  const model = {
    async complete(req: any) {
      const parsed = JSON.parse(req.user);
      const out = await handler(parsed.input ?? parsed);
      return JSON.stringify(out);
    },
  };
  const loop = new AgentLoop(transport, actions, controller, scheduler, {
    owners: ['alice'],
    model,
    store,
    validateOperations: () => undefined,
    survival: false,
  });
  let seq = 0;
  return {
    loop,
    world,
    sent,
    operations,
    setNative(fn?: (op: BasicOperation) => Promise<any> | any) { nativeHook = fn; },
    async message(text: string, player = 'alice') {
      await loop.handle({ id: `m-${randomUUID()}`, player, text, receivedAt: Date.now() });
    },
  };
}

// ---------------------------------------------------------------------------
// Pure CompanionMemory unit tests
// ---------------------------------------------------------------------------

test('CompanionMemory upserts, normalizes dimensions, deletes, and evicts oldest beyond cap', () => {
  const mem = emptyCompanionMemory();
  assert.equal(summarizeCompanionMemory(mem), undefined);

  const r1 = applyCompanionMemoryOp(mem, {
    op: 'set_landmark', name: '家', position: { x: 100, y: 64, z: -20 }, dimension: 'overworld', note: '出生点旁小屋',
  }, 'alice', 1000);
  assert.equal(r1.changed, true);
  assert.equal(mem.landmarks[0].dimension, 'minecraft:overworld');

  // Case-insensitive upsert updates existing entry rather than duplicating
  const r2 = applyCompanionMemoryOp(mem, {
    op: 'set_landmark', name: '家', position: { x: 102, y: 65, z: -18 }, dimension: 'minecraft:overworld',
  }, 'alice', 2000);
  assert.equal(r2.changed, true);
  assert.equal(mem.landmarks.length, 1);
  assert.deepEqual(mem.landmarks[0].position, { x: 102, y: 65, z: -18 });

  // Deleting non-existent returns changed=false; deleting existing removes it
  assert.equal(applyCompanionMemoryOp(mem, { op: 'delete_landmark', name: '不存在' }, 'alice', 2500).changed, false);
  assert.equal(applyCompanionMemoryOp(mem, { op: 'delete_landmark', name: '家' }, 'alice', 3000).changed, true);
  assert.equal(mem.landmarks.length, 0);

  // Fill beyond MAX_LANDMARKS -> oldest updatedAt evicted
  for (let i = 0; i < MAX_LANDMARKS + 2; i++) {
    applyCompanionMemoryOp(mem, {
      op: 'set_landmark', name: `spot-${i}`, position: { x: i, y: 64, z: 0 }, dimension: 'overworld',
    }, 'alice', 10_000 + i);
  }
  assert.equal(mem.landmarks.length, MAX_LANDMARKS);
  assert.equal(mem.landmarks.some(l => l.name === 'spot-0'), false);
  assert.equal(mem.landmarks.some(l => l.name === 'spot-1'), false);
  assert.equal(mem.landmarks.some(l => l.name === `spot-${MAX_LANDMARKS + 1}`), true);

  // Preferences upsert, delete, and cap
  for (let i = 0; i < MAX_PREFERENCES + 1; i++) {
    applyCompanionMemoryOp(mem, { op: 'set_preference', key: `pref-${i}`, value: `v-${i}` }, 'alice', 20_000 + i);
  }
  assert.equal(mem.preferences.length, MAX_PREFERENCES);
  assert.equal(mem.preferences.some(p => p.key === 'pref-0'), false);
  assert.equal(applyCompanionMemoryOp(mem, { op: 'delete_preference', key: 'pref-1' }, 'alice', 30_000).changed, true);

  const summary = summarizeCompanionMemory(mem);
  assert.ok(summary);
  assert.equal(summary.landmarks[0].name, `spot-${MAX_LANDMARKS + 1}`, 'most recently updated landmark first');
});

test('companionMemoryOpSchema rejects non-integer or out-of-bounds world coordinates', () => {
  assert.equal(companionMemoryOpSchema.safeParse({
    op: 'set_landmark', name: 'bad', position: { x: 1.5, y: 64, z: 0 }, dimension: 'overworld',
  }).success, false);
  assert.equal(companionMemoryOpSchema.safeParse({
    op: 'set_landmark', name: 'bad', position: { x: 99_999_999, y: 64, z: 0 }, dimension: 'overworld',
  }).success, false);
  assert.equal(companionMemoryOpSchema.safeParse({
    op: 'set_landmark', name: 'ok', position: { x: 100, y: 64, z: -20 }, dimension: 'overworld',
  }).success, true);
});

test('CompanionMemory legacy saves parse cleanly and default the new collections', () => {
  const parsed = companionMemorySchema.parse({
    landmarks: [{
      name: '家', position: { x: 120, y: 64, z: -30 }, dimension: 'minecraft:overworld',
      note: '主基地', owner: 'alice', updatedAt: 1000,
    }],
    preferences: [{ key: '常用箱子', value: '铁锭放右边箱子', owner: 'alice', updatedAt: 1000 }],
  });
  assert.deepEqual(parsed.lessons, []);
  assert.deepEqual(parsed.episodes, []);
  const summary = summarizeCompanionMemory(parsed);
  assert.ok(summary);
  assert.equal(summary.landmarks.length, 1);
  assert.equal(summary.lessons, undefined);
  assert.equal(summary.episodes, undefined);
});

test('CompanionMemory lessons merge overlapping failures, accumulate hitCount, enforce the cap, and delete by id or situation', () => {
  const mem = emptyCompanionMemory();
  const first = applyCompanionMemoryOp(mem, {
    op: 'add_lesson',
    situation: '在熔岩湖边上挖矿',
    lesson: '先垫方块再挖，别直接站在岩浆旁边',
    tags: ['熔岩', 'lava'],
  }, 'alice', 1000);
  assert.equal(first.changed, true);
  assert.equal(first.lesson?.hitCount, 1);
  assert.equal(first.lesson?.source, 'model');
  assert.deepEqual(first.lesson?.tags, ['熔岩', 'lava']);

  // Exact repeat merges and bumps hitCount; tags are unioned without duplicates.
  applyCompanionMemoryOp(mem, {
    op: 'add_lesson',
    situation: '在熔岩湖边上挖矿',
    lesson: '先垫方块再挖，别直接站在岩浆旁边',
    tags: ['lava', '安全'],
    source: 'player',
  }, 'alice', 2000);
  assert.equal(mem.lessons.length, 1);
  assert.equal(mem.lessons[0].hitCount, 2);
  assert.equal(mem.lessons[0].source, 'player');
  assert.deepEqual(new Set(mem.lessons[0].tags), new Set(['熔岩', 'lava', '安全']));

  // Highly overlapping Chinese situations merge rather than creating another row.
  applyCompanionMemoryOp(mem, {
    op: 'add_lesson',
    situation: '在熔岩湖边挖矿会掉下去',
    lesson: '先用方块围住，再斜向挖掘',
    tags: ['安全'],
  }, 'alice', 3000);
  assert.equal(mem.lessons.length, 1, 'high-overlap situations must merge');
  assert.equal(mem.lessons[0].hitCount, 3);

  assert.equal(applyCompanionMemoryOp(mem, {
    op: 'delete_lesson', idOrSituation: mem.lessons[0].id.toUpperCase(),
  }, 'alice', 4000).changed, true);
  assert.equal(mem.lessons.length, 0);
  applyCompanionMemoryOp(mem, {
    op: 'add_lesson', situation: 'Mine straight down is risky', lesson: 'Never dig straight down',
  }, 'alice', 5000);
  assert.equal(applyCompanionMemoryOp(mem, {
    op: 'delete_lesson', idOrSituation: 'mine straight down is risky',
  }, 'alice', 6000).changed, true);

  // Cap eviction prefers the lowest hitCount, then the least recently updated entry.
  const capped = emptyCompanionMemory();
  for (let i = 0; i < MAX_LESSONS; i++) {
    applyCompanionMemoryOp(capped, {
      op: 'add_lesson', situation: `situation-${i}`, lesson: `lesson-${i}`,
    }, 'alice', 1000 + i);
  }
  capped.lessons[0].hitCount = 5;
  capped.lessons[0].updatedAt = 0;
  applyCompanionMemoryOp(capped, {
    op: 'add_lesson', situation: 'situation-new', lesson: 'lesson-new',
  }, 'alice', 100_000);
  assert.equal(capped.lessons.length, MAX_LESSONS);
  assert.equal(capped.lessons.some(lesson => lesson.situation === 'situation-0'), true, 'high hitCount protects even the oldest lesson');
  assert.equal(capped.lessons.some(lesson => lesson.situation === 'situation-1'), false, 'lowest hitCount and oldest update is evicted first');
});

test('CompanionMemory episodes normalize locations, delete by id, and evict the oldest beyond cap', () => {
  const mem = emptyCompanionMemory();
  const added = applyCompanionMemoryOp(mem, {
    op: 'add_episode',
    summary: '在熔岩湖附近救下玩家',
    outcome: 'discovery',
    location: { x: 10, y: 64, z: -20, dimension: 'overworld' },
    tags: ['熔岩湖', '救援'],
  }, 'alice', 1000);
  assert.equal(added.changed, true);
  assert.equal(added.episode?.outcome, 'discovery');
  assert.equal(added.episode?.location?.dimension, 'minecraft:overworld');
  assert.deepEqual(added.episode?.tags, ['熔岩湖', '救援']);
  const id = added.episode!.id;
  assert.equal(applyCompanionMemoryOp(mem, { op: 'delete_episode', id: id.toUpperCase() }, 'alice', 1500).changed, true);
  assert.equal(mem.episodes.length, 0);

  for (let i = 0; i < MAX_EPISODES; i++) {
    applyCompanionMemoryOp(mem, {
      op: 'add_episode', summary: `episode-${i}`, outcome: 'note',
    }, 'alice', 2000 + i);
  }
  applyCompanionMemoryOp(mem, {
    op: 'add_episode', summary: 'episode-new', outcome: 'completed',
  }, 'alice', 200_000);
  assert.equal(mem.episodes.length, MAX_EPISODES);
  assert.equal(mem.episodes.some(episode => episode.summary === 'episode-0'), false);
  assert.equal(mem.episodes.some(episode => episode.summary === 'episode-new'), true);
});

test('recordAutoEpisode dedupes recent repeats while recordAutoLesson merges and accumulates hitCount without an LLM', () => {
  const state: { companionMemory?: ReturnType<typeof emptyCompanionMemory> } = {};
  const firstEpisode = recordAutoEpisode(state, {
    summary: '完成了收集 16 个铁锭',
    outcome: 'completed',
    location: { x: 120, y: 64, z: -30, dimension: 'overworld' },
    tags: ['mining'],
    owner: 'alice',
  }, 10_000);
  assert.equal(firstEpisode.changed, true);
  assert.equal(firstEpisode.episode?.outcome, 'completed');
  assert.equal(firstEpisode.episode?.location?.dimension, 'minecraft:overworld');
  assert.equal(firstEpisode.episode?.owner, 'alice');

  const duplicateEpisode = recordAutoEpisode(state, {
    summary: '完成了收集 16 个铁锭',
    outcome: 'completed',
    owner: 'alice',
  }, 11_000);
  assert.equal(duplicateEpisode.changed, false);
  assert.equal(state.companionMemory?.episodes.length, 1);
  const laterEpisode = recordAutoEpisode(state, {
    summary: '完成了收集 16 个铁锭',
    outcome: 'completed',
    owner: 'alice',
  }, 11_000 + AUTO_EPISODE_DEDUPE_WINDOW_MS + 1);
  assert.equal(laterEpisode.changed, true);
  assert.equal(state.companionMemory?.episodes.length, 2);

  const firstLesson = recordAutoLesson(state, {
    situation: '在岩浆边挖矿',
    lesson: '先用方块围住，再斜向挖掘',
    tags: ['熔岩'],
    owner: 'alice',
  }, 20_000);
  assert.equal(firstLesson.changed, true);
  assert.equal(firstLesson.lesson?.source, 'auto');
  assert.equal(firstLesson.lesson?.hitCount, 1);
  const repeatLesson = recordAutoLesson(state, {
    situation: '在岩浆边挖矿',
    lesson: '先用方块围住，再斜向挖掘',
    tags: ['安全'],
    owner: 'alice',
  }, 21_000);
  assert.equal(repeatLesson.changed, true);
  assert.equal(state.companionMemory?.lessons.length, 1);
  assert.equal(repeatLesson.lesson?.hitCount, 2);
  assert.deepEqual(new Set(repeatLesson.lesson?.tags), new Set(['熔岩', '安全']));

  const summary = summarizeCompanionMemory(state.companionMemory);
  assert.ok(summary);
  assert.equal(summary.lessons?.length, 1);
  assert.equal(summary.episodes?.length, 2);
});

test('retrieveCompanionMemory ranks bilingual query matches, same-dimension proximity, and bounded slices', () => {
  const mem = emptyCompanionMemory();
  applyCompanionMemoryOp(mem, {
    op: 'set_landmark', name: 'near-home', position: { x: 0, y: 64, z: 0 }, dimension: 'overworld',
  }, 'alice', 1000);
  applyCompanionMemoryOp(mem, {
    op: 'set_landmark', name: 'far-home', position: { x: 500, y: 64, z: 0 }, dimension: 'overworld',
  }, 'alice', 2000);
  applyCompanionMemoryOp(mem, {
    op: 'set_landmark', name: 'nether-portal', position: { x: 0, y: 64, z: 0 }, dimension: 'nether',
  }, 'alice', 9000);
  applyCompanionMemoryOp(mem, {
    op: 'add_lesson', situation: '下矿洞前先插火把', lesson: '别垂直往下挖，先斜着挖两格',
    tags: ['挖矿', '熔岩', 'lava'], source: 'player',
  }, 'alice', 3000);
  applyCompanionMemoryOp(mem, {
    op: 'add_lesson', situation: 'Craft a shield before fighting skeletons',
    lesson: 'Hold the shield in off-hand and back off', tags: ['iron_sword', 'combat'],
  }, 'alice', 4000);
  applyCompanionMemoryOp(mem, {
    op: 'add_episode', summary: '在熔岩湖附近救下玩家并建了避难所', outcome: 'discovery',
    location: { x: 30, y: 64, z: 10, dimension: 'overworld' }, tags: ['熔岩湖', 'shelter'],
  }, 'alice', 5000);
  applyCompanionMemoryOp(mem, {
    op: 'set_preference', key: 'base_style', value: 'oak planks',
  }, 'alice', 6000);

  const slice = retrieveCompanionMemory(mem, {
    query: '熔岩',
    position: { x: 0, y: 64, z: 0 },
    dimension: 'overworld',
    landmarkLimit: 1,
    preferenceLimit: 1,
    lessonLimit: 1,
    episodeLimit: 1,
  });
  assert.ok(slice);
  assert.equal(slice.landmarks.length, 1);
  assert.equal(slice.landmarks[0].name, 'near-home', 'same-dimension proximity outranks newer distant landmarks');
  assert.equal(slice.lessons.length, 1);
  assert.equal(slice.lessons[0].situation, '下矿洞前先插火把');
  assert.equal(slice.episodes.length, 1);
  assert.equal(slice.episodes[0].outcome, 'discovery');
  assert.equal(slice.preferences.length, 1);

  const chineseBigram = retrieveCompanionMemory(mem, { query: '矿洞', lessonLimit: 1, episodeLimit: 0, landmarkLimit: 0, preferenceLimit: 0 });
  assert.equal(chineseBigram?.lessons[0].situation, '下矿洞前先插火把');
  const englishQuery = retrieveCompanionMemory(mem, { query: 'shield', lessonLimit: 1, episodeLimit: 0, landmarkLimit: 0, preferenceLimit: 0 });
  assert.equal(englishQuery?.lessons[0].situation, 'Craft a shield before fighting skeletons');

  assert.equal(retrieveCompanionMemory(undefined), undefined);
  assert.equal(retrieveCompanionMemory(emptyCompanionMemory()), undefined);
});

test('searchCompanionMemory filters by kind, respects limit, and matches English/underscore tokens', () => {
  const mem = emptyCompanionMemory();
  applyCompanionMemoryOp(mem, {
    op: 'add_lesson', situation: 'Craft a shield before fighting skeletons',
    lesson: 'Hold the shield in off-hand and back off', tags: ['iron_sword', 'combat'],
  }, 'alice', 1000);
  applyCompanionMemoryOp(mem, {
    op: 'add_lesson', situation: '下矿洞前先插火把', lesson: '别垂直往下挖', tags: ['lava'],
  }, 'alice', 2000);
  applyCompanionMemoryOp(mem, {
    op: 'add_episode', summary: '在熔岩湖附近救下玩家', outcome: 'discovery',
  }, 'alice', 3000);

  const lessonHits = searchCompanionMemory(mem, 'shield', { kinds: ['lessons'], limit: 1 });
  assert.equal(lessonHits.length, 1);
  assert.equal(lessonHits[0].kind, 'lessons');
  assert.equal((lessonHits[0].entry as any).situation, 'Craft a shield before fighting skeletons');

  const underscoreHits = searchCompanionMemory(mem, 'iron_sword', { kinds: ['lessons'] });
  assert.equal(underscoreHits.length, 1);
  assert.equal((underscoreHits[0].entry as any).situation, 'Craft a shield before fighting skeletons');

  const chineseHits = searchCompanionMemory(mem, '熔岩', { kinds: ['episodes'] });
  assert.equal(chineseHits.length, 1);
  assert.equal(chineseHits[0].kind, 'episodes');
  assert.equal(searchCompanionMemory(mem, 'shield', { kinds: ['preferences'] }).length, 0);
  assert.equal(searchCompanionMemory(undefined, 'shield').length, 0);
});

test('companionMemoryOpSchema accepts the new lesson and episode operations and rejects invalid fields', () => {
  assert.equal(companionMemoryOpSchema.safeParse({
    op: 'add_lesson', situation: 's', lesson: 'l',
  }).success, true);
  assert.equal(companionMemoryOpSchema.safeParse({
    op: 'add_lesson', situation: 's', lesson: 'l', source: 'guessed',
  }).success, false);
  assert.equal(companionMemoryOpSchema.safeParse({
    op: 'delete_lesson', idOrSituation: 'lesson-1',
  }).success, true);
  assert.equal(companionMemoryOpSchema.safeParse({
    op: 'add_episode', summary: 's', outcome: 'discovery',
    location: { x: 1, y: 64, z: -2, dimension: 'overworld' },
  }).success, true);
  assert.equal(companionMemoryOpSchema.safeParse({
    op: 'add_episode', summary: 's', outcome: 'unknown',
  }).success, false);
  assert.equal(companionMemoryOpSchema.safeParse({
    op: 'add_episode', summary: 's', tags: ['1', '2', '3', '4', '5', '6', '7', '8', '9'],
  }).success, false);
  assert.equal(companionMemoryOpSchema.safeParse({
    op: 'delete_episode', id: 'episode-1',
  }).success, true);
  assert.equal(companionMemoryOpSchema.safeParse({
    op: 'add_episode', summary: 's', location: { x: 1.5, y: 64, z: 0, dimension: 'overworld' },
  }).success, false);
});

// ---------------------------------------------------------------------------
// Cross-restart persistence & V2 AgentLoop integration tests
// ---------------------------------------------------------------------------

test('V2 remember persists landmarks and preferences across restarts via FileAgentStore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-memory-'));
  const file = join(dir, 'agent.jsonl');
  try {
    const store1 = new FileAgentStore(file);
    const h1 = createMemoryHarness((p) => {
      assert.equal(p.trigger, 'player_message');
      return {
        kind: 'remember',
        operations: [
          { op: 'set_landmark', name: '家', position: { x: 120, y: 64, z: -30 }, dimension: 'overworld', note: '主基地' },
          { op: 'set_preference', key: '常用箱子', value: '铁锭放右边箱子' },
        ],
        reply: '已记住「家」(120, 64, -30) 和你的箱子偏好。',
      };
    }, store1);
    await h1.message('记住这里是我家，以后铁锭放右边箱子');
    await h1.loop.whenIdle();
    h1.loop.stop();
    await h1.loop.whenIdle();

    // Restart with a fresh FileAgentStore and fresh AgentLoop
    let seenMemory: any;
    const store2 = new FileAgentStore(file);
    const h2 = createMemoryHarness((p) => {
      seenMemory = p.companionMemory;
      return { kind: 'respond', text: '记得，你家在主世界 (120, 64, -30)。' };
    }, store2);
    await h2.message('还记得我家在哪吗？');
    await h2.loop.whenIdle();
    h2.loop.stop();
    await h2.loop.whenIdle();

    assert.ok(seenMemory);
    assert.equal(seenMemory.landmarks.length, 1);
    assert.equal(seenMemory.landmarks[0].name, '家');
    assert.deepEqual(seenMemory.landmarks[0].position, { x: 120, y: 64, z: -30 });
    assert.equal(seenMemory.landmarks[0].dimension, 'minecraft:overworld');
    assert.equal(seenMemory.preferences[0].key, '常用箱子');
    assert.equal(seenMemory.preferences[0].value, '铁锭放右边箱子');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('V2 remember mid-batch persists memory without interrupting the active goal or batch', async () => {
  let releaseOp1!: () => void;
  const h = createMemoryHarness((p) => {
    if (p.trigger === 'player_message') {
      if (p.message.text === '拿一个木头') {
        return {
          kind: 'goal', mode: 'new', objective: '拿 1 个木头',
          criteria: [{ id: 'w', text: '1 个木头', checks: [{ kind: 'inventory_at_least', item: 'oak_log', count: 1 }] }],
          assumptions: [],
        };
      }
      return {
        kind: 'remember',
        operations: [{ op: 'set_landmark', name: '矿洞', position: { x: 50, y: 32, z: -80 }, dimension: 'overworld' }],
        reply: '记住了，矿洞在 (50, 32, -80)，我继续把手头的活干完。',
      };
    }
    if (h.world.inventory.some((i: any) => i.name === 'oak_log' && i.count >= 1)) {
      assert.equal(p.companionMemory?.landmarks?.[0]?.name, '矿洞');
      return {
        kind: 'finish',
        assessment: {
          verdicts: [{ criterionId: 'w', verdict: 'met', evidenceIds: [p.freshEvidenceId], explanation: '已有木头' }],
          omittedRequirements: [],
          summary: '木头拿好了',
        },
      };
    }
    return { kind: 'propose', purpose: '分两步干活', operations: [{ type: 'wait', durationMs: 1 }, { type: 'wait', durationMs: 1 }] };
  });

  let opIndex = 0;
  h.setNative(async () => {
    opIndex++;
    if (opIndex === 1) await new Promise<void>(resolve => { releaseOp1 = resolve; });
    if (opIndex === 2) h.world.inventory.push({ name: 'oak_log', count: 1 });
    return { ok: true };
  });

  const g = h.message('拿一个木头');
  await until(() => Boolean(releaseOp1));
  const m = h.message('记住 50 32 -80 是矿洞');
  await until(() => (h.loop.snapshot.companionMemory?.landmarks.length ?? 0) === 1);
  releaseOp1();

  await Promise.all([g, m]);
  await h.loop.whenIdle();
  h.loop.stop();

  assert.equal(h.operations.length, 2, 'active batch must finish both steps without interruption');
  assert.equal(h.loop.snapshot.goal?.status, 'completed');
  assert.equal(h.loop.snapshot.companionMemory?.landmarks[0].name, '矿洞');
});

test('V2 repeated remember inside goal_step is bounded by readOnlyStepGuard', async () => {
  let rememberCalls = 0;
  const h = createMemoryHarness((p) => {
    if (p.trigger === 'player_message') {
      return {
        kind: 'goal', mode: 'new', objective: '循环记忆防失控测试',
        criteria: [{ id: 'c1', text: '持有钻石', checks: [{ kind: 'inventory_at_least', item: 'diamond', count: 1 }] }],
        assumptions: [],
      };
    }
    rememberCalls++;
    return {
      kind: 'remember',
      operations: [{ op: 'set_preference', key: 'k', value: `v-${rememberCalls}` }],
      reply: '已记录',
    };
  });

  await h.message('开始测试');
  await h.loop.whenIdle();
  h.loop.stop();

  assert.equal(rememberCalls, 9, 'readOnlyStepGuard must pause after exceeding 8 non-advancing remember steps');
  assert.equal(h.loop.snapshot.goal?.status, 'paused');
});

test('packAgentContext preserves companionMemory normally and compacts it cleanly under tight limits', () => {
  const payload = {
    goal: { objective: '回家', criteria: [{ id: 'c1', text: '回家' }] },
    companionMemory: {
      landmarks: Array.from({ length: 10 }, (_, i) => ({
        name: `地标-${i}`, position: { x: i * 10, y: 64, z: 0 }, dimension: 'minecraft:overworld', note: '一处重要坐标', owner: 'alice',
      })),
      preferences: [{ key: '习惯', value: '用橡木', owner: 'alice' }],
    },
    evidence: [],
  };
  const normal = packAgentContext(payload, 10_000);
  assert.equal(normal.companionMemory.landmarks.length, 10);

  const tight = packAgentContext(payload, 450);
  assert.equal(tight.companionMemory, undefined);
  assert.equal(tight.contextCompaction.companionMemory, 'omitted');
});
