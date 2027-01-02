import { z } from 'zod';
import { resourceIdSchema, shortResourceId, tagIdSchema } from './resource-id.js';
import { registryDataSchema, TagRegistry } from './tag-registry.js';
import { defineRecipe, universalRecipeSchema } from './recipe-graph.js';
import { allocateIngredients, matchesIngredient, matchingTool } from './recipe-matching.js';
import { FARMERS_DELIGHT_PLUGIN as farmers } from './packs/farmers-delight.js';

export const modRegistrySnapshotSchema = registryDataSchema.extend({
  loadedMods: z.array(z.string().regex(/^[a-z0-9_.-]+$/u)),
  recipes: z.array(universalRecipeSchema),
});
export type ModRegistrySnapshot = z.infer<typeof modRegistrySnapshotSchema>;
const index = z.int().nonnegative();
const item = z.strictObject({ item: resourceIdSchema, count: z.int().positive() });
const slot = z.strictObject({
  slot: index, role: z.enum(['input', 'fuel', 'output', 'catalyst', 'player', 'unknown']),
  acceptedTags: z.array(tagIdSchema), item: item.nullable(),
});
export const genericWindowStateSchema = z.strictObject({
  windowId: index, title: z.string(), menuType: resourceIdSchema,
  slots: z.array(slot).refine(slots => new Set(slots.map(s => s.slot)).size === slots.length, 'Duplicate slot'),
  cursor: item.nullable(),
});
export type GenericWindowState = z.infer<typeof genericWindowStateSchema>;

const empty = z.strictObject({});
const windowParams = z.strictObject({ windowId: index });
const block = z.strictObject({ name: resourceIdSchema, item: resourceIdSchema.nullable() });
export const interactFaceParamsSchema = z.strictObject({
  position: z.strictObject({ x: z.int(), y: z.int(), z: z.int() }),
  dimension: resourceIdSchema.optional(), face: z.enum(['up', 'down', 'north', 'south', 'east', 'west']),
  heldItem: resourceIdSchema.nullable(), sneaking: z.boolean().optional(),
});
export const interactFaceResultSchema = z.strictObject({
  // Some endpoints can report the opened menu immediately. Original v1 peers omit it.
  windowId: index.optional(),
  blockBefore: block, blockAfter: block,
  inventoryDelta: z.array(item.extend({ count: z.int() })), spawnedDrops: z.array(item),
});
export type InteractFaceParams = z.infer<typeof interactFaceParamsSchema>;
export type InteractFaceResult = z.infer<typeof interactFaceResultSchema>;

const machinePosition = z.strictObject({ x: z.int(), y: z.int(), z: z.int() });
const machineFace = z.enum(['north','south','east','west','up','down']);
const machineTransmission = z.enum(['item','energy','chemical','fluid']);
const machineSideMode = z.enum(['none','input','input_1','input_2','output','output_1','output_2','input_output','energy','extra']);
const sideConfigEntry = z.strictObject({
  canEject: z.boolean(),
  ejecting: z.boolean(),
  sides: z.strictObject({
    north: machineSideMode, south: machineSideMode, east: machineSideMode,
    west: machineSideMode, up: machineSideMode, down: machineSideMode,
  }),
});
const sideConfigSidesPatch = z.strictObject({
  north: machineSideMode.optional(), south: machineSideMode.optional(), east: machineSideMode.optional(),
  west: machineSideMode.optional(), up: machineSideMode.optional(), down: machineSideMode.optional(),
}).refine(s => Object.values(s).some(v => v !== undefined), 'At least one side must be provided');
export const machineConfigureParamsSchema = z.strictObject({
  position: machinePosition,
  dimension: resourceIdSchema.optional(),
  transmission: machineTransmission,
  sides: sideConfigSidesPatch.optional(),
  ejecting: z.boolean().optional(),
}).refine(p => p.sides !== undefined || p.ejecting !== undefined, 'Provide sides or ejecting');
export type MachineConfigureParams = z.infer<typeof machineConfigureParamsSchema>;
export const machineStateSchema = z.strictObject({
  position: machinePosition, dimension: resourceIdSchema, block: resourceIdSchema,
  gameTime: z.int().nonnegative(), facing: machineFace.optional(),
  active: z.boolean().optional(),
  energy: z.strictObject({
    stored: z.int().nonnegative(), capacity: z.int().nonnegative(), unit: z.enum(['J', 'FE']),
  }).refine(e => e.stored <= e.capacity, 'Stored energy exceeds capacity').optional(),
  sideConfig: z.strictObject({
    item: sideConfigEntry.optional(),
    energy: sideConfigEntry.optional(),
    chemical: sideConfigEntry.optional(),
    fluid: sideConfigEntry.optional(),
    heat: sideConfigEntry.optional(),
  }).optional(),
});
export type MachineState = z.infer<typeof machineStateSchema>;

