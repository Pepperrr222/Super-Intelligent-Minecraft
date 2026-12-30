import { setTimeout as sleep } from 'node:timers/promises';
import type { z } from 'zod';
import { lookYawForDirection, type GridPoint } from '../../building/placement.js';
import { normalizeDimension, sameDimension } from '../../goal-verification.js';
import type { LocalSceneSnapshot } from '../../local-scene.js';
import { CABLE, INFUSER, WIND, PIPE, ALLOY_INFUSED, planPowerLine, planLogisticsLine, planAlloyFactory, powerFloor } from '../../planning/power-line.js';
import { SkillRunError, type SkillContext, type SkillRegistry, type SkillRunResult } from '../../skill-runtime.js';
import type { MachineConfigureParams, MachineState, ModBridgeClient } from '../bridge-protocol.js';
import { mekInspectParams, mekConfigureMachineParams, mekPowerLineParams, mekLogisticsParams, mekAlloyFactoryParams } from './mekanism-params.js';

type Snapshot = { dimension: string; position: GridPoint; inventory: { name: string; count: number }[] };
type Block = { known: boolean; name?: string; ref?: string };
type Reader = Pick<ModBridgeClient, 'inspectMachine'> & Partial<Pick<ModBridgeClient, 'configureMachine' | 'settleWrites'>>;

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

async function configure(
  p: z.infer<typeof mekConfigureMachineParams>,
  ctx: SkillContext,
  bridge: Reader,
): Promise<SkillRunResult> {
  if (!bridge.configureMachine) return blocked('BRIDGE_UNSUPPORTED', '当前 SIM-Bridge 未开启机器配置能力');
  if (!ctx.executeBridge) return blocked('NO_EXECUTOR', '需要当前 Bot 的执行器');
  const { dimension } = ctx.query<Snapshot>({ type: 'snapshot', radius: 8 });
  const req: MachineConfigureParams = {
    position: p.position,
    dimension: normalizeDimension(dimension),
    transmission: p.transmission,
    ...(p.sides ? { sides: p.sides } : {}),
    ...(p.ejecting !== undefined ? { ejecting: p.ejecting } : {}),
  };
  const action = await ctx.executeBridge('mek_configure_machine', async lease => {
    try {
      ctx.check();
      lease.check();
      return await bridge.configureMachine!(req, lease.signal);
    } finally {
      await bridge.settleWrites?.();
    }
  });
  if (action.status !== 'succeeded') {
    return {
      status: action.status === 'cancelled' ? 'cancelled' : 'failed',
      error: {
        code: action.error?.code ?? action.status,
        message: action.error?.message ?? action.status,
        actionStatus: action.status,
      },
    };
  }
  return { status: 'succeeded', output: action.data };
}

