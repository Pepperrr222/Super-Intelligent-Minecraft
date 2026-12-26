import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { fixture } from './fixtures.js';
import {
  RESOURCE_KNOWLEDGE,
  resolveBlockSearchTargets,
  analyzeSurvivalAffordances,
  AFFORDANCE_BRIEF_MAX_BYTES,
} from '../src/cognitive/mc-knowledge.js';
import {
  classifyPlayerMessageFast,
  SocialResponder,
  verifySocialReplyAgainstFacts,
  SOCIAL_SYSTEM_MAX_BYTES,
  SOCIAL_USER_MAX_BYTES,
} from '../src/cognitive/social-stream.js';
import {
  buildCompactSchemaGuide,
  projectCompactSkills,
  projectCompactCatalog,
  packCognitiveContext,
  contextByteSize,
  CONTEXT_PROTECTED_FIELDS,
} from '../src/cognitive/context-projector.js';
import {
  companionSkillCatalog,
  companionSkillBudget,
  companionSkillSchema,
  createCompanionSkills,
} from '../src/companion-skills.js';
import { ActionController } from '../src/controller.js';
import { availableOperations, operationCatalog } from '../src/basic-operations.js';
import { QUERY_CONTRACTS } from '../src/tool-contracts.js';
import { inputJsonSchema } from '../src/schema.js';
import { agentDecisionSchema } from '../src/agent-contract.js';
import type { LlmClient, LlmRequest } from '../src/llm.js';

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const textBytes = (value: string) => Buffer.byteLength(value, 'utf8');

// ---------------------------------------------------------------------------
// 1. MC 1.21.1 survival knowledge + target resolution
// ---------------------------------------------------------------------------

test('RESOURCE_KNOWLEDGE covers required resources with exact source mappings', () => {
  const required = [
    'food', 'wood', 'stone', 'coal', 'iron', 'fuel', 'wool', 'bed', 'torch', 'wheat', 'bread',
    'apple', 'sweet_berries', 'glow_berries', 'melon_slice', 'carrot', 'potato', 'beetroot',
    'pumpkin', 'beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cod', 'salmon',
  ];
  for (const key of required) {
    const entry = RESOURCE_KNOWLEDGE[key];
    assert.ok(entry, `missing RESOURCE_KNOWLEDGE.${key}`);
    assert.ok(['item', 'block', 'category'].includes(entry.kind), `${key}.kind`);
    assert.ok(Array.isArray(entry.sourceBlocks));
    assert.ok(Array.isArray(entry.sourceEntities));
    assert.ok(Array.isArray(entry.edibleItems));
    assert.ok(Array.isArray(entry.craftableFrom));
    assert.equal(typeof entry.notes, 'string');
    assert.ok(entry.notes.length > 0, `${key}.notes`);
  }

  assert.deepEqual(RESOURCE_KNOWLEDGE.sweet_berries!.sourceBlocks, ['sweet_berry_bush']);
  assert.deepEqual(RESOURCE_KNOWLEDGE.glow_berries!.sourceBlocks, ['cave_vines', 'cave_vines_plant']);
  assert.deepEqual(RESOURCE_KNOWLEDGE.melon_slice!.sourceBlocks, ['melon']);
  assert.deepEqual(RESOURCE_KNOWLEDGE.apple!.sourceBlocks, ['oak_leaves', 'dark_oak_leaves']);
  assert.deepEqual(RESOURCE_KNOWLEDGE.carrot!.sourceBlocks, ['carrots']);
  assert.deepEqual(RESOURCE_KNOWLEDGE.potato!.sourceBlocks, ['potatoes']);
  assert.deepEqual(RESOURCE_KNOWLEDGE.beetroot!.sourceBlocks, ['beetroots']);
  assert.deepEqual(RESOURCE_KNOWLEDGE.wheat!.sourceBlocks, ['wheat', 'hay_block']);

  for (const block of ['sweet_berry_bush', 'wheat', 'carrots', 'potatoes', 'beetroots', 'melon', 'pumpkin', 'hay_block']) {
    assert.ok(RESOURCE_KNOWLEDGE.food!.sourceBlocks.includes(block), `food sourceBlocks missing ${block}`);
  }
  for (const animal of ['cow', 'pig', 'sheep', 'chicken', 'rabbit', 'cod', 'salmon']) {
    assert.ok(RESOURCE_KNOWLEDGE.food!.sourceEntities.includes(animal), `food sourceEntities missing ${animal}`);
  }
  assert.ok(RESOURCE_KNOWLEDGE.beef!.sourceEntities.includes('cow'));
  assert.ok(RESOURCE_KNOWLEDGE.porkchop!.sourceEntities.includes('pig'));
  assert.ok(RESOURCE_KNOWLEDGE.mutton!.sourceEntities.includes('sheep'));
  assert.ok(RESOURCE_KNOWLEDGE.chicken!.sourceEntities.includes('chicken'));
  assert.ok(RESOURCE_KNOWLEDGE.rabbit!.sourceEntities.includes('rabbit'));
  assert.ok(RESOURCE_KNOWLEDGE.cod!.sourceEntities.includes('cod'));
  assert.ok(RESOURCE_KNOWLEDGE.salmon!.sourceEntities.includes('salmon'));
  assert.ok(RESOURCE_KNOWLEDGE.wool!.sourceEntities.includes('sheep'));
  assert.deepEqual(RESOURCE_KNOWLEDGE.bed!.sourceBlocks, []);
  assert.deepEqual(RESOURCE_KNOWLEDGE.torch!.sourceBlocks, []);
  assert.deepEqual(RESOURCE_KNOWLEDGE.bread!.sourceBlocks, []);

  const serialized = JSON.stringify(RESOURCE_KNOWLEDGE);
  const notesText = Object.values(RESOURCE_KNOWLEDGE).map(entry => entry.notes).join('\n');
  assert.ok(!serialized.includes('hunt_animals'), 'knowledge must never recommend nonexistent hunt_animals');
  assert.ok(notesText.includes('combat_engage(mode: "hunt")'));
});