const snapshotEnergySchema = z.strictObject({
  stored: z.int().nonnegative(), capacity: z.int().nonnegative(), unit: z.enum(['J', 'FE']),
}).refine(e => e.stored <= e.capacity, 'Stored energy exceeds capacity');
export const snapshotExportAssetSchema = z.strictObject({
  assetId: z.string().min(1),
  machineType: resourceIdSchema,
  position: machinePosition,
  dimension: resourceIdSchema,
  active: z.boolean(),
  idleFraction: z.number().min(0).max(1),
  energy: snapshotEnergySchema.optional(),
});
export const snapshotExportMekanismSchema = z.strictObject({
  energyUnit: z.literal('J'),
  feToJRatio: z.number().positive(),
  machineUsageJPerTick: z.record(resourceIdSchema, z.number().nonnegative()),
  machineStorageJ: z.record(resourceIdSchema, z.number().nonnegative()),
  generatorsJPerTick: z.record(resourceIdSchema, z.record(z.string().min(1), z.number())),
  transmitters: z.record(resourceIdSchema, z.record(z.string().min(1), z.number().nonnegative())),
});
export const snapshotExportSchema = z.strictObject({
  schema: z.literal('sim-snapshot-export.v1'),
  mcVersion: z.string().min(1),
  loader: z.string().min(1),
  loadedMods: modRegistrySnapshotSchema.shape.loadedMods,
  dimension: resourceIdSchema,
  gameTime: z.int().nonnegative(),
  configDigest: z.string().min(1),
  mekanism: snapshotExportMekanismSchema,
  assets: z.array(snapshotExportAssetSchema).max(64),
  dataGaps: z.array(z.string()).optional(),
});
export type SnapshotExport = z.infer<typeof snapshotExportSchema>;
export const snapshotExportCapability = z.boolean().optional();

export const catalogExportParamsSchema = z.strictObject({
  modFilter: z.string().max(512).refine(
    value => value.split(',').filter(part => part.trim().length > 0).length <= 32,
    'modFilter supports at most 32 entries',
  ).optional(),
  maxRecipes: z.int().min(1).max(5000).optional(),
  includeTags: z.boolean().optional(),
});
export type CatalogExportParams = z.infer<typeof catalogExportParamsSchema>;
const catalogItemSchema = z.strictObject({
  id: resourceIdSchema,
  modId: z.string().min(1),
  stackSize: z.int().positive(),
  tags: z.array(tagIdSchema),
});
const catalogRecipeSchema = z.strictObject({
  id: resourceIdSchema,
  type: resourceIdSchema,
  modId: z.string().min(1),
  data: z.json(),
});
export const catalogExportSchema = z.strictObject({
  schema: z.literal('sim-catalog-export.v1'),
  mcVersion: z.string().min(1),
  loader: z.string().min(1),
  loadedMods: modRegistrySnapshotSchema.shape.loadedMods,
  catalogDigest: z.string().min(1),
  items: z.array(catalogItemSchema),
  tags: z.record(tagIdSchema, z.array(resourceIdSchema)),
  recipes: z.array(catalogRecipeSchema),
  configs: z.strictObject({
    mekanism: z.record(z.string().min(1), z.json()).optional(),
    create: z.record(z.string().min(1), z.json()).optional(),
  }),
  dataGaps: z.array(z.string()),
});
export type CatalogExport = z.infer<typeof catalogExportSchema>;

