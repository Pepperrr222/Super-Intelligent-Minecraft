import { createRequire } from 'node:module';
import { z } from 'zod';
import { blockToRequiredItem, parseBlockStateString, summarizeMaterials, type Blueprint, type BlueprintBlock } from './formats.js';

const requireFromBot = createRequire(createRequire(import.meta.url).resolve('mineflayer'));
type State = { name: string; type: string; values?: string[]; num_values: number };
const registry: {
  blocksByName: Record<string, { states: State[] }>;
  itemsByName: Record<string, unknown>;
} = requireFromBot('minecraft-data')('1.21.1');

const blockState = z.string().trim().max(256)
  .regex(/^(?:minecraft:)?[a-z0-9_]+(?:\[[a-z0-9_]+=[a-z0-9_]+(?:,[a-z0-9_]+=[a-z0-9_]+)*\])?$/)
  .refine(raw => {
    const block = parseBlockStateString(raw);
    const { name, properties } = block;
    const def = registry.blocksByName[name];
    if (!Object.hasOwn(registry.blocksByName, name) || !def) return false;
    const item = blockToRequiredItem(block);
    if (!item && !(name.endsWith('_door') && properties.half === 'upper')) return false;
    if (item && !Object.hasOwn(registry.itemsByName, item.item)) return false;
    if (Object.keys(properties).length !== raw.split('=').length - 1) return false;
    return Object.entries(properties).every(([key, value]) => {
      const state = def.states.find(s => s.name === key);
      if (!state) return false;
      if (state.values) return state.values.includes(value);
      if (state.type === 'bool') return value === 'true' || value === 'false';
      return state.type === 'int' && /^(0|[1-9]\d*)$/.test(value) && Number(value) < state.num_values;
    });
  }, '无效的 1.21.1 方块或状态');

const dimension = z.number().int().min(1).max(16);
const title = z.string().trim().min(1).max(80).optional();
const templates = ['cabin', 'tower', 'bridge', 'platform', 'wall', 'storage_room'] as const;
export type BlueprintTemplate = typeof templates[number];
const defaults: Record<BlueprintTemplate, [number, number, number]> = {
  cabin: [7, 7, 5], tower: [5, 5, 10], bridge: [3, 9, 2],
  platform: [5, 5, 1], wall: [7, 1, 3], storage_room: [7, 7, 5],
};

const customSchema = z.object({
  palette: z.record(z.string().regex(/^[^.\s]$/u).max(1), blockState)
    .refine(p => Object.keys(p).length <= 256, '调色板最多 256 项'),
  layers: z.array(z.array(z.string().min(1).max(16)).min(1).max(16)).min(1).max(16),
}).strict().superRefine(({ palette, layers }, ctx) => {
  const depth = layers[0]?.length;
  const width = layers[0]?.[0]?.length;
  let occupied = false;
  const states = new Map(Object.entries(palette).map(([key, raw]) => [key, parseBlockStateString(raw)]));
  for (const [y, layer] of layers.entries()) {
    if (layer.length !== depth || layer.some(row => row.length !== width)) {
      return ctx.addIssue({ code: 'custom', message: '所有层必须是同尺寸矩形' });
    }
    for (const [z, row] of layer.entries()) for (let x = 0; x < row.length; x++) {
      const key = row[x];
      if (key === '.' || key === ' ') continue;
      const state = states.get(key);
      if (!state) return ctx.addIssue({ code: 'custom', message: '未定义符号 ' + key });
      if (state.name.endsWith('_door')) {
        const upper = state.properties.half === 'upper';
        const other = states.get(layers[y + (upper ? -1 : 1)]?.[z]?.[x]);
        if (other?.name !== state.name || (other.properties.half ?? 'lower') !== (upper ? 'lower' : 'upper')
          || ['facing', 'hinge', 'open', 'powered'].some(k => other.properties[k] !== state.properties[k])) {
          return ctx.addIssue({ code: 'custom', message: '门需要上下配对且状态一致', path: ['layers', y, z] });
        }
      }
      occupied = true;
    }
  }
  if (!occupied) ctx.addIssue({ code: 'custom', message: '不能生成空蓝图' });
});

const constructionMaterial = blockState.refine(raw => !parseBlockStateString(raw).name.endsWith('_door'),
  '双格门请通过自定义层图指定');
