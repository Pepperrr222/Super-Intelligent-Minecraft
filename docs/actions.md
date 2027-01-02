# 底层动作目录

### 2026-12-31 · V6.6 Phase 2 动态目录、世界拓扑与 ModDB 百科

SIM-Bridge 握手新增 `catalogExport: true` 与 `worldTopologyExport: true`。两个新增 RPC 均为**严格只读**（`isBridgeWrite` 返回 `false`，不产生世界写操作），参数只接受标量，且仅在服务端主线程执行：

- `catalog.export`（参数：`modFilter?: string` 逗号分隔模组 ID、`maxRecipes?: int` 1–5000 默认 2000、`includeTags?: boolean` 默认 `true`）返回 `sim-catalog-export.v1`：`loadedMods`、`catalogDigest`、`items`（ID/模组/堆叠上限/物品标签）、`tags`（物品标签到成员 ID）、`recipes`（通过 `Recipe.CODEC` 编码真实有效配方，单条失败记入 `dataGaps` 不中断整体导出）、`configs`（Mekanism 配置摘要与 Create 配置尽力反射）及 `dataGaps`。
- `world_topology.export` 接受可选的 `radius`（1–32，默认 24），在玩家附近已加载区块识别容器、机器、发电机和传输方块。返回 `sim-world-topology.v1`，含节点、按介质重建的连接边和截断记录。能量子网标为 `grid-N`，Create 的动能网络标为 `kinetic-<network>`。连接边只描述连通性。

Mekanism 节点可带升级计数 `upgrades` 和发电读数 `generationPerTick`（优先读取 `getCurrentGeneration`，不可用时读取 `getProductionRate`）。Create 可带 `rpm`、`stressImpact` 与 `stressCapacity`，动力源的 SU 容量为 `|rpm| × stressCapacity`。测得零时保留零，缺失读数时规划器才可能根据唯一模式估算。规划器每个快照使用一条能源总线，混合拓扑应按总线分别提交节点及其内部边。

计算 `catalogDigest` 前递归排序配方和配置对象的键，保留数组顺序。旧版摘要可能变化，跨版本补入 JAR 或 JEI 元数据时应使用当前服务器的摘要。

客户端选项在 `FMLEnvironment.dist == Dist.CLIENT` 时注册 `/sim-dump-jei` 命令，通过纯反射访问 JEI 运行时导出 `sim-jei-dump.v1` 到 `sim-exports/jei-dump.json`（类别与催化剂、物品当前语言名/提示、`jeiInfo`/`ponderText` 字符串数组；通过 `RecipeTypes.INFORMATION` 反射导出真实 JEI Info 页并按物品去重）；命令成功时在聊天栏反馈物品/分类/JEI 信息条目数与输出路径，JEI 未加载、运行时未就绪或失败时给出明确原因。Dedicated Server 不加载 JEI 或客户端类，也不依赖 JEI。

当 `SIM-Bridge` 握手返回 `catalogExport: true` 且同时配置规划器时，`CompanionRuntime` 在启动完成后以非阻塞方式自动执行一次 `catalog.export({ includeTags: true, maxRecipes: 5000 })` → 规划器 `POST /v1/moddb/ingest`（按运行时实例去重、停止时经 `AbortSignal` 取消），成功记录 `lastModDbSyncDigest` 与诊断 `info` 事件，规划器离线/失败仅记录结构化诊断事件，不阻塞 Bot 启动或动作。

配置 `SIM_PLANNER_URL`（或运行选项 `plannerUrl`）即挂载只读技能 `mod_lookup_knowledge`（`risk: "low"`、`idempotent: true`，不要求服务端加载 Mekanism；参数见 [mekanism-skills.schema.json](mekanism-skills.schema.json)），调用规划器 `GET /v1/moddb/search` 检索已入库 ModDB，返回结构化 `items` / `recipes` / `machines` / `entries` 与精炼中文 `summary`（含物品中英文名、配方输入产物链路、机器催化剂与 JEI/Ponder 用法提示）：

| 参数 | 约束和含义 |
| --- | --- |
| `query` | 必填，1–100 字符，中英文名、物品/配方/机器 ID、Tag、JEI/Ponder 关键词 |
| `kind` | `"all"`（默认）、`"item"`、`"recipe"` 或 `"machine"` |
| `limit` | 1–15，默认 6，每类返回上限 |
| `packDigest` | 可选。显式指定优先，省略时使用伙伴本次已同步的摘要。尚未同步时沿用规划器默认包 |

TypeScript 侧 `ModBridgeClient` 新增 `exportCatalog` / `exportWorldTopology`，`IndustrialPlannerClient` 新增 `ingestModDb`、`searchModDb`、`ingestWorldTopology` 与 `createDeltaPlan`，供后续数据入库与增量建厂调度层复用。`sim-v4-0` 基础提示词哈希保持不变。

### 2026-12-31 · V6.4 工业规划器与实时快照导出

SIM-Bridge 握手新增 `snapshotExport: true` 声明后，可通过只读 RPC `snapshot.export`（参数仅 `radius`，1–32，默认 24；`isBridgeWrite` 返回 `false`）导出 `sim-snapshot-export.v1` 实时快照：Mekanism 配置摘要、配置 digest、已加载区块内半径范围最多 64 台机器资产（`assetId`/`machineType`/`position`/`dimension`/`active`/`idleFraction`/可选 `energy`）。查询只在服务端主线程执行，仅遍历已加载区块，不强制加载区块或产生写副作用；反射读取配置失败时记录 `dataGaps` 并回退 Mekanism 10.7.20 默认值。

