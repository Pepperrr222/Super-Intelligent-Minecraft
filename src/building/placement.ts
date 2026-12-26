export type GridPoint = { x: number; y: number; z: number };
export type BlockFace = 'up' | 'down' | 'north' | 'south' | 'east' | 'west';

export type WorldBlockView = {
  known: boolean;
  name?: string;
  ref?: string;
  properties?: Record<string, unknown>;
};

export type PlacementPlan = {
  targetPos: GridPoint;
  referencePos: GridPoint;
  face: BlockFace;
  half?: 'top' | 'bottom';
  sneak?: boolean;
  lookYaw?: number;
  lookPitch?: number;
  secondPassDoubleSlab?: boolean;
};

export const FACE_DELTAS: Record<BlockFace, GridPoint> = {
  up: { x: 0, y: 1, z: 0 },
  down: { x: 0, y: -1, z: 0 },
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 },
  east: { x: 1, y: 0, z: 0 },
  west: { x: -1, y: 0, z: 0 },
};

const OPPOSITE_FACE: Record<BlockFace, BlockFace> = {
  up: 'down',
  down: 'up',
  north: 'south',
  south: 'north',
  east: 'west',
  west: 'east',
};

const REPLACEABLE_BLOCKS = new Set([
  'air',
  'cave_air',
  'void_air',
  'short_grass',
  'tall_grass',
  'grass',
  'fern',
  'large_fern',
  'snow',
  'vine',
  'glow_lichen',
  'dead_bush',
  'dandelion',
  'poppy',
  'blue_orchid',
  'allium',
  'azure_bluet',
  'oxeye_daisy',
  'cornflower',
  'lily_of_the_valley',
  'water',
  'lava',
  'bubble_column',
  'seagrass',
  'tall_seagrass',
]);

const INTERACTIVE_BLOCKS = new Set([
  'chest',
  'trapped_chest',
  'ender_chest',
  'barrel',
  'hopper',
  'dispenser',
  'dropper',
  'crafting_table',
  'furnace',
  'blast_furnace',
  'smoker',
  'brewing_stand',
  'enchanting_table',
  'anvil',
  'chipped_anvil',
  'damaged_anvil',
  'grindstone',
  'cartography_table',
  'loom',
  'stonecutter',
  'smithing_table',
  'beacon',
  'crafter',
  'lectern',
  'lever',
  'note_block',
  'jukebox',
  'bell',
  'repeater',
  'comparator',
]);

// Blocks whose horizontal `facing` faces TOWARD the placing player (opposite of look direction).
const TOWARD_PLAYER_BLOCKS = new Set([
  'furnace',
  'blast_furnace',
  'smoker',
  'chest',
  'trapped_chest',
  'ender_chest',
  'barrel',
  'dispenser',
  'dropper',
  'piston',
  'sticky_piston',
  'observer',
  'carved_pumpkin',
  'jack_o_lantern',
  'loom',
  'stonecutter',
  'beehive',
  'bee_nest',
  'crafter',
  'chiseled_bookshelf',
]);

const WALL_MOUNTED_BLOCKS = new Set(['wall_torch', 'soul_wall_torch', 'redstone_wall_torch', 'ladder', 'lever', 'tripwire_hook']);

export function isReplaceableBlock(name: string | undefined): boolean {
  if (!name) return false;
  return REPLACEABLE_BLOCKS.has(name);
}

export function isInteractiveBlock(name: string | undefined): boolean {
  if (!name) return false;
  if (INTERACTIVE_BLOCKS.has(name)) return true;
  return name.endsWith('_door')
    || name.endsWith('_trapdoor')
    || name.endsWith('_fence_gate')
    || name.endsWith('_button')
    || name.endsWith('_bed')
    || name.endsWith('shulker_box');
}

