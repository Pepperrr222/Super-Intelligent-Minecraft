export type LivingMood = 'relaxed' | 'cheerful' | 'focused' | 'cautious' | 'annoyed' | 'bored';
export type LivingActivity =
  | 'hanging_out'
  | 'wandering'
  | 'tending_self'
  | 'watching_player'
  | 'helping_player'
  | 'resting';

export type LivingMoment = {
  at: number;
  text: string;
};

export type LivingInnerState = {
  mood: LivingMood;
  activity: LivingActivity;
  recentMoments: LivingMoment[];
  lastProactiveChatAt?: number;
  lastSelfActivityAt?: number;
  lastPlayerInteractionAt?: number;
};

export type LivingEvent =
  | { type: 'craft'; item?: string; count?: number; at?: number }
  | { type: 'smelt'; item?: string; count?: number; at?: number }
  | { type: 'deliver'; item?: string; count?: number; player?: string; at?: number }
  | { type: 'death'; at?: number }
  | { type: 'hurt'; health?: number; at?: number }
  | { type: 'chat'; player?: string; at?: number }
  | { type: 'idle'; at?: number }
  | { type: 'dusk'; at?: number }
  | { type: 'rain'; at?: number }
  | { type: 'food_full'; at?: number }
  | { type: 'self_eat'; item?: string; at?: number }
  | { type: 'wander' | 'coactivity' | 'player_drifted'; at?: number }
  | { type: 'proactive_chat'; at?: number }
  | { type: 'helping' | 'task_completed'; at?: number }
  | { type: 'survival_reflex' | 'failure'; reason?: string; at?: number };

export const MAX_LIVING_MOMENTS = 5;
export const LIVING_STATE_MAX_BYTES = 400;

export function createInitialInnerState(): LivingInnerState {
  return { mood: 'relaxed', activity: 'hanging_out', recentMoments: [] };
}

function momentText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().slice(0, 80);
}

export function recordLivingMoment(
  state: LivingInnerState,
  text: string,
  mood?: LivingMood,
  now: number = Date.now(),
): LivingInnerState {
  const clean = momentText(text);
  const recentMoments = clean
    ? [...state.recentMoments, { at: now, text: clean }].slice(-MAX_LIVING_MOMENTS)
    : [...state.recentMoments].slice(-MAX_LIVING_MOMENTS);
  return {
    ...state,
    ...(mood ? { mood } : {}),
    recentMoments,
  };
}

/**
 * Pure state transition driven only by real program events.
 * Unrecognised events leave the state untouched (a defensive copy is still returned).
 */
