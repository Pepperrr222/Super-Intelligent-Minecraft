import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import type { Context } from '../executor.js';
import {
  DANGER_BLOCKS,
  LAVA_BLOCKS,
  SCAFFOLDING_PRIORITY,
  isDangerBlockName,
  isDamagingFallerName,
  isEncapsulatingSoftCover,
  isGravityBlockName,
  isHardRockTerrain,
  isLavaBlockName,
  isNaturalTerrainBlock,
  isPassageOrClimbableBlock,
  isSoftNaturalCover,
  isUnbreakableBlockName,
} from './profiles.js';

const CARDINALS = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

const TOOL_TIERS = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'];
const SHOVEL_BLOCKS = new Set([
  'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'mud', 'sand', 'red_sand',
  'gravel', 'clay', 'snow', 'snow_block', 'soul_sand', 'soul_soil',
]);
const ESCAPE_CAVE_ORES = new Set([
  'coal_ore', 'deepslate_coal_ore',
  'copper_ore', 'deepslate_copper_ore',
  'iron_ore', 'deepslate_iron_ore',
  'gold_ore', 'deepslate_gold_ore', 'nether_gold_ore',
  'redstone_ore', 'deepslate_redstone_ore',
  'lapis_ore', 'deepslate_lapis_ore',
  'nether_quartz_ore',
]);

async function equipBestDigTool(bot: Bot, block: BlockLike, ctx: Context): Promise<void> {
  ctx.check();
  const kind = (isHardRockTerrain(block.name) || ESCAPE_CAVE_ORES.has(block.name))
    ? 'pickaxe'
    : SHOVEL_BLOCKS.has(block.name)
      ? 'shovel'
      : undefined;
  if (!kind || typeof bot.equip !== 'function') return;
  const items = bot.inventory?.items?.() ?? [];
  for (const tier of TOOL_TIERS) {
    const name = tier + '_' + kind;
    if (bot.heldItem?.name === name) return;
    const tool = items.find(item => item.name === name && item.count > 0);
    if (!tool) continue;
    try {
      await bot.equip(tool, 'hand');
    } catch (error) {
      ctx.check();
      if (error instanceof Error && (error.name === 'AbortError' || ('code' in error && error.code === 'CANCELLED'))) throw error;
      // A failed equipment change leaves digging with the current hand available.
    }
    ctx.check();
    return;
  }
}

function hasPickaxe(bot: Bot): boolean {
  try {
    return (bot.inventory?.items?.() ?? []).some(
      i => typeof i?.name === 'string' && i.name.endsWith('_pickaxe') && i.count > 0,
    );
  } catch {
    return false;
  }
}

export function findScaffoldingItem(bot: Bot): NonNullable<Bot['heldItem']> | null {
  try {
    const items = bot.inventory?.items?.() ?? [];
    for (const name of SCAFFOLDING_PRIORITY) {
      const found = items.find(i => i?.name === name && i.count > 0);
      if (found) return found;
    }
  } catch {
    return null;
  }
  return null;
}

export function countScaffoldingItems(bot: Bot): number {
  try {
    const items = bot.inventory?.items?.() ?? [];
    return items.filter(i => typeof i?.name === 'string' && SCAFFOLDING_PRIORITY.includes(i.name))
      .reduce((n, i) => n + (i.count > 0 ? i.count : 0), 0);
  } catch {
    return 0;
  }
}

export async function clearEncapsulatingSoftCover(bot: Bot, ctx: Context): Promise<number> {
  if (typeof bot.blockAt !== 'function' || typeof bot.canDigBlock !== 'function' || typeof bot.dig !== 'function' || !bot.entity?.position) {
    return 0;
  }
  let cleared = 0;
  const feet = bot.entity.position.floored();
  for (const cell of [feet.offset(0, 1, 0), feet]) {
    const cover = bot.blockAt(cell, false);
    if (cover && isEncapsulatingSoftCover(cover) && bot.canDigBlock(cover) && cover.diggable) {
      try {
        await bot.dig(cover, 'ignore');
        cleared++;
      } catch (err) {
        if (ctx.signal.aborted) throw err;
      }
      ctx.check();
    }
  }
  return cleared;
}