export const worldTopologyExportParamsSchema = z.strictObject({
  radius: z.int().min(1).max(32).optional(),
});
export type WorldTopologyExportParams = z.infer<typeof worldTopologyExportParamsSchema>;
const topologyEnergySchema = z.strictObject({
  stored: z.int().nonnegative(), capacity: z.int().nonnegative(), unit: z.enum(['J', 'FE']),
}).refine(e => e.stored <= e.capacity, 'Stored energy exceeds capacity');
export const worldTopologyNodeSchema = z.strictObject({
  nodeId: z.string().min(1),
  kind: z.enum(['machine', 'generator', 'container']),
  machineType: resourceIdSchema,
  label: z.string().min(1),
  position: machinePosition,
  dimension: resourceIdSchema,
  powerGridId: z.string().min(1).optional(),
  idleFraction: z.number().min(0).max(1),
  energy: topologyEnergySchema.optional(),
  generationPerTick: z.number().finite().nonnegative().optional(),
  upgrades: z.record(z.string(), z.int().nonnegative()).optional(),
  rpm: z.number().finite().optional(),
  stressCapacity: z.number().finite().nonnegative().optional(),
  stressImpact: z.number().finite().nonnegative().optional(),
});
export const worldTopologyEdgeSchema = z.strictObject({
  fromNode: z.string().min(1),
  toNode: z.string().min(1),
  medium: z.enum(['energy', 'item', 'fluid', 'kinetic']),
  powerGridId: z.string().min(1).optional(),
  viaBlocks: z.int().nonnegative(),
});
export const worldTopologyExportSchema = z.strictObject({
  schema: z.literal('sim-world-topology.v1'),
  mcVersion: z.string().min(1),
  loader: z.string().min(1),
  dimension: resourceIdSchema,
  gameTime: z.int().nonnegative(),
  configDigest: z.string().min(1),
  nodes: z.array(worldTopologyNodeSchema),
  edges: z.array(worldTopologyEdgeSchema),
  dataGaps: z.array(z.string()),
});
export type WorldTopologyExport = z.infer<typeof worldTopologyExportSchema>;

const networkChannelSchema = z.strictObject({
  id: z.string().min(1), version: z.string(), flow: z.union([z.literal(0), z.literal(1)]).optional(), optional: z.boolean(),
});
export const networkChannelsSchema = z.strictObject({
  configuration: z.array(networkChannelSchema).default([]),
  play: z.array(networkChannelSchema).default([]),
});
export const bridgeMethods = {
  'bridge.handshake': {
    params: z.strictObject({ protocolVersion: z.literal(1) }),
    result: z.strictObject({
      protocolVersion: z.literal(1), loadedMods: modRegistrySnapshotSchema.shape.loadedMods,
      networkChannels: networkChannelsSchema.optional(), machineInspection: z.boolean().optional(),
      machineConfiguration: z.boolean().optional(), snapshotExport: snapshotExportCapability,
      catalogExport: z.boolean().optional(), worldTopologyExport: z.boolean().optional(),
    }),
  },
  'registry.snapshot': { params: empty, result: modRegistrySnapshotSchema },
  'machine.inspect': {
    params: z.strictObject({ position: machinePosition, dimension: resourceIdSchema.optional() }),
    result: machineStateSchema,
  },
  'machine.configure': {
    params: machineConfigureParamsSchema,
    result: machineStateSchema,
  },
  'snapshot.export': {
    params: z.strictObject({ radius: z.int().min(1).max(32).optional() }),
    result: snapshotExportSchema,
  },
  'catalog.export': { params: catalogExportParamsSchema, result: catalogExportSchema },
  'world_topology.export': { params: worldTopologyExportParamsSchema, result: worldTopologyExportSchema },
  'window.inspect': { params: windowParams.partial(), result: genericWindowStateSchema },
  'window.click': {
    params: windowParams.extend({ slot: index, button: z.enum(['left', 'right']).optional(), shift: z.boolean().optional() }),
    result: genericWindowStateSchema,
  },
  'window.close': { params: windowParams, result: z.strictObject({ closed: z.boolean() }) },
  'world.interact_face': { params: interactFaceParamsSchema, result: interactFaceResultSchema },
} as const;
export type BridgeMethod = keyof typeof bridgeMethods;
export type BridgeParams<M extends BridgeMethod> = z.infer<(typeof bridgeMethods)[M]['params']>;
export type BridgeResult<M extends BridgeMethod> = z.infer<(typeof bridgeMethods)[M]['result']>;
const envelope = z.strictObject({ jsonrpc: z.literal('2.0'), id: z.union([z.int(), z.string()]) });
function requestSchema<M extends BridgeMethod>(method: M) {
  return envelope.extend({ method: z.literal(method), params: bridgeMethods[method].params as (typeof bridgeMethods)[M]['params'] });
}
export const bridgeRequestSchema = z.discriminatedUnion('method', [
  requestSchema('bridge.handshake'), requestSchema('registry.snapshot'), requestSchema('window.inspect'),
  requestSchema('window.click'), requestSchema('window.close'), requestSchema('world.interact_face'),
  requestSchema('machine.inspect'), requestSchema('machine.configure'), requestSchema('snapshot.export'),
  requestSchema('catalog.export'), requestSchema('world_topology.export'),
]);
export type BridgeRequest = z.infer<typeof bridgeRequestSchema>;
const error = z.strictObject({ code: z.int(), message: z.string(), data: z.json().optional() });
export const bridgeResponseSchema = z.union([
  envelope.extend({ result: z.nonoptional(z.unknown()) }),
  envelope.extend({ error }),
]);
export type BridgeResponse = z.infer<typeof bridgeResponseSchema>;

