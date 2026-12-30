import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { parseArgs } from 'node:util';

const { values: { jar, mod, out, 'allow-mods': allowModsRaw } } = parseArgs({
  options: {
    jar: { type: 'string' }, mod: { type: 'string' }, out: { type: 'string' },
    'allow-mods': { type: 'string' },
  },
});
if (!jar || !mod || !out) throw Error('Usage: --jar <file> --mod <id> --out <file.json|file.ts> [--allow-mods a,b]');
const allowedMods = new Set([mod, 'minecraft', 'neoforge', 'fabric',
  ...(allowModsRaw ?? '').split(',').map(s => s.trim()).filter(Boolean),
  ...(mod === 'mekanismgenerators' ? ['mekanism'] : [])]);

// Use the central directory (the local sizes can be absent with data descriptors).
function archive(bytes) {
  const files = new Map();
  let end = bytes.length - 22;
  while (end >= 0 && (bytes.readUInt32LE(end) !== 0x06054b50 || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length)) end--;
  if (end < 0 || bytes.readUInt16LE(end + 10) === 65535) throw Error('Expected a non-ZIP64 jar');
  let offset = bytes.readUInt32LE(end + 16);
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) throw Error('Invalid central directory');
    const size = bytes.readUInt32LE(offset + 20), method = bytes.readUInt16LE(offset + 10);
    const local = bytes.readUInt32LE(offset + 42), len = bytes.readUInt16LE(offset + 28);
    const name = bytes.toString('utf8', offset + 46, offset + 46 + len);
    offset += 46 + len + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    files.set(name, () => {
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      const data = bytes.subarray(start, start + size);
      if (method === 0) return data.toString();
      if (method !== 8) throw Error('Unsupported compression: ' + name);
      return inflateRawSync(data, { maxOutputLength: 32 << 20 }).toString();
    });
  }
  return files;
}
const files = archive(readFileSync(jar));
const names = [...files.keys()].sort();
const json = name => JSON.parse(files.get(name)());

