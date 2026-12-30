import { taskDagSchema } from './planning/task-dag.js';
import { z } from 'zod';
import { basicOperationSchema, querySchema } from './schema.js';
import { resourceMemorySchema } from './resource-memory.js';
import { stagePlanSchema,stageStateSchema } from './stage-plan.js';
import { goalCheckSchema } from './goal-verification.js';
import { farmersSkillSchema } from './modding/skills/farmers-delight-params.js';
import { mekanismSkillSchema } from './modding/skills/mekanism-params.js';
import { companionSkillSchema, sessionSkillSchema } from './companion-skills.js';
import { companionMemoryOpSchema, companionMemorySchema } from './companion-memory.js';
import {
  goalHorizonSchema,
  goalNotebookSchema,
  longHorizonMetaSchema,
  milestoneSchema,
  planProgressDecisionSchema,
} from './long-horizon.js';

const text = z.string().trim().min(1).max(2000);
const list = z.array(text).max(32);
const criterionObject = z.object({ id: text, text,
  checks: z.array(goalCheckSchema).min(1).max(16).optional(),
  // Explicit declaration for requirements that cannot be program-verified; bare omission is only valid in stored legacy goals.
  unverifiable: z.literal(true).optional(),
}).strict();
export const criteriaSchema = z.array(criterionObject).min(1).max(32)
  .refine(items => new Set(items.map(i => i.id)).size === items.length, 'criterion ids must be unique');
/** Decisions must attach checks or explicitly declare unverifiable; one requirement must not split into a bare redundant criterion. */
export const decisionCriteriaSchema = criteriaSchema
  .refine(items => items.every(i => i.unverifiable === true || (i.checks?.length ?? 0) > 0),
    '每项 criterion 必须带至少一个 checks；确实无法程序核验的少数要求才显式 unverifiable:true（完成需玩家核实）；不要留空检查，也不要把可用 check 表达的要求拆成无检查的冗余条目');
export const assessmentSchema = z.object({
  verdicts: z.array(z.object({ criterionId: text, verdict: z.enum(['met', 'not_met', 'unknown']),
    evidenceIds: z.array(text).max(32), explanation: text }).strict()).min(1).max(32),
  omittedRequirements: list,
  summary: text,
}).strict();
const speech = z.string().trim().min(1).max(120).optional();
const skillStep = z.object({ kind: z.literal('skill'), purpose: text, invocation: companionSkillSchema }).strict();
const operationStep = z.object({ kind: z.literal('propose'), purpose: text,
  operations: z.array(basicOperationSchema).min(1).max(4) }).strict();
// Keep legacy top-level purpose lengths and flags. Embedded steps have a smaller, strict surface.
const shortPurpose = { purpose: text.max(200) };
const firstStep = z.discriminatedUnion('kind', [
  skillStep.extend(shortPurpose), operationStep.extend(shortPurpose),
]).optional();

export const routeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('goal'), mode: z.enum(['new', 'amend', 'replace', 'preempt', 'queue']),
    horizon: goalHorizonSchema.optional(),
    objective: text, speech, firstStep,
    criteria: decisionCriteriaSchema, assumptions: list }).strict(),
  z.object({ kind: z.literal('respond'), text }).strict(),
  z.object({ kind: z.literal('control'), action: z.enum(['cancel', 'pause', 'resume']) }).strict(),
  z.object({ kind: z.literal('ask'), question: text, reason: text }).strict(),
  z.object({
    kind: z.literal('remember'),
    operations: z.array(companionMemoryOpSchema).min(1).max(4),
    reply: text,
  }).strict(),
]);
export const directorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('reconcile'), evidenceIds: z.array(text).min(1).max(32), explanation: text }).strict(),
  z.object({ kind: z.literal('advance'), next: text, constraints: list, expectedEvidence: list }).strict(),
  z.object({ kind: z.literal('assess') }).strict(),
  z.object({ kind: z.literal('ask'), question: text, reason: text }).strict(),
  z.object({ kind: z.literal('wait'), reason: text, milliseconds: z.number().int().min(100).max(60_000) }).strict(),
  z.object({ kind: z.literal('blocked'), reason: text }).strict(),
]);
export const executionSchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('plan'),plan:stagePlanSchema}).strict(),
  z.object({ kind: z.literal('read_evidence'), ids: z.array(text).min(1).max(8) }).strict(),
  z.object({ kind: z.literal('query'), query: querySchema }).strict(),
  operationStep.extend({ speech,
    continueStage:z.boolean().optional(),
    // Accepted only for old clients; no model review is performed regardless of this value.
    requestReview:z.boolean().optional() }),
  z.object({ kind:z.literal('stage_done'), summary:text }).strict(),
  z.object({ kind: z.literal('cannot_execute'), reason: text }).strict(),
]);
export type Assessment = z.infer<typeof assessmentSchema>;
export type Direction = Extract<z.infer<typeof directorSchema>, { kind: 'advance' }>;