export function isBridgeWrite(method: BridgeMethod) {
  return method === 'world.interact_face' || method === 'window.click' || method === 'window.close' || method === 'machine.configure';
}

export interface ModBridgeTransport {
  /** A queued write can still be withdrawn. After dispatch only connection teardown may interrupt it. */
  request(message: BridgeRequest, signal: AbortSignal, beforeSend?: AbortSignal): Promise<unknown>;
  close?(): void;
}
export class BridgeRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}

/** RPC cancellation ends the wait. A timed-out write still needs reconciliation by its caller. */
export class ModBridgeClient {
  private sequence = 0;
  private readonly writes = new Set<Promise<unknown>>();
  private readonly shutdown = new AbortController();

  /** Caller cancellation is independent of the transport completion barrier. */
  async settleWrites() {
    while (this.writes.size) await Promise.allSettled([...this.writes]);
  }

  private async dispatchWrite(message: BridgeRequest, caller: AbortSignal) {
    const connection = this.shutdown.signal;
    // A lost reply must not leave a writable session with unknown state. Give it
    // a bounded grace period, then retire the connection before releasing the lease.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abandoned = () => { timer = setTimeout(() => this.close(), 3000); };
    caller.addEventListener('abort', abandoned, { once: true });
    let disconnected!: () => void;
    const closed = new Promise<never>((_, reject) => {
      disconnected = () => reject(connection.reason);
      connection.addEventListener('abort', disconnected, { once: true });
    });
    try {
      return await Promise.race([this.transport.request(message, connection, caller), closed]);
    } finally {
      clearTimeout(timer);
      caller.removeEventListener('abort', abandoned);
      connection.removeEventListener('abort', disconnected);
    }
  }

  constructor(private readonly transport: ModBridgeTransport, private readonly timeoutMs = 5000) {
    z.int().min(1).max(2_147_483_647).parse(timeoutMs);
  }

