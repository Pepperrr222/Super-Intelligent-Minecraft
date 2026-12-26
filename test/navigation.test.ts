import test from 'node:test';
import assert from 'node:assert/strict';
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { fixture, makeItem } from './fixtures.js';
import {
  Navigator,
  SCAFFOLDING_PRIORITY,
  ascendStaircase,
  closeToDroppedItem,
  createSafeMovements,
  digStepUp,
  findScaffoldingItem,
  isDangerBlockName,
  isHardRockTerrain,
  isGravityBlockName,
  isLavaBlockName,
  isNaturalTerrainBlock,
  isSoftSoilTerrain,
  pillarUp,
} from '../src/navigation/index.js';
import { ActionError, type Context } from '../src/executor.js';

const { Movements } = pathfinderPackage;

type BlockSpec = {
  name: string;
  boundingBox?: string;
  diggable?: boolean;
  shapes?: number[][];
  props?: Record<string, unknown>;
  digTimeMs?: number;
};

function makeWorld(bot: any, cells: Map<string, BlockSpec>, defaultSpec: BlockSpec = { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }) {
  bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    const spec = cells.get(`${x},${y},${z}`) ?? defaultSpec;
    const def = bot.registry.blocksByName[spec.name];
    return {
      name: spec.name,
      type: def?.id ?? 0,
      stateId: def?.minStateId ?? 1,
      position: new Vec3(x, y, z),
      boundingBox: spec.boundingBox ?? (spec.name === 'air' ? 'empty' : 'block'),
      diggable: spec.diggable ?? (spec.name !== 'air' && spec.name !== 'water' && spec.name !== 'lava'),
      shapes: spec.shapes ?? (spec.name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]]),
      getProperties: () => spec.props ?? {},
      ...(spec.digTimeMs !== undefined ? { digTime: () => spec.digTimeMs! } : {}),
    };
  };
}

function makeCtx(): { ctx: Context; abort: (reason?: string) => void } {
  const ac = new AbortController();
  const cleanups: Array<() => void> = [];
  return {
    ctx: {
      signal: ac.signal,
      check() {
        if (ac.signal.aborted) throw ac.signal.reason ?? new ActionError('CANCELLED', 'cancelled');
      },
      cleanup(fn) {
        cleanups.push(fn);
      },
      sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
      },
    },
    abort(reason = 'cancelled') {
      ac.abort(new ActionError('CANCELLED', reason));
      while (cleanups.length) cleanups.pop()!();
    },
  };
}

test('terrain taxonomy and scaffolding priority protect valuables and gravity blocks', () => {
  assert.equal(isSoftSoilTerrain('dirt'), true);
  assert.equal(isSoftSoilTerrain('grass_block'), true);
  assert.equal(isHardRockTerrain('stone'), true);
  assert.equal(isHardRockTerrain('deepslate'), true);
  assert.equal(isNaturalTerrainBlock('oak_planks'), false);
  assert.equal(isNaturalTerrainBlock('chest'), false);
  assert.equal(isNaturalTerrainBlock('iron_ore'), false);
  assert.equal(isLavaBlockName('lava'), true);
  assert.equal(isLavaBlockName('flowing_lava'), true);
  assert.equal(isDangerBlockName('pointed_dripstone'), true);

  assert.equal(SCAFFOLDING_PRIORITY.includes('sand'), false);
  assert.equal(SCAFFOLDING_PRIORITY.includes('gravel'), false);
  assert.equal(SCAFFOLDING_PRIORITY[0], 'dirt');

  const f = fixture('1.21.1');
  try {
    f.slots[9] = makeItem('sand', 16, 9);
    f.slots[10] = makeItem('oak_planks', 8, 10);
    f.slots[11] = makeItem('cobblestone', 8, 11);
    const chosen = findScaffoldingItem(f.bot);
    assert.equal(chosen?.name, 'cobblestone', 'cobblestone beats planks and never selects falling sand');
  } finally {
    f.actions.dispose();
  }
});

test('createSafeMovements rejects parkour over lava/deep drops, diagonal lava clipping, lava rims, and lava-roof mining', () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>();
  // Floor at y=63 along X, except:
  // (1,63,0) = lava pit under 1-block gap from x=0 to x=2
  // (1,63,5) = air shallow ditch (solid at y=62), safe 1-block parkour gap
  // (1,63,10) = diagonal lava at (1,64,11) next to diagonal move (0,64,10)->(1,64,11) wait corner (1,64,10)=lava
  for (let x = -2; x <= 4; x++) {
    cells.set(`${x},63,0`, { name: 'stone' });
    cells.set(`${x},63,5`, { name: 'stone' });
    cells.set(`${x},63,10`, { name: 'stone' });
    cells.set(`${x},63,11`, { name: 'stone' });
  }
  cells.set('1,63,0', { name: 'lava', boundingBox: 'empty', diggable: false, shapes: [] });
  cells.set('1,63,5', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] });
  cells.set('1,62,5', { name: 'stone' });
  cells.set('1,64,10', { name: 'lava', boundingBox: 'empty', diggable: false, shapes: [] });
  // Lava below stone at (0,62,20), stone at (0,63,20)
  cells.set('0,62,20', { name: 'lava', boundingBox: 'empty', diggable: false, shapes: [] });
  cells.set('0,63,20', { name: 'stone', digTimeMs: 400 });
  cells.set('0,63,21', { name: 'stone', digTimeMs: 400 });
  cells.set('0,62,21', { name: 'stone' });

  makeWorld(f.bot, cells);
  f.slots[9] = makeItem('iron_pickaxe', 1, 9);
  f.bot.pathfinder.bestHarvestTool = () => f.slots[9];

  try {
    const m = createSafeMovements(f.bot, new Movements(f.bot), 'terrain');
    const originNode = (x: number, y: number, z: number): any => ({ x, y, z, remainingBlocks: 16, cost: 0, toBreak: [], toPlace: [], parkour: false, hash: '' });

    // Parkour over lava at x=1,z=0 must be rejected
    const lavaParkour: any[] = [];
    m.getMoveParkourForward(originNode(0, 64, 0), { x: 1, z: 0 }, lavaParkour);
    assert.equal(lavaParkour.length, 0, 'parkour across lava pit must be rejected');

    // Parkour over safe 1-block shallow ditch at z=5 stays allowed
    const safeParkour: any[] = [];
    m.getMoveParkourForward(originNode(0, 64, 5), { x: 1, z: 0 }, safeParkour);
    assert.ok(safeParkour.length >= 1, 'safe 1-block shallow ditch jump should remain allowed');

    // Diagonal move past lava corner (1,64,10) must be rejected
    const diagNeighbors: any[] = [];
    m.getMoveDiagonal(originNode(0, 64, 10), { x: 1, z: 1 }, diagNeighbors);
    assert.equal(diagNeighbors.length, 0, 'diagonal step clipping lava corner must be blocked');

    // Step exclusion adds lava buffer penalty next to lava rim (0,64,10) vs non-lava rim (0,64,5)
    assert.equal(m.exclusionStep(f.bot.blockAt(new Vec3(0, 64, 10))) >= 25, true);
    assert.equal(m.exclusionStep(f.bot.blockAt(new Vec3(1, 64, 10))), 100);
    assert.equal(m.exclusionPlace(f.bot.blockAt(new Vec3(1, 65, 0))), 100, 'cannot bridge directly over lava');

    // safeToBreak refuses to break block sitting right on top of lava, while allowing safe stone
    assert.equal(m.safeToBreak(f.bot.blockAt(new Vec3(0, 63, 20))), false);
    assert.equal(m.safeToBreak(f.bot.blockAt(new Vec3(0, 63, 21))), true);
  } finally {
    f.actions.dispose();
  }
});