配置 `SIM_PLANNER_URL`（或运行选项 `plannerUrl`）且服务端加载 `mekanism` 时，会话额外挂载只读技能 `mek_plan_factory`（`risk: "low"`、`idempotent: true`，参数见 [mekanism-skills.schema.json](mekanism-skills.schema.json)）。未配置规划器或未加载 Mekanism 时不挂载、零开销。

| 参数 | 约束和含义 |
| --- | --- |
| `target` | 必填，物品 ID 或中文/英文名称；名称歧义时通过规划器 `/v1/resolve` 返回 `blocked`、`AMBIGUOUS_TARGET` 与候选列表，不猜测 |
| `perMinute` | 必填，正数，目标每分钟产量 |
| `importsMax` | 可选，外部原料每分钟上限映射 |
| `gridMaxJPerTick` | 可选，非负电网功率上限（J/t） |
| `allowGenerators` | 默认 `true`，是否允许规划发电机 |
| `allowVoid` | 默认 `false`，是否允许副产物丢弃 |
| `reuseExisting` | 默认 `true`，是否复用实时快照中已有机器 |
| `scanRadius` | 4–32，默认 24，传给 `snapshot.export` 的扫描半径 |

技能优先调用 `snapshot.export` 合并实时快照资产；旧桥接无该能力或导出失败时回退静态 `mekanism-1.21.1` 快照并标记 `liveSnapshotUsed: false`。随后调用规划器 `/v1/plans`（`verify: true`、`verify_mode: "practical"`），返回完整 `plan`（新建/复用、功率、物流边、`minimal_fixes`、`build_hint` 等）与中文摘要。规划器不可达或超时返回 `PLANNER_UNAVAILABLE` / `PLANNER_TIMEOUT` 结构化失败，不抛未捕获异常。

### 2026-12-31 · V6.5 耗时–耗材帕累托权衡与耦合自举

同等挂载条件（服务端加载 `mekanism` 且配置 `SIM_PLANNER_URL`）下会话额外挂载只读技能 `mek_plan_tradeoff`（`risk: "low"`、`idempotent: true`，不产生游戏世界写操作；参数见 [mekanism-skills.schema.json](mekanism-skills.schema.json)）。未配置规划器或未加载 Mekanism 时不挂载。

| 参数 | 约束和含义 |
| --- | --- |
| `target` | 必填，物品 ID 或中文/英文名称；名称歧义时经 `/v1/resolve` 返回 `blocked`、`AMBIGUOUS_TARGET` 与候选，不猜测 |
| `totalQuantity` | 必填，正数，目标总产量 |
| `mode` | `"two_phase"`（默认，两阶段建厂）或 `"bootstrap"`（耦合自举） |
| `preference` | `"balanced"`（默认）、`"min_time"` 或 `"min_material"` |
| `timeBudgetSeconds` | 可选，正数，总耗时预算（秒） |
| `materialBudget` | 可选，正数，总材料预算 |
| `importsMax` | 可选，外部原料上限映射（短物品 ID 自动补全 `minecraft:` 前缀） |
| `initialInventory` | 可选，初始库存映射 |
| `gridMaxJPerTick` | 可选，非负电网功率上限（J/t） |
| `allowGenerators` | 默认 `true`，是否允许规划发电机 |
| `allowUpgrades` | 默认 `true`，是否允许使用升级 |
| `reuseExisting` | 默认 `true`，是否复用实时快照中已有机器 |
| `scanRadius` | 4–32，默认 24，传给 `snapshot.export` 的扫描半径 |

与 `mek_plan_factory` 一样优先通过 `snapshot.export` 合并实时快照，失败时回退静态快照并标记 `liveSnapshotUsed: false`。随后调用规划器 `/v1/tradeoff`（请求 `tradeoff.request.v1`，透传 `sim_bridge_export` 与 `include_visualization: true`），返回推荐与前沿方案的 `total_material_cost = capex_cost + opex_cost`、总耗时、机器新建/复用、`coupling_analysis`、`minimal_fixes`、`diagnostics`、`workbenchUrl` 与 `visualizationLinks`，并生成中文摘要。规划器不可达或超时返回 `PLANNER_UNAVAILABLE` / `PLANNER_TIMEOUT` 结构化失败。

### 2026-12-30 · Mekanism 会话技能

在 Minecraft 1.21.1 上，连接 SIM-Bridge 且服务端加载 `mekanism` 后，伙伴可使用 [mek_metallurgic_infuse](mekanism-skills.schema.json)。这是动态技能，底层动作与查询 Schema 保持不变。工作台制作冶金灌注机、能量板和发电机仍使用 `craft_item`。发电机配方还需要 `mekanismgenerators`。

```json
{"id":"mek_metallurgic_infuse","params":{"output":"mekanism:alloy_infused","count":3}}
```

| 参数 | 约束和含义 |
| --- | --- |
| `output` | 必填，匹配冶金灌注配方的产物 ID 或标签 |
| `count` | 1–64，默认 1，按整批制作，受动作截止时间约束 |
| `infuserPosition` | 可选，整数坐标 `{x,y,z}`。指定后只使用该处已观测到的冶金灌注机 |
| `searchRadius` | 2–32，默认 16。未指定坐标时查找附近机器，找不到时可放置背包中的机器 |

技能先检查主料和催化剂，再使用同一 Bot 的执行器导航、装备、放置及操作窗口。默认配置下按每批一份红石粉预留供电，催化剂另计。原料槽、催化剂槽或成品槽已有物品时停止。供电不足或机器停滞可能导致部分物品留在机器内。取消时等待已发出的桥接写操作结算，再清理光标和关窗。

