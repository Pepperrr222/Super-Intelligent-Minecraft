export {
  COMBAT_ARMOR_SLOTS,
  DEFAULT_COMBAT_SAFETY,
  DEFAULT_PROTECTED_NON_HOSTILES,
  EXPLOSIVE_THREATS,
  MELEE_WEAPON_STATS,
  PASSIVE_HUNT_ANIMALS,
  RANGED_HOSTILES,
  findBestFood,
  getWeaponCooldownMs,
  getWeaponStat,
  hasShieldEquipped,
  isEntityProtected,
  isPlayerEntity,
  selectBestMeleeWeapon,
  type CombatSafetyPolicy,
  type MeleeWeaponStat,
} from './profiles.js';
export {
  decideCombatTactic,
  isStrafeDirectionSafe,
  scoreThreat,
  type CombatTactic,
  type CombatTickInput,
} from './tactics.js';
export {
  CombatEngine,
  type EngageEntityRequest,
  type EngageEntityResult,
  type EngageOutcome,
} from './engine.js';