/**
 * Runtime brake sensor: checks 0.65 and 1.1 blocks along active movement vector
 * for exposed lava/flowing lava so pathfinder overshoot cannot carry the bot in.
 * Returns false if the bot is already standing inside lava (never blocks escape).
 */
export function isImmediateLavaAhead(bot: Bot): boolean {
  const entity = bot.entity as (typeof bot.entity & { isInLava?: boolean }) | undefined;
  const pos = entity?.position;
  if (!pos || typeof bot.blockAt !== 'function') return false;
  if (entity?.isInLava === true) return false;

  const baseX = Math.floor(pos.x);
  const baseY = Math.floor(pos.y + 0.1);
  const baseZ = Math.floor(pos.z);
  try {
    const feet = bot.blockAt(new Vec3(baseX, baseY, baseZ), false);
    if (isLavaBlockName(feet?.name)) return false;
  } catch {
    return false;
  }

  const vel = entity?.velocity;
  const speedSq = vel ? vel.x * vel.x + vel.z * vel.z : 0;
  let dirX = 0;
  let dirZ = 0;
  if (speedSq > 0.008) {
    const len = Math.sqrt(speedSq);
    dirX = vel!.x / len;
    dirZ = vel!.z / len;
  } else if ((bot as any).controlState?.forward && typeof entity?.yaw === 'number') {
    dirX = -Math.sin(entity.yaw);
    dirZ = -Math.cos(entity.yaw);
  } else {
    return false;
  }

  for (const dist of [0.65, 1.1]) {
    const ax = Math.floor(pos.x + dirX * dist);
    const az = Math.floor(pos.z + dirZ * dist);
    if (ax === baseX && az === baseZ) continue;
    for (const dy of [0, -1]) {
      try {
        const b = bot.blockAt(new Vec3(ax, baseY + dy, az), false);
        if (b?.name && LAVA_BLOCKS.has(b.name)) return true;
      } catch {
        // ignore unloaded probes
      }
    }
  }
  return false;
}

export type PillarUpResult = {
  climbed: number;
  position: Vec3;
  reason?: 'NO_SCAFFOLDING' | 'LAVA_ADJACENT' | 'CEILING_BLOCKED' | 'NO_SUPPORT_BELOW' | 'JUMP_TIMEOUT' | 'PLACE_UNCONFIRMED';
};

/**
 * Hitbox-safe 1x1 vertical pillaring for MC 1.21.1:
 * waits for bot.entity.position.y >= floorY + 1.01 before calling placeBlock(),
 * inspects neighbors & ceiling for lava/falling blocks, and confirms block placement.
 */
