import { isValidResourceOrTagSpec, isTagSpec } from './modding/resource-id.js';
import type { TagRegistry } from './modding/tag-registry.js';
import { randomUUID } from 'node:crypto';
import type { BasicOperation } from './schema.js';
import type { SurvivalAlert } from './agent-contract.js';
import { getWeaponCooldownMs, selectBestMeleeWeapon } from './combat/profiles.js';
import { isNonSuffocatingHeadBlockName } from './navigation/profiles.js';

export type DistressStimulus = 'drowning' | 'low_health' | 'hunger';
export type SurvivalStimulus = DistressStimulus | 'self_defense' | 'shield_block' | 'equip_armor';

export type ReflexPlan = {
  stimulus: SurvivalStimulus;
  reason: string;
  operations: BasicOperation[];
};

export type SurvivalConfig = {
  tagRegistry?: TagRegistry;
  /** oxygenLevel is 0-20 in mineflayer; at or below this the bot tries to surface. */
  drowningOxygen?: number;
  /** health 0-20; at or below this the bot interrupts and retreats. */
  lowHealth?: number;
  /** health 0-20; above this the bot may counterattack a lone ordinary hostile mob if armed. */
  selfDefenseMinHealth?: number;
  /** food 0-20; at or below this the bot eats the best food it carries. */
  hungerFood?: number;
  /** Minimum gap between two reflexes of the same distress stimulus (debounce). */
  cooldownMs?: number;
  /** Minimum gap between two lone-mob self-defense strikes (matches vanilla sword cooldown). */
  selfDefenseCooldownMs?: number;
  /** Minimum gap between two automatic armor-equip checks. */
  armorCooldownMs?: number;
  /** Sliding window for counting repeated reflexes before escalating to L3. */
  escalationWindowMs?: number;
  /** Number of reflexes within escalationWindowMs that triggers a survivalAlert. */
  escalationCount?: number;
  /** Minimum gap between two survivalAlert escalations. */
  escalationCooldownMs?: number;
  /** Critical health threshold: 2 repeated reflexes of the same stimulus escalate immediately. */
  criticalHealth?: number;
  /** Periodic perception poll interval; 0 disables the timer (event-driven only). */
  pollMs?: number;
};

type InventoryEntry = { name: string; count: number; slot?: number; food?: boolean; foodPoints?: number };
type EquipmentEntry = { slot: number; item: { name?: string } | null };
export type SafeRetreatMap = { back: boolean; left: boolean; right: boolean; forward: boolean };
export type NearestWaterTarget = {
  x: number;
  y: number;
  z: number;
  distance: number;
  yaw: number;
  needsJump?: boolean;
};
export type SafeEscapePlan = {
  yaw: number;
  needsJump: boolean;
  clearSteps: number;
  canSprint: boolean;
  threatName: string | null;
  threatDistance: number | null;
};
export type CombatThreatReading = {
  nearbyHostileCount: number;
  hasExplosiveOrBoss: boolean;
  creeperClose: boolean;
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
  bossClose?: boolean;
  swarmClose?: boolean;
  incomingProjectile?: {
    ref: string;
    name: string;
    distance: number;
  } | null;
  ownerThreat?: {
    ref: string;
    name: string;
    distance: number;
    playerName: string;
    playerTooClose: boolean;
  } | null;
};
export type SurvivalReading = {
  health?: number | null;
  food?: number | null;
  oxygen?: number | null;
  inWater?: boolean | null;
  inLava?: boolean | null;
  onFire?: boolean | null;
  headBlock?: string | null;
  headBlockRef?: string | null;
  headBlockDiggable?: boolean | null;
  feetBlock?: string | null;
  belowBlock?: string | null;
  nearestWater?: NearestWaterTarget | null;
  safeRetreatDirections?: SafeRetreatMap | null;
  safeEscape?: SafeEscapePlan | null;
  combatThreat?: CombatThreatReading | null;
  position?: { x: number; y: number; z: number } | null;
  inventory?: InventoryEntry[];
  heldItem?: { name?: string } | null;
  equipment?: EquipmentEntry[];
  window?: { open?: boolean } | null;
  /** Provided by AgentLoop so passive armor-equip never interrupts active non-combat tasks. */
  hasActiveGoal?: boolean;
};

const AQUATIC_BLOCKS = new Set(['water', 'flowing_water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass']);
const HEAT_HAZARD_BLOCKS = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire', 'campfire', 'soul_campfire', 'magma_block']);
const CONTACT_HAZARD_BLOCKS = new Set(['sweet_berry_bush', 'wither_rose', 'cactus']);
const SUFFOCATING_HEAD_BLOCKS = new Set(['powder_snow', 'sand', 'red_sand', 'gravel']);
const SHOVEL_TOOLS: readonly string[] = [
  'netherite_shovel', 'diamond_shovel', 'iron_shovel', 'stone_shovel', 'golden_shovel', 'wooden_shovel',
];
const PICKAXE_TOOLS: readonly string[] = [
  'netherite_pickaxe', 'diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe', 'golden_pickaxe', 'wooden_pickaxe',
];
const SHOVEL_SUFFOCATION_BLOCKS = new Set([
  'sand', 'red_sand', 'gravel', 'dirt', 'coarse_dirt', 'rooted_dirt', 'grass_block',
  'podzol', 'mycelium', 'mud', 'clay', 'soul_sand', 'soul_soil', 'snow_block',
]);
const EMERGENCY_HEAL_FOODS = ['enchanted_golden_apple', 'golden_apple'] as const;
const isAquaticBlock = (name: string | null | undefined) => typeof name === 'string' && AQUATIC_BLOCKS.has(name);
const isSuffocatingHeadBlock = (name: string | null | undefined) =>
  typeof name === 'string' && (SUFFOCATING_HEAD_BLOCKS.has(name) || name.endsWith('_concrete_powder'));