  async request<M extends BridgeMethod>(method: M, params: BridgeParams<M>, signal?: AbortSignal): Promise<BridgeResult<M>> {
    signal?.throwIfAborted();
    this.shutdown.signal.throwIfAborted();
    const id = ++this.sequence;
    const message = bridgeRequestSchema.parse({ jsonrpc: '2.0', id, method, params });
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(new DOMException('Bridge timeout: ' + method, 'TimeoutError')), this.timeoutMs);
    try {
      const stopped = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
      });
      const write = isBridgeWrite(method);
      const pending = write ? this.dispatchWrite(message, controller.signal) : this.transport.request(message, controller.signal);
      if (write) {
        this.writes.add(pending);
        const settled = () => this.writes.delete(pending);
        void pending.then(settled, settled);
      }
      const raw = await Promise.race([pending, stopped]);
      controller.signal.throwIfAborted();
      const reply = bridgeResponseSchema.parse(raw);
      if (reply.id !== id) throw new Error('Mismatched JSON-RPC request ID');
      if ('error' in reply) throw new BridgeRpcError(reply.error.code, reply.error.message, reply.error.data);
      return bridgeMethods[method].result.parse(reply.result) as BridgeResult<M>;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  close() {
    if (this.shutdown.signal.aborted) return;
    try { this.transport.close?.(); }
    finally { this.shutdown.abort(new Error('Bridge closed')); }
  }
  handshake(signal?: AbortSignal) { return this.request('bridge.handshake', { protocolVersion: 1 }, signal); }
  snapshot(signal?: AbortSignal) { return this.request('registry.snapshot', {}, signal); }
  inspectMachine(params: BridgeParams<'machine.inspect'>, signal?: AbortSignal) {
    return this.request('machine.inspect', params, signal);
  }
  configureMachine(params: BridgeParams<'machine.configure'>, signal?: AbortSignal) {
    return this.request('machine.configure', params, signal);
  }
  exportSnapshot(radius?: number, signal?: AbortSignal) {
    return this.request('snapshot.export', radius === undefined ? {} : { radius }, signal);
  }
  exportCatalog(params: BridgeParams<'catalog.export'> = {}, signal?: AbortSignal) {
    return this.request('catalog.export', params, signal);
  }
  exportWorldTopology(radius?: number, signal?: AbortSignal) {
    return this.request('world_topology.export', radius === undefined ? {} : { radius }, signal);
  }
  inspectWindow(params: BridgeParams<'window.inspect'> = {}, signal?: AbortSignal) {
    return this.request('window.inspect', params, signal);
  }
  clickWindow(params: BridgeParams<'window.click'>, signal?: AbortSignal) { return this.request('window.click', params, signal); }
  closeWindow(windowId: number, signal?: AbortSignal) { return this.request('window.close', { windowId }, signal); }
  interactFace(params: InteractFaceParams, signal?: AbortSignal) { return this.request('world.interact_face', params, signal); }
}

function farmersSnapshot(): ModRegistrySnapshot {
  const { modId, tags, items, blocks, entities, recipes } = farmers;
  return { loadedMods: [modId], tags, items, blocks, entities,
    recipes: recipes.map(({ recipeRef, ...recipe }) => defineRecipe({ ...recipe, source: 'mod_bridge_recipe_manager' })) };
}

type Slot = GenericWindowState['slots'][number];
type Stack = z.infer<typeof item>;
function potWindow(player: Stack[]): GenericWindowState {
  const slots: Slot[] = Array.from({ length: 45 }, (_, slot) => ({
    slot, role: slot < 6 ? 'input' : slot === 7 ? 'catalyst' : slot < 9 ? 'output' : 'player',
    acceptedTags: slot < 6 ? ['#c:foods'] : [],
    item: player[slot - 9] ?? null,
  }));
  return genericWindowStateSchema.parse({ windowId: 1, title: '厨锅', menuType: 'farmersdelight:cooking_pot', slots, cursor: null });
}

/** Offline fixture: an already heated pot, plus one independent cutting board per test position. */
export class InMemoryModBridge implements ModBridgeTransport {
  private readonly snapshot: ModRegistrySnapshot;
  private readonly tags = TagRegistry.createDefault();
  private readonly boards = new Map<string, string>();
  private window: GenericWindowState | undefined;
  private savedWindow?: GenericWindowState;
  private serving?: string;