export async function pillarUp(bot: Bot, levels: number, ctx: Context): Promise<PillarUpResult> {
  const targetLevels = Math.max(1, Math.min(16, Math.floor(levels)));
  if (!bot.entity?.position || typeof bot.blockAt !== 'function') {
    return { climbed: 0, position: new Vec3(0, 0, 0), reason: 'NO_SUPPORT_BELOW' };
  }

  ctx.cleanup(() => {
    bot.clearControlStates?.();
    bot.stopDigging?.();
  });

  let climbed = 0;
  for (let i = 0; i < targetLevels; i++) {
    ctx.check();
    const item = findScaffoldingItem(bot);
    if (!item) return { climbed, position: bot.entity.position.clone(), reason: 'NO_SCAFFOLDING' };

    const groundDeadline = Date.now() + 600;
    while ((bot.entity as any).onGround === false && Date.now() < groundDeadline) {
      await ctx.sleep(20);
      ctx.check();
    }

    const base = bot.entity.position.floored();
    const feetBlock = bot.blockAt(base, false);
    if (feetBlock && isPassageOrClimbableBlock(feetBlock.name)) {
      return { climbed, position: bot.entity.position.clone(), reason: 'NO_SUPPORT_BELOW' };
    }
    if (feetBlock && feetBlock.name !== 'air' && feetBlock.boundingBox !== 'block'
      && isSoftNaturalCover(feetBlock.name) && typeof bot.dig === 'function' && feetBlock.diggable !== false) {
      await equipBestDigTool(bot, feetBlock, ctx);
      ctx.check();
      try {
        await bot.dig(feetBlock, 'ignore');
      } catch (err) {
        if (ctx.signal.aborted) throw err;
      }
      ctx.check();
    }

    const centerX = base.x + 0.5;
    const centerZ = base.z + 0.5;
    const offX = centerX - bot.entity.position.x;
    const offZ = centerZ - bot.entity.position.z;
    if (Math.hypot(offX, offZ) > 0.18 && typeof bot.look === 'function' && typeof bot.setControlState === 'function') {
      const alignYaw = Math.atan2(-offX, -offZ);
      await bot.look(alignYaw, 0, true);
      ctx.check();
      bot.setControlState('sneak', true);
      bot.setControlState('forward', true);
      try {
        const alignDeadline = Date.now() + 260;
        while (Date.now() < alignDeadline) {
          const dx = centerX - bot.entity.position.x;
          const dz = centerZ - bot.entity.position.z;
          if (Math.hypot(dx, dz) <= 0.15) break;
          await ctx.sleep(20);
          ctx.check();
        }
      } finally {
        bot.setControlState('forward', false);
        bot.setControlState('sneak', false);
      }
    }

    const cardinals = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const;
    for (const [dx, dz] of cardinals) {
      for (const dy of [0, 1]) {
        const adj = bot.blockAt(new Vec3(base.x + dx, base.y + dy, base.z + dz), false);
        if (isLavaBlockName(adj?.name)) {
          return { climbed, position: bot.entity.position.clone(), reason: 'LAVA_ADJACENT' };
        }
      }
    }

    const ceiling = bot.blockAt(new Vec3(base.x, base.y + 2, base.z), false);
    const aboveCeiling = bot.blockAt(new Vec3(base.x, base.y + 3, base.z), false);
    if (!ceiling || isDangerBlockName(ceiling.name) || isLavaBlockName(aboveCeiling?.name) || isGravityBlockName(aboveCeiling?.name)) {
      return { climbed, position: bot.entity.position.clone(), reason: 'CEILING_BLOCKED' };
    }

    if (ceiling.boundingBox === 'block' || (ceiling as any).physical) {
      const needsPick = isHardRockTerrain(ceiling.name) || ESCAPE_CAVE_ORES.has(ceiling.name);
      const canClear = (isSoftNaturalCover(ceiling.name) || isNaturalTerrainBlock(ceiling.name) || ESCAPE_CAVE_ORES.has(ceiling.name))
        && (!needsPick || hasPickaxe(bot))
        && (typeof bot.canDigBlock !== 'function' || bot.canDigBlock(ceiling))
        && ceiling.diggable !== false;
      if (!canClear) return { climbed, position: bot.entity.position.clone(), reason: 'CEILING_BLOCKED' };
      await equipBestDigTool(bot, ceiling, ctx);
      ctx.check();
      if (typeof bot.lookAt === 'function') {
        await bot.lookAt(ceiling.position.offset(0.5, 0.5, 0.5), true);
        ctx.check();
      }
      await bot.dig(ceiling, 'ignore');
      ctx.check();
    }

    const refBlock = bot.blockAt(new Vec3(base.x, base.y - 1, base.z), false);
    if (!refBlock || refBlock.boundingBox !== 'block') {
      return { climbed, position: bot.entity.position.clone(), reason: 'NO_SUPPORT_BELOW' };
    }

    if (bot.heldItem?.name !== item.name && typeof bot.equip === 'function') {
      await bot.equip(item, 'hand');
      ctx.check();
    }

    if (bot.entity.velocity) {
      bot.entity.velocity.x = 0;
      bot.entity.velocity.z = 0;
    }

    // Look straight down BEFORE jumping so the mid-jump placement can pass
    // forceLook:'ignore' and send block_place on the exact apex tick (no smooth lookAt delay).
    if (typeof bot.look === 'function') {
      await bot.look(bot.entity.yaw ?? 0, -Math.PI / 2, true);
      ctx.check();
    } else if (typeof bot.lookAt === 'function') {
      await bot.lookAt(refBlock.position.offset(0.5, 1, 0.5), true);
      ctx.check();
    }

    const placeWithImmediatePacket = async () => {
      const withOpts = (bot as Bot & {
        _placeBlockWithOptions?: (ref: BlockLike, face: Vec3, opts: Record<string, unknown>) => Promise<void>;
      })._placeBlockWithOptions;
      if (typeof withOpts === 'function') {
        await withOpts(refBlock, new Vec3(0, 1, 0), { swingArm: 'right', forceLook: 'ignore' });
      } else {
        await bot.placeBlock(refBlock, new Vec3(0, 1, 0));
      }
    };

    let placedConfirmed = false;
    let jumpTimedOut = false;
    for (let attempt = 0; attempt < 2 && !placedConfirmed; attempt++) {
      if (attempt > 0) {
        const retryGround = Date.now() + 500;
        while ((bot.entity as any).onGround === false && Date.now() < retryGround) {
          await ctx.sleep(20);
          ctx.check();
        }
      }
      bot.setControlState('jump', true);
      try {
        const jumpDeadline = Date.now() + 900;
        while (bot.entity.position.y < base.y + 1.01) {
          if (Date.now() >= jumpDeadline) {
            jumpTimedOut = true;
            break;
          }
          await ctx.sleep(15);
          ctx.check();
        }
        if (jumpTimedOut) break;
        try {
          await placeWithImmediatePacket();
        } catch (err) {
          if (ctx.signal.aborted) throw err;
        }
      } finally {
        bot.setControlState('jump', false);
      }

      ctx.check();
      const confirmDeadline = Date.now() + 350;
      while (Date.now() <= confirmDeadline) {
        const placed = bot.blockAt(new Vec3(base.x, base.y, base.z), false);
        if (placed && placed.name !== 'air' && placed.boundingBox === 'block') {
          placedConfirmed = true;
          break;
        }
        await ctx.sleep(25);
        ctx.check();
      }
    }
    if (jumpTimedOut) {
      return { climbed, position: bot.entity.position.clone(), reason: 'JUMP_TIMEOUT' };
    }
    if (!placedConfirmed) {
      return { climbed, position: bot.entity.position.clone(), reason: 'PLACE_UNCONFIRMED' };
    }
    climbed++;
    if (i + 1 < targetLevels) {
      const settleDeadline = Date.now() + 650;
      while (Date.now() < settleDeadline && ((bot.entity as any).onGround === false || bot.entity.position.y < base.y + 0.98)) {
        await ctx.sleep(20);
        ctx.check();
      }
    }
  }

  return { climbed, position: bot.entity.position.clone() };
}