async function alloyFactory(
  p: z.infer<typeof mekAlloyFactoryParams>,
  ctx: SkillContext,
  bridge: Reader,
): Promise<SkillRunResult> {
  if (!bridge.configureMachine) return blocked('BRIDGE_UNSUPPORTED', '当前 SIM-Bridge 未开启机器侧面配置能力');
  const { grid, initial, shortages, read, placed, place, block } = construction(ctx, bridge);
  const plan = planAlloyFactory(grid, initial.position, p.count);
  if (!plan) return blocked('NO_FACTORY_SITE', '附近没有满足 6 格基底、风机 4 格净空与进料塔 3 格净空的独立平地');
  const missing = shortages(plan.materials);
  if (p.mode === 'plan') return { status: 'succeeded', output: { plan, missing, built: false } };
  if (missing.length) return blocked('MISSING_INPUT', '缺少自动化产线设备或试运材料，未开工', { plan, missing });

  // 1. Place Wind Generator (facing cable) and Metallurgic Infuser (open-circuit first!).
  const yaw = lookYawForDirection(plan.facing);
  const generator = await place(plan.generator, WIND, yaw > 0 ? yaw - Math.PI : yaw + Math.PI);
  if (generator.facing !== plan.facing) {
    return blocked('WIND_FACING_MISMATCH', '风机输出面未对准电缆，已停止施工', { plan, generator, placed });
  }
  const isolated = await place(plan.infuser, INFUSER);
  if (!isolated.energy || isolated.energy.stored >= isolated.energy.capacity) {
    return blocked('NO_ENERGY_BASELINE', '灌注机储能未知或已满，无法核验风电供能', { plan, isolated, placed });
  }

  // 2. Place output barrel + pipes + dual hopper/barrel feed towers.
  await place(plan.outputBarrel, 'barrel');
  await place(plan.outputPipe, PIPE);
  await place(plan.redstonePipe, PIPE);
  const copperHopper = await place(plan.copperHopper, 'hopper', undefined, INFUSER);
  if (copperHopper.facing !== 'down') return blocked('HOPPER_DIRECTION', '铜料漏斗未朝向下方灌注机', { plan, placed });
  await place(plan.copperBarrel, 'barrel', undefined, 'hopper');
  const redstoneHopper = await place(plan.redstoneHopper, 'hopper', undefined, PIPE);
  if (redstoneHopper.facing !== 'down') return blocked('HOPPER_DIRECTION', '红石漏斗未朝向下方物流管', { plan, placed });
  await place(plan.redstoneBarrel, 'barrel', undefined, 'hopper');

  // 3. Configure Metallurgic Infuser side I/O and auto-eject via single-writer bridge lease.
  const cfgEnergy = await configure({
    position: plan.infuser,
    transmission: 'energy',
    sides: { [plan.faces.power]: 'input' },
  }, ctx, bridge);
  if (cfgEnergy.status !== 'succeeded') return cfgEnergy;
  const cfgItem = await configure({
    position: plan.infuser,
    transmission: 'item',
    sides: {
      [plan.faces.copper]: 'input',
      [plan.faces.redstone]: 'extra',
      [plan.faces.output]: 'output',
      [plan.faces.power]: 'none',
      down: 'none',
    },
    ejecting: true,
  }, ctx, bridge);
  if (cfgItem.status !== 'succeeded') return cfgItem;
  const configured = cfgItem.output as MachineState;
  const itemCfg = configured.sideConfig?.item;
  if (!itemCfg?.ejecting
    || itemCfg.sides[plan.faces.copper] !== 'input'
    || itemCfg.sides[plan.faces.redstone] !== 'extra'
    || itemCfg.sides[plan.faces.output] !== 'output') {
    return blocked('SIDE_CONFIG_UNVERIFIED', '灌注机侧面输入/催化/自动输出配置未生效', { plan, configured, placed });
  }

  // 4. Confirm open-circuit baseline, then connect Universal Cable and verify Wind power gain.
  ctx.check();
  await sleep(500, undefined, { signal: ctx.signal });
  const before = await read(plan.infuser);
  if (before.block !== INFUSER || before.gameTime <= isolated.gameTime || !before.energy
    || before.energy.stored !== isolated.energy.stored) {
    return blocked('UNSTABLE_BASELINE', '接入风电前灌注机储能不稳定', { plan, isolated, before, placed });
  }
  await place(plan.cable, CABLE);
  let after = before;
  let energyGained = 0;
  for (let i = 0; i < 30; i++) {
    ctx.check();
    await sleep(200, undefined, { signal: ctx.signal });
    after = await read(plan.infuser);
    energyGained = observedCharge(before, after);
    if (energyGained > 0) break;
  }
  if (energyGained <= 0) {
    return blocked('CHARGE_UNVERIFIED', '连接电缆后未检测到灌注机充电', { plan, before, after, placed });
  }

  // 5. Inspect all three barrels (must start empty), deposit copper & redstone ONLY into input barrels.
  const barrelRef = (position: GridPoint) => {
    ctx.check();
    const target = block(position);
    if (!target.known || target.name !== 'barrel' || !target.ref) throw new SkillRunError('SITE_CHANGED', '木桶已变化');
    return target.ref;
  };
  const inspectBarrel = async (position: GridPoint, allowedItem: string) => {
    const res = await ctx.execute({ type: 'operate', operation: { type: 'container_inspect', targetRef: barrelRef(position) } });
    ctx.check();
    const slots = (res.data as { items?: { item: { name: string; count: number } | null }[] })?.items;
    if (slots?.length !== 27) throw new SkillRunError('UNKNOWN_BARREL', '未读到完整木桶');
    const items = slots.flatMap(s => s.item ? [s.item] : []);
    if (items.some(i => i.name !== allowedItem)) throw new SkillRunError('BARREL_BUSY', '木桶中存在无关物品');
    return items.reduce((n, i) => n + i.count, 0);
  };
  if (await inspectBarrel(plan.outputBarrel, ALLOY_INFUSED)
    || await inspectBarrel(plan.copperBarrel, 'copper_ingot')
    || await inspectBarrel(plan.redstoneBarrel, 'redstone')) {
    return blocked('BARREL_BUSY', '试产前木桶非空', { plan, placed });
  }

  await ctx.execute({
    type: 'operate',
    operation: { type: 'container_transfer', targetRef: barrelRef(plan.redstoneBarrel), direction: 'deposit', item: 'redstone', count: p.count },
  });
  await ctx.execute({
    type: 'operate',
    operation: { type: 'container_transfer', targetRef: barrelRef(plan.copperBarrel), direction: 'deposit', item: 'copper_ingot', count: p.count },
  });

  // 6. Wait for fully automated infusion + auto-eject through logistical transporter into output barrel.
  // Output barrel is strictly read-only. Each infusion takes ~10s, so wait before polling to stay well within action budget.
  let produced = 0;
  ctx.check();
  await sleep(Math.max(4_000, p.count * 8_500), undefined, { signal: ctx.signal });
  const maxPolls = 12;
  for (let i = 0; i < maxPolls && produced < p.count; i++) {
    ctx.check();
    produced = await inspectBarrel(plan.outputBarrel, ALLOY_INFUSED);
    ctx.report('自动化产线生产中', { produced, target: p.count });
    if (produced < p.count) {
      await sleep(3_500, undefined, { signal: ctx.signal });
    }
  }
  const remainingCopper = await inspectBarrel(plan.copperBarrel, 'copper_ingot');
  const remainingRedstone = await inspectBarrel(plan.redstoneBarrel, 'redstone');
  if (produced !== p.count || remainingCopper !== 0 || remainingRedstone !== 0) {
    return blocked('FACTORY_OUTPUT_UNVERIFIED', '未在预期时间内收齐自动产出的灌注合金', {
      plan, placed, produced, expected: p.count, remainingCopper, remainingRedstone,
    });
  }
  const source = await read(plan.generator);
  const finalInfuser = await read(plan.infuser);
  return {
    status: 'succeeded',
    output: {
      plan,
      built: true,
      evidence: 'factory_auto_production',
      outputItem: ALLOY_INFUSED,
      produced,
      remainingCopper,
      remainingRedstone,
      source,
      isolated,
      before,
      after,
      finalInfuser,
      energyGained,
      unit: after.energy!.unit,
      sideConfig: configured.sideConfig,
    },
  };
}

