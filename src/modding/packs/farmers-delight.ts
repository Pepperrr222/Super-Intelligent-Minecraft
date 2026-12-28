import type { ModPackPlugin } from '../modpack-plugin.js';
import { defineRecipe, universalRecipeSchema } from '../recipe-graph.js';
import type { RegistryData } from '../tag-registry.js';
import { createRequire } from 'node:module';
import type packData from './data/farmers-delight-1.21.1.json';

// FoodValues + ModItems, FD 1.3.4. Saturation is restored points (2 * nutrition * modifier).
const food: Record<string, [number, number]> = {
  cabbage: [2, 1.6],
  tomato: [1, 0.6],
  onion: [2, 1.6],
  apple_cider: [0, 0],
  fried_egg: [4, 3.2],
  tomato_sauce: [4, 3.2],
  wheat_dough: [2, 1.2],
  raw_pasta: [2, 1.2],
  pie_crust: [2, 0.8],
  pumpkin_slice: [3, 1.8],
  cabbage_leaf: [1, 0.8],
  minced_beef: [2, 1.2],
  beef_patty: [4, 6.4],
  chicken_cuts: [1, 0.6],
  cooked_chicken_cuts: [3, 3.6],
  bacon: [2, 1.2],
  cooked_bacon: [4, 6.4],
  cod_slice: [1, 0.2],
  cooked_cod_slice: [3, 3],
  salmon_slice: [1, 0.2],
  cooked_salmon_slice: [3, 4.8],
  mutton_chops: [1, 0.6],
  cooked_mutton_chops: [3, 4.8],
  ham: [5, 3],
  smoked_ham: [10, 16],
  melon_popsicle: [3, 1.2],
  sweet_berry_cookie: [2, 0.4],
  honey_cookie: [2, 0.4],
  cake_slice: [2, 0.4],
  apple_pie_slice: [3, 1.8],
  sweet_berry_cheesecake_slice: [3, 1.8],
  pumpkin_pie_slice: [3, 1.8],
  chocolate_pie_slice: [3, 1.8],
  fruit_salad: [6, 7.2],
  glow_berry_custard: [7, 8.4],
  mixed_salad: [6, 7.2],
  nether_salad: [5, 4],
  barbecue_stick: [8, 14.4],
  egg_sandwich: [8, 12.8],
  chicken_sandwich: [10, 16],
  hamburger: [11, 17.6],
  bacon_sandwich: [10, 16],
  mutton_wrap: [10, 16],
  dumplings: [8, 12.8],
  stuffed_potato: [10, 14],
  cabbage_rolls: [5, 5],
  salmon_roll: [7, 8.4],
  cod_roll: [7, 8.4],
  kelp_roll: [12, 12],
  kelp_roll_slice: [6, 6],
  cooked_rice: [6, 4.8],
  bone_broth: [8, 11.2],
  beef_stew: [12, 19.2],
  vegetable_soup: [12, 19.2],
  fish_stew: [12, 19.2],
  onion_soup: [12, 19.2],
  chicken_soup: [12, 19.2],
  fried_rice: [12, 19.2],
  pumpkin_soup: [14, 21],
  baked_cod_stew: [14, 21],
  noodle_soup: [14, 21],
  bacon_and_eggs: [10, 12],
  ratatouille: [10, 12],
  steak_and_potatoes: [12, 19.2],
  pasta_with_meatballs: [12, 19.2],
  pasta_with_mutton_chop: [12, 19.2],
  mushroom_rice: [12, 19.2],
  roasted_mutton_chops: [14, 21],
  vegetable_noodles: [14, 21],
  squid_ink_pasta: [14, 21],
  grilled_salmon: [14, 21],
  roast_chicken: [14, 21],
  stuffed_pumpkin: [14, 21],
  honey_glazed_ham: [14, 21],
  shepherds_pie: [14, 21],
  gleaming_salad: [14, 21],
  dog_food: [4, 1.6],
};

