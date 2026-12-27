import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brainPromptManifest } from '../dist/src/agent-brain.js';

// Does not load credentials, connect to Minecraft, or call a model.
const manifest = brainPromptManifest();
const intro = `# 大脑提示词审阅包\n\n由 pnpm prompts:export 从实际运行注册表生成，不手工维护提示词副本。\n\n版本：${manifest.version}。审批标识：\n\n\`${manifest.hash}\`\n\n${manifest.version} 根据 player_message 或 goal_step 发送对应的精简指南。完整 Zod 契约仅在本地校验，见 agent-decision.schema.json。审批覆盖两个决策系统提示词、校验契约摘要及只读社交模板。社交模板按当前 persona 拼接并限制在 1500 字节，状态问询可确定性直答。\n\nfinish 使用同一目标上下文；程序核对要求覆盖和证据引用，并重新执行目标绑定的 checks；缺少 checks 时不能自动完成。条件与玩家原话是否等价仍需审查，不宣称能证明所有自然语言语义。\n\n## 动态输入契约\n\n\`\`\`json\n${JSON.stringify(manifest.inputContract, null, 2)}\n\`\`\`\n\n普通输入为压缩后的上下文 JSON；格式校验失败最多补一次 correction。压缩可添加 contextCompaction/omitted 标记，不能删除核心原话和要求。完整字段来自 src/agent-loop.ts 的 context()，压缩规则来自 src/cognitive/context-projector.ts。\n\n## 审阅后启用\n\n只有你确认本文件后才设置下列环境变量；导出动作本身不表示同意，也不会修改本机环境。提示词、Schema、输入契约变化后旧标识失效。\n\n\`\`\`powershell\n$env:SIM_APPROVED_PROMPTS = '${manifest.hash}'\npnpm companion\n\`\`\`\n\n也可使用项目本地 .prompt-approval.local.json 保存当前 hash；显式环境变量优先。两者均无匹配授权时 V3 保留停止/暂停入口，拒绝发送模型请求。显式 legacy 模式保留旧代码与旧提示词，不属于本包的审阅范围。\n`;
const sections = manifest.prompts.map(({ role, trigger, system, maxTokens }) =>
  `\n## ${role} / ${trigger}\n\n输出上限：${maxTokens} tokens。\n\n\`\`\`text\n${system}\n\`\`\`\n`).join('');
writeFileSync(fileURLToPath(new URL('../docs/brain-prompts-review.md', import.meta.url)), intro + sections, 'utf8');
writeFileSync(fileURLToPath(new URL('../docs/brain-prompt-manifest.json', import.meta.url)), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log(`Exported ${manifest.prompts.length} complete prompts; review hash ${manifest.hash}`);
