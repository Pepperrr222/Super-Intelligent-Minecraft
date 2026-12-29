import type { ActionResult } from './schema.js';

export type FollowReceipt = { player: string; targetRef: string; durationMs: number; elapsedMs: number };
export type DepositReceipt = {
  dimension: string;
  position: { x: number; y: number; z: number };
  item: string;
  count: number;
};
export type SmeltReceipt = { item: string; count: number };
export type CraftReceipt = { item: string; count: number };
type CraftInputReceipt = CraftReceipt & { output: string };
export type DeliveryReceipt = { player: string; item: string; count: number; recipientConfirmed: false };
export type BlueprintReceipt = {
  blueprintId: string;
  origin: { x: number; y: number; z: number };
  rotation: number;
  doneBlocks: number;
  totalBlocks: number;
  completed: boolean;
};
/** Derived from successful program receipts; never accepted from model prose. */
export type GoalReceipts = {
  follows: FollowReceipt[];
  deposits: DepositReceipt[];
  smelts?: SmeltReceipt[];
  crafts?: CraftReceipt[];
  consumed?: CraftInputReceipt[];
  deliveries?: DeliveryReceipt[];
  builds?: BlueprintReceipt[];
};

type Point = { x: number; y: number; z: number };
type EffectLike = Pick<ActionResult, 'status' | 'type' | 'data'>;
type StepLike = {
  status?: string;
  data?: unknown;
  partialEffects?: EffectLike[];
};
type BatchLike = { id?: unknown; stepResults?: StepLike[]; lastResult?: StepLike };
type EventLike = { goalId?: string | null; kind?: string; data?: unknown };

const record = (value: unknown): Record<string, any> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined;
const positiveCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2304;
const name = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 100;
const point = (value: unknown): value is Point => {
  const p = record(value);
  return !!p && ['x', 'y', 'z'].every(key => Number.isSafeInteger(p[key]));
};
const operation = (effect: EffectLike) => {
  const data = record(effect.data);
  return effect.type === 'operate' ? data?.operation : effect.type;
};

function followFromStep(step: StepLike | undefined): FollowReceipt | undefined {
  if (step?.status !== 'ok') return undefined;
  const data = record(step.data), output = record(data?.output), follow = record(output?.follow);
  if (data?.skillId !== 'follow_player_for' || follow?.evidence !== 'follow_interval_elapsed') return undefined;
  if (typeof follow.player !== 'string' || !follow.player.trim() || follow.player.length > 32) return undefined;
  if (typeof follow.targetRef !== 'string' || !follow.targetRef || follow.targetRef.length > 100) return undefined;
  if (!Number.isSafeInteger(follow.durationMs) || follow.durationMs < 100 || follow.durationMs > 120_000) return undefined;
  if (!Number.isSafeInteger(follow.elapsedMs) || follow.elapsedMs < follow.durationMs) return undefined;
  const native = (step.partialEffects ?? []).some(effect => {
    const output = record(effect.data);
    return effect.status === 'succeeded' && operation(effect) === 'follow'
      && output?.targetRef === follow.targetRef
      && output?.evidence === 'follow_interval_elapsed' && Number.isSafeInteger(output.durationMs)
      && output.durationMs >= follow.durationMs;
  });
  if (!native) return undefined;
  return { player: follow.player, targetRef: follow.targetRef, durationMs: follow.durationMs, elapsedMs: follow.elapsedMs };
}

function depositFromEffect(effect: EffectLike): DepositReceipt | undefined {
  if (effect.status !== 'succeeded' || operation(effect) !== 'container_transfer') return undefined;
  const data = record(effect.data), transfer = record(data?.transfer);
  if (!transfer || transfer.direction !== 'deposit' || !name(transfer.item) || !positiveCount(transfer.count)) return undefined;
  if (typeof transfer.dimension !== 'string' || !transfer.dimension || transfer.dimension.length > 100 || !point(transfer.position)) return undefined;
  if (!Number.isSafeInteger(transfer.containerBefore) || transfer.containerBefore < 0
    || !Number.isSafeInteger(transfer.containerAfter) || transfer.containerAfter < 0
    || transfer.containerAfter - transfer.containerBefore !== transfer.count
    || transfer.containerDelta !== transfer.count
    || transfer.inventoryDelta !== -transfer.count) return undefined;
  return { dimension: transfer.dimension, position: transfer.position, item: transfer.item, count: transfer.count };
}

function smeltFromEffect(effect: EffectLike): SmeltReceipt | undefined {
  if (effect.status !== 'succeeded' || operation(effect) !== 'furnace_take') return undefined;
  const data = record(effect.data);
  if (!data || data.evidence !== 'inventory_delta' || !name(data.item) || !positiveCount(data.gained)) return undefined;
  return { item: data.item, count: data.gained };
}

