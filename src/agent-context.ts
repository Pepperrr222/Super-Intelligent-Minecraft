import { isWorkbenchUniversalRecipe } from './recipes.js';
import { DEFAULT_MOD_PACKS, type RuntimeKnowledgeOptions } from './modding/runtime-knowledge.js';
import { isTagSpec, isValidResourceOrTagSpec, resourceNamespace, shortResourceId } from './modding/resource-id.js';
import { buildPersonaContext, type CompanionPersona } from './companion-persona.js';
import { operationCatalog } from './basic-operations.js';
import { publicEvidence, type AgentEvent, type AgentGoal, type AgentState } from './agent-contract.js';
import { summarizeGoalBacklog } from './goal-arbiter.js';
import { retrieveCompanionMemory } from './companion-memory.js';
import { buildLongHorizonAdvisory } from './long-horizon.js';
import { AGENT_PROMPT_VERSION } from './agent-prompts.js';
import { QUERY_CONTRACTS } from './tool-contracts.js';
import { companionSkillCatalog } from './companion-skills.js';
import type { SkillRegistry } from './skill-runtime.js';
import type { ActionPort } from './task.js';
import type { LearnedSkillStore } from './learned-skills.js';
import { goalReceiptsFromEvents } from './goal-receipts.js';
import { areAllGoalCriteriaProgrammaticallyMet } from './agent-assessment.js';
import { buildFactLedger, type FactLedgerInput, type ActiveTarget } from './cognitive/fact-ledger.js';
import { summarizeLargeBatchEvent, type StrategyGuard } from './cognitive/failure-memory.js';
import { analyzeSurvivalAffordances } from './cognitive/mc-knowledge.js';
import { packCognitiveContext, projectCompactCatalog, projectCompactSkills } from './cognitive/context-projector.js';
import type { WorldModel } from './cognitive/world-model.js';

type TargetSource = { currentStep?: number; resolveTarget?: (ref: string) => ActiveTarget['position'] };

function currentTarget(pending: NonNullable<AgentGoal['pendingBatch']>, source: TargetSource,
  snapshot: FactLedgerInput['snapshot']): ActiveTarget | undefined {
  if (pending.skill) {
    const { id, params } = pending.skill;
    const position = 'origin' in params ? params.origin : 'position' in params ? params.position
      : 'player' in params ? snapshot.entities?.find(e => e.username === params.player)?.position : undefined;
    return { operation: id, ...(position ? { position } : {}) };
  }
  const op = pending.operations[source.currentStep ?? 0];
  if (!op) return;
  if (!('targetRef' in op)) return { operation: op.type };
  const position = source.resolveTarget?.(op.targetRef);
  return { operation: op.type, targetRef: op.targetRef, position,
    ...(op.type === 'place' ? { face: op.face } : {}) };
}

export function executionLedger(state: AgentState, snapshot: FactLedgerInput['snapshot'],
  runningId?: string, containers?: FactLedgerInput['containers'], source: TargetSource = {}) {
  const goal = state.goal;
  const pending = goal?.pendingBatch;
  const batch = [...state.events].reverse().find(e => e.kind === 'batch' && (!goal || e.goalId === goal.id));
  const task = batch?.data as any;
  const submitted = task && [...state.events].reverse().find(e => e.kind === 'submitted' && (e.data as any)?.id === task.id)?.data as AgentGoal['pendingBatch'];
  const operation = submitted?.operations?.[task?.currentStep ?? 0] ?? submitted?.operations?.at(-1);
  return buildFactLedger({
    snapshot, baselineInventory: goal?.inventoryBaseline, containers,
    activeAction: pending && pending.id === runningId && goal?.status === 'active'
      ? { running: true, skill: pending.skill?.id, operations: pending.operations.slice(source.currentStep ?? 0, (source.currentStep ?? 0) + 1),
        activeTarget: currentTarget(pending, source, snapshot) } : undefined,
    lastBatch: task && { ...task, skill: submitted?.skill?.id ?? operation?.type ?? task.skill },
    receipts: goal ? goalReceiptsFromEvents(state.events, goal.id) : undefined,
  });
}

export function summarizedBatch(event: AgentEvent) {
  return { ...event, summarized: true, data: { ...summarizeLargeBatchEvent(event.data as Record<string, unknown>), summarized: true } };
}

