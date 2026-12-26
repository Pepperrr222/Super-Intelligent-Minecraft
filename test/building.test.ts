import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { Vec3 } from 'vec3';
import {
  BlueprintCatalog,
  blueprintManageParams,
  generateBlueprint,
  serializeBlueprintToVanillaNbt,
  findStandPosition,
  runBuildBlueprint,
  blockStateMatches,
  blockToRequiredItem,
  computeBlueprintDiff,
  createBlueprintSkills,
  lookYawForDirection,
  parseBlueprint,
  resolvePlacementPlan,
  rotateBlueprint,
  summarizeMaterials,
  type Blueprint,
  type GridPoint,
  type WorldBlockView,
} from '../src/building/index.js';
import { ActionController } from '../src/controller.js';
import { createCompanionSkills, companionSkillSchema, companionSkillBudget } from '../src/companion-skills.js';
import { availableOperations } from '../src/basic-operations.js';
import { canAutoRenewLongHorizonWindow, computeLongHorizonProgressSignature } from '../src/long-horizon.js';
import { emptyAgentState, type AgentGoal } from '../src/agent-contract.js';
import { fixture } from './fixtures.js';
import { findStandCandidates } from '../src/building/placement.js';
import { createSkillContext, SkillRunner, SkillRegistry } from '../src/skill-runtime.js';

const require = createRequire(import.meta.url);
const mineflayerRequire = createRequire(require.resolve('mineflayer'));
const nbt = mineflayerRequire('prismarine-nbt') as {
  writeUncompressed(tag: unknown): Buffer;
  comp(obj: Record<string, unknown>, name?: string): unknown;
  int(v: number): unknown;
  string(v: string): unknown;
  list(type: unknown): unknown;
  byteArray(v: number[]): unknown;
  longArray(v: Array<[number, number]>): unknown;
};

function packLitematicLongs(indices: number[], bitsPerBlock: number): Array<[number, number]> {
  const totalBits = indices.length * bitsPerBlock;
  const numLongs = Math.ceil(totalBits / 64);
  const longs = new Array<bigint>(numLongs).fill(0n);
  for (let i = 0; i < indices.length; i++) {
    const bitOffset = BigInt(i * bitsPerBlock);
    const longIndex = Number(bitOffset / 64n);
    const rem = Number(bitOffset % 64n);
    const val = BigInt(indices[i]!);
    longs[longIndex] = (longs[longIndex]! | (val << BigInt(rem))) & ((1n << 64n) - 1n);
    const excess = rem + bitsPerBlock - 64;
    if (excess > 0 && longIndex + 1 < longs.length) {
      longs[longIndex + 1] = longs[longIndex + 1]! | (val >> BigInt(bitsPerBlock - excess));
    }
  }
  return longs.map(v => [Number((v >> 32n) & 0xffffffffn) | 0, Number(v & 0xffffffffn) | 0]);
}

function buildSampleLitematic(): Buffer {
  // 2x2x2 region with negative Size (-2, 2, 2) at Position (5, 64, 5)
  // Palette: 0=air, 1=oak_stairs(north,bottom), 2=oak_slab(double), 3=oak_door(lower), 4=oak_door(upper), 5=wall_torch(east)
  // Y=0,Z=0,X=0 -> id1 (stairs)
  // Y=0,Z=0,X=1 -> id2 (double slab)
  // Y=0,Z=1,X=0 -> id3 (door lower)
  // Y=1,Z=1,X=0 -> id4 (door upper)
  // Y=1,Z=0,X=0 -> id5 (wall_torch)
  const indices = [1, 2, 3, 0, 5, 0, 4, 0];
  const longs = packLitematicLongs(indices, 3);
  const tag = nbt.comp({
    Version: nbt.int(6),
    MinecraftDataVersion: nbt.int(3955),
    Metadata: nbt.comp({
      Name: nbt.string('Test Cabin'),
    }),
    Regions: nbt.comp({
      Main: nbt.comp({
        Position: nbt.comp({ x: nbt.int(5), y: nbt.int(64), z: nbt.int(5) }),
        Size: nbt.comp({ x: nbt.int(-2), y: nbt.int(2), z: nbt.int(2) }),
        BlockStatePalette: nbt.list({
          type: 'compound',
          value: [
            { Name: nbt.string('minecraft:air') },
            { Name: nbt.string('minecraft:oak_stairs'), Properties: nbt.comp({ facing: nbt.string('north'), half: nbt.string('bottom') }) },
            { Name: nbt.string('minecraft:oak_slab'), Properties: nbt.comp({ type: nbt.string('double') }) },
            { Name: nbt.string('minecraft:oak_door'), Properties: nbt.comp({ facing: nbt.string('south'), half: nbt.string('lower') }) },
            { Name: nbt.string('minecraft:oak_door'), Properties: nbt.comp({ facing: nbt.string('south'), half: nbt.string('upper') }) },
            { Name: nbt.string('minecraft:wall_torch'), Properties: nbt.comp({ facing: nbt.string('east') }) },
          ],
        }),
        BlockStates: nbt.longArray(longs),
      }),
    }),
  });
  return gzipSync(nbt.writeUncompressed(tag));
}

function encodeVarints(ids: number[]): number[] {
  const bytes: number[] = [];
  for (let v of ids) {
    while (true) {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      bytes.push(b > 127 ? b - 256 : b);
      if (v === 0) break;
    }
  }
  return bytes;
}

