import type { Bot, VillagerTrade } from 'mineflayer';
import { Vec3 } from 'vec3';
import { ActionError, type Context } from './executor.js';
import type { Action } from './schema.js';
import { Observations, extractItemEnchants, itemDetails, itemFingerprint, itemIdentity, fingerprint, plain, type Item } from './observation.js';
import { until, physicsTicks, observeUntil } from './control.js';
import { craftWithEvidence } from './crafting.js';
import { requireNonWindowInteraction } from './window-policy.js';

type Host = { bot: Bot; observations: Observations;
  block(p: {x:number;y:number;z:number}): NonNullable<ReturnType<Bot['blockAt']>>;
  entity(id: number): Bot['entity']; near(p: Vec3, distance: number): void };
function need(ok: unknown, code: string, message: string): asserts ok { if (!ok) throw new ActionError(code,message); }
const faces = { up:new Vec3(0,1,0), down:new Vec3(0,-1,0), north:new Vec3(0,0,-1), south:new Vec3(0,0,1), east:new Vec3(1,0,0), west:new Vec3(-1,0,0) };
const inventory = (b: Bot) => b.currentWindow ? b.currentWindow.slots.slice(b.currentWindow.inventoryStart,b.currentWindow.inventoryEnd).filter((i): i is Item=>!!i) : b.inventory.items();
const amount = (b: Bot, name: string) => inventory(b).filter(i=>i.name===name).reduce((n,i)=>n+i.count,0);
const matchingAmount = (b: Bot, item: Item) => inventory(b).filter(i=>itemIdentity(i)===itemIdentity(item)).reduce((n,i)=>n+i.count,0);
// Mineflayer 1.21.1 can expose empty item components as either null or [] in
// different windows. Trade clicks match type/metadata; normalize only empty
// representations here while retaining all real components, names and NBT.
function tradeItemIdentity(item: Item) {
  const details = itemDetails(item)!;
  return fingerprint({
    ...details, count: 0,
    enchants: Array.isArray(details.enchants) ? details.enchants
      : details.enchants && Object.keys(details.enchants).length ? details.enchants : [],
    components: Array.isArray(details.components) && details.components.length ? details.components : [],
    removedComponents: Array.isArray(details.removedComponents) && details.removedComponents.length ? details.removedComponents : [],
  });
}
const matchingTradeAmount = (b: Bot, item: Item) => inventory(b).filter(i=>tradeItemIdentity(i)===tradeItemIdentity(item)).reduce((n,i)=>n+i.count,0);
const typeOf = (b: Bot, name: string) => { const type = b.registry.itemsByName[name]; need(type,'UNKNOWN_ITEM',`未知物品 ${name}`); return type.id; };
function resolveSlot(b: Bot, ref: {slot:number;fingerprint:string}) {
  const item = b.inventory.slots[ref.slot];
  need(item && itemFingerprint(item)===ref.fingerprint,'STALE_ITEM','背包槽位已改变，请重新观测');
  return item!;
}
function windowItem(b: Bot, item: Item) {
  const w = b.currentWindow!;
  const slot = w.inventoryStart + item.slot - b.inventory.inventoryStart;
  const current = w.slots[slot];
  need(current && itemFingerprint(current)===itemFingerprint(item),'STALE_ITEM','打开窗口后物品已移动或改变');
  return current!;
}
type WindowLike = { close(): unknown };
/** The opener and all GUI writes share the outer executor lease, including late opens. */
export async function withWindow<W extends WindowLike,T>(b: Bot, c: Context, open:()=>Promise<W>, work:(window:W)=>Promise<T>): Promise<T> {
  need(!b.currentWindow,'WINDOW_BUSY','请先关闭已有窗口');
  let w: W | undefined;
  const close = () => {
    if (w && b.currentWindow === w as unknown) return Promise.resolve(w.close());
    return Promise.resolve();
  };
  try {
    w = await open(); c.check();
    c.cleanup(()=>{ void close().catch(()=>{}); });
    return await work(w);
  } finally {
    // Native open wrappers can throw after openBlock has already installed a window.
    if (!w && b.currentWindow) await b.closeWindow(b.currentWindow);
    else await close();
  }
}
function offerDetails(t: VillagerTrade) {
  return { input:itemDetails(t.inputItem1), second:t.hasItem2 ? itemDetails(t.inputItem2) : null,
    output:itemDetails(t.outputItem), price:t.realPrice ?? t.inputItem1.count,
    disabled:t.tradeDisabled, uses:t.nbTradeUses, maxUses:t.maximumNbTradeUses };
}
function offerKey(t: VillagerTrade) {
  const { disabled, uses, maxUses, ...terms } = offerDetails(t);
  return fingerprint(terms);
}
function allowVehicle(name?: string) { return !!name && /^(?:[a-z_]+_)?(?:boat|chest_boat|raft|chest_raft)$/.test(name); }

