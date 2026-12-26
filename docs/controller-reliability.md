# 控制与验收修复：sim-v2-10

**2026-11-26 sim-v2-16 真实模型验收复验：** DeepSeek + 本地 Minecraft 1.21.1 的 14 场景 **14/14 通过**。限时跟随由 `followed_for` 单次区间回执验收；显式箱子存入由 `container_deposited_at_least` 绑定物品、整数坐标、维度和背包/容器精确增量；常见维度别名与规范 ID 归一化后比较。40 格已加载坐标通过 `register_position → navigate` 到达，歧义箱子询问后停在 `waiting_player`。完整证据与边界见 [当前进度](../PROJECT_STATUS.md) 和 [实机手册](live-test.md)。

**2026-11-26 真实模型空转复验（历史 sim-v2-15）：** 基础体验基线为 9/12。程序新增的非推进守卫覆盖连续查询、`look`、`wait`；坐标目标另按未满足的 `position_near` 记录最佳距离，连续 6 次明显远离后拒绝继续盲目移动。定向实机中坐标任务从 35 秒无限 `active` 变为 26.4 秒 `paused`，模型说明坠落并请求协助，但没有到达，仍判失败。

**2026-11-25 实机复验：** 当前工作区的 Controller/Scheduler/技能取消与 Agent 控制链路在 Minecraft 1.21.1 通过：skills 30/30、agent 15/15。已验证暂停/恢复、停止、任务图、依赖、重试、deadline、租约释放、目标验收、采集账本、三类生存反射及 stop 使待执行反射失效。`collect_items` 的相邻拾取修复与附魔回执快照修复均有自动回归。完整证据见 `logs/all-live/all-current/all-live.{csv,jsonl}`。未调用真实 LLM；协议仍有两条非致命 `PartialReadError`。

2026-11-07。第一阶段实现；尚未接入 DSH、替换技能层或进行 Minecraft 实机验收。

## 已实现

### 取消与超时

`ActionExecutor` 保留调用方传来的 `ActionError`，普通无原因 abort 仍归类为取消。执行中达到截止时间，控制器和技能上下文保留 TIMEOUT/DEADLINE_EXCEEDED，不能误报玩家取消。取消结果可以先返回，但旧原生 Promise 未结束时仍持有租约，新动作得到 busy。

### 证据语义

`ActionController` 只有在提供了非空 postconditions 且全部通过时才标记 step_verified。无后置条件的普通步骤保留底层证据；技能结果成功也不自动升级证据。底层返回 interaction_sent/attack_sent 不代表世界效果已确认。

因此，旧版反馈中的 verified 可能变为 false；具体库存变化等底层事实仍保留。这是修正语义，不是把执行成功改为执行失败。

### 窗口恢复

新增原生与模型动作 `close_window`，没有参数。它在同一个 ActionExecutor 租约内关闭当前窗口，并检查客户端窗口是否消失；没有窗口时成功返回 closed=false。取消时不提前释放仍在执行的原生关闭请求。`snapshot.window` 返回 `{open,type?}`，便于查明 WINDOW_BUSY。

通用 activate_block / activate_entity / activate_entity_at 在发送请求前拒绝已知会打开 GUI 的容器、工作站或实体，返回 WINDOW_ACTION_REQUIRED。应使用 container_inspect/transfer、craft、furnace_*、trade 等专用动作，保持开窗、操作、关窗在同一租约内。普通门、按钮等非窗口交互仍可使用。

这个策略阻止了已确认的“通用右键先返回、之后开窗、后续动作持续 WINDOW_BUSY”路径；对旧版本遗留窗口提供显式恢复。专用 withWindow 的迟到开窗与取消清理继续沿用。**没有增加任意时刻自动关窗的后台线程，也没有宣称覆盖服务器插件自定义窗口、放置到可交互支撑块等所有潜在开窗来源。** 这些情况出现后可以再次观测并显式关闭；在实机验收前不能宣称通用窗口生命周期已完全解决。

### 程序验收

创建/修订目标时，每个 criterion 可绑定非空 checks 数组，所有检查必须同时成立。finish 仍由同一个决策模型提出，但只读验证器重新观测绑定条件，模型引用的证据不能覆盖程序的 false/unknown。检查详情和模型原判断同时保存在 assessment 事件，便于排障。

目前支持：

