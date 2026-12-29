import type { AgentDecision } from './agent-contract.js';
import type { GoalCheck } from './goal-verification.js';
import type { LearnedSkillStore } from './learned-skills.js';
import type { RuntimeKnowledge } from './modding/runtime-knowledge.js';
import { isWorkbenchUniversalRecipe } from './recipes.js';
import type { BasicOperation } from './schema.js';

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
  if (!knowledge.loadedMods.includes('farmersdelight')) return;
  if (decision.kind === 'goal') {
    const conflict = potClaim([decision.objective, decision.speech].join('，'),
      decision.criteria.flatMap(c => c.checks ?? []), knowledge);
    if (conflict) return conflict;
  }
  if (decision.kind === 'plan_progress') {
    for (const milestone of decision.milestones ?? []) {
      const conflict = potClaim(milestone.title, milestone.checks ?? [], knowledge);
      if (conflict) return conflict;
    }
  }
  const step = decision.kind === 'goal' ? decision.firstStep : decision;
  if (step?.kind !== 'skill') return;
  const { invocation } = step;
  if (invocation.id === 'run_script') {
    const call = /\bsim\.callSkill\s*\(\s*['"\x60](fd_cut_board|fd_cook_pot)['"\x60]/u.exec(invocation.params.code);
    if (call && !learned?.get(call[1])) {
      return `FACT_CONFLICT: sim.callSkill 仅能调用已学技能，${call[1]} 是独立内置技能，使用 kind=skill 和 invocation。`;
    }
  }
  if (invocation.id === 'fd_cook_pot') return potConflict(invocation.params.output, knowledge);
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

/** Stable facts, excluding query receipts/short-lived references that change on every read. */
export function stableFacts(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableFacts);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !['ref', 'targetRef', 'itemRef', 'destinationRef', 'offerRef', 'observedAt', 'expiresAt', 'timestamp', 'clientTick', 'observedTick','checkedAt','ageMs'].includes(key))
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, stableFacts(entry)]));
  return value;
}