export type ClosePickupResult = {
  attempted: boolean;
  closed: boolean;
};

/**
 * Close the final gap (~0.55-2.2 blocks) to an uncollected item entity near targetBlock
 * after GoalNear settles on an adjacent block edge, only along a loaded hazard-free path.
 */
export async function closeToDroppedItem(bot: Bot, targetBlock: Vec3, ctx: Context): Promise<ClosePickupResult> {
  const pos = bot.entity?.position;
  if (!pos || typeof bot.blockAt !== 'function') return { attempted: false, closed: false };

  const targetCenter = targetBlock.offset(0.5, 0.5, 0.5);
  const drops = Object.values(bot.entities ?? {})
    .filter(e => e && e !== bot.entity && e.isValid !== false && e.position
      && (e.name === 'item' || (e.type === 'object' && typeof (e as any).getDroppedItem === 'function')))
    .map(e => ({ entity: e, targetDist: e.position.distanceTo(targetCenter) }))
    .filter(entry => entry.targetDist <= 1.85)
    .sort((a, b) => a.targetDist - b.targetDist);

  const chosen = drops[0]?.entity;
  if (!chosen) return { attempted: false, closed: false };

  const hDist = Math.hypot(chosen.position.x - pos.x, chosen.position.z - pos.z);
  const dy = chosen.position.y - pos.y;
  if (hDist < 0.55 || hDist > 2.25 || Math.abs(dy) > 1.25) return { attempted: false, closed: false };

  const baseY = Math.floor(pos.y);
  const steps = Math.max(1, Math.ceil(hDist));
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    const sx = Math.floor(pos.x + (chosen.position.x - pos.x) * t);
    const sz = Math.floor(pos.z + (chosen.position.z - pos.z) * t);
    const feet = bot.blockAt(new Vec3(sx, baseY, sz), false);
    const head = bot.blockAt(new Vec3(sx, baseY + 1, sz), false);
    if (!feet || !head) return { attempted: false, closed: false };
    if (DANGER_BLOCKS.has(feet.name) || DANGER_BLOCKS.has(head.name)) return { attempted: false, closed: false };
    if (feet.boundingBox === 'block' && head.boundingBox === 'block') return { attempted: false, closed: false };
    const below1 = bot.blockAt(new Vec3(sx, baseY - 1, sz), false);
    if (!below1 || DANGER_BLOCKS.has(below1.name)) return { attempted: false, closed: false };
    if (below1.boundingBox !== 'block') {
      const below2 = bot.blockAt(new Vec3(sx, baseY - 2, sz), false);
      if (!below2 || below2.boundingBox !== 'block' || DANGER_BLOCKS.has(below2.name)) {
        return { attempted: false, closed: false };
      }
    }
  }

  ctx.cleanup(() => bot.clearControlStates?.());
  try {
    const deadline = Date.now() + 750;
    while (Date.now() < deadline) {
      ctx.check();
      const live = bot.entities[chosen.id];
      if (!live || live.isValid === false) return { attempted: true, closed: true };
      const curPos = bot.entity.position;
      const dx = live.position.x - curPos.x;
      const dz = live.position.z - curPos.z;
      const curDist = Math.hypot(dx, dz);
      if (curDist <= 0.45) return { attempted: true, closed: true };
      if (isImmediateLavaAhead(bot)) return { attempted: true, closed: false };

      if (typeof bot.look === 'function') {
        await bot.look(Math.atan2(-dx, -dz), 0, true);
        ctx.check();
      }
      bot.setControlState('forward', true);
      bot.setControlState('jump', live.position.y - curPos.y > 0.35);
      await ctx.sleep(50);
    }
  } finally {
    bot.clearControlStates?.();
  }
  return { attempted: true, closed: false };
}

