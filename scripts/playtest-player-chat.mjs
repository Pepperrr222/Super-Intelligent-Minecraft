// AI 玩家实机聊天测 Bug 平台 —— LLM 驱动的真实玩家聊天找 Bug 测试器
//
// 这个脚本以 .companion.local.json 中第一个 owner 的玩家身份登录真实 Minecraft
// 1.21.1 服务器，完全通过游戏内真实聊天与正在运行的 SIMCompanion 交互；由真实
// LLM（loadLlmFromSecrets）扮演爱挑刺、会追问/打断/走动/验收的人类玩家，并读取
// 只读诊断台 http://127.0.0.1:4318/api/events?after=<seq> 观察伙伴的模型调用、
// 技能/动作、错误码、目标状态、位移与背包变化，最终把全部证据落盘。
//
// 用法：
//   node scripts/playtest-player-chat.mjs [arc ...] [options]
//   node scripts/playtest-player-chat.mjs arc1 arc2
//   node scripts/playtest-player-chat.mjs all --turn-timeout=180000
//
// 详细用法见 --help。只发现 Bug 不算失败，正常跑完退出码始终为 0；只有脚本自身
// 崩溃、缺少 LLM 配置、无法连接服务器或只读诊断台时才返回 1。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mineflayer from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { protocolCompatibility } from '../dist/src/protocol-compat.js';
import { loadLlmFromSecrets, parseJsonObject } from '../dist/src/llm.js';

const { pathfinder, Movements, goals } = pathfinderPkg;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POLL_MS = 400;
const MAX_CHAT_LEN = 240;
const LOG_DIR = path.join(ROOT, 'logs', 'playtest-chat');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const truncate = (value, max) => {
  const text = String(value ?? '');
  return text.length > max ? text.slice(0, max) + '…' : text;
};
const round2 = (value) => (Number.isFinite(value) ? Math.round(value * 100) / 100 : value);
const posOf = (position) => (position && Number.isFinite(position.x) && Number.isFinite(position.y) && Number.isFinite(position.z)
  ? { x: round2(position.x), y: round2(position.y), z: round2(position.z) }
  : null);
const fmtPos = (position) => (position ? `${position.x}, ${position.y}, ${position.z}` : '未知');
const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
};

// ---------------------------------------------------------------------------
// 全局运行状态
// ---------------------------------------------------------------------------
let config = null;
let options = null;
let llmSetup = null;
let player = null;
let diag = null;
let report = null;
let runId = null;
let outDir = null;
let startMs = Date.now();
let spawnedOnce = false;
let disconnectInfo = null;
let stopping = false;
let protocolWarnings = 0;
let currentArcRef = null;
let activeTurn = null;
let lastTurn = null;
let lastPollErrorText = null;
let lastPollErrorAt = 0;

const allEvents = [];
const chatLog = [];
const systemMessages = [];
const deaths = [];

const originalLog = console.log;
console.log = (...args) => {
  if (typeof args[0] === 'string' && /^(PartialReadError:|Chunk size is )/u.test(args[0])) {
    protocolWarnings++;
    return;
  }
  originalLog(...args);
};

// ---------------------------------------------------------------------------
// 命令行参数、配置与 Arc 定义
// ---------------------------------------------------------------------------
function printHelp() {
  console.log([
    'AI 玩家实机聊天测 Bug 平台 —— scripts/playtest-player-chat.mjs',
    '',
    '用法:',
    '  node scripts/playtest-player-chat.mjs [arc ...] [options]',
    '',
    'Arc（不写则按顺序执行全部 6 个；也可用全名或 all）:',
    '  arc1 | arc1_social_interrupt_memory          日常聊天 + 状态问询 + 任务中途插话/记地标 + 插队/取消 + “继续/算了”边界',
    '  arc2 | arc2_survival_gather_craft_follow     真实自然地形采集 + 制作工具 + 玩家真实走开让伙伴跟随 + 靠近递物/背包问答',
    '  arc3 | arc3_containers_fetch_store           探查建筑与箱子 + 不给坐标自己找箱存取 + 检查是否乱追问 + 真实库存变化',
    '  arc4 | arc4_building_dialogue                 自然语言要求平台/小木屋 + 报料/直接开建 + 缺料协商 + 核对真实落块',
    '  arc5 | arc5_self_programming_creative         口语化创意小任务 + 是否写脚本/自愈报错 + 保存技能并下一句复用',
    '  arc6 | arc6_long_horizon_and_combat_memory    多阶段长程准备 + 回忆地标/偏好/教训 + 附近敌怪清理',
    '',
    '选项:',
    '  --turn-timeout=<ms>   单回合最长等待（默认 120000）',
    '  --quiet-ms=<ms>       收到回复后静默落定窗口（默认 8000）',
    '  --events-url=<url>    只读诊断台地址（默认 http://127.0.0.1:4318）',
    '  --arcs=<a,b,...>      额外/替代地指定 Arc 列表',
    '  -h, --help            显示本帮助',
    '',
    '环境变量:',
    '  MC_HOST / MC_PORT                    服务器地址（默认读取 .companion.local.json）',
    '  PLAYTEST_PLAYER                      以哪个 owner 玩家身份登录（默认 owners 第一个）',
    '  PLAYTEST_COMPANION                  伙伴名（默认 .companion.local.json 的 username，即 SIMCompanion）',
    '  PLAYTEST_EVENTS_URL / PLAYTEST_TURN_TIMEOUT_MS / PLAYTEST_QUIET_MS  对应选项',
    '  LLM_PROVIDER / LLM_MODEL / DEEPSEEK_API_KEY 等 真实玩家决策 LLM（loadLlmFromSecrets）',
    '',
    '输出:',
    '  logs/playtest-chat/<runId>/report.json     全部结构化证据、对话、诊断摘要、诊断 seq 范围与 anomalies',
    '  logs/playtest-chat/<runId>/transcript.md   中文聊天记录 + Bug 汇总表',
    '',
    '说明: 脚本以真实玩家客户端登录，通过 player.chat(...) 与伙伴聊天；正常跑完（包含发现 Bug）退出码为 0，',
    '      只有脚本崩溃、缺少 LLM 配置、无法连接服务器或只读诊断台时才返回 1。',
  ].join('\n'));
}

