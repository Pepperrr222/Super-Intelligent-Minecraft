import { boundedComplete, type LlmClient } from '../llm.js';
import type { CompanionPersona } from '../companion-persona.js';
import { buildFactLedger, verifySpeechAgainstFacts } from '../cognitive/fact-ledger.js';
import {
  createInitialInnerState,
  updateInnerStateFromEvent,
  type LivingEvent,
  type LivingInnerState,
} from './inner-state.js';

export type LivingVec3 = { x: number; y: number; z: number };

export type LivingActionResult = {
  status: string;
  data?: unknown;
  error?: { code?: string; message?: string };
};

export interface LivingActionPort {
  execute(action: unknown, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<LivingActionResult>;
  query?(input: unknown): { status: string; data?: unknown; error?: string } | Promise<{ status: string; data?: unknown; error?: string }>;
  readonly busy?: boolean;
}

export type LivingSnapshotItem = {
  name?: string;
  count?: number;
  food?: boolean;
  foodPoints?: number;
};

export type LivingSnapshotEntity = {
  id?: number;
  username?: string;
  name?: string;
  type?: string;
  position?: LivingVec3;
  health?: number;
};

export type LivingSnapshot = {
  position?: LivingVec3;
  health?: number;
  food?: number;
  dimension?: string;
  inventory?: LivingSnapshotItem[];
  entities?: LivingSnapshotEntity[];
  onGround?: boolean | null;
  inWater?: boolean | null;
  inLava?: boolean | null;
  onFire?: boolean | null;
  feetBlock?: string | null;
  headBlock?: string | null;
  belowBlock?: string | null;
  [key: string]: unknown;
};

export type LivingWorldSample = {
  timeOfDay?: number;
  weather?: string;
};

export type LivingPlayerSample = {
  name: string;
  entityId?: number;
  position: LivingVec3;
  health?: number;
};

export type LivingTrigger =
  | 'dusk_approaching'
  | 'weather_rain'
  | 'player_hurt'
  | 'player_coactivity'
  | 'player_drifted'
  | 'self_eat'
  | 'casual_stroll';

export type LivingCompanionLoopOptions = {
  actions: LivingActionPort;
  /** Optional lightweight snapshot reader; avoids diagnostic query side effects when provided. */
  readSnapshot?: () => LivingSnapshot | undefined | Promise<LivingSnapshot | undefined>;
  botName?: string;
  owners?: readonly string[];
  persona?: CompanionPersona | (() => CompanionPersona);
  say?: (player: string, text: string) => void | Promise<void>;
  getWorld?: () => LivingWorldSample | Promise<LivingWorldSample>;
  getPlayerState?: (name: string) => { position?: LivingVec3; health?: number } | undefined;
  isSafeDestination?: (position: LivingVec3) => boolean | Promise<boolean>;
  livingState?: LivingInnerState;
  onLivingStateChange?: (state: LivingInnerState) => void;
  proactiveLlm?: LlmClient;
  proactiveTimeoutMs?: number;
  isBusy?: () => boolean;
  hasOpenGoal?: () => boolean;
  inSurvivalReflex?: () => boolean;
  isAlive?: () => boolean;
  now?: () => number;
  rng?: () => number;
  tickMs?: number;
  idleStrollMs?: number;
  /** Quiet idle grace period before player_coactivity fires (defaults to 0 for direct tick(), 25s in CompanionRuntime). */
  coactivityIdleMs?: number;
  globalChatIntervalMs?: number;
  eventCooldowns?: Partial<Record<LivingTrigger, number>>;
  enabled?: boolean;
};

const DEFAULT_TICK_MS = 1000;
const DEFAULT_IDLE_STROLL_MS = 45_000;
const DEFAULT_GLOBAL_CHAT_INTERVAL_MS = 60_000;
const DEFAULT_PROACTIVE_TIMEOUT_MS = 5_000;
const DUSK_START = 11800;
const DUSK_END = 13200;
const DUSK_PLAYER_RADIUS = 24;
const RAIN_PLAYER_RADIUS = 24;
const HURT_PLAYER_RADIUS = 16;
const COACTIVITY_PLAYER_RADIUS = 14;
const DRIFT_MIN_DISTANCE = 14;
const DRIFT_MAX_DISTANCE = 32;
const SELF_EAT_FOOD_THRESHOLD = 14;
const STROLL_RADIUS = 8;
const APPROACH_DISTANCE = 5;
const SAFE_MIN_DISTANCE = 4;
const SAFE_MAX_DISTANCE = 6;

const DEFAULT_COOLDOWNS: Record<LivingTrigger, number> = {
  dusk_approaching: 300_000,
  weather_rain: 300_000,
  player_hurt: 180_000,
  player_coactivity: 240_000,
  player_drifted: 180_000,
  self_eat: 180_000,
  casual_stroll: 180_000,
};

const FALLBACK_PERSONA: CompanionPersona = {
  preset: 'default',
  role: '',
  personality: [],
  speakingStyle: '',
  playerAddress: '',
  catchphrases: [],
  dialogueMode: 'natural',
  behaviorStyle: { crouchGreet: false, idlePresence: false, greetChance: 0.5, expressiveEmotes: false },
};

const SYSTEM_TONE_RE = /(?:工单|错误码|错误代码|异常码|系统提示|任务状态|阶段状态)/iu;

function distance(a: LivingVec3, b: LivingVec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function floorPosition(position: LivingVec3): LivingVec3 {
  return { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
}

function isWetWeather(weather: string | undefined): boolean | undefined {
  if (weather === undefined) return undefined;
  const normalized = weather.trim().toLowerCase();
  if (!normalized) return undefined;
  return ['rain', 'raining', 'thunder', 'thunderstorm', 'storm'].includes(normalized);
}

function isOperationSucceeded(result: LivingActionResult | undefined): boolean {
  return result?.status === 'succeeded' || result?.status === 'ok' || result?.status === 'completed';
}

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join('');
}

function fallbackSpeech(trigger: LivingTrigger, persona: CompanionPersona, player: string): string {
  const preset = persona.preset ?? 'default';
  const address = persona.playerAddress?.trim();
  const lead = address && (preset === 'jarvis' || preset === 'knight') ? `${address}，` : '';
  switch (trigger) {
    case 'dusk_approaching':
      if (preset === 'jarvis') return '先生，天色渐暗，建议找个安全的地方落脚。';
      if (preset === 'knight') return `${lead}天快黑了，先找个稳妥处歇脚吧。`;
      if (preset === 'chill') return '天暗下来了，慢慢找个地方歇会吧。';
      if (preset === 'energetic') return '天要黑啦，赶紧找个亮堂地方！';
      if (preset === 'tsundere') return '天都黑了，还不快找个地方歇着。';
      if (preset === 'buddy') return '天快黑了啊，咱找个地方歇脚还是点个火？';
      return '天快黑了，差不多该找个地方歇脚啦。';
    case 'weather_rain':
      if (preset === 'jarvis') return '先生，外面下雨了，记得先避一避。';
      if (preset === 'knight') return `${lead}下雨了，先找个屋檐躲一躲吧。`;
      if (preset === 'chill') return '下雨了，正好歇会儿听听雨声。';
      if (preset === 'energetic') return '下雨啦，快点找个地方避一避！';
      if (preset === 'tsundere') return '下雨了，别傻站着淋雨。';
      if (preset === 'buddy') return '下雨了哎，要不要先找个屋檐躲躲？';
      return '下雨了，要不要先找个屋檐躲一会儿？';
    case 'player_hurt':
      if (preset === 'jarvis') return '先生，看您血线掉得有点快，先退一步吃点东西吧。';
      if (preset === 'knight') return `${lead}你受伤了，先退到安全处缓一缓。`;
      if (preset === 'chill') return '你掉血了，先退后一点吃点东西吧。';
      if (preset === 'energetic') return '你掉血啦！先退一步吃点东西回回血！';
      if (preset === 'tsundere') return '喂，血掉那么快，先吃点东西行不行。';
      if (preset === 'buddy') return '血掉得有点快啊，先退一步吃点东西？';
      return '你血掉得有点快，先退一步吃点东西吧。';
    case 'player_coactivity':
      if (preset === 'jarvis') return '先生，您在忙什么？我在旁边看着。';
      if (preset === 'knight') return `${lead}你在忙啥？我过来看看。`;
      if (preset === 'chill') return '你忙你的，我搁旁边待会儿。';
      if (preset === 'energetic') return '在忙啥呢？我也来瞅瞅！';
      if (preset === 'tsundere') return '你忙什么呢，我随便看看。';
      if (preset === 'buddy') return '忙啥呢？我搁旁边看看。';
      return '你这忙啥呢？我搁旁边看看。';
    case 'player_drifted':
      if (preset === 'jarvis') return '先生，您走远了，我这就跟过去。';
      if (preset === 'knight') return `${lead}你走远了，我跟上来。`;
      if (preset === 'chill') return '你走远啦，我慢慢跟上来。';
      if (preset === 'energetic') return '等等我！我这就过来！';
      if (preset === 'tsundere') return '走那么远也不说一声，我过来了。';
      if (preset === 'buddy') return '跑那么远也不喊我，我过来啦。';
      return '跑那么远也不喊我一声，我过来啦。';
    case 'casual_stroll':
      if (preset === 'jarvis') return '先生，我在附近转转，有事随时叫我。';
      if (preset === 'knight') return `${lead}我在附近走走，有事喊我。`;
      if (preset === 'chill') return '我就在附近溜达溜达。';
      if (preset === 'energetic') return '我出去转一圈，马上回来！';
      if (preset === 'tsundere') return '闲着也是闲着，我随便转转。';
      if (preset === 'buddy') return '我就在附近转转，有事喊我。';
      return '我就在附近转转，有事喊我。';
    case 'self_eat':
      if (preset === 'jarvis') return '先生，我稍微吃点东西垫垫肚子。';
      if (preset === 'knight') return `${lead}我先吃点东西补充体力。`;
      if (preset === 'buddy') return '有点饿，我先垫两口。';
      return '有点饿，我先垫两口。';
  }
}

function eventDescription(trigger: LivingTrigger, player: LivingPlayerSample | undefined, botPos: LivingVec3 | undefined): string {
  const dist = player && botPos ? distance(player.position, botPos).toFixed(1) : undefined;
  const near = dist ? `，玩家 ${player!.name} 在约 ${dist} 格内` : '';
  const health = player?.health !== undefined ? `，玩家血量 ${player.health}` : '';
  switch (trigger) {
    case 'dusk_approaching': return `太阳快落山了，天色进入黄昏${near}${health}`;
    case 'weather_rain': return `天气刚从晴转雨/雷暴${near}${health}`;
    case 'player_hurt': return `玩家 ${player?.name ?? ''} 刚掉了不少血或血量偏低${near}${health}`;
    case 'player_coactivity': return `空闲时看到玩家 ${player?.name ?? ''} 在附近活动${near}${health}`;
    case 'player_drifted': return `玩家 ${player?.name ?? ''} 走出了较远距离${near}${health}`;
    case 'self_eat': return '自己有点饿了，正准备吃点东西';
    case 'casual_stroll': return '闲着有一会儿了，想在附近安全的地方散散步';
  }
}

/**
 * Autonomous living loop for one companion.
 * Every world write goes through the shared MinecraftActions / ActionExecutor lease;
 * the loop never touches raw bot controls and aborts its own pending work on yield().
 */
export class LivingCompanionLoop {
  private readonly living: LivingInnerState;
  private readonly cooldowns: Record<LivingTrigger, number>;
  private readonly tickMs: number;
  private readonly idleStrollMs: number;
  private readonly coactivityIdleMs: number;
  private readonly globalChatIntervalMs: number;
  private readonly proactiveTimeoutMs: number;
  private readonly nowFn: () => number;
  private readonly rngFn: () => number;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private enabled: boolean;
  private inFlight = false;
  private generation = 0;
  private currentAbort?: AbortController;
  private lastTimeOfDay?: number;
  private lastWet?: boolean;
  private lastChatAt: number;
  private lastActivityAt: number;
  private readonly lastEventAt = new Map<LivingTrigger, number>();
  private lastPlayerHealth = new Map<string, number>();

  constructor(private readonly options: LivingCompanionLoopOptions) {
    this.living = options.livingState ?? createInitialInnerState();
    this.enabled = options.enabled !== false;
    this.cooldowns = { ...DEFAULT_COOLDOWNS, ...(options.eventCooldowns ?? {}) };
    this.tickMs = Math.max(20, options.tickMs ?? DEFAULT_TICK_MS);
    this.idleStrollMs = Math.max(0, options.idleStrollMs ?? DEFAULT_IDLE_STROLL_MS);
    this.coactivityIdleMs = Math.max(0, options.coactivityIdleMs ?? 0);
    this.globalChatIntervalMs = Math.max(0, options.globalChatIntervalMs ?? DEFAULT_GLOBAL_CHAT_INTERVAL_MS);
    this.proactiveTimeoutMs = Math.max(1, options.proactiveTimeoutMs ?? DEFAULT_PROACTIVE_TIMEOUT_MS);
    this.nowFn = options.now ?? (() => Date.now());
    this.rngFn = options.rng ?? Math.random;
    const now = this.nowFn();
    this.lastActivityAt = now;
    this.lastChatAt = options.livingState?.lastProactiveChatAt ?? -Infinity;
  }

  get livingState(): LivingInnerState { return this.living; }

  get isEnabled(): boolean { return this.enabled; }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) this.yield();
  }