/** Only suppress low-oxygen drowning when perception explicitly confirms dry land
 *  (not in water and loaded head/feet blocks are non-aquatic). Unknown water state
 *  stays fail-safe and still allows the drowning reflex. */
const isConfirmedDry = (reading: SurvivalReading) =>
  reading.inWater === false
  && typeof reading.headBlock === 'string'
  && !isAquaticBlock(reading.headBlock)
  && !isAquaticBlock(reading.feetBlock);

const numberOrNull = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;

/** Capture a bounded, serializable trigger snapshot for survival reflex audit logs. */
export function buildReflexSnapshot(data: any, timestamp: number): Record<string, unknown> {
  const position = data?.position && ['x', 'y', 'z'].every(key => typeof data.position[key] === 'number')
    ? { x: data.position.x, y: data.position.y, z: data.position.z } : null;
  return {
    health: numberOrNull(data?.health),
    food: numberOrNull(data?.food),
    oxygen: numberOrNull(data?.oxygen),
    inWater: typeof data?.inWater === 'boolean' ? data.inWater : null,
    inLava: typeof data?.inLava === 'boolean' ? data.inLava : null,
    onFire: typeof data?.onFire === 'boolean' ? data.onFire : null,
    headBlock: typeof data?.headBlock === 'string' ? data.headBlock : null,
    headBlockRef: typeof data?.headBlockRef === 'string' ? data.headBlockRef : null,
    headBlockDiggable: typeof data?.headBlockDiggable === 'boolean' ? data.headBlockDiggable : null,
    feetBlock: typeof data?.feetBlock === 'string' ? data.feetBlock : null,
    belowBlock: typeof data?.belowBlock === 'string' ? data.belowBlock : null,
    nearestWater: data?.nearestWater ?? null,
    safeRetreatDirections: data?.safeRetreatDirections ?? null,
    safeEscape: data?.safeEscape ?? null,
    combatThreat: data?.combatThreat ?? null,
    position,
    dimension: typeof data?.dimension === 'string' ? data.dimension : null,
    onGround: typeof data?.onGround === 'boolean' ? data.onGround : null,
    clientTick: numberOrNull(data?.clientTick),
    timestamp,
  };
}

const STIMULUS_PRIORITY: readonly DistressStimulus[] = ['drowning', 'low_health', 'hunger'];
const STIMULUS_LABEL: Record<DistressStimulus, string> = {
  drowning: '连续溺水/缺氧',
  low_health: '连续掉血/低生命',
  hunger: '连续饥饿',
};

const ARMOR_TIERS: Record<'head' | 'torso' | 'legs' | 'feet', Record<string, number>> = {
  head: {
    leather_helmet: 1, golden_helmet: 2, chainmail_helmet: 3, turtle_helmet: 3.5,
    iron_helmet: 4, diamond_helmet: 5, netherite_helmet: 6,
  },
  torso: {
    leather_chestplate: 1, golden_chestplate: 2, chainmail_chestplate: 3,
    iron_chestplate: 4, diamond_chestplate: 5, netherite_chestplate: 6,
  },
  legs: {
    leather_leggings: 1, golden_leggings: 2, chainmail_leggings: 3,
    iron_leggings: 4, diamond_leggings: 5, netherite_leggings: 6,
  },
  feet: {
    leather_boots: 1, golden_boots: 2, chainmail_boots: 3,
    iron_boots: 4, diamond_boots: 5, netherite_boots: 6,
  },
};

const ARMOR_SLOTS: ReadonlyArray<{ slot: number; destination: 'head' | 'torso' | 'legs' | 'feet' }> = [
  { slot: 6, destination: 'torso' },
  { slot: 7, destination: 'legs' },
  { slot: 5, destination: 'head' },
  { slot: 8, destination: 'feet' },
];

const MELEE_WEAPONS: readonly string[] = [
  'netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword',
  'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'trident', 'mace', 'wooden_axe', 'golden_axe',
];

const DEFAULTS = {
  drowningOxygen: 6, lowHealth: 6, selfDefenseMinHealth: 6, hungerFood: 14,
  cooldownMs: 2000, selfDefenseCooldownMs: 750, shieldCooldownMs: 1200, armorCooldownMs: 5000,
  escalationWindowMs: 30_000, escalationCount: 3,
  escalationCooldownMs: 20_000, criticalHealth: 4, pollMs: 500,
};

const MAX_SELF_DEFENSE_SWINGS_IN_WINDOW = 10;
const SELF_DEFENSE_WINDOW_MS = 15_000;

const roundedPosition = (pos: SurvivalReading['position']) =>
  pos && ['x', 'y', 'z'].every(key => typeof (pos as Record<string, unknown>)[key] === 'number' && Number.isFinite((pos as Record<string, number>)[key]))
    ? { x: Math.round(pos.x * 10) / 10, y: Math.round(pos.y * 10) / 10, z: Math.round(pos.z * 10) / 10 }
    : null;

/** Only suppress passive low-health retreat when perception explicitly confirms zero
 *  nearby threats, dry/non-lava ground, no active fire, and no recent damage.
 *  Synthetic tests that omit combatThreat/inLava stay fail-safe. */
const isConfirmedThreatFree = (reading: SurvivalReading, tookRecentDamage: boolean): boolean =>
  !tookRecentDamage
  && reading.combatThreat === null
  && reading.inLava === false
  && reading.onFire !== true
  && !reading.safeEscape?.threatName;

