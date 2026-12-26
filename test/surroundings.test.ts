import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { fixture } from './fixtures.js';
import {
  classifySurroundingsBlock,
  compassDirection,
  scanSurroundings,
} from '../src/surroundings.js';
import { evaluateReconciliation } from '../src/agent-assessment.js';
import type { AgentEvent, AgentGoal } from '../src/agent-contract.js';

function gridBot(
  blocks: Map<string, string>,
  pos = new Vec3(0.5, 64, 0.5),
  defaultGround = 'grass_block',
  unloaded?: (p: Vec3) => boolean,
) {
  const f = fixture('1.21.1');
  f.bot.entity.position = pos;
  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    const z = Math.floor(p.z);
    if (unloaded?.(new Vec3(x, y, z))) return null;
    const key = `${x},${y},${z}`;
    const name = blocks.get(key) ?? (y < 64 ? defaultGround : 'air');
    return { name, position: new Vec3(x, y, z), stateId: 1, getProperties: () => ({}) };
  };
  return f;
}

function setBox(blocks: Map<string, string>, x1: number, y1: number, z1: number, x2: number, y2: number, z2: number, name: string) {
  for (let x = x1; x <= x2; x++) {
    for (let y = y1; y <= y2; y++) {
      for (let z = z1; z <= z2; z++) {
        blocks.set(`${x},${y},${z}`, name);
      }
    }
  }
}

test('classifySurroundingsBlock and compassDirection handle diverse MC 1.21 blocks and orientations', () => {
  assert.equal(classifySurroundingsBlock('spruce_planks'), 'structural');
  assert.equal(classifySurroundingsBlock('quartz_pillar'), 'structural');
  assert.equal(classifySurroundingsBlock('waxed_oxidized_copper'), 'structural');
  assert.equal(classifySurroundingsBlock('spruce_door'), 'access');
  assert.equal(classifySurroundingsBlock('tinted_glass'), 'window');
  assert.equal(classifySurroundingsBlock('barrel'), 'facility');
  assert.equal(classifySurroundingsBlock('red_bed'), 'furniture');
  assert.equal(classifySurroundingsBlock('wall_torch'), 'lighting');
  assert.equal(classifySurroundingsBlock('cobblestone_wall'), 'enclosure');
  assert.equal(classifySurroundingsBlock('oak_fence'), 'enclosure');
  assert.equal(classifySurroundingsBlock('farmland'), 'agriculture');
  assert.equal(classifySurroundingsBlock('dirt_path'), 'path');
  assert.equal(classifySurroundingsBlock('spruce_log'), 'log');
  assert.equal(classifySurroundingsBlock('spruce_leaves'), 'leaves');

  assert.equal(compassDirection(0.4, -0.5), '身旁');
  assert.equal(compassDirection(10, 0), '东');
  assert.equal(compassDirection(-10, 0), '西');
  assert.equal(compassDirection(0, 10), '南');
  assert.equal(compassDirection(0, -10), '北');
  assert.equal(compassDirection(8, 8), '东南');
});

test('scanSurroundings detects a village cabin with log pillars and separates adjacent farm and path', () => {
  const blocks = new Map<string, string>();
  // East (+X=8..12, Z=-2..2, Y=64..67): spruce/cobble house with log corner pillars, door, glass pane, bed, chest, torch
  setBox(blocks, 8, 64, -2, 12, 66, 2, 'spruce_planks');
  setBox(blocks, 9, 64, -1, 11, 66, 1, 'air');
  setBox(blocks, 8, 67, -2, 12, 67, 2, 'cobblestone'); // roof
  // Corner logs touching planks -> should be promoted into the cabin cluster
  for (const [cx, cz] of [[8, -2], [12, -2], [8, 2], [12, 2]] as const) {
    for (let y = 64; y <= 67; y++) blocks.set(`${cx},${y},${cz}`, 'spruce_log');
  }
  blocks.set('8,64,0', 'spruce_door');
  blocks.set('8,65,0', 'spruce_door');
  blocks.set('10,65,-2', 'glass_pane');
  blocks.set('11,64,1', 'red_bed');
  blocks.set('9,64,-1', 'chest');
  blocks.set('10,65,1', 'wall_torch');

  // Adjacent farmland (-X=2..5, Z=-1..1) and dirt_path connecting in front -> clustered separately from house
  setBox(blocks, 2, 63, -1, 4, 63, 1, 'farmland');
  setBox(blocks, 2, 64, -1, 4, 64, 1, 'wheat');
  setBox(blocks, 5, 63, 0, 7, 63, 0, 'dirt_path');
  blocks.set('5,63,1', 'dirt_path');

  const f = gridBot(blocks, new Vec3(0.5, 64, 0.5), 'snow_block');
  try {
    const res = scanSurroundings(f.bot, { radius: 16 });
    assert.ok(res);
    assert.equal(res.loadedRatio, 1);

    const house = res.structures.find(s => s.kindHint === 'building_or_house');
    assert.ok(house, `expected building_or_house in ${JSON.stringify(res.structures)}`);
    assert.equal(house.direction, '东');
    assert.equal(house.features.hasRoofOrEnclosure, true);
    assert.equal(house.features.hasDoors, true);
    assert.equal(house.features.hasWindows, true);
    assert.equal(house.features.hasBeds, true);
    assert.equal(house.features.hasStorage, true);
    assert.equal(house.features.hasLighting, true);
    assert.ok(house.materials.some(m => m.name === 'spruce_log'), 'corner logs promoted into building');
    assert.equal(house.entrances[0]?.name, 'spruce_door');
    assert.ok(house.facilities.some(item => item.name === 'chest'));

    const farm = res.structures.find(s => s.kindHint === 'farm_plot');
    assert.ok(farm, 'farm should be clustered separately from the house');
    const road = res.structures.find(s => s.kindHint === 'road_or_path');
    assert.ok(road, 'dirt_path should form its own road_or_path cluster');
    assert.equal(res.terrain.trees.length, 0, 'building log pillars must not pollute terrain.trees');
  } finally {
    f.actions.dispose();
  }
});

