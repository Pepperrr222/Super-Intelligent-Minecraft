import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { fixture, makeItem, tick } from './fixtures.js';
import { createCompanionSkills, companionSkillSchema, companionSkillBudget, companionSkillCatalog } from '../src/companion-skills.js';
import { ActionController } from '../src/controller.js';
import { CompanionRuntime } from '../src/runtime.js';
import { AgentLoop } from '../src/agent-loop.js';
import { brainPromptManifest } from '../src/agent-brain.js';
import { createSkillContext, SkillRunError } from '../src/skill-runtime.js';
import { ActionError } from '../src/executor.js';
import { MemoryAgentStore } from '../src/agent-store.js';
import { availableOperations } from '../src/basic-operations.js';

function world() {
  const f=fixture('1.21.1');f.bot.whisper=()=>{};
  f.bot.entities[1]={id:1,name:'player',username:'alice',position:new Vec3(5,0,0)};
  f.bot.entities[2]={id:2,name:'item',position:new Vec3(2,0,0),getDroppedItem:()=>({name:'dirt',count:1})};
  f.bot.entities[3]={id:3,name:'item',position:new Vec3(4,0,0),getDroppedItem:()=>({name:'dirt',count:1})};
  let moves=0;
  f.bot.pathfinder.goto=async(goal:any)=>{
    moves++;f.bot.entity.position=new Vec3(goal.x,goal.y,goal.z);
    for(const [id,entity] of Object.entries(f.bot.entities) as Array<[string,any]>)if(entity.name==='item'&&entity.position.distanceTo(f.bot.entity.position)<1) {
      f.slots[9]=makeItem('dirt',(f.slots[9]?.count??0)+1);delete f.bot.entities[id];
    }
  };
  return {...f,moves:()=>moves};
}
function execute(f:ReturnType<typeof world>,input:unknown,deadline=Date.now()+5000) {
  const skill=companionSkillSchema.parse(input),controller=new ActionController(f.actions,createCompanionSkills());
  return {controller,result:controller.execute({taskId:'test',planRevision:1,deadline,
    step:{id:'skill',actions:[],skill,operationPolicy:{allowed:availableOperations('1.21.1'),maxActions:companionSkillBudget(skill)}}})};
}

