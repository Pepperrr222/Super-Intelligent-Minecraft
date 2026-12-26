import { createRequire } from 'node:module';
import { gunzipSync, gzipSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const mineflayerRequire = createRequire(require.resolve('mineflayer'));
const nbt = mineflayerRequire('prismarine-nbt') as {
  parse(buffer: Buffer): Promise<{ parsed: { value: Record<string, any> } }>;
  simplify(tag: unknown): any;
  writeUncompressed(tag: unknown): Buffer;
  comp(value: Record<string, unknown>): unknown;
  list(value: { type: string; value: unknown[] }): unknown;
  int(value: number): unknown;
  string(value: string): unknown;
};

export type BlueprintFormat = 'litematic' | 'schem' | 'nbt';
export type BlueprintRotation = 0 | 90 | 180 | 270;

export type BlueprintBlock = {
  x: number;
  y: number;
  z: number;
  name: string;
  properties: Record<string, string>;
};

export type BlueprintMaterial = {
  item: string;
  count: number;
};

export type Blueprint = {
  name: string;
  format: BlueprintFormat;
  size: { x: number; y: number; z: number };
  blocks: BlueprintBlock[];
  materials: BlueprintMaterial[];
  blockCount: number;
};

const SKIPPED_AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air', 'structure_void']);
const SKIPPED_FLUID_BLOCKS = new Set(['water', 'lava', 'bubble_column']);
const CARDINAL_CW = ['north', 'east', 'south', 'west'] as const;

export function stripMinecraftNamespace(name: string): string {
  return name.trim().replace(/^minecraft:/u, '');
}

export function parseBlockStateString(raw: string): { name: string; properties: Record<string, string> } {
  const trimmed = raw.trim();
  const bracket = trimmed.indexOf('[');
  if (bracket < 0) {
    return { name: stripMinecraftNamespace(trimmed), properties: {} };
  }
  const name = stripMinecraftNamespace(trimmed.slice(0, bracket));
  const inner = trimmed.endsWith(']') ? trimmed.slice(bracket + 1, -1) : trimmed.slice(bracket + 1);
  const properties: Record<string, string> = {};
  for (const part of inner.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    properties[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return { name, properties };
}

function nbtPropertiesToRecord(propsNode: unknown): Record<string, string> {
  if (!propsNode || typeof propsNode !== 'object') return {};
  const simplified = 'type' in propsNode && 'value' in propsNode ? nbt.simplify(propsNode) : propsNode;
  if (!simplified || typeof simplified !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(simplified as Record<string, unknown>)) {
    if (val !== undefined && val !== null) out[key] = String(val);
  }
  return out;
}

function toUnsignedBigInt64(longObj: unknown): bigint {
  if (typeof longObj === 'bigint') return BigInt.asUintN(64, longObj);
  if (Array.isArray(longObj) && longObj.length >= 2) {
    const hi = BigInt(Number(longObj[0]) >>> 0);
    const lo = BigInt(Number(longObj[1]) >>> 0);
    return (hi << 32n) | lo;
  }
  if (longObj && typeof longObj === 'object' && 'high' in longObj && 'low' in longObj) {
    const obj = longObj as { high: number; low: number };
    const hi = BigInt(obj.high >>> 0);
    const lo = BigInt(obj.low >>> 0);
    return (hi << 32n) | lo;
  }
  return BigInt.asUintN(64, BigInt(Number(longObj ?? 0)));
}

/**
 * Map a target block state in a blueprint to the inventory item needed to place it.
 * Returns null for non-placeable fluids and upper/head halves placed automatically with the main block.
 */
export function blockToRequiredItem(block: Pick<BlueprintBlock, 'name' | 'properties'>): BlueprintMaterial | null {
  const name = stripMinecraftNamespace(block.name);
  if (!name || SKIPPED_AIR_BLOCKS.has(name) || SKIPPED_FLUID_BLOCKS.has(name)) return null;

  const props = block.properties ?? {};
  if (name.endsWith('_door') && props.half === 'upper') return null;
  if (name.endsWith('_bed') && props.part === 'head') return null;
  if (
    props.half === 'upper'
    && !name.endsWith('_stairs')
    && !name.endsWith('_trapdoor')
    && !name.endsWith('_slab')
  ) {
    return null;
  }

  if (name.endsWith('_slab') && props.type === 'double') {
    return { item: name, count: 2 };
  }
  if (name === 'wall_torch') return { item: 'torch', count: 1 };
  if (name === 'soul_wall_torch') return { item: 'soul_torch', count: 1 };
  if (name === 'redstone_wall_torch') return { item: 'redstone_torch', count: 1 };
  if (name === 'redstone_wire') return { item: 'redstone', count: 1 };
  if (name.endsWith('_wall_sign')) {
    return { item: `${name.slice(0, -'_wall_sign'.length)}_sign`, count: 1 };
  }
  if (name.endsWith('_wall_hanging_sign')) {
    return { item: `${name.slice(0, -'_wall_hanging_sign'.length)}_hanging_sign`, count: 1 };
  }
  if (name.endsWith('_wall_banner')) {
    return { item: `${name.slice(0, -'_wall_banner'.length)}_banner`, count: 1 };
  }
  return { item: name, count: 1 };
}

export function summarizeMaterials(blocks: readonly BlueprintBlock[]): BlueprintMaterial[] {
  const counts = new Map<string, number>();
  for (const block of blocks) {
    const req = blockToRequiredItem(block);
    if (!req) continue;
    counts.set(req.item, (counts.get(req.item) ?? 0) + req.count);
  }
  return [...counts.entries()]
    .map(([item, count]) => ({ item, count }))
    .sort((a, b) => b.count - a.count || a.item.localeCompare(b.item));
}

function normalizeBlocks(rawBlocks: BlueprintBlock[], bounds?: Blueprint['size']): Pick<Blueprint, 'blocks' | 'size'> {
  if (rawBlocks.length === 0) {
    return { blocks: [], size: { x: 0, y: 0, z: 0 } };
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const b of rawBlocks) {
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.z < minZ) minZ = b.z;
    if (b.x > maxX) maxX = b.x;
    if (b.y > maxY) maxY = b.y;
    if (b.z > maxZ) maxZ = b.z;
  }
  if (bounds && minX >= 0 && minY >= 0 && minZ >= 0 && maxX < bounds.x && maxY < bounds.y && maxZ < bounds.z) {
    minX = minY = minZ = 0;
    maxX = bounds.x - 1;
    maxY = bounds.y - 1;
    maxZ = bounds.z - 1;
  }
  const dedup = new Map<string, BlueprintBlock>();
  for (const b of rawBlocks) {
    const x = b.x - minX;
    const y = b.y - minY;
    const z = b.z - minZ;
    dedup.set(`${x},${y},${z}`, { x, y, z, name: b.name, properties: b.properties });
  }
  const blocks = [...dedup.values()].sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
  return {
    blocks,
    size: { x: maxX - minX + 1, y: maxY - minY + 1, z: maxZ - minZ + 1 },
  };
}

function rotateFacing(value: string, stepsCw: number): string {
  const idx = CARDINAL_CW.indexOf(value as (typeof CARDINAL_CW)[number]);
  if (idx < 0) return value;
  return CARDINAL_CW[(idx + stepsCw) % 4]!;
}

function rotateProperties(properties: Record<string, string>, stepsCw: number): Record<string, string> {
  if (stepsCw === 0) return { ...properties };
  const next: Record<string, string> = { ...properties };
  if (typeof next.facing === 'string') {
    next.facing = rotateFacing(next.facing, stepsCw);
  }
  if (next.axis === 'x' || next.axis === 'z') {
    if (stepsCw % 2 === 1) next.axis = next.axis === 'x' ? 'z' : 'x';
  }
  if (typeof next.rotation === 'string' && /^\d+$/.test(next.rotation)) {
    const rot = Number.parseInt(next.rotation, 10);
    if (Number.isInteger(rot) && rot >= 0 && rot < 16) {
      next.rotation = String((rot + stepsCw * 4) % 16);
    }
  }
  return next;
}

/** Rotate a parsed blueprint clockwise around the vertical Y axis and normalize min corner back to (0,0,0). */
export function rotateBlueprint(blueprint: Blueprint, rotation: BlueprintRotation): Blueprint {
  if (rotation === 0 || blueprint.blocks.length === 0) {
    return {
      ...blueprint,
      blocks: blueprint.blocks.map(b => ({ ...b, properties: { ...b.properties } })),
      materials: blueprint.materials.map(m => ({ ...m })),
    };
  }
  const stepsCw = rotation / 90;
  const maxX = Math.max(0, blueprint.size.x - 1);
  const maxZ = Math.max(0, blueprint.size.z - 1);
  const rotated = blueprint.blocks.map(b => {
    let x = b.x;
    let z = b.z;
    if (rotation === 90) {
      x = maxZ - b.z;
      z = b.x;
    } else if (rotation === 180) {
      x = maxX - b.x;
      z = maxZ - b.z;
    } else if (rotation === 270) {
      x = b.z;
      z = maxX - b.x;
    }
    return {
      x,
      y: b.y,
      z,
      name: b.name,
      properties: rotateProperties(b.properties, stepsCw),
    };
  });
  const normalized = normalizeBlocks(rotated, stepsCw % 2
    ? { x: blueprint.size.z, y: blueprint.size.y, z: blueprint.size.x }
    : blueprint.size);
  return {
    name: blueprint.name,
    format: blueprint.format,
    size: normalized.size,
    blocks: normalized.blocks,
    materials: summarizeMaterials(normalized.blocks),
    blockCount: normalized.blocks.length,
  };
}

function parseLitematicRoot(root: Record<string, any>, fallbackName: string): Blueprint {
  const metaName = typeof root.Metadata?.value?.Name?.value === 'string'
    ? root.Metadata.value.Name.value.trim()
    : '';
  const regions = root.Regions?.value as Record<string, any> | undefined;
  if (!regions || typeof regions !== 'object') {
    throw new Error('INVALID_LITEMATIC: missing Regions');
  }

  const rawBlocks: BlueprintBlock[] = [];
  for (const region of Object.values(regions)) {
    const rv = region?.value ?? region;
    const posX = Number(rv?.Position?.value?.x?.value ?? 0);
    const posY = Number(rv?.Position?.value?.y?.value ?? 0);
    const posZ = Number(rv?.Position?.value?.z?.value ?? 0);
    const rawSizeX = Number(rv?.Size?.value?.x?.value ?? 0);
    const rawSizeY = Number(rv?.Size?.value?.y?.value ?? 0);
    const rawSizeZ = Number(rv?.Size?.value?.z?.value ?? 0);
    const sizeX = Math.abs(rawSizeX);
    const sizeY = Math.abs(rawSizeY);
    const sizeZ = Math.abs(rawSizeZ);
    if (sizeX <= 0 || sizeY <= 0 || sizeZ <= 0) continue;

    // Negative region sizes expand toward negative coordinates from Position.
    const baseX = rawSizeX < 0 ? posX + rawSizeX + 1 : posX;
    const baseY = rawSizeY < 0 ? posY + rawSizeY + 1 : posY;
    const baseZ = rawSizeZ < 0 ? posZ + rawSizeZ + 1 : posZ;

    const rawPalette = (rv?.BlockStatePalette?.value?.value ?? []) as Array<Record<string, any>>;
    const palette = rawPalette.map(entry => ({
      name: stripMinecraftNamespace(String(entry?.Name?.value ?? 'air')),
      properties: nbtPropertiesToRecord(entry?.Properties),
    }));
    if (palette.length === 0) continue;

    const longArray = (rv?.BlockStates?.value ?? []) as unknown[];
    const bitsPerBlock = Math.max(2, Math.ceil(Math.log2(palette.length)));
    const mask = (1n << BigInt(bitsPerBlock)) - 1n;
    const longs = longArray.map(toUnsignedBigInt64);

    let blockIndex = 0;
    for (let y = 0; y < sizeY; y++) {
      for (let z = 0; z < sizeZ; z++) {
        for (let x = 0; x < sizeX; x++) {
          const bitOffset = BigInt(blockIndex) * BigInt(bitsPerBlock);
          const longIndex = Number(bitOffset / 64n);
          const bitRemainder = Number(bitOffset % 64n);
          let val = 0n;
          if (longIndex < longs.length) {
            val = (longs[longIndex]! >> BigInt(bitRemainder)) & mask;
            const excessBits = bitRemainder + bitsPerBlock - 64;
            if (excessBits > 0 && longIndex + 1 < longs.length) {
              const highPart = longs[longIndex + 1]! & ((1n << BigInt(excessBits)) - 1n);
              val |= highPart << BigInt(bitsPerBlock - excessBits);
            }
          }
          const state = palette[Number(val)];
          if (state && !SKIPPED_AIR_BLOCKS.has(state.name)) {
            rawBlocks.push({
              x: baseX + x,
              y: baseY + y,
              z: baseZ + z,
              name: state.name,
              properties: state.properties,
            });
          }
          blockIndex++;
        }
      }
    }
  }

  const normalized = normalizeBlocks(rawBlocks);
  return {
    name: metaName || fallbackName,
    format: 'litematic',
    size: normalized.size,
    blocks: normalized.blocks,
    materials: summarizeMaterials(normalized.blocks),
    blockCount: normalized.blocks.length,
  };
}

function decodeVarintBlockData(rawBytes: number[], expectedCount: number): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < rawBytes.length && out.length < expectedCount) {
    let value = 0;
    let shift = 0;
    while (i < rawBytes.length) {
      const byte = rawBytes[i++]! & 0xff;
      value |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7;
      if (shift > 35) throw new Error('INVALID_SCHEM_VARINT');
    }
    out.push(value);
  }
  return out;
}

