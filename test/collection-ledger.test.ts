import test from 'node:test';
import assert from 'node:assert/strict';
import { collectionFromStep, collectionFromTask, mergeCollectionTotals } from '../src/collection-ledger.js';

test('collection ledger accepts typed collect_items evidence and exact legacy receipts', () => {
  assert.deepEqual(collectionFromStep({ data: {
    skillId: 'collect_items',
    collection: { source: 'collect_items', items: { cobblestone: 4 } },
  } }), { cobblestone: 4 });
  assert.deepEqual(collectionFromStep({ data: {
    item: 'dirt', mode: 'additional', requested: 2, initial: 0, current: 2, target: 2, gained: 2, approached: 1,
  } }), { dirt: 2 });
});

test('collection ledger does not accept generic craft or unknown skill gains', () => {
  assert.deepEqual(collectionFromStep({ data: {
    operation: 'craft', item: 'stick', gained: 8,
    collection: { source: 'collect_items', items: { stick: 8 } },
  } }), {});
  assert.deepEqual(collectionFromStep({ data: {
    skillId: 'craft_item', item: 'planks', gained: 12,
  } }), {});
});

test('collection ledger accepts successful dig inventory deltas without requiring dropsCollected', () => {
  const data = { operation: 'dig', dropsCollected: false, collection: { source: 'dig', items: { spruce_log: 2 } } };
  assert.deepEqual(collectionFromStep({ partialEffects: [{ status: 'succeeded', type: 'operate', data }] }), { spruce_log: 2 });
  assert.deepEqual(collectionFromStep({ partialEffects: [{ status: 'failed', type: 'dig', data }] }), {});
  assert.deepEqual(collectionFromStep({ data }), { spruce_log: 2 });
});

test('collection ledger combines trusted sources and prefers stepResults over lastResult', () => {
  const pick = { status: 'ok' as const, data: {
    skillId: 'collect_items', collection: { source: 'collect_items', items: { dirt: 2 } },
  } };
  const dig = { status: 'ok' as const, data: { operation: 'dig' }, partialEffects: [{
    status: 'succeeded' as const, type: 'operate' as const,
    data: { operation: 'dig', collection: { source: 'dig', items: { stone: 3 } } },
  }] };
  assert.deepEqual(collectionFromTask({ stepResults: [pick, dig], lastResult: dig }), { dirt: 2, stone: 3 });
  assert.deepEqual(collectionFromTask({ lastResult: pick }), { dirt: 2 });
});

test('collection ledger trusts gather_wood inventory delta once without double-counting inner dig effects', () => {
  const gather = {
    status: 'ok' as const,
    data: {
      skillId: 'gather_wood',
      collection: { source: 'gather_wood', items: { oak_log: 4 } },
    },
    partialEffects: [
      { status: 'succeeded' as const, type: 'operate' as const, data: { operation: 'dig', collection: { source: 'dig', items: { oak_log: 2 } } } },
      { status: 'succeeded' as const, type: 'operate' as const, data: { operation: 'dig', collection: { source: 'dig', items: { oak_log: 1 } } } },
    ],
  };
  assert.deepEqual(collectionFromStep(gather), { oak_log: 4 });
  assert.deepEqual(collectionFromStep({
    data: { skillId: 'smelt_items', smelted: 4, collection: { source: 'gather_wood', items: { iron_ingot: 4 } } },
  }), {});
});

test('collection ledger trusts mine_blocks inventory delta once without double-counting inner dig effects', () => {
  const mine = {
    status: 'ok' as const,
    data: {
      skillId: 'mine_blocks',
      collection: { source: 'mine_blocks', items: { cobblestone: 6 } },
    },
    partialEffects: [
      { status: 'succeeded' as const, type: 'operate' as const, data: { operation: 'dig', collection: { source: 'dig', items: { cobblestone: 3 } } } },
      { status: 'succeeded' as const, type: 'operate' as const, data: { operation: 'dig', collection: { source: 'dig', items: { cobblestone: 3 } } } },
    ],
  };
  assert.deepEqual(collectionFromStep(mine), { cobblestone: 6 });
});

test('collection totals ignore malformed or unsafe receipts and merge safely', () => {
  assert.deepEqual(collectionFromStep({ data: {
    skillId: 'collect_items', collection: { source: 'collect_items', items: { dirt: -1, stone: 1.5, '': 2, ok: 3 } },
  } }), { ok: 3 });
  const totals: Record<string, number> = {};
  mergeCollectionTotals(totals, { dirt: 2 });
  mergeCollectionTotals(totals, { dirt: 3, stone: 1 });
  assert.deepEqual(totals, { dirt: 5, stone: 1 });
});
