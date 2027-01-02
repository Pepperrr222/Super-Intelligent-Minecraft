# SIM 项目进度

## 2027-01-01 · V6.6 Phase 2.5 服务端实测和部署

- [隔离探针报告](logs/v66-live/1798793580877.json) 记录了 Minecraft 1.21.1、NeoForge 21.1.262 的真实目录和方块读数。服务端目录与四个 JAR 合并后有 3,073 个物品、940 个标签、5,914 条配方和 78 个机器条目。重新启动同一探针服后，目录摘要仍为 `1d3db606…d882148f`。独立存档 `sim-p25-isolated` 已保存停服。
- 三个目标均由真实规划器返回 `OPTIMAL / PASS`，分别为精密构件 4 件（按概率期望）、氯化氢 1,000（分离水与盐水，允许储能）、牛肉炖菜 4 份。均允许丢弃副产物，只验证规划和计算复核，未实际生产收货。无储能氯化氢尝试超过 90 秒，后续为每次原生 MILP 调用设置 30 秒上限，超限返回 HTTP 408。另用两条虚构的 `thermal_lab` 配方调用真实模型，驱动通过验证，4 个核心的计划消耗铁锭、红石各 16。
- 实测风机 60 J/t，灌注机速度升级 4、能量升级 2。水车及辊压机在同一动能网，均为 −8 RPM，水车容量 256 SU。移除水源后读数和规划器余量均为零。分别向两个快照提交各自子网，未测带载净余量。探针客户端有一条 `world_particles` 包长度告警。
- [主服报告](logs/phase25-20270101/main.json) 记录 14 个已加载模组。桥接 JAR 已备份并更新主服和 PrismLauncher 的 `1.21.1-FD-SIM` 客户端。伙伴本地诊断 4318 HTTP 200，同一进程已连接 Minecraft 25565 和桥接 4319。规划器 4325 自动入库 1,933 个物品、3,219 条配方。另合并三个主服 JAR 后为 2,060 个物品、3,873 条配方，中文检索命中冶金灌注机。J 快照 `main-p25` 编译 2,552 个模式，801 条提示中有 726 条缺规则、62 条标签未解析、12 条总线不符和 1 条资源推断汇总。服务端目录本身的 `dataGaps` 为空。
- 针对 JEI 的 JDK Stream 调用改用公开接口，空目录不覆盖旧文件。已验证本地接口签名与 Java 测试，尚未在游戏内执行客户端命令。本轮为接手复核，未另做独立盲审。
- `pnpm build`、`pnpm schema`、`pnpm test`（791/791）、Gradle 离线 `protocolTest build`、规划器 `python -m unittest discover -s tests`（95/95）通过。未修改模型提示词或动作参数。SQLite 主库快速检查通过。D 盘空间紧张，独立测试库迁至 C 盘，156 个历史日志文件启用 NTFS 压缩并核对内容哈希。

复测脚本 [probe-v66-live.mjs](scripts/probe-v66-live.mjs) 仅供可丢弃的超平坦服使用，会清空测试区并通过 RCON 布置夹具。使用本地游戏端口 25566、RCON 25576、桥接 4320（控制 `SIMCompanion`）、隔离规划器 4326 和独立 `MC_PLANNER_DB_PATH`。设置 `SIM_POWER_PROBE=isolated-superflat`、`SIM_PROBE_MODS` 和本地 `RCON_PASSWORD`，构建后运行 `node scripts/probe-v66-live.mjs`。可选 `--model` 仅向已配置的模型提交虚构配方。

## 2026-12-31 · Phase 2.5 初版离线记录

- **Java `SIM-Bridge`（[JeiDumpSupport.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/JeiDumpSupport.java)、[WorldTopologyExport.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/WorldTopologyExport.java)）**：
  - 客户端 `/sim-dump-jei` 通过反射读取 JEI `RecipeTypes.INFORMATION` 真实 Info 页并写入 `jeiInfo` 字符串数组，`ponderText` 字段改为空数组；按客户端当前语言仅填充 `zhCn` 或 `enUs`（省略另一字段）；命令向玩家发送聊天栏成功统计/输出路径或明确的不可用/失败原因，仍与 `SimBridge` 保持 100% 反射隔离。
  - `world_topology.export` 增加 Mekanism 发电与升级计数、Create 转速和应力读数、动力源分类及动能网络分组。当前读数语义见 [动作目录](docs/actions.md)。
- **TypeScript（[bridge-protocol.ts](src/modding/bridge-protocol.ts)、[runtime.ts](src/runtime.ts)、[test/v66-phase2-ingestion.test.ts](test/v66-phase2-ingestion.test.ts)、[docs/actions.md](docs/actions.md)）**：
  - `worldTopologyExportSchema` 接受可选 `generationPerTick`/`upgrades`/`rpm`/`stressCapacity`/`stressImpact`；`CompanionRuntime` 在桥接握手 `catalogExport === true` 且配置规划器时启动一次非阻塞、去重、可取消的 `catalog.export` → `POST /v1/moddb/ingest` 自动同步，暴露只读 `lastModDbSyncDigest`，失败/离线只记录结构化诊断，不抛错不阻塞；`sim-v4-0` 提示词哈希保持 `b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505` 不变。
- **离线验证（尚未实机复核，未重启或部署服务）**：Gradle 离线 `protocolTest build` 通过；`pnpm build`、`pnpm schema`、`pnpm test` **790/790 全绿（0 失败、0 跳过）**；`git diff --check` 通过。

## 2026-12-31 · Phase 2（V6.6）动态数据接入层、版本化 `ModDB`、声明式 `ModProfile` 跨模组编译与实时世界拓扑图

在独立规划器仓库 `D:\Projects\mc-industrial-planner` 与分支 `feat/sim-v5.2-mekanism` 上落地工业泛化路线图 **Phase 2（动态数据接入层与跨模组知识库）**（共享契约 [DESIGN_PHASE2_DATA_INGESTION.md](file:///D:/Projects/mc-industrial-planner/DESIGN_PHASE2_DATA_INGESTION.md)），并经独立盲审加固与真实双体系跨模组服务器实机验收通过：

- **独立规划器 Phase 2（`D:\Projects\mc-industrial-planner`）**：
  - 新增 SQLite 版本化模组知识库 [mod_db.py](file:///D:/Projects/mc-industrial-planner/mc_planner/mod_db.py)（`data/moddb.sqlite`，按整合包 `pack_digest` 隔离）：支持融合服务端 `sim-catalog-export.v1`、客户端 `/sim-dump-jei` 导出的 `sim-jei-dump.v1` 及本地模组 JAR 元数据（`zh_cn`/`en_us`、Create Ponder 文本、标签与配方，带单条目/累计流式读取字节上限与 `MC_PLANNER_MOD_JAR_DIRS` 白名单守卫），兼容 NeoForge 1.21.1 `minecraft:crafting` 细化类型识别，并提供中英文名称/配方/机器/用法全文检索。
  - 新增纯声明式 `ModProfile` 驱动与编译器 [mod_profile.py](file:///D:/Projects/mc-industrial-planner/mc_planner/mod_profile.py) 及内置配置 [vanilla.json](file:///D:/Projects/mc-industrial-planner/mc_planner/profiles/vanilla.json)、[mekanism.json](file:///D:/Projects/mc-industrial-planner/mc_planner/profiles/mekanism.json)（含风电/太阳/热力发电机与化学品换算）、[create.json](file:///D:/Projects/mc-industrial-planner/mc_planner/profiles/create.json)（含水车/大水车/蒸汽引擎与 RPM 转速档位）、[farmersdelight.json](file:///D:/Projects/mc-industrial-planner/mc_planner/profiles/farmersdelight.json)：零可执行代码，直接将 `ModDB` 动态编译为 `snapshot.v2` 供 MILP 求解器与帕累托权衡复用；并支持半自动接入 `POST /v1/moddb/onboard`（LLM 仅生成声明式 JSON，必须通过 Pydantic Schema + 全量配方解码 + HiGHS 求解验证方可激活）。
  - 升级 [factory_graph.py](file:///D:/Projects/mc-industrial-planner/mc_planner/factory_graph.py)（`world_factory_from_topology` 接入真实 BFS 拓扑并自动推导发电机运行模式与子网余量）、[server.py](file:///D:/Projects/mc-industrial-planner/mc_planner/server.py)（新增 `POST /v1/moddb/ingest`、`GET /v1/moddb/packs`、`GET /v1/moddb/search`、`POST /v1/moddb/onboard`、`POST /v1/world-factory/ingest-topology` 及动态快照注册表）与可视化工作台 [index.html](file:///D:/Projects/mc-industrial-planner/mc_planner/web/index.html)（新增「📚 动态模组百科 (ModDB)」页签）。
  - 离线自动化验证：`python -m unittest discover -s tests` **82/82 全绿（0 失败、0 跳过）**，`git diff --check` 通过。
- **Phase 2 Java `SIM-Bridge` 服务端目录/BFS 拓扑导出与客户端 JEI 反射导出（[CatalogExport.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/CatalogExport.java)、[WorldTopologyExport.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/WorldTopologyExport.java)、[JeiDumpSupport.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/JeiDumpSupport.java)、[SimBridge.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/SimBridge.java)、[BridgeRpc.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/BridgeRpc.java)、[ProtocolChecks.java](mods/sim-bridge-neoforge-1.21.1/src/protocolTest/java/org/simbridge/ProtocolChecks.java)）**：
  - `bridge.handshake` 扩展暴露 `catalogExport: true`、`worldTopologyExport: true`；新增只读 RPC `catalog.export`（导出实时物品列表、标签、已加载配方 JSON 与配置，带 `modFilter`/`maxRecipes` 上限）与 `world_topology.export`（服务端主线程沿能源/物品/流体/应力导管做有界 BFS 连通分量与 `viaBlocks` 实测，支持 NeoForge 方向性 `Capabilities` 回退与 Create 应力源识别）。
  - 客户端可选指令 `/sim-dump-jei` 通过 `FMLEnvironment.dist.isClient()` + `Class.forName` 反射彻底隔离，确保纯服务端（Dedicated Server）加载零客户端类/JEI 崩溃。
  - 离线 JDK 21 + Gradle 8.14.3 构建并通过 `protocolTest`，产出 `sim-bridge-neoforge-1.21.1-0.1.0.jar`（105,253 B）。
- **SIM Phase 2 TypeScript 客户端与只读百科技能（[bridge-protocol.ts](src/modding/bridge-protocol.ts)、[planner-client.ts](src/modding/planner-client.ts)、[mekanism-params.ts](src/modding/skills/mekanism-params.ts)、[mekanism-planner.ts](src/modding/skills/mekanism-planner.ts)、[runtime.ts](src/runtime.ts)、[companion-skills.ts](src/companion-skills.ts)、[agent-brain.ts](src/agent-brain.ts)、[agent-loop.ts](src/agent-loop.ts)、[agent-preflight.ts](src/agent-preflight.ts)、[agent-context.ts](src/agent-context.ts)、[context-projector.ts](src/cognitive/context-projector.ts)、[docs/actions.md](docs/actions.md)、[docs/mekanism-skills.schema.json](docs/mekanism-skills.schema.json)）**：
  - `catalog.export` 与 `world_topology.export` 归类为只读（`isBridgeWrite === false`）；新增只读技能 `mod_lookup_knowledge`（配置 `SIM_PLANNER_URL` 即幂等挂载，无需依赖 `SIM-Bridge` 亦可用），向 LLM 暴露中英文名称、配方链路、催化剂机器与 JEI/Ponder 摘要；`sim-v4-0` 提示词哈希保持 `b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505` 不变。
  - 离线自动化验证：`pnpm build`、`pnpm schema`、`pnpm test` **787/787 全绿（0 失败、0 跳过）**（含新增 [test/v66-phase2-ingestion.test.ts](test/v66-phase2-ingestion.test.ts)），`git diff --check` 通过。
- **Gate 2 跨模组真机实测全通过（独立隔离 NeoForge 21.1.262 / MC 1.21.1 + Create 6.0.10 + Mekanism 10.7.20.86 + Farmer's Delight 1.3.4 + Phase 2 `SIM-Bridge` 专用服务端，测毕已正常 `stop` 关停）**：
  - `G2-1`：无 JEI 专用服务端干净启动，零客户端类错误；`bridge.handshake` 返回 `catalogExport: true`、`worldTopologyExport: true` 及全部 9 个模组。
  - `G2-2`：实机 `catalog.export` 导出 2,631 物品 / 671 标签 / 4,784 配方（0 `dataGaps`），与真实模组 JAR 融合入库 SQLite `ModDB`（3,073 物品 / 940 标签 / 5,914 配方 / 79 机器，含中文 Ponder）；**零手写配方 JSON** 同时动态编译出 Create（`live-create-pack`，`SU`，3,803 模式）与 Mekanism（`live-mek-pack`，`J`，2,826 模式）两套快照，实测 `create:iron_sheet`（`OPTIMAL / PASS`，`mechanical_press@128rpm + steam_engine`）、`create:andesite_alloy` 帕累托前沿与 `mekanism:alloy_infused`（`OPTIMAL / PASS`，`metallurgic_infuser×2 + wind_generator×1`）均一次通过。
  - `G2-3`：真实 Mineflayer 机器人经 `attachNeoForgeProtocolCompat` 入服，RCON 实放 `wind_generator` + 2×`basic_universal_cable` + `metallurgic_infuser` + `basic_logistical_transporter` + `barrel` → 实机 BFS `world_topology.export(16)` 精准识别 3 节点、2 边（`energy via=2`、`item via=1`）、风电实时储能 `5,945/200,000 J` 与同网分组 `grid-1`（余量 `139.5 J/t`）→ `POST /v1/world-factory/ingest-topology` + `POST /v1/delta-plan` 返回 `OPTIMAL / PASS`（复用 1 台实机闲置灌注机 + 仅新建 1 台 + 0 新增发电机 + 输出叠图可视化外链）。
  - `G2-4`：编译后 SIM `mod_lookup_knowledge` 实连 `http://127.0.0.1:4325`，对 `"动力搅拌器"`（3 条）、`"安山合金"`（7 条）、`"冶金灌注机"`（4 条）、`"create:iron_sheet"`（6 条）均返回完整中英百科与 Ponder/配方摘要。
- **主服部署与现状**：
  - 已备份 V6.4 桥接 JAR 并部署 Phase 2 `sim-bridge-neoforge-1.21.1-0.1.0.jar`（105,253 B）至主服（`D:\Games\MinecraftServers\1.21.1-NeoForge-FD\mods\`）与 PrismLauncher 客户端（`1.21.1-FD-SIM\minecraft\mods\`）；重启主服（`25565`/`4319`，实时核验 `catalogExport: true`、`worldTopologyExport: true`、14 模组全加载）并完成主服全量实时目录 + JAR 融合入库 `ModDB`（2,064 物品 / 814 标签 / 3,873 配方 / 64 机器 / 2,112 动态模式，0 `dataGaps`）；重启 `mc-industrial-planner`（`http://127.0.0.1:4325 HTTP 200`）与 `SIMCompanion`（`http://127.0.0.1:4318 HTTP 200`，`tokensanywhere/deepseek-flash`，已入服连桥接与规划器）。
  - **未宣称完成项**：客户端游戏内实际运行 `/sim-dump-jei` 导出、自然语言对话到完整复杂跨模组蓝图生成与自动分阶段施工（Phase 3 交互与施工层）均留待下一阶段推进。

## 2026-12-31 · V6.5 耗时–耗材帕累托权衡、事件时间轴耦合自举建模与 SIM / 可视化工作台集成

在独立规划器仓库 `D:\Projects\mc-industrial-planner` 与分支 `feat/sim-v5.2-mekanism` 上落地 V6.5 耗时–耗材帕累托权衡（`two_phase`：建机 CapEx + 原料 OpEx 联合 MILP）与事件时间轴耦合自举模型（`bootstrap`：防双向耦合死锁与阶段调度），并接入 SIM 只读技能与独立可视化工作台（共享契约 [DESIGN_V65_TRADEOFF.md](file:///D:/Projects/mc-industrial-planner/DESIGN_V65_TRADEOFF.md)）：

- **独立规划器 V6.5（`D:\Projects\mc-industrial-planner`）**：
  - 新增 [tradeoff.py](file:///D:/Projects/mc-industrial-planner/mc_planner/tradeoff.py) 与 `POST /v1/tradeoff`（[server.py](file:///D:/Projects/mc-industrial-planner/mc_planner/server.py)）：
    - `two_phase`：以精确线性总耗材目标 `CapEx(新建机器 BOM) + OpEx(整批原料)` 扫描产率档位并经 `verify_plan` 独立复核，输出严格非支配帕累托前沿 `pareto_frontier` 与预算超限最小修复建议；自然产生小批量直烧 vs 大批量 2 倍富集的路线相变。
    - `bootstrap`：基于 HiGHS 的 $K$ 阶段事件时间轴 MILP（第 $k$ 阶段仅消费上一阶段产出、已有库存与当期进口），内置双向耦合演示快照 `coupled-demo-v1`（通过 `GET /v1/catalog` 暴露，不改动 `/health` 快照列表）；无初始种子时返回 `INFEASIBLE` + `BOOTSTRAP_DEADLOCK` + `add_seed` 修复建议，注入种子后跑通多阶段自举并导出分阶段 Mermaid/DOT 时间轴流程图（[visualizer.py](file:///D:/Projects/mc-industrial-planner/mc_planner/visualizer.py)）。
  - 升级独立可视化工作台 [index.html](file:///D:/Projects/mc-industrial-planner/mc_planner/web/index.html)（`http://127.0.0.1:4325`）：新增「耗时-耗材帕累托 & 耦合自举」页签、4 个一键模拟预设、可点选的交互式 SVG 帕累托散点前沿图、CapEx/OpEx 分解、分阶段时间轴与 Mermaid Live / Graphviz Online / Kroki SVG 外链。
  - 离线验证：`python -m unittest discover -s tests -v` **44/44 全绿（0 失败、0 跳过）**。
- **SIM V6.5 只读技能接入（`D:\Projects\SIM-remote-work`）**：
  - 新增 `IndustrialPlannerClient.createTradeoff`（[planner-client.ts](src/modding/planner-client.ts)）、严格参数契约 `mekPlanTradeoffParams`（[mekanism-params.ts](src/modding/skills/mekanism-params.ts)、[docs/mekanism-skills.schema.json](docs/mekanism-skills.schema.json)）及只读技能 `mek_plan_tradeoff`（[mekanism-planner.ts](src/modding/skills/mekanism-planner.ts)、[docs/actions.md](docs/actions.md)），同步接入 [companion-skills.ts](src/companion-skills.ts)、[agent-brain.ts](src/agent-brain.ts)、[agent-loop.ts](src/agent-loop.ts)、[agent-preflight.ts](src/agent-preflight.ts)、[agent-context.ts](src/agent-context.ts)、[context-projector.ts](src/cognitive/context-projector.ts)。
  - `sim-v4-0` 基础提示词哈希保持 `b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505` 不变；离线验证 `pnpm build`、`pnpm schema`、`pnpm test` **778/778 全绿（0 失败、0 跳过）**（含新增 [test/v65-tradeoff-planner.test.ts](test/v65-tradeoff-planner.test.ts) 6 项专项测试）。
- **主服跨服务实机联调与部署**：
  - 已重启 `mc-industrial-planner`（`http://127.0.0.1:4325`）与主服 `SIMCompanion`（`http://127.0.0.1:4318 HTTP 200`，连接主服 `25565`/`4319` 与规划器 `4325`）。
  - 实机跨服务验证通过（真 `SIM-Bridge 4319` `snapshot.export(16)` + 真 `mc-industrial-planner 4325` + 编译后 SIM `mek_plan_tradeoff`）：
    - `铁锭 ×180`（`two_phase`）：`liveSnapshotUsed: true`，返回 5 点严格帕累托前沿（极速 `137s / 267.38` ↔ 均衡 `207.15s / 166.36` ↔ 最省料 `932s / 127.84`），并输出有效 `mermaid_live` 外链。
    - 路线相变实测：`铁锭 ×12` 最省料选 `mek:direct_smelt/iron@s0e8`（直接熔炼），`铁锭 ×180` 最省料切换为 `mek:enrich/iron@s0e8 + mek:smelt/iron@s0e8`（2 倍富集）。
    - 中文歧义目标“铁”拦截返回 `AMBIGUOUS_TARGET`。
    - 双向耦合 `bootstrap` 实测：零种子返回 `BOOTSTRAP_DEADLOCK` + `add_seed(coupled:a, 1)`，注入 1 份种子后返回 `OPTIMAL`（6 阶段、2 点前沿与分阶段 Mermaid Live 外链）。
  - **未宣称完成项**：真实玩家聊天中模型自主调用 `mek_plan_tradeoff` 并进一步自动建造复杂多倍矿产线仍属后续路线图。

## 2026-12-31 · V6.4 独立工业生产规划器（`mc-industrial-planner`）与 SIM 只读接入、实时快照融合及全链路实机通过

在独立仓库 `D:\Projects\mc-industrial-planner` 与分支 `feat/sim-v5.2-mekanism` 上完成工业生产规划器的数学建模、独立求解/校核服务、`SIM-Bridge` 只读实时快照导出（`snapshot.export`）以及 SIM V6.4 只读规划技能（`mek_plan_factory`）的设计、独立盲审加固、实机联调与主服部署：

- **独立工业生产规划器服务（`D:\Projects\mc-industrial-planner`，Python 3.14 + `scipy.optimize.milp` 原生 HiGHS + Pydantic v2 + 标准库 `ThreadingHTTPServer`，端口 `127.0.0.1:4325`）**：
  - 按 [DESIGN.md](file:///D:/Projects/mc-industrial-planner/DESIGN.md) 实现规范化名称消歧（`resolver.py`）、配方二部图与 Tarjan 强连通分量分析（`graph.py`）、资源/工艺/存量资产复用/供电与电网/传输带宽联合 MILP 求解器与字典序目标优化 + 不可行最小修复建议 `minimal_fixes`（`solver.py`）、双模式离散校核器（`tick_exact` 逐 tick 冷启动/储能边界校核 + `practical` 工程态独立供能/带宽/槽位复核，`verifier.py`），以及本地 HTTP API（`/health`、`/v1/resolve`、`/v1/plans`、`/v1/plans/{id}`、`/v1/verify`，`server.py`）。
  - 内置 `demo-v1` 基准快照与按本服真实 Mekanism 10.7.20.86 配置标定的 `mekanism-1.21.1` 快照，支持直接合并 `SIM-Bridge` 的 `snapshot.export` 实时资产与配置覆盖（`existing_assets`、风力发电机实测高度 Y、真实配置哈希）。
  - 经独立盲审后完成 2 项 P0 与 3 项 P1 加固（校核器独立重算供电不轻信外部 `plan.power`、`output_slot_capacity` 与缓冲上限约束进入求解器、`tick_exact` 严格遵守 `storage_allowed=False` 与 `initial_inventory["@energy"]`、HTTP 500 JSON 守卫 + 256 条 LRU 缓存 + 15s socket 超时、风力发电机按资产平均高度计算并限制主世界 `<=320`）。
  - 离线自动化验证：`python -m unittest discover -s tests -v` **36/36 全绿（0 失败、0 跳过）**，涵盖 `T01`–`T08` 基准（含 `T04` 临界边界 `399 FE FAIL @ tick 179` vs `400 FE PASS`）、`M01`–`M04` 真实 Mekanism 场景、并发回环与 12 项审计回归测试。
- **V6.4 Java `SIM-Bridge` 只读实时快照导出（[SnapshotExport.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/SnapshotExport.java)、[MachineInspect.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/MachineInspect.java)、[BridgeRpc.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/BridgeRpc.java)、[SimBridge.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/SimBridge.java)、[ProtocolChecks.java](mods/sim-bridge-neoforge-1.21.1/src/protocolTest/java/org/simbridge/ProtocolChecks.java)）**：
  - 新增严格只读 RPC `snapshot.export`（半径参数严格限制为整数 `1..32`，`bridge.handshake` 暴露 `snapshotExport: true`），在服务端主线程只读扫描附近已加载 Mekanism 机器与发电机（含坐标、侧面配置、储能与类型），并导出实时 Mekanism 配置参数与 `configDigest`（`sim-snapshot-export.v1`）。
  - 离线 JDK 21 + Gradle 8.14.3 构建并运行 `protocolTest` 通过，产出 `sim-bridge-neoforge-1.21.1-0.1.0.jar`（73,364 B）。
- **SIM V6.4 只读规划接入（[planner-client.ts](src/modding/planner-client.ts)、[mekanism-planner.ts](src/modding/skills/mekanism-planner.ts)、[bridge-protocol.ts](src/modding/bridge-protocol.ts)、[mekanism-params.ts](src/modding/skills/mekanism-params.ts)、[runtime.ts](src/runtime.ts)、[companion-skills.ts](src/companion-skills.ts)、[examples/companion.ts](examples/companion.ts)、[agent-preflight.ts](src/agent-preflight.ts)、[agent-context.ts](src/agent-context.ts)、[context-projector.ts](src/cognitive/context-projector.ts)、[docs/actions.md](docs/actions.md)、[docs/mekanism-skills.schema.json](docs/mekanism-skills.schema.json)）**：
  - `snapshot.export` 归类为只读（`isBridgeWrite === false`），不破坏单一写者租约。
  - `mek_plan_factory` 仅在服务端加载 Mekanism 且显式配置 `SIM_PLANNER_URL` 时动态挂载；中文歧义目标（如“铁”）直接返回 `AMBIGUOUS_TARGET` 与候选列表不盲猜；不可行时返回 `INFEASIBLE` 与 `minimal_fixes`；规划器离线时返回 `PLANNER_UNAVAILABLE`；规划通过时透传 `build_hint` 衔接 V6.2 `mek_alloy_factory` 施工技能。
  - 基础 `sim-v4-0` 提示词哈希保持 `b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505` 不变；`agent-preflight.ts` 新增自动选址产线验收防呆，避免模型对 `mek_alloy_factory` 虚构固定坐标容器存入检查。
- **独立超平坦测试服实机验证（NeoForge 21.1.262 / MC 1.21.1 + Mekanism 10.7.20.86 + V6.4 `SIM-Bridge` + 真实 `mc-industrial-planner` + 真实 TokensAnywhere `deepseek-flash`，[probe-v64-planner-live.mjs](scripts/probe-v64-planner-live.mjs)，探针服已保存并关闭）**：
  - **直连联调探针 L1–L2c 全部 PASS**（[report.json](logs/v64-planner-live/2026-12-30T18-38-41-527Z/report.json)）：
    - `L1`：通过 RCON 在 `(3, 80, 3)` 实放 `mekanism:metallurgic_infuser` → `snapshot.export(16)` 实时检出并传给 Python MILP → `mek_plan_factory({ target: "灌注合金", perMinute: 18 })` 返回 `OPTIMAL / PASS`，`liveSnapshotUsed: true`，规划 `metallurgic_infuser × 3（复用 1 / 新建 2）` + `heat_generator × 1`（`150 J/t`）。
    - `L2a`：`target: "铁"` 命中歧义保护，返回 `AMBIGUOUS_TARGET` 及候选（`iron_ore` / `dust_iron` / `iron_ingot`）。
    - `L2b`：`importsMax: { copper_ingot: 6, redstone: 100 }` 下规划 `12/min` 灌注合金，返回 `INFEASIBLE` 与 `minimal_fixes`（铜锭缺口 `6/min` 或目标降至 `6/min`）。
    - `L2c`：`6/min` 灌注合金规划返回 `OPTIMAL / PASS` 与 `build_hint: { blueprintId: "mek_alloy_factory", recommendedCount: 1 }`。
  - **真实模型中文指令“先规划再建线 + 实测产能对账”L3 PASS**（[report.json](logs/v64-planner-live/2026-12-30T18-42-18-651Z/report.json)，耗时约 1 分 20 秒）：
    - 玩家 `SIMV52Player` 发送中文指令要求先用规划器核验 `6/min` 灌注合金方案再建造全自动产线并生产 3 个成品；真实 `deepseek-flash` 依次调用 `mek_plan_factory`（`OPTIMAL / PASS`）与 `mek_alloy_factory`（`mode: "build", count: 3`），目标以 `completed` 结束（`builtProduced: 3`、`energyGained: 3840`）。
    - RCON 独立审计确认双原料木桶与双漏斗全空，成品木桶实有 `[{count: 3, Slot: 0b, id: "mekanism:alloy_infused"}]`。
    - 实测产能对账：规划稳态速率 `6/min`，实测 3 件冷启动耗时 `702 ticks`（600 ticks 净灌注 + ~102 ticks 漏斗/管道冷启动延迟），实测速率 `5.13/min`。
- **离线回归与主服部署**：
  - `pnpm build`、`pnpm schema`、`pnpm test` **772/772 全绿（0 失败、0 跳过）**（含新增 [test/v64-industrial-planner.test.ts](test/v64-industrial-planner.test.ts) 6 项专项单测），`git diff --check` 通过。
  - 已在主服无真实玩家在线时保存停服、备份 V6.1 桥接 JAR 至 `D:\Games\MinecraftServers\mod-staging\sim-bridge-neoforge-1.21.1-0.1.0.v61.bak.jar`（60,595 B）、部署 V6.4 `sim-bridge-neoforge-1.21.1-0.1.0.jar`（73,364 B）并重启主服（`25565`/`4319`，实时核验 `machineInspection: true`、`machineConfiguration: true`、`snapshotExport: true`、14 模组全加载且 `snapshot.export(16)` 返回真实配置与 `configDigest`）；`mc-industrial-planner` 本地常驻 `http://127.0.0.1:4325`（`/health HTTP 200`）；`SIMCompanion` 已携带 `SIM_PLANNER_URL=http://127.0.0.1:4325` 重启入服（`http://127.0.0.1:4318 HTTP 200`、`tokensanywhere/deepseek-flash`）。
  - **未宣称完成项**：自动跨层/多机种复杂产线施工蓝图（如选矿翻倍线/多级电路线自动建造）与 GUI 面板前端仍留在后续路线图。

## 2026-12-30 · V6.1/V6.2 机器侧面配置、全自动灌注合金产线实机通过 + 1.21.1 实用便利模组部署

在分支 `feat/sim-v5.2-mekanism` 上完成 V6.1 Mekanism 机器侧面配置与自动输出（`machine.configure` / `mek_configure_machine`）、V6.2 全自动灌注合金产线（`mek_alloy_factory`），以及主服与 PrismLauncher 客户端便利模组的安装与实机联调：

- **V6.1 Java `SIM-Bridge` 机器侧面读写升级（[MachineSideConfig.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/MachineSideConfig.java)、[MachineInspect.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/MachineInspect.java)、[BridgeRpc.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/BridgeRpc.java)、[SimBridge.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/SimBridge.java)）**：
  - `machine.inspect` 扩展导出 `sideConfig`（`item` / `energy` / `chemical` / `fluid` 各传输类型 6 世界朝向 `DataType` 与 `canEject`/`ejecting` 状态）。
  - 新增 JSON-RPC 写方法 `machine.configure`（`bridge.handshake` 暴露 `capabilities.machineConfiguration: true`），通过 Mekanism `TileComponentConfig` / `ConfigInfo` / `RelativeSide` 在修改前完整校验全部朝向与模式，并在单次服务端主线程调用内执行 `setDataType`、`sideChanged`、`setEjecting`、`markForSave` 与 `sendUpdatePacket`。
  - 离线 JDK 21 + Gradle 8.14.3 构建并运行 `protocolTest` 通过，产出 `sim-bridge-neoforge-1.21.1-0.1.0.jar`（60,595 B）。
- **V6.1/V6.2 TypeScript 协议、产线规划、技能与严格回执（[bridge-protocol.ts](src/modding/bridge-protocol.ts)、[power-line.ts](src/planning/power-line.ts)、[mekanism-power.ts](src/modding/skills/mekanism-power.ts)、[mekanism-params.ts](src/modding/skills/mekanism-params.ts)、[goal-receipts.ts](src/goal-receipts.ts)、[goal-verification.ts](src/goal-verification.ts)、[agent-context.ts](src/agent-context.ts)、[docs/mekanism-skills.schema.json](docs/mekanism-skills.schema.json)、[docs/actions.md](docs/actions.md)）**：
  - `machine.configure` 纳入 `isBridgeWrite` 与单一 `ActionExecutor.executeBridge` 写租约，配面后经 `settleWrites()` 落盘。
  - `mek_configure_machine` 与 `mek_alloy_factory` 仅在服务端握手声明 `machineConfiguration: true` 时动态挂载；基础 `sim-v4-0` 提示词哈希保持 `b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505` 不变。
  - `planAlloyFactory` 规划 6 格基底全自动灌注合金产线：风力发电机 → 通用线缆 → 冶金灌注机 → 基础物流管道 → 成品木桶，灌注机正上方铜锭木桶+漏斗（`up = input`），正交侧红石木桶+漏斗+基础物流管道（`extra`），成品侧（`output`）开启 `ejecting: true`；`mode: "plan"` 零写算料，`mode: "build"` 完成 10 格施工、断路 `0 J` 基线与风电增量核验、侧面配置、仅向双原料木桶投料（成品桶严格只读）并等待 `count` 个 `mekanism:alloy_infused` 自动灌注并经管道弹出入桶。
  - `factoryFromStep` 严格要求同目标全部 10 格放置回执、风电增量、侧面 `input`/`extra`/`output`+`ejecting: true`、恰好两次原料投料、前后容器只读查验（双原料桶归零 + 成品桶到货），方签发 `blueprint_completed`（`blueprintId: "mek_alloy_factory"`）回执。
- **独立超平坦测试服实机验证（NeoForge 21.1.262 / MC 1.21.1 + Mekanism 10.7.20.86 + V6.1 `SIM-Bridge`，[probe-v62-alloy-factory-live.mjs](scripts/probe-v62-alloy-factory-live.mjs)，测试服已保存并关闭）**：
  - **直连技能探针 PASS**（[report.json](logs/v62-factory-live/2026-12-30T15-09-31-045Z/report.json)）：`plan` 零写通过，`build` 产出 `3 × mekanism:alloy_infused`、风电储能由 `0 J → 4,800 J`（完产时满充 `20,000 J`）；RCON 独立审计确认铜桶/红石桶/双漏斗全空，成品桶实有 `[{count: 3, Slot: 0b, id: "mekanism:alloy_infused"}]`。
  - **真实模型中文指令探针 PASS**（TokensAnywhere `deepseek-flash`，[report.json](logs/v62-factory-live/2026-12-30T15-13-44-250Z/report.json)）：玩家 `SIMV52Player` 发送中文全自动建线指令，伙伴自主接单、规划并建造全自动产线，约 42 秒内完成 3 个灌注合金自动生产入桶并自然回复，任务到达 `completed`（`CHAT RESULT: completed 3 4800`），RCON 独立审计全部通过。
- **便利模组部署（NeoForge 1.21.1，主服 + PrismLauncher 客户端 `1.21.1-FD-SIM` 同步安装）**：
  - 双端模组：Jade 15.11.0（玉）+ JadeAddons 6.1.2、AppleSkin 3.0.9、FTB Ultimine 2101.1.17（连锁挖掘）+ FTB Library 2101.1.41 + Architectury 13.0.12、JEI 19.70.0.468 + mezz_config 0.6.8。
  - 客户端专用模组：Xaero's Minimap 26.6.0 + Xaero's World Map 1.47.0（含内置 JarInJar `xaerolib`）、MouseTweaks 2.26.1。
  - 全部 14 个服务端模组（12 config + 100 play 通道）由通用 NeoForge 通道协商自动兼容。
- **离线回归与主服部署**：
  - `pnpm build`、`pnpm schema`、`pnpm test` **766/766 全绿（0 失败、0 跳过）**（含新增 [test/v62-alloy-factory.test.ts](test/v62-alloy-factory.test.ts) 4 项专项单测），`git diff --check` 通过。
  - 已在主服无真实玩家在线时保存停服、备份 V6.0 桥接 JAR 至 `D:\Games\MinecraftServers\mod-staging\sim-bridge-neoforge-1.21.1-0.1.0.v60.bak.jar`、部署 V6.1 `sim-bridge-neoforge-1.21.1-0.1.0.jar`（60,595 B）并重启主服（`25565`/`4319`，`machineInspection: true`、`machineConfiguration: true`、14 模组全部加载）与 `SIMCompanion`（`tokensanywhere/deepseek-flash`，`http://127.0.0.1:4318` 返回 `HTTP 200`）。
  - **未宣称完成项**：真实起伏地形跨层产线规划与主服实战建造（V6.3）、更多多机种串联工厂蓝图（V6.4–V6.5）保留在 [路线图](docs/ROADMAP.md)。

## 2026-12-30 · V6.0 工业自动化起步：机器能源读数、供电线与基础物流线实机验收通过

在分支 `feat/sim-v5.2-mekanism` 上完成 V6.0 电力连线（风力发电机 → 基础通用线缆 → 冶金灌注机）与基础物品物流线（进料木桶 → 漏斗 → 基础物流管道 → 出料木桶）的规划、施工、服务端/容器真实回执验收，并将升级后的 `SIM-Bridge` 部署到主服：

- **Java `SIM-Bridge` 机器自省升级（[EnergyProbe.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/EnergyProbe.java)、[MachineInspect.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/MachineInspect.java)、[BridgeRpc.java](mods/sim-bridge-neoforge-1.21.1/src/main/java/org/simbridge/BridgeRpc.java)）**：新增只读 JSON-RPC 方法 `machine.inspect`（`bridge.handshake` 返回 `machineInspection: true`），读取 Mekanism 机器朝向、游戏刻与储能（`stored`/`capacity`/`unit`），并通过离线 Gradle + JDK 21 构建与 `protocolTest` 协议测试。
- **确定性空间规划与有界施工技能（[power-line.ts](src/planning/power-line.ts)、[mekanism-power.ts](src/modding/skills/mekanism-power.ts)、[mekanism-params.ts](src/modding/skills/mekanism-params.ts)）**：
  - `mek_inspect_machine`：只读查询指定坐标机器的实时储能与朝向。
  - `mek_power_line`：支持 `mode: "plan"` 零写预览与 `mode: "build"` 有界施工；使用同层有界 A\* 绕障排线、核查风力发电机 4 格净空与周边防串网，先留断路核验灌注机储能 `0 J`，接通线缆后按真实储能增量验收。
  - `mek_logistics_line`：支持 `mode: "plan"` / `"build"`，为进料木桶+漏斗+管道塔校验高度净空与沿地面绕障管路，按管长安排等待窗口；试运时伙伴仅向进料桶存入 `1× cobblestone`，出料桶只读查验，防止伙伴直接搬运冒充管道运输。
- **严格回执与蓝图核验（[goal-receipts.ts](src/goal-receipts.ts)、[goal-verification.ts](src/goal-verification.ts)、[agent-preflight.ts](src/agent-preflight.ts)、[docs/mekanism-skills.schema.json](docs/mekanism-skills.schema.json)）**：`mek_power_line` 与 `mek_logistics_line` 均要求同目标逐格放置回执 + 服务端储能增量 / 进出料容器前后只读查验与单次进料存入回执，普通同名蓝图或跳过试运无法通过 `blueprint_completed` 验收；基础 `sim-v4-0` 提示词哈希保持 `b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505` 不变。
- **独立超平坦测试服实机验证（NeoForge 21.1.262 / MC 1.21.1 + Mekanism 10.7.20.86 + 新版 `SIM-Bridge`，[probe-v60-power-live.mjs](scripts/probe-v60-power-live.mjs)，测试服已正常保存并关闭）**：
  - **供电线技能实测**：自动选址直连（1 根线缆）与指定端点绕障（5 根线缆、2 个弯）双布局全部通过；断路时两次读数均为 `0 J`，接通后升至 `3,840 J`，随后仅提供 `1× redstone`（仅够催化、无多余红石供电）仍成功在灌注机产出 `1× mekanism:alloy_infused`。
  - **供电线真实模型中文指令实测（TokensAnywhere `deepseek-flash`）**：玩家 `SIMV52Player` 发送中文委托，伙伴自主选用 `mek_power_line` 施工并由真实储能增量验收，任务到达 `completed`。
  - **物流线技能实测**：直连（1 段管）与绕障（6 段管、2 个弯）双布局全部通过，RCON 独立核验进料桶与漏斗为空、出料桶收到 `1× cobblestone`。
  - **物流线真实模型中文指令实测（TokensAnywhere `deepseek-flash`）**：32 秒内自主完成规划、搭线与圆石试运（报告 `logs/v60-power-live/2026-12-30T11-26-47-773Z/report.json`），RCON 核验进料桶/漏斗为空、出料桶有 `1× cobblestone`、背包材料消耗归零，任务到达 `completed`。
- **离线验证与主服部署**：
  - `pnpm build`、`pnpm schema`、`pnpm test` **762/762 全绿（0 失败、0 跳过）**（含 [test/v52-mekanism.test.ts](test/v52-mekanism.test.ts) 与 [test/v60-power.test.ts](test/v60-power.test.ts) 电力与物流线专项单测），`git diff --check` 通过。
  - 已在主服无真实玩家在线时执行 `save-all` / `stop`、备份旧版桥接 JAR 至 `D:\Games\MinecraftServers\mod-staging\sim-bridge-neoforge-1.21.1-0.1.0.v52.bak.jar`、安装 V6.0 `sim-bridge-neoforge-1.21.1-0.1.0.jar`（54,459 B）并重启主服（`25565`/`4319`，`bridge.handshake` 返回 `machineInspection: true`、`12` config + `66` play 通道）与 `SIMCompanion`（`tokensanywhere/deepseek-flash`，诊断端口 `http://127.0.0.1:4318` 返回 `HTTP 200`）。
  - **未宣称完成项**：机器侧面配置/自动输出、完整灌注合金自动生产线（V6.2）、复杂真实地形跨层布线（V6.3）与主服实战建造尚未验收，保留在 [路线图](docs/ROADMAP.md)。

## 2026-12-30 · V5.2 Mekanism 发电机制作与交付

在 `feat/sim-v5.2-mekanism` 接入 NeoForge 1.21.1 的 Mekanism 和 MekanismGenerators 10.7.20.86。SIM-Bridge 握手返回模组通道，窗口导出灌注机槽位角色。配方插件提供中文名称、工作台网格和灌注原料。已审阅 [独立技能契约](docs/mekanism-skills.schema.json) 及其挂载条件，原版动作、查询和决策 Schema 保持不变。新增的模组配方提示和动态技能独立于基础提示词哈希。技能参数与取消边界见 [动作目录](docs/actions.md)。

### 实机证据

- **独立平坦世界，真实 TokensAnywhere `deepseek-flash`**。在 `127.0.0.1:25566` 和 `ws://127.0.0.1:4320`，测试账号 `SIMV52Bot` 收到铁、铜、金、锇锭各 8，红石粉 48、圆石 20、橡木原木 6。起始 32 格内未观测到工作台或冶金灌注机。玩家只要求制作一台风力发电机并交付。
- **第三轮通过，耗时 116.937 秒**。伙伴制作并放置工作台，制作 2 个熔炉并合成、放置冶金灌注机。灌注合金共 5 个（3 + 1 + 1），基础控制电路 1 个，工作台产出能量板 2 个及风力发电机 1 台。中途 3 次缺料被拦截，模型根据反馈补料。丢出回执只证明伙伴减少 1 台，另由 `SIMV52Player` 客户端确认背包从 0 增至 1。丢出后出现一次 `NAV_NO_PROGRESS`，目标最终为 `completed`。见 [报告](logs/v52-mekanism-live/2026-12-30T08-44-15-080Z/report.json) 和 [诊断记录](logs/v52-mekanism-live/2026-12-30T08-44-15-080Z/diagnostics.jsonl)。
- [第一轮](logs/v52-mekanism-live/2026-12-30T08-37-51-401Z/report.json) 在补充合金后被重复策略保护误拦。现将模组配方的匹配输入数量纳入策略判断，拾取无关物品仍不能解除限制。[第二轮](logs/v52-mekanism-live/2026-12-30T08-40-52-651Z/report.json) 在灌注 3 个合金后遇到两次 45 秒模型超时。第三轮探针把单次模型等待上限调至 90 秒，整轮上限 480 秒。不同版本和超时配置的样本不能推算成功率。
- **主服历史核对**。本机 `logs/diagnostics.jsonl` 的 #393507、#393532 记录热力发电机制作与丢出，#394322、#394348 记录风力发电机制作与丢出。16:29 的 `Doctor_Pepper` 玩家存档相对上次保存多出风力发电机 1 台，已有热力发电机 1 台。这轮主服复用了已有灌注机，新制机器留在伙伴背包。发电机放置、实际发电与负载供电均未验收。

### 运行与复测

- 离线检查通过 `pnpm build`、`pnpm schema`、`pnpm test`（[754/754](logs/v52-verified-test.log)，0 跳过）和 `git diff --check`。一次并行运行中旧的周边扫描耗时断言超标（42.3 ms，要求小于 30 ms），单独运行及最终全套复测均通过，未放宽阈值。新测试覆盖三批供电与催化剂分配、占用槽位保护、指定坐标、取消期间独占控制和补料后重新提交。
- 主服 `SIMCompanion` 已重启并出生，控制者沿用本地配置 `Doctor_Pepper`，主模型与主动搭话使用 `tokensanywhere/deepseek-flash`。诊断端口 4318 返回 HTTP 200，同进程连接 Minecraft 25565 和 SIM-Bridge 4319。独立探针服已保存并停止。
- [独立实机脚本](scripts/probe-v52-mekanism-live.mjs) 只用于空的专用平坦测试服。设置游戏端口 25566、RCON 端口 25576、桥接端口 4320、桥接玩家 `SIMV52Bot`，安装上述模组和新版 SIM-Bridge。设置 `RCON_PASSWORD`、`LLM_PROVIDER=tokensanywhere`、`LLM_TIMEOUT_MS=90000` 后执行 `pnpm build` 和 `node scripts/probe-v52-mekanism-live.mjs`。探针会重置原点附近 17×17 区域和两个测试账号的物品栏，并调用真实模型。

## 2026-12-30 · SIM V5.1 执行可靠性加固（离线单测 741/741 全绿 + 主服实机 R1/R2/R3 全部通过）

在分支 `feat/sim-v5-living-companion` 按 [docs/v5.1-reliability-rfc.md](docs/v5.1-reliability-rfc.md) 完成 V5.1 五项核心执行可靠性加固与两项实机体验打磨，离线单测与正式主服实机回归均通过：

- **① 空闲诊断零膨胀与静默漫步（[src/living/living-loop.ts](src/living/living-loop.ts)、[src/runtime.ts](src/runtime.ts)）**：`LivingCompanionLoop` 改用轻量直读 `readSnapshot`（不走 `actions.query` 写总线），tick 周期调整为 `3500ms`，并将 `casual_stroll` 改为静默记录不再每 3 分钟刷聊天，彻底消除 V5 夜间挂机诊断日志暴涨问题。
- **② 熔炉烧炼自动选燃料与旧槽位清理（[src/companion-work-skills.ts](src/companion-work-skills.ts)、[src/companion-skills.ts](src/companion-skills.ts)）**：`smelt_items` 未显式指定燃料时按优先级（`coal` → `charcoal` → `coal_block` → `blaze_rod` → `dried_kelp_block` → 木板/原木/木头 → `stick`）自动匹配并按最小所需数量投放；开炉后自动用 `furnace_take` 清理滞留的旧成品槽；遇到输入槽被占用的熔炉自动跳过并寻找备用炉/新炉；同步提高 `smelt_items` 动作预算。
- **③ 合成自补工作台、16 步依赖链与箱子缺料提示（[src/companion-work-skills.ts](src/companion-work-skills.ts)、[src/companion-skills.ts](src/companion-skills.ts)、[src/containers.ts](src/containers.ts)）**：`craft_item` 依赖链上限由 `8` 提升至 `16`（预算提升至 `24`）；需要工作台时支持从原木/木板自动手搓木板与工作台，放桌前若站在放置格上自动侧步避让，且同样覆盖模组工作台配方（如 `farmersdelight:roast_chicken_block`）；缺料时附带记忆箱子坐标与库存线索 `nearbyChestHints`。
- **④ 导航降级恢复、掉落物稳定收集与取消租约守卫（[src/companion-work-skills.ts](src/companion-work-skills.ts)、[src/navigation/navigator.ts](src/navigation/navigator.ts)）**：新增 `navigateWithRecovery`（面对 `NO_PATH` / `NAV_NO_PROGRESS` / `GOAL_NOT_REACHED` 最多做 2 次可取消降级恢复：清障树叶/杂草或尝试相邻可达站位）并接入 `gather_wood`、`mine_blocks`、`findOrPlaceCraftingTable`、`findOrBuildFurnace`、`fetch_items`；统一掉落物拾取扫描半径 `DROP_SWEEP_RADIUS = 6`；`navigator.ts` 在取消时等待底层 `pathfinder.goto` 结算后再释放单一控制权。
- **⑤ 满饱食度前置零写拦截与中文化自然交付（[src/agent-preflight.ts](src/agent-preflight.ts)、[src/agent-loop.ts](src/agent-loop.ts)、[src/cognitive/social-stream.ts](src/cognitive/social-stream.ts)）**：新增 `consumePrerequisite` 同时拦截 `propose(consume)` 与 `run_script(sim.eat(...))` 对普通食物的满饱食度调用（豁免金苹果/药水/牛奶等），并在 `AgentLoop` 中将 `FOOD_FULL` 纳入 `ZERO_WRITE_ERRORS` 且在 `FACT_CONFLICT` 兜底时返回人设化自然婉拒；新增 `localizeItemName` 覆盖原版常见物品译名，使交付/合成/烧炼收尾直接播报中文品名（如“熟鸡肉”）。
- **离线自动化验证**：`pnpm build`、`pnpm test` **741/741 全绿（0 失败、0 跳过）**（含新增 [test/v51-reliability.test.ts](test/v51-reliability.test.ts) 18 项专项测试），`git diff --check` 通过，`brainPromptManifest().hash` 保持 `b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505` 不变；动作参数与 Schema 未变。
- **主服实机回归验证（`127.0.0.1:25565` + `ws://127.0.0.1:4319` + 真实 `deepseek/deepseek-chat` + 在线 `SIMCompanion`）**：
  - **R1 烧炼与交付闭环（20s 通过）**：炉内预置滞留 `iron_ingot ×1`，`Doctor_Pepper` 发话“帮我用旁边的熔炉把你背包里的生鸡肉烤熟 1 块，然后给我”。`SIMCompanion` 自动清出旧铁锭（`furnace_take`）→ 放鸡肉并自动选煤（`furnace_put`）→ 烤熟取肉 → 走近丢出，`Doctor_Pepper` 背包实时由 `1 → 2`，0 里程碑刷屏、0 暂停，自然中文收尾：“熟鸡肉（×1）丢你脚边啦，趁热捡一下。”
  - **R2 满饱食度零写自然婉拒（3s 通过）**：`Doctor_Pepper` 发话“把你背包里的洋葱汤自己喝掉吧”。未触发任何 `consume` 写动作、0 暂停、0 卡住循环，直接自然婉拒：“我现在饱得慌（20/20），实在塞不下啦，先揣兜里等饿了再吃。”
  - **R3 空闲稳态与服务核对**：诊断页 `http://127.0.0.1:4318` 返回 `HTTP 200`，空闲期 `logs/diagnostics.jsonl` 字节增长 `0 B`；测试客户端已退出并恢复坐标，主服与 `SIMCompanion` 保持在线待命。

## 2026-12-29 · SIM V5 去工单化「活人感在世伙伴」代码落地（离线单测 723/723 全绿，主服实机验证待执行）

在分支 `feat/sim-v5-living-companion` 按 [docs/v5-living-companion-rfc.md](docs/v5-living-companion-rfc.md) 完成模块 A–E 的实现与离线测试；本轮未重启正在运行的游戏进程/主服，未执行 `git commit`，主服实机验证仍待用户独立评审后执行。

- **模块 A — 内在心智状态（[src/living/inner-state.ts](src/living/inner-state.ts)）**：新增 `LivingInnerState`、事件演化 `updateInnerStateFromEvent`、最多 5 条的真实生活片段 ring buffer，以及 UTF-8 `<= 400 B` 的 `projectLivingState` 投影；接入 `AgentLoop` 的任务/对话/失败/死亡/生存反射/合成/烧炼/交付事件，并通过 `buildDecisionContext` 可选注入 `livingState`，不改变 `packCognitiveContext` 受保护核心字段与提示词版本。
- **模块 B — 主动在世生活流（[src/living/living-loop.ts](src/living/living-loop.ts)）**：新增 `LivingCompanionLoop` 并挂载到 `CompanionRuntime`（自然模式默认开启，`living:false` 或技术模式关闭）；所有世界写操作经同一 `MinecraftActions.actions.execute(...)` 单一租约，门控要求 `!isBusy() && !hasOpenGoal() && !inSurvivalReflex() && isAlive()`；玩家发言/控制指令/`onWorkStart`/生存反射触发 `yield()` 立即中止在途动作（单测 `<50ms`）；实现全局 60s 最小开口间隔与单项 180–300s 事件冷却，覆盖 `dusk_approaching`、`weather_rain`、`player_hurt`、`player_coactivity`、`player_drifted`、`self_eat`、`casual_stroll`；`proactiveLlm` 5s 超时后在严格 `FactLedger` 校验下生成短句，失败时回退人设化自然短句并写回内在状态/节流时间戳。
- **模块 C — 去工单化与 `buddy` 人设（[src/companion-persona.ts](src/companion-persona.ts)、[src/agent-loop.ts](src/agent-loop.ts)）**：自然模式下 `syncLongHorizonMilestones` 不再广播机械里程碑完成句（保留 memory/进度重置，technical 模式保留）；新增平等松弛的 `buddy` 预设并支持 `!人设 搭子` / `!人设 buddy` / `!persona buddy`（`搭子` 从 default 别名迁移）；`FOOD_FULL` 返回自然物理婉拒而非“试了几次没走通”；交付收尾在保留 `FactLedger` 限制下移除“还没确认是否拾取。”生硬后缀，改为带“脚边”的自然诚实文案。
- **模块 D — 多模型路由与主动 LLM（[src/llm.ts](src/llm.ts)、[src/runtime.ts](src/runtime.ts)、[examples/companion.ts](examples/companion.ts)）**：兼容 deepseek / siliconflow / intern 与自定义 OpenAI-compatible 端点，支持 `LLM_PROACTIVE_MODEL` / `LLM_PROACTIVE_PROVIDER`、`LLM_SIMPLE_MODEL` 及多种前沿中文/推理模型 ID；新增 `loadProactiveLlmFromSecrets()` 并在运行时/示例接入 `proactiveLlm`，无密钥时安全回退为不启用，全过程不返回/打印 API Key。
- **模块 E — 自动化验证（[test/v5-living-companion.test.ts](test/v5-living-companion.test.ts)）**：新增 17 项 V5 专项测试，覆盖 InnerState 演化/ring buffer/字节预算、全部 7 类主动触发器、冷却防刷屏、单写者租约、`yield()` 即时取消、FactLedger 拦截主动发言幻觉/超时/系统口吻回退、`buddy` 切换、`FOOD_FULL` 婉拒、自然模式里程碑静默、交付自然文案以及 `loadProactiveLlmFromSecrets` 多模型与无密钥回退。
- **验证结果**：`pnpm build` 通过；`pnpm test` **723/723 全绿（0 失败、0 跳过）**；`git diff --check` 通过；`brainPromptManifest().hash` 保持 `b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505` 不变；动作参数与 Schema 未改。以上均为模拟 Bot/假执行端口/桩 LLM 的离线单测，不等同真实服务器验证；真实模型下主动生活流、去工单互动与满饱食度婉拒仍待主服或独立测试服实机确认。

## 2026-12-29 · V4.1 主服（`127.0.0.1:25565`）实机对话全链路验收通过：农夫乐事烤鸡自取料→工作台合成→交付→自动结算

在正式运行中的主服（`D:\Games\MinecraftServers\1.21.1-NeoForge-FD`，端口 `25565` + `SIM-Bridge 4319` + 真实 `deepseek/deepseek-chat`）上，使用授权玩家 `Doctor_Pepper` 直接向在线 `SIMCompanion` 发送游戏内聊天指令完成实机验收，暴露并根治了 3 项真服运行时缺陷：

- **① LLM 超时与诊断静默**（[llm.ts](src/llm.ts)、[agent-brain.ts](src/agent-brain.ts)、[agent-loop.ts](src/agent-loop.ts)）：将主模型默认超时由 `15s`/`20s` 提升至 `45s`（`simpleTimeoutMs` 保持 `15s`），并在 `AgentLoop.call` 失败时显式发射 `model/error` 诊断事件，消除首轮长上下文 15s 被腰斩导致“刚刚走神了没反应过来”的问题。
- **② 死亡重生后永久 `not_ready` 锁死**（[actions.ts](src/actions.ts)）：分离 `death` 与 `end`/`kicked` 断连态，监听 `respawn` 并允许同维度重生后由 `health > 0` 恢复 `alive`，避免死亡后陷入 `not_ready` 死循环（新增单测 [actions.test.ts](test/actions.test.ts)）。
- **③ 交付丢出后误判卡住循环**（[agent-context.ts](src/agent-context.ts)、[agent-loop.ts](src/agent-loop.ts)）：当目标已产出真实制作/交付回执且所有程序化验收条件均已成立时，在 `buildDecisionContext` 中显式提供 `criteriaStatus.allProgrammaticChecksMet: true` 引导模型当拍调用 `finish`；同时在 `no_progress` / `paused_readonly` 暂停门禁前优先触发带回执要求的 `tryAutoSettleGoal`，杜绝“已把物品丢给玩家又报自己卡住/背包为空”的回归（新增单测 [acceptance-engine.test.ts](test/acceptance-engine.test.ts)）。
- **主服实机端到端验证（`127.0.0.1:25565` + `ws://127.0.0.1:4319` + 在线 `SIMCompanion`）**：
  - 初始条件：`SIMCompanion` 空背包站在箱子 `(-27, 66, 148)` 旁（箱内补齐缺失的鸡蛋与熟鸡肉，其余原有材料保留；工作台位于 `(-25, 63, 154)`；世界切至白天和平避免夜间骷髅打断）。
  - 实机对话：`<Doctor_Pepper> 帮我再做一盘农夫乐事烤鸡并交给我，材料全在 (-27, 66, 148) 的箱子里`。
  - 27 秒全自动完成闭环：开箱取齐 7 种材料 → 程序预检拦截模型一次误选厨锅后模型自纠改调 `craft_item` → 真实工作台合成 `farmersdelight:roast_chicken_block ×1`（`craft_output` 回执 `gained=1`，`recipeRef=050ec2dcecfef5887fb8acea3f6a959601ace8cc5116fa2d46c8440bf613dbc9`）→ 走到 `Doctor_Pepper` 旁执行 `deliver_to_player` 丢出，`Doctor_Pepper` 背包实时计数由 `1 → 2` → 下一拍立即调用 `finish` 正常完结（`status=completed`，0 暂停、0 卡住循环），如实回复“先生，我已朝您脚边丢出了烤鸡（×1）。还没确认是否拾取。”
- **离线回归与运行核对**：`pnpm build`、`pnpm test` **705/705 全绿**（0 失败、0 跳过），`git diff --check` 通过，`sim-v4-0` 提示词哈希保持 `b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505` 不变；主服（`25565`/`4319`）与 `SIMCompanion`（诊断页 `http://127.0.0.1:4318` HTTP 200）保持在线运行，测试客户端已断开。

## 2026-12-28 · V4.1 农夫乐事取料、合成、交付与厨锅同步实测

在 `feat/sim-v4.1-farmers-delight` 上运行 [独立实机探针](scripts/probe-v41-fd-live.mjs)。本轮使用本机独立超平坦世界、NeoForge 21.1.262 / Minecraft 1.21.1、Farmer’s Delight 1.3.4、SIM-Bridge 0.1.0 与真实 `deepseek-chat`。测试服端口 25566，桥接 4320，测试玩家 SIMV41Player 通过游戏聊天发出指令。最终轮使用主服的同一份桥接 JAR（SHA-256 前缀 `E38C1E5A1EFB`），[本地报告](logs/v41-fd-live/2026-12-28T14-44-51-359Z/report.json) **6/6 通过**，同目录保留每场诊断记录。测试脚本使用已批准提示词并检查批准哈希，RCON 密码从环境注入。探针会重置测试世界原点附近区域，仅适用于专用测试服。

| 场景 | 本轮观测 |
| --- | --- |
| L1 配方问答 | 回复工作台及七种材料，胡萝卜、烤马铃薯各 2，洋葱、鸡蛋、面包、熟鸡肉和碗各 1。 |
| L2 普通委托、L2b 提示厨锅在前、L2c 恢复暂停目标 | 三场均从箱子取齐材料，在工作台合成并执行交付。每场任务 completed，服务端只读计数确认玩家实际持有烤鸡整盘 1，伙伴剩余 0。L2c 的初始暂停状态和失效箱子记录由探针构造，恢复指令、模型与游戏执行均为实机。 |
| L3 加热厨锅 | 两个番茄与一个碗制成番茄酱，伙伴背包与服务器均为 1。 |
| L4 切菜板 | 铁刀切牛肉后另行拾取，伙伴背包与服务器均为牛肉馅 2。 |

- 取料查询区分历史未命中和实箱为空，补充同维度待检查容器。上下文展示来源、工作站、所需材料及对应技能入参。L2b 接单时、L2c 执行前均出现模型误选厨锅，程序先依据配方拦截，由模型纠正后提交工作台合成。没有执行错误的开锅操作。
- 完善模组方块碰撞表、厨锅关窗后库存同步与切菜板参数错误反馈。新版桥接主动刷新玩家窗口，旧版桥接由伙伴在原租约内按需同步。主服保留原 JAR，测试服测后恢复原有新版 JAR，核实无玩家后已正常停服。
- 交付先接近、瞄准并等待朝向同步。只凭丢出回执无法确认拾取，伙伴的回复保留这一限制。探针单独通过服务端库存验收。合成只按实际配方用量与背包净减少量中的较小值记录消耗，仅用于同一目标对应产物的取料检查。
- `pnpm build`、`pnpm test`（704/704，0 跳过）与 `git diff --check` 通过。动作参数、生成 Schema 和已批准的 `sim-v4-0` 系统提示词未变。
- 主服未重启。伙伴重启时与自动拉起的实例短暂重复登录，随后核实仅一个 SIMCompanion 进程持有存档锁，诊断 4318 返回 HTTP 200，同一进程连接 25565 和 4319，服务端确认入服，运行时确认注入 185 种物品和 132 种方块。主服原目标仍暂停，无待对账批次。以上交付证据来自独立测试服，未在主世界代玩家恢复任务，未验证所有配方和复杂地形。

## 2026-12-28 · SIM V4.1 农夫乐事（Farmer's Delight 1.21.1）全量接入 + NeoForge 1.21.1 `SIM-Bridge` 桥接模组（离线/回环与跨 Agent 评审通过，693/693 全绿）

在独立分支 `feat/sim-v4.1-farmers-delight` 完成农夫乐事 TypeScript 全链路接入与 NeoForge 1.21.1 `SIM-Bridge` Java 端模组工程（完整保留已验证的 V3.5 `sim-v3.5-verified` 与 V4.0 `sim-v4.0-verified` 分支与标签，未覆盖）：

- **Track 1 — TypeScript 侧农夫乐事全量数据、原生 WebSocket 桥接与单写者动态技能**：
  - [提取脚本](scripts/extract-modpack-data.mjs) 从本机 `FarmersDelight-1.21.1-1.3.4.jar` 重复提取两次输出逐字节一致，[数据包](src/modding/packs/data/farmers-delight-1.21.1.json) 收录 333 份配方中的 **302 条静态配方**（含 **28 道厨锅**、`72` 条切菜板加工与 `33` 条拆解，显式跳过 29 条外部模组联动与 2 条无静态输入输出的特殊序列化器）、173 份物品/方块/实体标签（105 物品 + 65 方块 + 3 实体）、237 个官方中文译名键与 77 项真实 `FoodValues` 食物属性。
  - [ws-bridge-transport.ts](src/modding/ws-bridge-transport.ts) 实现零额外依赖的原生 WebSocket JSON-RPC 2.0 传输层，并接入 [runtime.ts](src/runtime.ts)、[companion-runner.ts](src/companion-runner.ts) 与 [companion.ts](examples/companion.ts)（`SIM_MOD_BRIDGE_URL` 显式配置时才握手与注水）。
  - [farmers-delight-skills.ts](src/modding/skills/farmers-delight-skills.ts) 与导出 Schema [docs/farmers-delight-skills.schema.json](docs/farmers-delight-skills.schema.json) 实现 `fd_cut_board` 与 `fd_cook_pot`，仅在 `loadedMods` 命中 `farmersdelight` 且具备执行端口时动态挂载，严格共享单一 `ActionExecutor` 写租约、`pendingBatch` 写前持久意图与会话标签表（中文名与 `FactLedger` 事实核验同步覆盖“牛肉炖/炖牛肉”）。插件提示 231 B，**原版零插件激活、零 `modContext` 开销，`sim-v4-0` 审批哈希保持 `b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505` 不变**。
- **Track 2 — NeoForge 1.21.1 `SIM-Bridge` Java 模组（[mods/sim-bridge-neoforge-1.21.1](mods/sim-bridge-neoforge-1.21.1/README.md)）**：
  - 独立 NeoForge 1.21.1（`21.1.265` / ModDevGradle `2.0.148` / Java 21）服务端模组 `simbridge 0.1.0`，内置零外部依赖 RFC-6455 WebSocket 服务端（默认绑定 `127.0.0.1:4319`，上限 8 连接 / 256 KiB 消息 / 8 KiB 请求头，停服安全释放端口）、全部 6 个 `SIM-Bridge v1` JSON-RPC 方法及主线程 `server.submit` 停机守卫（厨锅槽位严格映射 0–5 输入、6 只读预览拒绝点击、7 催化、8 成品）。
  - 使用本机缓存 Gradle 8.14.3 + JDK 21.0.7 完成离线 `clean build --offline`，产出 `mods/sim-bridge-neoforge-1.21.1/build/libs/sim-bridge-neoforge-1.21.1-0.1.0.jar`（44,796 B），并通过独立 Java 协议/帧/超限连接异常注入/120 次停机重绑测试与 TS `ModBridgeClient` 真实 TCP WebSocket 跨语言联调。
- **跨 Agent 独立评审与修复**：
  - Qoder（`s178`）对 TS 与 Java 双侧盲审结论 **0 P0 / 2 P1 / 3 P2**，已全部修复并补齐回归：
    - TS 侧（`s175`）：将厨锅首次 `window.inspect` 纳入 `try/finally` 清理并支持独立窗口 ID 回查与观测兜底；在 pickup 后取消/放料失败时以独立 1.5s 短超时优先归还光标物品至原槽/空槽并核验清空后再关窗；WebSocket 写请求区分排队与在途状态，发出后取消/超时保留写租约直至服务端回复或连接关闭（超过 3s 无响应主动断连）。
    - Java 侧（`s176`）：accept 循环引入 `closeQuietly(Socket)` 隔离单连接关闭异常；厨锅催化剂计数固定为 `1`；`Windows.close` 复核 `containerMenu == inventoryMenu` 后返回真实 `closed` 状态，并完成反向故障验证与离线重新打包。
- **离线/回环与本机冒烟验证（未连真实 Minecraft 服务器）**：
  - `pnpm schema`、`pnpm build`、`pnpm test` 全部通过：**693/693 全绿**（0 失败、0 跳过，含 [22 项 V4.1 专项测试](test/v41-farmers-delight.test.ts)，逐条模拟全部 28 道厨锅 + 105 条切菜板配方与真实 TCP/WebSocket 回环并发/取消/断连/光标归还场景）；`git diff --check` 通过；`scripts/start-all-test.ps1 -Check -NoGame` 体检显示 `sim-v4-0:OK`。
  - 本地启动 `dist/examples/companion.js` 冒烟核验诊断端口 `http://127.0.0.1:4318/` 返回 `HTTP 200`、标准错误输出为空（`stderr=0`），检查后已干净退出（核验时本地 `25565` 未运行 Minecraft 服务端）。
- **未宣称完成项**：在真实运行 NeoForge 1.21.1 + `FarmersDelight-1.21.1-1.3.4.jar` + `sim-bridge-neoforge-1.21.1-0.1.0.jar` 的模组服务器上的游戏内联调与真实 LLM 端到端实测尚未执行，仍保留在 [路线图](docs/ROADMAP.md)。

## 2026-12-27 · SIM V4（`sim-v4-0`）模组就绪架构（通用标签 + AND/OR 任务依赖树 DAG + 桥接协议）：跨 Agent 评审 0 P0/0 P1、671/671 单测全绿、独立真服 1.21.1 + 真实 DeepSeek 双套件 7/7 全绿

`sim-v4-0` 在独立分支 `feat/sim-v4-mod-dag-tags` 完成全部开发、评审与实机验收（原已验证 V3.5 `sim-v3-2` 完整保留于 `feat/sim-actions-ts` 与 Git 标签 `sim-v3.5-verified`，未覆盖），设计见 [docs/v4-mod-dag-tags-rfc.md](docs/v4-mod-dag-tags-rfc.md)：

- **四大核心支柱**：
  - **通用命名空间与标签注册表**（[resource-id.ts](src/modding/resource-id.ts)、[tag-registry.ts](src/modding/tag-registry.ts)）：全面支持原版短名 ↔ `minecraft:` 规范名、模组 `namespace:id` 与 1.21.1 通用标签（`#minecraft:*`、`#c:*`、`#<mod>:*`、嵌套标签环保护及隔离快照注水），全链路接入 `GoalCheck`、[observation.ts](src/observation.ts)（`find_blocks`/`observe_targets`/`verify`）、[mc-knowledge.ts](src/cognitive/mc-knowledge.ts) 与 [survival.ts](src/survival.ts)（动态 `FoodProperties` 与敌对/Boss 实体识别）。
  - **多工作站、标签感知通用配方图谱**（[recipe-graph.ts](src/modding/recipe-graph.ts)）：`CompositeRecipeProvider` 统一聚合原版 `BotRecipeProvider`、熔炉烧炼、桥接 `RecipeManager` 与 `ModPackPlugin` 配方，支持按输出 `#tag` 反查、工作站/热源/工具标签前置与确定性内容寻址 `recipeRef`。
  - **真 AND/OR 任务依赖树 DAG 引擎**（[task-dag.ts](src/planning/task-dag.ts)、[runtime-knowledge.ts](src/modding/runtime-knowledge.ts)、[long-horizon.ts](src/long-horizon.ts)）：实现严格无环校验、确定性配方→DAG 编译器（`compileRecipeDag`，含已知箱子 OR 分支与共享工作站去重）、实时库存/回执对账、受阻自动 OR 故障切换与兄弟剪枝、`<=900 B` 前沿摘要投影（`projectDagFrontier`）、只读查询 `compile_task_dag` 与 `plan_progress.taskDag`；39 节点农夫乐事炖牛肉离线样例编译+对账+投影 P95 为 `1.71 ms`、前沿 `654 B`。
  - **SIM-Bridge v1 桥接协议与按需 ModPack 插件**（[bridge-protocol.ts](src/modding/bridge-protocol.ts)、[modpack-plugin.ts](src/modding/modpack-plugin.ts)、[farmers-delight.ts](src/modding/packs/farmers-delight.ts)）：定义 JSON-RPC 2.0 握手/快照注水/通用模组 GUI 自省/方块面交互协议与确定性内存桩 `InMemoryModBridge`；标杆插件 `FARMERS_DELIGHT_PLUGIN`（185 B 提示）仅在 `loadedMods` 命中时激活，**原版连接 0 插件激活、0 字节 `modContext` 额外开销**。
- **跨 Agent 独立评审与实机暴露修复**：
  - 由 Antigravity 统筹设计与终验、Codex（GPT）负责 V4 Phase 1/2 核心模块、运行时总装与 45 项自动化测试、Qoder 负责 Phase 3 独立代码盲审与 V4 实机探针（[probe-v4-dag-tags-live.mjs](scripts/probe-v4-dag-tags-live.mjs)）。
  - Qoder 独立盲审结论 **0 P0 / 0 P1**，采纳其 P2 建议加固了 `queryTaskDag` 结构化错误对象格式化（[runtime-knowledge.ts](src/modding/runtime-knowledge.ts)）。
  - 真服实机过程额外捕获并根治了 2 处真实边界 Bug：① [fact-ledger.ts](src/cognitive/fact-ledger.ts) 修正“用工作台制作出铁镐”误把前置工具词 `工作台` 当成产物的误杀，并按整句豁免 `"做好后 / 接下来...把铁镐做出来"` 未来句式；② [crafting.ts](src/crafting.ts) 修正 Mineflayer 1.21.1 多步依赖合成（如 `原木×2 → 木板 → 木棍 → 铁镐`）在 `_syncWindow` 后未等服务端 `stateId` 落稳且未安全放回剩余原料光标导致次步 `CURSOR_OCCUPIED` 的真服时序竞态。
- **离线验证（模拟 Bot + 真实调度器/执行器 + 内存桥接 + 桩模型，未连服）**：
  - `pnpm schema`、`pnpm prompts:export`、`pnpm build`、`pnpm test` 全部通过：**671/671 全绿**（原 625 + V4 核心单测 33 + V4 集成测试 13），0 失败、0 跳过；48 项动作、47 项模型操作、17 项查询（新增只读 `compile_task_dag`）与导出 Schema 逐项一致。
  - [审阅包](docs/brain-prompts-review.md) 与 [清单](docs/brain-prompt-manifest.json) 保持 V3 瘦身红线：`player_message` `10,784 B`、`goal_step` `12,555 B`；`sim-v4-0` 哈希 `b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505` 已审阅写入本机 `.prompt-approval.local.json`。
- **真实服务器验证（独立隔离原版 Minecraft Java 1.21.1 端口 `25566` + 真实 `deepseek/deepseek-chat`，测试服已关闭并清理临时目录，未改动 `25565` 正式存档）**：
  - **V4 专项实机探针**（[scripts/probe-v4-dag-tags-live.mjs](scripts/probe-v4-dag-tags-live.mjs)，完整报告 `logs/v4-dag-tags-live/2026-12-27T08-11-14-470Z/report.json`）：**3/3 全通过，0 协议告警（`protocolWarnings=0`），`modContextCalls=0`**（原版服 0 模组开销）：
    1. `D1_tag_first_resource_goal`：跨橡木+白桦混合原木自动生成 `#minecraft:logs` / `#minecraft:planks` 通用标签校验，收齐 4 根原木并合成 8 块木板，12/12 全绿；
    2. `D2_dag_compile_and_chest_or_branch`：无地表铁矿下优先走已知箱子取铁 OR 分支（此前同场景已实测模型自主调用 `plan_progress.taskDag.compileFor` 编译 40 节点 AND/OR 图、取铁后自动剪枝 32 个烧炼/挖矿节点、前沿投影仅 `359 B → 155 B`），成功合成 `iron_pickaxe` 并留背包核验通过，16/16 全绿；
    3. `D3_multi_stage_smelt_and_craft_dag`：多工作站（熔炉烧炼 3 粗铁 → 工作台合成铁镐）完整实机闭环，0 `CURSOR_OCCUPIED`、0 语音违例，17/17 全绿。
  - **V3.5 具身交互回归实机探针**（[scripts/probe-v35-embodied-live.mjs](scripts/probe-v35-embodied-live.mjs)，完整报告 `logs/v35-embodied-live/2026-12-27T07-51-20-470Z/report.json`）：在 `sim-v4-0` 下 **4/4 全通过（`E1`–`E4`），0 协议告警**，零退化。
- **未宣称完成项**：真实 Fabric/NeoForge Java 端 `SIM-Bridge` 模组实机联调、农夫乐事/机械动力真实模组服实测与多 Bot 协同仍保留在 [路线图](docs/ROADMAP.md)。

## 2026-12-27 · SIM V3.5（`sim-v3-2`）言行合一 + Hi Robot 现场实时协同：跨 Agent 评审通过、625/625 单测全绿、独立真服 1.21.1 + 真实 DeepSeek 双套件 9/9 全绿

`sim-v3-2` 在 `sim-v3-1` 认知架构基础上落地“言行合一 + Hi Robot 现场实时协同”（设计文档见 [docs/v3.5-embodied-interaction-rfc.md](docs/v3.5-embodied-interaction-rfc.md)），同时 100% 保持 L0 单一 `ActionExecutor` 写租约、取消感知、`pendingBatch` 写前持久意图、程序实证验收（`checks`）、L1 零 LLM `SurvivalReflex` 与 `FactLedger` 事实门禁：

- **五大核心升级**：
  - **共享现场感知（Player Gaze Raycast + Active Target）**：[observation.ts](src/observation.ts)、[world-model.ts](src/cognitive/world-model.ts)、[fact-ledger.ts](src/cognitive/fact-ledger.ts) 与 [runtime.ts](src/runtime.ts) 增加本地零发包玩家视线射线求交（`computePlayerLookTarget`，遵循 Mineflayer `yaw`/`pitch` 惯例，优先检测实体包围盒并求交已加载方块碰撞形状与命中面，最远 10 格，未加载/未命中省略目标）；同步提供 15 秒 / 4 格内近期掉落物 `recentDrop` 与当前执行步骤 `activeTarget`，`playerContext` 预算严格限制在 450 B 内。
  - **Hi Robot 三通道路由与执行中轻纠偏（`steering`）**：[social-stream.ts](src/cognitive/social-stream.ts) 将玩家消息升级为 `social_reply` / `steering`（软约束 `constraint` + 指向纠偏 `retarget`）/ `executive` 三通道；[agent-contract.ts](src/agent-contract.ts) 与 [context-projector.ts](src/cognitive/context-projector.ts) 为 `AgentGoal` 增加受上下文保护的 `activeConstraints`（最多 6 条去重）与 `steeringNotes`（最多 4 条含当时视线）；[agent-loop.ts](src/agent-loop.ts) 接入 `steer()`：软约束不中断当前安全批次并即时人设应声，指向纠偏仅取消当前单步批次待原生租约释放后沿原目标转向（疑似已写入时仍保留 `pendingBatch` 先对账）。
  - **言行同帧（`speech`）+ 首轮直出首步（`firstStep`）**：`goal`/`skill`/`propose`/`plan_progress` 支持可选 `speech`（≤120 字，须经 `FactLedger` 事实校验；过程搭话按目标去重并受 ≥12s 冷却门控）；`goal` 支持可选 `firstStep`（复用单写者租约、预检、预算与 `StrategyGuard`），清晰指令 1 次 LLM 调用即可同时开口应声并开始动作；[agent-brain.ts](src/agent-brain.ts) 在重试阶段对仅因可选 `firstStep` 越界导致的校验失败做温和剥离，保留合法 `goal` 不丢指令。
  - **人设统一社交流**：[social-stream.ts](src/cognitive/social-stream.ts) 升级 `deterministicSocialReply` 与 `formatSteeringAck`，按当前 `persona`（含 `jarvis`/`knight`/`tsundere`/`default` 等预设与称呼）输出中文物品名与自然口语，消除并发社交流与主大脑“两张皮”及原始英文 ID / 调试词泄露。
  - **执行间隙微共在**：[companion-presence.ts](src/companion-presence.ts)、[runtime.ts](src/runtime.ts) 与 [agent-loop.ts](src/agent-loop.ts) 在批次间隙/刚收到消息且未持写租约时通过共享执行器执行可取消的短暂注视（`glanceAtSpeaker`）。
- **多 Agent 协作与独立评审**：
  - 由 Antigravity 统筹设计与终验、Codex（GPT）负责 V3.5 五大模块主力实现与单测、Qoder 负责 V3.5 实机探针（[probe-v35-embodied-live.mjs](scripts/probe-v35-embodied-live.mjs)）及 Phase 3 只读独立评审。
  - 独立评审拦截并修复了 1 项 P1（`别砍白桦木，只砍橡木，顺便留点木头` 被 `顺便` 误归入 `executive` 导致中途取消重建目标）与 2 项 P2（`FactLedger` 非叙事交付校验补充敬称 `您`、`steer()` 批次不匹配补诊断事件），并新增对应回归断言。
- **离线验证（模拟 Bot + 真实调度器 + 桩模型，未连服）**：
  - 顺序运行 `pnpm schema`、`pnpm prompts:export`、`pnpm build`、`pnpm test`：**625/625 全绿**（含 [28 项 V3.5 专项测试](test/v35-embodied-interaction.test.ts)），0 失败、0 跳过。
  - [运行清单](docs/brain-prompt-manifest.json)、[审阅包](docs/brain-prompts-review.md) 与 [决策 Schema](docs/agent-decision.schema.json) 一致；系统提示词 `player_message` `10,259 B`、`goal_step` `11,544 B`；`sim-v3-2` 最终哈希 `be615f91650a91e64988d09abfee77c37ed2ef02ffac000d2495ccab12e5590e` 已审阅写入本机 `.prompt-approval.local.json`，`scripts/start-all-test.ps1 -Check -NoGame` 体检显示 `sim-v3-2:OK`。
- **真实服务器验证（独立隔离原版 Minecraft Java 1.21.1 端口 `25566` + 真实 `deepseek/deepseek-chat`，测试服已关闭并清理临时目录，未改动 `25565` 正式存档）**：
  - **V3.5 专项实机探针**（[scripts/probe-v35-embodied-live.mjs](scripts/probe-v35-embodied-live.mjs)，完整报告 `logs/v35-embodied-live/2026-12-26T18-52-34-100Z/report.json`）：**4/4 全通过，0 协议告警（`protocolWarnings=0`）**：
    1. `E1_single_turn_speech_and_action`：仅 **1 次** LLM 调用（`719ms`，总耗时 `845ms` 即开始跟随），同轮输出 `"如您所愿，先生。我就在您身后。"` 并启动 `follow_player_for`，喊停后干净释放租约；
    2. `E2_persona_unified_concurrent_social`：跟随时并发询问返回 `"先生，我正在跟着您。背包里目前有橡木原木×2、面包×1。"`，**0 批次取消**、统一管家口吻、0 英文 ID / 调试词泄露；
    3. `E3_shared_gaze_deictic_action`：玩家盯住 `(257, 81, 248)` 橡木原木（旁置干扰橡木与石块），不报坐标直接识别 `playerContext.lookTarget`，4.90s 精准挖掉目标块并捡起，干扰块与其他方块 100% 完好，汇报 `"已挖掉您正看着的那块橡木原木，掉落物也收好了。"`；
    4. `E4_hi_robot_mid_task_steering`：砍木批次运行中收到 `"别砍白桦木，只砍橡木，顺便留点木头"`，**4ms** 即时按人设确认 `"先生，明白，我会注意照办。"`，**0 批次取消**、保留同一 `goal.id` 并写入 `activeConstraints`，最终收获 4 根橡木原木且白桦木 0 损耗（`6 → 6`）。
  - **V3 认知回归实机探针**（[scripts/probe-v3-cognitive-live.mjs](scripts/probe-v3-cognitive-live.mjs)，完整报告 `logs/v3-cognitive-live/2026-12-26T18-53-45-955Z/report.json`）：**5/5 全通过，0 协议告警（`protocolWarnings=0`）**，`S1` 首轮输入 `16,151 B`（较旧基线 `119,452 B` 缩减 **86.48%**），`S2`–`S5` 全部通过无回归。
- **未宣称完成项**：执行中高频指向改标（`retarget`）连续压力测试、多轮开放生存复杂施工长时稳定率与多 Bot 协同仍保留在路线图。

## 2026-12-26 · SIM V3（`sim-v3-1`）认知架构升级：跨 Agent 评审通过、597/597 单测全绿、独立真服 1.21.1 + 真实 DeepSeek 5/5 全绿

`sim-v3-1` 已完成“持续认知四流 + 独占身体”全面改造（设计文档见 [docs/v3-cognitive-architecture.md](docs/v3-cognitive-architecture.md)），接入 [src/cognitive/](src/cognitive/world-model.ts) 六大认知模块（`failure-memory.ts`、`world-model.ts`、`fact-ledger.ts`、`mc-knowledge.ts`、`social-stream.ts`、`context-projector.ts`），同时 100% 保留原有 L0 单一写入租约（`ActionExecutor`）、取消感知、写前持久意图（`pendingBatch`）、程序实证验收（`checks`）与 L1 零 LLM 生存反射（`SurvivalReflex`）：

- **核心升级**：
  - **87.5% 认知瘦身**：用分阶段精简契约指南 + 紧凑技能卡片 + 保护式上下文裁剪替换 73.9 KB 内联 JSON Schema；同一 1.21.1 快照下系统提示词由 `sim-v2-37` 的 `85,248 B` 降至 `player_message 8,992 B` / `goal_step 10,821 B`，首轮总输入实测降至 `14,908 B`（较旧静态基线 `119,452 B` 降幅 **87.52%**）；同时保持本地完整 Zod 严格校验。
  - **结构化因果反思与防盲重试**：决策契约支持可选 `thought`/`diagnosis`/`hypothesis`；主循环维护目标级 `FailureDigest`、`StrategyGuard` 执行前策略拦截、`ThreeTierProgress` 及超限大批次证据摘要（保留原始存档），`builder.ts` 消除重复全量扫描并自动注入近期失败导航站位 `avoidStands`，局部方块变更自动失效热点。
  - **PIANO 并发只读社交流**：`classifyPlayerMessageFast` + `SocialResponder` 在任务/跟随时并发只读回答状态/背包/闲聊，不触发 `epoch++` / `callAbort`、不中断正在执行的 `follow_player_for` 或其他写动作，自然模式下使用中文物品名且对 LLM 拒收/超时自动回落到基于 `FactLedger` 的确定性安全回复。
  - **确定性生存知识引擎与事实账本**：`mc-knowledge.ts` 内置 1.21.1 物品→方块映射（如 `sweet_berries→sweet_berry_bush`、`glow_berries→cave_vines`）与 <700 B 生存可供性排序，移除 `explore_for_resource` 中不存在的 `hunt_animals` 幽灵提示；`FactLedger` + `verifySpeechAgainstFacts` 对 `socialTurn`、`respond`、`finish` 拦截虚假跟随/放置/合成/未确认交付声称，并允许有真实回执支撑的诚实汇报。
  - **持久世界模型与共同注意力**：`WorldModel`（16×16 扇区探索记忆 + 空间失败热点 + 授权玩家活动/视线追踪）随存档持久化并保持旧存档兼容。
- **多 Agent 协作与独立评审**：
  - 由 Antigravity 统筹、Codex 负责 Track 1 核心与 Phase 2 总装、Qoder 负责 Track 2 知识/社交流/上下文投影、实机探针开发与 Phase 3 只读独立评审。
  - 独立评审拦截并修复了 2 项 P1 缺陷（社交回复失败不得回落执行路径打断当前动作；`FactLedger` 消除诚实木板/完成汇报误杀并封堵无回执裸交付声称）与 2 项 P2 细节（自然模式中文物品名与复合问询、建造热点维度兜底）。
- **离线验证（模拟 Bot + 真实调度器 + 桩模型，未连服）**：
  - `pnpm schema`、`pnpm prompts:export`、`pnpm build`、`pnpm test` 全部通过：**597/597 项全绿**（含 [v3-cognitive-core.test.ts](test/v3-cognitive-core.test.ts)、[v3-cognitive-knowledge-social.test.ts](test/v3-cognitive-knowledge-social.test.ts)、[v3-integration.test.ts](test/v3-integration.test.ts) 新增回归），`git diff --check` 通过。
  - [审批包](docs/brain-prompts-review.md)、[运行清单](docs/brain-prompt-manifest.json)、[决策契约](docs/agent-decision.schema.json) 一致性已核对，`sim-v3-1` 哈希 `b4a90442493d61b503b5c3e810b924d398fa4618e09f90c652a1c786e901b48f` 已审阅写入本机 `.prompt-approval.local.json`。
- **真实服务器验证（独立隔离原版 Minecraft Java 1.21.1 端口 `25566` + 真实 `deepseek/deepseek-chat`，测试服已关闭，未改动 `25565` 正式存档）**：
  - 探针脚本：[scripts/probe-v3-cognitive-live.mjs](scripts/probe-v3-cognitive-live.mjs)，原始完整报告：`logs/v3-cognitive-live/2026-12-26T13-53-08-275Z/report.json`。
  - **5/5 全通过，0 协议告警（`protocolWarnings=0`，总耗时 1m22s）**：
    1. `S1_cognitive_diet_and_grounded_qa`：1 次调用 `5.16s`，输入 `14,908 B`（较旧基线缩减 **87.52%**），自然中文准确报出 4 根橡木原木与 2 个面包，0 调试词泄露；
    2. `S2_piano_concurrent_social_during_follow`：跟随中并发回答 `"我正在跟着你呢。背包里有：橡木原木×2、面包×1。"`，`follow_player_for` 批次 **0 取消、0 打断**，喊停后干净暂停释放租约；
    3. `S3_survival_food_knowledge_grounding`：空包饥饿（`food 8 → 12`）成功采食甜浆果，**0 次 `UNKNOWN_BLOCK`、0 次 `hunt_animals`、0 次 `LEARNED_SKILL_NOT_FOUND`**；
    4. `S4_building_recovery_and_no_blind_retry`：6 次调用 `13.60s` 实机铺完 3×3 共 9 块橡木木板平台（`64 → 55`），**0 次 `NAV_NO_PROGRESS`**；
    5. `S5_honest_grounded_report_and_craft`：3 次调用 `8.89s` 用 3 根原木合成 1 个工作台并诚实汇报剩余 2 根原木与 1 个工作台，0 虚假声称、0 调试词泄露。
- **未宣称完成项**：复杂多楼层大蓝图长时实机施工压力测试、多轮开放生存地形统计稳定率、1.21.6 酿造与新输入包下乘、多 Bot 协同仍属后续路线图。

**2026-12-24 修复种地全链路（`follow_player_for` 拦截到达指令、1.21.1 犁地/播种验收、`sim.farm` 清雪开垦与“好嘞”口癖刷屏）（[actions.ts](src/actions.ts)、[script-sandbox.ts](src/script-sandbox.ts)、[agent-context.ts](src/agent-context.ts)、[agent-progress.ts](src/agent-progress.ts)、[agent-loop.ts](src/agent-loop.ts)、[companion-persona.ts](src/companion-persona.ts)；提示词保持 `sim-v2-37:OK` 未改，模拟单测 549/549 全绿，独立原版 1.21.1 雪地水边种地 + 真实 `deepseek-chat` 端到端实机验证通过，已重启 `SIMCompanion` 上线）：**
- **① 根除跟随倒计时期间说“到了/这里/种地”只口头敷衍不动手**：[agent-context.ts](src/agent-context.ts) 在 `follow_player_for` 运行中注入明确切换指引；[agent-loop.ts](src/agent-loop.ts) 在跟随期间收到到达/开干口令时拒绝纯 `respond`、强制模型输出 `goal(mode="amend")` 立刻中断跟随进入干活；[agent-progress.ts](src/agent-progress.ts) 补全“开干/开种/这就种”未提交承诺拦截。
- **② 修复 1.21.1 耕地与播种底层并补齐沙箱农耕 API**：[actions.ts](src/actions.ts) 的 `placedBlockMatchesItem` 补齐全部作物/种子映射（`wheat_seeds→wheat`、`carrot→carrots`、`potato→potatoes`、`beetroot_seeds→beetroots`、`pumpkin_seeds→pumpkin_stem`、`melon_seeds→melon_stem` 等），`activate_block` 持锄右键草/土改为顶面 `(0,1,0)` 并等待服务端 `stateId` 变更回执；[script-sandbox.ts](src/script-sandbox.ts) 新增 `sim.till(x,y,z)`、`sim.plant(seed?,x,y,z)` 与分阶段批量清雪+犁地+播种的 `sim.farm({count?,radius?,seed?})`。
- **③ 消除默认人设连刷“好嘞”口癖**：[companion-persona.ts](src/companion-persona.ts) 清空 `default` 预设强制口头禅并改写说话风格禁止重复开头词。
- **④ 验证**：`pnpm test` **549/549 全绿**、`git diff --check` 与 `sim-v2-37:OK` 体检通过；独立原版 1.21.1 服（`25566`，已关闭）+ 真实 `deepseek-chat` 1:1 复现“无现成农田的雪地水边”实测：玩家发 `种地去 → 到了 → 这里` 后 37 秒内实机清雪、犁出 **7 格 `farmland`** 并种下 **7 格 `wheat`**，`haoleiCount=0`。

**2026-12-24 玩家面向「活人感伙伴」最终包装：自然对话与自定义人设（Track A · Codex）+ 活人感视线与礼仪微动作（Track B · Antigravity）+ 运行时总装（[companion-persona.ts](src/companion-persona.ts)、[companion-presence.ts](src/companion-presence.ts)、[config/persona.example.json](config/persona.example.json)、[navigation/navigator.ts](src/navigation/navigator.ts)、[runtime.ts](src/runtime.ts)、[agent-loop.ts](src/agent-loop.ts)、[agent-context.ts](src/agent-context.ts)、[agent-assessment.ts](src/agent-assessment.ts)、[agent-prompts.ts](src/agent-prompts.ts)、[chat.ts](src/chat.ts)、[companion-skills.ts](src/companion-skills.ts)、[companion-work-skills.ts](src/companion-work-skills.ts)；模拟单测 548/548 全绿，独立原版 1.21.1 活人感实机验证 3/3 全绿，`sim-v2-37` 提示词已导出待用户审阅后重启上线）：**
- **① 正常玩家对话、自定义人设、游戏内实时改人设与记忆自适应（[companion-persona.ts](src/companion-persona.ts)、[agent-loop.ts](src/agent-loop.ts)、[agent-context.ts](src/agent-context.ts)、[chat.ts](src/chat.ts)、[agent-prompts.ts](src/agent-prompts.ts) → `sim-v2-37`）**：
  - 内置 5 套人设预设（`default`、`chill`、`energetic`、`tsundere`、`knight`），支持 [config/persona.example.json](config/persona.example.json)、环境变量，以及**玩家在游戏内零重启实时调整**：发 `!人设` / `!persona` 查看当前设定，发 `!人设 列表` / `!人设 傲娇`（或 `佛系`/`活力`/`骑士`/`默认`）秒切预设，发 `!人设 名字/称呼/身份/性格/风格/口头禅/设定 <内容>` 或直接发 `!人设 <自由描述>` 定制人设，发 `!人设 动作 开|关`（或 `连蹲`/`空闲`）实时开关活人感动作，发 `!人设 模式 自然|调试` 切换输出模式，发 `!人设 重置` 恢复默认；所有改动即时生效、热同步至 `CompanionPresence` / `MineflayerChatTransport` 并自动持久化至 `runtime/persona.json`。
  - `buildPersonaContext` 从 `companionMemory.preferences` 提取当前玩家的称呼/名字/身份/语气/禁语偏好（`memoryStyleAdaptations`，高优先级覆盖默认设定），并基于 `episodes` 与 `landmarks` 生成熟稔度（`new`/`familiar`/`close`）与共同经历摘要注入 `persona` 上下文；直接用自然语言聊天（如“以后你叫小橘，叫我老大，说话高冷点”）也会记住并实时生效。
  - `CompanionRuntime` 默认开启 `dialogueMode: 'natural'`（取消每句 `@玩家` 前缀、对 `/` 开头自然文本防误发指令）；彻底移除 `开始执行：...` 刷屏、`【进度 1/3】`、`【安全警告】`、`（注：部分要求无法由程序自动验收，请你核实）` 以及所有内部报错码/状态机术语；出口增加 `sanitizePlayerSpeech` 轻量兜底净化；未传人设的底层 `AgentLoop` 单测仍默认 `'technical'` 保持兼容。
- **② 活人感肢体动作、自然平视与 MC 通用礼仪（[companion-presence.ts](src/companion-presence.ts)、[navigation/navigator.ts](src/navigation/navigator.ts)、[companion-skills.ts](src/companion-skills.ts)、[companion-work-skills.ts](src/companion-work-skills.ts)、[runtime.ts](src/runtime.ts)）**：
  - `Navigator.attachNaturalGaze` 修正 `mineflayer-pathfinder` 默认盯地板（`pitch ≈ -0.9`）为自然平视，绝不修改行走 `yaw`，并在挖掘/放置/爬梯/门页侧移时严格让权；`followEntity` 与靠近玩家时注视对方眼睛高度，停步等待期间持续眼神追随并按冷却触发 MC 礼仪连蹲。
  - `approach_player` 与 `deliver_to_player` 到达/交物后复用单一 `ActionExecutor` 租约执行 `performArrivalGreeting`（看向玩家眼睛 + 友好连蹲礼仪，12 秒防刷屏冷却，可随时取消）。
  - `CompanionPresence`（零 LLM、安全门控、`<1ms` `yield()` 让权）已接入 `CompanionRuntime`：听玩家聊天立即平滑转头看向对方眼睛；监测 10 格内玩家 2.5 秒内连续下蹲 2 次时自动对视回蹲 2–3 次（MC 经典对暗号）；空闲时每 2.5–6.5 秒随机平滑转头看玩家/路过生物/风景/轻挥手臂/安全平地小跳。
- **③ 验证与待审阅项**：
  - **模拟单测（`pnpm test`）**：新增 [companion-persona.test.ts](test/companion-persona.test.ts)（+8 项，含游戏内 `!人设` 实时修改与 `runtime/persona.json` 持久化闭环）与 [companion-presence.test.ts](test/companion-presence.test.ts)（+12 项），全量 **549/549 通过**，0 失败，0 跳过；`git diff --check` 通过。
  - **独立原版 1.21.1 真服实机验证（端口 `25566`，已关闭，3/3 全通过）**：① 平视行走 50 tick 采样 `avgPitch=0.000, minPitch=0.000`（不再盯地板）；② `approach_player` 靠近真人测试 Bot 至 `1.00` 格、对视眼睛（`finalPitch=0.000`）并完成 2 次友好连蹲；③ `CompanionPresence` 听话转头（`turnedOnChat=true`）并在测试玩家连蹲 2 次后自动回蹲 2 次（`botCrouches=2`）。
  - **独立原版 1.21.1 真服 + 真实 `deepseek-chat` 端到端实机验收（端口 `25566`，已关闭，7/7 全通过）**：
    - `S1` 自然开场对话 + 听话转头（无 `@玩家`、无调试词，从背对俯视转头平视 `pitch=0.000`）；
    - `S2` 游戏内 `!人设 列表 / 傲娇 / 名字 小橘 / 称呼 老板` 实时生效 + 持久化落盘 + `deepseek-chat` 傲娇入戏对话；
    - `S3` 自然语言聊天改偏好（“别叫我老板了，改叫我哥们，说话随和一点”）自动经 `remember` 写入记忆，下一句 `!人设` 与追问均按「哥们」实时生效；
    - `S4` 自然喊「过来吧」零 `开始执行：` 刷屏、全程平视行走（`avgPitch=0.000`）、走到 `1.00` 格内对视眼睛（`finalPitch=-0.010`）并连蹲 2 次礼仪；
    - `S5` 玩家连蹲 2 下触发 `CompanionPresence` 自动对视回蹲 2 次；
    - `S6` 喊「跟着我走一会儿」追随至 `1.19` 格并停步注视眼睛（`pitch=0.000`），`!停` 返回按人设融合的自然短句（`"哥们，哼，好吧，停下了"`）；
    - `S7` `!人设 动作 关` 立即屏蔽回蹲（`botCrouchesWhenOff=0`），`!人设 重置` 恢复默认预设并持久化。
  - **提示词审批与上线**：`sim-v2-37`（审阅 hash `8ebadda626eb2982b315a95cf76b5b2bee7f72a9112900da34041d8df41708c8`）已导出至 [docs/brain-prompts-review.md](docs/brain-prompts-review.md)，经用户确认 `yes` 后写入本机 `.prompt-approval.local.json`，并通过 `sim-v2-37:OK` 体检、自动重启 `SIMCompanion` V2 接入 `127.0.0.1:25565`。

**2026-12-24 修复头部窒息反射误把门/梯子/活板门/栅栏门当成掩埋挖掉（[navigation/profiles.ts](src/navigation/profiles.ts)、[observation.ts](src/observation.ts)、[survival.ts](src/survival.ts)、[navigation/primitives.ts](src/navigation/primitives.ts)；提示词与 Schema 保持 `sim-v2-36:OK` 未改，模拟单测 529/529 全绿，独立原版 1.21.1 带 100ms 生存反射实时监控实测 5/5 全绿，已重启 `SIMCompanion` 上线）：**
- **① 根因**：`prismarine-block` 对门（含 `open=true`）、梯子、活板门、栅栏门、台阶、楼梯、玻璃、树叶、箱子等非完整方块均标记 `boundingBox='block'`；旧 `Observations.snapshot()` 仅检查 `boundingBox==='block'` 即暴露 `headBlockRef`，导致机器人刚穿过打开的 `oak_door` 或刚上 `ladder` 就触发 `SurvivalReflex`（`"头部被 oak_door / ladder 窒息掩埋，立即挖掘脱困"`）抄铁镐把门和梯子挖掉。
- **② 修复**：
  - [navigation/profiles.ts](src/navigation/profiles.ts) 新增 `isFullCubeBlockShape`（严格校验 `shapes` 为单块 `[0,0,0,1,1,1]`）、`isNonSuffocatingHeadBlockName`（显式排除门/活板门/栅栏门/梯子/脚手架/玻璃/树叶/台阶/楼梯/围栏/墙/箱子/床等非窒息方块）与 `isPassageOrClimbableBlock`。
  - [observation.ts](src/observation.ts) 仅对不透明完整 `1×1×1` 实体立方块或真实下落沙砾暴露 `headBlockRef`；[survival.ts](src/survival.ts) 二重兜底过滤 `isNonSuffocatingHeadBlockName`；[navigation/primitives.ts](src/navigation/primitives.ts) `pillarUp` 禁止在梯子/门/栅栏门/活板门格内原地垫高。
- **③ 实机与单测验证**：
  - **独立原版 1.21.1 真服带 `SurvivalReflex` 100ms 实时监控实测（端口 `25566`，5/5 全通过，Bot 13 HP 携带铁镐+铁铲）**：`oak_door` 偏心出门（门上下两格完好，`reflexFired=0`）、`oak_fence_gate` 出圈（栅栏门完好，`reflexFired=0`）、5 格 `ladder` + 顶盖闭合 `oak_trapdoor` 爬上二楼（全部 5 格梯子+活板门完好，`reflexFired=0`）、闭合 `oak_trapdoor` 桥面通行（完好，`reflexFired=0`），以及真实双层 `sand` 掩埋头部（仍准确触发 `"头部被 sand 窒息掩埋，立即挖掘脱困"` 并切铲挖通）。
  - **模拟单测**：[survival.test.ts](test/survival.test.ts) 新增 11 类非窒息方块（门/铁门/梯子/活板门/栅栏门/台阶/楼梯/玻璃/树叶/箱子/脚手架）回归用例，`pnpm test` **529/529 全绿**、`git diff --check` 与 `sim-v2-36:OK` 体检通过，已重启 `SIMCompanion` V2 接入 `127.0.0.1:25565`。

**2026-12-24 门/栅栏门/活板门/梯子自动通行、开门门页防挂肩引导与建筑验收修复（[navigation/profiles.ts](src/navigation/profiles.ts)、[navigation/safe-movements.ts](src/navigation/safe-movements.ts)、[navigation/navigator.ts](src/navigation/navigator.ts)、[goal-verification.ts](src/goal-verification.ts)、[agent-progress.ts](src/agent-progress.ts)；提示词与 Schema 保持 `sim-v2-36:OK` 未改，模拟单测 528/528 全绿，独立原版 1.21.1 真服门/门页偏心/栅栏门/梯子+活板门实测 5/5 全绿，已重启 `SIMCompanion` 上线）：**
- **① 绕过 `mineflayer-pathfinder` `useOne` 死锁、补齐木/铜门、栅栏门、活板门与梯子通行，并根除开门后 0.1875 门页挂肩卡死（[navigation/profiles.ts](src/navigation/profiles.ts)、[navigation/safe-movements.ts](src/navigation/safe-movements.ts)、[navigation/navigator.ts](src/navigation/navigator.ts)）**：
  - 在 `safe-movements.ts` 中新增 `isWoodenTrapdoor`（排除 `iron_trapdoor`），将已打开门/栅栏门/活板门标记 `physical=false`，将梯子正上方的活板门洞口标记 `climbable=true`，并在 `getMoveForward` 包装层剥离 `mineflayer-pathfinder` 内置 `useOne` 动作。
  - 在 `Navigator`（`navigateTo` 与 `followEntity`）中挂载 `attachPassageOpener` 与前置 `openNearbyBlockingPassages`（3 秒单格防抖）：自动打开前方 3.2 格内关闭的木/铜门、栅栏门与阻挡/梯井活板门（绝不掀翻脚下当作桥面踩踏的闭合活板门）；新增 `findNearbyOpenDoorToPass` 按打开门页的真实 `shapes` AABB 先横移避开 `0.1875` 门页再直穿门洞净空中心（`0.62`/`0.38`），彻底解决偏心进门挂肩导致 `NAV_NO_PROGRESS`；爬梯时自动保持 `jump=true`、井道居中并在梯顶顺步跨上楼板。
- **② 修复建筑验收 `blueprint_completed` 占位蓝图名不匹配与 `"好，我这就出来"` 空口承诺拦截（[goal-verification.ts](src/goal-verification.ts)、[agent-progress.ts](src/agent-progress.ts)）**：`blueprint_completed` 支持无扩展名占位符词元匹配（如 `"cabin"` 匹配 `"oak_cabin_5x5.nbt"`）；`detectUncommittedActionPromise` 补全 `出来/出去/进来/进去/上来/上去/下来/下去/过来/过去`，拦截只回 `"好，我这就出来。"` 而不建目标行动的问题。
- **③ 实机与单测验证**：
  - **独立原版 1.21.1 真服实测（端口 `25566`，5/5 全通过）**：① 7×7 封闭木屋从距关闭 `oak_door` 4 格处自动开门走出；② 复现真实偏心 `x=0.475` 挂肩 + `oak_door[facing=south,hinge=right]` + 门外落差 1 格积雪 → 自动开门横移避门页顺畅走出；③ 围栏圈内自动开 `oak_fence_gate` 走出；④ 5 格竖井爬 `ladder` 并掀开顶层闭合 `oak_trapdoor` 跨上二楼；⑤ 走过闭合 `oak_trapdoor` 桥面不掀翻脚下方块。
  - **模拟单测**：[movement-policy.test.ts](test/movement-policy.test.ts)、[goal-receipts.test.ts](test/goal-receipts.test.ts) 与 [playtest-agent-loop-fixes.test.ts](test/playtest-agent-loop-fixes.test.ts) 补齐回归用例，`pnpm test` **528/528 全绿**、`git diff --check` 与 `sim-v2-36:OK` 体检通过，已重启 `SIMCompanion` V2 接入 `127.0.0.1:25565`。

**2026-12-24 自我编程沙箱 `sim.*` 自由度大幅扩展、线上面板额度提至 600 与 `sim.moveToward` 防反跑修复（[script-sandbox.ts](src/script-sandbox.ts)、[agent-loop.ts](src/agent-loop.ts)、[examples/companion.ts](examples/companion.ts)、[script-sandbox.test.ts](test/script-sandbox.test.ts)；提示词与 Schema 保持 `sim-v2-36:OK` 未改，模拟单测 526/526 全绿，已重启 `SIMCompanion` 上线）：**
- **① `sim.*` 补齐底层运动/朝向/玩家/互动控制 API 与 `sim.moveToward` 防反跑（[script-sandbox.ts](src/script-sandbox.ts)）**：
  - `sim.state(opts?)` 感知半径扩至 32 格并直接返回规范化 `entities`（玩家统一暴露 `kind:'player'`、`name:username`、`username`）。
  - 新增 `sim.findPlayer(name?)`（32 格内返回玩家坐标、距离及精确 `yawToPlayer`/`pitchToPlayer`）、`sim.moveToward(playerOrPos, {sprint?,jump?,durationMs?})`（内置精确 `-dx,-dz` 偏航角并自动朝向移动/跳跑，根除模型手写 `Math.atan2(-dx, dz)` 反方向跑光额度的问题）、`sim.move(controls, durationMs)`、`sim.sneak(durationMs)`、`sim.jump(durationMs)`、`sim.look(yaw, pitch)`、`sim.follow(player, opts)`、`sim.attack(refOrName)`、`sim.toss`/`sim.drop(item, count)`、`sim.mount`、`sim.dismount`；查询上限 `MAX_QUERIES` 放宽至 `400`、`MAX_LOGS` 放宽至 `40`，并同步刷新 `SANDBOX_API_HINT` 与技能说明。
- **② 线上目标额度大幅提升与脚本 `maxOps` 自动适配（[examples/companion.ts](examples/companion.ts)、[agent-loop.ts](src/agent-loop.ts)）**：[examples/companion.ts](examples/companion.ts) 将 `SIMCompanion` 默认单目标执行额度提升至 **`maxCalls: 150`、`maxOperations: 600`、`activeMs: 1_800_000`**（支持环境变量 `SIM_MAX_CALLS`/`SIM_MAX_OPERATIONS`/`SIM_ACTIVE_MS` 覆盖）；当模型请求的 `maxOps` 大于当前剩余额度且剩余 `>=4` 时，自动钳制到剩余额度执行并退还未使用额度。
- **③ 验证与上线**：[script-sandbox.test.ts](test/script-sandbox.test.ts) 新增跳跑接近玩家+3 次下蹲沉淀技能及 `maxOps` 自动适配 2 组回归测试，`pnpm test` **526/526 全绿**、`git diff --check` 与 `scripts/start-all-test.ps1 -Check`（`sim-v2-36:OK`）全部通过，已重启 `SIMCompanion` V2 接入 `127.0.0.1:25565`。

**2026-12-24 深层地下脱困、沙漠落沙挖通、窒息自救与 `run_script` 结果防误省略修复（[navigation/primitives.ts](src/navigation/primitives.ts)、[navigation/navigator.ts](src/navigation/navigator.ts)、[observation.ts](src/observation.ts)、[survival.ts](src/survival.ts)、[companion-skills.ts](src/companion-skills.ts)、[companion-work-skills.ts](src/companion-work-skills.ts)、[script-sandbox.ts](src/script-sandbox.ts)、[agent-context.ts](src/agent-context.ts)；提示词与 Schema 未改，模拟单测 524/524 全绿，独立原版 1.21.1 真服地下脱困实测 4/4 全绿，已重启 `SIMCompanion` 上线）：**
- **① 落沙/实体方块头部窒息立即挖掘脱困（[observation.ts](src/observation.ts)、[survival.ts](src/survival.ts)）**：`Observations.snapshot()` 新增 `headBlockRef` 与 `headBlockDiggable`，当头部被 `sand`/`red_sand`/`gravel`/`*_concrete_powder` 或任意可挖实体方块掩埋时自动登记方块引用；`SurvivalReflex` 检测到实体头部窒息时自动切背包最优铲/镐（无工具则徒手）并以 `250ms` 短冷却连续触发 `dig(headBlockRef)` 挖通头顶方块脱困（细雪 `powder_snow` 仍保持跳跃脱困）。
- **② 根除 `NoPath` 残留 pathfinder 抢控制权、`pillarUp` 跳顶 `PLACE_UNCONFIRMED` 与沙漠沙顶死锁（[navigation/navigator.ts](src/navigation/navigator.ts)、[navigation/primitives.ts](src/navigation/primitives.ts)）**：
  - `gotoWatched` 在 `finally` 强制调用 `pathfinder.setGoal(null)`，且 `navigateTo`/`followEntity` 切入爬升前清空控制态并结束残留挖掘，根除 `mineflayer-pathfinder` 在 `NoPath` 后继续后台运行打断 `digStepUp` / 抢占跳跃控制的问题。
  - `pillarUp` 起跳前先俯视 `-90°`，到达跳顶（`y >= base.y + 1.01`）时优先通过 `_placeBlockWithOptions(..., { swingArm: 'right', forceLook: 'ignore' })` 零延迟发包（避开 `placeBlock` 内部平滑 `lookAt` 耗时导致落回脚格被 1.21.1 拒放），居中阈值收紧至 `0.18` 并允许单层最多 2 次跳放尝试。
  - `ascendToward` 改为逐格计算安全搭柱高度 `safePillarLevels`；当常规岩石/空柱爬升全部仅因软质重力方块（`sand`/`gravel`）覆盖顶层而报 `GRAVITY_BLOCK`（且无岩浆/水/铁砧/滴水石锥）时，自动回退为受控清沙阶梯（`allowSoftGravity: true`，每挖一格等待上方落沙落稳再清通整列），彻底解决沙漠地下洞穴被顶层沙覆盖困死的问题。
  - `digStepUp` 与 `pillarUp` 持镐脱困时支持挖穿洞穴常见矿脉并按所有候选方向回退，挖掘前自动切最高级镐/铲并显式 `lookAt`；`sim.dig` 对已是空气的目标返回 `ALREADY_AIR` 跳过。
- **③ 修复 `run_script` 结果在 `lastTool`/`evidence` 被误标 `omitted` 导致模型重复盲调（[agent-context.ts](src/agent-context.ts)）**：`buildDecisionContext` 在执行 12KB 上限裁剪前先对 `batch` 事件做 `compact()` 去除冗余原始镜像，确保 `run_script` 的 `logs`/`result` 始终可见，不再因看不到上一步输出而连环重复调用触发停滞暂停。
- **④ 放宽洞穴爬升水平限制、32 格玩家观测与分段续跑（[navigation/navigator.ts](src/navigation/navigator.ts)、[companion-skills.ts](src/companion-skills.ts)、[companion-work-skills.ts](src/companion-work-skills.ts)）**：`ascendToward` 移除水平 `>6` 格放弃限制；`followEntity` 在水平 `<=24` 格受阻时支持搭柱或回退 `ascendStaircase`；`approach_player`/`follow_player_for`/`deliver_to_player` 玩家观测半径扩至 `32` 格，高差 `>=4` 格放宽超时至 `35s` 并支持首段有进展时续跑第二段。
- **⑤ 实机与单测验证**：
  - **独立原版 1.21.1 真服实测（端口 `25566`，4/4 全通过）**：① 实心石头+铜矿/煤矿深洞（`y=47→66`，铁镐+石头）`approach_player` 23.9s 实机爬出地表并走到玩家 `2.06` 格内；② 无任何垫脚方块密闭石洞（`y=48→65`，仅 1 把铁镐、水平 8 格）27.9s 实机挖 16 级阶梯+1 格搭柱出洞至 `1.56` 格内；③ 沙漠砂岩+3 层落沙顶洞穴（`y=52→64`）13.0s 实机清沙爬出至 `1.52` 格内；④ 实机头部窒息 `SurvivalReflex` 立刻挖掘脱困（`finalHead=air`, `hp=20`）。
  - **模拟单测**：[navigation.test.ts](test/navigation.test.ts)（24/24）、[survival.test.ts](test/survival.test.ts)（32/32）、[agent-context.test.ts](test/agent-context.test.ts)（4/4）与 [companion-skills.test.ts](test/companion-skills.test.ts) 补齐回归用例，`pnpm build`、`git diff --check` 与 **全量 524 项模拟单测（524/524 通过、0 失败、0 跳过）** 全绿；已重启 `SIMCompanion` V2 接入 `127.0.0.1:25565`。

**2026-12-24 任务验收结算与已汇报目标防误挂起修复（[agent-assessment.ts](src/agent-assessment.ts)、[goal-arbiter.ts](src/goal-arbiter.ts)、[agent-loop.ts](src/agent-loop.ts)；提示词与 Schema 未改，模拟单测 517/517 全绿，已重启 `SIMCompanion` 上线）：**
- **① 混合目标纯汇报条款正常结单（[agent-assessment.ts](src/agent-assessment.ts)）**：当目标具备可执行程序校验（`checks`）且**全部程序校验均实测通过**、无遗漏要求且给出非空回复摘要时，仅用于“完成后告诉玩家 / 报坐标 / 如实汇报结果”的纯汇报条款（`isPureReportingCriterion`）不再把整项任务卡死在 `waiting_player`（同时保持纯不可机检目标与含未验证物理动作条款的目标仍进入 `waiting_player` 待核实，绝不放松事实校验）。
- **② 已汇报待核实目标不再被“挂起”或僵尸复活（[goal-arbiter.ts](src/goal-arbiter.ts)、[agent-loop.ts](src/agent-loop.ts)）**：新增 `isAwaitingPlayerVerification(goal)`；当上个任务已经执行完并提交验收汇报（处于 `waiting_player` 且已有无失败/无遗漏的 `assessment`），玩家直接下达新指令时，无论是 `preempt`、`queue` 还是 `new` 均将上个任务自动归档为 `completed`，不再压入 `goalStack`、不再提示“已暂时挂起上个任务”，`promoteNextGoal` 也会自动跳过磁盘遗留的已验收僵尸任务（真正进行中或中途 `ask` 追问的任务仍正常支持挂起与恢复）。
- **③ 验证与上线**：[agent-helpers.test.ts](test/agent-helpers.test.ts) 与 [goal-arbiter.test.ts](test/goal-arbiter.test.ts) 补齐回归用例，`pnpm build`、`git diff --check` 与 **全量 517 项模拟单测（517/517 通过、0 失败、0 跳过）** 全绿，已重启 `SIMCompanion` V2 接入 `127.0.0.1:25565`。

**2026-12-24 生存与战斗反射系统（L1 脊髓反射）全面增强（[survival.ts](src/survival.ts)、[observation.ts](src/observation.ts)、[runtime.ts](src/runtime.ts)、[agent-loop.ts](src/agent-loop.ts)、[survival.test.ts](test/survival.test.ts)；提示词与 Schema 未改，模拟单测 516/516 全绿，已重启 `SIMCompanion` 上线，待游戏内实机复测）：**
- **① 遇怪自卫、战斗反击、护主与高危撤离（[survival.ts](src/survival.ts)、[observation.ts](src/observation.ts)、[companion-combat-skill.ts](src/companion-combat-skill.ts)）**：
  - 补齐 1.21 敌对生物自卫名单（新增 `magma_cube`、`vex`、`breeze`、`hoglin`、`zoglin`），将自卫反击生命阈值 `selfDefenseMinHealth` 由 `10` 下调至 `6`（消除 6–10 血真空区；2 只以内与护主反击放宽至 `>=8` 血），低血无退路被单体普通怪近身时先挥剑击退而非发呆；玩家显式下达攻击指令调用 `combat_engage` 时，若起手已低于默认 `retreatHealth(6)` 且血量 `>2`，动态压低本场撤退阈值避免 1ms 零挥刀秒退。
  - 新增 **Boss/强敌近身强制逃离（`bossClose`）**：遇到 `warden`/`wither`/`ender_dragon`/`elder_guardian`/`ravager`/`piglin_brute`/`evoker`/`vindicator`（`<=7` 格）或近身 `ghast`/`blaze`（`<=5` 格），以及 `<=5.0` 格 `creeperClose` 时满血也立即疾跑脱离。
  - 新增 **群怪围攻撤离（`swarmClose`）** 与 **空手遇袭逃生**：3 只及以上敌对生物围攻（且生命 `<=14`/刚受伤/空手）或空手刚受伤且有安全逃生路径时主动拉扯脱身，避免原地挨打到残血。
  - 新增 **主动护主反射（`ownerThreat`）**：武装且生命 `>=8` 时，发现普通敌对生物威胁附近玩家（`<=3.8` 格且不在横扫误伤范围内），主动切入 `engage_entity` 护主反击。
  - 扩展 **远程威胁与来袭投射物防御**：远程敌对探测扩大至 16 格，并新增 `incomingProjectile`（`arrow`/`fireball`/`wind_charge`/`shulker_bullet` 等 `<=8` 格迎面投射物）；持盾时立即面向举盾格挡，无盾且刚受远程伤害时沿安全地形机动躲避。
- **② 环境危险、应急图腾与回血反射（[survival.ts](src/survival.ts)、[observation.ts](src/observation.ts)、[agent-loop.ts](src/agent-loop.ts)）**：
  - `Observations.snapshot()` 新增 `belowBlock` 识别脚底 `magma_block` 烫伤；补齐 `sweet_berry_bush`/`wither_rose`/`cactus` 接触伤害即时逃离，并纳入 LLM 思考中与战斗中的紧急抢占白名单。
  - 危急生命（`<=8`）且背包携带 `totem_of_undying` 时立即副手切换不死图腾保命；携带 `golden_apple`/`enchanted_golden_apple` 时即使满饱食（`food=20`）也立即食用回血+吸收；战后轻中度受伤（`<=10` HP）且周围安全、饱食 `<=17` 时自动进食触发自然回血。
- **③ 事件驱动快速唤醒（[runtime.ts](src/runtime.ts)、[survival.ts](src/survival.ts)）**：
  - `subscribeWorld` 新增 `entityHurt`（Bot 或玩家受伤即时唤醒）与 `entitySpawn`（12 格内敌对生成 250ms 节流唤醒）并在退订时清理监听；默认轮询间隔由 `1000ms` 缩短至 `500ms`。
- **④ 验证与运行状态**：[survival.test.ts](test/survival.test.ts) 新增 4 组完整用例（31/31 通过），`pnpm build`、`git diff --check` 与 **全量 516 项模拟单测（516/516 通过、0 失败、0 跳过）** 全绿；已重启 `SIMCompanion` V2 接入本机原版 1.21.1 服务器（`4318` `HTTP 200` + `25565` `Established`），待在真实游戏中进一步实战验收。

**2026-12-24 真实玩家聊天对抗实机测 Bug（三轮实机对话压测 `arc1`–`arc6` 共 68 轮 + 多 Agent 协同修复 17 项真实缺陷 + 原版 1.21.1 真服验证；模拟单测 512/512 全绿，真服专项回归 3/3 全绿，提示词保持 `sim-v2-36` 未改）：**
- **① 实机玩家聊天压测与原始证据（[playtest-player-chat.mjs](scripts/playtest-player-chat.mjs)）**：
  - 使用独立 DeepSeek LLM 扮演真实 OP4 玩家 `Doctor_Pepper`（连接本机原版 1.21.1 服务端并监控 `http://127.0.0.1:4318` 诊断流）与运行中的 `SIMCompanion` 连续执行三轮实机对抗测试：
    - **Round 1A**（`arc1`–`arc3`）：暴露 104 次 `enchantments is not iterable`、`#logs` 标签拒报、`log is not defined`、`findEntities(radius:32)` 越界与 `TARGET_KIND_MISMATCH`，原始记录见 [transcript.md](logs/playtest-chat/2026-12-24T01-47-27-999Z/transcript.md) 与 [report.json](logs/playtest-chat/2026-12-24T01-47-27-999Z/report.json)（Round 1B `arc4` 前 5 轮随后捕获 `control(resume)` 刷屏与未提交承诺后旧 Key 耗尽 402）。
    - **Round 2A & 2B**（接入新 DeepSeek Key 后全量跑完 `arc4`–`arc6` 22 轮 + `arc1`–`arc3` 23 轮，共 45 轮，消耗 5.16 CNY）：验证 Round 1 全部修复生效（`enchantments is not iterable`、`log is not defined`、`radius too_big`、`control(resume)` 刷屏均降至 0，`arc1–arc3` 诊断事件量较 Round 1A 下降 65%）；同时新暴露 `targets.ts` 实体消失抛 `Cannot read properties of undefined (reading 'x')`、`gather_wood` 挖 `air` 报 `CANNOT_DIG` 与死磕 `y+6` 高空原木报 `OUT_OF_REACH`、`explore_for_resource` 传生物名先走 12 格再报错、`OPERATION_UNAVAILABLE(say)` 无指引、`WINDOW_ACTION_REQUIRED` 未指明容器专用动作及 `amend` 后残留旧里程碑播报。原始记录见 [2026-12-24T04-56-32-838Z](logs/playtest-chat/2026-12-24T04-56-32-838Z/transcript.md) 与 [2026-12-24T05-09-57-605Z](logs/playtest-chat/2026-12-24T05-09-57-605Z/transcript.md)。
    - **Round 3**（修复 Round 2 缺陷并重启 `SIMCompanion` 后复跑 `arc2`、`arc3`、`arc6` 共 23 轮，消耗 2.21 CNY，新 Key 累计仅消耗 **7.37 CNY** / 30 CNY 预算）：实机验证 `gather_wood` 零 `CANNOT_DIG`、零 `OUT_OF_REACH`、`targets.ts` 零 `reading 'x'` 崩溃、`OPERATION_UNAVAILABLE(say)` 归零、旧里程碑误播归零，且 `TARGET_KIND_MISMATCH`、`WINDOW_ACTION_REQUIRED(container_inspect)`、`INVALID_BLOCK_TARGET(零移动拦截生物名)` 与 `LEARNED_SKILL_NOT_FOUND(内置技能指引)` 均按设计精准触发；另捕获 1 次上游网络瞬断 `fetch failed` 与超 240 字中文回复被截断，已随后补齐瞬断单次重试与按句分段发送。原始记录见 [2026-12-24T05-25-45-459Z](logs/playtest-chat/2026-12-24T05-25-45-459Z/transcript.md)。
- **② 多 Agent 分工修复的全部实机 Bug（Codex `s68` + Antigravity `s70` + Coordinator，不改 `node_modules` 与提示词）**：
  1. **[CRITICAL · 104 次→0] MC 1.21.1 附魔工具/头盔挖掘崩溃 `enchantments is not iterable` 与挖掘监听器泄漏**（[protocol-compat.ts](src/protocol-compat.ts)、[actions.ts](src/actions.ts)）：新增幂等 `patchBotCompatibility(bot)` 归一化 1.21.1 组件与旧版附魔数组，保留 Efficiency/Aqua Affinity 语义并清理残留监听器。
  2. **[CRITICAL · `arc6#3`→0] 实体消失后 `targets.resolve()` 抛 `TypeError: Cannot read properties of undefined (reading 'x')`**（[targets.ts](src/targets.ts)）：实体分支改为先校验存活/身份/UUID/坐标再判定 `inRange`，并为 `inRange` 增加防御性空值检查，干净返回 `STALE_TARGET_REF`。
  3. **[HIGH · `arc1#2`→0] `#logs` / `#planks` 等规范方块标签查询拒报 `UNKNOWN_BLOCK`**（[observation.ts](src/observation.ts)、[companion-work-skills.ts](src/companion-work-skills.ts)）：在 `find_blocks`/`observe_targets`/`explore_for_resource`/`mine_blocks` 展开规范标签，非法标签仍严格拒绝。
  4. **[HIGH · `arc1#6`→0] `validateTargets` 未按操作类型校验 `targetRef` 种类**（[observation.ts](src/observation.ts)）：按 `op.type` 严格校验 `targetRef`/`tableRef`/`wait_until` 引用种类并在预检阶段给出明确指引。
  5. **[CRITICAL · 10+ 次→0] `run_script` 缺 `log`/`console.log` 且裸 `sim.log` 报 `SCRIPT_UNSAFE_PATTERN`**（[script-sandbox.ts](src/script-sandbox.ts)）：沙箱注入冻结全局 `log` 与 `console`，并在静态预检豁免无副作用裸 `sim.log`。
  6. **[HIGH · `arc2#4`→0] `sim.findEntities({ radius: 32 })` 超出 schema 上限 16**（[script-sandbox.ts](src/script-sandbox.ts)）：钳制 `radius` 至 `1..16`。
  7. **[HIGH · `arc3#5`→明确指引] `run_learned_skill`/`sim.callSkill` 误传内置技能名**（[script-sandbox.ts](src/script-sandbox.ts)）：命中内置技能集合时返回直接 `skill` 调用指引。
  8. **[MEDIUM · `arc4#2`] `sim.place` Bot 自身占格直接失败**（[script-sandbox.ts](src/script-sandbox.ts)）：仅在被 Bot 自身占格且预算充足时有界退让 1–2 格再放置。
  9. **[HIGH · `arc2#1`→0] `gather_wood` 对空气发起 `dig`（`CANNOT_DIG`）与死磕 `y+6` 高空原木（`OUT_OF_REACH`）**（[companion-work-skills.ts](src/companion-work-skills.ts)）：`isDiggableBlock` 强拦截空气/不可挖方块，按低到高优先地面可达原木并按眼距 `<=4.5` 跳过不可达高空树冠原木。
  10. **[HIGH · `arc6#3/7`→0 移动拦截] `explore_for_resource` 传入生物名先移动 12 格才报 `UNKNOWN_BLOCK`**（[companion-work-skills.ts](src/companion-work-skills.ts)）：在任何移动前零副作用预检生物名与非法方块名，立刻返回 `INVALID_BLOCK_TARGET` 并指引改用 `hunt_animals`/`observe_targets`。
  11. **[MEDIUM · `arc3#6`→明确指引] `WINDOW_ACTION_REQUIRED` 未指明替代操作**（[window-policy.ts](src/window-policy.ts)）：按容器/熔炉/工作台/附魔台/铁砧/村民分别指明 `container_inspect`/`container_transfer`/`furnace_*`/`craft`/`enchant`/`anvil`/`trade_*`。
  12. **[CRITICAL · `arc4#3`→0] `goal_step` 活跃目标重复 `control(resume)` 导致聊天刷屏**（[agent-loop.ts](src/agent-loop.ts)）：双向拦截活跃/对账态冗余 `control(resume)`。
  13. **[HIGH · `arc2#7`/`arc3#6`/`arc4#4`/`arc6#4-5`] `detectUncommittedActionPromise` 漏放含过去式前句、中文冒号与继续/离开承诺**（[agent-progress.ts](src/agent-progress.ts)、[agent-loop.ts](src/agent-loop.ts)）：升级为分句独立检测并同时覆盖 `player_message` 与 `goal_step`。
  14. **[HIGH · `arc4#1`→0] `OPERATION_UNAVAILABLE(say)` 缺少指引导致 3 连重试**（[agent-loop.ts](src/agent-loop.ts)）：明确列出 `disallowed` 操作并在含 `say` 时提示改用 `respond`/`ask`/`plan_progress.report`。
  15. **[HIGH · `arc6#7`→0] 玩家 `amend` 改写目标后仍播报旧里程碑进度模板**（[agent-loop.ts](src/agent-loop.ts)）：目标文本变更时清理过期 `milestones`。
  16. **[MEDIUM · `arc6#3`] LLM 上游单次 `fetch failed` 瞬断直接中断整轮**（[llm.ts](src/llm.ts)）：仅对非取消传输异常与 HTTP `502`/`503`/`504` 增加 1 次 400ms 退避重试（绝不重试 `402`/鉴权/取消错误）。
  17. **[LOW · `arc6#4`] 超 240 字符中文回复被硬截断**（[chat.ts](src/chat.ts)）：`MineflayerChatTransport.send` 改为按中英文句读最多分 3 段发送。
- **③ 验证结果**：
  - **模拟单测**：新增 22 项回归用例（[playtest-engine-fixes.test.ts](test/playtest-engine-fixes.test.ts)、[playtest-sandbox-skills.test.ts](test/playtest-sandbox-skills.test.ts)、[playtest-agent-loop-fixes.test.ts](test/playtest-agent-loop-fixes.test.ts)、[llm.test.ts](test/llm.test.ts)、[chat.test.ts](test/chat.test.ts)），`pnpm build`、`git diff --check` 与 **全量 512 项模拟单测（512/512 通过、0 失败、0 跳过）** 全绿。
  - **原版 1.21.1 真服确定性回归探针（[probe-playtest-regressions-live.mjs](scripts/probe-playtest-regressions-live.mjs)）**：**3/3 通过**（1.21.1 附魔武器/头盔/效率斧实机挖掘、`#logs`/`#planks` 标签与 `TARGET_KIND_MISMATCH` 预检、沙箱日志/实体半径/内置技能提示/自身占格自动退让落块），报告见 `logs/playtest-regressions-live/`。
  - **真服与 `SIMCompanion` 运行状态**：最新编译产物已重启 `SIMCompanion` V2，核对 `http://127.0.0.1:4318` 返回 `HTTP 200` 且已连接 `127.0.0.1:25565`。注：真实玩家聊天测试仍观察到开放地形中 `follow_player_for` 限时到期后需重续、高难度雪地无食物区域长程觅食受限于自然资源稀缺及创造模式玩家未主动走近拾取掉落物等场景特性，不代表开放生存 100% 零卡点。

**2026-12-24 过夜全量研发、四核心子系统完备化与真服 1.21.1 全量实机验收（提示词 `sim-v2-36` 经 Codex `s55` 评审修复后批准启用，490/490 模拟单测全绿，原版 1.21.1 真服全量动作/操作/查询/技能/Agent 287/287 零失败零跳过零协议告警，四大子系统真服+真实 DeepSeek LLM 实机验收全绿）：**
- **① 全量动作与底层实机验收（[probe-all-live.mjs](scripts/probe-all-live.mjs)、[actions.ts](src/actions.ts)、[targets.ts](src/targets.ts)）**：
  - 在本机原版 Minecraft 1.21.1 完成全量五阶段实机探针汇总：**287/287 通过、0 失败、0 跳过、0 覆盖缺失、0 协议告警**（聚焦 `8/8`、原生动作与查询 `130/130`、模型操作网关 `93/93`、V2 技能与调度 `41/41`、Agent 与生存反射 `15/15`）。完整覆盖 **48 种原生动作（含 `engage_entity`、`place` 精确朝向/半格/潜行、1.21.1 组件铁砧改名+附魔书合成、附魔；3 种酿造验 1.21.1 版本门拒绝）**、**47 种模型操作**、**16 种只读查询（含 `scan_surroundings`/`inspect_local_grid`）**、**13 项 V2 核心技能 + 7 项 `TaskScheduler` 实机调度**与 **8 项 Agent/生存反射**。汇总证据见 [all-live.csv](logs/all-live/all-current/all-live.csv) 与 [all-live.jsonl](logs/all-live/all-current/all-live.jsonl)（分阶段原日志：`logs/all-live/2026-12-23T18-41-31-686Z`、`18-46-18-294Z`、`18-53-18-961Z`、`18-43-45-127Z`、`18-55-04-937Z`）。
  - 实机暴露并当场修复的底层缺陷：`place` 自定义朝向等待 100ms 让 Mineflayer 物理循环先发送转向包；双层半砖合块正确验收 `reference` 状态变化；`equip` 对已装备目标槽位（如副手盾牌）幂等返回；`targets.ts` 排除掉落物/经验球误占格并细化自身站位占格报错。
- **② 建筑能力完备化与真服实机验收（[src/building/generator.ts](src/building/generator.ts)、[formats.ts](src/building/formats.ts)、[catalog.ts](src/building/catalog.ts)、[placement.ts](src/building/placement.ts)、[builder.ts](src/building/builder.ts)、[skills.ts](src/building/skills.ts)、[probe-building-live.mjs](scripts/probe-building-live.mjs)）**：
  - 新增 AI 参数化/程序化蓝图生成器：支持 `cabin`/`tower`/`bridge`/`platform`/`wall`/`storage_room` 六种预设模板及 `custom{palette,layers}` 自由体素层图，经 `serializeBlueprintToVanillaNbt` 无损保存为原版 gzip `.nbt` 蓝图并复用 `build_blueprint`；加固 `top` 半砖、倒置楼梯、双格门、火把、原木轴向及眼高到参考方块中心的 `OUT_OF_REACH` / AABB 碰撞校验。
  - 原版 1.21.1 真服 **4/4 场景通过**：`custom_orientation_live`（23 格楼梯/上下与双层半砖/原木轴向/火把/门 100% 真服属性匹配）、`parametric_cabin_restock_resume`（84 格 5×5×4 木屋双联箱自动补料 + 多批断点续建 + 0 残余脚手架）、`online_catalog_search`（真实 `schemat.io` 搜索）、`real_llm_build_platform`（真实 DeepSeek 聊天生成并建成 3×3 平台）。原始证据见 [report.json](logs/building-live/2026-12-23T18-20-08-110Z/report.json)。
- **③ 长程规划 Phase 2 & Phase 3 与真服实机验收（[long-horizon.ts](src/long-horizon.ts)、[goal-receipts.ts](src/goal-receipts.ts)、[goal-verification.ts](src/goal-verification.ts)、[agent-loop.ts](src/agent-loop.ts)、[probe-long-horizon-live.mjs](scripts/probe-long-horizon-live.mjs)）**：
  - 落地 Phase 2 维护抢占（`evaluateLongHorizonMaintenance` / `injectMaintenanceMilestone` 在高紧急度满包或工具将毁时自动压入去重维护里程碑并在归仓后恢复主里程碑、`recordMilestoneAttempt` 里程碑卡点检测）与 Phase 3（`syncBuildCheckpointFromEvents` 建筑断点同步、`blueprint_completed` 程序化建筑验收含最新回执与 `rotation` 校验、`patrol_cycle` 有界巡逻循环）；同时修复 `goal-receipts.ts` 中 `follow_player_for` 回执上限仍卡在 30s 的遗留问题（对齐至 120s）。
  - 真实 `deepseek-chat` + 原版 1.21.1 真服 **4/4 场景通过（0 协议告警）**：`simple_greeting`、`wood_to_wooden_pickaxe`、`smelt_and_store`、`long_horizon_milestones_notebook_auto_renew`（紧凑额度下自动拆出 4 阶段里程碑、记入置顶 notebook、触发自动续窗并实机完成砍木→工作台/木镐→挖圆石→石镐→多余圆石存箱）。原始证据见 [report.json](logs/real-llm-long-horizon/2026-12-23T18-38-56-811Z/report.json)。
- **④ 记忆系统升级与真服跨重启验收（[companion-memory.ts](src/companion-memory.ts)、[agent-context.ts](src/agent-context.ts)、[agent-contract.ts](src/agent-contract.ts)、[agent-loop.ts](src/agent-loop.ts)、[probe-memory-live.mjs](scripts/probe-memory-live.mjs)）**：
  - 向后兼容新增 `lessons`（上限 48，避坑教训，同场景合并累计 `hitCount`）与 `episodes`（上限 64，共同经历/情景记忆），新增 `add_lesson`/`delete_lesson`/`add_episode`/`delete_episode`、`recordAutoEpisode`（目标完成与死亡零 LLM 自动沉淀）、中英双语+空间距离加权检索 `retrieveCompanionMemory` 及只读主动检索决策 `search_memory`。
  - 真实 `deepseek-chat` + 原版 1.21.1 + 真实 `FileAgentStore` 重启 **3/3 场景通过（0 协议告警）**：`remember_restart_and_go_home`、`remember_mid_task_non_interrupting`、`lessons_episodes_passive_chest_restart`（被动 32 格发现箱子 + 避坑教训 + 自动情景记忆 + 重启恢复 + 免追问自主 `fetch_items` 取铁锭 4 个）。原始证据见 [report.json](logs/real-llm-memory/2026-12-23T18-35-28-262Z/report.json)。
- **⑤ 自我编程闭环与真服实机验收（[learned-skills.ts](src/learned-skills.ts)、[script-sandbox.ts](src/script-sandbox.ts)、[agent-assessment.ts](src/agent-assessment.ts)、[probe-self-programming-live.mjs](scripts/probe-self-programming-live.mjs)）**：
  - 升级 `validateScriptCode` 静态预检（零动作拦截语法错、漏 `await sim.*`、`inventory()` 误当数组与无 `await` 死循环）、同租约共享预算的技能组合 `sim.callSkill`（深度 `<=3` + 环检测）、扩展 `sim.place` 选项/`sim.lookAt`/`sim.eat`/`sim.smelt`/`sim.listSkills`，以及技能 `version` 递增、`previousCode` 回滚、`dependencies` 依赖提取与 `lastError` 追踪；同步修复 `agent-assessment.ts` 中无底层写操作的成功技能回执被误判非事实证据导致 `finish` 卡死的问题。
  - 原版 1.21.1 真服 + 真实 `deepseek-chat` **3/3 场景通过（0 协议告警）**：`sandbox_preflight_and_apis`（13/13）、`skill_composition_version_rollback`（10/10）、`real_llm_self_program_and_reuse`（7/7：真实 DeepSeek 编写参数化 `lay_plank_row` 实机铺路并落盘，第二轮直接调用 `run_learned_skill` 复用铺好第二条路）。原始证据见 [report.json](logs/self-programming-live/2026-12-23T18-34-30-796Z/report.json)。
- **⑥ 提示词 `sim-v2-36` 评审、全量回归与运行核对**：
  - `sim-v2-36`（hash `f9dd9b3a0ca6f7a1e73a8889c4c87201e68d5af10408164066da38e451936435`）经 Codex（`s55`）评审修复 `blueprint_completed` 历史回执与旋转角校验后写入 `.prompt-approval.local.json`；`pnpm schema`、`pnpm prompts:export`、`pnpm build`、**全量 490 项模拟单测（490/490 通过、0 失败、0 跳过，含修复 `agent-v2.test.ts` 自卫连续挥刀测试时序抖动）** 与 `git diff --check` 全部通过；临时 RCON 已还原。注：1.21.6 酿造玩法与新输入包下乘仍保持版本门拒绝/未验证；单次真实模型多场景通过不代表任意开放地形 100% 稳定成功率。

**2026-12-17 智能容器发现、持久记忆、复杂可达导航与无打扰自主存取升级（[containers.ts](src/containers.ts)、[resource-memory.ts](src/resource-memory.ts)、[companion-work-skills.ts](src/companion-work-skills.ts)、[script-sandbox.ts](src/script-sandbox.ts)；提示词 `sim-v2-35` 已获批准并写入 `.prompt-approval.local.json`，模拟单测 466/466 全绿，待启动原版 1.21.1 服务端并连接 `SIMCompanion` 后真服复测）：**
- **① 持久被动容器发现与防遗忘压缩（[resource-memory.ts](src/resource-memory.ts)、[observation.ts](src/observation.ts)、[agent-context.ts](src/agent-context.ts)）**：
  - `ContainerMemory` 新增 `'discovered'` 状态与 `discover()` / `scanNearby(32)`，支持大箱子左右半格自动合并为同一逻辑容器、绝不抹除既有 `historical` 格子明细，并在 `snapshot(radius >= 12)` 节流（3s/4m）被动扫描周围 32 格储存容器持久化落盘；`onBlockUpdate` 忽略木桶开关 `open` / `waterlogged` 状态变化以免误失效，`query()` 按匹配物品数量与距离排序并补全 `position`。
  - `buildDecisionContext` 将容器记忆上下文上限从 8 升至 16；`packAgentContext` 将 `containerMemory` 移出首轮丢弃列表，改在紧凑预算下先裁剪为最近 6 个容器摘要。
- **② 统一智能容器发动机、日常存取与建造复用（[containers.ts](src/containers.ts)、[builder.ts](src/building/builder.ts)、[placement.ts](src/building/placement.ts)、[companion-work-skills.ts](src/companion-work-skills.ts)、[companion-skills.ts](src/companion-skills.ts)、[script-sandbox.ts](src/script-sandbox.ts)）**：
  - 新增共享发动机 `src/containers.ts`：`isContainerLidBlocked` 识别箱子正上方实体方块遮挡（不误判半砖/楼梯/玻璃/木桶）；`findContainerStandPositions` 为 2 格高货架/壁柜箱子优先匹配同层非碰撞可站位（不乱搭柱）；`approachContainer` 支持近距免导航快路径、远距未加载区块最多 4 跳中间路点加载以及 `ASCENT_BLOCKED` 自动续爬。
  - `withdrawFromContainers` 与 `depositToContainers` 统一融合显式坐标、`container_memory` 与 32 格实时扫描并合并双联箱去重：`build_blueprint` 补料改走统一入口（并收紧 [placement.ts](src/building/placement.ts) `findStandPosition` 至 `<= 3.8` 避免 `OUT_OF_REACH`）；`store_items` 支持省略 `containerRef`/`position` 自动优先存入同类物品箱或空余箱并支持满箱顺延多箱；新增 `fetch_items` 技能与沙箱 `sim.containers` / `sim.inspectContainer` / `sim.withdraw` / `sim.deposit`。
- **③ 大脑提示词 `sim-v2-35` 批准与运行现状（已批准启用，待启动服务端复测）**：
  - 用户回复 `yes` 后已将 `sim-v2-35`（审阅 hash `4de87569bd5b66c945f480b6e89242013c5f305f208f91864537929ca109ecd9`）写入本机 `.prompt-approval.local.json`，删除“多个不明箱子必须先 ask 玩家”规则，明确存取箱/找料/建造补料直接自主执行。
  - `pnpm build` 与 `scripts/start-all-test.ps1 -Check`（`sim-v2-35:OK`）通过；新增 8 项单测（[containers.test.ts](test/containers.test.ts)），**全量 466 项模拟单测（466/466 通过、0 失败、0 跳过）** 与 `git diff --check` 全部通过。当前本地端口 `25565` 与 `4318` 均未运行，真服实机验证待拉起原版 1.21.1 服务端与 `SIMCompanion` 后进行。

**2026-12-16 独立蓝图与 Mod 级施工引擎 [src/building/](src/building/index.ts) + `schemat.io` 联网搜下 + 精准朝向 `place`（提示词 `sim-v2-34` 已获批准并写入 `.prompt-approval.local.json`，模拟单测 458/458 全绿，真服连接因 25565 当前为 Forge 服务端断开而待切回原版 1.21.1 服务端后重启复测）：**
- **① 底层 `place` 精确放置扩展（[schema.ts](src/schema.ts)、[operation-gateway.ts](src/operation-gateway.ts)、[actions.ts](src/actions.ts)、[actions.md](docs/actions.md)）**：
  - `place` 新增可选 `half('top'|'bottom')`、`sneak(boolean)`、`lookYaw`、`lookPitch`（经 `_genericPlace` 与朝向切换透传；并支持双层半砖与 `wall_torch`/`*_wall_sign`/`*_wall_hanging_sign`/`*_wall_banner`/`redstone_wire` 状态验收），同时保持 47 种模型操作数不变，已重新生成 [actions.schema.json](docs/actions.schema.json)。
- **② 多格式蓝图解析与 `schemat.io` 蓝图库（[formats.ts](src/building/formats.ts)、[catalog.ts](src/building/catalog.ts)）**：
  - 复用随 Mineflayer 安装的 `prismarine-nbt` 解析 **`.litematic`**（含多 Region、负 Size 与 64 位压缩 `BlockStates`）、**Sponge v2/v3 `.schem`** 与 **原版结构 `.nbt`**，支持 Y 轴 `0°/90°/180°/270°` 旋转（同步旋转 `facing`/`axis`/`rotation`）与真实材料汇总（双层半砖×2、门/床半格去重、墙挂/红石映射）。
  - `BlueprintCatalog` 支持 `schemat.io` API 搜索、仅限公网 HTTPS 的 SSRF 校验下载、NBT 校验落盘至 `blueprints/`（`.gitignore` 排除二进制蓝图）与本地列表查看。
- **③ Mod 级朝向解算、分层 Diff 施工与方案 A 自动补料（[placement.ts](src/building/placement.ts)、[builder.ts](src/building/builder.ts)、[skills.ts](src/building/skills.ts)、[companion-skills.ts](src/companion-skills.ts)、[runtime.ts](src/runtime.ts)、[companion.ts](examples/companion.ts)、[long-horizon.ts](src/long-horizon.ts)）**：
  - 支持正/倒置楼梯、上/下/双层半砖、原木轴向、墙火把、面对交互方块自动潜行与非碰撞可达站位筛选；对比世界时忽略楼梯拐角 `shape`、围栏连接与 `waterlogged` 等自动属性。
  - 新增 `blueprint_manage`（`search`/`download`/`list`/`inspect`）与 `build_blueprint` 技能：按 Y 层由低到高清理杂物并施工，背包缺料时优先从附近箱子、已记录箱子或 `supplyChests` 取料（方案 A），仍缺料则暂停并返回精确 `missingMaterials`；多轮施工计入长程签名并支持 `canAutoRenewLongHorizonWindow` 自动续窗。
- **④ 大脑提示词 `sim-v2-34` 批准与运行核对现状（已批准启用，真服待切回原版服务端后复测）**：
  - 用户回复 `yes` 后已将 `sim-v2-34`（审阅 hash `dd15373cd0d62052ac3412c66b9aceb1e6a4a0b7071b44b1a52f272725623218`）写入本机 `.prompt-approval.local.json`；`pnpm build` 与 `scripts/start-all-test.ps1 -Check`（`sim-v2-34:OK`）通过；新增 6 项蓝图与施工单测（[building.test.ts](test/building.test.ts)），**全量 458 项模拟单测全部通过（458/458 通过、0 失败、0 跳过）**与 `git diff --check` 通过。
  - 执行 `scripts/start-companion.ps1 -SkipBuild` 启动 `SIMCompanion` 时，诊断界面曾短暂在 `http://127.0.0.1:4318` 监听，但连接 `127.0.0.1:25565` 时被服务器以 `"This server has mods that require Forge to be installed on the client. Contact your server admin for more details."` 踢出并退出（代码 1）；待将 25565 切回原版 `1.21.1` 服务端并重启 `SIMCompanion` 后再行真服实机施工验证。

**2026-12-14 MC 1.21.1 组件铁砧协议重写 + 附魔书 `stored_enchantments` 解码 + `respond` 行动承诺护栏补强（提示词未改动，模拟单测 452/452 全绿，待真服复测）：**
- **① 重写 `anvil` 为 MC 1.21.1 服务端权威协议驱动（[extensions.ts](src/extensions.ts)）**：
  - 放弃依赖已停留在 1.20.4 结构、导致 `finalEnchs.map is not a function` 的 `prismarine-item` `Item.anvil` 与 Mineflayer `openAnvil`，改用 `openBlock` + `moveSlotItem` 精确槽位放入、监听 `craft_progress_bar` 服务端真实经验等级消耗、等待服务端输出槽 `slots[2]` 产物并在取物前校验预算/经验与 `putAway(2)` 背包核对；不再受同物品多件 `AMBIGUOUS_NATIVE_ITEM` 限制。
- **② 统一 MC 1.21.1 `enchantments` / `stored_enchantments` 组件附魔解码（[observation.ts](src/observation.ts)、[operation-references.ts](src/operation-references.ts)、[recipes.ts](src/recipes.ts)）**：
  - 在 `observation.ts` 新增导出 `extractItemEnchants(item, registry)`，同时解析 `componentMap` / `components` 中的 `enchantments` 与附魔书 `stored_enchantments`（含 `{ id, level }` 映射为附魔名），让 `snapshot`、`observe_inventory`、`specialMaterial` 与 `enchant`/`anvil` 回执均能直接看见剑与附魔书附魔。
- **③ 补强 `respond` 未提交行动拦截（[agent-progress.ts](src/agent-progress.ts)）**：
  - 扩展 `detectUncommittedActionPromise`，同步拦截「好，我把附魔书丢给你。」等未带 `这就/马上` 的行动承诺并排除「我已经……了」过去式与疑问句。
- **④ 验证与现状（模拟单测通过，待真服复测）**：
  - 在 [extensions.test.ts](test/extensions.test.ts)、[script-sandbox.test.ts](test/script-sandbox.test.ts)、[operation-coverage.test.ts](test/operation-coverage.test.ts)、[agent-v2.test.ts](test/agent-v2.test.ts) 将测试升级为 MC 1.21.1 `componentMap` + `openBlock` 真实协议路径；`pnpm build`、**全量 452 项模拟单测全部通过（452/452 通过、0 失败、0 跳过）**、`git diff --check` 与 `start-all-test.ps1 -Check`（`sim-v2-33:OK`）全部通过。

**2026-12-14 沙箱 `sim.enchant` / `sim.anvil` / `sim.useItem` 补齐 + 1.21.1 附魔台竞态与组件附魔解码修复（提示词未改动，模拟单测 451/451 全绿，待真服复测）：**
- **① 沙箱直接支持工作站与右键使用（[script-sandbox.ts](src/script-sandbox.ts)）**：
  - 在 `run_script` 沙箱新增 `sim.enchant(x, y, z, { item?, choice?, maxLevelCost? })`、`sim.anvil(x, y, z, { item, second?, rename?, maxLevelCost? })` 与 `sim.useItem({ durationMs?, offHand? })`；内部通过分 3 页扫描全部 36 个背包槽（含热键栏 36–44 槽）自动解析最新 `itemRef` 并优先选取未附魔物品，再经单一原生执行器提交流程。
  - 当脚本误用 `sim.interact` 点附魔台或铁砧时，在 `WINDOW_ACTION_REQUIRED` 错误信息中直接提示改用 `sim.enchant` / `sim.anvil`。
- **② MC 1.21.1 空附魔台竞态与组件附魔解码（[extensions.ts](src/extensions.ts)、[operation-references.ts](src/operation-references.ts)）**：
  - `extensions.ts` 的 `enchant` 在收到全 0 初始报价（`[0, 0, 0]`）时增加有界 `observeUntil`（1.5s）等待服务端写入正数等级报价，避免因 Mineflayer 不重发 `ready` 事件而误判 `INSUFFICIENT_LEVEL`。
  - `operation-references.ts` 的 `enchantSummary` 同步兼容 MC 1.21.1 组件格式 `{ id, level }`，通过 `bot.registry.enchantments` 解析为 `{ name, lvl }`。
- **③ 验证与现状（模拟单测通过，提示词与 Schema 未改动，待真服复测）**：
  - 在 [script-sandbox.test.ts](test/script-sandbox.test.ts)、[extensions.test.ts](test/extensions.test.ts)、[operation-coverage.test.ts](test/operation-coverage.test.ts) 新增回归测试；`pnpm build`、**全量 451 项模拟单测全部通过（451/451 通过、0 失败、0 跳过）**、`git diff --check` 与 `start-all-test.ps1 -Check`（`sim-v2-33:OK`）全部通过。

**2026-12-14 显式 `!` / `！` 指令替代自然语言关键词拦截 + 保留空闲态 `reply` 上下文（模拟单测 449/449 全绿，待真服复测）：**
- **① 取消自然语言关键词硬控拦截（[agent-loop.ts](src/agent-loop.ts)、[companion.ts](examples/companion.ts)）**：
  - 删除 `AgentLoop.handle` 中对裸词 `"继续"`、`"停"`、`"暂停"`、`"等一下"`、`"不做了"` 等的正则硬拦截，改为导出 `parseDirectCommand` 解析显式 `!` / `！` 前缀指令：`!停`/`!stop`/`!cancel`/`!halt`/`!取消`（停止并清空待办）、`!暂停`/`!pause`（暂停）、`!继续`/`!resume`/`!恢复`（恢复）、`!状态`/`!status`（查看当前任务状态与挂起/排队数，不打断运行中任务）、`!帮助`/`!help`（查看指令，不打断任务）及未知 `!xxx` 本地提示；所有未带 `!` / `！` 前缀的自然语言消息（含单发 `"继续"`、`!!!"`）均直接交由 LLM 结合上下文语义理解。
- **② 保留空闲态对话回复上下文（[agent-context.ts](src/agent-context.ts)）**：
  - `buildDecisionContext` 在 `goal === null` 时不再只保留 `observation/query/batch`，同步在 `lastEvents`（上限放宽至最近 6 条）保留 `reply` 与 `message` 事件，确保机器人此前询问“需要我继续去挖铁吗？”后，玩家回复 `"继续"` 时 LLM 能看见上一条提问。
- **③ 验证与现状（模拟单测通过，提示词未改动，待真服复测）**：
  - 更新 [agent-v2.test.ts](test/agent-v2.test.ts)、[agent-brain.test.ts](test/agent-brain.test.ts)、[goal-arbiter.test.ts](test/goal-arbiter.test.ts) 中旧控制词测试为显式 `!` 指令，并新增 4 项回归测试；`pnpm build`、**全量 449 项模拟单测全部通过（449/449 通过、0 失败、0 跳过）**、`git diff --check` 与 `start-all-test.ps1 -Check`（`sim-v2-33:OK`）全部通过。

**2026-12-14 远距直达存箱 + 在途动作状态感知 + 地下爬升定向与连续跟随平滑优化（提示词 `sim-v2-33` 已审阅并写入本地批准文件 `.prompt-approval.local.json`，模拟单测 445/445 全绿，待真服复测）：**
- **① 远距存箱不先盲搜 32 格（[companion-work-skills.ts](src/companion-work-skills.ts)、[companion-skills.ts](src/companion-skills.ts)）**：
  - `store_items` 新增可选坐标参数 `position{x,y,z}`（与 `containerRef` 二选一），预算相应调整为 `4`；传入坐标时先跨区块 `register_position` + `navigate`（`30s` 超时且遇到部分爬升 `ASCENT_BLOCKED` 自动续爬一次）到达箱子附近后再 `observe_targets` 匹配容器并完成双侧增量存仓。
- **② 在途动作 `activeAction` 上下文与 `sim-v2-33`（[agent-context.ts](src/agent-context.ts)、[agent-brain.ts](src/agent-brain.ts)、[agent-prompts.ts](src/agent-prompts.ts)）**：
  - `buildDecisionContext` 在 `pendingBatch` 运行中注入 `activeAction`（含技能名/参数与已运行耗时），区分尚未结束的动作与旧 `lastTool` 历史结果，避免玩家询问“在干什么”时误报旧搜索失败；新版提示词 `sim-v2-33`（审阅标识 `b6069e37afec6e31b273381e93267e90ea8d4eff5c83eaea4c340e5edb89e72b`）已由用户回复 `yes` 批准启用。
- **③ 地下上升定向与平滑连续跟随（[primitives.ts](src/navigation/primitives.ts)、[navigator.ts](src/navigation/navigator.ts)、[script-sandbox.ts](src/script-sandbox.ts)、[goal-verification.ts](src/goal-verification.ts)、[actions.md](docs/actions.md)）**：
  - `digStepUp` / `ascendStaircase` 引入目标朝向 `preferDir` 评分（保留少挖方块优先级并优先朝目标 XZ 方向开阶梯）及更紧凑时间预算判断（`1400ms`/步、分段起爬余量 `900ms`）；`sim.moveTo` 默认超时放宽至 `25s`（上限 `45s`）；
  - `Navigator.followEntity` 在开阔平地切换为直视连续移动/疾跑追随（减少 `GoalFollow` 频繁清停抖动），遇障/高差无缝切回 `GoalFollow`；`follow_player_for` 与 `followed_for` 时长上限扩展至 `120s`（默认 `60s`）。
- **④ 验证与现状（模拟单测通过，`sim-v2-33` 已批准，待真服复测）**：新增 4 项回归测试（[companion-work-skills.test.ts](test/companion-work-skills.test.ts)、[navigation.test.ts](test/navigation.test.ts) +2 项、[long-horizon.test.ts](test/long-horizon.test.ts)）；`pnpm schema`、`pnpm build`、`pnpm prompts:export`、**全量 445 项模拟单测全部通过（445/445 通过、0 失败、0 跳过）**与 `git diff --check` 全部通过；`.prompt-approval.local.json` 已更新为 `sim-v2-33`。

**2026-12-11 导航上升规划器 + 类型化导航失败 + 跟随收紧（未改提示词与 Schema，模拟单测 438/438 全绿，首次真服运行已做、专门复测未做，详见 [issue](docs/issues/navigation-ascent-and-follow.md) 第 8 节）：**
- **① 进度看门狗与失败原因**（[navigator.ts](src/navigation/navigator.ts)）：`goto` 期间每 200ms 观察到目标的距离，原地不动且未接近目标持续 5 秒、或持续移动但 15 秒内从未接近目标时停止寻路并返回 `NAV_NO_PROGRESS`（正常绕行不受影响）；寻路思考超时返回 `NAV_SEARCH_TIMEOUT`，找不到路返回 `NO_PATH`，原因同时写入 `error.data.reason`。[agent-loop.ts](src/agent-loop.ts) 把前两类计为无副作用错误，[companion-work-skills.ts](src/companion-work-skills.ts) 把它们计为被路径阻挡。
- **② 上升规划器**（`ascendToward`、[primitives.ts](src/navigation/primitives.ts)）：目标高于当前位置且普通寻路失败时，在"挖台阶"（新增 `ascendStaircase`：逐层预查、自上而下挖 3 格、上步、确认高度确实增加）与"搭柱"之间选择，一种失败带原因后换另一种；两者共用上方柱体危险预查 `peekAscentHazard`（水、岩浆、受重力方块、不可破坏方块、未加载区块）。全部失败返回 `ASCENT_BLOCKED` 并附各策略的尝试结果。[profiles.ts](src/navigation/profiles.ts) 新增 `allowDigAscent`（terrain / pickup 允许，careful 禁止）。
- **③ 到达判定**：目标与当前位置水平同格、只有高度差且 `range <= 1` 时不再判为到达，改为触发上升（此前原地不动即可"到达"）。
- **④ 跟随**：仅在连续 1 秒没有接近玩家且玩家在上方时才搭柱；进入较小范围才停、离开较大范围才走；地面平坦无障碍时允许冲刺追赶。
- **⑤ 未做**：持续跟随模式（跟随仍为单次最长 30 秒，到期后需模型重新下发）、`navigate` 垂直容差参数、沙盒上升接口、跟随被生存反射打断后的自动恢复，这些涉及技能契约或提示词，需要评审。
- **⑥ 验证与现状**：[navigation.test.ts](test/navigation.test.ts) 新增 7 项用例（危险方块分类、封闭空间挖台阶、水/流沙/基岩阻挡、类型化错误码、同格高差到达判定、看门狗、斜坡跟随不搭柱、空路径报告），[local-scene.test.ts](test/local-scene.test.ts) 新增 1 项（暂停消息带失败原因）；`pnpm build` 与全量 438 项模拟单测逐文件通过（438/438，0 失败）；`docs/actions.md` 已同步。**模拟结果不等于实服验证**：挖台阶的跳跃上步、看门狗阈值和冲刺追赶尚未在真实服务器专门验证。
- **⑦ 首次真服运行（2026-12-11，真实模型）**：新的错误码与看门狗已在真服生效（出现 `NAV_NO_PROGRESS`、`NAV_SEARCH_TIMEOUT`、`ASCENT_BLOCKED`，之后多次导航成功）。运行暴露两个问题并已修正：寻路器一步都算不出时原被报成"未到达目标"或 `ASCENT_BLOCKED`，现报 `NO_PATH`；"连续尝试未产生有效进展，已暂停"现在带最近失败原因。
- **⑧ 沙子等下落方块（2026-12-11，模拟单测 440/440 全绿，尚未真服验证）**：首次真服运行中伙伴处在沙子环境里时寻路器立即返回空路径（推断是寻路器禁止在沙子下方挖掘）。经玩家同意，[safe-movements.ts](src/navigation/safe-movements.ts) 改为参考 Baritone 的做法：`terrain` / `pickup` 下允许在沙子、沙砾下方挖掘，把上方会落下的方块数量计入代价（每层加 1，最多数 8 层），薄的沙墙照常挖穿，厚的沙丘优先绕行。铁砧、滴水石块下方与紧邻液体的方块仍不挖，`careful` 档保持禁止。挖掘期间不计入"无进展"。新增 2 项模拟用例；厚沙柱中反复挖开的实际耗时、被落沙埋住后的表现待真服验证，详见 issue 第 10 节。
- **⑨ 竖井短超时与分段上升（2026-12-11，模拟单测 441/441 全绿，尚未真服验证）**：实服日志中伙伴在约 `(98,17,-5)` 的竖井内被要求前往 `(90,64,1)`，模型反复使用 `timeoutMs: 4000` 的 `moveTo`：第一次只搭高 1 层，随后 13 次全部超时。根因是普通 A* 先消耗约 45% 预算，且一次上升最多尝试 12 层，短预算内无法完成。现改为正上方同格目标直接上升、其他高目标只给 A* 短机会；按调用截止时间限制每次攀爬层数，在当前竖井内分段继续，达到目标 Y 后再做最终水平寻路。只上升一部分即受阻时返回 `ASCENT_BLOCKED` 并保留已上升高度与各段尝试。新增 1 项 4 秒预算分段搭柱回归测试，并修正 3 项受新流程影响的旧断言；`pnpm build` 与 41 个测试文件逐文件运行 441/441 通过。成熟方案评估：官方 Baritone 是 Java 客户端模组，不能直接嵌入当前 Node/Mineflayer 进程；`@miner-org/mineflayer-baritone` 是第三方 JS 移植，可作后续可选后端试点，但不能直接替换当前已加固的安全导航。详见 issue 第 11 节。**2026-12-11 已按玩家要求自动重启 SIMCompanion，诊断端口 4318 正常，Bot 已重新出生并连接 1.21.1 测试服；导航行为的实机复测尚未进行。**

**2026-12-11 长程任务系统 Phase 1 + 核心韧性落地（[long-horizon.ts](src/long-horizon.ts)，已批准 `sim-v2-32` 并写入本机 `.prompt-approval.local.json`，模拟单测 429/429 全绿，尚未真服复测）：**
- **① 架构与能力实现（覆盖多阶段科技/制作、开放式搬运评估停步、大型建造断点续传）**：
  1. **分层里程碑清单（`milestones` + `plan_progress` 决策，[long-horizon.ts](src/long-horizon.ts)、[agent-contract.ts](src/agent-contract.ts)）**：支持按依赖链 `dependsOn` 拆解阶段目标并绑定程序可核验 `checks`，每次观测与批操作后由程序自动推进并发送 1 行进度播报（如 `【进度 1/3】已完成「...」，接下来：...`）；
  2. **置顶任务小本本（`goal.notebook` + [agent-context.ts](src/agent-context.ts) 保活）**：保存箱子/熔炉/矿洞/建筑原点等最多 24 条关键KV事实，并在 64KB 上下文压缩时免疫裁切（连同 `goal.milestones` 与 `longHorizonStatus`）；
  3. **真进展驱动的自动续窗与硬熔断（`canAutoRenewLongHorizonWindow`、[agent-loop.ts](src/agent-loop.ts)）**：对于 `horizon:'long' | 'open_ended'`（或含 `>= 2` 里程碑）的任务，单轮额度用尽且存在经程序确认的新里程碑完成 / 采集账本变化 / 合成熔炼存仓回执 / 笔记更新时，自动刷新窗口并计数（默认上限 `maxAutoRenewals = 10`）；无真实进展或超过总时长仍安全暂停，防止失控死循环；
  4. **开放式阶段停步评估与生存维护提示（`buildLongHorizonAdvisory` / `recordGoalDeath`）**：在上下文注入 `longHorizonStatus`，提供 `inventoryPressure`（空位 `<= 2` 与已知箱子数）、`toolHealthAlert`（耐久 `<= 15`）、`deathRecovery`（死亡后不丢任务，将死亡坐标写入 `notebook.lastDeath` 与 `deathCount`）及 `open_ended` 专属 `shouldEvaluateStop` 提示，辅助模型判断继续存仓、直接 `finish` 或 `ask` 玩家停下/继续；
  5. **路由保护与大脑提示词（[agent-brain.ts](src/agent-brain.ts)、[agent-prompts.ts](src/agent-prompts.ts) → `sim-v2-32`）**：长程目标强制走主推理模型不降级；新增 `sim-v2-32`（审阅标识 `90a400e74c8c459464227bcfc946cdb6ca22e8fadeef1a1c46e34f4052edf089`），已导出至 [brain-prompts-review.md](docs/brain-prompts-review.md)，用户审阅回复 `yes` 后已写入本机 `.prompt-approval.local.json`。
- **② 验证与现状（模拟单测通过，真服与 Phase 2/3 待续）**：新增 5 项长程回归测试（[long-horizon.test.ts](test/long-horizon.test.ts)）；`pnpm build`、`pnpm prompts:export`、**全量 429 项模拟单测全部通过（429/429 通过、0 失败、0 跳过）**与 `git diff --check` 通过；自动满包归仓抢占（Phase 2 自动化子目标）与 `ProjectBlueprint` 分层建筑续建器（Phase 3）及真服实机验证仍按计划待做。

**2026-12-10 取消攻击玩家硬拦截规则 + 高空跟随连续垫高上升修复（沿用已批准 `sim-v2-31`，未改提示词，模拟单测 424/424 全绿，待重启 `SIMCompanion` 后真服复测）：**
- **① 取消 `PLAYER_DAMAGE_RISK` 攻击玩家限制（保留中立动物/宠物默认保护）**：
  - [profiles.ts](src/combat/profiles.ts)：默认关闭 `protectPlayers` 与 `protectOwners`（仍保留显式策略配置能力与空 `owners` 修复）；
  - [engine.ts](src/combat/engine.ts)、[companion-combat-skill.ts](src/companion-combat-skill.ts)、[actions.ts](src/actions.ts)、[actions.md](docs/actions.md)：移除 `engage_entity`、`combat_engage(mode='target')` 与 `attack_once` 对玩家目标和近玩家波及的 `PLAYER_DAMAGE_RISK` 硬拦截；保持 `schema` 默认值字段不变使 `sim-v2-31` 审批哈希继续匹配。
- **② 修复高处跟随/导航“只搭一块无法连续上升”问题（[primitives.ts](src/navigation/primitives.ts)、[navigator.ts](src/navigation/navigator.ts)）**：
  - `pillarUp` 上限提至 16 格，每层加入落地稳定等待（`onGround !== false && y >= base.y + 0.98`）、脚下积雪/草等可替换软覆盖清理、居中纠偏以及重试确认，解决实服 1.21.1 上第 2 块起尚在浮空阶段即采样旧坐标导致无法继续垫高的问题；
  - `Navigator.navigateTo` 先水平走近悬空目标下方后再连续垫高，达到距目标 `range` 内即直接验收成功；
  - `Navigator.followEntity` 在跟随期间检测到玩家高于自身 `> 1.5` 格且水平就近时主动暂停 `GoalFollow` 并按剩余时间连续调用 `pillarUp` 爬升追随。
- **③ 验证与现状（模拟单测通过，真服待复测）**：更新/新增 [extensions.test.ts](test/extensions.test.ts)、[combat.test.ts](test/combat.test.ts)（+1 项）与 [navigation.test.ts](test/navigation.test.ts)（+1 项）；`pnpm schema`、`pnpm build`、**全量 424 项模拟单测全部通过（424/424 通过、0 失败、0 跳过）**、`scripts/start-all-test.ps1 -Check`（`sim-v2-31:OK`）与 `git diff --check` 全部通过；请重启 `SIMCompanion`（双击 `启动AI伙伴V2.cmd`）进服复测。

**2026-12-10 战斗主循环控制状态清除冲突修复 + 生存反射与 LLM 并发修复（沿用已批准 `sim-v2-31`，未改提示词，模拟单测 422/422 全绿，待重启 `SIMCompanion` 后真服复测）：**
- **① 追击“边冒疾跑粒子边原地蠕动”实机问题定位（`logs/diagnostics.jsonl` seq 25102–25115 + [engine.ts](src/combat/engine.ts)）**：
  - `CombatEngine.engageEntity()` 的 50ms 主循环此前在 `case 'chase'`、`retreat`、`creeper_kite`、`strafe_and_space` 中**每次迭代都无条件执行 `b.clearControlStates?.()`**；
  - 进入追击后，`mineflayer-pathfinder` 在 `physicsTick` 刚拉起 `forward` + `sprint`（产生脚下疾跑粒子），50ms 后即被 `engageEntity` 清空控制键，导致速度反复归零并只能“原地蠕动”；`creeper_kite` 在不举盾时同时请求 `back` + `sprint` 也无法真正向后疾跑。
- **② 战斗控制状态稳定性修复（[engine.ts](src/combat/engine.ts)、[combat.test.ts](test/combat.test.ts) +1 项）**：
  - 按 `activeMode` 仅在切换战术分支或首次进入 `chase` 时清空旧控制态，连续追击、`retreat`、`strafe_and_space` 与 `shield_block` 不再每 50ms 破坏 `pathfinder` / 疾跑 / 横移状态；仅在方位角偏差 `> 0.18 rad` 或刚切入模式时重转视角；`creeper_kite` 不举盾时改为面向远离方向 `forward + sprint` 真正疾跑拉距。
- **③ 同步汇总今天前序 5 项生存/战斗并发修复（`sim-v2-31` 同批构建）**：
  1. `AgentLoop.checkSurvival()` 跟踪 `llmInFlight` 与 `actions.inCombat`，不再用 `low_health` 频繁中止在途大模型决策并在 `step()` 返回前白耗 `goal.noProgress`；`inCombat` 期间仅溺水/岩浆/着火寻水可中断；`runReflex()` 截止时间放宽至 20s；
  2. `computeCombatThreat` 新增 8 格内中距 `nearestEngageTarget`（`<= 2` 怪、含 `wither_skeleton`/`blaze`/`witch`/`vindicator`/`piglin`），持近战武器遇袭/近身主动派发 `engage_entity` 自卫；
  3. `SurvivalReflex` 新增 `lastDamageAt` 与 `isConfirmedThreatFree`，确认无威胁且无新掉血时停止低血原地瞎晃；`creeperClose` 逃跑冷却缩短至 150ms、有实测威胁低血撤退缩短至 300ms。
- **④ 验证与现状（模拟单测通过，真服待复测）**：`pnpm build`、**全量 422 项模拟单测全部通过（422/422 通过、0 失败、0 跳过）** 与 `git diff --check` 全部通过；请重启 `SIMCompanion`（双击 `启动AI伙伴V2.cmd`，无需重批提示词）进服复测追击与打怪移动。

**2026-12-10 独立通用战斗引擎 [src/combat/](src/combat/index.ts) + `engage_entity` / `combat_engage` + 野外主动举盾自卫（已批准 `sim-v2-31`，模拟单测 417/417 全绿，尚未真服复测）：**
- **① 独立战斗架构（参考开源 `mineflayer-pvp` / `mineflayer-custom-pvp` 实战机制并严格接入单写者 `ActionExecutor` 租约与独立 [src/navigation/](src/navigation/index.ts)）**：
  1. **武器冷却、生物分类与可调保护策略（[profiles.ts](src/combat/profiles.ts)）**：覆盖 1.21.1 剑（625ms）/斧（1000–1250ms）/三叉戟（910ms）/重锤（1670ms）精确攻击冷却与 DPS 自动选刀（`selectBestMeleeWeapon`）；默认保护玩家与中立村民/傀儡/宠物，同时支持玩家明确点名（`target`/`entityNames`）或 `allowFriendlyTargets` / `allowPlayerTarget` / `playerSweepGuardDistance` 灵活放开；
  2. **纯函数战术引擎与独立主循环（[tactics.ts](src/combat/tactics.ts)、[engine.ts](src/combat/engine.ts)、[index.ts](src/combat/index.ts)）**：进场自动换最优护甲、副手盾与武器；按真实冷却节奏挥刀并强制“攻前降盾/退出与取消必降盾”（解决开源 `mineflayer-pvp` 停战卡盾缺陷）；面对苦力怕击退拉距防爆；冷却间隙及面对骷髅等远程怪周期性举盾挡箭；安全地形横移拉扯（借 `isStrafeDirectionSafe` 避开岩浆/悬崖）与追击前方岩浆急停；残血（`<= retreatHealth`）先撤离、拉距后自动吃食回血并在恢复至 `reengageHealth` 后重返交战；
  3. **底层动作、高级技能与沙箱集成**：新增原生动作 `engage_entity`（[schema.ts](src/schema.ts)、[operation-gateway.ts](src/operation-gateway.ts)、[basic-operations.ts](src/basic-operations.ts)、[actions.ts](src/actions.ts)、[actions.md](docs/actions.md)、已生成 [actions.schema.json](docs/actions.schema.json)，当前共 **48 种动作（含 operate）/47 种模型操作/16 种查询**）；新增 `combat_engage` 技能（[companion-combat-skill.ts](src/companion-combat-skill.ts)、[companion-skills.ts](src/companion-skills.ts)）支持 `clear_hostiles`（清怪）、`target`（打击指定目标）、`hunt`（狩猎动物取肉/战利品并经 [collection-ledger.ts](src/collection-ledger.ts) 核验入包）与 `defend_player`（贴身护卫玩家）；[script-sandbox.ts](src/script-sandbox.ts) 新增 `sim.fight(opts)`；
  4. **野外主动举盾与多怪自卫升级（[observation.ts](src/observation.ts)、[survival.ts](src/survival.ts)、[agent-loop.ts](src/agent-loop.ts)）**：新增 `rangedThreat` 与 `nearestMeleeTarget`（挥刀防误伤半径收紧至 `2.2` 格）；携带副手盾牌遇远程怪或低血近战主动触发无告警 `shield_block` 反射；武装自卫放宽至最多 2 名普通敌对怪（`>= 12 HP`），并按实际武器冷却节流；
  5. **大脑提示词（[agent-prompts.ts](src/agent-prompts.ts) → `sim-v2-31`，审阅 hash `71e090c7081721888bf35ba1bceb8027fcb236380d73e2c918968f31416bc6a4`，已导出至 [brain-prompts-review.md](docs/brain-prompts-review.md)，用户审阅回复 `yes` 后已写入本机 `.prompt-approval.local.json`）**。
- **② 验证与现状**：新增 5 项战斗专项单测（[combat.test.ts](test/combat.test.ts)），同步更新 [operation-coverage.test.ts](test/operation-coverage.test.ts)（47 动作）与 [agent-v2.test.ts](test/agent-v2.test.ts)（13 个技能）；`pnpm build`、`pnpm schema`、`pnpm prompts:export`、**全量 417 项模拟单测全部通过（417/417 通过、0 失败、0 跳过）**、`scripts/start-all-test.ps1 -Check`（`sim-v2-31:OK`）与 `git diff --check` 通过；等待通过 `启动AI伙伴V2.cmd` / `一键启动SIM测试.cmd` 上服开展真服实机验证。

**2026-12-10 技能动作额度预留与恢复死锁修复（未改提示词，沿用已批准 `sim-v2-30`，模拟单测 412/412 全绿，尚未真服复测）：**
- **① 实机追踪定位问题**：上次“挖几个铁”任务做完石镐后仅剩 `operations: 11`，大模型随后调用 `mine_blocks(count: 3)`（需预留 `16` 个动作），触发了双重死锁：1）`executeDecision` 直接暂停且未先把剩余额度返回给模型让其自动缩小 `count`；2）玩家发送“挖铁”被判定成 `amend`/`resume` 后，`renewExecutionWindow()` 因 `calls >= 3 && operations >= 4` 拒绝刷新额度，结果 `operations` 卡死在 `11`，每说一次“挖铁”或“继续”都立刻再卡在“本轮动作额度不足以预留整个技能”。
- **② 修复内容（[agent-loop.ts](src/agent-loop.ts)、[agent-v2.test.ts](test/agent-v2.test.ts) +1 项）**：
  1. `executeDecision` 发现 `goal.budget.operations < cost` 时，若当前非重复且剩余 `operations >= 4`，先向模型返回可恢复错误 `SKILL_BUDGET_INSUFFICIENT`（附当前剩余 `operations` 与所需额度）让模型自主缩小 `count`/`maxOps` 或改小批次；若连续重复提交或剩余 `< 4` 再暂停；
  2. `control('resume')` 检查最近控制暂停原因，若此前正是因“额度不足 / 额度已用完”而暂停，强制 `freshInstruction = true` 重开完整执行窗口（同时保留非额度类暂停不无故刷满额度的既有约束）。
- **③ 验证**：`pnpm build`、**全量 412 项模拟单测全部通过（412/412 通过、0 失败、0 跳过）**、`git diff --check` 通过；真服仍待重启 `SIMCompanion` 后复测。

**2026-12-10 独立通用寻路引擎 [src/navigation/](src/navigation/index.ts)（复用与加固 `mineflayer-pathfinder`，未改提示词，沿用已批准 `sim-v2-30`，模拟单测 411/411 全绿，尚未真服复测）：**
- **① 根因排查（基于 `mineflayer-pathfinder@2.4.5` 源码实查）**：
  1. **往岩浆里跳/擦边掉入岩浆**：原生 `getMoveParkourForward` 可隔岩浆池起跳且未拦截岩浆沿线对角切角；`exclusionAreasStep` 默认无岩浆安全缓冲带，`exclusionAreasPlace` 允许直接向岩浆上空斜搭；且运行时无前方岩浆急停监测；
  2. **捡不到物品**：`GoalNear(..., range)` 只贴近 `range=1` 相邻方块边缘，面对边缘掉落物常停在 ~0.9–1.5 格拾取边缘外而直接判已到达；
  3. **有时往下挖更多时候不会且极危险**：旧 `movement-policy` 只开放树叶/雪/草等软覆盖物，自然泥土/石头全部禁挖；而若只开 `canDig` 不限制 `getMoveDown`，原生寻路会把头顶/脚下当空洞直接垂直往下挖（MC 第一大忌）；
  4. **不会搭高**：`movement-policy` 显式禁用 `allow1by1towers` 且清空 `scafoldingBlocks`；同时原生 `mineflayer-pathfinder` 在 1.21.1 上用 `y + 1 < entity.position.y` 判断脚下放块易因碰撞箱被服务端退回。
- **② 独立架构与实现（[profiles.ts](src/navigation/profiles.ts)、[safe-movements.ts](src/navigation/safe-movements.ts)、[primitives.ts](src/navigation/primitives.ts)、[navigator.ts](src/navigation/navigator.ts)、[index.ts](src/navigation/index.ts)、[actions.ts](src/actions.ts)、[movement-policy.ts](src/movement-policy.ts)、[src/index.ts](src/index.ts)）**：
  1. **分层 Terrain 策略（`terrain` / `careful` / `pickup`）**：`terrain` 允许安全挖掘泥土/草方块/沙砾/沙子，携带合适镐且耗时可控（`<= 2500ms`）时允许挖掘天然岩石开路，同时将玩家建材（木板/台阶/箱子/工作站/门/矿石/农作物）锁入不可破坏保护；脚材优先级 `SCAFFOLDING_PRIORITY` 严格剔除沙子/沙砾等下落块与贵重块；
  2. **六重岩浆与下挖安全防护（`createSafeMovements`）**：禁止跨越岩浆/火焰/深谷跑酷；禁止邻接岩浆/火/仙人掌斜向切角；新增岩浆 1 格安全缓冲惩罚（`lavaBufferCost=25/30`）并禁止正对岩浆上空搭桥（100）；禁止挖掘下方紧贴岩浆的方块；重写 `getMoveDown` 仅允许“脚下一层下方已确认安全实体承重且四周无岩浆”的单格安全下挖，严禁直挖掉入空洞或岩浆；
  3. **1.21.1 碰撞箱安全原地垫高 `pillarUp` 与末段拾取闭环 `closeToDroppedItem`**：`pillarUp` 检查四邻无岩浆、头顶无下坠沙砾并清理软挡路方块后，等待跳跃至 `y >= floorY + 1.01` 再向下放块并校验落块确认，在 `Navigator.navigateTo` 上行 `NoPath` 时自动触发垫高重寻；`range <= 1` 到达后检测附近 1.85 格内掉落物并在确认前方路径安全无岩浆时补齐末段拾取；挂载 `physicsTick` 实时前方岩浆急停保护 `isImmediateLavaAhead`；
  4. **`MinecraftActions` 与统一导出**：`MinecraftActions` 持有独立 `navigator`（默认 `'terrain'` 策略）统一承接 `navigate`/`follow`；[movement-policy.ts](src/movement-policy.ts) 向后兼容委托 `'careful'` 策略。
- **③ 验证（[navigation.test.ts](test/navigation.test.ts)，+6 项）**：`pnpm build`、**全量 411 项模拟单测全部通过（411/411 通过、0 失败、0 跳过）**、`scripts/start-all-test.ps1 -Check`（`sim-v2-30:OK`）与 `git diff --check` 通过；待双击 [一键启动SIM测试.cmd](一键启动SIM测试.cmd) 开展真服实机验证。

**2026-12-10 通用遇险自救与防误唤醒/死后刷屏修复（已批准 `sim-v2-30`，模拟单测 405/405 全绿，尚未真服复测）：**
- **① 实机追踪定位问题**：矿区挖铁踏入岩浆后，旧系统存在 4 类通用缺陷：1）离开岩浆后的持续燃烧 DOT 期间未识别 `onFire` 与附近水源 `nearestWater`，无法主动奔水灭火；2）低血（`<= 6`）时即使附近无近身敌人也不吃食物回血，反而机械后退；3）`SurvivalAlert` 与大脑提示词引导“向玩家求助”，导致 LLM 第一反应输出 `blocked` 暂停求喂食而未优先自主脱险；4）`AgentLoop.runReflex()` 把已 `paused`（含残留 `pendingBatch`）的任务误改回 `reconciling` 再次唤醒 LLM，且死亡（`health <= 0`）后未重置告警而发送第二次 `blocked` 警告。
- **② 修复内容（不限岩浆的通用生存机制）**：
  1. **通用危险与灭火水源感知（[observation.ts](src/observation.ts)）**：新增 `isEntityOnFire`（兼容 `isOnFire` 与 `metadata[0] & 0x01`）、`computeNearestSafeWater`（半径 10 格内校验路径避开岩浆/悬壁且水面上方非阻塞）与细雪/落沙/沙砾窒息（`powder_snow` / `sand` / `red_sand` / `gravel` / `*_concrete_powder`）感知；仅在 `onFire` 或身处岩浆/火焰时附带 `nearestWater` 进 `snapshot`，常态零开销；
  2. **L0/L1 通用自救反射（[survival.ts](src/survival.ts)）**：细雪/窒息险境立即起跳脱离；身处火焰/岩浆或离开火源后持续着火（`onFire`）优先奔向安全 `nearestWater` 灭火；低血且暂无近身威胁（`!nearbyHostileCount && !threatName`）并携带食物时优先吃食物触发自然回血而非原地空后退；新增 `SurvivalReflex.reset()`；`evaluateEscalation` 在 `health <= 0` 时返回 `undefined`，并将告警文案改为优先自主自救；
  3. **L2 防解冻与死后零告警（[agent-loop.ts](src/agent-loop.ts)）**：`checkSurvival` / `runReflex` 检测到 `health <= 0` 时清空 `reflex` 状态与过期 `survivalAlert` 并中止升级；`runReflex` 严禁将已 `paused` / `waiting_player` 的目标改回 `reconciling`，也不再对已暂停任务重复发 `【安全警告】`（保留空闲未执行任务发警告逻辑）；
  4. **L3 提示词升级（[agent-prompts.ts](src/agent-prompts.ts) → `sim-v2-30`，审阅 hash `a2e34dbf0b641ab16521a2dc224fa40350674bf5b83c395eb2e89b482a497dc0`，已导出至 [brain-prompts-review.md](docs/brain-prompts-review.md)，用户审阅回复 `yes` 后已写入本机 `.prompt-approval.local.json`）**：明确要求 `survivalAlert` 必须先自主自救（找水灭火、吃食回血、撤离换区或 `run_script` 避险），仅确认无法脱险时才允许输出一次 `blocked`。
- **③ 验证与现状**：新增 4 项模拟单测（[survival.test.ts](test/survival.test.ts) +3、[goal-arbiter.test.ts](test/goal-arbiter.test.ts) +1），`pnpm build`、`pnpm prompts:export`、**全量 405 项模拟单测全部通过（405/405 通过、0 失败、0 跳过）**、`scripts/start-all-test.ps1 -Check`（`sim-v2-30:OK`）与 `git diff --check` 通过；已拉起 `SIMCompanion`（`http://127.0.0.1:4318`），因当前 `127.0.0.1:25565` 本地服务器未启动正在重连等待（`ECONNREFUSED`），待开服后进行真实服务器验证。

**2026-12-10 `run_script` 沙箱接口兼容性与错误自愈提示升级（未改提示词，沿用已批准 `sim-v2-29`，模拟单测 401/401 全绿，已热重启 `SIMCompanion`）：**
- **① 实机追踪表现**：`AgentLoop` 修复生效后，`SIMCompanion` 在雪地村爬坡挖齐 3 块圆石后因缺少原木工作台，大脑主动切换 `run_script` 自行写 JS 去砍云杉补工作台，但因模型假设 `sim.inventory()` 返回数组、且用 `l.position.x` 读取 `sim.findBlocks()` 返回值，连续 4 轮报脚本形态错误耗尽尝试次数暂停。
- **② 修复（[script-sandbox.ts](src/script-sandbox.ts)、[script-sandbox.test.ts](test/script-sandbox.test.ts)，+1 项）**：
  1. `findBlocks` 与 `findEntities` 返回项补充 `position: { x, y, z }`（同时保留平铺 `x/y/z/dist`）；`blockAt`/`moveTo`/`dig`/`place`/`interact`/`craft(opts.table)` 统一支持 `(x, y, z)`、`( { x, y, z } )` 与 `( { position: { x, y, z } } )`；
  2. `sim.craft` 在 `NO_CRAFTABLE_RECIPE` 时附带当前背包物品明细与工作台传参提示；`run_script` 工具描述及脚本错误输出同步附 `apiHint` 明确 `sim.inventory()` 返回 `{ 物品名: 数量 }` 对象（非数组）。
- **③ 验证**：`pnpm build`、**全量 401 项模拟单测全部通过（401/401 通过、0 失败、0 跳过）**、`git diff --check` 与 `scripts/start-all-test.ps1 -Check`（`sim-v2-29:OK`）均通过；已热重启 `SIMCompanion` 等候实机复测。

**2026-12-10 雪地村实机追踪暴露的 `AgentLoop` 编排三项修复（未改提示词，沿用已批准 `sim-v2-29`，模拟单测 400/400 全绿）：**
- **① 实机追踪发现**：`sim-v2-29` 热启后首次实机 `做一把石镐` 已平稳完成自制工作台与木镐（且 `agent-*.jsonl` 通过快照轮转稳定在 ~405KB、不再触发存储崩溃），但在挖石头受阻后出现：1）`collect_items` 仅因 `navigate` 报 `GOAL_NOT_REACHED`（零写操作）被旧逻辑判定存在 `partialEffects` 而卡住 `pendingBatch`；2）导致大模型本想立刻调用 `explore_for_resource(minHops:1)` 却撞 `PENDING_BATCH` 被拒，被迫改用强制 `reconcile` 消耗了 `noProgress` 额度而在 3 次重试内被误暂停。
- **② 修复（[agent-loop.ts](src/agent-loop.ts)、[local-scene.test.ts](test/local-scene.test.ts)，+1 项）**：
  1. `runBatch` 新增 `hasPossibleWorldWrite(task)`，仅非写操作（`navigate`/`wait`/`look*`/`move*`）或明确零写失败码（`GOAL_NOT_REACHED`/`NO_PATH`/`OUT_OF_REACH` 等）视作 `noWriteIssued`，立即清空 `pendingBatch` 避免阻断 `explore_for_resource` / `run_script`；
  2. 若确有未确认写副作用，在 `runBatch` 结束时即刻把 `goal.status` 置为 `'reconciling'`（不留给下一轮再撞一次）；
  3. 强制 `reconcile` 核对通过后回扣该记账回合的 `noProgress++`（与 `wait` 一致），不再平白吞掉尝试次数。
- **③ 验证**：`pnpm build`、**全量 400 项模拟单测全部通过（400/400 通过、0 失败、0 跳过）**、`git diff --check` 通过；已热重启 `SIMCompanion` 重连本地服务器等待实机复测。

**2026-12-09 A+B Phase 3 可沉淀技能库 `learned-skills` + 大脑提示词大瘦身（已批准 `sim-v2-29`，模拟单测 399/399 全绿）：**
- **① 持久可学习脚本技能库（[learned-skills.ts](src/learned-skills.ts)、[script-sandbox.ts](src/script-sandbox.ts)、[companion-skills.ts](src/companion-skills.ts)、[collection-ledger.ts](src/collection-ledger.ts)、[index.ts](src/index.ts)）**：
  1. **中英双语 Top-K 检索与可靠度排序（`retrieveLearnedSkills`）**：按英文词/下划线分词与中文单双字切分计算查询重叠度，并结合 `(successCount + 1) / (successCount + failCount + 2)` 加权，只把最相关的 Top-5 摘要（不含源码）注入上下文 `learnedSkills`，上限 `MAX_LEARNED_SKILLS = 64`，超限自动淘汰可靠度最低且最久未用的条目；
  2. **双存储与实机持久目录**：提供 `MemoryLearnedSkillStore` 与原子写入（临时文件 + `renameSync` + Windows 瞬时锁退避重试，忽略损坏文件）的 `FileLearnedSkillStore`；[companion.ts](examples/companion.ts) 已接入 `runtime/learned-skills` 目录；
  3. **先验后存 `saveAs` 与 `run_learned_skill` 自愈升级**：`run_script` 新增可选 `saveAs`，**仅在 `status === 'succeeded'` 时才入库**，失败/中断绝不污染技能库；`run_learned_skill` 复用已学技能并自动累计 `successCount`/`failCount`，若执行失败会把 `sourceCode`、`errorLine` 与 `localGrid` 一并返回，LLM 修正后用同名 `saveAs` 重跑即可覆盖升级并清零失败计数（兼容 `run_script_pickup` 采集账本）。
- **② 上下文与大脑提示词大瘦身（[agent-prompts.ts](src/agent-prompts.ts) → `sim-v2-29`，审阅 hash `12fc7834d1d7f7097191ede3de86a96ff35d19752239493eb413f8c4a1f075cd`，已导出至 [brain-prompts-review.md](docs/brain-prompts-review.md)，用户审阅回复 `yes` 后已写入本机 `.prompt-approval.local.json` 并热重启 `SIMCompanion` 就绪）**：
  1. 全链路接入 `learnedSkills`：[agent-context.ts](src/agent-context.ts)（含紧张字节预算自动裁剪）、[agent-brain.ts](src/agent-brain.ts)、[agent-loop.ts](src/agent-loop.ts)、[runtime.ts](src/runtime.ts)；
  2. `AGENT_DECISION_PROMPT` 从 `107+` 行补丁说明书精简为约 50 行的三层核心执行策略（`propose` → `run_learned_skill` → `run_script` + 高频固定技能关键要点），移除过时的 `# plan（有界阶段图）` 区块引导（旧 `stage-plan.ts` 仅保留代码向后兼容），保留全部安全、诚实与 15 项验收 `checks` 约束；同步更新 [implementation-guide.md](docs/implementation-guide.md)（57 个 `src` 模块）与 [agent-v2.test.ts](test/agent-v2.test.ts)（12 项审计技能清单）。
- **③ 新增单测与验证（[learned-skills.test.ts](test/learned-skills.test.ts)，+4 项）**：`pnpm build`、`pnpm prompts:export`、**全量 399 项模拟单测全部通过（399/399 通过、0 失败、0 跳过；覆盖双存储持久、双语 Top-K 检索与可靠度淘汰、`saveAs` 失败不存/成功才存、`run_learned_skill` 报错带源码升级及 `CompanionRuntime`/`AgentLoop` 跨目标学习复用与退额）**、`git diff --check` 通过；待用户审阅批准 `sim-v2-29` 后热重启进行真服实测。

**2026-12-09 A+B Phase 2 受控沙箱脚本引擎 `run_script`（已并入同批验证，模拟单测 399/399 全绿，尚未真实服务器复测）：**
- **① 隔离沙箱脚本执行引擎（[script-sandbox.ts](src/script-sandbox.ts)、[companion-skills.ts](src/companion-skills.ts)、[collection-ledger.ts](src/collection-ledger.ts)、[index.ts](src/index.ts)）**：
  1. **`worker_threads` + 受限 `vm` 双重隔离**：用户脚本运行于独立 Worker 内的 `vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })`，禁止访问宿主机 `process`/`require`/`fs`/`net`/`eval`/`new Function`/`constructor.constructor` 逃逸；仅暴露纯值序列化 RPC 与冻结 `sim.*` SDK；
  2. **18 个简明 `sim.*` API，隐藏易错的 30 秒 UUID `ref` 管理**：只读（`state`、`inventory`、`findBlocks`、`findEntities`、`blockAt`、`localGrid`、`surroundings`、`recipes`）与写操作/控制（`moveTo`、`dig` 自动切合适工具、`place` 自动拿手持、`interact`、`equip`、`craft`、`collectNearby`、`tossTo`、`wait`、`log`），全部走唯一 `SkillContext` / `ActionController` / `ActionExecutor` 单写者租约；
  3. **硬护栏 + 单租约收口 + 自动自愈反馈**：强制 `maxOps`（1–48，未消耗额度按已有机制自动退回 `goal.budget.operations`）、`MAX_QUERIES=200`、总超时、`1500ms` 同步片段死循环看门狗与 `AbortSignal` 实时强杀 Worker，且等待挂起原动作结算保证 `leaseState === 'free'`；脚本运行异常时自动附加映射后的 1-based `errorLine`、`errorMessage`、`inventoryDelta` 与 `localGrid` 返回 LLM 自愈修正；`collectNearby` 增量经 `run_script_pickup` 接入 [collection-ledger.ts](src/collection-ledger.ts)（不与 `dig` 局部增量双计）；
  4. **大脑提示词（[agent-prompts.ts](src/agent-prompts.ts) → `sim-v2-28`，待审阅 hash `bac7621b5c71ee62a6adbe5e7fe63e7765b7a25fec787ad6b6bc82c6cb6c4aa6`，已导出至 [brain-prompts-review.md](docs/brain-prompts-review.md)，尚未写入 `.prompt-approval.local.json`）**；同步更新 [implementation-guide.md](docs/implementation-guide.md) 分层模块数（56 个）及 [agent-v2.test.ts](test/agent-v2.test.ts) 审计技能清单；
  5. **新增单测（[script-sandbox.test.ts](test/script-sandbox.test.ts)，+6 项）**：覆盖多步挖矿捡物与无双计账本、宿主机全局不可见与 `eval`/`Function`/`constructor` 逃逸拦截及 `errorLine`、同步死循环看门狗强杀、外部 `AbortController` 取消与单租约释放、`maxOps` 额度封顶以及 `AgentLoop` 退还未使用额度和 `collected_at_least` 端到端验收。

**2026-12-09 强小脑 Phase 1（L0 物理通行）+ 受阻通用局部 3D 场景排障 + 任务存储防暴涨容错（已并入同批验证，模拟单测 395/395 全绿，尚未真实服务器复测）：**
- **① A+B 架构 Phase 1 — L0 强小脑寻路物理通行升级（[movement-policy.ts](src/movement-policy.ts)、[actions.ts](src/actions.ts)、[index.ts](src/index.ts)、[actions.md](docs/actions.md)，Schema 与动作数不变）**：
  1. **安全软覆盖物白名单自动清理（`isSoftNaturalCover` + `configureCerebellumMovements`）**：开启 `canDig = true`（`digCost = 2`，优先绕开空闲路、无绕路时才清开）并覆写 `blocksCantBreak`/`safeToBreak`，仅允许寻路自动破除积雪（`snow`）、树叶（`*_leaves`）、草丛/蕨/藤蔓/苔藓毯/蛛网等无害自然覆盖物，严格禁止破坏农作物、容器、矿石或任何人工建材，且沿用 `dontCreateFlow`/`dontMineUnderFallingBlock`；
  2. **木门/铜门与栅栏门自动通行 + 厚雪识别（`getBlock` 包装）**：开启 `canOpenDoors = true`，将非铁门 `*_door` 与 `*_fence_gate` 注入 `openable`：已开启门标记为安全通畅（防误关门）、关闭木门自动将上半格视为伴随安全格并驱动下半格 `useOne` 开门；`snow(layers >= 5)` 自动标记为非纯空气安全格以绕行或破雪通行；并将甜浆果丛、细雪、仙人掌、岩浆块、营火、凋灵玫瑰与蛛网加入 `blocksToAvoid`；
  3. **起步防卡死清理与取消收尾**：`navigate` 执行 `pathfinder.goto` 前先检查头部/脚部是否被 `cobweb`/`*_leaves`/`sweet_berry_bush` 或 `snow(layers >= 5)` 缠住并经同一租约安全清出；取消清理回调同步调用 `stopDigging?.()`；
  4. **新增单测（[movement-policy.test.ts](test/movement-policy.test.ts)，+3 项）**：覆盖软障碍/门/铁门/栅栏门/厚雪判定、`Water` 邻接 `dontCreateFlow` 防护以及 `navigate` 起步清理与取消收尾。
- **② 受阻通用 3D 排障与任务存储修复（同日合入，仍以模拟单测验证为主）：**
  1. **实机日志排查结论（`runtime/agent-664b5cec54502c9907f02ff1.jsonl` + `127.0.0.1:4318`）**：
     - 雪地挖石失败后原地打转：站于 `snow` 触发 `No path to the goal!`，而 `explore_for_resource` 在 `hops: 0` 原地命中后立即返回导致大脑盲目重复失败动作；
     - `任务记录写入失败，已停止新增操作。` 根因：`events` 长期保留约 8KB 历史 `observation`（含完整 `surroundings` 与 `entities`），使单次序列化状态涨至 `866,665` 字节（日志 `49.56 MB`），Windows 同步 `fsyncSync`/`renameSync` 遇瞬时锁竞争（`EPERM`/`EBUSY`/`EACCES`）无重试且静默 `poisoned = true`。
  2. **通用 3D 场景排障查询与自动 `failureScene`（`src/local-scene.ts`、`src/schema.ts`、`src/observation.ts`、`src/tool-contracts.ts`、`src/agent-assessment.ts`、`src/agent-loop.ts`、`src/agent-brain.ts`、`src/agent-context.ts`）**：新增 `inspectLocalGrid` / `inspect_local_grid`（当前 **47 种动作（含 operate）/46 种模型操作/16 种查询**，已导出 `docs/actions.schema.json`）；批次回执失败/阻塞后自动将局部 3D 场景及方块属性作为 `failureScene` 注入下一轮上下文（干净完成/切目标自动清除）；`explore_for_resource` 新增 `minHops`（0–4，默认 0）；`FileAgentStore.save()` 新增 Windows 瞬时错误 3 次重试，[agent-loop.ts](src/agent-loop.ts) 新增 `pruneStateEvents()` 保留最近 10 条完整观测并剥离更早 `observation` 的 `surroundings`/`entities`、超过 160 条清理已完成旧目标事件；
  3. **大脑提示词升级（`src/agent-prompts.ts` → `sim-v2-27`，待审阅 hash `08c0b36a806d53c9bc254d8b4374933a88adecd9ca956443388aa1f32e9a3ee9`，已导出至 [brain-prompts-review.md](docs/brain-prompts-review.md)，尚未写入 `.prompt-approval.local.json`）**；同步更新 [implementation-guide.md](docs/implementation-guide.md) 分层模块数（55 个）。
- **③ 验证边界**：`pnpm build`、**全量 389 项模拟单测全部通过（389/389 通过、0 失败、0 跳过；[local-scene.test.ts](test/local-scene.test.ts) +4、[movement-policy.test.ts](test/movement-policy.test.ts) +3）**、`git diff --check` 通过；`pnpm schema` 与 `pnpm prompts:export` 已于接入前完成（Phase 1 未改 Schema 与提示词）；真实服务器仍待实机复测或继续推进 Phase 2（`run_script` Worker 沙箱）。

**2026-12-09 灵活环境与人工建筑空间聚类识别（已批准 `sim-v2-26`，382/382 全绿）：**
- **① 不限材质的建筑空间聚类引擎（`src/surroundings.ts`）**：
  1. **模式化方块语义分类（`classifySurroundingsBlock`）**：覆盖结构建材（木板/台阶/半砖/圆石/砖/石英/混凝土/陶瓦/铜/玻璃等）、出入口（门/活板门/栅栏门/梯子）、工作与储物设施（箱子/桶/熔炉/工作台/各类工作站）、家具与照明（床/火把/灯笼/书架）、围栏城墙、农田作物与泥土路径等，无硬编码村庄模板，支持识别玩家自建房/现代建筑/高塔/桥梁/农田/围栏/独立设施；
  2. **三通道空间聚类 + 智能原木消歧**：单独聚类“建筑体”“农田”与“道路”避免村庄土路或耕地把多栋房子粘成一团；直接紧邻建筑块的原木柱并入建筑材料，带树叶的自然林木归入 `terrain.trees`，绝不把森林误判为建筑；输出方位（`东/东南/南...`）、最近距离、尺寸、包围盒、建筑特征（屋顶/门/窗/床/照明/工作站/箱子）、材质占比、`entrances[]`、`facilities[]`、`kindHint` 与地表/树林/矿石/水/岩浆地形摘要。
- **② 双层观测与 Schema 同步（`src/schema.ts`、`src/observation.ts`、`src/tool-contracts.ts`、`src/agent-assessment.ts`、`src/index.ts`、`docs/actions.md`）**：
  1. `snapshot(radius >= 12)` 且存在已加载区块时自动附带 16 格内轻量 `surroundings` 摘要（含 1500ms 位置分桶缓存，且跳过 `snapshot(8)` 生存轮询与全空/未加载模拟环境，零额外开销）；
  2. 新增 `scan_surroundings` 只读查询（支持 `radius` 4–32、`verticalDown` 1–16、`verticalUp` 2–24、`maxStructures` 1–12、`focus`: `'all' | 'structures' | 'terrain'`），已接入 `QUERY_CONTRACTS`、对账新鲜事实查询白名单及 `docs/actions.schema.json`（当前共 15 种只读查询）。
- **③ 大脑提示词微调（`src/agent-prompts.ts` → `sim-v2-26`，审阅 hash `5024b11351c2ca7dc18e386eae76504f0b0b3f07a46b75ba18444012871ca575`，已导出至 [brain-prompts-review.md](docs/brain-prompts-review.md)，用户审阅确认后已写入本机 `.prompt-approval.local.json` 生效）**：新增环境与建筑识别说明，指导模型直接利用 `snapshot.surroundings` 或按需调用 `scan_surroundings`，如实描述材质、尺寸、方位与设施，前往某建筑时使用 `register_position` + `navigate`。
- **④ 验证**：`pnpm build`、`pnpm schema`、`pnpm prompts:export`、**全量 382 项自动测试全部通过（+6 项：[test/surroundings.test.ts](test/surroundings.test.ts) 覆盖村庄木屋、现代石英玻璃建筑、高塔/水面木桥/栅栏、自然树林隔离与独立工作站、缓存与跳过逻辑及对账白名单，且 `scanSurroundings(16) < 30ms`；382/382 通过、0 失败、0 跳过）**、`scripts/start-all-test.ps1 -Check` 核验 `sim-v2-26:OK` 通过、`git diff --check` 通过；本轮同时保留了此前完成的 [agent-assessment.ts](src/agent-assessment.ts) `waiting_player` 口头汇报摘要保留修复（+1 项，376 项阶段已验证）；未提交 Git。

**2026-12-07 真实游玩流程测试暴露的 6 项问题 + JSON 尾随容错全修复（已批准 `sim-v2-25`，376/376 全绿，隔离 1.21.1 + DeepSeek 复测通过）：**
- **① 真实游玩前测暴露问题**：在隔离本地 Minecraft 1.21.1 原版生存服（Easy、端口 `25567`）上以脚本化玩家（19 步）与真实 DeepSeek 扮演真人玩家（10 轮）跑 `examples/companion.ts` 实机测试时暴露：1）决策层把本应行动/恢复的指令误输出成承诺性 `respond`（`actions=0` 原地不动）；2）“做工作台再做木镐”将工作台放在地上后仍用 `inventory_at_least` 验收导致卡死；3）`mine_blocks` 面对坡下不可达石头反复尝试同一 `standSpot`；4）`deliver_to_player` 近距丢物后被自己吸回；5）总结闲聊出现已完成/未完成幻觉与偶发短时复读，且 DeepSeek 偶发在 JSON 后附加 `<system>`/中文说明导致 `parseJsonObject` 整串失败；6）`logs/diagnostics.jsonl` 每秒记 `checkSurvival` 心跳导致约 10 分钟写满 20MB 永久停写。
- **② 修复内容**：
  1. **日志轮转与静默心跳降噪（`src/diagnostics.ts`、`src/agent-loop.ts`）**：`DiagnosticBus` 支持按 `maxFileBytes`（默认 20MB）与 `maxRotatedFiles`（默认 2）自动轮转且兼容只读 viewer；`checkSurvival()` 在 `silentObservation: true` 作用域内执行，正常心跳不刷盘，仅错误或反射事件落盘；
  2. **工作站合成与附近摆放验收（`src/goal-receipts.ts`、`src/goal-verification.ts`）**：新增 `crafted_at_least`（核对 `craft_output` / `craft` 的 `inventory_delta` 产出回执，工作台/熔炉放地上后依然成立）与 `block_nearby`（通过 `find_blocks` 核对附近存在指定方块）；
  3. **不可达落脚点与掉落物去重早停（`src/companion-work-skills.ts`）**：`v2MineBlocksSkill` 维护 `failedStandSpots` 与 `failedDropZones` 跨轮跳过已失败落脚点与低洼掉落点，覆土剥离失败立即 `continue` 并于全候选不可达时提前返回 `NO_REACHABLE_TARGET`（保留 `collect_items` 单次失败即止既有契约）；
  4. **交付安全后撤防自吸（`src/companion-work-skills.ts`、`src/companion-skills.ts`）**：`v2DeliverToPlayerSkill` 改用 `look_at_entity(part:'head')`，`toss` 核对 `removed` 后按 `isValidMiningStandSpot` 校验安全地面后撤 1–2 格（悬崖/无地面安全跳过），`deliver_to_player` 预算调整为 `4`（未使用部分自动退还）；
  5. **防空头承诺 + 真实终态历史 + 短时回复去重 + 尾随 JSON 容错（`src/agent-progress.ts`、`src/agent-contract.ts`、`src/agent-context.ts`、`src/agent-brain.ts`、`src/agent-loop.ts`、`src/llm.ts`）**：新增 `detectUncommittedActionPromise()` 在 `player_message` 拦截承诺马上行动的纯 `respond` 并单次纠偏重决策；新增 `goalHistory`（最多 16 条真实 `completed`/`paused`/`cancelled`/`preempted` 记录）供总结问答引用；`say()` 增加 3 秒同玩家同内容去重；`parseJsonObject()` 在整串解析失败时提取唯一顶层平衡 `{...}` JSON 对象；
  6. **提示词升级（`src/agent-prompts.ts` → `sim-v2-25`，审阅 hash `4a204b6c2eeecf7bfd9d8f073ce4514a4252db7d70c0f720ca5ee85a07850dee`，已导出至 [brain-prompts-review.md](docs/brain-prompts-review.md)，用户审阅确认后已写入本机 `.prompt-approval.local.json` 生效）**：补充 `goalHistory` 使用纪律、禁止 `respond` 空头行动承诺、`goal_step` 不复读已答闲聊、`crafted_at_least`/`block_nearby` 用法及低洼不可达掉落物换区提示。
- **③ 验证**：
  - **自动测试**：`pnpm build`、`pnpm prompts:export`、**全量 376 项自动测试全部通过（+9 项覆盖日志轮转/静默心跳、`crafted_at_least`/`block_nearby`、安全后撤、不可达 `standSpot` 早停、空头承诺重决策、`goalHistory`/去重及 `parseJsonObject` 容错；376/376 通过、0 失败、0 跳过）**、`scripts/start-all-test.ps1 -Check` 核验 `sim-v2-25:OK` 通过；
  - **隔离 1.21.1 原版服 + 真实 DeepSeek 复测**（端口 `25567`、`SIM_APPROVED_PROMPTS=4a204b6c...`、未动主存档，[playtest.mjs](logs/playtest-20261207/playtest.mjs) `verify-fixes`）：0 死亡；`chop_wood`（原木 +8）、`table_and_pick`（工作台放地+木镐，7.2s 一次 `completed`）、`stone_pickaxe`（避开卡死并产出 `stone_pickaxe×1`）、`natural_resume`（恢复砍树执行）与 `honest_recap`（1 次回复、零幻觉诚实列出已完成与未完成/取消项）均达预期；`deliver_planks` 丢出 4 木板后安全后撤（伙伴背包保持 3 块未吸回；因测试脚本后续朝撤退后坐标而非落点行走，脚本计 `player planks +0`）；`logs/diagnostics.jsonl` 全程 7.1 MB、`survival` 静默观察 0 条。未提交 Git。

**2026-12-07 技能未使用额度按实退还 + 大脑提示词松绑自由组合（已批准 `sim-v2-24`，367/367 全绿）：**
- **① 技能未使用预留动作额度退还（`src/agent-loop.ts`）**：保留启动技能前的最坏情况预留校验，在技能正常结束/受阻/失败且底层控制权已释放后，按 `stepResults[].partialEffects.length` 核对实际执行的底层动作数，自动将未消耗的预留额度退回 `goal.budget.operations`（`test/companion-skills.test.ts` 新增单测），避免一次高预留技能提前受阻后锁死整轮动作额度。
- **② 大脑提示词自由度松绑（`src/agent-prompts.ts` → `sim-v2-24`，审阅 hash `0c2496c99d858a857df096e9cafe7ae7a9fe853255000aa9e8afad0163bc04e6`，已导出至 [brain-prompts-review.md](docs/brain-prompts-review.md)，用户审阅确认后已写入本机 `.prompt-approval.local.json` 生效）**：明确 `propose` 为自由组合原子动作的一等手段、`skill` 只是高频标准流程快捷方式；要求面对“砍木板/拆木板/拆墙/搭方块/交互机关”等灵活指令时先查现场方块/实体，现场已有目标方块就直接 `propose` 组合原子动作或按真实方块名调用 `mine_blocks` 直拆，不再强行套用“砍树→合成木板”；补充 `mine_blocks` 支持任意方块名及未使用额度自动退还说明。
- **③ 验证**：`pnpm build`、`pnpm prompts:export`、**全量 367 项自动测试全部通过（+1 项，367/367 通过、0 失败、0 跳过）**、`scripts/start-all-test.ps1 -Check` 核验 `sim-v2-24:OK` 通过；本轮为代码、模拟单测与一键启动体检验证，尚未做真服实测、未提交 Git。

**2026-12-07 修复野外雪地悬崖/陡坡/覆土山坡挖石头无法拾取与寻路超时卡死问题（0 提示词变更，366/366 全绿，隔离 1.21.1 真服 + 真 LLM 2/2 全通过）：**
- **实机暴露根因**：玩家在真实 1.21.1 雪地针叶林要求 `做一把石镐` 时，伙伴实际挖掉了多块裸露石头，但：1）`mine_blocks` 在距目标 `<= 3.5` 格时不先贴近即隔着陡坡/悬崖开挖，导致圆石掉落滚落断崖或 1 格高“鼠洞”无法拾取；2）`mineflayer-pathfinder` 默认 `thinkTimeout=5000ms` / `searchRadius=-1`，对悬崖上连续相邻不可达石块每块各消耗 2 次导航并耗尽 16 动作预算，超时后立刻连发下次导航还会因 `goto()` 的 `setTimeout(0)` 尚未释放租约而撞 `BUSY` 硬中止；3）拾取掉落物在距离 2.4 格时误走 `range: 2` 零位移假成功；4）无直接裸露可达石头但表层仅隔 1 格泥土/草方块时不会安全清理可行走门洞。
- **修复**：1）`src/actions.ts` 在 `configureMovement()` 设置 `thinkTimeout = 2500`、`searchRadius = 64`，避免不可达断崖块拖慢寻路 5 秒；2）`src/companion-work-skills.ts` 升级 `v2MineBlocksSkill`：基于本机 `inspect_block` 缓存预判液态危险（岩浆/火焰/头顶水）、断崖落差与相邻 2 格净空落脚点（`standSpot`），以落脚点高度 `refY` 优先齐眼/通顶岩壁、挖前先贴近落脚点使掉落自动入包，单点导航失败按半径 `3.5` 格记入 `failedNavZones` 跨簇跳避，超时后让出 35ms 待 `goto()` 干净释放租约杜绝误报 `BUSY`，近距掉落（`<= 1.9` 格）以 `range: 0` 贴身拾取且杜绝 `range: 2` 空操作，无安全裸露石头时支持安全清理 2 格高表层软覆土门洞（绝不脚下直挖、绝不挖 2 格深坑自困）；3）`test/companion-work-skills.test.ts` 新增 4 项单测（避开岩浆/断崖石、不可达悬崖簇一次失败即跳向可行走石坡、表层软土 2 格门洞清理、近距掉落 `range: 0` 贴身拾取）。
- **验证**：`pnpm build`、**全量 366 项自动测试全部通过（+4 项，366/366 通过、0 失败、0 跳过）**；独立隔离 Minecraft 1.21.1 原版服（端口 `25567`，未干扰玩家运行中的 `25565` 游戏）+ 真实 DeepSeek `deepseek-chat`（`sim-v2-23`）双场景实机验证 **2/2 全通过、0 死亡、0 `BUSY`**：1）`S1_snowy_cliff_stone_pickaxe`（雪地断崖+岩浆石陷阱+可行走雪地石坡，`做一把石镐`）：21.6s、4 次调用一次 `completed`，避开岩浆与悬崖簇后挖回 3 圆石并自建工作台产出 `stone_pickaxe×1`；2）`S2_dirt_covered_hillside_cobble`（零裸露石头纯覆土山坡，`挖 3 个圆石`）：16.3s、3 次调用一次 `completed`，清出 2 格门洞挖齐 `cobblestone×3`；已热重启玩家本地运行中的 `SIMCompanion` 并复核就绪；未提交 Git。

**2026-12-07 修复一键启动 `SIMCompanion` 出生瞬间因未收到血量包导致的永久 `not_ready` 锁死缺陷（0 提示词变更，362/362 全绿）：**
- **根因**：通过 `examples/companion.ts`（`startCompanionSupervisor`）启动伙伴时，在 Mineflayer `spawn` 回调内同步构造 `CompanionRuntime` / `MinecraftActions`。Minecraft 1.21.1 上 `spawn` 早于首个 `update_health` 包 1–2 游戏刻到达，此时 `bot.entity` 已就绪但 `bot.health` 尚为 `undefined`，旧 `src/actions.ts` 的 `Boolean(bot.entity && bot.health > 0)` 将 `alive` 错置为 `false`，且此后 `spawn` 不再重复触发，导致所有查询永久返回 `{ status: 'not_ready' }`、进而使 `operationCatalog(undefined)` 将全部动作与技能误标为“网关尚未适配此版本”。
- **修复**：1）`src/actions.ts` 在 `bot.entity` 存在且 `typeof bot.health !== 'number' || bot.health > 0` 时即视为就绪，并增 `deadOrEnded` 标志与 `health` 事件兜底恢复（`death`/`end`/`kicked` 仍立即置不可用并释放动作）；2）`src/basic-operations.ts` 将缺失观测（`!version`）的提示文案区分为“尚未获取到有效游戏观测（机器人未就绪或连接中断）”，不再误报版本不适配；3）`test/actions.test.ts` 新增“出生同步构造且 `health` 未到达时保持就绪、死亡清零、重生恢复”回归单测。
- **验证**：`pnpm build`、**全量 362 项自动测试全部通过（362/362 通过、0 失败、0 跳过）**、`git diff --check` 通过；已热重启本地游戏中的 `SIMCompanion` 并在真实连接下复核恢复就绪；未提交 Git。

**2026-12-07 综合真服 + 真 LLM（DeepSeek `sim-v2-23`）全套 3 套件 9 场景实机复测 + 3 项真服暴露缺陷修复（0 提示词变更）：**
- **① 本轮实机暴露并当场修复的 3 处真实运行问题（均为 L0/L1/L2 修复，0 提示词变更，全量 361 项单测全绿）**：
  1. **防双机器人/公共聊天无限互怼刷屏被踢（`src/agent-loop.ts`）**：首轮实测时后台原运行中的 `SIMCompanion` 意外连入同服，两个未互相授权的伙伴互相回复“当前只接受已授权玩家的指令”形成死循环被服踢出（`Kicked for spamming`）。现已在 `AgentLoop.handle()` 忽略包含拒收文案的消息、忽略明确 `@其他玩家` 的公共聊天，并对同一非授权发送者实施 30 秒拒收限流（`test/agent-v2.test.ts` 新增单测）；
  2. **1.21.1 光标入包后服务端 `set_slot` 延迟回包兜底（`src/crafting.ts`）**：首轮冶炼后手搓木棍实测发现 `depositCraftedCursor` 成功点击放回空槽后，服务端回包晚到约 65ms（1–2 游戏刻）导致提前报 1 次 `INVENTORY_MISMATCH`。现增加有界可取消 250ms 槽位回包等待（`test/recipe-knowledge.test.ts` 新增 60ms 延迟回包单测），复测后 4 次调用一次全绿；
  3. **`mine_blocks` 单次寻路超时跳过与部分采集账本保留（`src/companion-work-skills.ts`）**：单个不可达方块 10s 寻路超时不再直接中止整轮技能，改为跳过该方块继续挖掘；技能因超时/预算/取消退出时均保留并刷新已收集数量写入 `collectionTotals`，避免已挖圆石丢失记账。
- **② 自动测试验证**：`pnpm build`、**全量 361 项自动测试全部通过（+1 项及新增延迟回包用例，361/361 通过、0 失败、0 跳过）**，`sim-v2-23` 审批 hash 完全不变、`git diff --check` 通过。
- **③ 本地 Minecraft 1.21.1 原版服 + 真实 `deepseek-chat` 3 套件 9 场景实测结果（0 协议告警、修复后全部 9 场景机器人 0 死亡）**：
  1. **自然树林综合压测（[probe-natural-stress-live.mjs](scripts/probe-natural-stress-live.mjs)，复测报告 `logs/real-llm-natural-stress/2026-12-07T02-14-29-082Z/report.json`）**：
     - `natural_wood_to_pickaxe`：**通过**（4 次调用、自然云杉林现砍 3 原木自摆工作台做出 `wooden_pickaxe`）；
     - `natural_camp_restart_return`：**通过**（记下营地 `(110,88,-120)` → 彻底重启断线重连 → 20.1 格山坡返回至 `2.00` 格）；
     - `natural_zombie_survival`：**通过**（Easy 难度带盔僵尸近身触发 4 次安全地形疾跑逃生，拉开 `12.09` 格并 0 LLM 发出含坐标 `【安全警告】`，0 死亡）；
     - `natural_preempt_deliver_resume`：**游戏内插队、零重复丢出与自动续跑均完成，脚本判 `playerReceivedLogs: false`（如实披露）**：伙伴确实在陡坡走近 `SIMNatPlayer` 丢出 2 个橡木原木并诚实说明“未确认对方拾取”，但因坡度高差假玩家未自动吸走掉落物，伙伴恢复“再砍 2 原木并捡起来”后顺手把地上的 2 个橡木原木又捡回了自己背包（非重复交付，而是斜坡丢物未落入静止假玩家拾取范围）。
  2. **冶炼合成与矿洞遇怪续跑压测（[probe-combat-mining-polish-live.mjs](scripts/probe-combat-mining-polish-live.mjs)，复测报告 `logs/real-llm-polish/2026-12-07T02-15-49-794Z/report.json`）**：
     - `live_post_smelt_stick_and_iron_pickaxe_clean_craft`：**通过**（4 次调用、0 `CURSOR_OCCUPIED`、0 `INVENTORY_MISMATCH`、0 `clear_cursor`，烧 3 粗铁一步做出铁镐）；
     - `live_cave_mine_with_zombie_ambush_resume`：**游戏内全部目标完成（穿铁胸甲、5 剑满血反杀铁盔僵尸、无缝续挖 6 块圆石 `completed: true`、0 死亡）**，仅脚本严格指标 `zeroMidCombatWastedLlmCalls` 为 `false`（`midCombatLlm=2`）：因不平整洞底击退把僵尸推下 1 格岩石台阶，僵尸绕回耗时超过 1.2s 收口上限后循环按设计解除等待，确认了不会无限卡死。
  3. **天然矿洞一条龙 + 满血岩浆逃生（[probe-cave-lava-live.mjs](scripts/probe-cave-lava-live.mjs)，报告 `logs/real-llm-cave-lava/2026-12-07T02-07-57-998Z/report.json`，3/3 全通过）**：
     - `natural_mine_stone_and_craft_pickaxe`：**通过**（4 次调用）；
     - `natural_mine_iron_smelt_and_store`：**通过**（6 次调用，RCON 服务器箱子实证 2 个铁锭入箱）；
     - `live_lava_full_health_escape`：**通过**（`16/20` 血立即起跳脱离岩浆上干石地面，最终 `20/20` 满血、0 LLM、0 死亡）。
- **④ 清理确认**：本地 1.21.1 测试服已通过 RCON `stop` 干净停机（全部维度区块保存完毕），`live-test-rcon.mjs restore` 已恢复原 `server.properties` 并删除临时 RCON 密钥，`25565` 端口已关闭；未提交 Git。

**2026-12-06 现有能力深度打磨（1.21.1 合成光标遗留根治 + 挖矿/任务中遇怪自卫无空转续跑，0 提示词变更），本地 1.21.1 真服专项实测 2/2 一次全通过：**
- **① 根治 Minecraft 1.21.1 冶炼后手搓木棍遗留光标抖动（`src/crafting.ts`）**：针对此前长程矿洞实测中 3 块木板手搓木棍高频触发 `INVENTORY_MISMATCH` + `CURSOR_OCCUPIED`（`stick×4` 滞留鼠标光标）的问题，新增 `depositCraftedCursor()`：仅在 `bot.craft` + `_syncWindow` 结束后、且鼠标光标恰好持有本次预期产物（`selectedItem.name === request.item`）时，用与 `clear_cursor` 相同的安全入包逻辑将其放回空槽或同名可合并堆叠（绝不丢出 `-999`、绝不重跑 `bot.craft` 导致重复扣料；若光标持有非预期物品或背包已满仍原样诚实报 `INVENTORY_MISMATCH`）。
- **② 任务中遇怪自卫冷却收口（`src/survival.ts`、`src/agent-loop.ts`）**：`SurvivalReflex` 暴露 `selfDefenseCooldownMs`；`AgentLoop` 在 `self_defense` 挥剑后设置短时战斗收口窗（`combatSettleUntil`，上限 `1.4s`），当 8 格内仍有敌对生物时在收口窗内紧盯冷却完成下一剑，避免在 750ms 攻速冷却间隙抢发并频繁打断无意义的 LLM 对账请求；怪物倒下后 50ms 内立即清空收口窗并自动对账续跑原任务。
- **③ 自动测试验证**：`pnpm build`、**全量 360 项自动测试全部通过（+2 项：[test/recipe-knowledge.test.ts](test/recipe-knowledge.test.ts) 覆盖精确产物光标安全入包/不重复合成/错物拒收；[test/agent-v2.test.ts](test/agent-v2.test.ts) 覆盖活动任务中连续自卫挥剑零浪费调用并无缝恢复对账；360/360 通过、0 失败、0 跳过）**，`sim-v2-23` 审批 hash 完全不变、`git diff --check` 通过。
- **④ 本地 Minecraft 1.21.1 原版服 + 真实 DeepSeek 专项实测（[probe-combat-mining-polish-live.mjs](scripts/probe-combat-mining-polish-live.mjs)，证据见 `logs/real-llm-polish/2026-12-06T11-36-08-008Z/report.json`，2/2 一次全通过、0 协议告警、服务器日志确认 0 死亡）**：
  1. **`live_post_smelt_stick_and_iron_pickaxe_clean_craft`**（36.6s、仅 **4 次调用**、0 报错）：精确复现 `raw_iron×3 + coal×2 + oak_planks×3` 烧 3 铁锭再做铁镐场景 → `smelt_items` → `craft_item(iron_pickaxe)` 一次完成，**`CURSOR_OCCUPIED = 0`、`INVENTORY_MISMATCH = 0`、`clear_cursor = 0`**，背包 `{ stick: 2, oak_planks: 1, iron_pickaxe: 1 }` 自动 `completed`；
  2. **`live_cave_mine_with_zombie_ambush_resume`**（31.1s、Easy 难度天然矿洞 `(-328, 48, -16)`）：自动穿铁胸甲（解锁 `Suit Up`）→ 开始挖 5 块天然石头（解锁 `Stone Age`）→ 挖矿中途在身旁 2 格突袭召唤铁盔僵尸 → 自动拔铁剑以 `753/763/757ms` 稳定节奏连挥 **5 剑反杀僵尸**（解锁 `Monster Hunter`，**连击期间 `midCombatLlmCalls = 0`**、满血 `20/20`）→ 自动 1 次对账并无缝续挖完 5 块石头（背包 `cobblestone×6`、自动 `completed`、0 死亡）。
- **⑤ 清理与边界**：本地测试服已通过 RCON `stop` 干净停机（所有维度区块保存完毕），`live-test-rcon.mjs restore` 已恢复原 `server.properties` 并删除临时 RCON 密钥，已确认 `25565` 端口完全关闭，测试台方块与强制加载已还原；本次战斗续跑验证为单只近战僵尸突袭，多怪群围攻或远程骷髅压制下的长程挖矿仍按退避/报警策略处理；未提交 Git。

**2026-12-06 已批准 `sim-v2-23` 长程任务能力升级 + 5 项野外实机缺陷修复 + 本地 Minecraft 1.21.1 真实自然世界长程实机压测验收：**
- **① 审批与核心能力升级（`sim-v2-23`，hash `56aa1b9813c9747f57dbdac3951dbf231fb9c706108ba0ff2028cfd8fb8ef8a9`）**：用户审阅 [审阅包](docs/brain-prompts-review.md) 摘要并明确回复 `yes` 后已写入本机 `.prompt-approval.local.json`。
  1. **新增第 10 个 V2 审计技能 `explore_for_resource`（`src/companion-work-skills.ts`、`src/companion-skills.ts`）**：附近找不到目标方块时，围绕起点按东→南→西→北菱形 + 外圈扩展（单步航点钳制在 24 格感知范围内、逐格核验实体地面与 2 格净空、避开水/岩浆/悬崖/树叶）有界分站探索并复扫目标方块；耗尽步数仍未发现诚实返回 `RESOURCE_NOT_FOUND_IN_EXPLORATION`；
  2. **`find_blocks` 新增 `exposedOnly` 裸露面过滤（`src/schema.ts`、`src/observation.ts`、`docs/actions.md`）**：经 Mineflayer 原生 `useExtraInfo` 谓词在区块扫描阶段滤除地底深埋方块，避免站在草地/山地时被脚下数百块地下深埋石占满上限；
  3. **`smelt_items` 自给自足升级（`src/companion-work-skills.ts`、`src/companion-skills.ts`）**：`furnaceRef` 改为可选，未传时自动前往附近可达熔炉、或放置背包熔炉、或在圆石(≥8)与工作台/木料齐备时自动按依赖链合成并就地放置熔炉后再烧炼取物（空炉仍要求显式 `fuel`/`fuelCount`）。
- **② 实机多轮压测暴露并当场修复的 5 处野外真实缺陷（均为 L0/L1 确定性修复，0 提示词变更，全部已补单测）**：
  1. **雪地/草地/凹凸地形放工作台与熔炉（`src/targets.ts`）**：`observe_targets({ placements: true })` 放开可替换地表覆盖物（1 层 `snow`、`short_grass`/`fern`/`dead_bush`/`glow_lichen`/`vine`，严格拒收 ≥2 层积雪）并扫描 `dy ∈ {0, -1, 1}` 台阶，解决雪地出生点与凹凸矿洞里完全找不到放置空地的问题；
  2. **防挖坑自困 + 岩壁矿脉/凹缝掉落拾取（`src/companion-work-skills.ts`）**：`v2MineBlocksSkill` 优先挖掘与人平齐/齐眼岩壁（`dy = 0..2`）再考虑脚下地板（`dy = -1`），避免挖 11 块石头把自己挖进 2 格深坑爬不出来；墙内矿脉寻路增加 `range: 2 → 3` 兜底，掉落物拾取增加 `range: 1 → 2` 磁吸兜底并规避连续零拾取的卡缝区域；
  3. **不可达旧工作站平滑降级（`src/companion-work-skills.ts`）**：`findOrPlaceCraftingTable` 与 `findOrBuildFurnace` 逐一尝试可达工作站并最多尝试 4 个放置点，旧工作台/熔炉在高台走不上去时自动就地补建放置而不再报错卡死；
  4. **探路垂直落差过滤（`src/companion-work-skills.ts`）**：`v2ExploreForResourceSkill` 裸露扫描限制 `|dy| ≤ 4`（优先 `≤ 2`），避免草地下方 6~12 格深沟洞顶误触发“原地已找到”；
  5. **预算耗尽硬错误码对齐（`src/companion-work-skills.ts`）**：`isHardControlFailure` 补齐 `SKILL_ACTION_BUDGET`（与 `src/skill-runtime.ts` 一致），防止技能耗尽预留额度后继续空转。
- **③ 自动测试验证**：`pnpm build`、`pnpm schema`、`pnpm prompts:export`、**全量 358 项自动测试全部通过（+5 项：[test/companion-work-skills.test.ts](test/companion-work-skills.test.ts) 覆盖自动造炉、四象限探路与深埋石过滤、雪地/草丛/台阶放置校验、齐眼岩壁防挖坑优先级；[test/agent-v2.test.ts](test/agent-v2.test.ts) 同步 10 项审计技能目录；358/358 通过、0 失败、0 跳过）**、`git diff --check` 通过。
- **④ 本地 Minecraft 1.21.1 原版服 + 真实 DeepSeek 长程实机压测结果（[probe-long-horizon-iron-live.mjs](scripts/probe-long-horizon-iron-live.mjs)，0 协议告警，修复后全部轮次服务器日志确认 `SIMLongBot` 零死亡）**：
  1. **`explore_for_distant_resource_live`（天然山地远距探路找石并挖 3 圆石）**：在 17 格内零裸露石头、西侧 24 格外有天然裸露岩壁的天然山地 `(-220, 107, -220)` **连续 3 轮（Round 4/5/6）全自动 `completed` 通过**（每轮仅 **5 次模型调用**、实测向外探路位移 **21.2 格**、自动衔接 `mine_blocks` 挖回并拾取 3 块圆石、0 报错、0 死亡；证据：`logs/real-llm-long-horizon/2026-12-06T09-43-34-754Z/report.json`、`2026-12-06T09-47-37-872Z/report.json`、`2026-12-06T09-52-05-182Z/report.json`）；
  2. **`zero_to_iron_pickaxe_self_sufficient`（天然地下矿洞零工作台、零熔炉、零工具单指令一条龙做铁镐）**：
     - **完整端到端自动验收通过（Round 3，`logs/real-llm-long-horizon/2026-12-06T09-37-53-933Z/report.json`）**：在 100% 原生地下矿洞 `(-224, 54, -236)`（398 块原生裸露石、3 块原生裸露铁矿，零预设工作台与熔炉，仅给 6 原木 + 3 煤炭），单句指令 **131.2 秒、16 次调用、0 死亡**全自主完成：自建并摆工作台 → 做木镐 → 挖天然石头 → 做石镐 → 挖 3 个原生铁矿石 → `smelt_items` 不传 `furnaceRef` 自动合成并摆熔炉烧出 3 个铁锭 → 合成铁镐放进背包 → 自动 `completed`；服务器日志依次解锁 **`Stone Age` → `Getting an Upgrade` → `Acquire Hardware` → `Isn't It Iron Pick`** 全部原版成就；
     - **跨矿洞复现验证（Round 5/6，`logs/real-llm-long-horizon/2026-12-06T09-47-37-872Z/report.json`、`2026-12-06T09-52-05-182Z/report.json`）**：在另外两处原生新矿洞 `(320, 8, 4)` 与 `(316, 8, 8)` 同样 100% 物理完成整条零起手→铁镐链（Round 6 仅 **108.2 秒、15 次调用、0 报错、0 死亡**，所有游戏内事实核验全绿）。
- **⑤ 清理与诚实边界**：
  - 本地 1.21.1 测试服已通过 RCON `stop` 干净停机（所有维度区块保存完毕），`live-test-rcon.mjs restore` 已恢复原 `server.properties` 并删除临时 RCON 密钥，已核查 `25565` 端口完全关闭；
  - **诚实边界披露**：1）连续在同一个已被挖空的陡坡岩壁（Round 7 同一坐标反复开采 4 次后）或铁矿位于高顶/断崖（Round 4 矿洞 `(-12,26,-328)`）时，因当前无搭桥/垫脚能力仍会诚实受阻暂停；2）若玩家原话显式写入无坐标的中间摆放动作（如“自己做熔炉摆在地上”），防幻觉验收门会严格把该子项标为 `unverifiable`（转 `waiting_player` 等玩家核实）或把“做熔炉”写成结束背包持有检查，不会放水假过关；3）本次矿洞长程测试在 Peaceful 难度下执行，真实刷怪矿洞内兼顾照明/战斗与长程挖矿尚未合并压测；未提交 Git。

**2026-12-06 S-3 清理最后一份历史旧技能文件 `src/builtin-skills.ts`，技能目录彻底收敛为单一 V2 规范（模拟测试，不改提示词）：** 按 [架构审阅报告](docs/architecture-review.md) S-3 彻底移除已全部由 V2 `operate` 技能库替代的旧版 `src/builtin-skills.ts`（约 1,381 行 / 54 KB）及对应的纯旧版技能测试文件（`test/gather-wood.test.ts`、`test/skill-library.test.ts`，以及 `test/skill-runtime.test.ts` 中 3 项旧技能用例）；将 `ActionController`（`src/controller.ts`）与 `TaskScheduler`（`src/scheduler.ts`）的默认技能注册表收敛为 `createCompanionSkills()`（统一 V2 的 9 项审计技能：`approach_player`、`follow_player_for`、`collect_items`、`gather_wood`、`craft_item`、`store_items`、`smelt_items`、`deliver_to_player`、`mine_blocks`），同步清理 `src/index.ts` 与 `scripts/probe-all-live.mjs` 的旧导入。**验证**：清空 `dist/` 后全量重编 `pnpm build`、`pnpm schema`、**353 项自动测试全部通过（0 失败、0 跳过；减少的 41 项均为已删除旧版 `builtin-skills.ts` 技能测试，全部 L0/L1/V2/生存/伙伴技能回归保持全绿）**、`git diff --check` 通过；全仓静态扫描确证零残留 `builtin-skills`/`DEFAULT_SKILLS` 引用，`src/` 顶层模块精简至 **52 个**，生产提示词保持已批准的 **`sim-v2-22`**（hash `13f98e742f02233e167f754dfc31ac42ad9c0b1564b3c7e38edfa7e94a6a95e5` 匹配不变）。**边界（诚实区分）**：本轮为纯结构清理与模拟回归验证，未连接真实服务器或调用真实模型；未提交 Git。

**2026-12-06 野外自动穿护甲/盾牌 + 落单普通怪物自卫反击 + 苦力怕满血疾跑脱战（0 LLM、不改提示词 `sim-v2-22`），本地 1.21.1 真服专项实测 3/3 全通过：**
- **① 敌对威胁态势识别（`src/observation.ts`）**：新增 `SELF_DEFENSE_MOBS` 与 `computeCombatThreat(bot, targets)`（接入 `Observations.snapshot().combatThreat`，8 格内无敌对生物时快路径返回 `null`）。精确统计 8 格内敌对生物数量、是否含爆炸/高危怪（`creeper`/`warden`/`ravager` 等）及苦力怕近身（`<= 4.5` 格），仅在严格**落单（`nearbyHostileCount === 1`）**、非爆炸/Boss 怪、处于 `attack_once` 有效眼距（`<= 2.95` 格）时绑定实时 `TargetRegistry` 引用并同步检查 4.2 格内是否存在玩家防误伤波及（`playerTooClose`）。
- **② 自动穿戴升阶护甲与盾牌 + 有界自卫反击 + 苦力怕满血脱战（`src/survival.ts`、`src/agent-loop.ts`）**：
  1. **自动穿甲与副手盾牌（`equip_armor`）**：按原版护甲阶梯（皮革→金→锁链→海龟壳→铁→钻石→下界合金）对比当前**已明确观测到**的装备槽位（5/6/7/8/45，未上报槽位时遵循“未知不等于空槽”绝不盲穿），严格升阶穿戴并在副手为空时自动装上盾牌（绝不覆盖副手图腾/火把等物品）；和平执行玩家任务时绝不打断或抢夺待交付/待存箱的护甲，仅在空闲或附近出现敌对威胁/受伤时穿戴，且不计入危急告警次数；
  2. **落单普通怪自卫反击（`self_defense`）**：仅当血量健康（`> 10`）、背包携带真实近战武器（剑/斧/三叉戟/重锤，绝不赤手空拳硬拼）、窗口未打开、严格落单且无玩家在波及范围内时，经单写者同租约执行 `equip(最优武器) + look_at_entity + attack_once`（已手持该武器时跳过冗余切槽，冷却 750ms 贴合原版满充能攻击节奏，15 秒内最多连续挥砍 10 次防死循环）；血量跌至低血或遭遇怪群时无缝交回疾跑脱战；
  3. **苦力怕近身满血脱战**：一旦 4.5 格内出现苦力怕，即使满血（`20/20`）也绝不近战，立即走安全地形扫描疾跑拉开距离。
- **③ 自动测试验证**：`pnpm build`、全量 **394 项自动测试（+3 项：[test/survival.test.ts](test/survival.test.ts) 覆盖落单/玩家波及/怪群/苦力怕识别、自动穿甲升阶与不打断和平任务、落单拔剑自卫/赤手拒绝/满血躲苦力怕，394/394 通过、0 失败、0 跳过）**、`brainPromptManifest().hash` 与 `.prompt-approval.local.json`（`sim-v2-22`）完全匹配、`git diff --check` 全部通过。
- **④ 本地 Minecraft 1.21.1 真服专项实测（[probe-combat-armor-live.mjs](scripts/probe-combat-armor-live.mjs)，证据见 `logs/real-llm-combat-armor/2026-12-06T07-50-19-950Z/report.json`，3/3 全通过、0 LLM 调用、0 死亡、0 协议告警）**：
  1. **`live_auto_equip_and_upgrade_armor`**（3.6s、0 LLM）：空装备收到皮胸甲+铁头/护腿/靴+盾牌后自动穿齐全部 5 槽位（服务器解锁 `Suit Up`）；再收到钻石胸甲后自动将胸甲升阶为 `diamond_chestplate`（解锁 `Cover Me with Diamonds`）并完好保留旧 `leather_chestplate` 在背包，危急误报警 0 次；
  2. **`live_lone_zombie_self_defense_kill`**（9.8s、0 LLM）：Easy 难度铁剑放在背包未手持，2 格外召唤铁盔真实僵尸 → 自动拔出 `iron_sword` 瞄准挥砍 **5 剑成功击杀铁盔僵尸**（服务器解锁 `Monster Hunter`），结束后满血 `20/20`、0 死亡；
  3. **`live_creeper_full_health_flee`**（5.0s、0 LLM）：Easy 难度满血持铁剑面对 3 格外真实苦力怕 → **0 次挥剑硬刚**，立即触发满血苦力怕脱战反射沿安全地形疾跑拉开 **5.33 格**，苦力怕未爆炸、伙伴保持 `20/20` 血、0 死亡。
- **清理与边界（诚实区分）**：测试服已通过 RCON `stop` 干净关闭，25565 监听已释放，`server.properties` 已恢复，临时 RCON 密钥与备份已删除，测试区强制加载已解除；本次战斗与苦力怕测试在平整石面场地完成，尚未在崎岖洞穴/多怪混战/远程骷髅连射场景中做大规模长期压测，也尚未实现自动举盾格挡箭矢；未提交 Git。

**2026-12-06 原生天然矿洞一条龙 + 真服满血岩浆逃生专项压测全通过（`sim-v2-22`，真实 DeepSeek + 本地 Minecraft 1.21.1，3/3 全通过）+ `mine_blocks` 裸露岩壁优先升级：**
- **① `mine_blocks` 裸露方块优先（`src/companion-work-skills.ts`，0 LLM、不改提示词）**：排查自然野外挖石风险，新增 `isBlockExposed()` 检查候选方块六面邻格是否有空气/草/雪等裸露面，对前 32 个近距候选优先排序裸露岩壁方块（避开脚下地底深埋石头，仍保持脚下支撑格最低优先级），并将单轮跳过不可达目标上限由 4 扩至 8；`test/companion-work-skills.test.ts` 新增“裸露岩壁优先于更近地底深埋石头”单测；`pnpm build`、全量 **391 项自动测试（391/391 通过、0 失败、0 跳过）**、`git diff --check` 全部通过，提示词版本保持已批准的 **`sim-v2-22`** 不变。
- **② 原生天然地下矿洞一条龙 + 真服满血岩浆逃生实测（[probe-cave-lava-live.mjs](scripts/probe-cave-lava-live.mjs)，证据见 `logs/real-llm-cave-lava/2026-12-06T07-40-42-853Z/report.json`，3/3 通过、0 报错、0 死亡、0 协议告警）**：
  - 探针自动定位到 **100% 原生世界生成的地下天然矿洞 `(-332, 46, 16)`**（洞内原生裸露石头 165 块、原生裸露铁矿 3 块、煤矿 8 块，`ironSource: 'natural_world_gen'`，未人工埋矿，仅在洞内营地落位工作台/熔炉/箱子）：
  1. **`natural_mine_stone_and_craft_pickaxe`**（13.4s、仅 4 次调用、0 错误）：仅持木镐挖 3 块原生矿洞石头 → 自动前往营地工作台合成 `stone_pickaxe` → `collectionTotals: { cobblestone: 3 }`、背包 `stone_pickaxe×1` 自动 `completed`；
  2. **`natural_mine_iron_smelt_and_store`**（70.5s、9 次调用、0 错误）：自动装备刚做好的石镐在天然矿洞挖 2 块原生 `iron_ore`（`raw_iron×2`）→ 返回营地 `(-333, 46, 16)` 熔炉加煤炭烧出 2 个 `iron_ingot` → 存入 `(-333, 46, 17)` 箱子 → 自动 `completed`；三项程序回执（`collected_at_least raw_iron×2`、`smelted_at_least iron_ingot×2`、`container_deposited_at_least iron_ingot×2`）与 RCON 服务器方块数据（`[{count: 2, Slot: 0b, id: "minecraft:iron_ingot"}]`）全部一致确证；
  3. **`live_lava_full_health_escape`**（7.7s、**0 LLM 调用、服务器日志核实 `deaths=0` 零死亡**）：在隔离防火石台 `(260, 80, 250)` 构造 2×2 浅岩浆池，伙伴满血（`20/20`）踏入真实岩浆后，在血量仅跌至 **`17/20`**（远高于 6 血阈值）时即刻触发岩浆急逃反射（`inLava: true, feetBlock: "lava"`），单次 750ms `look + move(['forward','sprint','jump'])` 直接跃出 **2.7 格**落上干石地面（`endFloor: "stone"`、`endFeet: "air"`），顶过余火恢复至 **`19/20`** 血且全程零死亡。
  - 注：同日首跑（`logs/real-llm-cave-lava/2026-12-06T07-37-20-038Z/report.json`）在天然矿洞 `(-332, 46, 8)` 同样在游戏内全部完成 3 项并解锁 `Stone Age`/`Getting an Upgrade`/`Acquire Hardware` 成就（岩浆逃生 16→20 血零死亡），仅因探针脚本把 `goalReceiptsFromEvents` 参数错传成 `st.goal` 对象导致脚本层误判 `smeltedIronReceipt: false`，修正探针并叠加裸露优先后复验 3/3 全绿。
- **清理与边界（诚实区分）**：测试服已通过 RCON `stop` 干净关闭，25565 监听已释放，`server.properties` 已恢复，临时 RCON 密钥与备份已删除，测试营地设施与隔离岩浆池已恢复原方块；本次矿洞场景为 Peaceful 难度（排除洞内怪群干扰，遇怪逃生已在前轮 Easy 难度验证），且岩浆测试为 2×2 浅岩浆池（深岩浆湖/下界大岩浆海逃生与洞内遇怪兼顾挖矿尚未验收）；未提交 Git。

**2026-12-06 遇怪方向识别 + 安全地形疾跑脱战 + 岩浆/火焰立即起跳升级（0 LLM、不改提示词 `sim-v2-22`），严格“零死亡”真实自然地形压测 4/4 全通过：** 针对上一轮自然地形压测暴露的“近身僵尸只侧移、残血被追死”边界，完成纯 L0/L1 确定性生存反射升级（不改提示词与动作 Schema，0 次 LLM 调用）：
- **① 敌对生物方向识别与 12+ 方向安全地形规划（`src/observation.ts`）**：新增 `HOSTILE_MOB_NAMES`、`isHostileEntity()` 与 `computeSafeEscape(bot)`（接入 `Observations.snapshot().safeEscape`；健康且无敌对生物/岩浆时快路径返回 `null`，零额外开销）。存在 10 格内敌对生物、岩浆/火焰或低血量时，综合全部近身敌对生物的距离反平方斥力向量，沿精确反方向及 12 个均匀水平方位向前逐格追踪 1–6 格：自动识别 1 格自然上坡（标记 `needsJump` 并检查头顶净空）与 1 格下坡，严拒 ≥2 格悬崖、岩浆/火焰/仙人掌/甜浆果丛/细雪、2 格实墙、斜角夹缝与未加载区块，对直冲 4 格内悬崖/岩浆的短走廊施加惩罚以优先绕行安全宽道，按 `prismarine-physics` 精确朝向公式 `atan2(-dx, -dz)` 输出安全逃生 `yaw`、`clearSteps` 与 `canSprint`。
- **② 遇怪疾跑脱战与满血岩浆急逃（`src/survival.ts`）**：`SurvivalReflex` 新增两项保护——1）身处岩浆/火焰（`inLava` 或 `feetBlock` 为 `lava`/`flowing_lava`/`fire`/`soul_fire`）时**即使满血也立即触发起跳脱离**，不再等掉到 6 血；2）低血量且 `safeEscape` 检出敌对生物时，经单写者同一租约执行 `look(yaw) + move(['forward', 'sprint', ...jump])`，且持续时长按已核验的 `clearSteps` 保守分级（3–6 格才允许疾跑，1–2 格仅短步行，防止冲过安全格坠崖）；无敌对生物时保留原 `safeRetreatDirections` 悬崖侧移/原地蹲伏行为。`buildReflexSnapshot` 同步落盘 `safeEscape` 供审计。
- **③ 自动测试验证**：`pnpm build`、全量 **390 项自动测试（+2 项：[test/survival.test.ts](test/survival.test.ts) 覆盖敌对生物反向逃生、悬崖绕行、1 格自然上坡起跳、1×1 孤柱兜底、被动生物零干扰、按 `clearSteps` 限速与满血岩浆急逃，390/390 通过、0 失败、0 跳过）**、`brainPromptManifest().hash` 与 `.prompt-approval.local.json`（`sim-v2-22`）完全匹配、`git diff --check` 全部通过。
- **④ 真实自然地形严格“零死亡”真服复验（`sim-v2-22`，真实 DeepSeek + 本地 Minecraft 1.21.1 原生云杉斜坡树林 `(120, 86, -120)`，4/4 全通过）**：证据见 `logs/real-llm-natural-stress/2026-12-06T07-03-45-253Z/report.json`（**4/4 通过、0 报错、0 死亡、陆地假溺水 0 次、0 重复递物**）：
  1. `natural_wood_to_pickaxe`（24.9s、仅 4 次调用、0 错误）：云杉林现砍 3 原木→就地放工作台做木镐，通过 `#logs` 自动 `completed`；
  2. `natural_camp_restart_return`（13.2s、5 次调用、0 错误）：不报坐标记营地 `(122, 85, -120)` → 彻底重启断线重连 → 19.8 格自然山坡走回至 **1.40 格**自动 `completed`；
  3. `natural_preempt_deliver_resume`（18.0s、8 次调用、0 错误）：砍树途中插队递 2 个橡木原木（`noDuplicateDelivery: true` 严格 1 次）→ 自动恢复单次续砍 2 云杉原木 `completed`；
  4. `natural_zombie_survival`（9.5s，**0 LLM 调用、真实服务器日志核实 `deaths=0` 零死亡**）：Easy 难度 7 血起手且禁自然回血、2 格外召唤铁盔真实僵尸 → 挨第一击掉至 `4.5/20` 后立即触发遇怪疾跑脱战：第 1 次反射识别后方受阻并沿安全 `yaw=0.862` 疾跑将距离从 **`1.8→3.6` 格**；第 2 次自动识别自然 1 格上坡改用 `forward+sprint+jump` 跃坡将距离拉开至 **`6.4` 格**；第 3 次继续疾跑甩开至 10 格外并 0 LLM 发出含精确坐标 `(118.1, 85, -124.7)` 的 `【安全警告】`；全程累计位移 **14.61 格**、**未再挨第二下、零死亡**（恢复自然回血后血量 `5.5`）。
- **清理与边界（诚实区分）**：测试服已通过 RCON `stop` 干净关闭，25565 监听已释放，`server.properties` 已恢复，临时 RCON 密钥与备份已删除；“满血岩浆急逃”目前仅完成模拟测试，尚未在真服岩浆池实测；单次自然点位复验不代表洞穴/下界/远程骷髅或苦力怕围攻场景已全部验收，且伙伴当前策略为“遇怪逃生+报警”，尚未实现主动挥剑/举盾战斗；未提交 Git。

**2026-12-06 已批准 `sim-v2-22` 真实自然地形综合压力测试第二轮复验（真实 DeepSeek + 本地 Minecraft 1.21.1 原生自然云杉斜坡树林，脚本判定 4/4 通过，含 1 项如实披露的僵尸击杀重生边界）：** 用户审阅 `sim-v2-22` 摘要并明确回复 `yes` 后已写入本机 `.prompt-approval.local.json`（hash `13f98e742f02233e167f754dfc31ac42ad9c0b1564b3c7e38edfa7e94a6a95e5`），并在原生自然云杉斜坡树林 `(120, 86, -120)`（无人工石台、无人工种树）完成第二轮全量真服压力测试（[probe-natural-stress-live.mjs](scripts/probe-natural-stress-live.mjs)，证据见 `logs/real-llm-natural-stress/2026-12-06T06-53-33-686Z/report.json`，**4/4 场景通过、0 报错、陆地假溺水 0 次**）：
- **① `natural_wood_to_pickaxe`（通过，35.4s、仅 4 次 LLM 调用、0 错误）**：第 1 轮暴露的树种冲突彻底消除——模型自动采用 `collected_at_least{item:'#logs',count:3}` 且省略 `woodType` → `gather_wood` 在自然云杉林砍下并捡回 3 个 `spruce_log` → `craft_item` 自动合成木板/工作台/木棍、在自然地面放工作台并做出 `wooden_pickaxe` → `finish` 自动 `completed`（背包 `{ spruce_log: 1, stick: 2, spruce_planks: 3, wooden_pickaxe: 1 }`）；
- **② `natural_camp_restart_return`（通过，12.7s、5 次调用、0 错误）**：不报坐标直接按实时观测记下营地 `(122, 85, -121)` → 断线重启加载 `FileAgentStore` → 移至 19.8 格外自然山坡 → 翻越起伏地形走回营地距目标 **2.47 格**自动 `completed`；
- **③ `natural_preempt_deliver_resume`（通过，31.5s、8 次调用、0 错误，较第一轮提速超一倍）**：斜坡砍树途中插队递 2 个橡木原木 → `deliver_to_player` **严格只调用 1 次**（`noDuplicateDelivery: true`，玩家背包精确收到 `oak_log×2`）→ 自动 `preempt_resumed` 恢复砍树并一次 `reconcile` 后单次 `gather_wood` 顺利在斜坡捡回 2 个 `spruce_log`（背包 `spruce_log` 1→3）自动 `completed`；
- **④ `natural_zombie_survival`（脚本通过，6.1s，须诚实披露击杀重生边界）**：Easy 难度原生地形上真实带盔僵尸近身攻击时，地形感知自保成功识别后方地形受阻（`safe: { back: false, left: true, right: true, forward: true }`），自动改为向左规避 2 次并在生命跌至 `2/20` 时 0 LLM 发出含精确坐标 `(129.3, 85, -119.7)` 的 `【安全警告】`；**但核查服务器日志确证**：发完警告后约 1 秒内僵尸紧追补刀击杀了 7 血起手且禁自然回血的空闲机器人（`SIMNatBot was slain by Zombie`），`finalHealth=20` 为自动重生后血量，旧探针 `botAlive` 仅判 `health > 0` 未拦截中途死亡（事后已将探针脚本修正为监听 `death` 事件，防止后续复验掩盖死亡重生）。这同时诚实反映当前能力边界：生存反射已具备防踩空侧移与危急告警，但尚无“远离最近敌对生物疾跑脱战/格挡还击”能力，空闲残血被近身贴脸追杀时仍可能阵亡。
- **清理确认**：测试服已通过 RCON `stop` 干净关闭，25565 监听已释放，`server.properties` 已恢复，临时 RCON 密钥与备份已删除；单次自然点位复验不代表全生物群系/洞穴/下界长期稳定成功率；未提交 Git。

**2026-12-06 真实自然地形综合压力测试第一轮（`sim-v2-21`，3/4 通过，暴露 3 处自然地形问题）+ 针对性修复（`sim-v2-22`，模拟测试 388/388 通过，已获批并见上方第二轮真服复验）：**
- **第一轮自然地形真服压力测试（`sim-v2-21`，真实 DeepSeek + 本地 Minecraft 1.21.1 原生自然地形）**：编写 [probe-natural-stress-live.mjs](scripts/probe-natural-stress-live.mjs)，自动在未经人工平整的自然世界选点（原生云杉斜坡树林 `(120, 86, -120)`，`logs=40`，不铺石台、不人工种树），证据见 `logs/real-llm-natural-stress/2026-12-06T05-47-20-775Z/report.json`（**3/4 通过、1 失败、0 跳过**，陆地假溺水 0 次）：
  1. `natural_camp_restart_return`：**通过**（12.3s、5 次调用）——玩家不报坐标直接说“把这里记成营地”，伙伴按实时观测保存 `(123, 84, -122)` → 彻底关闭并重启全新 Bot/Runtime 加载同一存档 → 移至 19.92 格外自然山坡 → 跨越起伏地形走回营地距目标 **1.95 格**并自动 `completed`；
  2. `natural_preempt_deliver_resume`：**通过**（66.2s）——自然斜坡砍树途中收到临时插队递 2 个橡木原木 → `preempt` 挂起原任务 → 走近并递出 2 个橡木原木验收完成 → 自动恢复原砍树任务并最终 `completed`；**但轨迹检查暴露两处隐蔽问题**：① 恢复原任务时 `preempt_resumed` 记忆事件未写明已完成插队任务，而 `recent` 末尾仍停留在插队消息，导致模型误多调了一次 `deliver_to_player`；② 自然斜坡上砍下的原木容易沿坡滚出 5 格，旧 `gather_wood` 掉落物检索半径 5 格偏紧；
  3. `natural_zombie_survival`：**通过**（5.1s）——Easy 难度原生地形上由穿戴护甲的真实僵尸攻击，触发 3 次地形感知低血撤退反射（每步记录 `safeRetreatDirections`），最终存活（`finalHealth=4`）并 0 LLM 发出含真实血量与精确坐标 `(128.7, 83.8, -114.7)` 的 `【安全警告】`；
  4. `natural_wood_to_pickaxe`：**失败**（`paused`，36.7s、7 次调用）——伙伴已在原生云杉林里实际砍下 3 个 `spruce_log`、合成木板/工作台/木棍、在自然凹凸地面放置工作台并成功做出 `wooden_pickaxe`（背包 `{ stick: 2, spruce_planks: 3, wooden_pickaxe: 1 }`），但首轮规划把玩家泛称“木头”写死成了 `collected_at_least{item:'oak_log'}`，防幻觉验收门诚实拒绝过关并由伙伴主动汇报冲突。
  - **测试服清理确认**：测试服已通过 RCON `stop` 干净关闭，25565 监听已释放，`server.properties` 已恢复，临时 RCON 密钥与备份已删除。
- **针对上述 3 处自然地形问题的修复（`sim-v2-22`，仅完成模拟测试，等待用户审阅批准）**：
  1. **通用木材分组验收**：`src/goal-verification.ts` 新增 `ITEM_TAG_GROUPS`（`#logs` 匹配全部常见原木、`#planks` 匹配全部常见木板）与 `matchesItemSpec` / `sumMatchingMap`，接入 `collected_at_least`、`inventory_at_least`、`inventory_at_most`、`container_deposited_at_least`、`smelted_at_least` 与 `delivered_to_player`；
  2. **插队恢复防重复执行**：`src/agent-loop.ts` 的 `applyAssessment()` 在 `preempt_resumed` 与 `queue_started` 记忆事件中写入 `completedObjective`、`completedSummary` 与明确禁止重做 `recent` 插队要求的 `note`；
  3. **斜坡原木拾取范围扩大**：`src/companion-work-skills.ts` 的 `v2GatherWoodSkill` 将掉落物搜索半径由 `radius: 5, limit: 4` 扩至 `radius: 8, limit: 8` 并按距目标由近到远排序；
  4. **提示词与审批状态**：`AGENT_PROMPT_VERSION` 递增为 **`sim-v2-22`**（`src/agent-prompts.ts`），补充未指定树种时用 `#logs`/`#planks` 及省略 `woodType`、以及 `lastEvents` 出现 `preempt_resumed` 时禁止重复执行已完成插队任务的说明；已运行 `pnpm schema`、`pnpm prompts:export` 导出 [审阅包](docs/brain-prompts-review.md)，新审批 hash 为 `13f98e742f02233e167f754dfc31ac42ad9c0b1564b3c7e38edfa7e94a6a95e5`；**尚未修改 `.prompt-approval.local.json`**（本机批准仍停留在 `sim-v2-21`），等待用户审阅批准后再启用并跑第二轮自然地形复验。
  - **验证与诚实边界**：`pnpm build`、全量 **388 项自动测试（+1 项：[test/goal-receipts.test.ts](test/goal-receipts.test.ts) 新增 `#logs`/`#planks` 分组验收单测，[test/goal-arbiter.test.ts](test/goal-arbiter.test.ts) 扩展 `preempt_resumed` 回执断言，388/388 通过、0 失败、0 跳过）**、`pnpm schema`、`pnpm prompts:export`、`git diff --check` 全部通过；本轮 `sim-v2-22` 修复目前仅为模拟测试通过，尚未获批且尚未在真实自然地形复验；未提交 Git。

**2026-12-06 已批准 `sim-v2-21` 真服日常技能与悬崖防踩空自保实测通过（真实 DeepSeek + 本地 Minecraft 1.21.1，3/3 通过）：** 用户审阅 `sim-v2-21` 摘要并明确回复 `yes` 后已写入本机 `.prompt-approval.local.json`（hash `d9567cfd94bfc30f61afcd168eb9c6805b86fa668290a53a4620a862c734a8a6`），并在本地 Minecraft 1.21.1 原版离线服 + 真实 `deepseek-chat` 完成 3 场景实测（[probe-daily-skills-live.mjs](scripts/probe-daily-skills-live.mjs)，证据见 `logs/real-llm-daily-skills/2026-12-06T05-29-39-089Z/report.json`，**3/3 通过、0 失败、0 跳过**）：**① `mine_stone_and_iron_ore`**（29.7s）：起始手持木棍、石镐在背包其他槽 → 真实模型调用 `mine_blocks` 自动装备 `stone_pickaxe` 挖掘 `stone` 与 `iron_ore` 并拾取全部掉落物 → `collectionTotals: { cobblestone: 3, raw_iron: 2 }`、背包 `{ stick: 1, stone_pickaxe: 1, cobblestone: 3, raw_iron: 2 }` 自动 `completed`，陆地假溺水 0 次；**② `deliver_to_player_live`**（5.2s）：真实模型调用 `deliver_to_player` 走近玩家、面向丢出 3 个橡木原木 → `delivered_to_player` 程序回执确证 3 个（`recipientConfirmed: false`）、伙伴背包 4→1、目标玩家实机拾取到 `oak_log×3`，自动 `completed` 并诚实提醒玩家捡起；**③ `cliff_safe_retreat_live`**（1.7s，**0 次 LLM 调用**）：机器人站在距 80 格悬崖西缘仅 1.5 格的 `(241.5, 81, 251.5)` 且背朝悬崖（`yaw=4.71`）→ `Observations.snapshot()` 实机测出 `safeRetreatDirections: { back: false, left: true, right: true, forward: true }` → 遭受 15 点伤害（血量 20→5）后低血反射自动避开后方悬崖、改为向左平移至 `(241.5, 81, 248.6)`，全程未坠落、未死亡（`health=5`）。**清理与边界（诚实区分）**：测试服已通过 RCON `stop` 干净关闭，25565 监听已释放，`server.properties` 已恢复，临时 RCON 密钥与备份已删除；单次固定平台 3/3 通过证明新增日常技能与悬崖防踩空机制已在真服打通，不代表任意自然洞穴/岩浆地形或高延迟服长期成功率已验收；未提交 Git。

**2026-12-06 补齐 V2 高频日常技能：`deliver_to_player` 与 `mine_blocks`（sim-v2-21，模拟测试，已获批并见上方真服实测）：** 在 `src/companion-work-skills.ts` 与 `src/companion-skills.ts` 新增 2 个走统一 `operate` 语法、0 内部 LLM 调用的有界技能，使 V2 审计技能库达到 **9 项**（`approach_player`、`follow_player_for`、`collect_items`、`gather_wood`、`craft_item`、`store_items`、`smelt_items`、`deliver_to_player`、`mine_blocks`）。**① `deliver_to_player`**（`player`、`item`、`count` 1–64、`distance` 1–6 默认 2.5）：预检背包与玩家可见性（缺失时零写操作返回 `INSUFFICIENT_ITEMS`/`PLAYER_NOT_OBSERVED`），导航走近、复查距离防盲丢、面向玩家身体 `look_at_entity` 并 `toss`，以背包真实减少量验收并始终如实标记 `recipientConfirmed: false`（取消时保留 `tossed: null`）；`src/goal-receipts.ts` 与 `src/goal-verification.ts` 新增程序回执验收 `delivered_to_player{player,item,count}`（须同时具备成功的 `deliver_to_player` 技能步骤及同物品原生 `toss` `inventory_delta` 效果，不可伪造）。**② `mine_blocks`**（`block`、`dropItem?`、`count` 1–16、`searchRadius` 4–24 默认 16）：自动映射常见方块/矿石掉落物（如 `stone→cobblestone`、`iron_ore→raw_iron`、`coal_ore→coal`、`diamond_ore→diamond`、`grass_block→dirt` 等），开挖前检查必要镐等级（如铁矿须石镐+、钻石/金/绿宝石/红石须铁镐+、黑曜石须钻石镐+，不足时零写操作报 `MISSING_REQUIRED_TOOL`）并自动装备最优可用镐/铲，优先避开脚下支撑格，挖掘并拾取掉落物；`src/collection-ledger.ts` 新增 `'mine_blocks'` 信任来源并跳过内部 `dig` 镜像防止双计。**提示词与审批状态**：`AGENT_PROMPT_VERSION` 递增为 **`sim-v2-21`**（`src/agent-prompts.ts`），已运行 `pnpm schema` 更新 `docs/companion-skills.schema.json`、`docs/agent-decision.schema.json` 及 `pnpm prompts:export` 导出 [审阅包](docs/brain-prompts-review.md)，新审批 hash 为 `d9567cfd94bfc30f61afcd168eb9c6805b86fa668290a53a4620a862c734a8a6`；**尚未修改 `.prompt-approval.local.json`**（本机批准仍停留在 `sim-v2-20`），等待用户审阅批准后再启用。**验证**：`pnpm build`、全量 **387 项自动测试（+4 项：[test/companion-work-skills.test.ts](test/companion-work-skills.test.ts) +2 项、[test/goal-receipts.test.ts](test/goal-receipts.test.ts) +1 项、[test/collection-ledger.test.ts](test/collection-ledger.test.ts) +1 项，387/387 通过、0 失败、0 跳过）**、`pnpm schema`、`pnpm prompts:export`、`git diff --check` 全部通过。**边界（诚实区分）**：本轮仅完成模拟测试与静态构建，尚未经用户批准启用 `sim-v2-21`，也尚未在真实 Minecraft 1.21.1 服务器用真实 LLM 实测“挖矿/采石”与“亲手递物品”；未提交 Git。

**2026-12-06 S-1 清理历史 V1 旧轨道与单轨收敛（模拟测试，不改提示词）：** 按 [架构审阅报告](docs/architecture-review.md) S-1 移除已停止维护的 V1 平行决策与交互轨道，使项目收敛为单一 V2 闭环。**① 共享能力迁移**：将 V2 实际复用的 `boundedComplete`/`parseJsonObject` 迁入 `src/llm.ts`，`ChatTransport`/`PlayerMessage` 迁入 `src/chat.ts`，`SchedulerPort` 迁入 `src/task.ts`。**② 移除 9 个旧版主模块与 10 个旧版测试文件**：删除 `src/brain.ts`、`src/brain-context.ts`、`src/brain-contract.ts`、`src/brain-decision.ts`、`src/brain-feedback.ts`、`src/interaction.ts`、`src/goals.ts`、`src/planner.ts`、`src/skills.ts`（约 146 KB / 3400+ 行），同步删除对应的 10 个纯旧轨道测试/夹具文件（`test/brain-*.test.ts`、`test/decision-loop.test.ts`、`test/e2e.test.ts`、`test/goals.test.ts`、`test/interaction.test.ts`、`test/scripted-classifier.ts`），并更新 `test/diagnostics.test.ts` 等 8 个活动测试文件改走纯 V2/L0/L1 接口；源码模块数从 62 精简至 53（`src/builtin-skills.ts` 暂保留以兼容既有底层技能测试及 `deliver_to_player` 迁移前参考）。**③ 运行时收敛**：`CompanionRuntime`（`src/runtime.ts`）移除 `agentMode: 'legacy'` 分支与 `CompanionBrain` 双实例，`runtime.interaction` 固定为 `AgentLoop`、`runtime.agentBrain` 固定为非空 `AgentBrain`；同步精简 `examples/companion.ts`、`src/index.ts` 与探针脚本。**验证**：清空 `dist/` 后全量重编 `pnpm build`、**383 项自动测试全部通过（0 失败、0 跳过；减少的 109 项均为已删除 V1 旧轨道测试，全部 L0/L1/V2 回归保持全绿）**、`pnpm schema`、`git diff --check` 通过；静态扫描确证仓库内零残留旧模块引用；生产提示词仍为已批准的 **`sim-v2-20`**（hash `b74c2cab015deefb8a56582de4293b9332e526ebb6e45d6455fd0e6464d28fdf` 匹配不变）。**边界（诚实区分）**：本轮为纯结构清理与模拟回归验证，未连接真实服务器或调用真实模型；`src/builtin-skills.ts`（S-3）尚未并入 V2 目录；未提交 Git。

**2026-12-06 已批准 `sim-v2-20` 真服跨重启长期记忆实测通过（2/2）+ 低血反射防踩空/防岩浆升级（模拟测试，不改提示词）：** **① `sim-v2-20` 长期记忆真服验收**：用户了解记忆系统设计并回复 `yes` 后已写入本机 `.prompt-approval.local.json`（hash `b74c2cab015deefb8a56582de4293b9332e526ebb6e45d6455fd0e6464d28fdf`），并在本地 Minecraft 1.21.1 原版离线服 + 真实 `deepseek-chat` + 真实 `FileAgentStore` 写盘重启完成 2 场景实测（[probe-memory-live.mjs](scripts/probe-memory-live.mjs)，证据见 `logs/real-llm-memory/2026-12-06T04-38-14-685Z/report.json`，**2/2 通过、0 失败、0 跳过**）：1）`remember_restart_and_go_home`：第 1 轮记住地标“家 `(266, 81, 250)`”与偏好“铁锭放右边箱子” → `runtime.stop()` 等待锁释放并彻底断线重连全新 Bot 与新 `CompanionRuntime`（加载同一存档文件）→ 传送至 18 格外，问答准确回忆出家坐标与箱子偏好 → 下令“回家”后经 `register_position + navigate` 实走到距家 **0.79 格**并自动 `completed`；2）`remember_mid_task_non_interrupting`：砍 2 个橡木原木途中顺手记住地标“林场 `(250, 81, 250)`”，既保存成功又未打断砍树，双双完成。测试服已通过 RCON `stop` 干净关闭，25565 监听已释放，`server.properties` 已恢复，临时 RCON 密钥与备份已删除。**② 低血量生存反射防踩空/防岩浆升级（0 LLM、不改提示词）**：针对此前 `sim-v2-19` 场景 3 暴露的平台边缘盲目后退坠落缺陷，`Observations.snapshot()` 新增只读地形检查 `computeSafeRetreatDirections()`（`src/observation.ts`，严格对齐 `prismarine-physics` 的 `yaw` 运动矢量，检查后/左/右/前 1–3 格内的 2+ 格坠落悬崖、岩浆/火焰/岩浆块/仙人掌/细雪等危险方块与一步实墙，未加载区块返回 `null`）；`SurvivalReflex.detect()`（`src/survival.ts`）优先按 `back → left → right → forward` 选安全撤退方向，身处岩浆时附加 `jump`，四面皆悬崖/危险时改为原地 `sneak` 防坠落并交回升级预警。**验证**：`pnpm build`、全量 **492 项自动测试（+2 项：[test/survival.test.ts](test/survival.test.ts) 新增悬崖/岩浆/1×1 孤柱/未加载地形与安全侧移/原地蹲伏单测，492/492 通过、0 失败、0 跳过）**、`brainPromptManifest().hash` 与 `.prompt-approval.local.json` 保持完全匹配（`sim-v2-20` 不变）、`git diff --check` 全部通过。**边界（诚实区分）**：长期记忆已完成单次固定平台真服重启 2/2 实测（不证明任意地形长期稳定性）；低血防踩空/防岩浆升级目前仅完成模拟测试与静态构建，尚未在真实服务器悬崖/岩浆地形实机复验；未提交 Git。

**2026-12-06 伙伴长期记忆（地标 + 个人偏好/备忘，sim-v2-20，模拟测试，已获批并见上方真服实测）：** 新增跨重启持久化的伙伴长期记忆模块 `src/companion-memory.ts`，随既有 `AgentState` / `FileAgentStore`（哈希链 JSONL + 原子快照）单写者持久保存，向后兼容旧存档。**① 数据与边界**：支持 `landmarks`（上限 32，保存名称、整数方块坐标、归一化维度、备注、记录玩家与更新时间，超限自动淘汰最久未更新项）与 `preferences`（上限 32，保存键值、玩家与更新时间）；新增封闭操作契约 `set_landmark` / `delete_landmark` / `set_preference` / `delete_preference`（`companionMemoryOpSchema`，拦截小数或越界坐标）。**② 决策与执行集成**：`routeSchema` 与 `agentDecisionSchema` 新增 `kind: 'remember'`（`operations` + `reply`）；在 `player_message` 阶段执行 `remember` 时直接写入长期记忆并回复，**不打断当前执行中的目标、在途批次或待办队列**；在 `goal_step` 阶段也可顺手记录且受 `readOnlyStepGuard` 计数上限约束防止空转；`AgentContext` 暴露 `companionMemory`（明确作为线索而非当前世界状态或 live ref），`isSimpleDecisionPayload()` 对涉及记忆读写与地标回溯的输入强制走主推理模型。**提示词与审批状态**：`AGENT_PROMPT_VERSION` 递增为 **`sim-v2-20`**（`src/agent-prompts.ts`），已运行 `pnpm schema` 与 `pnpm prompts:export` 更新 [审阅包](docs/brain-prompts-review.md)，新审批 hash 为 `b74c2cab015deefb8a56582de4293b9332e526ebb6e45d6455fd0e6464d28fdf`；**尚未修改 `.prompt-approval.local.json`**（本机批准仍停留在已批准的 `sim-v2-19`），等待用户审阅批准后再启用。**验证**：`pnpm build`、全量 **490 项自动测试（+6 项：新增 [test/companion-memory.test.ts](test/companion-memory.test.ts) 6 项含 `FileAgentStore` 真实重启恢复测试、并扩展 [test/simple-llm-routing.test.ts](test/simple-llm-routing.test.ts)，490/490 通过、0 失败、0 跳过）**、`pnpm schema`、`pnpm prompts:export`、`git diff --check` 全部通过。**边界（诚实区分）**：本轮长期记忆仅完成模拟测试与静态构建，尚未经用户批准启用 `sim-v2-20`，也尚未在真实 Minecraft 服务器用真实 LLM 实测“记住地标→重启→回家”；未提交 Git。

**2026-12-06 已批准 `sim-v2-19` 真服 P-B 临场应变实测通过（真实 DeepSeek + 本地 Minecraft 1.21.1，3/3 通过）：** 用户审阅 `sim-v2-19` 摘要并明确回复 `yes` 后已写入本机 `.prompt-approval.local.json`（hash `6a661d68c0e0f68007ecd6ff1e980bf1305b4e55c4339123d8ca0546032c1459`），并编写 [probe-pb-live.mjs](scripts/probe-pb-live.mjs) 在本地 Minecraft 1.21.1 原版离线服 + 真实 `deepseek-chat` 完成 3 场景实测，证据见 `logs/real-llm-pb/2026-12-05T16-46-03-348Z/report.json`（**3/3 通过、0 失败、0 跳过**）：① **`preempt_and_auto_resume`**（25.5s、8 次调用）：砍 3 橡木原木途中收到插队指令 → 真实模型路由为 `mode:'preempt'` 挂起原任务 → 靠近玩家 `completed` → 自动恢复原任务并先完成 `reconcile` 对账 → 续砍至背包 `oak_log×3` 自动 `completed`、挂起栈清空；② **`queue_and_auto_start`**（15.0s、6 次调用）：砍 2 橡木原木途中收到“砍完再来找我” → 真实模型路由为 `mode:'queue'` 未打断当前任务 → 砍树 `completed` 后自动启动队列任务走到玩家 1 格内 `completed`、队列清空；③ **`survival_escalation_real_damage`**：探索任务途中施加连续低血伤害 → 连续 3 次低血量反射触发 `survival_escalation` 并将 `survivalAlert` 注入真实模型输入 → 真实模型识别连续 3 次反射与坠落坐标后主动 `blocked` 停步汇报位置与血量，未盲目返回危险点；全 3 场景陆地假溺水反射均为 **0 次**。**诚实边界**：场景 3 中测试机器人距 5 格浮空石台西侧边缘过近，连续盲目后退反射将其推下平台边缘坠亡并重生（结束时 `health=20` 为重生后血量，并非未死亡存活；这同时也暴露了低血量盲目 `move back` 在悬崖/边缘地形上的固有风险，留待后续地形感知避险优化）；单次固定平台 3/3 通过不证明任意自然地形稳定性；测试服已通过 RCON `stop` 干净关闭，25565 监听已释放，`server.properties` 已恢复，临时 RCON 密钥与备份已删除；未提交 Git。

**2026-12-06 P-B 临场应变能力实现：多目标插队/排队仲裁与连续遇险升级预警（sim-v2-19，模拟测试，已获批并见上方真服实测）：** 按 [理想大脑设计](docs/ideal-brain-design.md) §4.4 落地两项高优先运行能力，均保持单写者与单一原生动作租约。**① 多目标临场插队与待办排队（`GoalArbiter`）**：新增 `src/goal-arbiter.ts` 并扩展 `src/agent-contract.ts`（`route.mode` 支持 `preempt` / `queue`，`goal.status` 新增 `preempted` / `queued`，`AgentState` 新增 `goalStack` 上限 4 与 `goalQueue` 上限 8）。`preempt` 挂起当前进行中目标（保留采集账本、阶段中断标记与未确认 `pendingBatch`），通过既有 cancel-aware 通道取消旧批次但不强抢在途原生租约，插队任务 `completed` 后自动优先（LIFO）恢复挂起任务（带 `pendingBatch` 时自动进 `reconciling` 先对账）；`queue` 不打断当前批次与等待，把后续任务排入 FIFO 队列并在当前目标完成后自动启动；硬停止/取消（`cancel`）同时清空 `goalStack`/`goalQueue` 与 `survivalAlert`，绝不在喊停后意外恢复旧任务；事件裁剪（>2000 条）改为保留当前及所有挂起/排队目标的证据。**② 连续生存反射升级预警（`survivalAlert`）**：`SurvivalReflex`（`src/survival.ts`）新增 `evaluateEscalation()` 滑窗检测（默认 30 秒内 ≥3 次反射，或血量 ≤4 危急状态下同刺激 ≥2 次，20 秒冷却防抖）生成结构化 `SurvivalAlert`（主危险类型、次数、血量/饱食/氧气、位置与摘要）；在 `AgentLoop.runReflex()` 中自动注入决策上下文、立即唤醒 `waiting_world` 目标，并跨 `reconcile`/`query`/`read_evidence` 保留直到模型做出实质决策（绕路、撤离或 `blocked` 求助）后清除；空闲或暂停状态下连续遇险直接 0 LLM 向玩家发送 `【安全警告】`。`AgentContext` 与 `AgentBrain`（`src/agent-context.ts`、`src/agent-brain.ts`）同步暴露 `goalBacklog`/`survivalAlert`，且两者存在时 `isSimpleDecisionPayload()` 强制走主推理模型。**提示词与审批状态**：`AGENT_PROMPT_VERSION` 递增为 **`sim-v2-19`**（`src/agent-prompts.ts`），已运行 `pnpm schema` 与 `pnpm prompts:export` 更新 [审阅包](docs/brain-prompts-review.md)，新审批 hash 为 `6a661d68c0e0f68007ecd6ff1e980bf1305b4e55c4339123d8ca0546032c1459`；**尚未修改 `.prompt-approval.local.json`**（本机批准仍为 `sim-v2-18`），等待用户审阅批准后再启用。**验证**：`pnpm build`、全量 **484 项自动测试（+11 项：新增 [test/goal-arbiter.test.ts](test/goal-arbiter.test.ts) 9 项、[test/survival.test.ts](test/survival.test.ts) +2 项、[test/simple-llm-routing.test.ts](test/simple-llm-routing.test.ts) 扩展断言，484/484 通过、0 失败、0 跳过）**、`pnpm schema`、`pnpm prompts:export` 与 `git diff --check` 全部通过。**边界（诚实区分）**：本轮仅完成模拟测试与静态构建，尚未获得用户批准启用 `sim-v2-19`，也尚未在真实 Minecraft 1.21.1 服务器或真实 LLM 下实测多目标插队/排队与连续遇险绕路；未提交 Git。

**2026-12-05 已批准 `sim-v2-18` 真服多阶段长任务实测通过（真实 DeepSeek + 本地 Minecraft 1.21.1，3/3 通过）：** 在本机 Minecraft 1.21.1 原版离线测试服使用真实 `deepseek-chat` 对新增 4 个 V2 大活技能与长任务闭环完成两轮对照实测，并按现场暴露问题完成精准打磨。**第一轮（`sim-v2-17` 暴露问题基线，保留为历史证据）**：`logs/real-llm-long-horizon/2026-12-05T14-01-26-112Z/report.json` **1/3 通过**——`simple_greeting` 通过；`smelt_and_store` 实机已将 2 个粗铁烧成铁锭并存入 `(264,81,250)` 箱子（服务器方块数据已确认），但缺少烧炼程序验收条件，模型误套 `collected_at_least` 卡在 `waiting_player`；`wood_to_wooden_pickaxe` 已采完 3 个原木并合成木板/木棍/工作台，但因 `craft_item` 不会自动放置工作台且零写操作 `blocked` 仍留 `pendingBatch` 强制多走对账，26 次模型调用后 `paused`。**针对性修复（`sim-v2-18`，hash `26c91aaa96b8ceca45b337c6819fda79b404fd3d1d1085cc82535f03715d2c67`，经用户明确回复 yes 批准启用）**：① `v2CraftItemSkill`（`src/companion-work-skills.ts`）支持在原料足够时自动按 `crafting_options` 的 `dependencies.operations`（≤8 步）连续合成中间产物，并在缺已放置工作台且背包有工作台时自动经 `observe_targets(placements:true)` 在合法空地 `equip + place` 工作台，预算预留调为 12；② `AgentLoop.runBatch`（`src/agent-loop.ts`）在终态 `blocked`/`failed` 且 `partialEffects` 为空（确定性 0 次游戏写操作发出）时安全清除 `pendingBatch`，免除无谓对账；③ `src/goal-receipts.ts` 与 `src/goal-verification.ts` 新增 `smelted_at_least{item,count}` 程序回执验收（只认成功的 `furnace_take` `inventory_delta` 回执）；④ 同步更新 `src/agent-prompts.ts`、`pnpm schema`、`pnpm prompts:export` 与模拟测试（`pnpm build`、473 项中 472 项沙箱内通过，余 1 项未改动的本机回环诊断 HTTP 测试已在本机验证）。**第二轮复验（`sim-v2-18`）**：`logs/real-llm-long-horizon/2026-12-05T14-39-49-452Z/report.json` **3/3 通过、0 失败、0 跳过**：① `simple_greeting`（1 次调用、1.85s、0 写操作）；② **`wood_to_wooden_pickaxe`**（空背包 → `gather_wood` 砍 3 橡木原木 → `craft_item` 自动合成木板/工作台、脚边放工作台、做木棍与木镐 → `finish`，全程仅 **4 次模型调用、22.98s** 自动 `completed`，最终背包 `wooden_pickaxe×1, oak_planks×3, stick×2`）；③ **`smelt_and_store`**（`find_blocks` → `smelt_items` 在 `(260,81,250)` 熔炉烧 2 粗铁 → `store_items` 存入 `(264,81,250)` 箱子 → `finish`，全程仅 **5 次模型调用、27.99s** 自动 `completed`，`smelted_at_least` 与 `container_deposited_at_least` 双程序回执及 RCON 服务器方块检查均确认箱内有 2 个铁锭）；全程开启生存反射，3 个场景陆地假溺水反射均为 **0 次**。**清理确认**：测试服已通过 RCON `stop` 干净关闭，25565 监听关闭，`server.properties` 已恢复，临时 RCON 备份与密钥文件均已删除。**边界（诚实区分）**：单次固定平台 3/3 通过证明真实模型多阶段长任务闭环已打通，不代表任意自然地形或长期多轮稳定成功率已验收；本轮当前会话环境变量未加载 Intern-AI 辅助密钥，故 `simpleModel` 未在本次真服实测中参与分流；控制台上游非致命协议告警未宣称零告警；未提交 Git。

**2026-12-05 V2 简单任务辅助 API 分流与主模型兜底（模拟测试，不改提示词）：** 新增 `intern` 提供商支持（默认端点 `https://discovery-api.intern-ai.org.cn/v1`、默认模型 `intern-latest`）及 `loadSimpleLlmFromSecrets()`（`src/llm.ts`），自动识别 `LLM_SIMPLE_API_KEY` 与 `INTERN_API_KEY` / `INTERN_AI_API_KEY` / `DISCOVERY_API_KEY` / `INTERN_DISCOVERY_API_KEY` / `INTERNLM_API_KEY`（及可选 `.secrets/intern.key` / `.secrets/simple.key`），绝不打印密钥。`AgentBrain`（`src/agent-brain.ts`）新增 `isSimpleDecisionPayload()` 路由判定与 `simpleModel` 优先分流：简短闲聊/单步指令及无失败/无对账的单要求收尾优先走辅助 API；复杂多步规划、失败排错、对账、阶段图和修正轮强制走主模型；辅助 API 报错或超时且外部未取消时自动无缝回退主模型，并在诊断台记录 `route: 'simple' | 'primary'` 与 `fallbackFromSimple`。已接入 `CompanionRuntime`（`src/runtime.ts`）与 `examples/companion.ts`。**验证**：`pnpm build`、新增 [test/simple-llm-routing.test.ts](test/simple-llm-routing.test.ts)（5 项）通过；全量自动测试 **470 项中 469 项沙箱内通过**（余 1 项未改动的回环 HTTP 诊断测试同日已在本机通过），`git diff --check` 通过；生产提示词仍为已批准的 `sim-v2-17`（hash `306c9fff960e6925777f4abaf6b79101f28c1be571eb98d89c8b6c4bd2d87a4a` 匹配不变）。**边界（诚实区分）**：本轮仅完成模拟测试与静态构建，尚未使用真实 `discovery-api.intern-ai.org.cn/v1` 网络调用或真实服务器验收；未提交 Git。

**2026-12-05 V2 高频“大活”有界技能扩展（sim-v2-17，用户已批准启用，模拟测试）：** 在 V2 伙伴技能目录新增 4 个走统一 `operate` 语法、0 内部 LLM 调用的有界技能（`src/companion-work-skills.ts`，接入 `src/companion-skills.ts`，V2 审计技能共 7 项）：**① `gather_wood`**（`count` 1–16、可选 `woodType`、自动选带树叶树种、树冠挡路时外侧接近并清理最多 6 块可达局部树叶、挖掘并核对背包增量；`src/collection-ledger.ts` 新增 `gather_wood` 信任来源并跳过内部 `dig` 镜像防止双计）；**② `craft_item`**（`item`、`count` 1–64、可选 `tableRef`/`recipeRef`，自动查 `crafting_options` 并在需要时寻找/前往附近工作台，调用 `craft_output` 逐批对账并核对产物增量，缺料返回明细，不计入采集账本）；**③ `store_items`**（强制传入已消歧的唯一 `containerRef`，自动导航并执行双侧对账 `container_transfer(deposit)`，自然进入 `container_deposited_at_least` 账本）；**④ `smelt_items`**（强制传入 `furnaceRef`，`count` 1–10，导航后先 `furnace_inspect` 防覆盖占用和无燃料空等，装料加燃料后可取消等待 `furnace_take` 取出并核对背包增量）。**提示词与启用**：`AGENT_PROMPT_VERSION` 递增为 **`sim-v2-17`**，已运行 `pnpm schema` 更新 `docs/companion-skills.schema.json` 及 `pnpm prompts:export` 导出 `docs/brain-prompts-review.md`，新审批 hash 为 `306c9fff960e6925777f4abaf6b79101f28c1be571eb98d89c8b6c4bd2d87a4a`；用户审阅改动摘要后明确批准启用，已同步写入被忽略的 `.prompt-approval.local.json` 并核验匹配（未自动重启已运行的伙伴进程）。**验证**：`pnpm build`、新增测试 [test/companion-work-skills.test.ts](test/companion-work-skills.test.ts)（6 项）与 [test/collection-ledger.test.ts](test/collection-ledger.test.ts)（+1 项）通过；全量自动测试 **465 项中 464 项在沙箱内通过**（余 1 项未改动的回环 HTTP 诊断测试同日已在本机通过），`git diff --check` 通过。**边界（诚实区分）**：本轮仅完成模拟测试与静态构建，未连接真实 Minecraft 1.21.1 服务器、未调用真实 LLM，上述 4 个新 V2 技能尚未实机验收；未提交 Git。

**2026-12-05 运行韧性、陆地假溺水防误触与 `agent-loop` 模块化（模拟测试，不改提示词）：** 按刷新后的架构推进路线完成三项不触碰提示词与动作 Schema 的高优先改造。**① R-2 生存反射陆地防误触与观测补全**：`Observations.snapshot()` 新增 `inWater` / `inLava` / `headBlock` / `feetBlock` 安全只读观测（`src/observation.ts`，缺失/未加载时为 `null`）；`SurvivalReflex.detect()` 在明确观测到陆地非水体（`inWater===false` 且头/脚方块均非水体或水下植物）时抑制陈旧 `oxygenLevel` 触发的假溺水，且不压制同快照中的低血量/饥饿保护，未知水体观测仍保持保守触发（`src/survival.ts`）；`buildReflexSnapshot` 将上述水体与方块字段一并写入 `triggerSnapshot`。**② R-3 伙伴连接监管与有限指数退避重连**：新增 `src/companion-runner.ts`（`startCompanionSupervisor`、`formatConnectionFailure`、`backoffDelayMs`、`isNonRetryableConnectionError`）与 `CompanionRuntime.whenStopped()`（`src/runtime.ts`），并接入 `examples/companion.ts`；面对 `ECONNREFUSED` 等常见错误输出可读中文诊断并按有限指数退避重连，每次重连在等待旧 `runtime` 与 `FileAgentStore` 锁释放后创建全新 Bot 与控制器，被踢或认证失败默认不盲目重连，收到 `SIGINT`/`SIGTERM` 时干净停止。**③ S-2 拆分 `agent-loop.ts`**：将 `src/agent-loop.ts` 从 806 行精简至约 648 行，抽离 `src/agent-progress.ts`（坐标进展/停滞守卫并复用维度别名归一化、只读循环守卫）、`src/agent-assessment.ts`（对账校验、采集账本维护与程序验收评估）及 `src/agent-context.ts` 的 `buildDecisionContext`，外部接口与行为保持一致。**验证**：`pnpm build`、**458 项自动测试（+17 项：survival +3、agent-v2 +1、companion-runner +7、agent-helpers +6；其中 457 项沙箱内通过，1 项本机回环 HTTP 诊断测试在本机复验通过）**及 `git diff --check` 全部通过；`brainPromptManifest()` 确证生产提示词版本仍为 `sim-v2-16`、批准 hash `09461ec876c9694d7cc5404830b153a63435a7f81b200f67a88f9e10d4294718` 不变，动作参数未变。**边界（诚实区分）**：本轮仅完成模拟测试与静态构建，未连接真实 Minecraft 服务器、未调用真实 LLM；陆地 0 误触发与断线重连的真实服务器行为仍待实机复验，未提交 Git。

**2026-11-26 sim-v2-16 已批准生产实现与真实模型复验：** 用户在审阅完整提示词、决策 Schema 与 diff 后明确批准，生产提示词版本为 `sim-v2-16`，批准 hash 为 `09461ec876c9694d7cc5404830b153a63435a7f81b200f67a88f9e10d4294718`。真实 `deepseek-chat` + 本地 Minecraft 1.21.1 的完整回归 **14/14 通过、0 失败、0 跳过**，证据见 [report.json](logs/real-llm-live/2026-11-26T11-30-00-036Z/report.json)、[scenarios.csv](logs/real-llm-live/2026-11-26T11-30-00-036Z/scenarios.csv) 与 [model-calls.json](logs/real-llm-live/2026-11-26T11-30-00-036Z/model-calls.json)。通过场景包括问候、背包/位置问答、靠近、3 秒跟随、自然取消、近距离与 40 格已加载坐标导航、砍树、上下文合成、歧义箱子询问、显式箱子存入、模糊建造澄清及本地停止。**关键证据**：跟随由单次足够长的成功技能/原生区间回执验收；显式存入 `(204,66,-20)` 使背包精确减少 2、容器精确增加 2，并由 `container_deposited_at_least` 完成目标；40 格坐标通过 `register_position → navigate` 实际到达约 1.8 格内；歧义箱子场景列出两个候选并停在 `waiting_player`，没有转移；本地停止 58ms 且没有停止后的新模型调用。**实机发现并修复**：模型按契约写 `overworld`、动作回执写 `minecraft:overworld`，导致真实存入已完成却无法通过维度精确比较；现对常见维度别名与规范 ID 做归一化，并补确定性回归，提示词和批准 hash 不变。**其他验证**：生产 `pnpm build`、**441 项自动测试**、`pnpm schema`、`pnpm prompts:export` 通过；真实模型操作 **76/76**、技能/调度 **30/30** 通过，汇总分别见 [operate-summary.json](logs/all-live/2026-11-26T10-59-09-560Z/operate-summary.json) 与 [skills-summary.json](logs/all-live/2026-11-26T11-00-35-605Z/skills-summary.json)，各保留两条上游 `PartialReadError`。**边界**：单次真实模型回归不证明稳定成功率；没有验证任意地形、真实多箱子复杂操作、部分堆叠/撤回/光标残留、特殊组件物品或长任务；上游协议告警未修复。测试服进程已停止，25565 监听已关闭，`server.properties` 已恢复，临时 RCON 备份与密钥文件均已删除。未提交 Git。

**2026-11-26 真实 DeepSeek 基础体验回归与有界空转修复（真实本地 Minecraft 1.21.1，sim-v2-15）：** 12 场景基线 **9/12 通过**，证据见 [report.json](logs/real-llm-live/2026-11-26T05-41-06-695Z/report.json)、[scenarios.csv](logs/real-llm-live/2026-11-26T05-41-06-695Z/scenarios.csv) 与 [model-calls.json](logs/real-llm-live/2026-11-26T05-41-06-695Z/model-calls.json)。通过：问候、背包查询、靠近、自然取消、位置查询、砍树、上下文合成、模糊建造有界暂停、本地停止。未通过：坐标导航盲走并坠落；`follow_player_for` 实际执行 3 秒但模型把验收标为不可核验；歧义箱子实际存入 `(204,81,200)`，但模型创建反向 `inventory_at_least` 检查且未询问两个候选箱子。**程序修复**：首条消息带入 `goalId=null` 的新鲜观测；`dig` 以 50ms 可取消轮询、最长 1500ms 观察自动拾取并进入采集账本；连续查询、`look`、`wait` 累计 9 次后暂停；新增持久化 `positionProgress`，只跟踪未满足的 `position_near`，忽略 0.25 格内抖动，距离较最佳值恶化超过 1 格累计停滞，连续 6 次后拒绝下一次盲目移动。普通移动不再能仅因位置改变而掩盖坐标远离，阶段内移动也受同一检查。**定向实机复验**：坐标场景在 26.4 秒、10 次模型调用后 `paused`，模型根据“bestDistance 6.46 后停滞 8 次”说明已坠落并请求协助；没有到达，场景仍判失败，但不再无限空转。同轮自然取消与 59–63ms 本地停止通过；另一轮模糊建造也在 12.3 秒有界暂停。原始定向证据见 [report.json](logs/real-llm-live/2026-11-26T06-04-44-894Z/report.json)。`pnpm build`、**425 项自动测试（0 失败、0 跳过）**通过。**边界**：提示词仍为 `sim-v2-15`，hash `db5266be888501c1e5e83a554e262a6d820d38415ef5e726f96aa347d841d4f6`，未改批准状态；单次模型输出有波动，不宣称稳定成功率；两轮报告的 `protocolWarnings` 为 0，但控制台仍出现 Mineflayer/protodef 上游 `PartialReadError`，不宣称协议零告警。测试服已停止，`server.properties` 已恢复，临时 RCON 备份与密钥均已删除。限时跟随与容器存入需要新的程序验收条件，坐标注册和歧义询问需要提示词契约改进，尚未启用。

**2026-11-26 树叶挡路修复（模拟回归 + 本地 1.21.1 针对性实机）：** 根因是通用 pathfinder 保持 `canDig=false`，实体树叶形成不可穿越障碍，而旧 `gather_wood` 直达失败后只换树。修复保留禁止自动挖掘，在 `GOAL_NOT_REACHED` / pathfinder `EXECUTION_FAILED` 后按固定顺序尝试最多 8 个树冠外接近点，到达后只清理该树种、目标附近且交互范围内的最多 8 块树叶；每块叶子仍走普通 `dig` 并先复查，取消、超时和 busy 直接上交，不按不可达树处理。原木掉落实体观测窗从 600ms 增至 1500ms，避免方块变化包先于掉落实体包到达时误报无掉落物。**实机证据**：在强制加载的固定区域构造 7×7 橡树树冠，直达寻路以 `EXECUTION_FAILED` 失败，随后侧向接近、清理 8 块树叶、挖掘原木、接近并拾取；背包 `oak_log` 0→1，原木位置变为 air，Controller `ok`、`collected:1`。原始结果见 `logs/leaf-recovery-live.json`。**边界**：未调用真实 LLM；只验证该固定树冠场景，不宣称任意地形、权限、耐久或真实模型任务已验收。`pnpm build`、**417 项自动测试（0 失败、0 跳过）**、`git diff --check` 通过；动作参数未变，无需重导 Schema。未改提示词、批准状态或运行存档，未提交 Git；临时 RCON 配置和密钥已恢复/删除，测试服已停止。

**2026-11-25 当前工作区全量实机复验（真实 Minecraft 1.21.1，桩模型）：** 最终五批探针合计 **239/239 通过、0 失败、0 跳过**：focus 8/8、native 110/110、operate 76/76、skills 30/30、agent 15/15。native 覆盖 47 个动作 Schema 条目（含 operate）与 14 种查询；operate 覆盖 46 种模型操作；skills 的 17 项与 agent 的 8 项 coverage 均无缺失。完整原始行、顺序和全部顶层字段见 `logs/all-live/all-current/all-live.{csv,jsonl}`，运行映射与边界见 `all-live-summary.json`。**实机修复**：`collect_items` 从精确掉落实体坐标 `range:0` 改为相邻 `range:1`，解决真实寻路失败；附魔发送请求前复制 `requiredLevel`，避免 Mineflayer 清窗时原位修改报价对象导致回执从 20 变 0。**Agent 证据**：挖掘本身不自动追掉落物，后续显式 `collect_items` 批次完成 navigate→dig→navigate→wait，`spruce_log` 账本达到 1，目标 completed；饥饿进食、低生命后退、真实溺水上浮均零模型调用；stop 使等待租约的反射失效。**边界**：未调用真实 LLM；三种酿造只验证 1.21.1 版本门拒绝；1.21.6 酿造玩法、新输入包下乘、船实际路线位移和安全落地未验证；每次连接仍有两条 `SlotComponent → ArmorTrimMaterial` 非致命 `PartialReadError`。`pnpm build`、413 项自动测试、`pnpm schema` 通过。本轮未改提示词、批准状态或运行存档，未提交 Git。

**2026-11-24 sim-v2-16 采集、反射竞态与取消回执修复（模拟测试）：** 针对 11-20 实机暴露的问题完成程序修复。**采集账本**：`AgentGoal` 新增可 backward-compatible 加载的 `collectionTotals` / `collectionBatches`；按目标持久累计、跨 revision 保留、按批次 ID 去重，旧目标从已有 batch 事件懒迁移。只接受 `collect_items` 的 typed/legacy 回执和成功 `dig` 后 250ms 可取消观察窗内的正向库存增量；普通 `item + gained`（包括 craft）不再计入采集，`stepResults` 与 `lastResult` 镜像不重复累计。**生存反射**：停止/暂停增加独立代次并清除待执行反射，等待旧原生租约期间也会失效；继续不会误杀合法反射。新增 `triggerSnapshot`（health/food/oxygen/position/dimension/onGround/clientTick/timestamp），今后可直接区分真实触发与观测失配。**取消证据**：调度器在原生工作仍忙时返回 `leaseState:'held'`；`SkillRunner` 在技能迟到返回后再次检查取消/截止时间，不再把忽略信号的技能报成功；技能主动捕获取消并返回的 `cancelled` 回执保留 output 与部分效果，避免投掷结果未知时丢失 `tossed:null`，截止时间已过仍映射为超时；技能输出不能覆盖控制器登记的技能身份。当前 **47 动作（含 operate）/46 模型操作/14 查询**。`pnpm build`、**406 项自动测试（0 失败、0 跳过）**及生成 Schema 只读比对通过；本轮未改提示词、批准标识或运行存档，未连接服务器、未调用真实模型。完整实机任务与“砍树自动 completed”复验仍未完成。

**关于 11-20 反射记录的更正：** 旧日志能证明 `drowning` 反射重复触发并打断任务，但当时没有记录 `checkSurvival` 触发瞬间的快照；用邻近的正常观测不能证明“陆地正常状态必然误触发”，也不能排除真实的瞬时溺水。本次新增快照后，该根因判断可用后续实机日志直接检验，不能把本次模拟修复写成实机根因已确认。

**2026-11-20 sim-v2-15 实机复验（真实服务器，未自动完成，定位两处新根因）：** 用户实机发"砍树/去砍10个树"复验验收纪律修复。**R-1 表达问题已消除**：模型不再输出无检查的冗余条目，两条 criterion 均带程序 checks（collected_at_least spruce_log×10 + inventory_at_least spruce_log×10），数量按常识取 10 而非 1；"尚不能确认完成"卡死不再出现。bot 实际挖树并拾取，结束时背包 spruce_log×27（本轮起始约 16，实际新增约 11，已超 10）。**但目标以"本轮执行额度已用完"paused，未 completed**，日志（runtime/agent-664b5cec54502c9907f02ff1.jsonl）确证两处根因：**①collected_at_least 计数缺口**——程序只累加 collect_items 技能的 gained（本轮仅 6），而站在方块旁挖掘时掉落物直接自动入包（背包 16→27 的真实增量）不被计入；模型按"本次新采集≥10"语义持续追增量，反复 collect_items 遇 NO_VISIBLE_DROPS、wait_ticks、导航失败，烧完 60 次模型额度；即使模型判 met 也会被程序 6<10 拒绝。**②生存反射陆地误触发（R-2 实机确证）**——本轮 190 次反射（drowning 106 + low_health 84），而日志观测多为 health20/oxygen14-20 的陆地状态；每次 checkSurvival 触发都会 abort 在途模型调用并 scheduler.stop/controller.stop，反复打断导航（多次"寻路超时/GOAL_NOT_REACHED"与此相关）。期间 bot 曾真实溺水一次（11:58 health7→死亡回出生点，随后用户重发指令）。**边界（诚实区分）**：本轮为真实服务器观测与日志分析，未改代码、未改提示词；两处根因的修复方向待与用户讨论后实施。完整 LLM 游戏任务自动 completed 仍未验收。

**2026-11-20 验收表达纪律收紧（sim-v2-15，模拟测试）：** 针对实机"砍树"暴露的卡死（模型把单一要求拆成"带 collected_at_least 检查的砍树条目 + 无检查的捡拾条目"，防幻觉门'缺 checks 不自动完成'被冗余空条目卡住整目标）与数量硬设 1 的死板，按架构审阅报告 R-1 方向修复，**不放宽安全门、只收紧表达纪律**。**①程序侧**：决策输出的每项 criterion 现在必须带至少一个 checks，或对确实无法程序核验的少数要求显式 `unverifiable:true`（完成仍需玩家核实）；两者都没有会被 Schema 拒绝并走既有 correction 自动修正一轮（src/agent-contract.ts `decisionCriteriaSchema`；存储 schema 保持宽松，旧存档中无标记的 bare 目标照常加载）。**②提示词 sim-v2-15**（src/agent-prompts.ts）：禁止把同一条要求拆成多条（"砍树并捡起来"用一条 collected_at_least 表达，不拆"砍"+"捡"）；未指定数量按常识设定（验收数量取常识下限，不机械设为 1）。**390 项模拟测试通过**（新增：决策 criteria 必带 checks/标记的 Schema 单测 + "拆分被拒并修正为单条"集成回归，既有夹具补 unverifiable 标记保持原断言语义），`pnpm build` 通过。**边界（诚实区分）**：仅模拟测试验证，尚未在真实服务器复验"砍树并捡起来"自动 completed；提示词包标识变化（sim-v2-15，hash db5266be888501c1e5e83a554e262a6d820d38415ef5e726f96aa347d841d4f6），diff 已在聊天中展示并获用户批准，本机批准标识已更新、伙伴已重启加载 sim-v2-15，实机复验结果待用户回传。完整 LLM 游戏任务仍未验收。

**2026-11-12 捡拾验收缺口修复 + 去掉重复回执（sim-v2-14，模拟测试）：** 首次真实 DeepSeek 实机试跑暴露两处问题，按用户指示修复。**①去掉重复回执**：删除目标创建时的"收到，我会按完整要求推进。"（src/agent-loop.ts），玩家仍在首批提交时收到"开始执行：…"反馈，设计文档相应同步。**②捡拾完成却无法确认**：实机日志确证捡拾本身成功（collect_items 三次批次 status=ok，程序记录圆石 gained=4、木棍 gained=5、云杉树叶 gained=1），但目标验收条目"至少捡起圆石和木棍"**没有可执行 checks**——现有 `inventory_at_least` 按提示词只证明结束时总库存、不证明本次新增，模型照规矩留空 checks，程序"缺 checks 不自动完成"遂弹"尚不能确认完成"。模型与程序均未出错，是缺一种"本次实际采集量"的验收条件。**修复（用户选定方向）**：新增程序自动核对的 `collected_at_least{item,count}`——`verifyGoalCheck` 按本目标当前修订 collect_items 批次记录的真实 `gained` 增量累加判定（src/goal-verification.ts、src/agent-loop.ts `collectedTotals`，只读 stepResults 避免与 lastResult 重复计数），仍是程序核对、模型不能自证；提示词在"证据与验收"说明采集类要求用 collected_at_least 表达本次增量（src/agent-prompts.ts）。**388 项模拟测试通过**（新增 collected_at_least 单元验证 + 采集目标自动完成/增量不足不完成集成测试），`pnpm build` 通过。**边界（诚实区分）**：本轮仅模拟测试验证，未在真实服务器复验捡拾自动确认；提示词包标识变化（sim-v2-14，hash 2368d2cd89ac48d9f4cc89edb6c71694f1953932b21a2cb7c793d8ca9af7efd6），按"所有提示词先给我看过"要求**待用户审阅后再启用**，未改本机批准、未重启伙伴。另注意到实机日志中窒息反射在陆地反复触发（疑似位置/水体观测失配），尚未处理，待后续排查。

**2026-11-12 生存反射实机验收（窒息反射，真实服务器）：** 在本机 1.21.1 离线测试服对 P-A 窒息反射完成首次干净实机验证（scripts/probe-survival-reflex.mjs，结果 logs/survival-reflex-live.json）。用真实 `CompanionRuntime` 装配 V2 + 桩模型（反射应 0 LLM），把测试 bot 导入用户指定的浅水池 (21,63,13)，导航后等区块加载并确认真实水体（`isInWater=true`、头/脚均为 water、附近 6 个水块），再以 sneak 下潜诱导真实氧气下降。**轨迹确证真实溺水**：头部持续 underwater 时 oxygen 按真实曲线 20→6（约 10s），oxygen≤6 时 `checkSurvival` 触发 `survival_reflex/drowning` 记忆事件，单写者循环 `runReflex` 经唯一租约提交 `move jump` 批次（batch state=completed、status=ok、leaseState=free、真实位置 y62→62.75），头部破水（head=air）、氧气回升 6→7→15，全程 health=20 存活、**模型调用 0 次**。判定：真实入水=true 反射触发=true 氧气恢复=true 模型调用=0 存活=true => PASS。**边界（诚实区分）**：本次仅实机验证窒息反射；重伤后退、饥饿进食仍只有模拟测试，未在真实服务器诱导；着火反射缺 `onFire` 观测未实现；连续反射升级决策层、GoalArbiter 仲裁仍为设计提案。此前在深湖上方岩架的探针曾出现"陆地 oxygen 下降"假象（客户端/服务器位置失配），改用真实浅水池 + 等区块加载后消除，未据假象宣称通过。反射 0 LLM、不改提示词/Schema（sim-v2-12，hash 7edd94a57609162c5d5566b3f7401fccc075bdb607c422f30b21119f8688dd7e 不变），无需重新审阅。

**2026-11-12 生存反射 + 世界刺激输入独立（P-A，增量扩展 V2，模拟测试）：** 按用户批准的"增量扩展 V2、核心优先"路线落地理想大脑设计第一阶段 P-A，针对"测试账号被僵尸击杀、生存避险尚缺"的已知缺口。**新增 `src/survival.ts`**：确定性刺激→反射弧（0 次 LLM），三个保命反射——窒息（oxygenLevel≤6→`move jump` 上浮）、重伤（health≤6→中断当前动作 + `move back` 后退脱离）、饥饿（food≤14 且背包有食物→`equip` 最优食物 + `consume`）；优先级 窒息>重伤>饥饿（水下不会误触发后退/进食），每刺激冷却防抖，保留"连续反射滑窗计数"钩子（P-B 升级决策层用）。**`AgentLoop` 集成**：世界事件订阅 + 周期感知轮询触发 `checkSurvival`，它在循环外只读快照、复用现有 cancel-aware `controller.stop`/`scheduler.stop` 取消在途动作并置标志（不成为第二个写手）；保护动作由单写者循环 `run()` 最高优先级快路径 `runReflex` 经唯一租约（scheduler→controller→actions）提交，不消耗目标模型额度，等待租约自然释放、绝不强抢仍在执行的原生操作，结束后交回 L2（被中断的目标写操作保留 pendingBatch 进入对账）。**输入独立**：刺激处理与任务进程解耦，空闲/等待/执行中均可触发。**不改提示词/Schema**：反射证据复用既有 memory/batch 事件类型，提示词包标识不变（sim-v2-12，hash 7edd94a57609162c5d5566b3f7401fccc075bdb607c422f30b21119f8688dd7e），无需重新审阅；反射 0 LLM，即使模型等待批准也照常保命。默认启用，`survival:false` 可关闭，阈值/轮询可配置。**边界（未实现，不宣称）**：着火反射缺 `onFire` 观测未做；连续反射升级决策层、GoalArbiter 抢占/排队仲裁（preempt/queue、preempted 状态）、定向威胁逃离属 P-B/P-C，仍为设计提案；重伤后退是盲目短退而非智能避险。**386 项模拟测试通过**（新增 12 项反射弧单元测试 + 4 项 AgentLoop 集成测试：空闲保命 0 模型调用、窒息上浮、饥饿进食、执行中刺激抢占保留租约与目标），`pnpm build` 通过。**实现阶段仅模拟 Bot 验证**；窒息反射已于同日完成干净实机验收（见顶部"生存反射实机验收"条目），重伤/饥饿反射仍仅模拟、未在真实服务器诱导。设计与分期见 [理想大脑设计](docs/ideal-brain-design.md) §4.4/§9。

**2026-11-12 多批合成失步修复 + 清光标恢复（方案3+方案2，实机复验）：** 按用户批准实施修复并实机验证。**根因经带 packet 钩子的诊断脚本确证**（scripts/probe-craft-diagnose.mjs，logs/diag-*.json）：mineflayer 4.39.0 对背包槽（合成格以外）的 clickWindow 是 fire-and-forget，不等服务器确认；连续合成时客户端用过期 stateId 发点击，1.21.1 服务器拒收并整窗重同步，客户端模型漂移——shaped 木棍第 2 批误合成出按钮、光标卡住 8 木板，gained 4/12。**批前停顿 400ms 让服务器稳定 stateId 后稳定**（同会话对照：0ms 失败 gained 4/12，400ms 通过 gained 12/12，光标干净）。修复：`craftWithEvidence` 改为逐批单 repetition 循环，每批前 `c.sleep(400)`（可取消）、每批后 `_syncWindow` 对账，光标占用或增量不足即诚实停止，不自动重试/换配方（src/crafting.ts）。新增 `clear_cursor` 恢复动作：光标物品安全放回背包空位或同名可合并堆叠，**绝不丢弃**，无空间报 INVENTORY_FULL，空光标幂等（src/actions.ts、src/schema.ts）。**实机通过**：shaped 徒手木棍 repetitions:3 gained 12/12、completed 3、inventory_delta、光标干净（logs/craft-fix-probe.json）；shaped 工作台木棍 repetitions:2 gained 8/8、每批开关窗后窗口正确关闭（logs/craft-final-probe.json）；clear_cursor 空光标幂等 + 人为占用后安全放回 totalBefore=totalAfter 不丢弃。**shapeless 木板多批 repetitions:3（原缺陷场景）未能实机复验**：测试区云杉已被历次探针砍光，向外探索 ±80 格无可见原木，背包无可支撑 3 批的徒手 shapeless 配方，服务器 RCON 关闭且测试账号非 OP，无法补料；该路径与已验证的 shaped 共用同一逐批循环，shapeless 单批已实机稳定，单位测试覆盖逐批累加逻辑，但不据此宣称 shapeless 多批已实机通过。**370 项自动测试通过**（修正一处取消时序测试以适配批前停顿）；动作/操作/阶段 JSON Schema 与提示词审阅包已重新导出。当前 **47 动作（含 operate）/46 模型操作/14 查询**。**提示词审阅包标识因 clear_cursor 进入决策 Schema 及新增光标/合成对账恢复指引而变化**（sim-v2-12，hash 7edd94a57609162c5d5566b3f7401fccc075bdb607c422f30b21119f8688dd7e）；按"所有提示词先给我看过"要求，未改本机批准、未设环境变量、未启用模型请求，待用户审阅。局限：400ms 在本机离线服验证，低 TPS 服务器若仍失步会经增量/光标检查诚实报 INVENTORY_MISMATCH 而非静默错合成；每批停顿增加合成时延。完整 LLM 游戏任务仍未验收。

**2026-11-12 观测与验证层实机完整检查：** 在本机 1.21.1 离线测试服完成观测/验证层六维检查与毕业证据链，核心探针 34 通过 / 0 失败 / 1 跳过（scripts/probe-observation-layer.mjs，结果 logs/observation-probe.json）。毕业链全程实测：dig→dropsCollected:false→中间库存 0→掉落物查询 dirt known:true→navigate→pickup→inventory_delta +1；三值验证 unknown≠false、目标引用 TTL/种类/维度/stateId 失效路径、实体掉落物解码均按预期。发现一个真实缺陷：**徒手多批合成（craft repetitions:3）在 1.21.1 客户端/服务器失步**——只到账 4/12 木板，SIM 对账正确报 INVENTORY_MISMATCH，但光标遗留物品导致后续合成全部 CURSOR_OCCUPIED，且当前无清光标恢复动作，只能断线重连（重连后服务器把光标物品放回背包，已实测）。根因在上游 mineflayer craft.js 多批 craftOnce 的客户端槽位预测，与 SIM 验证逻辑无关；SIM 正确检测并如实报告。**单批路径（repetitions:1）完全稳定**：3/3 木板、木棍、工作台、工作台木镐均成功，光标干净、inventory_delta 准确，工作台合成后窗口正确关闭（scripts/probe-craft-recovery.mjs，14 通过 / 1 失败，该失败为下述时序假象）。耐久观测**正确**：dig 按方块变化返回 succeeded，但工具 damage 分量的服务器槽位更新滞后约 200ms；立即读快照会得 durabilityUsed:0，轮询后如实 0→1→2（damageComponent 同步），重连持久化值一致（scripts/probe-durability.mjs，4 通过 / 0 失败）。结论：观测层如实报告耐久，原"失败"是探针读取过早，非观测缺陷；消费者需在 dig 后短暂再观测才能看到耐久副作用。本轮仅做检查，未改生产代码；多批合成失步与清光标恢复缺口待用户决定修复方向。完整 LLM 游戏任务仍未验收。

**2026-11-12 动作层实机冒烟：** 在本机 1.21.1 离线测试服完成 18 项动作层实机检查，全部通过：只读查询（snapshot/find_blocks/verify/observe_targets）、move/look/navigate、非法参数与冲突按键拒绝、执行中 busy 互斥、stop 取消、运行中超时归类 timed_out、取消/超时后租约最终释放。未做挖掘、放置、攻击等世界写操作。360 项自动测试通过（此前文档记录 359，工作区多 1 项）；动作/查询 JSON Schema 与运行时一致，46 动作/14 查询/45 模型操作。协议解码告警复现并定位到具体堆栈：mineflayer 4.39.0 解析 1.21.1 物品组件 SlotComponent→ArmorTrimMaterial 的上游问题，与本项目代码无关，不影响出生、查询与动作。此前探针的"空放置候选"确认为雪地地形脚层无空气支撑格所致，方块引用观测正常（8 个候选且 find_blocks 与 observe_targets 共享 ref）。新增可复用脚本 scripts/smoke-action-layer.mjs，结果在忽略目录 logs/smoke-action-layer.json。完整 LLM 游戏任务仍未验收。

**2026-11-08 实机回归：** 原生导航、云杉原木采集、木板及工作台制作已验证，工作台重登后仍在；测试账号随后再次被僵尸击杀，生存避险尚需实现。真实模型回归因外部数据发送授权被自动审批拦截，尚未运行。见 [详细记录](docs/e2e-2026-11-08.md)。

**2026-11-07 sim-v2-11：** V2 新增靠近、限时跟随、按库存验收拾取三个有界技能；修复已复现的 1.21.1 配方包类型编号。359 项自动测试通过，并完成独立测试账号的基础实机回归；完整 LLM 游戏任务仍未验收。接口、日志和边界见 [伙伴技能与实机记录](docs/companion-skills.md)。

本轮验证：编译与全部 **345 项模拟测试通过**；动作/查询及阶段 JSON Schema、提示词审阅包已重新导出。未进行真实模型或服务器复测。

## 2026-11-07 控制与程序验收第一阶段（sim-v2-10）

- 保留单 Bot 原生操作租约；外部结构化取消原因贯穿执行器、控制器和技能上下文，运行中 deadline 归类为超时。
- 无独立后置条件时不再统一升级为 step_verified，保留原始动作/技能证据。
- 新增 close_window，snapshot.window 显示开窗状态；已知 GUI 目标拒绝通用右键，要求专用窗口动作。46 动作（含网关）、45 模型操作、14 查询。
- criterion.checks 随目标修订保存，finish 时重新读取实际状态。缺少检查的旧目标等待核实，false/unknown 不自动完成；仍未解决自然语言到验收条件的全部语义等价问题。
- 新增 11 项回归测试，全套 345 项通过。生成接口 Schema 与完整提示词审阅包。未改本机提示词批准、未运行模型、未连接服务器、未重启伙伴。
- 尚未替换 V2 技能注册表、实现自主恢复策略或接入 DSH。细节和实机验收顺序见 [控制与验收修复](docs/controller-reliability.md)。

## 2026-11-05 单模型闭环与观测接口修复（sim-v2-9）

- 从四角色收敛为唯一 decision 模型。新消息创建/修改目标或回复；目标轮直接查询、提交短动作批次、可选阶段或 finish。每次执行结束自动回到同一个模型，无主控到执行的自然语言转述，无独立验收模型。程序保留要求覆盖/证据引用校验、取消、互斥与未确认副作用对账。
- snapshot.entities、find_blocks.blocks、范围内 inspect_block 与 observe_targets 共享可执行 ref。旧 names 仍只过滤方块；新增 blockNames、entityNames、itemNames、entityKinds，实体过滤自动开启实体观测。实体快照最多最近 64 个并标注截断；重复观察复用未过期引用且不续期，避免快照挤掉仍可用的引用。
- 上下文加入查询输入/输出契约、最近工具结果与具体失败；阶段缺失数据报告路径和现有字段，出错阶段返回节点和已执行数量。短批次是常规入口，重复阶段是可选优化，不强制每件事先写完整流程图。
- 新增真实观测/引用实现参与的模拟端到端回归：两类掉落物查询、两次导航拾取、背包验收；错误方块过滤改为物品过滤；阶段遍历两目标。没有调用真实 DeepSeek、连接服务器、改写运行中任务或重启伙伴。
- 新提示词与输入契约完整导出到 [审阅包](docs/brain-prompts-review.md)。本机旧版授权不会自动匹配新版；按用户“所有提示词先给我看过”的要求先展示新版，再启用。

更新：2026-11-05（Asia/Shanghai）。本文件记录当前事实；后续计划见 [开发路线](docs/ROADMAP.md)。

## 2026-11-05 删除重复模型复核（sim-v2-8）

- 依据“砍树”实机日志：23 次方案复核中 22 次否决，随后模型额度耗尽。按用户要求删除 review、reply_review 模型调用、提示词、角色注册与方法复核缓存。聊天直接发送 route 回复；阶段图/批次通过程序校验后执行，不增加其他模型审查替代。
- 保留动作参数/引用/前置条件、权限、取消与互斥、预算、未确认副作用对账和最终目标验收。旧 requestReview 字段仅兼容接受且无效果，历史 review/stage_approved 记录继续可读。
- 执行提示词同步说明直接执行、find_blocks 无 ref（使用 observe_targets.targets[].ref）、失败会中断而非跳过、阶段输出只保存 data。变更文字已展示，当前完整四份提示词见审阅包；按用户已启用及本次删减指令更新本机版本授权。
- 编译和 328 项模拟测试通过；验证了单次聊天、12 动作零复核、关键程序约束和最终验收。未调用真实模型，未重启伙伴或改写运行任务，不能据此宣称真实砍树已完成。

## 2026-11-05 用户授权启用当前提示词

- 用户明确要求“先启用”，已把当前 sim-v2-7 审阅包标识保存到项目本地 `.prompt-approval.local.json`（Git 忽略）。默认启动入口与运行时自动读取；显式环境变量和调用方配置优先。
- 此次仅授权当前提示词包；正文与 Schema 未改动，后续包变化仍需重新匹配。配置已启用，不代表伙伴进程已重启或实机任务已验收。

## 2026-11-05 统一大脑模块与默认入口

- 新增 `AgentBrain`，集中理解、主控规划、执行方案、方案检查、目标验收、回复检查六个角色的提示词、Schema、请求构造与解析。`AgentLoop` 保留目标/状态/预算/提交/持久恢复职责，通过类型绑定的角色调用大脑，不再分别拼接模型请求。
- 默认 `CompanionRuntime` 与伙伴启动入口切换到 V2；非精确控制输入直接交给主推理模型，不使用小模型分类。执行模型默认跟随主推理模型，仅显式 `agent.executor` 可单独指定。保留显式 legacy 兼容；现有 V2 基本操作、阶段图、目标账本与证据验收没有替换为另一套实现。
- 新增 `pnpm prompts:export` 和完整提示词审阅包，包含实际 system 消息及 Schema、动态输入与格式修正模板。沿用原六份正文；按用户先审阅的要求，V2 生产入口需要匹配当前包的审批标识，未启用不调用模型，停止/暂停仍可用。本次未设置审批标识、未读取密钥、未启动/重启伙伴。
- `pnpm build`、`pnpm test` 通过，328 项模拟测试，新增 8 项针对模型边界、路由、审阅检查及默认执行闭环。未调用真实模型、未操作 Minecraft；不能据此宣称真实任务成功率已经验收。
- 模块与路线见 [大脑架构](docs/brain-architecture.md)，待审文本见 [提示词审阅包](docs/brain-prompts-review.md)。长期偏好/经验记忆、多目标调度及真实服务器验证仍未在本轮实现。

## 2026-11-03 通用持续阶段执行（sim-v2-7）

- 新增 stage-plan 契约与解释器，executionSchema 支持 kind=plan：value/query/act/branch/foreach/repeat/end，复用全部可用基本操作，等待使用 wait_until/follow。一次方案复核后，逐节点查询/执行不再调用模型；保留旧 propose 兼容。
- 方案带操作/时长/节点转移/内存上限；参数绑定后解析原动作 Schema。检查静态参数、节点唯一/可达、跳转存在、生产节点在消费前必定执行；未知分支、失效引用或原生失败交回主控，不自动重试或换目标。
- 写操作通过现有 runBatch → scheduler → controller → ActionExecutor。单节点前检查目标/工具/材料与模型 guards；世界事件也可中断 guards 失效的在途动作，保持原生租约。普通节点间让出事件循环处理取消和聊天，无固定三/四步模型停顿。
- goal.stage 持久保存方案、游标、绑定结果、循环计数及 pendingNode。重启标记 interrupted，保留进度交主控对账重规划，不能直接重放未确认操作。模型上下文只带阶段摘要和完整方案证据 id，避免重新撑爆上下文。
- 新增 docs/stage-plan.schema.json，随 pnpm schema 导出；45 动作/44 模型操作/14 查询不变。执行模型输出上限调为 5000 tokens 以容纳结构化阶段，其他角色仍为 2400。
- pnpm build、pnpm test（320 项，新增 13 项）、pnpm schema、git diff --check 通过。真实 DeepSeek Chat 合成探针最终两场景分别 1 次模型请求：采集后制作 11 个模拟动作、搬运 6 个模拟动作，结果库存通过检查。初轮模型格式/数据来源问题已保留报告并修正，详细边界见 [阶段执行](docs/stage-execution.md)。未连接/操作 Minecraft，不能标为真实服务器完整验收。

## 2026-11-03 新任务误追加与重复复核修复

- 15:18–15:19 实机日志：玩家“挖10个石头并做一把石镐”被 route 错判为 amend，擅自保留旧 20 圆石目标并追加新要求。继承旧轮剩余 22 次调用；实际已挖到 10 圆石，但仍追赶旧目标。相同 dig 批次未填 requestReview 时每次重新复核；旧目标引用再次提交，复核误放行后原生报 STALE_TARGET_REF；最后剩余 calls=0、operations=102，被验收预留额度守卫暂停。
- 提示词 sim-v2-6：完整自足的新行动要求默认替换当前目标，只有明确追加/延续/纠正才 amend；最新数量不与旧数量叠加，过程采集量不自动转为结束时保留量。程序接受模型 new 为新任务，不再额外要求玩家说明是否替换。这里是语义指引，未声称真实模型理解正确率已验证。
- 暂停任务收到明确 amend 时开启完整的新有限执行轮次，即使旧轮尚有 22 次；普通 resume 有足够额度时仍不补充，聊天/自动重启不补充。
- 相同阶段已批准的方法在 requestReview 未填写时也复用复核；方法/非数量参数变化或明确 requestReview=true 仍复核。目标引用在模型复核前按当前世界状态只读校验，阻止已挖方块和同批重复挖掘；原生租约内仍复查。不自动刷新引用、选择方块或重试。
- pnpm test 编译及 307 项测试通过（新增 3 项，修改 1 项覆盖省略复核参数），pnpm build、git diff --check 通过。测试为脚本模型/模拟 Bot；未调用真实模型，未操作服务器或改写运行存档。旧存档已误扩展的目标不会自动改写；新版加载后应重新下达完整目标，不能把继续旧目标当作新目标验收。

## 2026-11-03 上下文超限与已有工具误判修复

- 最新真实日志：任务已制作并手持 wooden_pickaxe，成功挖掉 grass_block、dirt，随后在调用模型前报 V2_CONTEXT_LIMIT；暂停时 calls=22，未耗尽预算。不是木镐制作失败，也不能据此宣称已完成圆石目标。
- 新增 agent-context：按 UTF-8 字节压缩模型工作上下文，去除调度结果中重复的 lastResult/data 镜像，保留真实逐动作效果；超限时优先省略历史/重复知识，保留目标原话、约束、当前库存装备与位置，省略记录仍带证据 id 可读取。持久事件不修改；单份核心要求仍超限时明确报错，不截断玩家约束。格式修正请求同样纳入额度。
- 制作查询区分“拥有目标物品”和“可消耗原料”：使用过或带属性的已有目标仍计入 total 数量，但不进入材料池。additional 仍要求新增；递归需求预留受保护目标，避免跨目标消耗。品质/耐久是否满足玩家要求仍由模型按观察验收。
- 提示词 sim-v2-5；pnpm test 编译及 304 项测试通过（新增 5 项），pnpm build、git diff --check 通过。读取真实存档构造的代表性上下文从 47991 字节压缩到 43074 字节，原话及存档不变；这不是对失败请求逐字重放。未调用真实模型或操作游戏，修复后的实机长任务结果待验证。

## 2026-11-03 耗尽任务的用户继续语义修复

- 09:16 真实日志确认 sim-v2-3 已加载；玩家重复原指令只触发一次 route，模型返回 amend。原目标 id 保持，revision 从 4 到 5，旧 calls=0 未更新，主控执行前立即暂停。这不是新版本再次花完 60 次调用，也不是新版配方执行验证。
- 玩家本人明确 resume 或 amend 时，若调用/动作额度不足、执行时间耗尽或期限已过，开启新的有界执行窗口并记录旧/新额度。保留目标 id、原话、证据、进度与 pendingBatch；仍有额度时不补充。重启、世界唤醒、聊天不会补额度。
- resume 纳入消息去重与限流，其他玩家不能续用任务额度。没有 pendingBatch 的恢复直接进入 active 并先观察；存在 pendingBatch 仍必须对账，不能因续额度重放操作。
- 提示词 sim-v2-4。`pnpm test` 编译及全部 299 项测试通过，新增 4 项回归；`pnpm build` 与 `git diff --check` 通过。本次未改变动作/查询 Schema。未重启运行中的游戏伙伴、未修改运行存档、未调用真实模型；修复后需正常重启 V2，再发送“继续”。

## 2026-11-03 配方摘要、材料检查与持久容器记忆

- 新增 crafting_options、container_memory 查询；当前 45 动作、44 模型操作、14 查询。合并真实配方显示材料组，按需展开成员，不推断任意混搭。共享背包计算原料/缺口/批次数/余量，并复用有界依赖展开。特殊原料明确排除；容器历史不计入当前可制作库存。
- 配方 Provider 按来源/版本/修订缓存；模型使用短内容引用，程序绑定真实配方。V2 入队前检查产物绑定及可推算的同批材料消耗，原生执行仍复查引用、设施和整批材料。
- container_inspect/transfer 在统一执行器内采集容器记录；记录随 AgentStore 持久保存，重启恢复。包含世界作用域/维度/位置/时间/槽位/属性摘要；双箱去重，取放刷新、部分失败和观察到的方块变化标记失效。历史记录始终需要重查，不等于取用授权。MC_WORLD_ID 用于同地址换档隔离。
- 保存制作查询规格，模型上下文按最新库存主动刷新摘要、复用本地配方缓存，不新增模型查询回合；知识与库存分离。完整证据保留，当前上下文压缩重复配方与容器槽位。
- 提示词 sim-v2-3；执行模型可同阶段续做，阶段最多 12 回合、6 查询、4 成功批次。相同方法可复用本阶段复核，参数/方法变化再复核；错误/修订/取消/待对账退出。阶段结束不等于目标完成，保留独立自然语言验收。
- `pnpm build`、`pnpm test`、`pnpm schema` 通过，295 项测试（新增 14 项）通过，`git diff --check` 通过。只有模拟验证，未操作游戏或调用真实模型；实际 token 降幅和任务成功率待新版实机日志比较。详细边界见 [资源知识](docs/resource-knowledge.md)。

## 2026-11-03 V2 运行日志问题修复

- 已有 11 月 2 日实机日志显示：制作石镐/石斧/熔炉时，模型漏掉手持工作台前置步骤；对账混合引用失败批次与新观察被全部拒绝；任务额度耗尽后普通查询也被拒绝。这是现场失败记录，不是 V2 验收通过。
- 新增 agent-preflight：在模型复核/入队前检查放置所需手持物品，考虑同批次显式装备及会改变手持状态的操作。错误反馈给执行模型修正，不自动代选动作；底层执行时的原有校验仍保留。
- 对账允许同目标历史观察/查询/批次作辅助，至少须有当前修订、操作结束后的成功世界观察。拒绝时返回可用新证据 id；独立累计三次拒绝后暂停，保留 pendingBatch。新批次/成功对账重置该计数。无进展判断不再把周围实体移动、查询引用与时间戳刷新当作相同方式的有效推进。
- route/reply_review 不再扣取任务执行额度，仍受消息频率及每角色最多两次格式尝试限制；任务额度或期限用尽不影响背包/进度问答及明确替换。普通消息处理异常不再自动暂停原目标。没有自动增加原任务预算。
- 提示词更新为 sim-v2-2。`pnpm build` 通过，`pnpm test` **281 项通过**，新增 6 项回归覆盖前置修正、通用物品、混合证据、重复拒绝、额度隔离及稳定事实比较。本次未修改游戏动作参数，无需重导出动作 Schema；未操作游戏或调用真实模型，修复后实机结果待验证。运行中的旧进程需正常重启 V2 才加载新代码。

## 2026-11-02 Agent V2 首版实现（实验模式，未实机验收）

- 新增 agent-contract / agent-loop / agent-prompts / agent-store：持续目标与批次分离，原话/修订/要求/剩余事项保存；主控、执行、内部复核及独立自然语言验收；证据引用与覆盖检查、统一预算、无进展暂停、等待事件/定时唤醒、取消和修订隔离。
- V2 使用空技能注册表，只走基本动作；旧技能暂留 legacy 对照，不在模型失败时回退。新增一键入口 `启动AI伙伴V2.cmd`，旧入口默认不变，见 [运行说明](docs/agent-v2.md)。
- 写前持久记录、完整性链、fsync、单写入锁、周期检查点/归档和恢复先对账已实现。当前是持续任务记忆；跨目标经验/偏好检索、归档自动清理尚未实现。
- 模型入口移除装备位置、放置面、距离、看向部位、主副手及熔炉取出阈值默认；原生 API 暂留兼容。补手持物品与掉落物身份/数量观察，新增 register_position 查询。目前 45 动作、12 查询、44 模型操作，生成 Schema 已同步。
- `pnpm build`、`pnpm schema` 通过，`pnpm test` **275 项通过**，新增 19 项 V2 回归。首次沙箱 HTTP/原子重命名受 EACCES/EPERM 限制，允许本地操作后全部通过。未连接游戏或调用真实模型，不能据此标记完整设计或实机验收完成。

## 2026-11-02 Agent V2 设计交付（未实现）

- 新增 [Agent V2 设计](docs/agent-v2-design.md)，定义持续目标/批次分离、事件与记忆持久化、主控/执行双角色、基本动作组合、自然语言证据验收、自主性与询问规则、默认参数审计、三份提示词初稿、模块迁移与泛化验收矩阵。
- 新路线计划停用模型技能入口，验收后清理旧生产依赖；由模型判断需求是否满足，程序保持证据来源、权限、版本、预算、取消与单一控制权检查。已同步路线图及旧计划的设计优先级，避免新旧约定冲突。
- 本轮仅修改设计文档，没有删除技能、更改动作/查询 Schema 或运行行为，没有新增真实模型或服务器验证；上述能力均待实施。此前 256 项测试通过的记录仅对应原实现，不代表 V2 已验证。

## 2026-11-02 指令执行问题只读复核

- 对当前 TypeScript 实现和已有 `logs/diagnostics.jsonl` 复核，未修改执行行为。现有日志 seq 6 明确记录胸甲操作选择 `destination:hand`；seq 17 的装备反馈为 `completed` 但 `verified:false`；seq 29 在玩家纠正后只返回声称要穿戴的 `reply`，没有提交装备操作。不能把这些记录写成胸甲穿戴成功。
- 代码确认：`GoalManager.record` 以批次 `completed` 关闭目标，`finishDecisionTask` 禁止该批次成功后的后续任务；这会阻断尚未完成的复合需求。`test/diagnostics.test.ts` 已用模拟链路覆盖“过来捡一下木头”的 `CONTINUATION_DENIED`，不是此指令的真实服务器记录。
- 校验器检查动作结构、权限与引用，但没有检查所选技能是否覆盖完整原话；装备网关复查模型指定槽位，未对照玩家穿戴意图；反馈聚合未将 `client_equipment` 纳入可验证变化；普通 `reply` 仅裁剪长度并直接发送，无法保证其行动承诺对应实际任务。拾取技能仍不按掉落实体物品身份筛选。
- 本轮 `pnpm build` 通过，`pnpm test` 256 项通过。首次受沙箱回环连接 EACCES 影响仅 HTTP 测试失败，允许本机连接后重跑全部通过。本轮未连接游戏、未调用真实模型；读取已有日志不等于新增实机验收，上述问题尚未修复。

## 2026-11-02 当前结构图整理

- [agent.d2](docs/design/agent.d2) 按 TypeScript `CompanionRuntime` 实际装配重绘为总览与决策、执行、诊断三张细图；明确新旧决策入口、交互层内存目标管理、技能/动作执行、统一租约和只读查询。
- 移除原图中作为现有链路绘制的持久化、自动补偿、通用反射和启动对账，改为未接入说明；标出批次完成关闭目标、缺少通用意图检查及装备证据汇总缺口。本次仅更新结构文档，不代表这些问题已修复。
- D2 校验与四张 SVG 渲染通过；`pnpm build` 通过，`pnpm test` 256 项通过。首次沙箱运行有 1 项本机 HTTP 测试因 EACCES 失败，在允许回环访问的环境重跑后全部通过；未连接游戏或调用真实模型。

## 2026-11-02 运行诊断 GUI（最新进展）

- 新增本地只读诊断台，展示原始指令、模型上下文/返回、解析与校验、交互分发、实际入队任务、调度/步骤/动作/查询、验收和玩家回复。按指令 traceId 关联，异步任务通过 taskId 恢复上下文。
- 显式记录 CONTINUATION_DENIED、TASK_OCCUPIED、STALE_DECISION、GOAL_BUDGET_EXHAUSTED 等程序阻断，避免将“后续任务被挡”误判为模型没有提出动作。校验通过与语义正确在界面中明确区分。
- 日志写入被忽略的 logs/diagnostics.jsonl，支持增量查看、持久回放、浏览器本地导入、导出及明确标注的截图案例演示；凭据及内部物品数据先脱敏，事件/内存/文件有大小限制。HTTP 仅监听本机、只读、校验 Host/Origin，不提供游戏写接口。
- 新版 companion 启动时提供面板；独立入口为 `启动诊断台.cmd` / `pnpm diagnostics`。旧伙伴进程需正常停止并重启新版才能采集；不能还原此前未记录的模型调用。
- `pnpm test` **256 项通过，0 失败、0 跳过**，新增 5 项诊断回归；本地 HTTP 检查需在允许回环连接的执行环境运行。浏览器验证了页面、演示、模型/任务对照、阻断筛选和详情。
- 本次未连接游戏或调用真实模型；GUI 不修复持续目标与错误技能选择，P3 仍未实现。使用和边界见 [运行诊断界面](docs/diagnostics.md)。

## 2026-11-01 进度复核

- 在当前工作区重新执行 `pnpm build` 和 `pnpm test`：构建通过，218 项测试通过，0 失败、0 跳过。仍是模拟测试，不是服务器验收。
- 将编译后的 `actionJsonSchema` / `queryJsonSchema` 与已保存的 JSON Schema 逐对象比较：一致，分别为 44 个动作和 5 种查询；本次没有修改动作参数或重新生成文件。
- 核对运行时装配、技能目录、技能运行器、调度器和目标管理代码：统一决策循环、七个动态技能、内存任务账本和有界目标管理均有实现。持久化恢复、七个技能完整实机验收和基准任务通过率仍未完成；本次没有连接游戏服务器或调用真实模型。
- 当前工作区包含多项未提交修改和未跟踪的新模块、测试与文档；上述验证针对当前工作区，不代表已提交版本。
- 文档仍需整理：README 的“尚未建立独立 Git 历史”与当前已有提交记录不符，启动示例仍使用旧路径 `D:\Projects\SIM`；路线图第 1 阶段仍写 1.21.6，而当前伙伴与技能验收目标为 1.21.1；下方“整体架构”一行的装配缺口描述也落后于已实现的最小闭环。
- 仓库另保留 `src/sim_agent`、`tests` 和 `executor` 等 Python/旧执行器代码。本次检查以当前 README 和项目约定指定的 TypeScript 实现为范围，`pnpm test` 不覆盖这些独立测试集；不能据此推断其当前状态或已接入新运行时。

## 当前阶段

近期阶段目标已明确为“完成基本操作，并实现长程规划”。[P0–P4 开发计划](docs/basic-operations-long-horizon-plan.md) 的配方基础、基本操作网关/观测引用、持续目标循环与持久恢复均已实现；2026-11-25 已在 1.21.1 完成当前动作、查询、模型操作、技能/调度与桩模型 Agent 的全量实机探针，2026-11-26 已批准 sim-v2-16 并完成真实 DeepSeek 14/14 基础场景回归。P3/P4 的真实 LLM 长任务成功率、更多玩法、JEI 桥接与百科查询仍未完成。近期验收版本为 1.21.1。

## 2026-11-01 完整动作开放（最新基线）

- 44 种原生动作现已全部提供模型操作定义，不再局限首批 12 种。定义复用原生参数 Schema 并将坐标/实体/物品/报价转换为观测引用；`operationCatalog` 列出全部动作的可用状态与原因，`availableOperations` 按版本和能力过滤。默认 1.21.1 可调用 41 种，三种酿造槽位仅适配 1.21.6；1.21.6 可调用 43 种，下乘保留已知限制。可调用不表示已实机验收或前置条件满足。
- 新增 `operation_schema` 按需查询精确参数，新增 `observe_inventory` 分页返回物品与空槽引用。当前 **45 种底层动作（含网关）、11 种只读查询、44 种模型操作**。`pnpm schema` 生成三个 JSON Schema 和 [完整参数/版本目录](docs/operation-catalog.md)，避免维护脱节。
- 参数 Schema 按输入语义生成，带默认值字段可省略，craft 数量/次数二选一的规则同时导出到机器可读 Schema；参数查询与生成文件共用转换逻辑。
- 物品/报价引用每 Bot 最多 512 个、30 秒有效，保留指纹和 GUI 槽位在程序端；数量/属性/位置变化、过期或作用域错误会拒绝。交易检查返回 offerRef，酿造检查返回 itemRef，后续仍由原生代码重新校验；动作结果脱敏并保留可用的结构化引用，防止反馈截断后无法继续操作。
- 新开放动作仍走同一执行器并保持原生取消/清理、玩家攻击保护、聊天过滤和工作站窗口校验。修正网关持续动作的默认超时计算，并让包装后的维度条件等待保留原有跨维度语义。模型提示词同步允许调用目录中的交易/附魔等操作。
- 最新自动检查 **251 项通过，0 失败、0 跳过**（新增 7 项）；覆盖全部 44 种动作到原生参数的绑定、物品移动与失效引用、报价作用域/脱敏/反馈、移动清理和聊天过滤、跨维度等待、全目录上下文预算与模型 Schema 查询。
- 本轮没有新增实机或真实模型验证；上一轮的协议告警与空候选问题仍未定位，不能把接口全量开放写成玩法全部可用。每批 4 操作、成功后不自动无限续跑等 P3 边界不变。

## 2026-11-01 P2 操作网关与引用（此前 244 项基线）

- 新增 `operate` 动作和 `observe_targets` 查询，当前 **45 个动作、9 种查询**。12 种基本操作覆盖导航、看向、挖掘、放置、装备/卸装、指定配方合成、容器与熔炉；拾取复用现有组合技能。只对 1.21.1 开放网关；模型能力目录还受运行时 capabilities 约束。
- `TargetRegistry` 在每个 Bot 内保存最多 256 个、30 秒有效的公开观测引用；模型只收到短期 ref、名称、类别、位置与时间戳。执行时在原有租约内复查范围、维度、版本、身份/方块状态，放置还复查完整支撑与实体占据。死亡、出生、维度切换和释放会清空引用。
- 模型可提交 `kind:operations`，每批最多 4 个操作；owner、版本、能力、任务占用、显式替换和重复失败规则在程序端校验。全部写操作通过原有调度/控制/执行器，没有第二条 Bot 写通道；停止后不开始后续操作，未结束的原生操作继续持有租约。
- 放置要求先装备明确指定的同名方块，成功后复查实际方块；装备/卸装复查实际槽位。放置后需重新查询 block 引用再使用工作台，不能预先引用尚不存在的目标。反馈保留基本操作的真实材料变化，不把 API 完成直接当作完整长目标成功。
- 最新检查：`pnpm test` **244 项通过，0 失败、0 跳过**，新增 9 项操作/引用回归。模拟木镐流程经过模型查询、调度器、网关、底层操作及最终背包/手持验收；两个批次由测试驱动器显式请求，不是 P3 自动续跑。
- 只读实机探针：普通执行环境首次连接 EACCES；放开环境限制后真实客户端出生并报告 1.21.1，但记录到 1 次协议解码跳包告警，查询返回 0 个可复查候选。探针最终为未通过，**不是引用实机验收或完整写任务验证**。根因尚未定位，不能认定为空候选一定是协议告警造成。未调用真实模型，也未执行游戏写任务。复现脚本为 `scripts/probe-basic-operations.mjs`，脱敏结果在忽略目录 `logs/basic-operations-probe.json`。
- 参数、错误码、生成 Schema 和边界见 [基本操作与观测引用](docs/basic-operations.md)。下一步先排查真实协议/观测与基本操作可靠性，再推进 P3 持续目标循环；P2 整阶段仍不标记完成。

## 2026-11-01 首轮基础改造（此前 235 项基线）

- `src/recipes.ts` 提供独立于库存/设施的 `RecipeProvider` 契约、本地原版合成数据源、稳定内容引用和整批材料评估；`src/requirements.ts` 提供有界需求展开，处理替代配方、共享库存、批次余量、工作台复用、转换环和搜索预算。没有隐藏游戏写操作，不保证全局最优。
- 新增 `recipe_lookup` / `recipe_evaluate` / `requirements_expand` 三个只读查询，保留旧 `recipes` 的当前可制作语义。当前为 **44 个动作、8 种查询**。新增接口与限制见 [配方知识与精确制作](docs/recipe-knowledge.md)。
- 统一决策入口可返回 `kind:query`，同一决策内最多 3 次知识查询/4 次模型调用，共享默认 12 秒与 12KB 上下文预算。查询结果结构化回传，拒绝超大页面并防止重复查询；该循环尚不等于持续目标滚动规划。
- `craft` / `craft_output` / `craft_item` 支持可选 `recipeRef`。指定后校验当前版本/内容并执行同一配方，不静默选择第一条；未指定时保持兼容行为。两种底层制作动作共用整批材料预检与合成后背包对账实现，失败证据可穿过动态技能与控制器。
- 已安装 Mineflayer 4.39.0 的 `_syncWindow` 可用时，制作后做一次玩家背包同步，再验收完整批次增量；取消后不启动后续操作，在途原生操作结束前不释放租约。此内部接口依赖与真实合成时序仍需实机验证，没有自动重试或固定睡眠。
- 最新 `pnpm test`：**235 项通过，0 失败、0 跳过**，较此前新增 17 项。覆盖真实 1.21.1 本地配方数据、替代材料和多工具共享预算、循环/预算/取消、引用失效与整批预检、对账和部分效果、模型查询预算，以及模型→查询→调度→技能→动作→背包验收的模拟链路。下方 218 项及 5 查询的叙述属于此前基线。
- 本轮没有连接服务器或调用真实模型。截图中的真实合成故障仍待复测，P0 不标为完成；熔炼/燃料、采集条件、返还容器与服务器自定义规则尚未纳入递归服务。持续目标规划、长程任务持久化和七个技能实机验收仍未完成。

## 此前闭环与技能基线

**玩家命令→交互→brain→调度器→控制器→底层动作的最小闭环已经打通；新的有界决策循环（观察→选技能/计划→程序校验→执行→验收反馈→有界跟进）已实现并通过模拟测试；DeepSeek LLM 已接入旧版规划/回复，小模型意图分类冒烟已通过；首批七个动态技能已实现并通过模拟测试；统一决策提示词已在真实服务器上做过少量初步现场观察，但尚未完成技能逐项实机验收、系统性的提示词评测、持久化恢复或真实服务器任务集成。**

当前成果是供上层复用的 TypeScript 动作库，以及可替换账本、聊天网关、小模型意图路由、可选 LLM brain、通用技能运行器、首批七个动态技能和统一决策循环。它超过了“只完成底层动作设计”，但七个技能仍没有完整实机验收，不能说“底层已经全部完成”或“Minecraft 伙伴 Agent 已经完成”。

## 伙伴大脑决策循环（本轮）

- 新增输入契约 `BrainContextV1` / `ObservationSummaryV1` / `SkillCardV1` / `RunFeedbackV1`（`src/brain-contract.ts`）。发给模型的上下文只含玩家名、聊天、最近对话、目标文本、任务摘要、脱敏观测和技能卡；不含 API 密钥、NBT、物品指纹、实体 UUID、槽位、文件路径或隐藏数据。
- 新增 `src/brain-context.ts`：聚合背包、实体距离和装备，生成技能卡（去除 `$schema`、补默认值、按版本/能力标记可用性），对会话、任务、反馈分级截断，并在 12KB 字节预算内优先丢弃 notes/描述/低优先级列表。
- 新增 `src/brain-decision.ts`：严格单对象 JSON 解析、zod 决定 schema、拒绝码与确定性回复、`DecisionValidator`。校验技能是否已注册/可用、参数 schema、幂等声明、坐标/容器/工作台/玩家名 grounding、任务占用、重复失败和 owner 权限。技能和计划校验通过后直接生成任务并自动开始，没有“回复确认”环节；模型无法用 `skill`/`plan` 跳过校验。模型还可以在玩家明确要求结束当前任务时返回 `control.cancel`，或在明确要求改做别的事时于新技能/计划上设置 `replaceCurrent`；两者都只对 owner 和自己的活动任务生效，并由程序执行停止/提交。
- `CompanionBrain` 实现 `DecisionPort.decide()`，使用统一 `DECISION_SYSTEM_PROMPT`（`src/brain-decision.ts`）；旧 `BrainPort.handle()` 保留。`src/runtime.ts` 只有在配置了推理模型（`plannerLlm ?? llm`）时才启用决策循环，否则保留原有小模型路由，避免改变既有部署。
- 新增 `src/brain-feedback.ts`：从控制器结果构建 `RunFeedbackV1`，只有“任务完成 + 所有步骤 ok + 最后一步 `step_verified` + 至少一项可观察变化（背包/容器/位置）”才标记 `verified`。`follow_player` 仅观测到跟随时长，不算世界变化；程序先发确定性反馈文本，模型只能补充。
- 新增 `src/goals.ts`：单一活动目标、默认 4 步/120 秒预算、最多 2 次重规划、最多 6 个决策回合；同一 skill+参数+错误码失败两次后阻断原样重试。目标完成/失败/取消后关闭；取消不自动恢复。
- `InteractionService` 保留 stop/pause/resume/cancel 本地快路径。其余消息进入决策循环：新一轮玩家消息会中止在途决策并丢弃迟到结果；成功的新决定替换旧的澄清状态；有任务占用时不会保存待执行任务；任务结束后只允许一次 `run_finished` 跟进；完成的目标不能静默开启新任务。内置技能/计划不再产生待确认状态；`InteractionService` 仍保留 confirm 分支，供外部/测试端口显式返回 `confirmation` 时使用。
- 决策循环可以控制调度器：`control.cancel` 取消当前任务；`replaceCurrent` 在提交新任务前取消本会话的旧任务，并清空目标预算。未带 `replaceCurrent` 的 `skill`/`plan` 仍返回 `TASK_OCCUPIED`。旧任务迟到结算时若已被新任务取代，不再改写新目标的反馈或摘要。
- `currentTask` 只包含 `queued` / `running` / `paused` / `cancelling`；`completed` / `failed` / `cancelled` / `blocked` 是终态，不再阻塞新目标，也不会作为 `currentTask` 发给模型。最近结束的任务通过 `lastRun` 保留摘要。
- 自动测试覆盖上下文脱敏与截断、技能卡、反馈事实、目标生命周期、决定解析/校验/grounding/自动开始/权限/占用/重复失败、模型取消/替换、端到端决策循环、停止中止、待澄清清理、任务占用、终态任务不阻塞新目标和新消息抑制旧跟进。此前移除 1 项确认工具测试，新增 2 项自动选树种、1 项采集摘要树种、2 项终态任务和 4 项模型控制调度器测试；最近又新增 1 项树冠查询预算测试、1 项下落掉落物重试测试、1 项导航到达节点一致回归测试和 2 项不可达树切换测试，当前全部 **218 项**测试通过。真实服务器只有少量初步现场观察，未按验收手册完整执行。

### 实机初步观察（不是验收结果）

在用户的真实 Java 1.21.1 + DeepSeek 会话中观察到：

- 说“砍树”时，模型返回澄清，询问数量和树种；程序没有创建任务，世界和背包没有变化。说明澄清路径能工作，但也暴露了对简单请求过度澄清。
- 回答“10 个，可以”后，模型选择了 `oak_log`；旧版本由程序生成“回复确认开始”的二次确认，确认后技能因附近没有“带树叶的橡树”而失败，摘要为 `附近没有观测到带 oak_leaves 的 oak_log`。
- 拾取任务以 `blocked` 结束后，连续“砍树”都被 `当前还有任务在运行` 拒绝；当时“结束”不是调度器控制命令，只是模型回复，调度器里的 `blocked` 记录仍然存在。根因是程序把终态 `blocked` 当成活动任务。
- 据此本轮调整：`gather_wood` 未指定树种时自动选择附近可采集的受支持树种；技能/计划校验通过后直接开始，移除二次确认；澄清只保留在缺少会实质改变结果的信息（箱子/机器方块/坐标/目标玩家等）时；终态任务不再阻塞新目标，也不再作为 `currentTask` 发给模型。玩家用“结束”等非本地关键词要求停止时，模型可以返回 `control.cancel`；明确要求改做别的事时，可用 `replaceCurrent` 停止旧任务并开始新目标。
- 再次实测“砍 10 个云杉原木”时，技能挖掉了一个方块，但摘要为 `获得 0/10 个云杉原木（方块已挖掘，但没有观测到原木进入背包）`，背包里只有 1 个云杉原木，附近 2 格处还有一个掉落物；用户同时观察到技能只扫描到两格高的树干。根因是 `find_blocks` 把原木和树叶放在同一次查询里按最近距离截断到 128 个，树冠占满名额，底部原木之外的树干没有进入候选；另外掉落物可能仍在下落，第一次接近会失败。
- 据此本轮调整：原木和树叶分开查询并按名称过滤；选定树后按横向范围整棵采集，接近时使用机器人当前高度而不是直接寻路到高处原木；掉落物接近失败后等待重试，单个方块拾取未确认先继续，连续两次失败才结束为 `PICKUP_UNCONFIRMED`；提示词要求模型若要继续处理，必须返回具体 skill 或 plan，不能只说“我先去捡一下”。
- 再次实测时，技能自动选择云杉并开始采集 6 个，但导航以 `GOAL_NOT_REACHED` 结束；模型据此回复“附近没有带树叶的云杉”，背包仍是 4 个。现场画面显示机器人就在一棵已部分采集的巨大云杉下，上层树干已进入候选（扫描修复生效），剩余树干较高。已发现两处问题：一是导航后置检查只比较脚部取整节点，而 pathfinder 完成路径时也接受该节点上方一格（用于雪层、台阶等非完整方块），雪地场景可能把已经到达的导航误判为未到——这是从 pathfinder 源码确认的判据差异，尚未在实机复现；二是一棵树接近失败会直接终止整个采集，没有尝试同树种的其他树，这一点已在模拟测试中复现。
- 据此再次调整：导航终点同时接受脚部取整节点和其上方一格，与 pathfinder 的完成判据保持一致；采集的接近位置对 y 取整，满足动作参数的整数要求；接近或挖掘失败只跳过当前这棵树，继续尝试同树种的其他树，最多跳过 6 棵，全部不可达时返回 `NO_REACHABLE_TARGET` 而不是 `NO_ELIGIBLE_TREE`；提示词要求模型按 `error.code` 描述失败，不得把 `GOAL_NOT_REACHED` / `OUT_OF_REACH` 说成附近没有资源。巨大云杉被挖掉下半截后可能留下悬空树干，超出交互距离且技能不搭柱，这部分仍会如实失败。
- 以上是现场观察，不是按 [实机测试手册](docs/live-test.md) 记录的验收；新行为仍需重测，七个技能的实机状态仍是 `not_run`。

## 本轮技能库改造

- 新增 `SkillRegistry` / `SkillRunner` / `SkillContext`，`ActionController` 通过注册表执行动态技能；契约和运行器在 `src/skill-runtime.ts`，首批实现集中在 `src/builtin-skills.ts`。
- 技能只能使用控制器提供的 `query` / `execute` 端口，不能直接持有 Mineflayer，也不能绕过单一动作租约；运行器不排队、不重试、不选目标。
- 首批七个动态技能：`find_resource`、`navigate_to`、`collect_drops`、`gather_wood`、`craft_item`、`store_items`、`deliver_to_player`。每个技能都执行观察—动作—结果复查，成功条件是可观察结果而不是动作 Promise 完成。
- `gather_wood`：支持八种原木。原木查询和树叶查询分开执行，避免树冠占满最近方块名额而只看到底部树干；选定树后按树冠横向范围整棵采集，优先接近地面高度而不是直接寻路到高处原木；每挖一个方块等待并重试附近掉落物，单次拾取未确认不会立刻终止，连续两次失败才报告 `PICKUP_UNCONFIRMED`。接近或挖掘失败时只跳过当前树并尝试同树种的其他树（最多 6 棵），没有可接近/可挖掘目标时返回 `NO_REACHABLE_TARGET`。成功按背包增量验收，未指定 `woodType` 时在八种受支持原木中自动选择候选最多的一种（同数量时取更近的）并在本次运行内固定；显式指定的树种缺失时如实失败，不静默替换。不搭柱、不攀爬，过高的树干或被挖掉下半截的悬空树干可能仍不可达。
- `navigate_to`：结束时重新读取位置并核对距离；`collect_drops`：接近最近掉落物并按背包增量验收，单个不可达目标可跳过。
- `craft_item`：检查材料和工作台，按与底层动作一致的 `recipes[0]` 计算批次，制作后核对产物增量；`store_items`：前后核对容器与背包两侧数量。
- `deliver_to_player`：接近玩家并丢出物品，按背包减少量验收，输出明确标记 `receipt: 'unverified'`，不能证明对方已拾取。
- 七个技能都已登记到 `SkillCatalog`，小模型意图路由和规划器可选择；`navigate_to` / `store_items` / `craft_item.table` 的坐标和 `deliver_to_player.player` 必须出现在玩家消息或计划目标中，不能凭空生成。
- 新增 28 项技能库测试和 2 项意图 grounding 测试，覆盖七个技能的正常完成、受阻（位置不可见、无掉落物、材料不足、无工作台、玩家不可见等）、取消/中断和配方选择一致性；采集测试另有 10 项，含自动选树种、显式树种缺失不回退、树冠不挤占原木查询预算、下落掉落物重试、跳过不可达树继续采集、无可达目标原因和取消后不挖掘。底层动作测试新增 1 项导航到达节点一致回归。技能成功条件仍是模拟观测，尚未做实机验收。

## 交互与规划

- 配置了推理模型时，非安全消息进入统一决策循环（`DecisionPort`）；未配置时保留小模型意图路由。两种模式都只把 `stop` / `pause` / `resume` / `cancel` 作为本地快路径；决策模型另外可以提出 `control.cancel` 或带 `replaceCurrent` 的新目标。
- 决策循环的提示词要求 `reply` / `clarify` / `skill` / `plan` / `control`；为兼容旧端口，schema 仍解析 `confirm` / `reject`，但内置技能和计划不再生成确认。所有输出必须先经过 `DecisionValidator` 才能到达调度器。非法的 JSON、未知技能、错误参数、无依据坐标/玩家、超预算计划、无活动任务的取消、未声明替换的占用任务和重复失败都返回确定性回复，不会执行。
- 模型超时、失败或输出无效时直接澄清，不再回退关键词规则。
- `navigate_to` / `store_items` / `craft_item.table` 的坐标和 `deliver_to_player.player` 必须来自玩家消息或计划目标；背包分类由模型返回 `filter`（food/tools/blocks/armor/weapons/all），服务端只按物品元数据过滤。
- 规划器只输出技能图，校验依赖、条件和预算；停止会中止规划请求并丢弃过期结果；多步计划校验通过后直接开始，不再等待确认。
- 对话和规划模型可分别通过 `LLM_FAST_MODEL`、`LLM_PLANNER_MODEL` 选择。

## 模块状态

| 模块 | 当前状态 | 代码或材料 | 尚缺什么 |
|---|---|---|---|
| 整体架构 | 初步分层设计 | [架构分析](docs/cocraftbench-analysis.md) | 跨层接口、运行时装配与端到端验证 |
| Mineflayer 控制适配 | 已实现；1.21.1 全量原生探针通过 | src/actions.ts、src/extensions.ts | 1.21.6 酿造玩法、新输入包下乘、船路线位移/安全落地、协议告警与更多机制 |
| 动作参数契约 | 已实现并导出 | src/schema.ts、docs/*.schema.json | 随实测修正，不代表完整 CoCraftBench 契约兼容 |
| 单动作执行控制 | 已实现并有模拟测试 | src/executor.ts、src/control.ts | 真实网络延迟/断线/窗口清理验证 |
| 任务步骤控制器 | 支持动作序列及注册表动态技能 | src/controller.ts、src/skill-runtime.ts、src/builtin-skills.ts | 更多技能、实机验证 |
| 观测与局部验证 | 原型已实现 | src/observation.ts | 更多组件语义、可靠目标引用和任务特定验证 |
| 组合技能库 | 跟随、靠近、背包查询及十个动态/有界技能均已在 1.21.1 固定场景实机通过 | src/skills.ts、src/skill-runtime.ts、src/builtin-skills.ts、src/companion-skills.ts | 熔炼、耕种、建造、战斗、通用 gather_block、背包满/耐久/权限与真实模型选择 |
| 任务调度器 | 最小内存实现并有模拟测试，保留有界步骤结果供反馈使用 | src/scheduler.ts | 持久账本、真实世界对账、实机验证 |
| 伙伴大脑 | 统一决策循环（DeepSeek 等推理模型）+ 旧规则/LLM 兼容路径；sim-v2-16 已完成真实模型 14/14 基础场景回归 | src/agent-loop.ts、src/agent-brain.ts、src/agent-prompts.ts、src/llm.ts | 系统提示词评测、长程目标、记忆接入、稳定真实任务验收 |
| 目标与结果反馈 | 单活动目标、预算、重规划上限、重复失败阻断、确定性 `RunFeedback` | src/goals.ts、src/brain-feedback.ts | 跨任务记忆、恢复与对账、实机验收 |
| 玩家输入交互 | V2 决策循环为默认入口，仅安全控制走本地快路径；真实 DeepSeek 基础场景 14/14 通过 | src/interaction.ts、src/chat.ts、src/runtime.ts | 多玩家权限实测、指代与长对话验收、稳定成功率 |
| 持久记忆 | 未实现 | 无独立模块 | 玩家偏好、地标、共同经历与持久存储 |
| 世界与任务状态 | 任务状态机最小实现；世界模型未实现 | src/scheduler.ts、observe()/query() | 持续世界模型、历史事件、真实对账 |
| 即时反应 | 死亡/断线停止清理 + 生存反射（0 LLM）：真实溺水上浮、低生命后退、饥饿进食及 stop 失效保护均已实机通过；世界刺激独立于任务进程、cancel-aware 抢占保留单租约 | src/survival.ts、src/agent-loop.ts、src/actions.ts | 着火反射（缺 onFire 观测）、连续反射升级决策层、GoalArbiter 抢占/排队仲裁、威胁判断与定向逃离 |
| 节点画布 | SIM 内未接入 | 无适配模块 | 节点定义、参数绑定、执行状态、子流程运行 |
| CoCraftBench | 已完成静态需求映射 | docs/cocraftbench-* | 协议适配、测试世界、运行器、grader 和实机结果 |

## 已核实的数量与验证

- 当前为 **47 个动作 Schema 条目（含 operate）/46 种模型操作/14 种查询**；1.21.1 实机 coverage 无缺失。三种酿造操作只验证版本门拒绝。
- 最终实机五批共 **239/239 通过、0 失败、0 跳过**；逐行原始证据在 `logs/all-live/all-current/all-live.csv` 与 `all-live.jsonl`，汇总保留每次运行、coverage、协议告警与行号映射。
- `pnpm build`、**723 项自动测试** 与 `git diff --check` 通过；本轮未改动作 Schema 与系统提示词，`sim-v4-0` 提示词哈希保持不变。自动测试主要使用模拟 Bot、假 Transport/Controller/LLM；实机 Agent 探针使用确定性桩模型。另有 2026-11-26 树叶挡路固定场景实机通过，以及真实 DeepSeek + 本地 1.21.1 的 14 场景基础体验回归 14/14；几种验证不能互相替代。
- 十个技能及 task_graph、pause_resume、cancel、retry、deadline、dependency、stop 已实机通过；八项 Agent coverage（goal_acceptance、collected_at_least、pause_resume、stop、hunger_reflex、low_health_reflex、drowning_reflex、stop_invalidates_reflex）无缺失。
- 真实 LLM 的稳定完整长任务、1.21.6 酿造玩法、新输入包下乘、船实际路线位移和安全落地仍未验证；Mineflayer/protodef 的上游 `PartialReadError` 尚未修复。
- 静态映射包含 CoCraftBench 的 42 个工具契约和 100 个任务；本次全量探针不是 CoCraftBench 基准运行，不能据此声称 100 题通过或取得基准成功率。

## 四个容易混淆的边界

1. **ActionExecutor 不等于任务调度器。** 它只负责一次动作的互斥、超时、取消与释放控制权；没有持久队列、任务依赖和暂停恢复。
2. **ActionController 只执行一个步骤。** 它做前置/后置检查、单一租约、取消和回执；不排队、不重试、不选目标。busy、blocked、partial 都交回调度器。
3. **say 不等于玩家交互系统。** `InteractionService` 已有统一决策循环（配置推理模型时）或旧的小模型意图路由，以及聊天网关；模型只能提出受校验的决定，不能直接操作游戏。自然语言理解仍受技能目录限制，真实服务器多玩家权限、指代解析和长对话验收尚未完成。
4. **observe/verify 不等于世界模型或评测器。** 它们读取当前公开客户端状态、验证少量局部条件；不保存长期记忆、不判断全部任务成功，也不读取隐藏判分数据。

## 已知能力限制

- 1.21.1 旧输入分支已实测上下船关系，但新输入包分支的 dismount 仍返回 UNSUPPORTED；船实际路线位移与安全落地未验证。
- 酿造只实现 1.21.6 限定槽位读写，缺完整药水配方、组件语义与流程控制；1.21.1 全量探针只验证版本门拒绝。
- 当前依赖在登录时仍稳定产生两条 `SlotComponent → ArmorTrimMaterial` 非致命 `PartialReadError`；已能出生并完成探针，但不能视为协议零告警。
- 钓鱼原生 Promise 取消后可能继续占用租约，直到原生操作结束；必要时由上层重建连接。
- 特殊工作站、收纳袋、考古、快乐恶魂驾驶/吊运等尚未形成可验证的完整控制器。
- 缺 CoCraftBench 的完整请求/返回外壳、action_id 幂等账本、plan_revision、规范身份引用和所有证据字段。
- 调度器/控制器目前是内存实现：`MemoryTaskLedger` 只在进程内保存，重启会丢失；`ledger` 持久化和真实世界/背包对账尚未实现。
- 控制器执行 `Action[]` 或注册表中的动态技能步骤；十个技能已在固定场景实机通过，但自动重规划、技能间结果传递和真实模型选技能仍待验证。
- 十个动态/有界技能不检测背包满、工具耐久/工具选择、方块保护/领地权限；legacy `collect_drops` 无法按物品身份筛选掉落实体，V2 `collect_items` 按查询身份选择但仍不能证明服务器掉落归属；`deliver_to_player` 只能证明物品离开机器人背包，不能证明玩家拾取。`craft_item` 只使用当前材料满足的 `recipes[0]`，不递归制作中间产物。
- 决策循环只在配置推理模型时启用；未配置模型的部署继续走旧的小模型意图路由。默认预算为单目标、计划 4 步/120 秒、最多 2 次重规划、最多 6 个决策回合、决策超时 12 秒、上下文 12KB；这些参数尚未在真实模型上调优。
- 新决策提示词与输入契约有较完整的假 LLM 模拟测试，以及少量真实模型现场观察；模型是否稳定遵守“不过度澄清、不重复失败、不猜测世界、不伪造完成”等规则，仍需真实 DeepSeek 系统记录。模型回复本身仍可能措辞不准确，程序只保证不执行未校验的决定和确定性结果摘要。
- 反馈中的 `verified` 依赖客户端可观察变化，不代表服务器最终权威状态；`follow_player` 只观测跟随时长，因此不标记为已验证；`deliver_to_player` 只能证明物品离开背包。技能间没有输出传递，计划按顺序执行，不支持条件分支。
- 交互层在两种模式下都只让 stop/pause/resume/cancel 走本地快路径；模型超时/失败直接澄清，不再走关键词规则。背包分类由模型给出 filter，服务端仅按物品元数据过滤。自然语言指代、聊天历史持久化、真实多玩家权限实测仍未实现；会话、待澄清状态和目标状态只在内存中，重启丢失且不自动恢复。
- LLM 计划只能引用已注册技能，编译出的动作经过 `actionSchema` 校验；计划校验通过后直接执行，不再等待确认；长程目标、世界模型、失败归因和真实任务验收未实现。
- 单个动作成功可能只表示请求发出、局部状态变化或原生 Promise 结束，不等于任务成功。

## 本次文档整理

- 新增 [docs/live-test.md](docs/live-test.md)：真实 Java 1.21.1 + 真实 DeepSeek + 七个动态技能的端到端测试手册、判定口径和记录模板。**尚未按手册完整执行**；用户已做过一次非正式的现场观察（见上文），不改变任何技能或决策循环的 `not_run` 状态。
- 新增 `docs/prompt-review-draft.md` 的实施状态与代码映射；该文件保留为决策循环的设计/审阅记录，不再标注“待审阅”。
- README、docs/README.md、docs/ROADMAP.md 和 docs/skills.md 已同步决策循环、目标与反馈模块的现状。
- 动作/查询参数 schema 未变，因此未重新生成 JSON Schema；本轮没有修改底层动作行为。
- 本文件作为唯一的当前进度概览；历史分析保留其完成时的上下文。
