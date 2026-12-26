import type { ActionResult } from './schema.js';
import type { TaskSnapshot } from './task.js';

export type CollectionSource = 'collect_items' | 'dig' | 'gather_wood' | 'mine_blocks' | 'run_script_pickup' | 'combat_engage';
export type CollectionEvidence = { source: CollectionSource; items: Record<string, number> };

type StepLike = {
  data?: unknown;
  partialEffects?: Array<Pick<ActionResult, 'status' | 'type' | 'data'>>;
};

const record = (value: unknown): Record<string, any> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined;

function addItems(target: Record<string, number>, value: unknown, source: CollectionSource): void {
  const evidence = record(value);
  if (evidence?.source !== source || !record(evidence.items)) return;
  for (const [item, count] of Object.entries(evidence.items)) {
    if (!item || item.length > 100 || typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) continue;
    target[item] = (target[item] ?? 0) + count;
  }
}

/** Legacy collect_items receipts predate typed collection evidence. Keep their exact shape recognised. */
function legacyCollectItems(data: Record<string, any> | undefined): Record<string, number> | undefined {
  if (!data || data.skillId !== undefined || data.collection !== undefined || data.operation !== undefined) return undefined;
  if (!['total', 'additional'].includes(data.mode)) return undefined;
  if (!['requested', 'initial', 'current', 'target', 'approached'].every(key => data[key] === undefined || Number.isFinite(data[key]))) return undefined;
  if (typeof data.item !== 'string' || !data.item || data.item.length > 100 || !Number.isSafeInteger(data.gained) || data.gained <= 0) return undefined;
  return { [data.item]: data.gained };
}

/** Extract only program-produced collection receipts; arbitrary item/gained fields (e.g. craft) are not evidence. */
export function collectionFromStep(step: StepLike | undefined): Record<string, number> {
  const totals: Record<string, number> = {};
  if (!step) return totals;
  const data = record(step.data);
  if (data?.skillId === 'gather_wood' || data?.skillId === 'mine_blocks') {
    // gather_wood and mine_blocks compute the authoritative inventory delta across both
    // automatic post-dig pickup and explicit drop pickup. Do not also add inner dig partialEffects.
    addItems(totals, data.collection, data.skillId);
    return totals;
  }
  if (data?.skillId === 'collect_items' || data?.skillId === 'combat_engage') addItems(totals, data.collection, data.skillId);
  else if (data?.skillId === 'run_script' || data?.skillId === 'run_learned_skill') {
    addItems(totals, (data.output as Record<string, any> | undefined)?.collection ?? data.collection, 'run_script_pickup');
  }
  else {
    const legacy = legacyCollectItems(data);
    for (const [item, count] of Object.entries(legacy ?? {})) totals[item] = (totals[item] ?? 0) + count;
  }

  const effects = Array.isArray(step.partialEffects) ? step.partialEffects : [];
  for (const effect of effects) {
    if (effect.status !== 'succeeded') continue;
    const output = record(effect.data);
    if (effect.type === 'dig' || output?.operation === 'dig') addItems(totals, output?.collection, 'dig');
  }
  // Older snapshots may only retain the final action data.
  if (!effects.length && data?.operation === 'dig') addItems(totals, data.collection, 'dig');
  return totals;
}

export function collectionFromTask(task: Pick<TaskSnapshot, 'stepResults' | 'lastResult'> | { stepResults?: StepLike[]; lastResult?: StepLike } | undefined): Record<string, number> {
  const totals: Record<string, number> = {};
  const steps: Array<StepLike | undefined> = Array.isArray(task?.stepResults)
    ? task.stepResults
    : task?.lastResult ? [task.lastResult] : [];
  for (const step of steps) {
    for (const [item, count] of Object.entries(collectionFromStep(step))) totals[item] = (totals[item] ?? 0) + count;
  }
  return totals;
}

export function mergeCollectionTotals(target: Record<string, number>, source: Record<string, number>): void {
  for (const [item, count] of Object.entries(source)) target[item] = (target[item] ?? 0) + count;
}
