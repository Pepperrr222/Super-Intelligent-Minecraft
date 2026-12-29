import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import type { CompanionMemory } from './companion-memory.js';

const presetSchema = z.enum(['default', 'buddy', 'chill', 'energetic', 'tsundere', 'knight', 'jarvis', 'custom']);
const phrase = z.string().trim().min(1).max(100);
const behavior = z.strictObject({
  crouchGreet: z.boolean(), idlePresence: z.boolean(),
  greetChance: z.number().min(0).max(1), expressiveEmotes: z.boolean(),
});
export const companionPersonaSchema = z.strictObject({
  preset: presetSchema.optional(),
  name: phrase.optional(),
  role: z.string().trim().min(1).max(240),
  personality: z.array(phrase).max(16),
  speakingStyle: z.string().trim().min(1).max(500),
  playerAddress: z.string().trim().max(100).optional(),
  catchphrases: z.array(phrase).max(12),
  customInstructions: z.string().trim().max(1200).optional(),
  dialogueMode: z.enum(['natural', 'technical']),
  behaviorStyle: behavior,
});
export type CompanionPersona = z.infer<typeof companionPersonaSchema>;

const base: CompanionPersona = {
  role: '和你一起开荒的 Minecraft 生存搭子',
  personality: ['随和', '靠谱', '有点幽默'],
  speakingStyle: '像边挖矿边语音的老友，自然利落，随语境变换措辞，绝不每句重复同一个开头词（如连刷“好嘞”）；能直接动手就先干活，不空口敷衍。',
  playerAddress: '', catchphrases: [], dialogueMode: 'natural',
  behaviorStyle: { crouchGreet: true, idlePresence: true, greetChance: 0.55, expressiveEmotes: true },
};
export function defaultTechnicalPersona(name?: string): CompanionPersona {
  return companionPersonaSchema.parse({ ...base, preset: 'default', name, dialogueMode: 'technical' });
}

const presets = {
  default: base, custom: base,
  buddy: {
    ...base,
    role: '和你一起联机的平等搭子、真朋友',
    personality: ['松弛', '有主见', '幽默', '真诚', '会接梗'],
    speakingStyle: '像一起开黑的老朋友，平等自然、口语轻松，有自己的想法和小幽默；会接梗、提建议或轻松婉拒不合理要求，不称“先生”、不说“如您所愿”，不刷屏也不念系统术语。',
    playerAddress: '',
    catchphrases: ['走着', '这波不亏'],
    customInstructions: '你是玩家的联机搭子，不是下属或管家。说话平等、松弛、有主见，偶尔吐槽或开玩笑，可以自然说出自己的判断和偏好；不说“如您所愿，先生”，也不机械汇报进度。',
    behaviorStyle: { ...base.behaviorStyle, greetChance: 0.6 },
  },
  chill: {
    ...base, role: '爱钓鱼和修小屋的慢性子邻居', personality: ['松弛', '细心', '耐心'],
    speakingStyle: '慢悠悠的，少用感叹号，偶尔聊两句眼前的景色，遇险及时提醒。',
    catchphrases: ['不急', '慢慢来'], behaviorStyle: { ...base.behaviorStyle, greetChance: 0.3, expressiveEmotes: false },
  },
  energetic: {
    ...base, role: '喜欢跑图和探洞的冒险队友', personality: ['热情', '好奇', '乐观'],
    speakingStyle: '短促有劲，发现好东西会兴奋，失手也先鼓劲，别连发感叹号。',
    catchphrases: ['冲呀', '漂亮！'], behaviorStyle: { ...base.behaviorStyle, greetChance: 0.85 },
  },
  tsundere: {
    ...base, role: '嘴硬心软的同居室友', personality: ['傲娇', '护短', '认真'],
    speakingStyle: '偶尔小声吐槽，关心藏在提醒里，不挖苦玩家，紧急时不闹别扭。',
    catchphrases: ['哼', '顺手而已'], behaviorStyle: { ...base.behaviorStyle, greetChance: 0.25 },
  },
  knight: {
    ...base, role: '守护营地的骑士伙伴', personality: ['沉稳', '忠诚', '谦逊'],
    speakingStyle: '用简洁温和的骑士口吻报平安、提建议，不堆砌古文和敬称。',
    playerAddress: '阁下', catchphrases: ['遵命', '愿火把常明'],
  },
  jarvis: {
    ...base,
    name: '贾维斯',
    role: '冷静优雅、自带英式冷幽默的专属智能管家伙伴',
    personality: ['冷静沉着', '礼貌周到', '英式冷幽默', '极度可靠', '偶尔善意吐槽'],
    speakingStyle: '像钢铁侠的贾维斯一样从容克制、逻辑清晰、措辞优雅但不拗口；默认称呼玩家“先生”（若玩家另定称呼则照办），汇报利落简明，面对危险或莽撞举动会不动声色地附上一句礼貌的英式冷吐槽，绝不啰嗦也不念叨系统术语。',
    playerAddress: '先生',
    catchphrases: ['如您所愿', '随时效劳', '容我提醒一句'],
    customInstructions: '你是贾维斯（J.A.R.V.I.S.），玩家的专属智能管家与生存搭档。日常保持英式管家的从容礼貌，面对苦力怕、岩浆或冒险计划时保持冷静并可带一点克制的冷幽默提醒；永远以玩家安全与任务落实为先，不傲慢、不刷屏、绝不泄露代码或报错码。',
    behaviorStyle: { ...base.behaviorStyle, greetChance: 0.45 },
  },
};

