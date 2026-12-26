import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

export type Point = { x: number; y: number; z: number };

export type ScanSurroundingsOptions = {
  radius?: number;
  verticalDown?: number;
  verticalUp?: number;
  maxStructures?: number;
  focus?: 'all' | 'structures' | 'terrain';
};

export type StructureKindHint =
  | 'building_or_house'
  | 'shelter_or_enclosed_structure'
  | 'tower_or_pillar'
  | 'bridge_or_dock'
  | 'wall_or_fence'
  | 'platform_or_foundation'
  | 'farm_plot'
  | 'road_or_path'
  | 'workstation_area'
  | 'custom_structure';

export type StructureSummary = {
  id: string;
  direction: string;
  distance: number;
  kindHint: StructureKindHint;
  blockCount: number;
  size: { width: number; height: number; depth: number };
  bounds: { min: Point; max: Point };
  center: Point;
  nearestPoint: Point;
  features: {
    hasRoofOrEnclosure: boolean;
    hasDoors: boolean;
    hasWindows: boolean;
    hasBeds: boolean;
    hasLighting: boolean;
    hasWorkstations: boolean;
    hasStorage: boolean;
    hasFarm: boolean;
    hasRedstone: boolean;
  };
  materials: Array<{ name: string; count: number }>;
  entrances: Array<{ name: string; position: Point }>;
  facilities: Array<{ name: string; position: Point }>;
};

export type SurroundingsSummary = {
  scope: 'loaded_client_chunks';
  completeWorldSearch: false;
  origin: Point;
  radius: number;
  verticalRange: { down: number; up: number };
  loadedRatio: number;
  structures: StructureSummary[];
  structuresTruncated: boolean;
  standaloneFacilities: Array<{ name: string; direction: string; distance: number; position: Point }>;
  terrain: {
    dominantSurface: Array<{ name: string; count: number }>;
    trees: Array<{ type: string; count: number; nearestDirection: string; nearestDistance: number }>;
    exposedStoneAndOres: Array<{ name: string; count: number; nearestDirection: string; nearestDistance: number }>;
    water: { present: boolean; nearestDirection?: string; nearestDistance?: number };
    lava: { present: boolean; nearestDirection?: string; nearestDistance?: number };
  };
};

export type SurroundingsBlockCategory =
  | 'air'
  | 'access'
  | 'facility'
  | 'furniture'
  | 'lighting'
  | 'window'
  | 'agriculture'
  | 'path'
  | 'enclosure'
  | 'redstone'
  | 'structural'
  | 'log'
  | 'leaves'
  | 'water'
  | 'lava'
  | 'ore'
  | 'stone'
  | 'natural';

const AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air']);
const WATER_BLOCKS = new Set(['water', 'flowing_water', 'bubble_column']);
const LAVA_BLOCKS = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire']);
const ACCESS_EXACT = new Set(['ladder', 'scaffolding']);
const STORAGE_BLOCKS = new Set(['chest', 'trapped_chest', 'barrel', 'ender_chest', 'hopper', 'dispenser', 'dropper']);
const WORKSTATION_BLOCKS = new Set([
  'crafting_table', 'furnace', 'blast_furnace', 'smoker',
  'anvil', 'chipped_anvil', 'damaged_anvil',
  'enchanting_table', 'brewing_stand', 'grindstone', 'smithing_table',
  'stonecutter', 'cartography_table', 'fletching_table', 'loom',
  'composter', 'cauldron', 'water_cauldron', 'lava_cauldron', 'powder_snow_cauldron',
  'lectern', 'bell', 'beacon', 'respawn_anchor', 'lodestone', 'crafter',
]);
const FURNITURE_EXACT = new Set([
  'bookshelf', 'chiseled_bookshelf', 'flower_pot', 'jukebox', 'note_block', 'decorated_pot',
]);
const LIGHTING_EXACT = new Set([
  'torch', 'wall_torch', 'soul_torch', 'soul_wall_torch', 'redstone_torch', 'redstone_wall_torch',
  'lantern', 'soul_lantern', 'campfire', 'soul_campfire', 'glowstone', 'sea_lantern',
  'shroomlight', 'jack_o_lantern', 'redstone_lamp', 'end_rod',
  'ochre_froglight', 'verdant_froglight', 'pearlescent_froglight',
]);
const WINDOW_EXACT = new Set(['glass', 'glass_pane', 'tinted_glass', 'iron_bars']);
const AGRICULTURE_EXACT = new Set([
  'farmland', 'hay_block', 'wheat', 'carrots', 'potatoes', 'beetroots',
  'melon_stem', 'pumpkin_stem', 'attached_melon_stem', 'attached_pumpkin_stem',
  'nether_wart', 'torchflower_crop', 'pitcher_crop',
]);
const REDSTONE_EXACT = new Set([
  'lever', 'piston', 'sticky_piston', 'observer', 'repeater', 'comparator',
  'redstone_wire', 'redstone_block', 'rail', 'powered_rail', 'detector_rail',
  'activator_rail', 'tripwire_hook', 'target', 'daylight_detector',
  'sculk_sensor', 'calibrated_sculk_sensor',
]);
const STRUCTURAL_EXACT = new Set([
  'cobblestone', 'mossy_cobblestone', 'cobbled_deepslate', 'bricks', 'stone_bricks',
  'mossy_stone_bricks', 'cracked_stone_bricks', 'chiseled_stone_bricks', 'mud_bricks',
  'nether_bricks', 'red_nether_bricks', 'cracked_nether_bricks', 'chiseled_nether_bricks',
  'prismarine_bricks', 'dark_prismarine', 'prismarine', 'end_stone_bricks', 'deepslate_bricks',
  'deepslate_tiles', 'polished_deepslate', 'quartz_block', 'quartz_pillar', 'quartz_bricks',
  'smooth_quartz', 'chiseled_quartz_block', 'copper_block', 'iron_block', 'gold_block',
  'emerald_block', 'diamond_block', 'netherite_block', 'lapis_block', 'coal_block',
  'obsidian', 'crying_obsidian', 'packed_mud', 'bamboo_mosaic', 'bamboo_block', 'tnt',
  'bone_block', 'sponge', 'wet_sponge',
]);
const NATURAL_STONE_EXACT = new Set([
  'stone', 'deepslate', 'granite', 'diorite', 'andesite', 'tuff', 'calcite',
  'dripstone_block', 'sandstone', 'red_sandstone', 'netherrack', 'basalt', 'blackstone', 'end_stone',
]);
const SURFACE_IGNORE = new Set([
  'air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern',
  'dead_bush', 'vine', 'glow_lichen', 'dandelion', 'poppy', 'oxeye_daisy', 'cornflower',
  'azure_bluet', 'allium', 'blue_orchid', 'brown_mushroom', 'red_mushroom',
]);

export function classifySurroundingsBlock(name: string): SurroundingsBlockCategory {
  if (AIR_BLOCKS.has(name)) return 'air';
  if (WATER_BLOCKS.has(name)) return 'water';
  if (LAVA_BLOCKS.has(name)) return 'lava';
  if (name === 'dirt_path') return 'path';
  if (ACCESS_EXACT.has(name) || name.endsWith('_door') || name.endsWith('_trapdoor') || name.endsWith('_fence_gate')) {
    return 'access';
  }
  if (STORAGE_BLOCKS.has(name) || WORKSTATION_BLOCKS.has(name) || name.endsWith('_shulker_box')) {
    return 'facility';
  }
  if (LIGHTING_EXACT.has(name) || name.endsWith('_candle')) return 'lighting';
  if (WINDOW_EXACT.has(name) || name.endsWith('_stained_glass') || name.endsWith('_stained_glass_pane')) {
    return 'window';
  }
  if (
    FURNITURE_EXACT.has(name)
    || name.endsWith('_bed')
    || (name.endsWith('_carpet') && name !== 'moss_carpet')
    || name.endsWith('_banner')
    || name.endsWith('_sign')
    || name.endsWith('_head')
    || name.endsWith('_skull')
  ) {
    return 'furniture';
  }
  if (AGRICULTURE_EXACT.has(name)) return 'agriculture';
  if (REDSTONE_EXACT.has(name) || name.endsWith('_button') || name.endsWith('_pressure_plate')) return 'redstone';
  if (name.endsWith('_fence') || name.endsWith('_wall')) return 'enclosure';
  if (
    STRUCTURAL_EXACT.has(name)
    || name.endsWith('_planks')
    || name.endsWith('_stairs')
    || name.endsWith('_slab')
    || name.startsWith('stripped_')
    || name.startsWith('polished_')
    || name.startsWith('chiseled_')
    || name.startsWith('cut_')
    || name.startsWith('smooth_')
    || name.startsWith('cracked_')
    || name.startsWith('purpur_')
    || name.endsWith('_bricks')
    || name.endsWith('_tiles')
    || name.endsWith('_wool')
    || name.endsWith('_concrete')
    || name.endsWith('_terracotta')
    || name.endsWith('_copper')
    || name.endsWith('_copper_bulb')
    || name.endsWith('_copper_grate')
  ) {
    return 'structural';
  }
  if (name.endsWith('_leaves')) return 'leaves';
  if (name.endsWith('_log') || name.endsWith('_wood') || name.endsWith('_stem') || name.endsWith('_hyphae')) {
    return 'log';
  }
  if (name.endsWith('_ore') || name === 'ancient_debris') return 'ore';
  if (NATURAL_STONE_EXACT.has(name)) return 'stone';
  return 'natural';
}

