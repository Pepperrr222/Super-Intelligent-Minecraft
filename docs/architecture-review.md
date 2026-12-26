# SIM V2 架构审阅报告

> **审阅范围：** src/ 全部 52 个 .ts（约 9986 行）、test/ 36 个文件（约 7183 行，388 项模拟测试）、docs/ideal-brain-design.md 设计基线、runtime/ 持久化产物、2026-11-12~20 实机日志与诊断台 trace。
> **审阅日期：2026-11-20。** 本报告是事实判断 + 分级问题清单，不含实施代码；配套的执行顺序见 [实现指导书](implementation-guide.md)。

---

## 总评

**方向正确、机制扎实、纪律罕见地好；主要债务是"双轨并存"与"编排层过重"，外加三个直接影响用户体验的刚性缺陷。**

- 对照理想设计（L0 身体 → L1 技能 → L2 编排 → L3 决策）：**分层铁律基本守住了**——L0 无反向依赖、L1 不直连 bot、动作只从单一租约发出、LLM 端点唯一。这不是小事，多数同类项目做不到。
- 防幻觉机制（程序验收、证据分级、写前持久意图、预算封顶、提示词审批门）是本项目的核心资产，**不应该为了"更灵活"而削弱**。
- 但理想设计与现实代码之间有一条约 **2700+ 行的 legacy 平行轨道**在持续产生维护成本；编排核心 `agent-loop.ts` 已经长成承担 10+ 职责的"上帝类"；验收门在开放命令上表现僵硬（见问题 R-1）。

---

## 一、与理想设计的符合度（做对了的）

| 设计铁律 | 现状 | 证据 |
|---|---|---|
| L0 不反向依赖 L2/L3 | ✅ 守住 | actions.ts:4-13、extensions.ts:3-8 仅 import L0 模块 |
| L1 不直连 bot | ✅ 守住 | builtin-skills.ts:139、companion-skills.ts:45-81、goal-verification.ts:25 全走 `ctx.execute`/`actions.query` 端口 |
| 动作只经单一租约 | ✅ 守住 | 唯一 `actions.execute` 调用在 controller.ts:195；agent-loop 只持 ActionPort（agent-loop.ts:65） |
| LLM 端点唯一 | ✅（见 S-2 例外） | 唯一 HTTP 端点 llm.ts:42（DeepSeek/SiliconFlow） |
| 程序验收、模型不自证 | ✅ 守住 | goal-verification.ts:9-16 白名单 8 种 check；finish 时程序重跑 checks，模型 met 不能覆盖 false/unknown |
| 单写者循环 | ✅ 守住 | 反射也不做第二写者：survival.ts 只读 + 置标志，写操作经 `run()`→runReflex 同一租约（agent-loop.ts:237） |
| 写前持久意图 + 崩溃对账 | ✅ 守住 | pendingBatch + status=reconciling + 连续 3 次对账无效即暂停 |
| 提示词先审后用 | ✅ 有硬门 | runtime.ts:93-94 `requirePromptApproval:true`，哈希不匹配即 BRAIN_PROMPTS_NOT_REVIEWED |
| 诚实边界纪律 | ✅ 极好 | PROJECT_STATUS.md 严格区分模拟/实机，不把计划标为完成 |

**结论：核心结构不需要推倒重来。** 问题集中在"没删干净"和"单文件过重"，不是方向错误。

---

## 二、结构性问题（按严重度分级）

### S-1 · legacy / V2 双轨并存（最大的结构债务）

runtime.ts:53 的 `interaction: InteractionService | AgentLoop` 联合类型暴露了真相：**项目里存在两套完整的消息回路，而不是一套分层的实现。**

- legacy 侧：interaction.ts（971 行，InteractionService + IntentRouter + 约 30 个方法）+ brain.ts（214）+ brain-context.ts（512）+ brain-decision.ts（483）+ brain-feedback.ts（389）+ brain-contract.ts（172）。
- V2 侧：agent-loop.ts（695）+ agent-brain.ts（88）+ agent-prompts.ts（82）。
- 两边各自实现了**重复的消息去重、限流、owner 校验、提交逻辑**（InteractionService 的 isDuplicate:890/allowRate:901/isOwner:913 与 AgentLoop 的 seen:57/rate:56/owner:133 平行存在）。
- V2 是默认且唯一在跑的模式（runtime.ts:59）；legacy 只在显式 `agentMode:'legacy'` 时装配（runtime.ts:74-76、102-114）。

**后果：** 每次改验收语义、提示词、技能路由都要考虑"legacy 路径要不要同步"，而它从未在 V2 时代被实机使用；两轨之间的行为漂移已经在发生（V2 的 collected_at_least 语义 legacy 路径完全不知情）。
**判断：不合理。** 用户路线早已选定 V2 增量扩展，legacy 轨道应删除或封存到一个不再参与编译的目录，而不是继续并列维护。

### S-2 · 编排核心 agent-loop.ts 是上帝类（695 行、10+ 职责）

单类承担：目标/预算管理（executionBudget:183、renewExecutionWindow:187）、决策调用（call:294、observe:322、context:334）、消息处理（handle:134、consumeMessage:371）、决策执行与验收（executeDecision:472、executeStage:531、runBatch:589、applyAssessment:652）、对账（recordBatch:631、collectedTotals:636）、事件账本与持久化（record:276、save:270）、控制命令（control:156）、存活反射集成（checkSurvival:122、runReflex:237）、会话限流去重（seen/rate:56-57）。

