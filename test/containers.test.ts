import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Vec3 } from 'vec3';
import {
  ContainerMemory,
  BlueprintCatalog,
  companionSkillBudget,
  companionSkillSchema,
  createCompanionSkills,
  findContainerStandPositions,
  isContainerLidBlocked,
  itemDetails,
} from '../src/index.js';
import { buildDecisionContext, packAgentContext } from '../src/agent-context.js';
import { emptyAgentState } from '../src/agent-contract.js';
import { ActionController } from '../src/controller.js';
import { availableOperations } from '../src/basic-operations.js';
import { fixture } from './fixtures.js';

const require = createRequire(import.meta.url);
const mineflayerRequire = createRequire(require.resolve('mineflayer'));
const nbt = mineflayerRequire('prismarine-nbt') as {
  writeUncompressed(tag: unknown): Buffer;
  comp(obj: Record<string, unknown>, name?: string): unknown;
  int(v: number): unknown;
  byteArray(v: number[]): unknown;
};

function make1211Item(bot: any, name: string, count = 1, slot = 9) {
  const ItemClass = mineflayerRequire('prismarine-item')(bot.registry);
  const item = new ItemClass(bot.registry.itemsByName[name].id, count);
  item.slot = slot;
  return item;
}

const pKey = (x: number, y: number, z: number) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;

test('passive snapshot(16) discovers unseen chests, pairs double-chest halves, preserves historical slots, and restores', () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);

  const world = new Map<string, { name: string; properties: Record<string, unknown> }>();
  world.set(pKey(4, 64, 0), { name: 'chest', properties: { type: 'left', facing: 'north' } });
  world.set(pKey(5, 64, 0), { name: 'chest', properties: { type: 'right', facing: 'north' } });
  world.set(pKey(10, 64, 2), { name: 'barrel', properties: { facing: 'up', open: false } });

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    const z = Math.floor(p.z);
    const rec = world.get(pKey(x, y, z));
    const name = rec?.name ?? (y <= 63 ? 'stone' : 'air');
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: name === 'air' ? 0 : 1,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => rec?.properties ?? {},
    };
  };
  f.bot.findBlocks = ({ matching }: any) => {
    const chestId = f.bot.registry.blocksByName.chest.id;
    const barrelId = f.bot.registry.blocksByName.barrel.id;
    const out: Vec3[] = [];
    if (matching.includes(chestId)) {
      out.push(new Vec3(4, 64, 0), new Vec3(5, 64, 0));
    }
    if (matching.includes(barrelId)) {
      out.push(new Vec3(10, 64, 2));
    }
    return out;
  };

  // Pre-record barrel as historical so we can confirm passive discovery preserves its slots
  f.actions.observations.containers.capture(
    { x: 10, y: 64, z: 2 },
    { inventoryStart: 27, slots: [make1211Item(f.bot, 'iron_ingot', 12, 0)] },
    itemDetails,
  );

  f.actions.query({ type: 'snapshot', radius: 16 });
  const q = f.actions.observations.containers.query([], 16);
  assert.equal(q.total, 2, 'double-chest halves should collapse into 1 logical record + 1 barrel');

  const doubleChest = q.containers.find(c => c.block === 'chest');
  const barrel = q.containers.find(c => c.block === 'barrel');
  assert.ok(doubleChest);
  assert.equal(doubleChest!.status, 'discovered');
  assert.equal(doubleChest!.positions.length, 2);
  assert.ok(barrel);
  assert.equal(barrel!.status, 'historical');
  assert.equal(barrel!.slots[0]?.name, 'iron_ingot');
  assert.equal(barrel!.slots[0]?.count, 12);

  // Persist & restore across session restart
  const snapshotData = f.actions.observations.containers.snapshot();
  const restored = new ContainerMemory(f.bot, 'local');
  restored.restore(snapshotData);
  assert.equal(restored.query([], 16).total, 2);
  assert.equal(restored.query(['iron_ingot']).containers[0]!.positions[0]!.x, 10);

  f.actions.dispose();
});

