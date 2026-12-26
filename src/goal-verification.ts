import { z } from 'zod';
import { conditionSchema } from './schema.js';
import type { ActionPort, QueryOutcome } from './task.js';
import type { GoalReceipts } from './goal-receipts.js';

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

export function matchesItemSpec(actualItem: string, expectedItem: string): boolean {
  const group = ITEM_TAG_GROUPS[expectedItem];
  return group ? group.has(actualItem) : actualItem === expectedItem;
}

function sumMatchingMap(counts: Record<string, number>, expectedItem: string): number {
  const group = ITEM_TAG_GROUPS[expectedItem];
  if (!group) return counts[expectedItem] ?? 0;
  let total = 0;
  for (const [item, count] of Object.entries(counts)) {
    if (group.has(item)) total += count;
  }
  return total;
}

/** Read-only, fresh checks. The model's verdict and referenced evidence never decide these results. */
export function verifyGoalCheck(check: GoalCheck, actions: Pick<ActionPort,'query'>, collected?: Record<string, number>, receipts?: GoalReceipts): Checked {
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
        && receipt.position.z === check.position.z && matchesItemSpec(receipt.item, check.item))
        .reduce((sum, receipt) => sum + receipt.count, 0);
      return { value: observed >= check.count, observed };
    }
    if (check.kind === 'smelted_at_least') {
      if (!receipts) return { value: 'unknown', reason: 'SMELT_RECEIPTS_UNAVAILABLE' };
      const observed = (receipts.smelts ?? [])
        .filter(receipt => matchesItemSpec(receipt.item, check.item))
        .reduce((sum, receipt) => sum + receipt.count, 0);
      return { value: observed >= check.count, observed };
    }
    if (check.kind === 'crafted_at_least') {
      if (!receipts) return { value: 'unknown', reason: 'CRAFT_RECEIPTS_UNAVAILABLE' };
      const observed = (receipts.crafts ?? [])
        .filter(receipt => matchesItemSpec(receipt.item, check.item))
        .reduce((sum, receipt) => sum + receipt.count, 0);
      return { value: observed >= check.count, observed };
    }
    if (check.kind === 'block_nearby') {
      const query = { type: 'find_blocks', names: [check.name], radius: Math.min(32, Math.ceil(check.radius)), limit: 4 };
      const result = actions.query(query), data = result.data as any;
      if (result.status !== 'succeeded' || !Array.isArray(data?.blocks)) return { value: 'unknown', query, result };
      const blocks = data.blocks as Array<{ position?: unknown }>;
      if (!blocks.length) return { value: false, observed: 0, query, result };
      if (!Number.isInteger(check.radius) && blocks.some(b => xyz(b?.position))) {
        const snap = actions.query({ type: 'snapshot' });
        const pos = snap.status === 'succeeded' ? (snap.data as any)?.position : undefined;
        if (xyz(pos)) {
          const matched = blocks.some(b => xyz(b?.position) && distance(pos, b.position) <= check.radius);
          return { value: matched, observed: blocks.length, query, result };
        }
      }
      return { value: true, observed: blocks.length, query, result };
    }
    if (check.kind === 'delivered_to_player') {
      if (!receipts) return { value: 'unknown', reason: 'DELIVERY_RECEIPTS_UNAVAILABLE' };
      const observed = (receipts.deliveries ?? [])
        .filter(receipt => receipt.player.toLowerCase() === check.player.toLowerCase() && matchesItemSpec(receipt.item, check.item))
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
        matchesBpId(r.blueprintId)
        && (!check.origin || (r.origin.x === check.origin.x && r.origin.y === check.origin.y && r.origin.z === check.origin.z))
        && (check.rotation === undefined || r.rotation === check.rotation),
      );
      const latest = matching.at(-1);
      return {
        value: Boolean(latest && latest.completed === true && latest.doneBlocks >= latest.totalBlocks),
        observed: latest ? { blueprintId: latest.blueprintId, doneBlocks: latest.doneBlocks, totalBlocks: latest.totalBlocks, completed: latest.completed, rotation: latest.rotation } : null,
      };
    }
    if (check.kind === 'inventory_at_most') {
      const query = { type: 'snapshot' }, result = actions.query(query), data = result.data as any;
      if (result.status !== 'succeeded' || !Array.isArray(data?.inventory)) return { value: 'unknown', query, result };
      const entries = data.inventory.filter((item: any) => typeof item?.name === 'string' && matchesItemSpec(item.name, check.item));
      if (entries.some((item: any) => !Number.isSafeInteger(item?.count) || item.count < 0)) return { value: 'unknown', query, result, reason: 'INVALID_INVENTORY_COUNT' };
      const observed = entries.reduce((sum: number, item: any) => sum + item.count, 0);
      return { value: observed <= check.count, observed, query, result };
    }
    if (check.kind === 'collected_at_least') {
      if (!collected) return { value: 'unknown', reason: 'COLLECTION_TOTALS_UNAVAILABLE' };
      const gained = sumMatchingMap(collected, check.item);
      return { value: gained >= check.count, observed: gained };
    }
    if (check.kind === 'inventory_at_least' && ITEM_TAG_GROUPS[check.item]) {
      const query = { type: 'snapshot' }, result = actions.query(query), data = result.data as any;
      if (result.status !== 'succeeded' || !Array.isArray(data?.inventory)) return { value: 'unknown', query, result };
      const entries = data.inventory.filter((item: any) => typeof item?.name === 'string' && matchesItemSpec(item.name, check.item));
      if (entries.some((item: any) => !Number.isSafeInteger(item?.count) || item.count < 0)) return { value: 'unknown', query, result, reason: 'INVALID_INVENTORY_COUNT' };
      const observed = entries.reduce((sum: number, item: any) => sum + item.count, 0);
      return { value: observed >= check.count, observed, query, result };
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
      const { dimension, ...condition } = check;
      const query = { type: 'verify', condition }, result = actions.query(query), data = result.data as any;
      return { query, result, value: result.status === 'succeeded' && typeof data?.value === 'boolean' ? data.value : 'unknown' };
    }
    if (check.kind === 'equipment_is') {
      const slots = { 'off-hand': 45, head: 5, torso: 6, legs: 7, feet: 8 };
      const entry = check.destination === 'hand' ? undefined : snapshot.equipment?.find((e: any) => e.slot === slots[check.destination as keyof typeof slots]);
      const known = check.destination === 'hand' ? 'heldItem' in snapshot : Boolean(entry && 'item' in entry);
      const item = check.destination === 'hand' ? snapshot.heldItem : entry?.item;
      return { value: known ? item?.name === check.item : 'unknown', query, result };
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