/**
 * Deterministic stimulus->response arc (脊髓反射弧). Pure: it never touches the
 * bot or the lease. The L2 single-writer loop decides when to run the plan.
 */
export class SurvivalReflex {
  private readonly tagRegistry?: TagRegistry;
  private readonly config: typeof DEFAULTS;
  private readonly customSelfDefenseCooldown: boolean;
  private lastFired = new Map<SurvivalStimulus, number>();
  private fired: Array<{ at: number; stimulus: DistressStimulus }> = [];
  private recentDefenseAt: number[] = [];
  private lastEscalatedAt?: number;
  private lastObservedHealth?: number;
  private lastDamageAt?: number;

  constructor(config: SurvivalConfig = {}) {
    this.customSelfDefenseCooldown = typeof config.selfDefenseCooldownMs === 'number';
    const { tagRegistry, ...limits } = config;
    this.tagRegistry = tagRegistry;
    this.config = { ...DEFAULTS, ...limits };
  }

  get pollMs(): number { return this.config.pollMs; }
  get selfDefenseCooldownMs(): number { return this.config.selfDefenseCooldownMs; }

  /** Clear debounces and escalation windows (e.g., on death/respawn). */
  reset(): void {
    this.lastFired.clear();
    this.fired = [];
    this.recentDefenseAt = [];
    this.lastEscalatedAt = undefined;
    this.lastObservedHealth = undefined;
    this.lastDamageAt = undefined;
  }