test('onBlockUpdate ignores barrel open property toggle while still invalidating broken/replaced chests', () => {
  const f = fixture('1.21.1');
  f.bot.blockAt = (p: Vec3) => ({
    name: 'barrel',
    position: p,
    stateId: 1,
    getProperties: () => ({ facing: 'up', open: false }),
  });

  f.actions.observations.containers.capture(
    { x: 2, y: 64, z: 2 },
    { inventoryStart: 27, slots: [make1211Item(f.bot, 'oak_log', 5, 0)] },
    itemDetails,
  );

  const before = { name: 'barrel', position: new Vec3(2, 64, 2), getProperties: () => ({ facing: 'up', open: false }) };
  const afterOpen = { name: 'barrel', position: new Vec3(2, 64, 2), getProperties: () => ({ facing: 'up', open: true }) };
  f.bot.emit('blockUpdate', before, afterOpen);
  assert.equal(f.actions.observations.containers.query().containers[0]!.status, 'historical');

  const afterBroken = { name: 'air', position: new Vec3(2, 64, 2), getProperties: () => ({}) };
  f.bot.emit('blockUpdate', before, afterBroken);
  assert.equal(f.actions.observations.containers.query().containers[0]!.status, 'invalidated');

  f.actions.dispose();
});

test('packAgentContext slims and preserves containerMemory instead of dropping it in the first compaction wave', () => {
  const state = emptyAgentState();
  state.events.push({
    id: 'obs-1',
    at: 1000,
    goalId: null,
    revision: 0,
    kind: 'observation',
    data: { status: 'succeeded', data: { version: '1.21.1', position: { x: 0, y: 64, z: 0 }, inventory: [] } },
  });
  for (let i = 0; i < 6; i++) {
    state.recent.push({ player: 'alice', text: `padding-${'x'.repeat(250)}`, at: i });
  }

  const slots = Array.from({ length: 10 }, (_, i) => ({ name: `stone_${i}`, count: 8, special: false }));
  const payload = buildDecisionContext({
    state,
    actions: {
      query: (q: any) => q.type === 'container_memory'
        ? {
            status: 'succeeded',
            data: {
              containers: Array.from({ length: 8 }, (_, idx) => ({
                id: `c-${idx}`,
                position: { x: idx * 3, y: 64, z: 0 },
                positions: [{ x: idx * 3, y: 64, z: 0 }],
                block: 'chest',
                status: 'historical',
                distance: idx * 3,
                slots,
              })),
            },
          }
        : { status: 'succeeded', data: {} },
    },
    extra: { trigger: 'player_message' },
  });

  const fullBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  const tight = packAgentContext(payload, Math.max(2500, fullBytes - 1500));
  assert.ok(tight.contextCompaction?.omitted);
  assert.ok(tight.containerMemory?.data?.containers?.length >= 1, 'containerMemory must survive first-wave compaction');
});

test('findContainerStandPositions uses same-floor spots for 2-block shelf chests and isContainerLidBlocked distinguishes chests vs barrels', () => {
  const world = new Map<string, string>();
  for (let x = -4; x <= 6; x++) {
    for (let z = -4; z <= 4; z++) {
      world.set(pKey(x, 63, z), 'stone');
    }
  }
  world.set(pKey(2, 66, 0), 'chest');
  world.set(pKey(2, 67, 0), 'stone'); // solid block over chest blocks lid
  world.set(pKey(4, 64, 0), 'chest');
  world.set(pKey(4, 65, 0), 'oak_slab'); // slab over chest does NOT block lid
  world.set(pKey(5, 64, 0), 'barrel');
  world.set(pKey(5, 65, 0), 'stone'); // solid block over barrel does NOT block barrel

  const read = (p: { x: number; y: number; z: number }) => ({
    known: true,
    name: world.get(pKey(p.x, p.y, p.z)) ?? 'air',
    properties: {},
  });

  assert.equal(isContainerLidBlocked({ x: 2, y: 66, z: 0 }, 'chest', read), true);
  assert.equal(isContainerLidBlocked({ x: 4, y: 64, z: 0 }, 'chest', read), false);
  assert.equal(isContainerLidBlocked({ x: 5, y: 64, z: 0 }, 'barrel', read), false);

  const stands = findContainerStandPositions([{ x: 2, y: 66, z: 0 }], { x: 0.5, y: 64, z: 0.5 }, read, 4);
  assert.ok(stands.length > 0);
  assert.equal(stands[0]!.y, 64, 'should stand on floor y=64 to reach shelf chest at y=66 without pillaring');
});

