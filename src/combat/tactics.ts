import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { DANGER_BLOCKS } from '../navigation/profiles.js';
import { EXPLOSIVE_THREATS, RANGED_HOSTILES } from './profiles.js';

export type CombatTickInput = {
  now: number;
  elapsedMs: number;
  health: number;
  food: number;
  retreatHealth: number;
  reengageHealth: number;
  retreating: boolean;
  targetName: string;
  targetDist: number;
  eyeDist: number;
  awayYaw: number;
  cooldownMs: number;
  lastHitAt: number;
  allowShield: boolean;
  hasShield: boolean;
  allowEat: boolean;
  bestFood?: string;
  playerTooClose: boolean;
  rangedNearby: boolean;
  safeLeft: boolean;
  safeRight: boolean;
  safeBack: boolean;
};

export type CombatTactic =
  | { kind: 'eat'; item: string }
  | { kind: 'retreat'; awayYaw: number; raiseShield: boolean; sprint: boolean }
  | { kind: 'creeper_kite'; awayYaw: number; raiseShield: boolean }
  | { kind: 'shield_block'; faceTarget: boolean }
  | { kind: 'melee_strike'; sprintTap: boolean }
  | { kind: 'strafe_and_space'; strafe: 'left' | 'right' | 'none'; back: boolean }
  | { kind: 'chase' };

/** Rank nearby threats: creepers and shooters close to the bot or defended player come first. */
export function scoreThreat(
  botPos: { x: number; y: number; z: number },
  entity: { name?: string; position?: { x: number; y: number; z: number } },
  protectPos?: { x: number; y: number; z: number } | null,
): number {
  const pos = entity.position;
  if (!pos) return -Infinity;
  const dist = Math.hypot(pos.x - botPos.x, pos.y - botPos.y, pos.z - botPos.z);
  let score = 20 / Math.max(1, dist);
  if (entity.name && EXPLOSIVE_THREATS.has(entity.name) && dist <= 7) score += 35;
  if (entity.name && RANGED_HOSTILES.has(entity.name)) score += 20;
  if (protectPos) {
    const pDist = Math.hypot(pos.x - protectPos.x, pos.y - protectPos.y, pos.z - protectPos.z);
    score += 30 / Math.max(1, pDist);
  }
  return score;
}

/** Check 1..2 steps along a horizontal unit direction so tactical strafing never walks into lava or cliffs. */
export function isStrafeDirectionSafe(bot: Bot, dirX: number, dirZ: number): boolean {
  const pos = bot.entity?.position;
  if (!pos || typeof bot.blockAt !== 'function') return false;
  const baseY = Math.floor(pos.y);

  for (const dist of [1, 2]) {
    const bx = Math.floor(pos.x + dirX * dist);
    const bz = Math.floor(pos.z + dirZ * dist);
    let feet: any;
    let head: any;
    let below1: any;
    let below2: any;
    try {
      feet = bot.blockAt(new Vec3(bx, baseY, bz), false);
      head = bot.blockAt(new Vec3(bx, baseY + 1, bz), false);
      below1 = bot.blockAt(new Vec3(bx, baseY - 1, bz), false);
      below2 = bot.blockAt(new Vec3(bx, baseY - 2, bz), false);
    } catch {
      return false;
    }
    if (!feet || !head || !below1) return false;
    if (DANGER_BLOCKS.has(feet.name) || DANGER_BLOCKS.has(head.name) || DANGER_BLOCKS.has(below1.name)) return false;
    if (feet.boundingBox === 'block' && head.boundingBox === 'block') return false;
    if (below1.boundingBox !== 'block') {
      if (!below2 || below2.boundingBox !== 'block' || DANGER_BLOCKS.has(below2.name)) return false;
    }
  }
  return true;
}

/** Deterministic per-tick tactic selection adapting 1.9+ cooldowns, shield timing, creeper kiting, and heal-retreat. */
export function decideCombatTactic(input: CombatTickInput): CombatTactic {
  const mustRetreat = input.health <= input.retreatHealth
    || (input.retreating && input.health < input.reengageHealth);
  if (mustRetreat) {
    if (input.allowEat && input.bestFood && input.food < 20 && input.targetDist >= 3.6) {
      return { kind: 'eat', item: input.bestFood };
    }
    return {
      kind: 'retreat',
      awayYaw: input.awayYaw,
      raiseShield: input.allowShield && input.hasShield && (input.rangedNearby || input.targetDist <= 5.0),
      sprint: input.food > 6,
    };
  }

  const elapsedSinceHit = input.now - input.lastHitAt;
  const cooldownReady = elapsedSinceHit >= input.cooldownMs;

  if (input.targetName === 'creeper') {
    if (elapsedSinceHit < 950 || (input.targetDist <= 3.3 && !cooldownReady)) {
      return {
        kind: 'creeper_kite',
        awayYaw: input.awayYaw,
        raiseShield: input.allowShield && input.hasShield && input.targetDist <= 3.6,
      };
    }
    if (input.eyeDist <= 3.0 && cooldownReady && !input.playerTooClose) {
      return { kind: 'melee_strike', sprintTap: true };
    }
  }

  if (input.allowShield && input.hasShield) {
    const isRanged = RANGED_HOSTILES.has(input.targetName);
    if (isRanged && input.targetDist > 3.1 && input.targetDist <= 14 && (input.elapsedMs % 1300) < 450) {
      return { kind: 'shield_block', faceTarget: true };
    }
    const cooldownRemaining = input.cooldownMs - elapsedSinceHit;
    if (input.targetDist <= 3.2 && cooldownRemaining > 220) {
      return { kind: 'shield_block', faceTarget: true };
    }
  }

  if (input.eyeDist <= 3.0 && cooldownReady && !input.playerTooClose) {
    return { kind: 'melee_strike', sprintTap: true };
  }

  if (input.targetDist <= 3.2) {
    const wantRight = Math.floor(input.elapsedMs / 1400) % 2 === 1;
    let strafe: 'left' | 'right' | 'none' = 'none';
    if (wantRight && input.safeRight) strafe = 'right';
    else if (!wantRight && input.safeLeft) strafe = 'left';
    else if (input.safeRight) strafe = 'right';
    else if (input.safeLeft) strafe = 'left';
    const back = input.targetDist < 2.1 && input.safeBack;
    return { kind: 'strafe_and_space', strafe, back };
  }

  return { kind: 'chase' };
}
