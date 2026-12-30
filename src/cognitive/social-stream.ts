import { DEFAULT_TAG_REGISTRY, type TagRegistry } from '../modding/tag-registry.js';
import type { CompanionPersona } from '../companion-persona.js';
import type { LlmClient } from '../llm.js';

/**
 * PIANO-style concurrent social stream: pure, read-only helpers that classify
 * player messages and answer chat/status questions without touching the
 * AgentLoop epoch, abort signals, scheduler or action executor.
 */

export type SocialCategory =
  | 'greeting'
  | 'chitchat'
  | 'thanks'
  | 'status_query'
  | 'inventory_query'
  | 'position_query'
  | 'health_query'
  | 'memory_query';

export type SteeringMode = 'constraint' | 'retarget';
export type SocialRouteDecision =
  | { kind: 'steering'; mode: SteeringMode; reason: string; matchedRule?: string }
  | {
    kind: 'social_reply';
    category: SocialCategory;
    reason: string;
    matchedRule?: string;
  }
  | {
    kind: 'executive';
    reason: string;
    matchedRule?: string;
  };

export type SocialClassificationInput = {
  messageText: string;
  player?: string;
  hasActiveGoal?: boolean;
  activeGoalObjective?: string;
  isFollowing?: boolean;
  isRunningAction?: boolean;
  awaitingPlayerReply?: boolean;
};

const QUESTION_TAIL = /(?:吗|呢|么|嘛)?[？?。.!！\s]*$/u;

const ARRIVAL_RE = /(?:我们)?到了|到啦|到了这里|就在这里|到这儿|就是这|开干|开干吧|种地|开始干活|开始种|动手吧|可以开始了/u;
const MEMORY_WRITE_RE = /记住|记下|记一下|记着|记好|忘掉|忘记|删除.{0,8}(?:记忆|地标|偏好|教训|经历)|删掉.{0,8}(?:记忆|地标|偏好|教训|经历)|改叫|改称|以后叫|把.{0,16}(?:记|保存)|这里是.{0,12}(?:家|基地|仓库|矿洞|营地)|这里是我家/u;
const CONTROL_RE = /^(?:停止|停下|停|暂停|暂停一下|取消|取消任务|继续|恢复|别动了?|不要动|别动|先停|stop|pause|cancel|resume)[！!。.\s]*$/iu;
const CONTROL_PHRASE_RE = /(?:停止|停下|停一下|暂停|取消|别做了|别挖了?|别砍了?|别砍树了?|别跟了?|别跟着我?了?|不要跟|不要动|别动|先停|继续(?:任务|刚才|干活|挖|砍|跟|做)|恢复任务|停止任务|取消任务)/u;
// Match complete short corrections only. A separate new task belongs to the executive.
const RETARGET_RE = /^(?:换(?:到|成)?(?:我(?:面前|指的|看着的)|左边|右边|旁边|前面|后面)?(?:这|那)?(?:一)?(?:棵|块|个|里|儿|边)|(?:别|不要)(?:挖|放|砍|搭)(?:了[，,]?(?:挖|放|砍|搭))?(?:这|那)(?:里|儿|个|块|棵)?|(?:放|挖|砍)(?:在|到)?我(?:指的|看着的|面前的?)(?:这|那)?(?:里|儿|个|块|棵)|(?:往|向)?[左右前后上下]边?(?:移|挪|走|移动|挪动)(?:[一二两三四五六七八九十\d]+格|一点|点))$/u;
const CONSTRAINT_RE = /^(?:(?:顺便|另外|还有)?(?:(?:别|不要|只|尽量别|尽量只)(?:砍|挖|用|碰|动|拿|放|采|拆|吃|烧|捡|开)[^，,。！？!?]{1,24}|留(?:一)?(?:点|些|下|几)[^，,。！？!?]{1,16}|慢(?:一)?点|小心[^，,。！？!?]{0,16}|离我(?:近|远)(?:一)?点))$/u;
const TASK_CHANGE_RE = /(?:修改|更改|改变|替换|换成|改成|改为|先看看|改做|改去|插队|抢占|优先做|重新安排|目标改|任务改|计划改|先做|直接做)/u;
const ACTION_RE = /(?:帮我|帮忙|替我|给我.{0,8}(?:拿|找|做|挖|砍|建|盖|搭|种|取|放|存|带|杀|打|烧|烤|炼|修)|你去|去(?:挖|砍|采|采集|收集|捡|拾取|找|寻找|探索|做|制作|合成|建|建造|盖|搭|搭建|种|种植|杀|狩猎|打|攻击|烧|炼|存|存放|取|取出|放|搬|搬运|送|交给|跟|跟随|靠近|过来|来我)|来(?:帮|挖|砍|采|做|建|盖|搭|种|取|拿)|(?:挖|砍|采集|收集|捡|拾取)(?:一|点|些|个|根|块|下|树|石头|矿|木头|原木)|制作|合成|建造|搭建|种植|狩猎|攻击|烧炼|冶炼|存放|搬运|跟随|跟着|跟上|靠近我|过来一下|开箱|打开箱子|睡一觉|睡觉|起床|种地|开干|开始干活|开工|修理|升级|做一?[个把些栋座台张]|建一?[个座栋]|盖一?[个座栋]|搭一?[个座栋]|砍一?[个棵根]|挖一?[个块格]|采一?[个些]|种一?[个些棵]|给我(?:做|砍|挖|找|拿|建|盖|搭|种)|跟我来|带我(?:去|回)|回(?:家|基地|矿洞)|先.{1,16}(?:再|然后)|然后.{1,12}(?:去|做|挖|砍|建|搭|种)|顺便|接着做|继续搞|把.{1,24}(?:挖|砍|做|建|盖|搭|种|放|存|取|搬|修|扔|丢|给|送))/u;
const EXPLICIT_GOAL_RE = /(?:目标|任务|计划|去|来|做|挖|砍|建|盖|搭|种|找|杀|打|存|取|搬|修|升级|跟随|过来|开干|开始)[\u4e00-\u9fffA-Za-z0-9_]{0,8}(?:吧|一下|好吗|可以吗|行吗)[！!。.\s]*$/u;
const BARE_TASK_RE = /^(?:挖矿|采矿|砍树|伐木|打猎|狩猎|种地|种田|建房子?|盖房子?|搭房子?|合成(?:东西|物品)?|制作(?:东西|物品)?|烧炼|冶炼|跟随我?|跟着我?|跟我来|跟上|回家|回基地|睡觉|起床|开箱|打开箱子|修理|升级)[！!。.\s]*$/u;
const INVENTORY_QUERY_RE = /(?:背包|库存|身上|带了什么|带了啥|有什么|还有.{0,10}(?:个|根|块|把|只|条|份|组|颗)|有几(?:个|根|块|把|只|条|份|组|颗)|有多少|多少个|多少根|多少块|多少只|多少条|多少|什么东西|有哪些东西|inventory|what do you have)/iu;
const POSITION_QUERY_RE = /(?:你在哪|在哪儿|在哪里|你的位置|位置在哪|坐标|坐标是|where are you|coordinates)/iu;
const HEALTH_QUERY_RE = /(?:血量|血还有|多少血|生命值|红心|health|饱食|饥饿值|food|氧气|oxygen)/iu;
const STATUS_QUERY_RE = /(?:你在干嘛|在干嘛|干嘛呢|你在干什么|在做什么|做什么呢|你在做什么|忙什么|在忙啥|在忙什么|在忙吗|忙吗|进度|进展|怎么样了|咋样了|怎么样|状态|如何了|到哪了|what are you doing|progress|status)/iu;
const MEMORY_QUERY_RE = /(?:地标|基地.{0,8}哪|家.{0,4}在哪|刚才.{0,8}(?:记|说).{0,8}(?:哪|什么)|之前.{0,8}(?:记|说).{0,8}(?:哪|什么)|你记得|记住的|记下的|记录.{0,8}哪|landmark|memory)/iu;
const CHITCHAT_RE = /(?:你好|您好|嗨|哈喽|hello|hi|hey|早上好|上午好|中午好|下午好|晚上好|晚安|辛苦了|干得不错|干得好|做得好|做的不错|厉害|真棒|太棒了|漂亮|牛逼|牛啊|加油|谢谢|谢了|多谢|感谢|哈哈|嘿嘿|呵呵|笑死|好的|好吧|嗯+|哦+|ok|okay|nice|great|good job|thanks|thank you|可爱|爱你|想你|在吗|在不在|你在吗|棒|赞|不错)/iu;
const THANKS_RE = /(?:谢谢|谢了|多谢|感谢|thanks|thank you)/iu;
const GREETING_RE = /(?:你好|您好|嗨|哈喽|hello|hi|hey|早上好|上午好|中午好|下午好|晚上好|在吗|在不在|你在吗)/iu;

