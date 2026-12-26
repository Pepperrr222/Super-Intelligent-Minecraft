# 理想大脑结构设计（提案）

> **状态：理想设计提案；其中 §4.4 的 P-A（生存反射 + 世界刺激输入独立）已于 2026-11-12 增量落地到 V2 代码（窒息反射已干净实机验收，重伤/饥饿反射仅模拟测试），其余仍为提案。** 这是一份 clean-sheet（不受现有代码约束）的理想结构，范围**核心优先**：单 Bot、单活动目标，把决策循环、技能、记忆、长程规划做扎实；多目标并行、跨任务经验学习、多 Bot 协调只预留接口（见 §9）。
>
> 它回答一个问题：**怎样设计一个良好运行、反应快、灵活、玩家便利、有记忆、需要时能长程规划的大脑。** 与 `brain-architecture.md`（记录当前 V2 事实）区分开：本文件是目标蓝图，不是现状。

---

## 0. 设计目标与第一性原理

### 0.1 六个质量目标

| 目标 | 含义 | 主要威胁 |
|---|---|---|
| 良好运行 | 可靠、不卡死、不假完成 | 双控、幻觉验收、失控重试 |
| 反应较快 | 玩家感知延迟低 | 每动作都问 LLM |
| 灵活 | 能处理任意新请求 | 硬编码任务 |
| 玩家便利 | 自然语言、不用催、可打断 | 要玩家重复指令、JSON |
| 有记忆 | 跨动作/跨重启持久 | 上下文爆炸、把记忆当事实 |
| 按需长程规划 | 复杂多阶段任务 | 一次性空想 50 步、无刹车 |

### 0.2 三条第一性原理

1. **LLM 是慢且会幻觉的顾问，不是电机控制器。** 一次调用 0.5~3 秒、无状态、会编造。所以 LLM 只坐在**决策点**，快而可靠的工作交给确定性程序。
2. **完成由程序验收，不由模型自夸。** 请求发出 ≠ 客户端观测 ≠ API 完成 ≠ 任务成功。模型说"做到了"必须被程序证据复核。
3. **一切有界、可取消、可观测、可恢复。** 预算封顶防失控，处处检查取消，写前持久意图防重复执行，每步留证据可复盘。

> 核心一句话：**把大脑分成快慢不同的层，LLM 只在顶层被咨询，下面全是确定性程序在跑。**

---

## 1. 总览：四层执行 + 横切支撑

```mermaid
flowchart TD
  subgraph 横切支撑
    MEM[记忆系统<br/>工作/情景/语义/持久]
    PER[感知与接地<br/>观测·ref·证据分级]
    VAL[校验与安全<br/>schema·前置·预算]
    OBS[可观测性<br/>事件日志·延迟指标]
  end

  U[玩家消息] --> INT[交互层<br/>权限·限流·去重·异步回执]
  STIM[世界刺激<br/>受伤·窒息·危险·机会] --> PER
  INT --> EX[编排层 L2<br/>事件驱动单写者·控制流·预算·对账·抢占仲裁]
  PER -.->|刺激入队·独立于任务| EX
  EX -.->|咨询 1 次/决策点| LLM[决策层 L3 · 仅LLM<br/>理解·选工具·解释·判断完成]
  LLM -.->|Decision| VAL
  VAL --> EX
  EX -->|分派·选技能| SK[技能层 L1<br/>有界程序：观察→行动→验收]
  EX -->|分派·阶段| PL[阶段解释器 L1<br/>有界图·节点间 0 调用]
  EX -->|stop/pause/保命反射 0 调用| BODY
  SK --> BODY[身体层 L0<br/>单一租约·原生动作·取消]
  PL --> BODY
  BODY --> PER
  PER --> MEM
  EX <--> MEM
  EX --> OBS
  BODY --> W[Mineflayer → 服务器]
  W --> PER
```

### 时间尺度表（"反应快"的总开关 = LLM 调用频率）

| 层 | 时间尺度 | 调 LLM？ | 职责 | 类比 |
|---|---|---|---|---|
| **L0 身体** | 毫秒 | 否 | 单动作执行、单一租约、取消、前置检查、安全快路径 | 脊髓反射 |
| **L1 技能 + 阶段解释器** | 秒 | 0 内部调用 | 有界确定性程序，内部多动作连续跑 | 肌肉记忆 |
| **L2 编排** | 秒 | 每决策点咨询 L3 一次 | 控制流、预算、对账、调度（唯一写者） | 指挥编排 |
| **L3 决策（仅 LLM）** | 秒~偶尔 | 本身即 LLM | 理解、选下一步、解释结果、判断完成（只产出决定） | 思考战术 |

**理想调用次数**：聊天 1 次；一个任务 ≈ 建目标 1 次 + 每决策点 1 次 + 完成 1 次。技能/阶段内部**零调用**。所以"砍 10 原木"≈ 3 次调用，而非 30 次。

---

## 2. 各层职责与边界

