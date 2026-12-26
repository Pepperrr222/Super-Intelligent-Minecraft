import { z } from 'zod';
import { SkillRunError, type SkillDefinition } from '../skill-runtime.js';
import type { BlueprintCatalog } from './catalog.js';
import { computeBlueprintDiff, runBuildBlueprint } from './builder.js';
import type { WorldBlockView } from './placement.js';
import { blueprintGenerationSchema, generateBlueprint } from './generator.js';

const pointSchema = z.object({
  x: z.number().int(),
  y: z.number().int(),
  z: z.number().int(),
}).strict();

const rotationSchema = z.union([
  z.literal(0),
  z.literal(90),
  z.literal(180),
  z.literal(270),
]).default(0);

const existingManageParams = z.object({
  action: z.enum(['search', 'download', 'list', 'inspect']),
  query: z.string().trim().min(1).max(100).optional(),
  url: z.string().trim().min(1).max(500).optional(),
  name: z.string().trim().min(1).max(80).optional(),
  blueprintId: z.string().trim().min(1).max(120).optional(),
  rotation: rotationSchema,
  origin: pointSchema.optional(),
  limit: z.number().int().min(1).max(12).default(6),
}).strict().superRefine((val, ctx) => {
  if (val.action === 'search' && !val.query) {
    ctx.addIssue({ code: 'custom', message: 'action=search 时必须提供 query', path: ['query'] });
  }
  if (val.action === 'download' && !val.url) {
    ctx.addIssue({ code: 'custom', message: 'action=download 时必须提供 url', path: ['url'] });
  }
  if (val.action === 'inspect' && !val.blueprintId) {
    ctx.addIssue({ code: 'custom', message: 'action=inspect 时必须提供 blueprintId', path: ['blueprintId'] });
  }
});

export const blueprintManageParams = z.union([
  existingManageParams,
  ...blueprintGenerationSchema.options.map(option => option.safeExtend({ action: z.literal('generate') })),
]);

export type BlueprintManageParams = z.infer<typeof blueprintManageParams>;

export const buildBlueprintParams = z.object({
  blueprintId: z.string().trim().min(1).max(120),
  origin: pointSchema,
  rotation: rotationSchema,
  clearSite: z.boolean().default(true),
  maxBlocks: z.number().int().min(1).max(32).default(16),
  allowScaffold: z.boolean().default(true),
  avoidStands: z.array(pointSchema).max(16).optional(),
  supplyChests: z.array(pointSchema).max(6).optional(),
}).strict();

export type BuildBlueprintParams = z.infer<typeof buildBlueprintParams>;

export function createBlueprintSkills(catalog: BlueprintCatalog): {
  blueprintManageSkill: SkillDefinition<BlueprintManageParams>;
  buildBlueprintSkill: SkillDefinition<BuildBlueprintParams>;
} {
  const blueprintManageSkill: SkillDefinition<BlueprintManageParams> = {
    id: 'blueprint_manage',
    description: '搜索、下载、列出或检查蓝图。generate 用 template 或 custom 生成本地 .nbt，返回可供 build_blueprint 使用的 blueprintId。custom.layers 自下而上，每行从西向东，行序从北向南，空格和点为空气。',
    inputSchema: blueprintManageParams,
    supportedVersions: ['1.21.1'],
    risk: 'low',
    requiredCapabilities: ['observe', 'place'],
    idempotent: false,
    async run(params, ctx) {
      ctx.check();
      if (params.action === 'generate') {
        try {
          const { action, ...input } = params;
          const blueprint = generateBlueprint(input);
          return { status: 'succeeded', output: await catalog.saveGenerated(blueprint) };
        } catch (err) {
          throw new SkillRunError('BLUEPRINT_GENERATION_FAILED', err instanceof Error ? err.message : String(err));
        }
      }
      if (params.action === 'search') {
        const res = await catalog.searchOnline(params.query!, params.limit);
        return { status: 'succeeded', output: res };
      }
      if (params.action === 'download') {
        try {
          const summary = await catalog.download({ url: params.url!, name: params.name });
          return { status: 'succeeded', output: summary };
        } catch (err) {
          throw new SkillRunError('BLUEPRINT_DOWNLOAD_FAILED', err instanceof Error ? err.message : String(err));
        }
      }
      if (params.action === 'list') {
        const local = await catalog.listLocal();
        return { status: 'succeeded', output: { count: local.length, blueprints: local } };
      }
      const summary = await catalog.inspectSummary(params.blueprintId!, params.rotation);
      if (!params.origin) {
        return { status: 'succeeded', output: summary };
      }
      try {
        const bp = await catalog.load(params.blueprintId!, params.rotation);
        const diff = computeBlueprintDiff(bp, params.origin, pos => {
          const res = ctx.query<WorldBlockView>({ type: 'inspect_block', position: pos });
          return res?.known ? res : null;
        });
        return {
          status: 'succeeded',
          output: {
            ...summary,
            origin: params.origin,
            rotation: params.rotation,
            progress: {
              totalBlocks: diff.totalBlocks,
              doneBlocks: diff.doneBlocks,
              remainingBlocks: diff.remainingBlocks,
              currentLayerY: diff.currentLayerY,
              percent: diff.totalBlocks > 0 ? Number(((diff.doneBlocks / diff.totalBlocks) * 100).toFixed(1)) : 100,
              completed: diff.remainingBlocks === 0,
            },
          },
        };
      } catch {
        return { status: 'succeeded', output: { ...summary, origin: params.origin, rotation: params.rotation } };
      }
    },
  };

  const buildBlueprintSkill: SkillDefinition<BuildBlueprintParams> = {
    id: 'build_blueprint',
    description: '按本地蓝图（.litematic/.schem/.nbt）从下到上分层施工：精确放置楼梯/半砖/原木朝向、清理错块、自动从附近/已知箱子取料并在缺料时返回精确材料清单，支持断点续建',
    inputSchema: buildBlueprintParams,
    supportedVersions: ['1.21.1'],
    risk: 'low',
    requiredCapabilities: ['observe', 'navigate', 'place', 'dig', 'equip'],
    idempotent: false,
    async run(params, ctx) {
      return runBuildBlueprint(params, ctx, catalog);
    },
  };

  return { blueprintManageSkill, buildBlueprintSkill };
}
