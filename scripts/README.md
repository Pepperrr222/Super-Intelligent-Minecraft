# 脚本导航

所有命令均默认在仓库根目录运行。

## 一、核心工程脚本（通过 `package.json` 调用）

| 脚本 | 对应命令 | 用途 |
| :--- | :--- | :--- |
| `export-schema.cjs` | `pnpm schema` | 从 `src/schema.ts` 导出动作、查询、操作与技能 JSON Schema 及目录文档 |
| `export-brain-prompts.mjs` | `pnpm prompts:export` | 导出大脑提示词清单（`docs/brain-prompt-manifest.json`）与审阅包 |
| `analyze-cocraftbench.cjs` | `pnpm analyze:benchmark` | 生成 CoCraftBench 静态能力覆盖映射 |
| `extract-modpack-data.mjs` | `node scripts/extract-modpack-data.mjs` | 从模组 JAR 离线提取静态配方与官方中文译名 |

## 二、Windows 一键启动入口（`scripts/launchers/`）

| 文件 | 底层脚本 | 用途 |
| :--- | :--- | :--- |
| `launchers/启动AI伙伴.cmd` | `start-companion.ps1` | 检查环境、构建并交互式启动 `SIMCompanion` |
| `launchers/启动诊断台.cmd` | `start-diagnostics.ps1` | 启动本地只读诊断界面（`http://127.0.0.1:4318`） |
| `launchers/一键启动SIM测试.cmd` | `start-all-test.ps1` | 一键拉起本地测试服、伙伴与诊断台 |

## 三、实机探针与压测脚本（`probe-*.mjs` / `playtest-*.mjs`）

- 仅用于本机独立隔离测试服，严禁指向生产或他人服务器。
- 关键实机入口包括：`probe-all-live.mjs`（五阶段 287 项底层探针）、`probe-building-live.mjs`、`probe-memory-live.mjs`、`probe-self-programming-live.mjs`、`probe-v3-cognitive-live.mjs`、`probe-v41-fd-live.mjs`、`probe-v62-alloy-factory-live.mjs`、`probe-v64-planner-live.mjs`、`probe-v66-live.mjs` 与 `playtest-player-chat.mjs`（独立 LLM 玩家对抗压测）。
- 早期 Python 原型脚本已完整归档至 `archive/legacy-python/scripts/`。