test('createSafeMovements enforces safe downward digging and protects structures & bare-hand rock', () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>();
  // Shaft A at x=0, z=0: standing at y=64; (0,63,0)=dirt floor, (0,62,0)=stone floor, (0,61,0)=stone -> SAFE to dig down 1
  cells.set('0,63,0', { name: 'dirt', digTimeMs: 500 });
  cells.set('0,62,0', { name: 'stone' });
  cells.set('0,61,0', { name: 'stone' });
  // Shaft B at x=5, z=0: (5,63,0)=dirt floor, (5,62,0)=AIR open cave -> FORBIDDEN to dig straight down
  cells.set('5,63,0', { name: 'dirt', digTimeMs: 500 });
  cells.set('5,62,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] });
  cells.set('5,61,0', { name: 'stone' });
  // Shaft C at x=10, z=0: (10,63,0)=dirt floor, (10,62,0)=stone, (10,61,0)=lava -> FORBIDDEN
  cells.set('10,63,0', { name: 'dirt', digTimeMs: 500 });
  cells.set('10,62,0', { name: 'stone' });
  cells.set('10,61,0', { name: 'lava', boundingBox: 'empty', diggable: false, shapes: [] });

  // Building & mining checks
  cells.set('20,64,0', { name: 'oak_planks', digTimeMs: 300 });
  cells.set('21,64,0', { name: 'stone' });
  cells.set('22,64,0', { name: 'chest', digTimeMs: 500 });

  makeWorld(f.bot, cells);
  (f.bot.game as any).minY = -64;
  f.bot.pathfinder.bestHarvestTool = () => f.slots.find(s => s?.name?.endsWith('_pickaxe')) ?? null;
  try {
    // Bare-hand bot: dirt allowed, stone/planks/chest forbidden
    const mBare = createSafeMovements(f.bot, new Movements(f.bot), 'terrain');
    const downSafe: any[] = [];
    mBare.getMoveDown({ x: 0, y: 64, z: 0, remainingBlocks: 4, cost: 0, toBreak: [], toPlace: [], parkour: false, hash: '' } as any, downSafe);
    assert.equal(downSafe.length, 1, 'digging down 1 dirt onto confirmed stone should be allowed');

    const downAirShaft: any[] = [];
    mBare.getMoveDown({ x: 5, y: 64, z: 0, remainingBlocks: 4, cost: 0, toBreak: [], toPlace: [], parkour: false, hash: '' } as any, downAirShaft);
    assert.equal(downAirShaft.length, 0, 'digging straight down into open air shaft must be forbidden');

    const downLavaBelow: any[] = [];
    mBare.getMoveDown({ x: 10, y: 64, z: 0, remainingBlocks: 4, cost: 0, toBreak: [], toPlace: [], parkour: false, hash: '' } as any, downLavaBelow);
    assert.equal(downLavaBelow.length, 0, 'digging down above lava must be forbidden');

    assert.equal(mBare.safeToBreak(f.bot.blockAt(new Vec3(20, 64, 0))), false, 'must protect player planks');
    assert.equal(mBare.safeToBreak(f.bot.blockAt(new Vec3(22, 64, 0))), false, 'must protect chest');
    assert.equal(mBare.safeToBreak(f.bot.blockAt(new Vec3(21, 64, 0))), false, 'must not bare-hand mine stone');

    // Equip pickaxe -> stone allowed under terrain profile, still forbidden under careful profile
    f.slots[9] = makeItem('stone_pickaxe', 1, 9);
    assert.equal(mBare.safeToBreak(f.bot.blockAt(new Vec3(21, 64, 0))), true);
    const mCareful = createSafeMovements(f.bot, new Movements(f.bot), 'careful');
    assert.equal(mCareful.safeToBreak(f.bot.blockAt(new Vec3(21, 64, 0))), false);
  } finally {
    f.actions.dispose();
  }
});