技能对照机器输出槽及玩家栏增量，按 `inventory_delta` 记录产物。丢出成品只证明伙伴库存减少，玩家拾取需另查收件人背包。制作发电机不验证发电功率。

当 SIM-Bridge 握手声明 `machineInspection: true`（及 `machineConfiguration: true`）时，会话还会按需挂载工业规划与配置技能（参数均在 [mekanism-skills.schema.json](mekanism-skills.schema.json)）：

| 技能 | 模式/参数 | 验收与边界 |
| --- | --- | --- |
| `mek_inspect_machine` | `position` | 只读查询机器朝向、储能（`stored`/`capacity`/`unit`）与侧面配置 `sideConfig` |
| `mek_configure_machine` | `position`, `transmission`, `sides?`, `ejecting?` | 经 `ActionExecutor.executeBridge` 单写者租约配置 Mekanism 机器各世界朝向模式与自动输出开关，写前校验全部参数 |
| `mek_power_line` | `mode: "plan" \| "build"`, 可选 `generator`/`infuser` | `plan` 零写算料；`build` 施工并核验断路 `0` → 接通后服务端储能正增长 |
| `mek_logistics_line` | `mode: "plan" \| "build"`, 可选 `source`/`destination` | `plan` 零写算料；`build` 建桶/漏斗/物流管线并仅向进料桶投 `1× cobblestone`，只读核验出料桶到货 |
| `mek_alloy_factory` | `mode: "plan" \| "build"`, `count` (1–8, 默认 3) | `plan` 零写算料；`build` 建风力供电 + 铜/红石双进料塔 + 配置灌注机侧面与自动输出 + 物流管至成品桶，仅向进料桶投料并只读核验成品桶自动产出 `count× mekanism:alloy_infused` |

2026-12-24：在本机原版 Minecraft 1.21.1 离线服完成更新后的全量五阶段实机探针，**287/287 通过、0 失败、0 跳过、0 协议告警**（聚焦 8、原生动作/查询 130、模型操作 93、V2 技能/调度 41、Agent/反射 15），覆盖全部 **48 个动作 Schema 条目（含 `engage_entity` 与 `operate` 网关）**、**47 种模型操作**、**16 种只读查询（含 `scan_surroundings` / `inspect_local_grid`）**，汇总证据见 `logs/all-live/all-current/all-live.{csv,jsonl}`。同期修复：`place` 自定义朝向等待 100ms 刷新服务端转向包、双层半砖合块验收 `reference` 状态变化、`equip` 对已装备目标槽位幂等返回、`targets.ts` 排除掉落物/经验球误占格。三种酿造动作在 1.21.1 仍只验证 `VERSION_MISMATCH` 拒绝，1.21.6 酿造与新输入包下乘仍未实测。

2026-11-25：在本机 Minecraft 1.21.1 离线服完成当前工作区全量原生动作/查询探针，**110/110 通过、0 失败、0 跳过**，覆盖 47 个动作 Schema 条目（含 operate 网关）和 14 种查询，证据见 `logs/all-live/2026-11-25T12-27-47-541Z/native.{jsonl,csv}`；全阶段原始汇总见 `logs/all-live/all-current/all-live.{csv,jsonl}`。三种酿造动作在该版本只验证了 `VERSION_MISMATCH` 拒绝，不代表酿造玩法通过；`vehicle_control` 只证明持续发送输入，不证明船的实际路线位移；`dismount` 未验证安全落地。运行仍出现 Mineflayer/protodef 的 `SlotComponent → ArmorTrimMaterial` 非致命 `PartialReadError`，不能据此宣称协议零告警。附魔就绪后若用户所选候选为 0 级，产品返回 `INSUFFICIENT_LEVEL`；测试驱动可重新观察并显式换选，产品不会静默改选。成功回执的 `requiredLevel` 在请求发出前复制，避免 Mineflayer 清窗时把报价对象原位改成 0。

2026-11-26：`container_transfer` 成功后同时核对容器槽与玩家背包的精确增减，再关窗；`transfer` 回执包含维度、坐标、方向和两侧变化。V2 `container_deposited_at_least` 只接受这种双侧对账成功的程序回执，常见维度别名（如 `overworld`）与规范 ID（`minecraft:overworld`）归一化后比较。`register_position` 只要求坐标所在客户端区块已加载，不再应用 32 格限制，但仍不证明可达。当前仍为 **47 种动作（含 operate）/46 种模型操作/14 种查询**；这些修改未改变动作参数 Schema。

2026-11-26：`dig` 在确认客户端方块变化后以 50ms 轮询库存，最长观察 1500ms，发现正向增量即结束；每轮检查取消。返回 `collection:{source:'dig',items}`，`dropsCollected` 仍为 false。该增量只表示观察窗内观测到入包，不证明确切掉落来源。V2 采集验收按目标持久累计 `collect_items` 与 `dig` 的受信任增量，制作收益不进入采集账本。当前仍为 **47 种动作（含 operate）/46 种模型操作/14 种查询**；本次仅改观察时序，未改动作参数 Schema。

2026-11-12：新增 `clear_cursor`（光标占用安全恢复，绝不丢弃）；`craft`/`craft_output` 改为逐批单 repetition 循环，每批前停顿 400ms 稳定服务器 stateId、每批后 `_syncWindow` 对账，光标占用或增量不足即诚实停止（不自动重试/换配方）。当前 **47 种动作（含 operate）/46 种模型操作/14 种查询**。下方日期较早的数量为历史记录。行为边界见 [控制与验收修复](controller-reliability.md)。