function craftFromEffect(effect: EffectLike): CraftReceipt | undefined {
  const op = operation(effect);
  if (effect.status !== 'succeeded' || (op !== 'craft_output' && op !== 'craft' && op !== 'fd_cook_pot' && op !== 'fd_cut_board')) return undefined;
  const data = record(effect.data);
  if (!data || data.evidence !== 'inventory_delta' || !name(data.item) || !positiveCount(data.gained)) return undefined;
  return { item: data.item, count: data.gained };
}

function deliveryFromStep(step: StepLike | undefined): DeliveryReceipt | undefined {
  if (step?.status !== 'ok') return undefined;
  const data = record(step.data), output = record(data?.output), delivery = record(output?.delivery);
  if (data?.skillId !== 'deliver_to_player' || delivery?.evidence !== 'inventory_delta' || delivery?.recipientConfirmed !== false) return undefined;
  if (typeof delivery.player !== 'string' || !delivery.player.trim() || delivery.player.length > 32) return undefined;
  if (!name(delivery.item) || !positiveCount(delivery.count)) return undefined;
  const native = (step.partialEffects ?? []).some(effect => {
    const out = record(effect.data);
    return effect.status === 'succeeded' && operation(effect) === 'toss'
      && out?.item === delivery.item && out?.evidence === 'inventory_delta'
      && positiveCount(out.removed) && out.removed >= delivery.count;
  });
  if (!native) return undefined;
  return { player: delivery.player, item: delivery.item, count: delivery.count, recipientConfirmed: false };
}

function buildFromStep(step: StepLike | undefined): BlueprintReceipt | undefined {
  if (!step || !['ok', 'partial'].includes(step.status ?? '')) return undefined;
  const data = record(step.data);
  if (data?.skillId !== 'build_blueprint') return undefined;
  const output = record(data.output) ?? data;
  const progress = record(output.progress);
  if (typeof output.blueprintId !== 'string' || !output.blueprintId.trim() || !point(output.origin) || !progress) return undefined;
  const doneBlocks = typeof progress.doneBlocks === 'number' && Number.isSafeInteger(progress.doneBlocks) && progress.doneBlocks >= 0
    ? progress.doneBlocks : undefined;
  const totalBlocks = typeof progress.totalBlocks === 'number' && Number.isSafeInteger(progress.totalBlocks) && progress.totalBlocks >= 0
    ? progress.totalBlocks : undefined;
  if (doneBlocks === undefined || totalBlocks === undefined || typeof progress.completed !== 'boolean') return undefined;
  const rotation = output.rotation === 90 || output.rotation === 180 || output.rotation === 270 ? output.rotation : 0;
  return {
    blueprintId: output.blueprintId.trim(),
    origin: output.origin,
    rotation,
    doneBlocks,
    totalBlocks,
    completed: progress.completed,
  };
}

/** Batch IDs are deduplicated, and stepResults takes precedence over its lastResult mirror. */
export function goalReceiptsFromEvents(events: readonly EventLike[], goalId: string): GoalReceipts {
  const receipts: GoalReceipts & { smelts: SmeltReceipt[]; crafts: CraftReceipt[]; consumed: CraftInputReceipt[]; deliveries: DeliveryReceipt[]; builds: BlueprintReceipt[] } = {
    follows: [], deposits: [], smelts: [], crafts: [], consumed: [], deliveries: [], builds: [],
  };
  const seen = new Set<string>();
  for (const event of events) {
    if (event.goalId !== goalId || event.kind !== 'batch') continue;
    const batch = record(event.data) as BatchLike | undefined;
    const id = typeof batch?.id === 'string' ? batch.id : '';
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    const steps = Array.isArray(batch?.stepResults) ? batch.stepResults : batch?.lastResult ? [batch.lastResult] : [];
    for (const step of steps) {
      const follow = followFromStep(step);
      if (follow) receipts.follows.push(follow);
      const delivery = deliveryFromStep(step);
      if (delivery) receipts.deliveries.push(delivery);
      const build = buildFromStep(step);
      if (build) receipts.builds.push(build);
      for (const effect of step.partialEffects ?? []) {
        const deposit = depositFromEffect(effect);
        if (deposit) receipts.deposits.push(deposit);
        const smelt = smeltFromEffect(effect);
        if (smelt) receipts.smelts.push(smelt);
        const craft = craftFromEffect(effect);
        if (craft) {
          receipts.crafts.push(craft);
          const inputs = record(effect.data)?.consumed;
          if (Array.isArray(inputs) && ['craft', 'craft_output'].includes(operation(effect))) {
            for (const input of inputs) {
              if (name(input?.item) && positiveCount(input.count)) {
                receipts.consumed.push({ item: input.item, count: input.count, output: craft.item });
              }
            }
          }
        }
      }
    }
  }
  return receipts;
}
