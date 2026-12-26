import type { Bot } from 'mineflayer';
import {
  isEncapsulatingSoftCover,
  isFenceGate,
  isSoftNaturalCover,
  isWoodenDoor,
  snowLayerCount,
} from './navigation/profiles.js';
import { createSafeMovements } from './navigation/safe-movements.js';

export {
  isEncapsulatingSoftCover,
  isFenceGate,
  isSoftNaturalCover,
  isWoodenDoor,
  snowLayerCount,
};

/** Backwards-compatible wrapper delegating to the careful navigation profile. */
export function configureCerebellumMovements<T extends Record<string, any>>(bot: Bot, movements: T): T {
  return createSafeMovements(bot, movements, 'careful');
}
