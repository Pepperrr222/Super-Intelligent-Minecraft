export { MinecraftActions } from './actions.js';
export { AgentLoop } from './agent-loop.js';
export type { AgentLoopOptions } from './agent-loop.js';
export { FileAgentStore, MemoryAgentStore } from './agent-store.js';
export type { AgentStore } from './agent-store.js';
export { agentDecisionSchema } from './agent-contract.js';
export type { AgentDecision, AgentGoal, AgentState, AgentEvent, Assessment, SurvivalAlert } from './agent-contract.js';
export { AgentBrain, brainSystemPrompt, brainPromptManifest, isSimpleDecisionPayload } from './agent-brain.js';
export type { AgentBrainOptions, BrainRole, BrainResult } from './agent-brain.js';
export { DiagnosticBus, diagnosticData } from './diagnostics.js';
export type { DiagnosticEvent, DiagnosticStage, DiagnosticState } from './diagnostics.js';
export { startDiagnosticServer } from './diagnostic-server.js';
export { actionSchema, actionJsonSchema } from './schema.js';
export type { Action, ActionResult } from './schema.js';
export { ActionExecutor, ActionError } from './executor.js';
export type { ExecuteOptions, Context } from './executor.js';
export { querySchema, queryJsonSchema, conditionSchema, slotRefSchema } from './schema.js';
export type { Condition } from './schema.js';
export { Observations, HOSTILE_MOB_NAMES, SELF_DEFENSE_MOBS, computeCombatThreat, computeSafeEscape, computeSafeRetreatDirections, isHostileEntity, itemDetails, itemFingerprint } from './observation.js';
export type { CombatThreatInfo, SafeEscapeSuggestion, SafeRetreatDirections } from './observation.js';
export { BotRecipeProvider, RecipeKnowledgeError, evaluateRecipe, recipeReference } from './recipes.js';
export type { RecipeProvider, RecipeRecord, RecipeIngredient } from './recipes.js';
export { expandRequirements } from './requirements.js';
export type { RequirementsInput } from './requirements.js';
export { knowledgeQuerySchema, recipeRefSchema, requirementsParamsSchema, compileTaskDagParamsSchema } from './schema.js';
export type { KnowledgeQuery, CompileTaskDagParams } from './schema.js';
export { TargetRegistry } from './targets.js';
export type { ObservedTarget } from './targets.js';
export { basicOperationSchema, basicOperationJsonSchema, modelQuerySchema, targetQuerySchema, surroundingsQuerySchema, localGridQuerySchema } from './schema.js';
export type { BasicOperation, ModelQuery } from './schema.js';
export { scanSurroundings, classifySurroundingsBlock, compassDirection } from './surroundings.js';
export { inspectLocalGrid, formatLocalBlockLabel } from './local-scene.js';
export type { InspectLocalGridOptions, LocalSceneSnapshot, LocalSceneLayer, LocalSceneBlockSummary, LocalBlockNeighbor, LocalPoint } from './local-scene.js';
export { configureCerebellumMovements, isSoftNaturalCover, isWoodenDoor, isFenceGate, isEncapsulatingSoftCover, snowLayerCount } from './movement-policy.js';
export {
  Navigator,
  createSafeMovements,
  getProfileConfig,
  pillarUp,
  closeToDroppedItem,
  findScaffoldingItem,
  clearEncapsulatingSoftCover,
  isImmediateLavaAhead,
  isNaturalTerrainBlock,
  isSoftSoilTerrain,
  isHardRockTerrain,
  isLavaBlockName,
  isDangerBlockName,
  SCAFFOLDING_PRIORITY,
  DANGER_BLOCKS,
  LAVA_BLOCKS,
} from './navigation/index.js';
export type {
  NavigationProfile,
  NavigationProfileConfig,
  NavigateRequest,
  NavigateResult,
  FollowResult,
  PillarUpResult,
  ClosePickupResult,
} from './navigation/index.js';
export {
  runScriptParams,
  runLearnedSkillParams,
  MAX_SKILL_CALL_DEPTH,
  validateScriptCode,
  createScriptSkills,
  v2RunScriptSkill,
  executeSandboxedScript,
} from './script-sandbox.js';
export type { RunScriptParams, RunLearnedSkillParams, ScriptValidationResult } from './script-sandbox.js';
export {
  MAX_LEARNED_SKILLS,
  learnedSkillNameSchema,
  learnedSkillSaveMetaSchema,
  learnedSkillSchema,
  extractSkillDependencies,
  skillReliability,
  toLearnedSkillSummary,
  retrieveLearnedSkills,
  MemoryLearnedSkillStore,
  FileLearnedSkillStore,
} from './learned-skills.js';
export type {
  LearnedSkill,
  LearnedSkillSaveMeta,
  LearnedSkillSummary,
  SaveLearnedSkillInput,
  LearnedSkillStore,
} from './learned-skills.js';
export type { Point as SurroundingsPoint, ScanSurroundingsOptions, StructureKindHint, StructureSummary, SurroundingsSummary, SurroundingsBlockCategory } from './surroundings.js';
export { availableOperations, operationCatalog, operationSchemas } from './basic-operations.js';
export type { OperationCard } from './basic-operations.js';
export { nativeActionSchema, modelConditionSchema } from './schema.js';
export type { NativeAction } from './schema.js';
export { OperationReferences } from './operation-references.js';
export { ActionController } from './controller.js';
export { TaskScheduler, MemoryTaskLedger } from './scheduler.js';
export { MineflayerChatTransport } from './chat.js';
export type { ChatTransport, MineflayerChatOptions, PlayerMessage } from './chat.js';
export { CompanionRuntime } from './runtime.js';
export type { CompanionLlmInfo, CompanionRuntimeOptions } from './runtime.js';
export {
  backoffDelayMs,
  fetchModBridgeNetworkChannels,
  formatConnectionFailure,
  isNonRetryableConnectionError,
  startCompanionSupervisor,
} from './companion-runner.js';
export type {
  CompanionExitReason,
  CompanionExitSummary,
  CompanionRunnerOptions,
  CompanionSupervisor,
  CompanionTarget,
  ManagedBot,
  ManagedRuntime,
  ReconnectPolicy,
} from './companion-runner.js';
export {
  OpenAiCompatibleClient,
  boundedComplete,
  loadLlmFromSecrets,
  loadProactiveLlmFromSecrets,
  loadSimpleLlmFromSecrets,
  parseJsonObject,
} from './llm.js';
export type { LlmClient, LlmRequest, LlmSetup, LlmProvider, LlmProviderName } from './llm.js';
export {
  createInitialInnerState,
  recordLivingMoment,
  updateInnerStateFromEvent,
  projectLivingState,
  MAX_LIVING_MOMENTS,
  LIVING_STATE_MAX_BYTES,
} from './living/inner-state.js';
export type {
  LivingMood,
  LivingActivity,
  LivingMoment,
  LivingInnerState,
  LivingEvent,
} from './living/inner-state.js';
export {
  LivingCompanionLoop,
  DEFAULT_LIVING_COOLDOWNS,
  LIVING_TRIGGER_COOLDOWN_RANGE,
  LIVING_SAFE_DISTANCE,
} from './living/living-loop.js';
export type {
  LivingActionPort,
  LivingActionResult,
  LivingCompanionLoopOptions,
  LivingPlayerSample,
  LivingSnapshot,
  LivingSnapshotEntity,
  LivingSnapshotItem,
  LivingTrigger,
  LivingVec3,
  LivingWorldSample,
} from './living/living-loop.js';
export type {
  ActionPort,
  ControllerCommand,
  ControllerPort,
  ControllerProgress,
  ControllerResult,
  ControllerStatus,
  EvidenceLevel,
  QueryOutcome,
  RetryPolicy,
  SchedulerPort,
  SkillInvocation,
  Task,
  TaskLedger,
  TaskRecord,
  TaskSnapshot,
  TaskState,
  TaskStep,
} from './task.js';
export {
  SkillRegistry,
  SkillRunner,
  SkillRunError,
  createSkillContext,
  skillStatusToController,
} from './skill-runtime.js';
export type {
  SkillContext,
  SkillDefinition,
  SkillEvidence,
  SkillFailure,
  SkillRunResult,
  SkillStatus,
  SkillResult,
} from './skill-runtime.js';
export { stagePlanSchema, stageStateSchema, runStage } from './stage-plan.js';
export type { StagePlan, StageState, StagePort } from './stage-plan.js';
export { craftingOptions, recipeGroups, recipeHandle, resolveRecipeHandle } from './crafting-knowledge.js';
export { ContainerMemory, resourceMemorySchema } from './resource-memory.js';
export type { ResourceMemory, MemoryPort } from './resource-memory.js';
export { QUERY_CONTRACTS } from './tool-contracts.js';
export { createCompanionSkills, companionSkillSchema, companionSkillBudget, companionSkillCatalog } from './companion-skills.js';
export type { CompanionSkillInvocation } from './companion-skills.js';
export { fetchItemsParams, v2FetchItemsSkill } from './companion-work-skills.js';
export {
  approachContainer,
  collectContainerCandidates,
  depositToContainers,
  findContainerStandPositions,
  isContainerLidBlocked,
  withdrawFromContainers,
} from './containers.js';
export type { ApproachContainerResult, ContainerCandidate, DepositTransferRecord } from './containers.js';
export { combatEngageParams, v2CombatEngageSkill } from './companion-combat-skill.js';
export type { CombatEngageParams } from './companion-combat-skill.js';
export {
  CombatEngine,
  COMBAT_ARMOR_SLOTS,
  DEFAULT_COMBAT_SAFETY,
  DEFAULT_PROTECTED_NON_HOSTILES,
  EXPLOSIVE_THREATS,
  MELEE_WEAPON_STATS,
  PASSIVE_HUNT_ANIMALS,
  RANGED_HOSTILES,
  decideCombatTactic,
  findBestFood,
  getWeaponCooldownMs,
  getWeaponStat,
  hasShieldEquipped,
  isEntityProtected,
  isPlayerEntity,
  isStrafeDirectionSafe,
  scoreThreat,
  selectBestMeleeWeapon,
} from './combat/index.js';
export type {
  CombatSafetyPolicy,
  CombatTactic,
  CombatTickInput,
  EngageEntityRequest,
  EngageEntityResult,
  EngageOutcome,
  MeleeWeaponStat,
} from './combat/index.js';
export {
  MAX_PREEMPT_STACK,
  MAX_GOAL_QUEUE,
  preemptCurrentGoal,
  enqueueNextGoal,
  promoteNextGoal,
  clearGoalBacklog,
  activeAndRetainedGoalIds,
  summarizeGoalBacklog,
} from './goal-arbiter.js';
export type { ArbiterResult } from './goal-arbiter.js';
export {
  MAX_LANDMARKS,
  MAX_PREFERENCES,
  MAX_LESSONS,
  MAX_EPISODES,
  AUTO_EPISODE_DEDUPE_WINDOW_MS,
  landmarkPositionSchema,
  landmarkSchema,
  preferenceSchema,
  lessonSchema,
  episodeLocationSchema,
  episodeSchema,
  companionMemorySchema,
  companionMemoryOpSchema,
  emptyCompanionMemory,
  applyCompanionMemoryOp,
  applyCompanionMemoryOps,
  recordAutoEpisode,
  recordAutoLesson,
  summarizeCompanionMemory,
  retrieveCompanionMemory,
  searchCompanionMemory,
} from './companion-memory.js';
export type {
  CompanionLandmark,
  CompanionPreference,
  CompanionLesson,
  CompanionEpisodeLocation,
  CompanionEpisode,
  CompanionMemory,
  CompanionMemoryOp,
  MemoryOpResult,
  AutoEpisodeInput,
  AutoLessonInput,
  CompanionMemoryRetrievalOptions,
  CompanionMemorySlice,
  CompanionMemoryKind,
  CompanionMemorySearchOptions,
  CompanionMemorySearchHit,
} from './companion-memory.js';
export { protocolCompatibility } from './protocol-compat.js';
export {
  CompanionPresence,
  smoothLook,
  performArrivalGreeting,
  resetArrivalGreetingCooldowns,
  computeLookAngles,
  resolveEntityHeadAngles,
  shortestAngleDelta,
  isEntityCrouching,
  hasNearbyHostile,
  isBotEnvironmentSafeForEmote,
} from './companion-presence.js';
export type {
  CompanionBehaviorStyle,
  CompanionPresenceOptions,
  ArrivalGreetingOptions,
} from './companion-presence.js';
export * from './long-horizon.js';
export * from './building/index.js';
export * from './companion-persona.js';

export * from './cognitive/context-projector.js';
export * from './cognitive/social-stream.js';
export * from './cognitive/failure-memory.js';
export * from './cognitive/world-model.js';
export * from './cognitive/fact-ledger.js';
export * from './cognitive/mc-knowledge.js';

export * from './modding/index.js';
export { matchesItemSpec, matchesBlockSpec, verifyGoalCheck } from './goal-verification.js';
