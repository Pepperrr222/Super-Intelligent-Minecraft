# SIM：面向开放世界沙盒的“LLM 决策—程序验收”具身智能体架构研究

**作者**：陈科旭、蔡廷烨、王德文  
**课程**：自然语言处理（NLP）期末课程论文  
**代码仓库**：Super-Intelligent-Minecraft（SIM · TypeScript / Mineflayer 4.39 / DeepSeek LLM / Minecraft Java 1.21.1）  
**日期**：2026 年 12 月

---

## 摘要

将大语言模型（Large Language Models, LLMs）部署于 Minecraft 等高自由度、20 TPS 连续演化的开放世界沙盒环境时，现有具身智能体普遍面临四项核心可靠性难题：（1）**幻觉完成**——模型自报“已采集/已合成/已建成”而游戏世界并未发生真实变化；（2）**并发控制失控**——导航、技能、生存避险与聊天并发驱动同一角色导致抢键冲突、取消失效与断点状态错乱；（3）**调用效率与认知过载**——逐动作调用大模型延迟高、成本昂贵，且冗余接口文档极易挤占有限上下文预算；（4）**即时安全与人机交互割裂**——面对落岩浆、溺水、落沙掩埋或强敌贴脸时无法等待大模型推理，且原始系统输出充斥调试术语、缺乏真实联机伙伴的交互体验。

针对上述问题，本文提出并完整实现了 **SIM（Super-Intelligent-Minecraft）**——一套面向开放世界沙盒的“**LLM 决策—程序验收**”具身智能体架构，并完成了从 **V2 可靠执行底座（`sim-v2-37`）** 向 **V3 持续认知四流架构（`sim-v3-1`）** 的演进。本文的核心工作与贡献包括：（1）设计 **L0–L3 快慢四层分层架构**，构建 48 种 Zod 强校验原子动作、16 项 0-LLM 有界固定技能与 16 种只读观测查询，并提出“原子动作 / 固定技能 / Worker 隔离沙箱自编程”**三档执行路由**；（2）建立 **L1–L4 四级证据分级与 16 类可执行 `checks` 程序重测门控**，辅以 **L0 唯一 `ActionExecutor` 互斥租约、写前持久化（WAL）与中断后先观测再对账（reconcile）机制**，从系统机制上杜绝模型幻觉自报与双控失控；（3）落地长程里程碑规划、基于中英双语单字/二元切片（unigram + bigram）与三维空间距离加权的**四维长期记忆**、三大底层专用引擎（安全寻路 / 1.21.1 冷却战斗 / 蓝图建筑）以及 **0-LLM 五级事件驱动生存反射弧**；（4）在 V3 阶段进一步引入**阶段化上下文投影（实现 87.52% 输入瘦身）**、**因果失败记忆与策略拦截器（`FailureMemory` + `StrategyGuard`）**、**确定性 Minecraft 1.21.1 生存知识引擎**、**PIANO 式并发非打断社交流**与 **发言事实门禁（`FactLedger`）**，并完成支持 `PERSONA.md` 热重载与自然平视/MC 连蹲礼仪的玩家向交互封装。

在严格区分“模拟测试 ≠ 真实服务器验证”的评测口径下，系统累计实现 84 个 TypeScript 核心模块（29,604 行源码）与 52 个测试套件（18,439 行测试代码），**597/597 项自动化模拟单测全部通过**。在真实原版 Minecraft Java 1.21.1 服务器上，完成 **287/287 项五阶段底层全量实机探针（0 失败、0 协议告警）**、**14/14 真实 DeepSeek 基础回归**、**4/4 深层地下与落沙脱困**、**5/5 门梯防误拆（100ms 生存监控）**、**7/7 活人感人设与对暗号 E2E**、**雪地水边清雪种麦 E2E（7 耕地 / 7 小麦）**以及 **V3 认知五场景实机验收 5/5 全通过（首轮输入由 119,452 B 降至 14,908 B，并发聊天 0 打断）**；三轮独立大模型模拟真实玩家 68 轮对抗压测总花费仅 7.37 元，定位并实机归零 20 余项真实世界独有故障。

**关键词**：大语言模型；具身智能体；程序级证据验收；快慢分层架构；上下文压缩；开放世界沙盒；Minecraft

---

## Abstract

Deploying Large Language Models (LLMs) as embodied agents in open-ended, continuous 20-TPS sandbox environments such as Minecraft exposes four fundamental reliability challenges: (1) **hallucinated completion**, where models claim success despite unchanged world states; (2) **concurrent control contention**, where navigation, skills, survival reflexes, and dialogue conflict over a single avatar without safe cancellation or recovery; (3) **decision latency and cognitive overload**, where step-by-step LLM control or bloated prompt schemas degrade reasoning while inflating API costs; and (4) **real-time safety and interaction gaps**, where lethal hazards cannot wait for LLM inference and raw system outputs break player immersion.

To address these challenges, we design and implement **SIM (Super-Intelligent-Minecraft)**, an **"LLM Decision–Programmatic Verification"** embodied agent architecture spanning from its V2 reliable execution kernel (`sim-v2-37`) to its V3 continuous four-stream cognitive architecture (`sim-v3-1`). Our primary contributions are: (1) a **four-layer fast/slow architecture (L0–L3)** comprising 48 Zod-validated atomic actions, 16 bounded 0-LLM skills, 16 read-only queries, and a **three-tier execution routing** mechanism (atomic proposals, bounded skills, and Worker-isolated self-programming sandbox); (2) a **four-level evidence hierarchy (L1–L4)** paired with **16 executable programmatic checks** and a **single-lease `ActionExecutor` with write-ahead persistence (WAL) and observation-first reconciliation** to systematically prevent hallucinated completions and dual-control conflicts; (3) **long-horizon milestone planning**, a **four-dimensional bilingual memory system** combining character unigram/bigram lexical matching with 3D spatial proximity, three specialized embodied engines (safe navigation, 1.21.1 cooldown combat, blueprint construction), and a **0-LLM five-tier event-driven survival reflex arc**; and (4) **V3 cognitive upgrades** featuring staged context projection (**87.52% input reduction**), causal `FailureMemory` with `StrategyGuard`, a deterministic MC 1.21.1 survival knowledge/affordance engine, a **PIANO-style concurrent non-interrupting social stream**, a `FactLedger` speech gate, and player-facing natural persona customization (`PERSONA.md` hot-reload and lifelike gaze/crouch etiquette).