test('createSafeMovements prices falling-block columns instead of refusing to dig under sand', () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>();
  const solid = (name: string): BlockSpec => ({ name, digTimeMs: 400 });
  // A: sand with one sand above. B: dirt under a 6-high sand stack. C: sand under an anvil.
  // D: sand beside water. E: sand under pointed dripstone. F: plain sand, nothing above.
  cells.set('0,64,0', solid('sand'));
  cells.set('0,65,0', solid('sand'));
  cells.set('5,64,0', solid('dirt'));
  for (let y = 65; y <= 70; y++) cells.set(`5,${y},0`, solid('sand'));
  cells.set('10,64,0', solid('sand'));
  cells.set('10,65,0', solid('anvil'));
  cells.set('15,64,0', solid('sand'));
  cells.set('15,65,0', solid('sand'));
  cells.set('15,64,1', { name: 'water', boundingBox: 'empty', diggable: false, shapes: [] });
  cells.set('20,64,0', solid('sand'));
  cells.set('20,65,0', solid('pointed_dripstone'));
  cells.set('25,64,0', solid('sand'));

  makeWorld(f.bot, cells);
  f.bot.pathfinder.bestHarvestTool = () => null;
  try {
    const m = createSafeMovements(f.bot, new Movements(f.bot), 'terrain');
    assert.equal(m.dontMineUnderFallingBlock, false, 'terrain profile no longer forbids digging under sand');

    const breakCost = (x: number): number => {
      const toBreak: any[] = [];
      const cost = (m.safeOrBreak as any)(f.bot.blockAt(new Vec3(x, 64, 0)), toBreak);
      assert.equal(toBreak.length, 1, `block at x=${x} must be diggable`);
      return cost;
    };
    const plain = breakCost(25);
    const oneAbove = breakCost(0);
    const sixAbove = breakCost(5);
    assert.ok(oneAbove > plain, `one falling block above adds cost (${oneAbove} > ${plain})`);
    assert.ok(sixAbove > oneAbove, 'a taller falling column is more expensive than a shorter one');
    assert.ok(sixAbove - plain < 100, 'pricing never turns a diggable column into an impossible one');

    assert.equal(m.safeToBreak(f.bot.blockAt(new Vec3(10, 64, 0))), false, 'never dig beneath an anvil');
    assert.equal(m.safeToBreak(f.bot.blockAt(new Vec3(20, 64, 0))), false, 'never dig beneath pointed dripstone');
    assert.equal(m.safeToBreak(f.bot.blockAt(new Vec3(15, 64, 0))), false, 'liquid flow protection is unchanged');

    const mCareful = createSafeMovements(f.bot, new Movements(f.bot), 'careful');
    assert.equal(mCareful.dontMineUnderFallingBlock, true, 'careful profile keeps the strict rule');
  } finally {
    f.actions.dispose();
  }
});

test('pillarUp waits for true 1.21.1 hitbox clearance (y >= baseY + 1.01) before placing, and Navigator triggers pillar fallback', async () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>([
    ['0,63,0', { name: 'stone' }],
    ['0,64,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['0,65,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['0,66,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['0,67,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['2,65,0', { name: 'stone' }],
  ]);
  makeWorld(f.bot, cells);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.slots[9] = makeItem('dirt', 8, 9);

  const placedLog: Array<{ yAtPlace: number; refY: number }> = [];
  let jumpTicks: ReturnType<typeof setInterval> | undefined;
  f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
  f.bot.lookAt = async () => {};
  f.bot.setControlState = (ctrl: string, val: boolean) => {
    if (ctrl === 'jump' && val) {
      if (jumpTicks) clearInterval(jumpTicks);
      jumpTicks = setInterval(() => {
        f.bot.entity.position = f.bot.entity.position.offset(0, 0.4, 0);
      }, 15);
    } else if (ctrl === 'jump' && !val && jumpTicks) {
      clearInterval(jumpTicks);
      jumpTicks = undefined;
    }
  };
  f.bot.placeBlock = async (ref: any, face: Vec3) => {
    placedLog.push({ yAtPlace: f.bot.entity.position.y, refY: ref.position.y });
    const target = ref.position.plus(face);
    cells.set(`${target.x},${target.y},${target.z}`, { name: 'dirt' });
    f.bot.entity.position = new Vec3(target.x + 0.5, target.y + 1, target.z + 0.5);
  };

  let gotoAttempt = 0;
  f.bot.pathfinder.goto = async () => {
    gotoAttempt++;
    if (gotoAttempt === 1) throw new Error('NoPath');
    f.bot.entity.position = new Vec3(2.5, 66, 0.5);
  };

  const { ctx } = makeCtx();
  try {
    const nav = new Navigator(f.bot, 'terrain');
    const res = await nav.navigateTo({ position: { x: 2, y: 66, z: 0 }, range: 0 }, ctx);
    assert.equal(gotoAttempt, 2, 'should retry pathfinder.goto after pillaring up');
    assert.equal(res.pillaredLevels, 2);
    assert.equal(placedLog.length, 2);
    assert.ok(placedLog[0]!.yAtPlace >= 65.01, `placeBlock must wait for y >= baseY + 1.01, got ${placedLog[0]!.yAtPlace}`);
    assert.ok(placedLog[1]!.yAtPlace >= 66.01, `second level placeBlock must wait for y >= 66.01, got ${placedLog[1]!.yAtPlace}`);

    // Direct pillarUp stops cleanly adjacent to lava
    cells.set('3,66,0', { name: 'lava', boundingBox: 'empty', diggable: false, shapes: [] });
    f.bot.entity.position = new Vec3(2.5, 66, 0.5);
    const blocked = await pillarUp(f.bot, 1, makeCtx().ctx);
    assert.equal(blocked.climbed, 0);
    assert.equal(blocked.reason, 'LAVA_ADJACENT');
  } finally {
    if (jumpTicks) clearInterval(jumpTicks);
    f.actions.dispose();
  }
});

test('closeToDroppedItem closes the final uncollected gap safely and refuses lava-guarded drops', async () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>();
  for (let x = -2; x <= 4; x++) cells.set(`${x},63,0`, { name: 'stone' });
  makeWorld(f.bot, cells);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.entities = {
    10: { id: 10, name: 'item', isValid: true, position: new Vec3(1.8, 64, 0.5) },
  };
  let walked = 0;
  f.bot.look = async () => {};
  f.bot.setControlState = (ctrl: string, val: boolean) => {
    if (ctrl === 'forward' && val) {
      walked++;
      f.bot.entity.position = f.bot.entity.position.offset(0.45, 0, 0);
      if (f.bot.entity.position.distanceTo(f.bot.entities[10].position) < 0.5) {
        f.bot.entities[10].isValid = false;
      }
    }
  };

  try {
    const closed = await closeToDroppedItem(f.bot, new Vec3(2, 64, 0), makeCtx().ctx);
    assert.deepEqual(closed, { attempted: true, closed: true });
    assert.ok(walked >= 1);

    // Lava on straight line to item -> refuses to step toward drop
    cells.set('1,63,0', { name: 'lava', boundingBox: 'empty', diggable: false, shapes: [] });
    f.bot.entity.position = new Vec3(0.2, 64, 0.5);
    f.bot.entities = {
      11: { id: 11, name: 'item', isValid: true, position: new Vec3(2.0, 64, 0.5) },
    };
    const unsafe = await closeToDroppedItem(f.bot, new Vec3(2, 64, 0), makeCtx().ctx);
    assert.deepEqual(unsafe, { attempted: false, closed: false });
  } finally {
    f.actions.dispose();
  }
});

