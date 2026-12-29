import { ModBridgeClient } from './modding/bridge-protocol.js';
import { WebSocketModBridgeTransport } from './modding/ws-bridge-transport.js';
import { hydrateMineflayerRegistry } from './modding/hydrate-mineflayer.js';
import { registerFarmersDelightSkills } from './modding/skills/farmers-delight-skills.js';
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
import { loadLlmFromSecrets, loadSimpleLlmFromSecrets, type LlmClient } from './llm.js';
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
  readonly ready?: Promise<void>;
  private readonly shutdown = new AbortController();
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

  constructor(bot: Bot, options: CompanionRuntimeOptions = {}) {
    const persona = options.agent?.persona ?? loadCompanionPersona({ botName: bot.username, file: options.personaFile });
    this.persona = persona;
    this.diagnostics = options.diagnostics ?? new DiagnosticBus();
    const config = options.modBridge ?? (process.env.SIM_MOD_BRIDGE_URL ? { url: process.env.SIM_MOD_BRIDGE_URL } : undefined);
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
        this.presence?.yield();
      },
      onPersonaChange: nextPersona => {
        this.persona = nextPersona;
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
      syncPotInventory: async (item, expected, check, lease) => {
        const client = bot as Bot & { _syncWindow?: (window: Bot['inventory']) => Promise<void> };
        if (!client._syncWindow) return;
        const count = () => bot.inventory.items().reduce((n, stack) =>
          n + (knowledge.tagRegistry.matchesItem(stack.name, item) ? stack.count : 0), 0);
        for (let i = 0; i < 10 && (bot.currentWindow || count() < expected); i++) {
          await lease.sleep(25);
          check();
        }
        if (bot.currentWindow) throw Error('POT_CLOSE_NOT_OBSERVED');
        if (count() < expected) {
          check();
          await client._syncWindow(bot.inventory);
          check();
          if (count() < expected) throw Error('POT_INVENTORY_NOT_SYNCED');
        }
      },
      currentPotWindowId: () => bot.currentWindow?.type === 'farmersdelight:cooking_pot' ? bot.currentWindow.id : undefined,
    });
  }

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
    return () => {
      stopPresence();
      stopInteraction();
    };
  }

  stop(): void {
    this.diagnostics.emit('runtime', 'cancelled', '伙伴运行时停止');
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
  }
}