Maintaining strict separation between simulated and real-server evidence, SIM encompasses 84 TypeScript modules (29,604 LOC) and passes **597/597 automated unit tests**. On real Vanilla Minecraft Java 1.21.1 servers, SIM achieves **287/287 five-stage live probes (0 failures, 0 protocol warnings)**, **14/14 real DeepSeek regression scenarios**, **4/4 deep-cave/falling-sand escapes**, **5/5 door/ladder non-destruction checks under 100ms reflex monitoring**, **7/7 lifelike persona/crouch-etiquette E2E tests**, live snow-biome farming (7 farmland / 7 wheat), and **5/5 V3 cognitive live scenarios** (14,908 B first-turn input, zero follow interruptions during concurrent chat). Three rounds of adversarial LLM-player playtesting (68 turns, 7.37 CNY total) further uncovered and closed 20+ real-world failures.

**Keywords**: Large Language Models; Embodied Agents; Programmatic Verification; Fast/Slow Layered Architecture; Context Compression; Open-World Sandbox; Minecraft

---

## 1 引言（Introduction）

近年来，大语言模型（LLM）在自然语言理解、工具调用与代码生成方面的突破，推动了开放世界具身智能体（Embodied Agents）的快速发展 [1–4]。Minecraft 具备离散体素与连续物理耦合、长程科技树依赖、突发环境威胁以及多玩家自然语言实时交互等典型特征，已成为检验 LLM 规划、工具接地（Grounding）与持续交互能力的理想试验床。

然而，在真实原版 Minecraft 联机服务器中落地可用的 AI 伙伴时，单纯将 LLM 与底层机器人 API（如 Mineflayer）拼接会迅速暴露出四个根本性障碍。本文围绕总研究问题——**“在开放世界沙盒中，如何让 LLM 智能体可靠地将自然语言意图转化为可控、可程序验收、低延迟且具自然交互体验的多步游戏行为？”**——明确界定以下四个子研究问题（Research Questions）：

- **RQ1（抑制幻觉完成）**：当 LLM 仅凭发包或接口返回便自报“已捡到 / 已合成 / 已交付 / 已建成”，而游戏世界状态并未真正改变时，如何通过程序级可执行验收条件、证据分级与发言事实门禁区分“口头完成”与“真实完成”？
- **RQ2（单租约可控执行）**：当寻路、采集/建筑技能、沙箱脚本、生存反射与玩家聊天并发作用于同一角色时，如何保证物理控制权互斥、多步异步动作随时可安全取消，且中断或重启后副作用可精确对账而不盲目重放？
- **RQ3（高效低成本与抗认知过载）**：逐动作调用 LLM 延迟高、成本大，而在上下文中堆砌完整工具 Schema 又会挤占有效工作记忆并诱发盲目重试；如何通过快慢分层、三档执行路由与阶段化上下文投影显著降低模型调用量与输入负载？
- **RQ4（零延迟即时安全与自然共玩体验）**：面对落岩浆、溺水、落沙窒息或苦力怕近身等致命险境，如何在 0 LLM 调用下毫秒级保命且不破坏主任务租约？同时，如何在不牺牲可靠性的前提下实现并发闲聊不打断干活、可自定义人设与自然肢体礼仪？

围绕上述四个问题，SIM 从底层至顶层严格贯彻三条**第一性原理**：
1. **LLM 是会幻觉的慢速顾问，绝不是电机控制器**——模型仅在关键决策与反思点介入，所有连续物理运动、高频多步技能与生存反射均由确定性程序执行；
2. **任务完成由程序重测证据验收，绝不由模型自夸**——一切结单与关键陈述均受客观观测账本约束；
3. **一切有界、可取消、可对账、严格区分模拟与实机**——绝不将模拟单元测试包装为真实服务器结论。

基于上述理念，本文的主要贡献可归纳为四个方面：
1. **提出并实现 L0–L3 快慢四层架构及 V3 持续认知四流升级**：完成 48 动作 / 16 技能 / 16 查询契约体系与三档执行路由；在 V3 中通过阶段化上下文投影将首轮总输入压缩 **87.52%**（`119,452 B → 14,908 B`），结合 `FailureMemory` 与 `StrategyGuard` 根除建造与导航盲目重试。
2. **建立程序级可信验收与单租约事务控制体系**：定义 L1–L4 四级证据阶梯、16 类可执行 `checks`、发言事实门禁（`FactLedger`），并在 L0 落地唯一 `ActionExecutor` 互斥租约、WAL 写前落盘与中断先观测再 `reconcile` 协议。
3. **补齐开放世界高阶认知与具身执行闭环**：系统实现长程里程碑规划、中英双语加空间距离加权的四维记忆、Worker 隔离沙箱自我编程、寻路/战斗/建筑三大引擎、0-LLM 五级事件驱动生存反射、PIANO 并发只读社交流及 `PERSONA.md` 活人感自然交互包装。
4. **构建分层实机评测与对抗压测证据链**：公开 597/597 模拟单测、287/287 原版 1.21.1 全量探针、六大专项真实 DeepSeek E2E 验收、V3 五场景实机验收及 68 轮对抗压测的完整量化与故障闭环记录。

---

## 2 相关工作（Related Work）

### 2.1 开放世界 Minecraft LLM 智能体
**Voyager** [1] 率先在 Minecraft 中展示了“自动课程 + 迭代代码生成 + 技能库沉淀”的开放式探索范式；**MineDojo** [2] 构建了大规模互联网知识库与基准任务套件；**GITM** [3] 利用文本知识库与层次目标分解攻克科技树长程任务；社区广泛使用的 **Mindcraft**（基于 Mineflayer [5] 及协作基准 MineCollab [6]）通过高层 `!` 命令列表与动态脚本执行支持多智能体联机对话。然而，上述系统普遍侧重“能力边界扩展”，在完成判定上仍高度依赖脚本返回或模型自判，普遍缺少**统一的单机器人互斥控制租约、取消后副作用对账、独立于 LLM 的全场景生存反射以及面向真实玩家的防幻觉发言门禁**。