test('resolveBlockSearchTargets maps items to blocks and routes entities to hunt/observe guidance', () => {
  const berries = resolveBlockSearchTargets(['sweet_berries', 'glow_berries']);
  assert.deepEqual(berries.validBlocks, ['sweet_berry_bush', 'cave_vines', 'cave_vines_plant']);
  assert.equal(berries.mappedFromItems.length, 2);
  assert.equal(berries.mappedFromItems[0]!.requested, 'sweet_berries');
  assert.deepEqual(berries.mappedFromItems[0]!.blocks, ['sweet_berry_bush']);
  assert.equal(berries.mappedFromItems[1]!.requested, 'glow_berries');
  assert.deepEqual(berries.mappedFromItems[1]!.blocks, ['cave_vines', 'cave_vines_plant']);
  assert.ok(berries.mappingNotes.length >= 2);
  assert.deepEqual(berries.entityTargets, []);
  assert.deepEqual(berries.unknownTargets, []);

  const apple = resolveBlockSearchTargets(['apple']);
  assert.deepEqual(apple.validBlocks, ['oak_leaves', 'dark_oak_leaves']);
  const melon = resolveBlockSearchTargets(['melon_slice']);
  assert.deepEqual(melon.validBlocks, ['melon']);
  const crops = resolveBlockSearchTargets(['carrot', 'potato', 'beetroot']);
  assert.deepEqual(crops.validBlocks, ['carrots', 'potatoes', 'beetroots']);
  const wheat = resolveBlockSearchTargets(['wheat']);
  assert.ok(wheat.validBlocks.includes('wheat'));

  // Direct block names and tags stay untouched.
  const direct = resolveBlockSearchTargets(['iron_ore', '#logs', 'stone']);
  assert.deepEqual(direct.validBlocks, ['iron_ore', '#logs', 'stone']);
  assert.equal(direct.mappedFromItems.length, 0);

  for (const entity of ['cow', 'rabbit', 'chicken', 'pig', 'sheep']) {
    const result = resolveBlockSearchTargets([entity]);
    assert.ok(result.entityTargets.includes(entity), `${entity} should be an entity target`);
    assert.ok(result.guidance, 'entity target must include guidance');
    assert.ok(result.guidance!.includes('combat_engage(mode: "hunt")'), result.guidance);
    assert.ok(result.guidance!.includes('observe_targets'), result.guidance);
    assert.ok(!result.guidance!.includes('hunt_animals'), result.guidance);
    assert.ok(result.mappingNotes.some(note => note.includes('combat_engage')));
  }

  // Mob-drop item names resolve to entity targets rather than illegal block searches.
  const beef = resolveBlockSearchTargets(['beef']);
  assert.ok(beef.entityTargets.includes('cow') && beef.entityTargets.includes('mooshroom'));
  assert.ok(beef.guidance!.includes('combat_engage(mode: "hunt")'));
  assert.ok(!beef.guidance!.includes('hunt_animals'));

  const bed = resolveBlockSearchTargets(['bed']);
  assert.deepEqual(bed.unresolvedTargets, ['bed']);
  assert.ok(bed.guidance && !bed.guidance.includes('hunt_animals'));

  const unknown = resolveBlockSearchTargets(['definitely_not_a_real_block']);
  assert.deepEqual(unknown.unknownTargets, ['definitely_not_a_real_block']);
  assert.ok(unknown.guidance);
});

// ---------------------------------------------------------------------------
// 2. Survival affordance analysis
// ---------------------------------------------------------------------------

