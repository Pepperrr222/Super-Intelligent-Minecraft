import type { ActionResult } from './schema.js';
import { machineStateSchema } from './modding/bridge-protocol.js';
import { CABLE, INFUSER, POWER_BLUEPRINT, WIND, LOGISTICS_BLUEPRINT, FACTORY_BLUEPRINT, ALLOY_INFUSED, PIPE } from './planning/power-line.js';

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
  charge?: { gained: number; unit: 'J' | 'FE'; receiver: Point; dimension: string };
  transport?: { item: string; arrived: number; destination: Point; dimension: string };
  production?: { item: string; produced: number; outputBarrel: Point; energyGained: number; unit: 'J' | 'FE'; dimension: string };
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
  if (effect.status !== 'succeeded' || (op !== 'craft_output' && op !== 'craft' && op !== 'fd_cook_pot'
    && op !== 'fd_cut_board' && op !== 'mek_metallurgic_infuse')) return undefined;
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

const equal = (a: Point, b: Point) => a.x === b.x && a.y === b.y && a.z === b.z;
function placed(step: StepLike, pos: Point, block: string) {
  return step.partialEffects?.some(e => {
    const d = record(e.data);
    return e.status === 'succeeded' && operation(e) === 'place' && d?.block === block &&
      d.item === block && d.evidence === 'client_block_changed' && point(d.position) && equal(d.position, pos);
  });
}
function connected(path: Point[]) {
  return path.every((pos, i) => {
    const prev = path[i - 1];
    return (!prev || (prev.y === pos.y && Math.abs(prev.x - pos.x) + Math.abs(prev.z - pos.z) === 1))
      && !path.slice(0, i).some(other => equal(other, pos));
  });
}

function logisticsFromStep(step: StepLike, output: Record<string, any>): BlueprintReceipt | undefined {
  if (step.status !== 'ok' || output.built !== true || output.evidence !== 'barrel_transfer' ||
      output.item !== 'cobblestone' || output.arrived !== 1 || output.remaining !== 0) return;
  const { source, hopper, pipes, destination } = output.plan ?? {};
  if (!point(source) || !point(hopper) || !point(destination) || !Array.isArray(pipes) || !pipes.length ||
      pipes.length > 9 || !pipes.every(point) || !connected([...pipes, destination]) ||
      !equal({ ...source, y: source.y - 1 }, hopper) || !equal({ ...hopper, y: hopper.y - 1 }, pipes[0]) ||
      !placed(step, source, 'barrel') || !placed(step, destination, 'barrel') || !placed(step, hopper, 'hopper')
      || !pipes.every(p => placed(step, p, PIPE))) return;
  const effects = step.partialEffects ?? [];
  const transfers = effects.filter(e => operation(e) === 'container_transfer');
  if (transfers.length !== 1) return;
  const deposit = depositFromEffect(transfers[0]);
  if (!deposit || !equal(deposit.position, source) || deposit.item !== output.item || deposit.count !== 1) return;
  const i = effects.indexOf(transfers[0]);
  const observed = (after: boolean, position: Point, count: number) => effects.some((e, j) => {
    if ((j > i) !== after || e.status !== 'succeeded' || operation(e) !== 'container_inspect') return false;
    const d = record(e.data);
    if (d?.evidence !== 'client_window' || !point(d.position) || !equal(d.position, position)
        || !Array.isArray(d.items) || d.items.length !== 27) return false;
    const items = d.items.filter(slot => slot?.item);
    return items.length === count && (!count || (items[0].item.name === output.item && items[0].item.count === 1));
  });
  if (!observed(false, source, 0) || !observed(false, destination, 0) ||
      !observed(true, source, 0) || !observed(true, destination, 1)) return;
  return { blueprintId: LOGISTICS_BLUEPRINT, origin: source, rotation: 0, totalBlocks: pipes.length + 3,
    doneBlocks: pipes.length + 3, completed: true,
    transport: { item: output.item, arrived: 1, destination, dimension: deposit.dimension } };
}