  /** At most one protective plan, highest urgency first. Dominance prevents
   *  retreating or eating while the bot is actually drowning. */
  detect(reading: SurvivalReading | undefined | null, now = Date.now()): ReflexPlan | undefined {
    if (!reading) return undefined;
    const { health, food, oxygen } = reading;
    const threat = reading.combatThreat;
    const target = threat?.loneTarget ?? threat?.nearestMeleeTarget ?? threat?.nearestEngageTarget ?? threat?.rangedThreat;
    if (threat && target && isValidResourceOrTagSpec(target.name) && !isTagSpec(target.name) && this.tagRegistry?.isBossEntity(target.name)) {
      reading = { ...reading, combatThreat: { ...threat, hasExplosiveOrBoss: true,
        bossClose: threat.bossClose || target.distance <= 7 } };
    }
    if (typeof health !== 'number' || health <= 0) return undefined;

    if (typeof this.lastObservedHealth === 'number' && health < this.lastObservedHealth - 0.05) {
      this.lastDamageAt = now;
    }
    this.lastObservedHealth = health;
    const tookRecentDamage = typeof this.lastDamageAt === 'number' && now >= this.lastDamageAt && (now - this.lastDamageAt) <= 8000;

    if (typeof oxygen === 'number' && oxygen <= this.config.drowningOxygen && !isConfirmedDry(reading)) {
      return this.ready('drowning', now)
        ? this.fire('drowning', now, '氧气不足，上浮离开水', [{ type: 'move', controls: ['jump'], durationMs: 1500 }])
        : undefined;
    }

    const inLavaOrFire = reading.inLava === true || Boolean(reading.feetBlock && HEAT_HAZARD_BLOCKS.has(reading.feetBlock));
    const onMagmaBlock = reading.belowBlock === 'magma_block';
    const inContactHazard = Boolean(reading.feetBlock && CONTACT_HAZARD_BLOCKS.has(reading.feetBlock));
    const solidHeadSuffocation = Boolean(
      reading.headBlockRef
      && reading.headBlockDiggable !== false
      && reading.headBlock
      && !isNonSuffocatingHeadBlockName(reading.headBlock)
      && reading.headBlock !== 'powder_snow'
      && !AQUATIC_BLOCKS.has(reading.headBlock)
      && !HEAT_HAZARD_BLOCKS.has(reading.headBlock),
    );
    const inSuffocationOrTrap = reading.feetBlock === 'powder_snow' || isSuffocatingHeadBlock(reading.headBlock) || solidHeadSuffocation;
    const creeperClose = reading.combatThreat?.creeperClose === true;
    const bossClose = reading.combatThreat?.bossClose === true;
    const swarmClose = reading.combatThreat?.swarmClose === true;
    const burningOutsideWater = reading.onFire === true && reading.inWater !== true;

    // Emergency Totem of Undying swap into off-hand at critical health (<= 8 HP) before retreating.
    if (health <= 8 && reading.window?.open !== true) {
      const totemOp = this.selectEmergencyTotemEquip(reading);
      if (totemOp && this.ready('equip_armor', now, 1000)) {
        return this.fireNonDistress('equip_armor', now, '生命危急，副手立刻装备不死图腾', [totemOp]);
      }
    }

    // Immediate environmental hazard (lava/fire/magma/contact damage, powder snow/suffocation) or close creeper/boss.
    if (inLavaOrFire || onMagmaBlock || inContactHazard || inSuffocationOrTrap || creeperClose || bossClose) {
      const immediateCooldown = (creeperClose || bossClose)
        ? Math.min(this.config.cooldownMs, 150)
        : solidHeadSuffocation
          ? Math.min(this.config.cooldownMs, 250)
          : this.config.cooldownMs;
      if (!this.ready('low_health', now, immediateCooldown)) return undefined;
      if (solidHeadSuffocation && !inLavaOrFire && !creeperClose && !bossClose) {
        const ops: BasicOperation[] = [];
        const digTool = this.bestSuffocationTool(reading.headBlock!, reading.inventory);
        if (digTool && reading.heldItem?.name !== digTool && reading.window?.open !== true) {
          ops.push({ type: 'equip', item: digTool, destination: 'hand' });
        }
        ops.push({ type: 'dig', targetRef: reading.headBlockRef! });
        return this.fire('low_health', now, `头部被 ${reading.headBlock} 窒息掩埋，立即挖掘脱困`, ops);
      }
      if (inLavaOrFire && !creeperClose && !bossClose && reading.nearestWater && reading.nearestWater.distance <= 8) {
        const w = reading.nearestWater;
        const canSprint = (typeof food !== 'number' || food > 6) && reading.inWater !== true;
        const controls: Array<'forward' | 'sprint' | 'jump'> = canSprint ? ['forward', 'sprint', 'jump'] : ['forward', 'jump'];
        const durationMs = Math.min(900, Math.max(400, Math.round(w.distance * 180)));
        return this.fire('low_health', now, `身处岩浆/火焰危险，前往附近水源(${w.x},${w.y},${w.z})灭火脱离`, [
          { type: 'look', yaw: w.yaw, pitch: 0 },
          { type: 'move', controls, durationMs },
        ]);
      }
      const retreat = this.selectRetreatPlan(
        reading,
        inLavaOrFire || onMagmaBlock || inContactHazard || inSuffocationOrTrap,
        creeperClose,
        inSuffocationOrTrap && !inLavaOrFire && !onMagmaBlock && !inContactHazard,
        bossClose,
        onMagmaBlock ? 'magma' : inContactHazard ? 'contact' : undefined,
      );
      return this.fire('low_health', now, retreat.reason, retreat.operations);
    }

    // Burning DOT after leaving lava/fire/blaze: rush to nearby water to extinguish even above lowHealth.
    if (burningOutsideWater && reading.nearestWater) {
      if (!this.ready('low_health', now)) return undefined;
      const w = reading.nearestWater;
      const canSprint = (typeof food !== 'number' || food > 6) && reading.inWater !== true;
      const controls: Array<'forward' | 'sprint' | 'jump'> = ['forward'];
      if (canSprint) controls.push('sprint');
      if (w.needsJump) controls.push('jump');
      const durationMs = Math.min(900, Math.max(350, Math.round(w.distance * 180)));
      return this.fire('low_health', now, `身上着火，前往附近水源(${w.x},${w.y},${w.z})灭火`, [
        { type: 'look', yaw: w.yaw, pitch: 0 },
        { type: 'move', controls, durationMs },
      ]);
    }

    // Overwhelming mob swarm (>= 3 hostiles with one close): sprint escape instead of getting surrounded.
    const carriedWeapon = selectBestMeleeWeapon(reading.inventory) ?? this.bestMeleeWeapon(reading.inventory);
    if (swarmClose && reading.safeEscape && (health <= 14 || tookRecentDamage || !carriedWeapon)) {
      const swarmCooldown = Math.min(this.config.cooldownMs, 300);
      if (this.ready('low_health', now, swarmCooldown)) {
        const retreat = this.selectRetreatPlan(reading, false, false, false, false, 'swarm');
        return this.fire('low_health', now, retreat.reason, retreat.operations);
      }
    }

    // Emergency Golden Apple / Enchanted Golden Apple heal at <= 8 HP (works even at full hunger = 20).
    if (health <= 8 && reading.window?.open !== true) {
      const gapple = this.emergencyGoldenApple(reading.inventory);
      const hasImmediateThreat = Boolean(reading.combatThreat?.nearbyHostileCount) || Boolean(reading.safeEscape?.threatName);
      if (gapple && (!hasImmediateThreat || health <= 6) && this.ready('hunger', now)) {
        return this.fire('hunger', now, `生命偏低，紧急食用 ${gapple} 获得回血与伤害吸收`, [
          { type: 'equip', item: gapple, destination: 'hand' },
          { type: 'consume' },
        ]);
      }
    }

    if (health <= this.config.lowHealth) {
      const hasImmediateThreat = Boolean(reading.combatThreat?.nearbyHostileCount) || Boolean(reading.safeEscape?.threatName);
      if (!hasImmediateThreat && reading.window?.open !== true && typeof food === 'number' && food < 20) {
        const healFood = this.bestFood(reading.inventory);
        if (healFood) {
          if (!this.ready('hunger', now)) return undefined;
          return this.fire('hunger', now, `低生命且暂无近身威胁，食用 ${healFood} 促进自然回血`, [
            { type: 'equip', item: healFood, destination: 'hand' },
            { type: 'consume' },
          ]);
        }
      }
      // Cornered at low health with a weapon and a lone ordinary mob right in melee reach:
      // deliver a knockback strike instead of freezing/sneaking helplessly.
      const corneredTarget = reading.combatThreat?.loneTarget;
      const noSafeEscape = !reading.safeEscape || reading.safeEscape.clearSteps < 2;
      if (corneredTarget
        && !corneredTarget.playerTooClose
        && !reading.combatThreat?.hasExplosiveOrBoss
        && carriedWeapon
        && noSafeEscape
        && reading.window?.open !== true
        && health > 2
        && this.ready('self_defense', now, this.config.selfDefenseCooldownMs)) {
        const ops: BasicOperation[] = [];
        if (reading.heldItem?.name !== carriedWeapon) ops.push({ type: 'equip', item: carriedWeapon, destination: 'hand' });
        ops.push(
          { type: 'look_at_entity', targetRef: corneredTarget.ref, part: 'body' },
          { type: 'attack_once', targetRef: corneredTarget.ref },
        );
        return this.fireNonDistress('self_defense', now, `低血被逼近且无退路，使用 ${carriedWeapon} 挥击击退 ${corneredTarget.name}`, ops);
      }
      if (isConfirmedThreatFree(reading, tookRecentDamage)) return undefined;
      const retreatCooldown = (reading.safeEscape?.threatName || reading.combatThreat?.nearbyHostileCount)
        ? Math.min(this.config.cooldownMs, 300)
        : this.config.cooldownMs;
      if (!this.ready('low_health', now, retreatCooldown)) return undefined;
      const retreat = this.selectRetreatPlan(reading, false, false, false);
      return this.fire('low_health', now, retreat.reason, retreat.operations);
    }

    // Bounded self-defense & active shield defense:
    // 1. Shield up against incoming projectiles or ranged threats (<= 16 blocks) when carrying off-hand shield.
    // 2. Evade ranged fire when shieldless and actively taking damage.
    // 3. Armed melee counterattack / CombatEngine engage / owner protection using real weapon cooldowns.
    const shieldEquipped = Array.isArray(reading.equipment) && reading.equipment.some(e => e.slot === 45 && e.item?.name === 'shield');
    const incomingProjectile = reading.combatThreat?.incomingProjectile;
    const rangedThreat = reading.combatThreat?.rangedThreat;
    const shieldTarget = incomingProjectile ?? rangedThreat;
    if (shieldEquipped && shieldTarget && reading.window?.open !== true && this.ready('shield_block', now, this.config.shieldCooldownMs)) {
      const label = incomingProjectile ? `来袭投射物 ${incomingProjectile.name}` : `远程敌对 ${rangedThreat!.name}`;
      return this.fireNonDistress('shield_block', now, `发现${label}，举盾格挡`, [
        { type: 'look_at_entity', targetRef: shieldTarget.ref, part: 'head' },
        { type: 'use_item', durationMs: 650, offHand: true },
      ]);
    }
    if (!shieldEquipped && tookRecentDamage && shieldTarget && reading.safeEscape && this.ready('low_health', now, Math.min(this.config.cooldownMs, 350))) {
      const retreat = this.selectRetreatPlan(reading, false, false, false, false, 'ranged');
      return this.fire('low_health', now, retreat.reason, retreat.operations);
    }

    const meleeTarget = reading.combatThreat?.loneTarget ?? reading.combatThreat?.nearestMeleeTarget;
    const hostileCount = reading.combatThreat?.nearbyHostileCount ?? 0;
    const allowArmedStrike = meleeTarget
      && !meleeTarget.playerTooClose
      && !reading.combatThreat?.hasExplosiveOrBoss
      && reading.window?.open !== true
      && (hostileCount === 1 ? health > this.config.selfDefenseMinHealth : hostileCount <= 2 && health >= 8);
    if (allowArmedStrike && meleeTarget) {
      this.recentDefenseAt = this.recentDefenseAt.filter(at => at > now - SELF_DEFENSE_WINDOW_MS);
      const weapon = carriedWeapon;
      const strikeCooldown = this.customSelfDefenseCooldown
        ? this.config.selfDefenseCooldownMs
        : Math.max(this.config.selfDefenseCooldownMs, getWeaponCooldownMs(weapon));
      if (weapon && this.recentDefenseAt.length < MAX_SELF_DEFENSE_SWINGS_IN_WINDOW && this.ready('self_defense', now, strikeCooldown)) {
        const operations: BasicOperation[] = [];
        if (reading.heldItem?.name !== weapon) {
          operations.push({ type: 'equip', item: weapon, destination: 'hand' });
        }
        operations.push(
          { type: 'look_at_entity', targetRef: meleeTarget.ref, part: 'body' },
          { type: 'attack_once', targetRef: meleeTarget.ref },
        );
        this.recentDefenseAt.push(now);
        return this.fireNonDistress('self_defense', now, `遇到 ${meleeTarget.name}，使用 ${weapon} 自卫反击`, operations);
      }
    }

    const engageTarget = !meleeTarget ? reading.combatThreat?.nearestEngageTarget : null;
    const allowEngageStrike = engageTarget
      && !engageTarget.playerTooClose
      && !reading.combatThreat?.hasExplosiveOrBoss
      && hostileCount <= 2
      && reading.window?.open !== true
      && (health > this.config.selfDefenseMinHealth || (tookRecentDamage && health > this.config.lowHealth))
      && (tookRecentDamage || !reading.hasActiveGoal || engageTarget.distance <= 5.5);
    if (allowEngageStrike && engageTarget) {
      const weapon = carriedWeapon;
      const engageCooldown = Math.max(this.config.selfDefenseCooldownMs, 1500);
      if (weapon && this.ready('self_defense', now, engageCooldown)) {
        return this.fireNonDistress('self_defense', now, `遇到 ${engageTarget.name}，启用战斗反击(${weapon})`, [{
          type: 'engage_entity',
          targetRef: engageTarget.ref,
          durationMs: 6000,
          retreatHealth: this.config.lowHealth,
          allowShield: true,
          allowEat: true,
          allowPlayerTarget: false,
          playerSweepGuardDistance: 2,
        }]);
      }
    }

    // Owner protection reflex: when armed and above lowHealth (>= 8 HP), step in to fend off an ordinary hostile mob threatening a nearby player.
    const ownerThreat = reading.combatThreat?.ownerThreat;
    if (ownerThreat
      && !ownerThreat.playerTooClose
      && !reading.combatThreat?.hasExplosiveOrBoss
      && hostileCount <= 2
      && health >= 8
      && carriedWeapon
      && reading.window?.open !== true
      && this.ready('self_defense', now, Math.max(this.config.selfDefenseCooldownMs, 1500))) {
      return this.fireNonDistress('self_defense', now, `发现 ${ownerThreat.name} 威胁玩家 ${ownerThreat.playerName}，主动护主反击(${carriedWeapon})`, [{
        type: 'engage_entity',
        targetRef: ownerThreat.ref,
        durationMs: 6000,
        retreatHealth: this.config.lowHealth,
        allowShield: true,
        allowEat: true,
        allowPlayerTarget: false,
        playerSweepGuardDistance: 2,
      }]);
    }

    // Unarmed self-preservation: when actively taking damage with no melee weapon and a verified escape path, flee rather than standing still.
    if (!carriedWeapon && tookRecentDamage && (hostileCount > 0 || Boolean(reading.safeEscape?.threatName)) && reading.safeEscape) {
      if (this.ready('low_health', now, Math.min(this.config.cooldownMs, 350))) {
        const retreat = this.selectRetreatPlan(reading, false, false, false, false, 'unarmed');
        return this.fire('low_health', now, retreat.reason, retreat.operations);
      }
    }

    if (shieldEquipped && meleeTarget && health <= 14 && reading.window?.open !== true && this.ready('shield_block', now, this.config.shieldCooldownMs)) {
      return this.fireNonDistress('shield_block', now, `近战交火中生命偏低，举盾防御 ${meleeTarget.name}`, [
        { type: 'look_at_entity', targetRef: meleeTarget.ref, part: 'head' },
        { type: 'use_item', durationMs: 600, offHand: true },
      ]);
    }

    // Post-combat / moderate-injury regeneration eating: restore food >= 18 when safe and injured (<= 10 HP).
    const hasImmediateThreat = Boolean(reading.combatThreat?.nearbyHostileCount) || Boolean(reading.safeEscape?.threatName);
    if (health <= 10 && !hasImmediateThreat && reading.window?.open !== true && typeof food === 'number' && food <= 17) {
      const regenFood = this.bestFood(reading.inventory);
      if (regenFood && this.ready('hunger', now)) {
        return this.fire('hunger', now, `受伤且周围安全，食用 ${regenFood} 恢复饱食触发自然回血`, [
          { type: 'equip', item: regenFood, destination: 'hand' },
          { type: 'consume' },
        ]);
      }
    }

    if (typeof food === 'number' && food <= this.config.hungerFood) {
      const best = this.bestFood(reading.inventory);
      return best && this.ready('hunger', now)
        ? this.fire('hunger', now, `饥饿，食用 ${best}`, [
            { type: 'equip', item: best, destination: 'hand' }, { type: 'consume' }])
        : undefined;
    }

    // Automatic armor & shield equipping: runs when idle/between tasks OR whenever danger/damage is present,
    // never interrupts an open container/furnace window or steals armor during peaceful craft/store/deliver tasks.
    const inFieldDanger = Boolean(reading.combatThreat?.nearbyHostileCount) || Boolean(reading.safeEscape?.threatName) || health <= 14;
    if (reading.window?.open !== true && (!reading.hasActiveGoal || inFieldDanger)) {
      const armorOps = this.selectArmorUpgrades(reading);
      if (armorOps.length > 0 && this.ready('equip_armor', now, this.config.armorCooldownMs)) {
        const names = armorOps.map(op => op.item).join('、');
        return this.fireNonDistress('equip_armor', now, `自动穿戴更优防具：${names}`, armorOps);
      }
    }

    return undefined;
  }

