import type { AgentDecision } from './agent-contract.js';
import type { GoalCheck } from './goal-verification.js';
import type { LearnedSkillStore } from './learned-skills.js';
import type { RuntimeKnowledge } from './modding/runtime-knowledge.js';
import { isWorkbenchUniversalRecipe } from './recipes.js';
import type { BasicOperation } from './schema.js';

function mekConflict(output: string, knowledge: RuntimeKnowledge) {
  const recipes = knowledge.recipeProvider.lookupNonNative(output);
  if (recipes.some(r => r.recipeType === 'mekanism:metallurgic_infusing')) return;
  const craft = recipes.find(r => isWorkbenchUniversalRecipe(r, output));
  if (!craft) return;
  const station = craft.station.kind === 'inventory' ? '背包' : '工作台';
  return `FACT_CONFLICT: ${output} 的配方是${station}合成（craft_item），无冶金灌注配方。请改用 craft_item。`;
}

function potConflict(output: string, knowledge: RuntimeKnowledge) {
  const recipes = knowledge.recipeProvider.lookupNonNative(output);
  if (recipes.some(r => r.recipeType === 'farmersdelight:cooking')) return;
  const craft = recipes.find(r => isWorkbenchUniversalRecipe(r, output));
  if (!craft) return;
  const station = craft.station.kind === 'inventory' ? '背包' : '工作台';
  return `FACT_CONFLICT: ${output} 的配方是${station}合成（craft_item），无厨锅配方。tableRef 只接受已观测的引用，可省略。`;
}

function potClaim(text: string, checks: GoalCheck[], knowledge: RuntimeKnowledge) {
  // A nearby pot alone is not a request to cook. Don't infer a target for mixed orders.
  const claimed = text.split(/[。；，,]/u).some(part =>
    !/(?:不|无须|无需|非|别).{0,6}(?:下锅|厨锅)/u.test(part)
    && /下锅|(?:用|在|通过|由|交给)(?:加热的?|旁边的?)?厨锅.{0,10}(?:做|制作|烹|煮|加工|合成)/u.test(part));
  if (!claimed) return;
  const products = new Set(checks.flatMap(c =>
    c.kind === 'crafted_at_least' || c.kind === 'delivered_to_player' ? [c.item] : []));
  if (products.size === 1) return potConflict([...products][0], knowledge);
}