// A procedural blueprint has no static file. Require every placement and the server's
// open-circuit and loaded measurements before issuing a completion receipt.
function powerFromStep(step: StepLike, output: Record<string, any>): BlueprintReceipt | undefined {
  if (step.status !== 'ok' || output.built !== true || output.evidence !== 'receiver_energy_delta') return;
  const { generator, cables, infuser, facing } = output.plan ?? {};
  if (!point(generator) || !point(infuser) || !Array.isArray(cables) || !cables.length ||
      cables.length > 8 || !cables.every(point)) return;
  const path = [generator, ...cables, infuser];
  if (!connected(path)) return;
  for (const [i, pos] of path.entries()) {
    const block = i === 0 ? WIND : i === path.length - 1 ? INFUSER : CABLE;
    if (!placed(step, pos, block)) return;
  }
  const [source, isolated, before, after] = [output.source, output.isolated, output.before, output.after]
    .map(s => machineStateSchema.safeParse(s).data);
  const direction = cables[0].x > generator.x ? 'east' : cables[0].x < generator.x ? 'west'
    : cables[0].z > generator.z ? 'south' : 'north';
  if (!source || source.block !== WIND || !equal(source.position, generator) || source.facing !== direction ||
      facing !== direction || !isolated?.energy || !before?.energy || !after?.energy ||
      isolated.gameTime >= before.gameTime || before.gameTime >= after.gameTime ||
      isolated.energy.stored !== before.energy.stored || after.energy.stored <= before.energy.stored ||
      after.energy.stored - before.energy.stored !== output.gained || after.energy.unit !== output.unit) return;
  for (const read of [isolated, before, after]) {
    if (read.block !== INFUSER || !equal(read.position, infuser) || read.dimension !== source.dimension ||
        read.energy?.unit !== after.energy.unit || read.energy.capacity !== after.energy.capacity) return;
  }
  return { blueprintId: POWER_BLUEPRINT, origin: generator, rotation: ['north','east','south','west'].indexOf(direction) * 90,
    totalBlocks: path.length, doneBlocks: path.length, completed: true,
    charge: { receiver: infuser, gained: output.gained, unit: after.energy.unit, dimension: source.dimension } };
}