function textOf(input: SocialClassificationInput): string {
  return typeof input.messageText === 'string' ? input.messageText.trim() : '';
}

function isLikelyQuestion(text: string): boolean {
  return /[？?]/u.test(text) || /(?:吗|呢|什么|哪|多少|几|怎么|如何|是否|有没有)/u.test(text);
}

/**
 * Deterministic fast classifier. It errs on the side of executive only for
 * explicit action/control/memory-write/arrival instructions or when the loop
 * is explicitly awaiting a clarification reply; ordinary chat and status
 * questions never interrupt an active action.
 */
export function classifyPlayerMessageFast(input: SocialClassificationInput): SocialRouteDecision {
  const text = textOf(input);

  if (input.awaitingPlayerReply === true) {
    return { kind: 'executive', reason: 'AWAITING_PLAYER_REPLY', matchedRule: 'awaiting_reply' };
  }
  if (!text) {
    return { kind: 'social_reply', category: 'chitchat', reason: 'EMPTY_MESSAGE' };
  }

  const correction = text.replace(/[吧呀啊。！!\s]+$/u, '');
  const clauses = correction.split(/[，,、]/u).map(s => s.trim());
  if (input.hasActiveGoal && input.isRunningAction && !MEMORY_WRITE_RE.test(text)
    && !/(?:停止|停下|暂停|取消|继续|恢复|先停|别动|然后|再去|开始|插队|改做|改去)/u.test(text)) {
    if (RETARGET_RE.test(correction)) return { kind: 'steering', mode: 'retarget', reason: 'POINTING_CORRECTION' };
    if (clauses.every(c => CONSTRAINT_RE.test(c) && !/^(?:别|不要)(?:挖|砍|砍树|放)了?$/u.test(c))) {
      return { kind: 'steering', mode: 'constraint', reason: 'ACTIVE_CONSTRAINT' };
    }
  }
  if (CONTROL_RE.test(text) || CONTROL_PHRASE_RE.test(text)) {
    return { kind: 'executive', reason: 'EXPLICIT_CONTROL_COMMAND', matchedRule: 'control' };
  }
  if (TASK_CHANGE_RE.test(text)) {
    return { kind: 'executive', reason: 'EXPLICIT_TASK_CHANGE', matchedRule: 'task_change' };
  }
  if (MEMORY_WRITE_RE.test(text)) {
    return { kind: 'executive', reason: 'MEMORY_WRITE_OR_DELETE', matchedRule: 'memory_write' };
  }
  if (input.isFollowing && (ARRIVAL_RE.test(text) || /^(?:这里|这儿|这|就这|就这儿|这里吧)[！!。.\s]*$/u.test(text))
    && !/(?:吗|么|没|到哪了|到了没)[？?。!\s]*$/u.test(text)) {
    return { kind: 'executive', reason: 'FOLLOW_ARRIVAL_OR_START_COMMAND', matchedRule: 'following_arrival' };
  }
  if (ARRIVAL_RE.test(text) && /(?:开干|种地|开始干活|开始种|动手吧|可以开始了)/u.test(text)) {
    return { kind: 'executive', reason: 'EXPLICIT_START_COMMAND', matchedRule: 'start_command' };
  }
  if (ACTION_RE.test(text)) {
    return { kind: 'executive', reason: 'EXPLICIT_ACTION_OR_GOAL_CHANGE', matchedRule: 'action' };
  }
  if (BARE_TASK_RE.test(text)) {
    return { kind: 'executive', reason: 'EXPLICIT_TASK_COMMAND', matchedRule: 'bare_task' };
  }
  if (EXPLICIT_GOAL_RE.test(text) && !isLikelyQuestion(text)) {
    return { kind: 'executive', reason: 'EXPLICIT_GOAL_REQUEST', matchedRule: 'goal_request' };
  }

  // Status / fact questions are non-interrupting social replies.
  if (HEALTH_QUERY_RE.test(text)) {
    return { kind: 'social_reply', category: 'health_query', reason: 'HEALTH_OR_FOOD_QUESTION', matchedRule: 'health_query' };
  }
  if (MEMORY_QUERY_RE.test(text) && !MEMORY_WRITE_RE.test(text)) {
    return { kind: 'social_reply', category: 'memory_query', reason: 'MEMORY_RECALL_QUESTION', matchedRule: 'memory_query' };
  }
  if (POSITION_QUERY_RE.test(text)) {
    return { kind: 'social_reply', category: 'position_query', reason: 'POSITION_QUESTION', matchedRule: 'position_query' };
  }
  if (INVENTORY_QUERY_RE.test(text)) {
    return { kind: 'social_reply', category: 'inventory_query', reason: 'INVENTORY_QUESTION', matchedRule: 'inventory_query' };
  }
  if (STATUS_QUERY_RE.test(text)) {
    return { kind: 'social_reply', category: 'status_query', reason: 'PROGRESS_OR_ACTIVITY_QUESTION', matchedRule: 'status_query' };
  }
  if (THANKS_RE.test(text)) {
    return { kind: 'social_reply', category: 'thanks', reason: 'THANKS_OR_PRAISE', matchedRule: 'chitchat' };
  }
  if (GREETING_RE.test(text)) {
    return { kind: 'social_reply', category: 'greeting', reason: 'GREETING', matchedRule: 'chitchat' };
  }
  if (CHITCHAT_RE.test(text)) {
    return { kind: 'social_reply', category: 'chitchat', reason: 'PURE_CHITCHAT', matchedRule: 'chitchat' };
  }

  // Unknown plain conversation stays out of the executive loop so it cannot
  // abort in-flight work. If it was a disguised instruction, the main loop
  // can still be invoked explicitly by the caller.
  return { kind: 'social_reply', category: 'chitchat', reason: 'NO_EXECUTIVE_SIGNAL' };
}