export async function runExtension(a: Action, c: Context, h: Host): Promise<unknown> {
  const b = h.bot;
  switch (a.type) {
    case 'wait_ticks': return { evidence:'client_physics_ticks', ticks:await physicsTicks(c,b,a.ticks) };
    case 'move_ticks': {
      need(!(a.controls.includes('forward') && a.controls.includes('back')) && !(a.controls.includes('left') && a.controls.includes('right')),'CONFLICTING_CONTROLS','不能同时向相反方向移动');
      c.cleanup(()=>b.clearControlStates());
      for (const control of a.controls) b.setControlState(control,true);
      return { evidence:'client_physics_ticks', ticks:await physicsTicks(c,b,a.ticks), position:plain(b.entity.position) };
    }
    case 'use_item_ticks': {
      need(a.offHand ? b.inventory.slots[45] : b.heldItem,'EMPTY_HAND','指定手中没有物品');
      c.cleanup(()=>b.deactivateItem()); b.activateItem(a.offHand);
      return { evidence:'client_physics_ticks', ticks:await physicsTicks(c,b,a.ticks), effectConfirmed:false };
    }
    case 'wait_until': {
      await until(c,b,['physicsTick','blockUpdate','health','game','entityMoved'],()=>h.observations.verify(a.condition).value===true);
      return h.observations.verify(a.condition);
    }
    case 'place_entity': {
      need(b.heldItem,'EMPTY_HAND','请先装备载具或可放置实体物品');
      const reference = h.block(a.reference), target = reference.position.plus(faces[a.face]);
      const held = b.heldItem;
      const expectedName = held.name.endsWith('spawn_egg')
        ? (held as typeof held & { spawnEggMobName?: string }).spawnEggMobName
        : held.name.replace(/.+_boat/, 'boat');
      const knownIds = new Set(Object.values(b.entities).map(entity => entity.id));
      const spawned = new Map<number, Bot['entity']>();
      const onSpawn = (entity: Bot['entity']) => { spawned.set(entity.id, entity); };
      // Upstream waitForEntitySpawn removes its listener on every entity spawn,
      // including nearby item drops. Keep an independent candidate record so a
      // real matching spawn is not mistaken for failure.
      b.on('entitySpawn', onSpawn);
      const candidates = () => [...new Set([...spawned.values(), ...Object.values(b.entities)])]
        .filter(candidate => !knownIds.has(candidate.id) && candidate.isValid !== false
          && candidate.position.distanceTo(target) < 3
          && (candidate.name === expectedName || expectedName === 'boat' && allowVehicle(candidate.name)));
      const waitForPlacement = async () => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          c.check();
          const matches = candidates();
          if (matches.length === 1) return matches[0];
          if (matches.length > 1) throw new ActionError('ENTITY_PLACEMENT_AMBIGUOUS',
            '放置后观测到多个匹配实体，无法唯一确认；请清理附近实体后重试');
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        throw new ActionError('ENTITY_NOT_OBSERVED','放置后没有观测到匹配的新实体');
      };
      let entity: Bot['entity'];
      try {
        if (expectedName === 'boat' && b.supportFeature?.('useItemWithOwnPacket')) {
          // 1.21.1 boats use the modern use-item packet. Sending Mineflayer's
          // legacy generic block-place packet first can fail SlotComponent
          // serialization and never reach the server.
          await b.lookAt(reference.position.offset(
            0.5 + faces[a.face].x * 0.5,
            0.5 + faces[a.face].y * 0.5,
            0.5 + faces[a.face].z * 0.5), true);
          c.check();
          b.activateItem();
          entity = await waitForPlacement();
        } else {
          entity = await b.placeEntity(reference,faces[a.face]);
        }
      } catch (error) {
        if (error instanceof ActionError) throw error;
        const matches = candidates();
        if (matches.length === 1) [entity] = matches;
        else if (matches.length > 1) throw new ActionError('ENTITY_PLACEMENT_AMBIGUOUS',
          '放置后观测到多个匹配实体，无法唯一确认；请清理附近实体后重试');
        else throw error;
      } finally { b.removeListener('entitySpawn', onSpawn); }
      c.check();
      need(entity?.isValid!==false && entity?.id != null,'ENTITY_NOT_OBSERVED','没有观测到放置的实体');
      return { evidence:'client_entity_spawn', entityId:entity.id, name:entity.name, position:plain(entity.position) };
    }
    case 'activate_entity_at': {
      const entity = h.entity(a.entityId), point = entity.position.offset(a.offset.x,a.offset.y,a.offset.z);
      requireNonWindowInteraction('entity', entity.name);
      need(!b.currentWindow, 'WINDOW_BUSY', '请先用 close_window 关闭已有窗口');
      need(Math.abs(a.offset.x)<=2 && Math.abs(a.offset.z)<=2 && a.offset.y>=0 && a.offset.y<= (entity.height ?? 2),'INVALID_HIT_POINT','交互偏移不在实体附近');
      h.near(point,3); await b.activateEntityAt(entity,point);
      return { evidence:'interaction_sent', effectConfirmed:false };
    }
    case 'craft_output': {
      const table = a.table ? h.block(a.table) : null;
      if (table) need(table.name==='crafting_table','NOT_CRAFTING_TABLE','目标不是工作台');
      return craftWithEvidence(b, c, a, table ?? undefined, h.observations.knowledge);
    }
    case 'container_inspect': return withWindow(b,c,()=>b.openContainer(h.block(a.position)),async w=> {
      h.observations.containers.capture(a.position,w,itemDetails);
      return { evidence:'client_window', windowType:w.type, position:a.position,
        items:w.slots.slice(0,w.inventoryStart).map((i,slot)=>({slot,item:itemDetails(i)})) };
    });
    case 'inventory_move': {
      need(!b.currentWindow,'WINDOW_BUSY','背包整理时不能有已打开窗口');
      need(!b.inventory.selectedItem,'CURSOR_OCCUPIED','鼠标游标持有物品');
      need(a.source.slot!==a.destinationSlot && !b.inventory.slots[a.destinationSlot],'DESTINATION_OCCUPIED','目标必须是另一个空的背包槽');
      const item = resolveSlot(b,a.source), expected = itemFingerprint(item);
      await b.moveSlotItem(item.slot,a.destinationSlot); c.check();
      need(!b.inventory.selectedItem && b.inventory.slots[a.destinationSlot] && itemFingerprint(b.inventory.slots[a.destinationSlot]!)===expected,'INVENTORY_MISMATCH','整理后的槽位与预期不同');
      return { evidence:'client_inventory_slot', slot:a.destinationSlot, item:itemDetails(b.inventory.slots[a.destinationSlot]) };
    }
    case 'furnace_inspect': case 'furnace_put': case 'furnace_take': {
      const block = h.block(a.position);
      need(['furnace','blast_furnace','smoker'].includes(block.name),'NOT_FURNACE','目标不是熔炉、高炉或烟熏炉');
      return withWindow(b,c,()=>b.openFurnace(block),async w=> {
        const state = () => ({ input:itemDetails(w.inputItem()), fuel:itemDetails(w.fuelItem()), output:itemDetails(w.outputItem()), progress:w.progress, fuelRemaining:w.fuel });
        if (a.type==='furnace_inspect') return { evidence:'client_window', ...state() };
        if (a.type==='furnace_put') {
          const before = amount(b,a.item); need(before>=a.count,'INSUFFICIENT_ITEMS','背包数量不足');
          await (a.slot==='input' ? w.putInput(typeOf(b,a.item),null,a.count) : w.putFuel(typeOf(b,a.item),null,a.count)); c.check();
          const removed = before-amount(b,a.item); need(removed===a.count,'INVENTORY_MISMATCH','装入数量不符');
          return { evidence:'inventory_delta', removed, ...state(), smeltingComplete:false };
        }
        const peek = () => a.slot==='input' ? w.inputItem() : a.slot==='fuel' ? w.fuelItem() : w.outputItem();
        await until(c,w,['updateSlot','update'],()=> {
          const item = peek();
          if (item && item.name!==a.expectedItem) throw new ActionError('UNEXPECTED_ITEM','熔炉槽位中的物品与预期不同');
          return !!item && item.count>=a.minCount;
        }); c.check();
        const selected = peek()!, expected = selected.count, before = matchingAmount(b,selected);
        await (a.slot==='input' ? w.takeInput() : a.slot==='fuel' ? w.takeFuel() : w.takeOutput()); c.check();
        const gained = matchingAmount(b,selected)-before; need(gained>=expected,'INVENTORY_MISMATCH','取出后的数量不足');
        return { evidence:'inventory_delta', gained, item:a.expectedItem, ...state() };
      });
    }
    case 'brewing_inspect': case 'brewing_put': case 'brewing_take': {
      need(b.version==='1.21.6','VERSION_MISMATCH','当前酿造槽位适配仅核对了 Java 1.21.6');
      const block = h.block(a.position); need(block.name==='brewing_stand','NOT_BREWING_STAND','目标不是酿造台');
      const source = a.type==='brewing_put' ? resolveSlot(b,a.source) : null;
      return withWindow(b,c,async()=>await b.openBlock(block) as Awaited<ReturnType<Bot['openBlock']>> & WindowLike,async w=> {
        need(w.type==='minecraft:brewing_stand' && w.inventoryStart===5,'WINDOW_MISMATCH','酿造窗口类型或槽位布局与适配版本不同');
        const state = () => w.slots.slice(0,5).map((item,slot)=>({slot,item:itemDetails(item),fingerprint:item ? itemFingerprint(item) : null}));
        if (a.type==='brewing_inspect') return { evidence:'client_window', slots:state(), brewingProgress:'unknown', fuelRemaining:'unknown' };
        need(!w.selectedItem,'CURSOR_OCCUPIED','鼠标游标持有物品');
        if (a.type==='brewing_put') {
          const item = windowItem(b,source!);
          need(!w.slots[a.destinationSlot],'DESTINATION_OCCUPIED','酿造目标槽必须为空');
          if (a.destinationSlot<=2) need(['potion','splash_potion','lingering_potion','glass_bottle'].includes(item.name) && item.count===1,'INVALID_BOTTLE','瓶子槽需要一个药水瓶或玻璃瓶');
          if (a.destinationSlot===4) need(item.name==='blaze_powder','INVALID_FUEL','酿造燃料槽只接收烈焰粉');
          const before = matchingAmount(b,item), expected = item.count;
          await b.moveSlotItem(item.slot,a.destinationSlot); c.check();
          need(before-matchingAmount(b,item)===expected,'INVENTORY_MISMATCH','酿造装入后的背包变化不符');
          return { evidence:'inventory_delta', removed:expected, slots:state(), potionCompleted:false };
        }
        const item = w.slots[a.slot];
        need(item && itemFingerprint(item)===a.fingerprint,'STALE_ITEM','酿造槽位已改变，请重新检查药水组件');
        const before = matchingAmount(b,item), expected = item.count;
        await b.putAway(a.slot); c.check();
        const gained = matchingAmount(b,item)-before;need(gained>=expected,'INVENTORY_MISMATCH','酿造取出后的物品组件或数量不符');
        return { evidence:'inventory_delta', gained, item:itemDetails(item), slots:state(), potionRecipeConfirmed:false };
      });
    }
    case 'trade_inspect': case 'trade': {
      const entity = h.entity(a.entityId); h.near(entity.position,3);
      need(entity.name==='villager','NOT_VILLAGER','当前封装仅支持普通村民');
      return withWindow(b,c,()=>b.openVillager(entity),async w=> {
        if (a.type==='trade_inspect') return { evidence:'client_trade_offers', offers:w.trades.map(t=>({...offerDetails(t),fingerprint:offerKey(t)})) };
        const candidates = w.trades.map((t,index)=>({t,index})).filter(({t})=>offerKey(t)===a.offerFingerprint);
        need(candidates.length===1,'STALE_OFFER','报价已改变或不唯一，请重新读取交易');
        const { t, index } = candidates[0];
        need(!t.tradeDisabled && t.maximumNbTradeUses-t.nbTradeUses>=a.repetitions,'TRADE_UNAVAILABLE','交易已锁定或次数不足');
        const inputAvailable = matchingTradeAmount(b,t.inputItem1), inputRequired = (t.realPrice ?? t.inputItem1.count)*a.repetitions;
        need(inputAvailable>=inputRequired,'INSUFFICIENT_ITEMS',`第一种交易材料不足（需要 ${inputRequired}，观测到 ${inputAvailable}）`);
        if (t.hasItem2) need(t.inputItem2 && matchingTradeAmount(b,t.inputItem2)>=t.inputItem2.count*a.repetitions,'INSUFFICIENT_ITEMS','第二种交易材料不足');
        need(tradeItemIdentity(t.outputItem)!==tradeItemIdentity(t.inputItem1) && (!t.inputItem2 || tradeItemIdentity(t.outputItem)!==tradeItemIdentity(t.inputItem2)),'UNSUPPORTED','输入与输出相同的自定义交易不支持增量验证');
        const before = matchingTradeAmount(b,t.outputItem);
        await b.trade(w,index,a.repetitions); c.check();
        const gained = matchingTradeAmount(b,t.outputItem)-before;
        need(gained===t.outputItem.count*a.repetitions,'INVENTORY_MISMATCH','交易产物或组件不符合报价');
        return { evidence:'inventory_delta', gained, output:itemDetails(t.outputItem), resolvedIndex:index };
      });
    }
    case 'enchant': {
      const block = h.block(a.position); need(block.name==='enchanting_table','NOT_ENCHANTING_TABLE','目标不是附魔台');
      const target = resolveSlot(b,a.target);
      need(a.choice+1<=a.maxLevelCost,'BUDGET_EXCEEDED','选项的等级消耗超过预算');
      return withWindow(b,c,()=>b.openEnchantmentTable(block),async w=> {
        const targetInWindow = windowItem(b,target);
        const lapis = inventory(b).find(i=>i.name==='lapis_lazuli' && i.count>=a.choice+1);
        need(lapis,'INSUFFICIENT_LAPIS','缺少足够的青金石');
        await w.putTargetItem(targetInWindow); c.check();
        // Resolve again: moving the target can update other window slots.
        const currentLapis = inventory(b).find(i=>i.name==='lapis_lazuli' && i.count>=a.choice+1);
        need(currentLapis,'INSUFFICIENT_LAPIS','青金石发生变化');
        await w.putLapis(currentLapis!); c.check();
        await until(c,w,['ready'],()=>w.enchantments.every(e=>e.level>=0)); c.check();
        if (w.enchantments.every(e => e.level === 0)) {
          const offerDeadline = Date.now() + 1500;
          await observeUntil(c, () => (w.enchantments[a.choice]?.level ?? 0) > 0 || Date.now() >= offerDeadline, undefined, 40);
          c.check();
        }
        const offer = w.enchantments[a.choice];
        // Mineflayer mutates these offer objects in place when the server
        // clears the GUI after enchanting. Preserve the accepted requirement.
        const requiredLevel = offer.level;
        need(requiredLevel>0 && b.experience.level>=requiredLevel,'INSUFFICIENT_LEVEL',`未达到附魔选项的显示等级要求（当前经验 ${b.experience.level}，选项要求 ${requiredLevel}）`);
        const enchanted = await w.enchant(a.choice); c.check();
        need(enchanted && extractItemEnchants(enchanted, b.registry).length>0,'ENCHANTMENT_UNCONFIRMED','没有读到实际附魔');
        await w.takeTargetItem(); c.check();
        need(matchingAmount(b,enchanted)>=1,'INVENTORY_MISMATCH','没有在背包中找到附魔后的物品');
        return { evidence:'client_item_enchantments', item:itemDetails(enchanted, b.registry), requiredLevel, levelCost:a.choice+1 };
      });
    }
    case 'anvil': {
      const block = h.block(a.position); need(['anvil','chipped_anvil','damaged_anvil'].includes(block.name),'NOT_ANVIL','目标不是铁砧');
      const target = resolveSlot(b,a.target), second = a.second ? resolveSlot(b,a.second) : null;
      need(Boolean(second) || Boolean(a.rename),'INVALID_OPERATION','没有第二物品时必须指定重命名');
      need(!second || second.slot!==target.slot,'INVALID_OPERATION','两个输入不能是同一槽');
      need(!a.rename || a.rename.length<=50,'INVALID_OPERATION','铁砧重命名长度不能超过 50 个字符');
      need(!b.currentWindow,'WINDOW_BUSY','请先关闭已有窗口');
      const client = (b as unknown as {
        _client?: {
          on?: (event: string, listener: (packet: any) => void) => void;
          removeListener?: (event: string, listener: (packet: any) => void) => void;
          write?: (name: string, params: unknown) => void;
          writeChannel?: (channel: string, data: string) => void;
        };
      })._client;
      return withWindow(b,c,async()=>await b.openBlock(block) as NonNullable<Bot['currentWindow']> & WindowLike,async w=> {
        need(/minecraft:(?:chipped_|damaged_)?anvil/.test(String(w.type)) && w.inventoryStart>=3,'WINDOW_MISMATCH','打开的窗口不是标准铁砧窗口');
        need(!w.selectedItem,'CURSOR_OCCUPIED','鼠标游标持有物品');
        let serverXpCost: number | null = null;
        const onProperty = (packet: { windowId?: number; property?: number; value?: number }) => {
          if (packet?.windowId === w.id && packet.property === 0 && typeof packet.value === 'number' && packet.value >= 0) {
            serverXpCost = packet.value;
          }
        };
        client?.on?.('craft_progress_bar', onProperty);
        try {
          const currentTarget = windowItem(b, target);
          await b.moveSlotItem(currentTarget.slot, 0); c.check();
          if (second) {
            const currentSecond = windowItem(b, second);
            await b.moveSlotItem(currentSecond.slot, 1); c.check();
          }
          if (a.rename !== undefined) {
            if (b.supportFeature?.('useMCItemName')) client?.writeChannel?.('MC|ItemName', a.rename);
            else client?.write?.('name_item', { name: a.rename });
          }
          const renameExpected = a.rename;
          const outputReady = () => {
            const out = w.slots[2];
            if (!out) return false;
            if (!renameExpected) return true;
            const custom = itemDetails(out, b.registry)?.customName;
            return JSON.stringify(custom ?? '').includes(renameExpected);
          };
          const offerDeadline = Date.now() + 1500;
          await observeUntil(c, () => outputReady() || Date.now() >= offerDeadline, undefined, 40);
          c.check();
          const expectedOutput = w.slots[2];
          need(expectedOutput && outputReady(), 'INVALID_OPERATION', '铁砧服务端未生成有效产物（请确认第一槽为目标装备、第二槽为附魔书/修复材料，且附魔可兼容）');
          if (serverXpCost === null && client?.on) {
            const costDeadline = Date.now() + 200;
            await observeUntil(c, () => serverXpCost !== null || Date.now() >= costDeadline, undefined, 25);
            c.check();
          }
          const isCreative = b.game?.gameMode === 'creative';
          if (serverXpCost !== null) {
            need(isCreative || serverXpCost < 40, 'TOO_EXPENSIVE', `铁砧操作过于昂贵（需要 ${serverXpCost} 级经验）`);
            need(serverXpCost <= a.maxLevelCost, 'BUDGET_EXCEEDED', `铁砧等级消耗 ${serverXpCost} 超过预算 ${a.maxLevelCost}`);
            need(isCreative || (b.experience?.level ?? 0) >= serverXpCost, 'INSUFFICIENT_LEVEL', `经验等级不足（当前 ${b.experience?.level ?? 0}，需要 ${serverXpCost}）`);
          }
          const beforeOutputCount = matchingAmount(b, expectedOutput);
          await b.putAway(2); c.check();
          const takeDeadline = Date.now() + 500;
          await observeUntil(c, () => (!w.slots[2] && matchingAmount(b, expectedOutput) >= beforeOutputCount + expectedOutput.count) || Date.now() >= takeDeadline, undefined, 25);
          c.check();
          need(!w.slots[2] && matchingAmount(b, expectedOutput) >= beforeOutputCount + expectedOutput.count, 'INVENTORY_MISMATCH', '铁砧产物未能放入背包或数量不符');
          return {
            evidence: 'client_anvil_output',
            item: itemDetails(expectedOutput, b.registry),
            enchants: extractItemEnchants(expectedOutput, b.registry),
            levelCost: serverXpCost,
            exactComponentsConfirmed: true,
          };
        } finally {
          client?.removeListener?.('craft_progress_bar', onProperty);
        }
      });
    }
    case 'fish_once': {
      need(b.heldItem?.name==='fishing_rod','MISSING_FISHING_ROD','请先装备鱼竿并看向水面');
      const before = new Map(inventory(b).map(i=>[i.name,amount(b,i.name)]));
      let completed = false;
      // Fishing has no public cancel method. Reel in on abort, then retain the lease until its native task settles.
      c.cleanup(()=> { if (!completed) b.activateItem(); });
      await b.fish(); completed = true; c.check();
      const names = [...new Set(inventory(b).map(i=>i.name))];
      return { evidence:'native_fishing_cycle_completed', observedGains:names.map(name=>({name,count:amount(b,name)-(before.get(name) ?? 0)})).filter(i=>i.count>0), catchCollectedConfirmed:false };
    }
    case 'mount': {
      const entity = h.entity(a.entityId); h.near(entity.position,3);
      need(allowVehicle(entity.name),'UNSUPPORTED','仅封装普通船/竹筏，其他载具需要专用控制器');
      need(!b.vehicle,'ALREADY_MOUNTED','当前已乘坐载具');
      await until(c,b,['mount','physicsTick'],()=>b.vehicle?.id===entity.id,()=>b.mount(entity));
      return { evidence:'client_vehicle_relation', vehicleId:entity.id, driverSeatConfirmed:false };
    }
    case 'vehicle_control': {
      const vehicle = b.vehicle; need(vehicle && allowVehicle(vehicle.name),'UNSUPPORTED','仅封装已乘坐普通船/竹筏的水平输入');
      const drive = () => { need(b.vehicle?.id===vehicle.id,'VEHICLE_LOST','乘坐关系已改变'); b.moveVehicle(a.left,a.forward); };
      // Mineflayer stops its player physics loop on mount. Poll the vehicle
      // relation and keep sending input instead of waiting for physicsTick.
      c.cleanup(()=>b.moveVehicle(0,0));
      const startedAt = Date.now();
      let elapsed = 0;
      await observeUntil(c,()=>{ drive(); return ++elapsed>=a.ticks; });
      return { evidence:'client_vehicle_input_duration', ticks:elapsed, durationMs:Date.now()-startedAt,
        position:plain(b.entity.position), routeComplete:false };
    }
    case 'dismount': {
      const vehicle = b.vehicle; need(vehicle,'NOT_MOUNTED','当前没有乘坐载具');
      // 1.21.6's native branch sends jump:true; do not pretend this is a verified dismount.
      need(!b.supportFeature('newPlayerInputPacket'),'UNSUPPORTED','当前 Mineflayer 新输入包分支的下乘语义未验证');
      // Before 1.21.2 the vanilla rider holds sneak and sends steer_vehicle
      // every tick; bit 0x02 is the shift key, not a one-shot dismount command.
      // Mineflayer 4.39.0 sends that bit only once and ignores passenger lists
      // that no longer contain the bot, so supply both pieces locally.
      const client = b._client;
      const sendSneak = () => client.write('steer_vehicle',{sideways:0,forward:0,jump:0x02});
      const onPassengers = (packet: {entityId:number;passengers:number[]}) => {
        if (packet.entityId!==vehicle.id || packet.passengers.includes(b.entity.id) || b.vehicle?.id!==vehicle.id) return;
        const index = vehicle.passengers.indexOf(b.entity);
        if (index>=0) vehicle.passengers.splice(index,1);
        (b.entity as unknown as {vehicle:Bot['entity'] | null}).vehicle = null;
        b.vehicle = null; b.emit('dismount',vehicle);
      };
      client.on('set_passengers',onPassengers);
      c.cleanup(()=>{
        client.removeListener('set_passengers',onPassengers);
        if (b.vehicle?.id===vehicle.id) client.write('steer_vehicle',{sideways:0,forward:0,jump:0});
      });
      const deadline = Date.now()+5_000;
      await observeUntil(c,()=>{
        if (!b.vehicle) return true;
        if (Date.now()>=deadline) throw new ActionError('DISMOUNT_UNCONFIRMED','持续发送潜行输入后仍未观测到下乘关系解除');
        sendSneak(); return false;
      });
      return { evidence:'client_vehicle_relation', dismounted:true, safeLandingConfirmed:false };
    }
    case 'say': {
      need(!/[\r\n\u0000-\u001f]/u.test(a.message) && !/^[\/!{[]/.test(a.message) && !/[{}]|\b(?:bot\.|execute\s*\(|attack_once|container_transfer|navigation\.goto)/i.test(a.message),'INVALID_CHAT','聊天仅允许自然语言，不接受命令、工具 JSON 或调用代码');
      b.chat(a.message); return { evidence:'chat_sent', deliveredConfirmed:false };
    }
    default: throw new ActionError('UNSUPPORTED',`没有实现动作 ${a.type}`);
  }
}
