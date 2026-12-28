import test from 'node:test';
import assert from 'node:assert/strict';
import { milestoneSchema } from '../src/long-horizon.js';
import type { RecipeProvider, RecipeRecord } from '../src/recipes.js';
import {
  canonicalResourceId, shortResourceId, isTagSpec, canonicalTagId, resourceNamespace, isValidResourceOrTagSpec,
  TagRegistry, DEFAULT_TAG_REGISTRY, ModPackRegistry, FARMERS_DELIGHT_PLUGIN, defineRecipe, fromVanillaRecipeRecord,
  CompositeRecipeProvider, universalRecipeSchema, compileRecipeDag, validateTaskDag, applyTaskDagPatch,
  taskDagSchema, reconcileTaskDag, projectDagFrontier, milestonesToTaskDag, taskDagToMilestones,
  ModBridgeClient, InMemoryModBridge, BridgeRpcError, bridgeRequestSchema, modRegistrySnapshotSchema,
  type TaskDag, type TaskDagNode, type ModRegistrySnapshot, type CompileRecipeDagOptions,
} from '../src/modding/index.js';

const fd = 'farmersdelight', stew = fd + ':beef_stew', pot = fd + ':cooking_pot', heat = '#' + fd + ':heat_sources';
const packs = new ModPackRegistry([FARMERS_DELIGHT_PLUGIN]);
const snapshot = (): ModRegistrySnapshot => ({
  loadedMods: ['demo'], items: {}, blocks: {}, entities: {}, tags: {}, recipes: [],
});
const position = { x: 3, y: 65, z: -4 };

test('V4 旧短名、路径、命名空间与标签规范化', () => {
  assert.equal(canonicalResourceId('oak_log'), 'minecraft:oak_log');
  assert.equal(shortResourceId('minecraft:oak_log'), 'oak_log');
  for (const key of ['farmersdelight:tomato', 'a.b-c:thing/path_2']) {
    assert.equal(canonicalResourceId(key), key);
    assert.equal(shortResourceId(key), key);
  }
  assert.equal(resourceNamespace('stone'), 'minecraft');
  assert.equal(resourceNamespace('#c:ores/gold'), 'c');
  for (const alias of ['logs', 'planks', 'coals', 'wool']) assert.equal(canonicalTagId('#' + alias), '#minecraft:' + alias);
  assert.equal(canonicalTagId('#c:ingots/iron'), '#c:ingots/iron');
  assert(isTagSpec('#logs') && !isTagSpec('logs'));
  for (const bad of ['', '#', '#:', 'a:', ':a', 'a:b:c', '##logs', 'A', '石头', 'a b', 'a/b:c']) {
    assert(!isValidResourceOrTagSpec(bad), bad);
    assert.throws(() => canonicalResourceId(bad));
  }
});

test('V4 原版与 common 标签及元数据按域匹配', () => {
  const tags = DEFAULT_TAG_REGISTRY;
  for (const [value, spec] of [
    ['minecraft:oak_log', '#logs'], ['stripped_warped_stem', '#minecraft:logs'], ['bamboo_planks', '#planks'],
    ['charcoal', '#coals'], ['light_blue_wool', '#wool'], ['iron_pickaxe', '#pickaxes'], ['wooden_axe', '#axes'],
    ['stone_hoe', '#hoes'], ['diamond_sword', '#swords'], ['golden_shovel', '#shovels'],
    ['blackstone', '#stone_tool_materials'], ['iron_ingot', '#c:ingots/iron'], ['cooked_beef', '#c:foods'],
    ['apple', '#c:foods/fruits'], ['minecraft:stone', 'stone'],
  ]) assert(tags.matchesItem(value, spec), spec);
  assert(!tags.matchesItem('mod:oak_log', '#logs'));
  assert(tags.matchesBlock('iron_ore', '#mineable/pickaxe'));
  assert(tags.matchesBlock('oak_log', '#mineable/axe'));
  assert(tags.matchesBlock('dirt', '#mineable/shovel'));
  assert(!tags.matchesItem('iron_ore', '#mineable/pickaxe'));
  assert(tags.matchesBlock('minecraft:chest', '#c:chests'));
  assert(tags.matchesBlock('barrel', '#c:barrels'));
  assert(tags.matchesBlock('deepslate_copper_ore', '#c:ores/copper'));
  assert(tags.matchesBlock('iron_block', '#c:storage_blocks/iron'));
  assert(tags.isHostileEntity('zombie') && tags.isBossEntity('minecraft:wither'));
  assert.equal(tags.getFoodProperty('bread')?.nutrition, 5);
});