// ---------------------------------------------------------------------------
// Fact-grounded responder
// ---------------------------------------------------------------------------

export type SocialMessageInput =
  | string
  | {
    text?: string;
    messageText?: string;
    message?: string;
    player?: string;
    id?: string;
    receivedAt?: number;
  };

export type SocialChatEntry =
  | string
  | {
    player?: string;
    role?: string;
    text?: string;
    message?: string;
    at?: number;
  };

export type SocialResponderDeps = {
  tagRegistry?: TagRegistry;
  fastLlm?: LlmClient;
  primaryLlm?: LlmClient;
  persona?: CompanionPersona | string | Record<string, unknown>;
  factLedger?: unknown;
  memory?: unknown;
  recentChat?: SocialChatEntry[];
  timeoutMs?: number;
  signal?: AbortSignal;
  maxReplyChars?: number;
};

export type SocialTurnInput = SocialResponderDeps &
  Partial<SocialClassificationInput> & {
    message: SocialMessageInput;
    classification?: SocialRouteDecision;
  };

export type SocialResponseResult =
  | {
    handled: true;
    reply: string;
    /** Alias for reply for transports that use `text`. */
    text: string;
    source: 'llm' | 'deterministic';
    classification: SocialRouteDecision;
    promptBytes?: { system: number; user: number };
  }
  | {
    handled: false;
    reason: string;
    classification?: SocialRouteDecision;
  };

export const SOCIAL_SYSTEM_MAX_BYTES = 1500;
export const SOCIAL_USER_MAX_BYTES = 2000;
const DEFAULT_SOCIAL_TIMEOUT_MS = 5_000;

export const SYSTEM_TEMPLATE = [
  '你是 Minecraft 1.21.1 生存伙伴 SIM 的只读社交回复器。玩家在任务/跟随时说话，你的回复不会中断当前动作。',
  '硬性规则：',
  '1. 只能依据 FactLedger 中的事实回答；不知道或事实没有写就坦白说暂不清楚，绝不编造物品、数量、坐标、进度、完成状态或正在执行的动作。',
  '2. 不要承诺“我这就去/马上做/已经做好/已经放好/正在跟随”等动作或进度，除非 FactLedger 明确记录。',
  '3. 用玩家的语言自然口语回复 1-2 句，遵守人设；只输出回复正文，不要 JSON、代码块、内部技能名、错误码或证据 ID。',
  '人设：',
].join('\n');

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8Bytes(value) <= maxBytes) return value;
  let out = '';
  let used = 0;
  for (const char of value) {
    const size = utf8Bytes(char);
    if (used + size > maxBytes) break;
    out += char;
    used += size;
  }
  return out;
}

function messageTextAndPlayer(message: SocialMessageInput): { text: string; player?: string } {
  if (typeof message === 'string') return { text: message.trim() };
  const text = (message.text ?? message.messageText ?? message.message ?? '').trim();
  return { text, ...(message.player ? { player: message.player } : {}) };
}

