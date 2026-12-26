import { EventEmitter } from 'node:events';
import type { Bot } from 'mineflayer';
import { extractItemEnchants } from './observation.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const mineflayerRequire = createRequire(require.resolve('mineflayer'));

/** Pass before the first client for this version is created (protocol codecs are cached).
 * Does not edit dependencies or mutate minecraft-data's shared registry.
 */
export function protocolCompatibility(version: string): { customPackets?: Record<string, unknown> } {
  if (version !== '1.21.1') return {};
  const data = mineflayerRequire('minecraft-data')(version);
  const recipe = structuredClone(data.protocol.play.toClient.types.packet_declare_recipes);
  const mapper = recipe[1][0].type[1].type[1].find((field: any) => field.name === 'type').type[1];
  // A stale banner recipe shifts every subsequent serializer ID in minecraft-data 3.117.0.
  // Guard the exact broken layout; an upstream corrected registry needs no override.
  if (mapper.mappings['11'] !== 'minecraft:crafting_special_banneraddpattern') return {};
  if (mapper.mappings['15'] !== 'minecraft:crafting_special_repairitem'
      || mapper.mappings['23'] !== 'minecraft:crafting_decorated_pot'
      || Object.keys(mapper.mappings).length !== 24) {
    throw new Error('Unsupported 1.21.1 recipe serializer layout; review protocol compatibility');
  }
  mapper.mappings = Object.fromEntries(Object.entries(mapper.mappings)
    .filter(([id]) => id !== '11').map(([id, name]) => [Number(id) > 11 ? Number(id) - 1 : id, name]));
  return { customPackets: { [data.version.majorVersion]: { play: { toClient: { types: { packet_declare_recipes: recipe } } } } } };
}

const patchedBots = new WeakSet<Bot>();

export function patchBotCompatibility(bot: Bot): void {
  if (patchedBots.has(bot) || typeof bot.digTime !== 'function') return;
  patchedBots.add(bot);
  const original = bot.digTime.bind(bot);
  bot.digTime = block => {
    if (!bot.entity || typeof block?.digTime !== 'function') return original(block);
    const held = bot.heldItem;
    const helmet = bot.inventory?.slots[bot.getEquipmentDestSlot?.('head') ?? 5];
    const eye = (bot as Bot & { _getBlockAtEyeLevel?: () => { name: string } | null })._getBlockAtEyeLevel?.();
    return block.digTime(held?.type ?? null, bot.game?.gameMode === 'creative',
      eye?.name === 'water' || eye?.name === 'flowing_water', !bot.entity.onGround,
      [...extractItemEnchants(held, bot.registry), ...extractItemEnchants(helmet, bot.registry)],
      bot.entity.effects);
  };

  // Pathfinder 2.4.5 resetPath registers a pair before stopDigging. If dig
  // rejected before starting, stopDigging is a no-op and neither event fires.
  // Wait for synchronous cancellation, then remove only that idle pair.
  if (!(bot instanceof EventEmitter)) return;
  const events: EventEmitter = bot;
  events.on('newListener', (event: string | symbol, listener: () => void) => {
    if (event !== 'diggingCompleted' || listener.name !== 'detectDiggingStopped') return;
    queueMicrotask(() => {
      if (bot.targetDigBlock || !bot.listeners('diggingAborted').includes(listener)) return;
      bot.removeListener('diggingAborted', listener);
      bot.removeListener('diggingCompleted', listener);
    });
  });
}
