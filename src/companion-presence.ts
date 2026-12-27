import type { Bot } from 'mineflayer';
import { Vec3 } from 'vec3';
import { entityLookTarget } from './entity-look.js';
import { isHostileEntity } from './observation.js';
import { isDangerBlockName } from './navigation/profiles.js';
import { SkillRunError, type SkillContext } from './skill-runtime.js';

export type CompanionBehaviorStyle = {
  crouchGreet?: boolean;
  idlePresence?: boolean;
  greetChance?: number;
  expressiveEmotes?: boolean;
};

export type CompanionPresenceOptions = {
  isBusy: () => boolean;
  canAct?: () => boolean;
  behaviorStyle?: CompanionBehaviorStyle;
  tickMs?: number;
  /** Optional override for idle micro-action minimum interval (defaults to 2500ms). */
  idleMinMs?: number;
  /** Optional override for idle micro-action maximum interval (defaults to 6500ms). */
  idleMaxMs?: number;
};

export type ArrivalGreetingOptions = {
  /** Stable player key for anti-spam cooldown (falls back to playerRef). */
  playerKey?: string;
  /** Number of friendly crouches to perform (defaults to 2). */
  crouches?: number;
  /** Duration of each crouch press in ms (defaults to 130). */
  crouchMs?: number;
  /** Pause between crouches in ms (defaults to 100). */
  pauseMs?: number;
  /** Minimum interval between crouch greetings for the same player (defaults to 12000ms). */
  cooldownMs?: number;
  /** Set false to disable arrival greeting. */
  enabled?: boolean;
  /** Whether to look at the player's head before crouching (defaults to true). */
  lookFirst?: boolean;
};

const UNSAFE_ENVIRONMENT_BLOCKS = new Set([
  'water', 'flowing_water', 'bubble_column',
  'lava', 'flowing_lava', 'fire', 'soul_fire',
  'campfire', 'soul_campfire', 'magma_block',
  'powder_snow', 'sweet_berry_bush', 'cactus', 'wither_rose',
]);

const CROUCH_WINDOW_MS = 2500;
const CROUCH_GREET_COOLDOWN_MS = 8000;
const DEFAULT_ARRIVAL_COOLDOWN_MS = 12_000;
const DEFAULT_IDLE_MIN_MS = 2500;
const DEFAULT_IDLE_MAX_MS = 6500;
const DEFAULT_TICK_MS = 150;

const arrivalGreetTimestamps = new Map<string, number>();

export function resetArrivalGreetingCooldowns(): void {
  arrivalGreetTimestamps.clear();
}

export function shortestAngleDelta(from: number, to: number): number {
  let delta = (to - from) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  return delta;
}

export function clampPitch(pitch: number): number {
  if (!Number.isFinite(pitch)) return 0;
  return Math.max(-Math.PI / 2, Math.min(Math.PI / 2, pitch));
}

export function botEyeHeight(bot: Bot): number {
  const ent = bot.entity as (Bot['entity'] & { eyeHeight?: number }) | undefined;
  if (typeof ent?.eyeHeight === 'number' && Number.isFinite(ent.eyeHeight) && ent.eyeHeight > 0) {
    return ent.eyeHeight;
  }
  if (typeof ent?.height === 'number' && Number.isFinite(ent.height) && ent.height > 0 && ent.height <= 1.75) {
    return ent.height;
  }
  return 1.62;
}

export function computeLookAngles(
  bot: Bot,
  target: { x: number; y: number; z: number },
): { yaw: number; pitch: number } | null {
  const pos = bot.entity?.position;
  if (!pos || ![pos.x, pos.y, pos.z, target.x, target.y, target.z].every(Number.isFinite)) {
    return null;
  }
  const dx = target.x - pos.x;
  const dy = target.y - (pos.y + botEyeHeight(bot));
  const dz = target.z - pos.z;
  const horiz = Math.hypot(dx, dz);
  if (horiz < 1e-6 && Math.abs(dy) < 1e-6) {
    return {
      yaw: typeof bot.entity.yaw === 'number' && Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0,
      pitch: typeof bot.entity.pitch === 'number' && Number.isFinite(bot.entity.pitch) ? bot.entity.pitch : 0,
    };
  }
  return {
    yaw: Math.atan2(-dx, -dz),
    pitch: clampPitch(Math.atan2(dy, Math.max(1e-6, horiz))),
  };
}