### L0 身体层（body）
- **单一写入租约**：每个 Bot 只有一个执行器，杜绝两个插件抢身体。
- 原生动作原语：move/dig/place/craft/equip/navigate/...，每个带前置检查与证据分级。
- **取消感知**：每个多步异步动作在继续产生副作用前检查取消；原生操作未结束前不释放租约。
- **安全反射**：stop/pause 走本地快路径，0 模型调用，立即生效。
- 边界：不规划、不选目标、不自动重试。

### L1 技能层（skills + 阶段解释器 planner）
- **有界确定性程序**：把"观察→接近→挖→拾→核对背包"打包，一次 LLM 选择，内部跑十几个动作。
- 每个技能声明：参数 schema、预算成本（预留最坏情况动作额度）、前置条件、**后置验收**（背包增量/距离/方块状态）、失败码、版本可用性。
- **阶段解释器也在这层**：执行 L3 生成的有界阶段图（value/query/act/branch/foreach/repeat/end），节点间零模型调用。它和技能同类——都是确定性执行，不是 LLM。
- 例：`gather_wood`、`collect_items`、`craft_item`、`navigate_to`、`store_items`、`approach_player`、`follow_player_for`。
- 边界：只做有界的事，不做开放任务；失败先对账，不盲目重试。

### L2 编排层（executive / loop）
- **事件驱动单写者循环**：消息、世界事件、定时器唤醒；只有这个循环提交动作（唯一写者）。
- 拥有控制流：维护目标、预算、进度、未确认操作（pendingBatch）、阶段游标。
- **向上咨询 L3** 拿决定，**向下分派 L1/L0** 执行；失败恢复与重启对账。
- **输入独立接收 + 抢占仲裁**：玩家消息与世界刺激永远在线入队（不阻塞任务）；反射级硬抢占走快路径，语义级咨询 L3 产出仲裁决定，GoalArbiter 管目标栈（§4.4）。
- 边界：不自己选目标语义（交给 L3），不直接执行原生动作（交给 L0）。

### L3 决策层（deliberation，仅 LLM）
- **唯一决策模型**：理解消息、维护目标语义、选下一步查询/技能/阶段、解释结果、判断完成。
- 输出受 **JSON Schema 约束**（不许自由文本/代码/长篇内心独白），低温度（0.1），输出上限（5000 token）。
- **只产出决定，不执行**：包括"生成一个 plan 决定"；计划的实际执行交给 L1 阶段解释器（节点间零调用）。
- 边界：不操作 Bot，不提交动作，不直接依赖 L1/L0（只依赖契约）；决定由 L2 校验后分派执行。

### 横切支撑
- **感知与接地（perception）**：观测、统一短期 ref、证据分级。
- **记忆（memory）**：四层存储 + 压缩 + 按需检索（§5）。
- **校验与安全（validation）**：schema 校验、接地检查、前置条件、版本能力裁剪、预算。
- **可观测性（observability）**：每个决定/动作/证据落事件日志，量延迟与调用次数。

---

## 3. 核心数据契约（理想化 TypeScript）

> 这些是模块间的"接口语言"。契约稳定，实现可换。

