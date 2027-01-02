import { ModBridgeClient } from './modding/bridge-protocol.js';
import { WebSocketModBridgeTransport } from './modding/ws-bridge-transport.js';
import { hydrateMineflayerRegistry } from './modding/hydrate-mineflayer.js';
import { registerFarmersDelightSkills } from './modding/skills/farmers-delight-skills.js';
import { registerMekanismSkills } from './modding/skills/mekanism-skills.js';
import { registerPowerSkills } from './modding/skills/mekanism-power.js';
import { registerPlannerSkills } from './modding/skills/mekanism-planner.js';
import { IndustrialPlannerClient } from './modding/planner-client.js';
import type { SkillRegistry } from './skill-runtime.js';
import type { RuntimeKnowledgeOptions } from './modding/runtime-knowledge.js';
import { loadCompanionPersona, saveCompanionPersona, type CompanionPersona } from './companion-persona.js';
import { CompanionPresence } from './companion-presence.js';
import type { Bot } from 'mineflayer';
import { droppedItem } from './entity-observation.js';
import type { NearbyDrop } from './cognitive/world-model.js';
import { computePlayerLookTarget, isHostileEntity } from './observation.js';
import { MinecraftActions } from './actions.js';
import { ActionController } from './controller.js';
import { TaskScheduler } from './scheduler.js';
import { MineflayerChatTransport } from './chat.js';
import { loadLlmFromSecrets, loadProactiveLlmFromSecrets, loadSimpleLlmFromSecrets, type LlmClient } from './llm.js';
import { createInitialInnerState } from './living/inner-state.js';
import { LivingCompanionLoop } from './living/living-loop.js';
import { isDangerBlockName } from './navigation/profiles.js';
import { Vec3 } from 'vec3';
import { DiagnosticBus } from './diagnostics.js';
import { wireDiagnostics } from './diagnostic-wiring.js';
import { AgentLoop, type AgentLoopOptions } from './agent-loop.js';
import { createCompanionSkills } from './companion-skills.js';
import type { AgentBrain } from './agent-brain.js';
import { loadPromptApproval } from './prompt-approval.js';
import { MemoryLearnedSkillStore, type LearnedSkillStore } from './learned-skills.js';
import { BlueprintCatalog } from './building/index.js';

export type CompanionRuntimeOptions = RuntimeKnowledgeOptions & {
  modBridge?: ModBridgeClient | { url: string; timeoutMs?: number };
  /** Optional local industrial planner base URL; defaults to SIM_PLANNER_URL when set. */
  plannerUrl?: string;
  /** Authorized player names; empty means local development mode (all players allowed). */
  owners?: string[];
  /** Change when resetting/replacing the world; agent store separately isolates server/account. */
  knowledgeScope?: string;
  agent?: AgentLoopOptions;
  diagnostics?: DiagnosticBus;
  llm?: LlmClient;
  capabilities?: readonly string[];
  learnedSkills?: LearnedSkillStore;
  blueprintCatalog?: BlueprintCatalog;
  /** File path where in-game `!人设` changes are persisted (defaults to runtime/persona.json when persistPersona=true). */
  personaFile?: string;
  /** Persist in-game `!人设` updates to disk (enabled in companion entrypoint, off by default in unit tests unless personaFile is set). */
  persistPersona?: boolean;
  /** Enable the autonomous living loop (defaults to on; active only in natural dialogue mode). */
  living?: boolean;
  /** Optional fast/proactive chat model; pass false to disable loading from secrets. */
  proactiveLlm?: LlmClient | false;
  proactiveLlmInfo?: CompanionLlmInfo;
};

export type CompanionLlmInfo = {
  provider: string;
  model: string;
  baseUrl: string;
};

/**
 * Composition root for one Bot:
 * player chat -> AgentLoop / AgentBrain -> TaskScheduler
 *   -> ActionController -> MinecraftActions -> Mineflayer.
 */