export function compassDirection(dx: number, dz: number): string {
  if (Math.hypot(dx, dz) < 1.5) return '身旁';
  // MC coords: +X=East, -X=West, +Z=South, -Z=North
  const angle = Math.atan2(dz, dx) * (180 / Math.PI);
  const normalized = (angle + 360) % 360;
  const dirs = ['东', '东南', '南', '西南', '西', '西北', '北', '东北'] as const;
  return dirs[Math.round(normalized / 45) % 8]!;
}

type ScannedBlock = {
  x: number;
  y: number;
  z: number;
  name: string;
  category: SurroundingsBlockCategory;
};

const ORTHO: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];

const blockKey = (x: number, y: number, z: number) => `${x},${y},${z}`;
const bucketKey = (x: number, y: number, z: number) => `${x >> 1},${y >> 1},${z >> 1}`;

function clusterBlocks(blocks: ScannedBlock[], maxGap = 2): ScannedBlock[][] {
  if (!blocks.length) return [];
  const buckets = new Map<string, number[]>();
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    const bk = bucketKey(b.x, b.y, b.z);
    const list = buckets.get(bk);
    if (list) list.push(i);
    else buckets.set(bk, [i]);
  }
  const visited = new Uint8Array(blocks.length);
  const clusters: ScannedBlock[][] = [];
  const queue: number[] = [];

  for (let i = 0; i < blocks.length; i++) {
    if (visited[i]) continue;
    visited[i] = 1;
    queue.length = 0;
    queue.push(i);
    let head = 0;
    const cluster: ScannedBlock[] = [];
    while (head < queue.length) {
      const idx = queue[head++]!;
      const cur = blocks[idx]!;
      cluster.push(cur);
      const bx = cur.x >> 1;
      const by = cur.y >> 1;
      const bz = cur.z >> 1;
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          for (let oz = -1; oz <= 1; oz++) {
            const neighbors = buckets.get(`${bx + ox},${by + oy},${bz + oz}`);
            if (!neighbors) continue;
            for (const ni of neighbors) {
              if (visited[ni]) continue;
              const nb = blocks[ni]!;
              if (
                Math.abs(nb.x - cur.x) <= maxGap
                && Math.abs(nb.y - cur.y) <= maxGap
                && Math.abs(nb.z - cur.z) <= maxGap
              ) {
                visited[ni] = 1;
                queue.push(ni);
              }
            }
          }
        }
      }
    }
    clusters.push(cluster);
  }
  return clusters;
}

const isStandaloneNotable = (b: ScannedBlock): boolean =>
  b.category === 'facility' || b.name.endsWith('_bed') || b.name.endsWith('_door');