```typescript
// ── 目标：玩家要求的持久载体 ──────────────────────────
type Goal = {
  id: string;
  owner: string;
  originalRequest: string;      // 完整原话，永不改写
  messages: Message[];          // 后续补充/纠正
  objective: string;            // 模型归纳的目标
  criteria: Criterion[];        // 可验收要求（核心）
  assumptions: string[];        // 有界合理假设
  status: 'active' | 'waiting_world' | 'waiting_player' | 'reconciling'
        | 'paused' | 'preempted' | 'completed' | 'failed' | 'cancelled' | 'blocked';  // preempted：被插队暂停，入目标栈（§4.4）
  budget: Budget;
  remaining: string[];          // 未完成事项
  pendingBatch?: PendingBatch;  // 写前持久意图（崩溃安全）
  stage?: StageState;           // 当前阶段游标
  assessment?: Assessment;      // 最近一次验收
  revision: number;             // 每次修订递增，作废旧模型输出
};

// 要求 = 自然语言 + 可选的程序验收条件
type Criterion = {
  id: string;
  text: string;                 // 玩家要求原文
  checks?: Check[];             // 全部成立才可自动完成；决策输出中必须带 checks 或显式 unverifiable:true，缺省只存在于存储的历史目标
  unverifiable?: true;          // 显式声明无法程序核验：完成需玩家核实；不得用于可用 check 表达的要求
};

// 程序可执行验收条件（白名单，模型不能凭空发明）
type Check =
  | { kind: 'inventory_at_least'; item: string; count: number }
  | { kind: 'collected_at_least'; item: string; count: number } // 本目标 collect_items 记录的真实增量，程序累加核对
  | { kind: 'block_is'; position: Vec3; name: string; dimension: string }
  | { kind: 'position_near'; position: Vec3; dimension: string; distance: number }
  | { kind: 'equipment_is'; destination: EquipSlot; item: string }
  | { kind: 'player_near'; player: string; distance: number }
  | { kind: 'health_at_least'; health: number }
  | { kind: 'dimension_is'; dimension: string };

type Budget = { calls: number; operations: number; activeMs: number; deadline: number };

// ── LLM 输出：受 Schema 约束的结构化决定 ───────────────
type Decision =
  | { kind: 'goal'; mode: 'new' | 'amend' | 'replace' | 'preempt' | 'queue'; objective: string; criteria: Criterion[]; assumptions: string[] }  // preempt/queue 见 §4.4
  | { kind: 'respond'; text: string }
  | { kind: 'control'; action: 'cancel' | 'pause' | 'resume' }
  | { kind: 'ask'; question: string; reason: string }
  | { kind: 'query'; query: Query }                 // 只读知识
  | { kind: 'read_evidence'; ids: string[] }        // 按需回读历史证据
  | { kind: 'propose'; purpose: string; operations: Operation[] }  // 1–4 个动作
  | { kind: 'skill'; purpose: string; invocation: SkillInvocation }
  | { kind: 'plan'; plan: StagePlan }               // 可选有界阶段
  | { kind: 'reconcile'; evidenceIds: string[]; explanation: string }
  | { kind: 'wait'; reason: string; milliseconds: number }
  | { kind: 'blocked'; reason: string }
  | { kind: 'finish'; assessment: Assessment };

// ── 证据：分级事件，完成验收的依据 ─────────────────────
type Evidence = {
  id: string; goalId: string; revision: number; at: number;
  kind: 'observation' | 'query' | 'batch';
  grade: 'request_sent' | 'client_observed' | 'api_complete' | 'task_verified';
  data: unknown;
};

// ── 技能卡：技能的自描述契约 ───────────────────────────
type SkillCard = {
  id: string;
  params: JsonSchema;
  budgetCost: number;           // 预留最坏情况动作额度
  available: (version: string, caps: string[]) => boolean;
  precondition: string;         // 执行前必须成立
  postcondition: string;        // 如何验收（背包增量/距离/方块）
  failureCodes: string[];
};

// ── 阶段图：程序执行的有界规划 ─────────────────────────
type StagePlan = {
  purpose: string;
  entry: string;                // 入口节点 id
  guards: Check[];              // 世界事件使约束失效则中断
  maxOperations: number;        // 动作上限
  maxDurationMs: number;        // 时间上限
  nodes: StageNode[];           // value/query/act/branch/foreach/repeat/end
};
type StageNode =
  | { id: string; kind: 'value'; value: Json; next: string }
  | { id: string; kind: 'query'; query: Query; bindings: Binding[]; next: string }
  | { id: string; kind: 'act'; operation: Operation; bindings: Binding[]; next: string }
  | { id: string; kind: 'branch'; test: Comparison; yes: string; no: string }
  | { id: string; kind: 'foreach'; from: Path; limit: number; body: string; next: string }
  | { id: string; kind: 'repeat'; maxIterations: number; body: string; next: string }
  | { id: string; kind: 'end'; outcome: 'stage_complete' | 'needs_decision'; reason: string };
```

**契约设计要点**
- `Criterion.checks` 是"良好运行"的命门：把自然语言要求翻译成程序可复核的条件；翻译不了的保留文本、等人工核实，**绝不偷偷删减要求**。
- `Decision` 是封闭联合：模型只能输出这些 kind，程序按 schema 校验，非法即拒绝（最多补一次 correction）。
- `Evidence.grade` 强制区分"发出请求"和"任务成功"，验收只认高级别证据。
- `revision` 让新消息能作废旧模型输出，避免迟到结果污染新目标。

---

## 4. 决策循环（心脏）

### 4.1 时序

```mermaid
sequenceDiagram
  participant P as 玩家
  participant INT as 交互层
  participant EX as 编排循环 L2
  participant LLM as 决策层 L3（仅LLM）
  participant VAL as 校验
  participant SK as 技能/阶段/身体
  participant MEM as 记忆/感知

  P->>INT: "帮我砍10个原木"
  INT->>EX: 权限/限流/去重通过
  EX->>MEM: observe() 刷新快照
  EX->>LLM: trigger=player_message（调用1）
  LLM-->>EX: goal{criteria:[inventory_at_least oak_log 10]}
  EX-->>P: "开始执行：…"（首批提交时反馈，不再单独发"收到"回执）
  loop 自动续跑，直到完成/等待/暂停
    EX->>MEM: observe() + 压缩工作上下文
    EX->>LLM: trigger=goal_step（调用2）
    LLM-->>EX: skill{gather_wood} 或 query+propose
    EX->>VAL: schema/接地/前置/预算校验
    VAL-->>EX: 通过
    EX->>SK: 运行技能（内部多动作，0 调用）
    SK->>MEM: 真实背包增量证据
    EX->>LLM: trigger=goal_step（调用3）
    LLM-->>EX: finish{assessment}
    EX->>MEM: 程序重跑 checks 复核
    MEM-->>EX: inventory oak_log>=10 ✓
  end
  EX-->>P: "砍好了，背包里10个原木"
```