test('V4 嵌套标签环双向展开、去重和缓存失效', () => {
  const r = TagRegistry.createDefault();
  r.hydrateFromSnapshot({ ...snapshot(), tags: { item: {
    '#demo:a': ['apple', '#demo:b'], '#demo:b': ['#demo:a', 'minecraft:apple', 'demo:pear'],
  } } });
  for (const s of ['#demo:a', '#demo:b']) assert.deepEqual(r.expandSpec('item', s), ['apple', 'demo:pear']);
  const copy = r.clone();
  r.hydrateFromSnapshot({ ...snapshot(), tags: { item: { '#demo:b': ['demo:melon'] } } });
  assert(r.matchesItem('demo:melon', '#demo:a'));
  assert(!copy.matchesItem('demo:melon', '#demo:a'));
  assert.deepEqual(r.expandSpec('item', '#missing'), []);
});

test('V4 动态注水隔离快照、克隆、元数据返回值和只读单例', () => {
  const r = TagRegistry.createDefault(), data = snapshot();
  data.items['demo:pear'] = { displayName: '梨', food: { nutrition: 3, saturation: 1.2 }, tags: ['#c:foods/fruits'] };
  data.entities['demo:lich'] = { displayName: '巫妖', hostile: true, ranged: true, boss: true, tags: ['#demo:bosses'] };
  data.blocks['demo:mill'] = { displayName: '磨坊', hardness: 3, mineableTag: '#mineable/axe', isStation: true };
  data.tags.station = { '#demo:mills': ['demo:mill'] };
  r.hydrateFromSnapshot(data);
  data.items['demo:pear'].food!.nutrition = 9;
  r.getFoodProperty('demo:pear')!.nutrition = 12;
  assert(r.isEdible('demo:pear') && r.matchesItem('demo:pear', '#c:foods'));
  assert.deepEqual(r.getFoodProperty('demo:pear'), { nutrition: 3, saturation: 1.2 });
  assert(r.isHostileEntity('demo:lich') && r.isBossEntity('demo:lich') && r.matchesEntity('demo:lich', '#demo:bosses'));
  assert.equal(r.getDisplayName('entity', 'demo:lich'), '巫妖');
  assert.equal(r.getDisplayName('block', 'demo:mill'), '磨坊');
  assert.equal(r.getDisplayName('item', 'demo:pear'), '梨');
  assert(r.matchesStation('demo:mill', '#demo:mills') && r.matchesBlock('demo:mill', '#minecraft:mineable/axe'));
  assert(!DEFAULT_TAG_REGISTRY.isEdible('demo:pear'));
  assert.throws(() => (DEFAULT_TAG_REGISTRY as TagRegistry).hydrateFromSnapshot(data), /Read-only/);
});

const pick: RecipeRecord = {
  source: 'mineflayer_local_registry', version: '1.21.1', revision: 'test', recipeRef: 'a'.repeat(64),
  kind: 'crafting', result: { item: 'iron_pickaxe', count: 1 }, facility: 'crafting_table',
  ingredients: [{ item: 'iron_ingot', count: 3 }, { item: 'stick', count: 2 }],
};
const vanilla: RecipeProvider = {
  source: pick.source, version: pick.version, revision: pick.revision,
  lookup(item) {
    if (item === 'iron_pickaxe') return [pick];
    if (item === 'stick') return [{ ...pick, facility: 'inventory', result: { item, count: 4 },
      ingredients: [{ item: '#planks', count: 2 }], recipeRef: 'b'.repeat(64) }];
    if (item === 'iron_block' || item === 'iron_ingot') return [{ ...pick, recipeRef: 'reverse-' + item,
      result: { item, count: item === 'iron_block' ? 1 : 9 },
      ingredients: [{ item: item === 'iron_block' ? 'iron_ingot' : 'iron_block', count: item === 'iron_block' ? 9 : 1 }] }];
    return [];
  },
};

test('V4 原版连接零插件零提示，模组连接按需激活并隔离', () => {
  const mod = packs.activate([fd, fd, 'other']);
  assert.equal(mod.active.length, 1);
  assert(Buffer.byteLength(mod.promptHints) < 350 && mod.promptHints.length);
  assert(mod.tagRegistry.isEdible('farmersdelight:tomato'));
  assert(mod.tagRegistry.matchesBlock('campfire', heat));
  for (const mods of [[], ['unknown']]) {
    const plain = packs.activate(mods);
    assert.deepEqual(plain.active, []);
    assert.equal(plain.promptHints, '');
    assert.deepEqual(plain.recipeProvider.lookup(stew), []);
    assert(!plain.tagRegistry.matchesBlock('campfire', heat));
  }
});