test('analyzeSurvivalAffordances ranks eat/fetch/hunt/collect and stays under 700 bytes', () => {
  const base = { position: { x: 0, y: 64, z: 0 }, health: 20 };

  const backpack = analyzeSurvivalAffordances({
    ...base,
    food: 6,
    inventory: [{ name: 'bread', count: 2, food: true }],
  });
  assert.ok(backpack.needs.includes('food_urgent'));
  assert.equal(backpack.immediateOptions[0]!.action, 'eat');
  assert.equal(backpack.immediateOptions[0]!.item, 'bread');
  assert.ok(bytes(backpack) <= AFFORDANCE_BRIEF_MAX_BYTES);

  const containerMemory = {
    containers: [{
      id: 'c1', position: { x: 4, y: 64, z: 1 }, block: 'chest', status: 'observed',
      slots: [{ slot: 0, name: 'bread', count: 3 }],
    }],
  };
  const fromContainer = analyzeSurvivalAffordances({ ...base, food: 6, inventory: [] }, containerMemory);
  assert.equal(fromContainer.immediateOptions[0]!.action, 'fetch_items');
  assert.equal(fromContainer.immediateOptions[0]!.item, 'bread');
  assert.deepEqual(fromContainer.immediateOptions[0]!.position, { x: 4, y: 64, z: 1 });

  // Agent-context compacted container shape: { data: { containers: [{ items }] } }
  const compactContainer = analyzeSurvivalAffordances(
    { ...base, food: 6, inventory: [] },
    { data: { containers: [{ block: 'chest', position: { x: 2, y: 64, z: 2 }, items: [{ name: 'apple', count: 2 }] }] } },
  );
  assert.equal(compactContainer.immediateOptions[0]!.action, 'fetch_items');
  assert.equal(compactContainer.immediateOptions[0]!.item, 'apple');

  const hunt = analyzeSurvivalAffordances({
    ...base,
    food: 4,
    inventory: [],
    entities: [{ name: 'cow', entityKind: 'animal', position: { x: 5, y: 64, z: 2 } }],
  });
  assert.equal(hunt.immediateOptions[0]!.action, 'combat_engage(mode: "hunt")');
  assert.equal(hunt.immediateOptions[0]!.entity, 'cow');
  assert.equal(hunt.immediateOptions[0]!.count, 1);
  assert.deepEqual(hunt.immediateOptions[0]!.position, { x: 5, y: 64, z: 2 });

  const berries = analyzeSurvivalAffordances({
    ...base,
    food: 4,
    inventory: [],
    nearbyBlocks: [{ name: 'sweet_berry_bush', position: { x: 2, y: 64, z: 1 } }],
  });
  assert.equal(berries.immediateOptions[0]!.action, 'collect_block');
  assert.equal(berries.immediateOptions[0]!.block, 'sweet_berry_bush');

  const hay = analyzeSurvivalAffordances({
    ...base,
    food: 4,
    inventory: [],
    nearbyBlocks: [{ name: 'hay_block', position: { x: -3, y: 64, z: 0 } }],
  });
  assert.equal(hay.immediateOptions[0]!.action, 'collect_block');
  assert.equal(hay.immediateOptions[0]!.block, 'hay_block');

  // Ranking: backpack eat before container fetch before nearby hunt before block collection.
  const ranked = analyzeSurvivalAffordances({
    ...base,
    food: 4,
    inventory: [{ name: 'bread', count: 1 }],
    entities: [{ name: 'pig', position: { x: 3, y: 64, z: 0 } }],
    nearbyBlocks: [{ name: 'carrots', position: { x: 1, y: 64, z: 0 } }],
  }, containerMemory);
  assert.deepEqual(
    ranked.immediateOptions.map(option => option.action),
    ['eat', 'fetch_items', 'combat_engage(mode: "hunt")', 'collect_block'],
  );

  const none = analyzeSurvivalAffordances({ ...base, food: 4, inventory: [] });
  assert.ok(none.needs.includes('food_urgent'));
  const explore = none.immediateOptions[0]!;
  assert.equal(explore.action, 'explore_for_resource');
  assert.ok(explore.blocks && explore.blocks.length > 0);
  assert.ok(explore.blocks!.every(block => !['apple', 'glow_berries', 'melon_slice'].includes(block)));
  assert.ok(explore.blocks!.includes('sweet_berry_bush'));
  assert.ok(none.avoidTargets?.includes('apple'));
  assert.ok(none.avoidTargets?.includes('glow_berries'));
  assert.ok(none.avoidTargets?.includes('melon_slice'));
  assert.match(JSON.stringify(none), /apple/);
  assert.match(JSON.stringify(none), /glow_berries/);
  assert.match(JSON.stringify(none), /草地|村庄|水边/);
  assert.ok(bytes(none) <= AFFORDANCE_BRIEF_MAX_BYTES);

  const healthLow = analyzeSurvivalAffordances({ ...base, food: 20, health: 8, inventory: [] });
  assert.ok(healthLow.needs.includes('health_low'));
  const objectiveFood = analyzeSurvivalAffordances({ ...base, food: 20, inventory: [] }, undefined, '帮我找点食物');
  assert.ok(objectiveFood.needs.includes('food_needed'));
  const objectiveWood = analyzeSurvivalAffordances({ ...base, food: 20, inventory: [] }, undefined, '去砍树收集木头');
  assert.ok(objectiveWood.needs.includes('wood_needed'));
  const objectiveIron = analyzeSurvivalAffordances({ ...base, food: 20, inventory: [] }, undefined, '挖点铁矿石');
  assert.ok(objectiveIron.needs.includes('iron_needed'));

  for (const brief of [backpack, fromContainer, compactContainer, hunt, berries, hay, ranked, none, healthLow, objectiveFood, objectiveWood, objectiveIron]) {
    assert.ok(bytes(brief) <= AFFORDANCE_BRIEF_MAX_BYTES, `brief exceeded ${AFFORDANCE_BRIEF_MAX_BYTES} bytes`);
    assert.ok(!JSON.stringify(brief).includes('hunt_animals'));
  }
});

// ---------------------------------------------------------------------------
// 3. PIANO social stream routing + read-only responder
// ---------------------------------------------------------------------------