const cognitiveFields = {
  thought: z.string().max(300).optional(),
  diagnosis: z.string().max(300).optional(),
  hypothesis: z.string().max(300).optional(),
};

/** One decision protocol: no natural-language handoff to a second planning model. */
export const agentDecisionSchema = z.discriminatedUnion('kind', [
  routeSchema.options[0].safeExtend(cognitiveFields),
  routeSchema.options[1].safeExtend(cognitiveFields),
  routeSchema.options[2].safeExtend(cognitiveFields),
  routeSchema.options[3].safeExtend(cognitiveFields),
  routeSchema.options[4].safeExtend(cognitiveFields),
  executionSchema.options[0].safeExtend(cognitiveFields),
  executionSchema.options[1].safeExtend(cognitiveFields),
  executionSchema.options[2].safeExtend(cognitiveFields),
  executionSchema.options[3].safeExtend(cognitiveFields),
  directorSchema.options[0].safeExtend(cognitiveFields),
  directorSchema.options[4].safeExtend(cognitiveFields),
  directorSchema.options[5].safeExtend(cognitiveFields),
  planProgressDecisionSchema.safeExtend({ ...cognitiveFields, speech }),
  z.object({
    kind: z.literal('search_memory'),
    query: z.string().trim().min(1).max(160),
    kinds: z.array(z.enum(['landmarks', 'preferences', 'lessons', 'episodes', 'skills'])).min(1).max(5).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  }).strict().safeExtend(cognitiveFields),
  z.object({kind:z.literal('finish'),assessment:assessmentSchema}).strict().safeExtend(cognitiveFields),
  skillStep.safeExtend({ ...cognitiveFields, speech }),
]);
// The reviewed vanilla contract is unchanged. Only bridge-enabled sessions parse these extensions.
const farmersStep = skillStep.extend({ invocation: farmersSkillSchema });
export const farmersDecisionSchema = z.union([
  agentDecisionSchema,
  farmersStep.safeExtend({ ...cognitiveFields, speech }),
  routeSchema.options[0].extend({ firstStep: farmersStep.extend(shortPurpose) }).safeExtend(cognitiveFields),
]);
const mekanismStep = skillStep.extend({ invocation: mekanismSkillSchema });
export const mekanismDecisionSchema = z.union([
  agentDecisionSchema,
  mekanismStep.safeExtend({ ...cognitiveFields, speech }),
  routeSchema.options[0].extend({ firstStep: mekanismStep.extend(shortPurpose) }).safeExtend(cognitiveFields),
]);
type SessionDecision = z.infer<typeof farmersDecisionSchema> | z.infer<typeof mekanismDecisionSchema>;
export type AgentDecision = Exclude<SessionDecision, { kind: 'skill' }>
  | (Omit<Extract<SessionDecision, { kind: 'skill' }>, 'invocation'> & { invocation: z.infer<typeof sessionSkillSchema> });

