# SIM-Bridge 0.1.0

服务端 NeoForge 模组 `simbridge`，面向 Minecraft Java 1.21.1，提供 SIM-Bridge Protocol v1。默认端点为 `ws://127.0.0.1:4319/`，被控玩家为 `SIMCompanion`。WebSocket 使用 JDK 套接字，JSON 使用 Minecraft 自带的 Gson。无农夫乐事编译依赖，客户端无需安装本桥接模组。

## 离线构建

在本目录使用 JDK 21、Gradle 8.14.3、ModDevGradle 2.0.148 和 NeoForge 21.1.265。首次离线构建需要本机已有插件、Maven 制品和 NeoForm 的 Minecraft 1.21.1 缓存。工程使用 Java 21 工具链，建议 Gradle 本身也运行在 JDK 21 上。本机可以直接使用 Minecraft 自带的 JDK。

```powershell
$env:JAVA_HOME = "$env:APPDATA\.minecraft\runtime\java-runtime-delta"
$gradle = Get-ChildItem "$env:USERPROFILE\.gradle\wrapper\dists\gradle-8.14.3-bin" -Filter gradle.bat -Recurse | Select-Object -First 1
& "$env:JAVA_HOME\bin\java.exe" -version
& $gradle.FullName --offline --no-daemon clean build
```

构建产物为 `build/libs/sim-bridge-neoforge-1.21.1-0.1.0.jar`。使用已安装的 Gradle 也可在本目录执行 `gradle --offline clean build`。单独执行 `gradle --offline protocolTest` 可复验回环网络和 JSON-RPC。测试入口为 `src/protocolTest/java/org/simbridge/ProtocolChecks.java`，随 `check` 运行，不会打入模组。

如果构建账户无法写入原 Gradle 用户目录，使用独立的可写 Gradle 用户目录，例如通过 `-g .gradle-home` 指定。在该目录的 `caches/` 下准备本机已有的 `modules-2/files-2.1`、`modules-2/metadata-2.107`、`neoformruntime/artifacts` 和 `neoformruntime/intermediate_results`。后者应包含缓存描述文件和对应制品。无需将任何依赖、运行时缓存或农夫乐事 JAR 加入版本控制。

## 部署和安全

1. 停止目标 NeoForge 1.21.1 服务端，将上面的 JAR 放进该实例的 `mods/`，移除旧版 SIM-Bridge。需要厨锅与切菜板时，另行安装兼容版本的 Farmer's Delight。桥接本身不分发它。
2. 在服务端启动前按需设置下表的 JVM 系统属性或环境变量。系统属性优先，放在 Java 启动命令的 `-jar` 或参数文件之前。配置在服务器启动时读取。
3. 启动后查找日志 `SIM-Bridge v1 listening on`。绑定失败会记录错误并停用桥接。让指定玩家登录后再操作窗口和方块。握手和快照无需玩家在线。
4. 使用 SIM 的 Node WebSocket 客户端连接。只让同一个 ActionExecutor 控制该玩家，避免与其他控制器同时写入。停服时释放监听端口，并向已连接客户端发送关闭通知。

| JVM 属性 | 环境变量 | 默认值 |
| --- | --- | --- |
| `sim.bridge.host` | `SIM_BRIDGE_HOST` | `127.0.0.1` |
| `sim.bridge.port` | `SIM_BRIDGE_PORT` | `4319` |
| `sim.bridge.player` | `SIM_BRIDGE_PLAYER` | `SIMCompanion` |

**该端点能以指定在线玩家的身份改变游戏状态，没有令牌认证或 TLS。** 保持回环绑定，仅在可信主机上运行。不要绑定 `0.0.0.0`、开放防火墙端口或直接发布到公网。远程使用时通过有认证的私有隧道访问回环端口。服务端拒绝携带 `Origin` 的网页握手，本机进程仍可连接。只接受掩码文本帧，最多 8 条并发连接、8 KiB 握手头、256 KiB 入站消息。快照的出站长度可超过 64 KiB。

## 协议与观测边界

每条文本消息携带一个 JSON-RPC 2.0 请求，要求 `jsonrpc`、整数或字符串 `id`、`method`、对象 `params` 四个字段。v1 不接受批量、通知或额外参数。示例请求如下。

```json
{"jsonrpc":"2.0","id":1,"method":"bridge.handshake","params":{"protocolVersion":1}}
```