test('V4 原版提供器保留内容引用、设施和版本，按输出标签反查并失效旧引用', () => {
  const provider = { ...vanilla };
  const graph = new CompositeRecipeProvider({ vanilla: provider });
  const [r] = graph.lookup('#pickaxes');
  assert.deepEqual(r, fromVanillaRecipeRecord(pick));
  assert.equal(r.recipeRef, pick.recipeRef);
  assert.deepEqual(graph.resolveByRef(r.recipeRef), r);
  assert.deepEqual(graph.lookup('minecraft:iron_pickaxe'), [r]);
  assert.equal(graph.lookup('stick')[0].station.kind, 'inventory');
  provider.version = 'new';
  assert.equal(graph.resolveByRef(r.recipeRef), undefined);
});

test('V4 熔炉和农夫乐事多站点反查、确定性引用与内容冲突拦截', () => {
  const { recipeProvider: graph } = packs.activate([fd], { vanilla });
  for (const s of ['inventory', 'crafting_table', 'furnace', pot, fd + ':cutting_board']) assert(graph.listStationTypes().includes(s));
  for (const [target, input] of [['#c:ingots/iron', 'raw_iron'], ['copper_ingot', 'raw_copper'], ['gold_ingot', 'raw_gold'],
    ['stone', 'cobblestone'], ['brick', 'clay_ball'], ['glass', 'sand'], ['charcoal', '#minecraft:logs']]) {
    const [r] = graph.lookup(target);
    assert.equal(r.recipeType, 'minecraft:smelting');
    assert.deepEqual(r.ingredients.map(i => i.spec), [input, '#minecraft:coals']);
  }
  const [r] = graph.lookup(stew);
  assert.equal(r.station.requiresHeatSource, heat);
  assert(graph.lookup('#c:foods').some(x => x.recipeRef === r.recipeRef));
  assert.equal(graph.lookup(fd + ':minced_beef')[0].station.toolSpec, '#c:tools/knives');
  const { recipeRef, ...content } = r;
  assert.match(recipeRef, /^[a-f0-9]{64}$/);
  assert.equal(defineRecipe(content).recipeRef, recipeRef);
  assert.notEqual(defineRecipe({ ...content, ingredients: [] }).recipeRef, recipeRef);
  assert.throws(() => graph.addRecipes([{ ...r, ingredients: [] }]), /Conflicting/);
  assert.deepEqual(graph.resolveByRef(recipeRef), r);
  assert(!universalRecipeSchema.safeParse({ ...r, extra: true }).success);
  assert(!universalRecipeSchema.safeParse({ ...r, outputs: [{ item: 'x', count: 1, chance: 2 }] }).success);
});

const env = packs.activate([fd], { vanilla });
const compile = (extra: Partial<CompileRecipeDagOptions> = {}) => compileRecipeDag({
  targetSpec: stew, count: 1, recipeProvider: env.recipeProvider, tagRegistry: env.tagRegistry, inventory: [], ...extra,
});
const byId = (g: TaskDag, id: string) => g.nodes.find(n => n.id === id)!;
const deps = (g: TaskDag, n: TaskDagNode) => n.dependsOn.map(i => byId(g, i));
const find = (g: TaskDag, resource: string, kind?: TaskDagNode['kind']) => {
  const n = g.nodes.find(n => n.resourceSpec === resource && (!kind || kind === n.kind));
  assert(n, 'Missing ' + resource + ' ' + (kind ?? ''));
  return n;
};
const active = (g: TaskDag) => g.nodes.find(n => n.status === 'active');
const node = (id: string, dependsOn: string[] = []) => ({ id, title: id, kind: 'goal' as const, dependsOn });

for (const [name, nodes, pattern] of [
  ['直接环', [node('a', ['a'])], /a -> a/],
  ['间接环', [node('a', ['b']), node('b', ['c']), node('c', ['a'])], /a -> b -> c -> a/],
  ['悬空', [node('a', ['b'])], /Dangling/],
  ['重复', [node('a'), node('a')], /Duplicate/],
  ['孤立环', [node('a'), node('b', ['b'])], /b -> b/],
] as const) test('V4 DAG 拒绝' + name, () => {
  const bad = { rootId: 'a', nodes };
  assert(!taskDagSchema.safeParse(bad).success);
  assert.throws(() => validateTaskDag(bad), pattern);
});

test('V4 增量补丁整图判环、严格校验、无部分写入', () => {
  const g = validateTaskDag({ rootId: 'a', nodes: [node('a', ['b']), node('b')] });
  const before = structuredClone(g);
  assert.throws(() => applyTaskDagPatch(g, { upsertNodes: [node('b', ['a'])] }), /cycle/);
  assert.throws(() => applyTaskDagPatch(g, { pruneNode: 'missing' }));
  assert.throws(() => validateTaskDag({ ...g, extra: 1 }));
  assert.deepEqual(g, before);
  const next = applyTaskDagPatch(g, { upsertNodes: [node('c')], markStatus: { id: 'b', status: 'done' }, pruneNode: 'c' });
  assert.equal(byId(next, 'c').status, 'pruned');
  assert.equal(active(reconcileTaskDag(next))?.id, 'a');
});