test('scanSurroundings flexibly recognizes custom modern build, tower, bridge over water, and fence pen', () => {
  const blocks = new Map<string, string>();

  // North (-Z=-14..-10, X=-2..2): modern quartz & tinted_glass build (no doors, no beds, enclosed 3+ tall roof)
  setBox(blocks, -2, 64, -14, 2, 67, -10, 'quartz_block');
  setBox(blocks, -1, 64, -13, 1, 66, -11, 'air');
  blocks.set('0,65,-10', 'tinted_glass');
  blocks.set('1,65,-10', 'tinted_glass');

  // West (-X=-12..-11, Z=-1..0): 8-tall stone_bricks tower
  setBox(blocks, -12, 64, -1, -11, 71, 0, 'stone_bricks');

  // South (+Z=7..9, X=-3..3): oak slab/planks bridge over water
  setBox(blocks, -3, 63, 7, 3, 63, 9, 'water');
  setBox(blocks, -2, 64, 8, 2, 64, 8, 'oak_planks');

  // Southeast (X=7..10, Z=7..10): oak_fence pen
  for (let x = 7; x <= 10; x++) {
    blocks.set(`${x},64,7`, 'oak_fence');
    blocks.set(`${x},64,10`, 'oak_fence');
  }
  blocks.set('7,64,8', 'oak_fence');
  blocks.set('7,64,9', 'oak_fence');
  blocks.set('10,64,8', 'oak_fence');
  blocks.set('10,64,9', 'oak_fence');

  const f = gridBot(blocks, new Vec3(0.5, 64, 0.5));
  try {
    const res = scanSurroundings(f.bot, { radius: 20, verticalUp: 14, maxStructures: 8 });
    assert.ok(res);
    const hints = new Set(res.structures.map(s => s.kindHint));
    assert.ok(hints.has('building_or_house') || hints.has('shelter_or_enclosed_structure'), `modern build missed: ${JSON.stringify([...hints])}`);
    assert.ok(hints.has('tower_or_pillar'), `tower missed: ${JSON.stringify(res.structures)}`);
    assert.ok(hints.has('bridge_or_dock'), `bridge missed: ${JSON.stringify(res.structures)}`);
    assert.ok(hints.has('wall_or_fence'), `fence pen missed: ${JSON.stringify(res.structures)}`);
    assert.equal(res.terrain.water.present, true);
    assert.equal(res.terrain.water.nearestDirection, '南');
  } finally {
    f.actions.dispose();
  }
});

test('scanSurroundings keeps natural forests in terrain.trees and reports standalone facilities', () => {
  const blocks = new Map<string, string>();
  // Natural spruce tree to the West (-X=-6, Z=0) with leaves canopy
  for (let y = 64; y <= 68; y++) blocks.set(`-6,${y},0`, 'spruce_log');
  setBox(blocks, -7, 67, -1, -5, 69, 1, 'spruce_leaves');
  blocks.set('-6,68,0', 'spruce_log');

  // Standalone crafting table nearby
  blocks.set('3,64,1', 'crafting_table');
  // Exposed surface stone patch to the North
  blocks.set('0,64,-6', 'stone');
  blocks.set('1,64,-6', 'stone');

  const f = gridBot(blocks, new Vec3(0.5, 64, 0.5), 'snow_block');
  try {
    const res = scanSurroundings(f.bot, { radius: 12 });
    assert.ok(res);
    assert.equal(res.structures.length, 0, 'natural trees and a single table must not form structures');
    assert.equal(res.standaloneFacilities.length, 1);
    assert.equal(res.standaloneFacilities[0]!.name, 'crafting_table');
    assert.equal(res.terrain.trees.length, 1);
    assert.equal(res.terrain.trees[0]!.type, 'spruce_log');
    assert.equal(res.terrain.trees[0]!.nearestDirection, '西');
    assert.ok(res.terrain.exposedStoneAndOres.some(item => item.name === 'stone' && item.nearestDirection === '北'));
  } finally {
    f.actions.dispose();
  }
});