### 4.2 伪代码

```text
on event(message | world_change | timer):
  if closed or storage_failed: return
  if inbox 非空:
     consumeMessage()                 # trigger=player_message：理解→建/改目标
     continue
  goal = state.goal
  if 非开放目标 or status ∉ {active, reconciling}: return
  if 预算耗尽 or 超 deadline: pause("额度用完，发'继续'开下一轮"); return
  if body.busy: wait(25ms); continue   # 等原生操作释放租约

  step():
     observe()                         # 刷新世界快照，更新 noProgress
     if noProgress > N: pause("连续无进展"); return
     ctx = buildContext(trigger=goal_step)   # 压缩工作记忆，保留原话/要求
     decision = LLM.decide(ctx)              # ← 唯一一次模型调用
     if not validate(decision): record(error); return   # schema+接地+前置
     dispatch(decision):
        query / read_evidence → perception / memory
        skill   → skills.run()               # 内部多动作，0 调用
        propose → body.runBatch(1–4 动作)
        plan    → planner.runStage()         # 整段解释器，0 调用
        finish  → verifyAssessment()         # 程序重跑 checks，模型 met 不能覆盖 false
        wait    → scheduleWake(ms)
        ask / blocked / respond → interaction
     save()                              # 持久化进度
  loop
```

### 4.3 六个关键性质

1. **单写者**：只有循环提交动作，模型只产出决定。并发安全。
2. **事件驱动**：消息/世界事件/定时器唤醒，等待时不空转。
3. **自动续跑**：工具结果回来自动进下一轮，玩家不用催。
4. **处处可取消**：每个 await 前检查 epoch/取消；新消息作废旧输出。
5. **写前持久意图**：提交动作前先持久化 `pendingBatch`，崩溃重启后先对账再继续，绝不重放。
6. **预算封顶**：calls/operations/activeMs/deadline/noProgress/重规划上限，任一触顶即暂停保留进度。

### 4.4 输入独立与抢占仲裁

**核心原则：接收独立，执行单写者。** 玩家消息与世界刺激永远在线入队，接收/分诊不阻塞任务；但"对输入做出反应"仍经单写者仲裁——独立的是"耳朵永远开着"，不是"手同时干两件事"。否则两个写者抢身体，破坏分层。

> 实现起点：玩家消息接收已独立（handle 入 inbox + epoch++ 打断在飞调用，批处理间隙也消费）；世界刺激目前只在 `waiting_world` 唤醒，任务进行中进不来；正在跑的单个原生动作只有硬控制（control）能中断。本节把这三点补齐。

**① 输入通道：永远在线 + 三级优先级**

interaction（玩家消息）与 perception（世界刺激）是两个永远在线的入口，输入塞进同一事件队列由 L2 drain，按紧急度分级：

| 级别 | 例子 | 处理 | 调用 |
|---|---|---|---|
| 反射级（硬抢占） | 窒息/快死、玩家"停/取消" | L2 本地快路径，cancel-aware 抢占身体 | 0 LLM |
| 语义级（仲裁） | "别砍树去挖铁"、苦力怕靠近、发现钻石 | L2 咨询 L3 产出仲裁决定 | 1 LLM |
| 背景级（不打断） | 闲聊、低优先观察 | 排队 / 异步回执，身体继续 | 0~1 |

反射级不等 LLM（保命要紧），语义级才叫模型，背景级不抢身体。低优先不能饿死高优先；反射级不能被语义仲裁拖延。

**② 反射级：保命反射 + 升级**

保命反射是一张固定的"刺激→反应"表（脊髓反射弧，0 LLM，不规划）：

| 刺激（perception 检测） | 阈值 | 固定保命反应（L0 原语） |
|---|---|---|
| 窒息 oxygen 持续↓ | < 安全值 | 立即上浮 / 离开水 |
| 着火 | onFire | 离开火方块 / 进水 |
| 受伤 health 骤降 | 单次掉血 > X | 中断当前动作 + 后退拉开距离 |
| 饥饿 food↓ | < 阈值 | 吃背包里最好的食物 |

- **反射不是第二个写者**：它是 L2 单写者循环的高优先级快路径（同玩家 stop/pause），反应动作仍是 L0 保命原语，经同一租约执行。
- **抢占靠取消感知**：当前原生动作不能被提前释放租约（§7.3）；反射置中断标志，当前动作在下一安全点让位，反射动作再上；反射动作本身短且 cancel-aware。
- **只"保命一下"，不接管目标**：不会"想办法逃出洞穴"（那是 L3 规划）；保命后交回 L2。
- **连续反射 → 升级**：单次反射静默（0 调用）；L2 在滑动窗口计数（次数/频率/类型，确定性 0 LLM），"同一反射 N 秒内 ≥ M 次"或"health 持续 < X"即成模式 → *软升级*（`survivalAlert` 注入下一次决策点 context）或 *硬升级*（主动唤醒一次 L3，trigger=survival_alert，重规划撤退/换路线/改目标）。防抖 + 冷却，绝不每次反射都叫 LLM。

