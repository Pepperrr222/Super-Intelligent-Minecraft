import { protocolCompatibility } from '../src/protocol-compat.js';
import mineflayer from 'mineflayer';
import { CompanionRuntime, startCompanionSupervisor, attachNeoForgeProtocolCompat, fetchModBridgeNetworkChannels } from '../src/index.js';
import { DiagnosticBus } from '../src/diagnostics.js';
import { startDiagnosticServer } from '../src/diagnostic-server.js';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { FileAgentStore } from '../src/agent-store.js';
import { brainPromptManifest } from '../src/agent-brain.js';
import { loadPromptApproval } from '../src/prompt-approval.js';
import { FileLearnedSkillStore } from '../src/learned-skills.js';
import { BlueprintCatalog } from '../src/building/index.js';

const diagnostics = new DiagnosticBus({ file: resolve('logs/diagnostics.jsonl') });
// The viewer remains usable after a connection failure; a separate viewer can
// follow this file if the port is already occupied.
let panelClose: (() => Promise<void>) | undefined;
try {
  const panel = await startDiagnosticServer(diagnostics, { port: Number(process.env.SIM_DIAGNOSTICS_PORT ?? 4318) });
  panelClose = panel.close;
  console.log(`运行诊断界面：${panel.url}`);
} catch (error) {
  diagnostics.emit('runtime', 'error', '诊断界面启动失败（伙伴继续运行，可使用独立诊断台）', error);
  console.log('诊断界面端口不可用；诊断记录仍写入 logs/diagnostics.jsonl。');
}

const owners = (process.env.MC_OWNERS ?? '')
  .split(',')
  .map(name => name.trim())
  .filter(Boolean);

const host = process.env.MC_HOST ?? '127.0.0.1';
const port = Number(process.env.MC_PORT ?? 25565);
const username = process.env.MC_USERNAME ?? 'SIMCompanion';
const auth = process.env.MC_AUTH === 'offline' ? 'offline' : 'microsoft';
const version = process.env.MC_VERSION ?? '1.21.1';

if (loadPromptApproval() !== brainPromptManifest().hash) {
  console.log('V2 提示词待审阅：docs/brain-prompts-review.md。尚未启用模型请求，!停/!暂停（!stop/!pause）仍可用。');
}
const identity = createHash('sha256').update(JSON.stringify([host, String(port), username, auth])).digest('hex').slice(0, 24);

const parseOptionalInt = (raw: string | undefined): number | undefined => {
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
};

console.log(`正在连接 Minecraft 服务器 ${host}:${port}（账号=${username}，版本=${version}，模式=v2）...`);

const supervisor = startCompanionSupervisor({
  target: { host, port },
  diagnostics,
  maxRetries: parseOptionalInt(process.env.SIM_RECONNECT_MAX_RETRIES),
  initialDelayMs: parseOptionalInt(process.env.SIM_RECONNECT_INITIAL_DELAY_MS),
  maxDelayMs: parseOptionalInt(process.env.SIM_RECONNECT_MAX_DELAY_MS),
  connectTimeoutMs: parseOptionalInt(process.env.SIM_CONNECT_TIMEOUT_MS),
  createBot: async () => {
    const bridgeUrl = process.env.SIM_MOD_BRIDGE_URL;
    const networkChannels = bridgeUrl ? await fetchModBridgeNetworkChannels(bridgeUrl, 3000) : undefined;
    const bot = mineflayer.createBot({
      ...protocolCompatibility(version),
      host,
      port,
      username,
      auth,
      profilesFolder: '.auth',
      version,
    });
    if (bridgeUrl) {
      attachNeoForgeProtocolCompat(bot, networkChannels ? { networkChannels } : {});
    }
    return bot;
  },
  createRuntime: bot => new CompanionRuntime(bot, {
    modBridge: process.env.SIM_MOD_BRIDGE_URL ? { url: process.env.SIM_MOD_BRIDGE_URL } : undefined,
    plannerUrl: process.env.SIM_PLANNER_URL,
    owners,
    diagnostics,
    knowledgeScope: `${identity}:${process.env.MC_WORLD_ID ?? 'default-world'}`,
    learnedSkills: new FileLearnedSkillStore(resolve('runtime', 'learned-skills')),
    blueprintCatalog: new BlueprintCatalog(resolve('blueprints')),
    persistPersona: true,
    agent: {
      store: new FileAgentStore(resolve('runtime', `agent-${identity}.jsonl`)),
      maxCalls: parseOptionalInt(process.env.SIM_MAX_CALLS) ?? 150,
      maxOperations: parseOptionalInt(process.env.SIM_MAX_OPERATIONS) ?? 600,
      activeMs: parseOptionalInt(process.env.SIM_ACTIVE_MS) ?? 1_800_000,
      continuationAudit: true,
      maxContinuationAudits: parseOptionalInt(process.env.SIM_MAX_CONTINUATION_AUDITS) ?? 5,
    },
  }),
  onSpawn: ({ runtime, attempt }) => {
    console.log(`已出生（第 ${attempt} 次连接）；决策模式=${runtime.agentMode}，对话模式=${runtime.persona.dialogueMode}，人设=${runtime.persona.name ?? username}(${runtime.persona.preset ?? 'custom'})`);
    console.log(`owner=${owners.length ? owners.join(',') : '开发模式（所有人）'}`);
    console.log(runtime.llmInfo
      ? `LLM=${runtime.llmInfo.provider}/${runtime.llmInfo.model}`
      : 'LLM=未配置，仅安全控制可用');
    if (runtime.simpleLlmInfo) {
      console.log(`简单任务辅助 LLM=${runtime.simpleLlmInfo.provider}/${runtime.simpleLlmInfo.model}`);
    }
    if (runtime.proactiveLlmInfo) {
      console.log(`主动搭话 LLM=${runtime.proactiveLlmInfo.provider}/${runtime.proactiveLlmInfo.model}`);
    }
    console.log('在游戏聊天里直接对话，或使用控制指令：!停/!stop、!暂停/!pause、!继续/!resume、!状态/!status、!人设/!persona、!帮助/!help。');
  },
});

const shutdown = (signal: string) => {
  console.log(`收到 ${signal}，正在安全停止伙伴...`);
  supervisor.stop(`收到 ${signal}`);
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

const summary = await supervisor.done;
try { await panelClose?.(); } catch { /* ignore close error */ }
if (summary.reason !== 'stopped') {
  process.exitCode = 1;
}