test('classifyPlayerMessageFast separates non-interrupting social chat from executive changes', () => {
  const socialCases: Array<[string, string]> = [
    ['你在干嘛', 'status_query'],
    ['背包有什么', 'inventory_query'],
    ['还有几根木头', 'inventory_query'],
    ['你在哪', 'position_query'],
    ['血量多少', 'health_query'],
    ['刚才记的地标在哪', 'memory_query'],
    ['你好', 'greeting'],
    ['干得不错', 'chitchat'],
    ['加油', 'chitchat'],
  ];
  for (const [messageText, category] of socialCases) {
    const decision = classifyPlayerMessageFast({ messageText });
    assert.equal(decision.kind, 'social_reply', `${messageText}: ${JSON.stringify(decision)}`);
    if (decision.kind === 'social_reply') assert.equal(decision.category, category, messageText);
  }

  const executiveCases = [
    '帮我砍树', '挖矿', '停止', '取消', '继续', '记住这里', '忘掉矿洞地标',
    '改叫我老大', '先砍树再做木镐', '开干', '种地',
  ];
  for (const messageText of executiveCases) {
    const decision = classifyPlayerMessageFast({ messageText });
    assert.equal(decision.kind, 'executive', `${messageText}: ${JSON.stringify(decision)}`);
  }

  for (const messageText of ['到了', '这里']) {
    assert.equal(classifyPlayerMessageFast({ messageText, isFollowing: true }).kind, 'executive');
    assert.equal(classifyPlayerMessageFast({ messageText, isFollowing: false }).kind, 'social_reply');
  }

  assert.equal(classifyPlayerMessageFast({ messageText: '是的' }).kind, 'social_reply');
  assert.equal(classifyPlayerMessageFast({ messageText: '是的', awaitingPlayerReply: true }).kind, 'executive');
  assert.equal(classifyPlayerMessageFast({ messageText: '嗯嗯' }).kind, 'social_reply');
});

test('SocialResponder uses one bounded fast-LLM call, verifies facts, and never writes game state', async () => {
  const requests: LlmRequest[] = [];
  let primaryCalls = 0;
  const fastLlm: LlmClient = {
    async complete(request) {
      requests.push(request);
      return '我在砍树呢。';
    },
  };
  const primaryLlm: LlmClient = {
    async complete() {
      primaryCalls++;
      return 'primary should not be called';
    },
  };
  const factLedger = {
    activeAction: { skill: 'gather_wood' },
    health: 18,
    food: 16,
    position: { x: 10, y: 64, z: -3 },
    inventory: [{ name: 'oak_log', count: 3 }, { name: 'bread', count: 2 }],
    memory: { landmarks: [{ name: '家', position: { x: 1, y: 64, z: 2 } }] },
  };
  const responder = new SocialResponder({ fastLlm, primaryLlm, factLedger });
  const result = await responder.respond('你在干嘛');
  assert.equal(result.handled, true);
  if (result.handled) {
    assert.equal(result.source, 'llm');
    assert.equal(result.reply, '我在砍树呢。');
    assert.ok(result.promptBytes!.system <= SOCIAL_SYSTEM_MAX_BYTES);
    assert.ok(result.promptBytes!.user <= SOCIAL_USER_MAX_BYTES);
  }
  assert.equal(requests.length, 1);
  assert.equal(primaryCalls, 0);
  assert.ok(textBytes(requests[0]!.system) < 1_500);
  assert.ok(textBytes(requests[0]!.user) < 2_000);

  // Huge facts/persona/recent chat must still fit the tiny bounded prompt budget.
  const hugeRequests: LlmRequest[] = [];
  const hugeResponder = new SocialResponder({
    fastLlm: { async complete(request) { hugeRequests.push(request); return '你好呀。'; } },
    persona: { name: '小伴', role: '伙伴', personality: ['靠谱'], speakingStyle: '自然', customInstructions: 'x'.repeat(5000) },
    factLedger: { blob: 'v'.repeat(20_000), activeAction: { skill: 'gather_wood' } },
    memory: { blob: 'm'.repeat(10_000) },
    recentChat: Array.from({ length: 30 }, (_, index) => ({ player: '玩家', text: `历史消息${index}-` + 'z'.repeat(300) })),
  });
  const hugeResult = await hugeResponder.respond('你好');
  assert.equal(hugeResult.handled, true);
  assert.equal(hugeRequests.length, 1);
  assert.ok(textBytes(hugeRequests[0]!.system) <= SOCIAL_SYSTEM_MAX_BYTES);
  assert.ok(textBytes(hugeRequests[0]!.user) <= SOCIAL_USER_MAX_BYTES);
  assert.equal(verifySocialReplyAgainstFacts('你好呀。', { blob: 'v'.repeat(100) }), true);
});

