import { blockToRequiredItem, type Blueprint, type BlueprintBlock, type BlueprintRotation } from './formats.js';
import type { BlueprintCatalog } from './catalog.js';
import {
  blockStateMatches,
  FACE_DELTAS,
  findStandCandidates,
  isReplaceableBlock,
  resolvePlacementPlan,
  type GridPoint,
  type PlacementPlan,
  type WorldBlockView,
} from './placement.js';
import { SkillRunError, type SkillContext, type SkillRunResult } from '../skill-runtime.js';
import { withdrawFromContainers } from '../containers.js';

export type BuildBlueprintParams = {
  blueprintId: string;
  origin: GridPoint;
  rotation: BlueprintRotation;
  clearSite: boolean;
  maxBlocks: number;
  allowScaffold: boolean;
  supplyChests?: GridPoint[];
  /** Internal cross-batch exclusions. The public skill schema is versioned separately. */
  avoidStands?: readonly GridPoint[];
};

export type PlacedBuildEntry = {
  worldPos: GridPoint;
  block: BlueprintBlock;
  requiredItem: string;
  doubleSlab: boolean;
  worldBlock: WorldBlockView | null;
};

export type BlueprintDiff = {
  totalBlocks: number;
  doneBlocks: number;
  remainingBlocks: number;
  currentLayerY: number | null;
  wrongBlocks: Array<{ worldPos: GridPoint; name: string; ref?: string }>;
  placeable: Array<{ entry: PlacedBuildEntry; plan: PlacementPlan }>;
  unsupported: PlacedBuildEntry[];
  missingByItem: Map<string, number>;
};

const SCAFFOLD_CANDIDATES = ['dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack', 'oak_planks', 'spruce_planks', 'scaffolding'] as const;

type SnapshotLike = {
  version?: string;
  sessionId?: string;
  dimension?: string;
  gameMode?: string;
  position?: GridPoint;
  heldItem?: { name?: string } | null;
  inventory?: Array<{ name?: string; count?: number }>;
};

const dist3 = (a: GridPoint, b: GridPoint) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const eyeDistToBlock = (botPos: GridPoint, blockPos: GridPoint) =>
  Math.hypot(botPos.x - (blockPos.x + 0.5), (botPos.y + 1.62) - (blockPos.y + 0.5), botPos.z - (blockPos.z + 0.5));

function inventoryCounts(snapshot: SnapshotLike): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of snapshot.inventory ?? []) {
    if (!item?.name || !Number.isFinite(item.count) || (item.count ?? 0) <= 0) continue;
    counts[item.name] = (counts[item.name] ?? 0) + item.count!;
  }
  return counts;
}

function toMaterialsList(counts: Map<string, number>): Array<{ item: string; count: number }> {
  return [...counts.entries()]
    .filter(([, count]) => count > 0)
    .map(([item, count]) => ({ item, count }))
    .sort((a, b) => b.count - a.count || a.item.localeCompare(b.item));
}