function canonicalBlockFamily(name: string): string {
  if (name.endsWith('_wall_sign')) return `${name.slice(0, -'_wall_sign'.length)}_sign`;
  if (name.endsWith('_wall_hanging_sign')) return `${name.slice(0, -'_wall_hanging_sign'.length)}_hanging_sign`;
  if (name.endsWith('_wall_banner')) return `${name.slice(0, -'_wall_banner'.length)}_banner`;
  return name;
}

/**
 * Compare a live client block against a blueprint block, enforcing placement-critical properties
 * while ignoring neighbor-derived or transient properties (stair corner shapes, fence connections, lit, open).
 */
export function blockStateMatches(
  world: { name?: string; properties?: Record<string, unknown> } | undefined,
  target: { name: string; properties: Record<string, string> },
): boolean {
  if (!world?.name) return false;
  if (world.name !== target.name && canonicalBlockFamily(world.name) !== canonicalBlockFamily(target.name)) {
    return false;
  }
  const worldProps = world.properties ?? {};
  const targetProps = target.properties ?? {};

  const keys = ['axis', 'facing'];
  if (target.name.endsWith('_slab')) keys.push('type');
  if (target.name.endsWith('_stairs') || target.name.endsWith('_trapdoor')) keys.push('half');
  if (target.name.endsWith('_door')) {
    if (worldProps.half !== (targetProps.half ?? 'lower')) return false;
    keys.push('hinge');
  }
  return keys.every(key => targetProps[key] === undefined || String(worldProps[key]) === targetProps[key]);
}

/** Mineflayer look(yaw, pitch): north=0, south=PI, east=-PI/2, west=+PI/2. */
export function lookYawForDirection(dir: 'north' | 'south' | 'east' | 'west'): number {
  switch (dir) {
    case 'north': return 0;
    case 'south': return Math.PI;
    case 'east': return -Math.PI / 2;
    case 'west': return Math.PI / 2;
  }
}

function oppositeCardinal(dir: string): 'north' | 'south' | 'east' | 'west' | undefined {
  switch (dir) {
    case 'north': return 'south';
    case 'south': return 'north';
    case 'east': return 'west';
    case 'west': return 'east';
    default: return undefined;
  }
}

function isWallMounted(name: string): boolean {
  return WALL_MOUNTED_BLOCKS.has(name)
    || name.endsWith('_wall_sign')
    || name.endsWith('_wall_banner')
    || name.endsWith('_button');
}

function isSolidSupport(block: WorldBlockView | null): boolean {
  return Boolean(block?.known && block.name && !isReplaceableBlock(block.name)
    && block.name !== 'torch' && !block.name.endsWith('_torch') && block.name !== 'ladder');
}

function supportsTop(block: WorldBlockView | null): boolean {
  if (!isSolidSupport(block)) return false;
  const name = block!.name!;
  if (name.endsWith('_slab')) return ['top', 'double'].includes(String(block!.properties?.type));
  if (name.endsWith('_stairs')) return block!.properties?.half === 'top';
  return !name.endsWith('_door') && !name.endsWith('_fence') && !name.endsWith('_wall');
}

/**
 * Compute click reference, face, half-block cursor offset, sneak, and look yaw/pitch
 * needed to place `targetBlock` at `targetPos` with accurate Minecraft 1.21.1 orientation.
 */
