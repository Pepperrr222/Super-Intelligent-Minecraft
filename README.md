# SIM · Super-Intelligent-Minecraft

> **面向开放世界沙盒的“LLM 决策—程序验收”具身智能体系统**  
> 自然语言处理（NLP）课程 Project 型大作业 ｜ 小组成员：**陈科旭、蔡廷烨、王德文**  
> TypeScript / Mineflayer 4.39 / DeepSeek LLM / NeoForge 1.21.1 `SIM-Bridge` / Minecraft Java 1.21.1

[![Tests](https://img.shields.io/badge/SIM%20Unit%20Tests-791%2F791%20PASS-brightgreen)](#四验证与实机评测总览)
[![Live Probes](https://img.shields.io/badge/Vanilla%201.21.1%20Probes-287%2F287%20(0%20Warn)-blue)](#四验证与实机评测总览)
[![Paper](https://img.shields.io/badge/Paper-ACL%20System%20Demo%20(PDF)-orange)](docs/academic/paper.pdf)
[![Minecraft](https://img.shields.io/badge/Minecraft-Java%201.21.1%20%2B%20NeoForge-success)](#五快速安装与运行)

---

## 一、评审导航（课程提交核心材料）

| 提交材料 | 仓库路径（点击直达） | 说明 |
| :--- | :--- | :--- |
| 📄 **ACL 系统演示论文（PDF）** | [docs/academic/paper.pdf](docs/academic/paper.pdf) | 统一 ACL 官方双栏格式（6 页完整版，含配图、实机数据、Limitations、参考文献与实机演示附录） |
| 📝 **ACL LaTeX 源码与配图** | [docs/academic/acl-paper/](docs/academic/acl-paper/) | Overleaf / XeLaTeX 可编译源码（`sim_acl_demo.tex`、`references.bib`、300-DPI 配图） |
| 📊 **课堂 5 分钟答辩 PPT** | [docs/academic/SIM-NLP期末答辩-5分钟MC版-9页定稿-思路版.pptx](docs/academic/SIM-NLP期末答辩-5分钟MC版-9页定稿-思路版.pptx) | 9 页精简少字 MC 主题答辩版（配套口播稿：[5分钟逐字稿](docs/academic/SIM-NLP期末答辩-5分钟逐字稿.md)） |
| 🔄 **答辩后改进说明** | [docs/academic/答辩后改进说明.md](docs/academic/答辩后改进说明.md) | 详述答辩后新增的上下文瘦身与持续认知、开放模组桥接、主动在世交互及神经符号工业规划升级 |
| 📋 **全周期实机证据账本** | [PROJECT_STATUS.md](PROJECT_STATUS.md) · [docs/README.md](docs/README.md) | 严格区分“模拟单测 ≠ 真实服务器验证”的完整研发与实机记录 |
| 📚 **过程归档材料** | [开题报告](docs/academic/开题报告-Paper型-SIM-Minecraft-AI伙伴.md) · [中期展示](docs/academic/中期展示.html) · [15页完整PPT](docs/academic/SIM-NLP期末报告-MC主题版.pptx) | 课程全周期开题、中期与结题完整演进记录 |

---

## 二、系统总体架构

SIM 遵循三条第一性原理：**（1）LLM 是会幻觉的慢速顾问，绝非电机控制器；（2）任务完成由程序重测证据验收，绝不由模型自夸；（3）一切有界、可取消、可对账，且严格区分模拟与实机**。系统以“快慢四层执行底座 + 持续认知四流”为核心骨干，向上支持开放模组语义桥接（`SIM-Bridge`）、去工单化“在世伙伴”主动交互，并横向耦合独立神经符号工业规划器（`mc-industrial-planner`）。

<p align="center">
  <img src="docs/academic/acl-paper/figures/fig1_architecture.png" alt="SIM System Architecture" width="96%"/>
</p>

---

## 三、核心技术与 NLP 课程关联

| NLP 课程主题 | SIM 核心技术实现 | 关键源码入口 |
| :--- | :--- | :--- |
| **结构化解码与工具调用** | Zod 强 Schema 校验、**48 种原子动作 / 16+ 项 0-LLM 有界技能 / 16 种只读查询**、三档执行路由（原子 / 固定技能 / Worker 隔离沙箱 CodeAct `run_script → saveAs`） | [src/schema.ts](src/schema.ts) · [src/actions.ts](src/actions.ts) · [src/script-sandbox.ts](src/script-sandbox.ts) |
| **上下文工程与提示压缩** | 64 KB UTF-8 字节预算打包 + **阶段化上下文投影（`ContextProjector`）**，首轮总输入从 `119,452 B` 降至 **`14,908 B`（-87.52%）**；`read_evidence` 摘要分片回读 | [src/agent-context.ts](src/agent-context.ts) · [src/cognitive/context-projector.ts](src/cognitive/context-projector.ts) |
| **规划、思维链与因果反思** | 长程里程碑规划、置顶小本本（`notebook`）、真进展自动续窗；显式 `thought/diagnosis/hypothesis`、`FailureMemory` 与语义去重 `StrategyGuard` | [src/long-horizon.ts](src/long-horizon.ts) · [src/cognitive/failure-memory.ts](src/cognitive/failure-memory.ts) |
| **检索增强记忆与 N-gram** | 四维结构化记忆（地标 / 偏好 / 教训 / 经历）、**英文词干 + 中文单字/双字 Character Bigram** + 3D 空间距离加权动态召回、防告示牌提示注入、`WorldModel` | [src/companion-memory.ts](src/companion-memory.ts) · [src/cognitive/world-model.ts](src/cognitive/world-model.ts) |
| **幻觉抑制与事实接地** | **L1–L4 四级证据阶梯**、16 类程序 `checks` 硬门控、物品转移守恒律、MC 1.21.1 知识词典与 **`FactLedger` 发言事实门禁** | [src/goal-verification.ts](src/goal-verification.ts) · [src/cognitive/fact-ledger.ts](src/cognitive/fact-ledger.ts) · [src/cognitive/mc-knowledge.ts](src/cognitive/mc-knowledge.ts) |
| **并发/主动对话与人设** | **PIANO 并发非打断社交流**（跟随时问答 0 打断）、`LivingInnerState` 主动在世生活流、多模型路由、根目录 [PERSONA.md](PERSONA.md) 热重载（含 `buddy`/`jarvis` 等预设） | [src/cognitive/social-stream.ts](src/cognitive/social-stream.ts) · [src/living/](src/living/) · [src/companion-persona.ts](src/companion-persona.ts) |
| **开放模组与神经符号规划** | NeoForge 1.21.1 **`SIM-Bridge`** Java 模组（动态注册表注水 / 实时目录与 BFS 拓扑导出 / 机器侧面配置）、只读工业规划技能（对接 `mc-industrial-planner` NL-to-MILP / 帕累托权衡 / 耦合自举） | [mods/sim-bridge-neoforge-1.21.1/](mods/sim-bridge-neoforge-1.21.1/) · [src/modding/](src/modding/) |
| **安全执行底座与反射弧** | L0 唯一 **`ActionExecutor` 互斥租约** + WAL 写前落盘与中断 `reconcile`；三大确定性引擎（安全寻路 / 1.21.1 战斗 / 蓝图建筑）；**0-LLM 五级事件驱动生存反射**；活人感平视与 MC 连蹲礼仪 | [src/executor.ts](src/executor.ts) · [src/navigation/](src/navigation/) · [src/combat/](src/combat/) · [src/building/](src/building/) · [src/survival.ts](src/survival.ts) · [src/companion-presence.ts](src/companion-presence.ts) |

---

## 四、验证与实机评测总览

本项目严格区分**离线模拟单测**、**真服确定性探针**与**真实 LLM 端到端实机验证**，绝不混同口径（完整原始日志与边界声明见 [PROJECT_STATUS.md](PROJECT_STATUS.md)）：

| 验证层级 | 运行载体与模型 | 实测结果 | 关键证据亮点 |
| :--- | :--- | :---: | :--- |
| **SIM 全量自动化单测** | 模拟 Bot + 真实调度器 (`pnpm test`) | **791 / 791 PASS** | 覆盖执行内核、三大引擎、隔离沙箱、持续认知、模组桥接、主动生活流与工业规划接入 |
| **五阶段全量底层探针** | 原版 MC 1.21.1 + 确定性桩 | **287 / 287 PASS** | 覆盖 48 动作 / 47 操作 / 16 查询 / 调度 / 反射，**0 失败、0 协议告警** |
| **基础与专项真服 E2E** | 原版 MC 1.21.1 + 真实 DeepSeek | **全通过** | 14/14 回归、4/4 蓝图建筑、4/4 地下与落沙脱困、5/5 门梯 100ms 监控 0 误拆、7/7 活人感对暗号、雪地种麦 7 耕地/7 小麦 |
| **三轮真实玩家对抗压测** | 原版 MC 1.21.1 + 独立 LLM 玩家 | **68 轮 · ¥7.37** | 占 30 元预算 24.6%，诊断噪音降 65%，归零 20+ 真服独有缺陷（附魔崩溃 `104→0`） |
| **持续认知五场景实机** | 原版 MC 1.21.1 + 真实 DeepSeek | **5 / 5 PASS** | 首轮输入 **14,908 B (-87.52%)**；跟随并发聊天 0 打断；饥饿觅食 0 `UNKNOWN_BLOCK`；建造 0 `NAV_NO_PROGRESS` |
| **农夫乐事模组全链路** | NeoForge 1.21.1 + `SIM-Bridge` + DeepSeek | **6 / 6 PASS** | 主服 27s 全自动烤鸡取料→合成→交付结算；厨锅番茄酱与切菜板牛肉馅全过 |
| **主服可靠性回归** | NeoForge 1.21.1 主服 + 真实 LLM | **R1–R3 PASS** | 熔炉清旧槽烤鸡交付（20s）、满饱食度 `FOOD_FULL` 零写婉拒（3s）、空闲日志 0 膨胀 |
| **Mekanism 工业与规划联调** | NeoForge 1.21.1 + `SIM-Bridge` + Planner | **全链路 PASS** | 供电/物流线、42s 全自动灌注合金产线（3 成品）、80s 先 MILP 规划再建线、5 点帕累托相变、动态 `ModDB` 跨模组目录/BFS 拓扑入库 |

---

## 五、快速安装与运行

### 环境要求
- **Node.js** `>= 22`（推荐 Node.js 24）与 **pnpm**
- **Minecraft Java 1.21.1** 原版服务端，或 **NeoForge 21.1.262 (MC 1.21.1)** 模组服（搭配 `mods/sim-bridge-neoforge-1.21.1/`）

### 1. 安装依赖、构建与运行全量单元测试
```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

### 2. 校验 Schema 与提示词清单
```bash
pnpm schema
pnpm prompts:export
```

### 3. 连接 Minecraft 服务器并启动 AI 伙伴
在本地配置 LLM 密钥（环境变量或被 `.gitignore` 忽略的 `.secrets/`，**切勿提交任何密钥**），随后启动：

```powershell
$env:MC_HOST = '127.0.0.1'
$env:MC_PORT = '25565'
$env:MC_USERNAME = 'SIMCompanion'
$env:MC_AUTH = 'offline'        # 正版服请改为 microsoft
$env:MC_VERSION = '1.21.1'
$env:MC_OWNERS = '你的游戏名'
pnpm companion
```

- 启动后自动开启本地只读全链路诊断界面：`http://127.0.0.1:4318`
- **人设自定义**：直接编辑根目录 [PERSONA.md](PERSONA.md)，保存后在游戏聊天中发送 `!人设 重载` 即可零重启热生效；也可使用 `!停` / `!暂停` / `!继续` / `!状态` / `!人设 <预设名>` 控制。
- **可选模组桥接与独立规划器**：配置 `SIM_MOD_BRIDGE_URL=ws://127.0.0.1:4319` 与 `SIM_PLANNER_URL=http://127.0.0.1:4325` 后自动启用 NeoForge 模组注水、动态知识库查询与工业规划技能。

---

## 六、仓库目录结构

```text
Super-Intelligent-Minecraft/
├─ README.md                       项目主页与评审导航
├─ PERSONA.md                      可热重载 Markdown 伙伴人设配置
├─ PROJECT_STATUS.md               全周期研发进度与实机验证证据账本
├─ AGENTS.md                       工程协作与诚实校验规范
├─ src/                            纯 TypeScript 核心源码（110 模块，~3.9 万行）
│  ├─ actions.ts / executor.ts     L0 48 种动作与唯一互斥租约 ActionExecutor
│  ├─ agent-*.ts / runtime.ts      L2/L3 单模型决策循环、上下文打包与运行时总装
│  ├─ cognitive/                   持续认知模块（ContextProjector / FailureMemory / FactLedger / WorldModel / SocialStream / McKnowledge）
│  ├─ living/                      内在心智状态与主动在世生活流
│  ├─ navigation/ combat/ building/ 三大 L0 确定性具身专用引擎
│  ├─ modding/                     NeoForge SIM-Bridge 协议、模组注水与工业规划技能
│  ├─ companion-*.ts / survival.ts 16+ 技能、四维双语记忆、人设、活人感与 0-LLM 生存反射
│  └─ script-sandbox.ts            Worker 隔离沙箱自我编程与技能沉淀
├─ mods/sim-bridge-neoforge-1.21.1/ NeoForge 1.21.1 Java 桥接模组（目录/拓扑/机器自省与配置）
├─ test/                           自动化单元测试套件（67 文件，791/791 PASS）
├─ scripts/                        Schema/Prompt 导出工具、Windows 一键启动器（launchers/）与实机探针
├─ designs/                        Minecraft 蓝图建筑模板库
├─ examples/                       CLI、伙伴与诊断台运行入口
├─ gui/                            本地只读诊断界面（:4318）
├─ docs/
│  ├─ academic/                    ACL 演示论文 PDF & LaTeX、答辩 PPT、答辩后改进说明与开题/中期材料
│  ├─ actions.md / *.schema.json   完整动作、技能与查询契约文档及生成 Schema
│  └─ README.md / ROADMAP.md       完整文档索引与后续路线图
└─ archive/legacy-python/          早期 Python 原型归档（不参与当前构建）
```