test('parseBlueprint decodes gzipped .litematic (negative size + 64-bit BitArray), Sponge v2/v3 .schem, and vanilla .nbt', async () => {
  const lite = await parseBlueprint(buildSampleLitematic(), { filename: 'cabin.litematic' });
  assert.equal(lite.format, 'litematic');
  assert.equal(lite.name, 'Test Cabin');
  assert.deepEqual(lite.size, { x: 2, y: 2, z: 2 });
  assert.equal(lite.blockCount, 5);

  const matMap = new Map(lite.materials.map(m => [m.item, m.count]));
  assert.equal(matMap.get('oak_stairs'), 1);
  assert.equal(matMap.get('oak_slab'), 2, 'double slab counts as 2 items');
  assert.equal(matMap.get('oak_door'), 1, 'upper door half is deduplicated');
  assert.equal(matMap.get('torch'), 1, 'wall_torch maps to torch item');

  // Sponge v2 .schem (2x1x1)
  const v2Tag = nbt.comp({
    Width: nbt.int(2),
    Height: nbt.int(1),
    Length: nbt.int(1),
    Palette: nbt.comp({
      'minecraft:air': nbt.int(0),
      'minecraft:oak_log[axis=x]': nbt.int(1),
    }),
    BlockData: nbt.byteArray(encodeVarints([1, 0])),
  });
  const schemV2 = await parseBlueprint(gzipSync(nbt.writeUncompressed(v2Tag)), { filename: 'v2.schem' });
  assert.equal(schemV2.format, 'schem');
  assert.deepEqual(schemV2.blocks, [{ x: 0, y: 0, z: 0, name: 'oak_log', properties: { axis: 'x' } }]);

  // Sponge v3 .schem (nested Schematic/Blocks)
  const v3Tag = nbt.comp({
    Schematic: nbt.comp({
      Width: nbt.int(1),
      Height: nbt.int(1),
      Length: nbt.int(2),
      Blocks: nbt.comp({
        Palette: nbt.comp({
          'minecraft:stone_brick_stairs[facing=west,half=top]': nbt.int(0),
          'minecraft:air': nbt.int(1),
        }),
        Data: nbt.byteArray(encodeVarints([1, 0])),
      }),
    }),
  });
  const schemV3 = await parseBlueprint(nbt.writeUncompressed(v3Tag), { filename: 'v3.schem' });
  assert.equal(schemV3.format, 'schem');
  assert.equal(schemV3.blocks[0]!.name, 'stone_brick_stairs');
  assert.deepEqual(schemV3.blocks[0]!.properties, { facing: 'west', half: 'top' });

  // Vanilla structure .nbt
  const vanillaTag = nbt.comp({
    size: nbt.list({ type: 'int', value: [1, 1, 1] }),
    palette: nbt.list({ type: 'compound', value: [{ Name: nbt.string('minecraft:cobblestone') }] }),
    blocks: nbt.list({
      type: 'compound',
      value: [{ pos: nbt.list({ type: 'int', value: [0, 0, 0] }), state: nbt.int(0) }],
    }),
  });
  const vanilla = await parseBlueprint(gzipSync(nbt.writeUncompressed(vanillaTag)), { filename: 'tower.nbt' });
  assert.equal(vanilla.format, 'nbt');
  assert.deepEqual(vanilla.materials, [{ item: 'cobblestone', count: 1 }]);
});

test('rotateBlueprint rotates coordinates, facing, and log axis consistently', () => {
  const bp: Blueprint = {
    name: 'rot',
    format: 'schem',
    size: { x: 2, y: 1, z: 3 },
    blocks: [
      { x: 0, y: 0, z: 0, name: 'oak_stairs', properties: { facing: 'north', half: 'bottom' } },
      { x: 1, y: 0, z: 2, name: 'oak_log', properties: { axis: 'x' } },
    ],
    materials: [],
    blockCount: 2,
  };
  bp.materials = summarizeMaterials(bp.blocks);

  const r90 = rotateBlueprint(bp, 90);
  assert.deepEqual(r90.size, { x: 3, y: 1, z: 2 });
  assert.ok(r90.blocks.some(b => b.x === 2 && b.z === 0 && b.properties.facing === 'east'));
  assert.ok(r90.blocks.some(b => b.x === 0 && b.z === 1 && b.properties.axis === 'z'));

  const r180 = rotateBlueprint(bp, 180);
  assert.ok(r180.blocks.some(b => b.x === 1 && b.z === 2 && b.properties.facing === 'south'));
  assert.ok(r180.blocks.some(b => b.x === 0 && b.z === 0 && b.properties.axis === 'x'));
});

