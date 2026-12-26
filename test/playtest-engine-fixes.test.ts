import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import { ActionError } from '../src/executor.js';
import { requireNonWindowInteraction } from '../src/window-policy.js';
import { fixture } from './fixtures.js';
import { patchBotCompatibility } from '../src/protocol-compat.js';
import { basicOperationSchema } from '../src/schema.js';

test('1.21.1 digTime normalizes held and head components and preserves mining context', () => {
  const { bot, slots } = fixture('1.21.1');
  patchBotCompatibility(bot);
  assert.equal(bot.digTime, undefined);
  bot.digTime = () => 99;
  patchBotCompatibility(bot);
  const patched = bot.digTime;
  patchBotCompatibility(bot);
  assert.equal(bot.digTime, patched);
  const enchanted = (item: string, name: string, level: number) => {
    const data = { enchantments: [{ id: bot.registry.enchantmentsByName[name].id, level }], showTooltip: true };
    return { type: bot.registry.itemsByName[item].id, componentMap: new Map([['enchantments', { data }]]),
      get enchants() { return data; } };
  };
  bot.getEquipmentDestSlot = (slot: string) => slot === 'head' ? 5 : -1;
  bot._getBlockAtEyeLevel = () => ({ name: 'flowing_water' });
  bot.game.gameMode = 'creative';
  bot.entity.onGround = false;
  bot.entity.effects = { haste: 1 };
  bot.inventory.slots[5] = enchanted('diamond_helmet', 'aqua_affinity', 1);
  for (const item of ['diamond_pickaxe', 'diamond_sword']) {
    bot.heldItem = enchanted(item, 'efficiency', 5);
    assert.equal(bot.digTime({ digTime(...args: unknown[]) {
      assert.deepEqual(args, [bot.heldItem.type, true, true, true,
        [{ name: 'efficiency', lvl: 5 }, { name: 'aqua_affinity', lvl: 1 }], bot.entity.effects]);
      return 42;
    } }), 42);
  }
  // Verify the actual prismarine-block speed calculation as well as the argument shape.
  const native = createRequire(createRequire(import.meta.url).resolve('mineflayer'));
  const Block = native('prismarine-block')(bot.registry);
  const stone = Block.fromStateId(bot.registry.blocksByName.stone.defaultState, 0);
  bot.game.gameMode = 'survival';
  bot.entity.onGround = true;
  bot.entity.effects = {};
  bot.heldItem = enchanted('diamond_pickaxe', 'efficiency', 5);
  const underwater = bot.digTime(stone);
  slots[5] = null;
  assert.ok(bot.digTime(stone) > underwater);
  bot._getBlockAtEyeLevel = () => null;
  assert.equal(bot.digTime(stone), underwater);
  bot.heldItem = { type: bot.heldItem.type, enchants: [] };
  assert.ok(bot.digTime(stone) > underwater);
  bot.heldItem = { type: 1, enchants: [{ name: 'efficiency', lvl: 3 }] };
  assert.deepEqual(bot.digTime({ digTime: (...args: unknown[]) => args[4] }), bot.heldItem.enchants);
  assert.equal(bot.digTime({}), 99);
  bot.entity = undefined;
  assert.equal(bot.digTime({ digTime: () => 0 }), 99);
});

test('failed path resets leave no idle dig listeners and preserve unrelated listeners', async () => {
  const { bot } = fixture();
  bot.digTime = () => 0;
  patchBotCompatibility(bot);
  function detectDiggingStopped() {}
  const other = () => {};
  const events = ['diggingAborted', 'diggingCompleted'];
  for (const event of events) bot.on(event, other);
  for (let i = 0; i < 15; i++) {
    for (const event of events) bot.on(event, detectDiggingStopped);
    await Promise.resolve();
    for (const event of events) assert.deepEqual(bot.listeners(event), [other]);
  }
  bot.targetDigBlock = {};
  for (const event of events) bot.on(event, detectDiggingStopped);
  await Promise.resolve();
  for (const event of events) assert.deepEqual(bot.listeners(event), [other, detectDiggingStopped]);
});

test('block filters expand only known registry members in both queries', () => {
  const { bot, actions } = fixture('1.21.1');
  const world = ['oak_log', 'birch_planks', 'stone', 'deepslate_iron_ore'];
  bot.blockAt = (position: Vec3) => ({ name: world[position.x], position, stateId: position.x });
  bot.findBlocks = ({ matching }: { matching: number[] }) => {
    assert.equal(new Set(matching).size, matching.length);
    return world.flatMap((name, x) => matching.includes(bot.registry.blocksByName[name].id) ? [new Vec3(x, 0, 0)] : []);
  };
  for (const [type, field, key] of [['find_blocks', 'names', 'blocks'], ['observe_targets', 'blockNames', 'targets'],
    ['observe_targets', 'names', 'targets']] as const) {
    const query = (...names: string[]): any => actions.query({ type, [field]: names });
    const result = query('#logs', '#planks', 'oak_log', '#iron_ores');
    assert.equal(result.status, 'succeeded');
    assert.deepEqual(result.data[key].map((b: { name: string }) => b.name), ['oak_log', 'birch_planks', 'deepslate_iron_ore']);
    for (const invalid of ['#nonexistent_tag', 'fake_block_xyz']) assert.match(query('#logs', invalid).error, /UNKNOWN_BLOCK/);
  }
});

