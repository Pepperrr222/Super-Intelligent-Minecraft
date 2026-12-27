import type { ModPackPlugin } from '../modpack-plugin.js';
import { defineRecipe, type UniversalStationRequirement } from '../recipe-graph.js';

const fd = 'farmersdelight:';
const pot = fd + 'cooking_pot', board = fd + 'cutting_board', stove = fd + 'stove';
const heat = '#farmersdelight:heat_sources';
const cutting: UniversalStationRequirement = { kind: 'world_interact', blockSpec: board, toolSpec: '#c:tools/knives' };
const cooking: UniversalStationRequirement = { kind: 'block_gui', blockSpec: pot, requiresHeatSource: heat };
const ingredient = (spec: string, count = 1) => ({ spec, count });
const food = (displayName: string, nutrition: number, saturation: number) => ({ displayName, food: { nutrition, saturation } });
const knife = { isTool: true, nonStashable: true };

export const FARMERS_DELIGHT_PLUGIN: ModPackPlugin = {
  modId: 'farmersdelight',
  promptHints: '农夫乐事：厨锅下放 #farmersdelight:heat_sources，食材放 input，碗放 catalyst，成品取 output。先把食材放在切菜板上，再持 #c:tools/knives 右键切割。',
  tags: {
    block: { [heat]: ['magma_block', 'campfire', stove, 'soul_campfire'] },
    station: { '#farmersdelight:stations': [pot, board, stove] },
    item: {
      '#c:tools/knives': [fd + 'flint_knife', fd + 'iron_knife'],
      '#c:crops/tomato': [fd + 'tomato'], '#c:crops/onion': [fd + 'onion'],
      '#c:foods/vegetables': ['#c:crops/tomato', '#c:crops/onion'],
      '#c:foods/raw_meat': [fd + 'minced_beef', fd + 'bacon'],
      '#c:foods/cooked_meat': [fd + 'cooked_bacon', fd + 'beef_patty'],
      '#c:foods': [fd + 'tomato_sauce', fd + 'beef_stew', fd + 'tomato_slice'],
    },
  },
  items: {
    [fd + 'tomato']: food('番茄', 1, 0.6), [fd + 'onion']: food('洋葱', 2, 0.8),
    [fd + 'tomato_sauce']: food('番茄酱', 2, 2.4), [fd + 'beef_stew']: food('炖牛肉', 12, 19.2),
    [fd + 'cooked_bacon']: food('熟培根', 4, 6.4), [fd + 'minced_beef']: food('牛肉馅', 2, 1.2),
    [fd + 'tomato_slice']: food('番茄片', 1, 0.2),
    [fd + 'flint_knife']: { ...knife, displayName: '燧石刀' },
    [fd + 'iron_knife']: { ...knife, displayName: '铁刀' },
  },
  blocks: {
    [pot]: { displayName: '厨锅', isStation: true, isContainer: true, mineableTag: '#mineable/pickaxe' },
    [board]: { displayName: '切菜板', isStation: true, mineableTag: '#mineable/axe' },
    [stove]: { displayName: '炉灶', isStation: true, isHeatSource: true, mineableTag: '#mineable/pickaxe' },
  },
  entities: {},
  recipes: [
    defineRecipe({
      source: 'modpack_plugin', recipeType: 'minecraft:crafting',
      station: { kind: 'block_gui', blockSpec: 'crafting_table' },
      ingredients: [ingredient('iron_ingot', 6), ingredient('brick', 2), ingredient('wooden_shovel')],
      outputs: [{ item: pot, count: 1 }],
    }),
    ...[['beef', 'minced_beef'], ['porkchop', 'bacon'], ['#c:crops/tomato', 'tomato_slice']].map(([spec, product]) =>
      defineRecipe({
        source: 'modpack_plugin', recipeType: fd + 'cutting', station: cutting,
        ingredients: [ingredient(spec)], outputs: [{ item: fd + product, count: 2 }],
      })),
    defineRecipe({
      source: 'modpack_plugin', recipeType: fd + 'cooking', station: cooking,
      ingredients: [ingredient('#c:crops/tomato', 2), ingredient('bowl')],
      outputs: [{ item: fd + 'tomato_sauce', count: 1 }],
    }),
    defineRecipe({
      source: 'modpack_plugin', recipeType: fd + 'cooking', station: cooking,
      ingredients: [ingredient('#c:foods/raw_meat'), ingredient('#c:crops/tomato'), ingredient('carrot'),
        ingredient('potato'), ingredient('bowl')],
      outputs: [{ item: fd + 'beef_stew', count: 1 }],
    }),
  ],
};