### 2.2 推理—行动范式、代码执行与现代 Agent Harness
**ReAct** [4] 确立了“推理—行动—观测”交替闭环，**Reflexion** [7] 提出通过语言反思从失败中迭代纠偏，**CodeAct** [8] 验证了用可执行代码统一开放长尾动作空间的优越性。近期的生产级编程智能体（Agent Harness）工程实践进一步表明：盲目拆分多角色子模型往往引入严重的转述损耗与状态漂移，收敛为**单一决策主循环 + 强 Schema 工具契约 + 显式上下文压缩 + 沙箱执行**更具工程鲁棒性。SIM 深度吸收了这一范式（在 `sim-v2-9` 主动废除主控/执行多模型拆分，收敛为单决策模型），但与回合制文本/代码 Harness 不同，Minecraft 具有 **20 TPS 连续物理演化** 特性，因此 SIM 必须原生内建**单租约硬件总闸、0-LLM 抢占反射与中断后先观测再对账**。

### 2.3 分层反射控制、并发认知与评测基准
机器人学经典的 **Brooks 包容架构（Subsumption Architecture）** [9] 主张将低层确定性反射与高层慢速规划解耦，低层保命反射享有最高抢占优先级；近年的 **PIANO** [10] 架构则强调多并行认知流（如非阻塞社交流与行动执行流）以支持实时社会互动。在任务覆盖度方面，**CoCraftBench** [11] 总结了 42 项动作契约与 100 道多步合成协作任务，为 SIM 补齐底层原语提供了重要参考。表 1 系统对比了 SIM 与代表性工作的关键特性差异。

| 系统 / 范式 | 核心机制 | 程序级重测验收 | 单租约可取消对账 | 0-LLM 全场景反射 | 并发社交流 / 活人感 |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **Voyager (2023)** | 自动课程 + JS 技能库 | △ 依赖脚本自报 | ✕ 无统一租约 | ✕ 无独立反射 | ✕ 侧重单人探索 |
| **MineDojo (2022)** | 互联网知识 + 基准奖励 | ✓ 基准奖励信号 | ✕ 非实时伙伴 | ✕ 无 | ✕ 评测导向 |
| **GITM (2023)** | 文本知识 + 层次分解 | △ 规则辅助 | ✕ 无取消对账 | ✕ 无 | ✕ 无自然对话人设 |
| **Mindcraft (2024)** | Mineflayer + `!` 技能命令 + 动态代码 | △ 依赖技能/模型回报 | ✕ 无 WAL 对账 | △ 局部保护 | △ 支持聊天但耦合主循环 |
| **ReAct / Reflexion** | 推理-行动-语言反思 | ✕ 依赖模型判断 | ✕ 框架无关 | ✕ 无 | ✕ 通用文本范式 |
| **Brooks (1986)** | 分层包容反射控制 | — 机器人控制 | ✓ 层级仲裁 | ✓ 确定性反射 | — 非语言交互 |
| **SIM（本文 V2→V3）** | **快慢四层 + 持续认知四流 + 沙箱自编程** | **✓ L1–L4 四级证据 + 16 checks + FactLedger** | **✓ 单写者租约 + WAL + reconcile** | **✓ 五级事件驱动反射弧** | **✓ PIANO 并发社交 + PERSONA.md + MC 礼仪** |

---

## 3 系统总体架构与核心方法（System Architecture & Methodology）

### 3.1 总体架构：L0–L3 快慢四层与 V3 持续认知四流

SIM 以 **L0–L3 快慢四层**作为可靠执行骨干，并在 V3（`sim-v3-1`）中围绕“**持续认知四流 + 独占身体**”引入六大认知模块（`src/cognitive/`），整体数据流与控制流如图 1 所示。

```mermaid
flowchart TB
  P["玩家自然语言与游戏行为"] --> EB["事件与感知入口"]
  W["Minecraft 1.21.1 世界 (20 TPS)"] --> EB

  EB --> WM["WorldModel 流 · 0 LLM<br/>16×16 扇区探索 / 失败热点 / 共同注意力"]
  EB --> SR["L0/L1 生存反射弧 · 0 LLM<br/>五级事件驱动毫秒级保命抢占"]
  EB --> SS["PIANO 并发社交流 · 只读非打断<br/>闲聊 / 进度背包问答 / 轻记忆"]

  WM --> KG["确定性 MC 1.21.1 生存知识与可供性引擎"]
  WM --> FL["FactLedger 唯一事实账本 + 发言事实门禁"]

  SS -->|"读事实直答 (0 打断)"| CHAT["ChatTransport 自然人设出口"]
  SS -->|"任务/控制变更"| L2["L2 编排与仲裁层 (AgentLoop · GoalArbiter)<br/>WAL 落盘 · 断点对账 · 16 Checks 验收"]

  FL --> CP["Context Projector<br/>阶段化瘦身投影 (-87.52%)"]
  KG --> CP
  FM["FailureMemory & StrategyGuard<br/>结构化故障摘要 · 语义去重拦截"] --> CP

  CP --> L3["L3 唯一决策大脑 (sim-v3-1)<br/>thought / diagnosis / hypothesis → JSON"]
  L3 --> FM
  FM -->|"通过策略门禁"| L2

  L2 --> L1["L1 技能与自编程层 (内部 0 LLM)<br/>16 有界技能 + Worker 隔离沙箱"]
  L1 --> L0["L0 身体与三大引擎 (0 LLM)<br/>唯一 ActionExecutor 租约 · 48 动作 / 16 查询<br/>安全寻路 / 1.21.1 战斗 / 蓝图建筑 / 活人感"]
  SR --> L0
  L0 --> W
  L0 --> FL
  L0 --> FM
```

各核心层职责边界严格隔离：
- **L3（决策大脑，`AgentBrain`）**：全系统唯一的推理决策模型，负责理解自然语言、拆解可验收目标与长程里程碑、选择执行路由及生成自然回复。L3 **仅产出受 Zod Schema 严格校验的结构化 JSON**，严禁直接接触 Mineflayer 实例或修改世界状态；所有提示词变更必须经独立审阅并匹配本机 SHA-256 审批哈希（`.prompt-approval.local.json`）方可生效。
- **L2（编排与仲裁层，`AgentLoop`、`GoalArbiter`、`TaskScheduler`、`FileAgentStore`）**：全程 0-LLM 确定性运行，负责单写者主循环、多目标抢占/排队/修订（`preempt`/`queue`/`amend`）、执行预算与真进展自动续窗、写前持久化（WAL）、断点对账以及程序级 `checks` 重测。
- **L1（技能与自编程层，`companion-skills`、`companion-work-skills`、`script-sandbox`）**：将高频多步生存任务封装为 **16 项有界固定技能**（靠近、限时跟随、库存验收拾取、砍树含树冠清叶、挖矿、探索、合成、熔炼、存箱、取箱、交付、近战交战、蓝图施工、沙箱执行 `run_script` 与已学技能调用 `run_learned_skill` 等），内部全程 0 LLM，且未消耗动作额度自动退还；长尾新需求交由独立 Worker 隔离沙箱执行。
- **L0（身体、引擎与反射层，`MinecraftActions`、`ActionExecutor`、`navigation/`、`combat/`、`building/`、`SurvivalReflex`、`CompanionPresence`）**：在 Mineflayer 4.39 之上封装 **48 种 Zod 强校验原子动作**（移动视角 8、方块交互 10、合成仓储 11、交易/附魔/铁砧/酿造/钓鱼/载具等进阶玩法 11、战斗与物品 8）及 **16 种零副作用只读查询**（含统一短生命周期引用 `ref`、3D 局部网格 `inspect_local_grid`、建筑聚类 `scan_surroundings`、本地递归配方树 `crafting_options` 与容器记忆 `container_memory`）。所有写操作汇聚至 L0 唯一的 `ActionExecutor` 互斥租约。