export function updateInnerStateFromEvent(
  state: LivingInnerState,
  event: LivingEvent,
  now: number = Date.now(),
): LivingInnerState {
  const at = typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : now;
  const base: LivingInnerState = { ...state, recentMoments: [...state.recentMoments].slice(-MAX_LIVING_MOMENTS) };
  const apply = (next: Partial<LivingInnerState>, moment?: string, mood?: LivingMood): LivingInnerState => {
    const merged: LivingInnerState = { ...base, ...next };
    return moment ? recordLivingMoment(merged, moment, mood, at) : mood ? { ...merged, mood } : merged;
  };
  switch (event.type) {
    case 'craft': {
      const item = event.item ? ` ${event.item}` : '';
      const count = event.count && event.count > 1 ? `×${event.count}` : '';
      return apply({ mood: 'cheerful', activity: 'helping_player' }, `刚做好了${item}${count}`.trim(), 'cheerful');
    }
    case 'smelt': {
      const item = event.item ? ` ${event.item}` : '';
      const count = event.count && event.count > 1 ? `×${event.count}` : '';
      return apply({ mood: 'cheerful', activity: 'helping_player' }, `刚烤好了${item}${count}`.trim(), 'cheerful');
    }
    case 'deliver': {
      const item = event.item ? ` ${event.item}` : '';
      const count = event.count && event.count > 1 ? `×${event.count}` : '';
      const to = event.player ? `给 ${event.player} ` : '';
      return apply({ mood: 'cheerful', activity: 'helping_player' }, `刚把${item}${count}放到${to}脚边`.trim(), 'cheerful');
    }
    case 'death':
      return apply({ mood: 'cautious', activity: 'resting' }, '刚才倒下了，得缓一缓', 'cautious');
    case 'hurt':
      return apply(
        { mood: 'cautious', activity: 'tending_self' },
        typeof event.health === 'number' ? `刚才挨了一下，血量只剩 ${event.health}` : '刚才挨了一下，有点疼',
        'cautious',
      );
    case 'chat':
      return apply(
        { mood: 'relaxed', activity: 'watching_player', lastPlayerInteractionAt: at },
        `和${event.player ?? '玩家'}聊了几句`,
        'relaxed',
      );
    case 'idle':
      return apply({ mood: 'bored', activity: 'wandering' }, '闲着待了一会儿', 'bored');
    case 'dusk':
      return apply({ mood: 'relaxed', activity: 'hanging_out' }, '天色渐暗', 'relaxed');
    case 'rain':
      return apply({ mood: 'relaxed', activity: 'hanging_out' }, '外头下起雨了', 'relaxed');
    case 'food_full':
      return apply({ mood: 'annoyed', activity: 'tending_self' }, '吃饱了，实在塞不下', 'annoyed');
    case 'self_eat':
      return apply(
        { mood: 'cheerful', activity: 'tending_self', lastSelfActivityAt: at },
        event.item ? `自己吃了点 ${event.item}` : '自己吃了点东西',
        'cheerful',
      );
    case 'wander':
      return apply({ mood: 'relaxed', activity: 'wandering', lastSelfActivityAt: at }, '自己溜达了一圈', 'relaxed');
    case 'coactivity':
      return apply({ mood: 'relaxed', activity: 'watching_player' }, '凑近看了看你在忙什么', 'relaxed');
    case 'player_drifted':
      return apply({ mood: 'focused', activity: 'wandering', lastSelfActivityAt: at }, '跟过去和你待一块儿', 'focused');
    case 'proactive_chat':
      return apply({ mood: 'cheerful', activity: 'watching_player', lastProactiveChatAt: at }, undefined, 'cheerful');
    case 'helping':
      return apply({ mood: 'focused', activity: 'helping_player' }, undefined, 'focused');
    case 'task_completed':
      return apply({ mood: 'cheerful', activity: 'hanging_out' }, '帮上忙了，心里挺舒坦', 'cheerful');
    case 'survival_reflex':
      return apply({ mood: 'cautious', activity: 'tending_self' }, '刚才遇到危险，先护住自己', 'cautious');
    case 'failure':
      return apply({ mood: 'annoyed', activity: 'hanging_out' }, '刚才那步没弄成，有点卡壳', 'annoyed');
    default:
      return base;
  }
}

function trimUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, 'utf8') > maxBytes) break;
    out += ch;
  }
  return out;
}

/**
 * Compact projection for the LLM decision context. Always serialises to <= 400 UTF-8 bytes.
 */
export function projectLivingState(state: LivingInnerState, now: number = Date.now()): Record<string, unknown> {
  const moments = state.recentMoments.slice(-MAX_LIVING_MOMENTS).map(m => ({
    ago: Math.max(0, Math.floor((now - m.at) / 1000)),
    text: trimUtf8(m.text, 36),
  }));
  const view: Record<string, any> = {
    mood: state.mood,
    activity: state.activity,
    recentMoments: moments,
  };
  while (Buffer.byteLength(JSON.stringify(view), 'utf8') > LIVING_STATE_MAX_BYTES) {
    const list = view.recentMoments as Array<{ ago: number; text: string }>;
    if (!list.length) {
      view.recentMoments = [];
      view.mood = view.mood ?? 'relaxed';
      view.activity = view.activity ?? 'hanging_out';
      break;
    }
    const longest = list.reduce((best, item, index) =>
      item.text.length > list[best]!.text.length ? index : best, 0);
    const target = list[longest]!;
    if (target.text.length > 2) {
      const next = trimUtf8(target.text, Math.max(3, Buffer.byteLength(target.text, 'utf8') - 6));
      target.text = next.length < target.text.length ? next : target.text.slice(0, -1);
    } else {
      list.splice(0, 1);
    }
  }
  return view;
}