function personaText(persona: SocialResponderDeps['persona'], maxBytes = 520): string {
  if (!persona) return '随和靠谱的 Minecraft 生存搭子。';
  if (typeof persona === 'string') return truncateUtf8(persona.trim(), maxBytes);
  const record = persona as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof record.name === 'string' && record.name.trim()) parts.push(`名字:${record.name.trim()}`);
  if (typeof record.role === 'string' && record.role.trim()) parts.push(`身份:${record.role.trim()}`);
  if (typeof record.playerAddress === 'string' && record.playerAddress.trim()) parts.push(`称呼玩家:${record.playerAddress.trim()}`);
  if (Array.isArray(record.personality)) {
    const tags = record.personality.filter((v): v is string => typeof v === 'string').slice(0, 6);
    if (tags.length) parts.push(`性格:${tags.join('、')}`);
  }
  if (typeof record.speakingStyle === 'string' && record.speakingStyle.trim()) parts.push(`语气:${record.speakingStyle.trim()}`);
  if (typeof record.customInstructions === 'string' && record.customInstructions.trim()) {
    parts.push(`补充:${record.customInstructions.trim()}`);
  }
  return truncateUtf8(parts.join('；') || '随和靠谱的 Minecraft 生存搭子。', maxBytes);
}

function compactRecentChat(recentChat: SocialChatEntry[] | undefined, maxEntries = 4): Array<{ player: string; text: string }> {
  if (!Array.isArray(recentChat)) return [];
  const entries: Array<{ player: string; text: string }> = [];
  for (const item of recentChat.slice(-maxEntries)) {
    if (typeof item === 'string') {
      if (item.trim()) entries.push({ player: '玩家', text: truncateUtf8(item.trim(), 120) });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const text = (item.text ?? item.message ?? '').trim();
    if (!text) continue;
    const player = item.player?.trim() || (item.role === 'assistant' ? '伙伴' : '玩家');
    entries.push({ player, text: truncateUtf8(text, 120) });
  }
  return entries;
}

function factText(factLedger: unknown): string {
  if (factLedger === undefined || factLedger === null) return '{}';
  if (typeof factLedger === 'string') return factLedger.trim() || '{}';
  try {
    return JSON.stringify(factLedger);
  } catch {
    return '{}';
  }
}

export type SocialPrompt = { system: string; user: string };

/** Build a tiny, byte-bounded prompt for one fast social completion. */
export function buildSocialPrompt(input: {
  persona?: SocialResponderDeps['persona'];
  factLedger?: unknown;
  memory?: unknown;
  recentChat?: SocialChatEntry[];
  messageText: string;
  player?: string;
  maxSystemBytes?: number;
  maxUserBytes?: number;
}): SocialPrompt {
  const maxSystemBytes = Math.max(256, input.maxSystemBytes ?? SOCIAL_SYSTEM_MAX_BYTES);
  const maxUserBytes = Math.max(512, input.maxUserBytes ?? SOCIAL_USER_MAX_BYTES);
  const system = truncateUtf8(`${SYSTEM_TEMPLATE}${personaText(input.persona)}`, maxSystemBytes);

  const payload = {
    player: input.player ?? '玩家',
    message: truncateUtf8(input.messageText, 400),
    factLedger: factText(input.factLedger),
    ...(input.memory !== undefined ? { memory: factText(input.memory) } : {}),
    recentChat: compactRecentChat(input.recentChat),
  };
  let user = JSON.stringify(payload);
  if (utf8Bytes(user) > maxUserBytes) {
    payload.recentChat = [];
    user = JSON.stringify(payload);
  }
  if (utf8Bytes(user) > maxUserBytes) {
    payload.memory = undefined;
    delete (payload as Record<string, unknown>).memory;
    user = JSON.stringify(payload);
  }
  if (utf8Bytes(user) > maxUserBytes) {
    const base = JSON.stringify({ ...payload, factLedger: '' });
    const room = Math.max(0, maxUserBytes - utf8Bytes(base));
    payload.factLedger = truncateUtf8(payload.factLedger, room);
    user = JSON.stringify(payload);
  }
  if (utf8Bytes(user) > maxUserBytes) {
    payload.message = truncateUtf8(payload.message, 80);
    user = JSON.stringify(payload);
  }
  if (utf8Bytes(user) > maxUserBytes) {
    user = truncateUtf8(user, maxUserBytes);
  }
  return { system, user };
}

// ---------------------------------------------------------------------------
// Fact inspection and deterministic answers
// ---------------------------------------------------------------------------

type FoundFact = { found: boolean; value: unknown };

function lookupFact(root: unknown, keys: readonly string[], maxDepth = 4): FoundFact {
  const keySet = new Set(keys);
  const queue: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  const seen = new Set<object>();
  while (queue.length > 0) {
    const { value, depth } = queue.shift()!;
    if (!value || typeof value !== 'object') continue;
    if (seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      if (depth < maxDepth) for (const item of value) queue.push({ value: item, depth: depth + 1 });
      continue;
    }
    const record = value as Record<string, unknown>;
    for (const key of keys) {
      if (Object.hasOwn(record, key)) return { found: true, value: record[key] };
    }
    if (depth < maxDepth) {
      for (const [key, child] of Object.entries(record)) {
        if (keySet.has(key)) continue;
        if (child && typeof child === 'object') queue.push({ value: child, depth: depth + 1 });
      }
    }
  }
  return { found: false, value: undefined };
}

function isTruthyActive(value: unknown): boolean {
  if (value === false || value === null || value === undefined) return false;
  if (value === true) return true;
  if (typeof value === 'string') return value.trim().length > 0 && !/^(?:none|null|idle|false)$/i.test(value.trim());
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (record.running === false) return false;
    if (record.status && /^(?:idle|completed|failed|cancelled|done)$/i.test(String(record.status))) return false;
    return Object.keys(record).length > 0;
  }
  return Boolean(value);
}

export type SocialFactSignals = {
  hasActiveAction: boolean;
  isFollowing: boolean;
  hasCompletionEvidence: boolean;
  factText: string;
  numbers: Set<string>;
};