### 3.2 三档执行路由与 V3 阶段化上下文投影（回应 RQ3）

为平衡执行效率、稳定性与开放泛化能力，L3 决策后按任务复杂度实施**三档执行路由**（注意：此处 Tier 1–3 为工具选型档位，与系统架构 L0–L3 正交）：
1. **Tier 1 · 原子动作批次（`propose`，落于 L0）**：面向 1–4 步精准短操作（开关门、插火把、单次交付、装备切换），执行前自动进行手持物品与容器窗口前置预检，缺失前置条件直接退回模型纠偏；
2. **Tier 2 · 16 项有界固定技能（`run_skill`，落于 L1）**：承担高频多步生存主力任务，将数十步寻路、清障、挖掘、拾取与双侧对账压缩为单次确定性调用，使“砍 10 个原木”或“清雪犁地种麦”仅需 2–3 次 LLM 决策；
3. **Tier 3 · Worker 隔离沙箱自编程（`run_script → saveAs`，落于 L1）**：兜底固定技能未覆盖的开放长尾需求（如雪地水边批量清雪开垦 `sim.farm()`、自定义礼仪互动），静态预检通过后在独立线程受控执行，验收通过可沉淀为可复用技能。

在上下文工程方面，V2 阶段率先实现了基于真实 UTF-8 字节预算（64 KB）的打包管线：永不静默裁切玩家原话、当前目标 `checks`、置顶小本本与人设，历史大块证据标记 `omitted + ID` 支持按需 `read_evidence` 回读，并在 12 KB 封顶前先压缩冗余 `batch` 镜像以保护沙箱日志。然而通过对 V2 线上诊断日志的剖析发现，每轮向 system prompt 注入 73.89 KB 完整 JSON Schema 与 17.46 KB 完整技能参数说明书导致首轮负载高达 ~119 KB（极限达 161 KB），迫使压缩器过早裁掉记忆与失败现场。为此，V3 新增 **`ContextProjector`（`src/cognitive/context-projector.ts`）**：
- 以紧凑契约说明替代全量内联 JSON Schema（本地 Zod 严格校验保持不变）；
- 按触发阶段（`player_message` vs. `goal_step`）动态投影精简 Action/Skill 卡片；
- 保护高认知价值字段（`factLedger`、`failureDigest`、`excludedStrategies`、`affordances`）在预算压缩时享有最高留存优先级；
- 在决策契约中引入轻量显式认知字段 `thought`、`diagnosis`、`hypothesis`，促使模型“先归因再换策略”。实测同一 1.21.1 快照下首轮总输入由 `119,452 B` 骤降至 **`14,908 B`（降幅 87.52%）**。

### 3.3 程序级证据验收、发言事实门禁与单租约事务控制（回应 RQ1 & RQ2）

#### 1）L1–L4 四级证据与 16 类程序 `checks`
SIM 将所有底层回执与任务状态严格划分为四个递进级别：
- **Level 1（请求发出 `request_sent`）**：仅证明客户端发包（如 `attack_sent`、`interaction_sent`），不可结单；
- **Level 2（客户端观测 `client_observed`）**：观测到方块状态变更、位移或背包增量（`client_block_changed`、`inventory_delta`）；
- **Level 3（API 完成 `api_completed`）**：底层 Mineflayer 接口或定时周期返回，不代表掉落物入包或业务意图达成；
- **Level 4（任务成功 `task_succeeded`）**：仅当程序重新观测世界并重跑全部绑定的可执行 `checks` 均为 `true` 且关联有效证据 ID 时方可结单。

系统内置 **16 类程序写死的验证器**（覆盖背包数量 `inventory_at_least`、按批次 ID 去重的持久采集增量账本 `collected_at_least`、合成/烧炼回执、要求背包减少与容器增加双侧一致的 `container_deposited_at_least`、蓝图逐格匹配 `blueprint_completed`、玩家距离与生命状态等）。模型在建目标时负责将自然语言绑定为结构化 `checks`（可验证需求缺失 `checks` 将被门控拒绝），而结单时严格执行**硬门控铁律：模型自报 `met` 绝不覆盖程序核验的 `false` 或 `unknown`**；同时自动识别“完成后告诉我”等纯口头汇报条款，避免混合目标在全部程序验收通过后仍被误卡在挂起态。

针对自由对话口头撒谎问题，V3 进一步引入 **`FactLedger` 与 `verifySpeechAgainstFacts`（`src/cognitive/fact-ledger.ts`）**：程序实时汇总不可篡改的当前背包、本目标真实增量、在途技能与最近失败动作，并在 `socialTurn`、`respond` 与 `finish` 出口对发言执行事实核验，拦截“未处于跟随却声称正在跟随”“操作失败却声称已放置/已合成/已交付”的幻觉回复。

#### 2）L0 单租约互斥、WAL 写前落盘与断点对账
所有会修改游戏状态的动作（导航、技能、沙箱脚本、生存反射、到达连蹲）均强制汇聚至 L0 唯一的 **`ActionExecutor`** 串行获取互斥租约，并发写请求直接返回 `BUSY`。多步异步操作在每次产生副作用前检查 `AbortSignal`，且严守**绝不提前释放仍在收尾中的原生操作租约**纪律——必须待停挖、降盾与清键彻底完成后再交还控制权。