export function resolveEntityHeadAngles(
  bot: Bot,
  entity: NonNullable<Bot['entity']>,
): { yaw: number; pitch: number; targetPosition: Vec3 } | null {
  if (!entity?.position) return null;
  let targetPosition: Vec3;
  try {
    targetPosition = entityLookTarget(bot, entity, 'head').position;
  } catch {
    const pos = entity.position;
    if (![pos.x, pos.y, pos.z].every(Number.isFinite)) return null;
    const isPlayer = entity.type === 'player' || entity.name === 'player' || Boolean(entity.username);
    const fallbackOffset = isPlayer ? 1.62 : (typeof entity.height === 'number' && entity.height > 0 ? entity.height * 0.85 : 1.0);
    targetPosition = new Vec3(pos.x, pos.y + fallbackOffset, pos.z);
  }
  const angles = computeLookAngles(bot, targetPosition);
  if (!angles) return null;
  return { ...angles, targetPosition };
}

export function isEntityCrouching(bot: Bot, entity: Bot['entity'] | null | undefined): boolean {
  if (!entity) return false;
  const runtime = entity as Bot['entity'] & { crouching?: boolean };
  const playerData = bot.registry?.entitiesByName?.player as { metadataKeys?: string[] } | undefined;
  const poseIndex = playerData?.metadataKeys?.indexOf('pose') ?? -1;
  const metadata = entity.metadata as Record<number, unknown> | undefined;
  const pose = poseIndex >= 0 ? metadata?.[poseIndex] : undefined;
  if (pose === 5 || pose === 'sneaking' || pose === 'crouching') return true;
  if (pose !== undefined) return false;
  if (runtime.crouching === true) return true;
  if (typeof metadata?.[0] === 'number' && (metadata[0] & 0x02) !== 0) return true;
  return false;
}

export function hasNearbyHostile(bot: Bot, radius = 8): boolean {
  const pos = bot.entity?.position;
  if (!pos) return false;
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity || entity === bot.entity || !isHostileEntity(entity)) continue;
    if (pos.distanceTo(entity.position) <= radius) return true;
  }
  return false;
}

export function isBotEnvironmentSafeForEmote(bot: Bot, hostileRadius = 8): boolean {
  const ent = bot.entity as (Bot['entity'] & {
    onGround?: boolean;
    isInWater?: boolean;
    isInLava?: boolean;
    isInWeb?: boolean;
    onFire?: boolean;
  }) | undefined;
  if (!ent?.position || ent.isValid === false) return false;
  if ((bot as unknown as { isAlive?: boolean }).isAlive === false) return false;
  if (typeof bot.health !== 'number' || !Number.isFinite(bot.health) || bot.health <= 8) return false;
  if (ent.onGround === false) return false;
  if (ent.isInWater || ent.isInLava || ent.isInWeb || ent.onFire) return false;
  if (bot.currentWindow) return false;
  if (typeof bot.blockAt === 'function') {
    const base = ent.position.floored();
    try {
      const feet = bot.blockAt(base, false);
      const head = bot.blockAt(base.offset(0, 1, 0), false);
      const below = bot.blockAt(base.offset(0, -1, 0), false);
      if (feet && UNSAFE_ENVIRONMENT_BLOCKS.has(feet.name)) return false;
      if (head && UNSAFE_ENVIRONMENT_BLOCKS.has(head.name)) return false;
      if (below && (isDangerBlockName(below.name) || UNSAFE_ENVIRONMENT_BLOCKS.has(below.name))) return false;
    } catch {
      return false;
    }
  }
  if (hasNearbyHostile(bot, hostileRadius)) return false;
  return true;
}