2026-12-09：Phase 1 强小脑（`src/movement-policy.ts`）升级寻路物理策略（当前仍为 **47 种动作（含 operate）/46 种模型操作/16 种查询**，Schema 不变）：`configureCerebellumMovements` 启用软覆盖物白名单自动清理（积雪/树叶/草丛/藤蔓/蛛网等，绝不破坏农作物、容器或人工建筑）、原生木门/铜门/栅栏门自动开启与防误关门、避险列表增强（甜浆果丛/细雪/仙人掌/岩浆块等），并在 `navigate` 起步先清缠身软障碍及中止时清理 `stopDigging()`。

2026-12-09：新增局部 3D 方块网格只读查询 `inspect_local_grid`（当前 **47 种动作（含 operate）/46 种模型操作/16 种查询**），返回 Bot 周边多层方块编码与关键状态属性（如 `snow(layers=N)`、`open=false`、`slab type`、`water level`）及可选 `focusPoint` 六邻接方块，用于任何受阻场景下的通用排障。

2026-12-09：新增环境与建筑聚类只读查询 `scan_surroundings`（当前 **46 种动作（含 operate）/45 种模型操作/15 种查询**），`snapshot`（`radius >= 12`）自动附带轻量 `surroundings` 摘要。

2026-11-07：新增 `close_window`，通用右键拒绝已知 GUI 目标，snapshot 增加 window 状态。下方日期较早的数量为历史记录。行为边界见 [控制与验收修复](controller-reliability.md)。

2026-11-05：观测接口增加统一目标引用与实体过滤，动作/查询数量仍为 45/14。`snapshot.entities[]`、`find_blocks.blocks[]` 和范围内 `inspect_block` 返回的 `ref` 可交给模型基本操作；原生接口仍使用坐标/id。`observe_targets` 新增 `blockNames`、`entityNames`、`itemNames`、`entityKinds`，旧 `names` 只过滤方块。

sim-v2-7：底层动作/查询数量不变；新增上层 [持续阶段方案](stage-execution.md)，通过相同执行器连续组合基本操作。其 Schema 单独导出为 stage-plan.schema.json，不是新的原生动作或技能。

2026-11-03：新增 crafting_options（goals、mode、includeDependencies、expandMembers 与需求搜索限制）和 container_memory（items、limit）。当前 45 动作、14 查询。模型 craft/craft_output 的 recipeRef 支持短内容引用；原生 craft 仍使用 64 位引用。容器检查与取放记录持久历史，仍走原有执行器；接口及限制见 [资源知识](resource-knowledge.md)。

当前共有 **48种动作（含 operate）+ 16种查询**。47种原生动作全部提供模型操作入口，operate 在同一个 ActionExecutor 租约内绑定引用并执行。模型目录列出全部47种及版本/能力限制，详见 [完整操作目录](operation-catalog.md)。`actions.query()` 是只读入口，不能向世界写数据。

2026-11-02：模型操作的装备位置、放置面、导航/跟随距离、看向部位、主副手和熔炉取出阈值改为显式必填，原生动作默认值暂留兼容。新增手持物品、掉落物身份/数量观察与本地位置引用；仅模拟验证，见 [V2 运行说明](agent-v2.md)。

所有坐标都位于 Bot 当前维度。方块坐标必须是整数；视角、实体位置和 look_at 目标允许小数。原生写操作仍使用当前版本注册表的具体名称（如 oak_log）。标签和命名空间在下列只读查询与目标检查中按域解析。

