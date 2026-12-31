import { queryTaskDag, runtimeKnowledge, type RuntimeKnowledgeOptions, type RuntimeKnowledge } from './modding/runtime-knowledge.js';
import { isTagSpec, isValidResourceOrTagSpec, shortResourceId } from './modding/resource-id.js';
import { applyPersonaCommand, buildPersonaContext, formatCompanionNotice, defaultTechnicalPersona, sanitizePlayerSpeech,
  type CompanionPersona, type NoticeKind } from './companion-persona.js';
import { randomUUID } from 'node:crypto';
import { boundedComplete, parseJsonObject, type LlmClient } from './llm.js';
import type { BasicOperation } from './schema.js';
import { availableOperations } from './basic-operations.js';
import { consumePrerequisite, handPrerequisite, stationProblem, stableFacts } from './agent-preflight.js';
import { StrategyGuard, ThreeTierProgress, computeStrategySignature, type StrategyContext } from './cognitive/failure-memory.js';
import { WorldModel, type WorldObservation, type PlayerDetails } from './cognitive/world-model.js';
import { verifySpeechAgainstFacts, type FactLedger } from './cognitive/fact-ledger.js';
import { classifyPlayerMessageFast, formatSteeringAck, deterministicSocialReply, localizeItemName, SocialResponder } from './cognitive/social-stream.js';
import { matchesItemSpec, verifyGoalCheck } from './goal-verification.js';
import { goalReceiptsFromEvents } from './goal-receipts.js';
import { buildDecisionContext, executionLedger, summarizedBatch, packAgentContext } from './agent-context.js';
import { runStage, type StagePlan, type StageState } from './stage-plan.js';
import type { MemoryPort } from './resource-memory.js';
import type { ChatTransport, PlayerMessage } from './chat.js';
import type { ActionPort, ControllerPort, SchedulerPort, TaskSnapshot } from './task.js';
import type { DiagnosticBus } from './diagnostics.js';
import { type AgentStore, MemoryAgentStore } from './agent-store.js';
import {
  isOpenGoal,
  publicEvidence,
  type AgentGoal,
  type AgentState,
  type AgentEvent,
  type AgentDecision,
  type Assessment,
  type GoalHistoryEntry,
} from './agent-contract.js';
import { AGENT_PROMPT_VERSION } from './agent-prompts.js';
import { AgentBrain, type BrainRole, type BrainResult } from './agent-brain.js';
import { companionSkillBudget, companionSkillCatalog, type CompanionSkillInvocation } from './companion-skills.js';
import { CABLE, INFUSER, WIND, PIPE } from './planning/power-line.js';
import type { SkillRegistry } from './skill-runtime.js';
import { buildReflexSnapshot, SurvivalReflex, type ReflexPlan, type SurvivalConfig } from './survival.js';
import {
  advanceReadOnlyStepGuard,
  detectUncommittedActionPromise,
  isLocomotionOperation,
  observationStateHash,
  positionMovementStalled,
  stateSignature,
  updatePositionProgress,
} from './agent-progress.js';
import { areAllGoalCriteriaProgrammaticallyMet, evaluateGoalAssessment, evaluateReconciliation, recordBatchCollection } from './agent-assessment.js';
import {
  activeAndRetainedGoalIds,
  clearGoalBacklog,
  enqueueNextGoal,
  isAwaitingPlayerVerification,
  preemptCurrentGoal,
  promoteNextGoal,
} from './goal-arbiter.js';
import { applyCompanionMemoryOps, recordAutoEpisode, retrieveCompanionMemory, searchCompanionMemory, type CompanionMemoryKind } from './companion-memory.js';
import type { LearnedSkillStore } from './learned-skills.js';
import {
  createInitialInnerState,
  projectLivingState,
  updateInnerStateFromEvent,
  type LivingEvent,
  type LivingInnerState,
} from './living/inner-state.js';
import {
  applyPlanProgress,
  canAutoRenewLongHorizonWindow,
  evaluateAndAdvanceMilestones,
  evaluateLongHorizonMaintenance,
  injectMaintenanceMilestone,
  isLongHorizonGoal,
  recordGoalDeath,
  recordMilestoneAttempt,
  syncBuildCheckpointFromEvents,
} from './long-horizon.js';

export type DirectCommand =
  | { kind: 'control'; action: 'cancel' | 'pause' | 'resume' }
  | { kind: 'status' }
  | { kind: 'persona'; args?: string }
  | { kind: 'help' }
  | { kind: 'unknown'; raw: string };

export const DIRECT_COMMAND_HELP =
  '可用指令（支持 ! 或 ！ 前缀）：!停/!stop（停止并清空待办）、!暂停/!pause（暂停当前任务）、!继续/!resume（恢复已暂停任务）、!状态/!status（查看当前状态）、!人设/!persona（查看或调整人设，如 !人设 列表 / 傲娇 / 名字 小松 / 称呼 老大 / 风格 ... / 动作 开|关 / 重置）、!帮助/!help（查看指令）。日常对话直接说即可，不再拦截自然语言关键词。';

const DIRECT_COMMAND_ALIASES: Record<string, DirectCommand> = {
  stop: { kind: 'control', action: 'cancel' },
  cancel: { kind: 'control', action: 'cancel' },
  halt: { kind: 'control', action: 'cancel' },
  停: { kind: 'control', action: 'cancel' },
  停止: { kind: 'control', action: 'cancel' },
  取消: { kind: 'control', action: 'cancel' },
  pause: { kind: 'control', action: 'pause' },
  暂停: { kind: 'control', action: 'pause' },
  resume: { kind: 'control', action: 'resume' },
  继续: { kind: 'control', action: 'resume' },
  恢复: { kind: 'control', action: 'resume' },
  status: { kind: 'status' },
  状态: { kind: 'status' },
  persona: { kind: 'persona' },
  人设: { kind: 'persona' },
  help: { kind: 'help' },
  帮助: { kind: 'help' },
};

/**
 * Parse explicit !-prefixed or ！-prefixed player commands.
 * Natural-language words without an explicit prefix return undefined so the LLM routes them in context.
 */
export function parseDirectCommand(text: string): DirectCommand | undefined {
  const trimmed = text.trim();
  const personaMatch = /^[!！](?:persona|人设)(?:\s+([\s\S]+))?$/iu.exec(trimmed);
  if (personaMatch) {
    const args = personaMatch[1]?.trim();
    return args ? { kind: 'persona', args } : { kind: 'persona' };
  }
  const match = /^[!！]([a-zA-Z\u4e00-\u9fff][a-zA-Z0-9_\u4e00-\u9fff-]*)\s*$/u.exec(trimmed);
  if (!match) return undefined;
  return DIRECT_COMMAND_ALIASES[match[1]!.toLowerCase()] ?? { kind: 'unknown', raw: trimmed };
}

export type AgentLoopOptions = RuntimeKnowledgeOptions & {
  knowledge?: RuntimeKnowledge;
  persona?: CompanionPersona;
  skills?: SkillRegistry;
  learnedSkills?: LearnedSkillStore;
  memory?:MemoryPort;
  validateOperations?:(operations:BasicOperation[])=>string | undefined;
  owners?: string[]; botName?: string; model?: LlmClient; director?: LlmClient; executor?: LlmClient;
  simpleModel?: LlmClient | false; simpleTimeoutMs?: number; simpleRoute?: (payload: unknown) => boolean;
  store?: AgentStore; diagnostics?: DiagnosticBus; capabilities?: readonly string[];
  maxCalls?: number; maxOperations?: number; activeMs?: number; lifetimeMs?: number; maxAutoRenewals?: number;
  /** Enable bounded LLM task-continuation audit before pausing on budget exhaustion or no-progress limits. */
  continuationAudit?: boolean;
  /** Hard cap on how many times the continuation auditor can grant extra execution windows per goal. */
  maxContinuationAudits?: number;
  callTimeoutMs?: number; maxContextBytes?: number;
  requirePromptApproval?: boolean; approvedPromptHash?: string;
  socialStream?: boolean;
  /** Optional client-side details for players already present in the bounded observation. */
  playerDetails?: (id: number) => PlayerDetails;
  resolveTarget?: (ref: string) => WorldObservation['position'] | undefined;
  onInteractionGap?: (player: string) => void | Promise<void>;
  subscribeWorld?: (wake: () => void, changed?: (dimension: string, position: WorldObservation['position']) => void) => () => void;
  /** Optional presence hooks: called when an authorized player speaks or before work/reflex starts. */
  onPlayerMessage?: (player: string) => void;
  onWorkStart?: () => void;
  /** Called whenever the player updates persona in-game via `!人设` / `!persona`. */
  onPersonaChange?: (persona: CompanionPersona) => void;
  /** Optional callback to hot-reload persona from disk (e.g. `PERSONA.md`) on `!人设 重载` / `!persona reload`. */
  onPersonaReload?: () => CompanionPersona | undefined;
  /** Shared living inner state (updated in place by AgentLoop and LivingCompanionLoop). */
  livingState?: LivingInnerState;
  /** Optional observation callback whenever real events evolve the inner state. */
  onLivingStateChange?: (state: LivingInnerState) => void;
  /** Survival reflexes (0 LLM). Enabled by default; pass false to disable. */
  survival?: SurvivalConfig | false;
};
type Inbox = { message: PlayerMessage; resolve: () => void };
const terminal = (state: string) => ['completed', 'failed', 'cancelled', 'blocked'].includes(state);
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
type PendingReflex = ReflexPlan & { generation: number; snapshot: Record<string, unknown> };

/** Event-driven, one-writer goal loop. Models propose; only this loop submits basic operations. */
export class AgentLoop {
  readonly brain: AgentBrain;
  private state: AgentState;
  private readonly world: WorldModel;
  private readonly social = new SocialResponder();
  private readonly socialAbort = new AbortController();
  private readonly cognition = new WeakMap<AgentGoal, {
    guard: StrategyGuard;
    progress: ThreeTierProgress;
    discovery?: string;
    effectiveStrategy?: string;
    prevInventory?: Record<string, number>;
    lastDoneDagNodes?: number;
    lastReceiptCount?: number;
    lastCollectedTotal?: number;
    consecutivePlanProgress: number;
    consecutiveModelErrors: number;
    auditsUsed: number;
  }>();
  private forGoal(goal: AgentGoal) {
    if (!this.cognition.has(goal)) {
      this.cognition.set(goal, {
        guard: new StrategyGuard(),
        progress: new ThreeTierProgress(),
        consecutivePlanProgress: 0,
        consecutiveModelErrors: 0,
        auditsUsed: 0,
      });
    }
    return this.cognition.get(goal)!;
  }
  private readonly store: AgentStore;
  private inbox: Inbox[] = [];
  private worker?: Promise<void>;
  private callAbort?: AbortController;
  private llmInFlight = false;
  private unsubscribe?: () => void;
  private unsubscribeWorld?: () => void;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private storageFailed = false;
  private epoch = 0;
  private controlGeneration = 0;
  private activeBatch?: string;
  private retargetBatch?: string;
  private glancing = false;
  private glance?: { player: string; at: number };
  private readonly narration = new WeakMap<AgentGoal, { text: string; at: number }>();
  private rate = new Map<string, number[]>();
  private unauthorizedReplyAt = new Map<string, number>();
  private seen = new Set<string>();
  private recovered = false;
  private unsubscribeMemory?:()=>void;
  private readonly knowledge: RuntimeKnowledge;
  private reflex?: SurvivalReflex;
  private pendingReflex?: PendingReflex;
  private reflexGeneration = 0;
  private reflexRunning = false;
  private lastFailureScene?: { goalId: string; revision: number; capturedAt: number; reason?: string; grid: unknown };
  private combatSettleUntil = 0;
  private survivalTimer?: ReturnType<typeof setInterval>;
  private lastSentReply?: { player: string; text: string; at: number };
  private living: LivingInnerState;

