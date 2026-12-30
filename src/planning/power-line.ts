import type { GridPoint } from '../building/placement.js';
import type { LocalSceneSnapshot } from '../local-scene.js';

export const WIND = 'mekanismgenerators:wind_generator';
export const INFUSER = 'mekanism:metallurgic_infuser';
export const CABLE = 'mekanism:basic_universal_cable';
export const POWER_BLUEPRINT = 'mek_power_line';
export const LOGISTICS_BLUEPRINT = 'mek_logistics_line';
export const FACTORY_BLUEPRINT = 'mek_alloy_factory';
export const ALLOY_INFUSED = 'mekanism:alloy_infused';
export const PIPE = 'mekanism:basic_logistical_transporter';
const directions = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] } as const;
type Direction = keyof typeof directions;
const opposite: Record<Direction, Direction> = { north: 'south', south: 'north', east: 'west', west: 'east' };
const orthogonal: Record<Direction, readonly [Direction, Direction]> = {
  north: ['west', 'east'], south: ['east', 'west'], east: ['north', 'south'], west: ['south', 'north'],
};
const faces = Object.keys(directions) as Direction[];
const key = (p: GridPoint) => [p.x, p.y, p.z].join(',');
const offset = (p: GridPoint, d: Direction) =>
  ({ x: p.x + directions[d][0], y: p.y, z: p.z + directions[d][1] });
const distance = (a: GridPoint, b: GridPoint) => Math.abs(a.x - b.x) + Math.abs(a.z - b.z);
export const powerFloor = new Set(['stone', 'dirt', 'grass_block', 'cobblestone', 'deepslate',
  'cobbled_deepslate', 'stone_bricks', 'smooth_stone', 'polished_andesite', 'andesite', 'bedrock']);

export type PowerLine = {
  generator: GridPoint; infuser: GridPoint; facing: Direction; cables: GridPoint[];
  materials: Record<string, number>; turns: number;
};
type Path = { point: GridPoint; via?: Direction; cells: GridPoint[]; turns: number; cost: number };

// Bounded A* over supported cells. Include arrival direction in the search state
// because a 90-degree bend costs more than continuing straight.
function route(start: GridPoint, end: GridPoint, available: Set<string>): Path | undefined {
  const open: Path[] = [{ point: start, cells: [], turns: 0, cost: 0 }];
  const visited = new Set<string>();
  const score = (p: Path) => p.cost + 10 * distance(p.point, end);
  while (open.length) {
    open.sort((a, b) => score(b) - score(a));
    const current = open.pop()!;
    const state = key(current.point) + '/' + current.via;
    if (visited.has(state)) continue;
    visited.add(state);
    if (key(current.point) === key(end)) return current;
    if (current.cells.length >= 9) continue;
    for (const via of faces) {
      const point = offset(current.point, via);
      if (!available.has(key(point))) continue;
      const bend = current.via && current.via !== via ? 1 : 0;
      open.push({ point, via, cells: [...current.cells, point], turns: current.turns + bend,
        cost: current.cost + 10 + bend });
    }
  }
}