test('SocialResponder rejects fabricated completion/action claims and stays grounded in factLedger', async () => {
  const liar = new SocialResponder({
    fastLlm: { async complete() { return '我已经做好木镐了。'; } },
    factLedger: { inventory: [], completed: false },
  });
  const rejected = await liar.respond('你在干嘛');
  assert.equal(rejected.handled, false);
  if (!rejected.handled) assert.equal(rejected.reason, 'SOCIAL_FACT_ALIGNMENT_REJECTED');

  const noFollow = new SocialResponder({
    fastLlm: { async complete() { return '我现在正在跟着你。'; } },
    factLedger: { following: false },
  });
  const followRejected = await noFollow.respond('你在干嘛');
  assert.equal(followRejected.handled, false);

  const numberLiar = new SocialResponder({
    fastLlm: { async complete() { return '背包里有 99 根木头。'; } },
    factLedger: { inventory: [{ name: 'oak_log', count: 3 }] },
  });
  const numberRejected = await numberLiar.respond('背包有什么');
  assert.equal(numberRejected.handled, false);

  const truthful = new SocialResponder({
    fastLlm: { async complete() { return '背包里有 3 根 oak_log。'; } },
    factLedger: { inventory: [{ name: 'oak_log', count: 3 }] },
  });
  const accepted = await truthful.respond('背包有什么');
  assert.equal(accepted.handled, true);

  // Deterministic no-LLM fallback uses facts.
  const silent = new SocialResponder({ factLedger: { health: 17, food: 14, position: { x: 7, y: 64, z: -2 } } });
  const health = await silent.respond('血量多少');
  assert.equal(health.handled, true);
  if (health.handled) {
    assert.equal(health.source, 'deterministic');
    assert.match(health.reply, /17/);
    assert.match(health.reply, /14/);
  }
  const position = await silent.respond('你在哪');
  assert.equal(position.handled, true);
  if (position.handled) {
    assert.match(position.reply, /7/);
    assert.match(position.reply, /-2/);
  }

  const inventory = await new SocialResponder({ factLedger: { inventory: [{ name: 'oak_log', count: 3 }] } }).respond('背包有什么');
  assert.equal(inventory.handled, true);
  if (inventory.handled) assert.match(inventory.reply, /oak_log.*3/);

  const memory = await new SocialResponder({
    factLedger: { memory: { landmarks: [{ name: '家', position: { x: 1, y: 64, z: 2 } }] } },
  }).respond('刚才记的地标在哪');
  assert.equal(memory.handled, true);
  if (memory.handled) assert.match(memory.reply, /家/);

  const status = await new SocialResponder({ factLedger: { activeAction: { skill: 'gather_wood' } } }).respond('你在干嘛');
  assert.equal(status.handled, true);
  if (status.handled) assert.match(status.reply, /gather_wood/);

  const idle = await new SocialResponder({ factLedger: {} }).respond('你在干嘛');
  assert.equal(idle.handled, true);
  if (idle.handled) assert.match(idle.reply, /没在忙|等你安排/);
});

test('SocialResponder never interrupts for executive chat, respects timeout/abort, and makes zero calls when executive', async () => {
  let calls = 0;
  const client: LlmClient = {
    async complete() {
      calls++;
      return '好的';
    },
  };
  const responder = new SocialResponder({ fastLlm: client, factLedger: {} });
  const executive = await responder.respond('帮我砍树');
  assert.equal(executive.handled, false);
  if (!executive.handled) assert.equal(executive.reason, 'EXECUTIVE_INTENT');
  assert.equal(calls, 0);

  const awaiting = await responder.respond({ message: '是的', awaitingPlayerReply: true });
  assert.equal(awaiting.handled, false);
  assert.equal(calls, 0);

  const hanging: LlmClient = { complete: () => new Promise<string>(() => {}) };
  const timeoutResponder = new SocialResponder({ fastLlm: hanging, factLedger: {}, timeoutMs: 25 });
  const started = Date.now();
  const timedOut = await timeoutResponder.respond('你好');
  assert.ok(Date.now() - started < 1_000, 'timeout must not block');
  assert.equal(timedOut.handled, true);
  if (timedOut.handled) assert.equal(timedOut.source, 'deterministic');

  let abortCalls = 0;
  const abortController = new AbortController();
  abortController.abort();
  const abortedResponder = new SocialResponder({
    fastLlm: { async complete() { abortCalls++; return '你好'; } },
    factLedger: {},
  });
  const aborted = await abortedResponder.respond({ message: '你好', signal: abortController.signal });
  assert.equal(aborted.handled, false);
  if (!aborted.handled) assert.equal(aborted.reason, 'SOCIAL_ABORTED');
  assert.equal(abortCalls, 0);
});

// ---------------------------------------------------------------------------
// 4. Context projector: compact guides, skill cards, catalog, protected packing
// ---------------------------------------------------------------------------

const FULL_CAPABILITIES = [
  'move', 'look', 'pathfinder', 'equip', 'hand', 'block', 'attack', 'combat', 'wait', 'say',
  'craft', 'container', 'furnace', 'brewing', 'trade',
];

test('buildCompactSchemaGuide stays 4-8 KB and exposes only route kinds for player_message', () => {
  const pm = buildCompactSchemaGuide('player_message');
  const gs = buildCompactSchemaGuide('goal_step');
  const pmBytes = textBytes(pm);
  const gsBytes = textBytes(gs);
  assert.ok(pmBytes >= 4096 && pmBytes <= 8192, `player_message guide bytes=${pmBytes}`);
  assert.ok(gsBytes >= 4096 && gsBytes <= 8192, `goal_step guide bytes=${gsBytes}`);

  for (const kind of ['goal', 'respond', 'control', 'ask', 'remember']) {
    assert.ok(pm.includes(`kind:"${kind}"`), `player_message should document ${kind}`);
  }
  for (const forbidden of ['kind:"skill"', 'kind:"propose"', 'kind:"read_evidence"', 'kind:"query"', 'kind:"finish"']) {
    assert.ok(!pm.includes(forbidden), `player_message must not expose execution kind ${forbidden}`);
  }
  assert.ok(pm.includes('thought') && pm.includes('diagnosis') && pm.includes('hypothesis'));

  for (const kind of ['query', 'read_evidence', 'search_memory', 'plan_progress', 'propose', 'skill', 'reconcile', 'finish']) {
    assert.ok(gs.includes(`kind:"${kind}"`), `goal_step should document ${kind}`);
  }
  assert.ok(gs.includes('thought') && gs.includes('diagnosis') && gs.includes('hypothesis'));
  assert.ok(gs.includes('explore_for_resource') && gs.includes('combat_engage(mode:"hunt")'));
  assert.ok(!gs.includes('hunt_animals'));
});

