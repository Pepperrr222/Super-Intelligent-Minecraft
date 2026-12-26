# 文档导航

当前版本为 **sim-v2-16**。本页只负责分流：当前事实看 [PROJECT_STATUS.md](../PROJECT_STATUS.md)，未来计划看 [ROADMAP.md](ROADMAP.md)，启动与调用看 [项目 README](../README.md)。

**2026-11-26 已批准 sim-v2-16 真实 DeepSeek 回归：** 本地 Minecraft 1.21.1 的 14 场景 **14/14 通过**，包括限时跟随验收、40 格已加载坐标导航、歧义箱子询问和显式指定箱子存入；显式存入由背包/容器双侧回执验收并完成目标。原始证据见 [report.json](../logs/real-llm-live/2026-11-26T11-30-00-036Z/report.json) 和 [scenarios.csv](../logs/real-llm-live/2026-11-26T11-30-00-036Z/scenarios.csv)。真实模型操作 76/76、技能/调度 30/30、441 项自动测试通过。历史 sim-v2-15 的 9/12 基线仍保留；单次通过不代表稳定长任务成功率，详见 [当前进度](../PROJECT_STATUS.md) 和 [实机手册](live-test.md)。

**2026-11-26 树叶挡路针对性实机：** `gather_wood` 在 7×7 橡树树冠挡住直达寻路时，改从树冠外接近并显式清理 8 块树叶，随后挖掘、拾取并使背包 `oak_log` 增加 1，结果 `ok`；原始证据见 [leaf-recovery-live.json](../logs/leaf-recovery-live.json)。通用寻路仍禁止自动挖掘，未调用真实 LLM。

**2026-11-25 全量实机：** Minecraft 1.21.1 固定脚本探针 **239/239 通过、0 失败、0 跳过**，覆盖原生动作/查询 110、模型操作 76、技能/调度 30、Agent/反射 15、聚焦 8。完整原始证据在 [CSV](../logs/all-live/all-current/all-live.csv) 和 [JSONL](../logs/all-live/all-current/all-live.jsonl)。未调用真实 LLM；酿造版本门、载具位移与安全落地、协议告警等边界见 [当前进度](../PROJECT_STATUS.md)。

## 先看什么

- 第一次使用：[项目 README](../README.md) → [运行诊断](diagnostics.md) → [动作目录](actions.md)。
- 判断当前能力：[当前进度](../PROJECT_STATUS.md) → [架构审阅](architecture-review.md) → [实现指导书](implementation-guide.md)。
- 开发新功能：[大脑架构](brain-architecture.md) → [控制与验收](controller-reliability.md) → [阶段执行](stage-execution.md) → [开发路线](ROADMAP.md)。
- 审阅提示词：[完整大脑提示词](brain-prompts-review.md)。提示词审阅与启用状态以用户批准为准。

## 当前 TypeScript 文档

### 架构与大脑

- [当前大脑架构](brain-architecture.md)：单模型持续决策、查询/动作批次、可选阶段与程序验收。
- [Agent V2 设计](agent-v2-design.md)：持续目标与有界决策的设计记录。
- [理想大脑设计](ideal-brain-design.md)：目标架构与分层边界。
- [架构审阅报告](architecture-review.md)：2026-11-20 的全库问题分级。
- [项目实现指导书](implementation-guide.md)：分层地图、改动流程与验证口径。
- [当前结构图](design/agent.d2)：总览及决策、执行、诊断三张细图。在仓库根目录执行 `d2 docs/design/agent.d2 dist/architecture/agent.svg` 渲染。

### 动作、操作与资源知识

- [完整动作目录](actions.md)：47 个动作 Schema 条目（含 operate）和 14 种查询。
- [基本操作与观测引用](basic-operations.md)：46 种模型操作、引用生命周期和能力边界。
- [模型操作完整目录](operation-catalog.md)：参数与 1.21.1/1.21.6 可用性，由 `pnpm schema` 生成。
- [配方知识与精确制作](recipe-knowledge.md)：理论配方查询、递归需求与制作对账。
- [资源知识](resource-knowledge.md)：配方摘要、材料检查和容器记忆。
- [基本操作与长程规划计划](basic-operations-long-horizon-plan.md)：P0–P4 计划与验收条件，未把计划标为完成。