export function computeBlueprintDiff(
  blueprint: Blueprint,
  origin: GridPoint,
  readBlock: (pos: GridPoint) => WorldBlockView | null,
): BlueprintDiff {
  let doneBlocks = 0;
  let remainingBlocks = 0;
  let currentLayerY: number | null = null;
  const wrongBlocks: Array<{ worldPos: GridPoint; name: string; ref?: string }> = [];
  const placeable: Array<{ entry: PlacedBuildEntry; plan: PlacementPlan }> = [];
  const unsupported: PlacedBuildEntry[] = [];
  const missingByItem = new Map<string, number>();

  for (const block of blueprint.blocks) {
    const req = blockToRequiredItem(block);
    if (!req) continue;
    const worldPos = {
      x: origin.x + block.x,
      y: origin.y + block.y,
      z: origin.z + block.z,
    };
    const worldBlock = readBlock(worldPos);
    if (worldBlock?.known && blockStateMatches(worldBlock, block)) {
      doneBlocks++;
      continue;
    }

    remainingBlocks++;
    if (currentLayerY === null || worldPos.y < currentLayerY) {
      currentLayerY = worldPos.y;
    }

    const alreadyPartialDoubleSlab = Boolean(
      block.name.endsWith('_slab')
      && block.properties.type === 'double'
      && worldBlock?.known
      && worldBlock.name === block.name,
    );
    const neededCount = alreadyPartialDoubleSlab ? 1 : req.count;
    missingByItem.set(req.item, (missingByItem.get(req.item) ?? 0) + neededCount);

    if (worldBlock?.known && worldBlock.name && !isReplaceableBlock(worldBlock.name) && !alreadyPartialDoubleSlab) {
      wrongBlocks.push({ worldPos, name: worldBlock.name, ref: worldBlock.ref });
      continue;
    }

    const entry: PlacedBuildEntry = {
      worldPos,
      block,
      requiredItem: req.item,
      doubleSlab: block.name.endsWith('_slab') && block.properties.type === 'double',
      worldBlock,
    };
    const plan = resolvePlacementPlan(worldPos, block, readBlock);
    if (plan) {
      placeable.push({ entry, plan });
    } else {
      unsupported.push(entry);
    }
  }

  return {
    totalBlocks: doneBlocks + remainingBlocks,
    doneBlocks,
    remainingBlocks,
    currentLayerY,
    wrongBlocks,
    placeable,
    unsupported,
    missingByItem,
  };
}

// Chest restocking delegates to shared withdrawFromContainers() in src/containers.ts.

const pointKey = (p: GridPoint) => [p.x, p.y, p.z].join(',');
const recoverableNav = new Set(['NAV_NO_PROGRESS', 'NO_PATH', 'GOAL_NOT_REACHED']);

function checkpointFor(params: BuildBlueprintParams) {
  const failedStands = new Set<string>();
  const failedPositions: GridPoint[] = [];
  function exclude(stand: GridPoint) {
    if (failedStands.has(pointKey(stand))) return;
    failedStands.add(pointKey(stand));
    failedPositions.push({ ...stand });
  }
  for (const stand of params.avoidStands ?? []) exclude(stand);
  const blockedBlocks = new Set<string>();
  let verified: BlueprintDiff | undefined;
  let placedInBatch = 0;
  let dugInBatch = 0;

  return {
    failedStands, blockedBlocks, exclude,
    placed() { placedInBatch++; },
    dug() { dugInBatch++; },
    get work() { return placedInBatch + dugInBatch; },
    update(diff: BlueprintDiff) { verified = diff; },
    output(completed = false) {
      const { doneBlocks, totalBlocks } = verified ?? {};
      return {
        blueprintId: params.blueprintId, origin: params.origin, rotation: params.rotation,
        placedInBatch, dugInBatch,
        // A load/observation error before the initial diff must not overwrite a prior checkpoint with zero.
        doneBlocks: doneBlocks ?? null, totalBlocks: totalBlocks ?? null,
        skippedBlockedCount: blockedBlocks.size, failedStands: failedPositions,
        ...(verified ? { progress: {
          doneBlocks, totalBlocks, completed,
          remainingBlocks: verified.remainingBlocks, currentLayerY: verified.currentLayerY,
          percent: verified.totalBlocks ? Number((verified.doneBlocks * 100 / verified.totalBlocks).toFixed(1)) : 100,
        } } : {}),
      };
    },
  };
}

export async function runBuildBlueprint(
  params: BuildBlueprintParams,
  ctx: SkillContext,
  catalog: BlueprintCatalog,
): Promise<SkillRunResult> {
  const checkpoint = checkpointFor(params);
  try {
    const result = await buildBatch(params, ctx, catalog, checkpoint);
    ctx.check();
    return result;
  } catch (err) {
    const failure = err instanceof SkillRunError ? err
      : new SkillRunError('SKILL_FAILED', err instanceof Error ? err.message : String(err));
    // SkillRunner converts a deadline cancellation to DEADLINE_EXCEEDED while
    // retaining the unverified output, even when subsequent queries are forbidden.
    const expired = ctx.deadline !== undefined && Date.now() >= ctx.deadline;
    return {
      status: ctx.signal.aborted || failure.code === 'CANCELLED' || expired ? 'cancelled' : 'failed',
      error: { code: failure.code, message: failure.message, actionStatus: failure.actionStatus },
      output: checkpoint.output(),
    };
  }
}