function factoryFromStep(step: StepLike, output: Record<string, any>): BlueprintReceipt | undefined {
  if (step.status !== 'ok' || output.built !== true || output.evidence !== 'factory_auto_production'
      || output.outputItem !== ALLOY_INFUSED || !positiveCount(output.produced)
      || output.remainingCopper !== 0 || output.remainingRedstone !== 0) return;
  const plan = output.plan;
  if (!plan || !point(plan.generator) || !point(plan.cable) || !point(plan.infuser)
      || !point(plan.copperHopper) || !point(plan.copperBarrel)
      || !point(plan.redstonePipe) || !point(plan.redstoneHopper) || !point(plan.redstoneBarrel)
      || !point(plan.outputPipe) || !point(plan.outputBarrel)
      || plan.count !== output.produced) return;
  const placements: Array<[Point, string]> = [
    [plan.generator, WIND], [plan.cable, CABLE], [plan.infuser, INFUSER],
    [plan.outputPipe, PIPE], [plan.outputBarrel, 'barrel'],
    [plan.redstonePipe, PIPE], [plan.redstoneHopper, 'hopper'], [plan.redstoneBarrel, 'barrel'],
    [plan.copperHopper, 'hopper'], [plan.copperBarrel, 'barrel'],
  ];
  if (!placements.every(([pos, blk]) => placed(step, pos, blk))) return;
  const [source, isolated, before, after] = [output.source, output.isolated, output.before, output.after]
    .map(s => machineStateSchema.safeParse(s).data);
  if (!source || source.block !== WIND || !equal(source.position, plan.generator)
      || !isolated?.energy || !before?.energy || !after?.energy
      || isolated.gameTime >= before.gameTime || before.gameTime >= after.gameTime
      || isolated.energy.stored !== before.energy.stored || after.energy.stored <= before.energy.stored
      || after.energy.stored - before.energy.stored !== output.energyGained) return;
  const itemCfg = output.sideConfig?.item;
  if (!itemCfg?.ejecting || itemCfg.sides?.[plan.faces?.copper] !== 'input'
      || itemCfg.sides?.[plan.faces?.redstone] !== 'extra'
      || itemCfg.sides?.[plan.faces?.output] !== 'output') return;
  const effects = step.partialEffects ?? [];
  const transfers = effects.filter(e => operation(e) === 'container_transfer');
  if (transfers.length !== 2) return;
  const deposits = transfers.map(depositFromEffect).filter((d): d is DepositReceipt => Boolean(d));
  const copperDep = deposits.find(d => equal(d.position, plan.copperBarrel) && d.item === 'copper_ingot' && d.count === output.produced);
  const redstoneDep = deposits.find(d => equal(d.position, plan.redstoneBarrel) && d.item === 'redstone' && d.count === output.produced);
  if (!copperDep || !redstoneDep) return;
  const firstTransferIdx = Math.min(effects.indexOf(transfers[0]), effects.indexOf(transfers[1]));
  const lastTransferIdx = Math.max(effects.indexOf(transfers[0]), effects.indexOf(transfers[1]));
  const observed = (afterTransfers: boolean, position: Point, itemName: string, expectedCount: number) =>
    effects.some((e, j) => {
      if (afterTransfers ? j <= lastTransferIdx : j >= firstTransferIdx) return false;
      if (e.status !== 'succeeded' || operation(e) !== 'container_inspect') return false;
      const d = record(e.data);
      if (d?.evidence !== 'client_window' || !point(d.position) || !equal(d.position, position)
          || !Array.isArray(d.items) || d.items.length !== 27) return false;
      const items = d.items.filter(slot => slot?.item);
      if (items.some(slot => slot.item.name !== itemName)) return false;
      const sum = items.reduce((n, slot) => n + (Number(slot.item.count) || 0), 0);
      return sum === expectedCount;
    });
  if (!observed(false, plan.outputBarrel, ALLOY_INFUSED, 0)
      || !observed(false, plan.copperBarrel, 'copper_ingot', 0)
      || !observed(false, plan.redstoneBarrel, 'redstone', 0)
      || !observed(true, plan.copperBarrel, 'copper_ingot', 0)
      || !observed(true, plan.redstoneBarrel, 'redstone', 0)
      || !observed(true, plan.outputBarrel, ALLOY_INFUSED, output.produced)) return;
  return {
    blueprintId: FACTORY_BLUEPRINT,
    origin: plan.infuser,
    rotation: ['north', 'east', 'south', 'west'].indexOf(plan.facing) * 90,
    totalBlocks: placements.length,
    doneBlocks: placements.length,
    completed: true,
    production: {
      item: ALLOY_INFUSED,
      produced: output.produced,
      outputBarrel: plan.outputBarrel,
      energyGained: output.energyGained,
      unit: after.energy.unit,
      dimension: source.dimension,
    },
  };
}

function buildFromStep(step: StepLike | undefined): BlueprintReceipt | undefined {
  if (!step || !['ok', 'partial'].includes(step.status ?? '')) return undefined;
  const data = record(step.data);
  if (data?.skillId === POWER_BLUEPRINT) return powerFromStep(step, record(data.output) ?? {});
  if (data?.skillId === LOGISTICS_BLUEPRINT) return logisticsFromStep(step, record(data.output) ?? {});
  if (data?.skillId === FACTORY_BLUEPRINT) return factoryFromStep(step, record(data.output) ?? {});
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