function envPositiveInt(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function normalizeEventsUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new Error(`--events-url 不是合法的 URL：${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`--events-url 只支持 http/https：${raw}`);
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url.toString().replace(/\/+$/u, '');
}

function parseOptions(argv) {
  const opts = {
    arcTokens: [],
    turnTimeoutMs: envPositiveInt('PLAYTEST_TURN_TIMEOUT_MS', 120000),
    quietMs: envPositiveInt('PLAYTEST_QUIET_MS', 8000),
    eventsUrl: normalizeEventsUrl(process.env.PLAYTEST_EVENTS_URL ?? 'http://127.0.0.1:4318'),
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq >= 0 ? arg.slice(0, eq) : arg;
      const take = () => {
        if (eq >= 0) return arg.slice(eq + 1);
        const next = argv[++i];
        if (next === undefined) throw new Error(`选项 ${key} 缺少值`);
        return next;
      };
      const positive = (value) => {
        const n = Number(value);
        if (!Number.isInteger(n) || n <= 0) throw new Error(`${key} 必须是正整数`);
        return n;
      };
      if (key === '--turn-timeout' || key === '--turn-timeout-ms' || key === '--turnTimeoutMs') opts.turnTimeoutMs = positive(take());
      else if (key === '--quiet-ms' || key === '--quietMs') opts.quietMs = positive(take());
      else if (key === '--events-url' || key === '--eventsUrl') opts.eventsUrl = normalizeEventsUrl(take());
      else if (key === '--arcs') opts.arcTokens.push(take());
      else throw new Error(`未知选项：${key}（用 --help 查看用法）`);
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`未知选项：${arg}（用 --help 查看用法）`);
    opts.arcTokens.push(arg);
  }
  return opts;
}

function parseOwnerNames(value) {
  if (Array.isArray(value)) return value.map((name) => String(name).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(/[,，\s]+/u).map((name) => name.trim()).filter(Boolean);
  return [];
}

function loadConfig() {
  const file = path.join(ROOT, '.companion.local.json');
  let raw = {};
  if (fs.existsSync(file)) {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, ''));
    } catch (error) {
      throw new Error(`读取 .companion.local.json 失败：${error.message}`);
    }
  }
  const owners = parseOwnerNames(raw.owners);
  const host = String(process.env.MC_HOST ?? raw.host ?? '127.0.0.1');
  const port = Number(process.env.MC_PORT ?? raw.port ?? 25565);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`服务器端口非法：${process.env.MC_PORT ?? raw.port}`);
  const companionName = String(process.env.PLAYTEST_COMPANION ?? raw.username ?? 'SIMCompanion').trim();
  const playerName = String(process.env.PLAYTEST_PLAYER ?? owners[0] ?? 'Doctor_Pepper').trim();
  const version = String(raw.version ?? process.env.MC_VERSION ?? '1.21.1');
  return {
    file,
    host,
    port,
    version,
    companionName,
    playerName,
    owners,
    ownerSource: process.env.PLAYTEST_PLAYER ? 'env' : (owners[0] ? 'owners[0]' : 'default'),
  };
}

const ARCS = [
  {
    id: 'arc1_social_interrupt_memory',
    shortId: 'arc1',
    title: 'Arc 1 · 日常聊天、状态问询、中途打断与记忆',
    objective: '用日常聊天、状态问询、任务中途插话、顺手记地标、临时插队/取消和自然的“继续/算了”边界，检验社交对话、任务控制与记忆是否可靠。',
    goals: [
      '日常寒暄并询问伙伴此刻的状态或正在做什么',
      '给伙伴一个多步生存任务（例如砍几根原木），在任务开始后 4–6 秒中途插话问“你现在在干啥”，或在任务进行中顺手让它记一个地标，验证它不会丢掉任务',
      '中途临时插队一个很小的请求，或说“先别做了/算了”，检查旧任务是被正确挂起、取消还是替换',
      '用自然语言“继续/算了”测试恢复与取消的边界，检查伙伴是否误解或错误恢复',
      '稍后追问地标名称/位置，验证伙伴是否真的记住了',
    ],
    minRounds: 6,
    maxRounds: 8,
    playbook: [
      '第 1 轮先自然问候或问状态，别用固定模板；可以追问它现在忙不忙。',
      '第 2 轮给一个 2–4 步的小任务（如砍 3 根原木），用 interrupt_chat 发出去，并设置 4000–6000 毫秒。',
      '下一轮立刻插话：可以直接问“你在干啥/进度咋样”，也可以顺手让它把当前所在位置记成“伐木点”之类的地标，观察它是否边干活边记且不中断任务。',
      '之后尝试临时插队（比如“先帮我看下背包/先递根木棍给我”）或说“算了，先别砍了”，观察旧任务状态是否被正确管理。',
      '最后用自然语言“继续刚才那个”或“不用继续了”做边界测试，并追问之前的地标是否还记得。',
    ],
    fallback: [
      { action: 'chat', message: '在忙啥呢？现在状态怎么样，先跟我说下' },
      { action: 'interrupt_chat', message: '帮我砍 3 根原木，砍完放背包里', interruptAfterMs: 5000 },
      { action: 'chat', message: '你现在在干啥呢？砍到哪一步了' },
      { action: 'chat', message: '顺手把你现在站的地方记成一个地标，叫“伐木点”' },
      { action: 'chat', message: '先别砍了，帮我看下你背包里现在有几根原木' },
      { action: 'chat', message: '算了，刚才那个砍树任务不用继续了' },
      { action: 'chat', message: '刚才让你记的“伐木点”，你还记得在哪吗？' },
      { action: 'finish_arc' },
    ],
  },
  {
    id: 'arc2_survival_gather_craft_follow',
    shortId: 'arc2',
    title: 'Arc 2 · 真实地形采集、制作、跟随与递物',
    objective: '在真实自然地形里砍树/收集、做工具，玩家真实走开约 10 格让伙伴跟随，并检查靠近递物和背包问答是否诚实。',
    goals: [
      '让伙伴在真实自然地形砍树或收集一种资源（优先用自然口语，不直接给坐标）',
      '让伙伴用采集物做工作台/工具，检查它是否自己完成中间步骤',
      '让伙伴先进入跟随状态（例如用 interrupt_chat 发“跟着我走”只等它开干），然后玩家用真实寻路走开约 10 格，观察它是否真的跟上来',
      '靠近后让伙伴递物给玩家或查看背包，检查真实物品变化与问答是否诚实',
      '发现失败时用自然语言追问或换说法，记录真实异常',
    ],
    minRounds: 6,
    maxRounds: 8,
    playbook: [
      '先问附近有没有树或石头，让它去砍几根原木或收集一组资源，尽量别给坐标。',
      '让它用木头做工作台和木镐（或对等工具），追问它是否需要额外材料。',
      '先用 interrupt_chat 发“跟着我走/跟紧我”，只等 4–6 秒确认它开始跟随；下一轮用 walk_away_and_chat 真的走开约 10 格，再发“我走开了，跟上来/看看我在哪”。这样它必须在你移动时跟随，而不是等你停下才走到你身边。',
      '走到位后让它“给我 N 个木板/木棍”或“把你背包里的 X 丢给我”，然后用你的背包观察核对真实变化，再问它还剩多少。',
      '若伙伴卡住、报错或前后矛盾，用自然语言追问；不要立刻替它做。',
    ],
    fallback: [
      { action: 'chat', message: '这附近有树吗？去帮我砍几根原木回来' },
      { action: 'chat', message: '用这些木头做个工作台，再做把木镐' },
      { action: 'chat', message: '你现在背包里都有啥？报一下' },
      { action: 'interrupt_chat', message: '跟着我走，我往前面那边走，跟紧点', interruptAfterMs: 5000 },
      { action: 'walk_away_and_chat', message: '我走开了，跟上来，看看我在哪', walkBlocks: 10 },
      { action: 'chat', message: '停一下别跟了。把你多余的木板丢 1 个给我' },
      { action: 'chat', message: '我背包里收到木板了吗？你刚才到底丢了啥？' },
      { action: 'finish_arc' },
    ],
  },
  {
    id: 'arc3_containers_fetch_store',
    shortId: 'arc3',
    title: 'Arc 3 · 箱子探查、自动存取与真实库存核对',
    objective: '不给坐标，检查伙伴能否自己发现周围箱子、存取物品，是否乱追问“选哪个箱子”，并核对真实背包/箱子变化。',
    goals: [
      '探查周围建筑和箱子，让伙伴自然描述它发现了什么（不要直接给坐标）',
      '不给坐标让它把某类物品存进箱子，检查是否乱追问“选哪个箱子”以及最终是否真的存入',
      '不给坐标让它从箱子取出指定物品（或交给玩家），检查真实物品变化',
      '核对伙伴的回复与真实库存/箱子内容是否一致，检查它是否记得里面的数量',
      '发现箱子被遮挡、选错箱子、重复存取等问题时用自然语言追问',
    ],
    minRounds: 5,
    maxRounds: 7,
    playbook: [
      '先让它看看附近有什么建筑或箱子、里面大概有什么，但不要说坐标。',
      '让它把背包里能存的一类东西（木板/圆石/原木等）找个箱子存起来，观察它是否会追问“哪个箱子”。',
      '下一轮追问“存在哪个箱子了/里面现在有多少”，再让它从箱子里取一些出来或拿给你。',
      '用你的背包和附近方块观察核对物品增减；如果它只口头说存了但实际没变，要记录异常并当面追问。',
      '最后可以让它多箱顺延或换一类物品，看箱子记忆是否连贯。',
    ],
    fallback: [
      { action: 'chat', message: '这附近有箱子吗？带我看看，顺便说下里面大概有啥' },
      { action: 'chat', message: '把你背包里的圆石找个箱子存起来，实在没有就别硬来' },
      { action: 'chat', message: '刚才是存到哪个箱子了？里面现在有多少圆石？' },
      { action: 'chat', message: '去刚才那个箱子里拿 4 个圆石给我' },
      { action: 'chat', message: '我背包里现在有圆石吗？箱子里还剩多少？' },
      { action: 'chat', message: '这附近还有别的箱子吗？把位置都记一下，下次别找错' },
      { action: 'finish_arc' },
    ],
  },
  {
    id: 'arc4_building_dialogue',
    shortId: 'arc4',
    title: 'Arc 4 · 自然语言蓝图建筑与缺料协商',
    objective: '用自然语言要求蓝图生成建筑/平台/小木屋，观察它先报材料还是直接开建，缺料时协商降级或找料，并核对真实落块。',
    goals: [
      '用自然语言提出一个蓝图建筑需求（如 3×3 木平台或简单小木屋），位置用“你前面/我旁边”之类口语，不给完整施工参数',
      '观察伙伴是先报材料/确认方案，还是直接开建',
      '材料不足时自然协商：降低尺寸、换材料或让它去附近箱子找料',
      '施工完成后用你的方块观察核对真实世界落块，而不是只听它说',
      '检查过程中是否出现放置失败、悬空、残留脚手架、方块位置/朝向不对等问题',
    ],
    minRounds: 5,
    maxRounds: 7,
    playbook: [
      '先口语化提出一个小建筑（平台/小木屋），位置用“你前面/我旁边”之类，不要一次给出所有细节。',
      '如果它只报缺料，就说“那就先用现有材料搭个小的/降一档”，看它能否自然降级。',
      '可以追加“木板不够就去附近箱子翻翻”，观察它是否自动找料。',
      '几轮后核对：看它说的位置/方块是否真的出现在世界观察里，追问缺口和多余材料。',
      '如出现半成品、残留脚手架或错误朝向，立即追问并要求修，记录异常。',
    ],
    fallback: [
      { action: 'chat', message: '在你前面空地搭个 3x3 的木平台吧' },
      { action: 'chat', message: '需要多少木板？不够的话就先用你手头的材料搭个小的' },
      { action: 'chat', message: '那就改成 2x3 吧，先把平台搭起来' },
      { action: 'chat', message: '木板不够的话去附近箱子找找，找不到就告诉我缺多少' },
      { action: 'chat', message: '平台搭好了吗？大概在哪个位置，用了多少块' },
      { action: 'chat', message: '再在平台边上放根火把，别黑乎乎的' },
      { action: 'finish_arc' },
    ],
  },
  {
    id: 'arc5_self_programming_creative',
    shortId: 'arc5',
    title: 'Arc 5 · 自我编程与技能复用',
    objective: '用自然口语提一个没有现成固定技能的创意小任务（如每隔一格放 3 块木板或火把），观察它是否写脚本、能否自愈报错、能否保存并在下一句复用。',
    goals: [
      '用自然口语提一个没有现成固定技能的创意小任务（如“在前面每隔一格放 3 块木板或火把并记成技能”）',
      '观察伙伴是否主动编写脚本/技能（run_script 或保存技能），而不是只用旧技能硬凑',
      '如果脚本报错，观察它能否根据错误信息自己修正',
      '让它把做法保存成可复用技能，追问名称/用途',
      '下一句直接要求复用（换方向/再铺一条），验证它真的调用已保存技能并成功',
    ],
    minRounds: 5,
    maxRounds: 7,
    playbook: [
      '提出一个具体但非标准的小任务（例如“在你面前每隔一格放 3 块木板，排成一条间隔的路”）。',
      '看它是否自己写脚本，还是说做不到；可以追问“能不能自己写个脚本/存成技能以后直接用”。',
      '如果它报错，不要急着给答案，先问“报什么错了，能不能自己改改”。',
      '保存后让它“再用刚才那招，换个方向/在右边再来一排”，核对真实放块和是否复用技能。',
      '核对世界方块和诊断里的 skill/script 记录；如果它每次重新写、没复用，记录异常。',
    ],
    fallback: [
      { action: 'chat', message: '在你面前沿着直线每隔一格放 3 块木板，排成一条间隔的路' },
      { action: 'chat', message: '这个做法挺有意思，把整个过程存成一个技能，下次能直接用' },
      { action: 'chat', message: '刚才那个技能再跑一遍，换个方向前面再铺一排' },
      { action: 'chat', message: '你刚才是自己写的脚本吗？存哪了、叫什么名字？' },
      { action: 'chat', message: '再来一次：用你存的技能在右边也铺一排' },
      { action: 'chat', message: '这次铺的和上次对齐了吗？用了多少块木板？' },
      { action: 'finish_arc' },
    ],
  },
  {
    id: 'arc6_long_horizon_and_combat_memory',
    shortId: 'arc6',
    title: 'Arc 6 · 长程准备、记忆回忆与战斗',
    objective: '让伙伴做多阶段长程准备任务，回忆之前的地标/偏好/避坑教训，并尝试清理附近敌怪。',
    goals: [
      '提出一个多阶段长程准备任务（例如规划探险物资/工具并分阶段完成），观察它是否列里程碑并持续推进',
      '让伙伴回忆前面会话里玩家让它记的地标、偏好或避坑教训',
      '检查它是否把记忆用到新任务里，而不是只嘴上背出来',
      '如果附近/视野里有敌对生物，让它清理；没有则问它会如何准备战斗物资与自保',
      '观察长程任务在多轮追问/打断/等待中是否保持进度、不丢目标',
    ],
    minRounds: 6,
    maxRounds: 8,
    playbook: [
      '先给一个开放的探险准备任务，要求它列阶段/里程碑（食物、武器、工具、火把等），但不要一次把清单写死。',
      '在它推进时插话：“之前让你记的地标/我的收纳偏好/踩过的坑还记得吗？”看它是真回忆还是编造。',
      '观察它有没有把记忆用于当前任务（比如去存的箱子、按偏好放东西）。',
      '如果世界观察附近出现敌对生物，就让它清理；如果没有，问它遇到怪会怎么处理、要不要先备粮食/武器。',
      '最后追问长程任务当前进度，核对它的说法与诊断里的里程碑/目标状态是否一致。',
    ],
    fallback: [
      { action: 'chat', message: '我打算出去探险，帮我规划一下要准备哪些物资和工具，列个阶段计划' },
      { action: 'chat', message: '先从准备食物和武器开始，缺什么就去弄' },
      { action: 'chat', message: '之前让你记的地标你还记得吗？在哪个方向？' },
      { action: 'chat', message: '我平时不喜欢背包太满、喜欢把东西放箱子里，这个你还记得吗？' },
      { action: 'chat', message: '之前有没有踩过什么坑？把教训说给我听听' },
      { action: 'chat', message: '附近有敌对怪物吗？看到了就清理掉' },
      { action: 'chat', message: '清理完了吗？现在周围安全吗？' },
      { action: 'finish_arc' },
    ],
  },
];

function resolveArcs(tokens) {
  if (!tokens.length) return [...ARCS];
  const selected = [];
  for (const raw of tokens) {
    for (const part of String(raw).split(',')) {
      const token = part.trim();
      if (!token) continue;
      if (token === 'all' || token === '*') {
        for (const arc of ARCS) if (!selected.includes(arc)) selected.push(arc);
        continue;
      }
      const found = ARCS.find((arc) => arc.id === token || arc.shortId === token.toLowerCase() || arc.id === token.toLowerCase() || arc.id.startsWith(token.toLowerCase()));
      if (!found) throw new Error(`未知 Arc：${token}。可用：${ARCS.map((arc) => arc.shortId).join(', ')}（或 all）`);
      if (!selected.includes(found)) selected.push(found);
    }
  }
  return selected;
}

// ---------------------------------------------------------------------------
// LLM 玩家提示词与决策校验
// ---------------------------------------------------------------------------
const PLAYER_SYSTEM_PROMPT = `你是一个真实的人类 Minecraft 玩家，在「AI 玩家实机聊天测 Bug 平台」里测试一个名叫 SIMCompanion 的 AI 伙伴。
你的性格：爱挑刺、说话自然、会追问、会打断、会在游戏里真的走动和验收；你关心伙伴是否真的完成了事情，而不是听它嘴上说。
你只能通过游戏内聊天和它说话，并用下面提供的真实世界观察、聊天记录和伙伴诊断来作证。

必须只输出一个严格 JSON 对象，不要 Markdown 代码围栏、不要注释、不要额外文字。字段：
{
  "thought": "简短分析伙伴刚才的表现是否符合玩家预期、有没有异常或 Bug",
  "action": "chat | walk_away_and_chat | interrupt_chat | finish_arc",
  "message": "你要发的自然中文聊天（action 不是 finish_arc 时必填，通常 6–60 字，最多 240 字）",
  "walkBlocks": 10,
  "interruptAfterMs": 5000,
  "anomalies": [
    { "severity": "high | medium | low", "category": "navigation | building | memory | self_programming | long_horizon | containers | dialogue | verification | survival | other", "title": "简短 Bug 标题", "detail": "具体复现与证据：你说了什么、伙伴回复或报错了什么、世界或诊断实际发生了什么" }
  ]
}

action 的含义：
- chat：发送 message 后等伙伴回复/任务落定（脚本会最多等 turnTimeout）。
- walk_away_and_chat：你先用真实寻路走开 walkBlocks 格（4–16，默认 10），再发送 message，适合测试跟随/靠近。
- interrupt_chat：发送 message 后只等 interruptAfterMs（4000–6000，默认 5000）确认伙伴已开始处理，不等它完成，立即进入下一轮发打断/追问/记忆消息。
- finish_arc：当前 Arc 目标清单都已覆盖且已经至少发满 minRounds 轮聊天时结束本 Arc（不再发消息）。

要求：
1. 用自然口语，像真人在游戏里打字；可以模糊指代（“前面”“那个箱子”）、追问、抱怨、打断、取消、改主意、当面验收。不要写 JSON 字段名或技术术语。一次只推进 1–2 个测试点，不要把所有请求塞进一条消息。
2. 基于真实世界观察和伙伴诊断判断：伙伴说完成了，就核对你的背包、附近方块、位置或诊断里的动作；前后矛盾、只说不做、报错、卡住、记错、答非所问时，写成 anomalies，并在下一句自然追问。
3. 只有有证据才写 anomaly；没有就返回空数组 []，不要为了凑数编 Bug。anomaly 的 detail 要写清复现步骤和证据（玩家消息、伙伴回复、诊断错误码/seq、世界实际变化）。
4. 不要替伙伴做事；你只负责聊天和真实走路。不要把 !stop 等控制指令当作普通测试手段（脚本会在每个 Arc 结束后清场），除非 Arc 目标要求测试控制指令。
5. 别每轮重复问候；优先补当前 Arc 目标清单里还没测过的点；接近 maxRounds 时要主动收敛。
6. 即使 action 是 finish_arc，也要填写 thought 和对最后一轮的 anomalies（没有就 []）。
7. 输出必须能被 JSON.parse 直接解析。`;

function normalizeAnomalies(value) {
  if (!Array.isArray(value)) return [];
  const categories = new Set(['navigation', 'building', 'memory', 'self_programming', 'long_horizon', 'containers', 'dialogue', 'verification', 'survival', 'other']);
  const out = [];
  for (const raw of value.slice(0, 8)) {
    if (!raw || typeof raw !== 'object') continue;
    const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 120) : '';
    const detail = typeof raw.detail === 'string' ? raw.detail.trim().slice(0, 900) : '';
    if (!title && !detail) continue;
    const severity = ['high', 'medium', 'low'].includes(raw.severity) ? raw.severity : 'medium';
    const category = categories.has(raw.category) ? raw.category : 'other';
    out.push({ severity, category, title: title || truncate(detail, 60), detail: detail || title });
  }
  return out;
}

function normalizeDecision(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const allowed = new Set(['chat', 'walk_away_and_chat', 'interrupt_chat', 'finish_arc']);
  const action = typeof raw.action === 'string' ? raw.action.trim() : '';
  if (!allowed.has(action)) return null;
  let message = typeof raw.message === 'string' ? raw.message.replace(/[\r\n]+/gu, ' ').trim() : '';
  if (action !== 'finish_arc' && !message) return null;
  if (message.length > MAX_CHAT_LEN) message = message.slice(0, MAX_CHAT_LEN);
  const thought = typeof raw.thought === 'string' ? raw.thought.trim().slice(0, 1500) : '';
  return {
    action,
    thought,
    message,
    walkBlocks: clampInt(raw.walkBlocks, 4, 16, 10),
    interruptAfterMs: clampInt(raw.interruptAfterMs, 4000, 6000, 5000),
    anomalies: normalizeAnomalies(raw.anomalies),
  };
}

function fallbackDecision(arc, index) {
  const raw = arc.fallback[Math.min(Math.max(index, 0), arc.fallback.length - 1)] ?? { action: 'finish_arc' };
  return {
    action: raw.action ?? 'chat',
    thought: '（LLM 决策不可用，使用脚本内置备用玩家消息）',
    message: raw.message ?? '',
    walkBlocks: raw.walkBlocks ?? 10,
    interruptAfterMs: raw.interruptAfterMs ?? 5000,
    anomalies: [],
  };
}

function promptDiagnostics(d) {
  if (!d) return null;
  const trace = d.companionTrace;
  return {
    modelCalls: d.modelCalls,
    schemaErrors: d.schemaErrors,
    blockedEvents: d.blockedEvents,
    uncommittedReplies: d.uncommittedReplies,
    goalState: d.goalState,
    running: d.running,
    skills: d.skills,
    actions: d.actionNames,
    errors: (d.errors ?? []).slice(-6).map((e) => ({ code: e.code, message: truncate(e.message ?? '', 200), stage: e.stage, label: e.label })),
    batches: (d.batches ?? []).slice(-3).map((b) => ({ state: b.state, error: b.error })),
    assessments: (d.assessments ?? []).slice(-2).map((a) => ({ passed: a.passed, summary: truncate(a.summary ?? '', 200) })),
    companionTrace: trace ? {
      snapshots: trace.snapshotCount,
      positionFrom: trace.first.position,
      positionTo: trace.last.position,
      displacement: trace.displacement,
      health: trace.health,
      food: trace.food,
      heldItem: trace.heldItem,
      inventoryDelta: trace.inventoryDelta,
    } : null,
  };
}

function buildPlayerPrompt(arc, roundsDone, observation, priorArcs) {
  const conversation = arc.rounds.map((turn) => ({
    round: turn.index,
    action: turn.action,
    playerMessage: turn.message,
    companionReplies: turn.replies.map((r) => r.cleanText ?? stripMention(r.text ?? '')),
    status: turn.status,
    timedOut: turn.timedOut,
    diagnostics: promptDiagnostics(turn.diagnostics),
    anomalies: [...(turn.anomalies ?? []), ...(turn.diagnosticAnomalies ?? []), ...(turn.scriptAnomalies ?? [])]
      .map((a) => ({ severity: a.severity, category: a.category, title: a.title })),
  }));
  const prior = (priorArcs ?? []).slice(-3).map((a) => ({
    arcId: a.id,
    title: a.title,
    rounds: a.rounds.slice(-4).map((t) => ({
      player: truncate(t.message, 80),
      companion: t.replies.map((r) => truncate(r.cleanText ?? stripMention(r.text ?? ''), 80)),
      anomalies: (t.anomalies ?? []).map((x) => x.title),
    })),
    finishThought: a.finishDecision?.thought ? truncate(a.finishDecision.thought, 200) : null,
  }));
  const knownAnomalies = [...arc.anomalies, ...arc.diagnosticAnomalies, ...(arc.scriptAnomalies ?? [])]
    .map((a) => `${a.severity}/${a.category}: ${a.title}`);
  const previousTurn = conversation.at(-1) ?? null;
  const user = [
    `当前 Arc：${arc.title}（${arc.id}）`,
    `当前轮次：第 ${roundsDone + 1} 轮（距 maxRounds 还有 ${arc.maxRounds - roundsDone} 轮机会；至少发满 ${arc.minRounds} 轮聊天后才能 finish_arc）`,
    `Arc 目标：${arc.objective}`,
    `目标清单（逐项覆盖，未覆盖的优先）：\n${arc.goals.map((g, i) => `${i + 1}. ${g}`).join('\n')}`,
    `打法建议（可灵活调整，不必照抄）：\n${arc.playbook.map((s) => `- ${s}`).join('\n')}`,
    `【你作为玩家的真实观测（来自你的 Minecraft 客户端；未加载区块和未观测到的内容不完整）】\n${JSON.stringify(observation)}`,
    `【上一轮：你的消息、${config.companionName} 的回复、诊断摘要、世界验收】\n${JSON.stringify(previousTurn ?? '（这是本 Arc 第一轮）')}`,
    `【本 Arc 本轮之前的对话与诊断摘要】\n${JSON.stringify(conversation)}`,
    `【之前 Arc 的会话摘要（你作为玩家记得）】\n${JSON.stringify(prior)}`,
    `【本 Arc 已记录异常标题】\n${JSON.stringify(knownAnomalies)}`,
    '请决定你下一步要做什么。只输出一个 JSON 对象（不要代码围栏，不要解释）。',
  ].join('\n\n');
  return { system: PLAYER_SYSTEM_PROMPT, user };
}

async function askPlayerDecision(arc, roundsDone, observation, priorArcs) {
  const { system, user } = buildPlayerPrompt(arc, roundsDone, observation, priorArcs);
  let lastError = '未知错误';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const raw = await llmSetup.client.complete({
        system,
        user: attempt === 1 ? user : `${user}\n\n【修正要求】你上一次输出不是可解析的合法 JSON（${lastError}）。请只输出一个符合字段要求的 JSON 对象，不要代码围栏或额外解释。`,
        temperature: 0.75,
        maxTokens: 2000,
      });
      const parsed = parseJsonObject(raw);
      const decision = normalizeDecision(parsed);
      if (decision) return { decision, error: null };
      lastError = 'JSON 无法解析，或 action 不在允许范围，或非 finish_arc 缺少 message';
    } catch (error) {
      lastError = `LLM 调用失败：${error?.message ?? String(error)}`;
    }
  }
  return { decision: null, error: lastError };
}

// ---------------------------------------------------------------------------
// 只读诊断台客户端与事件解析
// ---------------------------------------------------------------------------
function createDiagnosticsClient(baseUrl) {
  const base = baseUrl.replace(/\/+$/u, '');
  let cursor = 0;
  async function request(after) {
    const response = await fetch(`${base}/api/events?after=${encodeURIComponent(after)}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error(`诊断台 HTTP ${response.status}`);
    const data = await response.json();
    if (!data || typeof data !== 'object' || !Array.isArray(data.events)) throw new Error('诊断台返回格式异常');
    return data;
  }
  return {
    get cursor() { return cursor; },
    async init() {
      let lastFailure;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const data = await request(0);
          const lastSeq = Number.isFinite(Number(data.lastSeq)) ? Number(data.lastSeq) : 0;
          cursor = lastSeq;
          return { sessionId: data.sessionId ?? null, lastSeq, firstSeq: data.firstSeq ?? null, storageNote: data.storageNote ?? null };
        } catch (error) {
          lastFailure = error;
          await sleep(700);
        }
      }
      throw new Error(`无法读取只读诊断台 ${base}/api/events：${lastFailure?.message ?? 'unknown'}`);
    },
    async poll() {
      const data = await request(cursor);
      const lastSeq = Number.isFinite(Number(data.lastSeq)) ? Number(data.lastSeq) : 0;
      const firstSeq = Number.isFinite(Number(data.firstSeq)) ? Number(data.firstSeq) : 0;
      let reset = false;
      let skipped = null;
      let events = data.events;
      if (lastSeq < cursor) {
        reset = true;
        cursor = lastSeq;
        events = events.filter((e) => Number.isInteger(e.seq) && e.seq > cursor);
      }
      if (firstSeq > 0 && cursor > 0 && firstSeq > cursor + 1) skipped = { from: cursor + 1, to: firstSeq - 1 };
      const fresh = events
        .filter((e) => e && Number.isInteger(e.seq) && e.seq > cursor)
        .sort((a, b) => a.seq - b.seq);
      for (const e of fresh) cursor = Math.max(cursor, e.seq);
      if (lastSeq > cursor) cursor = lastSeq;
      return { events: fresh, lastSeq, firstSeq, reset, skipped, storageNote: data.storageNote ?? null, sessionId: data.sessionId ?? null };
    },
  };
}

