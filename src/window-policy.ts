import { ActionError } from './executor.js';

const containers = new Set(['chest', 'trapped_chest', 'ender_chest', 'barrel', 'hopper', 'dispenser', 'dropper']);
const furnaces = new Set(['furnace', 'blast_furnace', 'smoker']);
const anvils = new Set(['anvil', 'chipped_anvil', 'damaged_anvil']);
const otherGuiBlocks = new Set([
  'brewing_stand', 'grindstone', 'cartography_table', 'loom', 'stonecutter', 'smithing_table', 'beacon', 'crafter',
]);
const otherGuiEntities = new Set([
  'chest_minecart', 'hopper_minecart', 'horse', 'donkey', 'mule', 'llama', 'trader_llama', 'skeleton_horse', 'zombie_horse', 'camel',
]);

function windowHint(kind: 'block' | 'entity', name: string): string | undefined {
  if (kind === 'block') {
    if (containers.has(name) || /(?:^|_)shulker_box$/.test(name)) {
      return '请用 container_inspect 查看内容，用 container_transfer 存取物品';
    }
    if (furnaces.has(name)) return '请用 furnace_inspect 查看、furnace_put 放入、furnace_take 取出，自动熔炼可用 sim.smelt';
    if (name === 'crafting_table') return '请用 craft 或 craft_output，并传入工作台的 tableRef';
    if (name === 'enchanting_table') return '请用 enchant 或 sim.enchant 附魔';
    if (anvils.has(name)) return '请用 anvil 或 sim.anvil 操作铁砧';
    if (!otherGuiBlocks.has(name)) return;
  } else {
    if (name === 'villager' || name === 'wandering_trader') return '请用 trade_inspect 查看报价，用 trade 交易';
    if (!otherGuiEntities.has(name) && !/(?:^|_)chest_(?:boat|raft)$/.test(name)) return;
  }
  return '请使用专用合成/容器/工作站动作';
}

/** Generic right-click cannot own a delayed GUI response. Use a scoped workstation action. */
export function requireNonWindowInteraction(kind: 'block' | 'entity', name: string | undefined): void {
  const hint = name && windowHint(kind, name);
  if (hint) throw new ActionError('WINDOW_ACTION_REQUIRED',
    '此目标可能打开窗口，' + hint + '；遗留窗口可用 close_window 关闭');
}