function easeInOutQuad(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Smoothly rotates the bot's head from its current orientation to (targetYaw, targetPitch)
 * in 4-6 eased steps (~38ms apart), checking `isCancelled()` before every step.
 */
export async function smoothLook(
  bot: Bot,
  targetYaw: number,
  targetPitch: number,
  isCancelled: () => boolean,
  steps?: number,
  stepDelayMs = 38,
  sleepFn: (ms: number) => Promise<void> = defaultSleep,
): Promise<boolean> {
  if (isCancelled() || typeof bot.look !== 'function' || !bot.entity) return false;
  const startYaw = typeof bot.entity.yaw === 'number' && Number.isFinite(bot.entity.yaw) ? bot.entity.yaw : 0;
  const startPitch = typeof bot.entity.pitch === 'number' && Number.isFinite(bot.entity.pitch) ? bot.entity.pitch : 0;
  const clampedTargetPitch = clampPitch(targetPitch);
  const dYaw = shortestAngleDelta(startYaw, targetYaw);
  const dPitch = clampedTargetPitch - startPitch;
  const angularDist = Math.hypot(dYaw, dPitch);

  const count = steps !== undefined
    ? Math.max(1, Math.min(12, Math.round(steps)))
    : angularDist < 0.35 ? 4 : angularDist < 1.1 ? 5 : 6;

  for (let i = 1; i <= count; i++) {
    if (isCancelled()) return false;
    const progress = easeInOutQuad(i / count);
    const yaw = startYaw + dYaw * progress;
    const pitch = clampPitch(startPitch + dPitch * progress);
    try {
      await bot.look(yaw, pitch, true);
    } catch {
      return false;
    }
    if (isCancelled()) return false;
    if (i < count && stepDelayMs > 0) {
      await sleepFn(stepDelayMs);
    }
  }
  return !isCancelled();
}

type PlayerCrouchRecord = {
  crouching: boolean;
  timestamps: number[];
  lastGreetedAt: number;
};

/**
 * Zero-LLM, instantaneously yieldable idle presence and social gesture controller.
 * Never breaks/places blocks, walks off ledges, opens windows, or consumes items.
 */
export class CompanionPresence {
  private readonly tickMs: number;
  private readonly idleMinMs: number;
  private readonly idleMaxMs: number;
  private generation = 0;
  private started = false;
  private gestureActive = false;
  private holdingSneak = false;
  private holdingJump = false;
  private glanceAbort?: AbortController;
  private nextIdleAt = 0;
  private idleIndex = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private pendingWakeups = new Set<() => void>();
  private crouchRecords = new Map<string, PlayerCrouchRecord>();
  private nearbyPlayers = new Map<string, { lastSeenAt: number; lastGreetedAt: number }>();
  private readonly onTickListener: () => void;
  private readonly onEntityUpdateListener: (entity: Bot['entity']) => void;

  constructor(
    private readonly bot: Bot,
    private readonly options: CompanionPresenceOptions,
  ) {
    this.tickMs = Math.max(20, options.tickMs ?? DEFAULT_TICK_MS);
    this.idleMinMs = Math.max(50, options.idleMinMs ?? DEFAULT_IDLE_MIN_MS);
    this.idleMaxMs = Math.max(this.idleMinMs, options.idleMaxMs ?? DEFAULT_IDLE_MAX_MS);
    this.nextIdleAt = Date.now() + this.randomIdleDelay();
    this.onTickListener = () => this.scanNearbyPlayerCrouches();
    this.onEntityUpdateListener = (entity: Bot['entity']) => {
      if (entity && entity !== this.bot.entity && (entity.type === 'player' || entity.name === 'player' || Boolean(entity.username))) {
        this.inspectPlayerCrouch(entity);
      }
    };
  }

  private randomIdleDelay(): number {
    return this.idleMinMs + Math.random() * (this.idleMaxMs - this.idleMinMs);
  }

  private style(): Required<CompanionBehaviorStyle> {
    return {
      crouchGreet: this.options.behaviorStyle?.crouchGreet ?? true,
      idlePresence: this.options.behaviorStyle?.idlePresence ?? true,
      greetChance: this.options.behaviorStyle?.greetChance ?? 0.65,
      expressiveEmotes: this.options.behaviorStyle?.expressiveEmotes ?? true,
    };
  }

  /** Update idle/greeting behavior preferences live (e.g. after `!人设` changes). */
  setBehaviorStyle(style: CompanionBehaviorStyle): void {
    this.options.behaviorStyle = { ...this.options.behaviorStyle, ...style };
    if (style.idlePresence === false) this.yield();
  }

  private isSafeToAct(): boolean {
    if (this.options.isBusy()) return false;
    if (this.options.canAct && !this.options.canAct()) return false;
    return isBotEnvironmentSafeForEmote(this.bot, 8);
  }

  private isCancelled(gen: number): boolean {
    return gen !== this.generation || this.options.isBusy() || (this.options.canAct ? !this.options.canAct() : false);
  }

  private cancellableSleep(ms: number, gen: number): Promise<boolean> {
    if (this.isCancelled(gen)) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(handle);
        this.pendingWakeups.delete(onYield);
        resolve(ok && !this.isCancelled(gen));
      };
      const onYield = () => finish(false);
      this.pendingWakeups.add(onYield);
      const handle = setTimeout(() => finish(true), ms);
      if (typeof handle === 'object' && handle && 'unref' in handle && typeof handle.unref === 'function') {
        handle.unref();
      }
    });
  }

  private releaseOwnedControlsIfStillCurrent(gen: number): void {
    if (gen !== this.generation) return;
    if (this.holdingSneak) {
      this.holdingSneak = false;
      try {
        this.bot.setControlState?.('sneak', false);
      } catch {
        // ignore mock errors
      }
    }
    if (this.holdingJump) {
      this.holdingJump = false;
      try {
        this.bot.setControlState?.('jump', false);
      } catch {
        // ignore mock errors
      }
    }
  }

  /**
   * Immediately yields control (<1ms) to the primary executor or survival reflex:
   * increments generation, wakes/cancels in-flight micro-actions, and resets sneak/jump.
   */
  yield(): void {
    this.glanceAbort?.abort();
    this.generation++;
    const wakeups = [...this.pendingWakeups];
    this.pendingWakeups.clear();
    for (const wake of wakeups) wake();
    this.holdingSneak = false;
    this.holdingJump = false;
    try {
      this.bot.setControlState?.('sneak', false);
    } catch {
      // ignore
    }
    try {
      this.bot.setControlState?.('jump', false);
    } catch {
      // ignore
    }
  }

  start(): () => void {
    if (this.started) return () => this.stop();
    this.started = true;
    this.nextIdleAt = Date.now() + this.randomIdleDelay();
    this.bot.on?.('physicsTick', this.onTickListener);
    this.bot.on?.('entityUpdate', this.onEntityUpdateListener);
    this.timer = setInterval(() => {
      if (!this.started) return;
      if (this.options.isBusy()) {
        if (this.holdingSneak || this.holdingJump) {
          this.yield();
        }
        return;
      }
      this.scanNearbyPlayerCrouches();
      const style = this.style();
      if (style.idlePresence && !this.gestureActive && Date.now() >= this.nextIdleAt) {
        this.nextIdleAt = Date.now() + this.randomIdleDelay();
        void this.performIdleMicroAction();
      }
    }, this.tickMs);
    if (typeof this.timer === 'object' && this.timer && 'unref' in this.timer && typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
    return () => this.stop();
  }

  stop(): void {
    if (!this.started) {
      this.yield();
      return;
    }
    this.started = false;
    this.yield();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.bot.removeListener?.('physicsTick', this.onTickListener);
    this.bot.removeListener?.('entityUpdate', this.onEntityUpdateListener);
  }

  dispose(): void {
    this.stop();
  }

  /** One short look through the shared executor, only when the loop offers a safe gap. */
  async glanceAtSpeaker(player: string, execute: (id: number, signal: AbortSignal) => Promise<unknown>) {
    const speaker = this.bot.players?.[player]?.entity;
    if (this.options.isBusy() || this.glanceAbort || this.gestureActive || !speaker?.position || speaker.isValid === false
      || !isBotEnvironmentSafeForEmote(this.bot) || this.bot.entity.position.distanceTo(speaker.position) > 8) return;
    const abort = this.glanceAbort = new AbortController();
    try { await execute(speaker.id, abort.signal); }
    finally { this.glanceAbort = undefined; }
  }

  /**
   * Immediately turns smoothly to look at the speaking player's eyes when idle or thinking.
   */
  async onPlayerChat(playerName: string): Promise<boolean> {
    if (!playerName || !this.isSafeToAct()) return false;
    const targetName = playerName.trim().toLowerCase();
    const pos = this.bot.entity?.position;
    if (!pos) return false;
    let speaker: Bot['entity'] | undefined;
    for (const entity of Object.values(this.bot.entities ?? {})) {
      if (!entity || entity === this.bot.entity || entity.isValid === false || !entity.position) continue;
      if (typeof entity.username === 'string' && entity.username.toLowerCase() === targetName) {
        if (pos.distanceTo(entity.position) <= 24) {
          speaker = entity;
          break;
        }
      }
    }
    if (!speaker) return false;
    const angles = resolveEntityHeadAngles(this.bot, speaker);
    if (!angles) return false;

    // Supersede any lower-priority idle gesture cleanly.
    const gen = ++this.generation;
    const wakeups = [...this.pendingWakeups];
    this.pendingWakeups.clear();
    for (const wake of wakeups) wake();
    this.holdingSneak = false;
    this.holdingJump = false;

    this.gestureActive = true;
    try {
      return await smoothLook(
        this.bot,
        angles.yaw,
        angles.pitch,
        () => this.isCancelled(gen),
        5,
        36,
        ms => this.cancellableSleep(ms, gen).then(() => {}),
      );
    } finally {
      this.releaseOwnedControlsIfStillCurrent(gen);
      if (gen === this.generation) this.gestureActive = false;
    }
  }

  /** Scan players within 10 blocks for crouch-toggle etiquette (2+ crouches within 2.5s). */
  scanNearbyPlayerCrouches(): void {
    if (!this.style().crouchGreet) return;
    const pos = this.bot.entity?.position;
    if (!pos) return;
    for (const entity of Object.values(this.bot.entities ?? {})) {
      if (!entity || entity === this.bot.entity || entity.isValid === false || !entity.position) continue;
      const isPlayer = entity.type === 'player' || entity.name === 'player' || Boolean(entity.username);
      if (!isPlayer) continue;
      this.inspectPlayerCrouch(entity);
    }
  }

  private inspectPlayerCrouch(entity: NonNullable<Bot['entity']>): void {
    if (!this.style().crouchGreet) return;
    const pos = this.bot.entity?.position;
    if (!pos || !entity.position || entity.isValid === false) return;
    const key = (entity.username ? entity.username.toLowerCase() : `id:${entity.id}`);
    const dist = pos.distanceTo(entity.position);
    if (dist > 10) {
      const existing = this.crouchRecords.get(key);
      if (existing) existing.crouching = false;
      return;
    }
    const now = Date.now();
    const isCrouching = isEntityCrouching(this.bot, entity);
    let record = this.crouchRecords.get(key);
    if (!record) {
      record = { crouching: isCrouching, timestamps: isCrouching ? [now] : [], lastGreetedAt: -Infinity };
      this.crouchRecords.set(key, record);
      return;
    }
    const risingEdge = !record.crouching && isCrouching;
    record.crouching = isCrouching;
    if (!risingEdge) return;

    record.timestamps = record.timestamps.filter(ts => now - ts <= CROUCH_WINDOW_MS);
    record.timestamps.push(now);

    if (record.timestamps.length >= 2 && now - record.lastGreetedAt >= CROUCH_GREET_COOLDOWN_MS && this.isSafeToAct()) {
      record.timestamps = [];
      record.lastGreetedAt = now;
      void this.performCrouchBack(entity);
    }
  }

  private async performCrouchBack(player: NonNullable<Bot['entity']>): Promise<boolean> {
    if (!this.isSafeToAct()) return false;
    const angles = resolveEntityHeadAngles(this.bot, player);
    const gen = ++this.generation;
    const wakeups = [...this.pendingWakeups];
    this.pendingWakeups.clear();
    for (const wake of wakeups) wake();
    this.holdingSneak = false;
    this.holdingJump = false;

    this.gestureActive = true;
    try {
      if (angles) {
        const looked = await smoothLook(
          this.bot,
          angles.yaw,
          angles.pitch,
          () => this.isCancelled(gen),
          4,
          36,
          ms => this.cancellableSleep(ms, gen).then(() => {}),
        );
        if (!looked || this.isCancelled(gen)) return false;
      }

      const crouches = Math.random() < 0.35 ? 3 : 2;
      for (let i = 0; i < crouches; i++) {
        if (this.isCancelled(gen) || !this.isSafeToAct()) return false;
        this.holdingSneak = true;
        this.bot.setControlState?.('sneak', true);
        const kept = await this.cancellableSleep(130, gen);
        if (gen !== this.generation) return false;
        this.holdingSneak = false;
        this.bot.setControlState?.('sneak', false);
        if (!kept || this.isCancelled(gen)) return false;
        if (i < crouches - 1) {
          const paused = await this.cancellableSleep(110, gen);
          if (!paused || this.isCancelled(gen)) return false;
        }
      }

      if (this.style().expressiveEmotes && Math.random() < 0.4 && !this.isCancelled(gen) && this.isSafeToAct()) {
        try {
          (this.bot as unknown as { swingArm?: (hand?: 'right' | 'left') => void }).swingArm?.('right');
        } catch {
          // ignore
        }
      }
      return true;
    } finally {
      this.releaseOwnedControlsIfStillCurrent(gen);
      if (gen === this.generation) this.gestureActive = false;
    }
  }

  private isSafeToHop(): boolean {
    const ent = this.bot.entity as (Bot['entity'] & { onGround?: boolean }) | undefined;
    if (!ent?.position || ent.onGround === false || typeof this.bot.blockAt !== 'function') return false;
    const base = ent.position.floored();
    const floorChecks: ReadonlyArray<readonly [number, number]> = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]];
    for (const [dx, dz] of floorChecks) {
      try {
        const floor = this.bot.blockAt(new Vec3(base.x + dx, base.y - 1, base.z + dz), false);
        if (!floor || floor.boundingBox !== 'block' || isDangerBlockName(floor.name) || UNSAFE_ENVIRONMENT_BLOCKS.has(floor.name)) {
          return false;
        }
        const side = this.bot.blockAt(new Vec3(base.x + dx, base.y, base.z + dz), false);
        if (side && (isDangerBlockName(side.name) || UNSAFE_ENVIRONMENT_BLOCKS.has(side.name))) {
          return false;
        }
      } catch {
        return false;
      }
    }
    try {
      const aboveHead = this.bot.blockAt(new Vec3(base.x, base.y + 2, base.z), false);
      if (aboveHead && aboveHead.boundingBox === 'block') return false;
    } catch {
      return false;
    }
    return true;
  }

  /** Execute one natural idle micro-action (exposed for deterministic testing). */
  async performIdleMicroAction(): Promise<boolean> {
    if (this.gestureActive || !this.style().idlePresence || !this.isSafeToAct()) return false;
    const pos = this.bot.entity?.position;
    if (!pos) return false;
    const gen = this.generation;
    this.gestureActive = true;
    try {
      // Find nearest player within 8 blocks.
      let nearestPlayer: { entity: NonNullable<Bot['entity']>; dist: number } | null = null;
      let nearestMob: { entity: NonNullable<Bot['entity']>; dist: number } | null = null;

      for (const entity of Object.values(this.bot.entities ?? {})) {
        if (!entity || entity === this.bot.entity || entity.isValid === false || !entity.position) continue;
        const dist = pos.distanceTo(entity.position);
        const isPlayer = entity.type === 'player' || entity.name === 'player' || Boolean(entity.username);
        if (isPlayer) {
          if (dist <= 8 && (!nearestPlayer || dist < nearestPlayer.dist)) {
            nearestPlayer = { entity, dist };
          }
        } else if (dist <= 10 && !isHostileEntity(entity) && entity.type !== 'object' && entity.type !== 'orb' && entity.name !== 'item') {
          if (!nearestMob || dist < nearestMob.dist) {
            nearestMob = { entity, dist };
          }
        }
      }

      if (nearestPlayer) {
        const key = (nearestPlayer.entity.username ?? `id:${nearestPlayer.entity.id}`).toLowerCase();
        const now = Date.now();
        const seen = this.nearbyPlayers.get(key);
        const justApproached = !seen || now - seen.lastSeenAt > 15_000;
        this.nearbyPlayers.set(key, {
          lastSeenAt: now,
          lastGreetedAt: seen?.lastGreetedAt ?? -Infinity,
        });

        const angles = resolveEntityHeadAngles(this.bot, nearestPlayer.entity);
        if (!angles) return false;
        // Slight natural offset so the bot doesn't robotically dead-stare.
        const jitterYaw = (Math.random() - 0.5) * 0.12;
        const jitterPitch = (Math.random() - 0.5) * 0.08;
        const ok = await smoothLook(
          this.bot,
          angles.yaw + jitterYaw,
          clampPitch(angles.pitch + jitterPitch),
          () => this.isCancelled(gen),
          5,
          38,
          ms => this.cancellableSleep(ms, gen).then(() => {}),
        );
        if (!ok || this.isCancelled(gen)) return false;

        const style = this.style();
        const record = this.nearbyPlayers.get(key)!;
        if (justApproached && style.expressiveEmotes && now - record.lastGreetedAt > 20_000 && Math.random() < style.greetChance) {
          record.lastGreetedAt = now;
          if (Math.random() < 0.5) {
            try {
              (this.bot as unknown as { swingArm?: (hand?: 'right' | 'left') => void }).swingArm?.('right');
            } catch {
              // ignore
            }
          } else {
            // Gentle friendly nod.
            await smoothLook(
              this.bot,
              angles.yaw,
              clampPitch(angles.pitch - 0.22),
              () => this.isCancelled(gen),
              3,
              35,
              ms => this.cancellableSleep(ms, gen).then(() => {}),
            );
            if (!this.isCancelled(gen)) {
              await smoothLook(
                this.bot,
                angles.yaw,
                angles.pitch,
                () => this.isCancelled(gen),
                3,
                35,
                ms => this.cancellableSleep(ms, gen).then(() => {}),
              );
            }
          }
        }
        return true;
      }

      // No player within 8 blocks: rotate through natural idle behaviors.
      const choice = this.idleIndex++ % 4;
      if (choice === 0 && nearestMob) {
        const angles = resolveEntityHeadAngles(this.bot, nearestMob.entity);
        if (angles) {
          return await smoothLook(
            this.bot,
            angles.yaw,
            clampPitch(Math.max(-0.2, Math.min(0.3, angles.pitch))),
            () => this.isCancelled(gen),
            5,
            40,
            ms => this.cancellableSleep(ms, gen).then(() => {}),
          );
        }
      }

      if (choice === 2 && this.style().expressiveEmotes) {
        try {
          (this.bot as unknown as { swingArm?: (hand?: 'right' | 'left') => void }).swingArm?.('right');
        } catch {
          // ignore
        }
        return !this.isCancelled(gen);
      }

      if (choice === 3 && this.style().expressiveEmotes && this.isSafeToHop()) {
        this.holdingJump = true;
        this.bot.setControlState?.('jump', true);
        const kept = await this.cancellableSleep(120, gen);
        if (gen !== this.generation) return false;
        this.holdingJump = false;
        this.bot.setControlState?.('jump', false);
        return kept;
      }

      // Default / choice 1: look around at scenery / horizon / sky (never stare at the floor!).
      const baseYaw = typeof this.bot.entity.yaw === 'number' && Number.isFinite(this.bot.entity.yaw) ? this.bot.entity.yaw : 0;
      const yawDelta = (Math.random() < 0.5 ? -1 : 1) * (0.35 + Math.random() * 0.9);
      const targetPitch = -0.18 + Math.random() * 0.43; // [-0.18, +0.25]
      return await smoothLook(
        this.bot,
        baseYaw + yawDelta,
        targetPitch,
        () => this.isCancelled(gen),
        5,
        40,
        ms => this.cancellableSleep(ms, gen).then(() => {}),
      );
    } finally {
      this.releaseOwnedControlsIfStillCurrent(gen);
      if (gen === this.generation) this.gestureActive = false;
    }
  }
}

