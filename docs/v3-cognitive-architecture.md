# SIM V3 认知架构设计文档（从单轮工具分类器走向持续认知伙伴）

> **状态**：已实施并完成首轮实机验收（`sim-v3-1`，2026-12-26），由多 Agent 架构评审团（Antigravity 统筹 + Codex 深度尸检与总装 + Qoder 知识/社交流实现、实机探针与独立评审）综合实机日志与前沿具身智能研究（PIANO / Voyager / Optimus-1 / Reflexion / BDI / World Models）落地；离线单测 **597/597** 全绿，独立隔离 1.21.1 原版服 + 真实 `deepseek/deepseek-chat` 五场景实测 **5/5** 全绿（`logs/v3-cognitive-live/2026-12-26T13-53-08-275Z/report.json`）。
> **核心铁律不变**：100% 保留并加固现有 L0 单一写入租约（`ActionExecutor`）、取消感知、写前持久意图（`pendingBatch`）、程序实证验收（`checks`）与 L1 零 LLM 生存反射（`SurvivalReflex`）。

---

## 1. 为什么 V2 让人感觉“智能程度不高”？（实证根因）

通过对 `logs/diagnostics.jsonl`（2026-12-25 建造 6 连盲目重试卡死）、两轮真实玩家对抗实测 `logs/playtest-chat/`（2026-12-24）及 `dist/src` 负载实测，定位出 **六大系统性瓶颈**：

1. **极端认知过载（单轮高达 ~161 KB）**：
   - `brainSystemPrompt('decision')` 每轮把 **73.89 KB** 的完整 `agentDecisionSchema` JSON Schema 拼进 system prompt（总计 **96.9 KB**），再把 **17.46 KB** 的 16 个完整技能 Schema、47 个操作目录和 10 组查询契约塞进 64 KB user 上下文。
   - 压缩超限时，优先删掉 `recent`、`companionMemory`、`learnedSkills`、`containerMemory`、`failureScene`——把真正决定智能的上下文蒸发了，留下庞大接口说明书。
2. **盲目重试与零因果反思**：
   - 12-25 建造 `large_oak_cabin.nbt` 案例中，模型改了 `maxBlocks: 32→24→16`、`clearSite`、`supplyChests`，但 7 次导航全都打向同一物理站位 `(87, 66, -10)`、位移全为 0，直到 `noProgress=6` 暂停；期间重复扫描 9,912 次方块耗时 18 秒。
   - 失败的大批次事件（42 KB）在上下文被裁剪成 `{ omitted: true }`，而 `read_evidence` 又拒绝 >12 KB 回读，形成“证据黑洞”（甚至连续 4 次重试读取同一份超限证据）。
3. **缺少确定性 Minecraft 生存知识引擎**：
   - Arc 6 实测中，伙伴 `food=0` 连续 7 轮找不到食物，把 `apple` / `glow_berries` / `melon_slice` / `carrot` 当方块名传给 `explore_for_resource` 频频触发 `UNKNOWN_BLOCK`，还把内置技能 `combat_engage` / `explore_for_resource` 传给 `run_learned_skill`。
4. **社交与行动调度耦合**：
   - 玩家在伙伴干活/跟随时随口问一句“你在干嘛”，`handle()` 立即 `epoch++; callAbort?.abort()`，抢占主决策通道甚至打断/停滞 `follow_player_for`。
5. **汇报与真实回执脱节**：
   - `respond` 自由生成文本缺乏程序事实门禁，实机反复出现“声称已做好木镐/已交付/已存箱/正在跟随”，但真实回执与背包增量不支持。
6. **世界模型停留在瞬时快照，缺乏空间记忆与共同注意力**：
   - 缺乏跨轮探索扇区记录（已搜索且枯竭区域）、空间失败热点黑名单，也缺乏持续的玩家行为/视线/需求跟踪（Joint Attention）。

---

## 2. SIM V3 总体架构：持续认知四流 + 独占身体