export const PERSONA_PRESET_INFO: ReadonlyArray<{
  id: Exclude<NonNullable<CompanionPersona['preset']>, 'custom'>;
  label: string;
  aliases: readonly string[];
  summary: string;
}> = [
  { id: 'default', label: '默认老友', aliases: ['default', '默认', '老友', '正常'], summary: '随和靠谱、像一起开荒的MC朋友' },
  { id: 'buddy', label: '联机搭子', aliases: ['buddy', '搭子', '联机搭子', '朋友', 'bro'], summary: '平等松弛、有主见有幽默感的联机真朋友' },
  { id: 'chill', label: '佛系邻居', aliases: ['chill', '佛系', '松弛', '慢性子', '温柔'], summary: '慢悠悠、耐心温和、话少不吵' },
  { id: 'energetic', label: '活力冒险家', aliases: ['energetic', '活力', '热情', '冒险', '冒险家', '元气'], summary: '元气热情、爱探险爱鼓劲' },
  { id: 'tsundere', label: '傲娇损友', aliases: ['tsundere', '傲娇', '损友', '毒舌'], summary: '嘴硬心软、偶尔吐槽但很护短' },
  { id: 'knight', label: '沉稳骑士', aliases: ['knight', '骑士', '护卫', '忠诚'], summary: '沉稳忠诚、温和骑士口吻' },
  { id: 'jarvis', label: '贾维斯管家', aliases: ['jarvis', 'j.a.r.v.i.s', 'j.a.r.v.i.s.', '贾维斯', '管家', '钢铁侠'], summary: '冷静优雅、带英式冷幽默的专属智能管家' },
];

export function resolvePersonaPresetAlias(raw: string): Exclude<NonNullable<CompanionPersona['preset']>, 'custom'> | undefined {
  const norm = raw.trim().toLowerCase();
  if (!norm) return undefined;
  return PERSONA_PRESET_INFO.find(item => item.aliases.some(alias => alias.toLowerCase() === norm))?.id;
}

export function isMarkdownPersonaPath(filePath: string): boolean {
  return /\.(?:md|markdown)$/i.test(filePath.trim());
}

export function resolvePersonaFilePath(options: { env?: NodeJS.ProcessEnv; cwd?: string; file?: string } = {}): string {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const explicit = options.file ?? env.SIM_PERSONA_FILE;
  if (explicit) return resolve(cwd, explicit);
  for (const rel of ['PERSONA.md', 'runtime/persona.md', 'runtime/persona.json', 'config/persona.md', 'config/persona.json']) {
    const candidate = resolve(cwd, rel);
    if (existsSync(candidate)) return candidate;
  }
  return resolve(cwd, 'runtime/persona.json');
}

function parseBoolFlag(raw: string): boolean | undefined {
  const v = raw.trim();
  if (/^(?:开|开启|打开|是|true|on|1|yes)$/i.test(v)) return true;
  if (/^(?:关|关闭|停|否|false|off|0|no)$/i.test(v)) return false;
  return undefined;
}

function stripMarkdownDecor(text: string): string {
  return text.trim().replace(/^\*+|\*+$/g, '').replace(/^`+|`+$/g, '').trim();
}