test('approachContainer traverses multi-hop loaded waypoints to reach a distant initially unloaded chest', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  const chestPos = { x: 48, y: 64, z: 0 };

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    const z = Math.floor(p.z);
    // Simulate client chunk view radius (~30 blocks around bot)
    if (Math.abs(x - f.bot.entity.position.x) > 30) return null;
    const isChest = x === chestPos.x && y === chestPos.y && z === chestPos.z;
    const name = isChest ? 'chest' : y <= 63 ? 'stone' : 'air';
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: name === 'air' ? 0 : 1,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => ({ type: 'single', facing: 'west' }),
    };
  };

  let navCount = 0;
  f.bot.pathfinder.goto = async (goal: any) => {
    navCount++;
    f.bot.entity.position = new Vec3((goal.x ?? 0) + 0.5, goal.y ?? 64, (goal.z ?? 0) + 0.5);
  };
  f.bot.openContainer = async () => {
    const w = f.window('minecraft:generic_9x3', 27);
    w.slots[0] = make1211Item(f.bot, 'diamond', 3, 0);
    return w;
  };

  const controller = new ActionController(f.actions, createCompanionSkills());
  const scriptSkill = companionSkillSchema.parse({
    id: 'run_script',
    params: {
      code: 'const data = await sim.inspectContainer(48, 64, 0); return data.items.filter(s => s.item).length;',
      maxOps: 10,
    },
  });
  const res = await controller.execute({
    taskId: 'hop-script',
    planRevision: 1,
    step: {
      id: 'hs1',
      actions: [],
      skill: scriptSkill,
      operationPolicy: { maxActions: companionSkillBudget(scriptSkill), allowed: availableOperations('1.21.1') },
    },
  });
  assert.equal(res.status, 'ok', JSON.stringify(res));
  assert.equal((res.data as any).output.result, 1);
  assert.ok(navCount >= 2, `expected multi-hop + approach navigation (>=2), got ${navCount}`);
  f.actions.dispose();
});