type GreetingSnapshot = {
  health?: number | null;
  inWater?: boolean | null;
  inLava?: boolean | null;
  onFire?: boolean | null;
  window?: { open?: boolean } | null;
  position?: { x: number; y: number; z: number } | null;
  combatThreat?: { nearbyHostileCount?: number } | null;
  entities?: Array<{ entityKind?: string; name?: string; position?: { x: number; y: number; z: number } }>;
};

function isSnapshotSafeForGreeting(snap: GreetingSnapshot | undefined): boolean {
  if (!snap) return true;
  if (typeof snap.health === 'number' && snap.health <= 8) return false;
  if (snap.inWater === true || snap.inLava === true || snap.onFire === true) return false;
  if (snap.window?.open === true) return false;
  if ((snap.combatThreat?.nearbyHostileCount ?? 0) > 0) return false;
  if (snap.position && Array.isArray(snap.entities)) {
    for (const ent of snap.entities) {
      if (!ent?.position) continue;
      if (isHostileEntity({ name: ent.name, position: ent.position })) {
        const dist = Math.hypot(
          ent.position.x - snap.position.x,
          ent.position.y - snap.position.y,
          ent.position.z - snap.position.z,
        );
        if (dist <= 8) return false;
      }
    }
  }
  return true;
}

function isCancellationError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (error instanceof SkillRunError && error.code === 'CANCELLED') return true;
  return false;
}