test('placement solver computes stairs/slabs/logs/wall_torch/sneak and blockStateMatches ignores auto-connected props', () => {
  const world = new Map<string, WorldBlockView>();
  const set = (x: number, y: number, z: number, name: string, properties: Record<string, unknown> = {}) => {
    world.set(`${x},${y},${z}`, { known: true, name, ref: randomUUID(), properties });
  };
  const read = (p: GridPoint): WorldBlockView | null => world.get(`${p.x},${p.y},${p.z}`) ?? { known: true, name: 'air', ref: randomUUID(), properties: {} };

  set(0, 63, 0, 'stone');
  set(0, 64, -1, 'chest'); // interactive neighbor
  set(0, 65, 1, 'stone'); // ceiling support for top slab / upside-down stair

  // Upside-down stair facing east under ceiling stone at (0,65,1)
  const invStair = resolvePlacementPlan({ x: 0, y: 64, z: 1 }, { name: 'oak_stairs', properties: { facing: 'east', half: 'top' } }, read);
  assert.ok(invStair);
  assert.deepEqual(invStair!.referencePos, { x: 0, y: 65, z: 1 });
  assert.equal(invStair!.face, 'down');
  assert.equal(invStair!.lookYaw, lookYawForDirection('east'));

  // Top slab placed against side chest requires sneak
  const topSlabSide = resolvePlacementPlan({ x: 1, y: 64, z: -1 }, { name: 'oak_slab', properties: { type: 'top' } }, read);
  assert.ok(topSlabSide);
  assert.deepEqual(topSlabSide!.referencePos, { x: 0, y: 64, z: -1 });
  assert.equal(topSlabSide!.face, 'east');
  assert.equal(topSlabSide!.half, 'top');
  assert.equal(topSlabSide!.sneak, true);

  // Wall torch facing east requires wall at (x - 1)
  set(-1, 64, 3, 'stone');
  const torchPlan = resolvePlacementPlan({ x: 0, y: 64, z: 3 }, { name: 'wall_torch', properties: { facing: 'east' } }, read);
  assert.ok(torchPlan);
  assert.deepEqual(torchPlan!.referencePos, { x: -1, y: 64, z: 3 });
  assert.equal(torchPlan!.face, 'east');

  // Auto-connected fence/stair/waterlogged properties do not invalidate match
  assert.equal(
    blockStateMatches(
      { name: 'oak_stairs', properties: { facing: 'north', half: 'bottom', shape: 'outer_left', waterlogged: false } },
      { name: 'oak_stairs', properties: { facing: 'north', half: 'bottom' } },
    ),
    true,
  );
  assert.equal(
    blockStateMatches(
      { name: 'oak_fence', properties: { north: 'true', east: 'true', waterlogged: false } },
      { name: 'oak_fence', properties: {} },
    ),
    true,
  );
  assert.equal(
    blockStateMatches(
      { name: 'oak_stairs', properties: { facing: 'south', half: 'bottom' } },
      { name: 'oak_stairs', properties: { facing: 'north', half: 'bottom' } },
    ),
    false,
  );
  assert.equal(blockToRequiredItem({ name: 'oak_door', properties: { half: 'upper' } }), null);
});