  constructor(snapshot: ModRegistrySnapshot = farmersSnapshot(), player: Stack[] = [
    { item: 'farmersdelight:tomato', count: 2 }, { item: 'bowl', count: 1 },
    { item: 'beef', count: 1 }, { item: 'carrot', count: 1 }, { item: 'potato', count: 1 },
    { item: 'apple', count: 2 }, { item: 'sugar', count: 1 }, { item: 'glass_bottle', count: 1 },
    { item: 'farmersdelight:iron_knife', count: 1 },
  ], private readonly random: () => number = () => 0.5) {
    this.snapshot = modRegistrySnapshotSchema.parse(snapshot);
    this.tags.hydrateFromSnapshot(this.snapshot);
    if (snapshot.loadedMods.includes(farmers.modId)) this.window = potWindow(player);
  }

  async request(message: BridgeRequest, signal: AbortSignal): Promise<BridgeResponse> {
    signal.throwIfAborted();
    const request = bridgeRequestSchema.parse(message);
    const base = { jsonrpc: '2.0' as const, id: request.id };
    try {
      return { ...base, result: structuredClone(this.dispatch(request)) };
    } catch (err) {
      return { ...base, error: { code: -32000, message: (err as Error).message } };
    }
  }

  private dispatch(request: BridgeRequest) {
    switch (request.method) {
      case 'bridge.handshake': return { protocolVersion: 1, loadedMods: this.snapshot.loadedMods };
      case 'registry.snapshot': return this.snapshot;
      case 'machine.inspect': throw new Error('No machine telemetry in this fixture');
      case 'machine.configure': throw new Error('No machine configuration in this fixture');
      case 'snapshot.export': throw new Error('No snapshot export in this fixture');
      case 'catalog.export': throw new Error('No catalog export in this fixture');
      case 'world_topology.export': throw new Error('No world topology export in this fixture');
      case 'world.interact_face': return this.cut(request.params);
    }
    const window = this.window;
    if (!window || (request.params.windowId !== undefined && window.windowId !== request.params.windowId)) {
      throw new Error('No matching open window');
    }
    switch (request.method) {
      case 'window.inspect': this.cook(window.slots, true); return window;
      case 'window.close':
        if (window.cursor) throw new Error('Cursor occupied');
        this.savedWindow = window;
        this.window = undefined;
        return { closed: true };
      case 'window.click':
        this.click(window, request.params);
        this.cook(window.slots);
        return window;
    }
  }

  private click(window: GenericWindowState, params: BridgeParams<'window.click'>) {
    const slot = window.slots[params.slot];
    if (!slot || slot.slot === 6) throw new Error('Invalid or read-only meal slot');
    const accepts = (s: Slot, stack: Stack) => s.role === 'player'
      || (s.role === 'catalyst' && this.snapshot.recipes.some(r => r.ingredients.some(i =>
        i.role === 'catalyst' && matchesIngredient(this.tags, stack.item, i))))
      || (s.role === 'input' && this.snapshot.recipes.some(r => r.recipeType === 'farmersdelight:cooking'
        && r.ingredients.some(i => !i.role && matchesIngredient(this.tags, stack.item, i))));
    const move = (from: { item: Stack | null }, to: { item: Stack | null }, count: number) => {
      if (!from.item || (to.item && to.item.item !== from.item.item)) throw new Error('Incompatible stack');
      const moved = Math.min(count, 64 - (to.item?.count ?? 0));
      to.item = { item: from.item.item, count: (to.item?.count ?? 0) + moved };
      from.item.count -= moved;
      if (!from.item.count) from.item = null;
    };
    if (params.shift && slot.item) {
      const target = window.slots.find(s => (s.role === 'player') !== (slot.role === 'player')
        && accepts(s, slot.item!) && (!s.item || (s.item.item === slot.item!.item && s.item.count < 64)));
      if (!target) throw new Error('No compatible slot');
      move(slot, target, slot.item.count);
      return;
    }
    const cursor = { item: window.cursor };
    if (!cursor.item && slot.item) {
      move(slot, cursor, params.button === 'right' ? Math.ceil(slot.item.count / 2) : slot.item.count);
    } else if (cursor.item) {
      if (!accepts(slot, cursor.item)) throw new Error('Slot rejects item');
      move(cursor, slot, params.button === 'right' ? 1 : cursor.item.count);
    }
    window.cursor = cursor.item;
  }

