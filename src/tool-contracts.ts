/** Query output paths are part of the model API, alongside the input schemas. */
export const QUERY_CONTRACTS = {
  compile_task_dag: {
    input: 'target 物品或 #标签，count 默认 1，maxDepth 默认 6，maxNodes 默认 40。',
    output: 'data.dag 与 data.frontier 是只读计划。模型仅看 frontier。箱子记忆须复查，计划不证明物品已获得。',
    example: { type: 'compile_task_dag', target: 'iron_pickaxe' },
  },
  register_position: {
    input: '整数方块坐标；用于把坐标目标登记为可导航 ref。不是移动动作。',
    output: 'data.target.ref 是下一步 navigate 的 targetRef；坐标返回在 data.target.position。ref 有有效期，不能编造或长期复用。',
    example: {type:'register_position',position:{x:100,y:64,z:-20}},
  },
  observe_targets: {
    input: 'blockNames/names 仅过滤方块；entityNames 过滤实体名称；itemNames 过滤掉落物内容；entityKinds:["item"] 选所有掉落物。实体过滤字段自动开启实体观测。',
    output: 'data.targets[]: {ref,kind,entityKind?,name,position,observedAt,expiresAt,droppedItem?:{known,name?,count?}}。names 与 blockNames 不是物品过滤器。',
    example: {type:'observe_targets',itemNames:['spruce_log','iron_ingot'],radius:16,limit:16},
  },
  snapshot: {output:'data.entities[] 使用同一 ref 格式，另有 entityKind 与 droppedItem；最多64个最近实体，entitiesTruncated 表示截断。data.inventory[] 是当前库存，含 name/count。data.window:{open,type?} 表示当前窗口；遗留窗口可通过 close_window 动作关闭。radius>=12 且区块已加载时附带轻量 data.surroundings（16格内建筑/结构聚类与地表地形摘要）。'},
  scan_surroundings: {
    input: 'radius(4-32, 默认16)、verticalDown(1-16, 默认5)、verticalUp(2-24, 默认12)、maxStructures(1-12, 默认6)、focus("all"|"structures"|"terrain")；用于灵活扫描周围建筑、设施与地形。',
    output: 'data.structures[]: {id,direction,distance,kindHint,blockCount,size,bounds,center,nearestPoint,features,materials,entrances,facilities}，另附 standaloneFacilities[] 与 terrain(地表、树木、露头矿石、水/岩浆)。只描述已加载区块事实，导航前往需先 register_position(position)。',
    example: { type: 'scan_surroundings', radius: 24, verticalUp: 16, maxStructures: 8, focus: 'all' },
  },
  inspect_local_grid: {
    input: 'center?(可选中心坐标, 默认 botFeet)、radius(1-6, 默认3)、yDown(1-4, 默认2)、yUp(1-4, 默认2)、focusPoint?(可选焦点坐标，返回其6邻接方块状态)。',
    output: 'data: {center, botFeet, botFeetBlock, botHeadBlock, radius, yRange, legend, layers[{y,dy,rows}], blockSummary[<=12], focusPoint?, focusBlock?, focusNeighbors?}；含 snow(layers=N)、open=false、slab type、water level 等方块属性，用于排障。',
    example: { type: 'inspect_local_grid', radius: 3, yDown: 2, yUp: 2 },
  },
  find_blocks: {output:'data.blocks[]: {known,ref,kind,name,position,observedAt,expiresAt,...}。只查方块，不查掉落物。'},
  inspect_block: {output:'已加载范围内 known=true 时返回同一方块 ref；known=false 不提供可操作对象。'},
  verify: {output:'data: {value:true|false|"unknown",evidence,observed}。不会返回 logsTotal 等合计字段。'},
  observe_inventory: {output:'data.items[] 含 itemRef，data.emptySlots[] 含 destinationRef；不能用实体 ref 替代库存引用。'},
  operation_schema: {output:'精确动作参数 schema；params/条件不确定时查询，不能猜测字段。'},
} as const;
