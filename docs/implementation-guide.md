# SIM 项目实现指导书

> **用途：** 在 SIM（D:\Projects\SIM-remote-work）上做任何改动前后的操作手册——分层地图、各任务怎么改、怎么验证、怎么记录。配套的现状判断见 [架构审阅报告](architecture-review.md)。
> **适用对象：** 用户本人与任何接手的 AI 会话。先读 README.md、PROJECT_STATUS.md、docs/actions.md；动作结构以 src/schema.ts 为准。

---

## 0. 铁律（每次改动前核对）

1. **分层依赖单向**：L3（提示词/LLM）只依赖契约，不碰 bot、不碰执行；L2 不绕过 controller 直接调 `actions.execute`；L1 不直连 bot；L0 不反向 import 上层。
2. **单写者/单租约**：所有游戏写操作经唯一 `MinecraftActions`/`ActionExecutor`；反射不是第二写者（只读 + 置标志，写经 `run()` 快路径同租约）。
3. **取消感知**：每个多步异步动作在继续产生副作用前检查取消；原生 Promise 未结束不释放租约。
4. **程序验收**：完成与否由程序核对 checks，模型 met 不能覆盖程序 false/unknown；不为了"灵活"放宽"缺 checks 不自动完成"。
5. **提示词先审后用**：任何提示词/Schema 变更 → 改版本号 → 导出审阅包 → **给用户看 diff** → 用户批准并更新 `.prompt-approval.local.json` → 重启伙伴。绝不自动批准。
6. **诚实边界**：模拟测试 ≠ 实机验收；PROJECT_STATUS.md 记事实不记计划；不把计划标为完成。
7. **不提交**：`.auth/`、`.env`、`.secrets/`、`node_modules/`、`logs/`、`runtime/`、`.prompt-approval.local.json`（均在 .gitignore）。
8. **材料注入**：实机需要材料时让用户用 Doctor_Pepper `/give`；不假设 RCON 可用、bot 无 op 权限。

---

## 1. 分层地图（57 个 src 模块按层归类）

| 层 | 职责 | 主要文件 |
|---|---|---|
| **L0 身体** | 原生动作、单一租约、取消、超时、前置检查、观测 | schema.ts、actions.ts、movement-policy.ts、executor.ts、extensions.ts、observation.ts、surroundings.ts、local-scene.ts、control.ts、targets.ts、entity-look.ts、window-policy.ts、operation-gateway.ts、operation-references.ts |
| **L0 知识** | 配方/需求/容器记忆 | recipes.ts、crafting.ts、crafting-knowledge.ts、requirements.ts、resource-memory.ts、basic-operations.ts |
| **L1 技能+阶段** | 有界确定性程序（0 内部 LLM）+ 受控沙箱与学习技能 | skill-runtime.ts、companion-skills.ts、companion-work-skills.ts、script-sandbox.ts、learned-skills.ts、stage-plan.ts(旧兼容)、goal-verification.ts、survival.ts、agent-preflight.ts |
| **L2 编排** | 单写者循环、多目标仲裁、伙伴长期记忆、进度/验收/对账、目标/预算/持久化、调度、连接监管 | agent-loop.ts、goal-arbiter.ts、companion-memory.ts、agent-progress.ts、agent-assessment.ts、scheduler.ts、controller.ts、task.ts、agent-contract.ts、agent-store.ts、collection-ledger.ts、goal-receipts.ts、runtime.ts、companion-runner.ts、chat.ts、diagnostics*.ts |
| **L3 决策** | 仅 LLM：提示词、结构化输出、上下文打包、解析 | agent-prompts.ts、agent-brain.ts、agent-context.ts、llm.ts、prompt-approval.ts、tool-contracts.ts |

\* V1 legacy 交互、大脑轨道（S-1）与旧版内置技能 `builtin-skills.ts`（S-3）均已清理完毕，全仓库收敛为单一 V2 闭环、12 项技能（含 `explore_for_resource`、`run_script`、`run_learned_skill`）与 `learned-skills.ts` 可学习技能库；`stage-plan.ts` 仅作历史兼容保留，提示词已不再引导使用。

