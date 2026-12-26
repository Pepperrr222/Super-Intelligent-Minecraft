import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';

export type LocalPoint = { x: number; y: number; z: number };

export type InspectLocalGridOptions = {
  center?: LocalPoint;
  radius?: number;
  yDown?: number;
  yUp?: number;
  focusPoint?: LocalPoint;
};

export type LocalBlockNeighbor = {
  direction: 'up' | 'down' | 'north' | 'south' | 'west' | 'east';
  position: LocalPoint;
  label: string;
};

export type LocalSceneLayer = {
  y: number;
  dy: number;
  rows: string[];
};

export type LocalSceneBlockSummary = {
  label: string;
  count: number;
  samplePositions: LocalPoint[];
};

export type LocalSceneSnapshot = {
  center: LocalPoint;
  botFeet: LocalPoint;
  botFeetBlock: string;
  botHeadBlock: string;
  radius: number;
  yRange: { min: number; max: number };
  axes: string;
  legend: Record<string, string>;
  layers: LocalSceneLayer[];
  blockSummary: LocalSceneBlockSummary[];
  focusPoint?: LocalPoint;
  focusBlock?: string;
  focusNeighbors?: LocalBlockNeighbor[];
};

const AIR_NAMES = new Set(['air', 'cave_air', 'void_air']);
const RELEVANT_PROPS = ['layers', 'open', 'type', 'level', 'half', 'facing', 'lit'] as const;
const SYMBOL_POOL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#*+=%&^!';

function floorPoint(p: LocalPoint): LocalPoint {
  return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
}

function readBlockProperties(block: unknown): Record<string, unknown> {
  if (!block || typeof block !== 'object') return {};
  const candidate = block as { getProperties?: () => Record<string, unknown>; _properties?: Record<string, unknown> };
  if (typeof candidate.getProperties === 'function') {
    try {
      const props = candidate.getProperties();
      if (props && typeof props === 'object') return props;
    } catch {
      return {};
    }
  }
  return candidate._properties && typeof candidate._properties === 'object' ? candidate._properties : {};
}

export function formatLocalBlockLabel(block: unknown): string {
  if (!block || typeof block !== 'object') return 'unloaded';
  const name = typeof (block as { name?: unknown }).name === 'string' ? (block as { name: string }).name : 'unknown';
  if (AIR_NAMES.has(name)) return 'air';
  const props = readBlockProperties(block);
  const parts: string[] = [];
  for (const key of RELEVANT_PROPS) {
    const val = props[key];
    if (val === undefined || val === null) continue;
    if (key === 'facing' && !name.includes('door') && !name.includes('gate') && !name.includes('chest') && !name.includes('furnace') && !name.includes('smoker') && !name.includes('stairs')) {
      continue;
    }
    if (key === 'lit' && !name.includes('furnace') && !name.includes('smoker') && !name.includes('campfire')) {
      continue;
    }
    parts.push(`${key}=${String(val)}`);
  }
  if (props.waterlogged === true) parts.push('waterlogged=true');
  return parts.length > 0 ? `${name}(${parts.join(',')})` : name;
}

function safeBlockLabel(bot: Bot, point: LocalPoint): string {
  try {
    const block = bot.blockAt(new Vec3(point.x, point.y, point.z));
    return formatLocalBlockLabel(block);
  } catch {
    return 'unloaded';
  }
}

function preferredChar(label: string): string | null {
  if (label.startsWith('snow')) return 's';
  if (label.startsWith('water')) return 'w';
  if (label.startsWith('lava')) return 'L';
  if (label.includes('door')) return 'D';
  if (label.includes('gate')) return 'G';
  if (label.includes('log')) return 'T';
  if (label.includes('leaves')) return 'v';
  if (label.includes('crafting_table')) return 'C';
  if (label.includes('furnace') || label.includes('smoker')) return 'F';
  if (label.includes('chest') || label.includes('barrel')) return 'B';
  if (label.includes('ore')) return 'O';
  if (label === 'stone' || label === 'cobblestone' || label === 'deepslate' || label === 'cobbled_deepslate') return '#';
  const ch = label[0];
  return ch && /[A-Za-z]/.test(ch) ? ch.toUpperCase() : null;
}