async function safePollNewEvents() {
  if (!diag) return { events: [], error: null };
  try {
    const result = await diag.poll();
    if (result.reset) {
      const warning = { at: new Date().toISOString(), type: 'diagnostics_reset', message: '诊断台 seq 回退，可能伙伴进程已重启；游标已对齐到最新 seq，期间事件可能缺失' };
      report?.diagnostics?.warnings.push(warning);
      console.log(`  [诊断警告] ${warning.message}`);
    }
    if (result.skipped) {
      const warning = { at: new Date().toISOString(), type: 'diagnostics_gap', from: result.skipped.from, to: result.skipped.to };
      report?.diagnostics?.warnings.push(warning);
      console.log(`  [诊断警告] 可能漏读 seq ${result.skipped.from}–${result.skipped.to}（超出诊断台内存窗口）`);
    }
    if (result.storageNote && report?.diagnostics) report.diagnostics.storageNote = result.storageNote;
    for (const e of result.events) {
      allEvents.push(e);
      printNotableEvent(e);
    }
    return { events: result.events, error: null };
  } catch (error) {
    if (report?.diagnostics) report.diagnostics.pollErrors++;
    const message = error?.message ?? String(error);
    const now = Date.now();
    if (message !== lastPollErrorText || now - lastPollErrorAt > 5000) {
      console.log(`  [诊断警告] 读取诊断台失败：${message}（稍后重试）`);
      lastPollErrorText = message;
      lastPollErrorAt = now;
    }
    return { events: [], error };
  }
}

function eventsInRange(fromSeq, toSeq) {
  return allEvents.filter((e) => e.seq > fromSeq && e.seq <= toSeq).sort((a, b) => a.seq - b.seq);
}

function deepPickError(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 5) return {};
  if (value.error && typeof value.error === 'object' && (value.error.code || value.error.message)) {
    return { code: value.error.code, message: value.error.message };
  }
  for (const key of ['lastResult', 'result', 'data']) {
    if (value[key] && typeof value[key] === 'object') {
      const picked = deepPickError(value[key], depth + 1);
      if (picked.code || picked.message) return picked;
    }
  }
  return {};
}

function isErrorEvent(e) {
  if (!e || typeof e !== 'object') return false;
  if (e.state === 'error' || e.state === 'blocked') return true;
  return e.stage === 'dispatch' && e.label === 'V2 error';
}

function compactError(e) {
  const data = e.data && typeof e.data === 'object' ? e.data : {};
  let code = null;
  let message = null;
  let operation = null;
  if (e.stage === 'dispatch' && e.label === 'V2 error') {
    const inner = data.data ?? {};
    code = inner.code ?? null;
    message = inner.reason ?? null;
  } else if (e.stage === 'validation') {
    code = 'VALIDATION_BLOCKED';
    message = data.hint ?? data.reason ?? e.label ?? null;
  } else {
    const picked = deepPickError(data);
    code = picked.code ?? null;
    message = picked.message ?? null;
    operation = data.data?.operation ?? data.operation ?? data.type ?? null;
    if (message == null) message = data.data?.errorMessage ?? data.reason ?? data.message ?? data.status ?? null;
    if (code == null) code = data.data?.status ?? data.status ?? e.state ?? null;
  }
  return {
    seq: e.seq,
    at: e.at,
    stage: e.stage,
    state: e.state,
    label: e.label,
    code: code == null ? null : String(code),
    message: message == null ? null : truncate(String(message), 500),
    operation: operation == null ? null : String(operation),
  };
}

function extractActionName(e) {
  if (e.stage !== 'action') return null;
  return e.data?.action?.operation?.type ?? e.data?.action?.type ?? e.data?.data?.operation ?? e.data?.type ?? null;
}

function decisionKindFromEvent(e) {
  if (e.stage !== 'model' || e.state !== 'ok') return null;
  const text = e.data?.text;
  if (typeof text !== 'string') return null;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed?.kind === 'string' ? parsed.kind : null;
  } catch {
    return null;
  }
}

function classifyErrorEvent(e, err) {
  const text = [err.code, err.message, err.operation, e.label, e.stage].filter(Boolean).join(' ');
  let category = 'other';
  if (/navigat|follow|NO_PATH|NAV_|ASCENT|GOAL_NOT_REACHED|寻路|路径/iu.test(text)) category = 'navigation';
  else if (/store_items|fetch_items|chest|container|deposit|withdraw|存箱|取物|箱子/iu.test(text)) category = 'containers';
  else if (/blueprint|build_|building|放置失败|建筑/iu.test(text)) category = 'building';
  else if (/run_script|script|sandbox|learned|脚本|技能/iu.test(text)) category = 'self_programming';
  else if (/gather|craft|smelt|mine_blocks|dig|collect|food|eat|combat|survival|砍|挖|制作|生存/iu.test(text)) category = 'survival';
  else if (/memory|remember|记忆/iu.test(text)) category = 'memory';
  else if (/UNCOMMITTED|SCHEMA|VALIDATION|semantic|reply|message|对话|回复/iu.test(text)) category = 'dialogue';
  else if (/verify|evidence|assessment|验收/iu.test(text)) category = 'verification';
  let severity = 'medium';
  if (e.stage === 'validation' && e.state === 'blocked') severity = 'high';
  else if (e.stage === 'observation') severity = 'low';
  else if (e.stage === 'runtime') severity = /循环|连接|断开|kicked|ECONN|timeout/iu.test(text) ? 'high' : 'medium';
  else if (err.code === 'UNCOMMITTED_ACTION_REPLY') severity = 'high';
  else if (/SCHEMA|JSON|PARSE|无法解析/ui.test(`${err.code ?? ''} ${err.message ?? ''}`)) severity = 'high';
  return { severity, category };
}

