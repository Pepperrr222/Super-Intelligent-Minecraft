import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import {
  ActionError,
  BotRecipeProvider,
  CompositeRecipeProvider,
  Observations,
  TagRegistry,
  craftingOptions,
  defineRecipe,
  evaluateRecipe,
  hydrateMineflayerRegistry,
  recipeHandle,
} from '../src/index.js';
import { craftWithEvidence, synthesizeNativeRecipe } from '../src/crafting.js';
import type { Context } from '../src/executor.js';

function makeContext(): Context {
  const signal = new AbortController().signal;
  return {
    signal,
    check() {},
    cleanup() {},
    async sleep() {},
  };
}

function makeMockBot(initialSlots: Array<any> = []) {
  const emitter = new EventEmitter() as any;
  const items: Record<number, any> = {
    1: { id: 1, name: 'stone', displayName: 'Stone', stackSize: 64 },
    260: { id: 260, name: 'apple', displayName: 'Apple', stackSize: 64 },
    281: { id: 281, name: 'bowl', displayName: 'Bowl', stackSize: 64 },
    297: { id: 297, name: 'bread', displayName: 'Bread', stackSize: 64 },
    344: { id: 344, name: 'egg', displayName: 'Egg', stackSize: 16 },
    366: { id: 366, name: 'cooked_chicken', displayName: 'Cooked Chicken', stackSize: 64 },
    391: { id: 391, name: 'carrot', displayName: 'Carrot', stackSize: 64 },
    393: { id: 393, name: 'baked_potato', displayName: 'Baked Potato', stackSize: 64 },
    501: { id: 501, name: 'oak_planks', displayName: 'Oak Planks', stackSize: 64 },
    502: { id: 502, name: 'birch_planks', displayName: 'Birch Planks', stackSize: 64 },
  };
  const itemsByName: Record<string, any> = Object.fromEntries(Object.values(items).map(i => [i.name, i]));
  const blocks: Record<number, any> = {
    1: { id: 1, name: 'stone', displayName: 'Stone', hardness: 1.5, minStateId: 1, maxStateId: 1, boundingBox: 'block', diggable: true, shapes: [[0, 0, 0, 1, 1, 1]] },
    182: { id: 182, name: 'crafting_table', displayName: 'Crafting Table', hardness: 2.5, minStateId: 4277, maxStateId: 4277, boundingBox: 'block', diggable: true, shapes: [[0, 0, 0, 1, 1, 1]] },
  };
  const blocksByName: Record<string, any> = Object.fromEntries(Object.values(blocks).map(b => [b.name, b]));
  const blocksByStateId: Record<number, any> = {
    1: blocks[1],
    4277: blocks[182],
  };

  const slots = new Array(46).fill(null);
  initialSlots.forEach((slot, idx) => {
    slots[9 + idx] = slot ? { slot: 9 + idx, ...slot } : null;
  });

  const worldBlocks = new Map<string, { stateId: number; position: Vec3 }>();

  emitter.version = '1.21.1';
  emitter.username = 'SIMCompanion';
  emitter.health = 20;
  emitter.food = 20;
  emitter.entity = {
    id: 1,
    position: new Vec3(0, 64, 0),
    velocity: new Vec3(0, 0, 0),
    yaw: 0,
    pitch: 0,
    onGround: true,
    height: 1.62,
  };
  emitter.entities = {};
  emitter.game = { dimension: 'overworld', gameMode: 'survival' };
  emitter.registry = {
    items,
    itemsByName,
    itemsArray: Object.values(items),
    foodsByName: {},
    blocks,
    blocksByName,
    blocksByStateId,
    blocksArray: Object.values(blocks),
    blockCollisionShapes: { blocks: { air: 0, stone: 1 }, shapes: { 0: [], 1: [[0, 0, 0, 1, 1, 1]] } },
  };
  emitter.inventory = Object.assign(new EventEmitter(), {
    slots,
    inventoryStart: 9,
    inventoryEnd: 45,
    selectedItem: null,
    items: () => slots.filter(Boolean),
    firstEmptySlotRange: (s: number, e: number) => {
      for (let i = s; i < e; i++) if (!slots[i]) return i;
      return null;
    },
  });
  emitter.currentWindow = null;
  emitter.recipesAll = () => [];
  emitter.recipesFor = () => [];
  emitter.blockAt = (pos: Vec3) => {
    const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    const stored = worldBlocks.get(key);
    if (!stored) return null;
    const entry = emitter.registry.blocksByStateId[stored.stateId];
    if (!entry) return { name: '', stateId: stored.stateId, position: stored.position, diggable: false, getProperties: () => ({}) };
    return {
      type: entry.id,
      name: entry.name,
      stateId: stored.stateId,
      position: stored.position,
      diggable: entry.diggable,
      boundingBox: entry.boundingBox,
      shapes: entry.shapes,
      getProperties: () => ({}),
    };
  };
  emitter.findBlocks = (opts: { matching: number[]; maxDistance: number; count: number }) => {
    const out: Vec3[] = [];
    for (const stored of worldBlocks.values()) {
      const entry = emitter.registry.blocksByStateId[stored.stateId];
      if (!entry || !opts.matching.includes(entry.id)) continue;
      if (stored.position.distanceTo(emitter.entity.position) <= opts.maxDistance) out.push(stored.position);
    }
    return out.slice(0, opts.count);
  };
  emitter._setWorldBlock = (x: number, y: number, z: number, stateId: number) => {
    worldBlocks.set(`${x},${y},${z}`, { stateId, position: new Vec3(x, y, z) });
  };
  return emitter;
}