test('collect_items approaches multiple live drops and verifies added inventory without model calls',async()=>{
  const f=world();f.slots[9]=makeItem('dirt',3);
  try {
    const result=await execute(f,{id:'collect_items',params:{item:'dirt',count:2,mode:'additional',maxTargets:2}}).result;
    assert.equal(result.status,'ok');assert.equal(f.moves(),2);assert.equal(f.slots[9]?.count,5);
    assert.equal(result.partialEffects.length,4);assert.equal((result.data as any).output.gained,2);
    assert.notEqual(result.evidence,'step_verified');
  }finally{f.actions.dispose();}
});
test('collect_items total mode does nothing when inventory already meets the target',async()=>{
  const f=world();f.slots[9]=makeItem('dirt',3);
  try {const result=await execute(f,{id:'collect_items',params:{item:'dirt',count:2,mode:'total'}}).result;
    assert.equal(result.status,'ok');assert.equal(f.moves(),0);assert.equal(result.partialEffects.length,0);
  }finally{f.actions.dispose();}
});
test('collect_items uses an adjacent pickup radius instead of an exact entity-position goal',async()=>{
  const f=world();let ranges:number[]=[];
  f.bot.pathfinder.goto=async(goal:any)=>{
    ranges.push(goal.rangeSq);
    f.bot.entity.position=new Vec3(goal.x,goal.y,goal.z);
    for(const [id,entity] of Object.entries(f.bot.entities) as Array<[string,any]>)if(entity.name==='item'&&entity.position.distanceTo(f.bot.entity.position)<1) {
      f.slots[9]=makeItem('dirt',(f.slots[9]?.count??0)+1);delete f.bot.entities[id];
    }
  };
  try{const result=await execute(f,{id:'collect_items',params:{item:'dirt',count:1,maxTargets:1}}).result;
    assert.equal(result.status,'ok');assert.deepEqual(ranges,[1]);
  }finally{f.actions.dispose();}
});
test('collect_items stops when navigation produces no pickup instead of repeating it',async()=>{
  const f=world();let moves=0;f.bot.pathfinder.goto=async(goal:any)=>{moves++;f.bot.entity.position=new Vec3(goal.x,goal.y,goal.z);};
  try{const result=await execute(f,{id:'collect_items',params:{item:'dirt',count:2}}).result;
    assert.equal(result.status,'blocked');assert.equal(result.error?.code,'PICKUP_NOT_OBSERVED');assert.equal(moves,1);
  }finally{f.actions.dispose();}
});
test('unreachable pickup fails once and preserves native failure evidence',async()=>{
  const f=world();let attempts=0;f.bot.pathfinder.goto=async()=>{attempts++;throw new Error('NoPath');};
  try{const result=await execute(f,{id:'collect_items',params:{item:'dirt',count:2}}).result;
    assert.equal(result.status,'error');assert.equal(attempts,1);assert.equal(result.partialEffects[0].status,'failed');
  }finally{f.actions.dispose();}
});
test('cancelled skill cannot release native navigation or execute its following wait',async()=>{
  const f=world();let release!:()=>void;f.bot.pathfinder.goto=()=>new Promise<void>(r=>release=r);
  const {controller,result}=execute(f,{id:'collect_items',params:{item:'dirt',count:2}});
  try{await tick();controller.stop();const cancelled=await result;assert.equal(cancelled.status,'cancelled');
    assert.equal(controller.busy,true);assert.equal(cancelled.partialEffects.length,1);release();await tick();assert.equal(controller.busy,false);
  }finally{release?.();f.actions.dispose();}
});
test('approach_player rechecks a moving player and missing players fail before writes',async()=>{
  const f=world();
  try{const success=await execute(f,{id:'approach_player',params:{player:'alice',distance:2}}).result;
    assert.equal(success.status,'ok');assert.ok((success.data as any).output.distance<=2);
    delete f.bot.entities[1];const missing=await execute(f,{id:'approach_player',params:{player:'alice'}}).result;
    assert.equal(missing.error?.code,'PLAYER_NOT_OBSERVED');assert.equal(missing.partialEffects.length,0);
  }finally{f.actions.dispose();}
});
test('approach_player observes a player 24 blocks above and continues a second segment after partial ascent',async()=>{
  const f=world();
  f.bot.entity.position=new Vec3(0,40,0);
  f.bot.entities[1]={id:1,name:'player',username:'alice',position:new Vec3(0,64,0)};
  let calls=0;
  (f.actions as any).navigator={
    navigateTo:async()=>{
      calls++;
      if(calls===1){
        f.bot.entity.position=new Vec3(0,52,0);
        throw new ActionError('ASCENT_BLOCKED','partial ascent');
      }
      f.bot.entity.position=new Vec3(0,63,0);
      return {evidence:'client_position_near_target',position:{x:0,y:63,z:0}};
    },
    followEntity:async()=>({evidence:'follow_interval_elapsed'}),
    stop:()=>{},
  };
  try{
    const result=await execute(f,{id:'approach_player',params:{player:'alice',distance:3}},Date.now()+60_000).result;
    assert.equal(result.status,'ok');
    assert.equal(calls,2);
    assert.ok((result.data as any).output.distance<=3);
  }finally{f.actions.dispose();}
});
test('follow_player_for ends a bounded interval without claiming continuous proximity',async()=>{
  const f=world();let cleared=0;f.bot.pathfinder.setGoal=(goal:unknown)=>{if(goal===null)cleared++;};
  try{const result=await execute(f,{id:'follow_player_for',params:{player:'alice',distance:2,durationMs:100}}).result;
    assert.equal(result.status,'ok');assert.equal(cleared,1);assert.equal((result.data as any).output.continuousDistanceConfirmed,false);
  }finally{f.actions.dispose();}
});
test('operation policy rejects raw native bypass and excess writes before touching the port',async()=>{
  let calls=0;const ctx=createSkillContext({query:()=>({status:'succeeded'}),busy:false,stop:()=>{},execute:async()=>{
    calls++;return {id:'x',type:'wait',status:'succeeded',startedAt:0,finishedAt:1};
  }},{signal:new AbortController().signal,operationPolicy:{allowed:['wait'],maxActions:1}});
  await assert.rejects(ctx.execute({type:'wait',durationMs:1}), (e:unknown)=>e instanceof SkillRunError&&e.code==='SKILL_OPERATION_FORBIDDEN');
  await ctx.execute({type:'operate',operation:{type:'wait',durationMs:1}});
  await assert.rejects(ctx.execute({type:'operate',operation:{type:'wait',durationMs:1}}),/额度/);assert.equal(calls,1);
});