  /** Repeated-reflex count within the sliding window. */
  recentCount(now = Date.now(), windowMs = this.config.escalationWindowMs): number {
    const retainMs = Math.max(windowMs, this.config.escalationWindowMs);
    this.fired = this.fired.filter(entry => entry.at > now - retainMs);
    return this.fired.filter(entry => entry.at > now - windowMs).length;
  }

  /**
   * Escalate repeated survival reflexes (or repeated danger at critical health)
   * into a structured SurvivalAlert for L3 rerouting/retreat/distress reporting.
   * Debounced by escalationCooldownMs so sustained danger does not flood alerts.
   */
  evaluateEscalation(reading?: SurvivalReading | null, now = Date.now()): SurvivalAlert | undefined {
    const health = numberOrNull(reading?.health);
    if (health !== null && health <= 0) return undefined;

    const windowMs = this.config.escalationWindowMs;
    this.fired = this.fired.filter(entry => entry.at > now - windowMs);
    const countInWindow = this.fired.length;
    if (countInWindow === 0) return undefined;

    const stimuli = { drowning: 0, low_health: 0, hunger: 0 };
    for (const entry of this.fired) stimuli[entry.stimulus]++;
    let dominantStimulus: DistressStimulus = STIMULUS_PRIORITY[0];
    let dominantCount = -1;
    for (const key of STIMULUS_PRIORITY) {
      if (stimuli[key] > dominantCount) {
        dominantStimulus = key;
        dominantCount = stimuli[key];
      }
    }

    const food = numberOrNull(reading?.food);
    const oxygen = numberOrNull(reading?.oxygen);
    const critical = health !== null && health <= this.config.criticalHealth;
    const shouldEscalate = countInWindow >= this.config.escalationCount || (critical && dominantCount >= 2);
    if (!shouldEscalate) return undefined;
    if (this.lastEscalatedAt !== undefined && now - this.lastEscalatedAt < this.config.escalationCooldownMs) {
      return undefined;
    }

    this.lastEscalatedAt = now;
    const position = roundedPosition(reading?.position);
    const stats: string[] = [];
    if (health !== null) stats.push(`生命 ${health}/20`);
    if (food !== null) stats.push(`饱食 ${food}/20`);
    if (oxygen !== null && dominantStimulus === 'drowning') stats.push(`氧气 ${oxygen}/20`);
    if (reading?.onFire === true) stats.push('着火中');
    if (reading?.inLava === true) stats.push('身处岩浆');
    if (reading?.nearestWater) {
      const w = reading.nearestWater;
      stats.push(`附近有水(${w.x},${w.y},${w.z}, 约${w.distance}格)`);
    }
    if (position) stats.push(`位置 (${position.x}, ${position.y}, ${position.z})`);
    const statsText = stats.length ? `，当前${stats.join('，')}` : '';
    const windowSec = Math.max(1, Math.round(windowMs / 1000));
    return {
      id: randomUUID(),
      at: now,
      countInWindow,
      windowMs,
      dominantStimulus,
      stimuli,
      health,
      food,
      oxygen,
      position,
      summary: `近 ${windowSec} 秒内已连续触发 ${countInWindow} 次生存反射（主要为${STIMULUS_LABEL[dominantStimulus]}）${statsText}；请优先自主脱险与自救（找水灭火、吃食物或安全回血、远离危险源、搭路/换区绕行或用 run_script 临时避险），不要盲目回到原危险位置；仅在确认无法自主脱险时再暂停求助。`,
    };
  }