const preset = z.object({
  name: title, template: z.enum(templates),
  width: dimension.optional(), length: dimension.optional(), height: dimension.optional(),
  material: constructionMaterial.optional(), roofMaterial: constructionMaterial.optional(),
  pillarMaterial: constructionMaterial.optional(), floorMaterial: constructionMaterial.optional(),
  includeInterior: z.boolean().optional(),
}).strict();
export const blueprintGenerationSchema = z.union([
  preset.superRefine((p, ctx) => {
    const room = ['cabin', 'tower', 'storage_room'].includes(p.template);
    if ((room && ((p.width ?? 5) < 5 || (p.length ?? 5) < 5 || (p.height ?? 4) < 4))
      || (p.template === 'bridge' && (p.width ?? 3) < 3)) {
      ctx.addIssue({ code: 'custom', message: '房屋/塔至少 5×5×4，桥宽至少 3' });
    }
  }),
  z.object({ name: title, custom: customSchema }).strict(),
]);
export type GenerateBlueprintParams = z.infer<typeof blueprintGenerationSchema>;
export type CustomBlueprint = z.infer<typeof customSchema>;

/** Layer order is Y (bottom up), row Z (south), character X (east). */
export function generateBlueprint(input: GenerateBlueprintParams): Blueprint {
  const p = blueprintGenerationSchema.parse(input);
  const blocks: BlueprintBlock[] = [];
  function put(x: number, y: number, z: number, raw: string) {
    blocks.push({ x, y, z, ...parseBlockStateString(raw) });
  }
  let size: Blueprint['size'];
  let name: string;
  if ('custom' in p) {
    const { palette, layers } = p.custom;
    size = { x: layers[0][0].length, y: layers.length, z: layers[0].length };
    name = p.name ?? 'custom';
    layers.forEach((layer, y) => layer.forEach((row, z) => {
      for (let x = 0; x < row.length; x++) {
        const key = row[x];
        if (key !== '.' && key !== ' ') put(x, y, z, palette[key]);
      }
    }));
  } else {
    const { template, includeInterior = true, pillarMaterial, roofMaterial } = p;
    const [w, l, h] = defaults[template];
    const { width = w, length = l, height = h } = p;
    name = p.name ?? template;
    size = { x: width, y: height, z: length };
    const tower = template === 'tower';
    const material = p.material ?? (tower || template === 'wall' ? 'stone_bricks' : 'oak_planks');
    const pillar = p.pillarMaterial ?? (tower ? 'cobblestone' : 'oak_log[axis=y]');
    const floor = p.floorMaterial ?? material;
    const roof = p.roofMaterial ?? (tower ? material : 'spruce_planks');
    const mid = Math.floor(width / 2);
    function cell(x: number, y: number, z: number): string | undefined {
      const side = x === 0 || x === width - 1;
      const end = z === 0 || z === length - 1;
      const top = y === height - 1;
      if (template === 'platform') return top ? floor : material;
      if (template === 'wall') return side && pillarMaterial ? pillar : top && roofMaterial ? roof : material;
      if (template === 'bridge') {
        if (!y) return floor;
        if (side) return end ? pillar : roofMaterial ?? 'oak_fence';
        return;
      }
      if (!y) return floor;
      if (top) {
        if (tower && includeInterior && x === 1 && z === length - 2) return;
        return tower && (side || end) && (x + z) % 2 ? undefined : roof;
      }
      if (side && end) return pillar;
      if (z === 0 && x === mid && y <= 2) return y === 1
        ? 'oak_door[facing=south,half=lower]' : 'oak_door[facing=south,half=upper]';
      if (side || end) {
        if (y % 3 === 2 && (side ? z === Math.floor(length / 2) : x === mid)) return 'glass';
        return material;
      }
      if (!includeInterior) return;
      if (tower && x === 1 && z === length - 2) return 'ladder[facing=north]';
      if (y !== 1) return;
      if (template === 'storage_room' && (x === 1 || x === width - 2)) return 'barrel';
      if (x === mid && z === length - 2) return 'torch';
      if (!tower && z === length - 2) {
        if (x === 1) return 'crafting_table';
        if (x === width - 2) return 'chest';
      }
    }
    for (let y = 0; y < height; y++) for (let z = 0; z < length; z++) for (let x = 0; x < width; x++) {
      const raw = cell(x, y, z);
      if (raw) put(x, y, z, raw);
    }
  }
  return { name, format: 'nbt', size, blocks, blockCount: blocks.length, materials: summarizeMaterials(blocks) };
}