// Check before announcing a step or letting an embedded firstStep write to the world.
export function stationProblem(decision: AgentDecision, knowledge: RuntimeKnowledge, learned?: LearnedSkillStore) {
  const hasFd = knowledge.loadedMods.includes('farmersdelight');
  const hasMek = knowledge.loadedMods.includes('mekanism');
  if (!hasFd && !hasMek) return;
  if (decision.kind === 'goal') {
    const allChecks = decision.criteria.flatMap(c => c.checks ?? []);
    const conflict = potClaim([decision.objective, decision.speech].join('，'), allChecks, knowledge);
    if (hasFd && conflict) return conflict;
    if (hasMek) {
      const autoBp = allChecks.find(ch => ch.kind === 'blueprint_completed'
        && (ch.blueprintId === 'mek_alloy_factory' || ch.blueprintId === 'mek_logistics_line'));
      const alloyFactoryGoal = /全自动.*灌注合金|灌注合金.*产线|alloy[_ ]?factory/iu.test(decision.objective);
      const bpId = autoBp && autoBp.kind === 'blueprint_completed'
        ? autoBp.blueprintId
        : (alloyFactoryGoal ? 'mek_alloy_factory' : undefined);
      if (bpId && (allChecks.some(ch => ch.kind === 'container_deposited_at_least')
          || (bpId === 'mek_alloy_factory' && allChecks.some(ch => ch.kind === 'crafted_at_least' && ch.item === 'mekanism:alloy_infused'))
          || (alloyFactoryGoal && !autoBp))) {
        return `FACT_CONFLICT: ${bpId} 的建线、配面、试产与成品入桶由单条 checks=[{"kind":"blueprint_completed","blueprintId":"${bpId}"}] 完整核验；自动选址成品桶坐标在建线前未知且由机器自动弹出入桶，请用 blueprint_completed(${bpId}) 并删除多余的 container_deposited_at_least 或 crafted_at_least。`;
      }
    }
  }
  if (decision.kind === 'plan_progress') {
    if (!hasFd) return;
    for (const milestone of decision.milestones ?? []) {
      const conflict = potClaim(milestone.title, milestone.checks ?? [], knowledge);
      if (conflict) return conflict;
    }
  }
  const step = decision.kind === 'goal' ? decision.firstStep : decision;
  if (step?.kind !== 'skill') return;
  const { invocation } = step;
  if (decision.kind === 'goal' && (invocation.id === 'mek_power_line' || invocation.id === 'mek_logistics_line' || invocation.id === 'mek_alloy_factory')
      && invocation.params.mode === 'build' && !decision.criteria.some(c => c.checks?.some(
        check => check.kind === 'blueprint_completed' && check.blueprintId === invocation.id))) {
    return `FACT_CONFLICT: 新建线路或自动产线的放置与试运由同一个 checks=[{"kind":"blueprint_completed","blueprintId":"${invocation.id}"}] 核验。自动选址时不要猜坐标，管道到货或自动产出不属于伙伴直接存入。`;
  }
  if (invocation.id === 'run_script') {
    const call = /\bsim\.callSkill\s*\(\s*['"\x60](fd_cut_board|fd_cook_pot|mek_metallurgic_infuse|mek_inspect_machine|mek_configure_machine|mek_power_line|mek_logistics_line|mek_alloy_factory|mek_plan_factory|mek_plan_tradeoff|mod_lookup_knowledge)['"\x60]/u.exec(invocation.params.code);
    if (call && !learned?.get(call[1])) {
      return `FACT_CONFLICT: sim.callSkill 仅能调用已学技能，${call[1]} 是独立内置技能，使用 kind=skill 和 invocation。`;
    }
  }
  if (invocation.id === 'fd_cook_pot' && hasFd) return potConflict(invocation.params.output, knowledge);
  if (invocation.id === 'mek_metallurgic_infuse' && hasMek) return mekConflict(invocation.params.output, knowledge);
}

/** Contract preflight, not task planning: reject a known unmet hand prerequisite. */
export function handPrerequisite(operations: BasicOperation[], snapshot: any): string | undefined {
  let held: string | undefined = snapshot?.heldItem?.name;
  for (let i = 0; i < operations.length; i++) {
    const op = operations[i]!;
    if (op.type === 'equip' && op.destination === 'hand') held = op.item;
    else if ((op.type === 'place' || op.type === 'place_entity') && held !== op.item) {
      return `第${i + 1}步 ${op.type} 要求先手持 ${op.item}，当前/前序动作只能确认 ${held ?? '未确认'}。请在本批次显式加入 equip(destination=hand)，或重新观察并调整计划；程序不会自动代选动作。`;
    } else if (['unequip', 'select_slot', 'inventory_move', 'toss', 'consume', 'craft', 'craft_output', 'container_transfer', 'place', 'place_entity'].includes(op.type)) held = undefined;
  }
  return undefined;
}

const ALWAYS_CONSUMABLE_ITEMS = new Set([
  'golden_apple', 'enchanted_golden_apple', 'chorus_fruit', 'milk_bucket', 'honey_bottle', 'potion',
  'suspicious_stew', 'farmersdelight:milk_bottle', 'farmersdelight:apple_cider',
  'farmersdelight:hot_cocoa', 'farmersdelight:melon_juice',
]);

function normalizeItemName(name: string): string {
  return name.startsWith('minecraft:') ? name.slice('minecraft:'.length) : name;
}

function isAlwaysConsumable(name: string): boolean {
  const normalized = normalizeItemName(name);
  return ALWAYS_CONSUMABLE_ITEMS.has(normalized) || ALWAYS_CONSUMABLE_ITEMS.has(name);
}

/** Contract preflight for consume at full hunger: ordinary food cannot be eaten and should be naturally declined. */
export function consumePrerequisite(decision: AgentDecision, snapshot: any): string | undefined {
  if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.food !== 'number' || snapshot.food < 20) return undefined;
  const step = decision.kind === 'goal' ? decision.firstStep : decision;
  if (step?.kind === 'skill' && step.invocation.id === 'run_script') {
    const code = step.invocation.params.code;
    const eatMatch = /\bsim\.eat\s*\(\s*(?:['"`]([^'"`]+)['"`])?/u.exec(code);
    if (eatMatch) {
      const targetItem = eatMatch[1]?.trim();
      if (!targetItem || !isAlwaysConsumable(targetItem)) {
        return 'FACT_CONFLICT: 当前饱食度已满（20/20），普通食物无法在满饱食度下食用（也不要靠瞎跑/跳水去耗饱食度）；请直接用 respond 自然婉拒并说明先收着等饿了再吃。';
      }
    }
  }
  const operations = step?.kind === 'propose' ? step.operations : undefined;
  if (!operations || !operations.some(op => op.type === 'consume')) return undefined;
  let held: string | undefined = typeof snapshot.heldItem?.name === 'string' ? snapshot.heldItem.name : undefined;
  for (const op of operations) {
    if (op.type === 'equip' && (op.destination ?? 'hand') === 'hand') {
      held = op.item;
    } else if (op.type === 'consume') {
      if (!held || !isAlwaysConsumable(held)) {
        return 'FACT_CONFLICT: 当前饱食度已满（20/20），普通食物无法在满饱食度下食用（也不要靠瞎跑/跳水去耗饱食度）；请直接用 respond 自然婉拒并说明先收着等饿了再吃，不要继续调用 consume。';
      }
    }
  }
  return undefined;
}

/** Stable facts, excluding query receipts/short-lived references that change on every read. */
export function stableFacts(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableFacts);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !['ref', 'targetRef', 'itemRef', 'destinationRef', 'offerRef', 'observedAt', 'expiresAt', 'timestamp', 'clientTick', 'observedTick','checkedAt','ageMs'].includes(key))
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, stableFacts(entry)]));
  return value;
}