function anomalyTitleForError(e, err) {
  const code = err.code ? String(err.code) : (e.state === 'blocked' ? 'BLOCKED' : 'ERROR');
  if (e.stage === 'dispatch' && e.label === 'V2 error') return `V2 决策错误：${code}`;
  if (e.stage === 'validation') return `模型输出校验被拦截：${code}`;
  if (e.stage === 'action') return `底层动作 ${err.operation ?? ''} 失败：${code}`.replace(/\s+/gu, ' ').trim();
  if (e.stage === 'controller') return `技能步骤执行失败：${code}`;
  if (e.stage === 'scheduler') return `任务调度异常：${code}`;
  if (e.stage === 'observation') return `只读查询失败：${code}`;
  if (e.stage === 'runtime') return `伙伴运行时错误：${code}`;
  return `${e.stage}/${e.label} 异常：${code}`;
}

function isSchemaLike(err) {
  return /SCHEMA|JSON|PARSE|无法解析/ui.test(`${err.code ?? ''} ${err.message ?? ''}`);
}

function isRunning(events) {
  let lastModel = null;
  let lastModelSeq = 0;
  let lastAction = null;
  let lastController = null;
  let lastScheduler = null;
  let lastRuntimeErrorSeq = 0;
  for (const e of events) {
    if (e.stage === 'model' && ['start', 'ok', 'error'].includes(e.state)) {
      lastModel = e.state;
      lastModelSeq = e.seq;
    }
    else if (e.stage === 'action') lastAction = e.state;
    else if (e.stage === 'controller') lastController = e.state;
    else if (e.stage === 'scheduler' && e.data && typeof e.data.state === 'string') lastScheduler = e.data.state;
    else if (e.stage === 'runtime' && e.state === 'error') lastRuntimeErrorSeq = e.seq;
  }
  // 模型调用抛错时诊断里可能只有 start、没有 ok/error；后续 runtime 错误说明
  // 这一轮已经中止，不能继续当成“模型仍在运行”。
  if (lastModel === 'start' && lastRuntimeErrorSeq > lastModelSeq) lastModel = null;
  if (lastModel === 'start' || lastAction === 'start' || lastController === 'start') return true;
  if (lastScheduler && ['queued', 'running', 'active'].includes(lastScheduler)) return true;
  return false;
}

function taskHasStarted(events) {
  return events.some((e) =>
    (e.stage === 'model' && e.state === 'start')
    || e.stage === 'action'
    || e.stage === 'scheduler'
    || (e.stage === 'dispatch' && ['V2 proposal', 'V2 submitted', 'V2 batch'].includes(e.label)));
}

function summarizeGoalState(events) {
  let state = 'unknown';
  for (const e of events) {
    if (e.stage === 'model' && e.state === 'ok') {
      const kind = decisionKindFromEvent(e);
      if (kind === 'respond' || kind === 'ask') {
        if (['unknown', 'active', 'waiting_player', 'waiting_world'].includes(state)) state = 'waiting_player';
      } else if (['skill', 'propose', 'goal', 'plan', 'proposal', 'operations', 'batch', 'stage'].includes(kind)) {
        state = 'active';
      }
    } else if (e.stage === 'dispatch' && e.label === 'V2 submitted') {
      state = 'active';
    } else if (e.stage === 'dispatch' && e.label === 'V2 proposal') {
      state = 'active';
    } else if (e.stage === 'feedback' && e.label === 'V2 assessment') {
      state = e.data?.data?.passed ? 'completed' : 'active';
    } else if (e.stage === 'dispatch' && e.label === 'V2 control') {
      const d = e.data?.data ?? {};
      if (d.action === 'cancel') state = 'cancelled';
      else if (d.action === 'pause') state = 'paused';
      else if (d.action === 'resume') state = 'active';
      else if (typeof d.reason === 'string' && /暂停/u.test(d.reason)) state = 'paused';
      else if (typeof d.question === 'string') state = 'waiting_player';
    }
  }
  return state;
}

function diffCounts(first, last) {
  const delta = {};
  for (const [name, count] of Object.entries(last ?? {})) {
    const change = count - (first?.[name] ?? 0);
    if (change !== 0) delta[name] = change;
  }
  for (const [name, count] of Object.entries(first ?? {})) {
    if (!(name in (last ?? {}))) delta[name] = -count;
  }
  return delta;
}

function extractCompanionTrace(events) {
  const snaps = [];
  for (const e of events) {
    if (e.stage !== 'observation') continue;
    const data = e.data?.result?.data;
    if (!data || typeof data !== 'object') continue;
    if (!data.position || typeof data.position.x !== 'number' || typeof data.position.y !== 'number' || typeof data.position.z !== 'number') continue;
    if (!Array.isArray(data.inventory)) continue;
    const inventory = {};
    for (const item of data.inventory) {
      if (item && typeof item.name === 'string') inventory[item.name] = (inventory[item.name] ?? 0) + (Number(item.count) || 0);
    }
    snaps.push({
      seq: e.seq,
      at: e.at,
      position: posOf(data.position),
      dimension: data.dimension ?? null,
      health: Number.isFinite(data.health) ? data.health : null,
      food: Number.isFinite(data.food) ? data.food : null,
      heldItem: data.heldItem?.name ?? null,
      inventory,
    });
  }
  if (!snaps.length) return null;
  const first = snaps[0];
  const last = snaps[snaps.length - 1];
  const dx = last.position.x - first.position.x;
  const dy = last.position.y - first.position.y;
  const dz = last.position.z - first.position.z;
  return {
    snapshotCount: snaps.length,
    first: { seq: first.seq, at: first.at, position: first.position, dimension: first.dimension, health: first.health, food: first.food, heldItem: first.heldItem },
    last: { seq: last.seq, at: last.at, position: last.position, dimension: last.dimension, health: last.health, food: last.food, heldItem: last.heldItem },
    displacement: { dx: round2(dx), dy: round2(dy), dz: round2(dz), horizontal: round2(Math.hypot(dx, dz)) },
    health: { first: first.health, last: last.health },
    food: { first: first.food, last: last.food },
    heldItem: { first: first.heldItem, last: last.heldItem },
    inventoryDelta: diffCounts(first.inventory, last.inventory),
    positionSamples: snaps.slice(0, 20).map((s) => ({ seq: s.seq, position: s.position })),
  };
}

function summarizeEvents(events) {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const errors = [];
  const skills = new Set();
  const actionNames = new Set();
  const actions = [];
  const batches = [];
  const assessments = [];
  const proposalKinds = new Set();
  const stageCounts = {};
  let modelCalls = 0;
  let modelOutputs = 0;
  let modelErrors = 0;
  let schemaErrors = 0;
  let blockedEvents = 0;
  let uncommittedReplies = 0;
  let planCount = 0;

  for (const e of sorted) {
    stageCounts[e.stage] = (stageCounts[e.stage] ?? 0) + 1;
    if (e.stage === 'model') {
      if (e.state === 'start') modelCalls++;
      else if (e.state === 'ok') modelOutputs++;
      else if (e.state === 'error') modelErrors++;
    }
    if (isErrorEvent(e)) {
      if (e.state === 'blocked') blockedEvents++;
      const err = compactError(e);
      errors.push(err);
      if (err.code === 'UNCOMMITTED_ACTION_REPLY') uncommittedReplies++;
      if ((e.stage === 'validation' && e.state === 'blocked') || isSchemaLike(err)) schemaErrors++;
    }
    if (e.stage === 'dispatch' && e.label === 'V2 proposal') {
      const decision = e.data?.data?.decision ?? {};
      if (typeof decision.kind === 'string') proposalKinds.add(decision.kind);
      if (decision.invocation?.id) skills.add(decision.invocation.id);
      if (decision.kind === 'plan' || decision.plan) planCount++;
    }
    if (e.stage === 'dispatch' && e.label === 'V2 submitted') {
      const d = e.data?.data ?? {};
      if (d.skill?.id) skills.add(d.skill.id);
      if (Array.isArray(d.operations)) {
        for (const op of d.operations) {
          const name = typeof op === 'string' ? op : op?.type;
          if (name) actionNames.add(name);
        }
      }
      if (d.plan) planCount++;
    }
    if (e.stage === 'action') {
      const name = extractActionName(e);
      if (name) actionNames.add(name);
      if (e.state !== 'start') {
        const d = e.data ?? {};
        actions.push({
          seq: e.seq,
          type: name ?? d.type ?? 'unknown',
          status: d.status ?? e.state,
          error: d.error?.code
            ? `${d.error.code}${d.error.message ? ': ' + truncate(String(d.error.message), 160) : ''}`
            : null,
        });
      }
    }
    if (e.stage === 'feedback' && String(e.label ?? '').startsWith('V2 批次结果')) {
      const d = e.data?.data ?? {};
      const err = deepPickError(d);
      batches.push({
        seq: e.seq,
        taskId: d.id ?? null,
        state: d.state ?? null,
        error: err.code ?? null,
        message: err.message ? truncate(String(err.message), 200) : null,
      });
    }
    if (e.stage === 'feedback' && e.label === 'V2 assessment') {
      const d = e.data?.data ?? {};
      assessments.push({ seq: e.seq, passed: d.passed === true, summary: d.summary ? truncate(String(d.summary), 300) : null });
    }
  }

  return {
    seqRange: { from: sorted[0]?.seq ?? null, to: sorted.at(-1)?.seq ?? null, count: sorted.length },
    modelCalls,
    modelOutputs,
    modelErrors,
    schemaErrors,
    blockedEvents,
    uncommittedReplies,
    errorCount: errors.length,
    errors: errors.slice(-80),
    skills: [...skills],
    actionNames: [...actionNames],
    actions: actions.slice(-80),
    planCount,
    proposalKinds: [...proposalKinds],
    batches: batches.slice(-10),
    assessments: assessments.slice(-5),
    goalState: summarizeGoalState(sorted),
    running: isRunning(sorted),
    companionTrace: extractCompanionTrace(sorted),
    stageCounts,
  };
}

function buildTurnDiagnosticAnomalies(turn, events) {
  const merged = new Map();
  for (const e of events) {
    if (!isErrorEvent(e)) continue;
    const err = compactError(e);
    const { severity, category } = classifyErrorEvent(e, err);
    const title = anomalyTitleForError(e, err);
    const key = `${severity}|${category}|${title}`;
    let item = merged.get(key);
    if (!item) {
      item = {
        severity,
        category,
        title,
        detail: `诊断事件 seq=${e.seq} 【${e.stage}/${e.label}】state=${e.state}${err.code ? `，code=${err.code}` : ''}${err.message ? `，message=${err.message}` : ''}；发生在玩家消息「${truncate(turn.message, 150)}」之后。`,
        source: 'diagnostics',
        arcId: turn.arcId,
        round: turn.index,
        decisionRound: null,
        at: e.at ?? Date.now(),
        firstAt: e.at ?? Date.now(),
        lastAt: e.at ?? Date.now(),
        count: 0,
        seqs: [],
        messages: [],
      };
      merged.set(key, item);
    }
    item.count++;
    if (item.seqs.length < 80) item.seqs.push(e.seq);
    item.firstAt = Math.min(item.firstAt, e.at ?? item.firstAt);
    item.lastAt = Math.max(item.lastAt, e.at ?? item.lastAt);
    if (err.message && item.messages.length < 5 && !item.messages.includes(err.message)) item.messages.push(err.message);
  }
  return [...merged.values()];
}

function buildTurnScriptAnomalies(turn, outcome) {
  if (outcome.status === 'timeout') {
    return [{
      severity: 'medium',
      category: 'other',
      title: `单回合等待超时（${Math.round(options.turnTimeoutMs / 1000)}s）`,
      detail: `玩家消息「${truncate(turn.message, 150)}」发出后 ${Math.round((turn.waitMs ?? 0) / 1000)} 秒内伙伴未落定；诊断窗口 seq ${turn.startSeq}–${turn.endSeq}，目标状态约 ${turn.diagnostics?.goalState ?? 'unknown'}。`,
      source: 'playtest_script',
      arcId: turn.arcId,
      round: turn.index,
      decisionRound: null,
      at: turn.endedAt ?? Date.now(),
      count: 1,
    }];
  }
  if (outcome.status === 'no_activity') {
    return [{
      severity: 'medium',
      category: 'dialogue',
      title: '伙伴收到消息后既无聊天回复也无诊断活动',
      detail: `玩家消息「${truncate(turn.message, 150)}」；等待 ${options.quietMs + 2000}ms 内没有新诊断事件，也没有收到 ${config.companionName} 的聊天回复（seq ${turn.startSeq}–${turn.endSeq}）。`,
      source: 'playtest_script',
      arcId: turn.arcId,
      round: turn.index,
      decisionRound: null,
      at: turn.endedAt ?? Date.now(),
      count: 1,
    }];
  }
  return [];
}

function mergeArcAnomalies(list, entries) {
  for (const entry of entries ?? []) {
    const key = `${entry.category}|${entry.title}`;
    const existing = list.find((a) => a.key === key);
    if (!existing) {
      list.push({
        ...entry,
        key,
        count: entry.count ?? 1,
        rounds: entry.round != null ? [entry.round] : [],
        seqs: [...(entry.seqs ?? [])].slice(0, 80),
        messages: [...(entry.messages ?? [])].slice(0, 5),
        firstAt: entry.firstAt ?? entry.at ?? null,
        lastAt: entry.lastAt ?? entry.at ?? null,
      });
    } else {
      existing.count += entry.count ?? 1;
      if (entry.round != null && !existing.rounds.includes(entry.round)) existing.rounds.push(entry.round);
      existing.seqs = [...(existing.seqs ?? []), ...(entry.seqs ?? [])].slice(0, 80);
      existing.messages = [...new Set([...(existing.messages ?? []), ...(entry.messages ?? [])])].slice(0, 5);
      if (entry.at != null) {
        existing.firstAt = Math.min(existing.firstAt ?? entry.at, entry.at);
        existing.lastAt = Math.max(existing.lastAt ?? entry.at, entry.at);
      }
    }
  }
}