test('Navigator runtime physicsTick brake stops forward movement immediately when approaching lava', async () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>([
    ['0,63,0', { name: 'stone' }],
    ['0,64,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['1,63,0', { name: 'lava', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['1,64,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
  ]);
  makeWorld(f.bot, cells);
  // Facing East (+X): yaw = -PI/2 => dx = -sin(-PI/2) = +1
  f.bot.entity.position = new Vec3(0.4, 64, 0.5);
  f.bot.entity.yaw = -Math.PI / 2;
  f.bot.entity.velocity = new Vec3(0.2, 0, 0);

  let cleared = 0;
  let goalReset = 0;
  f.bot.clearControlStates = () => { cleared++; };
  f.bot.pathfinder.setGoal = (g: unknown) => { if (g === null) goalReset++; };
  f.bot.pathfinder.goto = async () => {
    f.bot.emit('physicsTick');
    f.bot.entity.position = new Vec3(0.4, 64, 0.5);
    throw new Error('Braked');
  };

  try {
    const nav = new Navigator(f.bot, 'terrain');
    await assert.rejects(
      () => nav.navigateTo({ position: { x: 2, y: 64, z: 0 }, range: 0 }, makeCtx().ctx),
      /Braked/,
    );
    assert.ok(cleared >= 1, 'lava brake must clear movement controls on physicsTick');
    assert.ok(goalReset >= 1, 'lava brake must reset pathfinder goal on physicsTick');
  } finally {
    f.actions.dispose();
  }
});

test('pillarUp waits to land between blocks and followEntity pillars up multiple levels to follow a flying player', async () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>([
    ['0,63,0', { name: 'stone' }],
  ]);
  for (let y = 64; y <= 75; y++) {
    cells.set(`0,${y},0`, { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] });
  }
  makeWorld(f.bot, cells);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  (f.bot.entity as any).onGround = true;
  f.slots[9] = makeItem('dirt', 16, 9);

  let jumpTicks: ReturnType<typeof setInterval> | undefined;
  let landingTimer: ReturnType<typeof setTimeout> | undefined;
  f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
  f.bot.lookAt = async () => {};
  f.bot.look = async () => {};
  f.bot.setControlState = (ctrl: string, val: boolean) => {
    if (ctrl === 'jump' && val) {
      (f.bot.entity as any).onGround = false;
      if (jumpTicks) clearInterval(jumpTicks);
      jumpTicks = setInterval(() => {
        f.bot.entity.position = f.bot.entity.position.offset(0, 0.45, 0);
      }, 15);
    } else if (ctrl === 'jump' && !val && jumpTicks) {
      clearInterval(jumpTicks);
      jumpTicks = undefined;
    }
  };
  f.bot.placeBlock = async (ref: any, face: Vec3) => {
    const target = ref.position.plus(face);
    cells.set(`${target.x},${target.y},${target.z}`, { name: 'dirt' });
    // Simulate realistic airborne apex when placing, landing back onto placed block 55ms later
    (f.bot.entity as any).onGround = false;
    f.bot.entity.position = new Vec3(target.x + 0.5, target.y + 1.15, target.z + 0.5);
    if (landingTimer) clearTimeout(landingTimer);
    landingTimer = setTimeout(() => {
      f.bot.entity.position = new Vec3(target.x + 0.5, target.y + 1, target.z + 0.5);
      (f.bot.entity as any).onGround = true;
    }, 55);
  };

  try {
    // 1. Multi-block pillarUp (3 levels) with realistic airborne/landing physics
    const res = await pillarUp(f.bot, 3, makeCtx().ctx);
    assert.equal(res.climbed, 3, `expected all 3 blocks climbed with landing settle, got ${res.climbed} (${res.reason ?? 'ok'})`);
    assert.ok(f.bot.entity.position.y >= 67, `expected bot at y >= 67, got ${f.bot.entity.position.y}`);

    // 2. followEntity against a hovering player 5 blocks above triggers multi-block pillarUp
    for (let y = 64; y <= 75; y++) {
      cells.set(`0,${y},0`, { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] });
    }
    f.bot.entity.position = new Vec3(0.5, 64, 0.5);
    (f.bot.entity as any).onGround = true;
    const flyingPlayer = { id: 9, type: 'player', name: 'player', username: 'Doctor_Pepper', isValid: true, position: new Vec3(1.0, 69, 0.5) };
    const nav = new Navigator(f.bot, 'terrain');
    await nav.followEntity(flyingPlayer as any, 2, 4000, makeCtx().ctx, () => flyingPlayer as any);
    assert.ok(f.bot.entity.position.y >= 67, `followEntity must climb multiple blocks toward flying player, got y=${f.bot.entity.position.y}`);
  } finally {
    if (jumpTicks) clearInterval(jumpTicks);
    if (landingTimer) clearTimeout(landingTimer);
    f.actions.dispose();
  }
});
const AIR: BlockSpec = { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] };

function noPathError(): Error {
  const err = new Error('No path to the goal!');
  err.name = 'NoPath';
  return err;
}

/** Jump-forward physics: rises 1.25 blocks over 0.55 s while moving +X at walking speed. */
function mockStepPhysics(f: any) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let start = new Vec3(0, 0, 0);
  f.bot.setControlState = (ctrl: string, val: boolean) => {
    if (ctrl === 'jump' && val) {
      start = f.bot.entity.position.clone();
      if (timer) clearInterval(timer);
      let t = 0;
      timer = setInterval(() => {
        t += 0.015;
        f.bot.entity.position = new Vec3(start.x + 4.3 * t, start.y + 1.25 * Math.sin(Math.PI * Math.min(1, t / 0.55)), start.z);
      }, 15);
    } else if (ctrl === 'jump' && !val && timer) {
      clearInterval(timer);
      timer = undefined;
      const p = f.bot.entity.position;
      f.bot.entity.position = new Vec3(p.x, start.y + 1, p.z);
    }
  };
  return () => { if (timer) clearInterval(timer); };
}

test('terrain taxonomy: gravity and unbreakable blocks are recognised for upward digs', () => {
  assert.equal(isGravityBlockName('sand'), true);
  assert.equal(isGravityBlockName('gravel'), true);
  assert.equal(isGravityBlockName('red_concrete_powder'), true);
  assert.equal(isGravityBlockName('stone'), false);
});