  private ready(stimulus: SurvivalStimulus, now: number, cooldownMs = this.config.cooldownMs): boolean {
    const last = this.lastFired.get(stimulus);
    return last === undefined || now - last >= cooldownMs;
  }

  private fire(stimulus: DistressStimulus, now: number, reason: string, operations: BasicOperation[]): ReflexPlan {
    this.lastFired.set(stimulus, now);
    this.fired.push({ at: now, stimulus });
    if (this.fired.length > 256) this.fired = this.fired.slice(-256);
    return { stimulus, reason, operations };
  }

  private fireNonDistress(stimulus: 'self_defense' | 'shield_block' | 'equip_armor', now: number, reason: string, operations: BasicOperation[]): ReflexPlan {
    this.lastFired.set(stimulus, now);
    return { stimulus, reason, operations };
  }

  private escapeDurationMs(clearSteps: number, canSprint: boolean, jump: boolean): number {
    if (canSprint && jump) return clearSteps >= 5 ? 750 : clearSteps === 4 ? 550 : 400;
    if (canSprint) return clearSteps >= 5 ? 850 : clearSteps === 4 ? 650 : 450;
    return clearSteps >= 3 ? 500 : clearSteps === 2 ? 350 : 220;
  }

  private selectRetreatPlan(
    reading: SurvivalReading,
    hazardEscape = false,
    creeperClose = false,
    suffocating = false,
    bossClose = false,
    specialReason?: 'magma' | 'contact' | 'swarm' | 'ranged' | 'unarmed',
  ): { reason: string; operations: BasicOperation[] } {
    const dirs = reading.safeRetreatDirections;
    const inLava = hazardEscape || reading.inLava === true || reading.feetBlock === 'lava' || reading.feetBlock === 'flowing_lava';
    const esc = reading.safeEscape;
    const hazardLabel = suffocating
      ? '细雪/窒息危险'
      : specialReason === 'magma'
        ? '岩浆块烫伤危险'
        : specialReason === 'contact'
          ? '浆果丛/仙人掌/凋零玫瑰接触伤害'
          : '岩浆/火焰危险';

    // Prefer hostile-aware or hazard-escape sprint heading when verified terrain is available.
    if (esc && esc.clearSteps >= 1 && (esc.threatName || inLava || creeperClose || bossClose || Boolean(specialReason))) {
      const jump = esc.needsJump || inLava;
      const controls: Array<'forward' | 'sprint' | 'jump'> = ['forward'];
      if (esc.canSprint) controls.push('sprint');
      if (jump) controls.push('jump');
      const durationMs = this.escapeDurationMs(esc.clearSteps, esc.canSprint, jump);
      const reason = inLava
        ? `身处${hazardLabel}，沿安全地形${esc.canSprint ? '疾跑起跳' : '起跳'}脱离`
        : creeperClose
          ? `苦力怕近身危险，沿安全地形${esc.canSprint ? '疾跑' : ''}${jump ? '跃坡' : ''}脱离`
          : bossClose
            ? `遭遇高危 Boss/强敌 ${esc.threatName ?? ''}，沿安全地形${esc.canSprint ? '疾跑' : ''}${jump ? '跃坡' : ''}脱离`
            : specialReason === 'swarm'
              ? `遭遇多只敌对生物围攻，沿安全地形${esc.canSprint ? '疾跑' : ''}${jump ? '跃坡' : ''}拉扯脱身`
              : specialReason === 'ranged'
                ? `遭受远程火力攻击且无盾，沿安全地形${esc.canSprint ? '疾跑' : ''}机动躲避`
                : specialReason === 'unarmed'
                  ? `空手遇袭，沿安全地形${esc.canSprint ? '疾跑' : ''}${jump ? '跃坡' : ''}撤离`
                  : `生命值过低且附近有敌对生物 ${esc.threatName}，沿安全地形${esc.canSprint ? '疾跑' : ''}${jump ? '跃坡' : ''}脱离`;
      return {
        reason,
        operations: [
          { type: 'look', yaw: esc.yaw, pitch: 0 },
          { type: 'move', controls, durationMs },
        ],
      };
    }

    if (!dirs) {
      return inLava
        ? { reason: `身处${hazardLabel}，起跳并后退脱离`, operations: [{ type: 'move', controls: ['back', 'jump'], durationMs: 800 }] }
        : { reason: '生命值过低，中断并后退脱离接触', operations: [{ type: 'move', controls: ['back'], durationMs: 800 }] };
    }
    const labels: Record<keyof SafeRetreatMap, string> = {
      back: '后退', left: '向左侧', right: '向右侧', forward: '向前方',
    };
    const order: Array<keyof SafeRetreatMap> = ['back', 'left', 'right', 'forward'];
    for (const dir of order) {
      if (!dirs[dir]) continue;
      const controls: Array<'forward' | 'back' | 'left' | 'right' | 'jump'> = inLava ? [dir, 'jump'] : [dir];
      const durationMs = dir === 'back' ? 800 : 650;
      const reason = dir === 'back'
        ? (inLava ? `身处${hazardLabel}，起跳并后退脱离` : '生命值过低，中断并后退脱离接触')
        : (inLava ? `身处${hazardLabel}且后方受阻，改为${labels[dir]}起跳脱离` : `生命值过低且后方存在坠落或危险，改为${labels[dir]}脱离接触`);
      return { reason, operations: [{ type: 'move', controls, durationMs }] };
    }
    // All four directions are cliffs/lava/blocked: hold edge with sneak rather than walking off.
    return inLava
      ? { reason: `身处${hazardLabel}，原地上跳尝试脱困并中断当前动作`, operations: [{ type: 'move', controls: ['jump'], durationMs: 600 }] }
      : { reason: '生命值过低且四周存在坠落或危险，原地蹲伏防坠落并中断当前动作', operations: [{ type: 'move', controls: ['sneak'], durationMs: 400 }] };
  }