test('V4 铁镐跨工作台与熔炉，部分库存与已知箱子优先，失败切换烧炼', () => {
  const g = compile({ targetSpec: 'minecraft:iron_pickaxe',
    inventory: [{ item: 'minecraft:iron_ingot', count: 1 }, { item: 'oak_planks', count: 2 }],
    containerMemory: [{ position, dimension: 'overworld', items: [{ item: 'iron_ingot', count: 2 }] }],
    nearbyStations: ['minecraft:crafting_table', 'furnace'] });
  assert.equal(find(g, 'iron_pickaxe', 'craft').checks![0].kind, 'crafted_at_least');
  assert.equal(find(g, '#minecraft:planks').status, 'done');
  const iron = find(g, 'iron_ingot');
  assert.equal(iron.combinator, 'or');
  const [chest, smelt] = deps(g, iron);
  assert.deepEqual(chest.container?.position, position);
  assert.equal(chest.targetCount, 2);
  assert.deepEqual(chest.checks, [{ kind: 'inventory_at_least', item: 'iron_ingot', count: 3 }]);
  assert.deepEqual(smelt.checks, [{ kind: 'smelted_at_least', item: 'iron_ingot', count: 2 }]);
  assert.deepEqual(deps(g, smelt).map(n => n.resourceSpec), ['furnace', 'raw_iron', '#minecraft:coals']);
  assert.equal(find(g, 'raw_iron').targetCount, 2);
  assert.equal(find(g, '#minecraft:coals').targetCount, 1);
  const first = reconcileTaskDag(g);
  assert.equal(active(first)?.id, chest.id);
  const fallback = reconcileTaskDag(first, { markStatus: { id: chest.id, status: 'blocked' },
    inventory: [{ item: 'raw_iron', count: 2 }, { item: 'coal', count: 1 }] });
  assert.equal(active(fallback)?.id, smelt.id);
  const done = reconcileTaskDag(fallback, { receipts: { smelts: [{ item: 'minecraft:iron_ingot', count: 2 }] } });
  assert.equal(byId(done, iron.id).status, 'done');
  assert.equal(deps(done, byId(done, iron.id))[2].status, 'pruned');
});

test('V4 炖牛肉默认预算展开厨锅、热源、工具和材料，确定性共享熔炉', () => {
  const g = compile();
  assert.deepEqual(compile(), g);
  assert(g.nodes.length >= 30 && g.nodes.length <= 40);
  const cook = find(g, stew, 'process');
  for (const key of [pot, heat, '#c:foods/raw_beef', '#c:crops/carrot', '#c:crops/potato', 'bowl']) {
    assert(deps(g, cook).some(n => n.resourceSpec === key), key);
  }
  assert.equal(find(g, heat).combinator, 'or');
  assert.equal(find(g, pot, 'station').checks![0].kind, 'block_nearby');
  assert(deps(g, find(g, pot, 'craft')).some(n => n.resourceSpec === '#c:ingots/iron' && n.targetCount === 5));
  assert.equal(find(g, 'raw_iron').targetCount, 5);
  assert.equal(g.nodes.filter(n => n.resourceSpec === 'furnace').length, 1);
  assert(find(g, '#c:tools/knives'));
  const near = compile({ nearbyStations: [pot, 'minecraft:campfire'] });
  assert.equal(find(near, pot).status, 'done');
  assert.equal(find(near, heat).status, 'done');
  assert(!near.nodes.some(n => n.resourceSpec === '#c:ingots/iron'));
});

test('V4 标签目标跨库存栈扣减、容器标签匹配，手持厨锅不证明已放置', () => {
  const inventory = [{ item: 'oak_log', count: 1 }, { item: 'minecraft:birch_log', count: 2 }];
  assert.equal(compile({ targetSpec: '#logs', count: 3, inventory }).nodes[0].status, 'done');
  const g = compile({ targetSpec: '#logs', count: 4, inventory,
    containerMemory: [{ position, dimension: 'overworld', items: [{ item: 'jungle_log', count: 1 }] }] });
  assert.equal(g.nodes[0].combinator, 'or');
  assert.equal(g.nodes[1].targetCount, 1);
  const held = compile({ inventory: [{ item: pot, count: 1 }] });
  assert.equal(find(held, pot, 'station').status, 'pending');
  assert.equal(find(held, pot, 'acquire').status, 'done');
});