test('BlueprintCatalog searches schemat.io, rejects unsafe URLs, downloads and persists valid .litematic', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sim-bp-'));
  const sampleBuf = buildSampleLitematic();
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('https://schemat.io/api/v1/schematics')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'abc-1',
              short_id: 's1',
              name: 'Cozy Cabin',
              format: 'litematic',
              description: '<p>Nice spruce house</p>',
              tags: [{ name: 'House' }],
              web_url: 'https://schemat.io/schematics/s1',
              download_link: 'https://storage.schemat.io/schematics/abc-1/cabin.litematic',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === 'https://storage.schemat.io/schematics/abc-1/cabin.litematic') {
      return new Response(new Uint8Array(sampleBuf), { status: 200 });
    }
    return new Response('<html>not found</html>', { status: 200 });
  }) as unknown as typeof fetch;

  try {
    const catalog = new BlueprintCatalog({ dir: tmp, fetchFn: mockFetch });
    const search = await catalog.searchOnline('cabin', 5);
    assert.equal(search.online.length, 1);
    assert.equal(search.online[0]!.name, 'Cozy Cabin');
    assert.equal(search.online[0]!.description, 'Nice spruce house');

    await assert.rejects(
      () => catalog.download({ url: 'http://example.com/a.litematic' }),
      /UNSAFE_URL/,
    );
    await assert.rejects(
      () => catalog.download({ url: 'https://127.0.0.1/secret.litematic' }),
      /UNSAFE_URL/,
    );
    await assert.rejects(
      () => catalog.download({ url: 'https://evil.example.com/fake.litematic' }),
      /INVALID_BLUEPRINT|UNSUPPORTED/,
    );

    const summary = await catalog.download({ url: search.online[0]!.downloadUrl });
    assert.equal(summary.format, 'litematic');
    assert.equal(summary.blockCount, 5);

    const local = await catalog.listLocal();
    assert.equal(local.length, 1);
    assert.equal(local[0]!.blueprintId, summary.blueprintId);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

for (const source of ['download', 'generate']) test(source + ' → build_blueprint builds oriented blocks, restocks, reports MISSING_MATERIALS, and resumes from diff', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sim-build-'));
  const f = fixture('1.21.1');
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  const Item1211 = mineflayerRequire('prismarine-item')(f.bot.registry);
  const make1211Item = (name: string, count = 1, slot = 9) => {
    const item = new Item1211(f.bot.registry.itemsByName[name].id, count);
    item.slot = slot;
    return item;
  };

  // Blueprint: 2 oak_planks floor + 1 oak_stairs(facing=east,bottom) + 1 oak_slab(top)
  const bpTag = nbt.comp({
    Width: nbt.int(2),
    Height: nbt.int(2),
    Length: nbt.int(2),
    Palette: nbt.comp({
      'minecraft:air': nbt.int(0),
      'minecraft:oak_planks': nbt.int(1),
      'minecraft:oak_stairs[facing=east,half=bottom]': nbt.int(2),
      'minecraft:oak_slab[type=top]': nbt.int(3),
    }),
    BlockData: nbt.byteArray(encodeVarints([
      // y=0: (0,0)=planks, (1,0)=planks, (0,1)=air, (1,1)=air
      1, 1, 0, 0,
      // y=1: (0,0)=stairs, (1,0)=slab, (0,1)=air, (1,1)=air
      2, 3, 0, 0,
    ])),
  });
  const bpBuf = gzipSync(nbt.writeUncompressed(bpTag));

  // World setup: flat stone floor at y=63; nearby supply chest at (-2, 64, 0) holding 1 oak_stairs (still missing 1 oak_slab)
  const worldBlocks = new Map<string, { name: string; properties: Record<string, unknown>; stateId: number }>();
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  let nextStateId = 100;
  for (let x = -6; x <= 6; x++) {
    for (let z = -6; z <= 6; z++) {
      worldBlocks.set(key(x, 63, z), { name: 'stone', properties: {}, stateId: 1 });
    }
  }
  worldBlocks.set(key(-2, 64, 0), { name: 'chest', properties: { facing: 'south' }, stateId: 50 });

  const chestItems: Array<any> = [make1211Item('oak_stairs', 1, 0)];
  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    const z = Math.floor(p.z);
    const rec = worldBlocks.get(key(x, y, z));
    const name = rec?.name ?? 'air';
    const props = rec?.properties ?? {};
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: rec?.stateId ?? 0,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => props,
    };
  };
  f.bot.findBlocks = ({ matching }: any) => {
    const chestId = f.bot.registry.blocksByName.chest.id;
    return matching.includes(chestId) ? [new Vec3(-2, 64, 0)] : [];
  };
  f.bot.pathfinder.goto = async (goal: any) => {
    f.bot.entity.position = new Vec3((goal.x ?? 0) + 0.5, goal.y ?? 64, (goal.z ?? 0) + 0.5);
  };
  f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
  f.bot.look = async (yaw: number, pitch: number) => { f.bot.entity.yaw = yaw; f.bot.entity.pitch = pitch; };
  f.bot.lookAt = async () => {};
  f.bot.openContainer = async () => {
    const w = f.window('minecraft:generic_9x3', 27);
    for (let i = 0; i < chestItems.length; i++) w.slots[i] = chestItems[i];
    w.withdraw = async (typeId: number, _meta: unknown, count: number) => {
      const idx = w.slots.findIndex((s: any, i: number) => i < 27 && s?.type === typeId);
      assert.ok(idx >= 0);
      const item = w.slots[idx];
      item.count -= count;
      if (item.count <= 0) { w.slots[idx] = null; chestItems[idx] = null; }
      const invSlot = w.slots.findIndex((s: any, i: number) => i >= 27 && !s);
      const playerSlot = invSlot - 27 + 9;
      const withdrawn = make1211Item(item.name, count, playerSlot);
      w.slots[invSlot] = withdrawn;
      f.slots[playerSlot] = withdrawn;
    };
    return w;
  };
  f.bot._genericPlace = async (ref: any, faceVec: Vec3, opts: Record<string, unknown>) => {
    const target = ref.position.plus(faceVec);
    const held = f.bot.heldItem;
    assert.ok(held && held.count > 0);
    const props: Record<string, unknown> = {};
    if (held.name.endsWith('_stairs')) {
      props.facing = Math.abs(f.bot.entity.yaw - lookYawForDirection('east')) < 0.2 ? 'east' : 'north';
      props.half = opts.half === 'top' ? 'top' : 'bottom';
    }
    if (held.name.endsWith('_slab')) {
      props.type = opts.half === 'top' ? 'top' : 'bottom';
    }
    worldBlocks.set(key(target.x, target.y, target.z), { name: held.name, properties: props, stateId: ++nextStateId });
    held.count -= 1;
    if (held.count <= 0) {
      f.slots[held.slot] = null;
      f.bot.heldItem = null;
    }
  };
  f.bot.placeBlock = (ref: any, faceVec: Vec3) => f.bot._genericPlace(ref, faceVec, { swingArm: 'right' });

  // Player starts with only 2 oak_planks (chest has 1 oak_stairs, nobody has oak_slab)
  f.slots[9] = make1211Item('oak_planks', 2, 9);

  try {
    const catalog = new BlueprintCatalog({
      dir: tmp,
      fetchFn: (async () => new Response(new Uint8Array(bpBuf), { status: 200 })) as unknown as typeof fetch,
    });
    const registry = createCompanionSkills(undefined, catalog);
    const controller = new ActionController(f.actions, registry);
    async function generate() {
      const skill = companionSkillSchema.parse({
        id: 'blueprint_manage',
        params: {
          action: 'generate', name: 'mini-hut',
          custom: {
            palette: { P: 'oak_planks', S: 'oak_stairs[facing=east,half=bottom]', T: 'oak_slab[type=top]' },
            layers: [['PP'], ['ST']],
          },
        },
      });
      const result = await controller.execute({
        taskId: 'generate', planRevision: 1,
        step: { id: 'generate', actions: [], skill, operationPolicy: {
          maxActions: companionSkillBudget(skill), allowed: availableOperations('1.21.1').filter(t => t !== 'say'),
        } },
      });
      assert.equal(result.status, 'ok', JSON.stringify(result));
      const summary = (result.data as any).output;
      assert.equal(summary.blueprintId, 'mini-hut.nbt');
      assert.equal(summary.blockCount, 4);
      return summary;
    }
    const downloaded = source === 'generate' ? await generate()
      : await catalog.download({ url: 'https://storage.schemat.io/test/mini.schem', name: 'mini-hut' });

    const skill1 = companionSkillSchema.parse({
      id: 'build_blueprint',
      params: {
        blueprintId: downloaded.blueprintId,
        origin: { x: 2, y: 64, z: 0 },
        maxBlocks: 8,
      },
    });
    const res1 = await controller.execute({
      taskId: 'build-step-1',
      planRevision: 1,
      step: {
        id: 'b1',
        actions: [],
        skill: skill1,
        operationPolicy: {
          maxActions: companionSkillBudget(skill1),
          allowed: availableOperations('1.21.1').filter(t => t !== 'say'),
        },
      },
    });
    assert.equal(res1.status, 'partial', JSON.stringify(res1));
    assert.equal(res1.error?.code, 'MISSING_MATERIALS');
    const out1 = (res1.data as any).output;
    assert.equal(out1.placedInBatch, 3, JSON.stringify(res1));
    assert.equal(out1.restocked.oak_stairs, 1);
    assert.deepEqual(out1.missingMaterials, [{ item: 'oak_slab', count: 1 }]);
    assert.equal(worldBlocks.get(key(2, 65, 0))?.properties.facing, 'east');

    // Give missing oak_slab and resume from diff
    f.slots[10] = make1211Item('oak_slab', 1, 10);
    const skill2 = companionSkillSchema.parse({
      id: 'build_blueprint',
      params: {
        blueprintId: downloaded.blueprintId,
        origin: { x: 2, y: 64, z: 0 },
        maxBlocks: 8,
      },
    });
    const res2 = await controller.execute({
      taskId: 'build-step-2',
      planRevision: 2,
      step: {
        id: 'b2',
        actions: [],
        skill: skill2,
        operationPolicy: {
          maxActions: companionSkillBudget(skill2),
          allowed: availableOperations('1.21.1').filter(t => t !== 'say'),
        },
      },
    });
    assert.equal(res2.status, 'ok', JSON.stringify(res2));
    const out2 = (res2.data as any).output;
    assert.equal(out2.placedInBatch, 1);
    assert.equal(out2.progress.completed, true);
    assert.equal(out2.progress.doneBlocks, 4);
    assert.equal(worldBlocks.get(key(3, 65, 0))?.properties.type, 'top');

    // Verify diff directly reaches 0 remaining blocks
    const bp = await catalog.load(downloaded.blueprintId);
    const finalDiff = computeBlueprintDiff(bp, { x: 2, y: 64, z: 0 }, p => {
      const rec = worldBlocks.get(key(p.x, p.y, p.z));
      return { known: true, name: rec?.name ?? 'air', properties: rec?.properties ?? {} };
    });
    assert.equal(finalDiff.remainingBlocks, 0);
    assert.equal(finalDiff.doneBlocks, 4);

    // Also test createBlueprintSkills inspect with origin returns progress
    const { blueprintManageSkill } = createBlueprintSkills(catalog);
    const inspectOut = await blueprintManageSkill.run(
      { action: 'inspect', blueprintId: downloaded.blueprintId, rotation: 0, origin: { x: 2, y: 64, z: 0 }, limit: 6 },
      {
        signal: new AbortController().signal,
        evidence: [],
        progress: [],
        check() {},
        query<T = unknown>(q: any): T {
          if (q.type === 'inspect_block') {
            const rec = worldBlocks.get(key(q.position.x, q.position.y, q.position.z));
            return { known: true, name: rec?.name ?? 'air', properties: rec?.properties ?? {} } as T;
          }
          throw new Error('unexpected query');
        },
        async execute() { throw new Error('unexpected execute'); },
        report() {},
      },
    );
    assert.equal((inspectOut.output as any).progress.completed, true);
  } finally {
    f.actions.dispose();
    rmSync(tmp, { recursive: true, force: true });
  }
});