**③ 语义级：GoalArbiter 仲裁决定**

仲裁不发明新契约，而是扩展 §3 的 `Decision.goal.mode`（L3 产出决定，L2 的 GoalArbiter 执行）：

| mode | 含义 | 目标栈动作 |
|---|---|---|
| `new` | 新建（无当前目标） | — |
| `amend` | 并入当前（≈merge） | 修订当前 criteria |
| `replace` | 替换：放弃当前换新 | 当前→cancelled/failed，新目标 active |
| `preempt`（新增） | 插队：暂停当前→先做新的→恢复 | 当前→preempted 压栈，新目标 active |
| `queue`（新增） | 排队：当前做完再做 | 新目标入队，当前不变 |

`continue` = 不产出 goal 决定、照常 goal_step；`respond` = 已有 `{kind:'respond'}`。两种触发走同一 schema：

- **玩家显式请求**："先去做X" → trigger=player_message，L3 理解 X 语义 + 抢占意图 → preempt/replace。
- **LLM 自主判断**：保命反射升级 / 当前目标连续失败不可行 / 发现更紧急的事 → trigger=stimulus，L3 自己产出 preempt/replace。

LLM 自主抢占完全符合"L3 只产出决定、L2 执行"——只是触发源从玩家消息换成刺激，不需要新层。GoalArbiter 接口见 §9.2。

**④ 抢占机械：暂停-保存-对账-切换-恢复**

```text
preempt(current, next):
  1 置中断标志 → 当前原生动作 cancel-aware 在安全点让位（复用 control 的 controller.stop）
  2 对账 reconcile 确认身体真实状态（pendingBatch 未确认绝不能直接切，§7.3）
  3 current 存 durable（进度+游标）→ 标 preempted → 压入目标栈
  4 切 next 执行（单写者照常）
  5 next 完成 → pop current → 先观察对账 → 从进度恢复（标 active）
```

插队/替换需要**目标栈**（多目标管理），超出单目标核心；保命反射只是"暂停当前→自救→恢复当前"，单目标内即可。

**⑤ LLM 自主抢占护栏**

- **玩家硬控制永远最高**：stop/cancel 本地快路径，LLM 不能否决、不能延迟。
- **自主触发受限**：只在保命升级 / 目标已不可行 / 玩家事先授权"你看着办"时才允许自主 replace/abandon；"发现钻石"默认 queue 或先问玩家。
- **告知 + 可否决**：自主替换必须异步回执"我先去X了，因为Y"，玩家能否决/恢复。
- **防横跳**：仲裁冷却 + 单位时间抢占上限 + 重规划上限，避免反复切换目标。
- **预算**：自主仲裁调用计入预算，不能无限叫 LLM 仲裁。

**⑥ 分期与权衡**

- **核心内（单目标）**：输入独立接收 + 反射级抢占 + 玩家硬控制。
- **进阶（GoalArbiter）**：语义仲裁 + 目标栈 + LLM 自主插队/替换。
- **权衡：自主性 vs 可预测性**。给 LLM 自主抢占权让它更"活"，代价是可能违背玩家意图、横跳、难预测。默认保守——玩家显式抢占 + 保命反射先行，LLM 自主抢占作为需授权的进阶能力。

**⑦ 实现状态（2026-11-12，P-A 已落地；窒息反射已实机验收，其余仅模拟测试）**

P-A = 本节 ① 输入独立 + ② 保命反射的确定性部分。代码：`src/survival.ts`（纯反射弧）+ `src/agent-loop.ts`（`checkSurvival`/`runReflex` 集成）。逐项对照，诚实标注偏差：

| 设计项 | 状态 | 实现 / 偏差 |
|---|---|---|
| ① 输入独立接收 | 已落地 | 世界事件回调 + `pollMs` 定时轮询都触发 `checkSurvival`，与目标状态无关（idle/waiting/active 均检测）；`run()` 顶部最高优先处理 `pendingReflex`。玩家消息入 inbox 独立不变。 |
| ② 窒息反射 | 已落地 + **实机验收** | `oxygen<=6` → `move ['jump'] 1500ms` 上浮；最高优先（dominance），冷却期内直接返回不降级到其它反射。真实服务器浅水池诱导溺水 oxygen 20→6→反射上浮→恢复 15，0 模型调用、存活（logs/survival-reflex-live.json）。 |
| ② 受伤反射 | 已落地（有偏差） | `health<=6` → cancel-aware 中断当前动作 + `move ['back'] 800ms`。**偏差：用绝对阈值，不是设计的"单次掉血>X"增量；后退是盲退短距，不是朝安全方向定向逃离。** |
| ② 饥饿反射 | 已落地 | `food<=14` 且背包有食物 → `equip` 最优食物（foodPoints 最高）到 hand + `consume`；无食物则不动。 |
| ② 着火反射 | **未落地** | snapshot 无 `onFire` 字段，暂无法检测；进水/离火反应未实现。 |
| ② 连续反射→升级 | **仅计数钩子** | `recentCount()` 滑动窗口计数写进反射 memory 事件的 `recentReflexes`；**未接 L3**（无 `survivalAlert` 注入、无主动唤醒重规划）。软/硬升级属 P-B。 |
| ③ GoalArbiter 仲裁 | **未落地** | `Decision.goal.mode` 仍只有 `new/amend/replace`；`preempt/queue` 未加。属 P-B。 |
| ④ 目标栈 / 抢占机械 | **未落地** | 无多目标栈、无 preempted 压栈/恢复。保命反射只在单目标内"暂停→自救→交回"。属 P-B/P-C。 |
| ⑤ LLM 自主抢占护栏 | **未落地** | 无自主 replace/abandon、无仲裁冷却/上限。属 P-C。 |