test('V4 编译预算、反向压缩配方环、零深度和严格选项', () => {
  for (const maxNodes of [1, 2, 7, 12, 25, 39, 64]) {
    const g = compile({ maxNodes, maxAlternatives: 2 });
    assert(g.nodes.length <= maxNodes);
    assert(g.nodes.every(n => n.combinator !== 'or' || n.dependsOn.length <= 2));
    for (const n of g.nodes.filter(n => n.recipeRef)) {
      const r = env.recipeProvider.resolveByRef(n.recipeRef!)!;
      assert(n.dependsOn.length >= r.ingredients.length);
    }
  }
  const g = compile({ targetSpec: 'iron_ingot', maxAlternatives: 8, maxDepth: 18, maxNodes: 512 });
  assert(find(g, 'iron_block'));
  assert(g.nodes.length < 100 && taskDagSchema.safeParse(g).success);
  assert.equal(compile({ maxDepth: 0 }).nodes.length, 1);
  assert.throws(() => compile({ count: 0 }));
  assert.throws(() => compile({ maxNodes: -1 }));
});

test('V4 动态多产物配方、催化剂、流体与能量的需求不冒充物品证据', () => {
  const recipe = defineRecipe({ recipeType: 'demo:mix', source: 'mod_bridge_recipe_manager',
    station: { kind: 'multiblock', blockSpec: 'demo:mixer' },
    ingredients: [{ spec: 'demo:press', count: 1, consumed: false }, { spec: 'water', kind: 'fluid', count: 2 },
      { spec: 'demo:electricity', kind: 'energy', count: 5 }],
    outputs: [{ item: 'demo:bonus', count: 1, chance: 0.5 }, { item: 'demo:mix', count: 3 }] });
  const data = snapshot();
  data.recipes = [recipe];
  const { recipeProvider, tagRegistry } = packs.activate(['demo'], { snapshot: data });
  assert.equal(recipeProvider.lookup('demo:bonus')[0].recipeRef, recipe.recipeRef);
  const g = compile({ recipeProvider, tagRegistry, targetSpec: 'demo:mix', count: 5 });
  assert.equal(find(g, 'demo:press').targetCount, 1);
  assert.equal(find(g, 'water').targetCount, 4);
  assert.equal(find(g, 'demo:electricity').targetCount, 10);
  assert.equal(find(g, 'water').checks, undefined);
  assert(!compile({ recipeProvider, tagRegistry, targetSpec: 'demo:bonus' }).nodes.some(n => n.recipeRef));
});

test('V4 热源 OR 自动切换并剪枝，深图投影保留切换记录与 UTF-8 预算', () => {
  const start = reconcileTaskDag(compile());
  const magma = find(start, 'magma_block'), camp = find(start, 'campfire'), stove = find(start, fd + ':stove');
  const parent = find(start, heat);
  assert.equal(active(start)?.id, magma.id);
  assert.equal(camp.status, 'pending');
  const next = reconcileTaskDag(start, { markStatus: { id: magma.id, status: 'blocked', failureReason: '岩浆块无法抵达' } });
  assert.equal(active(next)?.id, camp.id);
  assert.equal(byId(next, parent.id).status, 'pending');
  assert.equal(reconcileTaskDag(next).recentFallbacks?.length, 1);
  for (const n of next.nodes) n.title = '探查营火'.repeat(50);
  const view = projectDagFrontier(next);
  assert.equal(view.active?.id, camp.id);
  assert(view.readyFrontier.length > 0 && view.readyFrontier.length <= 4);
  assert.equal(view.summary.total, next.nodes.length);
  assert.deepEqual(view.recentFallbacks, [{ parent: parent.id, from: magma.id, to: camp.id }]);
  assert.equal(view.blockedReasons[0].reason, '岩浆块无法抵达');
  assert(Buffer.byteLength(JSON.stringify(view)) <= 900);
  const done = reconcileTaskDag(next, { nearbyStations: ['campfire'], tagRegistry: env.tagRegistry });
  assert.equal(byId(done, parent.id).status, 'done');
  assert.equal(byId(done, stove.id).status, 'pruned');
  assert.equal(byId(done, magma.id).status, 'blocked');
  assert.equal(projectDagFrontier(done).summary.pruned, 1);
});