| type | 参数 | Mineflayer 接口 | 完成条件 / 语义 |
|---|---|---|---|
| operate | operation | 观测引用复查 → 对应底层动作 | 不自动重试/导航/补材料；详细参数见 [基本操作接口](basic-operations.md) |
| move | controls, durationMs | setControlState / clearControlStates | 按键持续指定时间；不保证移动距离 |
| look | yaw, pitch | look | 转向完成；单位为弧度 |
| look_at | position | lookAt | 转向指定坐标 |
| look_at_entity | entityId, part=head | lookAt | 按当前实体位置和部位高度转向一次；不移动、不持续追踪 |
| navigate | position, range=1 | pathfinder.goto / GoalNear | 到达目标范围；默认禁止寻路挖掘和搭方块。目标在上方且寻路失败时按剩余时间分段上升（搭柱或挖台阶），达到目标高度后再水平寻路；正上方同格目标跳过普通 A*，避免短超时动作把预算耗在寻路思考上。上升前检查上方水、岩浆、下落方块；`terrain` / `pickup` 下允许在沙子、沙砾下方挖掘（按上方会落下的方块数量计入代价，优先选薄的沙墙或绕行；铁砧、滴水石块下方以及紧邻液体的方块仍不挖），`careful` 下保持禁止；正在挖掘时不算无进展，失败返回 `NO_PATH` / `NAV_NO_PROGRESS` / `NAV_SEARCH_TIMEOUT` / `ASCENT_BLOCKED` / `GOAL_NOT_REACHED`，并带 `data.reason`；寻路器一步可走的步都给不出（例如被围住）时返回 `NO_PATH`，上升策略没有条件尝试时沿用原失败码并附 `data.ascent`，只有实际尝试上升并失败才是 `ASCENT_BLOCKED`；正上方或正下方一格且 range<=1 不算到达 |
| follow | entityId, distance=2, durationMs | GoalFollow / 平顺直追 | 跟随时间段结束（最长 120000ms）；返回实际距离，不保证全程保持距离。开阔平地优先直视连续追随，地形复杂或有高差自动切回寻路；玩家停止且进入跟停距离后停下，玩家继续移动或拉开距离立即恢复；持续被高于自身的目标阻挡时尝试搭柱上升 |
| dig | position | dig / stopDigging + 可取消库存观察窗 | 单方块客户端状态变化；另报最长 1500ms 内正向库存增量，不声称确切掉落来源或 dropsCollected |
| place | reference, face, half?, sneak?, lookYaw?, lookPitch? | placeBlock / _genericPlace | 在参考方块相邻面放置手持物品（可选上下半格 `half`、潜行 `sneak` 与精确朝向 `lookYaw`/`lookPitch`）；检查目标位置变化 |
| equip | item, destination=hand | equip | 装备操作完成 |
| unequip | destination | unequip | 卸下装备操作完成 |
| select_slot | slot | setQuickBarSlot | 选择快捷栏 0–8 槽 |
| use_item | durationMs, offHand=false | activateItem / deactivateItem | 使用指定手中的物品一段时间；效果未确认 |
| consume | 无 | consume | 食用/饮用 Promise 完成；需要先装备 |
| activate_block | position | activateBlock | 非窗口交互；已知 GUI 目标用专用动作，其他效果需上层判断 |
| activate_entity | entityId | activateEntity | 非窗口交互；已知 GUI 目标用专用动作，其他效果需上层判断 |
| close_window | 无 | closeWindow | 同一执行租约内关闭当前窗口，确认客户端窗口已消失；无窗口时幂等返回 |
| clear_cursor | 无 | clickWindow / _syncWindow | 光标持有物品时安全放回背包空位或同名可合并堆叠，绝不丢弃；无空位且无可合并堆叠报 INVENTORY_FULL；空光标幂等返回；有窗口先要求 close_window |
| attack_once | entityId | attack | 发出一次攻击；不保证伤害或击杀 |
| engage_entity | entityId, durationMs=12000, retreatHealth=6, allowShield=true, allowEat=true, allowPlayerTarget=false, playerSweepGuardDistance=2 | CombatEngine（自动换甲/盾/最优武器 + 1.9+ 冷却挥刀 + 苦力怕拉距 + 举盾 + 安全走位 + 低血撤退吃食 + 前方岩浆急停） | 在同一租约内完成有界近战交战；退出必定降盾清键；诚实返回 target_gone / retreated_low_health / timeout 及动作统计 |
| craft | item, repetitions, table?, recipeRef? | 指定配方或 recipesFor / 单批 craft 循环 / 背包对账 | 逐批单 repetition 合成，每批前停顿稳定服务器、每批后对账；光标占用或增量不足即诚实停止，不自动重试/换配方 |
| toss | item, count | toss | 背包减少指定数量；不保证指定玩家收到 |
| container_transfer | position, direction, item, count | openContainer / deposit / withdraw / close | 单次转移后同时核对容器与背包的精确增减并关窗；返回双侧变化回执 |
| wait | durationMs | 可取消计时器 | 等待结束 |

控制键：forward / back / left / right / jump / sprint / sneak；相反方向不能同时指定。
装备位置：hand / off-hand / head / torso / legs / feet。
放置面：up / down / north(-Z) / south(+Z) / east(+X) / west(-X)。
转移方向：deposit（存入）或 withdraw（取出）。普通容器类型以 Mineflayer openContainer 支持范围为准；熔炉、交易、附魔等使用下面的专用动作。

持续时间 1–120000 ms。默认超时为 30000 ms；持续动作默认 durationMs+5000；调用方可在 execute 第二个参数中指定 1–300000 ms 的 timeoutMs。

## 新增动作与精确边界

### 看向玩家或实体：look_at_entity

```json
{"type":"look_at_entity","entityId":42}
{"type":"look_at_entity","entityId":42,"part":"body"}
{"type":"look_at_entity","entityId":42,"part":"legs"}
{"type":"look_at_entity","entityId":42,"part":"feet"}
```

从observe的entities中找到目标id，替换示例42。默认part=head。执行时读取目标最新位置，调用一次lookAt；不启动导航，也不在完成后追踪。返回targetPosition、heightOffset和heightSource便于核对实际瞄准点。

玩家站立时，头部偏移约1.62，身体按身高的60%（约1.08），腿按35%（约0.63），脚为0。通过版本注册表的pose字段定位姿态元数据：潜行采用1.5高度、1.27头部偏移；游泳/爬行/滑翔等低姿态采用0.6高度、0.4头部偏移，身体与腿相应降低。未知或未支持的明确玩家姿态返回UNSUPPORTED_POSE，不继续沿用站立头高；feet仍可用。没有姿态元数据时使用实体当前高度/眼高，缺少玩家高度时回退为站立估计。

这是按高度定义的近似瞄准点，不是模型骨骼定位；尤其横躺姿态和其他生物的头部，不保证精确解剖位置。普通实体优先使用当前高度，缺失时尝试注册表高度；无法确定则返回UNKNOWN_ENTITY_HEIGHT。目标缺失、无效或超出感知范围会失败。基本玩家/实体朝向已在本机 1.21.1 实机验证；未支持的明确姿态仍返回 UNSUPPORTED_POSE。

### 其他扩展动作