**落地要点（守住分层与单写者）：**

- **0 LLM、无提示词/schema 改动**：`survival.ts` 是确定性纯函数，不碰 bot、不碰租约；提示词 manifest 哈希不变，无需重新审批。反射在模型等待审批时也能保命。
- **反射不是第二个写者**：`checkSurvival` 在 worker 之外只读感知 + cancel-aware `scheduler.stop`/`controller.stop` + 置 `pendingReflex` 标志；真正的保护性**写**发生在 `run()`→`runReflex` 内，经同一 `scheduler→controller→executor` 单租约。
- **不提前释放租约**：`runReflex` 等当前原生动作让位（最多 3000ms），仍占用则记 `REFLEX_LEASE_BUSY` 返回，绝不强抢（§7.3 / executor 语义）。
- **不耗目标预算**：反射是独立 `reflex-${uuid}` 任务（priority 1000、deadline +10s），不计入当前目标的 calls/operations 预算。
- **交回 L2 对账**：被中断目标若有 `pendingBatch`，反射后置 `status='reconciling'` 并 save，由 L2 下次决策点对账，不直接切目标。
- **默认开启**：`survival:false` 关闭；`pollMs:0` 仅事件驱动。
- **验证口径**：386 项模拟测试通过（本轮 +16：12 反射单元 + 4 集成，含 mid-task 抢占保留租约断言），`pnpm build` 通过；**窒息反射已干净实机验收**（真实溺水→上浮→恢复，0 LLM，见 PROJECT_STATUS 顶部条目），重伤/饥饿反射仍仅模拟、未实机诱导，着火/升级/仲裁均未实现。

---

## 5. 记忆系统（四层）

```mermaid
flowchart LR
  W[工作记忆<br/>当前目标近期上下文<br/>字节预算·压缩] -->|超预算归档| E
  E[情景记忆<br/>完整事件日志<br/>持久·按id回读] -->|蒸馏| S
  S[语义记忆<br/>配方/容器/地标/偏好<br/>线索·需重新观察] -->|指导| W
  D[持久记忆<br/>目标+进度+pendingBatch<br/>跨重启·恢复对账] -.->|载入| W
```

| 层 | 存什么 | 生命周期 | 关键机制 |
|---|---|---|---|
| **工作记忆** | 当前目标近期观测/结果/错误 | 单任务 | 字节预算（~64KB）压缩，加 `omitted` 标记，`evidenceIndex` 按需回读 |
| **情景记忆** | 完整 append-only 事件日志 | 持久 | 每条证据有 id，`read_evidence` 回读详情 |
| **语义记忆** | 配方、容器位置、世界地标、玩家偏好 | 长期 | 蒸馏的事实；**是线索不是事实**，用前重新观察 |
| **持久记忆** | 目标 + 进度 + pendingBatch | 跨重启 | 载入后先观察对账，再允许新写操作 |

### 两条铁律
1. **压缩但不丢核心**：超预算时压缩工作上下文，完整证据仍可回读；玩家原话和每项要求永不删除。
2. **记忆是线索，不是事实**：语义记忆说"上次箱子里有铁"，**必须重新观察**才能当当前事实。当前观测永远优先于历史记忆。这是防幻觉的命门。

### 工作上下文打包（buildContext）
```text
{
  promptVersion, goal(原话+要求+进度),
  freshEvidenceId(当前观测), lastTool(最近工具结果), lastFailure(最近错误),
  evidence(近6条，超12KB则omitted), evidenceIndex(近64条索引),
  catalog(版本可用动作), skills(技能卡), queryContracts(查询契约),
  craftingKnowledge(配方), containerMemory(容器线索), recent(近期聊天)
}
→ packAgentContext(payload, maxBytes)  // 按字节预算压缩，保留核心
```

---

## 6. 长程规划（需要时才规划）

### 6.1 层级分解
```text
目标 Goal
  └─ 验收要求 Criteria（绑定程序 checks）
       └─ 阶段 Stage（有界图，程序执行）
            └─ 技能 Skill（有界程序）
                 └─ 动作 Action（原生原语）
```