function parseSchemRoot(root: Record<string, any>, fallbackName: string): Blueprint {
  // Sponge v3 wraps fields inside root.Schematic.value; Sponge v2 places them directly at root.
  const container = root.Schematic?.value && typeof root.Schematic.value === 'object'
    ? (root.Schematic.value as Record<string, any>)
    : root;

  const width = Number(container.Width?.value ?? 0);
  const height = Number(container.Height?.value ?? 0);
  const length = Number(container.Length?.value ?? 0);
  if (width <= 0 || height <= 0 || length <= 0) {
    throw new Error('INVALID_SCHEM: invalid dimensions');
  }

  const blocksHolder = container.Blocks?.value && typeof container.Blocks.value === 'object'
    ? (container.Blocks.value as Record<string, any>)
    : container;
  const paletteCompound = (blocksHolder.Palette?.value ?? {}) as Record<string, any>;
  const dataArray = (blocksHolder.BlockData?.value ?? blocksHolder.Data?.value ?? []) as number[];

  const palette = new Map<number, { name: string; properties: Record<string, string> }>();
  for (const [stateStr, idxTag] of Object.entries(paletteCompound)) {
    const id = Number(idxTag?.value ?? idxTag);
    if (Number.isInteger(id)) {
      palette.set(id, parseBlockStateString(stateStr));
    }
  }

  const expected = width * height * length;
  const ids = decodeVarintBlockData(dataArray, expected);
  const rawBlocks: BlueprintBlock[] = [];
  let idx = 0;
  for (let y = 0; y < height; y++) {
    for (let z = 0; z < length; z++) {
      for (let x = 0; x < width; x++) {
        const stateId = ids[idx++] ?? 0;
        const state = palette.get(stateId);
        if (state && !SKIPPED_AIR_BLOCKS.has(state.name)) {
          rawBlocks.push({
            x,
            y,
            z,
            name: state.name,
            properties: state.properties,
          });
        }
      }
    }
  }

  const normalized = normalizeBlocks(rawBlocks);
  const metaName = typeof container.Metadata?.value?.Name?.value === 'string'
    ? container.Metadata.value.Name.value.trim()
    : '';
  return {
    name: metaName || fallbackName,
    format: 'schem',
    size: normalized.size,
    blocks: normalized.blocks,
    materials: summarizeMaterials(normalized.blocks),
    blockCount: normalized.blocks.length,
  };
}