test('compact projection reduces old schema + static directory volume by at least 65%', () => {
  const skillList = companionSkillCatalog(createCompanionSkills(), '1.21.1', FULL_CAPABILITIES);
  const fullOperationCatalog = operationCatalog('1.21.1', FULL_CAPABILITIES);
  const oldSchemaBytes = textBytes(JSON.stringify(inputJsonSchema(agentDecisionSchema)));
  const oldSkillsBytes = textBytes(JSON.stringify(skillList));
  const oldCatalogBytes = textBytes(JSON.stringify(fullOperationCatalog));
  const oldQueryBytes = textBytes(JSON.stringify(QUERY_CONTRACTS));
  const oldPromptBytes = 11_372;
  const oldTotal = oldSchemaBytes + oldSkillsBytes + oldCatalogBytes + oldQueryBytes + oldPromptBytes;
  assert.ok(oldSchemaBytes > 50_000, `unexpected old schema size ${oldSchemaBytes}`);
  assert.ok(oldTotal > 100_000, `unexpected old total ${oldTotal}`);

  const newPromptBytes = textBytes(buildCompactSchemaGuide('goal_step'));
  const newSkills = projectCompactSkills(skillList, '收集食物');
  const newCatalogBytes = textBytes(projectCompactCatalog(fullOperationCatalog, 'goal_step'));
  const newTotal = newPromptBytes + newSkills.cardsBytes + newCatalogBytes;
  const reduction = 1 - newTotal / oldTotal;
  assert.ok(reduction >= 0.65, `expected >=65% reduction, got ${(reduction * 100).toFixed(1)}% (${newTotal}/${oldTotal})`);
});

test('projectCompactSkills keeps 3-4 KB cards and expands parsed params only for the failed skill', () => {
  const skillList = companionSkillCatalog(createCompanionSkills(), '1.21.1', FULL_CAPABILITIES);
  const base = projectCompactSkills(skillList, '帮我找甜浆果', undefined);
  assert.equal(base.cards.length, 16);
  assert.ok(base.cardsBytes >= 3000 && base.cardsBytes <= 4096, `cardsBytes=${base.cardsBytes}`);
  assert.ok(bytes(base) <= 4096, `base projection bytes=${bytes(base)}`);
  assert.equal(base.expanded.length, 0);
  assert.equal(base.cards[0]!.id, 'explore_for_resource');
  for (const card of base.cards) {
    assert.deepEqual(Object.keys(card).sort(), ['args', 'desc', 'id']);
    assert.equal(typeof card.id, 'string');
    assert.equal(typeof card.desc, 'string');
    assert.equal(typeof card.args, 'string');
  }
  assert.match(base.cards.find(card => card.id === 'explore_for_resource')!.args, /blocks/);

  const failed = projectCompactSkills(skillList, '找食物', ['explore_for_resource']);
  assert.deepEqual(failed.expanded.map(item => item.id), ['explore_for_resource']);
  const schema = failed.expanded[0]!.params as any;
  assert.equal(schema.type, 'object');
  assert.ok(schema.properties.blocks);
  assert.ok(failed.bytes <= 4096, `failed projection bytes=${failed.bytes}`);

  const mappedFailure = projectCompactSkills(skillList, '', ['RESOURCE_NOT_FOUND_IN_EXPLORATION']);
  assert.deepEqual(mappedFailure.expanded.map(item => item.id), ['explore_for_resource']);
  const invalidTargetFailure = projectCompactSkills(skillList, '', ['INVALID_BLOCK_TARGET']);
  assert.deepEqual(invalidTargetFailure.expanded.map(item => item.id), ['explore_for_resource']);
  const noFailure = projectCompactSkills(skillList, '', ['SOME_UNRELATED_ERROR']);
  assert.equal(noFailure.expanded.length, 0);
});

test('projectCompactCatalog omits the 47-op catalog for player_message and groups names under 900 bytes for goal_step', () => {
  const catalog = operationCatalog('1.21.1', FULL_CAPABILITIES);
  assert.equal(catalog.length, 47);
  const pm = projectCompactCatalog(catalog, 'player_message');
  assert.equal(pm, '');
  assert.ok(!pm.includes('container_inspect'));
  assert.ok(!pm.includes(JSON.stringify(QUERY_CONTRACTS).slice(0, 20)));

  const gs = projectCompactCatalog(catalog, 'goal_step');
  assert.ok(textBytes(gs) < 900, `catalog bytes=${textBytes(gs)}`);
  for (const entry of catalog) {
    assert.ok(gs.includes(entry.type), `grouped catalog missing ${entry.type}`);
  }
  assert.ok(gs.includes('move[') && gs.includes('container[') && gs.includes('station['));
  assert.ok(gs.includes('!') || catalog.every(entry => entry.available), 'unavailable ops marked');
});