test('hydrateMineflayerRegistry adds modded items/blocks/states without overwriting vanilla and rehydrates unknown slots', () => {
  const bot = makeMockBot([
    { type: 1401, name: 'unknown', displayName: 'unknown', count: 3, stackSize: 1 },
    { type: 260, name: 'apple', displayName: 'Apple', count: 2, stackSize: 64 },
  ]);

  const stats = hydrateMineflayerRegistry(bot, {
    items: {
      'minecraft:apple': { numericId: 260, stackSize: 16, displayName: 'Modified Apple' },
      'farmersdelight:onion': {
        numericId: 1401,
        stackSize: 64,
        displayName: 'Onion',
        food: { nutrition: 2, saturation: 0.4 },
      },
      'farmersdelight:roast_chicken_block': {
        numericId: 1402,
        stackSize: 1,
        displayName: 'Roast Chicken',
      },
    },
    blocks: {
      'minecraft:crafting_table': { numericId: 182, defaultStateId: 4277, minStateId: 4277, maxStateId: 4277, solid: true },
      'farmersdelight:cooking_pot': {
        numericId: 1100,
        defaultStateId: 27000,
        minStateId: 27000,
        maxStateId: 27015,
        solid: true,
        hardness: 2,
        mineableTag: '#minecraft:mineable/pickaxe',
      },
      'farmersdelight:cutting_board': {
        numericId: 1101,
        defaultStateId: 27100,
        minStateId: 27100,
        maxStateId: 27200,
        stateIds: [27100, 27104, 27200],
        solid: false,
        hardness: 1,
      },
    },
  });

  assert.equal(stats.addedItems, 2);
  assert.equal(stats.addedBlocks, 2);
  assert.equal(stats.addedStates, 16 + 3);
  assert.equal(stats.rehydratedSlots, 1);

  // Vanilla entries remain untouched.
  assert.equal(bot.registry.items[260].stackSize, 64);
  assert.equal(bot.registry.itemsByName.apple.displayName, 'Apple');
  assert.equal(bot.registry.blocks[182].hardness, 2.5);

  // Modded items & food registered.
  assert.equal(bot.registry.itemsByName['farmersdelight:onion'].id, 1401);
  assert.equal(bot.registry.foodsByName['farmersdelight:onion'].foodPoints, 2);
  assert.equal(bot.registry.itemsByName['farmersdelight:roast_chicken_block'].stackSize, 1);

  // Existing unknown slot rehydrated in-place.
  assert.equal(bot.inventory.slots[9].name, 'farmersdelight:onion');
  assert.equal(bot.inventory.slots[9].stackSize, 64);

  // Modded blocks & non-contiguous stateIds registered.
  assert.equal(bot.registry.blocksByName['farmersdelight:cooking_pot'].id, 1100);
  assert.equal(bot.registry.blocksByStateId[27005].name, 'farmersdelight:cooking_pot');
  assert.equal(bot.registry.blocksByStateId[27104].name, 'farmersdelight:cutting_board');
  assert.equal(bot.registry.blocksByStateId[27105], undefined);
  assert.equal(bot.registry.blockCollisionShapes.blocks['farmersdelight:cooking_pot'], 1);
  assert.equal(bot.registry.blockCollisionShapes.blocks['farmersdelight:cutting_board'], 0);

  // find_blocks and inspect_block now resolve modded blocks natively.
  bot._setWorldBlock(2, 64, 0, 27002);
  bot._setWorldBlock(3, 64, 0, 27104);
  const obs = new Observations(bot, 32, 'test');
  const found = obs.query({ type: 'find_blocks', names: ['farmersdelight:cooking_pot', 'farmersdelight:cutting_board'], radius: 8 });
  assert.equal(found.status, 'succeeded');
  assert.equal((found.data as any).blocks.length, 2);
  assert.deepEqual(
    (found.data as any).blocks.map((b: any) => b.name).sort(),
    ['farmersdelight:cooking_pot', 'farmersdelight:cutting_board'],
  );
  obs.dispose();
});

