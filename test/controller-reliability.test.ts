import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { fixture, makeItem, tick } from './fixtures.js';
import { ActionController } from '../src/controller.js';
import { ActionError } from '../src/executor.js';
import { SkillRegistry } from '../src/skill-runtime.js';
import { AgentLoop } from '../src/agent-loop.js';
import { TaskScheduler } from '../src/scheduler.js';
import { MemoryAgentStore } from '../src/agent-store.js';
import { verifyGoalCheck, type GoalCheck } from '../src/goal-verification.js';

test('live controller deadline remains timeout while native lease stays held', async () => {
  const f = fixture('1.21.1'); let release!: () => void;
  f.slots[9] = makeItem('stone');
  f.bot.equip = () => new Promise<void>(resolve => { release = resolve; });
  const controller = new ActionController(f.actions);
  try {
    const pending = controller.execute({ taskId:'timeout', planRevision:1, deadline:Date.now()+50,
      step:{id:'equip',actions:[{type:'equip',item:'stone',destination:'hand'}]} });
    const result = await pending;
    assert.equal(result.status, 'timeout'); assert.equal(result.error?.code, 'TIMEOUT');
    assert.equal(result.partialEffects[0].status, 'timed_out');
    assert.equal(result.leaseState, 'held'); assert.equal(controller.busy, true);
    assert.equal((await f.actions.execute({type:'wait',durationMs:1})).status, 'busy');
    release(); await tick(); assert.equal(controller.busy, false);
  } finally {release?.(); f.actions.dispose();}
});

test('pre-aborted and in-flight external timeout retain the structured reason', async () => {
  const f = fixture('1.21.1');
  try {
    for (const alreadyAborted of [true,false]) {
      const cancel = new AbortController();
      const abort = () => cancel.abort(new ActionError('TIMEOUT','上层截止时间'));
      if (alreadyAborted) abort();
      const pending = f.actions.execute({type:'wait',durationMs:1000}, {signal:cancel.signal});
      if (!alreadyAborted) { await tick(); abort(); }
      const result = await pending;
      assert.equal(result.status,'timed_out'); assert.equal(result.error?.message,'上层截止时间');
      await tick();
    }
    const cancel = new AbortController(); cancel.abort();
    assert.equal((await f.actions.execute({type:'wait',durationMs:1},{signal:cancel.signal})).status,'cancelled');
  } finally {f.actions.dispose();}
});

test('attack without postconditions keeps request evidence, empty steps have no evidence', async () => {
  const f = fixture('1.21.1'); f.bot.entities[7] = {id:7,name:'zombie',position:f.bot.entity.position.offset(1,0,0)};
  f.bot.attack = () => {};
  const controller = new ActionController(f.actions);
  try {
    const result = await controller.execute({taskId:'attack',planRevision:1,
      step:{id:'attack',actions:[{type:'attack_once',entityId:7}],postconditions:[]}});
    assert.equal(result.status,'ok'); assert.equal(result.evidence,'request_sent');
    assert.equal((result.data as any).damageConfirmed,false);
    const empty = await controller.execute({taskId:'empty',planRevision:1,step:{id:'empty',actions:[]}});
    assert.equal(empty.evidence,undefined);
  } finally {f.actions.dispose();}
});

test('skills retain evidence strength and propagate a running deadline', async () => {
  const f = fixture('1.21.1');
  const registry = new SkillRegistry().register({id:'test.wait',description:'bounded wait',inputSchema:z.object({ms:z.number()}),
    supportedVersions:['1.21.1'],risk:'low',requiredCapabilities:[],idempotent:true,
    run:async ({ms},ctx) => {await ctx.execute({type:'wait',durationMs:ms}); return {status:'succeeded'};}});
  const controller = new ActionController(f.actions,registry);
  try {
    const command = (ms:number) => ({taskId:'skill',planRevision:1,step:{id:'wait',actions:[],skill:{id:'test.wait',params:{ms}}}});
    const success = await controller.execute(command(1));
    assert.equal(success.status,'ok'); assert.equal(success.evidence,'api_complete');
    const timeout = await controller.execute({...command(1000),deadline:Date.now()+30});
    assert.equal(timeout.status,'timeout'); assert.match(timeout.error?.code ?? '', /TIMEOUT|DEADLINE_EXCEEDED/);
  } finally {f.actions.dispose();}
});