```mermaid
flowchart TB
  P[玩家消息与行为] --> EB[事件与感知入口]
  W[Minecraft 世界事件] --> EB

  EB --> WM[WorldModel 流 · 零 LLM<br/>空间扇区图 / 失败热点 / 玩家共同注意力]
  EB --> SR[L1 生存反射 · 零 LLM<br/>高优先级保命抢占]
  EB --> SS[PIANO 社交对话流 · 轻量快模型<br/>闲聊 / 进度问询 / 轻记忆 · 不打断干活]

  WM --> KG[MC 1.21.1 生存知识与可供性引擎<br/>Item↔Block↔Mob↔Biome 确定性映射]
  WM --> FL[Grounded Fact Ledger<br/>唯一事实账本 + 发言事实门禁]

  SS -->|读事实直接回复| CHAT[ChatTransport 出口]
  SS -->|任务/控制变更| ARB[L2 意图仲裁与编排<br/>AgentLoop]

  FL --> CP[Context Projector<br/>阶段化瘦身上下文 + 精简 Schema/卡片]
  KG --> CP
  FM[FailureMemory & StrategyGuard<br/>结构化故障摘要 + 语义重复拦截 + 反事实引导] --> CP

  CP --> L3[L3 决策与反思大脑<br/>显式短思考 thought/diagnosis/hypothesis]
  L3 --> FM
  FM -->|通过策略门禁| ARB

  ARB --> L1[L1 技能 / 建造引擎 / 沙箱脚本]
  SR --> L0
  L1 --> L0[L0 TaskScheduler → ActionController → 唯一 ActionExecutor]
  L0 --> W
  L0 --> FL
  L0 --> FM
```

### 五大核心变革

1. **认知减负与阶段化上下文投影（`src/cognitive/context-projector.ts`）**：
   - 彻底消除每轮把 74 KB 完整 JSON Schema 塞入 system prompt 和 17.5 KB 完整技能参数塞入 user context 的反模式，改为 **紧凑契约说明 + 按 `trigger`（`player_message` vs `goal_step`）动态裁剪的精简 Action/Skill Card**，system + 静态目录压缩 **70%+**。
   - 决策输出新增可选轻量结构化认知字段：`thought`（简短局势判断）、`diagnosis`（失败根因分析）、`hypothesis`（下一步策略假设与预期验证），让模型真正“先想清楚再动手”。
   - 压缩优先级重排：永不丢弃 `factLedger`、`failureDigest`、`excludedStrategies`、`affordances`。
2. **显式反思与不可绕过的策略拦截器（`src/cognitive/failure-memory.ts`）**：
   - 每次批次/技能/查询失败自动由程序提取结构化 `FailureDigest`（阶段、错误码、起止坐标、位移、世界变化、局部障碍、策略签名），避免被 `{ omitted: true }` 吞掉；同步升级 `read_evidence` 支持摘要/分片回读，消灭 `EVIDENCE_OUTPUT_TOO_LARGE` 死循环。
   - `StrategyGuard` 基于语义策略签名（目标坐标/资源/技能+失败阶段+局部世界指纹，忽略 `maxBlocks`/`purpose`/`targetRef` 等表层微调）拦截无效重复调用，并注入**反事实纠偏指令**强制切换策略。
   - 将进度拆分为 `taskProgress` / `infoProgress` / `strategyProgress`，防空转也防误杀合理探索。
   - 建造引擎（`src/building/builder.ts`、`placement.ts`）内置失败站位黑名单、同层替代站位与替代可施工方块切换，并消除双倍全图 `inspect_block` 扫描。
3. **确定性 Minecraft 生存知识与可供性引擎（`src/cognitive/mc-knowledge.ts`）**：
   - 内置 1.21.1 物品↔来源方块↔掉落生物↔采集方式映射（如 `sweet_berries → sweet_berry_bush`、`glow_berries → cave_vines`、`melon_slice → melon`、`apple → oak_leaves/dark_oak_leaves`、`beef → cow` 等）。
   - 零 LLM 实时计算当前情境 `affordances`（如饥饿时自动扫描背包/已知箱子/附近浆果/作物/动物/水源，给出直接可执行方案）。
   - 修复 `explore_for_resource` 对物品名/生物名的智能指引并移除不存在的 `hunt_animals` 幻觉提示；`run_learned_skill` 误传内置技能名时提供精准拦截与策略黑名单。