test('Navigator digs a staircase out of an enclosed underground space when the goal is above', async () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>([['0,58,0', AIR], ['0,59,0', AIR]]);
  makeWorld(f.bot, cells, { name: 'stone' });
  f.bot.entity.position = new Vec3(0.5, 58, 0.5);
  (f.bot.entity as any).onGround = true;
  f.slots[9] = makeItem('iron_pickaxe', 1, 9);
  const stopPhysics = mockStepPhysics(f);
  const dug: string[] = [];
  f.bot.dig = async (block: any) => {
    dug.push(`${block.position.x},${block.position.y},${block.position.z}`);
    cells.set(`${block.position.x},${block.position.y},${block.position.z}`, AIR);
  };
  f.bot.canDigBlock = () => true;
  let gotoAttempt = 0;
  f.bot.pathfinder.goto = async () => {
    gotoAttempt++;
    f.bot.entity.position = new Vec3(0.5, 61, 0.5);
  };

  try {
    const nav = new Navigator(f.bot, 'terrain');
    const res = await nav.navigateTo({ position: { x: 0, y: 61, z: 0 }, range: 0 }, makeCtx().ctx);
    assert.equal(gotoAttempt, 1, 'only the final horizontal alignment is retried after the ascent');
    assert.equal(res.ascent?.strategy, 'staircase');
    assert.equal(res.ascent?.climbed, 3);
    assert.equal(dug.length, 9, 'three levels cost three digs each');
    assert.deepEqual(dug.slice(0, 3), ['1,60,0', '0,60,0', '1,59,0'], 'dig from the top down before stepping up');
    assert.equal(res.position.y, 61);
  } finally {
    stopPhysics();
    f.actions.dispose();
  }
});

test('staircase ascent refuses to dig toward water, lava, falling blocks or bedrock and reports the hazard', async () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>([['0,58,0', AIR], ['0,59,0', AIR], ['0,60,0', { name: 'water', boundingBox: 'empty', diggable: false, shapes: [] }]]);
  makeWorld(f.bot, cells, { name: 'stone' });
  f.bot.entity.position = new Vec3(0.5, 58, 0.5);
  f.slots[9] = makeItem('iron_pickaxe', 1, 9);
  let digs = 0;
  f.bot.dig = async () => { digs++; };
  f.bot.canDigBlock = () => true;
  const res = await ascendStaircase(f.bot, 3, makeCtx().ctx);
  assert.equal(res.climbed, 0);
  assert.equal(res.stopReason, 'WATER');
  assert.equal(digs, 0, 'no block may be dug before the column above is checked');

  cells.set('0,60,0', { name: 'gravel' });
  assert.equal((await ascendStaircase(f.bot, 3, makeCtx().ctx)).stopReason, 'GRAVITY_BLOCK');
  cells.set('0,60,0', { name: 'bedrock', diggable: false });
  assert.equal((await ascendStaircase(f.bot, 3, makeCtx().ctx)).stopReason, 'UNBREAKABLE');
  assert.equal(digs, 0);
  f.actions.dispose();
});

test('navigate reports ASCENT_BLOCKED with the hazard instead of a generic timeout', async () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>([['0,58,0', AIR], ['0,59,0', AIR], ['0,62,0', { name: 'water', boundingBox: 'empty', diggable: false, shapes: [] }]]);
  makeWorld(f.bot, cells, { name: 'stone' });
  f.bot.entity.position = new Vec3(0.5, 58, 0.5);
  f.slots[9] = makeItem('iron_pickaxe', 1, 9);
  f.bot.dig = async () => { assert.fail('must not dig'); };
  f.bot.canDigBlock = () => true;
  f.bot.pathfinder.goto = async () => { throw noPathError(); };

  try {
    const nav = new Navigator(f.bot, 'terrain');
    await assert.rejects(
      () => nav.navigateTo({ position: { x: 0, y: 61, z: 0 }, range: 0 }, makeCtx().ctx),
      (err: any) => {
        assert.equal(err.code, 'ASCENT_BLOCKED');
        assert.equal(err.data.reason, 'ASCENT_BLOCKED');
        assert.equal(err.data.ascent.stopReason, 'WATER');
        assert.equal(err.data.cause, 'NAV_NO_PROGRESS');
        return true;
      },
    );
    // Without a goal above, the pathfinder rejection keeps its typed code.
    f.bot.entity.position = new Vec3(0.5, 58, 0.5);
    await assert.rejects(
      () => nav.navigateTo({ position: { x: 0, y: 58, z: 6 }, range: 0 }, makeCtx().ctx),
      (err: any) => err.code === 'NO_PATH',
    );
  } finally {
    f.actions.dispose();
  }
});

test('an empty path toward a distant high goal attempts vertical ascent before reporting ASCENT_BLOCKED', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 61, 0.5);
  f.bot.pathfinder.goto = async () => {}; // resolves at once with an empty path
  f.bot.dig = async () => { assert.fail('no block may be dug without a supported step'); };
  try {
    const nav = new Navigator(f.bot, 'terrain');
    await assert.rejects(
      () => nav.navigateTo({ position: { x: 10, y: 64, z: 0 }, range: 2 }, makeCtx().ctx),
      (err: any) => {
        assert.equal(err.code, 'ASCENT_BLOCKED');
        assert.equal(err.data.reason, 'ASCENT_BLOCKED');
        assert.equal(err.data.ascent.stopReason, 'NO_STEP');
        assert.ok(err.data.ascent.attempts.length > 0, 'vertical ascent is attempted at the current column');
        return true;
      },
    );
  } finally {
    f.actions.dispose();
  }
});

test('a goal one level straight above with range 1 is not reached by standing still', async () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>([['0,57,0', { name: 'stone' }]]);
  makeWorld(f.bot, cells, AIR);
  f.bot.entity.position = new Vec3(0.5, 58, 0.5);
  (f.bot.entity as any).onGround = true;
  f.slots[9] = makeItem('dirt', 4, 9);
  f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
  f.bot.lookAt = async () => {};
  f.bot.placeBlock = async (ref: any, face: Vec3) => {
    const target = ref.position.plus(face);
    cells.set(`${target.x},${target.y},${target.z}`, { name: 'dirt' });
    f.bot.entity.position = new Vec3(target.x + 0.5, target.y + 1, target.z + 0.5);
  };
  f.bot.setControlState = (_ctrl: string, val: boolean) => {
    if (val) f.bot.entity.position = f.bot.entity.position.offset(0, 1.2, 0);
  };
  f.bot.pathfinder.goto = async () => { assert.fail('same-column ascent must not spend the moveTo budget on A*'); };

  try {
    const nav = new Navigator(f.bot, 'terrain');
    const res = await nav.navigateTo({ position: { x: 0, y: 59, z: 0 }, range: 1 }, makeCtx().ctx);
    assert.ok(res.position.y >= 59, `bot must actually climb, got y=${res.position.y}`);
    assert.equal(res.ascent?.strategy, 'pillar');
    assert.equal(res.pillaredLevels, 1);
  } finally {
    f.actions.dispose();
  }
});