export function resolvePlacementPlan(
  targetPos: GridPoint,
  targetBlock: { name: string; properties: Record<string, string> },
  readBlock: (pos: GridPoint) => WorldBlockView | null,
): PlacementPlan | null {
  const name = targetBlock.name;
  const props = targetBlock.properties ?? {};
  const existing = readBlock(targetPos);

  const buildCandidate = (
    clickFaceOnTarget: BlockFace,
    extra: Partial<PlacementPlan> = {},
  ): PlacementPlan | null => {
    const delta = FACE_DELTAS[clickFaceOnTarget];
    const referencePos = {
      x: targetPos.x + delta.x,
      y: targetPos.y + delta.y,
      z: targetPos.z + delta.z,
    };
    const refBlock = readBlock(referencePos);
    if (!isSolidSupport(refBlock)) return null;
    if (name.endsWith('wall_torch')) {
      const wall = refBlock!.name!;
      if ((wall.endsWith('_slab') && refBlock?.properties?.type !== 'double')
        || wall.endsWith('_door') || wall.endsWith('_fence') || wall.endsWith('_wall')
        || wall.endsWith('_pane') || wall.endsWith('_trapdoor')
        || (wall.endsWith('_stairs') && refBlock?.properties?.facing !== OPPOSITE_FACE[clickFaceOnTarget])) return null;
    }
    // A click on a matching exposed slab would merge it in the reference cell.
    if (name.endsWith('_slab') && refBlock?.name === name) {
      const type = refBlock.properties?.type;
      if ((type === 'bottom' && (clickFaceOnTarget === 'down' || (extra.half === 'top' && clickFaceOnTarget !== 'up')))
        || (type === 'top' && (clickFaceOnTarget === 'up' || (extra.half === 'bottom' && clickFaceOnTarget !== 'down')))) return null;
    }
    return {
      targetPos,
      referencePos,
      face: OPPOSITE_FACE[clickFaceOnTarget],
      ...(isInteractiveBlock(refBlock?.name) ? { sneak: true } : {}),
      ...extra,
    };
  };

  // 1. Double slabs: place bottom slab first, or click existing single slab to combine into double.
  if (name.endsWith('_slab') && props.type === 'double') {
    if (existing?.known && existing.name === name) {
      const currentType = String(existing.properties?.type);
      if (currentType === 'bottom' || currentType === 'top') {
        return {
          targetPos,
          referencePos: targetPos,
          face: currentType === 'bottom' ? 'up' : 'down',
          half: currentType === 'bottom' ? 'top' : 'bottom',
          sneak: false,
        };
      }
      return null;
    }
    const first = buildCandidate('down', { half: 'bottom', secondPassDoubleSlab: true })
      ?? buildCandidate('north', { half: 'bottom', secondPassDoubleSlab: true })
      ?? buildCandidate('south', { half: 'bottom', secondPassDoubleSlab: true })
      ?? buildCandidate('east', { half: 'bottom', secondPassDoubleSlab: true })
      ?? buildCandidate('west', { half: 'bottom', secondPassDoubleSlab: true })
      ?? buildCandidate('up', { half: 'top', secondPassDoubleSlab: true });
    return first;
  }

  // 2. Single slabs (top / bottom).
  if (name.endsWith('_slab') && (props.type === 'top' || props.type === 'bottom')) {
    const wantHalf = props.type;
    const preferredOrder: BlockFace[] = wantHalf === 'top'
      ? ['up', 'north', 'south', 'east', 'west']
      : ['down', 'north', 'south', 'east', 'west'];
    for (const side of preferredOrder) {
      const plan = buildCandidate(side, {
        ...(side === 'up' || side === 'down' ? {} : { half: wantHalf }),
      });
      if (plan) return plan;
    }
    return null;
  }

  if (name.endsWith('_door') || ['torch', 'redstone_torch', 'soul_torch'].includes(name)) {
    const below = readBlock({ ...targetPos, y: targetPos.y - 1 });
    if (!name.endsWith('_door')) {
      const post = below?.name?.endsWith('_fence') || below?.name?.endsWith('_wall');
      return supportsTop(below) || post ? buildCandidate('down') : null;
    }
    if (!supportsTop(below) || (existing?.known && !isReplaceableBlock(existing.name))) return null;
    if (props.half && props.half !== 'lower') return null;
    const above = readBlock({ ...targetPos, y: targetPos.y + 1 });
    if (!above?.known || !isReplaceableBlock(above.name)) return null;
    const facing = props.facing ?? 'north';
    if (facing !== 'north' && facing !== 'south' && facing !== 'east' && facing !== 'west') return null;
    return buildCandidate('down', { lookYaw: lookYawForDirection(facing), lookPitch: -0.25 });
  }
  if (name.endsWith('wall_torch') && !props.facing) {
    return buildCandidate('north') ?? buildCandidate('south') ?? buildCandidate('east') ?? buildCandidate('west');
  }
  if (name.endsWith('wall_torch') && !oppositeCardinal(props.facing)) return null;

  // 3. Wall-mounted blocks require clicking the wall block behind them (`opposite(facing)`).
  if (isWallMounted(name) && (props.facing === 'north' || props.facing === 'south' || props.facing === 'east' || props.facing === 'west')) {
    const back = oppositeCardinal(props.facing)!;
    return buildCandidate(back);
  }

  // 4. Axis blocks (logs, pillars, chains, hay_block): clicking along the axis sets the axis property.
  if (props.axis === 'x' || props.axis === 'y' || props.axis === 'z') {
    const order: BlockFace[] = props.axis === 'y'
      ? ['down', 'up']
      : props.axis === 'x'
        ? ['east', 'west']
        : ['north', 'south'];
    for (const side of order) {
      const plan = buildCandidate(side);
      if (plan) return plan;
    }
    return null;
  }

  // 5. Directional blocks (stairs, trapdoors, doors, furnaces, chests, repeaters, pistons, observers, etc.).
  const lookOverrides: { lookYaw?: number; lookPitch?: number; half?: 'top' | 'bottom' } = {};
  if (props.half === 'top' || props.half === 'bottom') {
    lookOverrides.half = props.half;
  }
  if (props.facing === 'north' || props.facing === 'south' || props.facing === 'east' || props.facing === 'west') {
    const lookDir = TOWARD_PLAYER_BLOCKS.has(name)
      ? (oppositeCardinal(props.facing) ?? props.facing)
      : props.facing;
    lookOverrides.lookYaw = lookYawForDirection(lookDir);
    lookOverrides.lookPitch = lookOverrides.half === 'top' ? 0.25 : -0.25;
  } else if (props.facing === 'up') {
    lookOverrides.lookPitch = -Math.PI / 2 + 0.05;
  } else if (props.facing === 'down') {
    lookOverrides.lookPitch = Math.PI / 2 - 0.05;
  }

  const faceOrder: BlockFace[] = lookOverrides.half === 'top'
    ? ['up', 'north', 'south', 'east', 'west', 'down']
    : ['down', 'north', 'south', 'east', 'west', 'up'];

  for (const side of faceOrder) {
    if (name.endsWith('_stairs') && ((props.half === 'top' && side === 'down')
      || (props.half === 'bottom' && side === 'up'))) continue;
    const needsSideHalf = lookOverrides.half && side !== 'up' && side !== 'down';
    const plan = buildCandidate(side, {
      ...(needsSideHalf ? { half: lookOverrides.half } : {}),
      ...(lookOverrides.lookYaw !== undefined ? { lookYaw: lookOverrides.lookYaw } : {}),
      ...(lookOverrides.lookPitch !== undefined ? { lookPitch: lookOverrides.lookPitch } : {}),
    });
    if (plan) return plan;
  }
  return null;
}