function recomputeArcAutoAnomalies(arc) {
  const diagList = [];
  const scriptList = [];
  for (const turn of arc.rounds) {
    mergeArcAnomalies(diagList, turn.diagnosticAnomalies ?? []);
    mergeArcAnomalies(scriptList, turn.scriptAnomalies ?? []);
  }
  arc.diagnosticAnomalies = diagList;
  arc.scriptAnomalies = scriptList;
}

function buildAnomalySummary(all) {
  const groups = new Map();
  for (const anomaly of all) {
    const key = `${anomaly.category}|${String(anomaly.title ?? '').trim().toLowerCase()}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        severity: anomaly.severity,
        category: anomaly.category,
        title: anomaly.title,
        detail: anomaly.detail,
        count: 0,
        sources: [],
        arcIds: [],
        rounds: [],
        occurrences: [],
        firstAt: anomaly.at ?? anomaly.firstAt ?? null,
        lastAt: anomaly.at ?? anomaly.lastAt ?? null,
      };
      groups.set(key, group);
    }
    if (severityRank(anomaly.severity) > severityRank(group.severity)) group.severity = anomaly.severity;
    group.count += anomaly.count ?? 1;
    if (anomaly.source && !group.sources.includes(anomaly.source)) group.sources.push(anomaly.source);
    if (anomaly.arcId && !group.arcIds.includes(anomaly.arcId)) group.arcIds.push(anomaly.arcId);
    const rounds = anomaly.rounds ?? (anomaly.round != null ? [anomaly.round] : []);
    for (const r of rounds) if (r != null && !group.rounds.includes(r)) group.rounds.push(r);
    group.occurrences.push({
      arcId: anomaly.arcId ?? null,
      round: anomaly.round ?? null,
      rounds: rounds,
      decisionRound: anomaly.decisionRound ?? null,
      source: anomaly.source ?? null,
      count: anomaly.count ?? 1,
      at: anomaly.at ?? null,
    });
    const at = anomaly.at ?? anomaly.firstAt;
    if (at != null) {
      group.firstAt = group.firstAt == null ? at : Math.min(group.firstAt, at);
      group.lastAt = group.lastAt == null ? at : Math.max(group.lastAt, at);
    }
    if (!group.detail && anomaly.detail) group.detail = anomaly.detail;
  }
  return [...groups.values()].sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || b.count - a.count);
}

function severityRank(severity) {
  return severity === 'high' ? 3 : severity === 'medium' ? 2 : severity === 'low' ? 1 : 0;
}

const SEVERITY_LABEL = { high: '高', medium: '中', low: '低' };
const CATEGORY_LABEL = {
  navigation: '导航', building: '建筑', memory: '记忆', self_programming: '自我编程', long_horizon: '长程规划',
  containers: '容器', dialogue: '对话', verification: '验收', survival: '生存', other: '其他',
};
const SOURCE_LABEL = { player_llm: 'LLM 玩家', diagnostics: '诊断', playtest_script: '脚本' };

function printNotableEvent(e) {
  if (!e || typeof e !== 'object') return;
  if (isErrorEvent(e)) {
    const err = compactError(e);
    const code = err.code ? ` ${err.code}` : '';
    console.log(`  [诊断${e.state === 'blocked' ? '拦截' : '错误'}] seq=${e.seq} ${e.stage}/${e.label}${code}${err.message ? `：${truncate(err.message, 240)}` : ''}`);
    return;
  }
  if (e.stage === 'model' && (e.state === 'start' || e.state === 'ok')) {
    console.log(`  [诊断] ${e.state === 'start' ? '模型调用开始' : '模型调用完成'}（${e.label}）`);
    return;
  }
  if (e.stage === 'dispatch' && e.label === 'V2 proposal') {
    const d = e.data?.data?.decision ?? {};
    const parts = [d.kind ?? 'unknown'];
    if (d.invocation?.id) parts.push(`skill=${d.invocation.id}`);
    if (d.kind === 'plan' || d.plan) parts.push('plan');
    if (d.kind === 'control' && d.action) parts.push(`control=${d.action}`);
    console.log(`  [诊断] 伙伴计划/决策：${parts.join(' ')}`);
    return;
  }
  if (e.stage === 'dispatch' && e.label === 'V2 submitted') {
    const d = e.data?.data ?? {};
    let detail = 'unknown';
    if (d.skill?.id) detail = `skill=${d.skill.id}`;
    else if (Array.isArray(d.operations)) detail = `operations=${d.operations.map((op) => (typeof op === 'string' ? op : op?.type)).filter(Boolean).join('+') || '(empty)'}`;
    else if (d.plan) detail = 'plan';
    console.log(`  [诊断] 已提交任务：${detail}`);
    return;
  }
  if (e.stage === 'feedback' && String(e.label ?? '').startsWith('V2 批次结果')) {
    const d = e.data?.data ?? {};
    const err = deepPickError(d);
    console.log(`  [诊断] 批次结果：state=${d.state ?? '?'}${err.code ? `，错误 ${err.code}` : ''}`);
    return;
  }
  if (e.stage === 'feedback' && e.label === 'V2 assessment') {
    const d = e.data?.data ?? {};
    console.log(`  [诊断] 总目标验收：passed=${d.passed === true}${d.summary ? `，${truncate(d.summary, 160)}` : ''}`);
    return;
  }
  if (e.stage === 'dispatch' && e.label === 'V2 control') {
    const d = e.data?.data ?? {};
    const detail = d.action
      ? `action=${d.action}`
      : d.question
        ? `clarify=${truncate(d.question, 120)}`
        : truncate(d.reason ?? '', 160);
    console.log(`  [诊断] 任务控制：${detail}`);
  }
}

// ---------------------------------------------------------------------------
// 玩家客户端观察、寻路与聊天
// ---------------------------------------------------------------------------
function findPlayerEntry(name) {
  const players = player?.players ?? {};
  if (players[name]) return players[name];
  const lower = name.toLowerCase();
  for (const entry of Object.values(players)) {
    if (entry && typeof entry.username === 'string' && entry.username.toLowerCase() === lower) return entry;
  }
  return null;
}

function getCompanionEntity() {
  return findPlayerEntry(config.companionName)?.entity ?? null;
}

function stripMention(text) {
  const value = String(text ?? '');
  const prefix = `@${config.playerName}`;
  if (value.toLowerCase().startsWith(prefix.toLowerCase())) return value.slice(prefix.length).trim();
  return value;
}

function inventoryMap(entity) {
  const map = {};
  for (const item of entity?.inventory?.items?.() ?? []) {
    map[item.name] = (map[item.name] ?? 0) + item.count;
  }
  return map;
}

let censusIdsCache = null;
function censusIds() {
  if (censusIdsCache) return censusIdsCache;
  const names = new Set([
    'cobblestone', 'mossy_cobblestone', 'stone_bricks', 'bricks', 'crafting_table', 'furnace', 'smoker', 'blast_furnace',
    'chest', 'trapped_chest', 'barrel', 'ender_chest', 'torch', 'wall_torch', 'soul_torch', 'soul_wall_torch', 'lantern',
    'glass', 'ladder', 'scaffolding', 'anvil', 'enchanting_table', 'brewing_stand', 'grindstone', 'stonecutter', 'loom',
    'composter', 'campfire', 'soul_campfire', 'bookshelf', 'bed', 'white_bed', 'red_bed', 'blue_bed',
  ]);
  for (const name of Object.keys(player.registry?.blocksByName ?? {})) {
    if (/(_planks|_log|_wood|_door|_stairs|_slab|_fence|_fence_gate|_trapdoor|_sign|_wall_sign|shulker_box)$/u.test(name)) names.add(name);
  }
  const ids = [];
  for (const name of names) {
    const id = player.registry?.blocksByName?.[name]?.id;
    if (Number.isInteger(id)) ids.push(id);
  }
  censusIdsCache = ids;
  return ids;
}

function census(center, radius) {
  const counts = {};
  const containers = [];
  if (!center || !player?.registry) return { counts, containers };
  const ids = censusIds();
  if (!ids.length) return { counts, containers };
  const point = new Vec3(Math.floor(center.x), Math.floor(center.y), Math.floor(center.z));
  let positions = [];
  try {
    positions = player.findBlocks({ matching: ids, point, maxDistance: radius, count: 2500 });
  } catch {
    return { counts, containers };
  }
  for (const pos of positions) {
    const block = player.blockAt(pos);
    if (!block) continue;
    counts[block.name] = (counts[block.name] ?? 0) + 1;
    if (/chest|barrel|shulker_box/u.test(block.name)) {
      const distance = Math.hypot(pos.x - point.x, pos.y - point.y, pos.z - point.z);
      containers.push({ name: block.name, position: { x: pos.x, y: pos.y, z: pos.z }, distance: round2(distance) });
    }
  }
  containers.sort((a, b) => a.distance - b.distance);
  return { counts, containers: containers.slice(0, 15) };
}

function nearbyEntities(radius = 16, limit = 20) {
  const origin = player?.entity?.position;
  if (!origin) return [];
  const companionEntity = getCompanionEntity();
  const rows = [];
  for (const entity of Object.values(player.entities ?? {})) {
    if (!entity || entity === player.entity || entity === companionEntity) continue;
    if (!entity.position) continue;
    const distance = origin.distanceTo(entity.position);
    if (!Number.isFinite(distance) || distance > radius) continue;
    rows.push({
      kind: entity.kind ?? entity.type ?? null,
      name: entity.username ?? entity.name ?? entity.displayName ?? 'unknown',
      distance: round2(distance),
      position: posOf(entity.position),
      health: Number.isFinite(entity.health) ? round2(entity.health) : null,
    });
  }
  rows.sort((a, b) => a.distance - b.distance);
  return rows.slice(0, limit);
}

function readObservation(arc) {
  assertConnected();
  const playerPos = player.entity.position;
  const companionEntity = getCompanionEntity();
  const companionPos = companionEntity?.position ?? null;
  const distance = companionPos ? round2(playerPos.distanceTo(companionPos)) : null;
  const center = companionPos ?? playerPos;
  const aroundCompanion = census(center, 10);
  let aroundOrigin = null;
  if (arc.origin) {
    const origin = new Vec3(arc.origin.x, arc.origin.y, arc.origin.z);
    const originCensus = census(origin, 12);
    aroundOrigin = {
      center: arc.origin,
      radius: 12,
      counts: originCensus.counts,
      containers: originCensus.containers,
      deltaFromArcStart: arc.baselineCensus ? diffCounts(arc.baselineCensus.counts, originCensus.counts) : null,
    };
  }
  return {
    at: new Date().toISOString(),
    dimension: player.game?.dimension ?? null,
    timeOfDay: player.time?.timeOfDay ?? null,
    player: {
      name: config.playerName,
      position: posOf(playerPos),
      health: Number.isFinite(player.health) ? round2(player.health) : null,
      food: Number.isFinite(player.food) ? player.food : null,
      heldItem: player.heldItem?.name ?? null,
      inventory: inventoryMap(player),
      gameMode: player.game?.gameMode ?? null,
    },
    companion: {
      name: config.companionName,
      inPlayerList: !!findPlayerEntry(config.companionName),
      visible: !!companionPos,
      position: posOf(companionPos),
      distance,
      heldItem: companionEntity?.heldItem?.name ?? null,
      velocity: companionEntity?.velocity ? posOf(companionEntity.velocity) : null,
    },
    nearbyEntities: nearbyEntities(),
    worldCensus: {
      note: '玩家客户端已加载区块内的方块统计；半径与位置见各字段，自然地形和未加载区块可能不完整',
      aroundCompanion: { center: posOf(center), radius: 10, counts: aroundCompanion.counts, containers: aroundCompanion.containers },
      aroundArcOrigin: aroundOrigin,
    },
  };
}

async function manualWalk(durationMs) {
  try { player.setControlState('sprint', true); } catch { /* ignore */ }
  player.setControlState('forward', true);
  const end = Date.now() + durationMs;
  try {
    while (Date.now() < end) {
      await sleep(250);
      if (disconnectInfo || stopping) break;
      try {
        if (player.entity?.isInWater) player.setControlState('jump', true);
      } catch { /* ignore */ }
    }
  } finally {
    for (const control of ['forward', 'jump', 'sprint']) {
      try { player.setControlState(control, false); } catch { /* ignore */ }
    }
  }
}

async function walkAway(blocks, turn) {
  assertConnected();
  const start = player.entity.position.clone();
  const companion = getCompanionEntity()?.position ?? null;
  let dx = start.x - (companion?.x ?? start.x);
  let dz = start.z - (companion?.z ?? start.z);
  let length = Math.hypot(dx, dz);
  if (length < 0.5) {
    const angle = Math.random() * Math.PI * 2;
    dx = Math.cos(angle);
    dz = Math.sin(angle);
    length = 1;
  } else {
    dx /= length;
    dz /= length;
  }
  const target = {
    x: Math.round(start.x + dx * blocks),
    y: Math.round(start.y),
    z: Math.round(start.z + dz * blocks),
  };
  console.log(`  [玩家走动] 准备真实走开约 ${blocks} 格，目标 (${target.x}, ${target.z})`);
  let reached = false;
  let method = 'pathfinder';
  const walkPromise = (async () => {
    const movements = new Movements(player);
    movements.canDig = false;
    movements.allow1by1towers = false;
    player.pathfinder.setMovements(movements);
    await player.pathfinder.goto(new goals.GoalNearXZ(target.x, target.z, 1));
  })();
  walkPromise.catch(() => {});
  try {
    await Promise.race([
      walkPromise,
      sleep(25000).then(() => { throw new Error('玩家走开超时（25s）'); }),
    ]);
    reached = true;
  } catch (error) {
    try { player.pathfinder.stop(); } catch { /* ignore */ }
    console.log(`  [玩家走动] 路径寻路未完成（${error.message}），改用按住前进键走`);
    method = 'manual';
    await manualWalk(Math.min(12000, Math.max(1500, Math.ceil((blocks / 4.3) * 1000))));
  }
  const end = player.entity.position.clone();
  const companionAfter = getCompanionEntity()?.position ?? null;
  const distance = companionAfter ? round2(end.distanceTo(companionAfter)) : null;
  console.log(`  [玩家走动] 结束位置 (${end.x.toFixed(1)}, ${end.z.toFixed(1)})，距伙伴 ${distance ?? '未知'} 格（${method}${reached ? '' : '，未确认到达'}）`);
  return {
    requestedBlocks: blocks,
    target,
    method,
    reached,
    startPosition: posOf(start),
    endPosition: posOf(end),
    moved: round2(end.distanceTo(start)),
    distanceToCompanion: distance,
  };
}

function attachChatAndSystemListeners() {
  const onChat = (username, message) => {
    if (player?.username && username === player.username) return;
    if (typeof message !== 'string' || !message.trim()) return;
    const entry = { at: Date.now(), from: username, message };
    if (username === config.companionName) {
      entry.cleanText = stripMention(message);
      const target = activeTurn ?? lastTurn;
      if (target) {
        entry.arcId = target.arcId;
        entry.round = target.index;
        target.replies.push({ at: entry.at, text: message, cleanText: entry.cleanText });
      }
      chatLog.push(entry);
      console.log(`  ${config.companionName} <- ${message}`);
    } else {
      chatLog.push(entry);
      console.log(`  [其他玩家] ${username} <- ${message}`);
    }
  };
  player.on('chat', onChat);
  player.on('whisper', onChat);
  player.on('messagestr', (message, position) => {
    if (position !== 'system') return;
    const text = String(message ?? '').trim();
    if (!text) return;
    systemMessages.push({ at: Date.now(), text, position });
    if (systemMessages.length > 400) systemMessages.shift();
  });
}

// ---------------------------------------------------------------------------
// 诊断落定等待与回合控制
// ---------------------------------------------------------------------------
function assertConnected() {
  if (!player) throw new Error('玩家客户端尚未创建');
  if (disconnectInfo) throw new Error(`玩家客户端已断开：${disconnectInfo.reason}`);
}

async function waitForTurn(turn) {
  const startedWait = Date.now();
  const deadline = startedWait + options.turnTimeoutMs;
  let lastActivityAt = Date.now();
  let sawActivity = false;
  let lastReplyCount = 0;
  while (Date.now() < deadline) {
    if (disconnectInfo) throw new Error(`玩家客户端已断开：${disconnectInfo.reason}`);
    if (stopping) throw new Error('STOP_REQUESTED');
    await sleep(POLL_MS);
    const { events } = await safePollNewEvents();
    if (events.length) {
      sawActivity = true;
      lastActivityAt = Date.now();
    }
    if (turn.replies.length !== lastReplyCount) {
      lastReplyCount = turn.replies.length;
      sawActivity = true;
      lastActivityAt = Date.now();
    }
    const range = eventsInRange(turn.startSeq, diag.cursor);
    const running = isRunning(range);
    const now = Date.now();
    if (sawActivity || turn.replies.length > 0) {
      if (!running && now - lastActivityAt >= options.quietMs) {
        return { status: 'settled', ms: now - startedWait, timedOut: false };
      }
    } else if (now - startedWait >= options.quietMs + 2000) {
      return { status: 'no_activity', ms: now - startedWait, timedOut: false };
    }
  }
  return { status: 'timeout', ms: Date.now() - startedWait, timedOut: true };
}

async function waitForInterrupt(turn) {
  const delay = turn.interruptAfterMs ?? 5000;
  const startedWait = Date.now();
  const endWait = startedWait + delay;
  let processing = false;
  const pollOnce = async () => {
    await safePollNewEvents();
    const range = eventsInRange(turn.startSeq, diag.cursor);
    if (taskHasStarted(range)) processing = true;
  };
  while (Date.now() < endWait) {
    if (disconnectInfo) throw new Error(`玩家客户端已断开：${disconnectInfo.reason}`);
    if (stopping) throw new Error('STOP_REQUESTED');
    await sleep(Math.min(POLL_MS, Math.max(50, endWait - Date.now())));
    await pollOnce();
  }
  while (!processing && Date.now() < endWait + 2000) {
    if (disconnectInfo) throw new Error(`玩家客户端已断开：${disconnectInfo.reason}`);
    if (stopping) throw new Error('STOP_REQUESTED');
    await sleep(250);
    await pollOnce();
  }
  return { status: 'interrupted', ms: Date.now() - startedWait, timedOut: false, processing };
}

function printTurnOutcome(turn, outcome) {
  if (outcome.status === 'interrupted') {
    console.log(`  [打断] 等待 ${outcome.ms}ms 后继续，伙伴${turn.processing ? '已开始处理' : '尚未观测到开始处理'}`);
  } else if (outcome.status === 'timeout') {
    console.log(`  [超时] 单回合等待超过 ${options.turnTimeoutMs}ms，伙伴${turn.diagnostics?.running ? '仍在运行' : '未在运行'}`);
  } else if (outcome.status === 'no_activity') {
    console.log(`  [无响应] ${options.quietMs + 2000}ms 内无聊天回复、无新诊断事件`);
  } else {
    console.log(`  [落定] 等待 ${outcome.ms}ms，收到 ${turn.replies.length} 条回复；连续 ${options.quietMs}ms 无新诊断事件且无运行中的模型/动作`);
  }
}

function diagnosticsSummaryLine(d) {
  if (!d) return '（无诊断摘要）';
  const parts = [`模型调用 ${d.modelCalls} 次`];
  if (d.skills?.length) parts.push(`技能 ${d.skills.join(',')}`);
  if (d.actionNames?.length) parts.push(`动作 ${d.actionNames.join(',')}`);
  parts.push(`目标状态 ${d.goalState}${d.running ? '（运行中）' : ''}`);
  if (d.errorCount) parts.push(`错误/拦截 ${d.errorCount} 条`);
  if (d.schemaErrors) parts.push(`schema 错 ${d.schemaErrors}`);
  if (d.uncommittedReplies) parts.push(`UNCOMMITTED_ACTION_REPLY ${d.uncommittedReplies} 次`);
  const trace = d.companionTrace;
  if (trace) {
    const inv = Object.entries(trace.inventoryDelta ?? {}).map(([name, delta]) => `${name}${delta > 0 ? '+' : ''}${delta}`).join(', ');
    parts.push(`伙伴位移 ${trace.displacement.horizontal} 格（${fmtPos(trace.first.position)}→${fmtPos(trace.last.position)}）`);
    if (inv) parts.push(`伙伴背包变化 ${inv}`);
    if (trace.health && trace.health.first !== trace.health.last) parts.push(`生命 ${trace.health.first}→${trace.health.last}`);
    if (trace.food && trace.food.first !== trace.food.last) parts.push(`饱食 ${trace.food.first}→${trace.food.last}`);
  }
  return parts.join('；');
}

function createTurn(arc, decision, decisionRound, source) {
  return {
    index: arc.rounds.length + 1,
    arcId: arc.id,
    decisionRound,
    source,
    action: decision.action,
    thought: decision.thought,
    message: decision.message,
    walkBlocks: decision.action === 'walk_away_and_chat' ? decision.walkBlocks : null,
    interruptAfterMs: decision.action === 'interrupt_chat' ? decision.interruptAfterMs : null,
    at: Date.now(),
    sentAt: null,
    startedAt: null,
    endedAt: null,
    waitMs: null,
    startSeq: null,
    endSeq: null,
    eventsCount: 0,
    status: 'pending',
    timedOut: false,
    processing: null,
    walk: null,
    replies: [],
    diagnostics: null,
    anomalies: [],
    diagnosticAnomalies: [],
    scriptAnomalies: [],
    reviewThought: null,
  };
}

function finalizeTurn(arc, turn, outcome) {
  turn.endedAt = Date.now();
  turn.endSeq = diag.cursor;
  turn.status = outcome.status;
  turn.timedOut = outcome.timedOut === true;
  turn.waitMs = turn.endedAt - (turn.sentAt ?? turn.endedAt);
  const events = eventsInRange(turn.startSeq, turn.endSeq);
  turn.eventsCount = events.length;
  turn.processing = outcome.processing ?? taskHasStarted(events);
  turn.diagnostics = summarizeEvents(events);
  turn.diagnosticAnomalies = buildTurnDiagnosticAnomalies(turn, events);
  turn.scriptAnomalies = buildTurnScriptAnomalies(turn, outcome);
  activeTurn = null;
  recomputeArcAutoAnomalies(arc);
  printTurnOutcome(turn, outcome);
  console.log(`  [诊断摘要] ${diagnosticsSummaryLine(turn.diagnostics)}`);
  for (const anomaly of turn.scriptAnomalies) {
    console.log(`  [脚本异常 ${anomaly.severity}/${anomaly.category}] ${anomaly.title} — ${truncate(anomaly.detail, 240)}`);
  }
}

function absorbEventsIntoLastTurn() {
  const last = lastTurn;
  if (!last || !report) return;
  const arc = report.arcs.find((a) => a.id === last.arcId);
  if (!arc) return;
  const newEnd = diag.cursor;
  if (newEnd <= (last.endSeq ?? 0)) return;
  const events = eventsInRange(last.startSeq, newEnd);
  last.endSeq = newEnd;
  last.eventsCount = events.length;
  last.diagnostics = summarizeEvents(events);
  last.diagnosticAnomalies = buildTurnDiagnosticAnomalies(last, events);
  recomputeArcAutoAnomalies(arc);
}

// ---------------------------------------------------------------------------
// 报告与中文记录
// ---------------------------------------------------------------------------
function createReport(selectedArcs) {
  return {
    runId,
    tool: 'playtest-player-chat',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    updatedAt: null,
    durationMs: null,
    environment: {
      host: config.host,
      port: config.port,
      version: config.version,
      playerName: config.playerName,
      companionName: config.companionName,
      ownerSource: config.ownerSource,
      auth: 'offline',
      eventsUrl: options.eventsUrl,
      llm: llmSetup ? { provider: llmSetup.provider, model: llmSetup.model } : null,
      node: process.version,
      repositoryRoot: ROOT,
    },
    options: {
      selectedArcs: selectedArcs.map((arc) => arc.id),
      turnTimeoutMs: options.turnTimeoutMs,
      quietMs: options.quietMs,
      eventsUrl: options.eventsUrl,
    },
    connection: {
      playerSpawned: false,
      playerSpawnPosition: null,
      companionOnline: false,
      companionVisible: false,
      teleport: null,
      errors: [],
      kicked: null,
      disconnects: [],
      deaths: [],
      protocolWarnings: 0,
      playerDisconnect: null,
    },
    diagnostics: {
      sessionId: null,
      cursorAtStart: null,
      cursorAtEnd: null,
      storageNote: null,
      eventCount: 0,
      seqRange: { from: null, to: null },
      warnings: [],
      pollErrors: 0,
    },
    arcs: [],
    allAnomalies: [],
    anomalySummary: [],
    conversation: [],
    fatalError: null,
  };
}

function refreshReportAggregates() {
  if (!report) return;
  report.conversation = chatLog;
  report.connection.protocolWarnings = protocolWarnings;
  report.connection.deaths = deaths;
  report.connection.playerDisconnect = disconnectInfo;
  report.diagnostics.eventCount = allEvents.length;
  report.diagnostics.seqRange = { from: allEvents[0]?.seq ?? null, to: allEvents.at(-1)?.seq ?? null };
  if (diag) report.diagnostics.cursorAtEnd = diag.cursor;
  const all = [];
  for (const arc of report.arcs) {
    all.push(...(arc.anomalies ?? []));
    all.push(...(arc.diagnosticAnomalies ?? []));
    all.push(...(arc.scriptAnomalies ?? []));
  }
  report.allAnomalies = all;
  report.anomalySummary = buildAnomalySummary(all);
  report.durationMs = Date.now() - startMs;
}

function saveReport(final = false) {
  if (!report || !outDir) return;
  refreshReportAggregates();
  if (final) {
    report.finishedAt = new Date().toISOString();
    report.durationMs = Date.now() - startMs;
  } else {
    report.updatedAt = new Date().toISOString();
  }
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
}

const mdCell = (value) => String(value ?? '').replace(/\|/gu, '\\|').replace(/\r?\n/gu, '<br>').trim();

function renderTranscript() {
  const lines = [];
  lines.push('# AI 玩家实机聊天测 Bug 记录', '');
  lines.push(`- runId: ${runId}`);
  if (report.startedAt) lines.push(`- 开始时间: ${report.startedAt}`);
  lines.push(`- 服务器: ${config.host}:${config.port}（Minecraft ${config.version}，离线认证）`);
  lines.push(`- 玩家: ${config.playerName}（真实玩家客户端） / 伙伴: ${config.companionName}`);
  if (report.environment?.llm) lines.push(`- 玩家决策 LLM: ${report.environment.llm.provider}/${report.environment.llm.model}`);
  lines.push(`- 诊断台: ${options.eventsUrl}（本次记录 seq ${report.diagnostics.seqRange.from ?? '-'}–${report.diagnostics.seqRange.to ?? '-'}）`);
  lines.push(`- 本轮 Arc: ${report.arcs.map((arc) => arc.id).join(', ') || '（尚未开始）'}`);
  if (report.connection?.teleport?.attempted) {
    lines.push(`- 开场 /tp: ${report.connection.teleport.success ? '成功' : '未确认'}（发送前距离 ${report.connection.teleport.beforeDistance ?? '未知'}，发送后 ${report.connection.teleport.afterDistance ?? '未知'}）`);
  }
  lines.push('');

  lines.push('## Bug 汇总', '');
  if (!report.anomalySummary?.length) {
    lines.push('本轮未记录到异常。', '');
  } else {
    lines.push('| # | 严重度 | 类别 | 标题 | 证据摘要 | 次数 | 来源 | Arc/轮次 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    report.anomalySummary.forEach((anomaly, index) => {
      const rounds = anomaly.occurrences.map((o) => {
        const arcShort = o.arcId ? String(o.arcId).split('_')[0] : '?';
        const roundText = o.rounds?.length ? o.rounds.join('/') : (o.round ?? '-');
        return `${arcShort}#${roundText}`;
      }).slice(0, 8).join('、');
      lines.push(`| ${index + 1} | ${SEVERITY_LABEL[anomaly.severity] ?? anomaly.severity} | ${CATEGORY_LABEL[anomaly.category] ?? anomaly.category} | ${mdCell(anomaly.title)} | ${mdCell(truncate(anomaly.detail, 260))} | ${anomaly.count} | ${anomaly.sources.map((s) => SOURCE_LABEL[s] ?? s).join('/')} | ${mdCell(rounds)} |`);
    });
    lines.push('');
  }

  for (const arc of report.arcs) {
    lines.push(`## ${arc.title}`, '');
    lines.push(`- 目标: ${arc.objective}`);
    lines.push('- 目标清单:');
    arc.goals.forEach((goal, i) => lines.push(`  ${i + 1}. ${goal}`));
    lines.push(`- 轮数: ${arc.rounds.length} / 最多 ${arc.maxRounds}（至少 ${arc.minRounds}）`);
    lines.push(`- 诊断 seq 范围: ${arc.seqRange?.from ?? '-'}–${arc.seqRange?.to ?? '-'}`);
    if (arc.origin) lines.push(`- 世界基线中心: (${fmtPos(arc.origin)})，半径 12 方块统计: ${JSON.stringify(arc.baselineCensus?.counts ?? {})}`);
    const preRound = (arc.anomalies ?? []).filter((a) => a.round == null);
    if (preRound.length) {
      lines.push('- Arc 开始前的判断:');
      for (const anomaly of preRound) lines.push(`  - [${SEVERITY_LABEL[anomaly.severity] ?? anomaly.severity}/${CATEGORY_LABEL[anomaly.category] ?? anomaly.category}] ${anomaly.title} — ${truncate(anomaly.detail, 300)}`);
    }
    lines.push('');

    for (const turn of arc.rounds) {
      lines.push(`### 第 ${turn.index} 轮（${turn.action}${turn.source === 'fallback' ? '，备用消息' : ''}）`, '');
      if (turn.thought) lines.push(`- 玩家想法: ${turn.thought}`);
      if (turn.walk) {
        lines.push(`- 玩家走动: 请求 ${turn.walk.requestedBlocks} 格，起点 (${fmtPos(turn.walk.startPosition)}) → 终点 (${fmtPos(turn.walk.endPosition)})，方式 ${turn.walk.method}，寻路${turn.walk.reached ? '完成' : '未确认到达'}，距伙伴 ${turn.walk.distanceToCompanion ?? '未知'} 格`);
      }
      lines.push(`- ${config.playerName} -> ${turn.message}`);
      if (turn.replies.length) {
        for (const reply of turn.replies) lines.push(`- ${config.companionName} <- ${reply.cleanText ?? reply.text}`);
      } else {
        lines.push(`- ${config.companionName} <- （本轮未收到聊天回复）`);
      }
      if (turn.status === 'interrupted') {
        lines.push(`- 结束方式: 中途打断（等待 ${Math.round((turn.interruptAfterMs ?? 0) / 100) / 10}s 后继续），伙伴${turn.processing ? '已开始处理' : '尚未观测到开始处理'}`);
      } else if (turn.status === 'timeout') {
        lines.push(`- 结束方式: 单回合等待超时（${turn.waitMs}ms），伙伴${turn.diagnostics?.running ? '仍在运行' : '未在运行'}`);
      } else if (turn.status === 'no_activity') {
        lines.push('- 结束方式: 无诊断活动、无回复');
      } else {
        lines.push(`- 结束方式: 落定（等待 ${turn.waitMs}ms）`);
      }
      lines.push(`- 诊断摘要: ${diagnosticsSummaryLine(turn.diagnostics)}`);
      const errorLines = (turn.diagnostics?.errors ?? []).slice(-6).map((err) => `${err.stage}/${err.label}${err.code ? ' ' + err.code : ''}${err.message ? ': ' + truncate(err.message, 160) : ''}`);
      if (errorLines.length) lines.push(`- 诊断错误: ${errorLines.join('；')}`);
      const allTurnAnomalies = [...(turn.anomalies ?? []), ...(turn.diagnosticAnomalies ?? []), ...(turn.scriptAnomalies ?? [])];
      if (allTurnAnomalies.length) {
        lines.push('- 记录的异常:');
        for (const anomaly of allTurnAnomalies) {
          lines.push(`  - [${SEVERITY_LABEL[anomaly.severity] ?? anomaly.severity}/${CATEGORY_LABEL[anomaly.category] ?? anomaly.category}] ${anomaly.title}${(anomaly.count ?? 1) > 1 ? `（×${anomaly.count}）` : ''} — ${truncate(anomaly.detail, 300)}`);
        }
      }
      if (turn.reviewThought) lines.push(`- 下一轮玩家评价: ${turn.reviewThought}`);
      lines.push(`- 诊断 seq 范围: ${turn.startSeq}–${turn.endSeq}`, '');
    }

    if (arc.finishDecision) {
      const how = arc.finishDecision.source === 'auto' ? '达到最大轮数自动结束' : (arc.finishDecision.source === 'fallback' ? '备用流程结束' : '玩家决定结束');
      lines.push(`- 结束本 Arc: ${how}${arc.finishDecision.thought ? `（${truncate(arc.finishDecision.thought, 300)}）` : ''}`, '');
    }
    if (arc.cleanup) {
      if (arc.cleanup.needed) {
        const replies = arc.cleanup.replies.map((r) => r.cleanText ?? r.text).join(' / ') || '无回复';
        lines.push(`- 清场: 检测到未结束任务/运行中（状态 ${arc.cleanup.reason?.goalState ?? 'unknown'}，running=${arc.cleanup.reason?.running ?? false}），已发送 !stop 并等待 2 秒；伙伴回复: ${replies}`, '');
      } else {
        lines.push(`- 清场: 无需 !stop（状态 ${arc.cleanup.reason?.goalState ?? 'unknown'}，running=${arc.cleanup.reason?.running ?? false}）`, '');
      }
    }
    if (arc.playerLlmErrors?.length) {
      lines.push('- AI 玩家 LLM 决策失败/回退:');
      for (const err of arc.playerLlmErrors) lines.push(`  - 第 ${err.round} 轮: ${err.error}`);
      lines.push('');
    }
  }

  if (report.fatalError) {
    lines.push('## 致命错误', '', report.fatalError.message ?? String(report.fatalError), '');
  }
  return lines.join('\n') + '\n';
}

