# V2 伙伴技能与实机验证：sim-v2-18

2026-12-05 更新（已批准 `sim-v2-18` 并完成真实 DeepSeek + 本地 1.21.1 长任务首轮通过）：V2 伙伴技能扩展至 7 项，新增 `gather_wood`、`craft_item`（支持依赖链自动合成中间产物与自动放置工作台）、`store_items`、`smelt_items` 四个走统一 `operate` 语法的有界技能（`src/companion-work-skills.ts`），并新增 `smelted_at_least` 熔炉程序回执验收。真实 DeepSeek + 本地 1.21.1 长任务探针 `logs/real-llm-long-horizon/2026-12-05T14-39-49-452Z/report.json` **3/3 通过**：空背包砍树→做工作台→放工作台→做木镐 4 次模型调用（22.98s）自动 `completed`；指定熔炉烧 2 粗铁→存入指定箱子 5 次模型调用（27.99s）自动 `completed` 且经 RCON 服务器箱子数据确认。单次固定平台通过不代表任意地形稳定成功率，详见 [PROJECT_STATUS.md](../PROJECT_STATUS.md)。

2026-11-25 更新：`approach_player`、`follow_player_for`、`collect_items` 已在当前 Minecraft 1.21.1 测试服通过；技能/调度阶段合计 30/30，证据见 `logs/all-live/2026-11-25T12-30-11-796Z/skills.{jsonl,csv}`。真实寻路曾因 `collect_items` 使用 `range:0`（要求站在掉落物实体坐标上）失败，现改为 `range:1` 的相邻拾取范围，并以实际背包增量验收。该轮未调用真实 LLM。

2026-11-07。沿用 TypeScript、Mineflayer 和现有唯一执行器，在模型决策和底层操作之间增加三个有界技能。没有接入 DSH，也没有更换语言。底层协议和控制语义的错误不能靠更换 LLM harness 消除。

## 当前结构

玩家消息 → 唯一 decision 模型 → 目标和程序 checks → 技能 / 短动作批次 / 可选阶段 → 调度器 → 控制器 → 唯一 ActionExecutor → Mineflayer。

模型可以选技能与参数，但不能生成任意代码。技能只得到 query/execute/check，没有 Bot；每个写动作必须走 operate，校验允许操作和额度。目标完成仍由同一模型提出，程序重新执行目标 checks。技能成功不是整个目标完成。

| 技能 | 参数与验证 | 限制 |
|---|---|---|
| approach_player | player；distance 默认 2，范围 1–8；结束后复查实际玩家距离 | 只处理 16 格感知范围内的指定玩家；最多一个导航；玩家移动可能导致 partial |
| follow_player_for | player、durationMs 100–30000；distance 默认 2 | 一个限时跟随；记录结束距离，不保证全程保持距离；可取消 |
| collect_items | item、count 1–64；mode=additional/total；radius 默认 8（1–16）；maxTargets 默认 4（1–8） | 只拾取可识别掉落物；每个目标最多一次导航（相邻 range=1）和 600ms 等待；不挖掘、不制作、不重试失败动作；库存无增加就停止 |
| gather_wood | count 1–16；woodType 可选；searchRadius 默认 16（4–24）；maxTrees 默认 3（1–4）；以真实背包增量验收并写入 `collection:{source:'gather_wood'}` | 自动避开/清理树冠外可达的最多 6 块同树种树叶；遇取消/超时/动作额度上限立即停止并保留已采增量；尚未实机验收（仅模拟测试） |
| craft_item | item、count 1–64；tableRef/recipeRef 可选；searchRadius 默认 8（2–16）；以背包增量验收 | 自动查配方并就近使用或前往工作台；缺料返回明细，不自动采集或放置工作台；产物绝不计入采集账本；尚未实机验收（仅模拟测试） |
| store_items | containerRef（唯一已观察容器 ref）、item、count 1–2304；自动靠近并双侧对账存入 | 不替玩家在多个箱子间猜测；回执自动计入 `container_deposited_at_least`；尚未实机验收（仅模拟测试） |
| smelt_items | furnaceRef（已观察熔炉 ref）、input、output、count 1–10；fuel 与 fuelCount 成对可选 | 装料前检查熔炉占用与燃料；可取消等待烧炼并取出核对增量；可能包含熔炉已有输出；尚未实机验收（仅模拟测试） |

additional 表示相对调用前库存再增加，不能因结果不确定就重新执行；total 表示库存总量达到 count。技能检查连接会话、维度和 1.21.1 版本。暂不开放旧的七个 legacy 技能作为 V2 回退。

成功输出同时带 `collection:{source:'collect_items',items}`。V2 只把带 `skillId:'collect_items'` 的 typed 回执（以及旧版完整拾取回执）计入目标级 `collected_at_least` 账本；跨暂停/修订保留，按批次 ID 去重。制作动作的 `item + gained` 不是采集证据。

