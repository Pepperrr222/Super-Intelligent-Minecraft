import { createHash } from 'node:crypto';
import { boundedComplete, parseJsonObject, type LlmClient, type LlmRequest } from './llm.js';
import { buildCompactSchemaGuide, packCognitiveContext, type ContextTrigger } from './cognitive/context-projector.js';
import { SYSTEM_TEMPLATE, SOCIAL_SYSTEM_MAX_BYTES, SOCIAL_USER_MAX_BYTES } from './cognitive/social-stream.js';
import { inputJsonSchema, basicOperationSchema } from './schema.js';
import { agentDecisionSchema, farmersDecisionSchema, mekanismDecisionSchema, type AgentDecision } from './agent-contract.js';
import { AGENT_PROMPT_VERSION, AGENT_DECISION_PROMPT } from './agent-prompts.js';
import { QUERY_CONTRACTS } from './tool-contracts.js';

/** One registry binds each cognitive responsibility to its prompt and output contract. */
const roles = {
  decision: { prompt: AGENT_DECISION_PROMPT, schema: agentDecisionSchema },
} as const;
export type BrainRole = keyof typeof roles;
export type BrainResult<R extends BrainRole> = R extends 'decision' ? AgentDecision : never;

export function brainSystemPrompt(role: BrainRole, trigger: ContextTrigger = 'goal_step'): string {
  return `SIM_AGENT_ROLE=${role}\n${roles[role].prompt}\n${buildCompactSchemaGuide(trigger)}`;
}

// Bind approval to both actual decision prompts, the read-only social template and the
// complete validator. Only the compact guide is sent over the wire.
const schemaHash = createHash('sha256').update(JSON.stringify(inputJsonSchema(agentDecisionSchema))).digest('hex');
export function brainPromptManifest() {
  const prompts = (['goal_step', 'player_message'] as const).map(trigger => ({
    role: 'decision' as const, trigger, system: brainSystemPrompt('decision', trigger), maxTokens: 5000,
  }));
  const inputContract = {
    schemaHash,
    social: { systemTemplate: SYSTEM_TEMPLATE, suffix: 'personaText(persona)', maxTokens: 160, temperature: 0.5, maxSystemBytes: SOCIAL_SYSTEM_MAX_BYTES, maxUserBytes: SOCIAL_USER_MAX_BYTES },
    normal: 'JSON.stringify(packCognitiveContext(payload, maxContextBytes))',
    correction: '{"input": <compressed original payload>, "correction": <schema error, max 1800 chars>}',
    fields: ['promptVersion', 'factLedger', 'affordances', 'failureDigest', 'bannedStrategies', 'worldBrief', 'playerContext', 'goal', 'activeAction', 'longHorizonStatus', 'modContext', 'goalBacklog', 'goalHistory', 'persona', 'companionMemory', 'learnedSkills', 'survivalAlert', 'pendingRequest', 'recent', 'craftingKnowledge', 'containerMemory',
      'evidence', 'evidenceIndex', 'lastEvents', 'lastTool', 'lastFailure', 'failureScene', 'catalog', 'skills', 'expandedSkillParams', 'queryContracts', 'freshEvidenceId'],
    triggers: {player_message: ['message'], goal_step: ['goal']},
    queryContracts: QUERY_CONTRACTS,
    temperature: 0.1,
  };
  const body = { version: AGENT_PROMPT_VERSION, prompts, inputContract };
  return { ...body, hash: createHash('sha256').update(JSON.stringify(body)).digest('hex') };
}

const MULTI_STEP_PATTERN = /(?:然后|接着|之后|再把|再去|并且|顺便|同时|分别|依次|如果.{0,12}就|先.{1,12}再|帮我建|盖一|造一|搭一)/u;
const MEMORY_PATTERN = /(?:记住|记下|忘掉|忘记|删除.{0,6}记忆|地标|偏好|习惯|以后都|回家|基地|矿洞|仓库|记得)/u;

/**
 * Conservative heuristic deciding whether a single decision turn is simple enough
 * to try an optional secondary/fast API before falling back to the primary model.
 * Schema corrections, reconciliation, failures, multi-criterion goals and stage
 * plans always stay on the primary reasoning model.
 */
