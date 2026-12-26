import test from 'node:test';
import assert from 'node:assert/strict';
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { fixture } from './fixtures.js';
import {
  configureCerebellumMovements,
  isEncapsulatingSoftCover,
  isFenceGate,
  isSoftNaturalCover,
  isWoodenDoor,
  snowLayerCount,
} from '../src/movement-policy.js';
import { isWoodenTrapdoor } from '../src/navigation/index.js';

const { Movements } = pathfinderPackage;

type MockBlockSpec = {
  name: string;
  boundingBox?: string;
  diggable?: boolean;
  shapes?: number[][];
  props?: Record<string, unknown>;
};

function makeBlock(bot: any, pos: Vec3, spec: MockBlockSpec) {
  const def = bot.registry.blocksByName[spec.name];
  const type = def?.id ?? 0;
  return {
    name: spec.name,
    type,
    stateId: def?.minStateId ?? 1,
    position: pos.clone(),
    boundingBox: spec.boundingBox ?? (spec.name === 'air' ? 'empty' : 'block'),
    diggable: spec.diggable ?? (spec.name !== 'air' && spec.name !== 'water' && spec.name !== 'lava'),
    shapes: spec.shapes ?? (spec.name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]]),
    getProperties: () => spec.props ?? {},
  };
}

test('movement-policy predicates distinguish soft natural cover from crops, structures, and iron doors', () => {
  for (const ok of ['snow', 'spruce_leaves', 'oak_leaves', 'cobweb', 'short_grass', 'tall_grass', 'fern', 'vine', 'sweet_berry_bush']) {
    assert.equal(isSoftNaturalCover(ok), true, `expected ${ok} to be soft cover`);
  }
  for (const reject of ['stone', 'dirt', 'grass_block', 'oak_planks', 'spruce_log', 'chest', 'wheat', 'carrots', 'spruce_door', 'iron_door', 'cobblestone']) {
    assert.equal(isSoftNaturalCover(reject), false, `expected ${reject} NOT to be soft cover`);
  }

  assert.equal(isWoodenDoor('oak_door'), true);
  assert.equal(isWoodenDoor('spruce_door'), true);
  assert.equal(isWoodenDoor('copper_door'), true);
  assert.equal(isWoodenDoor('iron_door'), false);
  assert.equal(isWoodenDoor('oak_trapdoor'), false);

  assert.equal(isFenceGate('oak_fence_gate'), true);
  assert.equal(isFenceGate('spruce_fence_gate'), true);
  assert.equal(isFenceGate('oak_fence'), false);

  assert.equal(snowLayerCount({ name: 'snow', getProperties: () => ({ layers: 3 }) }), 3);
  assert.equal(snowLayerCount({ name: 'snow', getProperties: () => ({ layers: '6' }) }), 6);
  assert.equal(snowLayerCount({ name: 'stone', getProperties: () => ({ layers: 6 }) }), 0);

  assert.equal(isEncapsulatingSoftCover({ name: 'snow', getProperties: () => ({ layers: 4 }) }), false);
  assert.equal(isEncapsulatingSoftCover({ name: 'snow', getProperties: () => ({ layers: 5 }) }), true);
  assert.equal(isEncapsulatingSoftCover({ name: 'cobweb', getProperties: () => ({}) }), true);
  assert.equal(isEncapsulatingSoftCover({ name: 'spruce_leaves', getProperties: () => ({}) }), true);
  assert.equal(isEncapsulatingSoftCover({ name: 'stone', getProperties: () => ({}) }), false);
});