test('V4 OR 仅所有分支不可用才向上传播受阻，修复后恢复拓扑前沿', () => {
  const g = validateTaskDag({ rootId: 'top', nodes: [node('top', ['choice']), { ...node('choice', ['a', 'b']), combinator: 'or' },
    node('a'), node('b')] });
  const blocked = reconcileTaskDag(g, { markStatus: ['a', 'b'].map(id => ({ id, status: 'blocked', failureReason: '缺料' })) });
  assert.equal(active(blocked), undefined);
  assert.match(byId(blocked, 'top').failureReason!, /缺料/);
  const restored = reconcileTaskDag(blocked, { markStatus: { id: 'b', status: 'pending' } });
  assert.equal(active(restored)?.id, 'b');
  const done = reconcileTaskDag(restored, { checkResults: { b: true } });
  assert.equal(active(done)?.id, 'top');
});

test('V4 AND 依赖优先于父节点优先级，OR 剪枝保留共享路径', () => {
  const g = validateTaskDag({ rootId: 'top', nodes: [
    { ...node('top', ['choice', 'shared', 'other']), priority: 100, status: 'active' },
    { ...node('choice', ['a', 'b']), combinator: 'or' }, node('a'), node('b', ['shared', 'onlyB']),
    { ...node('shared'), priority: 5 }, node('onlyB'), node('other'),
  ] });
  const next = reconcileTaskDag(g, { checkResults: { a: true } });
  assert.equal(active(next)?.id, 'shared');
  assert.equal(byId(next, 'onlyB').status, 'pruned');
  assert.equal(byId(next, 'b').status, 'pruned');
  assert.equal(byId(next, 'other').status, 'ready');
  const done = reconcileTaskDag(next, { markStatus: [{ id: 'other', status: 'skipped' }, { id: 'shared', status: 'done' }] });
  assert.equal(active(done)?.id, 'top');
});

test('V4 标签感知库存、制作与烧炼回执，外部检查 unknown 不冒充完成', () => {
  const g = validateTaskDag({ rootId: 'top', nodes: [node('top', ['inv', 'craft', 'smelt']),
    ...['inventory_at_least', 'crafted_at_least', 'smelted_at_least'].map((kind, i) => ({
      ...node(['inv', 'craft', 'smelt'][i]), checks: [{ kind, item: '#c:ingots/iron', count: 2 }],
    }))] });
  const iron = [{ item: 'iron_ingot', count: 1 }, { item: 'minecraft:iron_ingot', count: 1 }];
  const partial = reconcileTaskDag(g, { inventory: iron, receipts: { crafts: iron }, evaluateCheck: () => 'unknown' });
  assert.equal(active(partial)?.id, 'smelt');
  assert.equal(active(reconcileTaskDag(partial, { receipts: { smelts: iron } }))?.id, 'top');
});

test('V4 旧里程碑所有字段、独立根和空列表无损往返', () => {
  const milestones = [
    milestoneSchema.parse({ id: 'one', title: '一', summary: '进度', status: 'done', attempts: 2,
      maxAttempts: 3, completedAt: 100, checkpointKind: 'maintenance', checks: [{ kind: 'block_nearby', name: '#logs', radius: 3 }] }),
    milestoneSchema.parse({ id: 'two', title: '二', dependsOn: ['one'], status: 'active' }),
    milestoneSchema.parse({ id: 'three', title: '三', status: 'skipped' }),
  ];
  for (const list of [[], milestones.slice(0, 2), milestones]) assert.deepEqual(taskDagToMilestones(milestonesToTaskDag(list)), list);
});

test('V4 Bridge v1 握手、快照注水，桥接与插件重叠配方只编译一次', async () => {
  const client = new ModBridgeClient(new InMemoryModBridge());
  assert.deepEqual(await client.handshake(), { protocolVersion: 1, loadedMods: [fd] });
  const data = await client.snapshot();
  assert(data.recipes.every(r => r.source === 'mod_bridge_recipe_manager'));
  assert(!modRegistrySnapshotSchema.safeParse({ ...data, tags: { entity: { bad: ['test'] } } }).success);
  const { recipeProvider, tagRegistry } = packs.activate(data.loadedMods, { snapshot: data });
  assert.equal(tagRegistry.getDisplayName('block', pot), '厨锅');
  assert(tagRegistry.matchesItem(fd + ':tomato', '#c:crops/tomato'));
  assert.equal(compile({ recipeProvider, tagRegistry }).nodes.filter(n => n.kind === 'process' && n.resourceSpec === stew).length, 1);
  data.items = {};
  assert((await client.snapshot()).items[stew]);
});