export function inspectLocalGrid(bot: Bot, options: InspectLocalGridOptions = {}): LocalSceneSnapshot | null {
  const rawPos = bot.entity?.position;
  if (!rawPos || typeof bot.blockAt !== 'function') return null;

  const botFeet = floorPoint(rawPos);
  const center = floorPoint(options.center ?? botFeet);
  const radius = Math.max(1, Math.min(6, Math.floor(options.radius ?? 3)));
  const yDown = Math.max(1, Math.min(4, Math.floor(options.yDown ?? 2)));
  const yUp = Math.max(1, Math.min(4, Math.floor(options.yUp ?? 2)));
  const yMin = center.y - yDown;
  const yMax = center.y + yUp;

  const legend: Record<string, string> = {
    '.': 'air',
    '@': 'botFeet',
  };
  const labelToSymbol = new Map<string, string>([['air', '.']]);
  const usedSymbols = new Set<string>(['.', '@', '?', '~']);
  const counts = new Map<string, { count: number; samples: LocalPoint[] }>();

  const symbolFor = (label: string): string => {
    if (label === 'unloaded') {
      legend['?'] = 'unloaded';
      return '?';
    }
    const existing = labelToSymbol.get(label);
    if (existing) return existing;

    const hint = preferredChar(label);
    let chosen: string | undefined;
    if (hint && !usedSymbols.has(hint)) {
      chosen = hint;
    } else {
      for (const ch of SYMBOL_POOL) {
        if (!usedSymbols.has(ch)) {
          chosen = ch;
          break;
        }
      }
    }
    if (!chosen) {
      legend['~'] = 'other_blocks';
      return '~';
    }
    usedSymbols.add(chosen);
    labelToSymbol.set(label, chosen);
    legend[chosen] = label;
    return chosen;
  };

  const layers: LocalSceneLayer[] = [];
  for (let y = yMin; y <= yMax; y++) {
    const rows: string[] = [];
    for (let z = center.z - radius; z <= center.z + radius; z++) {
      let row = '';
      for (let x = center.x - radius; x <= center.x + radius; x++) {
        const point = { x, y, z };
        const label = safeBlockLabel(bot, point);
        if (label !== 'air' && label !== 'unloaded') {
          let entry = counts.get(label);
          if (!entry) {
            entry = { count: 0, samples: [] };
            counts.set(label, entry);
          }
          entry.count++;
          if (entry.samples.length < 3) entry.samples.push(point);
        }
        if (x === botFeet.x && y === botFeet.y && z === botFeet.z) {
          row += '@';
        } else {
          row += symbolFor(label);
        }
      }
      rows.push(row);
    }
    layers.push({ y, dy: y - botFeet.y, rows });
  }

  const blockSummary: LocalSceneBlockSummary[] = [...counts.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 12)
    .map(([label, info]) => ({
      label,
      count: info.count,
      samplePositions: info.samples,
    }));

  const botFeetBlock = safeBlockLabel(bot, botFeet);
  const botHeadBlock = safeBlockLabel(bot, { x: botFeet.x, y: botFeet.y + 1, z: botFeet.z });

  const snapshot: LocalSceneSnapshot = {
    center,
    botFeet,
    botFeetBlock,
    botHeadBlock,
    radius,
    yRange: { min: yMin, max: yMax },
    axes: 'rows=north->south(z), cols=west->east(x), @=botFeet, .=air, ?=unloaded',
    legend,
    layers,
    blockSummary,
  };

  if (options.focusPoint) {
    const focus = floorPoint(options.focusPoint);
    snapshot.focusPoint = focus;
    snapshot.focusBlock = safeBlockLabel(bot, focus);
    const offsets: Array<{ direction: LocalBlockNeighbor['direction']; dx: number; dy: number; dz: number }> = [
      { direction: 'up', dx: 0, dy: 1, dz: 0 },
      { direction: 'down', dx: 0, dy: -1, dz: 0 },
      { direction: 'north', dx: 0, dy: 0, dz: -1 },
      { direction: 'south', dx: 0, dy: 0, dz: 1 },
      { direction: 'west', dx: -1, dy: 0, dz: 0 },
      { direction: 'east', dx: 1, dy: 0, dz: 0 },
    ];
    snapshot.focusNeighbors = offsets.map((off) => {
      const position = { x: focus.x + off.dx, y: focus.y + off.dy, z: focus.z + off.dz };
      return {
        direction: off.direction,
        position,
        label: safeBlockLabel(bot, position),
      };
    });
  }

  return snapshot;
}