async function buildBatch(
  params: BuildBlueprintParams,
  ctx: SkillContext,
  catalog: BlueprintCatalog,
  checkpoint: ReturnType<typeof checkpointFor>,
): Promise<SkillRunResult> {
  ctx.check();
  const blueprint = await catalog.load(params.blueprintId, params.rotation);
  ctx.check();
  const initial = ctx.query<SnapshotLike>({ type: 'snapshot', radius: 16 });
  if (initial.version !== '1.21.1') {
    throw new SkillRunError('UNSUPPORTED_VERSION', '建筑技能目前仅适配 1.21.1');
  }
  if (!initial.position || !initial.dimension) {
    throw new SkillRunError('OBSERVATION_INCOMPLETE', '建筑所需世界位置信息不完整');
  }

  const budgetLimit = Math.min(64, Math.max(8, params.maxBlocks * 3 + 6));
  const reservedMargin = 2;
  let opsExecuted = 0;
  const opsLeft = () => Math.max(0, budgetLimit - reservedMargin - opsExecuted);

  const trackedExecute = async (action: Parameters<SkillContext['execute']>[0], timeoutMs?: number) => {
    ctx.check();
    if (ctx.deadline !== undefined && Date.now() >= ctx.deadline - 1500) {
      throw new SkillRunError('TIMEOUT', '技能剩余时间不足，已暂停以保存建造进度');
    }
    if (opsLeft() <= 0) {
      throw new SkillRunError('BATCH_LIMIT', '已达本批动作额度上限');
    }
    opsExecuted++;
    return ctx.execute(action, timeoutMs ? { timeoutMs } : undefined);
  };

  // Approach blueprint origin if bot is currently far away (> 20 blocks).
  const originCenter = {
    x: params.origin.x + Math.floor(blueprint.size.x / 2),
    y: params.origin.y,
    z: params.origin.z + Math.floor(blueprint.size.z / 2),
  };
  if (dist3(initial.position, originCenter) > 20 && opsLeft() >= 2) {
    const reg = ctx.query<{ target?: { ref?: string } }>({ type: 'register_position', position: params.origin });
    if (reg.target?.ref) {
      await trackedExecute({ type: 'operate', operation: { type: 'navigate', targetRef: reg.target.ref, range: 6 } }, 25_000);
    }
  }

  const blockCache = new Map<string, WorldBlockView | null>();
  const readBlock = (pos: GridPoint): WorldBlockView | null => {
    const key = `${pos.x},${pos.y},${pos.z}`;
    if (blockCache.has(key)) return blockCache.get(key)!;
    const res = ctx.query<WorldBlockView>({ type: 'inspect_block', position: pos });
    const view = res?.known ? res : null;
    blockCache.set(key, view);
    return view;
  };
  const { failedStands, blockedBlocks } = checkpoint;
  let lastNavError: { code: string; message: string } | undefined;

  // Only the skill chooses alternatives. Every attempt is a separate, awaited
  // action under the same lease, deadline and operation budget.
  async function approach(target: GridPoint, from: GridPoint, reference?: GridPoint): Promise<boolean> {
    const candidates = findStandCandidates(target, from, readBlock, reference, failedStands);
    let attempts = 0;
    for (const stand of candidates) {
      ctx.check();
      if (attempts >= 3 || opsLeft() < 2) break;
      const reg = ctx.query<{ target?: { ref?: string } }>({ type: 'register_position', position: stand });
      if (!reg.target?.ref) continue;
      attempts++;
      try {
        await trackedExecute({ type: 'operate', operation: { type: 'navigate', targetRef: reg.target.ref, range: 0 } }, 20_000);
        ctx.check();
        return true;
      } catch (err) {
        ctx.check();
        if (!(err instanceof SkillRunError) || !recoverableNav.has(err.code)
          || ['busy', 'timed_out', 'cancelled'].includes(err.actionStatus ?? '')) throw err;
        checkpoint.exclude(stand);
        lastNavError = { code: err.code, message: err.message };
        ctx.report('施工站位不可达', { phase: 'approach_stand', stand, target, code: err.code });
      }
    }
    if (opsLeft() >= 2) {
      blockedBlocks.add(pointKey(target));
      lastNavError ??= { code: 'NO_PATH', message: '未找到可用施工站位' };
    }
    return false;
  }

  const scaffoldsPlaced: Array<{ pos: GridPoint; item: string }> = [];
  const skippedPositions = new Set<string>();
  let lastPlaceError: { code: string; message: string } | undefined;
  let restocked: Record<string, number> = {};
  let restockAttempted = false;
  let lastMissingMaterials: Array<{ item: string; count: number }> = [];
  let lastDiff = computeBlueprintDiff(blueprint, params.origin, readBlock);

  checkpoint.update(lastDiff);
  let dirty = false;
  function invalidatePoint(pos: GridPoint) {
    dirty = true;
    blockCache.delete(pointKey(pos));
    // Neighbour states (e.g. a door's second half) can change together.
    for (const d of Object.values(FACE_DELTAS)) {
      blockCache.delete(pointKey({ x: pos.x + d.x, y: pos.y + d.y, z: pos.z + d.z }));
    }
  }
  function refreshDiff() {
    if (!dirty) return;
    ctx.check();
    lastDiff = computeBlueprintDiff(blueprint, params.origin, readBlock);
    checkpoint.update(lastDiff);
    dirty = false;
  }

  while (checkpoint.work < params.maxBlocks && opsLeft() >= 2) {
    ctx.check();
    refreshDiff();
    if (lastDiff.remainingBlocks === 0) break;

    const snap = ctx.query<SnapshotLike>({ type: 'snapshot', radius: 16 });
    const botPos = snap.position ?? params.origin;
    const isCreative = snap.gameMode === 'creative';
    const inv = inventoryCounts(snap);

    // 1. Clear blocking wrong blocks on/near the current lowest undone layer.
    const wrongInLayer = params.clearSite
      ? lastDiff.wrongBlocks
        .filter(w => !blockedBlocks.has(pointKey(w.worldPos)) && !skippedPositions.has(pointKey(w.worldPos))
          && (lastDiff.currentLayerY === null || w.worldPos.y <= lastDiff.currentLayerY + 1))
        .sort((a, b) => a.worldPos.y - b.worldPos.y || dist3(botPos, a.worldPos) - dist3(botPos, b.worldPos))
      : [];
    if (wrongInLayer.length > 0 && opsLeft() >= 2) {
      const target = wrongInLayer[0]!;
      if (eyeDistToBlock(botPos, target.worldPos) > 4.0) {
        if (!await approach(target.worldPos, botPos)) continue;
      }
      const freshTarget = ctx.query<WorldBlockView>({ type: 'inspect_block', position: target.worldPos });
      const intended = blueprint.blocks.find(b => b.x + params.origin.x === target.worldPos.x
        && b.y + params.origin.y === target.worldPos.y && b.z + params.origin.z === target.worldPos.z);
      if (freshTarget.name !== target.name || (intended && freshTarget.known && blockStateMatches(freshTarget, intended))) {
        invalidatePoint(target.worldPos);
        skippedPositions.add(pointKey(target.worldPos));
        continue;
      }
      if (freshTarget.known && freshTarget.ref && opsLeft() >= 1) {
        ctx.report('清理施工格杂物', { position: target.worldPos, block: target.name });
        await trackedExecute({ type: 'operate', operation: { type: 'dig', targetRef: freshTarget.ref } });
        invalidatePoint(target.worldPos);
        refreshDiff();
        const afterDig = readBlock(target.worldPos);
        if (afterDig?.known && afterDig.name !== freshTarget.name) checkpoint.dug();
        else {
          skippedPositions.add(pointKey(target.worldPos));
          lastPlaceError = { code: 'BLOCK_UNCHANGED', message: '清理后未确认方块变化，本批跳过该格' };
        }
        continue;
      }
    }

    // 2. Pick lowest-layer placeable block we already have material for.
    const minPlaceableY = lastDiff.placeable.reduce((m, c) => Math.min(m, c.entry.worldPos.y), Infinity);
    const layerPlaceable = lastDiff.placeable
      .filter(c => c.entry.worldPos.y <= minPlaceableY + 1)
      .sort((a, b) => a.entry.worldPos.y - b.entry.worldPos.y || dist3(botPos, a.entry.worldPos) - dist3(botPos, b.entry.worldPos));

    const affordable = layerPlaceable.filter(c =>
      !blockedBlocks.has(pointKey(c.entry.worldPos)) && !skippedPositions.has(pointKey(c.entry.worldPos))
      && (isCreative || (inv[c.entry.requiredItem] ?? 0) >= 1),
    );

    // 3. Option A chest restock if missing materials in inventory.
    if (affordable.length === 0) {
      if (!isCreative && !restockAttempted) {
        restockAttempted = true;
        const missingNeed = new Map<string, number>();
        for (const [item, count] of lastDiff.missingByItem.entries()) {
          const deficit = count - (inv[item] ?? 0);
          if (deficit > 0) missingNeed.set(item, deficit);
        }
        if (missingNeed.size > 0 && opsLeft() >= 3) {
          ctx.report('正在从附近或已记录箱子补充建材', { missing: [...missingNeed.keys()] });
          const restockRes = await withdrawFromContainers(ctx, trackedExecute, missingNeed, {
            explicitPositions: params.supplyChests,
            maxContainers: 8,
            searchRadius: 32,
            opsLeft,
            countCurrentInventoryTowardTarget: true,
          });
          restocked = { ...restocked, ...restockRes.withdrawn };
          if (Object.values(restockRes.withdrawn).some(v => v > 0)) {
            continue;
          }
        }
      }

      // 4. Try temporary scaffolding if there are unsupported blocks and nothing placeable with materials.
      const targetEntry = lastDiff.unsupported.find(e => !blockedBlocks.has(pointKey({ ...e.worldPos, y: e.worldPos.y - 1 })));
      if (layerPlaceable.length === 0 && targetEntry && params.allowScaffold) {
        const scaffoldItem = SCAFFOLD_CANDIDATES.find(name => isCreative || (inv[name] ?? 0) >= 1);
        const scaffoldBelow = { x: targetEntry.worldPos.x, y: targetEntry.worldPos.y - 1, z: targetEntry.worldPos.z };
        const scaffoldPlan = resolvePlacementPlan(scaffoldBelow, { name: scaffoldItem ?? 'dirt', properties: {} }, readBlock);
        if (scaffoldItem && scaffoldPlan && opsLeft() >= 3) {
          if ((eyeDistToBlock(botPos, scaffoldBelow) > 4.0 || eyeDistToBlock(botPos, scaffoldPlan.referencePos) > 4.0)
            && !await approach(scaffoldBelow, botPos, scaffoldPlan.referencePos)) continue;
          const refView = ctx.query<WorldBlockView>({ type: 'inspect_block', position: scaffoldPlan.referencePos });
          if (refView.known && refView.ref && opsLeft() >= 2) {
            if (snap.heldItem?.name !== scaffoldItem) {
              await trackedExecute({ type: 'operate', operation: { type: 'equip', item: scaffoldItem, destination: 'hand' } });
            }
            const freshRef = ctx.query<WorldBlockView>({ type: 'inspect_block', position: scaffoldPlan.referencePos });
            if (freshRef.known && freshRef.ref && opsLeft() >= 1) {
              await trackedExecute({
                type: 'operate',
                operation: {
                  type: 'place',
                  targetRef: freshRef.ref,
                  item: scaffoldItem,
                  face: scaffoldPlan.face,
                  ...(scaffoldPlan.sneak ? { sneak: true } : {}),
                },
              });
              scaffoldsPlaced.push({ pos: scaffoldBelow, item: scaffoldItem });
              invalidatePoint(scaffoldBelow);
              continue;
            }
          }
        }
      }

      const missingDeficit = new Map<string, number>();
      for (const [item, count] of lastDiff.missingByItem.entries()) {
        const deficit = count - (inv[item] ?? 0);
        if (deficit > 0) missingDeficit.set(item, deficit);
      }
      lastMissingMaterials = toMaterialsList(missingDeficit);
      break;
    }

    const chosen = affordable[0]!;
    const { entry, plan } = chosen;

    // 5. Move to a non-colliding stand position within eye reach of BOTH targetPos and referencePos.
    const standingInsideTarget = Math.abs(botPos.x - (entry.worldPos.x + 0.5)) < 0.85
      && Math.abs(botPos.z - (entry.worldPos.z + 0.5)) < 0.85
      && botPos.y < entry.worldPos.y + 1
      && botPos.y + 2 > entry.worldPos.y;
    const outOfReach = eyeDistToBlock(botPos, entry.worldPos) > 3.9
      || eyeDistToBlock(botPos, plan.referencePos) > 3.9;
    if ((standingInsideTarget || outOfReach) && !await approach(entry.worldPos, botPos, plan.referencePos)) continue;

    // 6. Equip required item if not already held, refresh targetRef, and place block.
    // A different player may have worked on this cell while the bot travelled.
    if (standingInsideTarget || outOfReach) {
      const fresh = ctx.query<WorldBlockView>({ type: 'inspect_block', position: entry.worldPos });
      if (!fresh.known || fresh.name !== entry.worldBlock?.name || blockStateMatches(fresh, entry.block)) {
        invalidatePoint(entry.worldPos);
        if (!fresh.known) skippedPositions.add(pointKey(entry.worldPos));
        continue;
      }
    }
    const latestSnap = ctx.query<SnapshotLike>({ type: 'snapshot', radius: 8 });
    if (latestSnap.heldItem?.name !== entry.requiredItem) {
      if (opsLeft() < 2) break;
      await trackedExecute({ type: 'operate', operation: { type: 'equip', item: entry.requiredItem, destination: 'hand' } });
    }
    const refView = ctx.query<WorldBlockView>({ type: 'inspect_block', position: plan.referencePos });
    if (!refView.known || !refView.ref) {
      skippedPositions.add(`${entry.worldPos.x},${entry.worldPos.y},${entry.worldPos.z}`);
      continue;
    }

    ctx.report('正在按蓝图放置方块', {
      position: entry.worldPos,
      item: entry.requiredItem,
      doneBlocks: lastDiff.doneBlocks,
      totalBlocks: lastDiff.totalBlocks,
    });
    try {
      await trackedExecute({
        type: 'operate',
        operation: {
          type: 'place',
          targetRef: refView.ref,
          item: entry.requiredItem,
          face: plan.face,
          ...(plan.half ? { half: plan.half } : {}),
          ...(plan.sneak ? { sneak: true } : {}),
          ...(plan.lookYaw !== undefined ? { lookYaw: plan.lookYaw } : {}),
          ...(plan.lookPitch !== undefined ? { lookPitch: plan.lookPitch } : {}),
        },
      });
    } catch (err) {
      const code = err instanceof SkillRunError ? err.code : (err as { code?: string })?.code ?? 'EXECUTION_FAILED';
      const message = err instanceof Error ? err.message : String(err);
      if (['OUT_OF_REACH', 'PLACEMENT_CHANGED', 'BLOCK_UNCHANGED', 'EXECUTION_FAILED'].includes(code)) {
        invalidatePoint(entry.worldPos);
        lastPlaceError = { code, message };
        skippedPositions.add(`${entry.worldPos.x},${entry.worldPos.y},${entry.worldPos.z}`);
        continue;
      }
      throw err;
    }
    invalidatePoint(entry.worldPos);
    refreshDiff();

    // Second pass for double slab if first pass placed only a half slab.
    if (plan.secondPassDoubleSlab && opsLeft() >= 1) {
      const updated = readBlock(entry.worldPos);
      const curType = String(updated?.properties?.type ?? 'bottom');
      if (updated?.known && updated.ref && updated.name === entry.block.name && curType !== 'double') {
        await trackedExecute({
          type: 'operate',
          operation: {
            type: 'place',
            targetRef: updated.ref,
            item: entry.requiredItem,
            face: curType === 'bottom' ? 'up' : 'down',
            half: curType === 'bottom' ? 'top' : 'bottom',
          },
        });
        invalidatePoint(entry.worldPos);
        refreshDiff();
      }
    }
    // A successful native call alone cannot justify repeating an unchanged placement.
    const observed = readBlock(entry.worldPos);
    if (observed?.known && blockStateMatches(observed, entry.block)) {
      checkpoint.placed();
    } else {
      skippedPositions.add(pointKey(entry.worldPos));
      lastPlaceError = { code: 'BLOCK_UNCHANGED', message: '放置后未确认目标方块状态，本批跳过该格' };
    }
  }

  refreshDiff();

  // Clean up temporary scaffolds created during this batch once build completes.
  let scaffoldsRemaining = scaffoldsPlaced.length;
  if (lastDiff.remainingBlocks === 0 && scaffoldsPlaced.length > 0 && opsLeft() >= 1) {
    for (const { pos: spos, item } of [...scaffoldsPlaced].reverse()) {
      if (opsLeft() < 1) break;
      const view = ctx.query<WorldBlockView>({ type: 'inspect_block', position: spos });
      if (view.known && view.ref && view.name === item && !isReplaceableBlock(view.name)) {
        try {
          await trackedExecute({ type: 'operate', operation: { type: 'dig', targetRef: view.ref } });
          scaffoldsRemaining--;
        } catch (err) {
          ctx.check();
          if (!(err instanceof SkillRunError) || err.actionStatus !== 'failed') throw err;
          break;
        }
      } else if (view.known && view.name && isReplaceableBlock(view.name)) {
        scaffoldsRemaining--;
      }
    }
  }

  // Revalidate the whole structure only for a possible completion after writes.
  if (lastDiff.remainingBlocks === 0 && (checkpoint.work || scaffoldsPlaced.length)) {
    blockCache.clear();
    dirty = true;
    refreshDiff();
  }
  const completed = lastDiff.remainingBlocks === 0;

  const missingList = lastMissingMaterials.length > 0
    ? lastMissingMaterials
    : (() => {
        const snap = ctx.query<SnapshotLike>({ type: 'snapshot', radius: 8 });
        const inv = inventoryCounts(snap);
        const needMap = new Map<string, number>();
        for (const [item, count] of lastDiff.missingByItem.entries()) {
          const deficit = snap.gameMode === 'creative' ? 0 : count - (inv[item] ?? 0);
          if (deficit > 0) needMap.set(item, deficit);
        }
        return toMaterialsList(needMap);
      })();

  const output = {
    ...checkpoint.output(completed),
    name: blueprint.name,
    restocked,
    missingMaterials: missingList,
    scaffoldsRemaining,
  };

  if (!completed && lastNavError && blockedBlocks.size) {
    return { status: checkpoint.work ? 'partial' : 'blocked', output, error: lastNavError };
  }
  if (!completed && lastMissingMaterials.length > 0) {
    return {
      status: checkpoint.work > 0 ? 'partial' : 'blocked',
      output,
      error: {
        code: 'MISSING_MATERIALS',
        message: `施工缺少材料（已检查背包与附近/已知箱子）：${lastMissingMaterials.slice(0, 6).map(m => `${m.item}x${m.count}`).join(', ')}`,
      },
    };
  }

  if (!completed && lastPlaceError) {
    return {
      status: checkpoint.work ? 'partial' : 'blocked',
      output,
      error: lastPlaceError,
    };
  }

  return {
    status: completed ? 'succeeded' : 'partial',
    output,
  };
}