  private bestFood(inventory?: InventoryEntry[]): string | undefined {
    let best: string | undefined, nutrition = -1, saturation = -1;
    for (const item of inventory ?? []) {
      if (item.count <= 0 || !isValidResourceOrTagSpec(item.name) || isTagSpec(item.name)) continue;
      const food = this.tagRegistry?.getFoodProperty(item.name);
      if (!item.food && !food && !this.tagRegistry?.isEdible(item.name)) continue;
      const points = item.foodPoints ?? food?.nutrition ?? 0;
      const restored = food?.saturation ?? 0;
      if (points > nutrition || (points === nutrition && restored > saturation && item.name.includes(':'))) {
        best = item.name;
        nutrition = points;
        saturation = restored;
      }
    }
    return best;
  }

  private emergencyGoldenApple(inventory?: InventoryEntry[]): string | undefined {
    const carried = new Set((inventory ?? []).filter(i => i.count > 0).map(i => i.name));
    return EMERGENCY_HEAL_FOODS.find(name => carried.has(name));
  }

  private selectEmergencyTotemEquip(reading: SurvivalReading): Extract<BasicOperation, { type: 'equip' }> | undefined {
    if (!reading.equipment?.length) return undefined;
    const offHand = reading.equipment.find(entry => entry.slot === 45);
    if (!offHand || offHand.item?.name === 'totem_of_undying') return undefined;
    const hasTotem = (reading.inventory ?? []).some(
      item => item.name === 'totem_of_undying' && item.count > 0 && (typeof item.slot !== 'number' || (item.slot >= 9 && item.slot <= 44)),
    );
    return hasTotem ? { type: 'equip', item: 'totem_of_undying', destination: 'off-hand' } : undefined;
  }