export function isSimpleDecisionPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const p = payload as Record<string, any>;
  if (p.survivalAlert || p.goalBacklog) return false;
  const goal = p.goal as Record<string, any> | null | undefined;
  const hasOpenGoal = Boolean(goal && !['completed', 'failed', 'cancelled'].includes(goal.status));

  if (p.trigger === 'player_message') {
    if (hasOpenGoal || p.pendingRequest) return false;
    const text = typeof p.message?.text === 'string' ? p.message.text.trim() : '';
    if (!text || text.length > 40) return false;
    return !MULTI_STEP_PATTERN.test(text) && !MEMORY_PATTERN.test(text);
  }

  if (p.trigger === 'goal_step') {
    if (!hasOpenGoal || !goal) return false;
    if (goal.horizon === 'long' || goal.horizon === 'open_ended' || (Array.isArray(goal.milestones) && goal.milestones.length > 0)) return false;
    if (goal.pendingBatch || goal.status === 'reconciling' || goal.stage) return false;
    if (p.lastFailure || p.failureDigest) return false;
    if (!Array.isArray(goal.criteria) || goal.criteria.length !== 1) return false;
    if ((goal.noProgress ?? 0) > 1 || (goal.readOnlySteps ?? 0) > 2) return false;
    const lastTool = p.lastTool as Record<string, any> | undefined;
    if (!lastTool) return false;
    if (lastTool.kind === 'batch' && lastTool.data?.state === 'completed') return true;
    if (lastTool.kind === 'query' && lastTool.data?.result?.status === 'succeeded') return true;
    return false;
  }

  return false;
}

export type AgentBrainOptions = {
  skills?: import('./skill-runtime.js').SkillRegistry;
  model?: LlmClient;
  /** Backward-compatible configuration alias for model. */
  director?: LlmClient;
  /** Optional secondary fast/cost-efficient endpoint for simple turns; falls back to primary on failure. */
  simpleModel?: LlmClient | false;
  /** Timeout for the optional secondary simple endpoint. */
  simpleTimeoutMs?: number;
  /** Custom predicate deciding whether a payload may use simpleModel. */
  simpleRoute?: (payload: unknown) => boolean;
  /** Deprecated: the unified loop does not select a separate executor client. */
  executor?: LlmClient;
  callTimeoutMs?: number;
  maxContextBytes?: number;
  /** Production wiring requires review; direct injected test clients need no credentials. */
  requirePromptApproval?: boolean;
  approvedPromptHash?: string;
};

/** Pure model boundary: no scheduler, Bot, storage mutations, or automatic retries. */
function proposeOperationHint(candidate: unknown): string {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return '';
  const body = candidate as { kind?: unknown; operations?: unknown; firstStep?: unknown };
  const ops = body.kind === 'propose'
    ? body.operations
    : body.kind === 'goal' && body.firstStep && typeof body.firstStep === 'object' && (body.firstStep as { kind?: unknown }).kind === 'propose'
      ? (body.firstStep as { operations?: unknown }).operations
      : undefined;
  if (!Array.isArray(ops) || !ops.length) return '';
  const hints: string[] = [];
  const seen = new Set<string>();
  for (const op of ops) {
    const type = op && typeof op === 'object' && typeof (op as { type?: unknown }).type === 'string'
      ? (op as { type: string }).type : undefined;
    if (!type || seen.has(type)) continue;
    seen.add(type);
    const match = basicOperationSchema.options.find(opt => opt.shape.type.value === type);
    if (!match) continue;
    const keys = Object.keys(match.shape);
    hints.push(keys.length === 1
      ? `操作 ${type} 仅允许字段 {type:"${type}"}（无其他参数${type === 'consume' ? '；需先 equip 物品到主手' : ''}）`
      : `操作 ${type} 允许的字段仅限: ${keys.join(', ')}`);
  }
  return hints.length ? `\n[operation_schema_hint] ${hints.join('；')}` : '';
}

export class AgentBrain {
  constructor(private readonly options: AgentBrainOptions = {}) {}

  assertReady(role: BrainRole): void {
    if (this.options.requirePromptApproval && this.options.approvedPromptHash !== brainPromptManifest().hash) {
      throw new Error('BRAIN_PROMPTS_NOT_REVIEWED');
    }
    if (!(this.options.model ?? this.options.director)) {
      throw new Error('V2_MODEL_NOT_CONFIGURED');
    }
  }