for (const template of ['cabin', 'tower', 'bridge', 'platform', 'wall', 'storage_room'] as const) {
  test(template + ' preserves geometry, materials and states in gzip NBT', async () => {
    const bp = generateBlueprint({ template, name: '测试建筑', material: 'birch_planks' });
    assert.ok(bp.blockCount > 0);
    assert.equal(bp.blocks.length, bp.blockCount);
    assert.equal(new Set(bp.blocks.map(b => [b.x, b.y, b.z].join())).size, bp.blockCount);
    assert.ok(bp.materials.some(m => m.item === 'birch_planks'));
    if (template === 'storage_room') assert.ok(bp.materials.some(m => m.item === 'barrel'));
    if (template === 'tower') assert.ok(bp.materials.some(m => m.item === 'ladder'));
    if (template === 'bridge') assert.ok(bp.materials.some(m => m.item === 'oak_fence'));
    if (template === 'cabin') {
      assert.equal(bp.blocks.filter(b => b.name === 'oak_door').length, 2);
      assert.equal(bp.materials.find(m => m.item === 'oak_door')?.count, 1);
      assert.ok(!generateBlueprint({ template, includeInterior: false }).materials.some(m => m.item === 'chest'));
    }
    const bytes = serializeBlueprintToVanillaNbt(bp);
    assert.equal(bytes.readUInt16BE(), 0x1f8b);
    assert.deepEqual(await parseBlueprint(bytes), bp);
  });
}