**后果：** 每个新特性（反射、验收 check、对账规则）都往同一个类里加方法；collected_at_least 修复时就同时动了验收、对账、提示词三处。这是下一个最容易引入回归的文件。
**判断：结构性不合理，但可增量治理**——目标状态机、决策循环、验收、持久化四块可以按文件拆开，接口不变。

### S-3 · builtin-skills.ts（1281 行）在 V2 下大部分是死重量

- 7 个内置技能（navigate_to:99 … deliver_to_player:1066）+ companion-skills.ts 另 3 个（approach_player/follow_player_for/collect_items）。
- V2 模式只装配 companion 集（runtime.ts:61 `createCompanionSkills()`）；builtin 集与 companion 集**概念重叠**（collect_drops ≈ collect_items、navigate_to ≈ approach_player）。
- 1281 行单文件同时是"最大的文件"和"V2 默认不加载的代码"。

**判断：不合理。** 两套技能目录应该合并成一个（以 V2 实际装配的 companion 语法为准），或在合并前明确 builtin 集的存续理由。

### S-4 · 层内职责混合与轻微反向耦合

- observation.ts:11-12 把"可执行操作目录/合成选项"这类知识层内容混进感知层；
- skill-runtime.ts:3（L1）import task.ts（L2）的端口类型——类型级反向耦合，尚无害但方向不对；
- interaction.ts:204 IntentRouter 在 L2 文件里直接持 `fastLlm` 调模型（legacy 路径的第二个决策调用点），与"L3 是唯一模型边界"的理想相悖。

### S-5 · 测试覆盖空隙

agent-prompts.ts、tool-contracts.ts、prompt-approval.ts、window-policy.ts、diagnostic-wiring.ts、entity-observation.ts 没有任何直接测试；observation/control/targets/crafting 只被间接覆盖。**388 项模拟测试的密度集中在调度/执行/交互语义，V2 决策循环（agent-loop+agent-brain）与 legacy 栈的覆盖是不对称的**——恰好最重要的新代码（验收、对账、反射）测试最薄。此外全部为模拟测试，完整真实模型长任务至今未实机验收（PROJECT_STATUS 每条都诚实标注了这一点）。

---

## 三、运行可靠性问题（实机暴露，非结构但直接影响体验）

### R-1 · 验收门在开放命令上僵硬（用户当前最痛）

实机 trace（2026-11-20，goal f84ad378）：玩家说"砍树"，模型把目标拆成两条验收——`chop_logs`（带 collected_at_least，程序核对已通过）+ `pickup_logs`（**没带任何 check**）。防幻觉规则"缺 checks 不自动完成"让整目标停在 waiting_player，发出"尚不能确认完成"。**活干完了、程序也认了，被一条冗余的空验收卡死。** 同时模型把开放数量硬设为 count=1（"未指定数量先至少 1 个"），不符合人的常识（砍树=砍这棵/这些树并捡起）。

根因不在防幻觉原则本身，而在两处细节：提示词允许模型把同一要求拆成"有检查的+没检查的"两条；程序在创建目标时不拦截"明明可用 check 表达却留空"的条目。**修法应当是收紧表达纪律（必带可用 check、禁止冗余拆分、开放数量按常识），而不是放宽"缺 checks 不完成"的安全门。**

### R-2 · 窒息反射陆地误触发（观测失配）

实机日志中窒息反射在陆地上反复触发（PROJECT_STATUS 2026-11-12 顶部条目，尚未排查）。疑似 oxygen 观测与真实头部入水状态失配（此前探针也出现过"陆地 oxygen 下降"的客户端/服务器位置失配假象）。受伤反射用绝对阈值（health≤6）而非设计的"单次掉血>X"，且后退是盲退——均与设计 §4.4 标注的偏差一致。

### R-3 · 伙伴进程对服务器不可达零韧性

服务器没开时，伙伴直接退出（本会话实测退出码 1073807364），无重连/退避/明确报错，用户看到的是"闪退"且无从判断原因（实际是启动顺序问题：先服务器后伙伴）。实机日志还出现过服务器过载告警（"Can't keep up! 87526ms"）与"moved too quickly"连刷——单机服务器同时跑客户端+bot+服务器时性能余量紧张，长任务下的稳定性未验证。

### R-4 · 实机循环里的"无进展暂停"偏多

实机日志同一天出现"连续尝试未产生有效进展，已暂停"与"连续三次对账证据无效，已暂停"。安全机制按设计工作，但触发频率说明决策循环对真实世界噪声（掉落物延迟、对账证据时序）的鲁棒性不足，玩家要频繁手动"继续"。

---

## 四、结论

1. **架构方向与核心机制合理且值得保留**：分层、单写者、程序验收、审批门是本项目的护城河，不要为短期灵活牺牲。
2. **结构性债务三项**：S-1 双轨（最大）、S-2 上帝类、S-3 技能双目录——均为"增量清理"可解，不需重写。
3. **用户可感知的三件事**：R-1 验收僵硬、R-2 反射误报、R-3 闪退——优先级应高于任何新功能。
4. 完整真实模型长任务（理想设计的最终验收）至今未跑通，**先修 R-1~R-4 再做 P-B（抢占/仲裁/反射升级）**，否则长任务验收会把这些问题放大。

执行顺序、改法与验收口径见 [项目实现指导书](implementation-guide.md)。
