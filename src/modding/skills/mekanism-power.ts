import { setTimeout as sleep } from 'node:timers/promises';
import type { z } from 'zod';
import { lookYawForDirection, type GridPoint } from '../../building/placement.js';
import { normalizeDimension, sameDimension } from '../../goal-verification.js';
import type { LocalSceneSnapshot } from '../../local-scene.js';
import { CABLE, INFUSER, WIND, PIPE, planPowerLine, planLogisticsLine, powerFloor } from '../../planning/power-line.js';
import { SkillRunError, type SkillContext, type SkillRegistry, type SkillRunResult } from '../../skill-runtime.js';
import type { MachineState, ModBridgeClient } from '../bridge-protocol.js';
import { mekInspectParams, mekPowerLineParams, mekLogisticsParams } from './mekanism-params.js';

type Snapshot = { dimension: string; position: GridPoint; inventory: { name: string; count: number }[] };
type Block = { known: boolean; name?: string; ref?: string };
type Reader = Pick<ModBridgeClient, 'inspectMachine'>;

function blocked(code: string, message: string, output?: unknown): SkillRunResult {
  return { status: 'blocked', reason: code, error: { code, message }, output };
}

async function inspect(ctx: SkillContext, bridge: Reader, dimension: string, position: GridPoint) {
  ctx.check();
  const state = await bridge.inspectMachine({ position, dimension: normalizeDimension(dimension) }, ctx.signal);
  ctx.check();
  if (!sameDimension(state.dimension, dimension) ||
      state.position.x !== position.x || state.position.y !== position.y || state.position.z !== position.z) {
    throw new SkillRunError('MACHINE_POSITION_MISMATCH', '桥接返回的机器位置或维度与请求不符');
  }
  return state;
}

export function observedCharge(before: MachineState, after: MachineState) {
  const a = before.energy, b = after.energy;
  return before.block === INFUSER && after.block === INFUSER &&
    sameDimension(before.dimension, after.dimension) && before.position.x === after.position.x &&
    before.position.y === after.position.y && before.position.z === after.position.z &&
    after.gameTime > before.gameTime && a && b && a.unit === b.unit && a.capacity === b.capacity
    && b.stored > a.stored ? b.stored - a.stored : 0;
}

function construction(ctx: SkillContext, bridge: Reader) {
  const snapshot = () => ctx.query<Snapshot>({ type: 'snapshot', radius: 8 });
  const initial = snapshot();
  const grid = ctx.query<LocalSceneSnapshot>({ type: 'inspect_local_grid', radius: 4, yDown: 1, yUp: 4 });
  const shortages = (materials: Record<string, number>) => Object.entries(materials).flatMap(([item, needed]) => {
    const stock = initial.inventory.reduce((n, s) => n + (s.name === item ? s.count : 0), 0);
    return stock < needed ? [{ item, count: needed - stock }] : [];
  });
  const read = (pos: GridPoint) => inspect(ctx, bridge, initial.dimension, pos);
  const block = (position: GridPoint) => ctx.query<Block>({ type: 'inspect_block', position });
  const placed: GridPoint[] = [];
  const place = async (position: GridPoint, item: string, yaw?: number, support?: string) => {
    ctx.check();
    await ctx.execute({ type: 'operate', operation: { type: 'equip', item, destination: 'hand' } });
    ctx.check();
    if (!sameDimension(snapshot().dimension, initial.dimension)) throw new SkillRunError('WORLD_CHANGED', '施工期间维度变化');
    const floor = block({ ...position, y: position.y - 1 });
    const target = block(position);
    if (!floor.known || !floor.ref || !(support ? floor.name === support : powerFloor.has(floor.name ?? '')) ||
        !target.known || target.name !== 'air') {
      throw new SkillRunError('SITE_CHANGED', '预定位置或支撑方块已经变化');
    }
    ctx.check();
    await ctx.execute({ type: 'operate', operation: { type: 'place', item, targetRef: floor.ref,
      face: 'up', ...(support ? { sneak: true } : {}), ...(yaw === undefined ? {} : { lookYaw: yaw, lookPitch: 0 }) } });
    ctx.check();
    const state = await read(position);
    if (state.block !== (item.includes(':') ? item : 'minecraft:' + item)) {
      throw new SkillRunError('PLACEMENT_UNCONFIRMED', '服务端未确认预定方块');
    }
    placed.push(position);
    ctx.report('服务端确认放置', { position, item });
    return state;
  };
  return { grid, initial, shortages, read, block, placed, place };
}