test('store_items auto-selects matching chest without params and spills overflow to a second chest', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.slots[9] = make1211Item(f.bot, 'cobblestone', 40, 9);

  const chestA = new Vec3(3, 64, 0); // has 44 cobblestone -> fits 20 more
  const chestB = new Vec3(6, 64, 0); // empty -> fits remaining 20
  const chestSlotsA: any[] = Array(27).fill(null);
  for (let i = 0; i < 26; i++) chestSlotsA[i] = make1211Item(f.bot, 'stone', 64, i);
  chestSlotsA[26] = make1211Item(f.bot, 'cobblestone', 44, 26); // room for 20 more
  const chestSlotsB: any[] = Array(27).fill(null);

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    const z = Math.floor(p.z);
    const isChest = (x === 3 || x === 6) && y === 64 && z === 0;
    const name = isChest ? 'chest' : y <= 63 ? 'stone' : 'air';
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: name === 'air' ? 0 : 1,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => ({ type: 'single', facing: 'west' }),
    };
  };
  f.bot.findBlocks = ({ matching }: any) => matching.includes(f.bot.registry.blocksByName.chest.id) ? [chestB, chestA] : [];
  f.bot.pathfinder.goto = async (goal: any) => {
    f.bot.entity.position = new Vec3((goal.x ?? 0) + 0.5, goal.y ?? 64, (goal.z ?? 0) + 0.5);
  };
  f.bot.openContainer = async (block: any) => {
    const backing = block.position.x === 3 ? chestSlotsA : chestSlotsB;
    const w = f.window('minecraft:generic_9x3', 27);
    for (let i = 0; i < 27; i++) w.slots[i] = backing[i];
    w.deposit = async (_type: number, _meta: unknown, count: number) => {
      const invItem = f.slots[9]!;
      invItem.count -= count;
      if (invItem.count <= 0) f.slots[9] = null;
      const syncSlot = w.slots[27];
      if (syncSlot) {
        syncSlot.count -= count;
        if (syncSlot.count <= 0) w.slots[27] = null;
      }
      if (block.position.x === 3) {
        backing[26] = make1211Item(f.bot, 'cobblestone', 44 + count, 26);
        w.slots[26] = backing[26];
      } else {
        backing[0] = make1211Item(f.bot, 'cobblestone', count, 0);
        w.slots[0] = backing[0];
      }
    };
    return w;
  };

  // Seed historical memory for chestA so it sorts ahead of chestB
  f.actions.observations.containers.capture(chestA, { inventoryStart: 27, slots: chestSlotsA }, itemDetails);

  const controller = new ActionController(f.actions, createCompanionSkills());
  const skill = companionSkillSchema.parse({
    id: 'store_items',
    params: { item: 'cobblestone', count: 40 },
  });
  const res = await controller.execute({
    taskId: 'auto-store',
    planRevision: 1,
    step: {
      id: 's1',
      actions: [],
      skill,
      operationPolicy: { maxActions: companionSkillBudget(skill), allowed: availableOperations('1.21.1') },
    },
  });

  assert.equal(res.status, 'ok', JSON.stringify(res));
  const out = (res.data as any).output;
  assert.equal(out.deposited, 40);
  assert.equal(out.remaining, 0);
  assert.equal(out.transfers.length, 2);
  assert.equal(out.transfers[0].count, 20);
  assert.equal(out.transfers[1].count, 20);
  assert.equal(chestSlotsA[26].count, 64);
  assert.equal(chestSlotsB[0].count, 20);

  f.actions.dispose();
});

