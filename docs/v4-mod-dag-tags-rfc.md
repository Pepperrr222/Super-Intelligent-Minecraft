# SIM V4 架构设计：模组就绪认知与执行引擎（通用标签 + AND/OR 任务依赖树 DAG + 桥接适配）（`sim-v4-0`）

> **状态**：已实施并通过离线 + 真实原版 1.21.1 实机验收（2026-12-27，独立分支 `feat/sim-v4-mod-dag-tags`，原 V3.5 完整保留于 `feat/sim-actions-ts` 与标签 `sim-v3.5-verified`；671/671 离线单测 + 3/3 V4 实机探针 + 4/4 V3.5 回归探针全绿；Java 端 `SIM-Bridge` 与真实模组服联调为下一阶段，详见 [PROJECT_STATUS.md](../PROJECT_STATUS.md)）。
> **不变量（零妥协）**：100% 保留 L0 单一 `ActionExecutor` 写租约、取消感知、`pendingBatch` 写前持久意图、程序实证验收（`checks`）、L1 零 LLM `SurvivalReflex`、`FactLedger` 事实门禁与 V3.5 言行同帧/共享视线/轻纠偏；原版 1.21.1 与全部旧存档、旧测试零回归。

---

## 1. 为什么要做这次架构升级

加入 Minecraft 模组（如农夫乐事、机械动力、铁箱子、暮色森林、AE2 等）后，系统面临 4 个结构性瓶颈：

1. **线性里程碑撑不住多分支深度依赖**：模组配方动辄 4–6 层嵌套且带多替代路线（例如“厨锅炖菜”需要 `厨锅 AND 热源 AND 食材`，其中热源可以是 `营火 OR 岩浆块 OR 炉灶`，铁锭可以 `箱子现取 OR 挖矿烧炼`）。线性 `milestones` 遇到某条路受阻时容易整条卡死，也不支持自动剪枝与兄弟分支切换。
2. **硬编码具体物品名与去命名空间假设**：原版假设“物品都是不带前缀的短名”、只有 `#logs`/`#planks` 两个硬编码标签；而模组广泛使用 `namespace:id`（如 `farmersdelight:cooking_pot`）与 1.21.1 通用标签（`#minecraft:*`、`#c:*`、`#<mod>:*`）。
3. **单一 3×3 工作台配方假设**：`BotRecipeProvider` 仅支持 `crafting` + `inventory | crafting_table`，无法描述厨锅、切菜板、动力搅拌、烧炼、带催化剂/工具/热源条件的模组工作站配方。
4. **Mineflayer 协议天花板与硬编码知识**：原版 `minecraft-data` 无法解析真正改协议的 Fabric/NeoForge 模组，且食物表、敌对生物表、挖掘工具映射都写死在原版常量里。

---

## 2. 四大核心支柱设计

### Pillar 1：通用命名空间与标签注册表（`src/modding/resource-id.ts`、`src/modding/tag-registry.ts`）

- **规范资源标识（Namespace-Safe，100% 兼容原版短名）**：
  - `canonicalResourceId('oak_log')` → `'minecraft:oak_log'`；
  - `canonicalResourceId('farmersdelight:tomato')` → `'farmersdelight:tomato'`；
  - `shortResourceId('minecraft:oak_log')` → `'oak_log'`，`shortResourceId('farmersdelight:tomato')` → `'farmersdelight:tomato'`；
  - `isTagSpec('#c:ingots/iron')` → `true`；`canonicalTagId('#logs')` → `'#minecraft:logs'`（自动兼容旧短别名 `#logs`/`#planks`/`#wool`/`#coals`）。
- **统一 `TagRegistry`（Item / Block / Entity / Station 标签 + 动态元数据）**：
  - 内置 1.21.1 原版与 Fabric/NeoForge 通用标签（`#minecraft:logs`、`#minecraft:planks`、`#minecraft:coals`、`#minecraft:wool`、`#minecraft:stone_crafting_materials`、`#minecraft:stone_tool_materials`、`#minecraft:pickaxes`、`#minecraft:axes`、`#minecraft:shovels`、`#minecraft:swords`、`#minecraft:mineable/pickaxe|axe|shovel`、`#c:ingots/iron|copper|gold`、`#c:ores/*`、`#c:foods`、`#c:foods/raw_meat|cooked_meat|vegetables`、`#c:tools/knives`、`#c:chests`、`#c:barrels` 等）。
  - 支持运行时通过 `hydrateFromSnapshot(snapshot)` 动态合并服务器/桥接 Mod 下发的：
    - 物品/方块/实体标签增量；
    - 物品动态元数据（中文/本地化名、`FoodProperties` 饱食度/饱和度、是否不可自动入箱工具）；
    - 方块动态元数据（硬度、所需工具标签、是否容器/工作站/热源）；
    - 实体动态元数据（`hostile` / `boss` / `passive` / `ranged`）。