export type AscentHazard = 'LAVA' | 'WATER' | 'GRAVITY_BLOCK' | 'UNBREAKABLE' | 'UNLOADED' | 'DANGER';
export type AscentStop = AscentHazard | 'NO_STEP' | 'DIG_FAILED' | 'STEP_UNCONFIRMED' | 'BUDGET';
export type AscentAttempt = { strategy: 'staircase' | 'pillar'; climbed: number; stopReason?: AscentStop };

function ascentHazardOf(block: { name?: string } | null | undefined, allowSoftGravity = false): AscentHazard | null {
  if (!block) return 'UNLOADED';
  const name = block.name;
  if (isLavaBlockName(name) || name === 'fire' || name === 'soul_fire') return 'LAVA';
  if (name === 'water' || name === 'flowing_water' || name === 'bubble_column') return 'WATER';
  if (isDamagingFallerName(name)) return 'DANGER';
  if (isGravityBlockName(name)) return allowSoftGravity ? null : 'GRAVITY_BLOCK';
  if (isUnbreakableBlockName(name)) return 'UNBREAKABLE';
  if (isDangerBlockName(name)) return 'DANGER';
  return null;
}

/**
 * Look up the column (x, z) from y+1 to y+height+2 before digging upward. The two-block margin
 * above the intended exit stops the bot from breaking into the floor of a lake or a lava pool.
 */
