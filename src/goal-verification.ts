import { DEFAULT_TAG_REGISTRY } from './modding/tag-registry.js';
import { isTagSpec, isValidResourceOrTagSpec } from './modding/resource-id.js';
import { z } from 'zod';
import { conditionSchema } from './schema.js';
import type { ActionPort, QueryOutcome } from './task.js';
import type { GoalReceipts } from './goal-receipts.js';
import { POWER_BLUEPRINT, LOGISTICS_BLUEPRINT, FACTORY_BLUEPRINT } from './planning/power-line.js';

const coordinate = z.number().finite();
const position = z.object({ x: coordinate, y: coordinate, z: coordinate }).strict();
const containerPosition = z.object({ x: z.number().int().safe(), y: z.number().int().safe(), z: z.number().int().safe() }).strict();
const name = z.string().min(1).max(100);
/** Durable goal checks use stable names/positions, never expiring refs or numeric entity IDs. */
export const goalCheckSchema = z.discriminatedUnion('kind', [
  conditionSchema.options[0], // inventory total, not historical gains
  conditionSchema.options[1].extend({ dimension: name }),
  conditionSchema.options[2], conditionSchema.options[4],
  z.object({ kind: z.literal('equipment_is'), destination: z.enum(['hand','off-hand','head','torso','legs','feet']), item: name }).strict(),
  z.object({ kind: z.literal('player_near'), player: name, distance: coordinate.min(0).max(32) }).strict(),
  z.object({ kind: z.literal('position_near'), position, dimension: name, distance: coordinate.min(0).max(32) }).strict(),
  z.object({ kind: z.literal('collected_at_least'), item: name, count: z.number().int().min(1).max(2304) }).strict(),
  z.object({ kind: z.literal('inventory_at_most'), item: name, count: z.number().int().min(0).max(2304) }).strict(),
  z.object({ kind: z.literal('followed_for'), player: z.string().min(1).max(32), durationMs: z.number().int().min(100).max(120_000) }).strict(),
  z.object({ kind: z.literal('container_deposited_at_least'), position: containerPosition, dimension: name, item: name,
    count: z.number().int().min(1).max(2304) }).strict(),
  z.object({ kind: z.literal('smelted_at_least'), item: name, count: z.number().int().min(1).max(2304) }).strict(),
  z.object({ kind: z.literal('crafted_at_least'), item: name, count: z.number().int().min(1).max(2304) }).strict(),
  z.object({ kind: z.literal('block_nearby'), name, radius: coordinate.min(1).max(32) }).strict(),
  z.object({ kind: z.literal('delivered_to_player'), player: z.string().min(1).max(32), item: name, count: z.number().int().min(1).max(2304) }).strict(),
  z.object({
    kind: z.literal('blueprint_completed'),
    blueprintId: z.string().trim().min(1).max(120),
    origin: containerPosition.optional(),
    rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(),
  }).strict(),
]);
export type GoalCheck = z.infer<typeof goalCheckSchema>;
type Checked = { value: boolean | 'unknown'; observed?: unknown; reason?: string; query?: unknown; result?: QueryOutcome };
const xyz = (value: any): value is { x: number; y: number; z: number } =>
  value && ['x','y','z'].every(key => typeof value[key] === 'number' && Number.isFinite(value[key]));
const distance = (a: {x:number;y:number;z:number}, b: {x:number;y:number;z:number}) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
const dimensionAliases = new Map([
  ['overworld', 'minecraft:overworld'], ['nether', 'minecraft:the_nether'], ['the_nether', 'minecraft:the_nether'],
  ['end', 'minecraft:the_end'], ['the_end', 'minecraft:the_end'],
]);
export const normalizeDimension = (value: string) => {
  const normalized = value.trim().toLowerCase();
  return dimensionAliases.get(normalized) ?? normalized;
};
export const sameDimension = (actual: string, expected: string) => normalizeDimension(actual) === normalizeDimension(expected);