const toml = files.get('META-INF/neoforge.mods.toml')?.() ?? files.get('META-INF/mods.toml')?.() ?? '';
const section = toml.split('[[mods]]').find(s => s.match(/^\s*modId\s*=\s*["']([^"']+)/m)?.[1] === mod);
const version = section?.match(/^\s*version\s*=\s*["']([^"']+)/m)?.[1];
const modVersion = (version && !version.includes('$') ? version : undefined)
  ?? (files.has('fabric.mod.json') ? json('fabric.mod.json').version : undefined)
  ?? files.get('META-INF/MANIFEST.MF')?.().match(/^Implementation-Version:\s*(\S+)/m)?.[1] ?? 'unknown';
const tags = { block: {}, entity: {}, item: {} }, alternatives = {}, recipes = [], skipped = {};
const lang = 'assets/' + mod + '/lang/zh_cn.json';
const langZhCn = Object.fromEntries(Object.entries(files.has(lang) ? json(lang) : {}).filter(([k]) =>
  ['item', 'block', 'entity'].some(domain => k.startsWith(domain + '.' + mod + '.'))));
const id = s => s.includes(':') ? s : 'minecraft:' + s;
const tag = s => '#' + id(s.replace(/^#/, ''));
const short = s => s.startsWith('#') ? tag(s) : s.replace(/^minecraft:/, '');
const stack = s => ({ item: short(typeof s === 'string' ? s : s.id ?? s.item), count: s.count ?? 1 });
const abilities = {
  knife_dig: '#c:tools/knives', axe_strip: '#minecraft:axes', axe_dig: '#minecraft:axes',
  shovel_dig: '#minecraft:shovels', pickaxe_dig: '#minecraft:pickaxes', hoe_dig: '#minecraft:hoes', shears_dig: 'shears',
};
function spec(i, key) {
  if (typeof i === 'string') return short(i);
  if (i.action && abilities[i.action]) return abilities[i.action];
  if (i.tag) return tag(i.tag);
  if (i.item || i.id) return short(i.item ?? i.id);
  const choices = Array.isArray(i) ? i : i.children;
  if (choices) {
    const values = [...new Set(choices.map((c, n) => spec(c, key + '/' + n)))];
    if (values.length === 1) return values[0];
    const name = '#sim:alternatives/' + key;
    alternatives[name] = values;
    return name;
  }
  throw Error('Unsupported ingredient: ' + JSON.stringify(i));
}
const machines = { smelting: 'furnace', smoking: 'smoker', blasting: 'blast_furnace', campfire_cooking: 'campfire' };
// FD infers the serving container from the result's crafting remainder in ModItems.
const bottled = new Set(['apple_cider', 'hot_cocoa', 'glow_berry_custard']);
const bowls = new Set(('tomato_sauce cooked_rice bone_broth beef_stew vegetable_soup chicken_soup fish_stew fried_rice '
  + 'pumpkin_soup baked_cod_stew noodle_soup onion_soup pasta_with_meatballs pasta_with_mutton_chop mushroom_rice '
  + 'ratatouille vegetable_noodles squid_ink_pasta dog_food').split(' '));
// Base 10 mB/item (or 10 mB/unit) chemical-to-item approximation for metallurgic infusing catalysts.
const chemicalCatalysts = {
  'mekanism:redstone': '#c:dusts/redstone',
  'mekanism:carbon': '#minecraft:coals',
  'mekanism:diamond': '#c:dusts/diamond',
  'mekanism:refined_obsidian': '#c:dusts/refined_obsidian',
  'mekanism:gold': '#c:dusts/gold',
  'mekanism:tin': '#c:dusts/tin',
  'mekanism:bio': '#c:fuels/bio',
  'mekanism:fungi': '#c:mushrooms',
};
function convert(recipeId, r) {
  const type = r.type, key = recipeId.replace(':', '/');
  let blockSpec, kind = 'block_gui', inputs = r.ingredients, extra = {}, container, cookingtime = r.cookingtime;
  let catalystIngredient, grid;
  if (type === 'farmersdelight:cooking') {
    blockSpec = 'farmersdelight:cooking_pot';
    extra.requiresHeatSource = '#farmersdelight:heat_sources';
    cookingtime ??= 200;
    const product = stack(r.result).item.replace(/^farmersdelight:/, '');
    container = r.container ? stack(r.container) : bottled.has(product) ? stack('glass_bottle')
      : bowls.has(product) ? stack('bowl') : undefined;
  } else if (type === 'farmersdelight:cutting') {
    kind = 'world_interact';
    blockSpec = 'farmersdelight:cutting_board';
    const tools = [r.tool].flat();
    const ability = tools.find(t => abilities[t.action]);
    extra.toolSpec = spec(ability ?? r.tool, key + '/tool');
    if (ability) extra.toolAbility = ability.action;
    if (tools.length > 1) extra.toolAlternatives = [...new Set(tools.map(t => spec(t, key + '/tool')))];
  } else if (type === 'mekanism:metallurgic_infusing') {
    blockSpec = 'mekanism:metallurgic_infuser';
    cookingtime ??= 200;
    const itemInput = r.item_input ?? {};
    inputs = [{ ...itemInput, count: itemInput.count ?? 1 }];
    const chemical = r.chemical_input ?? {};
    const chemicalName = typeof (chemical.tag ?? chemical.chemical) === 'string' ? (chemical.tag ?? chemical.chemical) : '';
    const catalystSpec = chemicalCatalysts[chemicalName] ?? tag(chemicalName);
    catalystIngredient = {
      spec: catalystSpec, count: Math.max(1, Math.ceil((chemical.amount ?? 10) / 10)), role: 'catalyst',
    };
  } else if (type === 'minecraft:crafting_shaped' || type === 'mekanism:mek_data' || type === 'minecraft:crafting_shapeless') {
    if (r.pattern) {
      inputs = [...r.pattern.join('')].filter(c => c !== ' ').map(c => r.key[c]);
      if (type !== 'minecraft:crafting_shapeless') {
        const width = Math.max(...r.pattern.map(row => row.length)), height = r.pattern.length;
        if (width >= 1 && width <= 3 && height >= 1 && height <= 3) {
          grid = {
            gridWidth: width, gridHeight: height,
            gridSlots: Array.from({ length: width * height }, (_, idx) => {
              const row = r.pattern[Math.floor(idx / width)] ?? '';
              const cell = row[idx % width] ?? ' ';
              return cell === ' ' ? null : spec(r.key[cell], key + '/grid/' + idx);
            }),
          };
        }
      }
    }
    if (r.pattern ? r.pattern.length <= 2 && r.pattern.every(row => row.length <= 2) : inputs.length <= 4) kind = 'inventory';
    blockSpec = kind === 'inventory' ? kind : 'crafting_table';
  } else if (type === 'minecraft:smithing_transform') {
    blockSpec = 'smithing_table';
    inputs = [r.template, r.base, r.addition];
  } else if (type.startsWith('minecraft:') && Object.hasOwn(machines, type.slice(10))) {
    blockSpec = machines[type.slice(10)];
    if (blockSpec === 'campfire') kind = 'world_interact';
    inputs = [r.ingredient];
    cookingtime ??= blockSpec === 'campfire' ? 600 : blockSpec === 'furnace' ? 200 : 100;
  } else return;
  const ingredients = [];
  for (const [n, i] of inputs.entries()) {
    const name = key + '/' + n;
    const entry = i.type === 'neoforge:difference'
      ? { spec: spec(i.base, name), exclude: spec(i.subtracted, name + '/exclude') } : { spec: spec(i, name) };
    const previous = ingredients.find(x => x.spec === entry.spec && x.exclude === entry.exclude);
    if (previous) previous.count += i.count ?? 1;
    else ingredients.push({ ...entry, count: i.count ?? 1 });
  }
  if (container) ingredients.push({ spec: container.item, count: container.count, role: 'catalyst' });
  if (catalystIngredient) ingredients.push(catalystIngredient);
  const rawOutput = type === 'mekanism:metallurgic_infusing' ? (r.output ?? r.result) : r.result;
  const outputs = Array.isArray(rawOutput) ? rawOutput.map(o => ({
    ...stack(o.item && typeof o.item === 'object' ? o.item : o), chance: o.chance,
  })) : [stack(rawOutput)];
  return { recipeId, recipeType: type, cookingtime, ...(grid ?? {}),
    station: { kind, blockSpec, ...extra }, ingredients, outputs };
}
function external(c) {
  if (!c || typeof c !== 'object') return false;
  if (c.type?.endsWith(':mod_loaded')) return !allowedMods.has(c.modid ?? c.modId);
  return Object.values(c).some(external);
}
for (const path of names) {
  const m = path.match(/^data\/([^/]+)\/tags\/(items?|blocks?|entity_types?|entities|entity)\/(.+)\.json$/);
  if (m) {
    const domain = m[2].startsWith('entit') ? 'entity' : m[2].replace(/s$/, '');
    const key = '#' + m[1] + ':' + m[3], record = json(path);
    const values = record.values.flatMap(v => {
      const ref = typeof v === 'string' ? v : v.id;
      if (v.required === false && ![mod, 'c', 'minecraft'].includes(ref.replace(/^#/, '').split(':')[0])) return [];
      return [ref.startsWith('#') ? tag(ref) : id(ref)];
    });
    tags[domain][key] = [...new Set([...(record.replace ? [] : tags[domain][key] ?? []), ...values])].sort();
  }
  const match = path.match(/^data\/([^/]+)\/recipes?\/(.+)\.json$/);
  if (!match) continue;
  const recipeId = match[1] + ':' + match[2], r = json(path);
  if (external(r['neoforge:conditions'] ?? r.conditions)) { skipped[recipeId] = 'external mod'; continue; }
  const result = convert(recipeId, r);
  if (result) recipes.push(result);
  else skipped[recipeId] = r.type;
}
function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(k => [k, ordered(value[k])]));
}
const pack = ordered({ modId: mod, modVersion, mcVersion: '1.21.1', sourceJar: basename(jar),
  tags, alternatives, recipes, skipped, langZhCn });
mkdirSync(dirname(out), { recursive: true });
const result = JSON.stringify(pack, null, 2);
writeFileSync(out, out.endsWith('.ts') ? 'export default ' + result + ';\n' : result + '\n');
console.log(mod, modVersion, recipes.length, 'recipes,', Object.keys(skipped).length, 'skipped,',
  Object.values(tags).reduce((n, group) => n + Object.keys(group).length, 0), 'tags,', Object.keys(langZhCn).length, 'translations');