test('modded shaped workbench recipe (roast_chicken_block) works through crafting_options, validateCrafts, and craftWithEvidence', async () => {
  const bot = makeMockBot([
    { type: 1401, name: 'farmersdelight:onion', count: 1, stackSize: 64 },
    { type: 344, name: 'egg', count: 1, stackSize: 16 },
    { type: 297, name: 'bread', count: 1, stackSize: 64 },
    { type: 366, name: 'cooked_chicken', count: 1, stackSize: 64 },
    { type: 391, name: 'carrot', count: 1, stackSize: 64 },
    { type: 393, name: 'baked_potato', count: 1, stackSize: 64 },
    { type: 281, name: 'bowl', count: 1, stackSize: 64 },
  ]);

  hydrateMineflayerRegistry(bot, {
    items: {
      'farmersdelight:onion': { numericId: 1401, stackSize: 64 },
      'farmersdelight:roast_chicken_block': { numericId: 1402, stackSize: 1 },
    },
    blocks: {},
  });
  bot._setWorldBlock(1, 64, 0, 4277); // crafting_table

  const roastChickenRecipe = defineRecipe({
    recipeId: 'farmersdelight:roast_chicken_block',
    gridWidth: 3,
    gridHeight: 3,
    gridSlots: [
      '#c:crops/onion', '#c:eggs', 'minecraft:bread',
      'minecraft:carrot', 'minecraft:cooked_chicken', 'minecraft:baked_potato',
      null, 'minecraft:bowl', null,
    ],
    recipeType: 'minecraft:crafting',
    station: { kind: 'block_gui', blockSpec: 'minecraft:crafting_table' },
    ingredients: [
      { spec: '#c:crops/onion', count: 1 },
      { spec: '#c:eggs', count: 1 },
      { spec: 'minecraft:bread', count: 1 },
      { spec: 'minecraft:carrot', count: 1 },
      { spec: 'minecraft:cooked_chicken', count: 1 },
      { spec: 'minecraft:baked_potato', count: 1 },
      { spec: 'minecraft:bowl', count: 1 },
    ],
    outputs: [{ item: 'farmersdelight:roast_chicken_block', count: 1 }],
    source: 'mod_bridge_recipe_manager',
  });

  const tagRegistry = TagRegistry.createDefault();
  tagRegistry.hydrateFromSnapshot({
    tags: {
      item: {
        '#c:crops/onion': ['farmersdelight:onion'],
        '#c:eggs': ['minecraft:egg'],
      },
    },
    items: {
      'farmersdelight:onion': { numericId: 1401, stackSize: 64 },
      'farmersdelight:roast_chicken_block': { numericId: 1402, stackSize: 1 },
    },
    blocks: {},
    entities: {},
  });
  const recipeProvider = new CompositeRecipeProvider({ tagRegistry, recipes: [roastChickenRecipe] });
  const obs = new Observations(bot, 32, 'test', { tagRegistry, recipeProvider, loadedMods: ['farmersdelight'] });

  const optRes = obs.query({
    type: 'crafting_options',
    goals: [{ item: 'farmersdelight:roast_chicken_block', count: 1 }],
    facilities: ['crafting_table'],
  });
  assert.equal(optRes.status, 'succeeded');
  const goalOpt = (optRes.data as any).goals[0];
  assert.equal(goalOpt.materialsReady, true);
  assert.equal(goalOpt.alternatives.length, 1);
  assert.equal(goalOpt.alternatives[0].craftable, true);
  assert.equal(goalOpt.alternatives[0].recipe.recipeRef, recipeHandle(roastChickenRecipe as any));

  const tableObs = obs.inspectBlock({ x: 1, y: 64, z: 0 });
  assert.equal(tableObs.known, true);
  assert.equal(obs.validateCrafts([{
    type: 'craft_output',
    item: 'farmersdelight:roast_chicken_block',
    outputCount: 1,
    recipeRef: goalOpt.alternatives[0].recipe.recipeRef,
    tableRef: tableObs.ref,
  }]), undefined);

  let craftedRecipe: any = null;
  bot.craft = async (recipe: any, count: number, table: any) => {
    craftedRecipe = recipe;
    assert.equal(count, 1);
    assert.equal(table?.name, 'crafting_table');
    // Consume inputs and add output to inventory
    for (let i = 9; i <= 15; i++) bot.inventory.slots[i] = null;
    bot.inventory.slots[20] = {
      slot: 20,
      type: 1402,
      name: 'farmersdelight:roast_chicken_block',
      count: 1,
      stackSize: 1,
    };
  };

  const result = await craftWithEvidence(
    bot,
    makeContext(),
    { item: 'farmersdelight:roast_chicken_block', outputCount: 1, recipeRef: roastChickenRecipe.recipeRef },
    bot.blockAt(new Vec3(1, 64, 0)),
    obs.knowledge,
  );

  assert.equal(result.gained, 1);
  assert.equal(result.completed, 1);
  assert.equal(result.consumed.length, 7);
  assert.deepEqual(result.consumed.find(i => i.item === 'farmersdelight:onion'), { item: 'farmersdelight:onion', count: 1 });
  assert.ok(craftedRecipe);
  assert.equal(craftedRecipe.requiresTable, true);
  assert.equal(craftedRecipe.inShape.length, 3);
  assert.equal(craftedRecipe.inShape[0][0].id, 1401); // farmersdelight:onion
  assert.equal(craftedRecipe.inShape[0][1].id, 344); // egg
  assert.equal(craftedRecipe.inShape[1][1].id, 366); // cooked_chicken
  assert.equal(craftedRecipe.inShape[2][0].id, -1); // empty slot
  assert.equal(craftedRecipe.inShape[2][1].id, 281); // bowl
  obs.dispose();
});