---

## 2. 常见任务怎么做

### 2.1 新增/修改底层动作（L0）

1. `src/schema.ts`：加/改动作参数校验（zod）。
2. `src/actions.ts` 或 `src/extensions.ts`：实现（经 executor 单租约；多步动作逐段检查取消；返回 `data.evidence` 标明证据级别）。
3. `docs/actions.md` 同步参数与边界；变更参数后跑 `pnpm schema` 重新导出 JSON Schema。
4. 测试：`test/` 加模拟 Bot 单测；动作属世界写操作时注明"未实机验收"。
5. 若动作进入模型操作目录：同步 `src/basic-operations.ts` + `docs/operation-catalog.md` + **提示词审阅流程**（见 2.5）。

### 2.2 新增技能（L1）

1. 以 V2 实际装配的语法为准：参照 `src/companion-skills.ts`（V2 用 `operate` 目标引用语法）；不要再往 legacy 的 builtin-skills.ts 里加。
2. 技能必须声明：参数 schema、预算成本（预留最坏动作额度）、前置条件、**后置验收**（背包增量/距离/方块状态）、失败码。
3. 只做有界的事；失败先对账不盲目重试；**0 内部 LLM 调用**。
4. `docs/skills.md` 同步契约与验证状态；模拟测试覆盖验收与取消路径。

### 2.3 新增验收 check

1. `src/goal-verification.ts`：`goalCheckSchema` 加 kind；`verifyGoalCheck` 加程序核对分支（只读 query，不写世界）。
2. 若需要聚合证据（如 `collected_at_least` 累加 collect_items 的 gained）：在 `src/agent-loop.ts` 的验收路径加只读聚合（注意 stepResults 已含 lastResult，**只读 stepResults 避免双计**）。
3. `src/agent-prompts.ts` 的可用 check 列表 + "证据与验收"说明同步——**触发提示词审阅流程（2.5）**。
4. 单测（controller-reliability.test.ts 风格：无证据→unknown，真实核对→true/false）+ agent-v2 集成测试（目标自动完成/不自动完成）。

### 2.4 新增 Decision kind / 修改决策语义

1. `src/agent-contract.ts`（契约）+ `src/agent-loop.ts` `executeDecision` 分派 + `src/agent-brain.ts`/`agent-prompts.ts`（提示词与 Schema）——必触发 2.5。
2. 校验必须程序化：接地、预算、owner、重复失败阻断等在分派前完成。
3. 模拟测试覆盖：合法输出、非法输出拒绝、迟到结果作废（revision）。

### 2.5 修改提示词（最重要流程，绝不跳过）

1. 改 `src/agent-prompts.ts` 正文/Schema → **递增 `AGENT_PROMPT_VERSION`**（当前已批准并完成自然地形与长程铁镐实机验收的生产版本 `sim-v2-23`）。
2. `pnpm build && pnpm test && pnpm prompts:export`（导出审阅包到 docs/brain-prompts-review.md）。
3. **在聊天里向用户展示 diff（旧↔新）并说明为什么改。**
4. 用户批准后：把新 hash/版本/授权说明写入 `.prompt-approval.local.json`（项目根，Git 忽略）。
5. 重启伙伴进程后新提示词才生效；审批门不匹配时 V2 拒绝发模型请求（BRAIN_PROMPTS_NOT_REVIEWED），但 stop/反射仍可用。

### 2.6 新增/修改保命反射