test('fetch_items reads remembered double chest, skips lid-blocked chest, and withdraws multiple requested items', async () => {
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);

  const blockedChest = new Vec3(2, 64, 0);
  const dblLeft = new Vec3(8, 64, 0);
  const dblRight = new Vec3(9, 64, 0);

  const dblSlots: any[] = Array(54).fill(null);
  dblSlots[0] = make1211Item(f.bot, 'iron_ingot', 6, 0);
  dblSlots[1] = make1211Item(f.bot, 'oak_planks', 10, 1);

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    const z = Math.floor(p.z);
    if (x === 2 && y === 64 && z === 0) {
      return { name: 'chest', position: new Vec3(2, 64, 0), stateId: 1, boundingBox: 'block', diggable: true, getProperties: () => ({ type: 'single', facing: 'west' }) };
    }
    if (x === 2 && y === 65 && z === 0) {
      return { name: 'stone', position: new Vec3(2, 65, 0), stateId: 2, boundingBox: 'block', diggable: true, getProperties: () => ({}) };
    }
    if (x === 8 && y === 64 && z === 0) {
      return { name: 'chest', position: new Vec3(8, 64, 0), stateId: 1, boundingBox: 'block', diggable: true, getProperties: () => ({ type: 'left', facing: 'north' }) };
    }
    if (x === 9 && y === 64 && z === 0) {
      return { name: 'chest', position: new Vec3(9, 64, 0), stateId: 1, boundingBox: 'block', diggable: true, getProperties: () => ({ type: 'right', facing: 'north' }) };
    }
    const name = y <= 63 ? 'stone' : 'air';
    return { name, position: new Vec3(x, y, z), stateId: name === 'air' ? 0 : 1, boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'air', getProperties: () => ({}) };
  };
  f.bot.findBlocks = ({ matching }: any) => matching.includes(f.bot.registry.blocksByName.chest.id)
    ? [blockedChest, dblLeft, dblRight]
    : [];
  f.bot.pathfinder.goto = async (goal: any) => {
    f.bot.entity.position = new Vec3((goal.x ?? 0) + 0.5, goal.y ?? 64, (goal.z ?? 0) + 0.5);
  };
  f.bot.openContainer = async (block: any) => {
    assert.ok(block.position.x === 8 || block.position.x === 9, 'lid-blocked chest at x=2 must never be opened');
    const w = f.window('minecraft:generic_9x6', 54);
    for (let i = 0; i < 54; i++) w.slots[i] = dblSlots[i];
    w.withdraw = async (typeId: number, _meta: unknown, count: number) => {
      const idx = w.slots.findIndex((s: any, i: number) => i < 54 && s?.type === typeId);
      assert.ok(idx >= 0);
      const src = w.slots[idx];
      src.count -= count;
      if (src.count <= 0) { w.slots[idx] = null; dblSlots[idx] = null; }
      const pSlotIdx = f.slots.findIndex((s, i) => i >= 9 && i < 45 && !s);
      const item = make1211Item(f.bot, src.name, count, pSlotIdx);
      w.slots[54 + pSlotIdx - 9] = item;
      f.slots[pSlotIdx] = item;
    };
    return w;
  };

  // Pre-record BOTH: closer lid-blocked chest holding iron_ingot+oak_planks (so tier 1 tries x=2 first),
  // and farther double chest at (8..9, 64, 0) also holding them.
  f.actions.observations.containers.capture(
    blockedChest,
    { inventoryStart: 27, slots: [make1211Item(f.bot, 'iron_ingot', 16, 0), make1211Item(f.bot, 'oak_planks', 16, 1)] },
    itemDetails,
  );
  f.actions.observations.containers.capture(dblLeft, { inventoryStart: 54, slots: dblSlots }, itemDetails);

  const controller = new ActionController(f.actions, createCompanionSkills());
  const skill = companionSkillSchema.parse({
    id: 'fetch_items',
    params: {
      items: [
        { item: 'iron_ingot', count: 4 },
        { item: 'oak_planks', count: 8 },
      ],
    },
  });
  const res = await controller.execute({
    taskId: 'fetch-multi',
    planRevision: 1,
    step: {
      id: 'f1',
      actions: [],
      skill,
      operationPolicy: { maxActions: companionSkillBudget(skill), allowed: availableOperations('1.21.1') },
    },
  });

  assert.equal(res.status, 'ok', JSON.stringify(res));
  const out = (res.data as any).output;
  assert.equal(out.withdrawn.iron_ingot, 4);
  assert.equal(out.withdrawn.oak_planks, 8);
  assert.equal(out.containersChecked, 1, 'double chest should be inspected & withdrawn only once');
  assert.ok(out.skipped.some((s: any) => s.reason === 'LID_BLOCKED'));

  f.actions.dispose();
});