  private bestMeleeWeapon(inventory?: InventoryEntry[]): string | undefined {
    const carried = new Set((inventory ?? []).filter(i => i.count > 0).map(i => i.name));
    return MELEE_WEAPONS.find(name => carried.has(name));
  }

  private bestSuffocationTool(blockName: string, inventory?: InventoryEntry[]): string | undefined {
    const carried = new Set((inventory ?? []).filter(i => i.count > 0).map(i => i.name));
    const preferShovel = SHOVEL_SUFFOCATION_BLOCKS.has(blockName) || blockName.endsWith('_concrete_powder');
    const candidates = preferShovel ? SHOVEL_TOOLS : PICKAXE_TOOLS;
    return candidates.find(name => carried.has(name));
  }

  private selectArmorUpgrades(reading: SurvivalReading): Array<Extract<BasicOperation, { type: 'equip' }>> {
    // Unknown equipment state != empty slots: require explicit equipment slot observations.
    if (!reading.equipment?.length) return [];
    const inventory = (reading.inventory ?? []).filter(
      item => item.count > 0 && (typeof item.slot !== 'number' || (item.slot >= 9 && item.slot <= 44)),
    );
    if (!inventory.length) return [];

    const observedSlots = new Set<number>();
    const equippedBySlot = new Map<number, string>();
    for (const entry of reading.equipment) {
      observedSlots.add(entry.slot);
      if (entry.item?.name) equippedBySlot.set(entry.slot, entry.item.name);
    }

    const ops: Array<Extract<BasicOperation, { type: 'equip' }>> = [];
    for (const { slot, destination } of ARMOR_SLOTS) {
      if (!observedSlots.has(slot)) continue;
      const tiers = ARMOR_TIERS[destination];
      const currentName = equippedBySlot.get(slot);
      const currentTier = currentName ? (tiers[currentName] ?? 0) : 0;
      let bestName: string | undefined;
      let bestTier = currentTier;
      for (const item of inventory) {
        const tier = tiers[item.name] ?? 0;
        if (tier > bestTier) {
          bestTier = tier;
          bestName = item.name;
        }
      }
      if (bestName) {
        ops.push({ type: 'equip', item: bestName, destination });
      }
    }

    // Equip shield (or totem_of_undying if no shield) into off-hand only when slot 45 is explicitly observed and empty.
    if (observedSlots.has(45) && !equippedBySlot.has(45)) {
      if (inventory.some(item => item.name === 'shield')) {
        ops.push({ type: 'equip', item: 'shield', destination: 'off-hand' });
      } else if (inventory.some(item => item.name === 'totem_of_undying')) {
        ops.push({ type: 'equip', item: 'totem_of_undying', destination: 'off-hand' });
      }
    }
    return ops;
  }
}