1. 只改 `src/survival.ts`（纯函数，0 LLM，不碰 bot/租约）+ `agent-loop.ts` 的 `checkSurvival/runReflex` 接线。
2. 约束：刺激检测与目标状态无关（idle/waiting/active 均触发）；写操作经单写者快路径同租约；等租约自然释放（上限约 3000ms）绝不强抢；反射不耗目标预算；反射后交回 L2 对账。
3. 不改提示词 → 不触发审批门。阈值/冷却可配置，默认开启，`survival:false` 关闭。
4. 模拟测试 + 实机探针（参照 scripts/probe-survival-reflex.mjs → logs/*.json → PROJECT_STATUS 记录 PASS/边界）。

---

## 3. 检查与验证流程

```powershell
cd D:\Projects\SIM-remote-work
pnpm build        # 编译（tsc）
pnpm test         # 全套模拟测试（当前 382 项）
pnpm schema       # 变更动作/查询参数后必跑，重导 JSON Schema
```

验证分级（写进 PROJECT_STATUS 时必须区分）：
1. **模拟测试**：test/ 全套（模拟 Bot、假 LLM）——只证明语义，不是实机。
2. **实机探针**：scripts/ 下 probe-\*.mjs 连真实服务器单点验证，结果落 logs/（Git 忽略）。
3. **实机任务**：真实 DeepSeek + 真实服务器完整任务（`sim-v2-18`~`sim-v2-21` 固定平台多轮全绿；`sim-v2-22` 真实自然森林压测 4/4 全通过含遇僵尸零死亡疾跑脱战；`sim-v2-22` 原生天然矿洞一条龙 + 满血岩浆逃生 3/3 全通过；自动穿甲升阶 + 落单僵尸自卫击杀 + 苦力怕满血脱战 3/3 全通过）。

每轮改动后同步 PROJECT_STATUS.md 顶部新条目：做了什么、测试口径（模拟/实机）、诚实边界（没做什么）、提示词版本与审批状态。

---

## 4. 启动与运维

**一键测试入口（推荐）**：直接双击项目根的 `一键启动SIM测试.cmd`（调用 `scripts/start-all-test.ps1`），自动完成：编译并核对提示词审批 → 启动本地 1.21.1 服务器并等待 `25565` 端口就绪 → 独立窗口启动 AI 伙伴 V2（含诊断台）→ 通过 PrismLauncher 启动原版 `1.21.1` 实例并自动直连 `127.0.0.1:25565`。若服务器或伙伴已在运行会自动跳过重复启动；需要改本机路径时可在 `.launcher.local.json`（Git 忽略）覆盖。

**手动分步启动顺序：先服务器，后伙伴**（伙伴连不上服务器会触发退避重连）：

1. 服务器（保持窗口开）：
   ```
   cd /d "D:\Games\MinecraftServers\1.21.1 Vanila"
   java -Xmx2G -Xms1G -jar server.jar nogui
   ```
   等到日志出现 `Done (x.xxxs)!` 才算就绪。
2. 伙伴：双击项目根的 `启动AI伙伴V2.cmd`（自动编译、读 `.companion.local.json`、连服）。配置（host/port/username/version/auth/owners）改 `.companion.local.json`。
3. LLM key 放 `.secrets/deepseek.key`（或环境变量，见 README LLM 配置节）；key 不进日志不进文档。
4. 诊断台：伙伴启动后 http://127.0.0.1:4318，实时 trace（11 环节：玩家输入→模型决策→程序校验→交互分发→任务调度→步骤执行→观测查询→底层动作→验收反馈→玩家回复→连接/运行时）。
5. 进服用 Doctor_Pepper（owner），聊天发指令；测试材料自己 /give。
6. 事件账本在 `runtime/agent-<identity>.jsonl`（哈希链；payload 是完整状态 JSON 字符串，按行 JSON.parse 后取 `.payload` 再 parse）；超限自动归档 `.archive`。

---

## 5. 推荐执行顺序（2026-12-05 按 sim-v2-16 现状刷新）

> 已完成项：R-1（验收表达纪律，sim-v2-15/16）、R-4（只读循环与坐标停滞守卫）、R-2（陆地假溺水拦截，已在 sim-v2-18/19/20/21/22 真服 0 误触发）、R-3（有限退避重连）、S-2（`agent-loop.ts` 模块化）、S-1（清理 V1 legacy 双轨）、S-3（清理 `builtin-skills.ts`，收敛为单一 V2 9 项技能库）、V2 九大高频技能（sim-v2-17/18/21/22 真服实测全绿）、P-B 插队/排队与遇险升级（sim-v2-19 真服 3/3）、伙伴长期记忆（sim-v2-20 真服重启 2/2）、地形感知遇怪疾跑脱战/满血岩浆急逃/自动穿甲升阶/落单怪自卫反击/苦力怕满血脱战（真服全绿）。

| 序 | 任务 | 为什么先做 | 验收口径 |
|---|---|---|---|
| 1 | **R-2 / R-3 实机复验** | 确认陆地 0 假溺水误触发、真实入水仍触发，以及停服启动/中途断线重连后对账正常 | 真实 1.21.1 服实机探针记录落 `logs/` + 同步 `PROJECT_STATUS.md` |
| 2 | **V2 高频技能收敛与目录统一（S-3）** | 评估将已实机验证的 `gather_wood`（含树冠清理）等能力统一到 V2 `operate` 技能规范，清理重复/闲置定义 | 模拟测试 + 1.21.1 实机技能探针全绿；若开放给决策模型则走 2.5 提示词审阅 |
| 3 | **legacy 双轨清理与归档（S-1）** | 迁出/清理 `interaction.ts`、`brain*.ts` 等 legacy 轨道，收敛 `CompanionRuntime.interaction` 为单一 `AgentLoop` | 全套模拟测试迁移/全绿；V2 行为零退化 |
| 4 | **P-B 多目标仲裁与反射升级（按 `ideal-brain-design.md` §4.4）** | 新增 `GoalArbiter` 目标栈（`preempt`/`queue`）与连续反射滑窗升级 `survivalAlert` 通知 L3 重规划 | 契约 + 模拟测试 + **2.5 提示词审阅批准** + 实机中断/插队/恢复验证 |
| 5 | **完整真实模型长任务稳定性评测与长期记忆** | 用诊断台统计多阶段长任务（采集→工作台→工具→熔炼/存储）多次独立运行的成功率与调用开销，再增量补地标/偏好/经验检索 | 真实 DeepSeek + 真实 1.21.1 服多轮独立运行样本与失败归因报告 |

改动一律走：先讨论方向 → 实现 + 模拟测试 → 提示词走审阅流程 → 实机验证 → PROJECT_STATUS 记录。

---

## 6. 常见坑（Windows/本仓库特有）

- **Git Bash 下 taskkill**：`/PID` 会被转成路径，要写 `taskkill //PID <pid> //F`。
- **Grep/工具尊重 .gitignore**：`logs/`、`runtime/` 里的文件 Grep 搜不到，用 Bash/node 读。
- **journal 双计陷阱**：批次事件里 `lastResult` 与 `stepResults` 最后一条重复，聚合只读 stepResults。
- **多批合成失步**：mineflayer 4.39.0 对背包槽 fire-and-forget，连续合成用 stateId 失步；已用逐批 + 400ms 停顿 + 批后对账兜住（crafting.ts），低 TPS 服务器仍可能诚实报 INVENTORY_MISMATCH——不要改成自动重试。
- **单机性能**：客户端+bot+服务器同机，长任务出现过 "Can't keep up! 87s behind"；长任务实机验收时注意观察服务器 TPS。
- **诊断台数据上限**：本地约 20MB，刷新可能丢旧记录，重要 trace 先导出。
- **Mineflayer 1.21.1 物品组件解码告警**：上游问题，与本项目无关，不影响出生/查询/动作。

---

## 7. 文档维护

- PROJECT_STATUS.md：每轮改动后顶部加条目（事实+边界）。
- docs/actions.md、docs/skills.md、docs/brain-prompts-review.md：随接口/提示词更新。
- docs/architecture-review.md：本报告，结构大变（删 legacy、拆 agent-loop）后重写对应条目。
- 本指导书：流程变化（审批、启动方式、验证口径）时更新。