  start(): () => void {
    if (this.timer) return () => this.stop();
    this.stopped = false;
    this.lastActivityAt = this.nowFn();
    this.timer = setInterval(() => { void this.tick(); }, this.tickMs);
    this.timer.unref?.();
    return () => this.stop();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.stopped = true;
    this.abortInFlight();
  }

  /** Immediately cancel in-progress autonomous work and yield control to the caller. */
  yield(): void {
    this.generation++;
    this.abortInFlight();
    const now = this.nowFn();
    this.lastActivityAt = now;
    const prev = this.living.lastPlayerInteractionAt;
    this.living.lastPlayerInteractionAt = typeof prev === 'number' ? Math.max(prev, now) : now;
  }

  private abortInFlight(): void {
    const controller = this.currentAbort;
    this.currentAbort = undefined;
    if (controller && !controller.signal.aborted) controller.abort(new Error('LIVING_YIELD'));
  }

  private gateOpen(): boolean {
    if (this.stopped || !this.enabled) return false;
    if (this.isBusy()) return false;
    if (this.hasOpenGoal()) return false;
    if (this.inSurvivalReflex()) return false;
    if (!this.isAlive()) return false;
    return true;
  }

  private isBusy(): boolean {
    return this.options.isBusy ? this.options.isBusy() : Boolean(this.options.actions.busy);
  }

