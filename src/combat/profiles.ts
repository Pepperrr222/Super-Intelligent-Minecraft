import type { Bot } from 'mineflayer';

export type MeleeWeaponStat = {
  name: string;
  damage: number;
  cooldownMs: number;
  tier: number;
  kind: 'sword' | 'axe' | 'trident' | 'mace';
};

export const MELEE_WEAPON_STATS: readonly MeleeWeaponStat[] = [
  { name: 'netherite_sword', damage: 8, cooldownMs: 625, tier: 6, kind: 'sword' },
  { name: 'diamond_sword', damage: 7, cooldownMs: 625, tier: 5, kind: 'sword' },
  { name: 'iron_sword', damage: 6, cooldownMs: 625, tier: 4, kind: 'sword' },
  { name: 'stone_sword', damage: 5, cooldownMs: 625, tier: 2, kind: 'sword' },
  { name: 'golden_sword', damage: 4, cooldownMs: 625, tier: 1, kind: 'sword' },
  { name: 'wooden_sword', damage: 4, cooldownMs: 625, tier: 1, kind: 'sword' },
  { name: 'netherite_axe', damage: 10, cooldownMs: 1000, tier: 6, kind: 'axe' },
  { name: 'diamond_axe', damage: 9, cooldownMs: 1000, tier: 5, kind: 'axe' },
  { name: 'iron_axe', damage: 9, cooldownMs: 1110, tier: 4, kind: 'axe' },
  { name: 'stone_axe', damage: 9, cooldownMs: 1250, tier: 2, kind: 'axe' },
  { name: 'trident', damage: 9, cooldownMs: 910, tier: 5, kind: 'trident' },
  { name: 'mace', damage: 6, cooldownMs: 1670, tier: 5, kind: 'mace' },
  { name: 'golden_axe', damage: 7, cooldownMs: 1000, tier: 1, kind: 'axe' },
  { name: 'wooden_axe', damage: 7, cooldownMs: 1250, tier: 1, kind: 'axe' },
];

const WEAPON_STAT_MAP = new Map(MELEE_WEAPON_STATS.map(w => [w.name, w]));

export const PASSIVE_HUNT_ANIMALS = new Set([
  'cow',
  'pig',
  'sheep',
  'chicken',
  'rabbit',
  'mooshroom',
  'goat',
  'hoglin',
]);

export const RANGED_HOSTILES = new Set([
  'skeleton',
  'stray',
  'bogged',
  'pillager',
  'blaze',
  'ghast',
  'witch',
  'breeze',
  'drowned',
]);

export const EXPLOSIVE_THREATS = new Set(['creeper', 'wither', 'ender_dragon', 'warden']);

export const DEFAULT_PROTECTED_NON_HOSTILES = new Set([
  'villager',
  'wandering_trader',
  'iron_golem',
  'snow_golem',
  'wolf',
  'cat',
  'horse',
  'donkey',
  'mule',
  'camel',
  'allay',
  'sniffer',
  'armadillo',
]);

export const COMBAT_ARMOR_SLOTS: ReadonlyArray<{
  slot: number;
  destination: 'head' | 'torso' | 'legs' | 'feet';
  tiers: Record<string, number>;
}> = [
  {
    slot: 6,
    destination: 'torso',
    tiers: {
      leather_chestplate: 1,
      golden_chestplate: 2,
      chainmail_chestplate: 3,
      iron_chestplate: 4,
      diamond_chestplate: 5,
      netherite_chestplate: 6,
    },
  },
  {
    slot: 7,
    destination: 'legs',
    tiers: {
      leather_leggings: 1,
      golden_leggings: 2,
      chainmail_leggings: 3,
      iron_leggings: 4,
      diamond_leggings: 5,
      netherite_leggings: 6,
    },
  },
  {
    slot: 5,
    destination: 'head',
    tiers: {
      leather_helmet: 1,
      golden_helmet: 2,
      chainmail_helmet: 3,
      turtle_helmet: 3.5,
      iron_helmet: 4,
      diamond_helmet: 5,
      netherite_helmet: 6,
    },
  },
  {
    slot: 8,
    destination: 'feet',
    tiers: {
      leather_boots: 1,
      golden_boots: 2,
      chainmail_boots: 3,
      iron_boots: 4,
      diamond_boots: 5,
      netherite_boots: 6,
    },
  },
];