  constructor(private readonly transport: ChatTransport, private readonly actions: ActionPort,
    private readonly controller: ControllerPort, private readonly scheduler: SchedulerPort,
    private options: AgentLoopOptions = {}) {
    if (options.persona && !options.persona.name) {
      this.options = { ...options, persona: { ...options.persona, name: options.botName } };
    }
    const port = actions as ActionPort & { bindKnowledge?(options: RuntimeKnowledgeOptions): RuntimeKnowledge };
    this.knowledge = options.knowledge ?? port.bindKnowledge?.(options) ?? runtimeKnowledge(options);
    this.reflex = options.survival === false ? undefined : new SurvivalReflex({
      tagRegistry: this.knowledge.tagRegistry, ...options.survival,
    });
    this.brain = new AgentBrain(options);
    this.store = options.store ?? new MemoryAgentStore();
    this.state = this.store.load();
    this.living = options.livingState ?? createInitialInnerState();
    this.world = new WorldModel(options.owners);
    if (this.state.worldModel) {
      try { this.world.restore(this.state.worldModel as ReturnType<WorldModel['snapshot']>); }
      catch {
        this.world = new WorldModel(options.owners);
        options.diagnostics?.emit('runtime', 'error', '无法恢复空间缓存，已重新开始观察');
      }
    }
    if(this.state.goal?.stage?.status==='running') {
      this.state.goal.stage.status='interrupted';this.state.goal.stage.reason='运行时恢复；保留游标和已确认结果，剩余步骤需重新观察并提交方案，不能重放 pendingNode';
    }
    if (this.state.resources) options.memory?.restore(this.state.resources);
    this.unsubscribeMemory = options.memory?.subscribe(() => {
      this.state.resources = options.memory!.snapshot();
      try { this.save(); } catch (error) { this.options.diagnostics?.emit('runtime','error','资源记忆存储失败，已停止动作',error); }
    });
    if (isOpenGoal(this.state.goal) && ['active', 'waiting_world', 'reconciling'].includes(this.state.goal.status)) {
      this.state.goal.status = this.state.goal.pendingBatch ? 'reconciling' : 'active'; this.recovered = true;
    }
  }
  get snapshot(): AgentState { return structuredClone(this.state); }
  /** Shared living inner state for proactive life loop and context projection. */
  get livingState(): LivingInnerState { return this.living; }
  /** True while an L1 survival reflex is pending or executing. */
  get inSurvivalReflex(): boolean { return Boolean(this.pendingReflex || this.reflexRunning); }
  /** True while a goal is still active/reconciling/waiting on the world. */
  get hasOpenGoal(): boolean {
    const goal = this.state.goal;
    return Boolean(goal && isOpenGoal(goal) && ['active', 'reconciling', 'waiting_world'].includes(goal.status));
  }
  /** Cheap O(1) liveness check for idle presence gating (no state cloning). */
  get hasActiveWork(): boolean {
    return Boolean(
      this.pendingReflex
      || this.reflexRunning
      || this.activeBatch
      || (isOpenGoal(this.state.goal) && ['active', 'reconciling', 'waiting_world'].includes(this.state.goal.status)),
    );
  }
  private applyLivingEvent(event: LivingEvent, now = Date.now()) {
    const next = updateInnerStateFromEvent(this.living, event, now);
    Object.assign(this.living, next);
    this.options.onLivingStateChange?.(this.living);
  }
  start(): () => void {
    if (this.closed) throw new Error('AGENT_CLOSED');
    this.unsubscribe ??= this.transport.onMessage(message => { void this.handle(message); });
    this.unsubscribeWorld ??= this.options.subscribeWorld?.(() => { this.wake(); this.checkSurvival(); },
      (dimension, position) => {
        this.world.hotspots.invalidateNear(dimension, position);
        const goal = this.state.goal;
        if (goal) this.forGoal(goal).guard.invalidateNear(dimension, position);
      });
    if (this.reflex && this.reflex.pollMs > 0) {
      this.survivalTimer ??= setInterval(() => this.checkSurvival(), this.reflex.pollMs);
    }
    if (this.recovered) {
      this.recovered = false;
      const goal = this.state.goal!;
      if (!this.owner(goal.owner)) { goal.status = 'paused'; this.record('control', { reason: '恢复权限已变化' }); }
      else { this.record('control', { reason: '启动恢复，旧引用无效，先观察对账' }); this.kick(); }
    }
    return () => { this.stop(); };
  }
  /** Runtime shutdown preserves a recoverable goal; player cancel is handled separately. */
  stop(): void {
    if (this.closed) return;
    this.socialAbort.abort();
    this.closed = true; this.epoch++; this.controlGeneration++; this.reflexGeneration++;
    this.pendingReflex = undefined; this.combatSettleUntil = 0; this.callAbort?.abort(); clearTimeout(this.wakeTimer);
    clearInterval(this.survivalTimer); this.survivalTimer = undefined;
    this.unsubscribe?.(); this.unsubscribe = undefined;
    this.unsubscribeWorld?.(); this.unsubscribeWorld = undefined;
    this.unsubscribeMemory?.(); this.unsubscribeMemory = undefined;
    this.scheduler.stop('运行时停止'); this.controller.stop('运行时停止');
    for (const item of this.inbox.splice(0)) item.resolve();
    // Leave pendingBatch durable until native work settles or restart reconciles it.
    void this.whenIdle().finally(() => this.store.close());
  }
  async whenIdle(): Promise<void> { while (this.worker) await this.worker; }
  private wake() {
    const goal = this.state.goal;
    if (this.closed || this.storageFailed || goal?.status !== 'waiting_world') return;
    clearTimeout(this.wakeTimer); goal.status = 'active'; this.kick();
  }
  /** World-stimulus fast path. Runs outside the worker: it only reads perception,
   *  cancels in-flight work (cancel-aware, lease retained) and flags the reflex.
   *  The protective write itself happens inside run(), preserving one writer. */
  private checkSurvival() {
    if (!this.reflex || this.closed || this.storageFailed || this.pendingReflex || this.reflexRunning) return;
    const querySnap = () => this.actions.query({ type: 'snapshot', radius: 8 });
    const result = this.options.diagnostics
      ? this.options.diagnostics.run({ traceId: 'survival', silentObservation: true }, querySnap)
      : querySnap();
    if (result.status !== 'succeeded') return;
    const data = result.data as any;
    if (typeof data?.health === 'number' && data.health <= 0) {
      this.reflex.reset();
      if (this.state.survivalAlert) {
        this.state.survivalAlert = undefined;
      }
      if (isOpenGoal(this.state.goal)) {
        recordGoalDeath(this.state.goal, data?.position);
      }
      const p = data?.position;
      const deathLoc = p && typeof p.x === 'number' && typeof p.y === 'number' && typeof p.z === 'number' && typeof data?.dimension === 'string'
        ? { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z), dimension: data.dimension }
        : undefined;
      recordAutoEpisode(this.state, {
        summary: isOpenGoal(this.state.goal)
          ? `执行「${this.state.goal.objective.slice(0, 80)}」期间发生死亡`
          : '在世界中发生死亡',
        outcome: 'death',
        ...(deathLoc ? { location: deathLoc } : {}),
        tags: ['death'],
        owner: this.state.goal?.owner ?? this.options.owners?.[0] ?? 'system',
      });
      this.applyLivingEvent({ type: 'death' });
      this.save();
      return;
    }
    const hasActiveGoal = isOpenGoal(this.state.goal) && ['active', 'reconciling', 'waiting_world'].includes(this.state.goal.status);
    const plan = this.reflex.detect({ ...data, hasActiveGoal }, Date.now());
    if (!plan) return;
    const inCombat = (this.actions as { inCombat?: boolean }).inCombat === true;
    const isEnvironmentalEmergency = plan.stimulus === 'drowning'
      || data?.inLava === true
      || data?.belowBlock === 'magma_block'
      || data?.combatThreat?.creeperClose === true
      || data?.combatThreat?.bossClose === true
      || (data?.onFire === true && Boolean(data?.nearestWater));
    if (inCombat && !isEnvironmentalEmergency) return;
    if (this.llmInFlight && plan.stimulus === 'low_health') {
      const immediateLethal = data?.inLava === true
        || data?.belowBlock === 'magma_block'
        || data?.feetBlock === 'sweet_berry_bush'
        || data?.feetBlock === 'wither_rose'
        || data?.feetBlock === 'cactus'
        || data?.combatThreat?.creeperClose === true
        || data?.combatThreat?.bossClose === true
        || data?.combatThreat?.swarmClose === true
        || (typeof data?.health === 'number' && data.health <= 2);
      if (!immediateLethal) return;
    }
    const timestamp = Date.now();
    this.pendingReflex = { ...plan, generation: ++this.reflexGeneration, snapshot: buildReflexSnapshot(result.data, timestamp) };
    if (plan.stimulus === 'low_health' && typeof data?.health === 'number') {
      this.applyLivingEvent({ type: 'hurt', health: data.health }, timestamp);
    } else {
      this.applyLivingEvent({ type: 'survival_reflex', reason: plan.stimulus }, timestamp);
    }
    this.options.onWorkStart?.();
    this.epoch++; this.callAbort?.abort();
    this.scheduler.stop('生存反射'); this.controller.stop('生存反射');
    this.kick();
  }
  private owner(player: string) { return !this.options.owners?.length || this.options.owners.some(p => p.toLowerCase() === player.toLowerCase()); }
  async handle(message: PlayerMessage): Promise<void> {
    if (this.closed || !message.text.trim() || message.text.length > 2000 || message.player === this.options.botName) return;
    if (!this.owner(message.player)) {
      const trimmed = message.text.trim();
      // Ignore other bots' refusal messages and messages addressed to someone else to prevent spam ping-pong.
      if (trimmed.includes('当前只接受已授权玩家的指令') || trimmed.includes('我只能听指定玩家的安排')) return;
      const mention = /^@(\S+)/u.exec(trimmed);
      if (mention && this.options.botName && mention[1]!.toLowerCase() !== this.options.botName.toLowerCase()) return;
      const senderKey = message.player.toLowerCase();
      const now = Date.now();
      const last = this.unauthorizedReplyAt.get(senderKey) ?? 0;
      if (now - last < 30_000) return;
      this.unauthorizedReplyAt.set(senderKey, now);
      this.direct(message.player, '当前只接受已授权玩家的指令。', 'unauthorized');
      return;
    }
    const text = message.text.trim();
    this.options.onPlayerMessage?.(message.player);
    this.applyLivingEvent({ type: 'chat', player: message.player });
    const command = parseDirectCommand(text);
    if (command?.kind === 'control' && command.action !== 'resume') { this.control(command.action, message.player); return; }
    if (command?.kind === 'persona') {
      const argTrim = (command.args ?? '').trim();
      if (/^(?:reload|重载|重新加载|刷新)$/i.test(argTrim)) {
        if (!this.options.onPersonaReload) {
          this.direct(message.player, '当前运行环境不支持文件重载，可以发 !人设 名字/风格/... 直接调整。');
          return;
        }
        try {
          const reloaded = this.options.onPersonaReload();
          if (reloaded) {
            this.options = { ...this.options, persona: reloaded };
            try { this.record('memory', { reason: 'persona_reloaded', player: message.player, persona: reloaded }); } catch { /* best-effort */ }
            const displayName = reloaded.name ?? this.options.botName ?? 'SIM';
            this.direct(message.player, `人设文件已重新加载，现在是「${displayName}」（${reloaded.role}）！`);
            return;
          }
        } catch (error) {
          this.direct(message.player, `重载人设文件失败：${error instanceof Error ? error.message : String(error)}`);
          return;
        }
      }
      const currentPersona = this.options.persona ?? defaultTechnicalPersona(this.options.botName);
      const outcome = applyPersonaCommand(currentPersona, command.args, {
        botName: this.options.botName,
        memory: this.state.companionMemory,
        recentChat: this.state.recent,
        player: message.player,
      });
      if (outcome.changed) {
        this.options = { ...this.options, persona: outcome.persona };
        try {
          this.record('memory', { reason: 'persona_updated', player: message.player, persona: outcome.persona });
        } catch { /* best-effort record */ }
        try {
          this.options.onPersonaChange?.(outcome.persona);
        } catch { /* best-effort persistence callback */ }
      }
      this.direct(message.player, outcome.reply);
      return;
    }
    if (command?.kind === 'help') { this.direct(message.player, DIRECT_COMMAND_HELP); return; }
    if (command?.kind === 'status') { this.direct(message.player, this.formatStatusSummary()); return; }
    if (command?.kind === 'unknown') { this.direct(message.player, this.options.persona?.dialogueMode === 'natural'
      ? '这条指令我没看懂，发 !帮助 看看吧' : `未知指令：${command.raw}。${DIRECT_COMMAND_HELP}`); return; }
    if (this.storageFailed) { this.direct(message.player, '任务记录写入失败，已停止新增操作；请修复存储后重启。', 'storage_error'); return; }
    const key = `${message.player}:${message.id}`;
    if (this.seen.has(key) || this.state.events.some(e => e.kind === 'message' && (e.data as any)?.id === message.id && (e.data as any)?.player === message.player)) return;
    const now = Date.now(), recent = (this.rate.get(message.player) ?? []).filter(t => t > now - 10_000);
    if (recent.length >= 8 || this.inbox.length >= 16) { this.direct(message.player, '消息较多，请稍等当前处理。', 'rate_limit'); return; }
    this.rate.set(message.player, [...recent, now]); this.seen.add(key);
    if (this.seen.size > 512) this.seen.delete(this.seen.values().next().value!);
    if (command?.kind === 'control' && command.action === 'resume') {
      this.record('message', message); this.control('resume', message.player); return;
    }
    const goal = this.state.goal;
    if (this.options.socialStream !== false && (this.activeBatch || goal?.pendingBatch || this.llmInFlight)
      && !/^[!！]/u.test(text) && goal?.status === 'active') {
      const classification = classifyPlayerMessageFast({
        messageText: text, player: message.player, hasActiveGoal: isOpenGoal(goal),
        activeGoalObjective: goal?.objective, isRunningAction: !!this.runningBatch(),
        isFollowing: goal?.pendingBatch?.skill?.id === 'follow_player_for',
        awaitingPlayerReply: !!this.state.pendingRequest,
      });
      if (classification.kind === 'steering') {
        if (goal.owner.toLowerCase() !== message.player.toLowerCase()) {
          this.direct(message.player, '当前任务属于另一位玩家。', 'busy');
          return;
        }
        this.steer(message, goal, classification.mode);
        return;
      }
      // Between batches, ambiguous replies still belong to the executive turn.
      if (classification.kind === 'social_reply' && (this.activeBatch || goal.pendingBatch
        || classification.reason !== 'NO_EXECUTIVE_SIGNAL')) {
        this.requestGlance(message.player);
        await this.socialTurn(message, classification).catch(error => {
          this.options.diagnostics?.emit('reply', 'error', '社交回复不可用', String(error));
        });
        // Never fall back to the executive loop for a non-interrupting social message:
        // failing or racing here must not abort in-flight actions or executive calls.
        return;
      }
    }
    this.epoch++; this.callAbort?.abort();
    await new Promise<void>(resolve => { this.inbox.push({ message, resolve }); this.kick(); });
  }
  private runningBatch() {
    const id = this.activeBatch;
    const task = id && this.scheduler.get(id);
    return task && !terminal(task.state) && task.state !== 'cancelling' ? id : undefined;
  }

  private targetSource(id?: string) {
    return { currentStep: id ? this.scheduler.get(id)?.currentStep : undefined, resolveTarget: this.options.resolveTarget };
  }

  private requestGlance(player: string) {
    if (!this.options.onInteractionGap) return;
    this.glance = { player, at: Date.now() };
    this.tryGlance();
  }

  private tryGlance() {
    if (!this.glance || this.controller.busy || this.activeBatch || this.reflexRunning || this.pendingReflex) return;
    const { player, at } = this.glance;
    this.glance = undefined;
    if (this.closed || this.glancing || Date.now() - at >= 2500) return;
    this.glancing = true;
    void this.performGlance(player);
  }

  private async performGlance(player: string) {
    try { await this.options.onInteractionGap?.(player); }
    catch (error) { this.options.diagnostics?.emit('runtime', 'error', '间隙注视失败', String(error)); }
    finally { this.glancing = false; }
  }

  private steer(message: PlayerMessage, goal: AgentGoal, mode: 'constraint' | 'retarget') {
    const id = this.runningBatch();
    if (!id || goal.pendingBatch?.id !== id) {
      this.options.diagnostics?.emit('reply', 'blocked', '现场纠偏跳过（运行批次已切换）', { mode, text: message.text });
      return;
    }
    const text = message.text.trim().replace(/\s+/gu, ' ').slice(0, 160);
    const at = Date.now();
    const observed = this.actions.query({ type: 'snapshot', radius: 16 });
    const data = observed.status === 'succeeded' ? observed.data : undefined;
    const player = data ? this.trackPlayer(publicEvidence(data), message.player) : undefined;
    const lookTarget = player?.name.toLowerCase() === message.player.toLowerCase() ? player.lookTarget : undefined;
    const ledger = executionLedger(this.state, data ?? {}, id, undefined, this.targetSource(id));
    const constraint = text.replace(/[。！!]+$/u, '').slice(0, 120);
    goal.activeConstraints = [...(goal.activeConstraints ?? []).filter(s => s !== constraint), constraint].slice(-6);
    if (mode === 'retarget') {
      goal.steeringNotes = [...(goal.steeringNotes ?? []), { at, text, lookTarget }].slice(-4);
    }
    this.state.recent = [...this.state.recent, { player: message.player, text, at }].slice(-16);
    // Persist before signalling cancellation. A restart still reconciles the original intent.
    this.record('message', message);
    this.record('steering', { mode, text, at, lookTarget, batchId: id, activeTarget: ledger.activeAction.activeTarget });
    const persona = this.options.persona && buildPersonaContext(this.options.persona, this.state.companionMemory, this.state.recent, message.player);
    if (mode === 'retarget') {
      this.retargetBatch = id;
      this.scheduler.cancel(id, '玩家现场纠偏');
    }
    this.emitCompanionSpeech(message.player, formatSteeringAck(mode, text, persona), ledger, 'steering');
    this.requestGlance(message.player);
  }

  // No executive epoch, action lease or shared model abort controller on this path.
  private async socialTurn(message: PlayerMessage,
    classification: Extract<ReturnType<typeof classifyPlayerMessageFast>, { kind: 'social_reply' }>) {
    const epoch = this.epoch, running = this.runningBatch();
    const observed = this.actions.query({ type: 'snapshot', radius: 8 });
    if (observed.status !== 'succeeded' || !observed.data) {
      this.options.diagnostics?.emit('reply', 'blocked', '社交回复跳过（暂无快照）', { category: classification.category });
      return true;
    }
    const containers = this.actions.query({ type: 'container_memory', limit: 6 });
    const ledger = executionLedger(this.state, observed.data, running, (containers.data as any)?.containers, this.targetSource(running));
    const memory = retrieveCompanionMemory(this.state.companionMemory, {
      loadedMods: this.knowledge.loadedMods, query: message.text, position: ledger.position, dimension: ledger.dimension,
    });
    // Direct facts and encouragement do not need a model round trip.
    const chat = classification.category === 'chitchat' && !/^加油[！!。]*$/u.test(message.text.trim());
    const client = chat ? this.options.simpleModel || this.options.model || this.options.director : undefined;
    if (client) this.brain.assertReady('decision');
    const result = await this.social.respond({
      message, classification, factLedger: ledger, memory, tagRegistry: this.knowledge.tagRegistry,
      persona: this.options.persona && buildPersonaContext(this.options.persona, this.state.companionMemory, this.state.recent, message.player),
      recentChat: this.state.recent.slice(-4), fastLlm: client, signal: this.socialAbort.signal,
    });
    if (this.closed || this.storageFailed || epoch !== this.epoch) return true;
    const staleRunning = running !== this.runningBatch() && (classification.category === 'status_query' || (result.handled && result.source === 'llm'));
    let reply = result.handled && !staleRunning ? result.reply : undefined;
    if (reply && this.speechProblem(reply, ledger, message.player)) {
      this.options.diagnostics?.emit('validation', 'blocked', '社交回复事实纠偏降级', { category: classification.category, reply });
      reply = undefined;
    }
    if (!reply) {
      const fresh = this.actions.query({ type: 'snapshot', radius: 8 });
      const freshLedger = fresh.status === 'succeeded' && fresh.data
        ? executionLedger(this.state, fresh.data, this.runningBatch(), (containers.data as any)?.containers, this.targetSource(this.runningBatch()))
        : ledger;
      const factInput = classification.category === 'memory_query' && memory ? { memory } : freshLedger;
      const candidate = deterministicSocialReply(classification.category, factInput, message.text, this.options.persona, this.knowledge.tagRegistry);
      reply = this.speechProblem(candidate, freshLedger, message.player) ? '我还在忙手头的活儿，稍等下。' : candidate;
    }
    this.state.recent = [...this.state.recent, { player: message.player, text: message.text, at: message.receivedAt }].slice(-16);
    this.record('message', message);
    this.say(message.player, reply);
    return true;
  }

  private emitCompanionSpeech(player: string, text: string, ledger: FactLedger, kind: 'goal' | 'progress' | 'steering') {
    const goal = this.state.goal;
    if (!goal || this.closed || this.storageFailed) return false;
    const verified = verifySpeechAgainstFacts(text, ledger, { player, narration: true, tagRegistry: this.knowledge.tagRegistry });
    if (!verified.ok) {
      this.options.diagnostics?.emit('validation', 'blocked', '发言缺少事实依据', { kind, text, violations: verified.violations });
      return false;
    }
    const previous = this.narration.get(goal);
    const now = Date.now();
    if (kind === 'progress' && previous && (now - previous.at < 12_000 || text === previous.text)) return false;
    const last = this.lastSentReply;
    this.say(player, text);
    if (last === this.lastSentReply) return false;
    if (kind !== 'steering') this.narration.set(goal, { text, at: now });
    return true;
  }

  private speechProblem(text: string, ledger: FactLedger, player: string) {
    const verified = verifySpeechAgainstFacts(text, ledger, { player, tagRegistry: this.knowledge.tagRegistry });
    if (!verified.ok) return 'FACT_CONFLICT：' + verified.correctionHint + '。根据 factLedger 纠正，不能确认时明确说明。';
  }

  private formatStatusSummary(): string {
    const goal = this.state.goal;
    if (this.options.persona?.dialogueMode === 'natural') {
      if (!isOpenGoal(goal)) return this.notice('control_no_goal', '') ?? '';
      const activity = goal.originalRequest.replace(/[\r\n]+/g, ' ').slice(0, 36);
      const line = goal.status === 'paused' ? '我先歇着呢，发 !继续 就能接着来'
        : isAwaitingPlayerVerification(goal) ? '等你看看刚才那事成了没'
        : goal.status === 'waiting_player' ? '我在等你回话呢'
        : goal.status === 'waiting_world' ? '我在等时机呢'
        : goal.status === 'reconciling' ? '我在看看刚才那下怎么样了'
        : `我在忙你说的「${activity}」`;
      return this.notice('control_status', line, goal.owner) ?? '';
    }
    const stacked = this.state.goalStack?.length ?? 0;
    const queued = this.state.goalQueue?.length ?? 0;
    const backlogSuffix = stacked > 0 || queued > 0
      ? `（另有挂起 ${stacked} 个、排队 ${queued} 个）`
      : '';
    if (isOpenGoal(goal)) {
      const labels: Record<string, string> = {
        active: '执行中',
        reconciling: '对账中',
        waiting_world: '等待世界条件',
        waiting_player: '等待玩家回复',
        paused: '已暂停',
      };
      const statusLabel = isAwaitingPlayerVerification(goal)
        ? '已汇报待你核实'
        : (labels[goal.status] ?? goal.status);
      const batch = goal.pendingBatch;
      const actionText = batch
        ? (batch.skill ? `，正在执行技能 ${batch.skill.id}` : `，正在执行 ${batch.operations.map(o => o.type).join(' / ')}`)
        : '';
      return `当前任务【${statusLabel}】：${goal.objective}${actionText}${backlogSuffix}。`;
    }
    return `当前待命，没有进行中的目标${backlogSuffix}。`;
  }
  private control(action: 'cancel' | 'pause' | 'resume', player: string) {
    const goal = this.state.goal;
    if (isOpenGoal(goal) && goal.owner.toLowerCase() !== player.toLowerCase()) {
      // Any configured owner may stop for safety, but may not resume another player's work.
      if (action !== 'cancel') { this.direct(player, '当前任务属于另一位玩家。', 'busy'); return; }
    }
    this.epoch++; this.controlGeneration++; this.callAbort?.abort(); clearTimeout(this.wakeTimer);
    if (action !== 'resume') {
      this.reflexGeneration++; this.pendingReflex = undefined; this.combatSettleUntil = 0;
      this.state.pendingRequest = undefined;
      for (const item of this.inbox.splice(0)) item.resolve();
      this.scheduler.stop(action); this.controller.stop(action);
    }
    if (action === 'cancel' && goal) this.cognition.delete(goal);
    const cleared = action === 'cancel' ? clearGoalBacklog(this.state) : { clearedPreempted: 0, clearedQueued: 0 };
    const clearedTotal = cleared.clearedPreempted + cleared.clearedQueued;
    if (action === 'cancel' || action === 'resume') this.state.survivalAlert = undefined;
    if (goal && isOpenGoal(goal)) {
      if (action === 'resume') {
        const lastControl = [...this.state.events].reverse().find(e => e.goalId === goal.id && e.kind === 'control');
        const lastReason = typeof (lastControl?.data as { reason?: unknown } | undefined)?.reason === 'string'
          ? (lastControl!.data as { reason: string }).reason : '';
        const pausedForBudget = lastReason.includes('额度不足') || lastReason.includes('额度已用完');
        this.renewExecutionWindow(goal, 'player_resume', pausedForBudget);
        goal.noProgress = 0; goal.reconciliationFailures = 0; goal.readOnlySteps = 0; goal.positionProgress = {};
      }
      goal.revision++;
      goal.status = action === 'cancel' ? 'cancelled' : action === 'pause' ? 'paused' : goal.pendingBatch ? 'reconciling' : 'active';
      if (action === 'cancel' || action === 'pause') {
        this.recordGoalHistory(goal, action === 'cancel' ? 'cancelled' : 'paused');
      }
      try { this.record('control', { action, player, ...(clearedTotal ? { clearedBacklog: cleared } : {}) }); } catch { /* stop remains effective when storage is broken */ }
      this.direct(player, action === 'cancel'
        ? (clearedTotal > 0
          ? `已停止当前任务，并清空 ${clearedTotal} 个挂起/待办任务；正在结束的原生操作会保持占用直到释放。`
          : '已停止；正在结束的原生操作会保持占用直到释放。')
        : action === 'pause' ? '已暂停，进度已保留。' : '继续前先核对当前状态。',
        action === 'cancel' ? 'control_stop' : action === 'pause' ? 'control_pause' : 'control_resume');
      if (action === 'resume' && !this.storageFailed) this.kick();
    } else {
      if (!this.storageFailed) { try { this.record('control', { action, player, ...(clearedTotal ? { clearedBacklog: cleared } : {}) }); } catch { /* stop still succeeds */ } }
      this.direct(player, action === 'cancel'
        ? (clearedTotal > 0 ? `已停止，并清空 ${clearedTotal} 个挂起/待办任务。` : '已停止，尚未提交的指令也已取消。')
        : '当前没有可继续或暂停的活动目标。', action === 'cancel' ? 'control_stop' : 'control_no_goal');
    }
  }
  private executionBudget():AgentGoal['budget'] {
    return {calls:this.options.maxCalls ?? 60,operations:this.options.maxOperations ?? 128,activeMs:this.options.activeMs ?? 900_000};
  }
  /** Only a fresh owner instruction can open another bounded execution window. */
  private renewExecutionWindow(goal:AgentGoal, reason:string, freshInstruction=false) {
    if (!freshInstruction && goal.budget.calls >= 3 && goal.budget.operations >= 4 && goal.budget.activeMs > 0 && Date.now() < goal.deadline) return;
    const previous = {...goal.budget}, previousDeadline = goal.deadline;
    goal.budget = this.executionBudget();
    goal.deadline = Date.now() + (this.options.lifetimeMs ?? 86_400_000);
    this.record('memory',{reason:'execution_window_renewed',trigger:reason,previous,previousDeadline,
      budget:goal.budget,deadline:goal.deadline,preservedPendingBatch:goal.pendingBatch?.id});
  }
  private syncLongHorizonMilestones(goal: AgentGoal): void {
    syncBuildCheckpointFromEvents(goal, this.state.events);
    if (!goal.taskDag && !goal.milestones?.length) return;
    const res = evaluateAndAdvanceMilestones(goal, this.state.events, this.actions, Date.now(), this.options.persona, this.knowledge.tagRegistry);
    if (res.advanced.length > 0) {
      for (const m of res.advanced) {
        this.record('memory', {
          reason: 'milestone_completed',
          milestoneId: m.id,
          title: m.title,
          ...(m.summary ? { summary: m.summary } : {}),
        });
      }
      goal.noProgress = 0;
      goal.readOnlySteps = 0;
      this.save();
      // Natural mode stays quiet instead of narrating every milestone like a ticket system.
      if (res.summaryLine && this.options.persona?.dialogueMode !== 'natural') this.say(goal.owner, res.summaryLine);
    }
    // Phase 2: auto-inject bounded maintenance milestone on high-urgency bag full or critical tool wear.
    if (!goal.taskDag && isLongHorizonGoal(goal) && goal.milestones?.some(m => m.status === 'active')) {
      const latestObs = [...this.state.events].reverse().find(e => e.goalId === goal.id && e.kind === 'observation');
      const latestObsData = (latestObs?.data as any)?.data;
      const containerMem = publicEvidence(this.actions.query({ type: 'container_memory', limit: 8 }));
      const plan = evaluateLongHorizonMaintenance(goal, latestObsData, containerMem);
      if (plan.needed && plan.urgency === 'high') {
        const injected = injectMaintenanceMilestone(goal, plan);
        if (injected.injected && injected.milestone) {
          this.record('memory', {
            reason: 'maintenance_milestone_injected',
            kind: plan.kind,
            milestoneId: injected.milestone.id,
            title: injected.milestone.title,
          });
          this.save();
        }
      }
    }
  }
  private tryAutoRenewLongHorizon(goal: AgentGoal, trigger: string): boolean {
    const check = canAutoRenewLongHorizonWindow(goal, this.state.events, this.options.maxAutoRenewals ?? 10);
    if (!check.allowed || !goal.longHorizon) return false;
    const previous = { ...goal.budget };
    goal.budget = this.executionBudget();
    goal.longHorizon.renewals += 1;
    goal.longHorizon.lastProgressSignature = check.signature;
    this.record('memory', {
      reason: 'long_horizon_window_renewed',
      trigger,
      renewals: goal.longHorizon.renewals,
      maxRenewals: goal.longHorizon.maxRenewals,
      previous,
      budget: goal.budget,
    });
    this.save();
    return true;
  }
  private kick() {
    if (this.worker || this.closed || this.storageFailed) return;
    this.worker = this.run().catch(error => {
      this.options.diagnostics?.emit('runtime', 'error', 'V2 循环停止', error);
      this.scheduler.stop('V2 循环异常'); this.controller.stop('V2 循环异常');
      for (const entry of this.inbox.splice(0)) entry.resolve();
    }).finally(() => {
      this.worker = undefined;
      if (this.storageFailed) for (const entry of this.inbox.splice(0)) entry.resolve();
      if (!this.closed && !this.storageFailed && this.inbox.length) this.kick();
    });
  }
  private async run() {
    while (!this.closed && !this.storageFailed) {
      try {
        if (this.pendingReflex) { await this.runReflex(); continue; }
        if (this.inbox.length) { await this.consumeMessage(); continue; }
        const goal = this.state.goal;
        if (!isOpenGoal(goal) || !['active', 'reconciling'].includes(goal.status)) return;
        if (Date.now() >= goal.deadline) {
          this.pause('任务总时长上限已到，已暂停并保存进度；发送 !继续（或 !resume）可重新开启。未完成事项：' + goal.remaining.join('；'), 'paused_deadline'); return;
        }
        if (goal.budget.activeMs <= 0 || goal.budget.calls <= 0 || goal.budget.operations <= 0) {
          if (this.tryAutoRenewLongHorizon(goal, 'window_exhausted')) continue;
          const budgetReason = '本轮执行额度已用完，进度已保留；发送 !继续（或 !resume）可开启下一轮并先核对状态。未完成事项：' + goal.remaining.join('；');
          const audit = await this.auditContinuation(goal, 'budget_exhausted', budgetReason, this.epoch);
          if (audit.continued) continue;
          this.pause(budgetReason, 'paused_budget', audit.humanMessage); return;
        }
        if (this.controller.busy) { await delay(25); goal.budget.activeMs = Math.max(0, goal.budget.activeMs - 25); continue; }
        this.tryGlance();
        if (this.combatSettleUntil > 0) {
          if (Date.now() < this.combatSettleUntil) {
            const snap = this.actions.query({ type: 'snapshot', radius: 8 });
            const hostiles = snap.status === 'succeeded' ? ((snap.data as any)?.combatThreat?.nearbyHostileCount ?? 0) : 0;
            if (hostiles > 0) {
              this.checkSurvival();
              if (this.pendingReflex || this.inbox.length) continue;
              await delay(25);
              continue;
            }
          }
          this.combatSettleUntil = 0;
        }
        const start = Date.now();
        try { await this.step(); }
        finally {
          if (this.state.goal?.id === goal.id) { goal.budget.activeMs = Math.max(0, goal.budget.activeMs - (Date.now() - start)); this.save(); }
        }
      } catch (error) {
        if (this.closed) return;
        if (error instanceof Error && error.message === 'STALE_AGENT_TURN') continue;
        if (this.storageFailed) { this.direct(this.state.goal?.owner ?? this.inbox[0]?.message.player ?? '', '任务记录写入失败，已停止新增操作。', 'storage_error'); return; }
        const message = error instanceof Error ? error.message : String(error);
        this.record('error', { message });
        this.applyLivingEvent({ type: 'failure', reason: message });
        const openGoal = this.state.goal;
        if (isOpenGoal(openGoal)) {
          // If every programmatic check is already proven met (for example right after delivering
          // the finished item), settle cleanly instead of falsely telling the player we got stuck.
          if (this.tryAutoSettleGoal(openGoal, 'post_error_recovery')) continue;
          const fatal = message.includes('CORE_CONTEXT_LIMIT') || message.includes('BRAIN_PROMPTS_NOT_REVIEWED');
          const cog = this.forGoal(openGoal);
          cog.consecutiveModelErrors += 1;
          if (!fatal && cog.consecutiveModelErrors < 2 && openGoal.budget.calls >= 3 && Date.now() < openGoal.deadline) {
            this.save();
            continue;
          }
          this.pause(message.includes('CORE_CONTEXT_LIMIT')
            ? '当前要求或单份证据过大，压缩后仍无法处理；进度已保留，需要进一步缩小查询范围。'
            : '本轮处理失败，目标与进度已保留；可以继续后重试。');
        } else if (this.inbox.length === 0) return;
      }
    }
  }
  /** Single-writer protective burst. Reuses the scheduler/controller lease, never
   *  drains the goal's model budget, and never force-releases native work. */
  private async runReflex() {
    const pending = this.pendingReflex;
    if (!pending || pending.generation !== this.reflexGeneration) { this.pendingReflex = undefined; return; }
    const plan = pending;
    this.pendingReflex = undefined;
    this.reflexRunning = true;
    const goal = this.state.goal;
    const canRun = () => plan.generation === this.reflexGeneration && !this.closed && !this.storageFailed;
    try {
      this.record('memory', { reason: 'survival_reflex', stimulus: plan.stimulus, detail: plan.reason,
        triggerSnapshot: plan.snapshot, operations: plan.operations, recentReflexes: this.reflex?.recentCount() ?? 0 });
      // A cancelled native action may still hold the lease until it settles. Stop/pause invalidates this wait.
      const waitUntil = Date.now() + 3000;
      while (this.controller.busy && canRun() && Date.now() < waitUntil) await delay(25);
      if (!canRun()) return;
      if (this.controller.busy) {
        this.record('error', { code: 'REFLEX_LEASE_BUSY', stimulus: plan.stimulus });
      } else {
        const id = `reflex-${randomUUID()}`;
        if (!canRun()) return;
        try {
          this.scheduler.submit({ id, goal: `生存反射:${plan.stimulus}`, priority: 1000, deadline: Date.now() + 20_000,
            steps: plan.operations.map((operation, i) => ({ id: `r${i}`, actions: [{ type: 'operate', operation }], idempotent: false })),
            metadata: { agent: 'v2', reflex: plan.stimulus } });
          await this.scheduler.runUntilIdle?.(plan.operations.length + 1);
        } catch (error) {
          this.record('error', { code: 'REFLEX_FAILED', stimulus: plan.stimulus, message: error instanceof Error ? error.message : String(error) });
        }
        this.record('batch', this.scheduler.get(id));
      }
      // Hand back to L2: an interrupted active/waiting_world write stays durable for reconciliation.
      // Never un-pause a goal that the LLM or owner has already paused/handed back to player.
      const current = this.state.goal;
      if (current && goal && current.id === goal.id && isOpenGoal(current) && !['paused', 'waiting_player'].includes(current.status)) {
        if (current.pendingBatch) current.status = 'reconciling';
        this.save();
      }
      if (!canRun()) return;
      if (plan.stimulus === 'self_defense') {
        const cooldown = this.reflex?.selfDefenseCooldownMs ?? 750;
        this.combatSettleUntil = Date.now() + Math.min(1400, cooldown + Math.min(450, cooldown));
        return;
      }
      if (plan.stimulus === 'equip_armor' || plan.stimulus === 'shield_block') return;
      const freshSnapshot = this.actions.query({ type: 'snapshot', radius: 8 });
      const reading = freshSnapshot.status === 'succeeded' ? (freshSnapshot.data as any) : undefined;
      if (typeof reading?.health === 'number' && reading.health <= 0) {
        this.reflex?.reset();
        if (this.state.survivalAlert) {
          this.state.survivalAlert = undefined;
          this.save();
        }
        return;
      }
      const alert = this.reflex?.evaluateEscalation(reading, Date.now());
      if (alert && canRun()) {
        const activeGoal = this.state.goal;
        if (isOpenGoal(activeGoal) && !['paused', 'waiting_player'].includes(activeGoal.status)) {
          this.state.survivalAlert = alert;
          this.record('memory', { reason: 'survival_escalation', alert });
          if (activeGoal.status === 'waiting_world') {
            clearTimeout(this.wakeTimer);
            activeGoal.status = 'active';
            this.save();
            this.kick();
          }
        } else if (!isOpenGoal(activeGoal)) {
          this.state.survivalAlert = alert;
          this.record('memory', { reason: 'survival_escalation', alert });
          const recipient = this.state.recent.at(-1)?.player ?? this.options.owners?.[0];
          if (recipient) this.say(recipient, `【安全警告】${alert.summary}`, 'survival_warning');
        } else {
          this.record('memory', { reason: 'survival_escalation_suppressed_while_paused', alert });
        }
      }
    } finally {
      this.reflexRunning = false;
    }
  }
  private pruneStateEvents() {
    let obsSeen = 0;
    for (let i = this.state.events.length - 1; i >= 0; i--) {
      const ev = this.state.events[i]!;
      if (ev.kind !== 'observation' || !ev.data || typeof ev.data !== 'object') continue;
      obsSeen++;
      if (obsSeen <= 10) continue;
      const outer = ev.data as Record<string, unknown>;
      const inner = outer.data;
      if (!inner || typeof inner !== 'object') continue;
      const innerRecord = inner as Record<string, unknown>;
      if (innerRecord.surroundings !== undefined || (Array.isArray(innerRecord.entities) && innerRecord.entities.length > 0)) {
        const compacted: Record<string, unknown> = { ...innerRecord, entities: [] };
        delete compacted.surroundings;
        ev.data = { ...outer, data: compacted };
      }
    }
    if (this.state.events.length > 160) {
      const retained = activeAndRetainedGoalIds(this.state);
      this.state.events = this.state.events
        .filter(e => (e.goalId ? retained.has(e.goalId) : retained.size === 0))
        .slice(-1800);
    }
  }
  private save() {
    if (this.closed || this.storageFailed) return;
    this.state.worldModel = this.world.snapshot();
    this.state.sequence++;
    try { this.store.save(this.state); }
    catch (error) {
      this.storageFailed = true;
      const detail = error instanceof Error ? { name: error.name, message: error.message, code: (error as { code?: unknown }).code } : String(error);
      console.error('[AgentLoop] store.save failed:', detail);
      this.options.diagnostics?.emit('feedback', 'error', 'V2 任务存储失败', {
        error: detail,
        sequence: this.state.sequence,
        events: this.state.events.length,
      });
      this.callAbort?.abort();
      this.scheduler.stop('任务存储失败');
      this.controller.stop('任务存储失败');
      throw error;
    }
  }
  private record(kind: AgentEvent['kind'], data: unknown): AgentEvent {
    const goal = this.state.goal;
    const event: AgentEvent = { id: randomUUID(), at: Date.now(), goalId: goal?.id ?? null, revision: goal?.revision ?? 0, kind, data: publicEvidence(data) };
    this.state.events.push(event);
    this.pruneStateEvents();
    this.save();
    this.options.diagnostics?.emit(kind === 'assessment' ? 'feedback' : 'dispatch', 'info', `V2 ${kind}`, event);
    return event;
  }
  private recordGoalHistory(goal: AgentGoal, status: GoalHistoryEntry['status'], summary?: string) {
    const entry: GoalHistoryEntry = {
      id: goal.id,
      owner: goal.owner,
      objective: goal.objective,
      status,
      remaining: [...goal.remaining],
      ...(summary ? { summary: summary.slice(0, 400) } : {}),
      at: Date.now(),
    };
    const history = (this.state.goalHistory ?? []).filter(item => item.id !== goal.id);
    history.push(entry);
    this.state.goalHistory = history.slice(-16);
  }
  private notice(kind: NoticeKind, text: string, player?: string) {
    const persona = this.options.persona;
    return persona ? formatCompanionNotice(kind, text, persona, this.state.companionMemory, player) : text;
  }
  private speech(player: string, text: string, kind?: NoticeKind) {
    if (kind) return this.notice(kind, text, player);
    return this.options.persona ? sanitizePlayerSpeech(text, this.options.persona) : text;
  }
  // Direct controls remain available even if recording events fails.
  private direct(player: string, text: string, kind?: NoticeKind) {
    const clean = this.speech(player, text, kind);
    if (clean !== null) this.transport.send(player, clean);
  }
  private say(player: string, text: string, kind?: NoticeKind) {
    const clean = this.speech(player, text, kind)?.slice(0, 600);
    if (clean == null) return;
    const now = Date.now();
    if (
      this.lastSentReply
      && this.lastSentReply.player.toLowerCase() === player.toLowerCase()
      && this.lastSentReply.text.trim() === clean.trim()
      && now - this.lastSentReply.at < 3_000
    ) {
      this.options.diagnostics?.emit('reply', 'info', '跳过短时重复回复', { player, text: clean });
      return;
    }
    this.lastSentReply = { player, text: clean, at: now };
    this.record('reply', { player, text: clean });
    this.transport.send(player, clean);
  }
  /** What kept failing in this goal, newest first, so a pause tells the player the cause and not only the counter. */
  private recentFailureCodes(goal: AgentGoal): string[] {
    const reasons: Record<string, string> = {
      NO_PATH: '没有找到通往目标的路径', GOAL_NOT_REACHED: '导航结束但没有到达目标',
      NAV_NO_PROGRESS: '导航没有进展', NAV_SEARCH_TIMEOUT: '寻路超时', ASCENT_BLOCKED: '无法上升到目标高度',
      NOT_READY: '机器人未就绪', BUSY: '前一个动作仍在执行',
    };
    const codes: string[] = [];
    const add = (code: unknown) => {
      if (typeof code !== 'string' || codes.includes(code)) return;
      codes.push(code);
    };
    for (let i = this.state.events.length - 1; i >= 0 && codes.length < 3; i--) {
      const event = this.state.events[i];
      if (event.goalId !== goal.id) continue;
      if (event.revision !== undefined && event.revision < goal.revision) break;
      const data = event.data as any;
      // Stop collecting stale errors from before the most recent completed write batch.
      if (event.kind === 'batch' && data?.state === 'completed') break;
      if (event.kind === 'error') add(data?.code ?? data?.reason);
      if (event.kind === 'batch' && data?.state === 'failed')
        for (const effect of data?.lastResult?.partialEffects ?? []) add(effect?.error?.code ?? effect?.error?.message);
    }
    return codes.map(code => reasons[code] ? `${reasons[code]}（${code}）` : code);
  }
  private pause(reason: string, kind: NoticeKind = 'paused_no_progress', customHumanMessage?: string) {
    if (!this.state.goal) return;
    this.applyLivingEvent({ type: 'failure', reason });
    this.state.goal.status = 'paused';
    this.recordGoalHistory(this.state.goal, 'paused', reason);
    this.record('control', { reason });
    if (customHumanMessage && this.options.persona?.dialogueMode === 'natural') {
      this.say(this.state.goal.owner, sanitizePlayerSpeech(customHumanMessage, this.options.persona));
      return;
    }
    const pos = this.latestSnapshot()?.position;
    const posHint = pos ? `；位置=(${Math.floor(pos.x)}, ${Math.floor(pos.y)}, ${Math.floor(pos.z)})` : '';
    this.say(this.state.goal.owner, `${reason}${posHint}`, kind);
  }

  /**
   * Bounded LLM progress auditor: before halting a multi-step task on budget exhaustion or
   * no-progress limits, ask the reasoning model whether genuine intermediate progress is underway
   * and whether to grant another bounded execution window, or produce a human pause explanation.
   */
  private async auditContinuation(
    goal: AgentGoal,
    trigger: 'budget_exhausted' | 'no_progress',
    reason: string,
    epoch: number,
  ): Promise<{ continued: boolean; humanMessage?: string }> {
    if (!this.options.continuationAudit) return { continued: false };
    const client = this.options.model ?? this.options.director;
    if (!client) return { continued: false };
    const memory = this.forGoal(goal);
    const maxAudits = Math.max(0, Math.min(12, this.options.maxContinuationAudits ?? 5));
    const canGrant = memory.auditsUsed < maxAudits;

    const snapshot = this.latestSnapshot();
    const pos = snapshot?.position ? { x: Math.floor(snapshot.position.x), y: Math.floor(snapshot.position.y), z: Math.floor(snapshot.position.z) } : undefined;
    const inv = this.inventoryCounts(snapshot) ?? {};
    const recentBatches = this.state.events
      .filter(e => e.goalId === goal.id && (e.kind === 'batch' || e.kind === 'error'))
      .slice(-6)
      .map(e => {
        const d = e.data as any;
        if (e.kind === 'error') return { kind: 'error', code: d?.code, reason: String(d?.reason ?? d?.message ?? '').slice(0, 120) };
        return {
          kind: 'batch',
          state: d?.state,
          skill: d?.lastResult?.stepId === 'skill-0' ? (d?.steps?.[0]?.skill?.id ?? 'skill') : undefined,
          effects: (d?.lastResult?.partialEffects ?? []).slice(-3).map((fx: any) => ({
            op: fx?.data?.operation ?? fx?.type,
            status: fx?.status,
            err: fx?.error?.code,
          })),
        };
      });
    const dagNodes = goal.taskDag?.nodes ?? [];
    const dagSummary = dagNodes.length ? {
      total: dagNodes.length,
      done: dagNodes.filter(n => n.status === 'done').length,
      ready: dagNodes.filter(n => n.status === 'ready').slice(0, 4).map(n => n.title),
      blocked: dagNodes.filter(n => n.status === 'blocked').slice(0, 3).map(n => n.title),
    } : undefined;
    const persona = this.options.persona;
    const adapted = persona ? buildPersonaContext(persona, this.state.companionMemory, [], goal.owner) : undefined;

    const system = [
      '你是 Minecraft AI 伙伴的任务进度审验官。',
      '根据当前目标、背包、坐标、DAG/阶段进度与最近执行记录，判断任务是否在朝着玩家目标真实推进（例如为做烤鸡去砍树做木镐、挖圆石做熔炉属于正常多步推进，应放行；若连续多次原地失败或重复同一报错、缺乏必要前置条件需玩家协助，则应暂停）。',
      canGrant
        ? '只输出严格 JSON：{"decision":"continue"|"pause","grantCalls":10到60的整数,"grantOperations":24到200的整数,"reason":"简短审验理由","humanMessage":"仅当 decision=pause 时填写：用符合人设的真人自然口吻，告诉玩家你现在停在什么坐标、卡在什么问题、希望玩家帮什么（≤80字，禁止出现任何英文错误码或系统术语）"}'
        : '本任务自动续窗次数已达上限，本次必须输出 decision="pause"，只输出严格 JSON：{"decision":"pause","grantCalls":0,"grantOperations":0,"reason":"已达续窗上限","humanMessage":"用符合人设的真人自然口吻，告诉玩家目前完成了什么、停在什么坐标、还差什么，方便玩家决定是否继续（≤80字，禁止英文错误码）"}',
    ].join('\n');

    const user = JSON.stringify({
      trigger,
      reason,
      canGrant,
      auditsUsed: memory.auditsUsed,
      maxAudits,
      goal: {
        objective: goal.objective,
        remaining: goal.remaining,
        noProgress: goal.noProgress,
        budget: goal.budget,
      },
      position: pos,
      inventory: inv,
      dag: dagSummary,
      recentBatches,
      recentFailures: this.recentFailureCodes(goal),
      persona: adapted ? { name: adapted.name, playerAddress: adapted.playerAddress, preset: adapted.preset } : undefined,
    });

    const abort = new AbortController();
    this.callAbort = abort;
    try {
      const raw = await boundedComplete(
        client,
        { system, user, maxTokens: 260, temperature: 0.1, signal: abort.signal },
        8000,
      );
      this.check(epoch);
      const parsed = parseJsonObject(raw) as Record<string, unknown> | undefined;
      if (!parsed || typeof parsed !== 'object') return { continued: false };
      const verdict = parsed.decision;
      const auditReason = typeof parsed.reason === 'string' ? parsed.reason.slice(0, 200) : '';
      const humanMessage = typeof parsed.humanMessage === 'string' && parsed.humanMessage.trim()
        ? parsed.humanMessage.trim().slice(0, 200)
        : undefined;

      if (verdict === 'continue' && canGrant) {
        const grantCalls = Math.max(10, Math.min(60, Math.floor(Number(parsed.grantCalls) || 35)));
        const grantOperations = Math.max(24, Math.min(200, Math.floor(Number(parsed.grantOperations) || 100)));
        memory.auditsUsed += 1;
        goal.budget.calls += grantCalls;
        goal.budget.operations += grantOperations;
        goal.budget.activeMs = Math.max(goal.budget.activeMs, 300_000);
        goal.noProgress = 0;
        goal.readOnlySteps = 0;
        this.record('memory', {
          reason: 'continuation_audit_approved',
          trigger,
          auditsUsed: memory.auditsUsed,
          maxAudits,
          grantCalls,
          grantOperations,
          auditReason,
        });
        this.save();
        return { continued: true };
      }

      this.record('memory', {
        reason: 'continuation_audit_paused',
        trigger,
        auditsUsed: memory.auditsUsed,
        maxAudits,
        auditReason,
      });
      return { continued: false, humanMessage };
    } catch (error) {
      if (error instanceof Error && error.message === 'STALE_AGENT_TURN') throw error;
      return { continued: false };
    } finally {
      if (this.callAbort === abort) this.callAbort = undefined;
    }
  }
  private check(epoch: number) { if (this.closed || this.storageFailed || epoch !== this.epoch) throw new Error('STALE_AGENT_TURN'); }
  private async call<R extends BrainRole>(
    role: R,
    payload: unknown,
    epoch: number,
    semanticCheck?: (value: BrainResult<R>) => string | undefined,
  ): Promise<BrainResult<R>> {
    this.check(epoch);
    this.brain.assertReady(role);
    const contextLimit=this.options.maxContextBytes ?? 64_000;
    payload = packAgentContext(payload,contextLimit);
    let problem: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const goal = this.state.goal;
      // User interaction has its own bound (message rate + max 2 schema attempts per role).
      // A spent/expired execution budget must never disable questions or replacement commands.
      if (isOpenGoal(goal) && (payload as {trigger?:string})?.trigger !== 'player_message') {
        if (goal.budget.calls <= 0 || Date.now() >= goal.deadline) throw new Error('V2_CALL_BUDGET');
        goal.budget.calls--; this.save();
      }
      this.check(epoch);
      const abort = new AbortController(); this.callAbort = abort;
      this.options.diagnostics?.emit('model', 'start', `V2 ${role} 输入`, { promptVersion: AGENT_PROMPT_VERSION, payload, problem });
      let response;
      this.llmInFlight = true;
      try { response = await this.brain.infer(role, payload, abort.signal, problem); }
      catch (error) {
        this.options.diagnostics?.emit('model', 'error', `V2 ${role} 调用失败`, {
          role,
          attempt,
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        });
        this.check(epoch);
        throw error;
      }
      finally {
        this.llmInFlight = false;
        if (this.callAbort === abort) this.callAbort = undefined;
      }
      this.check(epoch);
      this.options.diagnostics?.emit('model', 'ok', `V2 ${role} 输出`, {
        text: response.raw, route: response.route, ...(response.fallbackFromSimple ? { fallbackFromSimple: true } : {}),
      });
      if (response.result.ok) {
        const decision = response.result.value;
        const hint = stationProblem(decision, this.knowledge, this.options.learnedSkills) ?? consumePrerequisite(decision, this.latestSnapshot()) ?? semanticCheck?.(decision);
        if (!hint) return response.result.value;
        if (attempt === 0) {
          problem = hint;
          this.options.diagnostics?.emit('validation', 'blocked', '语义纠偏重决策', { role, hint });
          continue;
        }
        if (hint.startsWith('FACT_CONFLICT')) {
          this.record('error', { code: 'FACT_CONFLICT', reason: hint });
          if (/饱食度已满/.test(hint)) {
            const owner = this.state.goal?.owner ?? (payload as { player?: string })?.player;
            const text = (this.options.persona
              ? formatCompanionNotice('food_full', hint, this.options.persona, this.state.companionMemory, owner)
              : null) ?? '我现在饱得慌（20/20），实在塞不下啦，先揣兜里等饿了再吃。';
            return { kind: 'respond', text } as BrainResult<R>;
          }
          return { kind: 'respond', text: '这件事我还没法确认。' } as BrainResult<R>;
        }
        this.record('error', { code: 'UNCOMMITTED_ACTION_REPLY', reason: hint });
        return response.result.value;
      }
      problem = response.result.correction;
    }
    throw new Error('V2_MODEL_SCHEMA_INVALID');
  }
  private pauseStalledMovement(goal: AgentGoal) {
    if (!positionMovementStalled(goal)) return false;
    this.pause('连续移动未接近目标位置，已暂停；请核对坐标、朝向和路径，不要继续盲走。剩余：' + goal.remaining.join('；'), 'paused_stalled_move');
    return true;
  }
  private latestSnapshot() {
    const result = [...this.state.events].reverse().find(e => e.kind === 'observation')?.data as any;
    return result?.status === 'succeeded' ? result.data : undefined;
  }

  private inventoryCounts(snapshot: any): Record<string, number> | undefined {
    if (!Array.isArray(snapshot?.inventory)) return;
    const totals: Record<string, number> = {};
    for (const item of snapshot.inventory) {
      if (item?.name && Number.isSafeInteger(item.count)) totals[item.name] = (totals[item.name] ?? 0) + item.count;
    }
    return totals;
  }

  private trackPlayer(snapshot: unknown, owner?: string) {
    const data = snapshot as WorldObservation;
    if (!data?.position || typeof data.dimension !== 'string') return;
    for (const entity of data.entities ?? []) {
      if (!entity.username || !('id' in entity) || typeof entity.id !== 'number') continue;
      if (owner && entity.username.toLowerCase() !== owner.toLowerCase()) continue;
      Object.assign(entity, this.options.playerDetails?.(entity.id));
    }
    return this.world.recordObservation(data, owner);
  }

  private observe(speaker?: string) {
    const result = this.actions.query({ type: 'snapshot', radius: 16 });
    if (result.status === 'succeeded') {
      const data = publicEvidence(result.data) as any;
      const goal = this.state.goal;
      this.trackPlayer(data, speaker ?? goal?.owner ?? this.state.recent.at(-1)?.player);
      if (goal) {
        updatePositionProgress(goal, data);
        goal.lastState = observationStateHash(data);
      }
    }
    return this.record('observation', result);
  }

  // Progress is advisory. The finish path still runs independent program checks.
  private trackProgress(goal: AgentGoal) {
    const snapshot = this.latestSnapshot();
    const memory = this.forGoal(goal);
    const inventory = this.inventoryCounts(snapshot) ?? {};
    const checks = goal.criteria.flatMap(c => c.checks ?? []);
    const receipts = goalReceiptsFromEvents(this.state.events, goal.id);
    let targetItems = 0, verifiedChecks = 0;
    for (const check of checks) {
      if (check.kind === 'inventory_at_least' || check.kind === 'collected_at_least') {
        const totals = check.kind === 'inventory_at_least' ? inventory : goal.collectionTotals ?? {};
        const count = Object.entries(totals).reduce((sum, [name, n]) => sum + (matchesItemSpec(name, check.item, this.knowledge.tagRegistry) ? n : 0), 0);
        targetItems += Math.min(check.count, count);
        if (count >= check.count) verifiedChecks++;
      } else if (check.kind === 'health_at_least') {
        if (snapshot?.health >= check.health) verifiedChecks++;
      } else if (check.kind !== 'block_nearby' && check.kind !== 'block_is') {
        // Reuse the current observation. Spatial scans are reserved for real acceptance.
        const cached = { query: () => ({ status: snapshot ? 'succeeded' : 'failed', data: snapshot }) };
        if (verifyGoalCheck(check, cached, goal.collectionTotals, receipts, this.knowledge.tagRegistry).value === true) verifiedChecks++;
      }
    }
    const before = memory.progress.taskProgress;
    memory.progress.observe({ verifiedChecks, targetItems, doneBlocks: goal.longHorizon?.projectCheckpoint?.doneBlocks ?? 0,
      discovery: memory.discovery, effectiveStrategy: memory.effectiveStrategy });
    memory.discovery = memory.effectiveStrategy = undefined;

    // Count real intermediate sub-goal progress (DAG nodes completed, newly acquired/crafted items,
    // collection totals, and crafting/smelting receipts) so multi-step chains like
    // chicken -> wood -> pickaxe -> cobblestone -> furnace -> cooked_chicken never false-trigger noProgress.
    const doneDagNodes = (goal.taskDag?.nodes ?? []).filter(n => n.status === 'done').length;
    const receiptCount = (receipts.crafts?.length ?? 0) + (receipts.smelts?.length ?? 0) + (receipts.deliveries?.length ?? 0) + receipts.deposits.length;
    const collectedTotal = Object.values(goal.collectionTotals ?? {}).reduce(
      (sum, val) => sum + (typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 0),
      0,
    );
    let intermediateAdvanced = false;
    if (memory.lastDoneDagNodes !== undefined && doneDagNodes > memory.lastDoneDagNodes) intermediateAdvanced = true;
    if (memory.lastReceiptCount !== undefined && receiptCount > memory.lastReceiptCount) intermediateAdvanced = true;
    if (memory.lastCollectedTotal !== undefined && collectedTotal > memory.lastCollectedTotal) intermediateAdvanced = true;
    if (memory.prevInventory) {
      for (const [item, count] of Object.entries(inventory)) {
        if (count > (memory.prevInventory[item] ?? 0)) {
          intermediateAdvanced = true;
          break;
        }
      }
    }
    memory.lastDoneDagNodes = doneDagNodes;
    memory.lastReceiptCount = receiptCount;
    memory.lastCollectedTotal = collectedTotal;
    if (snapshot) memory.prevInventory = { ...inventory };

    if (memory.progress.taskProgress > before || intermediateAdvanced) goal.noProgress = 0;
  }

  private strategyContext(goal: AgentGoal, decision: AgentDecision, snapshot = this.latestSnapshot()): StrategyContext {
    const targetPositions: Record<string, WorldObservation['position']> = {};
    for (const e of this.state.events.slice(-64)) {
      if (e.goalId !== goal.id || (e.kind !== 'query' && e.kind !== 'observation')) continue;
      const data = e.kind === 'query' ? (e.data as any)?.result?.data : (e.data as any)?.data;
      for (const t of [data?.target, ...(data?.targets ?? []), ...(data?.entities ?? [])]) {
        if (t?.ref && t.position) targetPositions[t.ref] = t.position;
      }
    }
    const inventory = this.inventoryCounts(snapshot);
    const items = JSON.stringify(decision.kind === 'skill' ? decision.invocation : decision.kind === 'propose' ? decision.operations : {});
    const build = decision.kind === 'skill' && decision.invocation.id === 'build_blueprint';
    // A recipe invocation names the output, but a shortage is resolved by changes to its inputs.
    const skill = decision.kind === 'skill' ? decision.invocation : undefined;
    const output = skill?.id === 'craft_item' ? skill.params.item
      : skill?.id === 'mek_metallurgic_infuse' ? skill.params.output : undefined;
    const inputs = output && isValidResourceOrTagSpec(output)
      ? this.knowledge.recipeProvider.lookupNonNative(output).flatMap(r => r.ingredients) : [];
    const tags = this.knowledge.tagRegistry;
    const relevantInventory = inventory && Object.fromEntries(Object.entries(inventory).filter(([name]) =>
      (build && /(?:_planks|_log|_stairs|_slab|_brick[s]?|stone|glass|dirt|_door|_fence|scaffolding)$/.test(name))
      || (skill?.id === 'mek_metallurgic_infuse' && (name === 'redstone' || name === INFUSER))
      || (skill?.id === 'mek_power_line' && [WIND, INFUSER, CABLE].includes(name))
      || (skill?.id === 'mek_logistics_line' && [PIPE, 'barrel', 'hopper', 'cobblestone'].includes(name))
      || inputs.some(i => (!i.kind || i.kind === 'item') && tags.matchesItem(name, i.spec)
        && (!i.exclude || !tags.matchesItem(name, i.exclude)))
      || items.includes(JSON.stringify(name)) || goal.criteria.some(c => c.checks?.some(check =>
        'item' in check && matchesItemSpec(name, check.item, this.knowledge.tagRegistry)))));
    return { goalId: goal.id, dimension: snapshot?.dimension, botPos: snapshot?.position, targetPositions,
      relevantInventory, relevantBlocks: decision.kind === 'propose' ? snapshot?.heldItem?.name : undefined };
  }

  private context(extra: Record<string, unknown> = {}) {
    const goal = this.state.goal;
    const failureScene = this.lastFailureScene
      && goal
      && this.lastFailureScene.goalId === goal.id
      && this.lastFailureScene.revision === goal.revision
      ? { capturedAt: this.lastFailureScene.capturedAt, reason: this.lastFailureScene.reason, ...((this.lastFailureScene.grid && typeof this.lastFailureScene.grid === 'object') ? this.lastFailureScene.grid as Record<string, unknown> : {}) }
      : undefined;
    return buildDecisionContext({
      ...this.knowledge,
      persona: this.options.persona,
      worldModel: this.world, strategyGuard: goal ? this.forGoal(goal).guard : undefined,
      runningId: this.runningBatch() ?? null, targetSource: this.targetSource(this.runningBatch()),
      state: this.state,
      actions: this.actions,
      skills: this.options.skills,
      learnedSkills: this.options.learnedSkills,
      capabilities: this.options.capabilities,
      livingState: projectLivingState(this.living, Date.now()),
      extra: { ...(failureScene ? { failureScene } : {}), ...extra },
    });
  }
  private async consumeMessage() {
    const entry = this.inbox.shift()!;
    const { message } = entry;
    const epoch = this.epoch;
    const controlGeneration = this.controlGeneration;
    let committed = false;
    try {
      this.state.recent.push({ player: message.player, text: message.text, at: message.receivedAt });
      this.state.recent = this.state.recent.slice(-16);
      this.record('message', message); this.observe(message.player);
      const consumedAlertId = this.state.survivalAlert?.id;
      const followingNow = this.state.goal?.pendingBatch?.skill?.id === 'follow_player_for';
      const arrivalOrStartCue = /^(?:到了|到这|到地方了?|这儿|这里|就在这儿?|在这儿?|种地去?|开种|开干|开始|干活|动手|就在这里|行了|好了|停这|停下吧|可以了|开始吧|种吧)[。！!\s]*$/u.test(message.text.trim());
      const context = this.context({ trigger: 'player_message', message });
      const route = await this.call(
        'decision',
        context,
        epoch,
        value => {
          if (value.kind === 'remember') return this.speechProblem(value.reply, context.factLedger as FactLedger, message.player);
          if (value.kind !== 'respond') return undefined;
          const hint = this.speechProblem(value.text, context.factLedger as FactLedger, message.player);
          if (hint) return hint;
          if (followingNow && arrivalOrStartCue) {
            return '当前正在执行限时跟随 follow_player_for，玩家已经说“到了/这里/种地/开始”示意停下并开始干活。只输出 respond 不会中断跟随！请立刻输出 goal(mode="amend") 结束跟随并进入实际操作（例如种地直接用 run_script 调用 await sim.farm() 清雪、犁草地并播种）。';
          }
          return detectUncommittedActionPromise(value.text);
        },
      );
      const current = this.state.goal;
      if (route.kind === 'control') { this.control(route.action, message.player); return; }
      if (route.kind === 'respond') {
        if (!isOpenGoal(current) && consumedAlertId && this.state.survivalAlert?.id === consumedAlertId) {
          this.state.survivalAlert = undefined; this.save();
        }
        this.say(message.player, route.text); return;
      }
      if (route.kind === 'remember') {
        const results = applyCompanionMemoryOps(this.state, route.operations, message.player);
        if (this.state.pendingRequest?.player === message.player) this.state.pendingRequest = undefined;
        if (!isOpenGoal(current) && consumedAlertId && this.state.survivalAlert?.id === consumedAlertId) {
          this.state.survivalAlert = undefined;
        }
        this.record('memory', { reason: 'companion_memory_updated', operations: route.operations, results, messageId: message.id });
        this.say(message.player, route.reply);
        return;
      }
      if (route.kind === 'ask') {
        this.state.pendingRequest = { player: message.player, id: message.id, text: message.text, at: message.receivedAt };
        this.say(message.player, route.question); return;
      }
      if (route.kind !== 'goal') {
        this.record('error',{code:'MESSAGE_DECISION_SCOPE',reason:'新消息先确定目标或回复，不直接执行工具'});
        this.say(message.player,'这次消息未形成有效目标，尚未提交新操作。', 'error_retry'); return;
      }
      if (isOpenGoal(current) && current.owner.toLowerCase() !== message.player.toLowerCase()) {
        this.say(message.player, '正在处理另一位玩家的目标，请等它结束。', 'busy'); return;
      }
      const startGoal = async () => {
        const goal = this.state.goal!;
        const acceptedEpoch = this.epoch;
        committed = true;
        // The message is accepted. Keep the worker (not the chat caller) responsible for settling work.
        entry.resolve();
        if (route.speech) {
          const ledger = executionLedger(this.state, this.latestSnapshot() ?? {});
          this.emitCompanionSpeech(message.player, route.speech, ledger, 'goal');
        }
        if (!route.firstStep || goal.status !== 'active' || goal.pendingBatch || this.activeBatch
          || this.controller.busy || this.pendingReflex || this.inbox.length || goal.budget.operations <= 0
          || goal.budget.activeMs <= 0 || Date.now() >= goal.deadline) return;
        this.check(acceptedEpoch);
        const started = Date.now();
        try {
          this.observe();
          await this.executeDecision(route.firstStep, acceptedEpoch, true);
        } finally {
          goal.budget.activeMs = Math.max(0, goal.budget.activeMs - (Date.now() - started));
          this.save();
        }
      };
      const createGoal = (): AgentGoal => {
        const pending = this.state.pendingRequest?.player === message.player ? this.state.pendingRequest : undefined;
        const horizonFields = route.horizon ? {
          horizon: route.horizon,
          ...(route.horizon === 'long' || route.horizon === 'open_ended' ? {
            longHorizon: {
              renewals: 0,
              maxRenewals: this.options.maxAutoRenewals ?? 10,
              deathCount: 0,
            },
          } : {}),
        } : {};
        return {
          inventoryBaseline: this.inventoryCounts(this.latestSnapshot()),
          id: randomUUID(), owner: message.player, revision: 1, originalRequest: pending?.text ?? message.text,
          messages: [...(pending ? [{ id: pending.id, text: pending.text, at: pending.at }] : []),
            { id: message.id, text: message.text, at: message.receivedAt }],
          objective: route.objective, criteria: route.criteria, assumptions: route.assumptions,
          remaining: route.criteria.map(c => c.text), status: 'active', createdAt: Date.now(),
          deadline: Date.now() + (this.options.lifetimeMs ?? 86_400_000), budget: this.executionBudget(),
          noProgress: 0, lastState: '', collectionTotals: {}, collectionBatches: [],
          ...horizonFields,
        };
      };
      if (route.mode === 'queue') {
        const nextGoal = createGoal();
        const res = enqueueNextGoal(this.state, nextGoal);
        if (!res.ok) {
          this.record('error', { code: res.code, reason: res.reason, messageId: message.id });
          this.say(message.player, res.reason, 'backlog_full'); return;
        }
        if (this.state.pendingRequest?.player === message.player) this.state.pendingRequest = undefined;
        if (res.queued) {
          this.record('memory', { reason: 'queue', queuedGoalId: nextGoal.id, position: res.position, messageId: message.id });
          if (this.options.persona?.dialogueMode === 'natural' && route.speech?.trim()) {
            this.say(message.player, route.speech.trim());
          } else {
            this.say(message.player, `已加入待办队列（第 ${res.position} 位）：${nextGoal.objective}，当前任务完成后会自动开始。`, 'queue_enqueued');
          }
          return;
        }
        if (res.finalized) {
          this.recordGoalHistory(res.finalized, 'completed', res.finalized.assessment?.summary);
        }
        clearTimeout(this.wakeTimer);
        this.state.survivalAlert = undefined;
        this.epoch++;
        this.record('memory', { reason: 'queue', startedImmediately: true, ...(res.finalized ? { finalizedGoalId: res.finalized.id } : {}), messageId: message.id });
        await startGoal(); return;
      }
      if (route.mode === 'preempt') {
        const nextGoal = createGoal();
        const res = preemptCurrentGoal(this.state, nextGoal);
        if (!res.ok) {
          this.record('error', { code: res.code, reason: res.reason, messageId: message.id });
          this.say(message.player, res.reason, 'backlog_full'); return;
        }
        clearTimeout(this.wakeTimer);
        this.state.pendingRequest = undefined;
        this.state.survivalAlert = undefined;
        if (this.activeBatch) this.scheduler.cancel(this.activeBatch, '玩家插队目标');
        this.epoch++;
        if (res.finalized) {
          this.recordGoalHistory(res.finalized, 'completed', res.finalized.assessment?.summary);
          this.record('memory', { reason: 'new', finalizedGoalId: res.finalized.id, messageId: message.id });
          await startGoal(); return;
        }
        this.record('memory', { reason: 'preempt', suspendedGoalId: res.suspended?.id, messageId: message.id });
        if (res.suspended) {
          this.recordGoalHistory(res.suspended, 'preempted');
          // Avoid sending two back-to-back replies when startGoal() will already speak route.speech.
          if (!(this.options.persona?.dialogueMode === 'natural' && route.speech?.trim())) {
            this.say(message.player, `已暂时挂起「${res.suspended.objective}」，先处理：${nextGoal.objective}`, 'preempt_suspend');
          }
        }
        await startGoal(); return;
      }
      clearTimeout(this.wakeTimer);
      if (current) this.cognition.delete(current);
      if (isOpenGoal(current) && route.mode === 'amend') {
        current.inventoryBaseline = this.inventoryCounts(this.latestSnapshot());
        const objectiveChanged = current.objective.trim() !== route.objective.trim();
        current.revision++; current.messages.push({ id: message.id, text: message.text, at: message.receivedAt });
        current.objective = route.objective; current.criteria = route.criteria; current.assumptions = route.assumptions;
        if (route.horizon) current.horizon = route.horizon;
        if ((current.horizon === 'long' || current.horizon === 'open_ended') && !current.longHorizon) {
          current.longHorizon = { renewals: 0, maxRenewals: this.options.maxAutoRenewals ?? 10, deathCount: 0 };
        }
        if (current.longHorizon) current.longHorizon.checkpointPrompted = false;
        if (objectiveChanged && (current.taskDag || current.milestones?.length)) {
          // Clear outdated pre-amend milestones so stale progress templates cannot contradict the amended objective.
          current.milestones = undefined;
          delete current.taskDag;
        }
        this.renewExecutionWindow(current,'player_amend',current.status==='paused');
        current.remaining = route.criteria.map(c => c.text); current.status = current.pendingBatch ? 'reconciling' : 'active'; current.assessment = undefined;
        current.noProgress = 0; current.reconciliationFailures = 0; current.readOnlySteps = 0; current.positionProgress = {};
      } else {
        if (isOpenGoal(current)) {
          if (isAwaitingPlayerVerification(current)) {
            current.status = 'completed';
            this.recordGoalHistory(current, 'completed', current.assessment?.summary);
          } else {
            current.status = 'cancelled';
            this.recordGoalHistory(current, 'cancelled');
            this.record('control', { reason: '玩家替换目标', messageId: message.id });
          }
        }
        this.state.goal = createGoal();
      }
      this.state.pendingRequest = undefined;
      this.state.survivalAlert = undefined;
      if (this.activeBatch) this.scheduler.cancel(this.activeBatch, '玩家修订目标');
      this.epoch++; this.record('memory', { reason: route.mode, messageId: message.id });
      await startGoal();
    } catch (error) {
      if (committed) throw error; // Never requeue an accepted goal after an interrupted first step.
      if (error instanceof Error && error.message === 'STALE_AGENT_TURN') {
        // Newer messages invalidate model output, but retain the earlier request for rerouting.
        if (controlGeneration === this.controlGeneration && !this.closed) this.inbox.unshift(entry);
        return;
      }
      if (!this.storageFailed) this.say(message.player, error instanceof Error && error.message === 'BRAIN_PROMPTS_NOT_REVIEWED'
        ? '大脑配置等待管理员审阅启用；停止和暂停仍可使用。'
        : '消息处理暂时失败，没有提交新操作；请稍后重试。',
        error instanceof Error && error.message === 'BRAIN_PROMPTS_NOT_REVIEWED' ? 'review_pending' : 'error_retry');
      if (this.storageFailed) throw error;
    } finally { entry.resolve(); }
  }
  private async step() {
    const epoch = this.epoch, goal = this.state.goal!;
    this.observe();
    this.syncLongHorizonMilestones(goal);
    this.trackProgress(goal);
    // The specialized read-only and coordinate guards own their final diagnostic turn.
    const readOnly = (goal.readOnlySteps ?? 0) > 0 && !this.forGoal(goal).guard.getPromptDigest(1).recentFailures.length;
    if (goal.noProgress >= 6 && !positionMovementStalled(goal) && !(readOnly && goal.noProgress <= 8)) {
      if (this.tryAutoSettleGoal(goal, 'no_progress_already_met', true)) return;
      const failed = this.recentFailureCodes(goal);
      const stallReason = '连续尝试未产生有效进展，已暂停' + (failed.length ? '；最近失败：' + failed.join('、') : '') + '；剩余：' + goal.remaining.join('；');
      const audit = await this.auditContinuation(goal, 'no_progress', stallReason, epoch);
      if (!audit.continued) {
        this.pause(stallReason, 'paused_no_progress', audit.humanMessage);
        return;
      }
    }
    const consumedAlertId = this.state.survivalAlert?.id;
    const context = this.context({ trigger: 'goal_step' });
    const decision = await this.call('decision', context, epoch, value => {
      // Programmatic-first finish gate: if every checkable criterion is already verified true,
      // never reject `finish` with a prose regex (applyAssessment will ground/soften the final reply).
      // If programmatic criteria are still unmet (e.g. a failed build claiming it succeeded),
      // keep strict FactLedger semantic correction active.
      const finishAlreadyMet = value.kind === 'finish' && areAllGoalCriteriaProgrammaticallyMet({
        goal,
        events: this.state.events,
        actions: this.actions,
        controllerBusy: this.controller.busy,
        tagRegistry: this.knowledge.tagRegistry,
      }).met;
      const speech = value.kind === 'respond' ? value.text
        : value.kind === 'finish' ? (finishAlreadyMet ? undefined : value.assessment.summary)
          : value.kind === 'plan_progress' ? value.report
            : value.kind === 'remember' ? value.reply : undefined;
      if (speech) {
        const hint = this.speechProblem(speech, context.factLedger as FactLedger, goal.owner);
        if (hint) return hint;
      }
      if (value.kind === 'respond') return detectUncommittedActionPromise(value.text, 'goal_step');
      if (value.kind === 'control' && value.action === 'resume' && (goal.status === 'active' || goal.status === 'reconciling')) {
        return `当前目标已处于 ${goal.status} 状态，无需再输出 control(resume)；请直接输出下一步执行动作（propose/skill/plan/query）或结束/询问玩家。`;
      }
      if (value.kind === 'plan_progress' && this.forGoal(goal).consecutivePlanProgress >= 2) {
        return '已连续两轮更新 plan_progress，请不要继续空转改计划；请直接输出下一步实际执行动作（skill / propose / query）推进任务。';
      }
      return undefined;
    });
    const cog = this.forGoal(goal);
    cog.consecutiveModelErrors = 0;
    cog.consecutivePlanProgress = decision.kind === 'plan_progress' ? cog.consecutivePlanProgress + 1 : 0;
    if (this.glancing) {
      this.options.onWorkStart?.();
      // An aborted look can return while Mineflayer still holds the native lease.
      while (this.controller.busy) {
        this.check(epoch);
        await delay(10);
      }
      this.check(epoch);
    }
    goal.noProgress++;
    if (consumedAlertId && this.state.survivalAlert?.id === consumedAlertId && !['reconcile', 'query', 'read_evidence', 'remember'].includes(decision.kind)) {
      this.state.survivalAlert = undefined;
      this.save();
    }
    const readOnlyGuard = advanceReadOnlyStepGuard(goal, decision);
    if (readOnlyGuard.exceeded) {
      if (this.tryAutoSettleGoal(goal, 'readonly_already_met', true)) return;
      this.pause(readOnlyGuard.reason!, 'paused_readonly');
      return;
    }
    if ((decision.kind === 'propose' || decision.kind === 'skill' || decision.kind === 'plan_progress') && decision.speech) {
      this.emitCompanionSpeech(goal.owner, decision.speech, context.factLedger as FactLedger, 'progress');
    }
    if (['query','read_evidence','propose','plan','skill'].includes(decision.kind)) { await this.executeDecision(decision, epoch); return; }
    if (decision.kind === 'plan_progress') {
      let applied: ReturnType<typeof applyPlanProgress>;
      try {
        applied = applyPlanProgress(goal, decision, this.options.maxAutoRenewals ?? 10,
          params => queryTaskDag(this.actions, params, this.knowledge).dag);
      } catch (error) {
        this.record('error', { code: 'INVALID_TASK_DAG', reason: String(error).slice(0, 600) });
        return;
      }
      this.record('memory', {
        reason: 'plan_progress',
        horizon: goal.horizon,
        activeMilestone: applied.activeMilestone?.id,
        notebookKeys: Object.keys(goal.notebook ?? {}),
      });
      if (decision.report && !decision.speech) this.say(goal.owner, decision.report);
      this.syncLongHorizonMilestones(goal);
      return;
    }
    if (decision.kind === 'remember') {
      const results = applyCompanionMemoryOps(this.state, decision.operations, goal.owner);
      this.record('memory', { reason: 'companion_memory_updated', operations: decision.operations, results });
      return;
    }
    if (decision.kind === 'search_memory') {
      const requestedKinds = decision.kinds ?? ['landmarks', 'preferences', 'lessons', 'episodes', 'skills'];
      const memoryKinds = requestedKinds.filter((k): k is CompanionMemoryKind => k !== 'skills');
      const limit = decision.limit ?? 10;
      const hits = memoryKinds.length > 0
        ? searchCompanionMemory(this.state.companionMemory, decision.query, { kinds: memoryKinds, limit })
        : [];
      const skillHits = requestedKinds.includes('skills')
        ? (this.options.learnedSkills?.retrieve(decision.query, Math.min(8, limit)) ?? [])
        : [];
      if (hits.length || skillHits.length) this.forGoal(goal).discovery = stateSignature([hits, skillHits]);
      this.record('memory', {
        reason: 'search_memory',
        query: decision.query,
        kinds: requestedKinds,
        hits,
        ...(requestedKinds.includes('skills') ? { skills: skillHits } : {}),
      });
      return;
    }
    if (decision.kind === 'finish') { this.applyAssessment(decision.assessment, context.factLedger as FactLedger); return; }
    if (decision.kind === 'control') {
      if (decision.action === 'resume' && (goal.status === 'active' || goal.status === 'reconciling')) {
        this.record('memory', { reason: 'redundant_resume_ignored', status: goal.status });
        const guard = advanceReadOnlyStepGuard(goal, { kind: 'wait', milliseconds: 100, reason: 'redundant_resume_ignored' });
        if (guard.exceeded) this.pause(guard.reason!, 'paused_readonly');
        return;
      }
      this.control(decision.action, goal.owner);
      return;
    }
    if (decision.kind === 'respond') { goal.status='waiting_player'; this.say(goal.owner,decision.text); return; }
    if (decision.kind === 'goal') { this.record('error',{code:'GOAL_DECISION_SCOPE',reason:'自主执行轮不能改写玩家目标'}); return; }
    if (decision.kind === 'reconcile') {
      const checked = evaluateReconciliation({
        goal, events: this.state.events, evidenceIds: decision.evidenceIds, controllerBusy: this.controller.busy,
      });
      if (checked.ok) {
        goal.pendingBatch = undefined;
        goal.reconciliationFailures = 0;
        goal.noProgress = Math.max(0, goal.noProgress - 1);
        goal.status = 'active';
        this.record('memory', { reconciliation: decision });
      } else {
        goal.reconciliationFailures = (goal.reconciliationFailures ?? 0) + 1;
        this.record('error', { reason: checked.reason, code: checked.code, eligibleFreshEvidenceIds: checked.eligibleFreshEvidenceIds });
        if (goal.reconciliationFailures >= 3) this.pause('连续三次对账证据无效，已暂停并保留未确认操作，避免重复执行。', 'paused_reconcile');
      }
      return;
    }
    if (decision.kind === 'ask') {
      if (goal.longHorizon) {
        goal.longHorizon.checkpointPrompted = false;
        goal.longHorizon.lastCheckpointCollected = Object.values(goal.collectionTotals ?? {}).reduce((a, b) => a + b, 0);
      }
      goal.status = 'waiting_player'; this.record('control', decision); this.say(goal.owner, decision.question); return;
    }
    if (decision.kind === 'blocked') { this.pause(decision.reason); return; }
    if (decision.kind !== 'wait') return;
    goal.noProgress = Math.max(0, goal.noProgress - 1);
    goal.status = 'waiting_world'; goal.wakeAt = Date.now() + decision.milliseconds; this.record('control', decision);
    this.wakeTimer = setTimeout(() => {
      if (this.closed || this.storageFailed || this.state.goal?.id !== goal.id || goal.status !== 'waiting_world') return;
      goal.status = 'active'; this.kick();
    }, decision.milliseconds);
  }
  private checkStrategy(goal: AgentGoal, decision: AgentDecision, ctx: StrategyContext) {
    const check = this.forGoal(goal).guard.checkBeforeExecute(decision, ctx);
    if (!check.allowed) this.record('error', check);
    return check;
  }

  /** Direct and staged model queries share the same compact, non-factual DAG preview. */
  private modelQuery(query: Extract<AgentDecision, { kind: 'query' }>['query']): ReturnType<ActionPort['query']> {
    if (query.type !== 'compile_task_dag') return publicEvidence(this.actions.query(query)) as ReturnType<ActionPort['query']>;
    try {
      const { frontier } = queryTaskDag(this.actions, query, this.knowledge);
      const tags = this.knowledge.tagRegistry;
      const recipes = this.knowledge.recipeProvider.lookup(query.target).slice(0, 4).map(r => ({
        recipeType: r.recipeType,
        station: isTagSpec(r.station.blockSpec) ? r.station.blockSpec : shortResourceId(r.station.blockSpec),
        ...(r.station.requiresHeatSource ? { requiresHeatSource: r.station.requiresHeatSource } : {}),
        ...(r.station.toolSpec ? { toolSpec: r.station.toolSpec } : {}),
        ingredients: r.ingredients.map(i => {
          const spec = isTagSpec(i.spec)
            ? (() => { const m = tags.expandSpec('item', i.spec); return m.length === 1 ? m[0]! : i.spec; })()
            : shortResourceId(i.spec);
          return { spec, count: i.count, ...(i.role ? { role: i.role } : {}) };
        }),
        outputs: r.outputs.map(o => ({ item: shortResourceId(o.item), count: o.count })),
        recipeRef: r.recipeRef,
      }));
      return { status: 'succeeded', data: { frontier, ...(recipes.length ? { recipes } : {}) } };
    } catch (error) {
      return { status: 'failed', error: String(error).slice(0, 600) };
    }
  }

  /** One model decision produces at most one query, batch or bounded stage. */
  private async executeDecision(decision: AgentDecision, epoch: number, firstStep = false) {
    this.check(epoch);
    const goal = this.state.goal!;
    const version = (this.state.events.filter(e=>e.kind==='observation').at(-1)?.data as any)?.data?.version;
    const allowed: string[] = availableOperations(version,this.options.capabilities).filter(t=>t!=='say');
    const memory = this.forGoal(goal);
    const strategy = this.strategyContext(goal, decision);
    const fail = (data: Record<string, unknown>) => {
      memory.guard.record(decision, this.record('error', data), strategy);
    };
    if (decision.kind === 'propose' && decision.operations.some(isLocomotionOperation) && positionMovementStalled(goal)) {
      if (firstStep) fail({ code: 'MOVEMENT_STALLED' });
      else this.pauseStalledMovement(goal);
      return;
    }
    if (decision.kind !== 'plan' && !this.checkStrategy(goal, decision, strategy).allowed) return;
    if (decision.kind==='read_evidence') {
      const raw = decision.ids.map(id=>this.state.events.find(e=>e.id===id && e.goalId===goal.id));
      const records = Buffer.byteLength(JSON.stringify(raw)) <= 12_000 ? raw
        : raw.map(e => e?.kind === 'batch' ? summarizedBatch(e) : e);
      if(Buffer.byteLength(JSON.stringify(records))>12000) {
        fail({code:'EVIDENCE_OUTPUT_TOO_LARGE',ids:decision.ids,reason:'缩小读取数量或重新执行范围更小的查询'});return;
      }
      this.record('memory',{reason:'read_evidence',records});return;
    }
    if (decision.kind==='query') {
      const result = this.modelQuery(decision.query);
      const entry={query:decision.query,result};
      const searchResults=decision.query.type==='find_blocks' ? (result as any)?.data?.blocks
        : decision.query.type==='observe_targets' ? (result as any)?.data?.targets : undefined;
      const emptySearch=Array.isArray(searchResults) && searchResults.length===0;
      const novel=!emptySearch && (result as any)?.status==='succeeded' && !this.state.events.some(e=>e.goalId===goal.id
        && e.kind==='query' && stateSignature(stableFacts(e.data))===stateSignature(stableFacts(entry)));
      this.record('query',entry);
      if(emptySearch && (result as any)?.status === 'succeeded') fail({code:'EMPTY_SEARCH',query:decision.query,
        reason:'当前加载范围内未找到目标；改变名字、顺序或数量上限并反复得到空结果不算进展。请依据已知地形换区域观察，或说明缺少的信息；不要声称整个世界不存在该资源。'});
      if ((result as any)?.status!=='succeeded') fail({code:'QUERY_FAILED',query:decision.query,result});
      if(decision.query.type==='crafting_options' && (result as any)?.status==='succeeded') {
        this.state.craftingRequests=[...(this.state.craftingRequests??[]).filter(r=>stateSignature(r.query)!==stateSignature(decision.query)),
          {goalId:goal.id,query:decision.query}].slice(-8);this.save();
      }
      if (novel) memory.discovery = stateSignature(stableFacts(entry));
      return;
    }
    if (decision.kind!=='propose' && decision.kind!=='plan' && decision.kind!=='skill') return;
    if(goal.pendingBatch) {this.record('error',{code:'PENDING_BATCH',reason:'先查询并对账未确认操作，不能提交新写操作'});return;}
    if (firstStep && goal.budget.calls < 1) { fail({ code: 'NO_VERIFICATION_BUDGET' }); return; }
    if(goal.budget.calls<1 && !this.tryAutoRenewLongHorizon(goal,'calls_low')) {this.pause('本轮模型额度不足以在执行后核对结果，进度已保存。', 'paused_budget');return;}
    if(decision.kind==='skill') {
      const card=companionSkillCatalog(this.options.skills,version,this.options.capabilities).find(c=>c.id===decision.invocation.id);
      if(!card?.available) {fail({code:'SKILL_UNAVAILABLE',skill:decision.invocation.id});return;}
      let invocation = decision.invocation;
      const buildDimension = strategy.dimension ?? (this.latestSnapshot() as { dimension?: string } | undefined)?.dimension;
      if (invocation.id === 'build_blueprint' && invocation.params.avoidStands === undefined && buildDimension) {
        const avoidStands = this.world.hotspots.getNearbyHotspots(buildDimension, invocation.params.origin)
          .filter(h => h.kind === 'navigation').sort((a, b) => b.expiresAt - a.expiresAt)
          .slice(0, 8).map(h => h.position);
        if (avoidStands.length) invocation = { ...invocation, params: { ...invocation.params, avoidStands } };
      }
      let cost = companionSkillBudget(invocation);
      if (goal.budget.operations < cost) {
        // For run_script / run_learned_skill, maxOps is only an upper bound: auto-clamp it to
        // remaining goal budget (>= 4) so user self-programming never fails/pauses unnecessarily.
        const isScriptSkill = invocation.id === 'run_script' || invocation.id === 'run_learned_skill';
        if (isScriptSkill && goal.budget.operations >= 4) {
          const clamped = Math.min(48, goal.budget.operations);
          invocation = {
            ...invocation,
            params: { ...invocation.params, maxOps: clamped },
          } as CompanionSkillInvocation;
          cost = companionSkillBudget(invocation);
        } else if (firstStep) {
          fail({ code: 'SKILL_BUDGET_INSUFFICIENT', skill: invocation.id, requiredOperations: cost, remainingOperations: goal.budget.operations });
          return;
        } else if (!this.tryAutoRenewLongHorizon(goal, 'skill_ops') || goal.budget.operations < cost) {
          const lastGoalEvent=[...this.state.events].reverse().find(e=>e.goalId===goal.id && e.revision===goal.revision && e.kind!=='observation');
          const alreadyWarned=lastGoalEvent?.kind==='error' && (lastGoalEvent.data as {code?:unknown}|undefined)?.code==='SKILL_BUDGET_INSUFFICIENT';
          if(goal.budget.operations>=4 && !alreadyWarned) {
            this.record('error',{
              code:'SKILL_BUDGET_INSUFFICIENT',
              skill:invocation.id,
              requiredOperations:cost,
              remainingOperations:goal.budget.operations,
              reason:`当前剩余动作额度 ${goal.budget.operations} 不足以预留该技能（需 ${cost}）；请缩小 count/maxOps 或改用更小的 propose，若确实无法缩小再停止。`,
            });
            return;
          }
          this.pause('本轮动作额度不足以预留整个技能，请缩小技能范围或继续任务。', 'paused_budget');return;
        }
      }
      this.record('proposal',{decision:{...decision,invocation},reservedActions:cost});
      await this.runBatch([],epoch,undefined,invocation);this.check(epoch);
      if (!goal.pendingBatch) this.syncLongHorizonMilestones(goal);
      return;
    }
    if(decision.kind==='plan') {
      const disallowed = [...new Set(decision.plan.nodes
        .filter((n): n is Extract<typeof n, { kind: 'act' }> => n.kind === 'act' && !allowed.includes(n.operation.type))
        .map(n => n.operation.type))];
      if(disallowed.length > 0) {
        const sayHint = disallowed.includes('say') ? '；向玩家说话请改用 kind:"respond" / kind:"ask" 或 plan_progress.report，不要调用 say' : '';
        this.record('error',{code:'OPERATION_UNAVAILABLE',disallowed,reason:`阶段包含当前未开放的操作：${disallowed.join(', ')}${sayHint}`});return;
      }
      this.record('proposal',{decision});await this.executeStage(decision.plan,epoch);return;
    }
    const disallowedOps = [...new Set(decision.operations.filter(op=>!allowed.includes(op.type)).map(op=>op.type))];
    if(disallowedOps.length > 0) {
      const sayHint = disallowedOps.includes('say') ? '；向玩家说话请改用 kind:"respond" / kind:"ask" 或 plan_progress.report，不要在 propose 中调用 say' : '';
      fail({code:'OPERATION_UNAVAILABLE',disallowed:disallowedOps,operations:decision.operations,reason:`操作 ${disallowedOps.join(', ')} 当前未开放${sayHint}`});return;
    }
    const current=this.state.events.filter(e=>e.kind==='observation').at(-1)?.data as any;
    const invalid=this.options.validateOperations?.(decision.operations)
      ?? (current?.status==='succeeded'?handPrerequisite(decision.operations,current.data):'当前观察不可用，先重新观察');
    if(invalid) {fail({code:'OPERATION_PREFLIGHT',operations:decision.operations,reason:invalid});return;}
    if (firstStep && goal.budget.operations < decision.operations.length) {
      fail({ code: 'OPERATION_BUDGET_INSUFFICIENT', remainingOperations: goal.budget.operations });
      return;
    }
    if(goal.budget.operations<decision.operations.length && (!this.tryAutoRenewLongHorizon(goal,'propose_ops') || goal.budget.operations<decision.operations.length)) {this.pause('本轮动作额度不足，进度已保留。', 'paused_budget');return;}
    this.record('proposal',{decision});
    await this.runBatch(decision.operations,epoch);
    this.check(epoch);
    if (!goal.pendingBatch) this.syncLongHorizonMilestones(goal);
  }
  private async executeStage(plan:StagePlan,epoch:number) {
    const goal=this.state.goal!;
    const stage:StageState={id:randomUUID(),revision:goal.revision,plan,cursor:plan.entry,status:'running',
      deadline:Math.min(goal.deadline,Date.now()+Math.min(plan.maxDurationMs,goal.budget.activeMs)),
      transitions:0,operations:0,outputs:{},counts:{},frames:{}};
    goal.stage=stage;this.record('memory',{reason:'stage_validated',stageId:stage.id,plan});
    let guardFailure:string|undefined;
    const unsubscribeGuards=plan.guards.length?this.options.subscribeWorld?.(()=>{
      if(guardFailure || stage.status!=='running' || this.state.goal!==goal || goal.revision!==stage.revision)return;
      try {
        for(const guard of plan.guards) {
          const result=this.actions.query({type:'verify',condition:guard});
          if(result.status!=='succeeded'||(result.data as any)?.value!==true) {
            guardFailure='STAGE_GUARD_UNMET: 世界事件使阶段约束失效或未知';break;
          }
        }
      }catch{guardFailure='STAGE_GUARD_OBSERVATION_FAILED';}
      if(guardFailure){this.scheduler.stop(guardFailure);this.controller.stop(guardFailure);}
    }):undefined;
    try {
      await runStage(stage,{
        check:()=>{this.check(epoch);if(guardFailure)throw new Error(guardFailure);if(this.state.goal!==goal || goal.revision!==stage.revision || goal.status!=='active') throw new Error('STALE_AGENT_TURN');},
        save:()=>this.save(),
        query:query=>{
          // runStage has already validated and bound this query.
          const decision = { kind: 'query', query } as Extract<AgentDecision, { kind: 'query' }>;
          const ctx = this.strategyContext(goal, decision);
          const check = this.checkStrategy(goal, decision, ctx);
          if (!check.allowed) return { status: 'failed', error: check };
          const result = this.modelQuery(decision.query);
          const event = this.record('query', { query, result, stageId: stage.id, node: stage.cursor });
          if (result.status !== 'succeeded') this.forGoal(goal).guard.record(decision, event, ctx);
          return result;
        },
        act:async(operation,deadline)=>{
          this.check(epoch);
          if(goal.pendingBatch || this.controller.busy) throw new Error('STAGE_PENDING_OPERATION');
          if(goal.budget.operations<=0) throw new Error('STAGE_GOAL_OPERATION_LIMIT');
          const snapshot=this.actions.query({type:'snapshot',radius:8});
          if(snapshot.status!=='succeeded') throw new Error('STAGE_OBSERVATION_UNAVAILABLE');
          updatePositionProgress(goal, publicEvidence(snapshot.data));
          if(isLocomotionOperation(operation) && this.pauseStalledMovement(goal)) throw new Error('STALE_AGENT_TURN');
          const version=(snapshot.data as any)?.version;
          if(!availableOperations(version,this.options.capabilities).includes(operation.type)) throw new Error('STAGE_OPERATION_UNAVAILABLE');
          const proposal: AgentDecision = { kind: 'propose', purpose: plan.purpose, operations: [operation] };
          const check = this.checkStrategy(goal, proposal, this.strategyContext(goal, proposal, snapshot.data));
          if (!check.allowed) return { status: 'failed', error: check };
          const invalid=this.options.validateOperations?.([operation]) ?? handPrerequisite([operation],snapshot.data);
          if(invalid) throw new Error(invalid);
          await this.runBatch([operation],epoch,deadline);
          this.check(epoch);
          const batch=this.state.events.filter(e=>e.kind==='batch' && e.goalId===goal.id).at(-1)?.data as TaskSnapshot|undefined;
          const action=batch?.stepResults?.[0]?.partialEffects?.at(-1);
          if(batch?.state!=='completed' || goal.pendingBatch) return {status:'failed',error:action?.error ?? batch?.state};
          // Persist the action receipt with the next cursor; native effects are never inferred from the plan.
          return {status:'succeeded',data:publicEvidence(action?.data ?? batch.stepResults?.[0]?.data)};
        },
      });
      this.observe();
      this.record('memory',{reason:'stage_finished',stageId:stage.id,status:stage.status,summary:stage.reason,
        operations:stage.operations,transitions:stage.transitions});
    } catch(error) {
      if(this.closed || this.storageFailed || error instanceof Error && error.message==='STALE_AGENT_TURN') throw error;
      this.record('error',{code:'STAGE_INTERRUPTED',stageId:stage.id,node:stage.cursor,reason:stage.reason,
        failedNode:plan.nodes.find(n=>n.id===stage.cursor),completedOperations:stage.operations-(stage.pendingNode?1:0),
        requiresReconciliation:Boolean(goal.pendingBatch)});
      // Failed native work retains pendingBatch for the existing reconciliation protocol.
      this.observe();
    } finally {unsubscribeGuards?.();}
  }
  private skillOperations(skill: CompanionSkillInvocation): string[] {
    switch (skill.id) {
      case 'mek_inspect_machine': return [];
      case 'mek_plan_factory': return [];
      case 'mek_plan_tradeoff': return [];
      case 'mod_lookup_knowledge': return [];
      case 'mek_configure_machine': return ['mek_configure_machine'];
      case 'mek_power_line': return skill.params.mode === 'build' ? ['equip', 'place'] : [];
      case 'mek_logistics_line': return skill.params.mode === 'build'
        ? ['equip', 'place', 'container_inspect', 'container_transfer'] : [];
      case 'mek_alloy_factory': return skill.params.mode === 'build'
        ? ['equip', 'place', 'container_inspect', 'container_transfer', 'mek_configure_machine'] : [];
      case 'fd_cut_board':
      case 'fd_cook_pot': return [skill.id];
      case 'mek_metallurgic_infuse': return [skill.id, 'navigate', 'equip', 'place'];
      default: {
        const version = (this.state.events.filter(e => e.kind === 'observation').at(-1)?.data as any)?.data?.version;
        return availableOperations(version, this.options.capabilities).filter(t => t !== 'say');
      }
    }
  }

  private async runBatch(operations: BasicOperation[], epoch: number, stageDeadline?:number, skill?:CompanionSkillInvocation) {
    this.check(epoch);
    const goal = this.state.goal!;
    if (this.controller.busy) return;
    this.options.onWorkStart?.();
    this.check(epoch);
    const id = `v2-${randomUUID()}`, revision = goal.revision;
    const reservedActions=skill?companionSkillBudget(skill):operations.length;
    goal.budget.operations -= reservedActions;
    goal.pendingBatch = { id, revision, operations, ...(skill?{skill,reservedActions}:{}) };
    goal.reconciliationFailures = 0;
    this.record('submitted', goal.pendingBatch); // Durable intent BEFORE any write.
    this.check(epoch);
    const batchCapMs = skill?.id === 'mek_alloy_factory' ? 180_000 : 120_000;
    this.scheduler.submit({ id, goal: goal.objective, deadline: Math.min(goal.deadline,stageDeadline ?? Infinity, Date.now() + Math.min(batchCapMs, goal.budget.activeMs)),
      steps: skill ? [{id:'skill-0',actions:[],skill,idempotent:false,operationPolicy:{maxActions:reservedActions,
        allowed:this.skillOperations(skill)}}]
        : operations.map((operation, i) => ({ id: `op-${i}`, actions: [{ type: 'operate', operation }], idempotent: false })),
      metadata: { goalId: goal.id, revision, owner: goal.owner, agent: 'v2' } });
    this.activeBatch = id;
    if (!this.narration.has(goal) && this.state.events.filter(e => e.goalId === goal.id && e.kind === 'submitted').length === 1) this.say(goal.owner, '开始执行：' + goal.objective, 'start_goal');
    try {
      while (!this.closed) {
        const task = this.scheduler.get(id);
        if (!task || terminal(task.state)) break;
        let done = false, failure: unknown;
        const work = this.scheduler.runUntilIdle?.(1).then(() => { done = true; }, error => { done = true; failure = error; });
        if (!work) throw new Error('SCHEDULER_RUN_UNAVAILABLE');
        while (!done && !this.closed) {
          if (this.inbox.length) await this.consumeMessage();
          await Promise.race([work, delay(25)]);
        }
        if (failure) throw failure;
        if (this.state.goal?.id !== goal.id || goal.revision !== revision || !['active', 'reconciling'].includes(goal.status)) this.scheduler.cancel(id, '目标版本改变');
        if (this.controller.busy) await delay(25);
      }
      // Cancellation may resolve the scheduler before native dig/place releases its lease.
      const redirected = id === this.retargetBatch;
      while (redirected && !this.closed && !this.storageFailed && this.controller.busy) await delay(25);
      if (this.closed || this.storageFailed) return;
      const task = this.scheduler.get(id);
      // Preserve the original scope even if the player replaced the goal during an action.
      this.recordBatch(goal, revision, task);
      if (skill && this.state.goal?.id === goal.id && task && terminal(task.state) && !this.controller.busy) {
        const executedActions = (task.stepResults ?? []).reduce(
          (sum, step) => sum + (step.partialEffects?.length ?? 0),
          0,
        );
        const unusedActions = Math.max(0, reservedActions - executedActions);
        if (unusedActions > 0) {
          goal.budget.operations += unusedActions;
          this.save();
        }
      }
      const hasPossibleWorldWrite = (t: TaskSnapshot | undefined): boolean => {
        const NON_MUTATING_OPS = new Set(['navigate', 'look', 'look_at', 'look_at_entity', 'wait', 'wait_ticks', 'move', 'move_ticks']);
        const ZERO_WRITE_ERRORS = new Set(['GOAL_NOT_REACHED', 'NO_PATH', 'NAV_NO_PROGRESS', 'NAV_SEARCH_TIMEOUT', 'OUT_OF_REACH', 'TARGET_NOT_FOUND', 'ENTITY_NOT_FOUND', 'BLOCK_NOT_OBSERVED', 'POSITION_NOT_OBSERVED', 'UNLOADED_BLOCK', 'CANNOT_DIG', 'INVALID_ARGUMENT', 'UNKNOWN_ITEM', 'UNKNOWN_BLOCK', 'MISSING_REQUIRED_TOOL', 'FOOD_FULL']);
        for (const step of t?.stepResults ?? []) {
          const index = /^op-\d+$/.test(step.stepId) ? Number(step.stepId.slice(3)) : -1;
          for (const eff of step.partialEffects ?? []) {
            if (eff.status === 'invalid' || eff.status === 'not_ready' || eff.status === 'busy') continue;
            const op = eff.type === 'operate' ? (eff.data as { operation?: unknown } | undefined)?.operation : eff.type;
            if (typeof op === 'string' && NON_MUTATING_OPS.has(op)) continue;
            // Only an intentional steering cancellation can use the original movement
            // command to supplement a missing receipt. Unknown failures still reconcile.
            if (redirected && eff.status === 'cancelled') {
              const movement = op ?? operations[index]?.type;
              if (movement === 'follow' || movement === 'navigate' || (!movement && skill?.id === 'follow_player_for')) continue;
            }
            if (eff.status === 'failed' && typeof eff.error?.code === 'string' && ZERO_WRITE_ERRORS.has(eff.error.code)) continue;
            return true;
          }
        }
        return false;
      };
      const noWriteIssued = Boolean(task && (['blocked', 'failed'].includes(task.state)
        || (redirected && task.state === 'cancelled')) && !hasPossibleWorldWrite(task));
      if (this.state.goal?.id === goal.id && !this.controller.busy) {
        if (task?.state === 'completed' || noWriteIssued) {
          goal.pendingBatch = undefined;
          this.save();
        } else if (goal.pendingBatch && goal.status === 'active') {
          goal.status = 'reconciling';
          this.save();
        }
      }
      if (redirected && stageDeadline !== undefined) throw new Error('STAGE_RETARGETED');
    } finally {
      if (this.retargetBatch === id) this.retargetBatch = undefined;
      this.activeBatch = undefined;
    }
  }
  private captureFailureScene(goal: AgentGoal, revision: number, task: TaskSnapshot | undefined) {
    const findPoint = (val: unknown, depth = 0): { x: number; y: number; z: number } | undefined => {
      if (depth > 4 || !val || typeof val !== 'object') return undefined;
      if (Array.isArray(val)) {
        for (const item of val) {
          const found = findPoint(item, depth + 1);
          if (found) return found;
        }
        return undefined;
      }
      const obj = val as Record<string, unknown>;
      if (typeof obj.x === 'number' && typeof obj.y === 'number' && typeof obj.z === 'number'
        && Number.isFinite(obj.x) && Number.isFinite(obj.y) && Number.isFinite(obj.z)) {
        return { x: Math.floor(obj.x), y: Math.floor(obj.y), z: Math.floor(obj.z) };
      }
      for (const key of ['target', 'position', 'waypoint', 'focusPoint', 'output', 'data', 'details']) {
        if (key in obj) {
          const found = findPoint(obj[key], depth + 1);
          if (found) return found;
        }
      }
      return undefined;
    };
    const focusPoint = findPoint(task?.stepResults);
    let result = this.actions.query({
      type: 'inspect_local_grid',
      radius: 3,
      yDown: 2,
      yUp: 2,
      ...(focusPoint ? { focusPoint } : {}),
    });
    if (result.status !== 'succeeded' && focusPoint) {
      result = this.actions.query({ type: 'inspect_local_grid', radius: 3, yDown: 2, yUp: 2 });
    }
    if (result.status !== 'succeeded' || !result.data) return;
    this.lastFailureScene = {
      goalId: goal.id,
      revision,
      capturedAt: Date.now(),
      reason: task?.lastResult?.error?.message ?? task?.lastResult?.error?.code ?? task?.state,
      grid: publicEvidence(result.data),
    };
  }
  private recordLivingBatchEvents(task: TaskSnapshot | undefined, hasStepFailure: boolean) {
    if (!task) return;
    const steps = task.stepResults ?? (task.lastResult ? [task.lastResult] : []);
    let recordedAny = false;
    for (const step of steps) {
      if (step.status !== 'ok') continue;
      const data = step.data as any;
      const delivery = data?.output?.delivery;
      if (data?.skillId === 'deliver_to_player' && delivery?.evidence === 'inventory_delta'
        && typeof delivery.item === 'string' && typeof delivery.player === 'string') {
        this.applyLivingEvent({ type: 'deliver', item: delivery.item, count: Number(delivery.count) || 1, player: delivery.player });
        recordedAny = true;
      }
      for (const effect of step.partialEffects ?? []) {
        if (effect.status !== 'succeeded') continue;
        const out = effect.data as any;
        const op = effect.type === 'operate' ? out?.operation : effect.type;
        if (out?.evidence !== 'inventory_delta' || typeof out.item !== 'string') continue;
        const count = Number(out.gained) || 1;
        if (op === 'furnace_take') {
          this.applyLivingEvent({ type: 'smelt', item: out.item, count });
          recordedAny = true;
        } else if (op === 'craft_output' || op === 'craft' || op === 'fd_cook_pot' || op === 'fd_cut_board' || op === 'mek_metallurgic_infuse') {
          this.applyLivingEvent({ type: 'craft', item: out.item, count });
          recordedAny = true;
        }
      }
    }
    if (!recordedAny && (['failed', 'blocked'].includes(task.state) || hasStepFailure)) {
      this.applyLivingEvent({ type: 'failure', reason: task.lastResult?.error?.code ?? task.state });
    }
  }
  private recordBatch(goal: AgentGoal, revision: number, task: TaskSnapshot | undefined) {
    const event: AgentEvent = { id: randomUUID(), at: Date.now(), goalId: goal.id, revision, kind: 'batch', data: publicEvidence(task) };
    recordBatchCollection(goal, this.state.events, task, event.id);
    this.state.events.push(event);
    const batchHasStepFailure = (task?.stepResults ?? []).some(
      step => step.status !== 'ok' || (step.partialEffects ?? []).some(eff => eff.status && eff.status !== 'succeeded'),
    );
    this.recordLivingBatchEvents(task, batchHasStepFailure);
    const pending = goal.pendingBatch;
    if (task && pending?.id === task.id && this.state.goal === goal && goal.revision === revision && task.state !== 'cancelled') {
      const decision: AgentDecision = pending.skill
        ? { kind: 'skill', purpose: goal.objective, invocation: pending.skill }
        : { kind: 'propose', purpose: goal.objective, operations: pending.operations };
      const memory = this.forGoal(goal);
      const previous = this.latestSnapshot();
      const after = task.state !== 'completed' ? this.actions.query({ type: 'snapshot', radius: 8 }) : undefined;
      const ctx = this.strategyContext(goal, decision, after?.status === 'succeeded' ? after.data : previous);
      const dimension = ctx.dimension;
      const hotspot = (p: WorldObservation['position'], reason: string) => {
        if (dimension && p && [p.x,p.y,p.z].every(Number.isFinite)) {
          this.world.hotspots.recordSpatialFailure(dimension, p, 'navigation', reason);
        }
      };
      if (pending.skill?.id === 'build_blueprint') {
        // Builder echoes input exclusions. Only newly failed stands should acquire a new TTL.
        const excluded = pending.skill.params.avoidStands ?? [];
        for (const step of task.stepResults ?? (task.lastResult ? [task.lastResult] : [])) {
          const failed = (step.data as any)?.output?.failedStands;
          if (Array.isArray(failed)) for (const stand of failed) {
            if (!excluded.some(p => p.x === stand?.x && p.y === stand?.y && p.z === stand?.z)) hotspot(stand, '施工站位不可达');
          }
          for (const report of step.progress ?? []) {
            const data = report.data as any;
            if (data?.phase === 'approach_stand') hotspot(data.stand, data.code ?? '施工站位不可达');
          }
        }
      }
      if (task.state === 'completed' && !(task.stepResults ?? []).some(step => step.status !== 'ok')) memory.effectiveStrategy = computeStrategySignature(decision, ctx);
      else {
        const digest = memory.guard.record(decision, task, { ...ctx, previousBotPos: previous?.position });
        if (digest?.targetPos && digest.skill !== 'build_blueprint' && /NAV_|NO_PATH|GOAL_NOT_REACHED/.test(digest.errorCode)) {
          hotspot(digest.targetPos, digest.errorCode);
        }
      }
    }
    const hasStepFailure = (task?.stepResults ?? []).some(
      step => step.status !== 'ok' || (step.partialEffects ?? []).some(eff => eff.status && eff.status !== 'succeeded'),
    );
    if (task?.state === 'completed' && !hasStepFailure) {
      this.lastFailureScene = undefined;
      recordMilestoneAttempt(goal, true);
    } else if (task && (['failed', 'blocked'].includes(task.state) || hasStepFailure)) {
      this.captureFailureScene(goal, revision, task);
      recordMilestoneAttempt(goal, false);
    }
    syncBuildCheckpointFromEvents(goal, this.state.events);
    this.pruneStateEvents();
    this.save();
    this.options.diagnostics?.emit('feedback', 'info', 'V2 批次结果（不是总目标完成）', event);
  }
  /** Grounded persona summary fallback when a verified goal completes or its draft prose conflicts with pickup receipts. */
  private groundedCompletionMessage(goal: AgentGoal, draft: string, ledger?: FactLedger): string {
    const clean = draft.trim();
    const check = ledger ? this.speechProblem(clean, ledger, goal.owner) : undefined;
    const receipts = goalReceiptsFromEvents(this.state.events, goal.id);
    const deliveries = receipts.deliveries ?? [];
    // A toss receipt can settle the requested handoff but never proves pickup.
    // Don't let a model's wording upgrade that evidence in the final reply.
    if (clean && !check && !deliveries.length) return clean;
    const persona = this.options.persona;
    const adapted = persona ? buildPersonaContext(persona, this.state.companionMemory, [], goal.owner) : undefined;
    const lead = adapted?.playerAddress ? `${adapted.playerAddress}，` : '';
    if (deliveries.length) {
      const preset = persona?.preset ?? 'default';
      const formal = preset === 'jarvis' || preset === 'knight';
      const ownerLabel = formal ? '您' : '你';
      const transfers = deliveries.map(d => {
        const itemName = localizeItemName(d.item, this.knowledge.tagRegistry);
        const recipient = d.player.toLowerCase() === goal.owner.toLowerCase() ? ownerLabel : d.player;
        return formal
          ? `${itemName}（×${d.count}）已放在${recipient}脚边`
          : `${itemName}（×${d.count}）丢${recipient}脚边啦`;
      });
      if (preset === 'jarvis') return `${lead}${transfers.join('，')}，您捡一下就行。`;
      if (preset === 'knight') return `${lead}${transfers.join('，')}，您顺手捡一下吧。`;
      return `${lead}${transfers.join('，')}，趁热捡一下。`;
    }
    if (receipts.smelts?.length) {
      const latest = receipts.smelts.at(-1)!;
      const itemName = localizeItemName(latest.item, this.knowledge.tagRegistry);
      return `${lead}${itemName}（×${latest.count}）已经烧好了。`;
    }
    if (receipts.crafts?.length) {
      const latest = receipts.crafts.at(-1)!;
      const itemName = localizeItemName(latest.item, this.knowledge.tagRegistry);
      return `${lead}${itemName}（×${latest.count}）已经做好了。`;
    }
    return `${lead}这件事已经办妥了，您核实一下。`;
  }

  /**
   * Programmatic auto-settlement: when every checkable criterion on a goal is already verified true
   * (with conservation credit for transfers) and a transient model/schema error hits, complete cleanly
   * instead of falsely pausing the finished task.
   */
  private tryAutoSettleGoal(goal: AgentGoal, reason: string, requireReceipts = false): boolean {
    const check = areAllGoalCriteriaProgrammaticallyMet({
      goal,
      events: this.state.events,
      actions: this.actions,
      controllerBusy: this.controller.busy,
      tagRegistry: this.knowledge.tagRegistry,
    });
    if (!check.met) return false;
    if (requireReceipts) {
      const hasReceipt = Boolean(
        check.receipts.deliveries?.length
        || check.receipts.crafts?.length
        || check.receipts.smelts?.length
        || check.receipts.deposits.length
        || check.receipts.follows.length
        || check.receipts.builds?.some(b => b.completed),
      );
      if (!hasReceipt) return false;
    }
    const freshObs = [...this.state.events].reverse().find(e => e.goalId === goal.id && e.kind === 'observation' && (e.data as any)?.status === 'succeeded');
    const summary = this.groundedCompletionMessage(goal, '');
    const assessment: Assessment = {
      verdicts: goal.criteria.map(c => ({
        criterionId: c.id,
        verdict: 'met',
        evidenceIds: freshObs ? [freshObs.id] : [],
        explanation: `程序实证验收全部通过（${reason}）`,
      })),
      omittedRequirements: [],
      summary,
    };
    goal.assessment = assessment;
    goal.remaining = [];
    goal.status = 'completed';
    this.applyLivingEvent({ type: 'task_completed' });
    this.lastFailureScene = undefined;
    this.record('assessment', {
      ...assessment,
      verification: check.verification,
      protocolAccepted: true,
      passed: true,
      autoSettled: reason,
    });
    this.recordGoalHistory(goal, 'completed', summary);
    this.save();
    this.say(goal.owner, summary);
    this.state.survivalAlert = undefined;
    const promoted = promoteNextGoal(this.state);
    if (promoted) {
      this.record('memory', {
        reason: promoted.source === 'stack' ? 'preempt_resumed' : 'queue_started',
        previousGoalId: goal.id,
        completedObjective: goal.objective,
        completedSummary: summary,
        goalId: promoted.goal.id,
      });
      this.save();
    }
    return true;
  }

  private applyAssessment(result: Assessment, ledger?: FactLedger) {
    const goal = this.state.goal!;
    const evaluation = evaluateGoalAssessment({
      tagRegistry: this.knowledge.tagRegistry,
      dialogueMode: this.options.persona?.dialogueMode,
      goal, events: this.state.events, result, actions: this.actions, controllerBusy: this.controller.busy,
    });
    if (!evaluation.ok) {
      this.record('error', { code: evaluation.code, reason: evaluation.reason });
      return;
    }
    const finalMessage = evaluation.playerMessage
      ? (evaluation.nextStatus === 'completed'
        ? this.groundedCompletionMessage(goal, evaluation.playerMessage, ledger)
        : evaluation.playerMessage)
      : undefined;
    goal.assessment = evaluation.assessment;
    goal.remaining = evaluation.remaining;
    this.record('assessment', {
      ...evaluation.assessment,
      modelAssessment: result,
      verification: evaluation.verification,
      protocolAccepted: evaluation.protocolAccepted,
      passed: evaluation.passed,
    });
    goal.status = evaluation.nextStatus;
    if (evaluation.nextStatus === 'completed') {
      this.lastFailureScene = undefined;
      this.applyLivingEvent({ type: 'task_completed' });
      this.recordGoalHistory(goal, 'completed', finalMessage ?? evaluation.assessment.summary);
      const latestObs = [...this.state.events].reverse().find(e => e.goalId === goal.id && e.kind === 'observation');
      const pos = (latestObs?.data as any)?.data?.position;
      const dim = (latestObs?.data as any)?.data?.dimension;
      const loc = pos && typeof pos.x === 'number' && typeof pos.y === 'number' && typeof pos.z === 'number' && typeof dim === 'string'
        ? { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z), dimension: dim }
        : undefined;
      recordAutoEpisode(this.state, {
        summary: `完成目标「${goal.objective.slice(0, 80)}」：${(finalMessage ?? evaluation.assessment.summary).slice(0, 120)}`,
        outcome: 'completed',
        ...(loc ? { location: loc } : {}),
        tags: ['goal_completed', ...(goal.horizon ? [goal.horizon] : [])],
        owner: goal.owner,
      });
    }
    this.save();
    if (finalMessage) this.say(goal.owner, finalMessage, evaluation.nextStatus === 'waiting_player' ? 'assessment_unverifiable' : undefined);
    if (evaluation.nextStatus === 'completed') {
      this.state.survivalAlert = undefined;
      const promoted = promoteNextGoal(this.state);
      if (promoted) {
        this.record('memory', {
          reason: promoted.source === 'stack' ? 'preempt_resumed' : 'queue_started',
          previousGoalId: goal.id,
          completedObjective: goal.objective,
          completedSummary: evaluation.assessment.summary,
          goalId: promoted.goal.id,
          note: promoted.source === 'stack'
            ? '上述插队任务已彻底完成并验收通过，切勿重复执行 recent 中的插队要求；现在继续推进当前已恢复的原目标。'
            : '上一项任务已完成并验收通过，现在开始执行当前待办队列中的目标。',
        });
        this.say(
          promoted.goal.owner,
          promoted.source === 'stack'
            ? `已自动恢复刚才挂起的任务：${promoted.goal.objective}`
            : `开始执行待办队列中的下一项任务：${promoted.goal.objective}`,
          promoted.source === 'stack' ? 'resume_suspended' : 'queue_started',
        );
      }
    }
  }
}