  private hasOpenGoal(): boolean {
    return this.options.hasOpenGoal?.() ?? false;
  }

  private inSurvivalReflex(): boolean {
    return this.options.inSurvivalReflex?.() ?? false;
  }

  private isAlive(): boolean {
    return this.options.isAlive?.() ?? true;
  }

  private allowed(gen: number, signal: AbortSignal): boolean {
    return gen === this.generation && !signal.aborted && this.gateOpen();
  }

  private persona(): CompanionPersona {
    const source = this.options.persona;
    if (typeof source === 'function') return source() ?? FALLBACK_PERSONA;
    return source ?? FALLBACK_PERSONA;
  }

  private authorized(name: string): boolean {
    const owners = this.options.owners;
    if (!owners?.length) return true;
    const key = name.toLowerCase();
    return owners.some(owner => owner.toLowerCase() === key);
  }

  private applyLivingEvent(event: LivingEvent, now: number): void {
    const next = updateInnerStateFromEvent(this.living, event, now);
    Object.assign(this.living, next);
    this.options.onLivingStateChange?.(this.living);
  }

  private triggerReady(trigger: LivingTrigger, now: number): boolean {
    const last = this.lastEventAt.get(trigger);
    if (last === undefined) return true;
    return now - last >= this.cooldowns[trigger];
  }