export function peekAscentHazard(
  bot: Bot,
  x: number,
  y: number,
  z: number,
  height: number,
  allowSoftGravity = false,
): AscentHazard | null {
  if (typeof bot.blockAt !== 'function') return 'UNLOADED';
  for (let yy = y + 1; yy <= y + height + 2; yy++) {
    let block: { name?: string } | null = null;
    try {
      block = bot.blockAt(new Vec3(x, yy, z), false);
    } catch {
      return 'UNLOADED';
    }
    const hazard = ascentHazardOf(block, allowSoftGravity);
    if (hazard) return hazard;
  }
  return null;
}

type BlockLike = NonNullable<ReturnType<Bot['blockAt']>>;

function blocksStep(block: BlockLike | null | undefined): boolean {
  if (!block) return true;
  return block.boundingBox === 'block' || (block as any).physical === true || isEncapsulatingSoftCover(block);
}

function stepDiggable(bot: Bot, block: BlockLike | null | undefined, allowTerrainDig: boolean): boolean {
  if (!block?.name) return false;
  if (isDangerBlockName(block.name) || isUnbreakableBlockName(block.name)) return false;
  const natural = isSoftNaturalCover(block.name)
    || (allowTerrainDig && (isNaturalTerrainBlock(block.name) || ESCAPE_CAVE_ORES.has(block.name)));
  if (!natural) return false;
  if ((isHardRockTerrain(block.name) || ESCAPE_CAVE_ORES.has(block.name)) && !hasPickaxe(bot)) return false;
  if (typeof bot.canDigBlock === 'function' && !bot.canDigBlock(block)) return false;
  return block.diggable !== false;
}

export type StepUpResult = { climbed: boolean; reason?: AscentStop };

/**
 * One staircase level: dig the ceiling above the head plus two blocks in a supported neighbouring
 * column, then jump onto it. Each level re-checks the column above for fluids and falling blocks.
 */