function extractFactSignals(factLedger: unknown): SocialFactSignals {
  const text = factText(factLedger);
  let hasActiveAction = false;
  for (const keys of [
    ['activeAction', 'currentAction', 'runningAction', 'runningSkill', 'pendingBatch'],
  ]) {
    const found = lookupFact(factLedger, keys);
    if (found.found && isTruthyActive(found.value)) hasActiveAction = true;
  }
  const followFound = lookupFact(factLedger, ['following', 'isFollowing', 'follow']);
  const isFollowing = followFound.found && isTruthyActive(followFound.value);
  if (isFollowing && /follow|跟随/i.test(text)) hasActiveAction = true;

  let hasCompletionEvidence = false;
  for (const key of ['completed', 'completedAt', 'succeeded', 'success', 'verified', 'receipts', 'receipt', 'lastReceipt', 'delivered']) {
    const found = lookupFact(factLedger, [key]);
    if (found.found && isTruthyActive(found.value)) {
      hasCompletionEvidence = true;
      break;
    }
  }
  if (!hasCompletionEvidence) {
    hasCompletionEvidence = /"(?:verdict|status)"\s*:\s*"(?:met|succeeded|success|ok|done|completed)"/i.test(text);
  }
  const numbers = new Set(text.match(/\d+/g) ?? []);
  return { hasActiveAction, isFollowing, hasCompletionEvidence, factText: text, numbers };
}

const ACTIVE_CLAIM_RE = /(?:正在|我在|我正)(?:跟(?:着|随)|挖|砍|采集|收集|做|合成|建|造|盖|找|探索|烧|炼|整理|存|取|前往|过去|种)/u;
const COMPLETION_CLAIM_RE = /(?:(?:已经|已)(?:做好|完成|放好|放下|放进|存好|存进|交付|给到|拿到|建好|盖好|挖到|砍到|烧好|炼好|修好|送到|捡到|拿到)|(?:做好了|完成了|放好了|存好了|交付了|建好了|盖好了|挖到了|砍到了|烧好了|炼好了|送到了|捡到了)(?:[。！!.\s]|$))/u;
const NEARBY_CLAIM_RE = /(?:就在你(?:旁边|身边|附近)|已经到你(?:身边|旁边|附近)|我(?:已经)?到了)/u;

/**
 * Lightweight speech gate for the social stream. Returns false when the reply
 * claims actions/completions/counts that the supplied fact ledger cannot back.
 */
export function verifySocialReplyAgainstFacts(reply: string, factLedger: unknown): boolean {
  const normalized = reply.trim();
  if (!normalized) return false;
  const signals = extractFactSignals(factLedger);

  if (ACTIVE_CLAIM_RE.test(normalized) && !signals.hasActiveAction) return false;
  if (COMPLETION_CLAIM_RE.test(normalized) && !signals.hasCompletionEvidence) return false;
  if (NEARBY_CLAIM_RE.test(normalized) && !/near|distance|旁边|身边|附近|position|到达/i.test(signals.factText)) return false;

  for (const match of normalized.matchAll(/(\d+)\s*(?:个|根|块|把|只|条|份|组|颗|格)/gu)) {
    const number = match[1]!;
    if (!signals.numbers.has(number)) return false;
  }
  return true;
}

function cleanItemName(name: unknown): string {
  if (typeof name !== 'string') return '';
  const trimmed = name.trim().toLowerCase();
  return trimmed.replace(/^minecraft:/, '');
}

function inventoryFromFacts(factLedger: unknown): Array<{ name: string; count: number }> {
  const found = lookupFact(factLedger, ['inventory', 'inventoryCounts', 'items']);
  if (!found.found) return [];
  const value = found.value;
  const counts = new Map<string, number>();
  const add = (name: unknown, count: unknown) => {
    const item = cleanItemName(name);
    const n = Number(count ?? 1);
    if (!item || !Number.isFinite(n) || n <= 0) return;
    counts.set(item, (counts.get(item) ?? 0) + Math.trunc(n));
  };
  if (Array.isArray(value)) {
    for (const raw of value) {
      if (!raw || typeof raw !== 'object') continue;
      const record = raw as Record<string, unknown>;
      add(record.name ?? record.item ?? record.itemName, record.count);
    }
  } else if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.items)) return inventoryFromFacts({ inventory: record.items });
    for (const [name, count] of Object.entries(record)) add(name, count);
  }
  return [...counts.entries()].map(([name, count]) => ({ name, count })).slice(0, 10);
}

function activeActionText(factLedger: unknown): string | undefined {
  const found = lookupFact(factLedger, ['activeAction', 'currentAction', 'runningSkill', 'pendingBatch']);
  if (!found.found || !isTruthyActive(found.value)) return undefined;
  const value = found.value;
  if (typeof value === 'string') return value.trim().slice(0, 80);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const name = record.skill ?? record.id ?? record.name ?? record.action ?? record.purpose;
    const target = record.activeTarget as { operation?: unknown } | undefined;
    if (!name && typeof target?.operation === 'string') return target.operation;
    if (typeof name === 'string' && name.trim()) return name.trim().slice(0, 80);
    if (Array.isArray(record.operations) && record.operations.length > 0) {
      const ops = record.operations
        .map(op => typeof op === 'string' ? op : (op && typeof op === 'object' ? (op as Record<string, unknown>).type : undefined))
        .filter((op): op is string => typeof op === 'string')
        .slice(0, 4);
      if (ops.length > 0) return ops.join(',');
    }
    if (typeof record.status === 'string') return record.status;
  }
  return '当前动作';
}

function pointFromFacts(factLedger: unknown): { x: number; y: number; z: number } | undefined {
  const found = lookupFact(factLedger, ['position', 'botPosition', 'coordinates', 'pos']);
  if (!found.found || !found.value || typeof found.value !== 'object') return undefined;
  const record = found.value as Record<string, unknown>;
  const x = Number(record.x), y = Number(record.y), z = Number(record.z);
  if (![x, y, z].every(Number.isFinite)) return undefined;
  return { x: Math.trunc(x), y: Math.trunc(y), z: Math.trunc(z) };
}