test('known GUI targets reject generic activation before sending delayed window requests', async () => {
  const f = fixture('1.21.1'); let sent = 0;
  f.bot.activateBlock = async () => {sent++;}; f.bot.activateEntity = async () => {sent++;}; f.bot.activateEntityAt = async () => {sent++;};
  try {
    for (const name of ['chest','crafting_table','furnace','blue_shulker_box','anvil']) {
      f.bot.blockAt = (position:any) => ({name,position});
      assert.equal((await f.actions.execute({type:'activate_block',position:{x:1,y:0,z:0}})).error?.code,'WINDOW_ACTION_REQUIRED');
    }
    f.bot.entities[7] = {id:7,name:'villager',position:f.bot.entity.position.offset(1,0,0)};
    for (const action of [{type:'activate_entity',entityId:7},{type:'activate_entity_at',entityId:7,offset:{x:0,y:1,z:0}}]) {
      assert.equal((await f.actions.execute(action)).error?.code,'WINDOW_ACTION_REQUIRED');
    }
    assert.equal(sent,0);
    f.bot.blockAt = (position:any) => ({name:'oak_door',position});
    assert.equal((await f.actions.execute({type:'activate_block',position:{x:1,y:0,z:0}})).status,'succeeded');
    assert.equal(sent,1);
  } finally {f.actions.dispose();}
});

test('public close_window recovers a residual GUI and permits subsequent crafting', async () => {
  const f = fixture('1.21.1');
  try {
    const w = f.window('minecraft:generic_9x3',27);
    assert.equal((f.actions.query({type:'snapshot'}).data as any).window.open,true);
    const closed = await f.actions.execute({type:'operate',operation:{type:'close_window'}});
    assert.equal(closed.status,'succeeded'); assert.equal(w.closed,1); assert.equal(f.bot.currentWindow,null);
    assert.equal((f.actions.query({type:'snapshot'}).data as any).window.open,false);
    f.bot.recipesFor = () => [{result:{count:1},delta:[]}];
    f.bot.craft = async () => { f.slots[9] = makeItem('stick'); }; f.bot._syncWindow = async () => {};
    assert.equal((await f.actions.execute({type:'craft',item:'stick',repetitions:1})).status,'succeeded');
    const again = await f.actions.execute({type:'close_window'});
    assert.equal(again.status,'succeeded'); assert.equal((again.data as any).closed,false);
  } finally {f.actions.dispose();}
});

test('close_window cancellation cannot release a pending native close or close a replacement GUI', async () => {
  const f = fixture('1.21.1'); let release!:()=>void;
  const original = f.window('minecraft:generic_9x3',27);
  f.bot.closeWindow = async (window:any) => {await new Promise<void>(resolve=>{release=resolve;});window.close();};
  try {
    const pending = f.actions.execute({type:'close_window'}); await tick(); f.actions.stop();
    assert.equal((await pending).status,'cancelled'); assert.equal(f.actions.busy,true);
    const replacement = f.window('minecraft:generic_9x3',27);
    release(); await tick();
    assert.equal(f.actions.busy,false); assert.equal(original.closed,1);
    assert.equal(replacement.closed,0); assert.equal(f.bot.currentWindow,replacement);
  } finally {release?.();f.actions.dispose();}
});

async function assessmentScenario(checks?: GoalCheck[], count=0, unavailable=false) {
  const f = fixture('1.21.1'); if(count) f.slots[9]=makeItem('diamond',count);
  const registry = new SkillRegistry(), controller = new ActionController(f.actions,registry), scheduler = new TaskScheduler(controller,undefined,registry);
  const sent:string[]=[];let decisions=0;
  const originalQuery = f.actions.query.bind(f.actions);
  if(unavailable) f.actions.query = (input:any) => input.type==='verify' ? {status:'failed',error:'test offline'} : originalQuery(input);
  const loop = new AgentLoop({onMessage:()=>()=>{},send:(_p,text)=>{sent.push(text);}},f.actions,controller,scheduler,{
    store:new MemoryAgentStore(),model:{complete:async request=>{
      const p=JSON.parse(request.user);
      if(p.trigger==='player_message')return JSON.stringify({kind:'goal',mode:'new',objective:'背包至少10个钻石',
        criteria:[{id:'diamonds',text:'背包至少10个钻石',...(checks?{checks}:{unverifiable:true})}],assumptions:[]});
      if(decisions++)return JSON.stringify({kind:'blocked',reason:'测试结束，保留未完成状态'});
      return JSON.stringify({kind:'finish',assessment:{verdicts:[{criterionId:'diamonds',verdict:'met',
        evidenceIds:[p.freshEvidenceId],explanation:'模型错误或正确的判断均须复查'}],omittedRequirements:[],summary:'钻石目标已完成'}});
    }},
  });
  try {
    await loop.handle({id:'diamonds',player:'alice',text:'背包至少10个钻石',receivedAt:Date.now()});await loop.whenIdle();
    return {state:loop.snapshot,sent,tasks:scheduler.list()};
  } finally {loop.stop();f.actions.dispose();}
}