在状态一致性上，L2 在提交写操作批次前先通过 `FileAgentStore` 实施**写前持久化（WAL，`pendingBatch`）**；若中途因取消、断线或重启中断，恢复后系统拒绝盲目重放有副作用的操作，而是强制进入只读观测阶段完成真实世界对账（`reconcile`）再继续推进。同时，只读查询与 `!停` / `!暂停` / `!人设` 走旁路控制通道，绕过动作锁确保长任务期间瞬时响应。

### 3.4 长程规划、四维双语记忆、因果反思与隔离沙箱自编程

#### 1）长程里程碑规划与真进展续窗
面向攀科技树与大型建筑等长程任务（`horizon="long"` / `"open_ended"`），L3 将目标拆解为 3–8 个带程序 `checks` 的依赖里程碑，并由 L2 维护最多 24 条关键坐标与进度事实的**置顶任务小本本（`notebook`）**（在上下文压缩与断线重启时免疫裁切）。当单轮额度耗尽时，仅当程序确证出现新里程碑完成、采集账本增长或存仓回执推进时才触发**真进展驱动自动续窗**（硬上限 10 次），杜绝死循环空转；背包空位 $\le 2$ 或工具耐久 $\le 15$ 时自动注入归仓/补工具维护里程碑；死亡保留目标上下文与死亡坐标便于恢复。

#### 2）四维双语长期记忆与空间动态召回
`CompanionMemory`（`src/companion-memory.ts`）按四类结构化持久化：**地标（Landmarks $\le 32$）**、**玩家偏好（Preferences $\le 32$）**、**避坑教训（Lessons $\le 48$，相似度 $\ge 0.7$ 自动去重合并并累计 `hitCount`）**与**共同经历（Episodes $\le 64$）**。为兼顾中文无空格特性与零外部模型延迟，检索采用**英文词干/下划线切分 + 中文单字（unigram）与双字滑动窗口（character bigram）**词法匹配，融合同维度三维空间近邻加权、时间衰减与触发频次动态召回 Top-$K$ 记忆切片：
$$\text{Score}(q, m) = w_{\text{lex}}\,\text{Sim}_{\text{bi}}(q, m) + w_{\text{geo}}\,\mathbb{I}[\text{dim}(m)=\text{dim}(p)]\cdot \frac{1}{1 + d(p, m)/D_0} + w_{\text{rec}}\,e^{-\Delta t/\tau} + w_{\text{freq}}\,\log(1 + \text{hit}(m))$$
其中 $d(p, m)$ 为机器人当前位置 $p$ 与地标 $m$ 的三维欧氏距离。安全边界上，玩家称呼偏好严格按玩家名隔离，记忆仅作为线索绝不冒充实时库存事实，且严禁将世界告示牌文本写入记忆以防间接提示注入。

#### 3）因果反思、策略拦截与持久世界模型（V3）
针对 V2 在复杂施工卡点连续盲目重试同一站位的痛点，V3 新增 **`FailureMemory` 与 `StrategyGuard`（`src/cognitive/failure-memory.ts`）**：每次失败由程序提取紧凑结构化 `FailureDigest`（失败阶段、错误码、起止坐标、位移、局部障碍与策略签名），彻底消除大批次被裁剪成 `{ omitted: true }` 引发的“证据黑洞”；`StrategyGuard` 忽略 `maxBlocks` 等表层参数微调，基于语义策略签名拦截无效重复动作并注入反事实纠偏指令，同时将进度细分为 `taskProgress` / `infoProgress` / `strategyProgress`。配套的 **`WorldModel`（`src/cognitive/world-model.ts`）** 持续维护 16×16 扇区探索与枯竭记录、空间失败热点（方块变化时自动失效）及授权玩家活动与视线（共同注意力），并与 **`mc-knowledge.ts`** 内置的 1.21.1 物品↔来源方块↔掉落生物确定性知识图谱（如 `sweet_berries → sweet_berry_bush`）协同输出 `<700 B` 实时生存可供性（`affordances`）。

#### 4）Worker 隔离沙箱自我编程
`run_script`（`src/script-sandbox.ts`）在独立 Worker 线程运行模型生成的 JavaScript 片段：执行前进行静态安全预检（检测漏 `await`、无 `await` 死循环与危险模式），执行中通过 RPC 经同一 `ActionExecutor` 租约调用完整 `sim.*` 原语库（含 32 格实体查寻 `sim.findPlayer`、防反跑精确朝向移动 `sim.moveToward`、清雪犁地播种 `sim.farm()` 等），支持硬超时强杀与异常现场自动抓取 3D 局部网格助模型自愈；验收通过后可经 `saveAs` 存入 `FileLearnedSkillStore`（带版本号、成功率统计、回滚点及深度 $\le 3$ 的组合调用）。

### 3.5 三大具身专用引擎与 0-LLM 生存反射弧（回应 RQ4）

SIM 将对 20 TPS 物理精度要求极高的三类高频难点下沉为 L0 确定性专用引擎：
- **安全寻路引擎（`src/navigation/`）**：内建六重防岩浆与禁盲挖入空洞策略；针对 MC 1.21.1 实现跳顶零延迟搭柱（`pillarUp`）与沙漠落沙阶梯清障；绕过 `mineflayer-pathfinder` 的 `useOne` 死锁，自动开启木/铜门、栅栏门与梯井活板门（绝不掀翻脚下桥面活板门），并读取打开门页的真实 `0.1875` 厚度 AABB 先侧移进净空中心再出门，根除偏心挂肩卡死。
- **1.21.1 精确冷却战斗引擎（`src/combat/`）**：自动换穿最优护甲、副手盾牌与高 DPS 武器，严格按剑/斧/三叉戟 1.21.1 攻速冷却挥刀，实现苦力怕拉距防爆、防误伤玩家横扫保护、残血撤退进食重返，退出或取消必定降盾清键。
- **多源蓝图建筑引擎（`src/building/`）**：支持解析 `.nbt` / `.schem` / `.litematic`、联网 `schemat.io` 检索及六类参数化/自由体素模板生成；实现自底向上分层断点续建、自动从记忆箱补料、失败站位黑名单与同层替代站位切换（V3 消除双倍全图 diff 扫描），绑定 `blueprint_completed` 程序完工验收。