test('configureCerebellumMovements enables safe soft-cover traversal, doors, and thick-snow awareness', () => {
  const f = fixture('1.21.1');
  const world = new Map<string, MockBlockSpec>();
  world.set('0,63,0', { name: 'grass_block' });
  world.set('1,64,0', { name: 'spruce_leaves' });
  world.set('2,64,0', { name: 'spruce_leaves' });
  world.set('2,65,0', { name: 'water', boundingBox: 'empty', diggable: false, shapes: [] });
  world.set('3,64,0', { name: 'oak_planks' });
  world.set('4,64,0', { name: 'wheat', boundingBox: 'empty', shapes: [] });
  world.set('5,64,0', { name: 'snow', boundingBox: 'empty', shapes: [[0, 0, 0, 1, 0.375, 1]], props: { layers: '4' } });
  world.set('6,64,0', { name: 'snow', boundingBox: 'empty', shapes: [[0, 0, 0, 1, 0.625, 1]], props: { layers: '6' } });
  world.set('7,64,0', { name: 'spruce_door', shapes: [[0, 0, 0, 0.1875, 1, 1]], props: { open: false, half: 'lower' } });
  world.set('7,65,0', { name: 'spruce_door', shapes: [[0, 0, 0, 0.1875, 1, 1]], props: { open: false, half: 'upper' } });
  world.set('8,64,0', { name: 'spruce_door', shapes: [[0, 0, 0, 0.1875, 1, 1]], props: { open: true, half: 'lower' } });
  world.set('9,64,0', { name: 'iron_door', shapes: [[0, 0, 0, 0.1875, 1, 1]], props: { open: false, half: 'lower' } });
  world.set('10,64,0', { name: 'oak_fence_gate', shapes: [[0, 0, 0.375, 1, 1, 0.625]], props: { open: false } });
  world.set('11,64,0', { name: 'oak_fence_gate', shapes: [], props: { open: true } });

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    const spec = world.get(`${x},${y},${z}`) ?? { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] };
    return makeBlock(f.bot, new Vec3(x, y, z), spec);
  };

  try {
    const movements = configureCerebellumMovements(f.bot, new Movements(f.bot));
    assert.equal(movements.canDig, true);
    assert.equal(movements.digCost, 2);
    assert.equal(movements.canOpenDoors, true);
    assert.equal(movements.allow1by1towers, false);
    assert.deepEqual(movements.scafoldingBlocks, []);

    for (const hazard of ['sweet_berry_bush', 'powder_snow', 'lava', 'fire', 'cobweb']) {
      const id = f.bot.registry.blocksByName[hazard].id;
      assert.equal(movements.blocksToAvoid.has(id), true, `expected ${hazard} in blocksToAvoid`);
    }

    assert.equal(movements.safeToBreak(f.bot.blockAt(new Vec3(1, 64, 0))), true);
    // Dry spruce_leaves safe, leaves directly under water rejected by dontCreateFlow
    assert.equal(movements.safeToBreak(f.bot.blockAt(new Vec3(2, 64, 0))), false);
    assert.equal(movements.safeToBreak(f.bot.blockAt(new Vec3(3, 64, 0))), false);
    assert.equal(movements.safeToBreak(f.bot.blockAt(new Vec3(4, 64, 0))), false);
    assert.equal(movements.safeToBreak(f.bot.blockAt(new Vec3(6, 64, 0))), true);
    assert.equal(movements.safeToBreak(f.bot.blockAt(new Vec3(7, 64, 0))), false);

    const origin = new Vec3(0, 0, 0);
    const thinSnow = movements.getBlock(origin, 5, 64, 0);
    assert.equal(thinSnow.safe, true);

    const thickSnow = movements.getBlock(origin, 6, 64, 0);
    assert.equal(thickSnow.safe, false);
    assert.equal(movements.safeToBreak(thickSnow), true);

    const closedDoorLower = movements.getBlock(origin, 7, 64, 0);
    assert.equal(closedDoorLower.safe, false);
    assert.equal(closedDoorLower.openable, true);

    const closedDoorUpper = movements.getBlock(origin, 7, 65, 0);
    assert.equal(closedDoorUpper.safe, true);
    assert.equal(closedDoorUpper.openable, false);

    const openDoor = movements.getBlock(origin, 8, 64, 0);
    assert.equal(openDoor.safe, true);
    assert.equal(openDoor.openable, false);

    const ironDoor = movements.getBlock(origin, 9, 64, 0);
    assert.equal(ironDoor.safe, false);
    assert.equal(ironDoor.openable, false);

    const closedGate = movements.getBlock(origin, 10, 64, 0);
    assert.equal(closedGate.safe, false);
    assert.equal(closedGate.openable, true);

    const openGate = movements.getBlock(origin, 11, 64, 0);
    assert.equal(openGate.safe, true);
    assert.equal(openGate.openable, false);
  } finally {
    f.actions.dispose();
  }
});