|type|主要参数|原生调用/机制|成功代表什么|
|---|---|---|---|
|wait_ticks|ticks|physicsTick事件|经过指定客户端物理刻|
|move_ticks|controls, ticks|setControlState + physicsTick|持续输入结束，退出清除按键|
|use_item_ticks|ticks, offHand=false|activateItem / deactivateItem|持用刻数结束，不保证射击命中或格挡|
|wait_until|condition|公开事件 + 局部验证|条件曾被观测为true；未知条件继续等，超时退出|
|place_entity|reference, face|placeEntity + 独立实体生成观测|返回唯一的新实体观测；支持 Mineflayer 已实现的船、竹筏、刷怪蛋、盔甲架和末影水晶，不包含驾驶|
|activate_entity_at|entityId, offset|activateEntityAt|发出主手定点交互；offset先转成世界坐标|
|craft_output|item, outputCount, table?, recipeRef?|指定配方或 recipesFor / craft / 背包对账|向上取整到完整批次，验收该批次产量|
|container_inspect|position|openContainer / close|读取当前合法窗口的容器区，随后关窗|
|inventory_move|source, destinationSlot|moveSlotItem|整堆移到另一个空背包槽；校验游标与目标指纹|
|furnace_inspect|position|openFurnace|读取输入、燃料、输出与当前进度；null表示尚未知|
|furnace_put|position, slot, item, count|putInput / putFuel|背包减少对应数量；装料不等于冶炼完成|
|furnace_take|position, slot, expectedItem, minCount=1|update/updateSlot + takeInput/Fuel/Output|等到目标数量后取走整堆并核验增量|
|brewing_inspect|position|openBlock|只在1.21.6、已识别酿造窗口读5个槽；进度/燃料余量unknown|
|brewing_put|position, source, destinationSlot|moveSlotItem|整堆装入指定空槽；不保证药水配方合法或完成|
|brewing_take|position, slot, fingerprint|putAway|取走指定指纹的整堆；组件或数量已变化就拒绝|
|trade_inspect|entityId|openVillager / trades|读最新报价、价格、第二输入、产物组件和报价指纹|
|trade|entityId, offerFingerprint, repetitions|重新开窗匹配报价 → bot.trade|报价仍有效、材料足够、准确产物增量符合预期|
|enchant|position, target, choice, maxLevelCost|openEnchantmentTable / putTargetItem / putLapis / enchant / takeTargetItem|取回具有实际附魔的物品；不保证抽到指定附魔|
|anvil|position, target, second?, rename?, maxLevelCost|openAnvil / combine或rename|观测产物并核对耐久/附魔/名称；现代组件完全保真仍未实测|
|fish_once|无|fish|完成一次原生咬钩/收竿周期，不保证渔获进入背包|
|mount|entityId|mount + 乘坐关系事件|乘坐普通船/竹筏；不证明处于驾驶席|
|vehicle_control|left, forward, ticks|乘坐期 50ms 可取消轮询 + moveVehicle|普通船/竹筏持续发送水平输入；证据为 client_vehicle_input_duration，不证明实际位移或沿路径到达|
|dismount|无|持续 steer_vehicle 潜行位 + set_passengers 对账|1.21.1 旧输入分支观测到乘坐关系解除；safeLandingConfirmed=false；newPlayerInputPacket 分支明确 UNSUPPORTED|
|say|message|chat|发送自然语言；过滤基础命令/工具JSON/代码，不证明玩家收到|

`ticks`范围1–2400。客户端物理刻不是服务器权威刻；`wait_ticks` / `move_ticks` / `use_item_ticks` 不改成固定墙钟计数。`vehicle_control` 因 Mineflayer 乘坐期间停止玩家物理循环，改按 50ms 轮询持续发送水平输入并在完成或取消时归零。长动作请显式给出timeoutMs；默认30秒仍有效。非持续动作的等待都受墙钟超时约束，事件监听会在结束/取消时删除。

`source` / `target` / `second` 是 `{slot, fingerprint}`，slot只接受9–44（主背包与快捷栏），fingerprint从snapshot的inventory取得。它包含数量、名称、耐久、附魔、原始NBT和组件；物品改变后应重新观察。打开GUI后会把自己的背包槽转换到窗口inventoryStart，不能把背包slot直接当窗口slot。此精简引用尚不是CoCraftBench规范的session+revision引用。

酿造窗口限定1.21.6：0–2为瓶子、3为材料、4为烈焰粉，布局不符立即停止。当前只提供槽位操作；没有`openBrewingStand`、配方自动推导、药水效果语义解码或自动等待酿造完成。需通过`brewing_inspect`读回真实组件后决定何时取出。

熔炉`slot`在装入时为input/fuel，取出时为input/fuel/output。`minCount`是等待阈值而不是精确取出量，原生take方法取走整堆；已有输出也可能被取走，不能据此证明本次加工来源。燃料可用性/配方选择由技能层负责。

交易不接受固定tradeIndex。先取报价指纹，再重新开窗按完整价格及物品信息查找；价格变化返回STALE_OFFER；同时检查第二输入与剩余次数。只支持普通villager，不外推wandering_trader。材料与产物对账保留真实组件和NBT，仅将null与空数组等等价空组件表示归一化，避免1.21.1不同窗口表示导致误报材料不足。

`place_entity`在原生等待函数因无关实体生成提前丢失监听时，会独立记录目标附近的新实体；只有唯一且类型匹配时才接受，多个候选返回ENTITY_PLACEMENT_AMBIGUOUS，没有候选仍保留原生错误。

附魔choice为0/1/2，`maxLevelCost` 约束青金石数量预算（至少1/2/3），与服务器显示的选项等级门槛不同。先等待三个候选就绪（`level >= 0`），再检查用户所选选项为正等级且当前经验达到其显示门槛；合法就绪但选中0级候选返回INSUFFICIENT_LEVEL，不静默改选。现代物品组件的附魔以`enchants.enchantments`对象或旧数组形式读取。铁砧依据已安装Item.anvil估算费用；原生combine可能调整输入顺序；同类物品存在原生NBT匹配歧义时返回AMBIGUOUS_NATIVE_ITEM。失败/取消时投入的物品可能已经移动或消耗，应重新观察。