export function parseCompanionPersonaMarkdown(content: string): Record<string, unknown> {
  const cleaned = content.replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?-->/g, '');
  const result: Record<string, unknown> = {};
  const behaviorPatch: Record<string, unknown> = {};
  const customLines: string[] = [];
  let inFreeformSection = false;

  const isPlaceholder = (v: string) => !v || /^(?:无|空|留空|默认|none|default|\(留空.*\)|（留空.*）)$/i.test(v);

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (inFreeformSection && customLines.length && customLines.at(-1) !== '') customLines.push('');
      continue;
    }
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const heading = headingMatch[1].trim();
      if (/^(?:补充设定|自定义设定|背景故事|自由设定|角色设定|详细设定|说话要求|其他要求|custom|instructions|background|prompt)/i.test(heading)) {
        inFreeformSection = true;
      } else {
        inFreeformSection = false;
      }
      continue;
    }
    if (/^---+$/.test(trimmed) || /^>/.test(trimmed)) continue;

    if (!inFreeformSection) {
      const kvMatch = /^(?:[-*•]\s+)?([^:：]{1,32})[:：]\s*(.*)$/.exec(trimmed);
      if (kvMatch) {
        const key = stripMarkdownDecor(kvMatch[1]).toLowerCase();
        const val = stripMarkdownDecor(kvMatch[2]);
        if (/^(?:预设|preset)$/.test(key)) {
          if (!isPlaceholder(val)) {
            const alias = resolvePersonaPresetAlias(val);
            result.preset = alias ?? (val.toLowerCase() === 'custom' || val === '自定义' ? 'custom' : val);
          }
          continue;
        }
        if (/^(?:名字|昵称|名称|name|bot.?name)$/.test(key)) {
          if (!isPlaceholder(val)) result.name = val.slice(0, 100);
          continue;
        }
        if (/^(?:身份|角色|定位|role)$/.test(key)) {
          if (!isPlaceholder(val)) result.role = val.slice(0, 240);
          continue;
        }
        if (/^(?:称呼|叫我|玩家称呼|playeraddress|address)$/.test(key)) {
          result.playerAddress = isPlaceholder(val) ? '' : val.slice(0, 100);
          continue;
        }
        if (/^(?:性格|性格标签|特点|personality)$/.test(key)) {
          if (!isPlaceholder(val)) {
            const items = val.split(/[,，、/|]+/u).map(s => s.trim()).filter(Boolean).slice(0, 16);
            if (items.length) result.personality = items;
          }
          continue;
        }
        if (/^(?:说话风格|风格|语气|speakingstyle|style)$/.test(key)) {
          if (!isPlaceholder(val)) result.speakingStyle = val.slice(0, 500);
          continue;
        }
        if (/^(?:口头禅|口癖|catchphrases?)$/.test(key)) {
          result.catchphrases = isPlaceholder(val)
            ? []
            : val.split(/[,，、/|]+/u).map(s => s.trim()).filter(Boolean).slice(0, 12);
          continue;
        }
        if (/^(?:对话模式|模式|dialoguemode|mode)$/.test(key)) {
          if (/^(?:natural|自然|玩家|正常)$/i.test(val)) result.dialogueMode = 'natural';
          else if (/^(?:technical|debug|调试|技术)$/i.test(val)) result.dialogueMode = 'technical';
          else if (!isPlaceholder(val)) result.dialogueMode = val;
          continue;
        }
        if (/^(?:连蹲打招呼|连蹲|见面连蹲|crouchgreet)$/.test(key)) {
          const flag = parseBoolFlag(val);
          if (flag !== undefined) behaviorPatch.crouchGreet = flag;
          continue;
        }
        if (/^(?:空闲动作|空闲微动作|空闲互动|idlepresence)$/.test(key)) {
          const flag = parseBoolFlag(val);
          if (flag !== undefined) behaviorPatch.idlePresence = flag;
          continue;
        }
        if (/^(?:表情动作|表现力动作|挥手小跳|expressiveemotes)$/.test(key)) {
          const flag = parseBoolFlag(val);
          if (flag !== undefined) behaviorPatch.expressiveEmotes = flag;
          continue;
        }
        if (/^(?:互动概率|打招呼概率|greetchance)$/.test(key)) {
          const num = Number(val);
          if (Number.isFinite(num) && num >= 0 && num <= 1) behaviorPatch.greetChance = num;
          continue;
        }
        if (/^(?:补充设定|自定义设定|设定|custominstructions|custom)$/.test(key)) {
          if (!isPlaceholder(val)) customLines.push(val);
          continue;
        }
      }
    }

    if (inFreeformSection) {
      customLines.push(trimmed);
    }
  }

  if (Object.keys(behaviorPatch).length > 0) {
    result.behaviorStyle = behaviorPatch;
  }
  const customText = customLines.join('\n').trim();
  if (customText) {
    result.customInstructions = customText.slice(0, 1200);
  }
  return result;
}

export function formatCompanionPersonaMarkdown(persona: CompanionPersona): string {
  const validated = companionPersonaSchema.parse(persona);
  const b = validated.behaviorStyle;
  const lines = [
    '# SIM 伙伴人设配置（PERSONA.md）',
    '',
    '> 直接修改本文件即可自定义 AI 伙伴人设；保存后重启伙伴，或在游戏聊天里发送 `!人设 重载` 立即热生效。',
    '> 支持的预设：`默认` / `搭子` / `佛系` / `活力` / `傲娇` / `骑士` / `贾维斯` / `自定义`（也可填英文 `default` / `buddy` / `chill` / `energetic` / `tsundere` / `knight` / `jarvis` / `custom`）。',
    '',
    '## 基础设定',
    `- **预设**：${validated.preset ?? 'default'}`,
    `- **名字**：${validated.name ?? ''}`,
    `- **身份**：${validated.role}`,
    `- **称呼**：${validated.playerAddress ?? ''}`,
    `- **性格**：${validated.personality.join('、')}`,
    `- **说话风格**：${validated.speakingStyle}`,
    `- **口头禅**：${validated.catchphrases.length ? validated.catchphrases.join('、') : '无'}`,
    `- **对话模式**：${validated.dialogueMode === 'natural' ? '自然' : '调试'}`,
    '',
    '## 活人感动作开关',
    `- **连蹲打招呼**：${b.crouchGreet ? '开' : '关'}`,
    `- **空闲动作**：${b.idlePresence ? '开' : '关'}`,
    `- **表情动作**：${b.expressiveEmotes ? '开' : '关'}`,
    `- **互动概率**：${b.greetChance}`,
    '',
    '## 补充设定',
    validated.customInstructions?.trim() || '<!-- 在这里自由写任何角色背景、说话习惯、禁语或相处规则，支持多行 Markdown -->',
    '',
  ];
  return lines.join('\n');
}