function loadPack(): ModPackPlugin {
  const pack: typeof packData = createRequire(import.meta.url)('./data/farmers-delight-1.21.1.json');
  const fd = pack.modId + ':';
  const stations = ['cooking_pot', 'cutting_board', 'stove', 'skillet'];
  const items: RegistryData['items'] = {}, blocks: RegistryData['blocks'] = {}, entities: RegistryData['entities'] = {};
  for (const [key, displayName] of Object.entries(pack.langZhCn)) {
    const [domain, , path, suffix] = key.split('.');
    if (suffix) continue; // UI descriptions aren't registry entries.
    const id = fd + path;
    if (domain === 'entity') entities[id] = { displayName };
    if (domain === 'block') {
      blocks[id] = {
        displayName, isStation: stations.includes(path), isHeatSource: path === 'stove',
        isContainer: path.endsWith('_cabinet') || ['basket', 'cooking_pot'].includes(path),
      };
      items[id] ??= { displayName };
    }
    if (domain === 'item') items[id] = { displayName };
  }
  items[fd + 'beef_stew'].aliases = ['炖牛肉'];
  for (const [path, [nutrition, saturation]] of Object.entries(food)) {
    items[fd + path].food = { nutrition, saturation };
  }
  for (const id of [...pack.tags.item['#c:tools/knife'], fd + 'skillet']) {
    Object.assign(items[id], { isTool: true, nonStashable: true });
  }
  for (const [tag, names] of Object.entries(pack.tags.block)) {
    if (tag.startsWith('#minecraft:mineable/')) for (const name of names) {
      if (blocks[name]) blocks[name].mineableTag = tag;
    }
  }

  const recipeSchema = universalRecipeSchema.omit({ recipeRef: true });
  return {
    modId: pack.modId, items, blocks, entities,
    promptHints: '农夫乐事：fd_cut_board 在切菜板放料后持配方工具加工。fd_cook_pot 需厨锅下有炉灶等 #farmersdelight:heat_sources 热源，食材放 input，按配方放碗或玻璃瓶到 catalyst，从 output 取成品。',
    tags: {
      station: { '#farmersdelight:stations': stations.map(path => fd + path) },
      entity: pack.tags.entity,
      block: { '#minecraft:campfires': ['campfire', 'soul_campfire'], '#minecraft:fire': ['fire', 'soul_fire'], ...pack.tags.block,
        // Prioritize the same three accessible stations within the default DAG branch budget.
        '#farmersdelight:heat_sources': ['magma_block', 'campfire', fd + 'stove', ...pack.tags.block['#farmersdelight:heat_sources']],
      },
      item: {
        ...pack.tags.item, ...pack.alternatives,
        // Vanilla / NeoForge contributions absent from the mod's own data directory.
        '#c:tools/knives': ['#c:tools/knife', '#farmersdelight:tools/knives'], '#c:tools/shear': ['shears'],
        '#c:eggs': ['egg'], '#c:drinks/milk': ['milk_bucket', fd + 'milk_bottle'], '#c:bones': ['bone'],
        '#c:mushrooms': ['brown_mushroom', 'red_mushroom'], '#c:foods/berry': ['sweet_berries', 'glow_berries'],
        '#c:foods/bread': ['bread'], '#c:buckets/water': ['water_bucket'],
        '#c:crops/potato': ['potato'], '#c:crops/carrot': ['carrot'], '#c:crops/beetroot': ['beetroot'],
        '#c:foods/vegetable': [...pack.tags.item['#c:foods/vegetable'], 'carrot', 'potato', 'beetroot'],
        '#c:foods/vegetables': ['#c:foods/vegetable'], '#c:foods': Object.keys(food).map(path => fd + path),
      },
    },
    recipes: pack.recipes.map(raw => defineRecipe(recipeSchema.parse({
      ...raw, source: 'modpack_plugin', version: pack.mcVersion, revision: pack.modVersion,
    }))),
  };
}

// Looking up the plugin by ID on a vanilla connection never imports the data pack.
let cached: ModPackPlugin | undefined;
const farmers = () => cached ??= loadPack();
export const FARMERS_DELIGHT_PLUGIN: ModPackPlugin = {
  modId: 'farmersdelight',
  get promptHints() { return farmers().promptHints; },
  get recipes() { return farmers().recipes; },
  get tags() { return farmers().tags; },
  get items() { return farmers().items; },
  get blocks() { return farmers().blocks; },
  get entities() { return farmers().entities; },
};