4. **PIANO 式并发社交对话流（`src/cognitive/social-stream.ts`）**：
   - 玩家在任务或 `follow_player_for` 执行期间发消息时，优先由轻量 `SocialStream` 零打断分类：
     - 闲聊、问状态、问背包/坐标/记忆 → 直接依据 `FactLedger` 秒回，**绝不触发 `epoch++`、绝不取消当前动作或打断跟随**；
     - 明确改任务/插队/取消/到达开干 → 才交给 `AgentLoop` 仲裁。
5. **轻量空间世界模型 + 玩家共同注意力 + 事实门禁（`src/cognitive/world-model.ts`、`src/cognitive/fact-ledger.ts`）**：
   - `WorldModel` 持续记录 16×16 扇区探索记录与资源枯竭标记、空间失败热点、玩家轨迹/朝向/手持/危险状态（Joint Attention）。
   - `FactLedger` 生成不可篡改的当前事实账本（真实背包、本目标增量、真实运行中技能、最近失败动作），并在发言出口执行轻量 `verifySpeechAgainstFacts` 事实门禁，拦截“没跟却说正在跟”“没成功却说已放好/已做好”的幻觉回复。

---

## 3. 模块结构与并行开发划分

| 模块 | 职责 | 归属 |
|---|---|---|
| `src/cognitive/failure-memory.ts` | `FailureDigest`、语义策略签名、`StrategyGuard`、三层进度指标、大批次证据摘要 | Track 1 (Codex) |
| `src/cognitive/world-model.ts` | 16×16 探索扇区图、空间失败热点、玩家共同注意力（`PlayerContext`） | Track 1 (Codex) |
| `src/cognitive/fact-ledger.ts` | 真实事实账本 + 发言事实门禁（拦截虚假完成/跟随/交付汇报） | Track 1 (Codex) |
| `src/building/builder.ts` & `placement.ts` | 失败站位/方块黑名单、同层替代站位与替代方块回退、消除双倍 diff 扫描 | Track 1 (Codex) |
| `src/cognitive/mc-knowledge.ts` | 1.21.1 物品/方块/生物/食物知识图谱 + 情境可供性引擎 + 目标归一化 | Track 2 (Qoder) |
| `src/cognitive/social-stream.ts` | PIANO 并发非打断社交/问答流（支持快模型与确定性状态问答） | Track 2 (Qoder) |
| `src/cognitive/context-projector.ts` | 阶段化精简上下文、紧凑 Schema/Skill Card 投影、高价值字段保护 | Track 2 (Qoder) |
| `src/companion-work-skills.ts` | 接入 `mc-knowledge` 目标归一化与指引修复（清理 `hunt_animals` 幻觉提示） | Track 2 (Qoder) |
| `src/agent-*.ts` & `src/runtime.ts` | Phase 2 统一总装、`sim-v3-1` 提示词/Schema 升级、跨 Agent 评审与全量实机验收 | Phase 2 集成 (Codex + Coordinator) |

---

## 4. 量化验收标准（离线单测 + 真实 1.21.1 + 真实 DeepSeek）

1. **认知减负**：单轮 system + 静态目录体积较 `sim-v2-37`（~119 KB）降低 **>= 65%**，且压缩时 `factLedger` / `failureDigest` 零丢失。
2. **零盲目重试**：模拟与真服复现 `build_blueprint` 门口卡住场景，触发替代站位或策略切换，**0 次原样重复失败导航**，消除双倍 1,652 格全图扫描。
3. **生存常识接地**：真服 `food=0` 饥饿场景，**0 次 `UNKNOWN_BLOCK: apple/glow_berries`**，主动利用浆果/动物/箱子/农田找到并吃下食物。
4. **并发社交不打断**：真服 `follow_player_for` 或采集中途玩家闲聊/问状态，**0 次取消在途技能**，回复内容与真实 `FactLedger` 一致。
5. **事实门禁**：失败的放置/合成/跟随场景下，模型不得向玩家谎报已完成或正在跟随。
6. **回归零退化**：`pnpm build`、`pnpm schema`、`pnpm prompts:export`、`pnpm test` 100% 全绿，并在真实 1.21.1 原版服 + 真实 `deepseek-chat` 完成 V3 端到端实机验证与 `SIMCompanion` 重启上线。