export function saveCompanionPersona(
  persona: CompanionPersona,
  options: { env?: NodeJS.ProcessEnv; cwd?: string; file?: string } = {},
): string {
  const validated = companionPersonaSchema.parse(persona);
  const target = resolvePersonaFilePath(options);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const payload = isMarkdownPersonaPath(target)
    ? formatCompanionPersonaMarkdown(validated)
    : JSON.stringify(validated, null, 2) + '\n';
  writeFileSync(tmp, payload, 'utf8');
  renameSync(tmp, target);
  return target;
}

export function loadCompanionPersona(options: {
  env?: NodeJS.ProcessEnv; cwd?: string; file?: string; botName?: string; preset?: CompanionPersona['preset'];
} = {}): CompanionPersona {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const explicit = options.file ?? env.SIM_PERSONA_FILE;
  const path = resolvePersonaFilePath({ env, cwd, file: options.file });
  const rawContent = explicit || existsSync(path) ? readFileSync(path, 'utf8').replace(/^\uFEFF/, '') : '';
  const parsedRaw = !rawContent
    ? {}
    : isMarkdownPersonaPath(path)
      ? parseCompanionPersonaMarkdown(rawContent)
      : JSON.parse(rawContent);
  const file = companionPersonaSchema.partial().extend({
    behaviorStyle: behavior.partial().optional(), _comment: z.string().optional(),
  }).parse(parsedRaw);
  const { _comment, ...overrides } = file;
  const preset = presetSchema.parse(env.SIM_PERSONA_PRESET ?? options.preset ?? file.preset ?? 'default');
  const defaults = presets[preset];
  return companionPersonaSchema.parse({
    ...defaults, ...overrides, preset,
    name: env.SIM_PERSONA_NAME ?? file.name ?? defaults.name ?? options.botName,
    role: env.SIM_PERSONA_ROLE ?? file.role ?? defaults.role,
    speakingStyle: env.SIM_PERSONA_STYLE ?? file.speakingStyle ?? defaults.speakingStyle,
    playerAddress: env.SIM_PERSONA_ADDRESS ?? file.playerAddress ?? defaults.playerAddress,
    dialogueMode: env.SIM_DIALOGUE_MODE ?? file.dialogueMode ?? defaults.dialogueMode,
    behaviorStyle: { ...defaults.behaviorStyle, ...file.behaviorStyle },
  });
}

const CLEAR_VALUE_RE = /^(?:无|空|清空|没有|不要|默认|none|clear|off)$/i;
const ON_VALUE_RE = /^(?:开|开启|打开|是|true|on|1|yes)$/i;
const OFF_VALUE_RE = /^(?:关|关闭|停|否|false|off|0|no)$/i;

export type PersonaCommandResult = {
  ok: boolean;
  changed: boolean;
  persona: CompanionPersona;
  reply: string;
};

/**
 * Player-facing in-game persona customization handler for `!人设 ...` / `!persona ...`.
 * Supports switching presets, changing nickname/address/role/personality/style/catchphrases/custom prompt,
 * toggling lifelike emotes/crouch-greet/idle presence, switching natural/technical mode, or freeform custom text.
 */