test('V2 exposes skill catalog, persists intent and collects two drops with one skill decision',async()=>{
  const f=world();f.actions.dispose();let calls=0;const store=new MemoryAgentStore(),intents:any[]=[];
  const save=store.save.bind(store);store.save=s=>{if(s.goal?.pendingBatch?.skill)intents.push(structuredClone(s.goal.pendingBatch));save(s);};
  const runtime=new CompanionRuntime(f.bot,{owners:['alice'],agent:{store,subscribeWorld:()=>()=>{},approvedPromptHash:brainPromptManifest().hash},llm:{complete:async req=>{
    calls++;const p=JSON.parse(req.user);
    if(p.trigger==='player_message')return JSON.stringify({kind:'goal',mode:'new',objective:'背包有两个泥土',
      criteria:[{id:'dirt',text:'背包有两个泥土',checks:[{kind:'inventory_at_least',item:'dirt',count:2}]}],assumptions:[]});
    assert.equal(p.skills.find((s:any)=>s.id==='collect_items').available,true);
    if(calls===2)return JSON.stringify({kind:'skill',purpose:'拾取两处泥土',invocation:{id:'collect_items',params:{item:'dirt',count:2,mode:'total',maxTargets:2}}});
    return JSON.stringify({kind:'finish',assessment:{verdicts:[{criterionId:'dirt',verdict:'met',evidenceIds:[p.freshEvidenceId],explanation:'当前数量达到2'}],omittedRequirements:[],summary:'拾取完成'}});
  }}});
  try{assert.ok(runtime.interaction instanceof AgentLoop);await runtime.interaction.handle({id:'skill',text:'拿两个泥土',player:'alice',receivedAt:Date.now()});await (runtime.interaction as AgentLoop).whenIdle();
    assert.equal(calls,3);assert.equal(f.moves(),2);assert.equal(runtime.interaction.snapshot.goal?.status,'completed');
    assert.equal(runtime.scheduler.list()[0].stepResults?.[0].partialEffects.length,4);
    assert.ok(intents.some(p=>p.skill.id==='collect_items'&&p.reservedActions===4));assert.equal(runtime.interaction.snapshot.goal?.pendingBatch,undefined);
  }finally{runtime.stop();}
});
test('skill catalog honors game version and capability constraints',()=>{
  const registry=createCompanionSkills();
  assert.ok(companionSkillCatalog(registry,'1.21.6').every(c=>!c.available));
  assert.ok(companionSkillCatalog(registry,'1.21.1',['observe']).every(c=>!c.available));
  assert.equal(companionSkillCatalog(registry,'1.21.1',['observe','navigate']).find(c=>c.id==='approach_player')?.available,true);
});

test('varying empty search parameters cannot reset the no-progress bound',async()=>{
  const f=world();f.actions.dispose();let calls=0;
  const runtime=new CompanionRuntime(f.bot,{owners:['alice'],agent:{maxCalls:24,approvedPromptHash:brainPromptManifest().hash},llm:{complete:async()=>{
    calls++;return JSON.stringify(calls===1?{kind:'goal',mode:'new',objective:'寻找木头',criteria:[{id:'wood',text:'找到树',unverifiable:true}],assumptions:[]}
      :{kind:'query',query:{type:'find_blocks',names:['spruce_log'],radius:Math.min(32,calls+1),limit:Math.min(32,calls)}});
  }}});
  try{await runtime.interaction.handle({id:'empty-search',text:'寻找木头',player:'alice',receivedAt:Date.now()});
    await (runtime.interaction as AgentLoop).whenIdle();const state=(runtime.interaction as AgentLoop).snapshot;
    assert.equal(state.goal?.status,'paused');assert.ok(calls<=8);assert.ok(state.goal!.budget.calls>0);
    assert.ok(state.events.some(e=>(e.data as any)?.code==='EMPTY_SEARCH'));assert.equal(f.moves(),0);
  }finally{runtime.stop();}
});