/** Remove redundant scheduler mirrors; retain actual per-action effects and error evidence. */
function compact(value:any):any {
  if(Array.isArray(value)) return value.map(compact);
  if(!value || typeof value!=='object') return value;
  if(Array.isArray(value.stepResults)) {
    return {id:value.id,state:value.state,currentStep:value.currentStep,totalSteps:value.totalSteps,
      stepResults:value.stepResults.map((s:any)=>({stepId:s.stepId,status:s.status,error:compact(s.error),
        partialEffects:compact(s.partialEffects),
        data:s.partialEffects?.length && JSON.stringify(s.data) === JSON.stringify(s.partialEffects.at(-1)?.data)
          ? undefined : compact(s.data),
        progress:compact(s.progress)}))};
  }
  return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,compact(v)]));
}

/** Assemble the bounded working context handed to the single decision model. */
export function buildDecisionContext(input: RuntimeKnowledgeOptions & {
  worldModel?: WorldModel;
  strategyGuard?: StrategyGuard;
  runningId?: string | null;
  targetSource?: TargetSource;
  persona?: CompanionPersona;
  state: AgentState;
  actions: Pick<ActionPort, 'query'>;
  skills?: SkillRegistry;
  learnedSkills?: LearnedSkillStore;
  capabilities?: readonly string[];
  /** Compact (<400B) projection of the companion's living inner state. */
  livingState?: unknown;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const { state, actions, skills, learnedSkills, capabilities, extra = {} } = input;
  const goal = state.goal;
  const runningId = input.runningId === undefined ? goal?.pendingBatch?.id : input.runningId ?? undefined;
  // Before the first goal exists, observations are stored with goalId=null.
  // They must still ground the routing call; filtering by undefined used to
  // hide the inventory, position, version and every available capability.
  const all = goal
    ? state.events.filter(e => e.goalId === goal.id)
    : state.events.filter(e => e.goalId === null && ['observation', 'query', 'batch', 'reply', 'message'].includes(e.kind));
  const evidence = all.filter(e => ['observation', 'query', 'batch'].includes(e.kind));
  const containerMemory = publicEvidence(actions.query({ type: 'container_memory', limit: 16 })) as any;
  if (Array.isArray(containerMemory?.data?.containers)) {
    containerMemory.data.containers = containerMemory.data.containers.map((record: any) => {
      const { slots, ...rest } = record;
      const items = new Map<string, { name: string; count: number; special: boolean }>();
      for (const slot of slots ?? []) {
        const key = `${slot.name}:${slot.special}`;
        const entry = items.get(key) ?? { name: slot.name, count: 0, special: slot.special };
        entry.count += slot.count;
        items.set(key, entry);
      }
      const primaryPos = record.positions?.[0] ?? record.position;
      return {
        ...rest,
        ...(primaryPos ? { position: primaryPos } : {}),
        items: [...items.values()].slice(0, 12),
        itemsTruncated: items.size > 12,
      };
    });
  }
  // Preserve the goal intact, offer an index for on-demand older evidence retrieval.
  const stage = goal?.stage;
  const modelGoal = goal && stage ? {
    ...goal,
    stage: {
      id: stage.id, status: stage.status, cursor: stage.cursor,
      pendingNode: stage.pendingNode, reason: stage.reason, operations: stage.operations, transitions: stage.transitions,
      purpose: stage.plan.purpose, storedOutputNodes: Object.keys(stage.outputs),
      planEvidenceId: all.filter(e => e.kind === 'memory' && (e.data as any)?.stageId === stage.id
        && ['stage_validated', 'stage_approved'].includes((e.data as any)?.reason)).at(-1)?.id,
    },
  } : goal;
  const latestObservation = all.filter(e => e.kind === 'observation').at(-1);
  const latestObsData = (latestObservation?.data as any)?.data;
  const version = latestObsData?.version;
  const latestTool = all.filter(e => e.kind === 'query' || e.kind === 'batch' || e.kind === 'memory' && ['read_evidence', 'search_memory'].includes((e.data as any)?.reason)).at(-1);
  const lastFailure = all.filter(e => e.kind === 'error' && (!goal || e.revision === goal.revision)).at(-1);
  const goalBacklog = summarizeGoalBacklog(state);
  const queryText = [goal?.objective, state.recent.at(-1)?.text].filter(Boolean).join(' ');
  const companionMemory = retrieveCompanionMemory(state.companionMemory, {
    loadedMods: input.loadedMods,
    query: queryText,
    position: latestObsData?.position,
    dimension: typeof latestObsData?.dimension === 'string' ? latestObsData.dimension : undefined,
  });
  const retrievedSkills = learnedSkills?.retrieve(queryText, 5) ?? [];
  const longHorizonStatus = buildLongHorizonAdvisory(goal, latestObsData, containerMemory);
  let activeAction: Record<string, unknown> | undefined;
  if (goal?.pendingBatch && goal.status === 'active' && runningId === goal.pendingBatch.id) {
    const batchId = goal.pendingBatch.id;
    const submittedEvent = [...all].reverse().find(e => e.kind === 'submitted' && (e.data as any)?.id === batchId);
    const submittedAt = submittedEvent?.at ?? Date.now();
    const isFollowing = goal.pendingBatch.skill?.id === 'follow_player_for';
    activeAction = {
      batchId,
      status: 'running',
      elapsedMs: Math.max(0, Date.now() - submittedAt),
      ...(goal.pendingBatch.skill ? { skill: goal.pendingBatch.skill.id, params: goal.pendingBatch.skill.params } : {}),
      ...(goal.pendingBatch.operations.length ? { operations: goal.pendingBatch.operations.map(o => o.type) } : {}),
      note: isFollowing
        ? '当前正在执行限时跟随 follow_player_for。如果玩家说“到了”“这里”“种地”“开始”“干活”等表示已经到地点或准备切换动手的话，绝不要只回 respond（respond 不会停止跟随！）；请立刻输出 goal(mode="amend") 结束跟随并马上动手（如种地直接用 run_script 调 await sim.farm() 清雪、用锄头犁水边草地并播种，不必等待现成农田）。'
        : '该动作正在执行中尚未结束；lastTool 仅为上一条已完成的历史结果，回答玩家当前状态时请优先说明正在进行的 activeAction，不要把旧的 lastTool 误报成现状。',
    };
  }
  const bounded = (e: AgentEvent | undefined) => {
    if (!e) return e;
    const c = e.kind === 'batch' ? { ...e, data: compact(e.data) } : e;
    if (e.kind === 'batch' && JSON.stringify(c).length > 6000) return summarizedBatch(e);
    if (e.kind === 'memory' && (e.data as any)?.reason === 'read_evidence') return e;
    return JSON.stringify(c).length > 12000 ? { ...c, data: { omitted: true, instruction: 'read_evidence 或缩小查询分页' } } : c;
  };
  const factLedger = executionLedger(state, latestObsData ?? {}, runningId, containerMemory?.data?.containers, input.targetSource);
  const criteriaStatus = (() => {
    if (!goal || goal.status !== 'active' || goal.pendingBatch || runningId || extra.trigger === 'player_message' || !goal.criteria.length) {
      return undefined;
    }
    const cachedActions: Pick<ActionPort, 'query'> = {
      query: (q: unknown) => {
        const type = q && typeof q === 'object' ? (q as { type?: unknown }).type : undefined;
        if (type === 'snapshot') return latestObsData ? { status: 'succeeded', data: latestObsData } : { status: 'failed' };
        return { status: 'failed' };
      },
    };
    const checked = areAllGoalCriteriaProgrammaticallyMet({
      goal,
      events: state.events,
      actions: cachedActions,
      controllerBusy: false,
      tagRegistry: input.tagRegistry,
    });
    const hasReceipt = Boolean(
      checked.receipts.deliveries?.length
      || checked.receipts.crafts?.length
      || checked.receipts.smelts?.length
      || checked.receipts.deposits.length
      || checked.receipts.follows.length
      || checked.receipts.builds?.some(b => b.completed),
    );
    if (!checked.met || !hasReceipt) return undefined;
    return {
      allProgrammaticChecksMet: true as const,
      criteria: checked.verification.map(v => ({ id: v.criterionId, met: true as const })),
      note: checked.receipts.builds?.some(b => b.charge || b.transport) && !checked.receipts.deliveries?.length
        ? '工业蓝图已通过放置和试运验收。调用 finish，按实测结果报告。'
        : '全部程序化验收条件已满足（含制作与丢出交付回执）；请直接调用 finish 完成任务并如实说明已丢到玩家身边请拾取，无需反复搜索掉落物或玩家。',
    };
  })();
  const affordances = analyzeSurvivalAffordances(latestObsData, containerMemory, goal?.objective, input.tagRegistry);
  const failures = input.strategyGuard?.getPromptDigest();
  const world = input.worldModel;
  const brief = world && factLedger.position && factLedger.dimension
    ? world.buildCompactBrief(factLedger.position, factLedger.dimension) : undefined;
  const registry = extra.trigger === 'player_message' ? undefined : companionSkillCatalog(skills, version, capabilities);
  const tools = registry && projectCompactSkills(
    registry, goal?.objective, failures?.recentFailures);
  const { inventoryBaseline: _baseline, taskDag, ...projectedGoal } = modelGoal ?? {};
  if (taskDag && 'milestones' in projectedGoal) delete projectedGoal.milestones;
  let promptHints = input.loadedMods?.length
    ? (input.modPackRegistry ?? DEFAULT_MOD_PACKS).hints(input.loadedMods) : '';
  // The player-message turn defines the goal checks before full skill cards are available.
  const lineText = [state.recent.at(-1)?.text, goal?.objective].join(' ');
  const factory = skills?.get('mek_alloy_factory');
  const factoryMatch = Boolean(factory && /产线|工厂|全自动.*合金|自动.*灌注合金|alloy[_ ]?factory/iu.test(lineText));
  if (factory && factoryMatch) {
    promptHints += '\nmek_alloy_factory ' + factory.description + ' 施工调用 {"id":"mek_alloy_factory","params":{"mode":"build","count":3}}，仅规划用 mode=plan。';
  }
  const power = skills?.get('mek_power_line');
  if (power && !factoryMatch && /供电|通电|布线|排线|线缆|接电|充电|充上电|power line/iu.test(lineText)) {
    promptHints += '\nmek_power_line ' + power.description + ' 施工调用 {"id":"mek_power_line","params":{"mode":"build"}}，仅规划用 mode=plan。';
  }
  const logistics = skills?.get('mek_logistics_line');
  if (logistics && !factoryMatch && /物流|物品管道|运输线|输送线|logistics/iu.test(lineText)) {
    promptHints += '\nmek_logistics_line ' + logistics.description + ' 施工调用 {"id":"mek_logistics_line","params":{"mode":"build"}}，仅规划用 mode=plan。';
  }
  const planner = skills?.get('mek_plan_factory');
  if (planner && /规划产线|算产能|产能|每分钟|产率|几台机器|够不够电|瓶颈|industrial planner|plan factory/iu.test(lineText)) {
    promptHints += '\nmek_plan_factory ' + planner.description + ' 调用 {"id":"mek_plan_factory","params":{"target":"mekanism:alloy_infused","perMinute":18}}。';
  }
  const tradeoff = skills?.get('mek_plan_tradeoff');
  if (tradeoff && /权衡|帕累托|耗时.{0,8}耗材|省材料|最省|最快|极速|多久|耦合|死锁|自举|budget|tradeoff|pareto/iu.test(lineText)) {
    promptHints += '\nmek_plan_tradeoff ' + tradeoff.description + ' 调用 {"id":"mek_plan_tradeoff","params":{"target":"mekanism:alloy_infused","totalQuantity":180,"mode":"two_phase","preference":"balanced"}}。';
  }
  const knowledge = skills?.get('mod_lookup_knowledge');
  if (knowledge && /百科|知识|moddb|mod lookup|怎么合成|如何合成|怎么获得|如何获得|获取方式|有什么用途|用途|做什么用|配方查询|查配方|JEI|Ponder/iu.test(lineText)) {
    promptHints += '\nmod_lookup_knowledge ' + knowledge.description + ' 调用 {"id":"mod_lookup_knowledge","params":{"query":"灌注合金","kind":"all","limit":6}}。';
  }
  const modRecipes: string[] = [];
  if (input.loadedMods?.length && input.recipeProvider && input.tagRegistry) {
    const tags = input.tagRegistry;
    const provider = input.recipeProvider;
    const corpusParts: string[] = [];
    if (goal?.objective) corpusParts.push(goal.objective);
    for (const c of goal?.criteria ?? []) {
      if (c.text) corpusParts.push(c.text);
      for (const ch of c.checks ?? []) {
        if ('item' in ch && typeof ch.item === 'string') corpusParts.push(ch.item);
      }
    }
    const lastPlayer = state.recent.at(-1);
    if (lastPlayer?.text) corpusParts.unshift(lastPlayer.text);
    if (goal?.originalRequest) corpusParts.push(goal.originalRequest);
    const corpus = corpusParts.join('\n');
    const matchedIds = new Set<string>();
    for (const m of corpus.matchAll(/\b([a-z0-9_.-]+:[a-z0-9_./-]+)\b/gu)) {
      const id = m[1]!;
      if (!id.startsWith('minecraft:') && isValidResourceOrTagSpec(id) && !isTagSpec(id)) matchedIds.add(id);
    }
    if (corpus.length > 0) {
      const aliasEntries = Object.entries(tags.itemAliases())
        .filter(([alias, id]) => alias.length >= 2 && id.includes(':') && isValidResourceOrTagSpec(id) && !isTagSpec(id))
        .sort(([a], [b]) => b.length - a.length);
      for (const [alias, id] of aliasEntries) {
        if (corpus.includes(alias)) matchedIds.add(id);
      }
    }
    // Mentioning nearby equipment must not displace the actual dish's recipe.
    const stations = new Set(['farmersdelight:cooking_pot', 'farmersdelight:cutting_board',
      'farmersdelight:stove', 'mekanism:metallurgic_infuser']);
    const ordered = [...matchedIds].sort((a, b) => Number(stations.has(a)) - Number(stations.has(b)));
    const emitted = new Set<string>();
    const isMekItem = (id: string) => ['mekanism', 'mekanismgenerators'].includes(resourceNamespace(id));
    const isTrivialUnpack = (id: string, recipeId?: string) =>
      id.includes(':ingot_') || Boolean(recipeId && /from_block|from_nugget|unpack/i.test(recipeId));
    const pushRecipe = (itemId: string, r: NonNullable<ReturnType<typeof provider.lookupNonNative>[number]>) => {
      if (emitted.has(itemId) || modRecipes.length >= 8) return;
      emitted.add(itemId);
      const label = tags.getDisplayName('item', itemId);
      const station = isTagSpec(r.station.blockSpec) ? r.station.blockSpec : shortResourceId(r.station.blockSpec);
      const isWorkbench = isWorkbenchUniversalRecipe(r, itemId);
      const invocation = (id: string, params: Record<string, string>) => JSON.stringify({ id, params: { ...params, count: 1 } });
      const isInfusing = r.recipeType === 'mekanism:metallurgic_infusing';
      const stationLabel = r.recipeType === 'farmersdelight:cooking'
        ? `厨锅(${station})，invocation=${invocation('fd_cook_pot', { output: itemId })}`
        : r.recipeType === 'farmersdelight:cutting' && r.ingredients[0]
          ? `切菜板(${station})，invocation=${invocation('fd_cut_board', { input: r.ingredients[0].spec })}`
        : isInfusing
          ? `冶金灌注机(${r.station.blockSpec})，invocation=${invocation('mek_metallurgic_infuse', { output: itemId })}`
          : !isWorkbench ? station
            : `${r.station.kind === 'inventory' ? '背包合成' : '工作台'}(${station})，invocation=${invocation('craft_item', { item: itemId })}`;
      const ings = r.ingredients.map(i => {
        const spec = isTagSpec(i.spec)
          ? (() => { const m = tags.expandSpec('item', i.spec); return m.length === 1 ? m[0]! : i.spec; })()
          : shortResourceId(i.spec);
        const ingName = !isTagSpec(spec) ? tags.getDisplayName('item', spec) : undefined;
        const role = i.role === 'catalyst' ? (isInfusing ? '催化剂' : '容器') : i.role;
        return `${ingName ? `${ingName}(${spec})` : spec}×${i.count}${role ? `(${role})` : ''}`;
      }).join('、');
      const heat = r.station.requiresHeatSource ? `；下方需热源(${r.station.requiresHeatSource})` : '';
      const tool = r.station.toolSpec ? `；需工具(${r.station.toolSpec})` : '';
      modRecipes.push(`【${r.source === 'mod_bridge_recipe_manager' ? '服务端配方' : '模组配方'}】${label ? `${label}(${itemId})` : itemId}：工作站=${stationLabel}${heat}${tool}；原料=${ings}`);
      if (!isMekItem(itemId)) return;
      if (isInfusing && !isTagSpec(r.station.blockSpec) && isMekItem(r.station.blockSpec) && !emitted.has(r.station.blockSpec)) {
        const stationRecipe = provider.lookupNonNative(r.station.blockSpec)
          .find(x => isWorkbenchUniversalRecipe(x, r.station.blockSpec));
        if (stationRecipe) pushRecipe(r.station.blockSpec, stationRecipe);
      }
      for (const ing of r.ingredients) {
        if (ing.kind && ing.kind !== 'item') continue;
        const targets = (isTagSpec(ing.spec) ? tags.expandSpec('item', ing.spec) : [ing.spec])
          .filter(isMekItem);
        for (const target of targets) {
          if (emitted.has(target) || modRecipes.length >= 8) continue;
          const sub = provider.lookupNonNative(target)
            .find(x => (isWorkbenchUniversalRecipe(x, target) || x.recipeType === 'mekanism:metallurgic_infusing')
              && !isTrivialUnpack(target, x.recipeId));
          if (sub) pushRecipe(target, sub);
        }
      }
    };
    let roots = 0;
    for (const itemId of ordered) {
      if (roots >= 2) break;
      if (roots && stations.has(itemId) && !lastPlayer?.text.includes(itemId)) continue;
      const recipes = provider.lookupNonNative(itemId);
      const r = recipes[0];
      if (!r) continue;
      roots++;
      pushRecipe(itemId, r);
    }
  }
  return {
    promptVersion: AGENT_PROMPT_VERSION,
    ...(promptHints ? { modContext: { promptHints } } : {}),
    ...(modRecipes.length ? { modRecipes } : {}),
    goal: modelGoal ? projectedGoal : null,
    factLedger,
    ...(criteriaStatus ? { criteriaStatus } : {}),
    ...(affordances.needs.length || affordances.immediateOptions.length ? { affordances } : {}),
    ...(failures?.recentFailures.length ? { failureDigest: failures.recentFailures, bannedStrategies: failures.bannedStrategies } : {}),
    ...(brief ? { worldBrief: brief, playerContext: brief.player } : {}),
    ...(activeAction ? { activeAction } : {}),
    ...(longHorizonStatus ? { longHorizonStatus } : {}),
    ...(goalBacklog ? { goalBacklog } : {}),
    ...(state.goalHistory?.length ? { goalHistory: state.goalHistory } : {}),
    ...(input.persona ? { persona: buildPersonaContext(input.persona, state.companionMemory, state.recent,
      extra.trigger === 'player_message' ? state.recent.at(-1)?.player : goal?.owner) } : {}),
    ...(companionMemory ? { companionMemory } : {}),
    ...(retrievedSkills.length ? { learnedSkills: retrievedSkills } : {}),
    ...(state.survivalAlert ? { survivalAlert: state.survivalAlert } : {}),
    freshEvidenceId: latestObservation?.id,
    lastTool: bounded(latestTool),
    lastFailure: bounded(lastFailure),
    ...(tools ? {
      queryContracts: QUERY_CONTRACTS,
      catalog: projectCompactCatalog(operationCatalog(version, capabilities).filter(c => c.type !== 'say'), 'goal_step'),
      skills: tools.cards.map(card => ({ ...card, available: registry?.find(s => s.id === card.id)?.available })),
      ...(tools.expanded.length ? { expandedSkillParams: tools.expanded } : {}),
    } : {}),
    pendingRequest: state.pendingRequest,
    recent: state.recent,
    craftingKnowledge: (state.craftingRequests ?? []).filter(r => r.goalId === goal?.id).slice(-2)
      .map(r => {
        const result = publicEvidence(actions.query(r.query));
        return {
          query: r.query,
          result: JSON.stringify(result).length < 16000 ? result : { omitted: true, instruction: '缩小 goals 或 includeDependencies=false' },
        };
      }),
    containerMemory,
    evidence: evidence.slice(-6).map(e => {
      if (e.kind === 'query' && (e.data as any)?.query?.type === 'crafting_options') {
        return { ...e, data: { query: (e.data as any).query, instruction: '当前材料结果见 craftingKnowledge；历史完整结果可 read_evidence' } };
      }
      return bounded(e);
    }),
    evidenceIndex: evidence.slice(-64).map(({ id, at, kind, revision }) => ({ id, at, kind, revision })),
    lastEvents: all.filter(e => !['observation', 'query'].includes(e.kind)).slice(-6).map(bounded),
    ...(input.livingState !== undefined ? { livingState: input.livingState } : {}),
    ...extra,
  };
}

/** Byte-bounded working context. Full events remain in the durable store for read_evidence. */
export function packAgentContext(payload:unknown, maxBytes:number):any {
  try {
    return packCognitiveContext(compact(payload), maxBytes);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('COGNITIVE_CONTEXT_LIMIT')) {
      throw new Error('V2_CORE_CONTEXT_LIMIT: ' + error.message, { cause: error });
    }
    throw error;
  }
}