针对 **RQ4**，`SurvivalReflex`（`src/survival.ts`）通过监听 `entityHurt`、`entitySpawn`、`health` 事件与 500ms 轮询实现**五级 0-LLM 确定性生存反射弧**（不消耗模型额度，可瞬时抢占 LLM 思考态）：
- **P0（溺水与致命环境）**：氧气 $\le 6$ 立即上浮（结合陆地干地确认抑制虚假缺氧）；落岩浆/着火寻 10 格内安全水源灭火；脚踩岩浆块/仙人掌/浆果丛即时跳离；
- **P1（真实实体窒息脱困）**：基于 `prismarine-block` 真实 `shapes` 严格校验不透明完整 $1\times 1\times 1$ 实体立方（如落沙/沙砾）后切铲/镐 250ms 急挖，彻底排除门、梯子、活板门、栅栏门防误拆；
- **P2（高危强敌与保命道具）**：$\le 8$ HP 自动副手切不死图腾、满饱食也急吃金苹果；遇苦力怕/Warden/Boss/3+ 群怪围攻立即疾跑脱离；
- **P3（举盾防箭与武装自卫）**：16 格远程威胁与 8 格来袭箭矢自动举盾；武装状态遇 1–2 普通敌对或护主（敌对威胁玩家）主动切入交战反击；
- **P4（战后回血与自动穿甲）**：安全受伤时进食触发自然回血，自动穿戴更高等级护甲与副手盾牌。  
当 30 秒滑动窗口内连续触发 3 次（或危急血量 2 次）反射时，自动生成 `SurvivalAlert` 升级通知 L3 决策层战略换区；死亡后自动清零告警。

### 3.6 PIANO 并发社交流与面向玩家的活人感封装

为使系统从工程实验品演进为真正可日常共玩的 Minecraft 伙伴，本文完成了两项人机交互升级：
1. **PIANO 式并发只读社交流（V3，`src/cognitive/social-stream.ts`）**：当伙伴处于长程施工、采集或限时跟随时，玩家随口闲聊或询问进度/背包/坐标，由轻量快速分类器（`classifyPlayerMessageFast`）与 `SocialResponder` 并发只读响应——直接读取 `FactLedger` 并以自然中文物品名回复（模型超时或拒收时确定性回落安全回复），**不触发 `epoch++` 与 `callAbort`、绝不打断正在执行的写动作**；仅当识别到明确任务变更、插队、停止或到达开干指令时才移交 L2 仲裁。
2. **自然对话、自定义 Markdown 人设与活人感肢体礼仪**：默认启用 `dialogueMode: 'natural'`，取消 `@玩家` 客服前缀与一切调试编号/错误码，出口经 `sanitizePlayerSpeech` 兜底净化；支持项目根目录 **`PERSONA.md`** Markdown 配置、游戏内 **`!人设`** 零重启实时切换（内置默认、佛系、活力、傲娇、骑士、**贾维斯 `jarvis`** 六套官方预设及自由描述）与 **`!人设 重载`** 热更新，并结合 `CompanionMemory` 自动提取玩家称呼与禁语偏好、随共同经历推进熟稔度（`new → familiar → close`）。动作层通过 `Navigator.attachNaturalGaze` 将 pathfinder 默认俯视地板（$\text{pitch}\approx -0.9$）修正为自然平视（$\text{pitch}=0.00$），叠加靠近眼神交流、到达连蹲 2 次礼仪及 `CompanionPresence` 空闲微动作与 MC 经典“2.5 秒连蹲对暗号回蹲”（任务到来 $<1\text{ ms}$ 让权）。

---

## 4 实验评测与实机验证（Experiments & Live Evaluation）

### 4.1 评测原则与实验环境
本文严格执行**“模拟测试 $\neq$ 真实服务器验证”**的学术口径，所有实验数据均标注运行载体（模拟 Bot vs. 原版服务器）与决策模型类型（确定性桩模型 vs. 真实 DeepSeek LLM）。实机实验运行于本机原版 **Minecraft Java 1.21.1** 官方服务端（Node.js 24 / TypeScript 5 / Mineflayer 4.39.0 / mineflayer-pathfinder 2.4.5），真实语言模型采用 `deepseek/deepseek-chat` API，并配套本地只读诊断台（`:4318`）与 JSONL 全链路事件账本留存原始证据。

### 4.2 系统演进规模与全量自动化回归
表 2 汇总了 SIM 从中期基线（2026-11-13 / 11-25）经期末 V2 完整版（2026-12-24）至 V3 认知升级版（2026-12-26）的量化演进指标。当前仓库包含 **84 个 TypeScript 源码模块（29,604 行）** 与 **52 个测试文件（18,439 行）**，全量自动化模拟单测达到 **597/597 通过（0 失败、0 跳过）**。

| 量化维度 | 中期基线（11-13 / 11-25） | 期末 V2 版（12-24） | 期末 V3 认知版（12-26） | 演进说明 |
| :--- | :---: | :---: | :---: | :--- |
| TypeScript 源码规模 | 基础底座 | 78 模块 / 25,957 行 | **84 模块 / 29,604 行** | 新增 `src/cognitive/` 六大认知模块 |
| 自动化模拟单测（`pnpm test`） | 388 PASS | 549 PASS | **597 / 597 PASS** | 覆盖全部内核、引擎、沙箱、人设与 V3 认知 |
| 原版 1.21.1 五阶段全量探针 | 239 PASS（2 协议告警） | **287 / 287 PASS（0 告警）** | **287 / 287（基线保持）** | 覆盖 48 动作 / 47 操作 / 16 查询 / 调度 / 反射 |
| 高阶技能 / 只读查询 | 3 技能 / 14 查询 | 16 技能 / 16 查询 | **16 技能 / 16 查询** | 全链路覆盖采集、制作、仓储、战斗、建筑、自编程 |
| 决策提示词契约版本 | `sim-v2-11` | `sim-v2-37` | **`sim-v3-1`** | 引入显式因果反思与紧凑阶段化契约 |
| 首轮决策总输入体积 | — | 119,452 B（静态基线） | **14,908 B（-87.52%）** | 系统提示词 `85,248 B → 8,992 / 10,821 B` |

### 4.3 原版 Minecraft 1.21.1 分层实机验收全景
表 3 汇总了在真实原版 Minecraft 1.21.1 服务器上完成的八大实机验证套件及关键量化观测结果，所有日志均落盘可复核。

