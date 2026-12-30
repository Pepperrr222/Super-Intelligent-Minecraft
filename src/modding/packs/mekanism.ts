import type { ModPackPlugin } from '../modpack-plugin.js';
import { defineRecipe, universalRecipeSchema } from '../recipe-graph.js';
import type { RegistryData } from '../tag-registry.js';
import { createRequire } from 'node:module';
import type mekanismData from './data/mekanism-1.21.1.json';
import type generatorsData from './data/mekanismgenerators-1.21.1.json';

const recipeSchema = universalRecipeSchema.omit({ recipeRef: true });

const mekanismStations = new Set([
  'metallurgic_infuser', 'enrichment_chamber', 'crusher', 'energized_smelter', 'precision_sawmill',
  'chemical_crystallizer', 'chemical_dissolution_chamber', 'chemical_infuser', 'chemical_injection_chamber',
  'chemical_oxidizer', 'chemical_washer', 'combiner', 'electrolytic_separator', 'formulaic_assemblicator',
  'fuelwood_heater', 'isotopic_centrifuge', 'laser', 'laser_amplifier', 'laser_tractor_beam',
  'nutritional_liquifier', 'osmium_compressor', 'painting_machine', 'pigment_extractor', 'pigment_mixer',
  'pressurized_reaction_chamber', 'purification_chamber', 'rotary_condensentrator', 'solar_neutron_activator',
  'antiprotonic_nucleosynthesizer', 'digital_miner', 'dimensional_stabilizer', 'electric_pump',
  'fluidic_plenisher', 'modification_station', 'oredictionificator', 'pressure_disperser', 'seismic_vibrator',
  'teleporter', 'chargepad',
]);

const generatorsStations = new Set([
  'heat_generator', 'wind_generator', 'solar_generator', 'bio_generator', 'gas_burning_generator',
  'advanced_solar_generator', 'rotational_complex', 'saturating_condenser',
]);

// Vanilla / NeoForge bridge tags referenced by Mekanism recipes but absent from the mod's data directory.
const bridgeItemTags: Record<string, string[]> = {
  '#c:ingots/iron': ['iron_ingot'],
  '#c:ingots/copper': ['copper_ingot'],
  '#c:ingots/gold': ['gold_ingot'],
  '#c:dusts/redstone': ['redstone'],
  '#c:glass_panes': ['glass_pane'],
  '#c:glass_blocks/cheap': ['glass'],
  '#c:cobblestones/normal': ['cobblestone'],
  '#c:storage_blocks/redstone': ['redstone_block'],
  '#c:mushrooms': ['brown_mushroom', 'red_mushroom'],
  '#c:ingots/osmium': ['mekanism:ingot_osmium'],
  '#mekanism:alloys/infused': ['mekanism:alloy_infused'],
  '#c:circuits/basic': ['mekanism:basic_control_circuit'],
  '#c:fuels/bio': ['mekanism:bio_fuel'],
  '#c:dusts/diamond': ['mekanism:dust_diamond'],
  '#c:dusts/refined_obsidian': ['mekanism:dust_refined_obsidian'],
  '#c:dusts/gold': ['mekanism:dust_gold'],
  '#c:dusts/tin': ['mekanism:dust_tin'],
  '#minecraft:coals': ['coal', 'charcoal'],
};

const mekanismAliases: Record<string, string[]> = {
  'mekanism:metallurgic_infuser': ['灌注机'],
  'mekanism:ingot_osmium': ['锇'],
};

const generatorsAliases: Record<string, string[]> = {
  'mekanismgenerators:heat_generator': ['热力发电'],
  'mekanismgenerators:wind_generator': ['风力发电', '风车发电机'],
  'mekanismgenerators:solar_generator': ['太阳能发电'],
};

function buildRegistryData(
  pack: typeof mekanismData | typeof generatorsData,
  stations: ReadonlySet<string>,
  aliases: Record<string, string[]>,
) {
  const ns = pack.modId + ':';
  const items: RegistryData['items'] = {}, blocks: RegistryData['blocks'] = {}, entities: RegistryData['entities'] = {};
  for (const [key, displayName] of Object.entries(pack.langZhCn)) {
    const [domain, , path, suffix] = key.split('.');
    if (suffix) continue;
    const id = ns + path;
    if (domain === 'block') {
      blocks[id] = { displayName, isStation: stations.has(path) };
      items[id] ??= { displayName };
    }
    if (domain === 'item') items[id] = { displayName };
  }
  for (const [id, names] of Object.entries(aliases)) {
    if (items[id]) items[id].aliases = names;
  }
  return { items, blocks, entities };
}

function packTags(pack: typeof mekanismData | typeof generatorsData) {
  const item: Record<string, string[]> = { ...pack.tags.item, ...pack.alternatives };
  for (const [tag, members] of Object.entries(bridgeItemTags)) {
    item[tag] = [...new Set([...(item[tag] ?? []), ...members])];
  }
  return {
    station: {},
    entity: pack.tags.entity,
    block: pack.tags.block,
    item,
  };
}

function loadMekanismPack(): ModPackPlugin {
  const pack: typeof mekanismData = createRequire(import.meta.url)('./data/mekanism-1.21.1.json');
  const { items, blocks, entities } = buildRegistryData(pack, mekanismStations, mekanismAliases);
  return {
    modId: pack.modId, items, blocks, entities,
    promptHints: 'Mekanism：冶金灌注直接调 mek_metallurgic_infuse（背包有灌注机时会自动放置并自动用红石粉供电，无需额外造发电机）。',
    tags: packTags(pack),
    recipes: pack.recipes.map(raw => defineRecipe(recipeSchema.parse({
      ...raw, source: 'modpack_plugin', version: pack.mcVersion, revision: pack.modVersion,
    }))),
  };
}

function loadGeneratorsPack(): ModPackPlugin {
  const pack: typeof generatorsData = createRequire(import.meta.url)('./data/mekanismgenerators-1.21.1.json');
  const { items, blocks, entities } = buildRegistryData(pack, generatorsStations, generatorsAliases);
  return {
    modId: pack.modId, items, blocks, entities,
    promptHints: 'MekanismGenerators：热力/风力发电机用 craft_item 合成。',
    tags: packTags(pack),
    recipes: pack.recipes.map(raw => defineRecipe(recipeSchema.parse({
      ...raw, source: 'modpack_plugin', version: pack.mcVersion, revision: pack.modVersion,
    }))),
  };
}

// Looking up a plugin by ID on a vanilla connection never imports the data pack.
let mekanismCached: ModPackPlugin | undefined;
let generatorsCached: ModPackPlugin | undefined;
const mekanism = () => mekanismCached ??= loadMekanismPack();
const generators = () => generatorsCached ??= loadGeneratorsPack();

export const MEKANISM_PLUGIN: ModPackPlugin = {
  modId: 'mekanism',
  get promptHints() { return mekanism().promptHints; },
  get recipes() { return mekanism().recipes; },
  get tags() { return mekanism().tags; },
  get items() { return mekanism().items; },
  get blocks() { return mekanism().blocks; },
  get entities() { return mekanism().entities; },
};

export const MEKANISM_GENERATORS_PLUGIN: ModPackPlugin = {
  modId: 'mekanismgenerators',
  get promptHints() { return generators().promptHints; },
  get recipes() { return generators().recipes; },
  get tags() { return generators().tags; },
  get items() { return generators().items; },
  get blocks() { return generators().blocks; },
  get entities() { return generators().entities; },
};