### 技能、控制与执行

- [二级技能库](skills.md)：动态技能契约、失败码与验证状态。
- [伙伴技能与实机记录](companion-skills.md)：靠近、限时跟随、按库存验收拾取。
- [原木采集](gather-wood.md)：`gather_wood` 的流程、限制与证据边界。
- [控制与验收可靠性](controller-reliability.md)：目标验收、采集账本、取消和生存反射。
- [持续阶段执行](stage-execution.md)：方案节点、结果绑定、分支、中断和恢复。

### 运行、诊断与验证

- [Agent V2 运行说明](agent-v2.md)：启动方式和历史实验记录；当前默认入口以项目 README 为准。
- [运行诊断界面](diagnostics.md)：日志回放、链路查看和验证边界。
- [全链路实机测试手册](live-test.md)：真实服务器与真实模型的准备、14 场景基线和回归边界。
- [2026-11-08 端到端记录](e2e-2026-11-08.md)：对应当时工作区的历史实机记录。
- [CoCraftBench 分析](cocraftbench-analysis.md)与[100 题对照表](cocraftbench-tasks.md)：静态能力映射，不代表任务通过。

### 提示词审阅

- [完整大脑提示词](brain-prompts-review.md)：由 `pnpm prompts:export` 从运行注册表导出。
- [决策循环设计记录](prompt-review-draft.md)：输入契约、校验、反馈与目标上限的历史设计记录。

## 学术与展示材料

- [项目书](academic/项目书.md)：项目概述、技术路线和展示材料。
- [开题报告](academic/开题报告-SIM-Minecraft-AI伙伴.md)。
- [Paper 型开题报告](academic/开题报告-Paper型-SIM-Minecraft-AI伙伴.md)。
- [中期展示](academic/中期展示.html)。

## 历史归档

以下材料保留当时的上下文，不代表当前 TypeScript V2 的实现或验证状态：

- [早期能力扩展方案](archive/advanced.md)。
- [旧 Python 栈架构](archive/python/ARCHITECTURE.md)。
- [旧 Python 栈开发说明](archive/python/DEVELOPMENT.md)。
- [旧 Python 栈实施进度](archive/python/implementation/PROGRESS.md)。

## 生成文件

| 文件 | 用途 | 维护方式 |
|---|---|---|
| actions.schema.json | 动作参数定义 | 修改 `src/schema.ts` 后运行 `pnpm schema` |
| queries.schema.json | 只读查询参数定义 | 同上 |
| operations.schema.json | 46 种模型操作参数定义 | 同上 |
| stage-plan.schema.json | 阶段方案输入定义 | 同上 |
| companion-skills.schema.json | 伙伴技能输入定义 | 同上 |
| operation-catalog.md | 模型操作参数与版本状态表 | 同上，不手改 |
| cocraftbench-coverage.json | 42 个契约和 100 题的静态映射 | 修改分析脚本后运行 `pnpm analyze:benchmark` |
| cocraftbench-tasks.md | 逐题可读对照表 | 同上，不手改 |

JSON Schema 不表示物理机制已经可用，静态映射不表示任务通过。当前验证状态统一查阅 [PROJECT_STATUS.md](../PROJECT_STATUS.md)。

## 参考源码与复现

CoCraftBench 参考副本位于 `.reference/CoCraftBench`，固定提交为 `be208787b6d1831c8897e42a505319c04db5923b`。它不是 SIM 运行时依赖，不修改其中的任务和判据。

`pnpm build`、`pnpm test`、`pnpm start`、`pnpm schema` 不依赖该副本；重新生成 benchmark 映射需要它存在且提交一致。`.reference/` 被 Git 忽略，未来新克隆时需要另行取得该公开参考仓库的固定提交。参考版本变更后应先重新审查映射。
