import { z } from 'zod';
import { resourceSpecSchema } from '../resource-id.js';

const position = z.strictObject({ x: z.int(), y: z.int(), z: z.int() });
const infuserPosition = position.optional();
export const mekMetallurgicInfuseParams = z.strictObject({
  output: resourceSpecSchema,
  count: z.int().min(1).max(64).default(1),
  infuserPosition,
  searchRadius: z.int().min(2).max(32).default(16),
});
export const mekInspectParams = z.strictObject({ position });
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
export const mekanismSkillSchema = z.discriminatedUnion('id', [
  z.strictObject({ id: z.literal('mek_metallurgic_infuse'), params: mekMetallurgicInfuseParams }),
  z.strictObject({ id: z.literal('mek_inspect_machine'), params: mekInspectParams }),
  z.strictObject({ id: z.literal('mek_power_line'), params: mekPowerLineParams }),
  z.strictObject({ id: z.literal('mek_logistics_line'), params: mekLogisticsParams }),
]);