test('a short moveTo budget climbs a high same-column goal in direct time-bounded segments', async () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>([['0,57,0', { name: 'stone' }]]);
  for (let y = 60; y <= 63; y++) cells.set(`0,${y},0`, { name: 'dirt' });
  makeWorld(f.bot, cells, AIR);
  f.bot.entity.position = new Vec3(0.5, 58, 0.5);
  (f.bot.entity as any).onGround = true;
  f.slots[9] = makeItem('dirt', 8, 9);
  f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
  f.bot.lookAt = async () => {};
  f.bot.dig = async (block: any) => { cells.delete(`${block.position.x},${block.position.y},${block.position.z}`); };
  f.bot.placeBlock = async (ref: any, face: Vec3) => {
    const target = ref.position.plus(face);
    cells.set(`${target.x},${target.y},${target.z}`, { name: 'dirt' });
    f.bot.entity.position = new Vec3(target.x + 0.5, target.y + 1, target.z + 0.5);
  };
  f.bot.setControlState = (_ctrl: string, val: boolean) => {
    if (val) f.bot.entity.position = f.bot.entity.position.offset(0, 1.2, 0);
  };
  f.bot.pathfinder.goto = async () => { assert.fail('no ordinary path search belongs in a same-column climb'); };

  const { ctx } = makeCtx();
  ctx.deadlineAt = Date.now() + 4000;
  try {
    const nav = new Navigator(f.bot, 'terrain');
    const res = await nav.navigateTo({ position: { x: 0, y: 61, z: 0 }, range: 1 }, ctx);
    assert.ok(res.position.y >= 61, `segmented climb must reach the upper block, got y=${res.position.y}`);
    assert.equal(res.pillaredLevels, 3);
    assert.equal(res.ascent?.attempts.length, 3, 'one four-second action should perform three bounded segments');
    assert.ok(Date.now() <= ctx.deadlineAt!, 'direct segmented ascent must finish inside the caller deadline');
  } finally {
    f.actions.dispose();
  }
});

test('navigate stops a path that makes no progress with NAV_NO_PROGRESS instead of running until the executor timeout', async () => {
  const f = fixture('1.21.1');
  makeWorld(f.bot, new Map(), AIR);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  let active = false;
  f.bot.pathfinder.setGoal = (g: unknown) => { if (g === null && active) f.bot.emit('path_stop'); };
  f.bot.pathfinder.goto = () => {
    active = true;
    return new Promise((_, reject) => {
      f.bot.once('path_stop', () => reject(new Error('Path was stopped before it could be completed!')));
    });
  };

  try {
    const nav = new Navigator(f.bot, 'terrain', { stallMs: 400 });
    const started = Date.now();
    await assert.rejects(
      () => nav.navigateTo({ position: { x: 40, y: 64, z: 0 }, range: 0 }, makeCtx().ctx),
      (err: any) => err.code === 'NAV_NO_PROGRESS' && err.data.reason === 'NO_PROGRESS',
    );
    assert.ok(Date.now() - started < 3000, 'stall must be detected well before an 18-30 s executor timeout');
  } finally {
    f.actions.dispose();
  }
});

test('navigate keeps waiting while the bot is digging through terrain and only reports a stall once digging stops', async () => {
  const f = fixture('1.21.1');
  makeWorld(f.bot, new Map(), AIR);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  let active = false;
  f.bot.pathfinder.setGoal = (g: unknown) => { if (g === null && active) f.bot.emit('path_stop'); };
  f.bot.pathfinder.goto = () => {
    active = true;
    // 1.5 s of digging in short bursts (sand refills force a re-dig, so the target drops and comes back).
    let elapsed = 0;
    const timer = setInterval(() => {
      elapsed += 100;
      if (elapsed < 1500) {
        if (elapsed % 400 === 100) (f.bot as any).targetDigBlock = { name: 'sand' };
        else if (elapsed % 400 === 250) (f.bot as any).targetDigBlock = null;
      } else {
        clearInterval(timer);
        (f.bot as any).targetDigBlock = null;
      }
    }, 100);
    return new Promise((_, reject) => {
      f.bot.once('path_stop', () => { clearInterval(timer); reject(new Error('Path was stopped before it could be completed!')); });
    });
  };

  try {
    const nav = new Navigator(f.bot, 'terrain', { stallMs: 400 });
    const started = Date.now();
    await assert.rejects(
      () => nav.navigateTo({ position: { x: 40, y: 64, z: 0 }, range: 0 }, makeCtx().ctx),
      (err: any) => err.code === 'NAV_NO_PROGRESS',
    );
    assert.ok(Date.now() - started >= 1500, 'digging past 3x the stall time must not be cut');
    assert.ok(Date.now() - started < 4000, 'a stall after digging stops is still reported');
  } finally {
    f.actions.dispose();
  }
});

test('followEntity does not pillar on a slope while closing in, and rests with hysteresis instead of boundary jitter', async () => {
  const f = fixture('1.21.1');
  makeWorld(f.bot, new Map([['0,63,0', { name: 'stone' }]]), AIR);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  (f.bot.entity as any).onGround = true;
  f.slots[9] = makeItem('dirt', 16, 9);
  f.bot.placeBlock = async () => { assert.fail('must not pillar while the distance keeps shrinking'); };
  const goals: unknown[] = [];
  f.bot.pathfinder.setGoal = (g: unknown) => { goals.push(g); };
  const player = { id: 9, type: 'player', name: 'player', username: 'Doctor_Pepper', isValid: true, position: new Vec3(3.5, 66, 0.5) };
  // The bot walks up the slope toward the player, then the player walks away again.
  const mover = setInterval(() => {
    const bot = f.bot.entity.position;
    if (goals.length < 2) f.bot.entity.position = new Vec3(Math.min(player.position.x - 0.5, bot.x + 0.25), Math.min(66, bot.y + 0.15), bot.z);
    else player.position = player.position.offset(0.3, 0, 0);
  }, 50);

  try {
    const nav = new Navigator(f.bot, 'terrain');
    await nav.followEntity(player as any, 2, 2600, makeCtx().ctx, () => player as any);
    assert.ok(goals.length >= 3, `follow must disengage inside the rest range and re-engage when the player leaves (goals=${goals.length})`);
    assert.equal(goals[1], null, 'stand still once inside the rest range');
    assert.ok(goals[2], 'resume following when the player is further than the follow distance');
  } finally {
    clearInterval(mover);
    f.actions.dispose();
  }
});