### 6.2 原则
- **不一上来空想全程**：世界会变，长计划脆。只规划下一个有界阶段，跑完看真实结果再决定。
- **生成与执行分离**：L3 只负责*生成*阶段图（一个 plan 决定），L1 阶段解释器负责*执行*。节点 value/query/act/branch/foreach/repeat/end，`bindings` 把前节点真实结果绑到后节点参数；节点间**零模型调用**；未知路径或动作失败即中断交回 L2/L3。
- **增量 + 有限重规划**：失败带真实错误码回到决策层，修正参数/重新观察/换方法；重规划有上限，不原样重试。
- **预算与检查点**：每阶段有 maxOperations/maxDurationMs/guards；进度持久化，重启对账后继续。

### 6.3 何时用 plan vs 多轮 propose
- 能明确描述的**重复阶段**（遍历 N 个目标、循环采集）→ `plan`。
- 复杂选择、难以表达成图 → 直接 `query`/`propose` 多轮完成，不强行画图。
- `stage_complete` 只结束阶段，**不等于玩家任务完成**；完成仍走 finish + 程序验收。

---

## 7. 接地、证据与失败恢复

### 7.1 接地（grounding）
- 观察到的方块/实体统一用程序生成的 **ref**（短期，~30 秒有效），模型不用数字 id/UUID/编造字符串。
- ref 过期/实体消失/方块变化 → 重新观察，不重放旧引用。
- 坐标/容器/玩家名必须出现在玩家消息或观察中，否则要求澄清。
- **走近不证明拾取，挖掉不证明获得**：以背包变化 + 新实体观测确认。

### 7.2 证据分级验收
```text
request_sent  →  client_observed  →  api_complete  →  task_verified
（仅发请求）     （客户端看到）      （API 完成）     （任务成功）
```
- `finish` 时程序复核：要求全覆盖 + 证据引用存在且属本目标 + 重跑 `checks`。
- 模型 `met` 不能覆盖程序的 `false/unknown`；缺 checks 的要求 → `waiting_player` 等人工核实。

### 7.3 失败恢复协议（崩溃安全）
```text
提交动作前：持久化 pendingBatch（意图）
动作完成且核对：清除 pendingBatch
崩溃/重启时 pendingBatch 仍在：
  → status=reconciling
  → 只能查询/读证据，不能新写操作或 finish
  → 引用"当前修订+动作结束后成功世界观察" reconcile
  → 连续 3 次对账证据无效 → 暂停，避免重复执行
```

---

## 8. 六项质量 → 机制映射

| 质量 | 落地机制 | 所在层 |
|---|---|---|
| 良好运行 | 单一租约 + 证据分级 + 程序 checks 验收 + 写前持久意图 + 取消感知 | L0/L2/横切 |
| 反应较快 | 本地控制/保命反射快路径 + 技能/阶段批量（0 内部调用）+ 异步回执 + 低温度/Schema 约束 | L0/L1/L3 |
| 灵活 | 技能目录 + 通用阶段图 + 按需查知识 + ref 接地 + 版本能力裁剪，不硬编码任务 | L1/L3 |
| 玩家便利 | 自然语言进出 + 自动续跑 + 输入独立接收 + 三级抢占仲裁（§4.4）+ 必要才澄清 + 玩家语言反馈 | 交互/L2 |
| 有记忆 | 四层记忆 + 字节预算压缩 + 按需回读 + 跨重启对账 + 记忆是线索 | 横切 |
| 按需长程规划 | 层级分解 + 有界阶段图 + 增量有限重规划 + 预算 + 检查点恢复 | L3 生成 / L1 执行 / L2 编排 |

---

## 9. 核心优先分期 + 先进接口

### 9.1 分期（每步都能跑能测）
| 阶段 | 内容 | 验收 |
|---|---|---|
| P1 | L0 身体：动作 + 单一租约 + 取消 + 证据分级 | 单动作实机冒烟 |
| P2 | L2 最小编排循环 + L3 单模型 + 校验 | 模拟世界跑通 query→propose→finish |
| P3 | L1 几个有界技能（最大的延迟/灵活性收益） | 技能实机验收背包增量 |
| P4 | 程序验收目标（criteria+checks） | 假完成被程序拦下 |
| P5 | 四层记忆 + 压缩 + 持久恢复 | 重启对账不重放 |
| P6 | L3 生成阶段图 + L1 解释器执行 + 预算 + 检查点 | 真实多阶段长任务跑通 |

### 9.2 先进功能：只留接口，核心期不实现
```typescript
// 目标栈 + 抢占仲裁（§4.4）：核心期单目标可暂停-恢复；插队/替换/LLM自主抢占属进阶
interface GoalArbiter {
  enqueue(g: Goal): void; pick(): Goal | undefined;
  preempt(current: Goal, next: Goal): void;   // 暂停当前→压栈→切新→完成后 resume
  replace(current: Goal, next: Goal): void;  // 放弃当前→换新
  resume(goalId: string): void;              // pop 栈→观察对账→恢复
}

// 跨任务经验学习：语义记忆写回钩子（核心期只读容器线索）
interface ExperienceSink { record(outcome: TaskOutcome): void; recall(ctx: Context): Hint[]; }

// 多 Bot 协调：共享知识总线（核心期单 Bot）
interface CoordinationBus { publish(fact: SemanticFact): void; subscribe(topic: string): void; }
```
> 先把 P1–P6 在真实服务器跑通几个长任务，用诊断台量出每任务调用次数与卡点，**再决定**要不要为"反应快"加缓存、为"灵活"加技能、为"经验"加写回。先量再优化。