function healthFromFacts(factLedger: unknown): { health?: number; food?: number } {
  const healthFound = lookupFact(factLedger, ['health', 'hp']);
  const foodFound = lookupFact(factLedger, ['food', 'hunger', 'foodLevel']);
  const health = healthFound.found ? Number(healthFound.value) : NaN;
  const food = foodFound.found ? Number(foodFound.value) : NaN;
  return {
    ...(Number.isFinite(health) ? { health: Math.round(health * 10) / 10 } : {}),
    ...(Number.isFinite(food) ? { food: Math.round(food * 10) / 10 } : {}),
  };
}

function memoryFromFacts(factLedger: unknown): string | undefined {
  const found = lookupFact(factLedger, ['memory', 'memories', 'landmarks', 'companionMemory']);
  if (!found.found || !found.value) return undefined;
  const value = found.value;
  if (typeof value === 'string') return value.trim().slice(0, 120) || undefined;
  if (Array.isArray(value)) {
    const names = value
      .map(item => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const record = item as Record<string, unknown>;
          const name = record.name ?? record.title ?? record.situation ?? record.summary;
          const pos = record.position && typeof record.position === 'object'
            ? record.position as Record<string, unknown> : undefined;
          if (typeof name === 'string') {
            return pos && [pos.x, pos.y, pos.z].every(v => Number.isFinite(Number(v)))
              ? `${name}(${Math.trunc(Number(pos.x))},${Math.trunc(Number(pos.y))},${Math.trunc(Number(pos.z))})`
              : name;
          }
        }
        return undefined;
      })
      .filter((name): name is string => Boolean(name))
      .slice(0, 4);
    return names.length ? names.join('、') : undefined;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['landmarks', 'preferences', 'lessons', 'episodes']) {
      const nested = record[key];
      if (Array.isArray(nested) && nested.length > 0) {
        const text = memoryFromFacts({ [key]: nested });
        if (text) return text;
      }
    }
  }
  return undefined;
}

const NATURAL_ITEM_NAMES: Record<string, string> = {
  oak_log: '橡木原木', spruce_log: '云杉原木', birch_log: '白桦原木', jungle_log: '丛林原木',
  acacia_log: '金合欢原木', dark_oak_log: '深色橡木原木', mangrove_log: '红树原木', cherry_log: '樱花原木',
  oak_planks: '橡木木板', spruce_planks: '云杉木板', birch_planks: '白桦木板', jungle_planks: '丛林木板',
  stick: '木棍', crafting_table: '工作台', furnace: '熔炉', chest: '箱子', torch: '火把',
  cobblestone: '圆石', stone: '石头', dirt: '泥土', sand: '沙子', gravel: '沙砾',
  coal: '煤炭', charcoal: '木炭', raw_iron: '粗铁', iron_ingot: '铁锭', gold_ingot: '金锭', diamond: '钻石',
  bread: '面包', apple: '苹果', sweet_berries: '甜浆果', glow_berries: '发光浆果', carrot: '胡萝卜',
  potato: '马铃薯', baked_potato: '烤马铃薯', cooked_beef: '牛排', beef: '生牛肉',
  cooked_porkchop: '熟猪排', porkchop: '生猪排', cooked_chicken: '熟鸡肉', chicken: '生鸡肉',
  cooked_mutton: '熟羊肉', mutton: '生羊肉', melon_slice: '西瓜片', wheat: '小麦',
  wooden_pickaxe: '木镐', stone_pickaxe: '石镐', iron_pickaxe: '铁镐', diamond_pickaxe: '钻石镐',
  wooden_axe: '木斧', stone_axe: '石斧', iron_axe: '铁斧', wooden_sword: '木剑', stone_sword: '石剑', iron_sword: '铁剑',
  wooden_shovel: '木锹', stone_shovel: '石锹', shield: '盾牌', bucket: '铁桶', water_bucket: '水桶',
};

function isNaturalPersona(persona: SocialResponderDeps['persona']): boolean {
  if (!persona || typeof persona !== 'object') return false;
  return (persona as Record<string, unknown>).dialogueMode === 'natural';
}

export function localizeItemName(
  name: string,
  tagRegistry?: Pick<TagRegistry, 'getDisplayName'>,
): string {
  const fromTag = tagRegistry?.getDisplayName('item', name);
  if (fromTag) return fromTag;
  const short = name.replace(/^minecraft:/, '');
  return NATURAL_ITEM_NAMES[short] ?? name;
}

function formatSocialItem(name: string, natural: boolean): string {
  if (!natural) return name;
  return NATURAL_ITEM_NAMES[name.replace(/^minecraft:/, '')] ?? '其他物品';
}

function voice(persona: SocialResponderDeps['persona']) {
  const p = typeof persona === 'object' ? persona : undefined;
  const address = typeof p?.playerAddress === 'string' ? p.playerAddress.trim() : undefined;
  const knight = p?.preset === 'knight' || address === '阁下';
  const jarvis = p?.preset === 'jarvis' || address === '先生';
  const title = address ?? (knight ? '阁下' : jarvis ? '先生' : '');
  const choose = (casual: string, formal: string, noble: string, shy: string, lively = casual, calm = casual) =>
    knight ? noble : jarvis ? formal : p?.preset === 'tsundere' ? shy
      : p?.preset === 'energetic' ? lively : p?.preset === 'chill' ? calm : casual;
  const lead = (title ? title + '，' : '') + choose('', '', '', '哼，', '嘿，', '嗯，');
  return { lead, choose };
}

export function formatSteeringAck(mode: SteeringMode, constraintText: string, persona?: SocialResponderDeps['persona']) {
  const turn = mode === 'retarget';
  if (!isNaturalPersona(persona)) return turn ? '收到，调整目标。' : '收到，我会注意。';
  const { lead, choose } = voice(persona);
  return lead + (turn
    ? choose('好，我换个方向。', '明白，我这就调整方向。', '遵命，我这就转向。', '知道啦，我这就换。', '好嘞，马上调整！', '行，咱换个方向。')
    : choose(/小心/.test(constraintText) ? '好，我会小心的。' : '好，我记着呢。', '明白，我会注意照办。', '遵命，我会留意。', '知道啦，我会注意的。', '好嘞，记住啦！', '行，我留意着。'));
}