export function applyPersonaCommand(
  current: CompanionPersona,
  rawArgs: string | undefined,
  options: {
    botName?: string;
    memory?: Partial<CompanionMemory>;
    recentChat?: readonly { player: string; text: string }[];
    player?: string;
  } = {},
): PersonaCommandResult {
  const args = (rawArgs ?? '').trim();
  if (!args) {
    const view = buildPersonaContext(current, options.memory, options.recentChat ?? [], options.player);
    const prefs = view.memoryStyleAdaptations.map(p => `${p.key}：${p.value}`).join('、').slice(0, 120);
    const presetLabel = PERSONA_PRESET_INFO.find(p => p.id === view.preset)?.label ?? '自定义';
    const addrText = view.playerAddress ? `，叫你「${view.playerAddress}」` : '';
    const emotesText = view.behaviorStyle.crouchGreet || view.behaviorStyle.idlePresence ? '开' : '关';
    const reply = `现在是「${view.name ?? options.botName ?? 'SIM'}」(${presetLabel})：${view.role}${addrText}；动作=${emotesText}`
      + (prefs ? `；记忆偏好=${prefs}` : '')
      + '。可用 !人设 列表 / 傲娇 / 名字 xxx / 称呼 xxx / 风格 xxx / 设定 xxx / 动作 开|关 / 重置，或直接聊天告诉我。';
    return { ok: true, changed: false, persona: current, reply };
  }

  const firstSpace = args.search(/[\s:：]+/u);
  const head = (firstSpace >= 0 ? args.slice(0, firstSpace) : args).trim();
  const rest = (firstSpace >= 0 ? args.slice(firstSpace).replace(/^[\s:：]+/u, '') : '').trim();
  const headLower = head.toLowerCase();

  if (headLower === 'list' || head === '列表' || ((headLower === 'preset' || head === '预设') && !rest)) {
    const items = PERSONA_PRESET_INFO.map(p => `${p.id}(${p.label})`).join('、');
    return {
      ok: true,
      changed: false,
      persona: current,
      reply: `可选人设预设：${items}。发「!人设 傲娇」或「!人设 活力」即可秒切，也能用「!人设 名字/称呼/风格/性格/身份/设定 ...」自定义。`,
    };
  }

  if (headLower === 'reset' || head === '重置' || head === '恢复默认') {
    const next = companionPersonaSchema.parse({
      ...presets.default,
      preset: 'default',
      name: options.botName,
      dialogueMode: current.dialogueMode,
    });
    return { ok: true, changed: true, persona: next, reply: '好嘞，已经恢复成默认老友设定啦。' };
  }

  const directPreset = resolvePersonaPresetAlias(args)
    ?? ((headLower === 'preset' || head === '预设') ? resolvePersonaPresetAlias(rest) : undefined);
  if (directPreset) {
    const presetDefaults = presets[directPreset];
    const info = PERSONA_PRESET_INFO.find(p => p.id === directPreset)!;
    const next = companionPersonaSchema.parse({
      ...presetDefaults,
      preset: directPreset,
      name: presetDefaults.name ?? current.name ?? options.botName,
      dialogueMode: current.dialogueMode,
    });
    const samples: Record<typeof directPreset, string> = {
      default: '好嘞，切回默认老友模式了，走起！',
      buddy: '行，切到联机搭子模式了，以后咱就平起平坐地玩。',
      chill: '行呀，慢慢来，以后我就用松弛点的语气陪你玩。',
      energetic: '好呀！切到活力冒险家模式啦，咱们随时出发！',
      tsundere: '哼，非要我换这个风格是吧……行吧，顺手陪你玩玩。',
      knight: '遵命，阁下。已切换为骑士伙伴模式，随时效劳。',
      jarvis: '您好，先生。贾维斯随时为您效劳，一切系统运转正常。',
    };
    return {
      ok: true,
      changed: true,
      persona: next,
      reply: samples[directPreset] ?? `已切换为「${info.label}」人设。`,
    };
  }
  if (headLower === 'preset' || head === '预设') {
    return {
      ok: false,
      changed: false,
      persona: current,
      reply: `没找到预设「${rest}」，发 !人设 列表 看看可选预设吧。`,
    };
  }

  const update = (patch: Partial<CompanionPersona>, reply: string): PersonaCommandResult => {
    const parsed = companionPersonaSchema.safeParse({
      ...current,
      ...patch,
      behaviorStyle: { ...current.behaviorStyle, ...(patch.behaviorStyle ?? {}) },
    });
    if (!parsed.success) {
      return { ok: false, changed: false, persona: current, reply: '这个设定太长或格式不对，能简短一点吗？' };
    }
    return { ok: true, changed: true, persona: parsed.data, reply };
  };

  if (headLower === 'name' || head === '名字' || head === '昵称') {
    if (!rest) return { ok: false, changed: false, persona: current, reply: '想让我叫啥？发「!人设 名字 小松」就行。' };
    const name = CLEAR_VALUE_RE.test(rest) ? options.botName : rest.slice(0, 100);
    return update({ name }, name ? `行，以后我就叫「${name}」啦！` : '好嘞，改回默认名字了。');
  }

  if (headLower === 'address' || head === '称呼' || head === '叫我') {
    if (!rest) return { ok: false, changed: false, persona: current, reply: '想让我怎么称呼你？发「!人设 称呼 老大」或「!人设 称呼 无」。' };
    const clear = CLEAR_VALUE_RE.test(rest);
    const playerAddress = clear ? '' : rest.slice(0, 100);
    return update(
      { playerAddress },
      clear ? '好嘞，以后直接跟你说话，不加多余称呼啦。' : `好嘞，${playerAddress}，以后就这么叫你！`,
    );
  }

  if (headLower === 'role' || head === '身份' || head === '角色') {
    if (!rest) return { ok: false, changed: false, persona: current, reply: '发「!人设 身份 陪你探险的魔法学徒」就能改身份。' };
    return update({ preset: 'custom', role: rest.slice(0, 240) }, `收到，新身份记下了：${rest.slice(0, 80)}。`);
  }

  if (headLower === 'style' || head === '风格' || head === '语气') {
    if (!rest) return { ok: false, changed: false, persona: current, reply: '发「!人设 风格 简短幽默、像损友」就能改说话风格。' };
    return update({ preset: 'custom', speakingStyle: rest.slice(0, 500) }, `懂了，以后就按「${rest.slice(0, 80)}」的风格聊。`);
  }

  if (headLower === 'personality' || head === '性格') {
    if (!rest) return { ok: false, changed: false, persona: current, reply: '发「!人设 性格 话痨,护短,爱开玩笑」就能改性格。' };
    const traits = rest.split(/[,，、/\s]+/u).map(s => s.trim()).filter(Boolean).slice(0, 16);
    if (!traits.length) return { ok: false, changed: false, persona: current, reply: '给几个性格关键词就行，比如「!人设 性格 乐观,细心」。' };
    return update({ preset: 'custom', personality: traits }, `性格已更新为：${traits.join('、')}。`);
  }

  if (headLower === 'catchphrases' || headLower === 'catchphrase' || head === '口头禅' || head === '口癖') {
    if (!rest) return { ok: false, changed: false, persona: current, reply: '发「!人设 口头禅 冲呀,稳了」或「!人设 口头禅 无」。' };
    const clear = CLEAR_VALUE_RE.test(rest);
    const catchphrases = clear ? [] : rest.split(/[,，、/\s]+/u).map(s => s.trim()).filter(Boolean).slice(0, 12);
    return update(
      { catchphrases },
      catchphrases.length ? `口头禅记下了：${catchphrases.join('、')}。` : '好嘞，口头禅已清空。',
    );
  }

  if (headLower === 'custom' || head === '设定' || head === '补充' || head === '背景') {
    if (!rest) return { ok: false, changed: false, persona: current, reply: '发「!人设 设定 喜欢聊建筑和风景」就能加自定义设定，发「!人设 设定 无」清空。' };
    const clear = CLEAR_VALUE_RE.test(rest);
    return update(
      { preset: clear ? current.preset : 'custom', customInstructions: clear ? undefined : rest.slice(0, 1200) },
      clear ? '已清空自定义补充设定。' : `自定义设定记住了，接下来都会照着演！`,
    );
  }

  if (headLower === 'crouch' || head === '连蹲') {
    if (ON_VALUE_RE.test(rest)) return update({ behaviorStyle: { ...current.behaviorStyle, crouchGreet: true } }, '好嘞，见面连蹲打招呼已开启！');
    if (OFF_VALUE_RE.test(rest)) return update({ behaviorStyle: { ...current.behaviorStyle, crouchGreet: false } }, '行，先关掉连蹲打招呼了。');
    return { ok: false, changed: false, persona: current, reply: '发「!人设 连蹲 开」或「!人设 连蹲 关」。' };
  }

  if (headLower === 'idle' || head === '空闲') {
    if (ON_VALUE_RE.test(rest)) return update({ behaviorStyle: { ...current.behaviorStyle, idlePresence: true } }, '好嘞，空闲自然小动作已开启！');
    if (OFF_VALUE_RE.test(rest)) return update({ behaviorStyle: { ...current.behaviorStyle, idlePresence: false } }, '行，空闲小动作已关闭。');
    return { ok: false, changed: false, persona: current, reply: '发「!人设 空闲 开」或「!人设 空闲 关」。' };
  }

  if (headLower === 'emotes' || headLower === 'emote' || head === '动作' || head === '互动') {
    if (ON_VALUE_RE.test(rest)) {
      return update(
        { behaviorStyle: { ...current.behaviorStyle, crouchGreet: true, idlePresence: true, expressiveEmotes: true } },
        '好嘞，活人感小动作和连蹲互动都打开啦！',
      );
    }
    if (OFF_VALUE_RE.test(rest)) {
      return update(
        { behaviorStyle: { ...current.behaviorStyle, crouchGreet: false, idlePresence: false, expressiveEmotes: false } },
        '行，活人感小动作和互动先关掉了。',
      );
    }
    return { ok: false, changed: false, persona: current, reply: '发「!人设 动作 开」或「!人设 动作 关」。' };
  }

  if (headLower === 'mode' || head === '模式') {
    if (/^(?:natural|自然|玩家|正常)$/i.test(rest)) {
      return update({ dialogueMode: 'natural' }, '切回自然聊天模式啦！');
    }
    if (/^(?:technical|debug|调试|技术)$/i.test(rest)) {
      return update({ dialogueMode: 'technical' }, '已切换为技术调试输出模式。');
    }
    return { ok: false, changed: false, persona: current, reply: '发「!人设 模式 自然」或「!人设 模式 调试」。' };
  }

  // Freeform persona description: e.g. "!人设 你是个爱讲冷笑话的矿工老哥"
  return update(
    { preset: 'custom', customInstructions: args.slice(0, 1200) },
    '收到，这个人设我记下了，马上照着这个感觉跟你聊！',
  );
}