test('build_blueprint pulls needed blocks from a remembered chest stored in container_memory beyond 16 blocks on a shelf', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sim-build-mem-'));
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);

  const bpTag = nbt.comp({
    Width: nbt.int(2),
    Height: nbt.int(1),
    Length: nbt.int(1),
    Palette: nbt.comp({
      'minecraft:oak_planks': nbt.int(0),
    }),
    BlockData: nbt.byteArray([0, 0]),
  });
  const bpBuf = gzipSync(nbt.writeUncompressed(bpTag));

  const world = new Map<string, { name: string; stateId: number; properties: Record<string, unknown> }>();
  let nextId = 200;
  for (let x = -4; x <= 24; x++) {
    for (let z = -4; z <= 4; z++) {
      world.set(pKey(x, 63, z), { name: 'stone', stateId: 1, properties: {} });
    }
  }
  const shelfChest = new Vec3(18, 66, 0);
  world.set(pKey(18, 66, 0), { name: 'chest', stateId: 50, properties: { type: 'single', facing: 'west' } });
  const chestSlots: any[] = Array(27).fill(null);
  chestSlots[0] = make1211Item(f.bot, 'oak_planks', 2, 0);

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    const z = Math.floor(p.z);
    const rec = world.get(pKey(x, y, z));
    const name = rec?.name ?? 'air';
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: rec?.stateId ?? 0,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => rec?.properties ?? {},
    };
  };
  f.bot.findBlocks = () => []; // Intentionally return empty so only container_memory knows (18,66,0)!
  f.bot.pathfinder.goto = async (goal: any) => {
    f.bot.entity.position = new Vec3((goal.x ?? 0) + 0.5, goal.y ?? 64, (goal.z ?? 0) + 0.5);
  };
  f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
  f.bot.look = async (yaw: number, pitch: number) => { f.bot.entity.yaw = yaw; f.bot.entity.pitch = pitch; };
  f.bot.lookAt = async () => {};
  f.bot.openContainer = async (block: any) => {
    assert.equal(block.position.x, 18);
    assert.equal(block.position.y, 66);
    const w = f.window('minecraft:generic_9x3', 27);
    for (let i = 0; i < 27; i++) w.slots[i] = chestSlots[i];
    w.withdraw = async (typeId: number, _meta: unknown, count: number) => {
      const idx = w.slots.findIndex((s: any, i: number) => i < 27 && s?.type === typeId);
      assert.ok(idx >= 0);
      const src = w.slots[idx];
      src.count -= count;
      if (src.count <= 0) { w.slots[idx] = null; chestSlots[idx] = null; }
      const pSlot = f.slots.findIndex((s, i) => i >= 9 && i < 45 && !s);
      const withdrawn = make1211Item(f.bot, src.name, count, pSlot);
      w.slots[27 + pSlot - 9] = withdrawn;
      f.slots[pSlot] = withdrawn;
    };
    return w;
  };
  f.bot._genericPlace = async (ref: any, faceVec: Vec3) => {
    const target = ref.position.plus(faceVec);
    const held = f.bot.heldItem;
    assert.ok(held && held.count > 0);
    world.set(pKey(target.x, target.y, target.z), { name: held.name, stateId: ++nextId, properties: {} });
    held.count -= 1;
    if (held.count <= 0) {
      f.slots[held.slot] = null;
      f.bot.heldItem = null;
    }
  };
  f.bot.placeBlock = (ref: any, faceVec: Vec3) => f.bot._genericPlace(ref, faceVec);

  // Seed container_memory for shelf chest at (18,66,0)
  f.actions.observations.containers.capture(shelfChest, { inventoryStart: 27, slots: chestSlots }, itemDetails);

  try {
    const catalog = new BlueprintCatalog({
      dir: tmp,
      fetchFn: (async () => new Response(new Uint8Array(bpBuf), { status: 200 })) as unknown as typeof fetch,
    });
    const downloaded = await catalog.download({ url: 'https://storage.schemat.io/test/shelf.schem', name: 'shelf-bp' });
    const controller = new ActionController(f.actions, createCompanionSkills(undefined, catalog));
    const skill = companionSkillSchema.parse({
      id: 'build_blueprint',
      params: { blueprintId: downloaded.blueprintId, origin: { x: 2, y: 64, z: 0 }, maxBlocks: 4 },
    });
    const res = await controller.execute({
      taskId: 'build-from-shelf-mem',
      planRevision: 1,
      step: {
        id: 'bm1',
        actions: [],
        skill,
        operationPolicy: { maxActions: companionSkillBudget(skill), allowed: availableOperations('1.21.1').filter(t => t !== 'say') },
      },
    });
    assert.equal(res.status, 'ok', JSON.stringify(res));
    const out = (res.data as any).output;
    assert.equal(out.restocked.oak_planks, 2);
    assert.equal(out.placedInBatch, 2);
    assert.equal(out.progress.completed, true);
  } finally {
    f.actions.dispose();
    rmSync(tmp, { recursive: true, force: true });
  }
});