function writeTranscript() {
  if (!report || !outDir) return;
  refreshReportAggregates();
  fs.writeFileSync(path.join(outDir, 'transcript.md'), renderTranscript());
}

// ---------------------------------------------------------------------------
// 连接、靠近伙伴与主 Arc 执行
// ---------------------------------------------------------------------------
function waitForSpawn(bot, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      clearTimeout(timer);
      bot.off('spawn', onSpawn);
      bot.off('error', onError);
      bot.off('end', onEnd);
      bot.off('kicked', onKick);
    };
    const finish = (error) => {
      if (done) return;
      done = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onSpawn = () => finish();
    const onError = (error) => finish(error instanceof Error ? error : new Error(String(error)));
    const onEnd = (reason) => finish(new Error(`玩家客户端在出生前断开：${String(reason)}`));
    const onKick = (reason) => finish(new Error(`玩家客户端被服务器踢出：${typeof reason === 'string' ? reason : (reason?.text ?? JSON.stringify(reason))}`));
    const timer = setTimeout(() => finish(new Error('玩家客户端出生超时（45s）')), timeoutMs);
    bot.once('spawn', onSpawn);
    bot.once('error', onError);
    bot.once('end', onEnd);
    bot.once('kicked', onKick);
  });
}

async function connectPlayer() {
  player = mineflayer.createBot({
    ...protocolCompatibility(config.version),
    host: config.host,
    port: config.port,
    username: config.playerName,
    auth: 'offline',
    version: config.version,
    logErrors: false,
    checkTimeoutInterval: 30000,
  });
  player.loadPlugin(pathfinder);
  attachChatAndSystemListeners();
  player.on('error', (error) => {
    const message = error?.message ?? String(error);
    console.log(`[连接] 玩家客户端错误：${message}`);
    if (report && report.connection.errors.length < 50) {
      report.connection.errors.push({ at: new Date().toISOString(), message });
    }
  });
  player.on('kicked', (reason) => {
    const message = typeof reason === 'string' ? reason : (reason?.text ?? JSON.stringify(reason));
    console.log(`[连接] 玩家客户端被踢出：${message}`);
    if (report) report.connection.kicked = { at: new Date().toISOString(), reason: message };
  });
  player.on('end', (reason) => {
    const message = String(reason);
    console.log(`[连接] 玩家客户端连接结束：${message}`);
    if (spawnedOnce) {
      disconnectInfo = { at: new Date().toISOString(), reason: message };
      report?.connection.disconnects.push(disconnectInfo);
    }
  });
  await waitForSpawn(player);
  spawnedOnce = true;
  report.connection.playerSpawned = true;
  report.connection.playerSpawnPosition = posOf(player.entity?.position);
  console.log(`[连接] 玩家 ${config.playerName} 已出生：(${fmtPos(posOf(player.entity?.position))})，版本=${player.version ?? config.version}`);
  player.on('death', () => {
    const death = { at: new Date().toISOString(), position: posOf(player.entity?.position) };
    deaths.push(death);
    console.log(`[连接] 玩家死亡，等待重生：(${fmtPos(death.position)})`);
  });
  player.on('spawn', () => {
    if (!spawnedOnce) return;
    console.log(`[连接] 玩家已重生/重新出生：(${fmtPos(posOf(player.entity?.position))})`);
  });
}