技能入队前预留最坏动作数：靠近/跟随各 1，拾取 maxTargets×2；不返还未用额度。失败和部分完成保留 pendingBatch 与实际结果；恢复后必须重新观察并对账，不能自动重放。重启只恢复账本，不恢复原来的掉落物引用。Schema 由 `pnpm schema` 生成 `companion-skills.schema.json`。

**2026-11-26 sim-v2-16 真实 DeepSeek 限时跟随验收：** “跟着我 3 秒”选择 `follow_player_for(durationMs:3000)`，技能输出 `elapsedMs`、`targetRef` 与 `evidence:'follow_interval_elapsed'`；程序用 `followed_for{player,durationMs}` 核对一次足够长的成功技能区间及匹配的原生 follow 回执，目标 `completed`。该检查不证明全程保持距离，也不能把多次短跟随相加冒充连续区间。完整 14 场景回归见 `logs/real-llm-live/2026-11-26T11-30-00-036Z/report.json`。

## 本轮发现的两类实机问题

测试服务器为用户运行的本机 Vanilla 1.21.1，使用独立离线账号 SIMControlTest 和 SIMControlPeer；没有使用玩家的管理员身份，没有修改服务端配置。

1. **出生点保护导致客户端假挖掘。** server.properties 的 spawn-protection=16，level.dat 出生点为 (-16,67,16)。保护区内 (-20,66,24) 挖掘时客户端出现空气，重登恢复泥土，背包没有增加。移到保护区外 (-47,62,25) 后，挖掘、拾取、重登确认均成功。底层 `dig` 仍只承诺 client_block_changed；上层不能把它当成服务器持久确认或拿到物品。
2. **1.21.1 配方类型编号错位。** 当前 minecraft-data 3.117.0 在 serializer 11 多了旧的 banneraddpattern，后续编号偏移，declare_recipes 解码产生 PartialReadError。对捕获的 108271 字节数据包修正此表后，完整消费全部字节并解析 1290 条配方；重新登录实机也收到 1290 条。新增 protocolCompatibility，使用 customPackets 在创建连接前覆盖该版本的已知错误布局，不编辑 node_modules、不改变共享注册表。其他版本不启用，已修复的上游布局无需覆盖。三个项目连接入口默认明确指定 1.21.1，可用 MC_VERSION 覆盖。

外部使用者需在本进程首个同版本客户端创建前传入 protocolCompatibility(version)；minecraft-protocol 会缓存编译的协议。此修复针对已复现的配方包，不代表其他协议和物品组件已全部验证。

## 验证记录与边界

2026-11-25 当前结果：三个 V2 有界技能及七个 legacy 动态技能全部实机通过；skills 阶段 30/30、0 失败、0 跳过，17 项 coverage 无缺失。Agent 另以显式 navigate→dig→collect_items(navigate+wait) 验证采集账本，最终 `spruce_log >= 1` 且目标 completed。未调用真实 LLM；每次连接仍有两条非致命协议告警。下方表格保留 2026-11-07 首轮记录。

| 检查 | 结果 |
|---|---|
| 编译、359 项自动测试 | 通过，含预算不足、取消时原生租约、重启 pending skill 不重放、配方最小报文回归 |
| 登录配方包 | 修复后成功收到 1290 条；修复前捕获解码失败 |
| 保护区外导航、挖掘、拾取泥土 | 成功；背包从 0 到 1，重新登录后仍有泥土，挖掘位置仍是空气 |
| 靠近另一测试账号 | 成功，实际距离约 1.109 格（要求 2 格） |
| 3 秒限时跟随、30 秒跟随中途停止 | 正常结束 / CANCELLED，随后新 wait 动作成功 |
| 15 秒跟随移动目标 | 目标移动 3 格，机器人随之移动；15 秒正常结束，结束距离约 2.000002 格；不声称全程距离保证 |
| 制作、容器、战斗、死亡重生、跨维度、长时间任务 | 本轮未实机验收 |
| 真实 LLM → 技能 → 游戏 → 目标完成 | 本轮未验证；模拟模型链路通过，不能替代真实模型验收 |

诊断日志保留在本次工作区 `.dsh-inspect/sim-skills-work/live-probe.jsonl`、`live-fixed.jsonl`、`live-peer.jsonl`。失败原包保留为本地诊断文件，不随源码同步。测试对世界的主要影响是保护区外挖掉一个草方块，测试账号保留 1 个泥土。

## 复测入口

```powershell
pnpm build
node dist/examples/control-probe.js --connect --config .companion.local.json --username SIMControlTest
```

不加 --connect 只显示说明。探针不加载 LLM，连接后最多运行 15 分钟；stdin 每行一条 JSON，日志默认在 logs 下：

```json
{"query":{"type":"snapshot"}}
{"skill":{"id":"approach_player","params":{"player":"Doctor_Pepper","distance":2}}}
{"skill":{"id":"collect_items","params":{"item":"dirt","count":1,"mode":"total"}}}
{"stop":true}
{"quit":true}
```

完整伙伴新提示词为 sim-v2-11，审阅包已重新生成。原本的匹配 hash 启用流程保留，没有自动修改本机批准文件、伙伴存档或重启正式伙伴。