| 实机验证套件 | 运行模型 | 实机通过情况 | 关键实测观测指标与证据 |
| :--- | :--- | :---: | :--- |
| **五阶段全量底层探针**（`probe-all-live`） | 真服 + 确定性桩 | **287 / 287 PASS** | 聚焦 8 + 原生动作/查询 130 + 网关 93 + 技能调度 41 + Agent/反射 15；**0 失败、0 协议告警** |
| **DeepSeek 14 场景回归**（`sim-v2-16`） | 真服 + 真实 DeepSeek | **14 / 14 PASS** | 问候、40 格跨区块导航、砍树、双侧存箱验收、歧义澄清全过 |
| **蓝图与建筑能力实机**（`probe-building-live`） | 真服 + 真实 DeepSeek | **4 / 4 PASS** | 23 格朝向/半砖/门 100% 属性匹配；84 格木屋自动补料断点续建；DeepSeek 现建 3×3 平台 |
| **深层地下与沙漠落沙脱困** | 真服 + 确定性引擎 | **4 / 4 PASS** | `y=47→66` 石洞（23.9s）、无垫脚密闭洞（27.9s）、沙漠 3 层落沙（13.0s）、真实掩埋急挖（`hp=20`） |
| **门/梯/活板门 + 100ms 反射防误拆** | 真服 + 实时生存监控 | **5 / 5 PASS** | 13 HP 持铁镐通关偏心木门/栅栏门/5 格梯子+活板门/活板门桥面，全部方块完好，**0 误触发** |
| **活人感 / 人设 / 对暗号 E2E** | 真服 + 真实 DeepSeek | **7 / 7 PASS** | 行走平视 `avgPitch=0.000`、到达对视连蹲 2 次、玩家连蹲自动回蹲 2 次、`!人设` 实时生效 |
| **雪地水边清雪种麦 E2E** | 真服 + 真实 DeepSeek | **通过（37s）** | `种地去 → 到了 → 这里` 中断跟随、清雪、犁出 **7 格 `farmland`** 并种下 **7 格 `wheat`**，`haoleiCount=0` |
| **V3 认知五场景实机验收**（`probe-v3-cognitive-live`） | 真服 + 真实 DeepSeek | **5 / 5 PASS（0 告警）** | 详见表 4；总耗时 1m22s，**87.52% 认知瘦身**、并发聊天 0 打断、饥饿觅食 0 幻觉块名、建造 0 盲重试 |

#### SIM V3 认知升级五场景实机细项（`sim-v3-1`）
为直接验证 V3 五大核心变革在真实原版 1.21.1 + 真实 `deepseek/deepseek-chat` 下的实效，我们专门在独立隔离测试服（端口 `25566`）执行了五组端到端实机探针（原始证据 `logs/v3-cognitive-live/2026-12-26T13-53-08-275Z/report.json`），结果如表 4 所示：

| 场景编号 | 验证目标 | 关键实测结果 |
| :--- | :--- | :--- |
| **S1 · 认知瘦身与事实问答** | 验证阶段化上下文投影与自然中文接地问答 | 1 次调用耗时 `5.16s`，首轮总输入 **`14,908 B`**（较旧基线缩减 **87.52%**）；准确报出 4 根橡木原木与 2 个面包，0 调试词泄露 |
| **S2 · PIANO 并发社交不打断** | 验证 `follow_player_for` 途中闲聊/问背包是否打断执行 | 并发秒回“我正在跟着你呢。背包里有：橡木原木×2、面包×1。”；在途跟随批次 **0 取消、0 打断**，`!停` 后干净释放租约 |
| **S3 · 确定性生存食物知识接地** | 验证空包饥饿状态下是否消除物品名/生物名幻觉调用 | 饥饿值 `food 8 → 12` 成功定位并采食甜浆果；**0 次 `UNKNOWN_BLOCK`、0 次 `hunt_animals` 幽灵调用、0 次 `LEARNED_SKILL_NOT_FOUND`** |
| **S4 · 建造恢复与零盲目重试** | 验证建造引擎站位黑名单与 `StrategyGuard` 效果 | 6 次调用 `13.60s` 实机铺完 $3\times 3$ 共 9 块橡木木板平台（库存 `64 → 55`）；**0 次 `NAV_NO_PROGRESS`** |
| **S5 · 诚实接地汇报与合成** | 验证 `FactLedger` 事实门禁与真实合成对账 | 3 次调用 `8.89s` 消耗 3 根原木合成 1 个工作台，准确汇报剩余 2 根原木与 1 个工作台；**0 虚假声称、0 调试词泄露** |

### 4.4 三轮真实玩家对抗压测与经典真服缺陷闭环
单元测试往往难以覆盖真实联机中的协议差异、物理碰撞与开放语言诱导。为此，我们编写了自动化对抗压测脚本（`scripts/playtest-player-chat.mjs`），用独立 DeepSeek LLM 扮演 OP4 真人玩家与运行中的 `SIMCompanion` 连续进行三轮 6 个完整剧情弧（`arc1`–`arc6`）、共计 **68 轮真实对话压测**，累计真实 API 费用仅 **7.37 元**（占 30 元预算的 **24.6%**，其中 Round 2A+2B 45 轮 5.16 元、Round 3 23 轮回归复测 2.21 元），诊断事件噪音下降 **65%**，结合真人进服实测共暴露并实机归零 **20 余项真实世界独有故障**。表 5 列举了四项最具代表性的真服故障闭环案例：

| 典型真服故障 | 实机观测频次（前 → 后） | 根因分析与工程闭环方案 |
| :--- | :---: | :--- |
| **MC 1.21.1 附魔挖掘崩溃**（`enchantments is not iterable`） | **104 → 0** | 1.21.1 新版物品组件格式与旧版附魔数组不兼容；引入幂等 `patchBotCompatibility` 归一化组件并清理挖掘残留监听器 |
| **开放门页 0.1875 挂肩卡死** | 反复 `NAV_NO_PROGRESS` → **0** | 打开的木门页仍占 `0.1875` 格碰撞厚度挂住角色肩膀；读取真实方块 `shapes` 先侧移进入净空中心（`0.62`/`0.38`）再直穿门洞 |
| **窒息反射误将门/梯子挖掉** | **3 → 0**（5/5 监控 0 误触发） | `prismarine-block` 将门/梯标为 `boundingBox='block'`；改为校验不透明完整 $1\times 1\times 1$ 实体立方并建立非窒息黑名单 |
| **跟随劫持种地 + 种子映射缺失** | 种地空口敷衍 → **7 耕地 / 7 小麦** | 30s 限时跟随未强制响应“到了/这里”且缺 `wheat_seeds→wheat` 映射；加入跟随到达中断守卫、顶面锄地等待与 `sim.farm()` |