export class CompanionRuntime {
  readonly diagnostics: DiagnosticBus;
  readonly modBridge?: ModBridgeClient;
  readonly plannerClient?: IndustrialPlannerClient;
  readonly ready?: Promise<void>;
  private readonly shutdown = new AbortController();
  private modDbSyncDigest?: string;
  private modDbSyncPromise?: Promise<void>;
  readonly actions: MinecraftActions;
  readonly controller: ActionController;
  readonly scheduler: TaskScheduler;
  readonly transport: MineflayerChatTransport;
  persona: CompanionPersona;
  readonly presence: CompanionPresence;
  readonly agentBrain: AgentBrain;
  readonly interaction: AgentLoop;
  readonly learnedSkills: LearnedSkillStore;
  readonly blueprintCatalog: BlueprintCatalog;
  readonly agentMode = 'v2' as const;
  readonly llmInfo?: CompanionLlmInfo;
  readonly simpleLlmInfo?: CompanionLlmInfo;
  readonly proactiveLlmInfo?: CompanionLlmInfo;
  readonly livingLoop: LivingCompanionLoop;
  private readonly livingOption: boolean;
  private readonly removeBotChat?: () => void;

  constructor(bot: Bot, options: CompanionRuntimeOptions = {}) {
    const persona = options.agent?.persona ?? loadCompanionPersona({ botName: bot.username, file: options.personaFile });
    this.persona = persona;
    this.livingOption = options.living !== false;
    const livingState = options.agent?.livingState ?? createInitialInnerState();
    this.diagnostics = options.diagnostics ?? new DiagnosticBus();
    const config = options.modBridge ?? (process.env.SIM_MOD_BRIDGE_URL ? { url: process.env.SIM_MOD_BRIDGE_URL } : undefined);
    const plannerUrl = (options.plannerUrl ?? process.env.SIM_PLANNER_URL)?.trim();
    this.plannerClient = plannerUrl ? new IndustrialPlannerClient({ baseUrl: plannerUrl }) : undefined;
    this.actions = new MinecraftActions(bot, options.knowledgeScope ?? 'default-world', {
      tagRegistry: (options.tagRegistry ?? options.agent?.tagRegistry ?? options.recipeProvider?.tagRegistry
        ?? options.agent?.recipeProvider?.tagRegistry)?.clone(),
      recipeProvider: options.recipeProvider ?? options.agent?.recipeProvider,
      loadedMods: config ? [] : options.loadedMods ?? options.agent?.loadedMods,
      modPackRegistry: options.modPackRegistry ?? options.agent?.modPackRegistry,
    });
    this.learnedSkills = options.agent?.learnedSkills ?? options.learnedSkills ?? new MemoryLearnedSkillStore();
    this.blueprintCatalog = options.blueprintCatalog ?? new BlueprintCatalog();
    const registry = createCompanionSkills(this.learnedSkills, this.blueprintCatalog);
    registerPlannerSkills(registry, undefined, [], this.plannerClient, {
      currentPackDigest: () => this.lastModDbSyncDigest,
    });
    this.controller = new ActionController(this.actions, registry);
    this.scheduler = new TaskScheduler(this.controller, undefined, registry);
    const prefixOverride = process.env.SIM_CHAT_PREFIX_PLAYER === 'true'
      ? true
      : process.env.SIM_CHAT_PREFIX_PLAYER === 'false'
        ? false
        : undefined;
    this.transport = new MineflayerChatTransport(bot, {
      dialogueMode: persona.dialogueMode,
      ...(prefixOverride !== undefined ? { prefixPlayer: prefixOverride } : {}),
    });

    const hasExplicitPrimary = Boolean(options.llm || options.agent?.model || options.agent?.director);
    const loaded = hasExplicitPrimary ? undefined : loadLlmFromSecrets();
    const loadedSimple = hasExplicitPrimary || options.agent?.simpleModel !== undefined
      ? undefined
      : loadSimpleLlmFromSecrets();
    const distinctSimple = loadedSimple && (!loaded
      || loadedSimple.baseUrl !== loaded.baseUrl
      || loadedSimple.model !== loaded.model)
      ? loadedSimple
      : undefined;

    const llm = options.llm ?? options.agent?.model ?? options.agent?.director ?? loaded?.client ?? distinctSimple?.client;
    const primarySource = loaded ?? (!hasExplicitPrimary ? distinctSimple : undefined);
    this.llmInfo = primarySource
      ? { provider: primarySource.provider, model: primarySource.model, baseUrl: primarySource.baseUrl }
      : llm
        ? { provider: 'custom', model: 'custom', baseUrl: 'custom' }
        : undefined;

    const simpleModel = options.agent?.simpleModel === false
      ? false
      : options.agent?.simpleModel ?? (loaded && distinctSimple ? distinctSimple.client : undefined);
    this.simpleLlmInfo = simpleModel
      ? (options.agent?.simpleModel
        ? { provider: 'custom', model: 'custom', baseUrl: 'custom' }
        : distinctSimple
          ? { provider: distinctSimple.provider, model: distinctSimple.model, baseUrl: distinctSimple.baseUrl }
          : undefined)
      : undefined;

    const plannerLlm = (loaded && process.env.LLM_PLANNER_MODEL ? loadLlmFromSecrets('LLM_PLANNER_MODEL')?.client : undefined) ?? llm;
    const explicitProactive = options.proactiveLlm;
    const loadedProactive = explicitProactive === undefined ? loadProactiveLlmFromSecrets() : undefined;
    const proactiveLlm = explicitProactive === false
      ? undefined
      : explicitProactive ?? loadedProactive?.client;
    this.proactiveLlmInfo = explicitProactive === false
      ? undefined
      : explicitProactive
        ? (options.proactiveLlmInfo ?? { provider: 'custom', model: 'custom', baseUrl: 'custom' })
        : loadedProactive
          ? { provider: loadedProactive.provider, model: loadedProactive.model, baseUrl: loadedProactive.baseUrl }
          : undefined;
    const drops = new WeakMap<Bot['entity'], NearbyDrop>();
    const seenDrops = new WeakSet<Bot['entity']>();
    // Mineflayer emits itemDrop once metadata is decoded (and may repeat it on updates).
    const onDrop = (entity: Bot['entity']) => {
      if (!entity.position || seenDrops.has(entity)) return;
      const name = droppedItem(entity)?.name;
      if (!name) return;
      seenDrops.add(entity);
      const { x, y, z } = entity.position;
      for (const player of Object.values(bot.players ?? {})) {
        const e = player?.entity;
        if (e && e !== bot.entity && e.position?.distanceTo(entity.position) <= 4) {
          drops.set(e, { name, at: Date.now(), position: { x, y, z } });
        }
      }
    };
    this.interaction = new AgentLoop(this.transport, this.actions, this.controller, this.scheduler, {
      ...options.agent,
      knowledge: this.actions.observations.knowledge,
      persona,
      owners: options.owners ?? options.agent?.owners,
      botName: bot.username,
      playerDetails: options.agent?.playerDetails ?? (id => {
        const entity = bot.entities[id];
        if (!entity?.username) return {};
        return { yaw: entity.yaw, pitch: entity.pitch, health: entity.health, heldItem: entity.heldItem?.name,
          lookTarget: computePlayerLookTarget(bot, entity), recentDrop: drops.get(entity) };
      }),
      resolveTarget: options.agent?.resolveTarget ?? (ref => {
        try { return this.actions.observations.targets.resolve(ref, ['block', 'entity', 'position', 'placement']).position; }
        catch { return undefined; }
      }),
      skills: registry,
      learnedSkills: this.learnedSkills,
      memory: options.agent?.memory ?? this.actions.observations.containers,
      livingState,
      validateOperations: options.agent?.validateOperations ?? (operations => {
        try {
          this.actions.observations.validateTargets(operations);
          return this.actions.observations.validateCrafts(operations);
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      }),
      model: options.agent?.model ?? options.agent?.director ?? plannerLlm,
      ...(simpleModel !== undefined ? { simpleModel } : {}),
      requirePromptApproval: true,
      approvedPromptHash: options.agent?.approvedPromptHash ?? loadPromptApproval(),
      diagnostics: this.diagnostics,
      capabilities: options.capabilities ?? options.agent?.capabilities,
      onPlayerMessage: player => {
        options.agent?.onPlayerMessage?.(player);
        this.livingLoop?.yield();
        void this.presence?.onPlayerChat(player);
      },
      onInteractionGap: options.agent?.onInteractionGap ?? (player => {
        if (this.actions.busy || this.controller.busy || this.actions.inCombat) return;
        return this.presence.glanceAtSpeaker(player, (entityId, signal) =>
          this.actions.execute({ type: 'look_at_entity', entityId, part: 'head' }, { signal, timeoutMs: 500 })
        );
      }),
      onWorkStart: () => {
        options.agent?.onWorkStart?.();
        this.livingLoop?.yield();
        this.presence?.yield();
      },
      onPersonaChange: nextPersona => {
        this.persona = nextPersona;
        this.livingLoop?.setEnabled(this.livingOption && nextPersona.dialogueMode === 'natural');
        this.presence?.setBehaviorStyle(nextPersona.behaviorStyle);
        this.transport.setDialogueMode(nextPersona.dialogueMode);
        if (options.persistPersona || options.personaFile) {
          try {
            saveCompanionPersona(nextPersona, { file: options.personaFile });
          } catch (error) {
            this.diagnostics.emit('runtime', 'error', '人设保存失败', error);
          }
        }
        options.agent?.onPersonaChange?.(nextPersona);
      },
      onPersonaReload: () => {
        const reloaded = loadCompanionPersona({ botName: bot.username, file: options.personaFile });
        this.persona = reloaded;
        this.livingLoop?.setEnabled(this.livingOption && reloaded.dialogueMode === 'natural');
        this.presence?.setBehaviorStyle(reloaded.behaviorStyle);
        this.transport.setDialogueMode(reloaded.dialogueMode);
        return reloaded;
      },
      subscribeWorld: options.agent?.subscribeWorld ?? ((wake, changed) => {
        let lastHostileWake = -Infinity;
        const onEntityHurt = (entity: Bot['entity']) => {
          if (entity === bot.entity || entity.type === 'player' || entity.username) wake();
        };
        const onEntitySpawn = (entity: Bot['entity']) => {
          const pos = bot.entity?.position;
          if (!pos || !isHostileEntity(entity) || pos.distanceTo(entity.position) > 12) return;
          const now = Date.now();
          if (now - lastHostileWake < 250) return;
          lastHostileWake = now;
          wake();
        };
        bot.on('itemDrop', onDrop);
        bot.on('entityHurt', onEntityHurt);
        bot.on('entitySpawn', onEntitySpawn);
        const onBlockUpdate = (before: { stateId: number } | null, after: { stateId: number; position: Bot['entity']['position'] }) => {
          if (before && after && before.stateId !== after.stateId) changed?.(bot.game.dimension, after.position);
          wake();
        };
        bot.on('blockUpdate', onBlockUpdate);
        bot.on('playerCollect', wake);
        bot.on('health', wake);
        bot.inventory?.on('updateSlot', wake);
        return () => {
          bot.removeListener('itemDrop', onDrop);
          bot.removeListener('entityHurt', onEntityHurt);
          bot.removeListener('entitySpawn', onEntitySpawn);
          bot.removeListener('blockUpdate', onBlockUpdate);
          bot.removeListener('playerCollect', wake);
          bot.removeListener('health', wake);
          bot.inventory?.removeListener('updateSlot', wake);
        };
      }),
    });
    this.agentBrain = this.interaction.brain;
    this.presence = new CompanionPresence(bot, {
      isBusy: () => this.actions.busy || this.controller.busy || this.actions.inCombat,
      canAct: () => !this.interaction.hasActiveWork,
      behaviorStyle: persona.behaviorStyle,
    });
    wireDiagnostics(this, this.diagnostics);
    const unsafeLivingBlocks = new Set([
      'water', 'flowing_water', 'bubble_column', 'lava', 'flowing_lava', 'fire', 'soul_fire',
      'campfire', 'soul_campfire', 'magma_block', 'powder_snow', 'sweet_berry_bush', 'cactus', 'wither_rose', 'cobweb',
    ]);
    const passableLivingBlock = (block: { name?: string; boundingBox?: string } | null): boolean => {
      if (!block) return false;
      if (unsafeLivingBlocks.has(block.name ?? '') || isDangerBlockName(block.name)) return false;
      return block.boundingBox === 'empty' || block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air';
    };
    this.livingLoop = new LivingCompanionLoop({
      actions: this.actions,
      botName: bot.username,
      owners: options.owners ?? options.agent?.owners,
      persona: () => this.persona,
      livingState,
      onLivingStateChange: options.agent?.onLivingStateChange,
      proactiveLlm,
      coactivityIdleMs: 25_000,
      say: (player, text) => { this.transport.send(player, text); },
      tickMs: 3500,
      readSnapshot: () => this.actions.isReady ? this.actions.observations.snapshot(32) as any : undefined,
      getWorld: () => {
        const b = bot as Bot & { time?: { timeOfDay?: number }; isRaining?: boolean; thunderState?: number };
        return {
          ...(typeof b.time?.timeOfDay === 'number' ? { timeOfDay: b.time.timeOfDay } : {}),
          weather: b.isRaining === true ? ((b.thunderState ?? 0) > 0 ? 'thunder' : 'rain') : 'clear',
        };
      },
      getPlayerState: name => {
        const players = Object.values(bot.players ?? {}) as Array<{
          username?: string;
          entity?: { position?: { x: number; y: number; z: number }; health?: number };
        }>;
        const player = players.find(item => item.username?.toLowerCase() === name.toLowerCase());
        const entity = player?.entity;
        if (!entity?.position) return undefined;
        return {
          position: { x: entity.position.x, y: entity.position.y, z: entity.position.z },
          ...(typeof entity.health === 'number' ? { health: entity.health } : {}),
        };
      },
      isBusy: () => this.actions.busy || this.controller.busy || this.actions.inCombat,
      hasOpenGoal: () => this.interaction.hasOpenGoal,
      inSurvivalReflex: () => this.interaction.inSurvivalReflex,
      isAlive: () => this.actions.isReady,
      isSafeDestination: position => {
        try {
          const feet = bot.blockAt(new Vec3(position.x, position.y, position.z));
          const head = bot.blockAt(new Vec3(position.x, position.y + 1, position.z));
          const below = bot.blockAt(new Vec3(position.x, position.y - 1, position.z));
          if (!feet || !head || !below) return false;
          if (!passableLivingBlock(feet) || !passableLivingBlock(head)) return false;
          if (unsafeLivingBlocks.has(below.name) || isDangerBlockName(below.name)) return false;
          if (below.boundingBox === 'empty' || below.name.includes('leaves')) return false;
          return true;
        } catch {
          return false;
        }
      },
      enabled: this.livingOption && persona.dialogueMode === 'natural',
    });
    const onBotChat = (username: string, message: string) => {
      if (username !== bot.username && message?.trim()) this.livingLoop.yield();
    };
    this.removeBotChat = () => bot.removeListener('chat', onBotChat);
    bot.on('chat', onBotChat);
    if (config) {
      const bridge = this.modBridge = config instanceof ModBridgeClient ? config
        : new ModBridgeClient(new WebSocketModBridgeTransport(config.url), config.timeoutMs);
      this.ready = this.initializeBridge(bridge, registry, bot);
      void this.ready.catch(error => {
        bridge.close();
        if (!this.shutdown.signal.aborted) this.diagnostics.emit('runtime', 'error', '模组桥接初始化失败', error);
      });
    }
  }

  private async initializeBridge(bridge: ModBridgeClient, registry: SkillRegistry, bot: Bot) {
    const signal = this.shutdown.signal;
    const handshake = await bridge.handshake(signal);
    const snapshot = await bridge.snapshot(signal);
    signal.throwIfAborted();
    if ([...handshake.loadedMods].sort().join() !== [...snapshot.loadedMods].sort().join()) {
      throw Error('Bridge mod list changed during initialization');
    }
    const knowledge = this.actions.observations.knowledge;
    const { loadedMods } = snapshot;
    const active = knowledge.modPackRegistry.activePlugins(loadedMods);
    // Update the same objects held by Observations, AgentLoop and SurvivalReflex.
    for (const plugin of active) knowledge.tagRegistry.hydrateFromSnapshot(plugin, true);
    knowledge.tagRegistry.hydrateFromSnapshot(snapshot);
    const hydrated = hydrateMineflayerRegistry(bot, snapshot);
    this.actions.observations.containers.invalidateUnknown();
    knowledge.recipeProvider.addRecipes([...snapshot.recipes, ...active.flatMap(p => p.recipes)]);
    knowledge.loadedMods = loadedMods;
    if (hydrated.addedItems > 0 || hydrated.addedBlocks > 0 || hydrated.rehydratedSlots > 0) {
      this.diagnostics.emit('runtime', 'ok', '已注入模组物品与方块注册表', hydrated);
    }
    registerFarmersDelightSkills(registry, {
      ...knowledge, modBridge: bridge,
      // Server-initiated closes do not copy a mod menu's player slots in Mineflayer.
      // Use the same native reconciliation as crafting, under the skill's executor lease.
      syncPotInventory: (item, expected, check, lease) => syncBridgeInventory(
        item, expected, check, lease, 'POT', knowledge),
      currentPotWindowId: () => bot.currentWindow?.type === 'farmersdelight:cooking_pot' ? bot.currentWindow.id : undefined,
    });
    if (handshake.machineInspection) registerPowerSkills(registry, bridge, loadedMods, Boolean(handshake.machineConfiguration));
    registerPlannerSkills(registry, bridge, loadedMods, this.plannerClient, {
      snapshotExport: Boolean(handshake.snapshotExport),
    });
    registerMekanismSkills(registry, {
      ...knowledge, modBridge: bridge,
      syncMekInventory: (item, expected, check, lease) => syncBridgeInventory(
        item, expected, check, lease, 'INFUSER', knowledge),
      currentMekWindowId: () => typeof bot.currentWindow?.type === 'string'
        && bot.currentWindow.type.includes('metallurgic_infuser') ? bot.currentWindow.id : undefined,
    });
    if (handshake.catalogExport === true && this.modBridge && this.plannerClient) {
      this.modDbSyncPromise ??= this.syncModDbFromBridge();
    }
    function syncBridgeInventory(
      item: string, expected: number, check: () => void, lease: { sleep(ms: number): Promise<void> },
      label: string, currentKnowledge: typeof knowledge,
    ) {
      const syncWindow = (bot as Bot & { _syncWindow?: (window: Bot['inventory']) => Promise<void> })._syncWindow;
      if (!syncWindow) return Promise.resolve();
      const count = () => bot.inventory.items().reduce((n, stack) =>
        n + (currentKnowledge.tagRegistry.matchesItem(stack.name, item) ? stack.count : 0), 0);
      return (async () => {
        for (let i = 0; i < 10 && (bot.currentWindow || count() < expected); i++) {
          await lease.sleep(25);
          check();
        }
        if (bot.currentWindow) throw Error(label + '_CLOSE_NOT_OBSERVED');
        if (count() < expected) {
          check();
          await syncWindow(bot.inventory);
          check();
          if (count() < expected) throw Error(label + '_INVENTORY_NOT_SYNCED');
        }
      })();
    }
  }

  private async syncModDbFromBridge(): Promise<void> {
    const bridge = this.modBridge;
    const planner = this.plannerClient;
    if (!bridge || !planner) return;
    const signal = this.shutdown.signal;
    try {
      signal.throwIfAborted();
      const catalog = await bridge.exportCatalog({ includeTags: true, maxRecipes: 5000 }, signal);
      signal.throwIfAborted();
      const result = await planner.ingestModDb({ catalog_export: catalog }, signal);
      if (signal.aborted) return;
      if (!result.ok) {
        const offline = result.error.code === 'PLANNER_UNAVAILABLE' || result.error.code === 'PLANNER_TIMEOUT';
        this.diagnostics.emit('runtime', offline ? 'blocked' : 'error', 'ModDB 自动同步未完成', {
          code: result.error.code,
          message: result.error.message,
          ...(result.error.status === undefined ? {} : { status: result.error.status }),
        });
        return;
      }
      this.modDbSyncDigest = result.data.pack_digest;
      this.diagnostics.emit('runtime', 'info', 'ModDB 自动同步完成', {
        packDigest: result.data.pack_digest,
        counts: result.data.counts,
      });
    } catch (error) {
      if (signal.aborted) return;
      this.diagnostics.emit('runtime', 'error', 'ModDB 自动同步失败', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  get lastModDbSyncDigest(): string | undefined { return this.modDbSyncDigest; }

  get living(): LivingCompanionLoop { return this.livingLoop; }

  start(): () => void {
    if (!this.ready) return this.startSession();
    let stop: (() => void) | undefined, cancelled = false;
    void this.ready.then(() => {
      if (!cancelled && !this.shutdown.signal.aborted) stop = this.startSession();
    }, () => {});
    return () => { cancelled = true; stop?.(); };
  }

  private startSession(): () => void {
    this.diagnostics.emit('runtime', 'ok', '伙伴运行时启动');
    const stopInteraction = this.interaction.start();
    const stopPresence = this.presence.start();
    const stopLiving = this.livingOption ? this.livingLoop.start() : () => {};
    return () => {
      stopLiving();
      stopPresence();
      stopInteraction();
    };
  }

  stop(): void {
    this.diagnostics.emit('runtime', 'cancelled', '伙伴运行时停止');
    this.livingLoop.stop();
    this.removeBotChat?.();
    this.presence.stop();
    this.interaction.stop();
    this.transport.dispose();
    this.actions.dispose();
    this.shutdown.abort();
    if (this.modBridge) void this.actions.executor.whenIdle().then(() => this.modBridge?.close());
  }

  /** Wait until any active V2 loop worker and its durable store finish closing after stop(). */
  async whenStopped(): Promise<void> {
    await this.interaction.whenIdle();
    if (this.modBridge) await this.actions.executor.whenIdle();
    if (this.modDbSyncPromise) await this.modDbSyncPromise;
  }
}