/** Canonical item group tags for open-ended resource goals (e.g. generic "木头/原木/木板"). */
export const ITEM_TAG_GROUPS: Record<string, ReadonlySet<string>> = {
  '#logs': new Set([
    'oak_log', 'spruce_log', 'birch_log', 'jungle_log', 'acacia_log',
    'dark_oak_log', 'mangrove_log', 'cherry_log', 'crimson_stem', 'warped_stem',
  ]),
  '#planks': new Set([
    'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks',
    'dark_oak_planks', 'mangrove_planks', 'cherry_planks', 'crimson_planks', 'warped_planks',
  ]),
};

export function matchesItemSpec(actualItem: string, expectedSpec: string, registry = DEFAULT_TAG_REGISTRY): boolean {
  if (!actualItem || !isValidResourceOrTagSpec(actualItem) || isTagSpec(actualItem) || !isValidResourceOrTagSpec(expectedSpec)) return false;
  return registry.matchesItem(actualItem, expectedSpec);
}

export function matchesBlockSpec(actualBlock: string, expectedSpec: string, registry = DEFAULT_TAG_REGISTRY): boolean {
  if (!actualBlock || !isValidResourceOrTagSpec(actualBlock) || isTagSpec(actualBlock) || !isValidResourceOrTagSpec(expectedSpec)) return false;
  return registry.matchesBlock(actualBlock, expectedSpec);
}

