import { planFromObservation, runtimeKnowledge, type RuntimeKnowledgeOptions, type RuntimeKnowledge } from './modding/runtime-knowledge.js';
import { DEFAULT_TAG_REGISTRY } from './modding/tag-registry.js';
import { isTagSpec, isValidResourceOrTagSpec, shortResourceId } from './modding/resource-id.js';
import { matchesBlockSpec, matchesItemSpec } from './goal-verification.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { querySchema, type Condition } from './schema.js';
import { BotRecipeProvider, evaluateRecipe, planningInventory, specialMaterial } from './recipes.js';
import type { BasicOperation } from './schema.js';
import { expandRequirements } from './requirements.js';
import { ActionError } from './executor.js';
import { ITEM_TAG_GROUPS } from './goal-verification.js';
import { TargetRegistry, type ObservedTarget } from './targets.js';
import { OperationReferences } from './operation-references.js';
import { droppedItem } from './entity-observation.js';
import { operationSchemas } from './basic-operations.js';
import { craftingOptions, resolveRecipeHandle } from './crafting-knowledge.js';
import { ContainerMemory } from './resource-memory.js';
import { scanSurroundings, type SurroundingsSummary } from './surroundings.js';
import { inspectLocalGrid } from './local-scene.js';
import { isFullCubeBlockShape, isNonSuffocatingHeadBlockName } from './navigation/profiles.js';