/**
 * Find a walkable nearby stand position within reach of `targetPos` that does not collide with `targetPos` itself.
 */
export function findStandCandidates(
  targetPos: GridPoint,
  botPos: GridPoint,
  readBlock: (pos: GridPoint) => WorldBlockView | null,
  referencePos?: GridPoint,
  avoidStands?: ReadonlySet<string>,
): GridPoint[] {
  const isPassable = (b: WorldBlockView | null) => Boolean(b?.known && isReplaceableBlock(b.name)
    && !['water', 'lava', 'bubble_column'].includes(b.name!));
  const checkRefs: GridPoint[] = referencePos
    ? [referencePos]
    : Object.values(FACE_DELTAS)
      .map(d => ({ x: targetPos.x + d.x, y: targetPos.y + d.y, z: targetPos.z + d.z }))
      .filter(pos => isSolidSupport(readBlock(pos)));

  const candidates: Array<{ pos: GridPoint; score: number }> = [];
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      for (let dz = -4; dz <= 4; dz++) {
        const horizDist = Math.hypot(dx, dz);
        if (horizDist < 1.2 || horizDist > 3.5) continue;
        const x = targetPos.x + dx;
        const y = targetPos.y + dy;
        const z = targetPos.z + dz;
        if (avoidStands?.has([x, y, z].join(','))) continue;
        // Avoid standing in the target column, and ensure the actual reference block(s) stay inside eye reach.
        if (x === targetPos.x && z === targetPos.z && (y === targetPos.y || y + 1 === targetPos.y)) continue;
        if (checkRefs.some(ref =>
          Math.hypot(x + 0.5 - (ref.x + 0.5), y + 1.62 - (ref.y + 0.5), z + 0.5 - (ref.z + 0.5)) > 3.9,
        )) continue;

        const floor = readBlock({ x, y: y - 1, z });
        const feet = readBlock({ x, y, z });
        const head = readBlock({ x, y: y + 1, z });
        if (!supportsTop(floor) || !isPassable(feet) || !isPassable(head)) continue;

        const reachDist = Math.hypot(x + 0.5 - (targetPos.x + 0.5), y + 1.62 - (targetPos.y + 0.5), z + 0.5 - (targetPos.z + 0.5));
        if (reachDist > 3.9) continue;
        const walkDist = Math.hypot(x - botPos.x, y - botPos.y, z - botPos.z);
        // This is an occlusion cost, not a reachability guarantee. Sample only the
        // short eye-to-target ray, never scan the full path from a distant bot.
        let penalty = 0;
        const steps = Math.ceil(reachDist * 2);
        for (let i = 1; i < steps; i++) {
          const t = i / steps;
          const p = {
            x: Math.floor(x + 0.5 - dx * t),
            y: Math.floor(y + 1.62 - (dy + 1.12) * t),
            z: Math.floor(z + 0.5 - dz * t),
          };
          if (p.x === targetPos.x && p.y === targetPos.y && p.z === targetPos.z) break;
          const block = readBlock(p);
          if (isPassable(block)) continue;
          penalty = block?.name?.endsWith('_door') && block.properties?.open === true ? 3 : 8;
          break;
        }
        // Also penalise the first few cells on the approach. An open door's
        // hinge can still obstruct a path along the wall (12-25 incident).
        const approachSteps = Math.ceil(walkDist * 2);
        for (let i = 1; i < Math.min(approachSteps, 9); i++) {
          const t = i / approachSteps;
          const px = Math.floor(botPos.x + (x + 0.5 - botPos.x) * t);
          const pz = Math.floor(botPos.z + (z + 0.5 - botPos.z) * t);
          const py = Math.floor(botPos.y + (y - botPos.y) * t);
          const feetBlock = readBlock({ x: px, y: py, z: pz });
          const headBlock = readBlock({ x: px, y: py + 1, z: pz });
          if (feetBlock?.name?.endsWith('_door') || headBlock?.name?.endsWith('_door')) {
            penalty += 5;
            break;
          }
          if (!isPassable(feetBlock) || !isPassable(headBlock)) {
            penalty += 3;
            break;
          }
        }
        candidates.push({ pos: { x, y, z }, score: walkDist + Math.abs(dy) * 0.6 + penalty });
      }
    }
  }

  candidates.sort((a, b) => a.score - b.score);
  return candidates.slice(0, 6).map(c => c.pos);
}

export function findStandPosition(
  targetPos: GridPoint,
  botPos: GridPoint,
  readBlock: (pos: GridPoint) => WorldBlockView | null,
  referencePos?: GridPoint,
  avoidStands?: ReadonlySet<string>,
): GridPoint | null {
  return findStandCandidates(targetPos, botPos, readBlock, referencePos, avoidStands)[0] ?? null;
}
