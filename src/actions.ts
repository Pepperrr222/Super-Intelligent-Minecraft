import type { RuntimeKnowledgeOptions } from './modding/runtime-knowledge.js';
import type { Bot } from 'mineflayer';
import { patchBotCompatibility } from './protocol-compat.js';
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { ActionError, ActionExecutor, type Context, type ExecuteOptions } from './executor.js';
import type { Action } from './schema.js';
import { Observations, itemDetails } from './observation.js';
import { runExtension, withWindow } from './extensions.js';
import { entityLookTarget } from './entity-look.js';
import { RecipeKnowledgeError, specialMaterial } from './recipes.js';
import { craftWithEvidence } from './crafting.js';
import { bindOperation, operationResult } from './operation-gateway.js';
import { operationCatalog } from './basic-operations.js';
import { requireNonWindowInteraction } from './window-policy.js';
import { Navigator } from './navigation/index.js';
import { CombatEngine } from './combat/index.js';
import { observeUntil } from './control.js';

const { pathfinder } = pathfinderPackage;
const PLACED_ITEM_BLOCK_ALIASES: Record<string, readonly string[]> = {
  torch: ['wall_torch'],
  soul_torch: ['soul_wall_torch'],
  redstone_torch: ['redstone_wall_torch'],
  redstone: ['redstone_wire'],
  wheat_seeds: ['wheat'],
  carrot: ['carrots'],
  potato: ['potatoes'],
  beetroot_seeds: ['beetroots'],
  pumpkin_seeds: ['pumpkin_stem'],
  melon_seeds: ['melon_stem'],
  torchflower_seeds: ['torchflower_crop'],
  pitcher_pod: ['pitcher_crop'],
  sweet_berries: ['sweet_berry_bush'],
  glow_berries: ['cave_vines', 'cave_vines_plant'],
  cocoa_beans: ['cocoa'],
  string: ['tripwire'],
};
const placedBlockMatchesItem = (placed: string | undefined, item: string): boolean => {
  if (!placed) return false;
  if (placed === item) return true;
  if (PLACED_ITEM_BLOCK_ALIASES[item]?.includes(placed)) return true;
  if (item.endsWith('_sign') && placed === `${item.slice(0, -'_sign'.length)}_wall_sign`) return true;
  if (item.endsWith('_hanging_sign') && placed === `${item.slice(0, -'_hanging_sign'.length)}_wall_hanging_sign`) return true;
  if (item.endsWith('_banner') && placed === `${item.slice(0, -'_banner'.length)}_wall_banner`) return true;
  return false;
};
const vector = (p: {x:number;y:number;z:number}) => new Vec3(p.x, p.y, p.z);
const faces = { up: new Vec3(0,1,0), down: new Vec3(0,-1,0), north: new Vec3(0,0,-1), south: new Vec3(0,0,1), east: new Vec3(1,0,0), west: new Vec3(-1,0,0) };
const requireCondition = (condition: unknown, code: string, message: string): void => { if (!condition) throw new ActionError(code, message); };
const DIG_INVENTORY_OBSERVE_MS = 1500;
const DIG_INVENTORY_POLL_MS = 50;
const inventoryCounts = (bot: Bot): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const slot of bot.inventory.slots ?? []) {
    if (!slot?.name || !Number.isFinite(slot.count)) continue;
    counts[slot.name] = (counts[slot.name] ?? 0) + slot.count!;
  }
  return counts;
};
const inventoryGains = (before: Record<string, number>, after: Record<string, number>): Record<string, number> =>
  Object.fromEntries(Object.entries(after).map(([item, count]) => [item, count - (before[item] ?? 0)]).filter(([, count]) => (count as number) > 0));

/** Owns movement, hand, inventory and container operations for one Bot. */
export class MinecraftActions {
  readonly executor: ActionExecutor;
  readonly observations: Observations;
  readonly navigator: Navigator;
  readonly combat: CombatEngine;
  private alive: boolean;
  private disconnected = false;
  private disposed = false;
  private onSpawn = () => {
    if (this.disconnected || this.disposed) return;
    this.observations.clearReferences();
    this.alive = true;
    this.configureMovement();
  };
  private onHealth = () => {
    if (!this.disconnected && !this.disposed && !this.alive && this.bot.entity && typeof this.bot.health === 'number' && this.bot.health > 0) {
      this.observations.clearReferences();
      this.alive = true;
      this.configureMovement();
    }
  };
  private onDeath = () => { this.observations.clearReferences(); this.alive = false; this.stop('机器人死亡或连接结束'); };
  private onDisconnected = () => { this.observations.clearReferences(); this.disconnected = true; this.alive = false; this.stop('机器人死亡或连接结束'); };
  private dimension?: string;
  private onGame = () => {
    const next = this.bot.game?.dimension;
    if (this.dimension && next && next !== this.dimension) this.observations.clearReferences();
    if (this.dimension && next && next!==this.dimension && !this.executor.waitingForDimension) this.stop('维度已改变，请重新观测目标');
    this.dimension = next;
  };