钓鱼没有原生公共cancel API。取消会尝试收竿，原生Promise未结束前仍占租约；无法结束时需要重建连接。船操作没有自动安全落脚或快乐恶魂飞行能力；1.21.6的dismount分支已发现语义未验证，主动拒绝执行。

## 只读查询

`sim-v4-0` 的 `find_blocks`、`observe_targets` 名称过滤、`verify` 的库存与方块条件以及目标检查支持短名、`minecraft:` 前缀、模组 `namespace:id` 和对应域的 `#tag`。例如 `#logs` 与 `#minecraft:logs` 等价，`#c:ingots/iron` 用于物品，`#farmersdelight:heat_sources` 用于方块。仅搜索当前客户端已加载且能识别的成员。

`compile_task_dag` 只读返回完整 `data.dag` 与紧凑 `data.frontier`。模型预览只携带前沿，写入目标需使用 `plan_progress.taskDag.compileFor` 或提交完整图。更新时可用 `taskDag.patch`。规划、历史箱子记录和节点状态都不能独立证明任务成功，最终仍要复查目标条件。

|type|参数|结果|
|---|---|---|
|register_position|position（整数坐标）|坐标所在客户端区块已加载即可登记的短期引用，用于导航/看向；不应用 32 格距离限制，不证明可达，不可作为方块操作目标|
|observe_targets|names/blockNames/entityNames/itemNames/entityKinds 均默认[]；radius=8, limit=8, placements=false, entities=false|names/blockNames 只查方块；itemNames 查掉落物内容；entityKinds 为 player/item/mob/other。实体过滤自动开启实体观测；返回 targets[].ref，执行前复查|
|observe_inventory|offset=0, limit=8|分页背包摘要、物品 itemRef 与空槽 destinationRef；执行时检查物品/空槽是否改变|
|operation_schema|types（1–4个）|查询指定模型操作的精确 Schema；只读，不产生动作|
|snapshot|radius=16，最大32|会话ID、客户端刻、位置/速度、血饥饿/氧气/经验、装备、背包指纹；最近最多64个实体，含 ref/entityKind/droppedItem；entitiesTruncated 标示截断；radius>=12 且有已加载区块时附带轻量 `surroundings` 摘要|
|scan_surroundings|radius=16(4-32), verticalDown=5(1-16), verticalUp=12(2-24), maxStructures=6(1-12), focus='all'\|'structures'\|'terrain'|对已加载区块进行不限材质的人工结构空间聚类与地表地形摘要：返回 `structures[]`（方位、距离、尺寸、边界、`kindHint`、主要材质、门与工作/储物设施、`nearestPoint`）、`standaloneFacilities[]` 与 `terrain`（地表、树木、露头矿石、水/岩浆）|
|inspect_local_grid|center?, radius=3(1-6), yDown=2(1-4), yUp=2(1-4), focusPoint?|读取以中心格（默认脚下）为基准的多层 3D ASCII 方块网格、图标图例、主要方块属性（如 `snow(layers=N)`、`open=false`、`slab type`、`water level`）与样本坐标（最多12类），可选返回 `focusPoint` 六邻接方块状态|
|inspect_block|position|已加载方块及properties、ref；未加载或超出32格为unknown，不提供可操作引用|
|find_blocks|names, radius=16, limit=32, exposedOnly=false|在已加载感知区域查找（可选仅筛裸露面方块），blocks[] 带可执行 ref；不意味着全世界不存在其他目标|
|recipes|item, table?|当前材料可用的配方、每次产量和消耗；不自动补齐资源|
|recipe_lookup|item, offset=0, limit=8|理论合成配方、来源/版本、稳定引用和分页；不检查材料或设施|
|recipe_evaluate|item, recipeRef, count, facilities=[]|指定配方整批材料与设施假设的可行性；不证明设施存在|
|requirements_expand|goals, mode=total, facilities=[], maxDepth=8, maxNodes=128, maxAlternatives=6, recipeRefs?|递归材料依赖、批次/余量/缺料与搜索边界；只返回候选，不执行|
|compile_task_dag|target（物品或标签），count=1（1–2304），maxDepth=6（1–10），maxNodes=40（4–80）|根据配方、当前背包、同维度历史容器及附近工作站编译 AND/OR 依赖图，无世界写入|
|crafting_options|item, table?, mode=total, includeDependencies=true, expandMembers=false, maxDepth?, maxNodes?|按当前背包与设施合并配方/材料需求，给出可制作数量和缺料；只读，不代表设施真实存在|
|container_memory|items?, limit?|读取本世界已记录的容器历史；历史可能过期，执行前必须重新检查|
|verify|condition|value为true / false / "unknown"，附客户端证据|

condition支持inventory_at_least、block_is（可比较properties）、dimension_is、entity_near、health_at_least。实体消失不等于死亡，未加载方块不等于空气；未解码property为unknown。公开感知半径不是射线遮挡过滤；若评测进一步限制视线，需在适配层增加过滤。

知识查询、recipeRef 的来源/版本校验、整批材料预检、制作对账与失败部分效果见 [配方知识与精确制作](recipe-knowledge.md)。旧 recipes 语义不变；本地理论规则不代表当前服务器自定义规则。1.21.1 支持路径已按上方全量探针记录；1.21.6 专属酿造、新输入包下乘及未覆盖的复杂组件/自定义服务器规则不能据此视为实机验收。