- **全链路 Tag-First 接入**：
  - `goal-verification.ts`：`matchesItemSpec` / `matchesBlockSpec` 接入 `TagRegistry`，所有 `GoalCheck`（`inventory_at_least`、`inventory_at_most`、`collected_at_least`、`crafted_at_least`、`smelted_at_least`、`delivered_to_player`、`container_deposited_at_least`、`equipment_is`、`block_is`、`block_nearby`）原生支持 `#tag` 与 `namespace:id`；
  - `observation.ts` / `actions.ts`：`find_blocks` / `observe_targets` / `verify` 自动展开 `#tag`；
  - `mc-knowledge.ts` & `survival.ts`：动态消费 `FoodProperties` 与实体敌对属性，不再局限于原版静态名单。

---

### Pillar 2：多工作站、标签感知通用配方图谱（`src/modding/recipe-graph.ts`）

- 保留 `BotRecipeProvider` 零破坏，新增泛化类型 `UniversalRecipe` 与 `CompositeRecipeProvider`：
  - `recipeType`：`minecraft:crafting` | `minecraft:smelting` | `minecraft:smoking` | `minecraft:blasting` | `farmersdelight:cooking` | `farmersdelight:cutting` | `create:mixing` | 任意 `namespace:type`；
  - `station`：`{ kind: 'inventory' | 'block_gui' | 'world_interact' | 'multiblock'; blockSpec: string; requiresHeatSource?: string; toolSpec?: string; }`（所有 spec 均为 tag-first，如 `requiresHeatSource: '#farmersdelight:heat_sources'`、`toolSpec: '#c:tools/knives'`）；
  - `ingredients`：`Array<{ spec: string; count: number; consumed?: boolean; kind?: 'item' | 'fluid' | 'energy' }>`（支持 `#tag` 与具体 `namespace:id`）；
  - `outputs`：`Array<{ item: string; count: number; chance?: number }>`；
  - `source`：`'mineflayer_local_registry' | 'mod_bridge_recipe_manager' | 'modpack_plugin'`。
- `CompositeRecipeProvider` 统一聚合：原版 `BotRecipeProvider` + 桥接下发的 `RecipeManager` 配方 + 已激活 `ModPackPlugin` 配方，支持按具体物品或 `#tag` 反查所有生产配方，生成确定性内容寻址 `recipeRef`。

---

### Pillar 3：真 AND/OR 任务依赖树 DAG 引擎（`src/planning/task-dag.ts` + `src/long-horizon.ts` + `src/agent-contract.ts`）

以 **AND/OR 任务依赖 DAG** 替代纯线性步骤，同时 100% 兼容旧 `milestones`：

- **节点模型 `TaskDagNode`**：
  - `id`、`title`、`kind`（`'goal' | 'acquire' | 'craft' | 'process' | 'station' | 'build' | 'interact' | 'explore' | 'deliver' | 'verify'`）；
  - `combinator`: `'and' | 'or'`（默认 `'and'`）：
    - **`and` 节点**：全部 `dependsOn` 子节点完成后本节点进入 `ready`；
    - **`or` 节点**：任一 `dependsOn` 分支完成即满足本节点并自动将未启动兄弟分支标为 `pruned`；若当前活跃分支 `blocked`，父节点不崩溃，自动激活下一条可行兄弟分支（**OR 自动故障切换**）！
  - `dependsOn: string[]`（强校验无环：写前执行拓扑/DFS 判环，拒绝环依赖）；
  - `resourceSpec?: string`（Tag-first，如 `#c:ingots/iron`、`#minecraft:planks`）、`targetCount?: number`、`stationSpec?: string`、`recipeRef?: string`；
  - `checks?: GoalCheck[]`（Tag-aware 程序实证检查）；
  - `status`: `'pending' | 'ready' | 'active' | 'done' | 'blocked' | 'skipped' | 'pruned'`；
  - `priority?: number`、`attempts: number`、`maxAttempts?: number`、`failureReason?: string`。
- **三大确定性算法（0 LLM 调用、`<5ms`）**：
  1. **`compileRecipeDag(targetSpec, count, env)`**：
     - 根据 `CompositeRecipeProvider` + `TagRegistry` + 当前背包 + `containerMemory` + 已知附近站点，确定性展开多层 AND/OR 依赖树（有深度/节点/分支有界上限，内置环检测防 `iron_block ↔ iron_ingot` 死循环）；
     - 若已知箱子存有匹配 `resourceSpec`（含 `#tag`）的物品，自动在对应 `acquire` 节点下生成 **OR 分支**：`从已知箱子取出` vs `采集/合成制作`；
     - 若配方需要工作站（如工作台、熔炉、厨锅）及热源（如 `#farmersdelight:heat_sources`），自动挂载 `station` 依赖子树。
  2. **`reconcileTaskDag(dag, state)`**：
     - 自动评估节点 `checks` 与实时库存/回执；
     - 自底向上传播 `done` / `pruned` / `blocked` / `ready`，并选出优先级最高的可执行前沿节点为 `active`；
     - 与 `goal.milestones` 保持单向/双向兼容投影，旧代码与旧存档无缝读取。
  3. **`projectDagFrontier(dag, maxBytes = 900)`**：
     - 向 `goal_step` 上下文仅投影**紧凑可执行前沿**（`active` 节点、最多 4 个 `ready` 叶子节点、关键路径进度计数、最近 `blocked→fallback` 切换提示），即便 25+ 节点的深层模组配方树也不膨胀上下文，守住 V3 ~85% 瘦身红线！
