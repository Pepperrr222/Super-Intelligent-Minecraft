import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import { fixture, tick } from './fixtures.js';
import { TargetRegistry } from '../src/targets.js';
import { basicOperationSchema, targetQuerySchema, actionSchema } from '../src/schema.js';
import { ActionController } from '../src/controller.js';
import type { BasicOperation } from '../src/schema.js';

const require = createRequire(import.meta.url);
const native = createRequire(require.resolve('mineflayer'));
function setup() {
  const setup = fixture('1.21.1');
  const { bot, slots } = setup;
  const blocks = new Map<string, string>();
  const key = (p: { x: number; y: number; z: number }) => `${p.x},${p.y},${p.z}`;
  bot.blockAt = (p: Vec3) => {
    const name = blocks.get(key(p)) ?? (p.y < 0 ? 'stone' : 'air');
    return { name, position: p.clone(), stateId: bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block', shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]], diggable: name !== 'air', getProperties: () => ({}) };
  };
  bot.findBlocks = ({ matching, count }: any) => [...blocks].filter(([, name]) => matching.includes(bot.registry.blocksByName[name].id))
    .slice(0, count).map(([p]) => new Vec3(...p.split(',').map(Number) as [number, number, number]));
  bot.pathfinder.goto = async (goal: any) => { bot.entity.position = new Vec3(goal.x, goal.y, goal.z); };
  bot.lookAt = async () => {};
  bot.canDigBlock = () => true; bot.stopDigging = () => {};
  bot.dig = async (block: any) => { blocks.set(key(block.position), 'air'); };
  const put = (name: string, count: number) => {
    let slot = slots.findIndex(item => item?.name === name);
    if (slot < 0) slot = slots.findIndex((item, index) => index >= 9 && index < 45 && !item);
    slots[slot] = count > 0 ? { name, count, slot, type: bot.registry.itemsByName[name].id, metadata: 0 } as any : null;
  };
  bot.equip = async (item: any, destination: string) => {
    if (destination === 'hand') bot.heldItem = item;
    else slots[({ 'off-hand': 45, head: 5, torso: 6, legs: 7, feet: 8 } as any)[destination]] = item;
  };
  bot.placeBlock = async (block: any, face: Vec3) => {
    blocks.set(key(block.position.plus(face)), bot.heldItem.name);
    put(bot.heldItem.name, bot.heldItem.count - 1); bot.heldItem = null;
  };
  const { Recipe } = native('prismarine-recipe')(bot.registry);
  bot.recipesAll = (id: number) => Recipe.find(id, null);
  bot.craft = async (recipe: any, repetitions: number) => {
    for (const delta of recipe.delta) {
      const name = bot.registry.items[delta.id].name;
      const amount = slots.filter(item => item?.name === name).reduce((sum, item) => sum + item!.count, 0);
      put(name, amount + delta.count * repetitions);
    }
  };
  bot._syncWindow = async () => {};
  return { ...setup, blocks, put };
}
const observe = (actions: ReturnType<typeof setup>['actions'], input: Record<string, unknown>) => {
  const result = actions.query({ type: 'observe_targets', ...input }) as any;
  assert.equal(result.status, 'succeeded'); return result.data.targets as Array<{ ref: string; kind: string; name: string; position: Vec3 }>;
};
const operate = (operation: BasicOperation) => ({ type: 'operate' as const, operation });

test('target observations expose opaque public references and conservative placement candidates', () => {
  const { actions, blocks } = setup();
  blocks.set('2,0,0', 'crafting_table');
  const targets = observe(actions, { names: ['crafting_table'], placements: true, limit: 16 });
  assert.equal(targets[0]?.name, 'crafting_table');
  assert.ok(targets.some(target => target.kind === 'placement'));
  assert.ok(!JSON.stringify(targets).includes('stateId'));
  assert.ok(!JSON.stringify(targets).includes('entityId'));
  assert.ok(!targets.some(target => target.kind === 'placement' && target.position.x === 0 && target.position.z === 0));
  actions.dispose();
});

test('unknown, cross-Bot, expired, changed and dimension-stale references fail closed', async () => {
  const one = setup(), two = setup();
  one.blocks.set('2,0,0', 'crafting_table');
  const ref = observe(one.actions, { names: ['crafting_table'] })[0]!.ref;
  assert.equal((await two.actions.execute(operate({ type: 'navigate', targetRef: ref, range: 2 }))).error?.code, 'UNKNOWN_TARGET_REF');
  one.blocks.set('2,0,0', 'stone');
  assert.equal((await one.actions.execute(operate({ type: 'navigate', targetRef: ref, range: 2 }))).error?.code, 'STALE_TARGET_REF');
  one.blocks.set('2,0,0', 'crafting_table');
  let now = 100;
  const registry = new TargetRegistry(one.bot, () => now, 10);
  const entry = registry.observe(targetQuerySchema.parse({ type: 'observe_targets', names: ['crafting_table'] })).targets[0]!;
  now = 111;
  assert.throws(() => registry.resolve(entry.ref, ['block']), /过期/);
  one.bot.game.dimension = 'the_nether';
  assert.equal((await one.actions.execute(operate({ type: 'navigate', targetRef: ref, range: 2 }))).error?.code, 'STALE_TARGET_REF');
  one.actions.dispose(); two.actions.dispose();
});

test('placement rechecks occupancy, support and explicit held item before writing', async () => {
  const { actions, bot, blocks } = setup();
  let placed = 0; bot.placeBlock = async () => { placed++; };
  const target = observe(actions, { placements: true })[0]!;
  assert.equal((await actions.execute(operate({ type: 'place', targetRef: target.ref, item: 'crafting_table', face: 'up' }))).error?.code, 'HELD_ITEM_MISMATCH');
  bot.heldItem = { name: 'crafting_table' };
  blocks.set(`${target.position.x},-1,${target.position.z}`, 'air');
  assert.equal((await actions.execute(operate({ type: 'place', targetRef: target.ref, item: 'crafting_table', face: 'up' }))).error?.code, 'PLACEMENT_CHANGED');
  assert.equal(placed, 0); actions.dispose();
});

test('entity references track current position but reject recycled entity identities', async () => {
  const { bot, actions } = setup();
  bot.entities[7] = { id: 7, uuid: 'entity', name: 'item', position: new Vec3(2, 0, 0) };
  const ref = observe(actions, { entities: true })[0]!.ref;
  bot.entities[7].position = new Vec3(3, 0, 0);
  assert.equal(actions.observations.targets.resolve(ref, ['entity']).position.x, 3);
  bot.entities[7] = { ...bot.entities[7] };
  assert.throws(() => actions.observations.targets.resolve(ref, ['entity']), /已改变/);
  actions.dispose();
});

test('basic operation schemas reject raw coordinates, commands and invented parameters', () => {
  assert.equal(basicOperationSchema.safeParse({ type: 'equip', item: 'crafting_table' }).success, false);
  for (const operation of [{ type: 'dig', position: { x: 2, y: 0, z: 0 } }, { type: 'execute', code: 'anything' },
    { type: 'place', targetRef: 'invented', item: 'stone' }, { type: 'equip', item: 'stone', code: 'anything' }]) {
    assert.equal(actionSchema.safeParse(operate(operation as any)).success, false);
  }
});

test('cancelling a native operation holds the shared lease and prevents subsequent queued operations', async () => {
  const { actions, bot, put } = setup(); put('crafting_table', 1);
  let release!: () => void, next = 0;
  bot.equip = () => new Promise<void>(resolve => { release = resolve; });
  bot.unequip = async () => { next++; };
  const controller = new ActionController(actions);
  const pending = controller.execute({ taskId: 't', planRevision: 1, step: { id: 's', actions: [
    operate({ type: 'equip', item: 'crafting_table', destination: 'hand' }), operate({ type: 'unequip', destination: 'hand' }),
  ] } });
  await tick(); controller.stop();
  assert.equal((await pending).status, 'cancelled');
  assert.equal(actions.busy, true);
  release(); await tick();
  assert.equal(next, 0); assert.equal(actions.busy, false); actions.dispose();
});

test('native equip completion alone cannot confirm an equipment operation', async () => {
  const { actions, bot, put } = setup(); put('crafting_table', 1); bot.equip = async () => {};
  assert.equal((await actions.execute(operate({ type: 'equip', item: 'crafting_table', destination: 'hand' }))).error?.code, 'EQUIPMENT_UNCONFIRMED');
  actions.dispose();
});