test('packCognitiveContext protects high-value fields and trims old evidence/events first', () => {
  const protectedValues = {
    factLedger: { food: 7, health: 15, inventory: [{ name: 'oak_log', count: 3 }] },
    failureDigest: { code: 'NAV_NO_PROGRESS', phase: 'approach_stand', botPos: { x: 90, y: 66, z: -10 } },
    bannedStrategies: [{ signature: 'build@87,66,-10', reason: 'no progress' }],
    affordances: { needs: ['food_urgent'], immediateOptions: [{ action: 'eat', item: 'bread' }] },
    worldBrief: { sector: '0,0', resources: ['oak_log', 'stone'], terrain: 'plains' },
    playerContext: { name: 'Alex', position: { x: 12, y: 65, z: -4 }, holding: 'bread' },
    goal: { id: 'goal-1', objective: '收集木头', criteria: [{ id: 'c1', text: '3 logs' }] },
  };
  const payload = {
    ...protectedValues,
    evidence: [
      { id: 'old-1', kind: 'observation', at: 1, data: { huge: 'a'.repeat(700) } },
      { id: 'old-2', kind: 'batch', batchId: 'b0', at: 2, data: { huge: 'b'.repeat(700) } },
      { id: 'obs-latest', kind: 'observation', at: 3, data: { position: { x: 12, y: 65, z: -4 }, marker: 'latest-observation' } },
      { id: 'batch-b1-old', kind: 'batch', batchId: 'b1', at: 4, data: { huge: 'c'.repeat(500) } },
      { id: 'batch-b1-latest', kind: 'batch', batchId: 'b1', at: 5, data: { marker: 'latest-same-batch' } },
    ],
    lastEvents: Array.from({ length: 8 }, (_, index) => ({ id: index, payload: 'e'.repeat(250) })),
    recent: Array.from({ length: 10 }, (_, index) => `recent-${index}-${'r'.repeat(120)}`),
    evidenceIndex: { entries: Array.from({ length: 20 }, (_, index) => ({ id: index, summary: 'i'.repeat(50) })) },
    companionMemory: { blob: 'm'.repeat(1200) },
    catalog: { blob: 'c'.repeat(1200) },
    skills: { blob: 's'.repeat(1200) },
    queryContracts: { blob: 'q'.repeat(1200) },
  };
  const originalSnapshot = JSON.parse(JSON.stringify(payload));
  const packed = packCognitiveContext(payload, 2200);
  assert.ok(contextByteSize(packed) <= 2200, `packed bytes=${contextByteSize(packed)}`);
  assert.deepEqual(payload, originalSnapshot, 'original payload must not be mutated');

  for (const field of CONTEXT_PROTECTED_FIELDS) {
    assert.deepEqual((packed as any)[field], (protectedValues as any)[field], `protected field ${field} changed`);
  }
  assert.equal((packed as any).lastEvents, undefined);
  assert.equal((packed as any).recent, undefined);
  assert.equal((packed as any).evidenceIndex, undefined);
  assert.ok((packed as any).contextCompaction);

  const keptEvidence = (packed as any).evidence as Array<any>;
  const latestObservation = keptEvidence.find(entry => entry.id === 'obs-latest');
  assert.ok(latestObservation, 'latest observation must be retained');
  assert.equal(latestObservation.data?.marker, 'latest-observation');
  const latestSameBatch = keptEvidence.find(entry => entry.id === 'batch-b1-latest');
  assert.ok(latestSameBatch, 'latest same-batch evidence must be retained');
  assert.equal(latestSameBatch.data?.marker, 'latest-same-batch');
  const old1 = keptEvidence.find(entry => entry.id === 'old-1');
  assert.ok(!old1 || old1.omitted === true, 'oldest evidence must be omitted/dropped');
  assert.ok(!keptEvidence.some(entry => entry.id === 'old-2' && entry.omitted !== true));

  // A tiny limit below protected facts must throw rather than silently drop them.
  const tight = {
    factLedger: { blob: 'f'.repeat(400) },
    failureDigest: { blob: 'd'.repeat(400) },
    bannedStrategies: [{ blob: 'b'.repeat(300) }],
    affordances: { blob: 'a'.repeat(300) },
    worldBrief: { blob: 'w'.repeat(300) },
    playerContext: { blob: 'p'.repeat(300) },
    goal: { blob: 'g'.repeat(300) },
  };
  assert.throws(() => packCognitiveContext(tight, 120), /COGNITIVE_CONTEXT_LIMIT/);
});

// ---------------------------------------------------------------------------
// 5. explore_for_resource integration with mc-knowledge
// ---------------------------------------------------------------------------

function executeSkill(actions: any, input: unknown, deadline = Date.now() + 30_000) {
  const skill = companionSkillSchema.parse(input);
  const controller = new ActionController(actions, createCompanionSkills());
  return {
    controller,
    result: controller.execute({
      taskId: 'v3-knowledge-explore-test',
      planRevision: 1,
      deadline,
      step: {
        id: 'skill-0',
        actions: [],
        skill,
        operationPolicy: {
          allowed: availableOperations('1.21.1'),
          maxActions: companionSkillBudget(skill),
        },
      },
    }),
  };
}

