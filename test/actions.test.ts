import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import type { Bot } from 'mineflayer';
import { MinecraftActions } from '../src/actions.js';
const require=createRequire(import.meta.url);
const fromMineflayer=createRequire(require.resolve('mineflayer'));
const registry=fromMineflayer('prismarine-registry')('1.21.4');
const tick=()=>new Promise<void>(r=>setImmediate(r));
function fixture() {
  const bot=Object.assign(new EventEmitter(), {
    registry,health:20,food:20,entity:{id:0,position:new Vec3(0,0,0),height:1.62},entities:{} as Record<number,unknown>,
    inventory:{items:()=>[],slots:[] as Array<{name:string;count:number}>},game:{dimension:'overworld'},currentWindow:null,
    pathfinder:{setMovements:()=>{},setGoal:()=>{},goto:async()=>{}},
    clearControlStates:()=>{},setControlState:()=>{},lookAt:async()=>{},blockAt:(_p:Vec3):any=>null,
    canDigBlock:()=>true,stopDigging:()=>{},dig:async()=>{},attack:()=>{},openContainer:async(_block:unknown):Promise<any>=>null
  });
  const actions=new MinecraftActions(bot as unknown as Bot);
  return {bot,actions};
}
test('move clears input on completion and death interrupts it',async()=>{
  const {bot,actions}=fixture();let cleared=0;bot.clearControlStates=()=>{cleared++;};
  assert.equal((await actions.execute({type:'move',controls:['forward'],durationMs:1})).status,'succeeded');
  const pending=actions.execute({type:'move',controls:['forward'],durationMs:1000});await tick();bot.emit('death');
  assert.equal((await pending).status,'cancelled');assert.equal(cleared,2);
  assert.equal((await actions.execute({type:'wait',durationMs:1})).status,'not_ready');actions.dispose();
});
test('cancel during turn never starts digging afterwards',async()=>{
  const {bot,actions}=fixture();let release!:()=>void,dug=false;
  bot.blockAt=()=>({position:new Vec3(0,0,1),stateId:1,diggable:true});
  bot.lookAt=()=>new Promise<void>(r=>{release=r;});bot.dig=async()=>{dug=true;};
  const pending=actions.execute({type:'dig',position:{x:0,y:0,z:1}});await tick();actions.stop();
  assert.equal((await pending).status,'cancelled');release();await tick();assert.equal(dug,false);actions.dispose();
});
test('successful dig records delayed automatic pickup within the bounded observation window',async()=>{
  const {bot,actions}=fixture();let broken=false;
  bot.blockAt=()=>broken?{position:new Vec3(0,0,1),stateId:0,name:'air',diggable:true}
    :{position:new Vec3(0,0,1),stateId:1,name:'stone',diggable:true};
  bot.dig=async()=>{broken=true;setTimeout(()=>{bot.inventory.slots.push({name:'cobblestone',count:2});},700);};
  const result=await actions.execute({type:'dig',position:{x:0,y:0,z:1}});
  assert.equal(result.status,'succeeded');assert.equal((result.data as any).dropsCollected,false);
  assert.deepEqual((result.data as any).collection,{source:'dig',items:{cobblestone:2}});
  assert.ok((result.data as any).inventoryObservedAfterMs>=700);
  assert.ok((result.data as any).inventoryObservedAfterMs<1200);actions.dispose();
});
test('dig without observed pickup stops at the observation limit and reports no collection gain',async()=>{
  const {bot,actions}=fixture();let broken=false;
  bot.blockAt=()=>broken?{position:new Vec3(0,0,1),stateId:0,name:'air',diggable:true}
    :{position:new Vec3(0,0,1),stateId:1,name:'stone',diggable:true};
  bot.dig=async()=>{broken=true;};
  const result=await actions.execute({type:'dig',position:{x:0,y:0,z:1}});
  assert.equal(result.status,'succeeded');
  assert.deepEqual((result.data as any).collection,{source:'dig',items:{}});
  assert.ok((result.data as any).inventoryObservedAfterMs>=1500);
  assert.ok((result.data as any).inventoryObservedAfterMs<1900);actions.dispose();
});
test('cancel during post-dig observation does not report collection success',async()=>{
  const {bot,actions}=fixture();let broken=false;
  bot.blockAt=()=>broken?{position:new Vec3(0,0,1),stateId:0,name:'air',diggable:true}
    :{position:new Vec3(0,0,1),stateId:1,name:'stone',diggable:true};
  bot.dig=async()=>{broken=true;bot.inventory.slots.push({name:'cobblestone',count:1});};
  const pending=actions.execute({type:'dig',position:{x:0,y:0,z:1}});await tick();actions.stop();
  const result=await pending;assert.equal(result.status,'cancelled');assert.equal(result.data,undefined);actions.dispose();
});
test('unloaded blocks fail without digging',async()=>{
  const {bot,actions}=fixture();bot.dig=async()=>assert.fail('must not dig');
  assert.equal((await actions.execute({type:'dig',position:{x:0,y:0,z:1}})).error?.code,'UNLOADED_BLOCK');actions.dispose();
});
test('late container open is closed after cancellation without transferring',async()=>{
  const {bot,actions}=fixture();let release!:(window:unknown)=>void,closed=0;
  bot.blockAt=()=>({position:new Vec3(0,0,1)});
  bot.openContainer=()=>new Promise(r=>{release=r;});
  const pending=actions.execute({type:'container_transfer',position:{x:0,y:0,z:1},direction:'withdraw',item:'dirt',count:1});
  await tick();actions.stop();assert.equal((await pending).status,'cancelled');
  const window={close:()=>{closed++;},withdraw:async()=>assert.fail('must not transfer')};
  Object.assign(bot,{currentWindow:window});release(window);await tick();assert.equal(closed,1);actions.dispose();
});
test('attack result reports sent, never claims damage or kill',async()=>{
  const {bot,actions}=fixture();let hits=0;bot.attack=()=>{hits++;};
  bot.entities[5]={id:5,isValid:true,position:new Vec3(1,0,0)};
  const r=await actions.execute({type:'attack_once',entityId:5});
  assert.deepEqual(r.data,{evidence:'attack_sent',damageConfirmed:false});assert.equal(hits,1);actions.dispose();
});
test('navigate accepts the same arrival nodes as the pathfinder',async()=>{
  const {bot,actions}=fixture();
  // Standing on a snow layer: the floored feet node is one block below the
  // destination and 2.24 blocks away, but the node above it is in range.
  // Pathfinder reports goal_reached for either node, so the postcondition
  // must not reject the arrival afterwards.
  bot.entity.position=new Vec3(0,63,2);
  const reached=await actions.execute({type:'navigate',position:{x:2,y:64,z:2},range:2});
  assert.equal(reached.status,'succeeded');
  // Outside both nodes after walking: this is a real miss, not a postcondition artefact.
  bot.pathfinder.goto=async()=>{bot.entity.position=new Vec3(2,63,3);};
  const missed=await actions.execute({type:'navigate',position:{x:3,y:64,z:0},range:2});
  assert.equal(missed.status,'failed');
  assert.equal(missed.error?.code,'GOAL_NOT_REACHED');
  actions.dispose();
});
test('follow stops when target disappears',async()=>{
  const {bot,actions}=fixture();let stopped=false;
  bot.entities[5]={id:5,isValid:true,position:new Vec3(1,0,0)};
  bot.pathfinder.setGoal=(goal?:unknown)=>{if(goal===null)stopped=true;};
  const p=actions.execute({type:'follow',entityId:5,durationMs:1000});await tick();delete bot.entities[5];
  assert.equal((await p).error?.code,'ENTITY_NOT_FOUND');assert.equal(stopped,true);actions.dispose();
});
test('actions constructed synchronously on spawn before update_health arrives stay ready while still clearing on death',async()=>{
  const {bot,actions:initial}=fixture();
  initial.dispose();
  (bot as any).version='1.21.1';
  delete (bot as any).health;
  const actions=new MinecraftActions(bot as unknown as Bot);
  try {
    const snap=actions.query({type:'snapshot'});
    assert.equal(snap.status,'succeeded');
    assert.equal((snap.data as any).version,'1.21.1');
    bot.emit('death');
    assert.equal(actions.query({type:'snapshot'}).status,'not_ready');
    bot.health=20;
    bot.emit('respawn');
    assert.equal(actions.query({type:'snapshot'}).status,'succeeded');
    // Same-dimension respawn where only health>0 arrives without spawn/respawn must also recover,
    // while end/kicked permanently mark the runtime disconnected.
    bot.emit('death');
    assert.equal(actions.query({type:'snapshot'}).status,'not_ready');
    bot.health=20;
    bot.emit('health');
    assert.equal(actions.query({type:'snapshot'}).status,'succeeded');
    bot.emit('end');
    assert.equal(actions.query({type:'snapshot'}).status,'not_ready');
    bot.health=20;
    bot.emit('health');
    bot.emit('respawn');
    assert.equal(actions.query({type:'snapshot'}).status,'not_ready');
  } finally {
    actions.dispose();
  }
});