  private markTrigger(trigger: LivingTrigger, now: number): void {
    this.lastEventAt.set(trigger, now);
  }

  private canChat(now: number): boolean {
    return now - this.lastChatAt >= this.globalChatIntervalMs;
  }

  private async readSnapshot(): Promise<LivingSnapshot | undefined> {
    try {
      if (this.options.readSnapshot) {
        const snapshot = await Promise.resolve(this.options.readSnapshot());
        return snapshot && typeof snapshot === 'object' ? snapshot : undefined;
      }
      const query = this.options.actions.query;
      if (!query) return undefined;
      const result = await Promise.resolve(query({ type: 'snapshot', radius: 32 }));
      if (!result || result.status !== 'succeeded' || !result.data || typeof result.data !== 'object') return undefined;
      return result.data as LivingSnapshot;
    } catch {
      return undefined;
    }
  }

  private async readWorld(): Promise<LivingWorldSample | undefined> {
    if (!this.options.getWorld) return undefined;
    try {
      return await Promise.resolve(this.options.getWorld());
    } catch {
      return undefined;
    }
  }

  private collectPlayers(snapshot: LivingSnapshot): LivingPlayerSample[] {
    const players = new Map<string, LivingPlayerSample>();
    const botPos = snapshot.position;
    for (const entity of snapshot.entities ?? []) {
      const name = entity.username ?? (entity.type === 'player' ? entity.name : undefined);
      if (!name || typeof name !== 'string') continue;
      if (this.options.botName && name.toLowerCase() === this.options.botName.toLowerCase()) continue;
      if (!this.authorized(name)) continue;
      const details = this.options.getPlayerState?.(name);
      const position = details?.position ?? entity.position;
      if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y) || !Number.isFinite(position.z)) continue;
      const health = details?.health ?? entity.health;
      players.set(name.toLowerCase(), {
        name,
        ...(typeof entity.id === 'number' ? { entityId: entity.id } : {}),
        position,
        ...(typeof health === 'number' && Number.isFinite(health) ? { health } : {}),
      });
    }
    // Owners can still be observed via the direct detail source when entity observations are sparse.
    if (this.options.owners?.length && this.options.getPlayerState) {
      for (const owner of this.options.owners) {
        const key = owner.toLowerCase();
        if (players.has(key)) continue;
        if (this.options.botName && key === this.options.botName.toLowerCase()) continue;
        const details = this.options.getPlayerState(owner);
        if (!details?.position) continue;
        players.set(key, {
          name: owner,
          position: details.position,
          ...(typeof details.health === 'number' && Number.isFinite(details.health) ? { health: details.health } : {}),
        });
      }
    }
    return [...players.values()].sort((a, b) => {
      if (!botPos) return a.name.localeCompare(b.name);
      return distance(a.position, botPos) - distance(b.position, botPos);
    });
  }

  private updatePlayerHealth(players: LivingPlayerSample[]): Set<string> {
    const hurt = new Set<string>();
    const seen = new Set<string>();
    for (const player of players) {
      const key = player.name.toLowerCase();
      seen.add(key);
      if (typeof player.health !== 'number' || !Number.isFinite(player.health) || player.health <= 0) continue;
      const prev = this.lastPlayerHealth.get(key);
      const dropped = prev !== undefined && prev - player.health >= 4;
      const becameLow = (prev === undefined && player.health <= 8) || (prev !== undefined && prev > 8 && player.health <= 8);
      this.lastPlayerHealth.set(key, player.health);
      if (dropped || becameLow) hurt.add(key);
    }
    for (const key of this.lastPlayerHealth.keys()) {
      if (!seen.has(key)) this.lastPlayerHealth.delete(key);
    }
    return hurt;
  }

  private consumeDusk(world: LivingWorldSample | undefined): boolean {
    const time = world?.timeOfDay;
    if (typeof time !== 'number' || !Number.isFinite(time)) return false;
    const inDusk = time >= DUSK_START && time <= DUSK_END;
    const prev = this.lastTimeOfDay;
    this.lastTimeOfDay = time;
    if (typeof prev !== 'number' || !Number.isFinite(prev)) return false;
    const wasDusk = prev >= DUSK_START && prev <= DUSK_END;
    return !wasDusk && inDusk;
  }

  private consumeRain(world: LivingWorldSample | undefined): boolean {
    const wet = isWetWeather(world?.weather);
    if (wet === undefined) return false;
    const prev = this.lastWet;
    this.lastWet = wet;
    return prev === false && wet === true;
  }

  private async executeAction(
    action: unknown,
    timeoutMs: number,
    gen: number,
    signal: AbortSignal,
  ): Promise<LivingActionResult | undefined> {
    if (!this.allowed(gen, signal)) return undefined;
    try {
      return await this.options.actions.execute(action, { signal, timeoutMs });
    } catch {
      return undefined;
    }
  }

  private async isSafeDestination(position: LivingVec3): Promise<boolean> {
    if (!this.options.isSafeDestination) return true;
    try {
      return await Promise.resolve(this.options.isSafeDestination(floorPosition(position)));
    } catch {
      return false;
    }
  }

  private async findSafeApproachTarget(anchor: LivingVec3, from: LivingVec3): Promise<LivingVec3 | undefined> {
    const dx = from.x - anchor.x;
    const dz = from.z - anchor.z;
    const baseAngle = Math.hypot(dx, dz) > 1e-3 ? Math.atan2(dz, dx) : this.rngFn() * Math.PI * 2;
    const offsets = [0, 0.7, -0.7, 1.4, -1.4, Math.PI];
    for (const offset of offsets) {
      const angle = baseAngle + offset;
      const candidate = floorPosition({
        x: anchor.x + Math.cos(angle) * APPROACH_DISTANCE,
        y: anchor.y,
        z: anchor.z + Math.sin(angle) * APPROACH_DISTANCE,
      });
      if (await this.isSafeDestination(candidate)) return candidate;
    }
    return undefined;
  }

  private async findStrollTarget(anchor: LivingVec3, current: LivingVec3): Promise<LivingVec3 | undefined> {
    const attempts = 10;
    for (let i = 0; i < attempts; i++) {
      const angle = this.rngFn() * Math.PI * 2;
      const radius = 3 + this.rngFn() * (STROLL_RADIUS - 3);
      const candidate = floorPosition({
        x: anchor.x + Math.cos(angle) * radius,
        y: anchor.y,
        z: anchor.z + Math.sin(angle) * radius,
      });
      if (distance(candidate, current) < 2) continue;
      if (await this.isSafeDestination(candidate)) return candidate;
    }
    return undefined;
  }

  private findFood(snapshot: LivingSnapshot): LivingSnapshotItem | undefined {
    const inventory = snapshot.inventory ?? [];
    let best: LivingSnapshotItem | undefined;
    let bestPoints = -1;
    for (const item of inventory) {
      if (!item || typeof item.name !== 'string' || !item.name) continue;
      if (!(typeof item.count !== 'number' && item.count !== undefined) && item.count !== undefined && item.count <= 0) continue;
      const edible = item.food === true || (typeof item.foodPoints === 'number' && item.foodPoints > 0);
      if (!edible) continue;
      const points = typeof item.foodPoints === 'number' ? item.foodPoints : 1;
      if (points > bestPoints) {
        best = item;
        bestPoints = points;
      }
    }
    return best;
  }

  private async speak(
    trigger: LivingTrigger,
    player: LivingPlayerSample,
    snapshot: LivingSnapshot,
    botPos: LivingVec3 | undefined,
    world: LivingWorldSample | undefined,
    now: number,
    gen: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!this.allowed(gen, signal) || !this.canChat(now)) return false;
    const persona = this.persona();
    const fallback = fallbackSpeech(trigger, persona, player.name);
    let text = fallback;
    const client = this.options.proactiveLlm;
    if (client) {
      const candidate = await this.generateProactiveSpeech(client, trigger, persona, player, snapshot, botPos, world, signal);
      if (candidate) text = candidate;
    }
    if (!this.allowed(gen, signal)) return false;
    if (!this.options.say) return false;
    try {
      await Promise.resolve(this.options.say(player.name, text));
    } catch {
      return false;
    }
    this.lastChatAt = now;
    this.lastActivityAt = now;
    this.applyLivingEvent({ type: 'proactive_chat', at: now }, now);
    return true;
  }

  private async generateProactiveSpeech(
    client: LlmClient,
    trigger: LivingTrigger,
    persona: CompanionPersona,
    player: LivingPlayerSample,
    snapshot: LivingSnapshot,
    botPos: LivingVec3 | undefined,
    world: LivingWorldSample | undefined,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    try {
      const ledger = buildFactLedger({
        snapshot: {
          ...(snapshot.position ? { position: floorPosition(snapshot.position) } : {}),
          ...(typeof snapshot.dimension === 'string' ? { dimension: snapshot.dimension } : {}),
          ...(typeof snapshot.health === 'number' ? { health: snapshot.health } : {}),
          ...(typeof snapshot.food === 'number' ? { food: snapshot.food } : {}),
          inventory: (snapshot.inventory ?? []) as unknown as Array<{ name?: string; count?: number }>,
          entities: (snapshot.entities ?? []) as unknown as Array<{ username?: string; position?: LivingVec3 }>,
        },
      });
      const system = [
        `你是 Minecraft 联机伙伴「${persona.name ?? '伙伴'}」，身份：${persona.role}`,
        persona.speakingStyle ? `说话风格：${persona.speakingStyle}` : '',
        '现在根据真实发生的事件主动开口说一句自然中文口语，最多 50 字，只输出这一句话。',
        '不要提工单、任务阶段、系统、错误码或模型；不要声称完成了制作/交付/放置；不要声称玩家已经拾取；不要承诺接下来马上做什么。',
      ].filter(Boolean).join('\n');
      const facts = [
        `事件：${eventDescription(trigger, player, botPos)}`,
        `自身：血量 ${snapshot.health ?? '未知'}，饱食度 ${snapshot.food ?? '未知'}`,
        world?.timeOfDay !== undefined ? `时间：${world.timeOfDay}` : '',
        world?.weather ? `天气：${world.weather}` : '',
      ].filter(Boolean).join('；');
      const raw = await boundedComplete(client, {
        system,
        user: `已知事实：${facts}\n请只说一句符合人设、符合事实的话，不超过 50 字。`,
        temperature: 0.8,
        maxTokens: 80,
        signal,
      }, this.proactiveTimeoutMs);
      const clean = this.sanitizeProactiveSpeech(raw);
      if (!clean) return undefined;
      const check = verifySpeechAgainstFacts(clean, ledger, { narration: true, player: player.name });
      if (!check.ok) return undefined;
      return clean;
    } catch {
      return undefined;
    }
  }

  private sanitizeProactiveSpeech(raw: string): string | undefined {
    const firstLine = raw.split(/\r?\n/u).map(line => line.trim()).find(Boolean) ?? '';
    let clean = firstLine
      .replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/gu, '')
      .replace(/^[`*_~#>]+\s*/u, '')
      .replace(/\s+/gu, ' ')
      .trim();
    clean = truncateChars(clean, 50);
    if (!clean) return undefined;
    if (SYSTEM_TONE_RE.test(clean)) return undefined;
    return clean;
  }

  private async handleSelfEat(
    snapshot: LivingSnapshot,
    now: number,
    gen: number,
    signal: AbortSignal,
  ): Promise<void> {
    const food = snapshot.food;
    if (typeof food !== 'number' || food > SELF_EAT_FOOD_THRESHOLD) return;
    if (!this.triggerReady('self_eat', now)) return;
    const item = this.findFood(snapshot);
    if (!item?.name) return;
    this.markTrigger('self_eat', now);
    this.lastActivityAt = now;
    const equipped = await this.executeAction(
      { type: 'operate', operation: { type: 'equip', item: item.name, destination: 'hand' } },
      3_000,
      gen,
      signal,
    );
    if (!this.allowed(gen, signal)) return;
    if (!isOperationSucceeded(equipped)) return;
    const consumed = await this.executeAction(
      { type: 'operate', operation: { type: 'consume' } },
      6_000,
      gen,
      signal,
    );
    if (!this.allowed(gen, signal)) return;
    if (isOperationSucceeded(consumed)) {
      this.applyLivingEvent({ type: 'self_eat', item: item.name, at: now }, now);
    } else if (consumed?.error?.code === 'FOOD_FULL' || /FOOD_FULL|饱食度.*满|food is full/iu.test(consumed?.error?.message ?? '')) {
      this.applyLivingEvent({ type: 'food_full', at: now }, now);
    }
  }

  private async handlePlayerHurt(
    hurtPlayers: Set<string>,
    players: LivingPlayerSample[],
    botPos: LivingVec3 | undefined,
    snapshot: LivingSnapshot,
    world: LivingWorldSample | undefined,
    now: number,
    gen: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!this.triggerReady('player_hurt', now)) return false;
    const player = players.find(p =>
      hurtPlayers.has(p.name.toLowerCase())
      && (!botPos || distance(p.position, botPos) <= HURT_PLAYER_RADIUS));
    if (!player) return false;
    if (!this.canChat(now)) return false;
    const spoke = await this.speak('player_hurt', player, snapshot, botPos, world, now, gen, signal);
    if (spoke) this.markTrigger('player_hurt', now);
    return spoke;
  }

  private async handlePlayerDrifted(
    player: LivingPlayerSample,
    snapshot: LivingSnapshot,
    botPos: LivingVec3 | undefined,
    world: LivingWorldSample | undefined,
    now: number,
    gen: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!this.triggerReady('player_drifted', now)) return false;
    if (!botPos) return false;
    const target = await this.findSafeApproachTarget(player.position, botPos);
    if (!target || !this.allowed(gen, signal)) return false;
    this.markTrigger('player_drifted', now);
    this.lastActivityAt = now;
    const result = await this.executeAction(
      { type: 'navigate', position: floorPosition(target), range: 1 },
      10_000,
      gen,
      signal,
    );
    if (!this.allowed(gen, signal)) return true;
    if (!isOperationSucceeded(result)) return false;
    this.applyLivingEvent({ type: 'player_drifted', at: now }, now);
    await this.speak('player_drifted', player, snapshot, botPos, world, now, gen, signal);
    return true;
  }

  private async handleAmbientTalk(
    trigger: 'dusk_approaching' | 'weather_rain',
    player: LivingPlayerSample,
    snapshot: LivingSnapshot,
    botPos: LivingVec3 | undefined,
    world: LivingWorldSample | undefined,
    now: number,
    gen: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!this.triggerReady(trigger, now)) return false;
    if (!this.canChat(now)) return false;
    const spoke = await this.speak(trigger, player, snapshot, botPos, world, now, gen, signal);
    if (!spoke) return false;
    this.markTrigger(trigger, now);
    if (trigger === 'dusk_approaching') this.applyLivingEvent({ type: 'dusk', at: now }, now);
    else this.applyLivingEvent({ type: 'rain', at: now }, now);
    return true;
  }

  private async handleCoactivity(
    player: LivingPlayerSample,
    snapshot: LivingSnapshot,
    botPos: LivingVec3 | undefined,
    world: LivingWorldSample | undefined,
    now: number,
    gen: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (now - this.lastActivityAt < this.coactivityIdleMs) return false;
    if (!this.triggerReady('player_coactivity', now)) return false;
    if (!botPos) return false;
    const dist = distance(player.position, botPos);
    if (dist > COACTIVITY_PLAYER_RADIUS) return false;
    this.markTrigger('player_coactivity', now);
    this.lastActivityAt = now;
    if (dist > SAFE_MAX_DISTANCE) {
      const target = await this.findSafeApproachTarget(player.position, botPos);
      if (!target || !this.allowed(gen, signal)) return true;
      const moved = await this.executeAction(
        { type: 'navigate', position: floorPosition(target), range: 1 },
        8_000,
        gen,
        signal,
      );
      if (!this.allowed(gen, signal)) return true;
      if (!isOperationSucceeded(moved)) return false;
      this.applyLivingEvent({ type: 'coactivity', at: now }, now);
    } else {
      this.applyLivingEvent({ type: 'coactivity', at: now }, now);
    }
    if (this.allowed(gen, signal) && typeof player.entityId === 'number') {
      await this.executeAction(
        { type: 'look_at_entity', entityId: player.entityId, part: 'head' },
        800,
        gen,
        signal,
      );
    }
    if (this.allowed(gen, signal)) {
      await this.speak('player_coactivity', player, snapshot, botPos, world, now, gen, signal);
    }
    return true;
  }

  private async handleCasualStroll(
    snapshot: LivingSnapshot,
    botPos: LivingVec3 | undefined,
    players: LivingPlayerSample[],
    now: number,
    gen: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!botPos) return false;
    if (now - this.lastActivityAt < this.idleStrollMs) return false;
    if (!this.triggerReady('casual_stroll', now)) return false;
    if (snapshot.inLava === true || snapshot.onFire === true || (typeof snapshot.health === 'number' && snapshot.health <= 6)) return false;
    const nearest = players[0];
    const anchor = nearest && distance(nearest.position, botPos) <= 16 ? nearest.position : botPos;
    const target = await this.findStrollTarget(anchor, botPos);
    if (!target || !this.allowed(gen, signal)) return false;
    this.markTrigger('casual_stroll', now);
    this.lastActivityAt = now;
    const result = await this.executeAction(
      { type: 'navigate', position: floorPosition(target), range: 1 },
      7_000,
      gen,
      signal,
    );
    if (!this.allowed(gen, signal)) return true;
    if (!isOperationSucceeded(result)) return false;
    this.applyLivingEvent({ type: 'wander', at: now }, now);
    return true;
  }

  async tick(): Promise<void> {
    if (this.inFlight || this.stopped) return;
    if (!this.gateOpen()) return;
    this.inFlight = true;
    const gen = this.generation;
    const controller = new AbortController();
    this.currentAbort = controller;
    const signal = controller.signal;
    try {
      const snapshot = await this.readSnapshot();
      if (!snapshot || !this.allowed(gen, signal)) return;
      if (typeof snapshot.health === 'number' && snapshot.health <= 0) return;
      const world = await this.readWorld();
      if (!this.allowed(gen, signal)) return;
      const now = this.nowFn();
      const botPos = snapshot.position;
      const players = this.collectPlayers(snapshot);
      const hurtPlayers = this.updatePlayerHealth(players);
      const nearest = players[0];
      const nearestDistance = nearest && botPos ? distance(nearest.position, botPos) : undefined;
      const duskEntered = this.consumeDusk(world);
      const rainStarted = this.consumeRain(world);

      // 1. Bodily need: eat autonomously when hungry.
      if (typeof snapshot.food === 'number' && snapshot.food <= SELF_EAT_FOOD_THRESHOLD && this.triggerReady('self_eat', now)) {
        await this.handleSelfEat(snapshot, now, gen, signal);
        return;
      }

      // 2. Care for an authorized player who is hurt nearby.
      if (nearest && nearestDistance !== undefined && nearestDistance <= HURT_PLAYER_RADIUS && hurtPlayers.size > 0) {
        if (await this.handlePlayerHurt(hurtPlayers, players, botPos, snapshot, world, now, gen, signal)) return;
      }

      // 3. Follow a player who drifted away without an active goal.
      if (nearest && nearestDistance !== undefined
        && nearestDistance > DRIFT_MIN_DISTANCE && nearestDistance <= DRIFT_MAX_DISTANCE) {
        if (await this.handlePlayerDrifted(nearest, snapshot, botPos, world, now, gen, signal)) return;
      }

      // 4. Ambient world events: dusk and rain, only when the player is nearby.
      const nearbyForWorld = nearest && nearestDistance !== undefined && nearestDistance <= Math.max(DUSK_PLAYER_RADIUS, RAIN_PLAYER_RADIUS);
      if (nearbyForWorld && duskEntered) {
        if (await this.handleAmbientTalk('dusk_approaching', nearest!, snapshot, botPos, world, now, gen, signal)) return;
      }
      if (nearbyForWorld && rainStarted) {
        if (await this.handleAmbientTalk('weather_rain', nearest!, snapshot, botPos, world, now, gen, signal)) return;
      }

      // 5. Gentle coactivity: drift closer when idle near a player and glance over.
      if (nearest && nearestDistance !== undefined && nearestDistance <= COACTIVITY_PLAYER_RADIUS) {
        if (await this.handleCoactivity(nearest, snapshot, botPos, world, now, gen, signal)) return;
      }

      // 6. Casual short stroll after a quiet idle period.
      if (await this.handleCasualStroll(snapshot, botPos, players, now, gen, signal)) return;
    } finally {
      if (this.currentAbort === controller) this.currentAbort = undefined;
      this.inFlight = false;
    }
  }
}

export const DEFAULT_LIVING_COOLDOWNS = DEFAULT_COOLDOWNS;
export const LIVING_TRIGGER_COOLDOWN_RANGE = { min: 180_000, max: 300_000 } as const;
export const LIVING_SAFE_DISTANCE = { min: SAFE_MIN_DISTANCE, max: SAFE_MAX_DISTANCE } as const;