  async infer<R extends BrainRole>(role: R, payload: unknown, signal: AbortSignal, correction?: string):
    Promise<{
      raw: string;
      route: 'primary' | 'simple';
      fallbackFromSimple?: boolean;
      result: { ok: true; value: BrainResult<R> } | { ok: false; correction: string };
    }> {
    if (signal.aborted) throw new Error('LLM_CANCELLED');
    this.assertReady(role);
    const primary = this.options.model ?? this.options.director;
    if (!primary) throw new Error('V2_MODEL_NOT_CONFIGURED');
    const simple = this.options.simpleModel && this.options.simpleModel !== primary ? this.options.simpleModel : undefined;
    const shouldTrySimple = Boolean(simple && !correction && (this.options.simpleRoute ?? isSimpleDecisionPayload)(payload));

    const limit = this.options.maxContextBytes ?? 64_000;
    const problem = correction?.slice(0, 1800);
    const value = payload as Record<string, unknown>;
    const trigger = value?.trigger === 'player_message' ? 'player_message' : 'goal_step';
    const input = packCognitiveContext(value, problem ? limit - Buffer.byteLength(problem) - 64 : limit);
    const request: LlmRequest = {
      system: brainSystemPrompt(role, trigger),
      user: JSON.stringify(problem ? { input, correction: problem } : input),
      temperature: 0.1, maxTokens: 5000, signal,
    };

    let raw: string;
    let route: 'primary' | 'simple' = 'primary';
    let fallbackFromSimple = false;
    if (shouldTrySimple && simple) {
      try {
        raw = await boundedComplete(simple, request, this.options.simpleTimeoutMs ?? Math.min(15_000, this.options.callTimeoutMs ?? 45_000));
        route = 'simple';
      } catch (error) {
        if (signal.aborted) throw new Error('LLM_CANCELLED');
        fallbackFromSimple = true;
        raw = await boundedComplete(primary, request, this.options.callTimeoutMs ?? 45_000);
      }
    } else {
      raw = await boundedComplete(primary, request, this.options.callTimeoutMs ?? 45_000);
    }

    if (signal.aborted) throw new Error('LLM_CANCELLED');
    const candidate = parseJsonObject(raw);
    // Report errors from the requested branch. A union error starts with the
    // vanilla skill list and can hide the real FD parameter issue past 1800 bytes.
    const requestBody = candidate as { kind?: unknown; firstStep?: unknown } | null;
    const nested = requestBody?.kind === 'goal';
    const step = (nested ? requestBody.firstStep : candidate) as { invocation?: { id?: unknown } } | null;
    const id = step?.invocation?.id;
    const isFarmerSkill = (id === 'fd_cook_pot' || id === 'fd_cut_board')
      && this.options.skills?.get('fd_cook_pot') && this.options.skills.get('fd_cut_board');
    const isMekanismSkill = (id === 'mek_metallurgic_infuse' || id === 'mek_inspect_machine'
      || id === 'mek_configure_machine' || id === 'mek_power_line'
      || id === 'mek_logistics_line' || id === 'mek_alloy_factory'
      || id === 'mek_plan_factory' || id === 'mek_plan_tradeoff' || id === 'mod_lookup_knowledge')
      && this.options.skills?.get(id);
    const schema = isFarmerSkill
      ? farmersDecisionSchema.options[nested ? 2 : 1]
      : isMekanismSkill
        ? mekanismDecisionSchema.options[nested ? 2 : 1]
        : roles[role].schema;
    let parsed = schema.safeParse(candidate);
    if (!parsed.success && correction && candidate && typeof candidate === 'object' && !Array.isArray(candidate)
      && (candidate as Record<string, unknown>).kind === 'goal'
      && Object.hasOwn(candidate, 'firstStep')
      && parsed.error.issues.length > 0
      && parsed.error.issues.every(issue => issue.path[0] === 'firstStep')) {
      const { firstStep: _ignored, ...withoutFirstStep } = candidate as Record<string, unknown>;
      const fallback = roles[role].schema.safeParse(withoutFirstStep);
      if (fallback.success) parsed = fallback;
    }
    return {
      raw,
      route,
      ...(fallbackFromSimple ? { fallbackFromSimple: true } : {}),
      result: parsed.success
        ? { ok: true, value: parsed.data as BrainResult<R> }
        : { ok: false, correction: `${parsed.error.message.slice(0, 1400)}${proposeOperationHint(candidate)}`.slice(0, 1800) },
    };
  }
}