| 方法 | 参数与回执 |
| --- | --- |
| `bridge.handshake` | 只接受版本 1，返回版本和排序去重的实际模组 ID。 |
| `registry.snapshot` | 空参数。返回 `loadedMods`、`tags`、`items`、`blocks`、`entities`、`recipes`。每次读取当前注册表及 RecipeManager，建议在启动或数据包重载后按需请求。 |
| `window.inspect` | 可传 `windowId`。返回当前外部菜单的 ID、标题、类型、槽位与光标。未打开外部窗口或窗口已失效时返回错误。 |
| `window.click` | 要求 `windowId` 和 `slot`，默认左键，可传 `button` 和 `shift`。使用 PICKUP 或 QUICK_MOVE 并同步，回传当前状态。 |
| `window.close` | 要求匹配的 `windowId`，光标占用时拒绝，TS 调用方应先安全归还光标物品。关窗后仅当当前菜单回到玩家背包时返回 `{"closed":true}`，否则返回 `{"closed":false}`。 |
| `world.interact_face` | 要求整数坐标 `position`、六方向 `face` 和物品 ID 或 null 的 `heldItem`。可传 `dimension`、`sneaking`。返回 `blockBefore`、`blockAfter`、`inventoryDelta`、`spawnedDrops`。 |
| `machine.inspect` | 要求整数坐标 `position`（`x`、`y`、`z`），可传 `dimension`；拒绝其他字段。要求指定玩家在线存活、同维度、到方块中心距离不超过 16 格且区块已加载（不加载区块），在服务端主线程读取。返回 `position`、`dimension`、`block`（带命名空间 ID）、`gameTime`，以及可选 `facing`、`energy`、`active`。不会写入世界。 |

- 所有游戏和模组查询、写入在 `MinecraftServer.submit` 内执行。网络线程只处理传输、参数、调度和返回的 JSON。失败码包括解析错误 -32700、非法请求 -32600、未知方法 -32601、参数错误 -32602、内部异常 -32603、游戏状态错误 -32000。无法取得合法请求 ID 时错误响应使用 JSON-RPC 的 null ID。
- 食物读取 `DataComponents.FOOD`，线协议的 `saturation` 是 1.21.1 的实际饱和点数。热源来自 `#farmersdelight:heat_sources`，只表示热源类型，不证明该位置已经点燃。工作站标签由真实方块标签与工作站集合取交集。容器和工作站标记结合已知类型与配方推断。敌对实体依据 MONSTER 和 Enemy 识别，未加载且分类特殊的模组实体可能漏判。
- 导出合成、熔炼、烟熏、高炉、篝火、切石、锻造转换及可表示的模组配方。农夫乐事通过公开方法反射解析厨锅时长、盛装容器、切割工具能力、多产物和概率。厨锅配方有盛装容器时，每次导出 1 个碗或瓶作为 `catalyst`，与成品堆叠数量无关。保留标签、差集、配方 ID 与内容哈希。无单一标签的可选项使用快照内派生的 `#simbridge:alternatives/…` 标签。v1 无法完整描述动态产物、任意组件条件、合成格布局和未知工作站，不能可靠表达的配方会跳过。
- 厨锅 0–5 为输入，6 为只读餐品展示，7 为盛装容器，8 为成品。通用菜单按玩家背包、燃料槽、结果槽和放入探测分类。受限槽位可能误判，`acceptedTags` 仅为提示。服务器未保留打开包标题时回退到菜单类型。以点击后的实际槽位与光标为准。
- 交互检查当前维度、已加载区块、世界边界与保护规则、眼睛到指定面中心距离不超过 6 格。只从主背包及快捷栏取物，空手需要空位。临时交换物品位置并在 finally 恢复位置与潜行状态，保留消耗和耐久变化。切菜板优先读取 `getStoredItem()`，兼容 Inventory NBT。差分按物品 ID 汇总，掉落只统计目标方块包围盒外扩 3 格内本次同步调用新增的物品实体。延迟生成、合并到旧实体或后续拾取均需另行观测。
- `machine.inspect` 不依赖 Mekanism 编译类：优先反射方块实体的 `getEnergyContainer()` 并读取 `getEnergy()`/`getMaxEnergy()`，Mekanism 机器回报内部能量且 `unit` 为 `J`；否则尝试 NeoForge `Capabilities.EnergyStorage.BLOCK`，存在时 `unit` 为 `FE`。没有能量容器的方块省略 `energy`，读取失败不伪造 0。`active` 优先取方块实体的 `getActive()`/`isActive()`，其次读取方块状态的 `active`/`lit`/`enabled` 布尔属性；`facing` 取方块状态的 `facing` 属性；无法确定时省略。
- API 返回表示完成了本次调用。原生拒绝点击或交互时可能返回没有变化的有效状态。客户端超时不会回滚已经提交的写入，应先对账，桥接不自动重放。

## 验证范围

Gradle 离线构建与纯 Java 回环测试覆盖路由校验（含 `machine.inspect` 参数严格拒绝）、握手、分片 UTF-8、126/127 长度、掩码、Ping/Pong、关闭、非法帧和端口重绑。另以纯 Java 假对象验证反射能量容器读取（不启动游戏，未验证真实 Mekanism 方块实体的运行期读取）。连接上限测试占满 8 个会话，向首个超限连接注入关闭异常，验证后续超限拒绝、存量连接 Ping/Pong、已连接客户端重置和释放名额后的新连接握手。另用项目的 TypeScript WebSocket 客户端检查过六个方法的模拟回包和错误路径。已只读核对 Farmer's Delight 1.21.1-1.3.4 的公开方法及配方数据。未启动真实游戏服务器，尚需实机验收注册表快照、厨锅点击与切菜板交互。
