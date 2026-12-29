# SIM V5 设计规范：去工单化、活人感在世伙伴（Living World-Native Companion）

## 1. 背景与核心痛点

V3/V3.5/V4/V4.1 已建立起稳定的底层执行与模组能力（L0 单写者 `ActionExecutor` 租约与取消安全、L1 零 LLM 生存反射、V3.5 视线共享与执行中纠偏、V4/V4.1 通用标签 + AND/OR DAG + NeoForge `SIM-Bridge` + 农夫乐事主服实机闭环）。

但真实联机体验仍存在明显的“任务驱动 / 人机感”：
1. **二元状态机（`idle` ↔ `goal`）**：没有玩家指令时伙伴像待机程序一样原地不动；一收到聊天就被唤醒立项、播报阶段进度、交差后再关机。
2. **万物皆工单 & 机械播报**：普通小事也被套上正式验收与模板播报（如连发多句 `这一阶段已妥善完成，先生。`、`还没确认是否拾取。`、`试了几次没走通，先停一下`）。
3. **缺乏内生状态与主动性**：没有自己的情绪波动、生活节奏、好奇心或“眼力见”；不会因天黑、下雨、自己饿了、看到玩家忙活或掉血而主动行动/搭话；遇到物理限制（如饱食度 20/20 吃不下食物）无法像真人一样自然拒绝并给替代做法。
4. **单一顺从腔调**：永远“如您所愿，先生，我这就去……”，缺少真实联机搭子的主观态度、记忆连续性与幽默感。

## 2. 不可违背的工程红线

- **严守 L0 单一控制权**：所有自主走动、吃东西、看玩家、插火把等世界写操作必须通过同一个 `MinecraftActions` / `ActionExecutor`（严禁绕过执行器直接操控 Bot 写状态）。
- **零抢占冲突 & 即时让权**：自主生活流仅在无活跃玩家目标、无待对账 `pendingBatch`、无生存反射且非对话输入期间触发；一旦玩家说话、控制指令到达或 L1 生存反射触发，必须立刻取消当前自主微活动（`<50ms` 释放控制权）。
- **不破坏 V4.1 实证门禁**：所有多步制造/采集/建造/交付任务继续保留程序化 `checks`、守恒抵扣、站位预检与 `FactLedger` 事实校验；绝不编造未发生的拾取/合成/放置事实。
- **保持提示词哈希审批边界**：本阶段核心 V5 能力通过运行时架构（`src/living/`）、人设系统（`src/companion-persona.ts`）、上下文注入（`livingState`）与去模板化文案落地；`sim-v4-0` 系统提示词哈希 `b76810fee3b540a7b44b97278e63fe38452705cf41502e8b64b2c5c0e85d0505` 默认保持不变，确保全部已有 706 条单测零退化。

## 3. 五大核心模块设计

### 模块 A：内在心智状态 `src/living/inner-state.ts`
维护轻量、可持久化的伙伴内在状态（`LivingInnerState`），向决策上下文投影为 `< 400 B` 的 `livingState`：
- `mood`: `'relaxed' | 'cheerful' | 'focused' | 'cautious' | 'annoyed' | 'bored'`
- `activity`: `'hanging_out' | 'wandering' | 'tending_self' | 'watching_player' | 'helping_player' | 'resting'`
- `recentMoments`: 最近 5 条真实发生的生活片段（时间戳 + 简短中文事实，如“刚做好农夫乐事烤鸡”、“刚才被骷髅打了一顿”、“天色渐暗”），仅由真实程序事件写入，杜绝幻觉记忆。
- `lastProactiveChatAt` / `lastSelfActivityAt` / `lastPlayerInteractionAt`: 节流与防刷屏时间戳。
- `updateInnerStateFromEvent(state, event)`: 纯函数，根据真实事件（合成/烹饪/交付/死亡/受伤/玩家对话/长时间空闲/天气时间变化）平滑演化情绪与生活片段。
- `projectLivingState(state, now)`: 输出给 `buildDecisionContext` 的紧凑只读视图（UTF-8 `<= 400 B`）。

