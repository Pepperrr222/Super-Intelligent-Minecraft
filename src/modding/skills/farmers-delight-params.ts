import { z } from 'zod';
import { resourceIdSchema, resourceSpecSchema } from '../resource-id.js';

const position = z.strictObject({ x: z.int(), y: z.int(), z: z.int() }).optional();
const searchRadius = z.int().min(1).max(32).default(6);
export const fdCutBoardParams = z.strictObject({
  input: resourceSpecSchema, count: z.int().min(1).max(16).default(1), boardPosition: position, searchRadius,
});
export const fdCookPotParams = z.strictObject({
  output: resourceIdSchema, count: z.int().min(1).max(8).default(1), potPosition: position, searchRadius,
});
export const farmersSkillSchema = z.discriminatedUnion('id', [
  z.strictObject({ id: z.literal('fd_cut_board'), params: fdCutBoardParams }),
  z.strictObject({ id: z.literal('fd_cook_pot'), params: fdCookPotParams }),
]);