/**
 * Performs a friendly arrival greeting through the skill's single ActionExecutor lease:
 * looks at the player's eyes (`look_at_entity` head) followed by quick friendly crouches
 * (`move(['sneak'])` + `wait`), with per-player anti-spam cooldown and full cancellation safety.
 * Any non-cancellation failure or unsafe state is silently skipped without harming the parent skill.
 */
export async function performArrivalGreeting(
  ctx: SkillContext,
  playerRef: string,
  options: ArrivalGreetingOptions = {},
): Promise<{ greeted: boolean; reason?: string }> {
  if (options.enabled === false) return { greeted: false, reason: 'disabled' };
  ctx.check();

  if (ctx.deadline !== undefined && ctx.deadline - Date.now() < 350) {
    return { greeted: false, reason: 'deadline' };
  }

  try {
    const snap = ctx.query<GreetingSnapshot>({ type: 'snapshot', radius: 10 });
    if (!isSnapshotSafeForGreeting(snap)) {
      return { greeted: false, reason: 'unsafe' };
    }
  } catch (error) {
    if (isCancellationError(error, ctx.signal)) throw error;
    return { greeted: false, reason: 'snapshot_failed' };
  }

  let didAny = false;
  const lookFirst = options.lookFirst ?? true;
  if (lookFirst) {
    try {
      ctx.check();
      await ctx.execute(
        { type: 'operate', operation: { type: 'look_at_entity', targetRef: playerRef, part: 'head' } },
        { timeoutMs: 2500 },
      );
      didAny = true;
    } catch (error) {
      if (isCancellationError(error, ctx.signal)) throw error;
      // Non-cancellation error (e.g. mock without lookAt, unsupported pose, budget exhausted): skip silently.
      return { greeted: false, reason: 'look_skipped' };
    }
  }

  const crouches = Math.max(0, Math.min(3, Math.round(options.crouches ?? 2)));
  if (crouches === 0) return { greeted: didAny };

  const cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_ARRIVAL_COOLDOWN_MS);
  const key = (options.playerKey ?? playerRef).trim().toLowerCase();
  const now = Date.now();
  const lastAt = arrivalGreetTimestamps.get(key) ?? -Infinity;
  if (cooldownMs > 0 && now - lastAt < cooldownMs) {
    return { greeted: didAny, reason: 'cooldown' };
  }

  const crouchMs = Math.max(50, Math.min(300, Math.round(options.crouchMs ?? 130)));
  const pauseMs = Math.max(40, Math.min(250, Math.round(options.pauseMs ?? 100)));
  const estimatedMs = crouches * crouchMs + Math.max(0, crouches - 1) * pauseMs + 100;
  if (ctx.deadline !== undefined && ctx.deadline - Date.now() < estimatedMs) {
    return { greeted: didAny, reason: 'deadline' };
  }

  arrivalGreetTimestamps.set(key, now);
  try {
    for (let i = 0; i < crouches; i++) {
      ctx.check();
      await ctx.execute(
        { type: 'operate', operation: { type: 'move', controls: ['sneak'], durationMs: crouchMs } },
        { timeoutMs: crouchMs + 1500 },
      );
      didAny = true;
      if (i < crouches - 1) {
        ctx.check();
        await ctx.execute(
          { type: 'operate', operation: { type: 'wait', durationMs: pauseMs } },
          { timeoutMs: pauseMs + 1500 },
        );
      }
    }
    return { greeted: didAny };
  } catch (error) {
    if (isCancellationError(error, ctx.signal)) throw error;
    return { greeted: didAny, reason: 'emote_skipped' };
  }
}