test('custom preserves empty margins through catalog reload and rotation, and protects existing files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-gen-'));
  try {
    const bp = generateBlueprint({ name: '木屋 A', custom: {
      palette: { A: 'minecraft:oak_log[axis=x]', B: 'oak_stairs[facing=north,half=bottom]' },
      layers: [['....', ' AB '], ['....', '....']],
    } });
    const catalog = new BlueprintCatalog(dir);
    const summary = await catalog.saveGenerated(bp);
    assert.equal(summary.blueprintId, '木屋-a.nbt');
    await assert.rejects(catalog.saveGenerated(bp), /EEXIST/);
    assert.deepEqual(await new BlueprintCatalog(dir).load(summary.blueprintId), bp);
    const rotated = rotateBlueprint(bp, 90);
    assert.deepEqual(rotated.size, { x: 2, y: 2, z: 4 });
    assert.equal(rotated.blocks[0].properties.axis, 'z');
    assert.equal(rotated.blocks[1].properties.facing, 'east');
    assert.deepEqual(rotateBlueprint(rotated, 270), bp);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('generation rejects mixed modes, invalid sizes, palette states and malformed layers', () => {
  const valid = { palette: { A: 'stone' }, layers: [['A']] };
  const accepts = (p: object) => blueprintManageParams.safeParse({ action: 'generate', ...p }).success;
  assert.ok(accepts({ template: 'platform', width: 16, length: 16, height: 16 }));
  const doors = { L: 'oak_door[half=lower]', U: 'oak_door[half=upper]' };
  assert.ok(accepts({ custom: { palette: doors, layers: [['L'], ['U']] } }));
  assert.ok(!accepts({ custom: { palette: doors, layers: [['U']] } }));
  for (const p of [
    {}, { template: 'cabin', width: 2 }, { template: 'wall', length: 17 }, { template: 'wall', height: 0 },
    { template: 'tower', unknown: true }, { template: 'bridge', includeInterior: 1 },
    { template: 'platform', custom: valid }, { custom: valid, material: 'stone' },
    ...['invalid', 'oak_log[axis=w]', 'oak_log[axis=x,axis=y]', 'stone[', 'air'].map(material => ({ template: 'wall', material })),
    ...[[['.']], [['B']], [['A', 'AA']], [['A'.repeat(17)]], Array(17).fill(['A'])].map(layers => ({ custom: { ...valid, layers } })),
  ]) assert.equal(accepts(p), false, JSON.stringify(p));
});

test('single slabs, stairs, logs, doors and torches require compatible faces and observed states', () => {
  const pos = { x: 0, y: 0, z: 0 };
  const floor = (p: GridPoint) => ({ known: true, name: p.y === -1 ? 'stone' : 'air' });
  const ceiling = (p: GridPoint) => floor({ ...p, y: -p.y });
  for (const name of ['oak_stairs', 'oak_slab']) {
    const block = (half: string) => ({ name, properties: { [name.endsWith('_slab') ? 'type' : 'half']: half } });
    assert.equal(resolvePlacementPlan(pos, block('top'), floor), null);
    assert.equal(resolvePlacementPlan(pos, block('bottom'), ceiling), null);
    assert.equal(resolvePlacementPlan(pos, block('top'), ceiling)?.face, 'down');
    assert.equal(blockStateMatches({ name }, block('top')), false);
  }
  const door = { name: 'oak_door', properties: { half: 'lower', facing: 'west' } };
  const upper = { ...door, properties: { ...door.properties, half: 'upper' } };
  assert.equal(resolvePlacementPlan(pos, door, floor)?.lookYaw, lookYawForDirection('west'));
  assert.equal(resolvePlacementPlan(pos, door, p => p.y === 1 ? ceiling(p) : floor(p)), null);
  assert.equal(resolvePlacementPlan(pos, upper, floor), null);
  assert.equal(blockStateMatches(upper, door), false);
  assert.equal(blockStateMatches(upper, upper), true);
  const wall = { name: 'wall_torch', properties: { facing: 'east' } };
  const torch = { name: 'torch', properties: {} };
  assert.equal(blockStateMatches(wall, torch), false);
  assert.equal(blockStateMatches(torch, wall), false);
  assert.equal(resolvePlacementPlan(pos, wall, floor), null);
  assert.equal(resolvePlacementPlan(pos, wall, p => ({ known: true, name: p.x === -1 ? 'oak_fence' : 'air' })), null);
  assert.equal(resolvePlacementPlan(pos, torch, ceiling), null);
  assert.equal(resolvePlacementPlan(pos, torch, floor)?.face, 'up');
  const log = { name: 'oak_log', properties: { axis: 'x' } };
  assert.equal(resolvePlacementPlan(pos, log, floor), null);
  assert.equal(resolvePlacementPlan(pos, log, p => floor({ ...p, y: p.x }))?.face, 'east');
  assert.equal(blockStateMatches({ name: log.name, properties: { axis: 'z' } }, log), false);
  const stand = findStandPosition(pos, { x: 10, y: 0, z: 0 }, floor);
  assert.ok(stand && Math.hypot(stand.x, stand.z) > 1);
  assert.ok(Math.hypot(stand.x, stand.y + 2.12, stand.z) <= 3.8);
});

test('long-horizon progress signature advances on build_blueprint placed blocks', () => {
  const goal: AgentGoal = {
    id: 'g-build',
    owner: 'Doctor_Pepper',
    revision: 1,
    originalRequest: '按蓝图盖房子',
    messages: [{ id: 'm1', text: '按蓝图盖房子', at: 1 }],
    objective: '建造蓝图',
    criteria: [{ id: 'c1', text: '蓝图建成', unverifiable: true }],
    assumptions: [],
    remaining: ['蓝图建成'],
    status: 'active',
    horizon: 'long',
    createdAt: 1,
    deadline: Date.now() + 60_000,
    budget: { calls: 0, operations: 0, activeMs: 10_000 },
    noProgress: 0,
    lastState: '',
    collectionTotals: {},
    collectionBatches: [],
    longHorizon: { renewals: 0, maxRenewals: 5, deathCount: 0 },
  };
  const state = emptyAgentState();
  const sig0 = computeLongHorizonProgressSignature(goal, state.events);
  state.events.push({
    id: 'b1',
    at: 2,
    goalId: goal.id,
    revision: 1,
    kind: 'batch',
    data: {
      stepResults: [
        {
          stepId: 's0',
          status: 'partial',
          data: { skillId: 'build_blueprint', output: { placedInBatch: 12, dugInBatch: 1 } },
        },
      ],
    },
  });
  const sig1 = computeLongHorizonProgressSignature(goal, state.events);
  assert.notEqual(sig1, sig0);
  const check = canAutoRenewLongHorizonWindow(goal, state.events, 5);
  assert.equal(check.allowed, true);
});

const atFloor = (x: number, z = 0): GridPoint => ({ x, y: 64, z });
const xyzKey = (p: GridPoint) => [p.x, p.y, p.z].join(',');

function constructionScene(xs: number[], options: {
  failures?: string[]; cancelOnNav?: boolean; expireOnNav?: boolean; prebuilt?: number[]; noEffect?: boolean;
} = {}) {
  const abort = new AbortController();
  let expired = false;
  const inspected = new Map<string, number>();
  const nav: string[] = [], placed: number[] = [];
  const blocks = new Set(options.prebuilt);
  let position = atFloor(0.5, 0.5);
  const bp: Blueprint = {
    name: 'house', blockCount: xs.length, size: { x: 16, y: 1, z: 1 },
    blocks: xs.map(x => ({ x, y: 0, z: 0, name: 'oak_planks', properties: {} })),
    format: 'nbt', materials: [{ item: 'oak_planks', count: xs.length }],
  };
  const catalog = new BlueprintCatalog();
  catalog.load = async () => bp;
  const ctx = createSkillContext({
    busy: false, stop() {},
    query(input) {
      const q = input as { type: string; position: GridPoint };
      if (q.type === 'snapshot') return { status: 'succeeded', data: {
        version: '1.21.1', dimension: 'overworld', position, gameMode: 'creative', heldItem: { name: 'oak_planks' },
      } };
      const key = xyzKey(q.position);
      if (q.type === 'register_position') return { status: 'succeeded', data: { target: { ref: key } } };
      assert.equal(q.type, 'inspect_block');
      inspected.set(key, (inspected.get(key) ?? 0) + 1);
      const { x, y, z } = q.position;
      const name = y === 63 ? 'stone' : y === 64 && z === 0 && blocks.has(x) ? 'oak_planks' : 'air';
      return { status: 'succeeded', data: { known: true, name, ref: key } };
    },
    async execute(action) {
      const { operation: op } = action as { operation: { type: string; targetRef: string } };
      const base = { id: randomUUID(), type: 'operate', startedAt: 0, finishedAt: 1 };
      const [x, y, z] = op.targetRef.split(',').map(Number);
      if (op.type === 'navigate') {
        nav.push(op.targetRef);
        const code = options.failures?.[nav.length - 1];
        if (options.cancelOnNav) abort.abort();
        if (options.expireOnNav) expired = true;
        if (code) return { ...base, status: code === 'TIMEOUT' ? 'timed_out' : 'failed', error: { code, message: code } };
        position = { x: x + 0.5, y, z: z + 0.5 };
      } else {
        assert.equal(op.type, 'place');
        placed.push(x);
        if (!options.noEffect) blocks.add(x);
      }
      return { ...base, status: 'succeeded' };
    },
  }, { signal: abort.signal, get deadline() { return expired ? 1 : undefined; } });
  Object.defineProperty(ctx, 'deadline', { get: () => expired ? 1 : undefined });
  const run = (avoidStands: GridPoint[] = [], maxBlocks = 16) => runBuildBlueprint({
    blueprintId: 'house.nbt', origin: atFloor(0), rotation: 0,
    clearSite: false, allowScaffold: false, maxBlocks, avoidStands,
  }, ctx, catalog);
  return { run, inspected, nav, placed, ctx, catalog };
}

test('stand candidates: sorted cap, explicit exclusions, door between eye and work face is costly', () => {
  const readFlat = (p: GridPoint) => ({ known: true, name: p.y === 63 ? 'stone' : 'air' });
  const target = atFloor(0), from = atFloor(3);
  const candidates = findStandCandidates(target, from, readFlat);
  assert.equal(candidates.length, 6);
  assert.deepEqual(candidates[0], from);
  const avoid = new Set([xyzKey(from)]);
  assert.deepEqual(findStandPosition(target, from, readFlat, undefined, avoid), candidates[1]);
  const doorway = (p: GridPoint) => p.x === 2 && p.z === 0 && (p.y === 64 || p.y === 65)
    ? { known: true, name: 'oak_door', properties: { open: true } } : readFlat(p);
  assert.notDeepEqual(findStandPosition(target, from, doorway), from);
});

test('unchanged blueprint scans once, including finalization; navigation failures do not rescan full diff', async () => {
  const ready = constructionScene([1,2,3], { prebuilt: [1,2,3] });
  assert.equal((await ready.run()).status, 'succeeded');
  assert.deepEqual([...ready.inspected.values()], [1,1,1]);
  const stuck = constructionScene([1,9], { prebuilt: [1], failures: ['NAV_NO_PROGRESS','NO_PATH','GOAL_NOT_REACHED'] });
  const result = await stuck.run();
  assert.equal(result.status, 'blocked');
  assert.equal(stuck.nav.length, 3);
  assert.ok([...stuck.inspected.values()].every(n => n === 1));
  const output = result.output as { doneBlocks: number; totalBlocks: number; skippedBlockedCount: number };
  assert.equal(output.doneBlocks, 1);
  assert.equal(output.totalBlocks, 2);
  assert.equal(output.skippedBlockedCount, 1);
});

test('NAV_NO_PROGRESS switches stand, never repeats a banned physical target, then verifies completion', async () => {
  const scene = constructionScene([9], { failures: ['NAV_NO_PROGRESS'] });
  const result = await scene.run();
  assert.equal(result.status, 'succeeded');
  assert.equal(scene.nav.length, 2);
  assert.notEqual(scene.nav[0], scene.nav[1]);
  const output = result.output as { failedStands: GridPoint[]; doneBlocks: number; progress: { completed: boolean } };
  assert.deepEqual(output.failedStands.map(xyzKey), [scene.nav[0]]);
  assert.equal(output.doneBlocks, 1);
  assert.ok(output.progress.completed);
  const resumed = constructionScene([9]);
  await resumed.run(output.failedStands);
  assert.equal(resumed.nav[0], scene.nav[1]);
});

test('three failed stands skip that cell and continue same layer, preserving observed checkpoint', async () => {
  const scene = constructionScene([2,8,14], { failures: ['NAV_NO_PROGRESS','NO_PATH','GOAL_NOT_REACHED'] });
  const result = await scene.run();
  assert.equal(result.status, 'partial');
  assert.equal(new Set(scene.nav).size, 4);
  assert.deepEqual(scene.placed, [2,14]);
  const output = result.output as { skippedBlockedCount: number; doneBlocks: number; progress: { doneBlocks: number; completed: boolean } };
  assert.equal(output.skippedBlockedCount, 1);
  assert.equal(output.doneBlocks, 2);
  assert.equal(output.progress.doneBlocks, 2);
  assert.equal(output.progress.completed, false);
});

test('timeout/cancellation preserve partial progress and never fall through to another stand', async () => {
  for (const cancelOnNav of [true, false]) {
    const scene = constructionScene([2,9], { failures: [cancelOnNav ? 'NAV_NO_PROGRESS' : 'TIMEOUT'], cancelOnNav });
    const result = await scene.run();
    assert.equal(result.status, cancelOnNav ? 'cancelled' : 'failed');
    assert.equal(scene.nav.length, 1);
    assert.deepEqual(scene.placed, [2]);
    assert.equal((result.output as { doneBlocks: number }).doneBlocks, 1);
  }
});

test('API success without observed target state does not credit a completed block', async () => {
  const scene = constructionScene([2], { noEffect: true });
  const result = await scene.run();
  assert.deepEqual(scene.placed, [2]);
  assert.equal(result.status, 'blocked');
  assert.equal((result.output as { placedInBatch: number }).placedInBatch, 0);
  assert.equal((result.output as { doneBlocks: number }).doneBlocks, 0);
});

test('SkillRunner retains checkpoint even if the deadline expires during navigation', async () => {
  const scene = constructionScene([2, 9], { expireOnNav: true });
  const registry = new SkillRegistry().register(createBlueprintSkills(scene.catalog).buildBlueprintSkill);
  const outcome = await new SkillRunner(registry).run('build_blueprint', {
    blueprintId: 'house.nbt', origin: atFloor(0), maxBlocks: 16,
  }, scene.ctx);
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.error?.code, 'DEADLINE_EXCEEDED');
  assert.deepEqual(scene.placed, [2]);
  assert.equal((outcome.output as { doneBlocks: number }).doneBlocks, 1);
});

test('404-cell partial build does not rescan the 166 verified cells after a navigation stall', async () => {
  const built = Array.from({ length: 166 }, (_, i) => 20 + i);
  const scene = constructionScene([...built, 2, 9, ...Array.from({ length: 236 }, (_, i) => 200 + i)], {
    prebuilt: built, failures: ['TIMEOUT'],
  });
  const result = await scene.run();
  const output = result.output as { doneBlocks: number; totalBlocks: number };
  assert.equal(output.doneBlocks, 167);
  assert.equal(output.totalBlocks, 404);
  for (const x of built) assert.equal(scene.inspected.get(xyzKey(atFloor(x))), 1);
});