test('ascendStaircase honors preferDir toward destination XZ when all cardinal stairs dig the same number of blocks', async () => {
  const f = fixture('1.21.1');
  // Solid natural stone shaft around (0,58,0) -> digging one step north (-Z) vs south (+Z) takes the same 3 blocks.
  const cells = new Map<string, BlockSpec>();
  for (let x = -3; x <= 3; x++) {
    for (let z = -3; z <= 3; z++) {
      for (let y = 57; y <= 63; y++) {
        cells.set(`${x},${y},${z}`, { name: 'stone' });
      }
    }
  }
  cells.set('0,58,0', AIR);
  cells.set('0,59,0', AIR);
  makeWorld(f.bot, cells);
  f.bot.entity.position = new Vec3(0.5, 58, 0.5);
  (f.bot.entity as any).onGround = true;
  f.slots[9] = makeItem('iron_pickaxe', 1, 9);

  f.bot.look = async () => {};
  f.bot.dig = async (block: any) => {
    cells.set(`${block.position.x},${block.position.y},${block.position.z}`, AIR);
  };
  f.bot.setControlState = (ctrl: string, val: boolean) => {
    if (ctrl === 'forward' && val) {
      const yaw = f.bot.entity.yaw ?? 0;
      const dx = Math.round(-Math.sin(yaw));
      const dz = Math.round(-Math.cos(yaw));
      const next = f.bot.entity.position.floored().offset(dx, 1, dz);
      f.bot.entity.position = new Vec3(next.x + 0.5, next.y, next.z + 0.5);
    }
  };
  const origLook = f.bot.look;
  f.bot.look = async (yaw: number, _pitch: number) => {
    f.bot.entity.yaw = yaw;
    return origLook();
  };

  try {
    // Destination is West (-X): preferDir = { x: -1, z: 0 } -> must dig and step to x = -1 instead of fixed East (+1)
    const res = await ascendStaircase(f.bot, 1, makeCtx().ctx, {
      allowTerrainDig: true,
      preferDir: { x: -1, z: 0 },
    });
    assert.equal(res.climbed, 1);
    assert.equal(f.bot.entity.position.floored().x, -1, 'staircase should step toward West preferDir (-1,59,0)');
    assert.equal(f.bot.entity.position.floored().y, 59);
  } finally {
    f.actions.dispose();
  }
});

test('followEntity uses smooth direct steering on open flat ground and falls back to GoalFollow when blocked', async () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>();
  for (let x = -2; x <= 14; x++) {
    for (let z = -2; z <= 2; z++) {
      cells.set(`${x},63,${z}`, { name: 'stone' });
      cells.set(`${x},64,${z}`, AIR);
      cells.set(`${x},65,${z}`, AIR);
    }
  }
  makeWorld(f.bot, cells);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  (f.bot.entity as any).onGround = true;
  f.bot.food = 20;

  const setGoals: unknown[] = [];
  const forwardLogs: boolean[] = [];
  const sprintLogs: boolean[] = [];
  let lookCalls = 0;
  f.bot.look = async () => { lookCalls++; };
  f.bot.pathfinder.setGoal = (g: unknown) => { setGoals.push(g); };
  f.bot.setControlState = (ctrl: string, val: boolean) => {
    if (ctrl === 'forward') forwardLogs.push(val);
    if (ctrl === 'sprint') sprintLogs.push(val);
  };

  const player = { id: 12, type: 'player', name: 'player', username: 'Doctor_Pepper', isValid: true, position: new Vec3(6.5, 64, 0.5) };
  let phase = 'open';
  const mover = setInterval(() => {
    if (phase === 'open') {
      player.position = player.position.offset(0.15, 0, 0);
      f.bot.entity.position = f.bot.entity.position.offset(0.12, 0, 0);
    }
  }, 50);

  try {
    const nav = new Navigator(f.bot, 'terrain');
    setTimeout(() => {
      phase = 'blocked';
      cells.set('4,64,0', { name: 'stone' });
      cells.set('4,65,0', { name: 'stone' });
    }, 320);

    await nav.followEntity(player as any, 2, 650, makeCtx().ctx, () => player as any);
    assert.ok(lookCalls >= 2, 'direct steering must continuously turn smoothly toward moving player');
    assert.ok(forwardLogs.some(v => v === true), 'direct steering keeps forward pressed without GoalFollow flicker');
    assert.ok(sprintLogs.some(v => v === true), 'sprints to catch up when distance + 1.8 is exceeded');
    // Entry GoalFollow -> null (entering direct steering) -> GoalFollow (fallback when wall blocks run ahead)
    assert.ok(setGoals.length >= 3 && setGoals[1] === null && setGoals[2] !== null, `switches cleanly between direct steering and GoalFollow fallback (got len=${setGoals.length})`);
  } finally {
    clearInterval(mover);
    f.actions.dispose();
  }
});

function undergroundSteps() {
  const f = fixture('1.21.1');
  const { bot, slots } = f;
  const cells = new Map<string, BlockSpec>([['0,46,0', AIR], ['0,47,0', AIR]]);
  makeWorld(bot, cells, { name: 'stone' });
  bot.entity.position = new Vec3(0.5, 46, 0.5);
  bot.entity.onGround = true;
  bot.heldItem = slots[36] = makeItem('netherite_sword', 1, 36);
  slots[9] = makeItem('stone_pickaxe', 1, 9);
  slots[10] = makeItem('iron_pickaxe', 1, 10);
  const events: string[] = [];
  bot.equip = async (tool: { name: string }, destination: string) => {
    events.push('equip ' + tool.name + ' ' + destination);
    bot.heldItem = tool;
  };
  bot.dig = async (block: { position: Vec3 }) => {
    events.push('dig ' + bot.heldItem.name);
    const { x, y, z } = block.position;
    cells.set([x, y, z].join(','), AIR);
  };
  bot.look = async (yaw: number) => { bot.entity.yaw = yaw; };
  bot.setControlState = (key: string, active: boolean) => {
    if (key !== 'forward' || !active) return;
    const { yaw, position } = bot.entity;
    bot.entity.position = position.offset(Math.round(-Math.sin(yaw)), 1, Math.round(-Math.cos(yaw)));
  };
  return { ...f, events, cells };
}