export type CombatSafetyPolicy = {
  protectOwners: boolean;
  protectPlayers: boolean;
  protectNeutralAndPets: boolean;
  playerSweepGuardDistance: number;
  retreatHealth: number;
  reengageHealth: number;
  owners: string[];
};

export const DEFAULT_COMBAT_SAFETY: CombatSafetyPolicy = {
  protectOwners: false,
  protectPlayers: false,
  protectNeutralAndPets: true,
  playerSweepGuardDistance: 2.0,
  retreatHealth: 6,
  reengageHealth: 12,
  owners: [],
};

export function getWeaponStat(itemName: string | null | undefined): MeleeWeaponStat | undefined {
  return typeof itemName === 'string' ? WEAPON_STAT_MAP.get(itemName) : undefined;
}

export function getWeaponCooldownMs(itemName: string | null | undefined): number {
  return getWeaponStat(itemName)?.cooldownMs ?? 500;
}

export function selectBestMeleeWeapon(
  inventory: ReadonlyArray<{ name?: string; count?: number }> | undefined,
  preferFast = true,
): string | undefined {
  const carried = new Set(
    (inventory ?? [])
      .filter(i => typeof i?.name === 'string' && (typeof i.count !== 'number' || i.count > 0))
      .map(i => i.name!),
  );
  let best: { name: string; score: number } | undefined;
  for (const stat of MELEE_WEAPON_STATS) {
    if (!carried.has(stat.name)) continue;
    const dps = stat.damage / (stat.cooldownMs / 1000);
    const fastBonus = preferFast && stat.kind === 'sword' ? 0.5 : 0;
    const score = dps + fastBonus + stat.tier * 0.05;
    if (!best || score > best.score) best = { name: stat.name, score };
  }
  return best?.name;
}

export function isPlayerEntity(entity: { type?: string; name?: string; username?: string } | null | undefined): boolean {
  return Boolean(entity && (entity.type === 'player' || entity.name === 'player' || entity.username));
}

export function isEntityProtected(
  entity: { type?: string; name?: string; username?: string } | null | undefined,
  policy: Partial<CombatSafetyPolicy> = {},
  explicitTarget = false,
): boolean {
  if (!entity) return true;
  const cfg = { ...DEFAULT_COMBAT_SAFETY, ...policy };
  if (isPlayerEntity(entity)) {
    if (explicitTarget && policy.protectPlayers !== true) return false;
    if (cfg.protectPlayers) return true;
    if (cfg.protectOwners && entity.username && cfg.owners.length > 0) {
      const lower = entity.username.toLowerCase();
      if (cfg.owners.some(o => o.toLowerCase() === lower)) return true;
    }
    return false;
  }
  if (explicitTarget) return false;
  if (cfg.protectNeutralAndPets && typeof entity.name === 'string' && DEFAULT_PROTECTED_NON_HOSTILES.has(entity.name)) {
    return true;
  }
  return false;
}

export function hasShieldEquipped(bot: Bot): boolean {
  return bot.inventory?.slots?.[45]?.name === 'shield';
}

export function findBestFood(
  inventory: ReadonlyArray<{ name: string; count: number; food?: boolean; foodPoints?: number }> | undefined,
  registry?: Bot['registry'],
): string | undefined {
  let best: { name: string; points: number } | undefined;
  for (const item of inventory ?? []) {
    if (!item?.name || item.count <= 0) continue;
    const regFood = registry?.foodsByName?.[item.name];
    const isFood = item.food === true || Boolean(regFood);
    if (!isFood) continue;
    const points = typeof item.foodPoints === 'number' ? item.foodPoints : (regFood?.foodPoints ?? 1);
    if (!best || points > best.points) best = { name: item.name, points };
  }
  return best?.name;
}
