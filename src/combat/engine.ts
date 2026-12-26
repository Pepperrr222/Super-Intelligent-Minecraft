import type { Bot } from 'mineflayer';
import pathfinderPackage from 'mineflayer-pathfinder';
import { ActionError, type Context } from '../executor.js';
import { isImmediateLavaAhead, type Navigator } from '../navigation/index.js';
import {
  COMBAT_ARMOR_SLOTS,
  RANGED_HOSTILES,
  findBestFood,
  getWeaponCooldownMs,
  hasShieldEquipped,
  isPlayerEntity,
  selectBestMeleeWeapon,
} from './profiles.js';
import { type CombatTactic, decideCombatTactic, isStrafeDirectionSafe } from './tactics.js';

const { goals } = pathfinderPackage;

export type EngageEntityRequest = {
  entityId: number;
  durationMs?: number;
  retreatHealth?: number;
  reengageHealth?: number;
  allowShield?: boolean;
  allowEat?: boolean;
  allowPlayerTarget?: boolean;
  playerSweepGuardDistance?: number;
  maxRange?: number;
};

export type EngageOutcome =
  | 'target_gone'
  | 'target_out_of_range'
  | 'retreated_low_health'
  | 'timeout';

export type EngageEntityResult = {
  evidence: 'combat_engagement_completed';
  entityId: number;
  targetName: string;
  outcome: EngageOutcome;
  swings: number;
  shieldBlocks: number;
  foodsEaten: number;
  retreated: boolean;
  durationMs: number;
  targetGone: boolean;
};

function targetAimPoint(entity: NonNullable<Bot['entity']>) {
  const height = typeof entity.height === 'number' && Number.isFinite(entity.height) && entity.height > 0
    ? entity.height
    : 1.8;
  return entity.position.offset(0, height * 0.6, 0);
}

/**
 * Standalone, single-lease combat engine integrating 1.9+ per-weapon cooldowns,
 * active shield blocking with guaranteed release on exit, creeper hit-and-kite,
 * terrain-safe strafing, and low-HP retreat/eat/reengage loops.
 */
export class CombatEngine {
  private _active = false;
  get active(): boolean {
    return this._active;
  }

  constructor(private bot: Bot, private navigator: Navigator) {}

  private async prepareLoadout(allowShield: boolean, ctx: Context): Promise<string | undefined> {
    const b = this.bot;
    if (!b.currentWindow && typeof b.equip === 'function') {
      const invItems = (b.inventory?.items?.() ?? []).filter(i => i && i.count > 0);
      for (const armorSlot of COMBAT_ARMOR_SLOTS) {
        const current = b.inventory?.slots?.[armorSlot.slot];
        const currentTier = current?.name ? (armorSlot.tiers[current.name] ?? 0) : 0;
        let bestItem: any = null;
        let bestTier = currentTier;
        for (const item of invItems) {
          const tier = armorSlot.tiers[item.name] ?? 0;
          if (tier > bestTier) {
            bestTier = tier;
            bestItem = item;
          }
        }
        if (bestItem) {
          try {
            await b.equip(bestItem, armorSlot.destination);
          } catch (err) {
            if (ctx.signal.aborted) throw err;
          }
          ctx.check();
        }
      }

      if (allowShield && !b.inventory?.slots?.[45]) {
        const shield = invItems.find(i => i.name === 'shield');
        if (shield) {
          try {
            await b.equip(shield, 'off-hand');
          } catch (err) {
            if (ctx.signal.aborted) throw err;
          }
          ctx.check();
        }
      }
    }

    const weaponName = selectBestMeleeWeapon(b.inventory?.items?.() ?? []);
    if (weaponName && b.heldItem?.name !== weaponName && typeof b.equip === 'function') {
      const weaponItem = (b.inventory?.items?.() ?? []).find(i => i?.name === weaponName);
      if (weaponItem) {
        try {
          await b.equip(weaponItem, 'hand');
        } catch (err) {
          if (ctx.signal.aborted) throw err;
        }
        ctx.check();
      }
    }
    return weaponName;
  }