test('public agent loop rejects met with valid fresh empty inventory evidence', async () => {
  const {state,sent,tasks} = await assessmentScenario([{kind:'inventory_at_least',item:'diamond',count:10}]);
  assert.notEqual(state.goal?.status,'completed'); assert.equal(state.goal?.assessment?.verdicts[0].verdict,'not_met');
  assert.equal(sent.includes('钻石目标已完成'),false);assert.equal(tasks.length,0);
  const assessment = state.events.find(e=>e.kind==='assessment')?.data as any;
  assert.equal(assessment.protocolAccepted,true);assert.equal(assessment.verification[0].checks[0].value,false);
});

test('public agent loop completes when every frozen goal check actually passes', async () => {
  const {state,sent} = await assessmentScenario([{kind:'inventory_at_least',item:'diamond',count:10}],10);
  assert.equal(state.goal?.status,'completed');assert.ok(sent.includes('钻石目标已完成'));
});

test('legacy criteria and failed observations cannot silently complete', async () => {
  const legacy = await assessmentScenario();
  assert.equal(legacy.state.goal?.status,'waiting_player');assert.equal(legacy.state.goal?.assessment?.verdicts[0].verdict,'unknown');
  const failed = await assessmentScenario([{kind:'inventory_at_least',item:'diamond',count:10}],10,true);
  assert.notEqual(failed.state.goal?.status,'completed');assert.equal(failed.state.goal?.assessment?.verdicts[0].verdict,'unknown');
});

test('all checks must pass; equipment and player distance are read from current world', async () => {
  const result = await assessmentScenario([{kind:'inventory_at_least',item:'diamond',count:10},{kind:'health_at_least',health:20}],10);
  assert.equal(result.state.goal?.status,'completed');
  const incomplete = await assessmentScenario([{kind:'inventory_at_least',item:'diamond',count:10},{kind:'inventory_at_least',item:'emerald',count:1}],10);
  assert.notEqual(incomplete.state.goal?.status,'completed');
  const f=fixture('1.21.1');
  try {
    f.slots[9]=makeItem('diamond_chestplate');f.bot.heldItem=f.slots[9];
    const equipment:GoalCheck={kind:'equipment_is',destination:'torso',item:'diamond_chestplate'};
    assert.equal(verifyGoalCheck(equipment,f.actions).value,false);
    f.slots[6]=f.slots[9];assert.equal(verifyGoalCheck(equipment,f.actions).value,true);
    const near:GoalCheck={kind:'player_near',player:'alice',distance:2};
    assert.equal(verifyGoalCheck(near,f.actions).value,'unknown');
    f.bot.entities[7]={id:7,name:'player',username:'alice',position:f.bot.entity.position.offset(3,0,0)};
    assert.equal(verifyGoalCheck(near,f.actions).value,false);
    f.bot.entities[7].position=f.bot.entity.position.offset(1,0,0);assert.equal(verifyGoalCheck(near,f.actions).value,true);
    assert.equal(verifyGoalCheck({kind:'position_near',position:{x:0,y:0,z:0},dimension:'the_nether',distance:2},f.actions).value,false);
    assert.equal(verifyGoalCheck({kind:'block_is',position:{x:1,y:0,z:0},dimension:'overworld',name:'furnace'},f.actions).value,true);
    assert.equal(verifyGoalCheck({kind:'block_is',position:{x:1,y:0,z:0},dimension:'the_nether',name:'furnace'},f.actions).value,false);
    assert.equal(verifyGoalCheck(equipment,{query:()=>{throw new Error('disconnected');}}).value,'unknown');
  } finally {f.actions.dispose();}
});

test('collected_at_least is verified from program-recorded increments, not the world or model', () => {
  const check:GoalCheck={kind:'collected_at_least',item:'cobblestone',count:4};
  const noWorld={query:()=>{throw new Error('collected_at_least must not query the world');}};
  assert.equal(verifyGoalCheck(check,noWorld).value,'unknown');
  assert.equal(verifyGoalCheck(check,noWorld,{cobblestone:4}).value,true);
  assert.equal(verifyGoalCheck(check,noWorld,{cobblestone:5}).value,true);
  assert.equal(verifyGoalCheck(check,noWorld,{cobblestone:3}).value,false);
  assert.equal(verifyGoalCheck(check,noWorld,{}).value,false);
  assert.equal(verifyGoalCheck(check,noWorld,{stick:4}).value,false);
});