async function build(p: z.infer<typeof mekPowerLineParams>, ctx: SkillContext, bridge: Reader): Promise<SkillRunResult> {
  const { grid, initial, shortages, read, placed, place } = construction(ctx, bridge);
  const plan = planPowerLine(grid, initial.position, p);
  if (!plan) return blocked('NO_POWER_ROUTE', '附近没有满足基础、净空、距离和隔离要求的同层线路');
  const missing = shortages(plan.materials);
  if (p.mode === 'plan') return { status: 'succeeded', output: { plan, missing, built: false } };
  if (missing.length) return blocked('MISSING_INPUT', '缺少设备或线缆，未开工', { plan, missing });
  // The wind generator exports through FRONT or BOTTOM. Placement faces the builder.
  const yaw = lookYawForDirection(plan.facing);
  const generator = await place(plan.generator, WIND, yaw > 0 ? yaw - Math.PI : yaw + Math.PI);
  if (generator.facing !== plan.facing) {
    return blocked('WIND_FACING_MISMATCH', '风机输出面未对准线缆，已停止施工', { plan, generator, placed });
  }
  const isolated = await place(plan.infuser, INFUSER);
  if (!isolated.energy || isolated.energy.stored >= isolated.energy.capacity) {
    return blocked('NO_ENERGY_BASELINE', '灌注机储能未知或已满，无法核验充电', { plan, isolated, placed });
  }
  // Wire from the receiver towards the source. Do not feed any redstone into the machine.
  for (const cell of plan.cables.slice(1).reverse()) {
    ctx.check();
    await place(cell, CABLE);
  }
  ctx.check();
  await sleep(500, undefined, { signal: ctx.signal });
  const before = await read(plan.infuser);
  if (before.block !== INFUSER || before.gameTime <= isolated.gameTime || !before.energy ||
      before.energy.unit !== isolated.energy.unit || before.energy.capacity !== isolated.energy.capacity ||
      before.energy.stored !== isolated.energy.stored) {
    return blocked('UNSTABLE_BASELINE', '接入风机前灌注机储能不稳定或读数失效', { plan, isolated, before, placed });
  }
  ctx.check();
  await place(plan.cables[0], CABLE);
  let after = before;
  for (let i = 0; i < 30; i++) {
    ctx.check();
    await sleep(200, undefined, { signal: ctx.signal });
    after = await read(plan.infuser);
    if (after.block !== INFUSER) break;
    const gained = observedCharge(before, after);
    if (!gained) continue;
    const source = await read(plan.generator);
    if (source.block !== WIND || source.facing !== plan.facing) break;
    for (const cell of plan.cables) {
      if ((await read(cell)).block !== CABLE) return blocked('POWER_LINE_CHANGED', '线缆已变化', { plan, placed });
    }
    return { status: 'succeeded', output: { plan, built: true, evidence: 'receiver_energy_delta',
      source, isolated, before, after, gained, unit: after.energy!.unit } };
  }
  return blocked('CHARGE_UNVERIFIED', '线路已施工，未核实灌注机充电。检查天空遮挡、接口及供电', { plan, placed, before, after });
}