/** Both transports share the floor graph, but require different column clearances. */
function corridor(grid: LocalSceneSnapshot, player: GridPoint, kind: 'power' | 'items',
  from?: GridPoint, to?: GridPoint) {
  const { center, radius, botFeet } = grid;
  const read = ({ x, y, z }: GridPoint) => {
    const symbol = grid.layers.find(l => l.y === y)?.rows[z - center.z + radius]?.[x - center.x + radius];
    return symbol === '@' ? grid.botFeetBlock : symbol && grid.legend[symbol];
  };
  const near = (p: GridPoint) => Math.hypot(p.x + 0.5 - player.x, p.z + 0.5 - player.z);
  const cells: GridPoint[] = [];
  for (let x = center.x - radius; x <= center.x + radius; x++) {
    for (let z = center.z - radius; z <= center.z + radius; z++) {
      const p = { x, y: botFeet.y, z };
      if (key(p) === key(botFeet) || near(p) < 0.91 || near(p) > 3 || read(p) !== 'air') continue;
      if (!powerFloor.has(read({ ...p, y: p.y - 1 }) ?? '') || read({ ...p, y: p.y + 1 }) !== 'air') continue;
      // Reject unknown neighbours and avoid joining an existing machine or cable network.
      if (faces.every(d => {
        const name = read(offset(p, d));
        return name === 'air' || powerFloor.has(name ?? '');
      })) cells.push(p);
    }
  }
  const available = new Set(cells.map(key));
  let best: Path | undefined;
  let bestCost = Infinity;
  for (const start of cells) {
    if (from && key(start) !== key(from)) continue;
    if (kind === 'power') {
      if (![2, 3, 4].every(dy => read({ ...start, y: start.y + dy }) === 'air')) continue;
    } else {
      if (![1, 2].every(dy => {
        const p = { ...start, y: start.y + dy };
        return read(p) === 'air' && faces.every(d => read(offset(p, d)) === 'air');
      }) || read({ ...start, y: start.y + 3 }) !== 'air') continue;
    }
    for (const end of cells) {
      if (to && key(end) !== key(to)) continue;
      const separation = distance(start, end);
      if (separation < (kind === 'power' ? 2 : 1) || separation * 10 >= bestCost) continue;
      const path = route(start, end, available);
      if (!path) continue;
      const cost = path.cost + (near(start) + near(end)) / 10;
      if (cost >= bestCost) continue;
      bestCost = cost;
      best = { ...path, cells: [start, ...path.cells] };
    }
  }
  return best;
}

export function planPowerLine(grid: LocalSceneSnapshot, player: GridPoint,
  fixed: { generator?: GridPoint; infuser?: GridPoint } = {}): PowerLine | undefined {
  const path = corridor(grid, player, 'power', fixed.generator, fixed.infuser);
  if (!path) return;
  const generator = path.cells[0], cables = path.cells.slice(1, -1);
  const facing = faces.find(d => key(offset(generator, d)) === key(cables[0]))!;
  return { generator, infuser: path.point, facing, cables, turns: path.turns,
    materials: { [WIND]: 1, [INFUSER]: 1, [CABLE]: cables.length } };
}

export function planLogisticsLine(grid: LocalSceneSnapshot, player: GridPoint,
  fixed: { source?: GridPoint; destination?: GridPoint } = {}) {
  const floor = fixed.source && { ...fixed.source, y: fixed.source.y - 2 };
  const path = corridor(grid, player, 'items', floor, fixed.destination);
  if (!path) return;
  const pipes = path.cells.slice(0, -1), base = pipes[0];
  return { source: { ...base, y: base.y + 2 }, hopper: { ...base, y: base.y + 1 },
    pipes, destination: path.point, turns: path.turns,
    materials: { barrel: 2, hopper: 1, [PIPE]: pipes.length, cobblestone: 1 } };
}

export type AlloyFactoryPlan = {
  generator: GridPoint;
  cable: GridPoint;
  infuser: GridPoint;
  copperHopper: GridPoint;
  copperBarrel: GridPoint;
  redstonePipe: GridPoint;
  redstoneHopper: GridPoint;
  redstoneBarrel: GridPoint;
  outputPipe: GridPoint;
  outputBarrel: GridPoint;
  facing: Direction;
  faces: { power: Direction; copper: 'up'; redstone: Direction; output: Direction };
  count: number;
  materials: Record<string, number>;
};

/**
 * Compact 6-floor-cell automated Mekanism Infused Alloy factory:
 * Wind Generator -> Universal Cable -> Metallurgic Infuser -> Logistical Transporter -> Output Barrel
 * with Copper Barrel -> Hopper into Infuser TOP (input)
 * and Redstone Barrel -> Hopper -> Logistical Transporter into Infuser side (extra).
 */