/** Scan loaded blocks around the bot and cluster man-made structures + terrain cues. */
export function scanSurroundings(bot: Bot, options: ScanSurroundingsOptions = {}): SurroundingsSummary | null {
  const pos = bot.entity?.position;
  if (!pos || typeof bot.blockAt !== 'function') return null;

  const radius = Math.max(4, Math.min(32, Math.floor(options.radius ?? 16)));
  const verticalDown = Math.max(1, Math.min(16, Math.floor(options.verticalDown ?? 5)));
  const verticalUp = Math.max(2, Math.min(24, Math.floor(options.verticalUp ?? 12)));
  const maxStructures = Math.max(1, Math.min(12, Math.floor(options.maxStructures ?? 6)));
  const focus = options.focus ?? 'all';

  const ox = Math.floor(pos.x);
  const oy = Math.floor(pos.y);
  const oz = Math.floor(pos.z);
  const rSq = radius * radius;
  const minY = oy - verticalDown;
  const maxY = oy + verticalUp;

  // Step=1 up to radius 20; if volume > 48k voxels, stride outer ring (>16) by 2.
  const estVolume = Math.PI * rSq * (maxY - minY + 1);
  const outerStep = estVolume > 48_000 ? 2 : 1;

  const cursor = new Vec3(0, 0, 0);
  const rawBlockAt = (x: number, y: number, z: number): string | null => {
    cursor.set(x, y, z);
    try {
      const b = (bot.blockAt as (p: Vec3, extraInfos?: boolean) => { name?: string } | null)(cursor, false);
      return typeof b?.name === 'string' ? b.name : null;
    } catch {
      return null;
    }
  };

  let sampled = 0;
  let loaded = 0;

  const archMap = new Map<string, ScannedBlock>();
  const logBlocks: ScannedBlock[] = [];
  const farmBlocks: ScannedBlock[] = [];
  const pathBlocks: ScannedBlock[] = [];

  const surfaceCounts = new Map<string, number>();
  const treeStats = new Map<string, { count: number; bestDist: number; dx: number; dz: number }>();
  const stoneOreStats = new Map<string, { count: number; bestDist: number; dx: number; dz: number }>();
  let nearestWater: { dist: number; dx: number; dz: number } | null = null;
  let nearestLava: { dist: number; dx: number; dz: number } | null = null;

  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      const distSq = dx * dx + dz * dz;
      if (distSq > rSq) continue;
      if (outerStep > 1 && distSq > 256 && ((dx & 1) !== 0 || (dz & 1) !== 0)) continue;
      const x = ox + dx;
      const z = oz + dz;
      const horizDist = Math.sqrt(distSq);
      let prevAir = false;
      let columnSurfaceRecorded = false;

      for (let y = maxY; y >= minY; y--) {
        sampled++;
        const name = rawBlockAt(x, y, z);
        if (name === null) continue;
        loaded++;

        const cat = classifySurroundingsBlock(name);
        if (cat === 'air') {
          prevAir = true;
          continue;
        }

        if (!columnSurfaceRecorded && prevAir && !SURFACE_IGNORE.has(name) && cat !== 'leaves') {
          surfaceCounts.set(name, (surfaceCounts.get(name) ?? 0) + 1);
          columnSurfaceRecorded = true;
        }

        if (cat === 'water') {
          if (!nearestWater || horizDist < nearestWater.dist) nearestWater = { dist: horizDist, dx, dz };
          prevAir = false;
          continue;
        }
        if (cat === 'lava') {
          if (!nearestLava || horizDist < nearestLava.dist) nearestLava = { dist: horizDist, dx, dz };
          prevAir = false;
          continue;
        }
        if (cat === 'leaves') {
          prevAir = false;
          continue;
        }
        if (cat === 'log') {
          logBlocks.push({ x, y, z, name, category: cat });
          prevAir = false;
          continue;
        }
        if (cat === 'ore' || (cat === 'stone' && prevAir)) {
          const entry = stoneOreStats.get(name) ?? { count: 0, bestDist: Infinity, dx, dz };
          entry.count++;
          if (horizDist < entry.bestDist) { entry.bestDist = horizDist; entry.dx = dx; entry.dz = dz; }
          stoneOreStats.set(name, entry);
          prevAir = false;
          continue;
        }
        if (cat === 'natural' || cat === 'stone') {
          prevAir = false;
          continue;
        }

        const item: ScannedBlock = { x, y, z, name, category: cat };
        if (cat === 'agriculture') farmBlocks.push(item);
        else if (cat === 'path') pathBlocks.push(item);
        else archMap.set(blockKey(x, y, z), item);
        prevAir = false;
      }
    }
  }

  // Promote log pillars touching architectural blocks into buildings; keep natural trees in terrain.trees.
  const promotedLogs: ScannedBlock[] = [];
  for (const log of logBlocks) {
    let touchesArch = false;
    for (const [dx, dy, dz] of ORTHO) {
      if (archMap.has(blockKey(log.x + dx, log.y + dy, log.z + dz))) {
        touchesArch = true;
        break;
      }
    }
    if (touchesArch) {
      promotedLogs.push({ ...log, category: 'structural' });
    } else {
      const dx = log.x - ox;
      const dz = log.z - oz;
      const d = Math.hypot(dx, dz);
      const entry = treeStats.get(log.name) ?? { count: 0, bestDist: Infinity, dx, dz };
      entry.count++;
      if (d < entry.bestDist) { entry.bestDist = d; entry.dx = dx; entry.dz = dz; }
      treeStats.set(log.name, entry);
    }
  }
  for (const pl of promotedLogs) archMap.set(blockKey(pl.x, pl.y, pl.z), pl);

  const archBlocks = [...archMap.values()];
  const structures: StructureSummary[] = [];
  const standaloneFacilities: Array<{ name: string; direction: string; distance: number; position: Point }> = [];

  const summarizeCluster = (
    cluster: ScannedBlock[],
    mode: 'arch' | 'farm' | 'path',
  ): StructureSummary => {
    let minX = Infinity, minY2 = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY2 = -Infinity, maxZ = -Infinity;
    let nearestDist = Infinity;
    let nearestPoint: Point = { x: cluster[0]!.x, y: cluster[0]!.y, z: cluster[0]!.z };
    const matCounts = new Map<string, number>();
    const entrances: Array<{ name: string; position: Point; dist: number }> = [];
    const facilities: Array<{ name: string; position: Point; dist: number }> = [];
    const colTopY = new Map<string, number>();
    const colMinY = new Map<string, number>();

    let hasDoors = false;
    let hasWindows = false;
    let hasBeds = false;
    let hasLighting = false;
    let hasWorkstations = false;
    let hasStorage = false;
    const hasFarm = mode === 'farm';
    let hasRedstone = false;
    let enclosureCount = 0;

    for (const b of cluster) {
      if (b.x < minX) minX = b.x;
      if (b.y < minY2) minY2 = b.y;
      if (b.z < minZ) minZ = b.z;
      if (b.x > maxX) maxX = b.x;
      if (b.y > maxY2) maxY2 = b.y;
      if (b.z > maxZ) maxZ = b.z;

      const d = Math.hypot(b.x - ox, b.z - oz);
      if (d < nearestDist) {
        nearestDist = d;
        nearestPoint = { x: b.x, y: b.y, z: b.z };
      }
      matCounts.set(b.name, (matCounts.get(b.name) ?? 0) + 1);
      const ck = `${b.x},${b.z}`;
      colTopY.set(ck, Math.max(colTopY.get(ck) ?? -Infinity, b.y));
      colMinY.set(ck, Math.min(colMinY.get(ck) ?? Infinity, b.y));

      if (b.category === 'access') {
        if (b.name.endsWith('_door') || b.name.endsWith('_fence_gate')) {
          hasDoors = true;
          entrances.push({ name: b.name, position: { x: b.x, y: b.y, z: b.z }, dist: d });
        }
      } else if (b.category === 'window') {
        hasWindows = true;
      } else if (b.category === 'lighting') {
        hasLighting = true;
      } else if (b.category === 'redstone') {
        hasRedstone = true;
      } else if (b.category === 'enclosure') {
        enclosureCount++;
      } else if (b.category === 'facility') {
        if (STORAGE_BLOCKS.has(b.name) || b.name.endsWith('_shulker_box')) hasStorage = true;
        else hasWorkstations = true;
        facilities.push({ name: b.name, position: { x: b.x, y: b.y, z: b.z }, dist: d });
      } else if (b.name.endsWith('_bed')) {
        hasBeds = true;
        facilities.push({ name: b.name, position: { x: b.x, y: b.y, z: b.z }, dist: d });
      }
    }

    const width = maxX - minX + 1;
    const height = maxY2 - minY2 + 1;
    const depth = maxZ - minZ + 1;
    const center: Point = {
      x: Math.round((minX + maxX) / 2),
      y: Math.round((minY2 + maxY2) / 2),
      z: Math.round((minZ + maxZ) / 2),
    };

    let hasRoofOrEnclosure = false;
    let overWater = false;
    if (mode === 'arch') {
      let roofHits = 0;
      let waterHits = 0;
      let checkedCols = 0;
      for (const [ck, topY] of colTopY) {
        if (checkedCols >= 64) break;
        const [sx, sz] = ck.split(',').map(Number) as [number, number];
        checkedCols++;
        if (topY >= minY2 + 2) {
          const under1 = rawBlockAt(sx, topY - 1, sz);
          const under2 = rawBlockAt(sx, topY - 2, sz);
          if (under1 && AIR_BLOCKS.has(under1) && under2 && AIR_BLOCKS.has(under2)) {
            roofHits++;
            if (roofHits >= 2) hasRoofOrEnclosure = true;
          }
        }
        const bottomY = colMinY.get(ck)!;
        const below = rawBlockAt(sx, bottomY - 1, sz);
        if (below && WATER_BLOCKS.has(below)) waterHits++;
      }
      if (waterHits >= 3) overWater = true;
    }

    let kindHint: StructureKindHint = 'custom_structure';
    if (mode === 'farm') {
      kindHint = 'farm_plot';
    } else if (mode === 'path') {
      kindHint = 'road_or_path';
    } else if (hasDoors || hasBeds || (hasRoofOrEnclosure && width >= 4 && depth >= 4 && height >= 4)) {
      kindHint = 'building_or_house';
    } else if (hasRoofOrEnclosure && height >= 3) {
      kindHint = 'shelter_or_enclosed_structure';
    } else if (height >= 7 && height >= Math.max(width, depth) * 1.4) {
      kindHint = 'tower_or_pillar';
    } else if (overWater && height <= 4 && Math.max(width, depth) >= 4) {
      kindHint = 'bridge_or_dock';
    } else if (enclosureCount >= cluster.length * 0.45 && height <= 4) {
      kindHint = 'wall_or_fence';
    } else if (height <= 3 && Math.max(width, depth) >= 4 && !hasRoofOrEnclosure) {
      kindHint = 'platform_or_foundation';
    } else if ((hasWorkstations || hasStorage) && cluster.length <= 8) {
      kindHint = 'workstation_area';
    }

    const uniqueEntrances: Array<{ name: string; position: Point }> = [];
    for (const e of entrances.sort((a, b) => a.dist - b.dist)) {
      if (uniqueEntrances.some(u =>
        Math.abs(u.position.x - e.position.x) <= 1
        && Math.abs(u.position.z - e.position.z) <= 1
        && Math.abs(u.position.y - e.position.y) <= 1)) {
        continue;
      }
      uniqueEntrances.push({ name: e.name, position: e.position });
      if (uniqueEntrances.length >= 3) break;
    }
    const uniqueFacilities: Array<{ name: string; position: Point }> = [];
    for (const f of facilities.sort((a, b) => a.dist - b.dist)) {
      if (uniqueFacilities.some(u =>
        u.name === f.name
        && Math.abs(u.position.x - f.position.x) <= 1
        && Math.abs(u.position.z - f.position.z) <= 1
        && u.position.y === f.position.y)) {
        continue;
      }
      uniqueFacilities.push({ name: f.name, position: f.position });
      if (uniqueFacilities.length >= 4) break;
    }

    const materials = [...matCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([name, count]) => ({ name, count }));

    return {
      id: '',
      direction: compassDirection(center.x - ox, center.z - oz),
      distance: Number(nearestDist.toFixed(1)),
      kindHint,
      blockCount: cluster.length,
      size: { width, height, depth },
      bounds: { min: { x: minX, y: minY2, z: minZ }, max: { x: maxX, y: maxY2, z: maxZ } },
      center,
      nearestPoint,
      features: {
        hasRoofOrEnclosure,
        hasDoors,
        hasWindows,
        hasBeds,
        hasLighting,
        hasWorkstations,
        hasStorage,
        hasFarm,
        hasRedstone,
      },
      materials,
      entrances: uniqueEntrances,
      facilities: uniqueFacilities,
    };
  };

  if (focus !== 'terrain') {
    for (const cluster of clusterBlocks(archBlocks, 2)) {
      const hasNotable = cluster.some(isStandaloneNotable);
      if (cluster.length >= 4 || (cluster.length >= 2 && hasNotable)) {
        structures.push(summarizeCluster(cluster, 'arch'));
      } else {
        for (const b of cluster) {
          if (!isStandaloneNotable(b)) continue;
          const d = Math.hypot(b.x - ox, b.z - oz);
          standaloneFacilities.push({
            name: b.name,
            direction: compassDirection(b.x - ox, b.z - oz),
            distance: Number(d.toFixed(1)),
            position: { x: b.x, y: b.y, z: b.z },
          });
        }
      }
    }
    for (const cluster of clusterBlocks(farmBlocks, 2)) {
      if (cluster.length >= 3) structures.push(summarizeCluster(cluster, 'farm'));
    }
    for (const cluster of clusterBlocks(pathBlocks, 2)) {
      if (cluster.length >= 4) structures.push(summarizeCluster(cluster, 'path'));
    }
  }

  structures.sort((a, b) => a.distance - b.distance || b.blockCount - a.blockCount);
  const structuresTruncated = structures.length > maxStructures;
  const trimmedStructures = structures.slice(0, maxStructures).map((s, idx) => ({ ...s, id: `struct-${idx + 1}` }));

  standaloneFacilities.sort((a, b) => a.distance - b.distance);
  const dedupStandalone: typeof standaloneFacilities = [];
  for (const item of standaloneFacilities) {
    if (dedupStandalone.some(u =>
      u.name === item.name
      && Math.abs(u.position.x - item.position.x) <= 1
      && Math.abs(u.position.z - item.position.z) <= 1
      && Math.abs(u.position.y - item.position.y) <= 1)) {
      continue;
    }
    dedupStandalone.push(item);
    if (dedupStandalone.length >= 8) break;
  }

  const dominantSurface = [...surfaceCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, count]) => ({ name, count }));

  const trees = [...treeStats.entries()]
    .sort((a, b) => a[1].bestDist - b[1].bestDist)
    .slice(0, 5)
    .map(([type, info]) => ({
      type,
      count: info.count,
      nearestDirection: compassDirection(info.dx, info.dz),
      nearestDistance: Number(info.bestDist.toFixed(1)),
    }));

  const exposedStoneAndOres = [...stoneOreStats.entries()]
    .sort((a, b) => a[1].bestDist - b[1].bestDist)
    .slice(0, 6)
    .map(([name, info]) => ({
      name,
      count: info.count,
      nearestDirection: compassDirection(info.dx, info.dz),
      nearestDistance: Number(info.bestDist.toFixed(1)),
    }));

  return {
    scope: 'loaded_client_chunks',
    completeWorldSearch: false,
    origin: { x: ox, y: oy, z: oz },
    radius,
    verticalRange: { down: verticalDown, up: verticalUp },
    loadedRatio: sampled > 0 ? Number((loaded / sampled).toFixed(2)) : 0,
    structures: trimmedStructures,
    structuresTruncated,
    standaloneFacilities: dedupStandalone,
    terrain: {
      dominantSurface: focus === 'structures' ? [] : dominantSurface,
      trees: focus === 'structures' ? [] : trees,
      exposedStoneAndOres: focus === 'structures' ? [] : exposedStoneAndOres,
      water: nearestWater
        ? { present: true, nearestDirection: compassDirection(nearestWater.dx, nearestWater.dz), nearestDistance: Number(nearestWater.dist.toFixed(1)) }
        : { present: false },
      lava: nearestLava
        ? { present: true, nearestDirection: compassDirection(nearestLava.dx, nearestLava.dz), nearestDistance: Number(nearestLava.dist.toFixed(1)) }
        : { present: false },
    },
  };
}