### 4.5 诚实证据边界声明
遵循开题报告设定的严谨验证纪律，本文对未完全覆盖或受版本限制的边界作出如下明确声明：（1）五阶段 287/287 探针验证了真实服务器链路、协议与调度/反射机制，但其 Agent 环节采用确定性桩模型，真实 LLM 行为能力由 14 场景回归、专项 E2E、V3 五场景及 68 轮对抗压测另行实测；（2）三种酿造槽位动作（`brewing_*`）在 1.21.1 仅验证 `VERSION_MISMATCH` 安全拒绝，1.21.6 实机酿造与新载具下乘包尚未实测；`vehicle_control` 仅验证持续输入，不宣称路线位移；（3）单次或数次实机场景通过证明了机制有效性与闭环可行性，但不夸大为大规模开放地形下的统计稳定成功率。

---

## 5 讨论、局限性与未来工作（Discussion, Limitations & Future Work）

### 5.1 架构反思：为何自研实时具身 Harness 而非直接套用通用框架
LangGraph、AutoGen 等通用多智能体框架面向的是回合制文本或代码工作流，缺乏 20 TPS 物理世界所必需的**单机器人互斥租约、毫秒级 0-LLM 抢占反射与中断后先观测再对账**能力。SIM 的实践表明：吸收现代编程 Harness 的**“单主循环 + 强 Schema + 阶段化上下文瘦身 + 隔离沙箱执行”**精髓，同时针对实时具身物理世界重构 L0 租约、L1–L4 程序验收与 PIANO 并发社交流，是兼顾可靠性、响应速度与交互自然度的有效路径。

### 5.2 当前局限性与未来研究方向
1. **标准基准统计评测与系统消融**：目前已完成 CoCraftBench [11] 42 契约与 100 题动作对齐分析，下一步将完成其协议外壳映射并开展多次重复采样，量化给出“开/关程序验收”“开/关单租约”“开/关 0-LLM 反射”“开/关 V3 策略拦截器”的带置信区间消融对比数据。
2. **按需触发的轻量视觉反馈**：当前 SIM 采用纯结构化符号感知（`scan_surroundings` 空间聚类 + `inspect_local_grid` 3D 网格），精准且零延迟，但对自由建造的整体审美、门窗朝向违和感以及玩家的视觉指代（如“那边尖顶房子”）存在盲区；未来拟引入按需抓拍的轻量多模态视觉反馈，仅在建造验收与复杂地形排障时触发，继续保持日常高效率。
3. **多智能体自然语言协作**：依托当前单 Bot 清晰的单租约与事实账本边界，扩展多伙伴并发分工协作，探索角色间任务协商与共享世界模型同步。
4. **端侧小模型降本与版本补全**：探索轻量本地小模型承接 PIANO 日常闲聊与简单路由以进一步压缩延迟与 API 费用，并在 1.21.6 补齐酿造与新载具下乘实机验证。

---

## 6 结论（Conclusion）

本文围绕开放世界沙盒中大语言模型智能体的可靠性与可用性难题，设计并完整实现了 SIM——一套从底层可复用动作库演进至面向真实玩家的持续认知具身伙伴系统。通过 **L0–L3 快慢四层架构、三档执行路由与 V3 87.52% 阶段化认知瘦身（回应 RQ3）**、**L1–L4 四级证据分级、16 类程序 `checks` 与 `FactLedger` 发言门禁（回应 RQ1）**、**L0 单一 `ActionExecutor` 互斥租约、WAL 写前落盘与中断先观测再对账（回应 RQ2）**，以及 **0-LLM 五级事件驱动生存反射、PIANO 并发社交流与 `PERSONA.md` 活人感交互封装（回应 RQ4）**，SIM 在 597 项全量单测、287 项原版 1.21.1 全量实机探针、多轮真实 DeepSeek 端到端实测与 68 轮真实玩家对抗压测中验证了架构的工程可靠性与落地价值，为开放世界具身大语言模型智能体的系统设计与严格实机评测提供了可复现的工程范本。

---

## 参考文献（References）

[1] Wang G, Xie Y, Jiang Y, et al. Voyager: An Open-Ended Embodied Agent with Large Language Models[J]. *Transactions on Machine Learning Research (TMLR)*, 2024 (arXiv:2305.16291, 2023).  
[2] Fan L, Wang G, Jiang Y, et al. MineDojo: Building Open-Ended Embodied Agents with Internet-Scale Knowledge[C]// *Advances in Neural Information Processing Systems (NeurIPS)*, 2022, 35: 18343–18362.  
[3] Zhu X, Chen Y, Tian H, et al. Ghost in the Minecraft: Generally Capable Agents for Open-World Environments via Large Language Models with Text-Based Knowledge and Memory (GITM)[J]. *arXiv preprint arXiv:2305.17144*, 2023.  
[4] Yao S, Zhao J, Yu D, et al. ReAct: Synergizing Reasoning and Acting in Language Models[C]// *International Conference on Learning Representations (ICLR)*, 2023.  
[5] PrismarineJS. Mineflayer: Create Minecraft bots with a powerful, stable, and high-level JavaScript API[EB/OL]. GitHub, https://github.com/PrismarineJS/mineflayer, 2025.  
[6] White I, Nottingham K, Maniar A, et al. Collaborating Action by Action: A Multi-agent LLM Framework for Embodied Reasoning (Mindcraft / MineCollab)[J]. *arXiv preprint arXiv:2504.17950*, 2025.  
[7] Shinn N, Cassano F, Gopinath A, et al. Reflexion: Language Agents with Verbal Reinforcement Learning[C]// *Advances in Neural Information Processing Systems (NeurIPS)*, 2023, 36.  
[8] Wang X, Chen Y, Yuan L, et al. Executable Code Actions Elicit Better LLM Agents (CodeAct)[C]// *International Conference on Machine Learning (ICML)*, 2024.  
[9] Brooks R A. A Robust Layered Control System for a Mobile Robot[J]. *IEEE Journal on Robotics and Automation*, 1986, 2(1): 14–23.  
[10] Altera.AL, Ahn A, Becker N, et al. Project Sid: Many-agent Simulations Toward AI Civilization (PIANO Architecture)[J]. *arXiv preprint arXiv:2411.00114*, 2024.  
[11] CoCraftBench. A Benchmark for Multi-Step Crafting and Collaboration in Minecraft[EB/OL]. Reference Snapshot (commit `be20878`), 2025.