export type Item = NonNullable<Bot['heldItem']>;
export const plain = (value: unknown): any => value == null ? null : JSON.parse(JSON.stringify(value, (_, v) =>
  typeof v === 'bigint' ? v.toString() : v instanceof Map ? Object.fromEntries(v) : v));
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(plain(value)))).digest('hex');
const read = (fn: () => unknown) => { try { return plain(fn()); } catch { return null; } };
export function extractItemEnchants(
  item: Item | null | undefined,
  registry?: Bot['registry'],
): Array<{ name: string; lvl: number }> {
  if (!item) return [];
  const runtime = item as Item & {
    components?: unknown;
    componentMap?: Map<string, { type?: string; data?: unknown }> | Record<string, { type?: string; data?: unknown }>;
  };
  const enchantmentsById = (registry as { enchantments?: Record<number, { name?: string }> } | undefined)?.enchantments;
  const rawLists: unknown[] = [];

  const pushComponentValue = (value: unknown) => {
    if (!value) return;
    if (Array.isArray(value)) { rawLists.push(value); return; }
    if (typeof value === 'object') {
      const obj = value as { enchantments?: unknown; data?: unknown };
      if (Array.isArray(obj.enchantments)) rawLists.push(obj.enchantments);
      else if (obj.data !== undefined) pushComponentValue(obj.data);
    }
  };

  if (runtime.componentMap instanceof Map) {
    pushComponentValue(runtime.componentMap.get('enchantments'));
    pushComponentValue(runtime.componentMap.get('stored_enchantments'));
  } else if (runtime.componentMap && typeof runtime.componentMap === 'object') {
    const mapObj = runtime.componentMap as Record<string, { type?: string; data?: unknown }>;
    pushComponentValue(mapObj.enchantments);
    pushComponentValue(mapObj.stored_enchantments);
  }

  if (Array.isArray(runtime.components)) {
    for (const entry of runtime.components) {
      if (entry && typeof entry === 'object' && ['enchantments', 'stored_enchantments'].includes(String((entry as { type?: unknown }).type))) {
        pushComponentValue((entry as { data?: unknown }).data);
      }
    }
  }

  try {
    pushComponentValue(item.enchants);
  } catch {
    // Ignore prismarine-item getter errors on mocked or malformed items.
  }

  const seen = new Set<string>();
  const result: Array<{ name: string; lvl: number }> = [];
  for (const list of rawLists) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as { name?: unknown; lvl?: unknown; id?: unknown; level?: unknown };
      let name: string | undefined;
      let lvl: number | undefined;
      if ('name' in obj && obj.name != null && ('lvl' in obj || 'level' in obj)) {
        name = String(obj.name).replace(/^minecraft:/u, '');
        lvl = Number('lvl' in obj ? obj.lvl : obj.level);
      } else if ('id' in obj && obj.id != null && ('level' in obj || 'lvl' in obj)) {
        const numericId = Number(obj.id);
        name = (Number.isFinite(numericId) ? enchantmentsById?.[numericId]?.name : undefined) ?? String(obj.id).replace(/^minecraft:/u, '');
        lvl = Number('level' in obj ? obj.level : obj.lvl);
      }
      if (!name || typeof lvl !== 'number' || !Number.isFinite(lvl) || lvl <= 0) continue;
      const key = `${name}:${lvl}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ name, lvl });
    }
  }
  return result;
}

export function itemDetails(item: Item | null | undefined, registry?: Bot['registry']) {
  if (!item) return null;
  const runtime = item as Item & { components?: unknown; removedComponents?: unknown };
  const extracted = extractItemEnchants(item, registry);
  return { name:item.name, count:item.count, metadata:item.metadata,
    durabilityUsed:read(() => item.durabilityUsed), maxDurability:item.maxDurability ?? null,
    enchants:extracted.length ? extracted : read(() => item.enchants), customName:read(() => item.customName),
    components:read(() => runtime.components), removedComponents:read(() => runtime.removedComponents), nbt:read(() => item.nbt) };
}
export const itemFingerprint = (item: Item) => fingerprint(itemDetails(item));
export const itemIdentity = (item: Item) => fingerprint({ ...itemDetails(item), count:0 });
export type Verification = { value: true | false | 'unknown'; evidence: string; observed: unknown };
const TOOL_SUFFIX = /_(?:pickaxe|axe|shovel|hoe)$/u;
const ARMOR_SUFFIX = /_(?:helmet|chestplate|leggings|boots)$/u;
const WEAPON_NAME = /^(?:bow|crossbow|trident|arrow|spectral_arrow|tipped_arrow)$|_sword$/u;
const EXTRA_TOOLS = new Set(['shears', 'flint_and_steel', 'fishing_rod', 'brush', 'carrot_on_a_stick', 'warped_fungus_on_a_stick']);
export function inventoryFlags(name: string, registry?: Bot['registry']) {
  const block = !!registry?.blocksByName?.[name];
  const armor = ARMOR_SUFFIX.test(name);
  const tool = !armor && (TOOL_SUFFIX.test(name) || EXTRA_TOOLS.has(name));
  const weapon = WEAPON_NAME.test(name);
  return { ...(block ? { block: true } : {}), ...(tool ? { tool: true } : {}), ...(armor ? { armor: true } : {}), ...(weapon ? { weapon: true } : {}) };
}

export type SafeRetreatDirections = { back: boolean; left: boolean; right: boolean; forward: boolean };

export type NearestWaterTarget = {
  x: number;
  y: number;
  z: number;
  distance: number;
  yaw: number;
  needsJump: boolean;
};

export type SafeEscapeSuggestion = {
  yaw: number;
  needsJump: boolean;
  clearSteps: number;
  canSprint: boolean;
  threatName: string | null;
  threatDistance: number | null;
};

export type CombatThreatInfo = {
  nearbyHostileCount: number;
  hasExplosiveOrBoss: boolean;
  creeperClose: boolean;
  bossClose?: boolean;
  swarmClose?: boolean;
  incomingProjectile?: { ref: string; name: string; distance: number } | null;
  ownerThreat?: { ref: string; name: string; distance: number; playerName: string; playerTooClose: boolean } | null;
  loneTarget: {
    ref: string;
    name: string;
    distance: number;
    horizontalDistance: number;
    playerTooClose: boolean;
  } | null;
  nearestMeleeTarget?: {
    ref: string;
    name: string;
    distance: number;
    horizontalDistance: number;
    playerTooClose: boolean;
  } | null;
  nearestEngageTarget?: {
    ref: string;
    name: string;
    distance: number;
    playerTooClose: boolean;
  } | null;
  rangedThreat?: {
    ref: string;
    name: string;
    distance: number;
  } | null;
};

export const HOSTILE_MOB_NAMES = new Set([
  'zombie', 'husk', 'drowned', 'zombie_villager',
  'skeleton', 'stray', 'bogged', 'wither_skeleton',
  'creeper', 'spider', 'cave_spider', 'witch',
  'slime', 'magma_cube', 'phantom',
  'pillager', 'vindicator', 'evoker', 'ravager', 'vex',
  'blaze', 'ghast', 'hoglin', 'zoglin', 'piglin_brute',
  'silverfish', 'endermite', 'guardian', 'elder_guardian',
  'shulker', 'warden', 'breeze', 'wither', 'ender_dragon',
]);

export const SELF_DEFENSE_MOBS = new Set([
  'zombie', 'husk', 'drowned', 'zombie_villager',
  'skeleton', 'stray', 'bogged',
  'spider', 'cave_spider', 'silverfish', 'endermite',
  'slime', 'pillager', 'phantom', 'magma_cube', 'vex', 'breeze',
]);

const ENGAGE_DEFENSE_MOBS = new Set([
  ...SELF_DEFENSE_MOBS,
  'wither_skeleton', 'blaze', 'witch', 'vindicator', 'piglin', 'hoglin', 'zoglin',
]);

const EXPLOSIVE_OR_BOSS_MOBS = new Set([
  'creeper', 'warden', 'ravager', 'vindicator', 'evoker',
  'piglin_brute', 'wither', 'ender_dragon', 'elder_guardian', 'blaze', 'ghast',
]);

const PROJECTILE_NAMES = new Set([
  'arrow', 'spectral_arrow', 'trident', 'fireball', 'small_fireball', 'wind_charge',
  'breeze_wind_charge', 'shulker_bullet', 'llama_spit',
]);

const RANGED_THREAT_MOBS = new Set(['skeleton', 'stray', 'bogged', 'pillager', 'blaze', 'ghast', 'witch', 'breeze']);

type RayPoint = { x: number; y: number; z: number };
export type PlayerLookTarget = {
  kind: 'entity' | 'block'; name: string; entityKind?: string; position: RayPoint;
  distance: number; face?: string;
};
const axes = ['x', 'y', 'z'] as const;
const entryFaces = { x: ['west', 'east'], y: ['down', 'up'], z: ['north', 'south'] };

// Slab intersection in blocks, including narrow dropped items and partial collision shapes.
function rayBox(origin: RayPoint, dir: RayPoint, min: RayPoint, max: RayPoint, limit: number) {
  let near = 0, far = limit, face: string | undefined;
  for (const k of axes) {
    if (!dir[k]) {
      if (origin[k] < min[k] || origin[k] > max[k]) return;
      continue;
    }
    const a = (min[k] - origin[k]) / dir[k], b = (max[k] - origin[k]) / dir[k];
    if (Math.min(a, b) >= near) {
      near = Math.min(a, b);
      face = entryFaces[k][dir[k] > 0 ? 0 : 1];
    }
    far = Math.min(far, Math.max(a, b));
    if (far < near) return;
  }
  return { distance: near, face };
}

/** Local only. Traverse each crossed voxel exactly once, stopping at the first unknown cell. */
export function computePlayerLookTarget(bot: Bot, player: Bot['entity'], maxDistance = 10): PlayerLookTarget | undefined {
  if (!player?.position || player.isValid === false || !Number.isFinite(maxDistance) || maxDistance <= 0) return;
  const { position: p, yaw, pitch } = player;
  if (![p.x, p.y, p.z, yaw, pitch].every(Number.isFinite)) return;
  const crouching = (player as typeof player & { crouching?: boolean }).crouching
    ?? Boolean(Number(player.metadata?.[0]) & 2);
  const origin = { x: p.x, y: p.y + (crouching ? 1.27 : 1.62), z: p.z };
  // Inverse of computeLookAngles: yaw 0 faces -Z, positive pitch looks up.
  const dir = { x: -Math.sin(yaw) * Math.cos(pitch), y: Math.sin(pitch), z: -Math.cos(yaw) * Math.cos(pitch) };
  for (const k of axes) if (Math.abs(dir[k]) < 1e-12) dir[k] = 0;
  let limit = Math.min(10, maxDistance);
  let entityHit: PlayerLookTarget | undefined;
  for (const e of Object.values(bot.entities ?? {})) {
    if (!e?.position || e.isValid === false || e === player || (player.id !== undefined && e.id === player.id) || e === bot.entity) continue;
    const { x, y, z } = e.position;
    if (![x, y, z].every(Number.isFinite) || Math.hypot(x-p.x, y-p.y, z-p.z) > limit + 8) continue;
    const item = droppedItem(e);
    const name = e.username ?? item?.name ?? e.name;
    if (!name || e.type === 'orb') continue;
    const r = item ? 0.125 : (e.width > 0 ? e.width : 0.6) / 2;
    const h = item ? 0.25 : e.height > 0 ? e.height : 1.8;
    const hit = rayBox(origin, dir, { x: x-r, y, z: z-r }, { x: x+r, y: y+h, z: z+r }, limit);
    if (!hit) continue;
    limit = hit.distance;
    entityHit = { kind: 'entity', name, entityKind: item ? 'item' : e.username ? 'player' : e.type,
      position: { x, y, z }, distance: limit };
  }
  const cell = new Vec3(origin.x, origin.y, origin.z).floored();
  const next = { x: Infinity, y: Infinity, z: Infinity };
  for (const k of axes) if (dir[k]) next[k] = (cell[k] + Number(dir[k] > 0) - origin[k]) / dir[k];
  while (true) {
    let block;
    try { block = bot.blockAt(cell.clone(), false); } catch { return; }
    if (!block) return;
    if (block.name && !/^(?:(?:cave_|void_)?air|(?:flowing_)?(?:water|lava)|bubble_column)$/.test(block.name)
      && block.boundingBox !== 'empty') {
      const { x, y, z } = cell;
      const shapes = block.shapes?.length ? block.shapes : [[0, 0, 0, 1, 1, 1]];
      let closest: ReturnType<typeof rayBox>;
      for (const [a,b,c,d,e,f] of shapes) {
        const hit = rayBox(origin, dir, { x:x+a, y:y+b, z:z+c }, { x:x+d, y:y+e, z:z+f }, limit);
        if (hit && (!closest || hit.distance < closest.distance)) closest = hit;
      }
      if (closest && (!entityHit || closest.distance < limit)) {
        return { kind: 'block', name: block.name, position: { x, y, z }, ...closest };
      }
    }
    const t = Math.min(next.x, next.y, next.z);
    if (t > limit) return entityHit;
    for (const k of axes) if (next[k] === t) {
      cell[k] += Math.sign(dir[k]);
      next[k] += Math.abs(1 / dir[k]);
    }
  }
}

export function isHostileEntity(entity: { type?: string; name?: string; isValid?: boolean; position?: { x: number; y: number; z: number } } | null | undefined, tags = DEFAULT_TAG_REGISTRY): boolean {
  if (!entity || entity.isValid === false || !entity.position) return false;
  if (entity.type === 'player' || entity.type === 'object' || entity.type === 'orb') return false;
  if (entity.type === 'hostile') return true;
  return typeof entity.name === 'string' && (HOSTILE_MOB_NAMES.has(entity.name)
    || (isValidResourceOrTagSpec(entity.name) && !isTagSpec(entity.name)
      && (tags.isHostileEntity(entity.name) || tags.isBossEntity(entity.name))));
}

const LAVA_OR_FIRE_BLOCKS = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire']);
const EXTINGUISH_WATER_BLOCKS = new Set(['water', 'flowing_water', 'water_cauldron', 'bubble_column']);
const SUFFOCATING_HEAD_BLOCKS = new Set(['powder_snow', 'sand', 'red_sand', 'gravel']);
const isSuffocatingHeadBlock = (name: string | null | undefined) =>
  typeof name === 'string' && (SUFFOCATING_HEAD_BLOCKS.has(name) || name.endsWith('_concrete_powder'));
const PASSABLE_CARPET_BLOCKS = new Set(['moss_carpet', 'white_carpet', 'light_gray_carpet', 'gray_carpet', 'black_carpet',
  'brown_carpet', 'red_carpet', 'orange_carpet', 'yellow_carpet', 'lime_carpet', 'green_carpet', 'cyan_carpet',
  'light_blue_carpet', 'blue_carpet', 'purple_carpet', 'magenta_carpet', 'pink_carpet', 'snow']);

const RETREAT_HAZARDS = new Set([
  'lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block', 'campfire',
  'soul_campfire', 'cactus', 'sweet_berry_bush', 'wither_rose', 'powder_snow', 'pointed_dripstone',
]);
const NON_SOLID_FLOOR = new Set([
  'air', 'cave_air', 'void_air', 'water', 'flowing_water', 'bubble_column',
  'lava', 'flowing_lava', 'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern',
  'dead_bush', 'vine', 'cobweb', 'torch', 'wall_torch', 'soul_torch', 'redstone_torch',
  'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass', 'snow', 'sugar_cane', 'bamboo_sapling',
]);

type SimpleBlock = { name?: string; boundingBox?: string } | null | undefined;
const isHazardousBlock = (block: SimpleBlock) => Boolean(block?.name && RETREAT_HAZARDS.has(block.name));
const isSolidSupport = (block: SimpleBlock) => {
  if (!block?.name || isHazardousBlock(block) || NON_SOLID_FLOOR.has(block.name)) return false;
  if (typeof block.boundingBox === 'string') return block.boundingBox === 'block';
  return true;
};
const isPassable = (block: SimpleBlock) => {
  if (!block?.name) return false;
  if (isHazardousBlock(block)) return false;
  if (PASSABLE_CARPET_BLOCKS.has(block.name)) return true;
  if (typeof block.boundingBox === 'string') return block.boundingBox !== 'block';
  return NON_SOLID_FLOOR.has(block.name);
};

/**
 * Inspect loaded blocks 1..3 steps in each relative horizontal direction (matching
 * prismarine-physics yaw semantics) to guard low-health reflexes against stepping
 * off cliffs or into lava/fire. Returns null if chunks/position are unavailable.
 */
export function computeSafeRetreatDirections(bot: Bot): SafeRetreatDirections | null {
  const pos = bot.entity?.position;
  const yaw = bot.entity?.yaw;
  if (!pos || typeof yaw !== 'number' || !Number.isFinite(yaw) || typeof bot.blockAt !== 'function') return null;

  const sin = Math.sin(yaw);
  const cos = Math.cos(yaw);
  // Matches prismarine-physics applyHeading(strafe, forward):
  // vel.x += strafe * cos(yaw) - forward * sin(yaw)
  // vel.z += -forward * cos(yaw) - strafe * sin(yaw)
  const vectors: Record<keyof SafeRetreatDirections, [number, number]> = {
    back: [sin, cos],
    left: [-cos, sin],
    right: [cos, -sin],
    forward: [-sin, -cos],
  };

  let anyLoaded = false;
  const blockAt = (x: number, y: number, z: number): SimpleBlock => {
    try {
      const b = bot.blockAt(new Vec3(x, y, z)) as SimpleBlock;
      if (b) anyLoaded = true;
      return b;
    } catch {
      return null;
    }
  };

  const baseY = Math.floor(pos.y);
  const checkDirection = (dx: number, dz: number): boolean => {
    for (const dist of [1, 2, 3]) {
      const bx = Math.floor(pos.x + dx * dist);
      const bz = Math.floor(pos.z + dz * dist);
      const feet = blockAt(bx, baseY, bz);
      const head = blockAt(bx, baseY + 1, bz);
      if (!feet || !head) return false;
      if (isHazardousBlock(feet) || isHazardousBlock(head)) return false;
      // Immediate first step must not be blocked by a solid wall at head+feet.
      if (dist === 1 && !isPassable(feet) && !isPassable(head)) return false;

      const below1 = blockAt(bx, baseY - 1, bz);
      if (!below1 || isHazardousBlock(below1)) return false;
      if (isSolidSupport(below1)) continue;
      // Stepping down 1 block is safe if below2 is solid non-hazard; >=2-block drop is a cliff.
      const below2 = blockAt(bx, baseY - 2, bz);
      if (!below2 || !isSolidSupport(below2)) return false;
    }
    return true;
  };

  const result: SafeRetreatDirections = {
    back: checkDirection(...vectors.back),
    left: checkDirection(...vectors.left),
    right: checkDirection(...vectors.right),
    forward: checkDirection(...vectors.forward),
  };
  return anyLoaded ? result : null;
}

/** Detect whether an entity is currently burning via isOnFire or Minecraft metadata bit 0. */
export function isEntityOnFire(entity: unknown): boolean | null {
  if (!entity || typeof entity !== 'object') return null;
  const candidate = entity as { isOnFire?: unknown; metadata?: unknown };
  if (typeof candidate.isOnFire === 'boolean') return candidate.isOnFire;
  if (Array.isArray(candidate.metadata) && typeof candidate.metadata[0] === 'number' && Number.isFinite(candidate.metadata[0])) {
    return (candidate.metadata[0] & 0x01) !== 0;
  }
  return null;
}

/**
 * Locate the closest safe extinguish-water block within radius using straight-line
 * reachability checks so burning bots can sprint/jump into water safely.
 */
export function computeNearestSafeWater(bot: Bot, radius = 10): NearestWaterTarget | null {
  const pos = bot.entity?.position;
  if (!pos || typeof bot.blockAt !== 'function') return null;

  const blockAt = (x: number, y: number, z: number): SimpleBlock => {
    try {
      return bot.blockAt(new Vec3(x, y, z)) as SimpleBlock;
    } catch {
      return null;
    }
  };

  const baseX = Math.floor(pos.x);
  const baseY = Math.floor(pos.y);
  const baseZ = Math.floor(pos.z);

  let best: (NearestWaterTarget & { rawDist: number }) | null = null;

  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dy = -2; dy <= 1; dy++) {
        const bx = baseX + dx;
        const by = baseY + dy;
        const bz = baseZ + dz;
        const target = blockAt(bx, by, bz);
        if (!target?.name || !EXTINGUISH_WATER_BLOCKS.has(target.name)) continue;

        const above = blockAt(bx, by + 1, bz);
        if (!above || isHazardousBlock(above)) continue;
        if (!isPassable(above) && !EXTINGUISH_WATER_BLOCKS.has(above.name ?? '')) continue;

        const vx = (bx + 0.5) - pos.x;
        const vz = (bz + 0.5) - pos.z;
        const hDist = Math.hypot(vx, vz);
        const dist = Math.hypot(vx, by - pos.y, vz);
        if (best && dist >= best.rawDist) continue;

        let needsJump = by > baseY;
        let pathSafe = true;
        if (hDist > 0.25) {
          const dirX = vx / hDist;
          const dirZ = vz / hDist;
          const steps = Math.min(Math.ceil(hDist), 5);
          let curY = baseY;
          for (let s = 1; s <= steps; s++) {
            const sx = Math.floor(pos.x + dirX * s);
            const sz = Math.floor(pos.z + dirZ * s);
            if (sx === bx && sz === bz) break;
            const feet = blockAt(sx, curY, sz);
            const head = blockAt(sx, curY + 1, sz);
            if (!feet || !head || isHazardousBlock(feet) || isHazardousBlock(head)) {
              pathSafe = false;
              break;
            }
            if (!isPassable(feet) && !isPassable(head)) {
              pathSafe = false;
              break;
            }
            if (!isPassable(feet) && isSolidSupport(feet) && isPassable(head)) {
              const aboveHead = blockAt(sx, curY + 2, sz);
              if (!aboveHead || !isPassable(aboveHead)) {
                pathSafe = false;
                break;
              }
              curY += 1;
              needsJump = true;
            }
          }
        }
        if (!pathSafe) continue;

        const yaw = hDist > 1e-4 ? Math.round(Math.atan2(-vx, -vz) * 1000) / 1000 : (bot.entity?.yaw ?? 0);
        best = {
          x: bx,
          y: by,
          z: bz,
          distance: Math.round(dist * 10) / 10,
          yaw,
          needsJump,
          rawDist: dist,
        };
      }
    }
  }

  if (!best) return null;
  const { rawDist: _ignored, ...result } = best;
  return result;
}

/**
 * Compute a terrain-verified horizontal escape heading away from nearby hostile mobs
 * or immediate lava/fire hazards. Evaluates up to 6 blocks ahead across 12+ headings,
 * tracking 1-block uphill slopes (needsJump) and 1-block step-downs while rejecting
 * >=2-block cliffs, walls, unloaded chunks, and hazardous blocks. Returns null when
 * no threat/hazard/low-health trigger applies or when every heading is unsafe.
 */
export function computeSafeEscape(bot: Bot, tags = DEFAULT_TAG_REGISTRY): SafeEscapeSuggestion | null {
  const entity = bot.entity as (typeof bot.entity & { isInWater?: boolean; isInLava?: boolean }) | undefined;
  const pos = entity?.position;
  if (!pos || typeof bot.blockAt !== 'function') return null;

  let anyLoaded = false;
  const blockAt = (x: number, y: number, z: number): SimpleBlock => {
    try {
      const b = bot.blockAt(new Vec3(x, y, z)) as SimpleBlock;
      if (b) anyLoaded = true;
      return b;
    } catch {
      return null;
    }
  };

  const feetNow = blockAt(Math.floor(pos.x), Math.floor(pos.y + 0.1), Math.floor(pos.z));
  const headNow = blockAt(Math.floor(pos.x), Math.floor(pos.y + 1.6), Math.floor(pos.z));
  const belowNow = blockAt(Math.floor(pos.x), Math.floor(pos.y - 0.2), Math.floor(pos.z));
  const inLavaOrFire = belowNow?.name === 'magma_block' || entity?.isInLava === true || Boolean(feetNow?.name && LAVA_OR_FIRE_BLOCKS.has(feetNow.name));
  const trapped = ['powder_snow', 'sweet_berry_bush', 'wither_rose', 'cactus'].includes(feetNow?.name ?? '')
    || isSuffocatingHeadBlock(headNow?.name);
  const hostiles = Object.values(bot.entities ?? {})
    .filter(e => e !== bot.entity && isHostileEntity(e, tags))
    .map(e => {
      const dx = e.position.x - pos.x;
      const dy = e.position.y - pos.y;
      const dz = e.position.z - pos.z;
      return { entity: e, dx, dy, dz, dist: Math.hypot(dx, dy, dz), hDist: Math.hypot(dx, dz) };
    })
    .filter(h => h.dist <= 10 && Math.abs(h.dy) <= 5)
    .sort((a, b) => a.dist - b.dist);

  const lowHealth = typeof bot.health === 'number' && Number.isFinite(bot.health) && bot.health <= 8;
  if (!hostiles.length && !inLavaOrFire && !trapped && !lowHealth) return null;

  let awayX = 0;
  let awayZ = 0;
  for (const h of hostiles) {
    const hLen = Math.max(0.25, h.hDist);
    const weight = 1 / (hLen * hLen);
    awayX += (-h.dx / hLen) * weight;
    awayZ += (-h.dz / hLen) * weight;
  }
  const awayLen = Math.hypot(awayX, awayZ);
  const hasAwayVector = awayLen > 1e-6;
  if (hasAwayVector) {
    awayX /= awayLen;
    awayZ /= awayLen;
  }

  const baseY = Math.floor(pos.y);
  const traceHeading = (dx: number, dz: number): { clearSteps: number; needsJump: boolean; blockedByHazard: boolean } => {
    let curY = baseY;
    let clearSteps = 0;
    let needsJump = inLavaOrFire || trapped;
    let blockedByHazard = false;
    let prevX = Math.floor(pos.x);
    let prevZ = Math.floor(pos.z);

    if (!inLavaOrFire && Math.abs(dx) > 0.35 && Math.abs(dz) > 0.35) {
      const sideA = blockAt(Math.floor(pos.x + Math.sign(dx)), baseY, Math.floor(pos.z));
      const sideB = blockAt(Math.floor(pos.x), baseY, Math.floor(pos.z + Math.sign(dz)));
      const sideAHead = blockAt(Math.floor(pos.x + Math.sign(dx)), baseY + 1, Math.floor(pos.z));
      const sideBHead = blockAt(Math.floor(pos.x), baseY + 1, Math.floor(pos.z + Math.sign(dz)));
      const aBlocked = (!isPassable(sideA) && !isPassable(sideAHead)) || isHazardousBlock(sideA);
      const bBlocked = (!isPassable(sideB) && !isPassable(sideBHead)) || isHazardousBlock(sideB);
      if (aBlocked && bBlocked) return { clearSteps: 0, needsJump, blockedByHazard: isHazardousBlock(sideA) || isHazardousBlock(sideB) };
    }

    for (let step = 1; step <= 6; step++) {
      const bx = Math.floor(pos.x + dx * step);
      const bz = Math.floor(pos.z + dz * step);
      const feet = blockAt(bx, curY, bz);
      const head = blockAt(bx, curY + 1, bz);
      if (!feet || !head) break;
      if (isHazardousBlock(feet) || isHazardousBlock(head)) { blockedByHazard = true; break; }

      if (isPassable(feet) && isPassable(head)) {
        const below1 = blockAt(bx, curY - 1, bz);
        if (!below1 || isHazardousBlock(below1)) { blockedByHazard = true; break; }
        if (isSolidSupport(below1)) {
          clearSteps = step;
          prevX = bx;
          prevZ = bz;
          continue;
        }
        const below2 = blockAt(bx, curY - 2, bz);
        if (!below2 || !isSolidSupport(below2)) { blockedByHazard = true; break; }
        curY -= 1;
        clearSteps = step;
        prevX = bx;
        prevZ = bz;
        continue;
      }

      if (!isPassable(feet) && isSolidSupport(feet) && isPassable(head)) {
        const aboveHead = blockAt(bx, curY + 2, bz);
        const prevCeiling = blockAt(prevX, curY + 2, prevZ);
        if (!aboveHead || !isPassable(aboveHead) || !prevCeiling || !isPassable(prevCeiling)) break;
        curY += 1;
        needsJump = true;
        clearSteps = step;
        prevX = bx;
        prevZ = bz;
        continue;
      }

      break;
    }

    return { clearSteps, needsJump, blockedByHazard };
  };

  const candidates: Array<[number, number]> = [];
  if (hasAwayVector) candidates.push([awayX, awayZ]);
  for (let i = 0; i < 12; i++) {
    const angle = (i * Math.PI) / 6;
    candidates.push([Math.cos(angle), Math.sin(angle)]);
  }

  let best: { dx: number; dz: number; clearSteps: number; needsJump: boolean; score: number } | null = null;
  for (const [dx, dz] of candidates) {
    const { clearSteps, needsJump, blockedByHazard } = traceHeading(dx, dz);
    if (clearSteps === 0) continue;

    let score = Math.min(clearSteps, 6) * (hostiles.length ? 1.6 : 2.0)
      + (clearSteps >= 5 && !blockedByHazard ? 2.0 : 0)
      - (blockedByHazard && clearSteps <= 4 ? 3.5 : 0)
      - (needsJump ? 0.4 : 0);
    if (clearSteps < 2) score -= 4.0;
    if (hasAwayVector) {
      const awayDot = dx * awayX + dz * awayZ;
      score += awayDot * 6.0;
    }
    for (const h of hostiles) {
      if (h.hDist < 3.5 && h.hDist > 0.05) {
        const toMobDot = (dx * h.dx + dz * h.dz) / h.hDist;
        if (toMobDot > 0.45) score -= 10 * toMobDot;
      }
    }

    if (!best || score > best.score) {
      best = { dx, dz, clearSteps, needsJump, score };
    }
  }

  if (!anyLoaded || !best) return null;
  // Matches prismarine-physics forward vector: dx = -sin(yaw), dz = -cos(yaw)
  const yaw = Math.round(Math.atan2(-best.dx, -best.dz) * 1000) / 1000;
  const canSprint = best.clearSteps >= 3
    && (typeof bot.food !== 'number' || bot.food > 6)
    && entity?.isInWater !== true;
  const nearest = hostiles[0];
  return {
    yaw,
    needsJump: best.needsJump,
    clearSteps: best.clearSteps,
    canSprint,
    threatName: nearest?.entity.name ?? null,
    threatDistance: nearest ? Math.round(nearest.dist * 10) / 10 : null,
  };
}

/**
 * Summarize nearby hostile threats for bounded self-defense vs flee arbitration.
 * Nearby counts exclude distant ranged attackers and projectiles.
 */
export function computeCombatThreat(bot: Bot, targets: TargetRegistry, tags = DEFAULT_TAG_REGISTRY): CombatThreatInfo | null {
  const pos = bot.entity?.position;
  if (!pos) return null;
  const eyeHeight = typeof bot.entity?.height === 'number' && Number.isFinite(bot.entity.height) && bot.entity.height > 0
    ? bot.entity.height : 1.62;
  const eye = pos.offset(0, eyeHeight, 0);

  const entities = Object.values(bot.entities ?? {}).filter(e => e !== bot.entity && e.isValid !== false && e.position);
  let projectile: Bot['entity'] | undefined;
  let nearestDistance = Infinity;
  for (const e of entities) {
    if (!PROJECTILE_NAMES.has(e.name ?? '')) continue;
    const distance = pos.distanceTo(e.position);
    if (distance > 8 || distance >= nearestDistance) continue;
    const towardBot = pos.minus(e.position);
    if (e.velocity ? towardBot.dot(e.velocity) > 0.1 : distance <= 5) {
      projectile = e;
      nearestDistance = distance;
    }
  }
  let incomingProjectile: CombatThreatInfo['incomingProjectile'] = null;
  if (projectile) {
    try {
      const { ref, name } = targets.observeEntity(projectile);
      incomingProjectile = { ref, name, distance: Math.round(nearestDistance * 10) / 10 };
    } catch { /* Projectile left observation range. */ }
  }

  const allHostiles = entities
    .filter(e => isHostileEntity(e, tags))
    .map(e => {
      const dist = pos.distanceTo(e.position);
      const eyeDist = eye.distanceTo(e.position);
      const hDist = Math.hypot(e.position.x - pos.x, e.position.z - pos.z);
      const dy = Math.abs(e.position.y - pos.y);
      return { entity: e, dist, eyeDist, hDist, dy };
    })
    .filter(h => h.dist <= 16 && h.dy <= 5)
    .sort((a, b) => a.eyeDist - b.eyeDist);

  const hostiles = allHostiles.filter(h => h.dist <= 8 && h.dy <= 4);

  let rangedThreat: CombatThreatInfo['rangedThreat'] = null;
  const rangedCandidate = allHostiles.find(
    h => typeof h.entity.name === 'string' && (RANGED_THREAT_MOBS.has(h.entity.name) || tags.getEntityMeta(h.entity.name)?.ranged) && h.dist > 3.0,
  );
  if (rangedCandidate) {
    try {
      const obs = targets.observeEntity(rangedCandidate.entity);
      rangedThreat = { ref: obs.ref, name: rangedCandidate.entity.name!, distance: Math.round(rangedCandidate.dist * 10) / 10 };
    } catch {
      rangedThreat = null;
    }
  }

  if (!hostiles.length && !rangedThreat && !incomingProjectile) return null;

  const dangerous = (name: string) => EXPLOSIVE_OR_BOSS_MOBS.has(name) || tags.isBossEntity(name);
  const hasExplosiveOrBoss = hostiles.some(h => typeof h.entity.name === 'string' && dangerous(h.entity.name));
  const creeperClose = hostiles.some(h => h.entity.name === 'creeper' && h.dist <= 5);
  const bossClose = hostiles.some(({ entity: { name }, dist }) =>
    !!name && name !== 'creeper' && dangerous(name)
    && dist <= (name === 'ghast' || name === 'blaze' ? 5 : 7));
  const swarmClose = hostiles.length >= 3 && hostiles.some(h => h.dist <= 4.5);

  const isPlayer = (e: Bot['entity']) => e.type === 'player' || e.name === 'player' || Boolean(e.username);
  const players = entities.filter(isPlayer);
  const nearPlayer = (mob: Bot['entity']) => players.some(p => p.position.distanceTo(mob.position) <= 2.2);
  let ownerThreat: CombatThreatInfo['ownerThreat'] = null;
  if (!hasExplosiveOrBoss && players.length) {
    // Melee candidates are sorted by eye distance. Protection uses distance from the bot.
    for (const { entity, dist } of [...hostiles].sort((a, b) => a.dist - b.dist)) {
      const name = entity.name ?? '';
      if (!ENGAGE_DEFENSE_MOBS.has(name) || dangerous(name)) continue;
      const player = players.find(p => p.position.distanceTo(entity.position) <= 3.8);
      if (!player) continue;
      try {
        const { ref } = targets.observeEntity(entity);
        ownerThreat = { ref, name, distance: Math.round(dist * 10) / 10,
          playerName: player.username ?? 'player', playerTooClose: nearPlayer(entity) };
      } catch { /* Entity disappeared during observation. */ }
      break;
    }
  }
  const toMeleeInfo = (entry: (typeof hostiles)[number]) => {
    const name = entry.entity.name ?? '';
    if (!SELF_DEFENSE_MOBS.has(name) || entry.eyeDist > 2.95) return null;
    const playerTooClose = nearPlayer(entry.entity);
    try {
      const observed = targets.observeEntity(entry.entity);
      return {
        ref: observed.ref,
        name,
        distance: Math.round(entry.eyeDist * 100) / 100,
        horizontalDistance: Math.round(entry.hDist * 100) / 100,
        playerTooClose,
      };
    } catch {
      return null;
    }
  };

  let loneTarget: CombatThreatInfo['loneTarget'] = null;
  let nearestMeleeTarget: CombatThreatInfo['nearestMeleeTarget'] = null;
  let nearestEngageTarget: CombatThreatInfo['nearestEngageTarget'] = null;
  if (!hasExplosiveOrBoss && hostiles.length === 1) {
    loneTarget = toMeleeInfo(hostiles[0]!);
    nearestMeleeTarget = loneTarget;
  } else if (!hasExplosiveOrBoss && hostiles.length > 0) {
    nearestMeleeTarget = toMeleeInfo(hostiles[0]!);
  }
  if (!hasExplosiveOrBoss && hostiles.length > 0 && hostiles.length <= 2) {
    const entry = hostiles[0]!;
    const name = entry.entity.name ?? '';
    if (ENGAGE_DEFENSE_MOBS.has(name) && entry.eyeDist <= 8) {
      const playerTooClose = nearPlayer(entry.entity);
      try {
        const observed = targets.observeEntity(entry.entity);
        nearestEngageTarget = {
          ref: observed.ref,
          name,
          distance: Math.round(entry.eyeDist * 100) / 100,
          playerTooClose,
        };
      } catch {
        nearestEngageTarget = null;
      }
    }
  }

  return {
    nearbyHostileCount: hostiles.length,
    hasExplosiveOrBoss,
    creeperClose,
    bossClose,
    swarmClose,
    incomingProjectile,
    ownerThreat,
    loneTarget,
    ...(nearestMeleeTarget ? { nearestMeleeTarget } : {}),
    ...(nearestEngageTarget ? { nearestEngageTarget } : {}),
    ...(rangedThreat ? { rangedThreat } : {}),
  };
}

const blockTags = new Map<string, Iterable<string>>(Object.entries(ITEM_TAG_GROUPS));
const colors = 'white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black'.split(' ');
const trees = 'oak spruce birch jungle acacia dark_oak cherry pale_oak'.split(' ');
blockTags.set('#beds', colors.map(color => color + '_bed'));
blockTags.set('#wool', colors.map(color => color + '_wool'));
const copperDoors = ['', 'exposed_', 'weathered_', 'oxidized_'].flatMap(stage =>
  [stage + 'copper_door', 'waxed_' + stage + 'copper_door']);
blockTags.set('#doors', [...trees, 'mangrove', 'bamboo', 'crimson', 'warped', 'iron'].map(name => name + '_door').concat(copperDoors));
blockTags.set('#leaves', [...trees, 'mangrove', 'azalea', 'flowering_azalea'].map(name => name + '_leaves'));
blockTags.set('#saplings', [...trees.map(name => name + '_sapling'), 'mangrove_propagule', 'azalea', 'flowering_azalea']);
for (const ore of ['coal', 'iron', 'copper', 'gold', 'redstone', 'emerald', 'lapis', 'diamond']) {
  blockTags.set('#' + ore + '_ores', [ore + '_ore', 'deepslate_' + ore + '_ore', ...(ore === 'gold' ? ['nether_gold_ore'] : [])]);
}

function expandBlockNames(names: string[], registry: Bot['registry'], tags = DEFAULT_TAG_REGISTRY) {
  const expanded = new Set<string>();
  const unknown: string[] = [];
  const exists = (name: string) => Object.hasOwn(registry.blocksByName, name) && !!registry.blocksByName[name];
  for (const name of names) {
    if (!isValidResourceOrTagSpec(name)) { unknown.push(name); continue; }
    if (isTagSpec(name)) {
      const members = tags.expandSpec('block', name);
      const legacy = blockTags.get('#' + shortResourceId(name.slice(1)));
      if (!members.length && !legacy) unknown.push(name);
      for (const member of [...members, ...legacy ?? []]) if (exists(member)) expanded.add(member);
    } else if (exists(shortResourceId(name))) expanded.add(shortResourceId(name));
    else unknown.push(name);
  }
  return { names: [...expanded], unknown };
}

type TargetKind = ObservedTarget['kind'];
// Mirror operation-gateway.ts, including trade (handled separately there).
const entityOperations = new Set<string>(['look_at_entity', 'follow', 'activate_entity', 'attack_once',
  'engage_entity', 'activate_entity_at', 'trade_inspect', 'trade', 'mount']);

/** Only loaded client data within a bounded public perception radius; never server/grader data. */
export class Observations {
  readonly recipes: BotRecipeProvider;
  readonly containers: ContainerMemory;
  readonly targets: TargetRegistry;
  readonly operationReferences: OperationReferences;
  readonly sessionId = randomUUID();
  tick = 0;
  private surroundingsCache?: { key: string; at: number; data: SurroundingsSummary | null };
  private lastContainerScan?: { at: number; x: number; y: number; z: number };
  private onTick = () => { this.tick++; };
  private connection: RuntimeKnowledge;
  get knowledge(): RuntimeKnowledge { return this.connection; }

  // Configuration is bound synchronously at loop construction, before scheduling.
  bindKnowledge(options: RuntimeKnowledgeOptions): RuntimeKnowledge {
    if (options.tagRegistry || options.recipeProvider || options.loadedMods || options.modPackRegistry) {
      this.connection = runtimeKnowledge(options, typeof this.bot.recipesAll === 'function' ? this.recipes : undefined);
    }
    return this.connection;
  }
  constructor(private bot: Bot, readonly radius = 32, scope = 'local', options: RuntimeKnowledgeOptions = {}) {
    this.recipes = new BotRecipeProvider(bot, () => this.connection); this.containers = new ContainerMemory(bot, scope);
    this.connection = runtimeKnowledge(options, typeof bot.recipesAll === 'function' ? this.recipes : undefined);
    this.targets = new TargetRegistry(bot); this.operationReferences = new OperationReferences(bot, itemFingerprint);
    bot.on('physicsTick', this.onTick);
    bot.on('blockUpdate', this.onBlockUpdate);
  }
  private onBlockUpdate = (before: any, after: any) => {
    if (!before || !after) return;
    if (before.name !== after.name) {
      this.containers.invalidate(before.position);
      return;
    }
    const stripVolatile = (raw: Record<string, unknown> | undefined) => {
      if (!raw) return '';
      const entries = Object.entries(raw)
        .filter(([k]) => k !== 'open' && k !== 'waterlogged')
        .sort(([a], [b]) => a.localeCompare(b));
      return JSON.stringify(entries);
    };
    if (stripVolatile(read(() => before.getProperties())) !== stripVolatile(read(() => after.getProperties()))) {
      this.containers.invalidate(before.position);
    }
  };
  clearReferences() { this.targets.clear(); this.operationReferences.clear(); }
  dispose() { this.clearReferences(); this.bot.removeListener('physicsTick', this.onTick); this.bot.removeListener('blockUpdate', this.onBlockUpdate); }
  resolveRecipe(item: string, ref: string) { return resolveRecipeHandle(this.recipes,item,ref).recipeRef; }
  validateTargets(operations:BasicOperation[]) {
    const digRefs = new Set<string>();
    for (const op of operations) {
      const check = (ref: string, kinds: TargetKind[], field = 'targetRef') => {
        try {
          this.targets.resolve(ref, kinds);
        } catch (error) {
          if (!(error instanceof ActionError) || error.code !== 'TARGET_KIND_MISMATCH') throw error;
          const hint = kinds.includes('entity') ? 'observe_targets 获取实体 ref' : 'inspect_block 或 find_blocks 获取方块 ref';
          throw new ActionError(error.code, 'TARGET_KIND_MISMATCH: ' + op.type + ' 需要 ' + kinds.join(' 或 ')
            + ' 类型的 ' + field + '，不能使用 position 引用。请先调用 ' + hint);
        }
      };
      if ('targetRef' in op) {
        if (op.type === 'navigate' || op.type === 'look_at') check(op.targetRef, ['block', 'entity', 'placement', 'position']);
        else if (op.type === 'place') check(op.targetRef, ['block', 'placement']);
        else check(op.targetRef, entityOperations.has(op.type) ? ['entity'] : ['block']);
      }
      if ('tableRef' in op && op.tableRef) check(op.tableRef, ['block'], 'tableRef');
      if (op.type === 'wait_until' && 'targetRef' in op.condition) {
        check(op.condition.targetRef, op.condition.kind === 'block_is' ? ['block'] : ['entity'], 'condition.targetRef');
      }
      if(op.type==='dig') {
        if(digRefs.has(op.targetRef)) throw new Error('DUPLICATE_DIG_TARGET: 同批次不能重复挖同一个目标，请重新选择');
        digRefs.add(op.targetRef);
      }
    }
  }
  validateCrafts(operations:BasicOperation[]):string | undefined {
    let stock = planningInventory(this.bot), known = true;
    const tagRegistry = this.knowledge.tagRegistry;
    for (const op of operations) {
      if (op.type==='craft' || op.type==='craft_output') {
        const record = resolveRecipeHandle(this.recipes,op.item,op.recipeRef);
        const count = op.type==='craft_output' ? op.outputCount : op.count ?? op.repetitions! * record.result.count;
        if (record.facility==='crafting_table' && !op.tableRef) return `${op.item} 需要明确的工作台 tableRef`;
        if (known) {
          const evaluation = evaluateRecipe(record,count,stock,op.tableRef?['crafting_table']:[],tagRegistry);
          if (!evaluation.craftable) return `材料不足：${JSON.stringify(evaluation.ingredients.filter(i=>i.missing>0))}；先完成取材或前置合成`;
          for (const i of evaluation.ingredients) {
            let remaining=i.required;
            for (const s of stock) if(tagRegistry.matchesItem(s.item, i.item)) {const taken=Math.min(s.count,remaining);s.count-=taken;remaining-=taken;}
          }
          stock.push({item:record.result.item,count:evaluation.outputCount});
        }
      } else if (['container_transfer','dig','navigate','toss','consume','place','place_entity','use_item','activate_block','trade'].includes(op.type)) known=false;
    }
    return undefined;
  }
  inRange(p: {x:number;y:number;z:number}, radius = this.radius) {
    return !!this.bot.entity && this.bot.entity.position.distanceTo(new Vec3(p.x,p.y,p.z)) <= radius;
  }
  inspectBlock(p: {x:number;y:number;z:number}) {
    if (!this.inRange(p)) return { known:false as const, reason:'OUTSIDE_PERCEPTION' };
    const block = this.bot.blockAt(new Vec3(p.x,p.y,p.z));
    if (!block) return { known:false as const, reason:'UNLOADED_BLOCK' };
    return { ...this.targets.observeBlock(p), known:true as const, name:block.name, position:plain(block.position), stateId:block.stateId,
      properties:read(() => block.getProperties()), diggable:block.diggable };
  }
  snapshot(radius = 16) {
    const b = this.bot;
    const w = b.currentWindow;
    const entity = b.entity as (typeof b.entity & { isInWater?: boolean; isInLava?: boolean; eyeHeight?: number }) | undefined;
    const blockNameAtOffset = (dy: number): string | null => {
      const p = entity?.position;
      if (!p || typeof b.blockAt !== 'function') return null;
      return read(() => b.blockAt(new Vec3(p.x, p.y + dy, p.z))?.name ?? null) as string | null;
    };
    const eyeOffset = typeof entity?.eyeHeight === 'number' && Number.isFinite(entity.eyeHeight) && entity.eyeHeight > 0
      ? entity.eyeHeight : 1.6;
    const pos = entity?.position;
    const headBlockObj = (pos && typeof b.blockAt === 'function')
      ? (() => { try { return b.blockAt(new Vec3(pos.x, pos.y + eyeOffset, pos.z)); } catch { return null; } })()
      : null;
    const headBlock = typeof headBlockObj?.name === 'string' ? headBlockObj.name : null;
    const headShapes = (headBlockObj as { shapes?: unknown } | null)?.shapes;
    const headIsFullOpaqueCube = Boolean(
      headBlockObj
      && (headBlockObj as { transparent?: unknown }).transparent !== true
      && (Array.isArray(headShapes)
        ? isFullCubeBlockShape(headShapes)
        : headBlockObj.boundingBox === 'block'),
    );
    const isSolidSuffocatingHead = Boolean(
      headBlockObj
      && headBlock
      && !isNonSuffocatingHeadBlockName(headBlock)
      && headBlockObj.diggable !== false
      && (typeof b.canDigBlock !== 'function' || (() => { try { return b.canDigBlock(headBlockObj); } catch { return true; } })())
      && (
        headIsFullOpaqueCube
        || headBlock === 'sand'
        || headBlock === 'red_sand'
        || headBlock === 'gravel'
        || headBlock.endsWith('_concrete_powder')
      ),
    );
    let headBlockRef: string | null = null;
    if (isSolidSuffocatingHead && pos) {
      const headPos = headBlockObj?.position
        ?? new Vec3(Math.floor(pos.x), Math.floor(pos.y + eyeOffset), Math.floor(pos.z));
      try {
        headBlockRef = this.targets.observeBlock(headPos)?.ref ?? null;
      } catch {
        headBlockRef = null;
      }
    }
    const headBlockDiggable = headBlockRef !== null && headBlockObj?.diggable !== false;
    const feetBlock = blockNameAtOffset(0.1);
    const belowBlock = blockNameAtOffset(-0.2);
    const inWater = typeof entity?.isInWater === 'boolean' ? entity.isInWater : null;
    const inLava = typeof entity?.isInLava === 'boolean' ? entity.isInLava : null;
    const onFire = isEntityOnFire(entity);
    const nearestWater = (onFire === true || inLava === true || Boolean(feetBlock && LAVA_OR_FIRE_BLOCKS.has(feetBlock)))
      ? computeNearestSafeWater(b) : null;
    const safeRetreatDirections = computeSafeRetreatDirections(b);
    const safeEscape = computeSafeEscape(b, this.knowledge.tagRegistry);
    const combatThreat = computeCombatThreat(b, this.targets, this.knowledge.tagRegistry);
    if (radius >= 12 && b.entity?.position) {
      const now = Date.now();
      const pos = b.entity.position;
      const moved = this.lastContainerScan
        ? Math.hypot(pos.x - this.lastContainerScan.x, pos.y - this.lastContainerScan.y, pos.z - this.lastContainerScan.z)
        : Infinity;
      if (!this.lastContainerScan || now - this.lastContainerScan.at >= 3000 || moved >= 4) {
        this.lastContainerScan = { at: now, x: pos.x, y: pos.y, z: pos.z };
        try {
          this.containers.scanNearby(Math.min(32, Math.max(radius, 24)));
        } catch {
          // Best-effort passive container discovery.
        }
      }
    }
    const inventory = w ? w.slots.slice(w.inventoryStart,w.inventoryEnd).flatMap((item,index)=>item ? [{item,slot:b.inventory.inventoryStart+index}] : [])
      : (b.inventory?.items() ?? []).map(item=>({item,slot:item.slot}));
    return { sessionId:this.sessionId, clientTick:this.tick, timestamp:Date.now(), version:b.version,
      perceptionRadius:Math.min(radius,this.radius), position:plain(b.entity?.position),
      velocity:plain(b.entity?.velocity), onGround:b.entity?.onGround ?? null,
      inWater,
      inLava,
      onFire,
      headBlock,
      headBlockRef,
      headBlockDiggable,
      feetBlock,
      belowBlock,
      nearestWater,
      safeRetreatDirections,
      safeEscape,
      combatThreat,
      health:b.health, food:b.food, oxygen:b.oxygenLevel ?? null, experience:plain(b.experience),
      dimension:b.game?.dimension, gameMode:b.game?.gameMode, effects:plain(b.entity?.effects),
      window: w ? { open: true, type: w.type } : { open: false },
      vehicle:b.vehicle ? { id:b.vehicle.id, name:b.vehicle.name } : null,
      inventory:inventory.map(({item,slot}) => {
        const food = this.bot.registry.foodsByName?.[item.name];
        const meta = isValidResourceOrTagSpec(item.name) && !isTagSpec(item.name)
          ? this.knowledge.tagRegistry.getFoodProperty(item.name) : undefined;
        return { ...itemDetails(item, this.bot.registry), slot, fingerprint:itemFingerprint(item), ...inventoryFlags(item.name, this.bot.registry), ...(food || meta ? { food:true, foodPoints:food?.foodPoints ?? meta?.nutrition } : {}) };
      }),
      heldItem: itemDetails(b.heldItem, this.bot.registry),
      equipment: [5,6,7,8,45].map(slot => ({ slot, item:itemDetails(b.inventory?.slots[slot], this.bot.registry) })),
      entitiesTruncated:Object.values(b.entities ?? {}).filter(e=>e!==b.entity && e.isValid!==false && this.inRange(e.position,Math.min(radius,this.radius))).length>64,
      entities:Object.values(b.entities ?? {}).filter(e => e !== b.entity && e.isValid !== false && this.inRange(e.position,Math.min(radius,this.radius)))
        .sort((a,c)=>a.position.distanceTo(b.entity.position)-c.position.distanceTo(b.entity.position)).slice(0,64)
        .map(e => ({ ...this.targets.observeEntity(e), id:e.id, uuid:e.uuid ?? null, name:e.name, type:e.type, username:e.username,
          position:plain(e.position), velocity:plain(e.velocity), droppedItem:droppedItem(e), metadata:read(() => e.metadata),
          metadataMeaning:'raw_version_specific', observedTick:this.tick })),
      ...(this.snapshotSurroundings(radius)),
    };
  }
  private snapshotSurroundings(radius: number): { surroundings?: SurroundingsSummary } {
    if (radius < 12) return {};
    const p = this.bot.entity?.position;
    if (!p) return {};
    const effectiveRadius = Math.min(radius, 16, this.radius);
    const cacheKey = `${Math.floor(p.x / 2)},${Math.floor(p.y)},${Math.floor(p.z / 2)},${effectiveRadius}`;
    const now = Date.now();
    let data: SurroundingsSummary | null;
    if (this.surroundingsCache && this.surroundingsCache.key === cacheKey && now - this.surroundingsCache.at < 1500) {
      data = this.surroundingsCache.data;
    } else {
      data = scanSurroundings(this.bot, {
        radius: effectiveRadius,
        verticalDown: 4,
        verticalUp: 10,
        maxStructures: 4,
        focus: 'all',
      });
      this.surroundingsCache = { key: cacheKey, at: now, data };
    }
    return data && data.loadedRatio > 0 ? { surroundings: data } : {};
  }
  verify(condition: Condition): Verification {
    const b = this.bot;
    const unknown = (reason: string): Verification => ({ value:'unknown', evidence:reason, observed:null });
    if (!b.entity) return unknown('NOT_READY');
    switch (condition.kind) {
      case 'inventory_at_least': {
        const w = b.currentWindow, items = w ? w.slots.slice(w.inventoryStart,w.inventoryEnd) : b.inventory.items();
        const observed = items.filter(i => i && matchesItemSpec(i.name, condition.item, this.knowledge.tagRegistry)).reduce((n,i)=>n+(i?.count ?? 0),0);
        return { value:observed>=condition.count, evidence:'client_inventory_count', observed };
      }
      case 'block_is': {
        const block = this.inspectBlock(condition.position);
        if (!block.known) return unknown(block.reason);
        if (!matchesBlockSpec(block.name, condition.name, this.knowledge.tagRegistry)) return { value:false, evidence:'client_block', observed:block };
        for (const [key,value] of Object.entries(condition.properties ?? {})) {
          if (!block.properties || !(key in block.properties)) return unknown('UNDECODED_PROPERTY');
          if (block.properties[key] !== value) return { value:false, evidence:'client_block_property', observed:block };
        }
        return { value:true, evidence:'client_block', observed:block };
      }
      case 'dimension_is': return b.game?.dimension ? { value:b.game.dimension===condition.dimension, evidence:'client_dimension', observed:b.game.dimension } : unknown('DIMENSION_UNKNOWN');
      case 'health_at_least': return Number.isFinite(b.health) ? { value:b.health>=condition.health, evidence:'client_health', observed:b.health } : unknown('HEALTH_UNKNOWN');
      case 'entity_near': {
        const entity = b.entities[condition.entityId];
        if (!entity || entity.isValid===false || !this.inRange(entity.position)) return unknown('ENTITY_NOT_OBSERVED');
        const distance = b.entity.position.distanceTo(entity.position);
        return { value:distance<=condition.distance, evidence:'client_entity_distance', observed:distance };
      }
    }
  }
  query(input: unknown) {
    const parsed = querySchema.safeParse(input);
    if (!parsed.success) return { status:'invalid', error:parsed.error.message };
    if (!this.bot.entity) return { status:'not_ready' };
    const q = parsed.data, b = this.bot;
    switch (q.type) {
      case 'compile_task_dag': {
        const names = this.knowledge.recipeProvider.stationBlocks().filter(n => Object.hasOwn(b.registry.blocksByName, n));
        const stations = new Set<string>();
        if (names.length && typeof b.findBlocks === 'function') {
          const positions = b.findBlocks({ matching: names.map(n => b.registry.blocksByName[n].id), maxDistance: 8, count: 64 });
          for (const p of positions) {
            const block = b.blockAt(p);
            if (block && this.inRange(p, 8) && names.includes(block.name)) stations.add(block.name);
          }
        }
        const data = planFromObservation(q, this.knowledge, planningInventory(b), b.game?.dimension,
          this.containers.query([], 32).containers, [...stations]);
        return { status: 'succeeded', data };
      }
      case 'container_memory': return {status:'succeeded',data:this.containers.query(q.items,q.limit)};
      case 'crafting_options': {
        const raw = this.snapshot().inventory;
        const protectedItems = raw.filter(specialMaterial);
        const inventory = raw.filter(i => !protectedItems.includes(i) && i.name && i.count).map(i => ({item:i.name!,count:i.count!}));
        const tags = this.knowledge.tagRegistry;
        const data = craftingOptions(this.recipes,q,inventory,protectedItems.filter(i=>i.name && i.count).map(i=>({item:i.name!,count:i.count!})),tags);
        const relevant = new Set<string>();
        const addRelevant = (spec: string) => {
          for (const member of isTagSpec(spec) ? tags.expandSpec('item', spec) : [shortResourceId(spec)]) relevant.add(member);
        };
        for (const goal of q.goals) for (const recipe of this.recipes.lookup(goal.item)) for (const i of recipe.ingredients) addRelevant(i.item);
        for (const i of data.dependencies?.missing ?? []) addRelevant(i.item);
        return {status:'succeeded', data:{...data, excludedSpecialItems:protectedItems.map(i=>({item:i.name,count:i.count})),
          containerHints:this.containers.query([...relevant],8)}};
      }
      case 'register_position': return { status: 'succeeded', data: this.targets.registerPosition(q.position) };
      case 'observe_inventory': return { status: 'succeeded', data: this.operationReferences.observe(q.offset, q.limit) };
      case 'operation_schema': return { status: 'succeeded', data: { schemas: operationSchemas(q.types) } };
      case 'observe_targets': {
        const { names: blockNames, unknown } = expandBlockNames([...q.names, ...q.blockNames], b.registry, this.knowledge.tagRegistry);
        if (unknown.length) throw new ActionError('UNKNOWN_BLOCK', '未知方块: ' + unknown.join(', '));
        const expand = (domain: 'entity' | 'item', inputs: string[]) => [...new Set(inputs.flatMap(name =>
          isValidResourceOrTagSpec(name) ? this.knowledge.tagRegistry.expandSpec(domain, name) : [name]))];
        const entityNames = expand('entity', q.entityNames), itemNames = expand('item', q.itemNames);
        // Empty expansions must never broaden a restrictive filter to all entities.
        const empty = (q.entityNames.length && !entityNames.length) || (q.itemNames.length && !itemNames.length);
        return { status: 'succeeded', data: this.targets.observe({ ...q, names: [], blockNames,
          entityNames, itemNames, ...(empty ? { entities: false, entityNames: [], itemNames: [], entityKinds: [] } : {}) }) };
      }
      case 'recipe_lookup': {
        const provider = this.recipes;
        const all = provider.lookup(q.item);
        return { status: 'succeeded', data: {
          source: provider.source, version: provider.version, revision: provider.revision,
          scope: 'local_version_rules', serverRulesVerified: false,
          recipes: all.slice(q.offset, q.offset + q.limit), total: all.length,
          nextOffset: q.offset + q.limit < all.length ? q.offset + q.limit : null,
        } };
      }
      case 'recipe_evaluate': {
        const { record } = this.recipes.resolve(q.item, q.recipeRef);
        const inventory = planningInventory(b);
        return { status: 'succeeded', data: {
          ...evaluateRecipe(record, q.count, inventory, q.facilities, this.knowledge.tagRegistry),
          assumedFacilities: q.facilities, facilityObserved: false, serverRulesVerified: false,
        } };
      }
      case 'requirements_expand': {
        const inventory = planningInventory(b);
        return { status: 'succeeded', data: expandRequirements(this.recipes, q, inventory, undefined, [], this.knowledge.tagRegistry) };
      }
      case 'snapshot': return { status:'succeeded', data:this.snapshot(q.radius) };
      case 'scan_surroundings': {
        const data = scanSurroundings(b, {
          radius: Math.min(q.radius, this.radius),
          verticalDown: q.verticalDown,
          verticalUp: q.verticalUp,
          maxStructures: q.maxStructures,
          focus: q.focus,
        });
        return data
          ? { status: 'succeeded', data }
          : { status: 'failed', error: 'SURROUNDINGS_UNAVAILABLE' };
      }
      case 'inspect_local_grid': {
        if (q.center && !this.inRange(q.center)) return { status: 'invalid', error: 'OUTSIDE_PERCEPTION' };
        const data = inspectLocalGrid(b, {
          center: q.center,
          radius: Math.min(q.radius, this.radius),
          yDown: q.yDown,
          yUp: q.yUp,
          focusPoint: q.focusPoint,
        });
        return data
          ? { status: 'succeeded', data }
          : { status: 'failed', error: 'LOCAL_GRID_UNAVAILABLE' };
      }
      case 'inspect_block': return { status:'succeeded', data:this.inspectBlock(q.position) };
      case 'verify': return { status:'succeeded', data:this.verify(q.condition) };
      case 'find_blocks': {
        const { names, unknown } = expandBlockNames(q.names, b.registry, this.knowledge.tagRegistry);
        if (unknown.length) return { status:'invalid', error:'UNKNOWN_BLOCK: ' + unknown.join(', ') };
        if (!names.length) return { status:'succeeded', data:{ scope:'loaded_client_chunks', completeWorldSearch:false, blocks:[] } };
        const exposedAir = new Set(['air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'grass', 'snow', 'fern']);
        const isExposed = (pos: Vec3) => typeof b.blockAt === 'function' && (
          [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const
        ).some(([dx, dy, dz]) => {
          const nb = b.blockAt(new Vec3(pos.x + dx, pos.y + dy, pos.z + dz));
          return Boolean(nb && typeof nb.name === 'string' && exposedAir.has(nb.name));
        });
        const positions = b.findBlocks({
          matching: names.map(n => b.registry.blocksByName[n].id),
          maxDistance: Math.min(q.radius, this.radius),
          count: q.limit,
          ...(q.exposedOnly ? { useExtraInfo: (block: any) => Boolean(block?.position && isExposed(block.position)) } : {}),
        });
        const filtered = q.exposedOnly ? positions.filter(p => isExposed(p)) : positions;
        return { status:'succeeded', data:{ scope:'loaded_client_chunks', completeWorldSearch:false, blocks:filtered.filter(p=>this.inRange(p,q.radius)).map(p=>this.inspectBlock(p)) } };
      }
      case 'recipes': {
        const shortItem = shortResourceId(q.item);
        const item = b.registry.itemsByName[shortItem];
        const modRecipes = this.knowledge.recipeProvider.lookupNonNative(shortItem);
        if (!item && !modRecipes.length) return { status:'invalid', error:'UNKNOWN_ITEM' };
        if (q.table && !this.inRange(q.table)) return { status:'invalid', error:'OUTSIDE_PERCEPTION' };
        const table = q.table ? b.blockAt(new Vec3(q.table.x,q.table.y,q.table.z)) : null;
        if (q.table && table?.name!=='crafting_table') return { status:'invalid', error:'NO_OBSERVED_CRAFTING_TABLE' };
        const itemName = (id: number) => b.registry.items[id]?.name ?? null;
        const nativeList = item ? b.recipesFor(item.id,null,1,table).map(r=>({
          result: { ...r.result, name: itemName(r.result.id) },
          delta: r.delta.map(entry => ({ ...entry, name: itemName(entry.id) })),
          requiresTable: r.requiresTable,
        })) : [];
        const tags = this.knowledge.tagRegistry;
        const modList = modRecipes.map(r => {
          const station = isTagSpec(r.station.blockSpec) ? r.station.blockSpec : shortResourceId(r.station.blockSpec);
          return {
            recipeType: r.recipeType,
            station,
            requiresTable: station === 'crafting_table',
            ...(r.station.requiresHeatSource ? { requiresHeatSource: r.station.requiresHeatSource } : {}),
            ...(r.station.toolSpec ? { toolSpec: r.station.toolSpec } : {}),
            result: { name: shortResourceId(r.outputs[0]!.item), count: r.outputs[0]!.count },
            ingredients: r.ingredients.map(i => {
              const itemSpec = isTagSpec(i.spec)
                ? (() => { const m = tags.expandSpec('item', i.spec); return m.length === 1 ? m[0]! : i.spec; })()
                : shortResourceId(i.spec);
              return { item: itemSpec, count: i.count, ...(i.role ? { role: i.role } : {}) };
            }),
            recipeRef: r.recipeRef,
          };
        });
        return { status:'succeeded', data:plain([...nativeList, ...modList]) };
      }
    }
  }
}