| kind | 含义 |
| --- | --- |
| inventory_at_least | 当前背包总量达到阈值 |
| inventory_at_most | 当前背包总量不超过阈值；数量异常时返回 unknown |
| collected_at_least | 本目标跨 revision 累计的受信任采集增量达到阈值；按批次 ID 去重，制作产物不计入 |
| followed_for | 一次成功跟随技能区间及匹配原生 follow 回执达到指定时长；不相加多个短区间 |
| container_deposited_at_least | 当前目标内成功 deposit 回执按物品、整数坐标和维度累计；每份回执必须背包与容器精确对账 |
| equipment_is | 指定装备槽具有指定物品 |
| player_near | 当前可观察玩家在指定距离内 |
| position_near | 当前维度和坐标距离满足条件 |
| block_is | 指定维度、位置的方块及可选属性符合条件 |
| dimension_is | 当前维度符合条件 |
| health_at_least | 当前生命值达到阈值 |

例：

```json
{
  "id": "diamonds",
  "text": "背包至少有10个钻石",
  "checks": [{"kind": "inventory_at_least", "item": "diamond", "count": 10}]
}
```

check 只在玩家消息创建或修订目标时设定，自主执行轮不得改写。旧存档没有 checks 仍可加载，模型声称完成时进入 waiting_player，保留进度而不伪造完成。暂不提供“人工确认”直接把状态改成 completed 的快捷命令。

**边界：** 模型仍负责将玩家原话转成 criterion/checks；本阶段不能证明其翻译完全正确。`inventory_at_least` 只证明当前总库存；`collected_at_least` 证明本目标已入账的采集增量，不证明每件物品的服务器权威掉落来源；`container_deposited_at_least` 只认当前目标批次中背包与容器都精确变化的成功回执，常见维度别名会归一化，但不证明服务器永久保存。交付给某人、以特定方式采集等要求仍不能强行编码成更弱条件。无法完整表达的项目不填 checks，不自动完成。客户端观测也不是服务端独立审计。

### 非推进决策与坐标距离守卫

普通 `noProgress` 以位置、库存、装备等世界签名变化判断进展，因此单靠移动就能重置它。当前另设两层有界保护：

- 连续查询、读取旧证据、`look` 或 `wait` 累计 9 次仍未推进时暂停，防止用无副作用操作反复重置守卫。
- 对目标中尚未满足的 `position_near`，持久记录每个条件的最佳距离。改善超过 0.25 格清零停滞；距离比最佳值恶化超过 1 格累计一次；连续 6 次后拒绝下一次移动提案，阶段内移动也检查。已经满足的距离条件不再累计。

该守卫只限制盲目远离，不代替寻路、地形判断或提示词中的坐标注册契约。真实模型仍可能选错移动方式；有界暂停不等于任务成功。

## 提示词与启用

版本更新为 sim-v2-10。正文增加 checks 与窗口恢复说明，输出 Schema 增加 criterion.checks、close_window；动态输入契约解释 snapshot.window。完整运行文本由 `pnpm prompts:export` 导出到 [提示词审阅包](brain-prompts-review.md)。

未更改本机 `.prompt-approval.local.json`，未启动或重启伙伴。由于 `AgentBrain.assertReady` 校验整个提示词/Schema 包的 hash，旧批准标识不匹配新版本；审阅新版后才可按审阅包说明启用。已经运行的旧进程不会自动加载这些改动。

## 验证

2026-11-07 第一阶段检查：`pnpm build`、`pnpm test`、`pnpm schema`、`pnpm prompts:export`，当时 345 项测试通过。当前 2026-11-26 基线为 **441 项自动测试**及 239/239 确定性实机探针；自动测试使用模拟 Bot、真实控制器/执行器/AgentLoop 与脚本模型，实机 Agent 探针使用确定性桩模型。另有真实 DeepSeek + 本地 1.21.1 的 14 场景回归 14/14、模型操作 76/76、技能/调度 30/30，不能把上述任一种测试互相替代。

修改了历史测试的验收约定：缺少 checks 的 V2 目标应等待核实；程序行为已达标的多批次移动/装备与拾取场景绑定真实条件并继续验证自动完成。没有调用真实模型或连接 Minecraft 服务器。

下一阶段：用真实 LLM 继续验证中文目标翻译、长任务持续推进、失败归因和完整自动完成；补断线/进程恢复、更多反作弊/领地/背包满场景，并继续处理登录协议告警。固定脚本实机通过不等于真实模型任务验收；真实模型单次基础场景通过也不等于稳定长任务验收。