test('V2 refuses a skill whose worst-case write reservation exceeds remaining budget',async()=>{
  const f=world();f.actions.dispose();let calls=0;
  const runtime=new CompanionRuntime(f.bot,{owners:['alice'],agent:{maxOperations:1,approvedPromptHash:brainPromptManifest().hash},llm:{complete:async()=>{
    calls++;return JSON.stringify(calls===1?{kind:'goal',mode:'new',objective:'拿泥土',criteria:[{id:'dirt',text:'一个泥土',unverifiable:true}],assumptions:[]}
      :{kind:'skill',purpose:'拾取',invocation:{id:'collect_items',params:{item:'dirt',count:1,maxTargets:1}}});
  }}});
  try{await runtime.interaction.handle({id:'budget',text:'拿泥土',player:'alice',receivedAt:Date.now()});await (runtime.interaction as AgentLoop).whenIdle();
    assert.equal((runtime.interaction as AgentLoop).snapshot.goal?.status,'paused');assert.equal(f.moves(),0);assert.equal(runtime.scheduler.list().length,0);
    assert.equal((runtime.interaction as AgentLoop).snapshot.goal?.budget.operations,1);
  }finally{runtime.stop();}
});

test('V2 refunds unused reserved skill actions when a skill finishes or blocks using fewer actions',async()=>{
  const f=world();f.actions.dispose();let calls=0;
  // Remove all drops so collect_items (maxTargets:4 -> reservedActions=8) blocks with 0 executed native actions.
  delete f.bot.entities[2];delete f.bot.entities[3];
  const runtime=new CompanionRuntime(f.bot,{owners:['alice'],agent:{maxOperations:20,approvedPromptHash:brainPromptManifest().hash},llm:{complete:async()=>{
    calls++;
    if(calls===1) return JSON.stringify({kind:'goal',mode:'new',objective:'捡泥土',criteria:[{id:'dirt',text:'拿泥土',unverifiable:true}],assumptions:[]});
    if(calls===2) return JSON.stringify({kind:'skill',purpose:'尝试拾取',invocation:{id:'collect_items',params:{item:'dirt',count:2,maxTargets:4}}});
    return JSON.stringify({kind:'blocked',reason:'地上没有掉落物'});
  }}});
  try{
    await runtime.interaction.handle({id:'refund',text:'捡泥土',player:'alice',receivedAt:Date.now()});
    await (runtime.interaction as AgentLoop).whenIdle();
    assert.equal((runtime.interaction as AgentLoop).snapshot.goal?.budget.operations,20,'all 8 unused reserved actions must be refunded');
  }finally{runtime.stop();}
});

test('recovery preserves pending additional pickup and refuses to replay it before reconciliation',async()=>{
  const store=new MemoryAgentStore(),f=world();f.actions.dispose();let calls=0;
  const first=new CompanionRuntime(f.bot,{owners:['alice'],agent:{store,subscribeWorld:()=>()=>{},approvedPromptHash:brainPromptManifest().hash},llm:{complete:async()=>JSON.stringify(++calls===1
    ?{kind:'goal',mode:'new',objective:'再拿一个泥土',criteria:[{id:'dirt',text:'再拿一个泥土',unverifiable:true}],assumptions:[]}
    :{kind:'blocked',reason:'准备恢复场景'})}});
  await first.interaction.handle({id:'seed',text:'再拿一个泥土',player:'alice',receivedAt:Date.now()});await (first.interaction as AgentLoop).whenIdle();first.stop();await (first.interaction as AgentLoop).whenIdle();
  const state=store.load();state.goal!.status='active';state.goal!.pendingBatch={id:'uncertain-skill',revision:1,operations:[],reservedActions:2,
    skill:companionSkillSchema.parse({id:'collect_items',params:{item:'dirt',count:1,mode:'additional',maxTargets:1}})};store.save(state);
  const recovered=world();recovered.actions.dispose();let decisions=0;
  const runtime=new CompanionRuntime(recovered.bot,{owners:['alice'],agent:{store,subscribeWorld:()=>()=>{},approvedPromptHash:brainPromptManifest().hash},llm:{complete:async req=>{
    const context=JSON.parse(req.user);assert.equal(context.goal.pendingBatch.skill.id,'collect_items');
    return JSON.stringify(++decisions===1?{kind:'skill',purpose:'尝试重放',invocation:state.goal!.pendingBatch!.skill}
      :{kind:'blocked',reason:'需要先核对已有副作用'});
  }}});
  try{runtime.interaction.start();await (runtime.interaction as AgentLoop).whenIdle();assert.equal(recovered.moves(),0);assert.equal(runtime.scheduler.list().length,0);
    assert.equal((runtime.interaction as AgentLoop).snapshot.goal?.pendingBatch?.id,'uncertain-skill');
    assert.ok((runtime.interaction as AgentLoop).snapshot.events.some(e=>(e.data as any)?.code==='PENDING_BATCH'));
  }finally{runtime.stop();}
});