test('shapeless modded crafting + multi-member tag resolution + fail-closed safety guards', async () => {
  const bot = makeMockBot([
    { type: 501, name: 'oak_planks', count: 1, stackSize: 64 },
    { type: 502, name: 'birch_planks', count: 1, stackSize: 64 },
  ]);
  hydrateMineflayerRegistry(bot, {
    items: { 'farmersdelight:cutting_board': { numericId: 1403, stackSize: 64 } },
    blocks: {},
  });

  const tagRegistry = TagRegistry.createDefault();
  const shapeless = defineRecipe({
    recipeId: 'farmersdelight:test_board',
    recipeType: 'minecraft:crafting',
    station: { kind: 'inventory', blockSpec: 'inventory' },
    ingredients: [{ spec: '#minecraft:planks', count: 2 }],
    outputs: [{ item: 'farmersdelight:cutting_board', count: 1 }],
    source: 'mod_bridge_recipe_manager',
  });
  const recipeProvider = new CompositeRecipeProvider({ tagRegistry, recipes: [shapeless] });
  const knowledge = { tagRegistry, recipeProvider, loadedMods: ['farmersdelight'] };

  // Multi-member tag evaluates cleanly across oak_planks + birch_planks
  const provider = new BotRecipeProvider(bot, () => knowledge);
  const records = provider.lookup('farmersdelight:cutting_board');
  assert.equal(records.length, 1);
  const ev = evaluateRecipe(records[0]!, 1, [{ item: 'oak_planks', count: 1 }, { item: 'birch_planks', count: 1 }], [], tagRegistry);
  assert.equal(ev.craftable, true);

  // Synthesized shapeless recipe draws 1 birch_planks and 1 oak_planks
  const synth = synthesizeNativeRecipe(shapeless, bot, tagRegistry);
  assert.ok(synth);
  assert.equal(synth.inShape, null);
  assert.deepEqual(synth.ingredients.map((i: any) => i.id).sort(), [501, 502]);

  // Special material guard rejects enchanted/custom plank even through #tag match
  bot.inventory.slots[9].customName = 'KeepMe';
  await assert.rejects(
    () => craftWithEvidence(bot, makeContext(), { item: 'farmersdelight:cutting_board', outputCount: 1, recipeRef: shapeless.recipeRef }, undefined, knowledge),
    (err: unknown) => err instanceof ActionError && err.code === 'SPECIAL_MATERIAL_SELECTION_REQUIRED',
  );
  delete bot.inventory.slots[9].customName;

  // Table-required guard fails closed when table is omitted
  const tableRecipe = defineRecipe({
    recipeId: 'farmersdelight:test_table_board',
    recipeType: 'minecraft:crafting',
    station: { kind: 'block_gui', blockSpec: 'minecraft:crafting_table' },
    ingredients: [{ spec: '#minecraft:planks', count: 2 }],
    outputs: [{ item: 'farmersdelight:cutting_board', count: 1 }],
    source: 'mod_bridge_recipe_manager',
  });
  recipeProvider.addRecipes([tableRecipe]);
  await assert.rejects(
    () => craftWithEvidence(bot, makeContext(), { item: 'farmersdelight:cutting_board', outputCount: 1, recipeRef: tableRecipe.recipeRef }, undefined, knowledge),
    (err: unknown) => err instanceof ActionError && err.code === 'CRAFTING_TABLE_REQUIRED',
  );

  // Insufficient materials guard fails closed before any bot.craft call
  bot.craft = async () => { throw new Error('must not be called'); };
  await assert.rejects(
    () => craftWithEvidence(bot, makeContext(), { item: 'farmersdelight:cutting_board', outputCount: 2, recipeRef: shapeless.recipeRef }, undefined, knowledge),
    (err: unknown) => err instanceof ActionError && err.code === 'INSUFFICIENT_MATERIALS',
  );

  // craftingOptions reports tag availability cleanly
  const options = craftingOptions(provider, {
    goals: [{ item: 'farmersdelight:cutting_board', count: 1 }],
    mode: 'additional',
    facilities: [],
    maxDepth: 4,
    maxNodes: 32,
    maxAlternatives: 4,
    includeDependencies: false,
    expandMembers: false,
  }, [{ item: 'oak_planks', count: 1 }, { item: 'birch_planks', count: 1 }], [], tagRegistry);
  assert.equal(options.materialsReady, true);
});