function deterministicReply(
  category: SocialCategory, factLedger: unknown, message?: string, persona?: SocialResponderDeps['persona'],
  tagRegistry: Pick<TagRegistry, 'getDisplayName'> = DEFAULT_TAG_REGISTRY,
): string | undefined {
  const encouragement = message && /^加油[！!。]*$/u.test(message.trim());
  const natural = isNaturalPersona(persona);
  const { lead, choose } = voice(persona);
  const combined = category === 'inventory_query' && message && STATUS_QUERY_RE.test(message);
  const body = (key: SocialCategory): string => {
    switch (key) {
      case 'greeting':
        return natural ? choose('我在呢！', '您好，我在听。', '我在，随时听候差遣。', '我在呢，叫我干嘛？') : '你好呀，我在呢。';
      case 'thanks':
        return natural ? choose('别客气！', '您客气了。', '能帮上忙是我的荣幸。', '顺手而已啦。') : '不客气，有事随时说。';
      case 'chitchat':
        if (!natural) return encouragement ? '收到，我会加油的！' : '嗯，我在听，你说。';
        return encouragement
          ? choose('我会加油的！', '多谢鼓励，我会尽力。', '定当尽力！', '我当然会加油啦！')
          : choose('我在听呢。', '您说，我在听。', '请讲，我在听。', '你说嘛，我听着呢。');
      case 'status_query': {
        const active = activeActionText(factLedger);
        const follow = lookupFact(factLedger, ['following', 'isFollowing']);
        if (natural && (active === 'follow_player_for' || isTruthyActive(follow.value))) {
          return choose('我正跟着你呢。', '我正在跟着您。', '我正随行左右。', '我这不正跟着你嘛。');
        }
        if (active === 'follow_player_for') return '我正在跟着你呢。';
        if (active === 'build_blueprint') return '我正在按蓝图施工。';
        if (active && (natural || lookupFact(factLedger, ['running']).value === true)) {
          const actions: Record<string, string> = {
            navigate: '赶路', dig: '挖方块', place: '放方块', approach_player: '往你那儿走',
            gather_wood: '砍树', mine_blocks: '挖方块', collect_items: '捡东西', craft_item: '合成物品',
            combat_engage: '战斗', fetch_items: '取材料', store_items: '存东西', explore_for_resource: '找资源',
          };
          return actions[active] ? '我正在' + actions[active] + '。' : '我还在忙手头的活儿。';
        }
        if (active) return `我现在正在执行 ${active}。`;
        if (follow.found && isTruthyActive(follow.value)) return '我现在正在跟着你。';
        return natural ? choose('我这会儿正好有空。', '我在等您吩咐。', '我在静候差遣。', '我这会儿倒是有空。') : '我现在没在忙，等你安排。';
      }
      case 'inventory_query': {
        const inventory = inventoryFromFacts(factLedger);
        const known = lookupFact(factLedger, ['inventory', 'inventoryCounts', 'items']);
        if (!known.found) return natural ? '我还没看清包里有什么。' : '我这边暂时没有确切的背包数据。';
        if (inventory.length === 0) return '背包目前是空的。';
        const summary = inventory.slice(0, 6).map(item => `${tagRegistry.getDisplayName('item', item.name) ?? formatSocialItem(item.name, natural)}×${item.count}`).join('、');
        return (natural ? choose('背包里有', '背包里目前有', '背包里有', '包里有') : '背包里有：') + summary + '。';
      }
      case 'position_query': {
        const position = pointFromFacts(factLedger);
        return position ? `我在 (${position.x}, ${position.y}, ${position.z})。` : natural ? '我还没弄清自己的位置。' : '我这边暂时没有确切坐标。';
      }
      case 'health_query': {
        const { health, food } = healthFromFacts(factLedger);
        if (health === undefined && food === undefined) return natural ? '我还不清楚现在的体力。' : '我这边暂时没有确切的血量和饱食度数据。';
        const parts: string[] = [];
        if (health !== undefined) parts.push(`血量 ${health}/20`);
        if (food !== undefined) parts.push(`饱食度 ${food}/20`);
        return `我现在${parts.join('，')}。`;
      }
      case 'memory_query': {
        const memory = memoryFromFacts(factLedger);
        if (!natural) return memory ? '我记得：' + memory + '。' : '我这边暂时没有相关记忆。';
        const recalled = memory?.replace(/(?:minecraft:)?[a-z]+(?:_[a-z0-9]+)+/g, id => formatSocialItem(id, true));
        return recalled ? '我记得' + recalled + '。' : choose('这事我还真没印象。', '这件事我暂时想不起来了。', '此事我未曾听闻。', '我可不记得这事。');
      }
    }
  };
  return (natural ? lead : '') + (combined ? body('status_query') : '') + body(category);
}

/** Deterministic fact-grounded fallback reply used when social LLM fails or is rejected. */
export function deterministicSocialReply(
  category: SocialCategory,
  factLedger: unknown,
  messageText?: string,
  persona?: SocialResponderDeps['persona'],
  tagRegistry?: TagRegistry,
): string {
  return deterministicReply(category, factLedger, messageText, persona, tagRegistry) ?? '嗯，我在听，你说。';
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, controller: AbortController, external?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      controller.abort(external?.reason);
      finish(() => reject(new Error('SOCIAL_ABORTED')));
    };
    const timer = setTimeout(() => {
      controller.abort(new Error('SOCIAL_TIMEOUT'));
      finish(() => reject(new Error('SOCIAL_TIMEOUT')));
    }, timeoutMs);
    if (external?.aborted) {
      onAbort();
      return;
    }
    external?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => finish(() => resolve(value)),
      error => finish(() => reject(error)),
    );
  });
}