test('validateTargets rejects mismatched refs before execution', () => {
  const { actions: { observations } } = fixture();
  const p = new Vec3(1, 0, 0);
  const position = observations.targets.registerPosition(p).target.ref;
  const block = observations.targets.observeBlock(p)!.ref;
  const validate = (type: string, targetRef: string) =>
    observations.validateTargets([basicOperationSchema.parse({ type, targetRef, ...(type === 'navigate' ? { range: 1 } : {}) })]);
  assert.throws(() => validate('dig', position), /TARGET_KIND_MISMATCH.*dig.*block.*find_blocks/);
  const craft = { type: 'craft', item: 'stick', count: 1, recipeRef: 'a'.repeat(64) };
  assert.throws(() => observations.validateTargets([basicOperationSchema.parse({ ...craft, tableRef: position })]),
    /TARGET_KIND_MISMATCH.*block.*tableRef/);
  assert.throws(() => observations.validateTargets([basicOperationSchema.parse({
    type: 'wait_until', condition: { kind: 'entity_near', targetRef: block, distance: 3 },
  })]), /TARGET_KIND_MISMATCH.*entity.*condition.targetRef/);
  validate('dig', block);
  validate('navigate', position);
  assert.throws(() => validate('attack_once', block), /TARGET_KIND_MISMATCH.*entity/);
});

test('entity refs become stale before distance checks when a target disappears or changes', () => {
  const { bot, actions } = fixture('1.21.1');
  const { targets } = actions.observations;
  bot.entities[7] = { id: 7, name: 'rabbit', uuid: 'first', isValid: true, position: new Vec3(1, 0, 0) };
  const entity = bot.entities[7];
  const { ref } = targets.observeEntity(entity);
  const resolve = () => targets.resolve(ref, ['entity']);
  const stale = (error: unknown) => error instanceof ActionError && error.code === 'STALE_TARGET_REF';

  delete bot.entities[7];
  assert.throws(resolve, stale);
  bot.entities[7] = entity;
  bot.entities[7].position = undefined;
  assert.throws(resolve, stale);
  bot.entities[7].position = new Vec3(40, 0, 0);
  entity.isValid = false;
  assert.throws(resolve, stale);
  entity.isValid = true;
  bot.entities[7] = { ...entity };
  assert.throws(resolve, stale);
  bot.entities[7] = entity;
  entity.uuid = 'second';
  assert.throws(resolve, stale);
  entity.uuid = 'first';
  const unseen = (error: unknown) => error instanceof ActionError && error.code === 'TARGET_NOT_OBSERVED';
  assert.throws(resolve, unseen);
  bot.entities[7].position = { x: '1', y: 0, z: 0 };
  assert.throws(resolve, unseen);
  entity.position = new Vec3(32, 0, 0);
  assert.deepEqual(resolve().position, { x: 32, y: 0, z: 0 });
});

test('window policy names the dedicated operations and preserves close_window guidance', () => {
  for (const [kind, names, hints] of [
    ['block', ['chest', 'trapped_chest', 'barrel', 'shulker_box', 'red_shulker_box', 'hopper', 'dispenser', 'dropper', 'ender_chest'],
      ['container_inspect', 'container_transfer']],
    ['block', ['furnace', 'blast_furnace', 'smoker'], ['furnace_inspect', 'furnace_put', 'furnace_take', 'sim.smelt']],
    ['block', ['crafting_table'], ['craft', 'craft_output', 'tableRef']],
    ['block', ['enchanting_table'], ['enchant', 'sim.enchant']],
    ['block', ['anvil', 'chipped_anvil', 'damaged_anvil'], ['anvil', 'sim.anvil']],
    ['entity', ['villager', 'wandering_trader'], ['trade_inspect', 'trade']],
    ['block', ['loom'], ['专用']],
    ['entity', ['oak_chest_boat'], ['专用']],
  ] as const) {
    for (const name of names) {
      assert.throws(() => requireNonWindowInteraction(kind, name), (error: unknown) => {
        assert.ok(error instanceof ActionError);
        assert.equal(error.code, 'WINDOW_ACTION_REQUIRED');
        for (const hint of [...hints, '遗留窗口可用 close_window 关闭']) assert.ok(error.message.includes(hint), name + ' ' + hint);
        return true;
      });
    }
  }
  requireNonWindowInteraction('block', 'lever');
  requireNonWindowInteraction('entity', 'rabbit');
});