/** Java 1.21.1 structure. SIMName is optional metadata ignored by vanilla. */
export function serializeBlueprintToVanillaNbt(blueprint: Blueprint): Buffer {
  const palette: Record<string, unknown>[] = [];
  const indices = new Map<string, number>();
  const point = ({ x, y, z }: Blueprint['size']) => nbt.list({ type: 'int', value: [x, y, z] });
  const blocks = blueprint.blocks.map(block => {
    const entries = Object.entries(block.properties).sort(([a], [b]) => a.localeCompare(b));
    const key = JSON.stringify([block.name, entries]);
    let state = indices.get(key);
    if (state === undefined) {
      state = palette.length;
      indices.set(key, state);
      palette.push({
        Name: nbt.string(block.name.includes(':') ? block.name : 'minecraft:' + block.name),
        ...(entries.length ? { Properties: nbt.comp(Object.fromEntries(entries.map(([k, v]) => [k, nbt.string(v)]))) } : {}),
      });
    }
    return { pos: point(block), state: nbt.int(state) };
  });
  return gzipSync(nbt.writeUncompressed(nbt.comp({
    DataVersion: nbt.int(3955),
    SIMName: nbt.string(blueprint.name),
    size: point(blueprint.size),
    palette: nbt.list({ type: 'compound', value: palette }),
    blocks: nbt.list({ type: 'compound', value: blocks }),
    entities: nbt.list({ type: 'compound', value: [] }),
  })));
}