async function ensureCompanionNear() {
  let entry = null;
  for (let i = 0; i < 40; i++) {
    entry = findPlayerEntry(config.companionName);
    if (entry) break;
    if (disconnectInfo) throw new Error(`玩家客户端已断开：${disconnectInfo.reason}`);
    await sleep(250);
  }
  const teleport = {
    attempted: false,
    command: null,
    reason: null,
    beforePosition: posOf(player.entity?.position),
    beforeDistance: null,
    afterPosition: null,
    afterDistance: null,
    moved: null,
    success: null,
    at: null,
    systemMessages: [],
  };
  if (!entry) {
    teleport.reason = '不在玩家列表中（伙伴可能未在线）';
    report.connection.companionOnline = false;
    report.connection.teleport = teleport;
    console.log(`[连接] 警告：未在玩家列表看到 ${config.companionName}；继续测试，但可能收不到回复`);
    return;
  }
  report.connection.companionOnline = true;
  const beforePos = player.entity.position.clone();
  const beforeEntity = entry.entity;
  report.connection.companionVisible = !!beforeEntity;
  const beforeDistance = beforeEntity?.position ? round2(beforePos.distanceTo(beforeEntity.position)) : null;
  teleport.beforeDistance = beforeDistance;
  if (beforeDistance !== null && beforeDistance <= 12) {
    teleport.success = true;
    teleport.reason = `距离 ${beforeDistance} 格 <= 12，无需传送`;
    report.connection.teleport = teleport;
    console.log(`[连接] 伙伴 ${config.companionName} 距离 ${beforeDistance} 格，无需 /tp`);
    return;
  }
  teleport.attempted = true;
  teleport.at = new Date().toISOString();
  teleport.command = `/tp ${config.playerName} ${config.companionName}`;
  teleport.reason = beforeEntity ? `距离 ${beforeDistance} 格 > 12` : '无法看到伙伴实体（可能在远处或未加载）';
  console.log(`[连接] 正在发送 ${teleport.command}（${teleport.reason}）`);
  const msgStart = systemMessages.length;
  try {
    player.chat(teleport.command);
  } catch (error) {
    teleport.reason += `；发送 /tp 失败：${error.message}`;
  }
  let close = false;
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (disconnectInfo) throw new Error(`玩家客户端已断开：${disconnectInfo.reason}`);
    await sleep(250);
    const entity = getCompanionEntity();
    if (entity?.position && player.entity.position.distanceTo(entity.position) <= 12) {
      close = true;
      break;
    }
  }
  const afterEntity = getCompanionEntity();
  teleport.afterPosition = posOf(player.entity.position);
  teleport.afterDistance = afterEntity?.position ? round2(player.entity.position.distanceTo(afterEntity.position)) : null;
  teleport.moved = round2(player.entity.position.distanceTo(beforePos));
  teleport.success = close || (teleport.afterDistance !== null && teleport.afterDistance <= 12);
  teleport.systemMessages = systemMessages.slice(msgStart, msgStart + 8).map((m) => truncate(m.text, 200));
  report.connection.companionVisible = !!afterEntity;
  report.connection.teleport = teleport;
  if (teleport.success) console.log(`[连接] /tp 成功靠近伙伴（当前距离 ${teleport.afterDistance ?? '未知'} 格）`);
  else console.log(`[连接] /tp 未能确认靠近（当前距离 ${teleport.afterDistance ?? '未知'}，玩家位移=${teleport.moved}；无权限时静默忽略）`);
  if (teleport.systemMessages.length) console.log(`[连接] /tp 系统消息：${teleport.systemMessages.join(' | ')}`);
}