export const goalSchema = z.object({
  activeConstraints: z.array(z.string().min(1).max(120)).max(6).optional(),
  steeringNotes: z.array(z.object({
    at: z.number(), text: z.string().min(1).max(160), lookTarget: z.unknown().optional(),
  })).max(4).optional(),
  inventoryBaseline: z.record(z.string(), z.number()).optional(),
  id: text, owner: text, revision: z.number().int().min(1), originalRequest: text,
  messages: z.array(z.object({ id: text, text, at: z.number() })).max(128),
  objective: text, criteria: criteriaSchema, assumptions: list, remaining: list,
  status: z.enum(['active', 'waiting_world', 'waiting_player', 'paused', 'preempted', 'queued', 'reconciling', 'completed', 'failed', 'cancelled']),
  createdAt: z.number(), deadline: z.number(), wakeAt: z.number().optional(),
  budget: z.object({ calls: z.number().int().nonnegative(), operations: z.number().int().nonnegative(), activeMs: z.number().nonnegative() }),
  noProgress: z.number().int().nonnegative(), lastState: z.string(),
  readOnlySteps: z.number().int().nonnegative().optional(),
  positionProgress: z.record(z.string().min(1).max(200), z.object({
    dimension: z.string(), bestDistance: z.number().finite().nonnegative(), stalls: z.number().int().nonnegative(),
  }).strict()).optional(),
  collectionTotals: z.record(z.string().min(1).max(100), z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)).optional(),
  collectionBatches: z.array(text).max(2048).optional(),
  reconciliationFailures: z.number().int().nonnegative().optional(),
  pendingBatch: z.object({ id: text, revision: z.number().int(), operations: z.array(basicOperationSchema),
    skill: sessionSkillSchema.optional(), reservedActions: z.number().int().min(1).max(64).optional(),
  }).optional(),
  assessment: assessmentSchema.optional(),
  stage:stageStateSchema.optional(),
  horizon: goalHorizonSchema.optional(),
  milestones: z.array(milestoneSchema).max(16).optional(),
  taskDag: taskDagSchema.optional(),
  notebook: goalNotebookSchema.optional(),
  longHorizon: longHorizonMetaSchema.optional(),
}).strict();
export type AgentGoal = z.infer<typeof goalSchema>;
export const eventSchema = z.object({ id: text, at: z.number(), goalId: text.nullable(), revision: z.number().int(),
  kind: z.enum(['message', 'observation', 'query', 'proposal', 'review', 'submitted', 'batch', 'assessment', 'control', 'error', 'reply', 'memory', 'steering']),
  data: z.unknown(),
}).strict();
export type AgentEvent = z.infer<typeof eventSchema>;
export const survivalAlertSchema = z.object({
  id: text,
  at: z.number(),
  countInWindow: z.number().int().min(1),
  windowMs: z.number().int().min(1),
  dominantStimulus: z.enum(['drowning', 'low_health', 'hunger']),
  stimuli: z.object({
    drowning: z.number().int().nonnegative(),
    low_health: z.number().int().nonnegative(),
    hunger: z.number().int().nonnegative(),
  }).strict(),
  health: z.number().nullable(),
  food: z.number().nullable(),
  oxygen: z.number().nullable(),
  position: z.object({ x: z.number(), y: z.number(), z: z.number() }).strict().nullable(),
  summary: text,
}).strict();
export type SurvivalAlert = z.infer<typeof survivalAlertSchema>;
export const goalHistoryEntrySchema = z.object({
  id: text,
  owner: text,
  objective: text,
  status: z.enum(['completed', 'failed', 'cancelled', 'paused', 'preempted']),
  remaining: list,
  summary: text.optional(),
  at: z.number(),
}).strict();
export type GoalHistoryEntry = z.infer<typeof goalHistoryEntrySchema>;

export const agentStateSchema = z.object({ worldModel: z.unknown().optional(), version: z.literal(2), sequence: z.number().int().nonnegative(),
  resources:resourceMemorySchema.optional(),
  companionMemory: companionMemorySchema.optional(),
  craftingRequests:z.array(z.object({goalId:text,query:querySchema})).max(8).optional(),
  goal: goalSchema.nullable(),
  goalStack: z.array(goalSchema).max(4).optional(),
  goalQueue: z.array(goalSchema).max(8).optional(),
  goalHistory: z.array(goalHistoryEntrySchema).max(16).optional(),
  survivalAlert: survivalAlertSchema.optional(),
  events: z.array(eventSchema).max(2048),
  recent: z.array(z.object({ player: text, text, at: z.number() })).max(16),
  pendingRequest: z.object({ player: text, id: text, text, at: z.number() }).optional(),
}).strict();
export type AgentState = z.infer<typeof agentStateSchema>;
export const emptyAgentState = (): AgentState => ({ version: 2, sequence: 0, goal: null, events: [], recent: [] });
export const isOpenGoal = (goal: AgentGoal | null): goal is AgentGoal => !!goal && !['completed', 'failed', 'cancelled'].includes(goal.status);

/** Remove opaque item internals, preserve complete evidence structure. No diagnostic truncation. */
export function publicEvidence(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicEvidence);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/^(nbt|components|removedComponents|fingerprint|uuid|metadata|apiKey|authorization|password|secret|token)$/i.test(key))
    .map(([key, entry]) => [key, publicEvidence(entry)]));
  return typeof value === 'bigint' ? String(value) : value;
}
