import { z } from 'zod';
import { resourceSpecSchema } from '../resource-id.js';

const position = z.strictObject({ x: z.int(), y: z.int(), z: z.int() });
const infuserPosition = position.optional();
const sideMode = z.enum(['none','input','input_1','input_2','output','output_1','output_2','input_output','energy','extra']);
const sidesPatch = z.strictObject({
  north: sideMode.optional(), south: sideMode.optional(), east: sideMode.optional(),
  west: sideMode.optional(), up: sideMode.optional(), down: sideMode.optional(),
}).refine(s => Object.values(s).some(v => v !== undefined), '至少指定一个面');
export const mekMetallurgicInfuseParams = z.strictObject({
  output: resourceSpecSchema,
  count: z.int().min(1).max(64).default(1),
  infuserPosition,
  searchRadius: z.int().min(2).max(32).default(16),
});
export const mekInspectParams = z.strictObject({ position });
export const mekConfigureMachineParams = z.strictObject({
  position,
  transmission: z.enum(['item', 'energy', 'chemical', 'fluid']),
  sides: sidesPatch.optional(),
  ejecting: z.boolean().optional(),
}).refine(p => p.sides !== undefined || p.ejecting !== undefined, '需指定 sides 或 ejecting');
export const mekLogisticsParams = z.strictObject({
  mode: z.enum(['plan', 'build']),
  source: position.optional(),
  destination: position.optional(),
});
export const mekPowerLineParams = z.strictObject({
  mode: z.enum(['plan', 'build']),
  generator: position.optional(),
  infuser: position.optional(),
});
export const mekAlloyFactoryParams = z.strictObject({
  mode: z.enum(['plan', 'build']),
  count: z.int().min(1).max(8).default(3),
});
export const mekPlanFactoryParams = z.strictObject({
  target: z.string().trim().min(1).max(100),
  perMinute: z.number().finite().positive(),
  importsMax: z.record(z.string().min(1), z.number().finite().nonnegative()).optional(),
  gridMaxJPerTick: z.number().finite().nonnegative().optional(),
  allowGenerators: z.boolean().default(true),
  allowVoid: z.boolean().default(false),
  reuseExisting: z.boolean().default(true),
  scanRadius: z.int().min(4).max(32).default(24),
});
export const mekPlanTradeoffParams = z.strictObject({
  target: z.string().trim().min(1).max(100),
  totalQuantity: z.number().finite().positive(),
  mode: z.enum(['two_phase', 'bootstrap']).default('two_phase'),
  preference: z.enum(['balanced', 'min_time', 'min_material']).default('balanced'),
  timeBudgetSeconds: z.number().finite().positive().optional(),
  materialBudget: z.number().finite().positive().optional(),
  importsMax: z.record(z.string().min(1), z.number().finite().nonnegative()).optional(),
  initialInventory: z.record(z.string().min(1), z.number().finite().nonnegative()).optional(),
  gridMaxJPerTick: z.number().finite().nonnegative().optional(),
  allowGenerators: z.boolean().default(true),
  allowUpgrades: z.boolean().default(true),
  reuseExisting: z.boolean().default(true),
  scanRadius: z.int().min(4).max(32).default(24),
});
export const modLookupKnowledgeParams = z.strictObject({
  query: z.string().trim().min(1).max(100),
  kind: z.enum(['all', 'item', 'recipe', 'machine']).default('all'),
  limit: z.int().min(1).max(15).default(6),
  packDigest: z.string().trim().min(1).optional(),
});
export const mekanismSkillSchema = z.discriminatedUnion('id', [
  z.strictObject({ id: z.literal('mek_metallurgic_infuse'), params: mekMetallurgicInfuseParams }),
  z.strictObject({ id: z.literal('mek_inspect_machine'), params: mekInspectParams }),
  z.strictObject({ id: z.literal('mek_configure_machine'), params: mekConfigureMachineParams }),
  z.strictObject({ id: z.literal('mek_power_line'), params: mekPowerLineParams }),
  z.strictObject({ id: z.literal('mek_logistics_line'), params: mekLogisticsParams }),
  z.strictObject({ id: z.literal('mek_alloy_factory'), params: mekAlloyFactoryParams }),
  z.strictObject({ id: z.literal('mek_plan_factory'), params: mekPlanFactoryParams }),
  z.strictObject({ id: z.literal('mek_plan_tradeoff'), params: mekPlanTradeoffParams }),
  z.strictObject({ id: z.literal('mod_lookup_knowledge'), params: modLookupKnowledgeParams }),
]);