test('Observations exposes scan_surroundings, caches snapshot(16) surroundings, skips snapshot(8), and omits unloaded mocks', () => {
  const blocks = new Map<string, string>();
  setBox(blocks, 6, 64, -1, 9, 66, 2, 'oak_planks');
  blocks.set('6,64,0', 'oak_door');
  blocks.set('6,65,0', 'oak_door');

  const f = gridBot(blocks, new Vec3(0.5, 64, 0.5));
  try {
    const small = f.actions.query({ type: 'snapshot', radius: 8 }) as any;
    assert.equal(small.status, 'succeeded');
    assert.equal(small.data.surroundings, undefined, 'snapshot(8) for survival polling must omit surroundings');

    const full = f.actions.query({ type: 'snapshot', radius: 16 }) as any;
    assert.equal(full.status, 'succeeded');
    assert.ok(full.data.surroundings);
    assert.equal(full.data.surroundings.structures.length, 1);
    assert.equal(full.data.surroundings.structures[0].kindHint, 'building_or_house');

    // Mutate map in place: within 1500ms at same position, snapshot(16) uses cache; scan_surroundings always scans fresh
    blocks.set('6,64,3', 'barrel');
    const cachedFull = f.actions.query({ type: 'snapshot', radius: 16 }) as any;
    assert.equal(cachedFull.data.surroundings.structures[0].features.hasStorage, false);

    const freshQuery = f.actions.query({ type: 'scan_surroundings', radius: 20, focus: 'structures' }) as any;
    assert.equal(freshQuery.status, 'succeeded');
    assert.equal(freshQuery.data.structures[0].features.hasStorage, true);
    assert.deepEqual(freshQuery.data.terrain.dominantSurface, []);

    const elapsedMsStart = performance.now();
    scanSurroundings(f.bot, { radius: 16 });
    const elapsedMs = performance.now() - elapsedMsStart;
    assert.ok(elapsedMs < 30, `scanSurroundings(16) took ${elapsedMs.toFixed(1)}ms, expected < 30ms`);
  } finally {
    f.actions.dispose();
  }

  // Unloaded chunks gracefully omit snapshot.surroundings
  const unloadedBot = gridBot(new Map(), new Vec3(0.5, 64, 0.5), 'grass_block', () => true);
  try {
    const snap = unloadedBot.actions.query({ type: 'snapshot', radius: 16 }) as any;
    assert.equal(snap.status, 'succeeded');
    assert.equal(snap.data.surroundings, undefined);
  } finally {
    unloadedBot.actions.dispose();
  }
});

test('evaluateReconciliation accepts scan_surroundings as a factual fresh observation query', () => {
  const goal: AgentGoal = {
    id: 'g1',
    owner: 'alice',
    revision: 1,
    originalRequest: '看看周围建筑',
    messages: [{ id: 'm1', text: '看看周围建筑', at: 1000 }],
    objective: '扫描周围建筑',
    criteria: [{ id: 'c1', text: '观察并描述', unverifiable: true }],
    assumptions: [],
    remaining: ['观察并描述'],
    status: 'reconciling',
    createdAt: 1000,
    deadline: 100_000,
    budget: { calls: 10, operations: 10, activeMs: 60_000 },
    noProgress: 0,
    lastState: '',
    pendingBatch: { id: 'b1', revision: 1, operations: [] },
  };
  const events: AgentEvent[] = [
    { id: 'sub-1', at: 1500, goalId: 'g1', revision: 1, kind: 'submitted', data: { id: 'b1' } },
    { id: 'bat-1', at: 2000, goalId: 'g1', revision: 1, kind: 'batch', data: { id: 'b1', state: 'failed', stepResults: [] } },
    {
      id: 'q-scan',
      at: 2100,
      goalId: 'g1',
      revision: 1,
      kind: 'query',
      data: { query: { type: 'scan_surroundings', radius: 16 }, result: { status: 'succeeded', data: { structures: [] } } },
    },
  ];
  const res = evaluateReconciliation({ goal, events, evidenceIds: ['q-scan'], controllerBusy: false });
  assert.equal(res.ok, true);
});