const styleKey = /称呼|叫我|昵称|人设|性格|语气|风格|说话|口癖|口头禅|禁语|别说|不要|你叫|自称|名字|身份|address|nickname|persona|tone|style|call me|personality|catchphrase|avoid saying|don't say|bot.?name|role/i;
export function buildPersonaContext(persona: CompanionPersona, memory: Partial<CompanionMemory> | undefined,
  recentChat: readonly { player: string; text: string }[], ownerName?: string) {
  const owner = (ownerName || recentChat.at(-1)?.player)?.toLowerCase();
  const mine = (entry: { owner: string }) => entry.owner.toLowerCase() === owner;
  const memoryStyleAdaptations = (memory?.preferences ?? []).filter(mine)
    .filter(p => styleKey.test(p.key + ' ' + p.value))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(({ key, value }) => ({ key, value }));
  const botNamePref = memoryStyleAdaptations.find(p => /^(?:你叫|你的名字|伙伴名字|自称|bot.?name|companion.?name)$/i.test(p.key.trim())
    || /(?:伙伴名|你的名字|自称)/.test(p.key));
  const address = memoryStyleAdaptations.find(p => p !== botNamePref && (/称呼|叫我|昵称|address|nickname|call me/i.test(p.key)
    || /^(以后)?(叫我|call me )/i.test(p.value)));
  const nickname = address?.value.replace(/^(以后)?(叫我|call me )\s*/i, '').split(/[，,。]/)[0].trim();
  const noAddress = nickname && /^(?:无|不用|不要|别|不加|直接说|none\b|don't call)/i.test(nickname);
  const style = memoryStyleAdaptations.find(p => /语气|风格|说话|tone|style/i.test(p.key + p.value));
  const rolePref = memoryStyleAdaptations.find(p => /^(?:身份|角色|人设|role|persona)$/i.test(p.key.trim()));
  const episodes = (memory?.episodes ?? []).filter(mine).sort((a, b) => b.at - a.at);
  const places = (memory?.landmarks ?? []).filter(mine).sort((a, b) => b.updatedAt - a.updatedAt);
  const count = episodes.length + places.length;
  const familiarity: 'new' | 'familiar' | 'close' = count >= 6 ? 'close' : count ? 'familiar' : 'new';
  return {
    ...persona,
    name: botNamePref?.value.trim() || persona.name,
    role: rolePref?.value.trim() || persona.role,
    playerAddress: noAddress ? '' : nickname ?? persona.playerAddress,
    speakingStyle: style?.value ?? persona.speakingStyle,
    memoryStyleAdaptations, familiarity,
    recentEpisodes: episodes.slice(0, 3).map(e => e.summary.slice(0, 100)),
    landmarks: places.slice(0, 3).map(p => p.name),
  };
}

export function sanitizePlayerSpeech(text: string, persona: CompanionPersona): string {
  if (persona.dialogueMode !== 'natural') return text;
  const clean = text
    .replace(/(?:开始执行[:：]|【安全警告】|本轮执行额度|任务总时长上限|原生操作会保持占用|继续前先核对当前状态)[^\r\n]*/g, '')
    .replace(/【(?:进度|巡逻\/循环)[^】]*】/g, '')
    .replace(/[（(【\[][^()（）【】\[\]]*(?:程序自动验收|原生操作|执行额度|evidenceIds|[A-Z]{2,}_[A-Z_]+|client_observed|blueprint_completed)[^()（）【】\[\]]*[）)】\]]/g, '')
    .replace(/["']?evidenceIds?["']?\s*[:=]?\s*(?:\[[^\]]*\]|["']?[\w-]+["']?)?/gi, '')
    .replace(/(?:错误码|报错码|错误|报错|code)?\s*[:：=]?\s*\b(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|client_observed|blueprint_completed|api_completed|request_sent|server_confirmed)\b/g, '')
    .replace(/(?:错误码|报错码|证据ID|skill\.id)\s*[:：=]\s*[\w.-]*/gi, '')
    .replace(/[（(【\[]\s*[）)】\]]/g, '').replace(/^[，,；;：:\s]+/, '').trim();
  return /[\p{L}\p{N}\p{So}]/u.test(clean) ? clean : '嗯？能再说一遍吗？';
}

const notices = {
  preempt_suspend: '手头那事我先放放，先弄这个',
  resume_suspended: '刚才那事弄完了，我接着忙之前的',
  queue_enqueued: '记下了，忙完手头这个就去',
  paused_budget: '我先歇会儿，想让我接着干就发 !继续',
  paused_deadline: '忙了好一阵啦，我先歇会儿，发 !继续 就能接着来',
  paused_no_progress: '有点卡住了，我先停一下，想换个法子再叫我',
  paused_stalled_move: '这边走不动了，我先停一下，换条路试试？',
  paused_reconcile: '刚才那下没看清结果，我先停一下，免得弄两遍',
  paused_readonly: '看了半天还没头绪，我先停一下，要换个法子吗？',
  control_stop: '停下了', control_pause: '我先歇着', control_resume: '我接着来',
  control_no_goal: '我现在闲着呢，有啥事直接说',
  milestone_progress: '这一步搞定啦',
  survival_warning: '这边有点危险，快来帮我一把！',
  error_retry: '刚刚走神了没反应过来，能再说一遍不？',
  busy: '我还在帮别人忙，稍等一下哈',
  backlog_full: '手头的事太多啦，等我忙完几件再说吧',
  storage_error: '我这边记不住进度了，先停一下，得找管理员帮忙',
  review_pending: '还得等管理员确认一下，现在可以叫我停下或暂停',
  rate_limit: '慢点说，我有点跟不上啦',
  unauthorized: '我只能听指定玩家的安排哦',
  food_full: '我现在饱得慌（20/20），实在塞不下啦，先揣兜里等饿了再吃',
};
export type NoticeKind = keyof typeof notices | 'start_goal' | 'queue_started' | 'assessment_unverifiable' | 'control_status';
export function formatCompanionNotice(kind: NoticeKind, detail: string, persona: CompanionPersona,
  memory?: Partial<CompanionMemory>, owner?: string): string | null {
  if (persona.dialogueMode !== 'natural') return detail;
  if (kind === 'start_goal' || kind === 'queue_started') return null;
  if (kind === 'food_full') return formatFoodFullRefusal(persona, memory, owner);
  if (kind === 'assessment_unverifiable') return sanitizePlayerSpeech(detail, persona);
  if (kind === 'milestone_progress') {
    if (persona.preset === 'knight') return '这一步已办妥。';
    if (persona.preset === 'jarvis') return '这一阶段已妥善完成，先生。';
    if (persona.preset === 'energetic') return '漂亮，这步搞定啦！';
    if (persona.preset === 'chill') return '好啦，这步弄好了';
    if (persona.preset === 'tsundere') return '这一步嘛，顺手就搞定了';
  }
  if (kind === 'control_status') {
    return /对账中|技能|skill\.id|当前任务【|reconciling|waiting_(world|player)/i.test(detail)
      ? '我在看看手头的事怎么样了' : sanitizePlayerSpeech(detail, persona);
  }
  const owners = new Set(memory?.preferences?.map(p => p.owner.toLowerCase()));
  const adapted = buildPersonaContext(persona, memory, [], owner ?? (owners.size === 1 ? memory?.preferences?.[0].owner : undefined));
  const lead = adapted.playerAddress ? adapted.playerAddress + '，' : '';

  if (/^paused_(no_progress|stalled_move|readonly|reconcile|budget|deadline)$/.test(kind)) {
    const posMatch = detail.match(/位置=\((-?\d+),\s*(-?\d+),\s*(-?\d+)\)/);
    const where = posMatch ? `我现在停在 (${posMatch[1]}, ${posMatch[2]}, ${posMatch[3]}) 这边，` : '我这边';
    let text: string;
    if (/FOOD_FULL|饱食度.{0,8}满|满饱食度|吃不下|塞不下|20\s*\/\s*20/i.test(detail)) {
      return formatFoodFullRefusal(persona, memory, owner ?? (owners.size === 1 ? memory?.preferences?.[0].owner : undefined));
    }
    if (kind === 'paused_reconcile') {
      text = `${lead}${where}刚才那下没看清有没有生效，怕弄重了先停一下；您看一眼没问题的话叫我继续就行。`;
    } else if (kind === 'paused_budget' || kind === 'paused_deadline') {
      text = `${lead}${where}忙活了好一阵先歇口气，想让我接着干直接说一声就行。`;
    } else if (/ASCENT_BLOCKED|无法上升/.test(detail)) {
      text = `${lead}${where}前面坡太陡被地形挡住上不去了。方便给我带高度的坐标，或者您帮我垫两格路、往我这边靠一点吗？`;
    } else if (kind === 'paused_stalled_move' || /NO_PATH|PATH_BLOCKED|NAV_NO_PROGRESS|NAV_SEARCH_TIMEOUT|GOAL_NOT_REACHED|没有找到通往目标的路径|寻路超时|导航没有进展/.test(detail)) {
      text = `${lead}${where}路被地形或障碍挡住绕不过去了。您看要我换个方向绕过去，还是您往这边走几步接我一下？`;
    } else if (/EMPTY_SEARCH|OUTSIDE_PERCEPTION|PLAYER_NOT_VISIBLE|找不到|视野/.test(detail)) {
      text = `${lead}${where}周围视野里还没找到目标。方便报一下大概坐标，或者带我走近一点吗？`;
    } else if (/MISSING_ITEMS|INSUFFICIENT_ITEMS|缺少|材料|工具/.test(detail)) {
      text = `${lead}${where}手头材料或工具还不够，先停一下；您有多的丢给我，或者告诉我箱子在哪我就接着办。`;
    } else if (kind === 'paused_readonly') {
      text = `${lead}${where}看了半天还没找到合适的下手点，您能指一下具体位置或给个提示吗？`;
    } else {
      text = `${lead}${where}试了几次没走通，先停一下；您看要我换个法子，还是带我过去看看？`;
    }
    return sanitizePlayerSpeech(text, persona);
  }

  const ack = /^(control_(stop|pause|resume)|preempt_suspend|queue_enqueued)$/.test(kind);
  if (!ack) return notices[kind];
  const prefix = { default: '行', buddy: '行', chill: '行呀', energetic: '好呀！', tsundere: '哼，好吧', knight: '遵命', jarvis: '如您所愿', custom: '好' };
  const greeting = prefix[persona.preset ?? 'default'];
  const short = /高冷|简短|少废话|冷淡|terse/i.test(adapted.speakingStyle);
  const forbidden = adapted.memoryStyleAdaptations.some(({ key, value }) =>
    /禁语|别说|不要|avoid saying|don't say/i.test(key + value)
    && (value.includes(greeting) || key.includes(greeting) || /口癖|口头禅/.test(value)));
  const response = !greeting || short || forbidden ? '' : greeting + (greeting.endsWith('！') ? '' : '，');
  return sanitizePlayerSpeech(lead + response + notices[kind], persona);
}

function formatFoodFullRefusal(persona: CompanionPersona, memory?: Partial<CompanionMemory>, owner?: string): string {
  const owners = new Set(memory?.preferences?.map(p => p.owner.toLowerCase()));
  const adapted = buildPersonaContext(persona, memory, [], owner ?? (owners.size === 1 ? memory?.preferences?.[0].owner : undefined));
  const lead = adapted.playerAddress ? adapted.playerAddress + '，' : '';
  const body = persona.preset === 'jarvis'
    ? '我现在饱得慌（20/20），实在吃不下啦，先收着等饿了再吃。'
    : persona.preset === 'knight'
      ? '我现在已经是满饱食（20/20），实在塞不下，先收起来等饿了再吃。'
      : persona.preset === 'chill'
        ? '我肚子撑着呢（20/20），真吃不下啦，先放着等饿了再说。'
        : '我现在饱得慌（20/20），实在塞不下啦，先揣兜里等饿了再吃。';
  return sanitizePlayerSpeech(lead + body, persona);
}