`dimension_is.dimension`使用Mineflayer当前game.dimension原值，例如overworld/the_nether；物品名称也使用短名。这与CoCraftBench对外minecraft命名空间格式不同。

```typescript
const check = actions.query({type:'verify',condition:{kind:'inventory_at_least',item:'iron_ingot',count:16}});
const found = actions.query({type:'find_blocks',names:['oak_log'],radius:16,limit:8});
const result = await actions.execute({type:'use_item_ticks',offHand:true,ticks:40},{timeoutMs:5000});
```

## 保护与验证边界

attack_once、engage_entity 与 combat_engage(mode=target) 允许在玩家发出指令或主动近距离交互时直接攻击目标。此保护不等同于完整战斗安全：弓弩、爆炸、环境破坏和保护区域还需要上层策略。say是基础语法过滤，不应把未经处理的模型工具回显交给聊天。

所有动作成功均为本地定义的后置条件成立。客户端E1证据不能证明服务器最终判分、掉落来源、暴击归因、击杀、精确格挡、宝库奖励归属或整题完成。本项目没有读取隐藏fixture或服务器完整世界。

## 示例

```json
{"type":"equip","item":"iron_pickaxe","destination":"hand"}
{"type":"dig","position":{"x":10,"y":64,"z":20}}
{"type":"place","reference":{"x":10,"y":63,"z":20},"face":"up"}
{"type":"craft","item":"oak_planks","repetitions":4}
{"type":"container_transfer","position":{"x":8,"y":64,"z":20},"direction":"deposit","item":"oak_log","count":16}
```

注意：4 次原木→木板配方通常产生 16 个木板，repetitions 是配方次数，不是产物数量。容器、方块操作不会自动导航或自动寻找工具；先调用对应前置动作。交互距离预检为方块 4.5 格、实体 3 格，服务器仍可能因遮挡、权限或版本规则拒绝请求。

## 复用规则

1. 由任务执行器持有同一个 MinecraftActions 实例。
2. 每一步检查 ActionResult.status；失败、取消或超时后不要继续后续步骤。
3. stop 不经过大模型或普通任务队列，直接调用动作控制器。
4. busy 返回给上层调度器处理；底层不隐藏排队、重试或目标选择。
5. “采集16个原木”“把物品交给某玩家”等是组合技能，需要额外验证库存增量、拾取者和交付结果。

## V4.1 农夫乐事会话技能

这两项技能沿用 L0 执行器，不增加原版 action 或 operate 枚举。参数见 [独立技能 Schema](farmers-delight-skills.schema.json)。通过 `new CompanionRuntime(bot, { modBridge: { url: 'ws://127.0.0.1:4319' } })`、注入 ModBridgeClient 或设置 `SIM_MOD_BRIDGE_URL` 启用。可等待 `runtime.ready`，握手和快照均确认 farmersdelight 后才向该会话注册。未配置桥接时不尝试连接。

| 技能 | 输入 | 验收 |
| --- | --- | --- |
| fd_cut_board | input 为物品或标签，count 为加工次数 1–16，可选 boardPosition、searchRadius | 放料核对板上物品和库存减少，持合规工具加工后核对清板与实际产物。spawnedDrops 单列，不作为入包证据 |
| fd_cook_pot | output 为物品 ID，count 为目标成品数 1–8，可选 potPosition、searchRadius | 按整批向上取整。检查热源或一层导热块，按配方分配 input 与 catalyst，仅从可取 output 拿成品，核对玩家槽净增量并在 finally 关窗 |

两项 count 默认 1，搜索半径默认 6，范围 1–32。方块必须可观测，交互仍受服务端距离和权限限制。失败或取消后应先检查方块、窗口及库存，不自动重放。

厨锅清理与业务动作共用一份租约。清理时每次 RPC 独立限时 1.5 秒，先核对光标与原槽，必要时将物品归还到空玩家槽。原版 SIM-Bridge v1 的开锅响应可不带窗口 ID，首次检查失败时重新读取当前厨锅窗口，必要时使用 Mineflayer 观测到的厨锅 ID。若连接已断开或无法获得可靠 ID，不能确认关窗，不猜测窗口编号。写请求发出后取消或超时仍等待回包，3 秒未返回则断开桥接，写入结果仍须对账。

厨锅关闭后，支持主动刷新的 SIM-Bridge 会发送玩家窗口全量数据。若旧桥接下客户端尚未观察到足量成品，伙伴在同一租约内调用 Mineflayer 的窗口同步接口并复核数量。同步失败需先对账，不重做菜品。

农夫乐事整盘烤鸡 `farmersdelight:roast_chicken_block` 使用工作台。获准从箱子取料时可用 `fetch_items`，再由 `craft_item` 合成。容器历史记录未命中不能证明实箱为空。`deliver_to_player` 接近玩家、调整朝向后丢出，按自身背包净减少量出具回执，保留 `recipientConfirmed: false`。实机探针另行读取测试玩家的服务端库存。

官方译名“牛肉炖”另接受“炖牛肉”作为核验别名。

重新提取时运行 `node scripts/extract-modpack-data.mjs --jar "<Jar 路径>" --mod farmersdelight --out src/modding/packs/data/farmers-delight-1.21.1.json`，再运行 `pnpm build`。提取器读取普通 ZIP/Jar 的存储和 deflate 条目，保留未支持配方的 skipped 清单。静态数据不推断其他模组或服务器动态配方。