test('recipes query exposes modded recipes and ContainerMemory.invalidateUnknown clears stale pre-hydration chests', () => {
  const bot = makeMockBot([]);
  hydrateMineflayerRegistry(bot, {
    items: {
      'farmersdelight:onion': { numericId: 1424, stackSize: 64 },
      'farmersdelight:roast_chicken_block': { numericId: 1504, stackSize: 1 },
    },
    blocks: {},
  });
  const tagRegistry = TagRegistry.createDefault();
  tagRegistry.hydrateFromSnapshot({
    tags: { item: { '#c:crops/onion': ['farmersdelight:onion'], '#c:eggs': ['minecraft:egg'] } },
    items: { 'farmersdelight:roast_chicken_block': { displayName: '烤鸡', numericId: 1504, stackSize: 1 } },
    blocks: {},
    entities: {},
  });
  const roastRecipe = defineRecipe({
    recipeId: 'farmersdelight:roast_chicken_block',
    recipeType: 'minecraft:crafting',
    station: { kind: 'block_gui', blockSpec: 'minecraft:crafting_table' },
    ingredients: [
      { spec: '#c:crops/onion', count: 1 },
      { spec: '#c:eggs', count: 1 },
      { spec: 'minecraft:cooked_chicken', count: 1 },
    ],
    outputs: [{ item: 'farmersdelight:roast_chicken_block', count: 1 }],
    source: 'mod_bridge_recipe_manager',
  });
  const recipeProvider = new CompositeRecipeProvider({ tagRegistry, recipes: [roastRecipe] });
  const obs = new Observations(bot, 32, 'test', { tagRegistry, recipeProvider, loadedMods: ['farmersdelight'] });

  const recipesQuery = obs.query({ type: 'recipes', item: 'farmersdelight:roast_chicken_block' });
  assert.equal(recipesQuery.status, 'succeeded');
  const rows = recipesQuery.data as any[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].station, 'crafting_table');
  assert.equal(rows[0].requiresTable, true);
  assert.equal(rows[0].ingredients.some((i: any) => i.item === 'farmersdelight:onion'), true);

  obs.containers.restore({
    containers: [{
      id: 'test:overworld:-27,66,148',
      scope: 'test',
      dimension: 'overworld',
      positions: [{ x: -27, y: 66, z: 148 }],
      block: 'chest',
      observedAt: 1,
      status: 'historical',
      slots: [{ slot: 0, name: 'unknown', count: 5, special: false }],
    }],
  });
  assert.equal(obs.containers.invalidateUnknown(), 1);
  const mem = obs.containers.query([], 8);
  assert.equal(mem.containers[0]!.status, 'invalidated');
  assert.equal(mem.containers[0]!.slots.length, 0);
  assert.equal(obs.containers.query(['farmersdelight:onion'], 8).uninspectedNearby, undefined);
  bot.entity.position = new Vec3(-27, 66, 147);
  const miss = obs.containers.query(['farmersdelight:onion'], 8);
  assert.equal(miss.total, 0);
  assert.equal(miss.uninspectedNearby?.length, 1);
  assert.match(miss.note ?? '', /fetch_items/u);
  obs.dispose();
});