test('explore_for_resource maps item names to legal blocks with zero UNKNOWN_BLOCK and rejects entities at zero movement', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  const extraBlocks = new Map<string, { name: string; pos: Vec3 }>();
  const addBlock = (x: number, y: number, z: number, name: string) => {
    extraBlocks.set(`${x},${y},${z}`, { name, pos: new Vec3(x, y, z) });
  };
  addBlock(2, 64, 0, 'sweet_berry_bush');
  addBlock(3, 64, 0, 'cave_vines');
  addBlock(4, 64, 0, 'oak_leaves');
  const key = (p: any) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  f.bot.blockAt = (p: Vec3) => {
    const at = key(p);
    const extra = extraBlocks.get(at);
    const name = extra?.name ?? (Math.floor(p.y) <= 63 ? 'grass_block' : 'air');
    return {
      name,
      position: new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)),
      stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => ({}),
    };
  };
  const matchingNames = new Set<string>();
  const nameById = new Map<number, string>();
  for (const entry of Object.values(f.bot.registry.blocksByName) as any[]) {
    if (entry && typeof entry.id === 'number' && typeof entry.name === 'string') nameById.set(entry.id, entry.name);
  }
  f.bot.findBlocks = ({ matching, maxDistance = 16, count = 64 }: any) => {
    const ids = new Set<number>(Array.isArray(matching) ? matching : [matching]);
    for (const id of ids) {
      const name = nameById.get(id);
      if (name) matchingNames.add(name);
    }
    const out: Vec3[] = [];
    for (const block of extraBlocks.values()) {
      const id = f.bot.registry.blocksByName[block.name]?.id;
      if (ids.has(id) && block.pos.distanceTo(f.bot.entity.position) <= maxDistance) out.push(block.pos.clone());
    }
    return out.slice(0, count);
  };
  let navCalls = 0;
  f.bot.pathfinder.goto = async (goal: any) => {
    navCalls++;
    f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
  };

  try {
    const mapped = await executeSkill(f.actions, {
      id: 'explore_for_resource',
      params: { blocks: ['sweet_berries', 'glow_berries'], exposedOnly: true, searchRadius: 12 },
    }).result;
    assert.equal(mapped.status, 'ok', JSON.stringify(mapped));
    assert.ok(!JSON.stringify(mapped).includes('UNKNOWN_BLOCK'), JSON.stringify(mapped));
    const mappedOut = (mapped.data as any).output;
    assert.deepEqual(mappedOut.requestedBlocks, ['sweet_berries', 'glow_berries']);
    assert.deepEqual(mappedOut.resolvedBlocks, ['sweet_berry_bush', 'cave_vines', 'cave_vines_plant']);
    assert.ok(mappedOut.mappingNotes.length >= 2);
    assert.ok(mappedOut.matches.some((match: any) => match.name === 'sweet_berry_bush' || match.name === 'cave_vines'));
    assert.ok(matchingNames.has('sweet_berry_bush'));
    assert.ok(matchingNames.has('cave_vines'));
    assert.ok(matchingNames.has('cave_vines_plant'));

    const apple = await executeSkill(f.actions, {
      id: 'explore_for_resource',
      params: { blocks: ['apple'], exposedOnly: true, searchRadius: 12 },
    }).result;
    assert.equal(apple.status, 'ok', JSON.stringify(apple));
    assert.ok(!JSON.stringify(apple).includes('UNKNOWN_BLOCK'));
    assert.deepEqual((apple.data as any).output.resolvedBlocks, ['oak_leaves', 'dark_oak_leaves']);
    assert.ok(matchingNames.has('oak_leaves'));

    navCalls = 0;
    const entity = await executeSkill(f.actions, {
      id: 'explore_for_resource',
      params: { blocks: ['rabbit'], minHops: 2, maxHops: 4, stepDistance: 12 },
    }).result;
    assert.equal(navCalls, 0, 'entity target must be rejected before any navigation');
    assert.equal(entity.status, 'error', JSON.stringify(entity));
    assert.equal(entity.error?.code, 'INVALID_BLOCK_TARGET');
    assert.ok(entity.error?.message.includes('combat_engage(mode: "hunt")'), entity.error?.message);
    assert.ok(entity.error?.message.includes('observe_targets'), entity.error?.message);
    assert.ok(!entity.error?.message.includes('hunt_animals'), entity.error?.message);
    assert.equal((entity.data as any).output.hops, 0);
    assert.ok((entity.data as any).output.invalidEntities.includes('rabbit'));

    const mixed = await executeSkill(f.actions, {
      id: 'explore_for_resource',
      params: { blocks: ['sweet_berries', 'cow'], minHops: 2, maxHops: 4, stepDistance: 12 },
    }).result;
    assert.equal(navCalls, 0, 'mixed block+entity must reject before navigation');
    assert.equal(mixed.status, 'error', JSON.stringify(mixed));
    assert.equal(mixed.error?.code, 'INVALID_BLOCK_TARGET');
    assert.ok(!mixed.error?.message.includes('hunt_animals'), mixed.error?.message);
    assert.equal((mixed.data as any).output.hops, 0);
  } finally {
    f.actions.dispose();
  }
});