test('digStepUp equips the best pickaxe before digging stone and switches to a shovel for dirt', async () => {
  const { bot, actions, events, cells, slots } = undergroundSteps();
  try {
    slots[11] = makeItem('diamond_shovel', 1, 11);
    cells.set('1,47,0', { name: 'dirt' });
    const result = await digStepUp(bot, makeCtx().ctx, true, { x: 1, z: 0 });
    assert.equal(result.climbed, true);
    assert.deepEqual(events, [
      'equip iron_pickaxe hand', 'dig iron_pickaxe', 'dig iron_pickaxe',
      'equip diamond_shovel hand', 'dig diamond_shovel',
    ]);
  } finally { actions.dispose(); }
});

test('followEntity digs stairs toward a player ten blocks away and four above without scaffolding', async () => {
  const { bot, actions, events } = undergroundSteps();
  try {
    const player = { id: 9, type: 'player', username: 'Alex', isValid: true, position: new Vec3(-9.5, 50, 0.5) };
    const nav = new Navigator(bot, 'terrain');
    await nav.followEntity(player as any, 2, 3500, makeCtx().ctx, () => player as any);
    assert.ok(events.includes('dig iron_pickaxe'));
    assert.equal(bot.entity.position.y, 50);
    assert.equal(bot.entity.position.x, -3.5);
  } finally { actions.dispose(); }
});

test('navigateTo clears pathfinder goal after NoPath before vertical ascent and pillarUp uses forceLook ignore', async () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>([
    ['0,48,0', { name: 'stone' }],
    ['0,49,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['0,50,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['0,51,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['0,52,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['0,53,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['0,54,0', { name: 'sand' }], // gravity block higher up should NOT prevent safe lower pillaring
  ]);
  makeWorld(f.bot, cells);
  f.bot.entity.position = new Vec3(0.5, 49, 0.5);
  (f.bot.entity as any).onGround = true;
  f.slots[9] = makeItem('stone', 64, 9);
  const events: string[] = [];
  f.bot.pathfinder.setGoal = (g: unknown) => {
    if (g === null) events.push('setGoal:null');
  };
  let gotoCalls = 0;
  f.bot.pathfinder.goto = async () => {
    gotoCalls++;
    if (gotoCalls === 1) throw Object.assign(new Error('No path'), { name: 'NoPath' });
  };
  f.bot.setControlState = (ctrl: string, val: boolean) => {
    if (ctrl === 'jump' && val) {
      setTimeout(() => {
        f.bot.entity.position = f.bot.entity.position.offset(0, 1.12, 0);
        (f.bot.entity as any).onGround = false;
      }, 15);
    }
  };
  (f.bot as any)._placeBlockWithOptions = async (ref: any, face: Vec3, opts: Record<string, unknown>) => {
    events.push(`place:${String(opts.forceLook)}`);
    const placed = ref.position.plus(face);
    cells.set(`${placed.x},${placed.y},${placed.z}`, { name: 'stone' });
    f.bot.entity.position = new Vec3(placed.x + 0.5, placed.y + 1, placed.z + 0.5);
    (f.bot.entity as any).onGround = true;
  };
  try {
    const nav = new Navigator(f.bot, 'terrain');
    const res = await nav.navigateTo({ position: { x: 0, y: 51, z: 0 }, range: 1 }, makeCtx().ctx);
    assert.ok(res.position.y >= 51, `expected bot to climb to y>=51 despite sand at y=54, got ${res.position.y}`);
    assert.ok(events.includes('setGoal:null'), 'must clear pathfinder goal before ascent');
    assert.ok(events.includes('place:ignore'), 'pillarUp must place with forceLook: ignore so jump apex is never missed');
    const nullIdx = events.indexOf('setGoal:null');
    const placeIdx = events.indexOf('place:ignore');
    assert.ok(nullIdx < placeIdx, 'pathfinder goal must be cleared BEFORE pillar placement');
  } finally {
    f.actions.dispose();
  }
});

test('navigateTo falls back to controlled soft-gravity staircase when desert sand blankets the entire roof', async () => {
  const f = fixture('1.21.1');
  const cells = new Map<string, BlockSpec>([
    ['0,52,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['0,53,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['0,51,0', { name: 'sandstone' }],
    ['1,52,0', { name: 'sandstone' }],
    ['1,53,0', { name: 'sandstone' }],
    ['1,54,0', { name: 'sand' }],
    ['0,54,0', { name: 'sand' }],
    ['0,55,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
    ['1,55,0', { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] }],
  ]);
  makeWorld(f.bot, cells, { name: 'sandstone' });
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) {
      cells.set(`${x},54,${z}`, { name: 'sand' });
      cells.set(`${x},55,${z}`, { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] });
      cells.set(`${x},56,${z}`, { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] });
    }
  }
  f.bot.entity.position = new Vec3(0.5, 52, 0.5);
  (f.bot.entity as any).onGround = true;
  f.slots[9] = makeItem('iron_pickaxe', 1, 9);
  f.slots[10] = makeItem('iron_shovel', 1, 10);
  const dug: string[] = [];
  f.bot.canDigBlock = () => true;
  f.bot.dig = async (block: any) => {
    const k = `${block.position.x},${block.position.y},${block.position.z}`;
    dug.push(`${block.name}@${k}`);
    cells.set(k, { name: 'air', boundingBox: 'empty', diggable: false, shapes: [] });
  };
  let gotoCalls = 0;
  f.bot.pathfinder.goto = async () => {
    gotoCalls++;
    if (gotoCalls === 1) throw Object.assign(new Error('No path'), { name: 'NoPath' });
  };
  f.bot.look = async (yaw: number) => { f.bot.entity.yaw = yaw; };
  f.bot.setControlState = (ctrl: string, val: boolean) => {
    if (ctrl !== 'forward' || !val) return;
    const { yaw, position } = f.bot.entity;
    f.bot.entity.position = position.offset(Math.round(-Math.sin(yaw)), 1, Math.round(-Math.cos(yaw)));
  };
  try {
    const nav = new Navigator(f.bot, 'terrain');
    const res = await nav.navigateTo({ position: { x: 1, y: 53, z: 0 }, range: 1 }, makeCtx().ctx);
    assert.ok(res.position.y >= 53, `expected bot to climb through desert sand roof to y>=53, got ${res.position.y}`);
    assert.ok(dug.some(d => d.startsWith('sand@')), 'expected controlled sand digging fallback');
  } finally {
    f.actions.dispose();
  }
});