function cleanLlmReply(raw: string, maxChars: number): string {
  let text = raw.trim();
  text = text.replace(/^```(?:json|text)?\s*/iu, '').replace(/\s*```$/u, '').trim();
  text = text.replace(/^["'“”](.*)["'“”]$/su, '$1').trim();
  text = text.replace(/\s+/gu, ' ');
  const chars = [...text];
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : text;
}

/**
 * Read-only social responder. It never imports or calls any game action,
 * scheduler, controller or AgentLoop code; it only calls one optional LLM and
 * returns a short reply for ChatTransport.
 */
export class SocialResponder {
  constructor(private readonly defaults: SocialResponderDeps = {}) {}

  async respond(
    input: SocialTurnInput | SocialMessageInput,
    overrides: SocialResponderDeps = {},
  ): Promise<SocialResponseResult> {
    const isTurn = typeof input === 'object' && input !== null && (
      'message' in input
      || 'messageText' in input
      || 'factLedger' in input
      || 'fastLlm' in input
      || 'primaryLlm' in input
      || 'persona' in input
      || 'recentChat' in input
      || 'memory' in input
      || 'awaitingPlayerReply' in input
      || 'isFollowing' in input
      || 'signal' in input
      || 'timeoutMs' in input
    );
    const turn: Partial<SocialTurnInput> = isTurn ? input as SocialTurnInput : {};
    const turnMessage = (turn as Record<string, unknown>).message;
    const turnText = (turn as Record<string, unknown>).text;
    const messageInput: SocialMessageInput = isTurn
      ? (turnMessage !== undefined
        ? turnMessage as SocialMessageInput
        : turn.messageText !== undefined
          ? turn.messageText
          : typeof turnText === 'string' ? turnText : '')
      : input as SocialMessageInput;
    const deps: SocialResponderDeps = { ...this.defaults, ...turn, ...overrides };
    const { text, player: messagePlayer } = messageTextAndPlayer(messageInput);
    const messageMeta = typeof messageInput === 'object' && messageInput !== null ? messageInput : undefined;
    const resolvedPlayer = messagePlayer ?? messageMeta?.player ?? turn.player;
    const classification = turn.classification ?? classifyPlayerMessageFast({
      messageText: text,
      ...(resolvedPlayer ? { player: resolvedPlayer } : {}),
      ...(turn.hasActiveGoal !== undefined ? { hasActiveGoal: turn.hasActiveGoal } : {}),
      ...(turn.activeGoalObjective !== undefined ? { activeGoalObjective: turn.activeGoalObjective } : {}),
      ...(turn.isFollowing !== undefined ? { isFollowing: turn.isFollowing } : {}),
      ...(turn.isRunningAction !== undefined ? { isRunningAction: turn.isRunningAction } : {}),
      ...(turn.awaitingPlayerReply !== undefined ? { awaitingPlayerReply: turn.awaitingPlayerReply } : {}),
    });

    if (classification.kind !== 'social_reply') {
      return { handled: false, reason: 'EXECUTIVE_INTENT', classification };
    }
    if (deps.signal?.aborted) {
      return { handled: false, reason: 'SOCIAL_ABORTED', classification };
    }

    const persona = deps.persona;
    const factLedger = classification.category === 'memory_query' && deps.memory
      ? { memory: deps.memory } : deps.factLedger ?? {};
    const prompt = buildSocialPrompt({
      persona,
      factLedger,
      memory: deps.memory,
      recentChat: deps.recentChat,
      messageText: text,
      player: resolvedPlayer,
    });
    const promptBytes = { system: utf8Bytes(prompt.system), user: utf8Bytes(prompt.user) };
    const client = deps.fastLlm ?? deps.primaryLlm;

    if (!client || (classification.category === 'inventory_query' && deps.tagRegistry && inventoryFromFacts(factLedger).some(i => i.name.includes(':')))) {
      const fallback = deterministicReply(classification.category, factLedger, text, persona, deps.tagRegistry);
      return fallback
        ? { handled: true, reply: fallback, text: fallback, source: 'deterministic', classification, promptBytes }
        : { handled: false, reason: 'NO_SOCIAL_LLM', classification };
    }

    const controller = new AbortController();
    const timeoutMs = deps.timeoutMs ?? DEFAULT_SOCIAL_TIMEOUT_MS;
    let raw: string;
    try {
      raw = await raceWithTimeout(client.complete({
        system: prompt.system,
        user: prompt.user,
        temperature: 0.5,
        maxTokens: 160,
        signal: controller.signal,
      }), timeoutMs, controller, deps.signal);
    } catch (error) {
      if (deps.signal?.aborted) return { handled: false, reason: 'SOCIAL_ABORTED', classification };
      const fallback = deterministicReply(classification.category, factLedger, text, persona, deps.tagRegistry);
      if (fallback) {
        return { handled: true, reply: fallback, text: fallback, source: 'deterministic', classification, promptBytes };
      }
      return {
        handled: false,
        reason: error instanceof Error && error.message === 'SOCIAL_TIMEOUT' ? 'SOCIAL_TIMEOUT' : 'SOCIAL_LLM_ERROR',
        classification,
      };
    }

    if (deps.signal?.aborted) return { handled: false, reason: 'SOCIAL_ABORTED', classification };

    const reply = cleanLlmReply(raw, deps.maxReplyChars ?? 240);
    if (!reply) {
      const fallback = deterministicReply(classification.category, factLedger, text, persona, deps.tagRegistry);
      return fallback
        ? { handled: true, reply: fallback, text: fallback, source: 'deterministic', classification, promptBytes }
        : { handled: false, reason: 'EMPTY_SOCIAL_REPLY', classification };
    }
    if (!verifySocialReplyAgainstFacts(reply, factLedger)) {
      return { handled: false, reason: 'SOCIAL_FACT_ALIGNMENT_REJECTED', classification };
    }
    return { handled: true, reply, text: reply, source: 'llm', classification, promptBytes };
  }
}

/** Convenience function for callers that invoke the social stream once. */
export function respondToSocialMessage(input: SocialTurnInput): Promise<SocialResponseResult> {
  return new SocialResponder().respond(input);
}