test('navigate pre-clears encapsulating soft cover at head/feet, ignores solid blocks, and calls stopDigging on cancel', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  const dug: string[] = [];
  let stopDiggingCalls = 0;
  let gotoCalls = 0;

  const cells = new Map<string, MockBlockSpec>([
    ['0,64,0', { name: 'snow', boundingBox: 'empty', shapes: [[0, 0, 0, 1, 0.75, 1]], props: { layers: '6' } }],
    ['0,65,0', { name: 'cobweb', boundingBox: 'empty', shapes: [] }],
  ]);

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    const spec = cells.get(`${x},${y},${z}`) ?? { name: 'stone' };
    return makeBlock(f.bot, new Vec3(x, y, z), spec);
  };
  f.bot.canDigBlock = () => true;
  f.bot.dig = async (block: any) => {
    dug.push(`${block.name}@${block.position.x},${block.position.y},${block.position.z}`);
    cells.delete(`${block.position.x},${block.position.y},${block.position.z}`);
  };
  f.bot.stopDigging = () => {
    stopDiggingCalls++;
  };
  f.bot.pathfinder.goto = async () => {
    gotoCalls++;
    f.bot.entity.position = new Vec3(2.5, 64, 0.5);
  };

  try {
    const res = await f.actions.execute({ type: 'navigate', position: { x: 2, y: 64, z: 0 }, range: 1 });
    assert.equal(res.status, 'succeeded');
    assert.equal(gotoCalls, 1);
    assert.deepEqual(dug, ['cobweb@0,65,0', 'snow@0,64,0']);

    // Solid block at feet (not soft cover) is never dug before goto
    cells.set('2,64,0', { name: 'stone' });
    cells.set('2,65,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] });
    const prevDug = dug.length;
    const res2 = await f.actions.execute({ type: 'navigate', position: { x: 3, y: 64, z: 0 }, range: 1 });
    assert.equal(res2.status, 'succeeded');
    assert.equal(dug.length, prevDug);

    // Cancellation during navigate cleans up with stopDigging()
    const ac = new AbortController();
    f.bot.pathfinder.goto = () => new Promise<void>(() => {});
    const pending = f.actions.execute({ type: 'navigate', position: { x: 5, y: 64, z: 0 }, range: 1 }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    const cancelled = await pending;
    assert.equal(cancelled.status, 'cancelled');
    assert.ok(stopDiggingCalls >= 1);
  } finally {
    f.actions.dispose();
  }
});

test('wooden/copper trapdoors, ladder hatches, and useOne stripping protect door/gate traversal', () => {
  assert.equal(isWoodenTrapdoor('oak_trapdoor'), true);
  assert.equal(isWoodenTrapdoor('copper_trapdoor'), true);
  assert.equal(isWoodenTrapdoor('iron_trapdoor'), false);

  const f = fixture('1.21.1');
  const world = new Map<string, MockBlockSpec>([
    ['0,64,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['0,63,0', { name: 'stone' }],
    ['1,63,0', { name: 'stone' }],
    ['1,64,0', { name: 'oak_door', shapes: [[0, 0, 0, 0.1875, 1, 1]], props: { open: false, half: 'lower' } }],
    ['1,65,0', { name: 'oak_door', shapes: [[0, 0, 0, 0.1875, 1, 1]], props: { open: false, half: 'upper' } }],
    ['3,64,0', { name: 'oak_trapdoor', shapes: [[0, 0, 0, 1, 0.1875, 1]], props: { open: false, half: 'bottom' } }],
    ['4,64,0', { name: 'ladder', boundingBox: 'empty', shapes: [] }],
    ['4,65,0', { name: 'oak_trapdoor', shapes: [[0, 0, 0, 1, 0.1875, 1]], props: { open: false, half: 'bottom' } }],
    ['5,64,0', { name: 'iron_trapdoor', shapes: [[0, 0, 0, 1, 0.1875, 1]], props: { open: false, half: 'bottom' } }],
  ]);
  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    return makeBlock(f.bot, new Vec3(x, y, z), world.get(`${x},${y},${z}`) ?? { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] });
  };
  try {
    const movements = configureCerebellumMovements(f.bot, new Movements(f.bot));
    const origin = new Vec3(0, 0, 0);

    // Closed non-ladder trapdoor is openable; iron trapdoor is not
    const closedTrap = movements.getBlock(origin, 3, 64, 0);
    assert.equal(closedTrap.safe, false);
    assert.equal(closedTrap.openable, true);

    const ironTrap = movements.getBlock(origin, 5, 64, 0);
    assert.equal(ironTrap.safe, false);
    assert.equal(ironTrap.openable, false);

    // Trapdoor directly above a ladder is climbable so A* climbs through the shaft while Navigator opens it
    const ladderHatch = movements.getBlock(origin, 4, 65, 0);
    assert.equal(ladderHatch.safe, true);
    assert.equal(ladderHatch.climbable, true);

    // getMoveForward strips mineflayer-pathfinder's buggy useOne action while keeping the doorway traversable
    const neighbors: any[] = [];
    movements.getMoveForward({ x: 0, y: 64, z: 0, remainingBlocks: 0 } as any, { x: 1, z: 0 } as any, neighbors);
    assert.equal(neighbors.length, 1);
    assert.equal(neighbors[0].toPlace.some((p: any) => p?.useOne), false);
  } finally {
    f.actions.dispose();
  }
});