async function logistics(p: z.infer<typeof mekLogisticsParams>, ctx: SkillContext, bridge: Reader): Promise<SkillRunResult> {
  const { grid, initial, shortages, read, placed, place, block } = construction(ctx, bridge);
  const plan = planLogisticsLine(grid, initial.position, p);
  if (!plan) return blocked('NO_LOGISTICS_ROUTE', '进料柱需要三格净空，两桶之间需要独立管路');
  const missing = shortages(plan.materials);
  if (p.mode === 'plan') return { status: 'succeeded', output: { plan, missing, built: false } };
  if (missing.length) return blocked('MISSING_INPUT', '缺少物流设备或试运用圆石，未开工', { plan, missing });
  await place(plan.destination, 'barrel');
  for (const cell of [...plan.pipes].reverse()) await place(cell, PIPE);
  const hopper = await place(plan.hopper, 'hopper', undefined, PIPE);
  if (hopper.facing !== 'down') return blocked('HOPPER_DIRECTION', '漏斗未朝向下方物流管', { plan, placed });
  await place(plan.source, 'barrel', undefined, 'hopper');
  const barrelRef = (position: GridPoint) => {
    ctx.check();
    const target = block(position);
    if (!target.known || target.name !== 'barrel' || !target.ref) throw new SkillRunError('SITE_CHANGED', '木桶已变化');
    return target.ref;
  };
  const contents = async (position: GridPoint) => {
    const res = await ctx.execute({ type: 'operate', operation: { type: 'container_inspect', targetRef: barrelRef(position) } });
    ctx.check();
    const slots = (res.data as { items?: { item: { name: string; count: number } | null }[] })?.items;
    if (slots?.length !== 27) throw new SkillRunError('UNKNOWN_BARREL', '未读到完整木桶');
    const items = slots.flatMap(s => s.item ? [s.item] : []);
    if (items.some(i => i.name !== 'cobblestone')) throw new SkillRunError('BARREL_BUSY', '木桶中有其他物品');
    return items.reduce((n, i) => n + i.count, 0);
  };
  if (await contents(plan.destination) || await contents(plan.source)) {
    return blocked('BARREL_BUSY', '试运前木桶已有物品', { plan, placed });
  }
  for (const cell of plan.pipes) {
    if ((await read(cell)).block !== PIPE) return blocked('PIPE_CHANGED', '试运前管道发生变化', { plan, placed });
  }
  // Only the source receives a deposit. The sink may only be inspected.
  await ctx.execute({ type: 'operate', operation: { type: 'container_transfer', targetRef: barrelRef(plan.source),
    direction: 'deposit', item: 'cobblestone', count: 1 } });
  let arrived = 0;
  for (let i = 0; i < 6 && !arrived; i++) {
    ctx.check();
    // Longer basic transporters can still be carrying the sample after five seconds.
    await sleep(600 + 200 * plan.pipes.length, undefined, { signal: ctx.signal });
    arrived = await contents(plan.destination);
  }
  const remaining = await contents(plan.source);
  if (remaining || arrived !== 1) return blocked('TRANSPORT_UNVERIFIED', '未确认试运圆石到达，保留管线与物料',
    { plan, placed, arrived, remaining });
  return { status: 'succeeded', output: { plan, built: true, evidence: 'barrel_transfer', item: 'cobblestone', arrived, remaining } };
}

export function registerPowerSkills(registry: SkillRegistry, bridge: Reader, mods: readonly string[]) {
  if (!mods.includes('mekanism')) return;
  const base = { supportedVersions: ['1.21.1'], risk: 'low' as const, requiredCapabilities: [] };
  registry.register({
    ...base, id: 'mek_logistics_line', description: '两木桶间建独立物流线，漏斗向基础物流管送料。plan 算料，build 用一块圆石试运，原料桶高两格。建线与圆石到货合为一条验收条件，checks=[{"kind":"blueprint_completed","blueprintId":"mek_logistics_line"}]。自动选址时不填坐标，管道到货不能用 container_deposited_at_least。',
    inputSchema: mekLogisticsParams, idempotent: false, run: (p, ctx) => logistics(p, ctx, bridge),
  });
  registry.register({
    ...base, id: 'mek_inspect_machine', description: '只读检查指定坐标的机器朝向、服务端储能和容量，缺失字段表示未知',
    inputSchema: mekInspectParams, idempotent: true,
    async run(p, ctx) {
      const { dimension } = ctx.query<Snapshot>({ type: 'snapshot', radius: 8 });
      return { status: 'succeeded', output: await inspect(ctx, bridge, dimension, p.position) };
    },
  });
  if (mods.includes('mekanismgenerators')) registry.register({
    ...base, id: 'mek_power_line', description: '风机到灌注机供电蓝图。plan 只算料，build 自动选址施工。建线与充电合为一条验收条件，checks=[{"kind":"blueprint_completed","blueprintId":"mek_power_line"}]，含服务端储能增长。',
    inputSchema: mekPowerLineParams, idempotent: false, run: (p, ctx) => build(p, ctx, bridge),
  });
}