  async engageEntity(req: EngageEntityRequest, ctx: Context): Promise<EngageEntityResult> {
    const b = this.bot;
    const entity = b.entities[req.entityId];
    if (!entity || entity.isValid === false || entity === b.entity) {
      throw new ActionError('ENTITY_NOT_FOUND', '目标实体不可用或超出感知范围');
    }

    const durationMs = req.durationMs ?? 12_000;
    const retreatHealth = req.retreatHealth ?? 6;
    const reengageHealth = Math.max(retreatHealth + 2, req.reengageHealth ?? 12);
    const allowShield = req.allowShield ?? true;
    const allowEat = req.allowEat ?? true;
    const sweepGuard = req.playerSweepGuardDistance ?? 2.0;
    const maxRange = req.maxRange ?? 24;
    const targetName = entity.name ?? 'entity';

    let shieldRaised = false;
    let chaseActive = false;
    let activeMode: CombatTactic['kind'] | null = null;

    const angleDiff = (a: number, bYaw: number): number => {
      const d = Math.abs(a - bYaw) % (Math.PI * 2);
      return d > Math.PI ? Math.PI * 2 - d : d;
    };
    const applyMoveControls = (desired: { forward?: boolean; back?: boolean; left?: boolean; right?: boolean; sprint?: boolean; sneak?: boolean }) => {
      for (const key of ['forward', 'back', 'left', 'right', 'sprint', 'sneak'] as const) {
        b.setControlState?.(key, Boolean(desired[key]));
      }
    };

    const lowerShield = () => {
      if (shieldRaised) {
        try { b.deactivateItem?.(); } catch { /* ignore on disconnect */ }
        shieldRaised = false;
      }
    };
    const stopChase = () => {
      if (chaseActive) {
        try { b.pathfinder?.setGoal?.(null); } catch { /* ignore */ }
        chaseActive = false;
      }
    };

    ctx.cleanup(() => {
      lowerShield();
      stopChase();
      try { b.clearControlStates?.(); } catch { /* ignore */ }
    });

    const startedAt = Date.now();
    let preferredWeapon = await this.prepareLoadout(allowShield, ctx);

    const deadline = startedAt + durationMs;
    let swings = 0;
    let shieldBlocks = 0;
    let foodsEaten = 0;
    let retreated = false;
    let retreating = false;
    let lastHitAt = 0;
    let outcome: EngageOutcome = 'timeout';
    this._active = true;

    try {
      while (Date.now() < deadline) {
        ctx.check();
        const live = b.entities[req.entityId];
        if (!live || live.isValid === false) {
          outcome = 'target_gone';
          break;
        }

        const myPos = b.entity?.position;
        if (!myPos || !live.position) {
          outcome = 'target_gone';
          break;
        }

        const targetDist = myPos.distanceTo(live.position);
        if (targetDist > maxRange) {
          outcome = 'target_out_of_range';
          break;
        }

        if (isImmediateLavaAhead(b)) {
          b.clearControlStates?.();
          stopChase();
          activeMode = null;
        }

        const eyeHeight = typeof b.entity.height === 'number' && Number.isFinite(b.entity.height) && b.entity.height > 0
          ? b.entity.height : 1.62;
        const eyePos = myPos.offset(0, eyeHeight, 0);
        const eyeDist = Math.min(eyePos.distanceTo(live.position), eyePos.distanceTo(targetAimPoint(live)));

        const dx = live.position.x - myPos.x;
        const dz = live.position.z - myPos.z;
        const hLen = Math.hypot(dx, dz) || 1;
        const awayYaw = Math.atan2(dx / hLen, dz / hLen); // vector (-dx,-dz) => atan2(-(-dx), -(-dz))
        const targetYaw = Math.atan2(-dx / hLen, -dz / hLen);

        const health = typeof b.health === 'number' && Number.isFinite(b.health) ? b.health : 20;
        const food = typeof b.food === 'number' && Number.isFinite(b.food) ? b.food : 20;
        if (health <= retreatHealth) {
          retreating = true;
          retreated = true;
        } else if (retreating && health >= reengageHealth) {
          retreating = false;
        }

        const invItems = (b.inventory?.items?.() ?? []) as Array<{ name: string; count: number; food?: boolean; foodPoints?: number }>;
        const bestFood = findBestFood(invItems, b.registry);
        const shieldReady = allowShield && hasShieldEquipped(b);

        const playerTooClose = !req.allowPlayerTarget && !isPlayerEntity(live) && sweepGuard > 0 && Object.values(b.entities ?? {}).some(
          e => e !== b.entity && e !== live && e.isValid !== false && e.position && isPlayerEntity(e)
            && e.position.distanceTo(live.position) <= sweepGuard,
        );
        const rangedNearby = Object.values(b.entities ?? {}).some(
          e => e !== b.entity && e.isValid !== false && e.position && e.name && RANGED_HOSTILES.has(e.name)
            && e.position.distanceTo(myPos) <= 14,
        );

        const sinT = Math.sin(targetYaw);
        const cosT = Math.cos(targetYaw);
        const safeLeft = isStrafeDirectionSafe(b, -cosT, sinT);
        const safeRight = isStrafeDirectionSafe(b, cosT, -sinT);
        const safeBack = isStrafeDirectionSafe(b, sinT, cosT);

        const heldWeapon = b.heldItem?.name ?? preferredWeapon;
        const cooldownMs = getWeaponCooldownMs(heldWeapon);
        const now = Date.now();

        const tactic = decideCombatTactic({
          now,
          elapsedMs: now - startedAt,
          health,
          food,
          retreatHealth,
          reengageHealth,
          retreating,
          targetName,
          targetDist,
          eyeDist,
          awayYaw,
          cooldownMs,
          lastHitAt,
          allowShield,
          hasShield: shieldReady,
          allowEat,
          bestFood,
          playerTooClose,
          rangedNearby,
          safeLeft,
          safeRight,
          safeBack,
        });

        switch (tactic.kind) {
          case 'eat': {
            lowerShield();
            stopChase();
            b.clearControlStates?.();
            const foodItem = invItems.find(i => i.name === tactic.item && i.count > 0);
            if (foodItem && typeof b.equip === 'function' && typeof b.consume === 'function') {
              await b.equip(foodItem as any, 'hand');
              ctx.check();
              try {
                await b.consume();
                foodsEaten++;
              } catch (err) {
                if (ctx.signal.aborted) throw err;
              }
              ctx.check();
              preferredWeapon = await this.prepareLoadout(allowShield, ctx);
            }
            break;
          }
          case 'retreat': {
            stopChase();
            if (!bestFood && health <= retreatHealth && targetDist >= 5.0) {
              lowerShield();
              b.clearControlStates?.();
              outcome = 'retreated_low_health';
              return {
                evidence: 'combat_engagement_completed',
                entityId: req.entityId,
                targetName,
                outcome,
                swings,
                shieldBlocks,
                foodsEaten,
                retreated: true,
                durationMs: Date.now() - startedAt,
                targetGone: false,
              };
            }
            if (activeMode !== 'retreat') b.clearControlStates?.();
            if (typeof b.look === 'function' && (activeMode !== 'retreat' || typeof b.entity?.yaw !== 'number' || angleDiff(b.entity.yaw, tactic.awayYaw) > 0.18)) {
              await b.look(tactic.awayYaw, 0, true);
              ctx.check();
            }
            if (tactic.raiseShield && !shieldRaised) {
              b.activateItem?.(true);
              shieldRaised = true;
              shieldBlocks++;
            } else if (!tactic.raiseShield) {
              lowerShield();
            }
            applyMoveControls({ forward: true, sprint: tactic.sprint && !shieldRaised });
            break;
          }
          case 'creeper_kite': {
            stopChase();
            if (activeMode !== 'creeper_kite') b.clearControlStates?.();
            if (tactic.raiseShield && !shieldRaised) {
              b.activateItem?.(true);
              shieldRaised = true;
              shieldBlocks++;
            } else if (!tactic.raiseShield) {
              lowerShield();
            }
            if (shieldRaised) {
              if (typeof b.lookAt === 'function') {
                await b.lookAt(targetAimPoint(live), true);
                ctx.check();
              }
              applyMoveControls({ back: true });
            } else {
              if (typeof b.look === 'function' && (activeMode !== 'creeper_kite' || typeof b.entity?.yaw !== 'number' || angleDiff(b.entity.yaw, tactic.awayYaw) > 0.18)) {
                await b.look(tactic.awayYaw, 0, true);
                ctx.check();
              }
              applyMoveControls({ forward: true, sprint: food > 6 });
            }
            break;
          }
          case 'shield_block': {
            stopChase();
            if (activeMode !== 'shield_block') b.clearControlStates?.();
            if (tactic.faceTarget && typeof b.lookAt === 'function') {
              await b.lookAt(targetAimPoint(live), true);
              ctx.check();
            }
            if (!shieldRaised) {
              b.activateItem?.(true);
              shieldRaised = true;
              shieldBlocks++;
            }
            break;
          }
          case 'melee_strike': {
            lowerShield();
            stopChase();
            b.clearControlStates?.();
            if (preferredWeapon && b.heldItem?.name !== preferredWeapon && typeof b.equip === 'function') {
              const weaponItem = (b.inventory?.items?.() ?? []).find(i => i?.name === preferredWeapon);
              if (weaponItem) {
                await b.equip(weaponItem, 'hand');
                ctx.check();
              }
            }
            if (typeof b.lookAt === 'function') {
              await b.lookAt(targetAimPoint(live), true);
              ctx.check();
            }
            const freshLive = b.entities[req.entityId];
            if (!freshLive || freshLive.isValid === false) {
              outcome = 'target_gone';
              break;
            }
            b.attack(freshLive);
            lastHitAt = Date.now();
            swings++;
            break;
          }
          case 'strafe_and_space': {
            lowerShield();
            stopChase();
            if (activeMode !== 'strafe_and_space') b.clearControlStates?.();
            if (typeof b.lookAt === 'function') {
              await b.lookAt(targetAimPoint(live), true);
              ctx.check();
            }
            applyMoveControls({
              left: tactic.strafe === 'left',
              right: tactic.strafe === 'right',
              back: tactic.back,
            });
            break;
          }
          case 'chase': {
            lowerShield();
            if (!chaseActive) {
              b.clearControlStates?.();
              b.pathfinder?.setGoal?.(new goals.GoalFollow(live, 2.2), true);
              chaseActive = true;
            }
            break;
          }
        }
        activeMode = tactic.kind;

        if (outcome !== 'timeout') break;
        await ctx.sleep(50);
      }
    } finally {
      this._active = false;
      lowerShield();
      stopChase();
      try { b.clearControlStates?.(); } catch { /* ignore */ }
    }

    return {
      evidence: 'combat_engagement_completed',
      entityId: req.entityId,
      targetName,
      outcome,
      swings,
      shieldBlocks,
      foodsEaten,
      retreated,
      durationMs: Date.now() - startedAt,
      targetGone: outcome === 'target_gone',
    };
  }
}