export function planAlloyFactory(grid: LocalSceneSnapshot, player: GridPoint, count = 3): AlloyFactoryPlan | undefined {
  const { center, radius, botFeet } = grid;
  const read = ({ x, y, z }: GridPoint) => {
    const symbol = grid.layers.find(l => l.y === y)?.rows[z - center.z + radius]?.[x - center.x + radius];
    return symbol === '@' ? grid.botFeetBlock : symbol && grid.legend[symbol];
  };
  const horiz = (p: GridPoint) => Math.hypot(p.x + 0.5 - player.x, p.z + 0.5 - player.z);
  const eyeDist = (p: GridPoint) => Math.hypot(p.x + 0.5 - player.x, p.y + 0.5 - (player.y + 1.62), p.z + 0.5 - player.z);
  const floorOk = (p: GridPoint) =>
    key(p) !== key(botFeet)
    && horiz(p) >= 0.91 && horiz(p) <= 3.1
    && read(p) === 'air'
    && powerFloor.has(read({ ...p, y: p.y - 1 }) ?? '')
    && read({ ...p, y: p.y + 1 }) === 'air';

  let best: { score: number; plan: AlloyFactoryPlan } | undefined;
  for (let x = center.x - radius; x <= center.x + radius; x++) {
    for (let z = center.z - radius; z <= center.z + radius; z++) {
      const infuser: GridPoint = { x, y: botFeet.y, z };
      if (!floorOk(infuser)) continue;
      for (const dir of faces) {
        const cable = offset(infuser, opposite[dir]);
        const generator = offset(cable, opposite[dir]);
        const outputPipe = offset(infuser, dir);
        const outputBarrel = offset(outputPipe, dir);
        if (![cable, generator, outputPipe, outputBarrel].every(floorOk)) continue;
        // Wind generator requires 4-block vertical clearance above base.
        if (![2, 3, 4].every(dy => read({ ...generator, y: generator.y + dy }) === 'air')) continue;
        // Infuser column holds copperHopper (y+1) + copperBarrel (y+2) + air (y+3).
        if (![1, 2, 3].every(dy => read({ ...infuser, y: infuser.y + dy }) === 'air')) continue;

        for (const sideDir of orthogonal[dir]) {
          const redstonePipe = offset(infuser, sideDir);
          if (!floorOk(redstonePipe)) continue;
          if (![1, 2, 3].every(dy => read({ ...redstonePipe, y: redstonePipe.y + dy }) === 'air')) continue;

          const floorCells = [generator, cable, infuser, outputPipe, outputBarrel, redstonePipe];
          const footprint = new Set(floorCells.map(key));
          // Prevent accidental connection to any pre-existing external machines/cables/pipes.
          const isolated = floorCells.every(cell => faces.every(f => {
            const nb = offset(cell, f);
            if (footprint.has(key(nb))) return true;
            const name = read(nb);
            return name === 'air' || powerFloor.has(name ?? '');
          }));
          if (!isolated) continue;

          const copperHopper = { ...infuser, y: infuser.y + 1 };
          const copperBarrel = { ...infuser, y: infuser.y + 2 };
          const redstoneHopper = { ...redstonePipe, y: redstonePipe.y + 1 };
          const redstoneBarrel = { ...redstonePipe, y: redstonePipe.y + 2 };
          if ([copperBarrel, redstoneBarrel, outputBarrel, generator, infuser].some(p => eyeDist(p) > 4.2)) continue;

          const score = floorCells.reduce((s, c) => s + horiz(c), 0) + eyeDist(copperBarrel) + eyeDist(redstoneBarrel);
          if (best && score >= best.score) continue;
          best = {
            score,
            plan: {
              generator, cable, infuser,
              copperHopper, copperBarrel,
              redstonePipe, redstoneHopper, redstoneBarrel,
              outputPipe, outputBarrel,
              facing: dir,
              faces: { power: opposite[dir], copper: 'up', redstone: sideDir, output: dir },
              count,
              materials: {
                [WIND]: 1, [INFUSER]: 1, [CABLE]: 1, [PIPE]: 2,
                barrel: 3, hopper: 2, copper_ingot: count, redstone: count,
              },
            },
          };
        }
      }
    }
  }
  return best?.plan;
}