- **模型接口**：
  - 新增只读查询 `query.type = 'compile_task_dag'`（输入 `{ target: string, count?: number, maxDepth?: number, maxNodes?: number }`，返回编译好的 AND/OR 依赖树与可执行前沿）；
  - `plan_progress` 扩展可选字段 `taskDag`（支持完整声明或增量 `upsertNodes` / `markStatus` / `compileFor`），模型既可一键调用确定性编译器，也可手工微调依赖树。

---

### Pillar 4：模组桥接协议、通用 Mod GUI 与 ModPack 插件体系（`src/modding/bridge-protocol.ts`、`src/modding/modpack-plugin.ts`、`src/modding/packs/farmers-delight.ts`）

- **薄桥接协议（`SIM-Bridge Protocol v1`，JSON-RPC 2.0 over WebSocket）**：
  - 定义 `ModBridgeTransport` / `ModBridgeClient`（支持真实 WebSocket 与确定性内存桩 `InMemoryModBridge`，便于无真实模组服时全链路自动测试）：
    - `bridge.handshake` & `registry.snapshot`：下发已加载 `modIds`、标签集、物品/方块/实体元数据与全量 `RecipeManager`；
    - `window.inspect` & `window.click` & `window.close`：通用模组容器自省（返回窗口标题、菜单类型与各槽位语义 `input | fuel | output | catalyst | player | unknown` 及可放标签 `acceptedTags`），不再写死箱子/熔炉槽位号；
    - `world.interact_face`：标准化世界内手持物品对指定方块面右键/潜行右键，返回方块状态变化、掉落物与背包差分。
- **零闲置开销 `ModPackPlugin` 体系 + 标杆插件 `farmers_delight`**：
  - `ModPackRegistry` 按服务器 `loadedMods` 列表按需激活插件；原版服加载 0 个模组插件、**0 Token 额外消耗**。
  - 标杆插件 `src/modding/packs/farmers-delight.ts`：完整提供 1.21.1 农夫乐事标签（`#farmersdelight:heat_sources`、`#c:tools/knives`、`#c:crops/tomato`、`#c:crops/onion`、`#c:foods/vegetables`）、厨锅/切菜板工作站配方、热源前置规则与 `<350 B` 玩法提示，作为未来 Create / AE2 / Twilight Forest 插件的标准模板。
- **人机带教模组沉淀钩子**：
  - `companionMemory` 的 `lessons` / `learnedSkills` 支持按当前 `loadedMods` 关联标签过滤与检索，玩家通过 V3.5 共享视线现场教会的模组机器操作，在对应模组加载时自动浮现。

---

## 3. 验收标准

1. **版本隔离**：原已验收 SIM V3.5（`sim-v3-2`）完整保存在 `feat/sim-actions-ts` 与标签 `sim-v3.5-verified`，V4 开发在独立分支 `feat/sim-v4-mod-dag-tags`。
2. **离线自动化验证**：
   - `pnpm schema`、`pnpm prompts:export`、`pnpm build`、`pnpm test` 全部通过（保留原 625 项零回归 + 新增 V4 全量专项单测：TagRegistry & Namespace、UniversalRecipeGraph、AND/OR TaskDag 编译/判环/OR 切换/剪枝/前沿投影、ModBridge 协议与通用 GUI、农夫乐事多层模组 DAG 端到端模拟）；
   - `sim-v4-0` 系统提示词保持 V3 瘦身红线（`player_message` ≤ 11.5 KB、`goal_step` ≤ 13.5 KB）。
3. **跨 Agent 独立评审**：独立评审 V4 全部代码、契约、DAG 健壮性、Tag 匹配边界、单写者租约与提示词。
4. **真服 1.21.1 + 真实 DeepSeek 端到端验证**：
   - 新增 [scripts/probe-v4-dag-tags-live.mjs](../scripts/probe-v4-dag-tags-live.mjs) 实机验证：① 通用标签目标与验收（`#minecraft:logs` / `#minecraft:planks` / `#minecraft:coals`）；② 复杂多层级任务依赖树（含已知箱子 OR 分支 / 现挖合成 AND 分支、工具制作 + 工作站 + 终产物验收）；③ V4 上下文瘦身不反弹；
   - 同步复跑 V3.5 实机回归（`E1–E4`）确认零退化。