test('V4 厨锅六输入槽、容器槽、成品槽、玩家槽与关窗', async () => {
  const client = new ModBridgeClient(new InMemoryModBridge());
  const window = await client.inspectWindow();
  assert.equal(window.title, '厨锅');
  assert.equal(window.menuType, pot);
  assert.deepEqual(window.slots.slice(0, 10).map(s => s.role), [...Array(6).fill('input'), 'output', 'catalyst', 'output', 'player']);
  assert.deepEqual(window.slots[0].acceptedTags, ['#c:foods']);
  const click = (slot: number, shift = false) => client.clickWindow({ windowId: window.windowId, slot, shift });
  assert.equal((await click(9)).cursor?.count, 2);
  await assert.rejects(click(7), BridgeRpcError);
  await assert.rejects(click(8), BridgeRpcError);
  await assert.rejects(client.closeWindow(window.windowId), /Cursor occupied/);
  const meal = await click(0);
  assert.equal(meal.slots[6].item?.item, fd + ':tomato_sauce');
  assert.equal(meal.slots[8].item, null);
  await assert.rejects(click(6), BridgeRpcError);
  const served = await click(10, true);
  assert.equal(served.slots[7].item, null);
  assert.equal(served.slots[8].item?.item, fd + ':tomato_sauce');
  const after = await click(8, true);
  assert(after.slots.some(s => s.role === 'player' && s.item?.item === fd + ':tomato_sauce'));
  assert.equal(after.slots[8].item, null);
  await assert.rejects(client.inspectWindow({ windowId: 999 }), BridgeRpcError);
  assert.deepEqual(await client.closeWindow(window.windowId), { closed: true });
  await assert.rejects(client.inspectWindow(), /No matching/);
});

test('V4 厨锅右键拆分与炖牛肉配方实装模拟', async () => {
  const client = new ModBridgeClient(new InMemoryModBridge());
  const picked = await client.clickWindow({ windowId: 1, slot: 9, button: 'right' });
  assert.equal(picked.cursor?.count, 1);
  assert.equal(picked.slots[9].item?.count, 1);
  // The actual stew recipe has no tomato. Return the split stack to the player.
  await client.clickWindow({ windowId: 1, slot: 9 });
  for (const slot of [10, 11, 12, 13]) await client.clickWindow({ windowId: 1, slot, shift: true });
  const after = await client.inspectWindow();
  assert.deepEqual(after.slots[8].item, { item: stew, count: 1 });
  assert(after.slots.slice(0, 8).every(s => !s.item));
});

test('V4 切菜板放料、错误工具无副作用、切割掉落、潜行取回与维度隔离', async () => {
  const client = new ModBridgeClient(new InMemoryModBridge());
  const use = (heldItem: string | null, sneaking = false, dimension = 'overworld') =>
    client.interactFace({ position, face: 'up', heldItem, sneaking, dimension });
  const put = await use('beef');
  assert.equal(put.blockBefore.item, null);
  assert.equal(put.blockAfter.item, 'beef');
  assert.deepEqual(put.inventoryDelta, [{ item: 'beef', count: -1 }]);
  await assert.rejects(use('stick'), /cutting recipe/);
  const knife = fd + ':iron_knife';
  await assert.rejects(use(knife, false, 'the_end'));
  const cut = await use(knife, false, 'minecraft:overworld');
  assert.deepEqual(cut.blockBefore, put.blockAfter);
  assert.equal(cut.blockAfter.item, null);
  assert.deepEqual(cut.spawnedDrops, [{ item: fd + ':minced_beef', count: 2 }]);
  assert.deepEqual(cut.inventoryDelta, []);
  await assert.rejects(use(knife));
  await use(fd + ':tomato');
  assert.deepEqual((await use(null, true)).inventoryDelta, [{ item: fd + ':tomato', count: 1 }]);
});

test('V4 Bridge 关联并发请求 ID，拒绝错配、参数越界及畸形结果', async () => {
  const client = new ModBridgeClient(new InMemoryModBridge());
  const [window, data] = await Promise.all([client.inspectWindow(), client.snapshot()]);
  assert.equal(window.menuType, pot);
  assert.deepEqual(data.loadedMods, [fd]);
  assert(!bridgeRequestSchema.safeParse({ jsonrpc: '2.0', id: 1, method: 'window.click', params: { slot: -1 } }).success);
  await assert.rejects(client.clickWindow({ windowId: 1, slot: -1 }));
  await assert.rejects(new ModBridgeClient({ request: async () => ({ jsonrpc: '2.0', id: 2, result: data }) }).snapshot(), /request ID/);
  for (const result of [{}, { ...data, surprise: true }, { ...data, recipes: [{}] }]) {
    const invalid = new ModBridgeClient({ request: async ({ id }) => ({ jsonrpc: '2.0', id, result }) });
    await assert.rejects(invalid.snapshot());
  }
});