export function registerPowerSkills(
  registry: SkillRegistry,
  bridge: Reader,
  mods: readonly string[],
  canConfigure = Boolean(bridge.configureMachine),
) {
  if (!mods.includes('mekanism')) return;
  const base = { supportedVersions: ['1.21.1'], risk: 'low' as const, requiredCapabilities: [] };
  registry.register({
    ...base, id: 'mek_logistics_line', description: '两木桶间建独立物流线，漏斗向基础物流管送料。plan 算料，build 用一块圆石试运，原料桶高两格。建线与圆石到货合为一条验收条件，checks=[{"kind":"blueprint_completed","blueprintId":"mek_logistics_line"}]。自动选址时不填坐标，管道到货不能用 container_deposited_at_least。',
    inputSchema: mekLogisticsParams, idempotent: false, run: (p, ctx) => logistics(p, ctx, bridge),
  });
  registry.register({
    ...base, id: 'mek_inspect_machine', description: '只读检查指定坐标的机器朝向、服务端储能、容量与侧面配置，缺失字段表示未知',
    inputSchema: mekInspectParams, idempotent: true,
    async run(p, ctx) {
      const { dimension } = ctx.query<Snapshot>({ type: 'snapshot', radius: 8 });
      return { status: 'succeeded', output: await inspect(ctx, bridge, dimension, p.position) };
    },
  });
  if (canConfigure && bridge.configureMachine) {
    registry.register({
      ...base, id: 'mek_configure_machine', description: '配置 Mekanism 机器各世界朝向（up/down/north/south/east/west）的输入/催化/输出模式及自动输出开关',
      inputSchema: mekConfigureMachineParams, idempotent: false, run: (p, ctx) => configure(p, ctx, bridge),
    });
  }
  if (mods.includes('mekanismgenerators')) {
    registry.register({
      ...base, id: 'mek_power_line', description: '风机到灌注机供电蓝图。plan 只算料，build 自动选址施工。建线与充电合为一条验收条件，checks=[{"kind":"blueprint_completed","blueprintId":"mek_power_line"}]，含服务端储能增长。',
      inputSchema: mekPowerLineParams, idempotent: false, run: (p, ctx) => build(p, ctx, bridge),
    });
    if (canConfigure && bridge.configureMachine) {
      registry.register({
        ...base, id: 'mek_alloy_factory', description: '全自动灌注合金产线蓝图：风力供电+铜料/红石双进料塔+自动配置灌注机侧面与自动输出+物流管至成品桶。plan 算料，build 建造并试产 count 个灌注合金。建线、配面、产合金与成品入桶合为一条验收条件，checks=[{"kind":"blueprint_completed","blueprintId":"mek_alloy_factory"}]；不能用 crafted_at_least 或 container_deposited_at_least。',
        inputSchema: mekAlloyFactoryParams, idempotent: false, run: (p, ctx) => alloyFactory(p, ctx, bridge),
      });
    }
  }
}