  constructor(private bot: Bot, knowledgeScope: string | RuntimeKnowledgeOptions = 'local', options: RuntimeKnowledgeOptions = {}) {
    patchBotCompatibility(bot);
    if (!bot.pathfinder) bot.loadPlugin(pathfinder);
    // On Mineflayer 1.21.1, 'spawn' can fire 1-2 ticks before the first update_health packet
    // populates bot.health. When runtime is constructed inside bot.on('spawn'), bot.entity is
    // already live while bot.health is still undefined; treating non-numeric health as alive
    // prevents permanent not_ready lockouts (death/end/kicked still clear alive immediately).
    this.alive = Boolean(bot.entity && (typeof bot.health !== 'number' || bot.health > 0));
    this.observations = new Observations(bot, 32, typeof knowledgeScope === 'string' ? knowledgeScope : 'local',
      typeof knowledgeScope === 'string' ? options : knowledgeScope);
    this.navigator = new Navigator(bot, 'terrain');
    this.combat = new CombatEngine(bot, this.navigator);
    this.dimension = bot.game?.dimension;
    this.executor = new ActionExecutor((a, c) => this.run(a, c), () => this.alive && !this.disposed);
    bot.on('spawn', this.onSpawn);
    bot.on('respawn', this.onSpawn);
    bot.on('health', this.onHealth);
    bot.on('death', this.onDeath);
    bot.on('end', this.onDisconnected);
    bot.on('kicked', this.onDisconnected);
    bot.on('game', this.onGame);
    if (this.alive) this.configureMovement();
  }
  private configureMovement() {
    this.navigator.configure('terrain');
  }
  execute(action: unknown, options?: ExecuteOptions) { return this.executor.execute(action, options); }
  stop(reason?: string) { this.executor.stop(reason); }
  get busy() { return this.executor.busy; }
  get isReady() { return this.alive && !this.disposed; }
  bindKnowledge(options: RuntimeKnowledgeOptions) { return this.observations.bindKnowledge(options); }
  get inCombat(): boolean { return this.combat.active; }
  query(input: unknown) {
    if (!this.alive || this.disposed) return { status:'not_ready' };
    try { return this.observations.query(input); }
    catch (error) { return { status:'failed', error:error instanceof RecipeKnowledgeError || error instanceof ActionError
      ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error) }; }
  }
  dispose() {
    this.stop('动作控制器已释放'); this.disposed = true;
    this.bot.removeListener('spawn', this.onSpawn);
    this.bot.removeListener('respawn', this.onSpawn);
    this.bot.removeListener('health', this.onHealth);
    this.bot.removeListener('death', this.onDeath);
    for (const event of ['end', 'kicked'] as const) this.bot.removeListener(event, this.onDisconnected);
    this.bot.removeListener('game', this.onGame);
    this.observations.dispose();
  }
  observe() {
    return { ...this.observations.snapshot(), ready:this.alive && !this.disposed, busy:this.busy };
  }
  private block(p: {x:number;y:number;z:number}, reach = true) {
    const block = this.bot.blockAt(vector(p));
    if (!block) throw new ActionError('UNLOADED_BLOCK', '目标方块所在区块尚未加载');
    if (reach) this.near(block.position.offset(0.5,0.5,0.5), 4.5);
    return block;
  }
  private near(p: Vec3, distance: number) {
    const eye = this.bot.entity.position.offset(0, this.bot.entity.height ?? 1.62, 0);
    requireCondition(eye.distanceTo(p) <= distance, 'OUT_OF_REACH', '目标超出交互范围，请先导航接近');
  }
  private entity(id: number) {
    const entity = this.bot.entities[id];
    if (!entity || entity.isValid === false || entity === this.bot.entity || !this.observations.inRange(entity.position)) throw new ActionError('ENTITY_NOT_FOUND', '目标实体不可用或超出感知范围');
    return entity;
  }
  private itemType(name: string) {
    const item = this.bot.registry.itemsByName[name];
    if (!item) throw new ActionError('UNKNOWN_ITEM', `当前游戏版本没有物品 ${name}`);
    return item.id;
  }
  private amount(name: string) {
    const b = this.bot, w = b.currentWindow;
    const items = w ? w.slots.slice(w.inventoryStart,w.inventoryEnd) : b.inventory.items();
    return items.filter(i => i?.name === name).reduce((sum,i) => sum+(i?.count ?? 0),0);
  }
  private async run(a: Action, c: Context, extra?: { lookAtEntityId?: number }): Promise<unknown> {
    const b = this.bot;
    c.check();
    switch (a.type) {
      case 'operate': {
        const op = a.operation;
        const card = operationCatalog(b.version).find(card => card.type === op.type)!;
        requireCondition(card.available, 'UNSUPPORTED_VERSION', card.reason ?? '此操作当前不可用');
        const action = bindOperation(op, this.observations, b);
        c.check();
        const lookAtEntityId = op.type === 'navigate'
          ? (() => {
              const observed = this.observations.targets.resolve(op.targetRef, ['block', 'entity', 'placement', 'position']);
              return observed.kind === 'entity' && observed.entityKind === 'player' ? observed.entityId : undefined;
            })()
          : undefined;
        const raw = await this.run(action, c, lookAtEntityId !== undefined ? { lookAtEntityId } : undefined); c.check();
        if (op.type === 'place') {
          const placed = (raw as { block?: string }).block;
          requireCondition(placedBlockMatchesItem(placed, op.item), 'PLACEMENT_UNCONFIRMED', '位置发生变化但未观测到指定方块');
        }
        if (op.type === 'equip' || op.type === 'unequip') {
          const slot = { hand: null, 'off-hand': 45, head: 5, torso: 6, legs: 7, feet: 8 }[op.destination];
          const current = slot === null ? b.heldItem : b.inventory.slots[slot];
          requireCondition(op.type === 'equip' ? current?.name === op.item : !current, 'EQUIPMENT_UNCONFIRMED', '没有观测到预期装备变化');
        }
        return { ...operationResult(op, raw, this.observations),
          ...(op.type === 'equip' || op.type === 'unequip' ? { evidence: 'client_equipment' } : {}) };
      }
      case 'wait': await c.sleep(a.durationMs); return { waitedMs:a.durationMs };
      case 'move': {
        requireCondition(!(a.controls.includes('forward') && a.controls.includes('back')) && !(a.controls.includes('left') && a.controls.includes('right')), 'CONFLICTING_CONTROLS', '不能同时向相反方向移动');
        c.cleanup(() => b.clearControlStates());
        for (const control of a.controls) b.setControlState(control, true);
        await c.sleep(a.durationMs);
        return { evidence:'duration_elapsed', position:b.entity.position.clone() };
      }
      case 'look': await b.look(a.yaw, a.pitch, true); return { yaw:b.entity.yaw, pitch:b.entity.pitch };
      case 'look_at': await b.lookAt(vector(a.position), true); return { yaw:b.entity.yaw, pitch:b.entity.pitch };
      case 'look_at_entity': {
        const entity = this.entity(a.entityId);
        const target = entityLookTarget(b,entity,a.part);
        await b.lookAt(target.position,true); c.check();
        requireCondition(this.entity(a.entityId)===entity,'TARGET_CHANGED','转向期间目标实体已被替换');
        return { evidence:'mineflayer_look_completed', entityId:a.entityId, part:a.part,
          targetPosition:target.position, heightOffset:target.heightOffset, heightSource:target.heightSource,
          yaw:b.entity.yaw, pitch:b.entity.pitch, tracking:false };
      }
      case 'navigate': {
        return this.navigator.navigateTo(
          { position: a.position, range: a.range, ...(extra?.lookAtEntityId !== undefined ? { lookAtEntityId: extra.lookAtEntityId } : {}) },
          c,
        );
      }
      case 'follow': {
        const entity = this.entity(a.entityId);
        return this.navigator.followEntity(entity, a.distance, a.durationMs, c, () => this.entity(a.entityId));
      }
      case 'dig': {
        const block = this.block(a.position);
        requireCondition(b.canDigBlock(block) && block.diggable, 'CANNOT_DIG', '此方块当前不可挖掘');
        await b.lookAt(block.position.offset(0.5,0.5,0.5), true); c.check();
        requireCondition(b.blockAt(block.position)?.stateId === block.stateId, 'TARGET_CHANGED', '转向期间目标方块发生变化');
        c.cleanup(() => b.stopDigging());
        const beforeInventory = inventoryCounts(b);
        await b.dig(block, 'ignore'); c.check();
        const after = b.blockAt(block.position);
        requireCondition(after && after.stateId !== block.stateId, 'BLOCK_UNCHANGED', '客户端方块状态没有变化');
        // Block-change and item-entity packets are not ordered together. Poll
        // briefly so automatic pickup can become trusted inventory evidence,
        // but keep the wait bounded and cancellation-aware.
        const observedAt = Date.now();
        let collection = { source:'dig' as const, items:{} as Record<string, number> };
        while (true) {
          await c.sleep(DIG_INVENTORY_POLL_MS); c.check();
          collection = { source:'dig', items:inventoryGains(beforeInventory, inventoryCounts(b)) };
          if (Object.keys(collection.items).length > 0 || Date.now() - observedAt >= DIG_INVENTORY_OBSERVE_MS) break;
        }
        return { evidence:'client_block_changed', before:block.name, after:after?.name, dropsCollected:false,
          collection, inventoryObservedAfterMs:Date.now() - observedAt };
      }
      case 'place': {
        requireCondition(b.heldItem, 'EMPTY_HAND', '请先装备要放置的物品');
        const reference = this.block(a.reference), target = reference.position.plus(faces[a.face]);
        const before = b.blockAt(target);
        requireCondition(before, 'UNLOADED_BLOCK', '放置目标未加载');
        const beforeRefStateId = reference.stateId;
        const isSlabMergeCandidate = Boolean(
          b.heldItem?.name?.endsWith('_slab')
          && reference.name === b.heldItem.name
          && (a.face === 'up' || a.face === 'down'),
        );
        if (a.sneak) {
          c.cleanup(() => b.setControlState('sneak', false));
          b.setControlState('sneak', true);
        }
        const hasCustomLook = a.lookYaw !== undefined || a.lookPitch !== undefined;
        if (hasCustomLook) {
          await b.look(a.lookYaw ?? b.entity.yaw, a.lookPitch ?? b.entity.pitch, true);
          c.check();
          // Allow Mineflayer's physics loop at least 2 ticks to flush the rotation packet to the 1.21.1 server before placing.
          await c.sleep(100);
          c.check();
        }
        const genericPlace = (b as unknown as { _genericPlace?: (ref: unknown, faceVec: Vec3, opts: Record<string, unknown>) => Promise<unknown> })._genericPlace;
        const needsPrecision = a.half !== undefined || hasCustomLook || isSlabMergeCandidate || Boolean(before && b.heldItem && before.name === b.heldItem.name);
        if (needsPrecision && typeof genericPlace === 'function') {
          await genericPlace(reference, faces[a.face], {
            ...(a.half ? { half: a.half } : {}),
            forceLook: hasCustomLook ? 'ignore' : false,
            swingArm: 'right',
          });
          c.check();
          const deadline = Date.now() + 1200;
          await observeUntil(c, () => {
            const current = b.blockAt(target);
            const currentRef = isSlabMergeCandidate ? b.blockAt(reference.position) : null;
            return Boolean(current && current.stateId !== before?.stateId)
              || Boolean(currentRef && currentRef.stateId !== beforeRefStateId)
              || Date.now() >= deadline;
          }, undefined, 40);
          c.check();
        } else {
          await b.placeBlock(reference, faces[a.face]);
          c.check();
        }
        const after = b.blockAt(target);
        const afterRef = isSlabMergeCandidate ? b.blockAt(reference.position) : null;
        const slabMerged = Boolean(afterRef && afterRef.stateId !== beforeRefStateId);
        const targetChanged = Boolean(after && after.stateId !== before?.stateId);
        requireCondition(targetChanged || slabMerged, 'BLOCK_UNCHANGED', '放置位置的客户端状态没有变化');
        return {
          evidence: 'client_block_changed',
          position: slabMerged && !targetChanged ? reference.position : target,
          block: slabMerged && !targetChanged ? afterRef?.name : after?.name,
        };
      }
      case 'equip': {
        const destSlot: Record<string, number | undefined> = { 'off-hand': 45, head: 5, torso: 6, legs: 7, feet: 8 };
        const alreadyEquipped = a.destination === 'hand'
          ? b.heldItem?.name === a.item
          : (destSlot[a.destination] !== undefined && b.inventory.slots[destSlot[a.destination]!]?.name === a.item);
        if (alreadyEquipped) {
          return { evidence: 'client_equipment', item: a.item, destination: a.destination, alreadyEquipped: true };
        }
        const item = b.inventory.items().find(i => i.name===a.item);
        if (!item) throw new ActionError('MISSING_ITEM','背包中没有指定物品');
        await b.equip(item,a.destination); return { evidence:'mineflayer_completed', item:a.item, destination:a.destination };
      }
      case 'unequip': await b.unequip(a.destination); return { evidence:'mineflayer_completed', destination:a.destination };
      case 'select_slot': b.setQuickBarSlot(a.slot); return { evidence:'client_slot_selected', slot:a.slot };
      case 'use_item':
        requireCondition(a.offHand ? b.inventory.slots[45] : b.heldItem, 'EMPTY_HAND', '指定手中没有物品');
        c.cleanup(() => b.deactivateItem()); b.activateItem(a.offHand); await c.sleep(a.durationMs);
        return { evidence:'use_interval_elapsed', effectConfirmed:false };
      case 'consume': {
        requireCondition(b.heldItem, 'EMPTY_HAND', '请先装备可食用或可饮用物品');
        c.cleanup(() => b.deactivateItem());
        try {
          await b.consume();
        } catch (error) {
          if (error instanceof Error && /food is full/i.test(error.message)) {
            throw new ActionError('FOOD_FULL', '当前饱食度已满（20/20），普通食物在满饱食度时无法食用');
          }
          throw error;
        }
        return { evidence:'mineflayer_completed', food:b.food };
      }
      case 'close_window': {
        const window = b.currentWindow;
        if (!window) return { evidence: 'client_window_absent', closed: false };
        await b.closeWindow(window); c.check();
        requireCondition(!b.currentWindow, 'WINDOW_CLOSE_UNCONFIRMED', '窗口仍存在或已被替换，请重新观测后处理');
        return { evidence: 'client_window_closed', closed: true };
      }
      case 'clear_cursor': {
        // Recovery for a cursor left holding items (e.g. an interrupted craft).
        // Deposit into an empty slot or an nbt-identical stack with room; NEVER
        // drop to the world. If there is no room, fail honestly so the caller can
        // make space first. Only the player inventory is touched, no container.
        const window = b.inventory;
        if (!window.selectedItem) return { evidence: 'client_cursor_absent', cleared: false };
        requireCondition(!b.currentWindow, 'WINDOW_BUSY', '请先用 close_window 关闭已有窗口，再清理光标');
        const start = window.inventoryStart, end = window.inventoryEnd;
        const item = window.selectedItem.name, count = window.selectedItem.count;
        let guard = 0;
        while (window.selectedItem) {
          c.check();
          if (guard++ >= 64) throw new ActionError('CURSOR_CLEAR_UNCONFIRMED', '多次放回后光标仍持有物品，请重新观察后处理');
          const empty = window.firstEmptySlotRange(start, end);
          if (empty !== null) { await b.clickWindow(empty, 0, 0); c.check(); continue; }
          const join = window.findItemRange(start, end, window.selectedItem.type, window.selectedItem.metadata, true, window.selectedItem.nbt);
          if (join && join.count < join.stackSize) { await b.clickWindow(join.slot, 0, 0); c.check(); continue; }
          throw new ActionError('INVENTORY_FULL', '背包没有空位或可合并的同名堆叠，无法安全放回光标物品；请先腾出空间，未丢弃任何物品');
        }
        const sync = (b as Bot & { _syncWindow?: (w: Bot['inventory']) => Promise<void> })._syncWindow;
        if (sync) { c.check(); await sync.call(b, window); c.check(); }
        requireCondition(!window.selectedItem, 'CURSOR_CLEAR_UNCONFIRMED', '光标仍持有物品，请重新观察后处理');
        return { evidence: 'client_inventory_changed', cleared: true, item, count };
      }
      case 'activate_block': {
        const block = this.block(a.position);
        requireNonWindowInteraction('block', block.name);
        requireCondition(!b.currentWindow, 'WINDOW_BUSY', '请先用 close_window 关闭已有窗口');
        const beforeStateId = block.stateId;
        const tilling = Boolean(
          b.heldItem?.name?.endsWith('_hoe')
          && ['grass_block', 'dirt', 'dirt_path', 'coarse_dirt', 'rooted_dirt'].includes(block.name),
        );
        if (tilling) {
          await b.activateBlock(block, new Vec3(0, 1, 0));
          c.check();
          const deadline = Date.now() + 450;
          await observeUntil(c, () => {
            const cur = b.blockAt(block.position);
            return Boolean(cur && cur.stateId !== beforeStateId) || Date.now() >= deadline;
          }, undefined, 35);
          c.check();
          const after = b.blockAt(block.position);
          return {
            evidence: after && after.stateId !== beforeStateId ? 'client_block_changed' : 'interaction_sent',
            effectConfirmed: Boolean(after && after.stateId !== beforeStateId),
            before: block.name,
            after: after?.name ?? block.name,
          };
        }
        await b.activateBlock(block); return { evidence:'interaction_sent', effectConfirmed:false };
      }
      case 'activate_entity': {
        const entity = this.entity(a.entityId); this.near(entity.position,3);
        requireNonWindowInteraction('entity', entity.name);
        requireCondition(!b.currentWindow, 'WINDOW_BUSY', '请先用 close_window 关闭已有窗口');
        await b.activateEntity(entity); return { evidence:'interaction_sent', effectConfirmed:false };
      }
      case 'attack_once': {
        const entity = this.entity(a.entityId); this.near(entity.position,3);
        b.attack(entity); return { evidence:'attack_sent', damageConfirmed:false };
      }
      case 'engage_entity': {
        return this.combat.engageEntity(a, c);
      }
      case 'craft': {
        const table = a.table ? this.block(a.table) : undefined;
        if (table) requireCondition(table.name==='crafting_table','NOT_CRAFTING_TABLE','目标不是工作台');
        return craftWithEvidence(b, c, a, table, this.observations.knowledge);
      }
      case 'toss': {
        const before = this.amount(a.item);
        requireCondition(before>=a.count,'INSUFFICIENT_ITEMS','背包数量不足');
        await b.toss(this.itemType(a.item),null,a.count); c.check();
        const removed = before-this.amount(a.item);
        requireCondition(removed===a.count,'INVENTORY_MISMATCH','丢出后的背包数量不符合预期');
        return { evidence:'inventory_delta', removed, recipientConfirmed:false };
      }
      case 'container_transfer': {
        const type = this.itemType(a.item), block = this.block(a.position), before = this.amount(a.item);
        return withWindow(b,c,()=>b.openContainer(block),async window=> {
          this.observations.containers.capture(a.position,window,itemDetails);
          c.check();
          const candidates = a.direction==='withdraw' ? window.slots.slice(0,window.inventoryStart)
            : window.slots.slice(window.inventoryStart,window.inventoryEnd);
          const containerCount = () => window.slots.slice(0,window.inventoryStart)
            .filter(i=>i?.name===a.item).reduce((sum,i)=>sum+(i?.count ?? 0),0);
          const containerBefore = containerCount();
          requireCondition(!candidates.some(i=>i?.name===a.item && specialMaterial(i)),
            'SPECIAL_MATERIAL_SELECTION_REQUIRED','存在同名特殊物品，按名称转移不能保证保留它，请先明确分开存放');
          try { await window[a.direction](type,null,a.count); c.check(); }
          catch (error) { this.observations.containers.invalidate(a.position); throw error; }
          this.observations.containers.capture(a.position,window,itemDetails);
          const containerAfter = containerCount(), containerDelta = containerAfter-containerBefore;
          const delta = this.amount(a.item)-before, expected = a.direction==='deposit' ? -a.count : a.count;
          const containerExpected = a.direction==='deposit' ? a.count : -a.count;
          requireCondition(delta===expected && containerDelta===containerExpected,'INVENTORY_MISMATCH',
            `转移后的背包或容器窗口变化不符合预期（背包 ${delta}/${expected}，容器 ${containerDelta}/${containerExpected}）`);
          return { evidence:'inventory_delta', delta, transfer:{direction:a.direction,item:a.item,count:a.count,
            position:{x:a.position.x,y:a.position.y,z:a.position.z},dimension:b.game.dimension,
            inventoryDelta:delta,containerDelta,containerBefore,containerAfter} };
        });
      }
      default: return runExtension(a,c,{ bot:b, observations:this.observations,
        block:p=>this.block(p), entity:id=>this.entity(id), near:(p,d)=>this.near(p,d) });
    }
  }
}