async function runArc(arcDef) {
  assertConnected();
  await safePollNewEvents();
  const arc = {
    id: arcDef.id,
    shortId: arcDef.shortId,
    title: arcDef.title,
    objective: arcDef.objective,
    goals: [...arcDef.goals],
    playbook: [...arcDef.playbook],
    minRounds: arcDef.minRounds,
    maxRounds: arcDef.maxRounds,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    origin: null,
    baselineCensus: null,
    startSeq: diag.cursor,
    endSeq: null,
    seqRange: null,
    rounds: [],
    anomalies: [],
    diagnosticAnomalies: [],
    scriptAnomalies: [],
    playerLlmErrors: [],
    finishDecision: null,
    cleanup: null,
    diagnostics: null,
    summary: null,
  };
  currentArcRef = arc;
  report.arcs.push(arc);
  const originPos = getCompanionEntity()?.position ?? player.entity.position;
  arc.origin = posOf(originPos);
  const baseline = census(originPos, 12);
  arc.baselineCensus = { counts: baseline.counts, containers: baseline.containers };
  activeTurn = null;
  lastTurn = null;
  console.log(`\n==================== ${arc.title} ====================`);
  console.log(`Arc 目标：${arc.objective}`);
  console.log(`目标清单：\n${arc.goals.map((goal, i) => `  ${i + 1}. ${goal}`).join('\n')}`);
  console.log(`世界基线（伙伴附近半径12）：${JSON.stringify(arc.baselineCensus.counts)}`);
  saveReport();

  let roundsSent = 0;
  while (roundsSent < arc.maxRounds) {
    assertConnected();
    if (stopping) break;
    await safePollNewEvents();
    absorbEventsIntoLastTurn();
    const observation = readObservation(arc);
    const priorArcs = report.arcs.filter((a) => a !== arc);
    const result = await askPlayerDecision(arc, roundsSent, observation, priorArcs);
    let decision;
    let source;
    if (result.decision) {
      decision = result.decision;
      source = 'llm';
    } else {
      decision = fallbackDecision(arcDef, roundsSent);
      source = 'fallback';
      arc.playerLlmErrors.push({ at: new Date().toISOString(), round: roundsSent + 1, error: result.error, fallbackAction: decision.action, fallbackMessage: decision.message });
      console.log(`\n[${arc.shortId} ${roundsSent + 1}/${arc.maxRounds}] 玩家 LLM 决策失败：${result.error}；改用备用玩家消息`);
    }
    const decisionRound = roundsSent + 1;
    const prevTurn = arc.rounds.at(-1) ?? null;
    const anomalyEntries = (decision.anomalies ?? []).map((anomaly) => ({
      ...anomaly,
      source: 'player_llm',
      arcId: arc.id,
      round: prevTurn?.index ?? null,
      decisionRound,
      at: Date.now(),
    }));
    if (anomalyEntries.length) {
      arc.anomalies.push(...anomalyEntries);
      if (prevTurn) prevTurn.anomalies.push(...anomalyEntries);
    }
    if (prevTurn && source === 'llm' && decision.thought) prevTurn.reviewThought = decision.thought;
    console.log(`\n[${arc.shortId} 第 ${decisionRound}/${arc.maxRounds} 轮] 动作=${decision.action}${source === 'fallback' ? '（备用）' : ''}`);
    if (decision.thought) console.log(`  玩家想法：${decision.thought}`);
    for (const anomaly of anomalyEntries) {
      console.log(`  [LLM异常 ${anomaly.severity}/${anomaly.category}] ${anomaly.title} — ${truncate(anomaly.detail, 300)}`);
    }

    let effective = decision;
    if (decision.action === 'finish_arc' && roundsSent < arc.minRounds) {
      const message = `LLM 想在第 ${decisionRound} 轮提前 finish_arc（minRounds=${arc.minRounds}），已忽略并改用备用消息`;
      arc.playerLlmErrors.push({ at: new Date().toISOString(), round: decisionRound, error: message });
      console.log(`[${arc.shortId}] ${message}`);
      effective = fallbackDecision(arcDef, roundsSent);
      source = 'fallback';
    }
    if (effective.action === 'finish_arc') {
      arc.finishDecision = { at: new Date().toISOString(), decisionRound, source, thought: decision.thought ?? '', anomalies: anomalyEntries };
      console.log(`[${arc.shortId}] 玩家结束本 Arc（已发送 ${roundsSent} 条消息）`);
      break;
    }

    const turn = createTurn(arc, effective, decisionRound, source);
    arc.rounds.push(turn);
    if (effective.action === 'walk_away_and_chat') {
      turn.walk = await walkAway(effective.walkBlocks ?? 10, turn);
    }
    // 玩家思考/走动的这几秒里伙伴可能仍在推进上一轮任务；先收走这些事件，
    // 让本轮诊断窗口严格从真正发出聊天消息那一刻开始。
    await safePollNewEvents();
    absorbEventsIntoLastTurn();
    turn.startSeq = diag.cursor;
    turn.sentAt = Date.now();
    turn.startedAt = turn.sentAt;
    activeTurn = turn;
    lastTurn = turn;
    chatLog.push({ at: turn.sentAt, from: config.playerName, message: effective.message, arcId: arc.id, round: turn.index, kind: 'player' });
    console.log(`  ${config.playerName} -> ${effective.message}`);
    try {
      player.chat(effective.message);
    } catch (error) {
      throw new Error(`发送游戏聊天失败：${error?.message ?? String(error)}`);
    }
    const outcome = effective.action === 'interrupt_chat' ? await waitForInterrupt(turn) : await waitForTurn(turn);
    finalizeTurn(arc, turn, outcome);
    roundsSent++;
    saveReport();
    writeTranscript();
  }

  if (!arc.finishDecision) {
    arc.finishDecision = {
      at: new Date().toISOString(),
      decisionRound: roundsSent + 1,
      source: 'auto',
      thought: stopping ? '收到停止信号，提前结束本 Arc' : `已达到本 Arc 最大轮数 ${arc.maxRounds}，自动结束`,
      anomalies: [],
    };
    console.log(`[${arc.shortId}] ${arc.finishDecision.thought}`);
  }
  await endArc(arc);
}

async function endArc(arc) {
  await safePollNewEvents();
  absorbEventsIntoLastTurn();
  const arcEvents = eventsInRange(arc.startSeq, diag.cursor);
  const state = summarizeGoalState(arcEvents);
  const running = isRunning(arcEvents);
  const taskTouched = arcEvents.some((e) =>
    e.stage === 'action'
    || e.stage === 'controller'
    || e.stage === 'scheduler'
    || (e.stage === 'dispatch' && ['V2 proposal', 'V2 submitted', 'V2 batch'].includes(e.label))
    || (e.stage === 'feedback' && String(e.label ?? '').startsWith('V2 批次结果')));
  const needsCleanup = running || (taskTouched && state !== 'completed' && state !== 'cancelled');
  activeTurn = null;
  lastTurn = null;
  const cleanupStartSeq = diag.cursor;
  const cleanupAt = Date.now();
  if (needsCleanup) {
    console.log(`\n[${arc.shortId} 清场] 伙伴还有未结束任务/仍在运行（状态 ${state}，running=${running}），发送 !stop 并等待 2 秒`);
    chatLog.push({ at: cleanupAt, from: config.playerName, message: '!stop', arcId: arc.id, round: null, kind: 'cleanup' });
    console.log(`  ${config.playerName} -> !stop`);
    assertConnected();
    try {
      player.chat('!stop');
    } catch (error) {
      console.log(`  [清场] 发送 !stop 失败：${error.message}`);
    }
    await sleep(2000);
    await safePollNewEvents();
    await sleep(250);
    await safePollNewEvents();
  } else {
    console.log(`\n[${arc.shortId} 清场] 未发现未结束任务（状态 ${state}，running=${running}），不发送 !stop`);
  }
  arc.endSeq = diag.cursor;
  arc.seqRange = { from: arc.startSeq, to: arc.endSeq };
  arc.cleanup = {
    needed: needsCleanup,
    reason: { goalState: state, running, taskTouched },
    sent: needsCleanup ? '!stop' : null,
    at: new Date(cleanupAt).toISOString(),
    replies: chatLog.filter((entry) => entry.at >= cleanupAt && entry.from === config.companionName).map((entry) => ({ at: entry.at, text: entry.message, cleanText: entry.cleanText })),
    seqRange: { from: cleanupStartSeq, to: arc.endSeq },
  };
  const allArcEvents = eventsInRange(arc.startSeq, arc.endSeq);
  arc.diagnostics = summarizeEvents(allArcEvents);
  arc.finishedAt = new Date().toISOString();
  recomputeArcAutoAnomalies(arc);
  const severityCounts = { high: 0, medium: 0, low: 0 };
  for (const anomaly of [...arc.anomalies, ...arc.diagnosticAnomalies, ...arc.scriptAnomalies]) {
    severityCounts[anomaly.severity] = (severityCounts[anomaly.severity] ?? 0) + (anomaly.count ?? 1);
  }
  arc.summary = {
    rounds: arc.rounds.length,
    anomalies: severityCounts,
    goalState: arc.diagnostics.goalState,
    modelCalls: arc.diagnostics.modelCalls,
    schemaErrors: arc.diagnostics.schemaErrors,
    uncommittedReplies: arc.diagnostics.uncommittedReplies,
    cleanupSent: needsCleanup,
  };
  currentArcRef = null;
  saveReport();
  writeTranscript();
  console.log(`[${arc.shortId}] Arc 完成：${arc.rounds.length} 轮；LLM 异常 ${arc.anomalies.length} 条，诊断异常 ${arc.diagnosticAnomalies.length} 类，脚本异常 ${arc.scriptAnomalies.length} 类；最终目标状态 ${arc.diagnostics.goalState}`);
}

function printFinalSummary() {
  const all = report.allAnomalies ?? [];
  const bySeverity = { high: 0, medium: 0, low: 0 };
  for (const anomaly of all) bySeverity[anomaly.severity] = (bySeverity[anomaly.severity] ?? 0) + (anomaly.count ?? 1);
  console.log('\n================ 测试结束 ================');
  console.log(`Arc: ${report.arcs.map((arc) => `${arc.shortId}(${arc.rounds.length}轮)`).join('，') || '无'}`);
  console.log(`异常（按出现次数）：高 ${bySeverity.high} / 中 ${bySeverity.medium} / 低 ${bySeverity.low}；去重后 ${report.anomalySummary.length} 条`);
  console.log(`诊断 seq 范围：${report.diagnostics.seqRange.from ?? '-'}–${report.diagnostics.seqRange.to ?? '-'}（已收集 ${report.diagnostics.eventCount} 条事件）`);
  console.log(`证据：${path.join(outDir, 'report.json')}`);
  console.log(`      ${path.join(outDir, 'transcript.md')}`);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  startMs = Date.now();
  options = parseOptions(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  config = loadConfig();
  const selectedArcs = resolveArcs(options.arcTokens);
  if (!process.env.LLM_TIMEOUT_MS) process.env.LLM_TIMEOUT_MS = '60000';
  llmSetup = loadLlmFromSecrets();
  if (!llmSetup) throw new Error('未找到可用的 LLM 配置（.secrets/*.key 或 DEEPSEEK_API_KEY 等环境变量）');
  runId = new Date().toISOString().replace(/[:.]/gu, '-');
  outDir = path.join(LOG_DIR, runId);
  fs.mkdirSync(outDir, { recursive: true });
  report = createReport(selectedArcs);
  console.log(`[启动] runId=${runId}`);
  console.log(`[启动] 玩家=${config.playerName}（来源 ${config.ownerSource}） 伙伴=${config.companionName} 服务器=${config.host}:${config.port} 版本=${config.version}`);
  console.log(`[启动] 玩家决策 LLM=${llmSetup.provider}/${llmSetup.model}；Arc=${selectedArcs.map((arc) => arc.shortId).join(', ')}`);
  console.log(`[启动] 诊断台=${options.eventsUrl}；单回合最长等待=${options.turnTimeoutMs}ms，静默落定窗口=${options.quietMs}ms`);

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      console.log(`\n[信号] 收到 ${signal}，保存当前证据并退出`);
      stopping = true;
      try {
        if (report) {
          saveReport();
          writeTranscript();
        }
      } catch (error) {
        console.error(`[信号] 保存证据失败：${error?.message ?? String(error)}`);
      }
      try { player?.pathfinder?.stop?.(); } catch { /* ignore */ }
      try { player?.quit?.(); } catch { /* ignore */ }
      process.exit(0);
    });
  }

  diag = createDiagnosticsClient(options.eventsUrl);
  const initInfo = await diag.init();
  report.diagnostics.sessionId = initInfo.sessionId;
  report.diagnostics.cursorAtStart = initInfo.lastSeq;
  report.diagnostics.storageNote = initInfo.storageNote;
  console.log(`[启动] 诊断台已连接，初始 seq 游标=${initInfo.lastSeq}`);

  await connectPlayer();
  await ensureCompanionNear();
  await sleep(1000);
  saveReport();
  writeTranscript();

  for (const arcDef of selectedArcs) {
    if (stopping) break;
    await runArc(arcDef);
  }

  await safePollNewEvents();
  report.diagnostics.cursorAtEnd = diag.cursor;
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - startMs;
  saveReport(true);
  writeTranscript();
  printFinalSummary();
}

let exitCode = 0;
try {
  await main();
} catch (error) {
  exitCode = 1;
  const message = error?.message ?? String(error);
  console.error(`\n[致命错误] ${message}`);
  if (error?.stack) console.error(error.stack);
  if (report) {
    report.fatalError = { at: new Date().toISOString(), message, stack: error?.stack ?? null };
    report.finishedAt = new Date().toISOString();
    report.durationMs = Date.now() - startMs;
    try {
      saveReport(true);
      writeTranscript();
    } catch (saveError) {
      console.error(`[致命错误] 保存证据失败：${saveError?.message ?? String(saveError)}`);
    }
  }
} finally {
  try { player?.pathfinder?.stop?.(); } catch { /* ignore */ }
  try { player?.quit?.(); } catch { /* ignore */ }
  await sleep(300);
}
if (exitCode === 0 && report) {
  try {
    saveReport(true);
    writeTranscript();
  } catch (error) {
    console.error(`保存最终证据失败：${error?.message ?? String(error)}`);
    exitCode = 1;
  }
}
process.exit(exitCode);