  private cook(slots: Slot[], tick = false) {
    // A tick resolves short recipes (e.g. rice) that also prefix a longer dish.
    if (!slots[6].item && !slots[8].item) {
      const stacks = slots.slice(0, 6).flatMap(s => s.item ? [s.item] : []);
      const total = stacks.reduce((n, s) => n + s.count, 0);
      const recipes = this.snapshot.recipes.filter(r => r.recipeType === 'farmersdelight:cooking');
      for (const recipe of recipes) {
        const inputs = recipe.ingredients.filter(i => !i.role);
        const n = inputs.reduce((sum, i) => sum + i.count, 0);
        if (total !== n || !allocateIngredients(this.tags, inputs, stacks)) continue;
        if (!tick && stacks.length === n && recipes.some(other => {
          const otherInputs = other.ingredients.filter(i => !i.role);
          // Don't instantly consume a prefix, e.g. the two mushrooms in mushroom rice.
          return otherInputs.reduce((a, i) => a + i.count, 0) > n && stacks.every(s =>
            otherInputs.reduce((a, i) => a + (matchesIngredient(this.tags, s.item, i) ? i.count : 0), 0)
              >= stacks.filter(x => x.item === s.item).reduce((a, x) => a + x.count, 0));
        })) return;
        for (const slot of slots.slice(0, 6)) slot.item = null;
        const { item, count } = recipe.outputs[0];
        this.serving = recipe.ingredients.find(i => i.role === 'catalyst')?.spec;
        slots[6].item = { item, count };
        break;
      }
    }
    const catalyst = slots[7].item;
    if (slots[6].item && !slots[8].item && (!this.serving || catalyst && this.tags.matchesItem(catalyst.item, this.serving))) {
      slots[8].item = slots[6].item;
      slots[6].item = null;
      if (this.serving && catalyst && !--catalyst.count) slots[7].item = null;
      this.serving = undefined;
    }
  }

  private cut({ position, dimension = 'overworld', heldItem, sneaking }: InteractFaceParams): InteractFaceResult {
    if (!this.snapshot.loadedMods.includes(farmers.modId)) throw new Error('No cutting board');
    if (!heldItem && !sneaking) {
      this.window ??= this.savedWindow;
      const pot = { name: 'farmersdelight:cooking_pot', item: null };
      return { windowId: this.window?.windowId, blockBefore: pot, blockAfter: pot, inventoryDelta: [], spawnedDrops: [] };
    }
    const key = [shortResourceId(dimension), position.x, position.y, position.z].join(':');
    const state = () => ({ name: 'farmersdelight:cutting_board', item: this.boards.get(key) ?? null });
    const blockBefore = state(), current = blockBefore.item;
    const inventoryDelta: Stack[] = [], spawnedDrops: Stack[] = [];
    if (current && sneaking && !heldItem) {
      inventoryDelta.push({ item: current, count: 1 });
      this.boards.delete(key);
    } else if (current && heldItem) {
      const recipe = this.snapshot.recipes.find(r => r.recipeType === 'farmersdelight:cutting'
        && matchingTool(this.tags, heldItem, r)
        && r.ingredients.some(i => this.tags.matchesItem(current, i.spec)));
      if (!recipe) throw new Error('No matching cutting recipe');
      for (const { item, count, chance = 1 } of recipe.outputs) {
        if (chance === 1 || this.random() < chance) spawnedDrops.push({ item, count });
      }
      this.boards.delete(key);
    } else if (!current && heldItem && !this.tags.matchesItem(heldItem, '#c:tools/knives')) {
      this.boards.set(key, heldItem);
      inventoryDelta.push({ item: heldItem, count: -1 });
    } else throw new Error('Invalid board interaction');
    return { blockBefore, blockAfter: state(), inventoryDelta, spawnedDrops };
  }
}
