import { farmersSkillSchema } from './modding/skills/farmers-delight-params.js';
import { mekanismSkillSchema } from './modding/skills/mekanism-params.js';
import { z } from 'zod';
import { inputJsonSchema } from './schema.js';
import { SkillRegistry, SkillRunError, type SkillContext, type SkillDefinition } from './skill-runtime.js';
import {
  craftItemParams,
  deliverToPlayerParams,
  exploreForResourceParams,
  fetchItemsParams,
  gatherWoodParams,
  mineBlocksParams,
  smeltItemsParams,
  storeItemsParams,
  V2_WORK_SKILL_DEFINITIONS,
} from './companion-work-skills.js';
import { combatEngageParams, v2CombatEngageSkill } from './companion-combat-skill.js';
import { createScriptSkills, runLearnedSkillParams, runScriptParams } from './script-sandbox.js';
import { MemoryLearnedSkillStore, type LearnedSkillStore } from './learned-skills.js';
import { BlueprintCatalog, blueprintManageParams, buildBlueprintParams, createBlueprintSkills } from './building/index.js';
import { performArrivalGreeting } from './companion-presence.js';

const player = z.string().trim().min(1).max(32);
const approachParams = z.object({player, distance:z.number().min(1).max(8).default(2)}).strict();
const followParams = approachParams.extend({durationMs:z.number().int().min(100).max(120_000).default(60_000)}).strict();
const pickupParams = z.object({item:z.string().min(1).max(100),count:z.number().int().min(1).max(64),
  mode:z.enum(['total','additional']).default('additional'),radius:z.number().int().min(1).max(16).default(8),
  maxTargets:z.number().int().min(1).max(8).default(4)}).strict();
export const companionSkillSchema = z.discriminatedUnion('id', [
  z.object({id:z.literal('approach_player'),params:approachParams}).strict(),
  z.object({id:z.literal('follow_player_for'),params:followParams}).strict(),
  z.object({id:z.literal('collect_items'),params:pickupParams}).strict(),
  z.object({id:z.literal('gather_wood'),params:gatherWoodParams}).strict(),
  z.object({id:z.literal('craft_item'),params:craftItemParams}).strict(),
  z.object({id:z.literal('store_items'),params:storeItemsParams}).strict(),
  z.object({id:z.literal('fetch_items'),params:fetchItemsParams}).strict(),
  z.object({id:z.literal('smelt_items'),params:smeltItemsParams}).strict(),
  z.object({id:z.literal('deliver_to_player'),params:deliverToPlayerParams}).strict(),
  z.object({id:z.literal('mine_blocks'),params:mineBlocksParams}).strict(),
  z.object({id:z.literal('explore_for_resource'),params:exploreForResourceParams}).strict(),
  z.object({id:z.literal('combat_engage'),params:combatEngageParams}).strict(),
  z.object({id:z.literal('blueprint_manage'),params:blueprintManageParams}).strict(),
  z.object({id:z.literal('build_blueprint'),params:buildBlueprintParams}).strict(),
  z.object({id:z.literal('run_script'),params:runScriptParams}).strict(),
  z.object({id:z.literal('run_learned_skill'),params:runLearnedSkillParams}).strict(),
]);
export const sessionSkillSchema = z.union([companionSkillSchema, farmersSkillSchema, mekanismSkillSchema]);
export type CompanionSkillInvocation = z.infer<typeof sessionSkillSchema>;

type Point = {x:number;y:number;z:number};
type Snapshot = {version:string;sessionId:string;dimension:string;position:Point;inventory:Array<{name:string;count:number}>;
  entities:Array<{ref:string;username?:string;position:Point}>};