---

## 10. 设计理由与权衡（为什么这样，不那样）

| 选择 | 理由 | 放弃的替代 |
|---|---|---|
| 单决策模型 | 少转述、少交接、少幻觉传递 | 主控/执行/验收多模型（交接复杂、慢） |
| LLM 只在决策点 | 反应快、省成本 | 每动作问模型（慢、僵、贵） |
| 程序验收完成 | 可靠、不假完成 | 模型自夸（幻觉） |
| 有界阶段图 | 快（0 内部调用）、可控 | 自由文本计划（不可执行、难校验） |
| 四层记忆 + 压缩 | 持久且不爆炸 | 全量塞上下文（超窗口、慢） |
| 记忆是线索 | 防幻觉 | 记忆当事实（编造库存） |
| 写前持久意图 | 崩溃安全、不重放 | 直接执行（重启重复副作用） |
| 预算封顶 | 防失控卡死 | 无界重试（跑飞） |
| 增量规划 | 适应世界变化 | 一次性全程计划（脆） |

**主要权衡**：单模型 + 每决策点用大模型，简单但每次决策都走大模型。若延迟成瓶颈，再考虑缓存/小模型路由/更多有界技能——但**不要过早优化**，先量数据。

---

## 11. 完整示例：砍10原木 → 做工作台 → 做木镐

```text
玩家："帮我砍10个原木，做个工具箱，再做出木镐"

调用1（player_message）→ goal:
  criteria:
    c1 inventory_at_least oak_log 10
    c2 inventory_at_least crafting_table 1
    c3 inventory_at_least wooden_pickaxe 1
  反馈：首批提交时"开始执行：…"（不再单独发"收到"回执）

阶段A（调用2 选技能）→ gather_wood 技能内部：
  observe→navigate→dig→collect→核对背包增量（0 内部调用）
  证据：oak_log +10

阶段B（调用3）→ query crafting_options(crafting_table)
  → propose craft crafting_table（用 4 木板，先 craft planks）
  程序验收 c2 ✓

阶段C（调用4）→ query crafting_options(wooden_pickaxe)
  → 需工作台：navigate 到工作台 → craft wooden_pickaxe
  程序验收 c3 ✓

调用5（goal_step）→ finish:
  程序重跑 c1/c2/c3 checks 全 ✓ → completed
  回执："砍了10原木，做好了工作台和木镐，都在背包里"

全程 ~5 次模型调用，玩家只说一句话，中间不用催，随时能喊停。
```

---

## 12. 模块清单与依赖方向

```text
interaction ─→ executive(L2 编排)
                 ├─咨询─→ deliberation(L3 决策/LLM) ─→ 仅契约
                 ├─校验─→ validation
                 ├─分派─→ skills(L1) ──┐
                 ├─分派─→ planner(L1) ─┼─→ body(L0) ─→ perception ─→ memory
                 ├─分派─→ body(L0) ────┘
                 └──────→ memory / observability
```

| 模块 | 层 | 职责 | 依赖 |
|---|---|---|---|
| interaction | 入口 | 聊天网关、权限、限流、去重、异步回执 | executive |
| executive | L2 编排 | 事件驱动单写者循环、预算、对账、恢复 | deliberation/validation/skills/planner/body/memory |
| deliberation | L3 决策 | LLM 客户端、提示词、Schema、解析、超时取消 | 仅契约（不依赖 body） |
| validation | 横切 | schema/接地/前置/版本能力/预算 | 契约 |
| skills | L1 执行 | 有界技能注册表 + 运行器 | body/perception |
| planner | L1 执行 | 阶段图解释器（确定性，0 内部 LLM） | body/perception |
| body | L0 身体 | 单一租约、原生动作、取消、证据 | perception |
| perception | 横切 | 观测、ref 注册表、证据分级 | — |
| memory | 横切 | 四层存储 + 压缩 + 检索 | — |
| observability | 横切 | 事件日志、延迟/调用指标 | — |

**依赖铁律**：`deliberation`（L3）只依赖契约，**绝不直接依赖 body/skills/planner**——模型永远不碰 Bot，只产出决定；只有 `executive`（L2）向上咨询 L3、向下经 L1/L0 执行。调用方向单调：L2 咨询 L3（唯一向上），L2 分派 L1，L1 调 L0，L0 调感知。这是单写者与可校验性的结构保证。

---

*本文件为理想化设计提案。落地时按 §9 分期，在真实服务器逐项验收；不把模拟测试当作实机验收，不把计划标为完成。*