export async function digStepUp(
  bot: Bot,
  ctx: Context,
  allowTerrainDig = true,
  preferDir?: { x: number; z: number },
  allowSoftGravity = false,
): Promise<StepUpResult> {
  if (typeof bot.blockAt !== 'function' || typeof bot.dig !== 'function' || !bot.entity?.position) {
    return { climbed: false, reason: 'NO_STEP' };
  }
  ctx.cleanup(() => {
    bot.clearControlStates?.();
    bot.stopDigging?.();
  });
  const groundDeadline = Date.now() + 600;
  while ((bot.entity as any).onGround === false && Date.now() < groundDeadline) {
    await ctx.sleep(20);
    ctx.check();
  }
  const base = bot.entity.position.floored();
  const at = (dx: number, dy: number, dz: number) => {
    try {
      return bot.blockAt(new Vec3(base.x + dx, base.y + dy, base.z + dz), false);
    } catch {
      return null;
    }
  };

  let firstHazard: AscentHazard | null = null;
  const candidates: Array<{ dx: number; dz: number; cells: Vec3[]; score: number }> = [];
  for (const [dx, dz] of CARDINALS) {
    if (!blocksStep(at(dx, 0, dz))) continue;
    const hazard = peekAscentHazard(bot, base.x + dx, base.y, base.z + dz, 2, allowSoftGravity)
      ?? peekAscentHazard(bot, base.x, base.y, base.z, 2, allowSoftGravity);
    if (hazard) {
      firstHazard ??= hazard;
      continue;
    }
    const cells: Vec3[] = [];
    let usable = true;
    for (const [cx, cy, cz] of [[dx, 2, dz], [0, 2, 0], [dx, 1, dz]] as const) {
      const block = at(cx, cy, cz);
      if (blocksStep(block)) {
        if (!stepDiggable(bot, block, allowTerrainDig)) {
          usable = false;
          break;
        }
        cells.push(new Vec3(base.x + cx, base.y + cy, base.z + cz));
      }
    }
    if (!usable) continue;
    const score = cells.length * 10 - (preferDir ? (dx * preferDir.x + dz * preferDir.z) * 4 : 0);
    candidates.push({ dx, dz, cells, score });
  }
  candidates.sort((a, b) => a.score - b.score);
  if (candidates.length === 0) return { climbed: false, reason: firstHazard ?? 'NO_STEP' };

  let lastFailReason: AscentStop = 'NO_STEP';
  for (const best of candidates) {
    let digFailed = false;
    for (const cell of best.cells) {
      const maxColumnClears = allowSoftGravity ? 8 : 1;
      for (let clearPass = 0; clearPass < maxColumnClears; clearPass++) {
        const block = at(cell.x - base.x, cell.y - base.y, cell.z - base.z);
        if (!blocksStep(block)) break;
        if (!block || !stepDiggable(bot, block, allowTerrainDig)) {
          lastFailReason = 'NO_STEP';
          digFailed = true;
          break;
        }
        const aboveBlock = at(cell.x - base.x, cell.y - base.y + 1, cell.z - base.z);
        const mayDropGravity = allowSoftGravity && isGravityBlockName(aboveBlock?.name) && !isDamagingFallerName(aboveBlock?.name);
        await equipBestDigTool(bot, block, ctx);
        ctx.check();
        if (typeof bot.lookAt === 'function') {
          await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true);
          ctx.check();
        }
        try {
          await bot.dig(block, 'ignore');
        } catch (err) {
          if (ctx.signal.aborted) throw err;
          lastFailReason = 'DIG_FAILED';
          digFailed = true;
          break;
        }
        ctx.check();
        if (!mayDropGravity) break;
        // Let any falling sand/gravel settle into this cell so we clear the whole column cleanly.
        await ctx.sleep(280);
        ctx.check();
      }
      if (digFailed) break;
    }
    if (digFailed) continue;

    if (typeof bot.look === 'function') {
      const p = bot.entity.position;
      await bot.look(Math.atan2(-(base.x + best.dx + 0.5 - p.x), -(base.z + best.dz + 0.5 - p.z)), 0, true);
      ctx.check();
    }
    bot.setControlState('jump', true);
    bot.setControlState('forward', true);
    try {
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        await ctx.sleep(20);
        ctx.check();
        const p = bot.entity.position;
        if (p.y >= base.y + 0.9 && Math.floor(p.x) === base.x + best.dx && Math.floor(p.z) === base.z + best.dz) {
          bot.setControlState('forward', false);
          break;
        }
      }
    } finally {
      bot.setControlState('jump', false);
      bot.setControlState('forward', false);
    }
    const settle = Date.now() + 700;
    while (Date.now() < settle && (bot.entity as any).onGround === false) {
      await ctx.sleep(20);
      ctx.check();
    }
    if (bot.entity.position.floored().y >= base.y + 1) return { climbed: true };
    lastFailReason = 'STEP_UNCONFIRMED';
  }
  return { climbed: false, reason: lastFailReason };
}

export type AscendResult = { climbed: number; position: Vec3; stopReason?: AscentStop };

/** Climb `levels` by digging a staircase; stops at the first level that fails or runs out of budget. */
export async function ascendStaircase(
  bot: Bot,
  levels: number,
  ctx: Context,
  options: { allowTerrainDig?: boolean; allowSoftGravity?: boolean; stopBefore?: number; preferDir?: { x: number; z: number } } = {},
): Promise<AscendResult> {
  const target = Math.max(1, Math.min(16, Math.floor(levels)));
  const allowSoftGravity = options.allowSoftGravity === true;
  let climbed = 0;
  for (let i = 0; i < target; i++) {
    ctx.check();
    if (!bot.entity?.position) return { climbed, position: new Vec3(0, 0, 0), stopReason: 'NO_STEP' };
    if (options.stopBefore !== undefined && Date.now() + 1400 > options.stopBefore) {
      return { climbed, position: bot.entity.position.clone(), stopReason: 'BUDGET' };
    }
    const node = bot.entity.position.floored();
    const hazard = peekAscentHazard(bot, node.x, node.y, node.z, 1, allowSoftGravity);
    if (hazard) return { climbed, position: bot.entity.position.clone(), stopReason: hazard };
    const step = await digStepUp(bot, ctx, options.allowTerrainDig ?? true, options.preferDir, allowSoftGravity);
    if (!step.climbed) return { climbed, position: bot.entity.position.clone(), stopReason: step.reason };
    climbed++;
  }
  return { climbed, position: bot.entity.position.clone() };
}
