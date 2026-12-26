import { protocolCompatibility } from '../src/protocol-compat.js';
import mineflayer from 'mineflayer';
import { readFileSync, mkdirSync, appendFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MinecraftActions } from '../src/actions.js';
import { ActionController } from '../src/controller.js';
import { TaskScheduler } from '../src/scheduler.js';
import { createCompanionSkills, companionSkillSchema, companionSkillBudget } from '../src/companion-skills.js';
import { availableOperations } from '../src/basic-operations.js';
import { publicEvidence } from '../src/agent-contract.js';

const argument = (name:string) => {const at=process.argv.indexOf(name);return at<0?undefined:process.argv[at+1];};
if (!process.argv.includes('--connect')) {
  console.log('No connection opened. Usage: node dist/examples/control-probe.js --connect --config .companion.local.json [--username SIMControlTest]');
  console.log('JSON lines: {query:{type:"snapshot"}}, {action:{type:"wait",durationMs:100}}, {skill:{id,params}}, {stop:true}, {quit:true}. No LLM is loaded.');
  process.exit(0);
}
const config=JSON.parse(readFileSync(resolve(argument('--config')??'.companion.local.json'),'utf8').replace(/^\uFEFF/u,''));
if(config.version!=='1.21.1'||!['offline','microsoft'].includes(config.auth))throw new Error('Probe requires an explicit 1.21.1 connection config');
const logPath=resolve(argument('--log')??`logs/control-probe-${Date.now()}.jsonl`);mkdirSync(dirname(logPath),{recursive:true});
const log=(kind:string,data:unknown)=>{
  const line=JSON.stringify({at:new Date().toISOString(),kind,data:publicEvidence(data)});
  appendFileSync(logPath,line+'\n');console.log(line);
};
const bot=mineflayer.createBot({...protocolCompatibility(config.version),host:config.host,port:Number(config.port),version:config.version,auth:config.auth,
  username:argument('--username')??(config.auth==='offline'?'SIMControlTest':config.username),profilesFolder:resolve('.auth-probe')});
bot._client.on('declare_recipes',packet=>log('recipes_received',{count:packet.recipes.length}));
// Diagnostic-only interception: capture the exact failed server packet, then rethrow unchanged.
bot._client.on('state',state=>{
  const parser=(bot._client as any).deserializer;
  if(!parser||parser.probeWrapped)return;parser.probeWrapped=true;
  const parse=parser.parsePacketBuffer.bind(parser);
  parser.parsePacketBuffer=(buffer:Buffer)=>{
    try{return parse(buffer);}catch(error){
      let id=0;for(let i=0;i<Math.min(5,buffer.length);i++){id|=(buffer[i]&127)<<(7*i);if(!(buffer[i]&128))break;}
      const file=resolve(dirname(logPath),`failed-packet-${state}-${id}-${Date.now()}.bin`);writeFileSync(file,buffer);
      log('protocol_error',{state,packetId:id,bytes:buffer.length,file,message:error instanceof Error?error.message:String(error)});
      throw error;
    }
  };
});
const actions=new MinecraftActions(bot,'control-probe'),skills=createCompanionSkills();
const controller=new ActionController(actions,skills),scheduler=new TaskScheduler(controller,undefined,skills);
const input=createInterface({input:process.stdin,terminal:false});let closed=false;
const shutdown=()=>{if(closed)return;closed=true;clearTimeout(deadline);scheduler.stop('探针结束');controller.stop('探针结束');actions.dispose();bot.quit();input.close();};
const deadline=setTimeout(()=>{log('timeout','Probe session reached 15 minutes');shutdown();},15*60_000);
bot.once('spawn',async()=>{
  try {await bot.waitForChunksToLoad();if(!closed)log('ready',{username:bot.username,logPath,snapshot:actions.query({type:'snapshot'})});}
  catch(error){log('error',String(error));shutdown();}
});
bot.on('error',error=>log('error',error.message));bot.on('kicked',reason=>log('kicked',reason));
bot.on('messagestr',message=>log('server_message',message));
bot.on('end',reason=>{log('end',reason);shutdown();});
input.on('line',line=>{void (async()=>{
  try {
    const command=JSON.parse(line);
    if(command.quit){shutdown();return;}
    if(command.stop){scheduler.stop('探针停止');controller.stop('探针停止');log('stop',{busy:controller.busy});return;}
    if(command.query){log('query',{input:command.query,result:actions.query(command.query)});return;}
    if(controller.busy){log('rejected',{code:'BUSY'});return;}
    const id=randomUUID();
    if(command.skill){
      const skill=companionSkillSchema.parse(command.skill);
      scheduler.submit({id,deadline:Date.now()+120_000,steps:[{id:'skill',actions:[],skill,
        operationPolicy:{allowed:availableOperations(bot.version).filter(t=>t!=='say'),maxActions:companionSkillBudget(skill)}}]});
    } else if(command.action){scheduler.submit({id,deadline:Date.now()+120_000,steps:[{id:'action',actions:[command.action]}]});}
    else throw new Error('Expected query, action, skill, stop or quit');
    log('submitted',{id,command});await scheduler.runUntilIdle();log('result',scheduler.get(id));
  }catch(error){log('command_error',error instanceof Error?error.message:String(error));}
})();});
input.on('close',shutdown);
process.on('SIGINT',shutdown);process.on('SIGTERM',shutdown);