const distance = (a:Point,b:Point) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
const count = (snapshot:Snapshot,item:string) => snapshot.inventory.filter(i=>i.name===item).reduce((n,i)=>n+i.count,0);
function observe(ctx:SkillContext, original?:Snapshot, radius = 16):Snapshot {
  const snapshot=ctx.query<Snapshot>({type:'snapshot',radius});
  if(snapshot.version!=='1.21.1')throw new SkillRunError('UNSUPPORTED_VERSION','伙伴技能目前仅适配 1.21.1');
  if(!snapshot.sessionId || !snapshot.dimension || !snapshot.position || !Array.isArray(snapshot.inventory))
    throw new SkillRunError('OBSERVATION_INCOMPLETE','技能所需世界状态不完整');
  if(original && (snapshot.sessionId!==original.sessionId || snapshot.dimension!==original.dimension))
    throw new SkillRunError('WORLD_CHANGED','连接或维度已改变，技能停止并保留已有结果');
  return snapshot;
}
function findPlayer(snapshot:Snapshot,name:string) {
  const found=snapshot.entities.find(e=>e.username?.toLowerCase()===name.toLowerCase());
  if(!found?.ref || !found.position)throw new SkillRunError('PLAYER_NOT_OBSERVED','当前感知范围内没有找到该玩家');
  return found;
}
const RECOVERABLE_ASCENT_CODES = new Set(['ASCENT_BLOCKED', 'PATH_BLOCKED', 'NO_PATH', 'TIMEOUT', 'TIMED_OUT']);
const common = {supportedVersions:['1.21.1'],risk:'low' as const,idempotent:false};
const approach:SkillDefinition<z.infer<typeof approachParams>> = {
  ...common,id:'approach_player',description:'靠近当前可见的指定玩家，并复查实际距离；不可达时返回失败',
  inputSchema:approachParams,requiredCapabilities:['observe','navigate'],
  async run(params,ctx) {
    ctx.check();
    const before=observe(ctx,undefined,32),target=findPlayer(before,params.player);
    const initialDist=distance(before.position,target.position);
    if(initialDist>params.distance) {
      ctx.report('正在靠近玩家',{player:params.player});
      const firstTimeoutMs=Math.abs(target.position.y-before.position.y)>=4?35_000:20_000;
      try {
        await ctx.execute(
          {type:'operate',operation:{type:'navigate',targetRef:target.ref,range:Math.max(0,params.distance-1)}},
          {timeoutMs:firstTimeoutMs},
        );
      } catch (error) {
        const code=(error as {code?:string} | null)?.code;
        if(!code || !RECOVERABLE_ASCENT_CODES.has(code))throw error;
        ctx.check();
        const mid=observe(ctx,before,32);
        const midTarget=mid.entities.find(e=>e.username?.toLowerCase()===params.player.toLowerCase());
        const climbed=mid.position.y-before.position.y>=0.8;
        const closed=midTarget?.position ? initialDist-distance(mid.position,midTarget.position)>=2 : false;
        if(!midTarget?.ref || !midTarget.position || (!climbed && !closed))throw error;
        if(distance(mid.position,midTarget.position)>params.distance) {
          ctx.report('继续爬升靠近玩家',{player:params.player,climbedY:Math.round((mid.position.y-before.position.y)*10)/10});
          await ctx.execute(
            {type:'operate',operation:{type:'navigate',targetRef:midTarget.ref,range:Math.max(0,params.distance-1)}},
            {timeoutMs:30_000},
          );
        }
      }
    }
    const after=observe(ctx,before,32),afterTarget=findPlayer(after,params.player),actual=distance(after.position,afterTarget.position);
    if(actual<=params.distance) {
      await performArrivalGreeting(ctx,afterTarget.ref,{playerKey:params.player,crouches:2});
    }
    return {status:actual<=params.distance?'succeeded':'partial',output:{player:params.player,distance:actual,requestedDistance:params.distance},
      ...(actual>params.distance?{error:{code:'PLAYER_DISTANCE_UNMET',message:'导航结束后玩家距离仍未满足要求'}}:{})};
  },
};
const follow:SkillDefinition<z.infer<typeof followParams>> = {
  ...common,id:'follow_player_for',description:'跟随当前可见的指定玩家一段有界时间；时间结束不保证全程距离或总目标完成',
  inputSchema:followParams,requiredCapabilities:['observe','navigate'],
  async run(params,ctx) {
    const before=observe(ctx,undefined,32),target=findPlayer(before,params.player);
    const started=performance.now();
    await ctx.execute({type:'operate',operation:{type:'follow',targetRef:target.ref,distance:params.distance,durationMs:params.durationMs}},
      {timeoutMs:params.durationMs+5000});
    const elapsedMs=Math.ceil(performance.now()-started);
    const after=observe(ctx,before,32),actual=distance(after.position,findPlayer(after,params.player).position);
    return {status:'succeeded',output:{player:params.player,durationMs:params.durationMs,finalDistance:actual,
      evidence:'follow_interval_elapsed',continuousDistanceConfirmed:false,
      follow:{player:params.player,targetRef:target.ref,durationMs:params.durationMs,elapsedMs,evidence:'follow_interval_elapsed' as const}}};
  },
};
const pickup:SkillDefinition<z.infer<typeof pickupParams>> = {
  ...common,id:'collect_items',description:'在已加载范围内逐个接近指定掉落物，以背包数量验收；不挖掘、不丢物、不自动重试失败动作',
  inputSchema:pickupParams,requiredCapabilities:['observe','navigate','wait'],
  async run(params,ctx) {
    const before=observe(ctx),initial=count(before,params.item),target=params.mode==='total'?params.count:initial+params.count;
    let current=initial,approached=0;
    const output=()=>({item:params.item,mode:params.mode,requested:params.count,initial,current,target,gained:current-initial,approached,
      collection:{source:'collect_items' as const,items:current>initial?{[params.item]:current-initial}:{}}});
    while(current<target && approached<params.maxTargets) {
      const snapshot=observe(ctx,before);current=count(snapshot,params.item);if(current>=target)break;
      const observed=ctx.query<{targets:Array<{ref:string;entityKind?:string;position:Point;droppedItem?:{known:boolean;name?:string}}>}>({
        type:'observe_targets',itemNames:[params.item],radius:params.radius,limit:16});
      const drops=observed.targets.filter(t=>t.entityKind==='item'&&t.droppedItem?.known&&t.droppedItem.name===params.item)
        .sort((a,b)=>distance(snapshot.position,a.position)-distance(snapshot.position,b.position));
      if(!drops.length)return {status:current>initial?'partial':'blocked',output:output(),error:{code:'NO_VISIBLE_DROPS',message:'当前范围内没有可确认的指定掉落物'}};
      const previous=current;approached++;
      ctx.report('接近掉落物',{item:params.item,approached,target});
      await ctx.execute({type:'operate',operation:{type:'navigate',targetRef:drops[0].ref,range:1}});
      await ctx.execute({type:'operate',operation:{type:'wait',durationMs:600}});
      current=count(observe(ctx,before),params.item);
      if(current<=previous)return {status:current>initial?'partial':'blocked',output:output(),
        error:{code:'PICKUP_NOT_OBSERVED',message:'已靠近但未观察到背包增加，不自动重放导航'}};
    }
    return {status:current>=target?'succeeded':'partial',output:output(),
      ...(current<target?{error:{code:'SKILL_TARGET_LIMIT',message:'达到本轮目标数量上限，尚未满足物品数量'}}:{})};
  },
};
const staticDefinitions = [approach, follow, pickup, ...V2_WORK_SKILL_DEFINITIONS, v2CombatEngageSkill];
const KNOWN_SKILL_IDS = new Set([
  ...staticDefinitions.map(d => d.id),
  ...farmersSkillSchema.options.map(d => d.shape.id.value),
  ...mekanismSkillSchema.options.map(d => d.shape.id.value),
  'blueprint_manage',
  'build_blueprint',
  'run_script',
  'run_learned_skill',
]);
export const createCompanionSkills = (
  learnedSkills?: LearnedSkillStore,
  blueprintCatalog?: BlueprintCatalog,
) => {
  const { runScriptSkill, runLearnedSkill } = createScriptSkills(learnedSkills ?? new MemoryLearnedSkillStore());
  const { blueprintManageSkill, buildBlueprintSkill } = createBlueprintSkills(blueprintCatalog ?? new BlueprintCatalog());
  return [...staticDefinitions, blueprintManageSkill, buildBlueprintSkill, runScriptSkill, runLearnedSkill]
    .reduce((registry, definition) => registry.register(definition as SkillDefinition<any>), new SkillRegistry());
};
export function companionSkillBudget(skill:CompanionSkillInvocation) {
  switch (skill.id) {
    case 'approach_player': return 8;
    case 'collect_items': return skill.params.maxTargets * 2;
    case 'gather_wood': return Math.min(64, Math.max(12, skill.params.count * 6 + skill.params.maxTrees * 4));
    case 'craft_item': return 24;
    case 'store_items': return skill.params.containerRef ? 6 : skill.params.position ? 10 : Math.min(36, (skill.params.maxContainers ?? 4) * 6 + 6);
    case 'fetch_items': return Math.min(60, (skill.params.maxContainers ?? 8) * 6 + 6);
    case 'smelt_items': return skill.params.furnaceRef ? 10 : 20;
    case 'deliver_to_player': return 8;
    case 'mine_blocks': return Math.min(64, Math.max(8, skill.params.count * 4 + 4));
    case 'explore_for_resource': return Math.min(18, skill.params.maxHops * 2 + 2);
    case 'combat_engage': return Math.min(24, Math.max(4, skill.params.count * 3 + 3));
    case 'blueprint_manage': return 1;
    case 'build_blueprint': return Math.min(64, Math.max(12, skill.params.maxBlocks * 3 + 12));
    case 'run_script': return Math.min(48, Math.max(4, skill.params.maxOps));
    case 'run_learned_skill': return Math.min(48, Math.max(4, skill.params.maxOps ?? 24));
    case 'mek_metallurgic_infuse': return 12;
    case 'mek_inspect_machine': return 1;
    case 'mek_configure_machine': return 2;
    case 'mek_power_line': return skill.params.mode === 'plan' ? 1 : 20;
    case 'mek_logistics_line': return skill.params.mode === 'plan' ? 1 : 34;
    case 'mek_alloy_factory': return skill.params.mode === 'plan' ? 1 : 48;
    case 'mek_plan_factory': return 1;
    case 'mek_plan_tradeoff': return 1;
    case 'mod_lookup_knowledge': return 1;
    default: return 1;
  }
}
export function companionSkillCatalog(registry:SkillRegistry|undefined,version:string|undefined,capabilities?:readonly string[]) {
  return (registry?.list()??[]).filter(d=>KNOWN_SKILL_IDS.has(d.id)).map(d=>({id:d.id,description:d.description,
    params:inputJsonSchema(d.inputSchema),available:d.supportedVersions.includes(version??'')
      && (!capabilities||d.requiredCapabilities.every(c=>capabilities.includes(c)))}));
}