test('V4 Bridge 预取消不发请求，在途取消和超时会通知传输层且不依赖其响应', async () => {
  const calls: AbortSignal[] = [];
  const client = new ModBridgeClient({
    request: async (_, signal) => { calls.push(signal); return new Promise(() => {}); },
  }, 15);
  await assert.rejects(client.snapshot(AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(calls.length, 0);
  const controller = new AbortController();
  const pending = client.handshake(controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(client.inspectWindow(), { name: 'TimeoutError' });
  assert.equal(calls.length, 2);
  assert(calls.every(c => c.aborted));
});

test('V4 已分配的实物不能再次满足同一配方的标签需求，重复槽位合并', () => {
  const recipe = defineRecipe({ source: 'mod_bridge_recipe_manager', recipeType: 'minecraft:crafting',
    station: { kind: 'inventory', blockSpec: 'inventory' },
    ingredients: [{ spec: 'oak_log', count: 1 }, { spec: '#logs', count: 1 }, { spec: '#minecraft:logs', count: 1 }],
    outputs: [{ item: 'demo:bundle', count: 1 }] });
  const recipeProvider = new CompositeRecipeProvider({ recipes: [recipe] });
  const inventory = [{ item: 'oak_log', count: 2 }];
  const g = compile({ targetSpec: 'demo:bundle', recipeProvider, inventory });
  assert.equal(find(g, '#minecraft:logs').targetCount, 2);
  assert.equal(active(reconcileTaskDag(g, { inventory }))?.resourceSpec, '#minecraft:logs');
  const ready = reconcileTaskDag(g, { inventory: [...inventory, { item: 'birch_log', count: 1 }] });
  assert.equal(active(ready)?.kind, 'craft');
});

test('V4 DAG 投影的旧字段保持严格，附带原图可恢复 OR、切换记录、状态和配方', () => {
  const first = reconcileTaskDag(compile());
  const g = reconcileTaskDag(first, { markStatus: { id: active(first)!.id, status: 'blocked' } });
  const view = taskDagToMilestones(g);
  assert(view.every(n => milestoneSchema.safeParse(n).success));
  assert.deepEqual(milestonesToTaskDag(view), g);
  const stored = JSON.parse(JSON.stringify({ milestones: view, taskDag: view.sourceDag }));
  assert.deepEqual(milestonesToTaskDag(stored.milestones, stored.taskDag), g);
  view.find(m => m.id === active(g)!.id)!.status = 'done';
  assert.equal(byId(milestonesToTaskDag(view), active(g)!.id).status, 'done');
});

test('V4 营火和工作台的大量原版变体不会挤掉厨锅、箱子与铁锭烧炼', () => {
  const many: RecipeProvider = {
    ...vanilla,
    lookup(item) {
      const count = item === 'campfire' ? 40 : item === 'crafting_table' ? 11 : item === 'magma_block' ? 1 : 0;
      if (!count) return vanilla.lookup(item);
      return Array.from({ length: count }, (_, i) => ({
        ...pick, recipeRef: item + i, result: { item, count: 1 },
        facility: item === 'campfire' ? 'crafting_table' : 'inventory',
        ingredients: [{ item: 'variant_' + i, count: 4 }],
      }));
    },
  };
  const { recipeProvider, tagRegistry } = packs.activate([fd], { vanilla: many });
  const g = compile({ recipeProvider, tagRegistry,
    containerMemory: [{ position, dimension: 'overworld', items: [{ item: 'iron_ingot', count: 3 }] }] });
  assert(g.nodes.length <= 40);
  assert.equal(deps(g, find(g, heat)).length, 3);
  assert(find(g, pot, 'craft'));
  const branches = deps(g, find(g, '#c:ingots/iron'));
  const chest = branches.find(n => n.container)!;
  const smelt = branches.find(n => n.kind === 'process')!;
  assert.equal(chest.targetCount, 3);
  assert.equal(deps(g, chest)[0].targetCount, 2);
  assert.equal(smelt.kind, 'process');
  assert(deps(g, smelt).some(n => n.resourceSpec === 'raw_iron'));
});

test('V4 子树内部受阻后只激活替代分支的前置叶子', () => {
  const g = validateTaskDag({ rootId: 'choice', nodes: [
    { ...node('choice', ['one', 'two']), combinator: 'or' }, node('one', ['a']), node('a'),
    { ...node('two', ['b']), priority: -1 }, node('b'),
  ] });
  const start = reconcileTaskDag(g);
  assert.equal(active(start)?.id, 'a');
  const alt = reconcileTaskDag(start, { markStatus: { id: 'a', status: 'blocked', failureReason: '站点失效' } });
  assert.equal(active(alt)?.id, 'b');
  assert.equal(byId(alt, 'two').status, 'pending');
  assert.deepEqual(alt.recentFallbacks, [{ parent: 'choice', from: 'one', to: 'two' }]);
});