### 模块 B：主动在世生活流与眼力见 `src/living/living-loop.ts`
独立控制器 `LivingCompanionLoop`，挂载在 `CompanionRuntime`（可开关、默认开启于自然模式）：
1. **严格门控**：仅当 `!isBusy() && !hasOpenGoal() && !inSurvivalReflex() && isAlive()` 时评估触发。
2. **世界事件感知与主动搭话（Proactive Triggers，内置全局最小间隔 60s + 单事件冷却 180s–300s，绝不刷屏）**：
   - `dusk_approaching`：时间进入黄昏（`timeOfDay` 11800–13200）且玩家在 24 格内 → 提醒天黑或提议点亮/回安全点。
   - `weather_rain`：刚由晴转雨/雷暴 → 随口吐槽天气。
   - `player_hurt`：授权玩家在 16 格内血量偏低或刚掉血 → 关心并询问是否需要食物/掩护。
   - `player_coactivity`：空闲且玩家在 14 格内持续活动/转向某处 → 主动缓步靠拢到舒适陪同距离（4–6 格，不贴脸挡路）看一眼对方在忙什么，低频自然搭话。
   - `player_drifted`：没有目标但玩家走出 14–32 格 → 自动跟过去保持同一片区域活动，而不是被远远甩在身后当雕像。
3. **自主生活微行动（Self-Initiated Micro-Activities，通过 `ActionExecutor` 执行且支持随时取消）**：
   - `self_eat`：自身 `food <= 14` 且背包有可食用食物 → 自主 `equip` + `consume`（无需玩家命令！）。
   - `casual_stroll`：空闲超过 40–70s → 在玩家/基地 10 格安全陆地内随机短距离散步（避水、避岩浆、避悬崖），看看四周方块/工作站。
4. **LLM 润色 + FactLedger 事实门禁**：
   - 主动开口支持可选的快模型生成（`proactiveLlm`，如 SiliconFlow `GLM-5.3-Flash` / `DeepSeek-V4.1-Flash` / `Kimi-K2.6`），短超时（5s），生成结果必须经过 `verifySpeechAgainstFacts` 校验，未配置或超时/校验失败则优雅回退到人设化的轻量自然短句（禁止任何“任务/系统/错误码”口吻）。

### 模块 C：去工单化沟通 & 活人搭子人设 `src/companion-persona.ts` + `src/agent-loop.ts`
1. **彻底关闭自然模式下的机械阶段播报**：
   - `syncLongHorizonMilestones` 在 `dialogueMode === 'natural'` 时**不再**每完成一个里程碑就发送 `这一阶段已妥善完成，先生。` / `这一步搞定啦`（仍正常写入 `memory` 事件和诊断日志，供后台追踪）。
2. **自然物理拒绝与去法务化收尾**：
   - `formatCompanionNotice` 新增对 `FOOD_FULL` 等物理限制的自然表达（如“我刚吃饱（20/20）实在塞不下啦，先收兜里等饿了再吃”），不再笼统回复“试了几次没走通，先停一下”。
   - `groundedCompletionMessage` 的交付收尾在严格守住 `FactLedger`（绝不声称玩家已拾取）前提下，改成真实队友口吻（如“烤鸡放你脚边啦，记得捡一下” / “先生，烤鸡已放在您脚边，请慢用”），去掉生硬的“。还没确认是否拾取。”后缀。
3. **新增旗舰人设预设 `buddy`（联机搭子）**：
   - 平等、松弛、有自己想法和一点小幽默的联机朋友，不说“如您所愿，先生”，会用口语聊天、偶尔吐槽、能提出建议或自然婉拒不合理要求；支持 `!人设 搭子` / `!persona buddy` 实时切换，同时完整保留 `jarvis`/`default`/`chill`/`energetic`/`tsundere`/`knight`。

### 模块 D：多模型提供商与快慢分层路由 `src/llm.ts`
- 扩展 `loadLlmFromSecrets` 与 `loadSimpleLlmFromSecrets`，全面支持 SiliconFlow（及自定义 OpenAI-compatible 端点）上的多种前沿中文对话与推理模型（如 `Pro/moonshotai/Kimi-K2.6`、`zai-org/GLM-5.3`、`zai-org/GLM-5.3-Flash`、`deepseek-ai/DeepSeek-V3.2`、`Qwen/Qwen3.8-27B` 等），并允许通过 `LLM_PROACTIVE_MODEL` / `LLM_SIMPLE_MODEL` 为主动搭话与并发社交流分配极速模型。
- 严守不打印任何 API Key；`deepseek` 继续作为可靠回退。

### 模块 E：回归测试与主服实机验证
- 单元测试 `test/v5-living-companion.test.ts`：覆盖 `InnerState` 演化与字节预算、主动触发防刷屏冷却、`self_eat` / `casual_stroll` / `player_drifted` 单写者租约与玩家发言即时取消、里程碑静默（自然模式 0 阶段播报）、`FOOD_FULL` 自然婉拒、交付自然口吻通过 `FactLedger`、`buddy` 人设切换、SiliconFlow 多模型配置加载。
- 真服实机验证：在主服（`127.0.0.1:25565` + `4319`）或独立测试服上验证真实模型下的主动生活流、去工单化互动、满饱食度自然婉拒、以及烤鸡/洋葱汤制作零退化。