function parseStructureNbtRoot(root: Record<string, any>, fallbackName: string): Blueprint {
  const rawPalette = (root.palette?.value?.value ?? []) as Array<Record<string, any>>;
  const palette = rawPalette.map(entry => ({
    name: stripMinecraftNamespace(String(entry?.Name?.value ?? 'air')),
    properties: nbtPropertiesToRecord(entry?.Properties),
  }));
  const rawBlockList = (root.blocks?.value?.value ?? []) as Array<Record<string, any>>;
  const rawBlocks: BlueprintBlock[] = [];

  for (const entry of rawBlockList) {
    const stateIdx = Number(entry?.state?.value ?? -1);
    const posArr = (entry?.pos?.value?.value ?? []) as Array<{ value?: number } | number>;
    if (posArr.length < 3 || stateIdx < 0 || stateIdx >= palette.length) continue;
    const x = Number(typeof posArr[0] === 'object' ? posArr[0]?.value : posArr[0]);
    const y = Number(typeof posArr[1] === 'object' ? posArr[1]?.value : posArr[1]);
    const z = Number(typeof posArr[2] === 'object' ? posArr[2]?.value : posArr[2]);
    const state = palette[stateIdx]!;
    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z)) continue;
    if (SKIPPED_AIR_BLOCKS.has(state.name)) continue;
    rawBlocks.push({
      x,
      y,
      z,
      name: state.name,
      properties: state.properties,
    });
  }

  const dims = root.size?.value?.value;
  const bounds = Array.isArray(dims) && dims.length === 3 && dims.every(Number.isSafeInteger)
    ? { x: dims[0], y: dims[1], z: dims[2] } : undefined;
  const normalized = normalizeBlocks(rawBlocks, bounds);
  return {
    name: fallbackName,
    format: 'nbt',
    size: normalized.size,
    blocks: normalized.blocks,
    materials: summarizeMaterials(normalized.blocks),
    blockCount: normalized.blocks.length,
  };
}

