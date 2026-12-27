import { z } from 'zod';
import { goalCheckSchema } from '../goal-verification.js';

export const milestoneSchema = z.object({
  id: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(200),
  dependsOn: z.array(z.string().trim().min(1).max(64)).max(8).default([]),
  status: z.enum(['pending', 'active', 'done', 'blocked', 'skipped']).default('pending'),
  checks: z.array(goalCheckSchema).min(1).max(8).optional(),
  checkpointKind: z.enum(['milestone', 'evaluate_stop', 'maintenance', 'patrol_cycle']).optional(),
  summary: z.string().trim().min(1).max(240).optional(),
  attempts: z.number().int().nonnegative().default(0),
  maxAttempts: z.number().int().min(1).max(20).optional(),
  completedAt: z.number().optional(),
}).strict();
export type GoalMilestone = z.infer<typeof milestoneSchema>;