/** Read-only, fresh checks. The model's verdict and referenced evidence never decide these results. */
export function verifyGoalCheck(check: GoalCheck, actions: Pick<ActionPort,'query'>, collected?: Record<string, number>, receipts?: GoalReceipts, tagRegistry = DEFAULT_TAG_REGISTRY): Checked {
  const matches = (actual: string, expected: string) => matchesItemSpec(actual, expected, tagRegistry);
  try {
    if (check.kind === 'followed_for') {
      if (!receipts) return { value: 'unknown', reason: 'FOLLOW_RECEIPTS_UNAVAILABLE' };
      // Separate follow calls must not be added into a fictitious continuous interval.
      const observed = receipts.follows.some(receipt => receipt.player.toLowerCase() === check.player.toLowerCase()
        && receipt.durationMs >= check.durationMs);
      return { value: observed, observed };
    }
    if (check.kind === 'container_deposited_at_least') {
      if (!receipts) return { value: 'unknown', reason: 'DEPOSIT_RECEIPTS_UNAVAILABLE' };
      const observed = receipts.deposits.filter(receipt => sameDimension(receipt.dimension, check.dimension)
        && receipt.position.x === check.position.x && receipt.position.y === check.position.y
        && receipt.position.z === check.position.z && matches(receipt.item, check.item))
        .reduce((sum, receipt) => sum + receipt.count, 0);
      return { value: observed >= check.count, observed };
    }
    if (check.kind === 'smelted_at_least') {
      if (!receipts) return { value: 'unknown', reason: 'SMELT_RECEIPTS_UNAVAILABLE' };
      const observed = (receipts.smelts ?? [])
        .filter(receipt => matches(receipt.item, check.item))
        .reduce((sum, receipt) => sum + receipt.count, 0);
      return { value: observed >= check.count, observed };
    }
    if (check.kind === 'crafted_at_least') {
      if (!receipts) return { value: 'unknown', reason: 'CRAFT_RECEIPTS_UNAVAILABLE' };
      const observed = (receipts.crafts ?? [])
        .filter(receipt => matches(receipt.item, check.item))
        .reduce((sum, receipt) => sum + receipt.count, 0);
      return { value: observed >= check.count, observed };
    }
    if (check.kind === 'block_nearby') {
      const names = tagRegistry.expandSpec('block', check.name);
      if (!names.length) return { value: 'unknown', reason: 'EMPTY_BLOCK_TAG' };
      let unavailable = false;
      // find_blocks accepts up to 32 names per query. Never truncate a large tag.
      for (let start = 0; start < names.length; start += 32) {
        let query = { type: 'find_blocks', names: names.slice(start, start + 32), radius: Math.ceil(check.radius), limit: 4 };
        let result = actions.query(query);
        // Some clients only know part of a server tag. Let the tag-aware
        // query adapter intersect it with the loaded registry in that case.
        if (isTagSpec(check.name) && result.status === 'invalid' && String(result.error).includes('UNKNOWN_BLOCK')) {
          query = { ...query, names: [check.name] };
          result = actions.query(query);
          start = names.length;
        }
        const data = result.data as any;
        if (result.status !== 'succeeded' || !Array.isArray(data?.blocks)) { unavailable = true; continue; }
        const blocks = data.blocks.filter((b: any) => b?.known !== false &&
          (b?.name ? matchesBlockSpec(b.name, check.name, tagRegistry) : !isTagSpec(check.name)));
        if (!blocks.length) continue;
        if (!Number.isInteger(check.radius)) {
          const snap = actions.query({ type: 'snapshot' });
          const pos = snap.status === 'succeeded' ? (snap.data as any)?.position : undefined;
          if (!xyz(pos)) { unavailable = true; continue; }
          if (!blocks.some((b: any) => xyz(b.position) && distance(pos, b.position) <= check.radius)) continue;
        }
        return { value: true, observed: blocks.length, query, result };
      }
      return unavailable ? { value: 'unknown', reason: 'BLOCK_QUERY_UNAVAILABLE' } : { value: false, observed: 0 };
    }
    if (check.kind === 'delivered_to_player') {
      if (!receipts) return { value: 'unknown', reason: 'DELIVERY_RECEIPTS_UNAVAILABLE' };
      const observed = (receipts.deliveries ?? [])
        .filter(receipt => receipt.player.toLowerCase() === check.player.toLowerCase() && matches(receipt.item, check.item))
        .reduce((sum, receipt) => sum + receipt.count, 0);
      return { value: observed >= check.count, observed };
    }
    if (check.kind === 'blueprint_completed') {
      if (!receipts) return { value: 'unknown', reason: 'BUILD_RECEIPTS_UNAVAILABLE' };
      const normalizeBp = (id: string) => id.trim().toLowerCase().replace(/\.(?:nbt|litematic|schem|schematic)$/u, '');
      const expectedRaw = check.blueprintId.trim().toLowerCase();
      const expectedNorm = normalizeBp(expectedRaw);
      const hasExtension = /\.(?:nbt|litematic|schem|schematic)$/u.test(expectedRaw);
      const expectedTokens = expectedNorm.split(/[_\-\s]+/u).filter(Boolean);
      const matchesBpId = (actualId: string) => {
        const actualNorm = normalizeBp(actualId);
        if (actualNorm === expectedNorm) return true;
        if (hasExtension || expectedTokens.length === 0) return false;
        return expectedTokens.every(tok => actualNorm.includes(tok));
      };
      const matching = (receipts.builds ?? []).filter(r =>
        (expectedNorm === POWER_BLUEPRINT ? Boolean(r.charge) && r.blueprintId === POWER_BLUEPRINT
          : expectedNorm === LOGISTICS_BLUEPRINT ? Boolean(r.transport) && r.blueprintId === LOGISTICS_BLUEPRINT
          : expectedNorm === FACTORY_BLUEPRINT ? Boolean(r.production) && r.blueprintId === FACTORY_BLUEPRINT
          : !r.charge && !r.transport && !r.production && matchesBpId(r.blueprintId))
        && (!check.origin || (r.origin.x === check.origin.x && r.origin.y === check.origin.y && r.origin.z === check.origin.z))
        && (check.rotation === undefined || r.rotation === check.rotation),
      );
      const latest = matching.at(-1);
      return {
        value: Boolean(latest && latest.completed === true && latest.doneBlocks >= latest.totalBlocks),
        observed: latest ? { blueprintId: latest.blueprintId, doneBlocks: latest.doneBlocks, totalBlocks: latest.totalBlocks, completed: latest.completed, rotation: latest.rotation,
          ...(latest.charge ? { charge: latest.charge } : {}), ...(latest.transport ? { transport: latest.transport } : {}), ...(latest.production ? { production: latest.production } : {}) } : null,
      };
    }
    if (check.kind === 'inventory_at_most' ||
        (check.kind === 'inventory_at_least' && (isTagSpec(check.item) || check.item.includes(':')))) {
      if (!isValidResourceOrTagSpec(check.item) || (isTagSpec(check.item) && !tagRegistry.expandSpec('item', check.item).length)) {
        return { value: 'unknown', reason: 'UNKNOWN_ITEM_SPEC' };
      }
      const query = { type: 'snapshot' }, result = actions.query(query), data = result.data as any;
      if (result.status !== 'succeeded' || !Array.isArray(data?.inventory)) return { value: 'unknown', query, result };
      const entries = data.inventory.filter((item: any) => typeof item?.name === 'string' && matches(item.name, check.item));
      if (entries.some((item: any) => !Number.isSafeInteger(item?.count) || item.count < 0)) return { value: 'unknown', query, result, reason: 'INVALID_INVENTORY_COUNT' };
      const observed = entries.reduce((sum: number, item: any) => sum + item.count, 0);
      return { value: check.kind === 'inventory_at_most' ? observed <= check.count : observed >= check.count, observed, query, result };
    }
    if (check.kind === 'collected_at_least') {
      if (!collected) return { value: 'unknown', reason: 'COLLECTION_TOTALS_UNAVAILABLE' };
      const gained = Object.entries(collected).reduce((n, [item, count]) => n + (matches(item, check.item) ? count : 0), 0);
      return { value: gained >= check.count, observed: gained };
    }
    if (['inventory_at_least','health_at_least'].includes(check.kind)) {
      const query = { type: 'verify', condition: check };
      const result = actions.query(query), data = result.data as any;
      return { query, result, value: result.status === 'succeeded' && typeof data?.value === 'boolean' ? data.value : 'unknown' };
    }
    const query = { type: 'snapshot' }, result = actions.query(query), snapshot = result.data as any;
    if (result.status !== 'succeeded' || !snapshot) return { value: 'unknown', query, result };
    if ('dimension' in check) {
      if (typeof snapshot.dimension !== 'string') return { value: 'unknown', query, result, reason: 'DIMENSION_NOT_OBSERVED' };
      if (!sameDimension(snapshot.dimension, check.dimension)) return {
        value: false, query, result, reason: 'DIMENSION_MISMATCH',
      };
    }
    if (check.kind === 'dimension_is') return { value: true, query, result };
    if (check.kind === 'block_is') {
      if (isTagSpec(check.name) || check.name.includes(':')) {
        const query = { type: 'inspect_block', position: check.position };
        const result = actions.query(query), block = result.data as any;
        if (result.status !== 'succeeded' || block?.known === false || !block?.name) return { value: 'unknown', query, result };
        if (!matchesBlockSpec(block.name, check.name, tagRegistry)) return { value: false, observed: block, query, result };
        for (const [key, expected] of Object.entries(check.properties ?? {})) {
          if (!Object.hasOwn(block.properties ?? {}, key)) return { value: 'unknown', query, result };
          if (block.properties[key] !== expected) return { value: false, observed: block, query, result };
        }
        return { value: true, observed: block, query, result };
      }
      const { dimension, ...condition } = check;
      const query = { type: 'verify', condition }, result = actions.query(query), data = result.data as any;
      return { query, result, value: result.status === 'succeeded' && typeof data?.value === 'boolean' ? data.value : 'unknown' };
    }
    if (check.kind === 'equipment_is') {
      const slots = { 'off-hand': 45, head: 5, torso: 6, legs: 7, feet: 8 };
      const entry = check.destination === 'hand' ? undefined : snapshot.equipment?.find((e: any) => e.slot === slots[check.destination as keyof typeof slots]);
      const known = check.destination === 'hand' ? 'heldItem' in snapshot : Boolean(entry && 'item' in entry);
      const item = check.destination === 'hand' ? snapshot.heldItem : entry?.item;
      return { value: known ? matches(item?.name, check.item) : 'unknown', query, result };
    }
    if (check.kind === 'player_near' || check.kind === 'position_near') {
      const target = check.kind === 'position_near' ? check.position : snapshot.entities?.find((e: any) =>
        typeof e.username === 'string' && e.username.toLowerCase() === check.player.toLowerCase())?.position;
      if (!xyz(snapshot.position) || !xyz(target)) return { value: 'unknown', query, result, reason: 'POSITION_NOT_OBSERVED' };
      const observed = distance(snapshot.position, target);
      return { value: observed <= check.distance, observed, query, result };
    }
    return { value: 'unknown', reason: 'UNSUPPORTED_CHECK' };
  } catch (error) {
    return { value: 'unknown', reason: error instanceof Error ? error.message : String(error) };
  }
}