/** Parse a raw or gzipped `.litematic`, Sponge `.schem`, or vanilla structure `.nbt` buffer. */
export async function parseBlueprint(
  buffer: Buffer,
  options: { name?: string; filename?: string } = {},
): Promise<Blueprint> {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    throw new Error('INVALID_BLUEPRINT: buffer is empty or too short');
  }
  const uncompressed = buffer[0] === 0x1f && buffer[1] === 0x8b ? gunzipSync(buffer) : buffer;
  let parsed: { value: Record<string, any> };
  try {
    ({ parsed } = await nbt.parse(uncompressed));
  } catch (err) {
    throw new Error(`INVALID_BLUEPRINT: ${err instanceof Error ? err.message : String(err)}`);
  }
  const root = (parsed?.value ?? {}) as Record<string, any>;
  const fallbackName = options.name?.trim()
    || options.filename?.replace(/\.(?:litematic|schem|nbt)$/iu, '').trim()
    || 'blueprint';

  if (root.Regions) {
    return parseLitematicRoot(root, fallbackName);
  }
  if (root.Schematic || (root.Width && root.Height && root.Length && (root.BlockData || root.Palette))) {
    return parseSchemRoot(root, fallbackName);
  }
  if (root.palette && root.blocks) {
    const embedded = root.SIMName?.type === 'string' ? root.SIMName.value : undefined;
    return parseStructureNbtRoot(root, options.name?.trim() || embedded || fallbackName);
  }
  throw new Error('UNSUPPORTED_BLUEPRINT_FORMAT: expected .litematic, .schem, or vanilla structure .nbt');
}
