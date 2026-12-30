import type { Bot } from 'mineflayer';
import pathfinderPackage from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';
import { ActionError, type Context } from '../executor.js';
import {
  isDangerBlockName,
  isFenceGate,
  isWoodenDoor,
  isWoodenTrapdoor,
  getProfileConfig,
  readBlockProps,
  type NavigationProfile,
} from './profiles.js';
import { createSafeMovements } from './safe-movements.js';
import {
  ascendStaircase,
  clearEncapsulatingSoftCover,
  closeToDroppedItem,
  countScaffoldingItems,
  findScaffoldingItem,
  isImmediateLavaAhead,
  peekAscentHazard,
  pillarUp,
  type AscentAttempt,
  type AscentStop,
} from './primitives.js';

import {
  clampPitch,
  isBotEnvironmentSafeForEmote,
  resolveEntityHeadAngles,
  shortestAngleDelta,
  smoothLook,
} from '../companion-presence.js';

const { Movements, goals } = pathfinderPackage;

export type NavigateRequest = {
  position: { x: number; y: number; z: number };
  range: number;
  profile?: NavigationProfile;
  /** Optional entity ID to look toward during approach and face smoothly upon arrival. */
  lookAtEntityId?: number;
};

/** What the navigator tried when the goal was above plain pathing reach. */
export type NavigateAscent = {
  strategy: AscentAttempt['strategy'] | 'none';
  climbed: number;
  stopReason?: AscentStop;
  attempts: AscentAttempt[];
};

export type NavigateResult = {
  evidence: 'position_observed';
  position: Vec3;
  pillaredLevels?: number;
  pickupClosed?: boolean;
  ascent?: NavigateAscent;
};

export type FollowResult = {
  evidence: 'follow_interval_elapsed';
  distance: number;
  durationMs: number;
};

export type NavigatorTuning = {
  /** Give up a path that has not reduced the gap to the goal for this long. */
  stallMs: number;
  /** Follow: pillar toward a higher player only after being stuck this long. */
  followStallMs: number;
};
const DEFAULT_TUNING: NavigatorTuning = { stallMs: 5000, followStallMs: 1000 };

type GoalPoint = { x: number; y: number; z: number };
type GotoOutcome = { error?: Error; stopReason?: 'NO_PROGRESS' | 'SLOW' | 'DEADLINE' };
type Vec = { x: number; y: number; z: number };

/**
 * Standalone, profile-driven navigation engine backed by hardened mineflayer-pathfinder
 * A* movements, anti-lava perimeter & braking guards, an explicit ascent planner
 * (existing path, then dug staircase or pillar) for goals above plain pathing reach,
 * and final-gap item-pickup closing.
 */
export class Navigator {
  private currentProfile: NavigationProfile;
  private tuning: NavigatorTuning;
  private lastFollowGreetAt = new Map<number, number>();

  constructor(private bot: Bot, private defaultProfile: NavigationProfile = 'terrain', tuning: Partial<NavigatorTuning> = {}) {
    this.currentProfile = defaultProfile;
    this.tuning = { ...DEFAULT_TUNING, ...tuning };
  }

  get profile(): NavigationProfile {
    return this.currentProfile;
  }

  configure(profile: NavigationProfile = this.defaultProfile): void {
    this.currentProfile = profile;
    const cfg = getProfileConfig(profile);
    const movements = createSafeMovements(this.bot, new Movements(this.bot), profile);
    this.bot.pathfinder.setMovements(movements);
    const pf = this.bot.pathfinder as unknown as { thinkTimeout?: number; searchRadius?: number };
    if (typeof pf.thinkTimeout === 'number') pf.thinkTimeout = cfg.thinkTimeoutMs;
    if (typeof pf.searchRadius === 'number') pf.searchRadius = cfg.searchRadius;
  }

  private attachLavaBrake(): () => void {
    const b = this.bot;
    if (typeof b.on !== 'function' || typeof b.removeListener !== 'function') return () => {};
    let triggered = false;
    const onTick = () => {
      if (triggered) return;
      if (isImmediateLavaAhead(b)) {
        triggered = true;
        b.clearControlStates?.();
        b.pathfinder?.setGoal?.(null);
      }
    };
    b.on('physicsTick', onTick);
    return () => {
      b.removeListener('physicsTick', onTick);
    };
  }

  /** Distance from the bot's feet or head block to the goal block. */
  private goalGap(goal: GoalPoint): number {
    const pos = this.bot.entity?.position;
    if (!pos) return Infinity;
    const target = new Vec3(goal.x, goal.y, goal.z);
    const node = pos.floored();
    return Math.min(node.distanceTo(target), node.offset(0, 1, 0).distanceTo(target));
  }

  /**
   * A goal one level straight above or below with range <= 1 used to count as reached while the bot
   * stood still (3D distance is exactly 1). Same-column vertical offsets are not arrival any more.
   */
  private arrived(dest: Vec3, range: number): boolean {
    const node = this.bot.entity.position.floored();
    const near = node.distanceTo(dest) <= range || node.offset(0, 1, 0).distanceTo(dest) <= range;
    const sameColumn = node.x === dest.x && node.z === dest.z;
    return near && !(range <= 1 && sameColumn && Math.abs(node.y - dest.y) >= 1);
  }

  /**
   * pathfinder.goto() neither resolves nor rejects while it walks partial paths forever. Watch the
   * gap to the goal and cancel the goal when progress stops, so the caller gets a reason instead of
   * an executor TIMEOUT. A stall is either standing still without closing the gap for `stallMs`, or
   * moving for 3x `stallMs` without ever closing it; a steady detour around a large obstacle keeps
   * moving and later closes the gap, so it is not cut, and time spent digging does not count at all.
   * `maxMs` only cuts a path that is also barely improving.
   */
  private async gotoWatched(goal: object, gapPoint: GoalPoint, ctx: Context, maxMs: number, stallMs: number): Promise<GotoOutcome> {
    const b = this.bot;
    const started = Date.now();
    let best = this.goalGap(gapPoint);
    let lastProgressAt = started;
    let windowStartGap = best;
    let windowAt = started;
    let anchor = this.bot.entity.position.clone();
    let lastMoveAt = started;
    let lastDigAt = started;
    let outcome: GotoOutcome = {};
    const timer = setInterval(() => {
      // Cancellation may leave goto() unsettled; the watcher must not outlive the action.
      if (ctx.signal.aborted) { clearInterval(timer); return; }
      const now = Date.now();
      const gap = this.goalGap(gapPoint);
      const digging = Boolean((b as any).targetDigBlock);
      // Digging through terrain (sand may refill the hole and force a re-dig) is work, not a stall.
      if (digging) lastDigAt = now;
      if (gap < best - 0.2 || (digging && gap < best + 0.2)) {
        if (gap < best) best = gap;
        lastProgressAt = now;
      }
      const pos = b.entity.position;
      if (pos.distanceTo(anchor) >= 0.5) { anchor = pos.clone(); lastMoveAt = now; }
      if (now - windowAt >= 6000) {
        windowStartGap = gap;
        windowAt = now;
      }
      // Stalled: standing still and not getting closer, or walking for long without ever closing the gap.
      // A steady detour around a large obstacle keeps moving and later improves the gap, so it is not cut.
      // Neither is a stretch of digging: the gap cannot close until the wall is through.
      const diggingRecently = now - lastDigAt < stallMs;
      const idle = now - lastProgressAt >= stallMs && now - lastMoveAt >= stallMs && !diggingRecently;
      if (idle || (now - lastProgressAt >= 3 * stallMs && !diggingRecently)) outcome = { stopReason: 'NO_PROGRESS' };
      else if (ctx.deadlineAt && now > ctx.deadlineAt - 400) outcome = { stopReason: 'DEADLINE' };
      else if (now - started >= maxMs && windowStartGap - gap < 1) outcome = { stopReason: 'SLOW' };
      if (outcome.stopReason) {
        clearInterval(timer);
        try {
          b.pathfinder.setGoal(null);
        } catch {
          // goal already released
        }
      }
    }, 200);
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(ctx.signal.reason);
      ctx.signal.addEventListener('abort', onAbort, { once: true });
    });
    const gotoPromise = b.pathfinder.goto(goal as any);
    try {
      await Promise.race([gotoPromise, aborted]);
      return {};
    } catch (err) {
      if (ctx.signal.aborted) {
        // The action result is returned promptly by the executor's abort race; keep this work
        // promise pending until the native goto settles so the shared lease is not released early.
        try { await gotoPromise; } catch { /* native failure after abort is expected */ }
        throw err;
      }
      return { error: err as Error, ...outcome };
    } finally {
      clearInterval(timer);
      ctx.signal.removeEventListener('abort', onAbort);
      try {
        b.pathfinder.setGoal(null);
      } catch {
        // goal already released
      }
    }
  }

  private failure(outcome: GotoOutcome): Error {
    const cause = outcome.error;
    if (outcome.stopReason === 'NO_PROGRESS' || outcome.stopReason === 'DEADLINE') {
      return new ActionError('NAV_NO_PROGRESS', '导航已停止：一段时间内没有接近目标', { reason: 'NO_PROGRESS' });
    }
    if (outcome.stopReason === 'SLOW' || cause?.name === 'Timeout') {
      return new ActionError('NAV_SEARCH_TIMEOUT', '寻路未能及时给出一条到达目标的路径', { reason: 'SEARCH_TIMEOUT' });
    }
    if (cause?.name === 'NoPath') {
      return new ActionError('NO_PATH', '没有找到通往目标的路径', { reason: 'NO_PATH' });
    }
    return cause ?? new ActionError('NAV_NO_PROGRESS', '导航已停止', { reason: 'NO_PROGRESS' });
  }

  private openColumnAbove(node: Vec3, levels: number): boolean {
    const b = this.bot;
    if (typeof b.blockAt !== 'function') return false;
    for (let i = 1; i <= levels; i++) {
      try {
        const block = b.blockAt(new Vec3(node.x, node.y + i, node.z), false);
        if (!block || block.boundingBox === 'block') return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /**
   * Gain height toward a goal that plain pathing could not reach. An open column with blocks to
   * place is climbed by pillaring; otherwise a staircase is dug into natural terrain. Every upward
   * dig first checks the column above for lava, water and falling blocks.
   */
  private async ascendToward(dest: Vec3, range: number, ctx: Context, totalMs: number, approachHorizontally = true): Promise<NavigateAscent> {
    const b = this.bot;
    const cfg = getProfileConfig(this.currentProfile);
    const attempts: AscentAttempt[] = [];
    const failed = (stopReason: AscentStop): NavigateAscent => ({ strategy: 'none', climbed: 0, stopReason, attempts });
    const first = b.entity?.position;
    if (!first) return failed('NO_STEP');
    const stall = this.tuning.stallMs;
    const remaining = ctx.deadlineAt ? ctx.deadlineAt - Date.now() : totalMs;
    if (remaining < 900) return failed('BUDGET');
    if (approachHorizontally && Math.hypot(dest.x + 0.5 - first.x, dest.z + 0.5 - first.z) > Math.max(range, 3)) {
      await this.gotoWatched(new goals.GoalNearXZ(dest.x, dest.z, Math.max(1, Math.floor(range))),
        { x: dest.x, y: first.y, z: dest.z }, ctx, Math.max(2000, totalMs * 0.3), stall).catch(() => {});
      ctx.check();
    }
    const pos = b.entity?.position;
    if (!pos) return failed('NO_STEP');
    const dy = dest.y - pos.y;
    if (dy <= 0.8) return failed('NO_STEP');
    // One level can include digging a ceiling, a jump, placement and settling. Never start a level
    // that cannot reasonably finish before the caller's deadline; segmented ascent will start another
    // segment if time remains. This is what makes short moveTo budgets useful instead of timing out
    // after spending the whole budget on a doomed ordinary path search.
    const levelsByTime = ctx.deadlineAt
      ? Math.floor((ctx.deadlineAt - Date.now() - 400) / 1500)
      : 12;
    if (levelsByTime < 1) return failed('BUDGET');
    const levels = Math.min(12, levelsByTime, Math.max(1, Math.ceil(dy - Math.min(range, 1))));
    const scaffolding = countScaffoldingItems(b);
    const canPillar = cfg.allowPillarUp && scaffolding > 0;
    const canStaircase = cfg.allowDigAscent && typeof b.dig === 'function';
    const node = pos.floored();
    const order: Array<'staircase' | 'pillar'> = canPillar && this.openColumnAbove(node, Math.min(levels, scaffolding))
      ? ['pillar', 'staircase']
      : ['staircase', 'pillar'];
    const stopBefore = ctx.deadlineAt ? ctx.deadlineAt - 400 : undefined;
    const dirDx = dest.x + 0.5 - pos.x;
    const dirDz = dest.z + 0.5 - pos.z;
    const dirLen = Math.hypot(dirDx, dirDz);
    const preferDir = dirLen > 0.5 ? { x: dirDx / dirLen, z: dirDz / dirLen } : undefined;

    for (const strategy of order) {
      if (strategy === 'pillar' && !canPillar) continue;
      if (strategy === 'staircase' && !canStaircase) continue;
      let attempt: AscentAttempt;
      if (strategy === 'staircase') {
        const res = await ascendStaircase(b, levels, ctx, { allowTerrainDig: cfg.allowNaturalTerrainDig, stopBefore, preferDir });
        attempt = { strategy, climbed: res.climbed, ...(res.stopReason ? { stopReason: res.stopReason } : {}) };
      } else {
        const maxPillar = Math.min(levels, scaffolding);
        let safePillarLevels = 0;
        let firstHazard: AscentStop | null = null;
        for (let h = 1; h <= maxPillar; h++) {
          const hazard = peekAscentHazard(b, node.x, node.y, node.z, h);
          if (hazard) {
            firstHazard = hazard;
            break;
          }
          safePillarLevels = h;
        }
        if (safePillarLevels <= 0) {
          attempts.push({ strategy, climbed: 0, stopReason: firstHazard ?? 'NO_STEP' });
          continue;
        }
        const res = await pillarUp(b, safePillarLevels, ctx);
        const stopReason = res.reason === 'NO_SCAFFOLDING' ? 'NO_STEP' : res.reason === 'CEILING_BLOCKED' ? 'UNBREAKABLE'
          : res.reason === 'LAVA_ADJACENT' ? 'LAVA' : res.reason;
        attempt = { strategy, climbed: res.climbed, ...(stopReason ? { stopReason: stopReason as AscentStop } : {}) };
      }
      attempts.push(attempt);
      if (attempt.climbed > 0) return { ...attempt, attempts };
      if (attempt.stopReason === 'BUDGET') break;
    }
    // Desert / gravel roof fallback: when normal rock/open-air ascent failed ONLY because
    // soft falling blocks (sand/gravel) blanket the roof above, dig a controlled staircase
    // through the falling column instead of permanently stranding the bot underground.
    const onlyGravityBlocked = attempts.length > 0 && attempts.every(a => a.stopReason === 'GRAVITY_BLOCK');
    if (onlyGravityBlocked && canStaircase && cfg.allowDigUnderFallingBlock) {
      const res = await ascendStaircase(b, levels, ctx, {
        allowTerrainDig: cfg.allowNaturalTerrainDig,
        allowSoftGravity: true,
        stopBefore,
        preferDir,
      });
      const attempt: AscentAttempt = { strategy: 'staircase', climbed: res.climbed, ...(res.stopReason ? { stopReason: res.stopReason } : {}) };
      attempts.push(attempt);
      if (attempt.climbed > 0) return { ...attempt, attempts };
    }
    return { ...failed(attempts.at(-1)?.stopReason ?? 'NO_STEP'), attempts };
  }

  /**
   * Climb in bounded segments at the current XZ. A distant surface goal is not reachable by one A*
   * search from the bottom of a shaft; reaching its Y level first and then walking is the same
   * segmented-pathing idea used by Baritone, without letting a single search exhaust the budget.
   */
  private async ascendInSegments(dest: Vec3, range: number, ctx: Context, totalMs: number): Promise<NavigateAscent> {
    const attempts: AscentAttempt[] = [];
    let climbed = 0;
    let strategy: NavigateAscent['strategy'] = 'none';
    let stopReason: AscentStop | undefined;
    while (this.bot.entity.position.y < dest.y - 0.8) {
      const remaining = ctx.deadlineAt ? ctx.deadlineAt - Date.now() : totalMs;
      if (remaining < 900) { stopReason = 'BUDGET'; break; }
      const segment = await this.ascendToward(dest, range, ctx, remaining, false);
      attempts.push(...segment.attempts);
      if (segment.climbed <= 0) { stopReason = segment.stopReason; break; }
      climbed += segment.climbed;
      strategy = segment.strategy;
      if (this.arrived(dest, range)) break;
    }
    return { strategy, climbed, attempts, ...(stopReason ? { stopReason } : {}) };
  }

  async navigateTo(req: NavigateRequest, ctx: Context): Promise<NavigateResult> {
    const b = this.bot;
    const activeProfile = req.profile ?? this.currentProfile;
    const previousProfile = this.currentProfile;
    const switchedProfile = activeProfile !== previousProfile;
    const cfg = getProfileConfig(activeProfile);
    if (switchedProfile) this.configure(activeProfile);

    const dest = new Vec3(Math.floor(req.position.x), Math.floor(req.position.y), Math.floor(req.position.z));
    const goal = new goals.GoalNear(req.position.x, req.position.y, req.position.z, req.range);
    const goalPoint = { x: dest.x, y: dest.y, z: dest.z };
    const removeBrake = this.attachLavaBrake();
    const openedPassages = new Map<string, number>();
    const doorAssist = { active: false };
    let gazePaused = false;
    const removeDoorOpener = this.attachPassageOpener(() => goalPoint, openedPassages, ctx, doorAssist);
    const removeGaze = this.attachNaturalGaze(
      () => (req.lookAtEntityId !== undefined ? b.entities?.[req.lookAtEntityId] ?? null : null),
      {
        isDoorAssistActive: () => doorAssist.active,
        getGoalPoint: () => goalPoint,
        isPaused: () => gazePaused,
      },
    );

    ctx.cleanup(() => {
      removeBrake();
      removeDoorOpener();
      removeGaze();
      b.pathfinder.setGoal(null);
      b.stopDigging?.();
      b.clearControlStates();
    });

    let ascent: NavigateAscent | undefined;
    let pickupClosed = false;
    const totalMs = ctx.deadlineAt ? Math.max(1000, ctx.deadlineAt - Date.now()) : 30_000;
    const stall = this.tuning.stallMs;

    try {
      await clearEncapsulatingSoftCover(b, ctx);
      await this.openNearbyBlockingPassages(goalPoint, openedPassages, ctx);

      // Long-distance overland stepping: single-shot A* to 48+ blocks away often hits unloaded
      // chunks, terrain ridges, or guessed Y coordinates. Walk in bounded ~28-block XZ hops first
      // until within local range, then hand off to exact 3D GoalNear.
      const overlandHopLimit = 14;
      const overlandStepBlocks = 28;
      const overlandTriggerBlocks = 48;
      for (let hop = 0; hop < overlandHopLimit; hop++) {
        ctx.check();
        const cur = b.entity?.position;
        if (!cur) break;
        const dx = dest.x + 0.5 - cur.x;
        const dz = dest.z + 0.5 - cur.z;
        const hDist = Math.hypot(dx, dz);
        if (hDist <= overlandTriggerBlocks) break;
        const remaining = ctx.deadlineAt ? ctx.deadlineAt - Date.now() : totalMs;
        if (remaining < 3500) break;

        const baseAngle = Math.atan2(dz, dx);
        const hopDist = Math.min(overlandStepBlocks, hDist - 6);
        const candidates = [0, 0.55, -0.55]; // straight, then ±~31° lateral flanks around cliffs/ponds
        let advanced = false;
        let lastOutcome: GotoOutcome | undefined;
        for (const offset of candidates) {
          ctx.check();
          const angle = baseAngle + offset;
          const dist = offset === 0 ? hopDist : Math.min(20, hopDist);
          const wx = Math.floor(cur.x + Math.cos(angle) * dist);
          const wz = Math.floor(cur.z + Math.sin(angle) * dist);
          const hopGoal = new goals.GoalXZ(wx, wz);
          const hopBudget = Math.min(12_000, Math.max(3000, remaining * 0.45));
          const beforeDist = hDist;
          const hopStartPos = cur.clone();
          const hopOutcome = await this.gotoWatched(hopGoal, { x: wx, y: Math.floor(cur.y), z: wz }, ctx, hopBudget, stall);
          lastOutcome = hopOutcome;
          ctx.check();
          const after = b.entity?.position;
          const afterDist = after ? Math.hypot(dest.x + 0.5 - after.x, dest.z + 0.5 - after.z) : beforeDist;
          if (beforeDist - afterDist >= 3.5) {
            advanced = true;
            break;
          }
          // If the straight hop stalled completely without moving at all, don't burn multiple stall windows.
          if (offset === 0 && hopOutcome.stopReason === 'NO_PROGRESS' && (!after || after.distanceTo(hopStartPos) < 0.75)) {
            throw this.failure(hopOutcome);
          }
        }
        if (!advanced) {
          if (lastOutcome && (lastOutcome.error || lastOutcome.stopReason)) throw this.failure(lastOutcome);
          break;
        }
      }

      const start = b.entity?.position?.clone();
      const startHGap = start ? Math.hypot(dest.x + 0.5 - start.x, dest.z + 0.5 - start.z) : Infinity;
      const startDy = start ? dest.y - start.y : 0;
      const canAscend = (cfg.allowPillarUp || cfg.allowDigAscent) && startDy > 0.8 && (startHGap <= 20 || startDy >= 3.5);

      // A same-column goal above us is an ascent, not a walking path. Skipping the doomed A* search
      // also keeps short moveTo calls (for example one level up) inside their timeout. For a distant
      // high goal, only give A* a short chance to find an existing staircase/cave before climbing here.
      const sameColumn = Boolean(start && startHGap <= Math.max(1, req.range));
      const needsAscent = canAscend && !this.arrived(dest, req.range);
      let outcome: GotoOutcome = needsAscent && sameColumn
        ? { stopReason: 'NO_PROGRESS' }
        : await this.gotoWatched(goal, goalPoint, ctx, canAscend ? Math.min(5000, Math.max(1000, totalMs * 0.25)) : Infinity, stall);
      // A clean goto that still left the vertical gap unmet only leads to an ascent when the bot is
      // horizontally at the goal (the one-level-overhead false arrival); elsewhere it is a real miss.
      const hGap = b.entity?.position
        ? Math.hypot(dest.x + 0.5 - b.entity.position.x, dest.z + 0.5 - b.entity.position.z)
        : Infinity;
      if (!outcome.error && !outcome.stopReason && !this.arrived(dest, req.range)) {
        if (hGap <= Math.max(1, req.range) && dest.y > (b.entity?.position?.y ?? 0) + 0.8) outcome = { stopReason: 'NO_PROGRESS' };
        else if (start && b.entity.position.distanceTo(start) < 0.5) {
          // The pathfinder resolves goto() at once with an empty path when it cannot produce a single
          // step (walled in by blocks it refuses to break). That is "no path", not a miss after walking.
          outcome = { error: Object.assign(new Error('寻路器没有给出任何可走的步'), { name: 'NoPath' }) };
        } else throw new ActionError('GOAL_NOT_REACHED', '导航结束但当前位置未满足目标', { reason: 'GOAL_NOT_REACHED' });
      }
      if (outcome.error || outcome.stopReason) {
        const failure = this.failure(outcome);
        const pos = b.entity?.position;
        const dyNow = pos ? dest.y - pos.y : 0;
        if (pos && dyNow > 0.8 && (hGap <= 20 || dyNow >= 3.5) && (cfg.allowPillarUp || cfg.allowDigAscent)) {
          try {
            b.pathfinder.setGoal(null);
          } catch {
            // goal already released
          }
          b.clearControlStates();
          if (b.pathfinder.isMining?.() || (b as any).targetDigBlock) {
            b.stopDigging?.();
            await ctx.sleep(60);
            ctx.check();
          }
          gazePaused = true;
          try {
            ascent = await this.ascendInSegments(dest, req.range, ctx, totalMs);
          } finally {
            gazePaused = false;
          }
          if (ascent.climbed <= 0) {
            // When no ascent strategy could even start (goal too far away horizontally, no time left),
            // the path failure is the real cause; calling it ASCENT_BLOCKED would mislead the planner.
            if (ascent.attempts.length === 0 && failure instanceof ActionError)
              throw new ActionError(failure.code, `${failure.message}；上升策略未尝试（${ascent.stopReason ?? 'NO_STEP'}）`,
                { ...(failure.data as object | undefined), ascent });
            throw new ActionError('ASCENT_BLOCKED', `无法上升到目标高度（${ascent.stopReason ?? 'NO_STEP'}）`,
              { reason: 'ASCENT_BLOCKED', ascent, cause: failure instanceof ActionError ? failure.code : failure.message });
          }
          if (b.entity.position.y < dest.y - 0.8) {
            throw new ActionError('ASCENT_BLOCKED', `只能上升到一部分高度（${ascent.stopReason ?? 'NO_STEP'}）`,
              { reason: 'ASCENT_BLOCKED', ascent, cause: failure instanceof ActionError ? failure.code : failure.message });
          }
          if (!this.arrived(dest, req.range)) {
            const again = await this.gotoWatched(goal, goalPoint, ctx, Infinity, stall);
            if ((again.error || again.stopReason) && !this.arrived(dest, req.range)) throw this.failure(again);
          }
        } else {
          throw failure;
        }
      }

      ctx.check();

      if (req.range <= 1) {
        try {
          const closeRes = await closeToDroppedItem(b, dest, ctx);
          pickupClosed = closeRes.closed;
        } catch (err) {
          if (ctx.signal.aborted) throw err;
        }
      }

      if (!this.arrived(dest, req.range)) {
        throw new ActionError('GOAL_NOT_REACHED', '导航结束但当前位置未满足目标',
          { reason: 'GOAL_NOT_REACHED', ...(ascent ? { ascent } : {}) });
      }

      if (req.lookAtEntityId !== undefined) {
        const lookEnt = b.entities?.[req.lookAtEntityId];
        if (lookEnt && lookEnt.isValid !== false && lookEnt.position && b.entity.position.distanceTo(lookEnt.position) <= 14) {
          const angles = resolveEntityHeadAngles(b, lookEnt);
          if (angles) {
            gazePaused = true;
            try {
              await smoothLook(b, angles.yaw, angles.pitch, () => ctx.signal.aborted, 4, 35, ms => ctx.sleep(ms));
              ctx.check();
            } catch (err) {
              if (ctx.signal.aborted) throw err;
            }
          }
        }
      }

      return {
        evidence: 'position_observed',
        position: b.entity.position.clone(),
        ...(ascent?.strategy === 'pillar' ? { pillaredLevels: ascent.climbed } : {}),
        ...(pickupClosed ? { pickupClosed } : {}),
        ...(ascent ? { ascent } : {}),
      };
    } finally {
      removeBrake();
      removeDoorOpener();
      removeGaze();
      if (switchedProfile) this.configure(previousProfile);
    }
  }

  /**
   * Open nearby closed wooden/copper doors, fence gates, and blocking/hatch trapdoors.
   * Bypassing mineflayer-pathfinder's buggy `useOne` path (which forgets to clear `placing=true`)
   * prevents hanging in front of doors/gates and opens ladder-top/bottom trapdoor hatches cleanly.
   */
  private findNearbyOpenDoorToPass(
    pos: Vec3,
    feetPos: Vec3,
    target: Vec,
  ): { steerX: number; steerZ: number } | null {
    const b = this.bot;
    if (typeof b.blockAt !== 'function') return null;
    const toTargetX = target.x + 0.5 - pos.x;
    const toTargetZ = target.z + 0.5 - pos.z;
    const toTargetDist = Math.hypot(toTargetX, toTargetZ);
    if (toTargetDist < 0.8) return null;

    const offsets: ReadonlyArray<readonly [number, number]> = [[0, 0], [0, -1], [0, 1], [-1, 0], [1, 0]];
    for (const [dx, dz] of offsets) {
      const p = new Vec3(feetPos.x + dx, feetPos.y, feetPos.z + dz);
      let block: ReturnType<Bot['blockAt']>;
      try {
        block = b.blockAt(p, false);
      } catch {
        continue;
      }
      if (!block || typeof block.name !== 'string' || !isWoodenDoor(block.name)) continue;
      const props = readBlockProps(block);
      const isOpen = props.open === true || props.open === 'true';
      if (!isOpen || props.half === 'upper') continue;

      // Only assist if the bot is already inside the doorway or heading toward it.
      if (dx !== 0 || dz !== 0) {
        const dot = (dx * toTargetX + dz * toTargetZ) / toTargetDist;
        if (dot <= 0.25) continue;
        // Must be close enough to the doorway face to be entering/snagging on it.
        const distToCenter = Math.hypot(p.x + 0.5 - pos.x, p.z + 0.5 - pos.z);
        if (distToCenter > 1.45) continue;
      }

      // Inspect the open door leaf AABB to find which edge of the 1-block doorway is blocked.
      const shapes = Array.isArray((block as any).shapes) ? (block as any).shapes as number[][] : [];
      let leafSide: 'west' | 'east' | 'north' | 'south' | null = null;
      for (const s of shapes) {
        if (!Array.isArray(s) || s.length < 6) continue;
        const [minX, , minZ, maxX, , maxZ] = s;
        if (maxX <= 0.35 && maxZ - minZ >= 0.7) { leafSide = 'west'; break; }
        if (minX >= 0.65 && maxZ - minZ >= 0.7) { leafSide = 'east'; break; }
        if (maxZ <= 0.35 && maxX - minX >= 0.7) { leafSide = 'north'; break; }
        if (minZ >= 0.65 && maxX - minX >= 0.7) { leafSide = 'south'; break; }
      }
      if (!leafSide) continue;

      if (leafSide === 'west' || leafSide === 'east') {
        // Passage runs North/South; shift X away from the open door leaf.
        const gapX = leafSide === 'west' ? p.x + 0.62 : p.x + 0.38;
        const signZ = dz !== 0 ? dz : (toTargetZ >= 0 ? 1 : -1);
        const insideDoor = dx === 0 && dz === 0;
        if (!insideDoor && Math.abs(pos.x - gapX) > 0.08) {
          // First slide laterally into the clear gap so the bot's shoulder clears the leaf.
          return { steerX: gapX, steerZ: pos.z };
        }
        return { steerX: gapX, steerZ: p.z + 0.5 + signZ * 1.1 };
      } else {
        // Passage runs East/West; shift Z away from the open door leaf.
        const gapZ = leafSide === 'north' ? p.z + 0.62 : p.z + 0.38;
        const signX = dx !== 0 ? dx : (toTargetX >= 0 ? 1 : -1);
        const insideDoor = dx === 0 && dz === 0;
        if (!insideDoor && Math.abs(pos.z - gapZ) > 0.08) {
          return { steerX: pos.x, steerZ: gapZ };
        }
        return { steerX: p.x + 0.5 + signX * 1.1, steerZ: gapZ };
      }
    }
    return null;
  }

  private findBlockingPassage(target: Vec | null, openedAt: Map<string, number>, now: number): NonNullable<ReturnType<Bot['blockAt']>> | null {
    const b = this.bot;
    const pos = b.entity?.position;
    if (!pos || typeof b.blockAt !== 'function' || typeof b.activateBlock !== 'function') return null;
    const base = pos.floored();
    const wantUp = Boolean(target && target.y > pos.y + 0.6);
    const wantDown = Boolean(target && target.y < pos.y - 0.6);
    const toTargetX = target ? target.x + 0.5 - pos.x : 0;
    const toTargetZ = target ? target.z + 0.5 - pos.z : 0;
    const toTargetLen = Math.hypot(toTargetX, toTargetZ);
    const feetName = b.blockAt(base, false)?.name;
    const onLadder = feetName === 'ladder' || b.blockAt(base.offset(0, 1, 0), false)?.name === 'ladder';

    let best: { block: NonNullable<ReturnType<Bot['blockAt']>>; score: number } | null = null;
    for (let dx = -3; dx <= 3; dx++) {
      for (let dz = -3; dz <= 3; dz++) {
        for (let dy = -1; dy <= 3; dy++) {
          const dist = Math.hypot(dx, dy, dz);
          if (dist > 3.2) continue;
          const p = new Vec3(base.x + dx, base.y + dy, base.z + dz);
          const key = `${p.x},${p.y},${p.z}`;
          const last = openedAt.get(key);
          if (last !== undefined && now - last < 3000) continue;
          let block: ReturnType<Bot['blockAt']>;
          try {
            block = b.blockAt(p, false);
          } catch {
            continue;
          }
          if (!block || typeof block.name !== 'string') continue;
          const props = readBlockProps(block);
          const isOpen = props.open === true || props.open === 'true';
          if (isOpen) continue;

          if (isWoodenDoor(block.name)) {
            if (props.half === 'upper') continue; // activate lower half to avoid duplicate toggles
            if (dy < 0 || dy > 1) continue;
          } else if (isFenceGate(block.name)) {
            if (dy < 0 || dy > 1) continue;
          } else if (isWoodenTrapdoor(block.name)) {
            const below = b.blockAt(new Vec3(p.x, p.y - 1, p.z), false);
            const isLadderHatch = below?.name === 'ladder' && (wantUp || onLadder || Math.hypot(dx, dz) <= 1.5);
            const isVerticalHatchUp = dx === 0 && dz === 0 && (dy >= 1 && dy <= 3) && (wantUp || onLadder);
            const isVerticalHatchDown = dx === 0 && dz === 0 && dy === -1 && wantDown;
            const isSideWallTrapdoor = (dx !== 0 || dz !== 0) && (dy === 0 || dy === 1) && props.half === 'top';
            // Never flip a closed floor trapdoor out from under the bot unless explicitly descending through it.
            if (!isLadderHatch && !isVerticalHatchUp && !isVerticalHatchDown && !isSideWallTrapdoor) continue;
          } else {
            continue;
          }

          let score = dist * 10;
          if (toTargetLen > 0.25 && (dx !== 0 || dz !== 0)) {
            const dot = (dx * toTargetX + dz * toTargetZ) / (Math.hypot(dx, dz) * toTargetLen);
            score -= dot * 6;
          }
          if (!best || score < best.score) best = { block, score };
        }
      }
    }
    return best?.block ?? null;
  }

  private async openNearbyBlockingPassages(target: Vec | null, openedAt: Map<string, number>, ctx: Context): Promise<number> {
    const b = this.bot;
    if (typeof b.activateBlock !== 'function') return 0;
    let opened = 0;
    for (let i = 0; i < 2; i++) {
      ctx.check();
      const now = Date.now();
      const block = this.findBlockingPassage(target, openedAt, now);
      if (!block) break;
      const key = `${block.position.x},${block.position.y},${block.position.z}`;
      openedAt.set(key, now);
      try {
        await b.activateBlock(block);
        opened++;
        await ctx.sleep(100);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        break;
      }
      ctx.check();
    }
    return opened;
  }

  private isOnLadder(): boolean {
    const b = this.bot;
    const pos = b.entity?.position;
    if (!pos || typeof b.blockAt !== 'function') return false;
    const feetPos = pos.floored();
    try {
      const feet = b.blockAt(feetPos, false);
      const head = b.blockAt(feetPos.offset(0, 1, 0), false);
      const below = b.blockAt(feetPos.offset(0, -1, 0), false);
      return feet?.name === 'ladder'
        || head?.name === 'ladder'
        || (Boolean(feet?.name && isWoodenTrapdoor(feet.name)) && below?.name === 'ladder');
    } catch {
      return false;
    }
  }

  /**
   * Keeps the bot's vertical gaze natural during pathfinder walking (countering pathfinder's
   * default pitch ~= -0.9 floor-staring) without ever modifying yaw or interfering with mining,
   * building, ladder climbing, or doorway shoulder-clearance steering.
   */
  private attachNaturalGaze(
    getLookEntity: () => NonNullable<Bot['entity']> | null | undefined,
    options?: {
      isDoorAssistActive?: () => boolean;
      getGoalPoint?: () => GoalPoint | null;
      isPaused?: () => boolean;
    },
  ): () => void {
    const b = this.bot;
    if (typeof b.on !== 'function' || typeof b.removeListener !== 'function') return () => {};
    let smoothedPitch: number | null = null;
    let lastAdjustedAt = 0;
    let recoveringPitch = false;

    const onTick = () => {
      if (typeof b.look !== 'function' || !b.entity?.position) return;
      // Never interfere with digging, building, ladder climbing, door-leaf steering, or paused states.
      if (
        b.pathfinder?.isMining?.()
        || Boolean((b as any).targetDigBlock)
        || b.pathfinder?.isBuilding?.()
        || this.isOnLadder()
        || options?.isDoorAssistActive?.()
        || options?.isPaused?.()
      ) {
        smoothedPitch = null;
        recoveringPitch = false;
        return;
      }

      const pos = b.entity.position;
      const curYaw = typeof b.entity.yaw === 'number' && Number.isFinite(b.entity.yaw) ? b.entity.yaw : 0;
      const curPitch = typeof b.entity.pitch === 'number' && Number.isFinite(b.entity.pitch) ? b.entity.pitch : 0;

      let targetPitch: number | null = null;
      let forceTrackEntity = false;
      const lookEntity = getLookEntity?.();
      if (lookEntity && lookEntity.isValid !== false && lookEntity.position && pos.distanceTo(lookEntity.position) <= 14) {
        const angles = resolveEntityHeadAngles(b, lookEntity);
        if (angles) {
          targetPitch = clampPitch(Math.max(-0.65, Math.min(0.75, angles.pitch)));
          forceTrackEntity = true;
        }
      }

      if (targetPitch === null) {
        if (curPitch < -0.25) {
          recoveringPitch = true;
        }
        if (!recoveringPitch) {
          smoothedPitch = curPitch;
          return;
        }
        const goal = options?.getGoalPoint?.();
        if (goal) {
          const hDist = Math.hypot(goal.x + 0.5 - pos.x, goal.z + 0.5 - pos.z);
          const dy = goal.y - pos.y;
          if (dy < -0.8 && hDist <= 4.5) {
            targetPitch = Math.max(-0.42, Math.min(0.02, Math.atan2(dy, Math.max(1.5, hDist)) * 0.65));
          } else if ((b.entity.velocity?.y ?? 0) < -0.18) {
            targetPitch = -0.12;
          } else {
            targetPitch = 0.01;
          }
        } else {
          targetPitch = 0.01;
        }
      }

      const now = Date.now();
      const basePitch = smoothedPitch !== null && now - lastAdjustedAt <= 400 ? smoothedPitch : curPitch;
      if (forceTrackEntity && Math.abs(basePitch - targetPitch) <= 0.04 && curPitch >= -0.25) {
        smoothedPitch = curPitch;
        return;
      }

      const nextPitch = clampPitch(basePitch + (targetPitch - basePitch) * 0.45);
      smoothedPitch = nextPitch;
      lastAdjustedAt = now;
      if (!forceTrackEntity && Math.abs(nextPitch - targetPitch) < 0.03) {
        recoveringPitch = false;
      }

      try {
        const res = b.look(curYaw, nextPitch, true);
        if (res && typeof (res as Promise<unknown>).catch === 'function') {
          void (res as Promise<unknown>).catch(() => {});
        }
      } catch {
        // ignore mock errors
      }
    };

    b.on('physicsTick', onTick);
    return () => {
      b.removeListener('physicsTick', onTick);
    };
  }

  private attachPassageOpener(
    getTarget: () => Vec | null,
    openedAt: Map<string, number>,
    ctx: Context,
    doorAssistState?: { active: boolean },
  ): () => void {
    const b = this.bot;
    if (typeof b.on !== 'function' || typeof b.removeListener !== 'function' || typeof b.activateBlock !== 'function') {
      return () => {};
    }
    let busy = false;
    let lastScanAt = 0;
    let active = true;
    const onTick = () => {
      if (!active || ctx.signal.aborted) return;
      const target = getTarget();

      // Ladder climb assist: mineflayer-pathfinder sets jump=false & forward=false when
      // nextPoint is vertically above on a ladder. Holding jump while on a ladder (or an
      // open ladder-top trapdoor) climbs smoothly at vanilla speed onto the upper floor.
      const pos = b.entity?.position;
      let onLadderAssisted = false;
      if (pos && target && target.y > pos.y + 0.35 && typeof b.blockAt === 'function' && typeof b.setControlState === 'function') {
        const feetPos = pos.floored();
        const feet = b.blockAt(feetPos, false);
        const head = b.blockAt(feetPos.offset(0, 1, 0), false);
        const below = b.blockAt(feetPos.offset(0, -1, 0), false);
        const onLadder = feet?.name === 'ladder'
          || head?.name === 'ladder'
          || (Boolean(feet?.name && isWoodenTrapdoor(feet.name)) && below?.name === 'ladder');
        if (onLadder) {
          onLadderAssisted = true;
          b.setControlState('jump', true);
          const hdx = target.x + 0.5 - pos.x;
          const hdz = target.z + 0.5 - pos.z;
          const aboveIsLadder = head?.name === 'ladder';
          const ladderTopClear = !aboveIsLadder && (
            (feet?.name === 'ladder' && pos.y >= feetPos.y + 0.8)
            || (feet?.name !== 'ladder' && below?.name === 'ladder')
          );
          if (ladderTopClear && Math.hypot(hdx, hdz) > 0.35) {
            if (typeof b.look === 'function') {
              void b.look(Math.atan2(-hdx, -hdz), 0, true).catch(() => {});
            }
            b.setControlState('forward', true);
          } else {
            // Stay centered inside the ladder shaft while climbing so we don't snag on the floor rim.
            const cx = feetPos.x + 0.5 - pos.x;
            const cz = feetPos.z + 0.5 - pos.z;
            if (Math.hypot(cx, cz) > 0.25 && typeof b.look === 'function') {
              void b.look(Math.atan2(-cx, -cz), 0, true).catch(() => {});
              b.setControlState('forward', true);
            } else {
              b.setControlState('forward', false);
            }
          }
        }
      }

      // Open-door shoulder-clearance assist: an open MC door still leaves a 0.1875-thick
      // door leaf along one side of the 1-block doorway (open gap width = 0.8125 vs bot
      // hitbox width = 0.60). Steering toward the true open-gap center prevents snagging
      // the bot's shoulder on the door leaf when pathfinder aims for dead block center.
      let doorAssistedThisTick = false;
      if (!onLadderAssisted && pos && target && typeof b.blockAt === 'function' && typeof b.setControlState === 'function') {
        const feetPos = pos.floored();
        const doorway = this.findNearbyOpenDoorToPass(pos, feetPos, target);
        if (doorway) {
          doorAssistedThisTick = true;
          const sx = doorway.steerX - pos.x;
          const sz = doorway.steerZ - pos.z;
          if (Math.hypot(sx, sz) > 0.08 && typeof b.look === 'function') {
            void b.look(Math.atan2(-sx, -sz), 0, true).catch(() => {});
          }
          b.setControlState('forward', true);
          b.setControlState('sprint', false);
        }
      }
      if (doorAssistState) doorAssistState.active = doorAssistedThisTick;

      if (busy) return;
      const now = Date.now();
      if (now - lastScanAt < 180) return;
      lastScanAt = now;
      if (b.pathfinder?.isMining?.() || (b as any).targetDigBlock) return;
      const block = this.findBlockingPassage(target, openedAt, now);
      if (!block) return;
      const key = `${block.position.x},${block.position.y},${block.position.z}`;
      openedAt.set(key, now);
      busy = true;
      void b.activateBlock(block).catch(() => {}).finally(() => {
        busy = false;
      });
    };
    b.on('physicsTick', onTick);
    return () => {
      active = false;
      b.removeListener('physicsTick', onTick);
    };
  }

  /** Unbroken, hazard-free run of at least `length` blocks toward `target` on the bot's level. */
  private clearRunAhead(target: Vec, length: number): boolean {
    const b = this.bot;
    const pos = b.entity?.position;
    if (!pos || typeof b.blockAt !== 'function') return false;
    const dx = target.x - pos.x;
    const dz = target.z - pos.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.001) return false;
    const baseY = Math.floor(pos.y);
    for (let d = 1; d <= length; d++) {
      const x = Math.floor(pos.x + (dx / len) * d);
      const z = Math.floor(pos.z + (dz / len) * d);
      try {
        const feet = b.blockAt(new Vec3(x, baseY, z), false);
        const head = b.blockAt(new Vec3(x, baseY + 1, z), false);
        const floor = b.blockAt(new Vec3(x, baseY - 1, z), false);
        if (!feet || !head || !floor) return false;
        if (isDangerBlockName(feet.name) || isDangerBlockName(head.name) || isDangerBlockName(floor.name)) return false;
        if (isWoodenDoor(feet.name) || isFenceGate(feet.name) || isWoodenTrapdoor(feet.name) || isWoodenTrapdoor(head.name)) return false;
        if (feet.boundingBox === 'block' || head.boundingBox === 'block') return false;
        if (floor.boundingBox !== 'block') return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  async followEntity(
    entity: NonNullable<Bot['entity']>,
    distance: number,
    durationMs: number,
    ctx: Context,
    resolveEntity?: () => NonNullable<Bot['entity']>,
  ): Promise<FollowResult> {
    const b = this.bot;
    const removeBrake = this.attachLavaBrake();
    const removeSprint = this.attachCatchUpSprint(distance);
    const openedPassages = new Map<string, number>();
    let liveEntity: NonNullable<Bot['entity']> = entity;
    let liveTargetPos: Vec | null = entity.position ? { x: entity.position.x, y: entity.position.y, z: entity.position.z } : null;
    const doorAssist = { active: false };
    let gazePaused = false;
    const removeDoorOpener = this.attachPassageOpener(() => liveTargetPos, openedPassages, ctx, doorAssist);
    const removeGaze = this.attachNaturalGaze(() => liveEntity, {
      isDoorAssistActive: () => doorAssist.active,
      isPaused: () => gazePaused,
    });
    ctx.cleanup(() => {
      removeBrake();
      removeSprint();
      removeDoorOpener();
      removeGaze();
      b.pathfinder.setGoal(null);
      b.stopDigging?.();
      b.clearControlStates();
    });

    try {
      const stopEdge = Math.max(1.0, distance - 0.3);
      const followRange = Math.max(0.5, distance - 0.5);
      let engaged = true;
      let directSteering = false;
      let prevTargetPos: Vec | undefined = entity.position ? { x: entity.position.x, y: entity.position.y, z: entity.position.z } : undefined;
      b.pathfinder.setGoal(new goals.GoalFollow(entity, followRange), true);
      const end = ctx.deadlineAt ? Math.min(ctx.deadlineAt, Date.now() + durationMs) : Date.now() + durationMs;
      let lastY = b.entity?.position?.y ?? 0;
      let lastRiseAt = Date.now();
      let ascentBackoffUntil = 0;
      let bestGap = Infinity;
      let lastImproveAt = Date.now();
      while (Date.now() < end) {
        const live = resolveEntity ? resolveEntity() : entity;
        liveEntity = live;
        const myPos = b.entity?.position;
        const now = Date.now();
        if (myPos && live?.position) {
          liveTargetPos = { x: live.position.x, y: live.position.y, z: live.position.z };
          const dy = live.position.y - myPos.y;
          const hDist = Math.hypot(live.position.x - myPos.x, live.position.z - myPos.z);
          const gap = Math.hypot(hDist, dy) - distance;
          const targetMoving = prevTargetPos
            ? Math.hypot(live.position.x - prevTargetPos.x, live.position.z - prevTargetPos.z) >= 0.08
            : false;
          prevTargetPos = { x: live.position.x, y: live.position.y, z: live.position.z };

          // Stop only when settled at rest within follow edge; resume immediately once player moves or opens space.
          let justStopped = false;
          if (engaged && hDist <= stopEdge && Math.abs(dy) <= 1.2 && !targetMoving) {
            engaged = false;
            directSteering = false;
            justStopped = true;
            b.pathfinder.setGoal(null);
            b.clearControlStates();
          } else if (!engaged && (hDist > distance + 0.35 || Math.abs(dy) > 1.5)) {
            engaged = true;
            directSteering = false;
            b.pathfinder.setGoal(new goals.GoalFollow(live, followRange), true);
          }

          if (myPos.y > lastY + 0.35) {
            lastY = myPos.y;
            lastRiseAt = Date.now();
          }
          if (gap < bestGap - 0.25) {
            bestGap = gap;
            lastImproveAt = now;
          }

          if (engaged) {
            const checkRun = Math.min(6, Math.max(2, Math.ceil(hDist)));
            const canDirectSteer = Math.abs(dy) <= 1.0
              && hDist > stopEdge
              && hDist <= 14
              && !isImmediateLavaAhead(b)
              && this.clearRunAhead(live.position, checkRun)
              && typeof b.look === 'function';

            if (canDirectSteer) {
              gazePaused = true;
              if (!directSteering) {
                directSteering = true;
                b.pathfinder.setGoal(null);
              }
              const headAngles = resolveEntityHeadAngles(b, live);
              const yaw = headAngles?.yaw ?? Math.atan2(-(live.position.x - myPos.x), -(live.position.z - myPos.z));
              const pitch = headAngles?.pitch ?? 0;
              await b.look(yaw, pitch, true);
              ctx.check();
              b.setControlState?.('forward', true);
              const shouldSprint = hDist > distance + 1.8 && (typeof b.food !== 'number' || b.food > 6);
              b.setControlState?.('sprint', shouldSprint);
              b.setControlState?.('jump', false);
              b.setControlState?.('back', false);
              b.setControlState?.('left', false);
              b.setControlState?.('right', false);
              b.setControlState?.('sneak', false);
            } else {
              gazePaused = false;
              if (directSteering) {
                directSteering = false;
                b.clearControlStates();
                b.pathfinder.setGoal(new goals.GoalFollow(live, followRange), true);
              }
              // A sealed cave can prevent any horizontal progress toward a higher player.
              const stuck = gap > 1.5 && now - lastImproveAt >= this.tuning.followStallMs;
              if (stuck && dy > 1.5 && hDist <= 24 && now >= ascentBackoffUntil
                && now - lastRiseAt >= 450 && end - now >= 1200) {
                const cfg = getProfileConfig(this.currentProfile);
                const node = myPos.floored();
                const canPillar = cfg.allowPillarUp && hDist <= Math.max(distance + 3, 8)
                  && findScaffoldingItem(b) && !peekAscentHazard(b, node.x, node.y, node.z, 1);
                const canDig = cfg.allowDigAscent && typeof b.dig === 'function';
                if (canPillar || canDig) {
                  ctx.check();
                  b.pathfinder.setGoal(null);
                  b.clearControlStates();
                  if (b.pathfinder.isMining?.() || (b as any).targetDigBlock) {
                    b.stopDigging?.();
                    await ctx.sleep(60);
                    ctx.check();
                  }
                  const needed = Math.max(1, Math.ceil(dy - 0.5));
                  let climbed = 0;
                  gazePaused = true;
                  try {
                    if (canPillar) {
                      const maxByTime = Math.max(1, Math.floor((end - Date.now() - 250) / 650));
                      climbed = (await pillarUp(b, Math.min(12, maxByTime, needed), ctx)).climbed;
                      ctx.check();
                    }
                    if (climbed <= 0 && canDig) {
                      const preferDir = hDist > 0
                        ? { x: (live.position.x - myPos.x) / hDist, z: (live.position.z - myPos.z) / hDist }
                        : undefined;
                      climbed = (await ascendStaircase(b, Math.min(4, needed), ctx, {
                        allowTerrainDig: cfg.allowNaturalTerrainDig, stopBefore: end - 300, preferDir,
                      })).climbed;
                      ctx.check();
                    }
                  } finally {
                    gazePaused = false;
                  }
                  lastY = b.entity?.position?.y ?? lastY;
                  lastRiseAt = Date.now();
                  bestGap = Infinity;
                  lastImproveAt = lastRiseAt;
                  if (climbed <= 0) ascentBackoffUntil = lastRiseAt + 1500;
                  if (lastRiseAt < end) b.pathfinder.setGoal(new goals.GoalFollow(live, followRange), true);
                }
              }
            }
          } else {
            // Arrived and waiting beside the player: softly gaze at player's eyes and do a friendly
            // crouch greeting on each newly caught-up stop (15s cooldown, safe flat ground only).
            gazePaused = true;
            if (typeof b.look === 'function') {
              const headAngles = resolveEntityHeadAngles(b, live);
              if (headAngles) {
                const curYaw = typeof b.entity.yaw === 'number' && Number.isFinite(b.entity.yaw) ? b.entity.yaw : headAngles.yaw;
                const curPitch = typeof b.entity.pitch === 'number' && Number.isFinite(b.entity.pitch) ? b.entity.pitch : headAngles.pitch;
                const dYaw = shortestAngleDelta(curYaw, headAngles.yaw);
                const dPitch = headAngles.pitch - curPitch;
                if (justStopped || Math.abs(dYaw) > 0.03 || Math.abs(dPitch) > 0.03) {
                  const factor = justStopped ? 0.65 : 0.45;
                  await b.look(curYaw + dYaw * factor, clampPitch(curPitch + dPitch * factor), true);
                  ctx.check();
                }
              }
            }
            if (justStopped && end - Date.now() >= 450) {
              const lastGreetAt = this.lastFollowGreetAt.get(live.id) ?? -Infinity;
              if (now - lastGreetAt >= 15_000 && isBotEnvironmentSafeForEmote(b, 8) && !isImmediateLavaAhead(b)) {
                this.lastFollowGreetAt.set(live.id, now);
                try {
                  for (let i = 0; i < 2; i++) {
                    ctx.check();
                    if (Date.now() >= end - 50) break;
                    b.setControlState?.('sneak', true);
                    await ctx.sleep(Math.min(130, Math.max(0, end - Date.now())));
                    b.setControlState?.('sneak', false);
                    ctx.check();
                    if (i === 0 && Date.now() < end - 120) {
                      await ctx.sleep(Math.min(110, Math.max(0, end - Date.now())));
                      ctx.check();
                    }
                  }
                } finally {
                  b.setControlState?.('sneak', false);
                }
              }
            }
          }
        }
        await ctx.sleep(Math.min(80, Math.max(0, end - Date.now())));
      }
      return {
        evidence: 'follow_interval_elapsed',
        distance: b.entity.position.distanceTo(entity.position),
        durationMs,
      };
    } finally {
      removeBrake();
      removeSprint();
      removeDoorOpener();
      removeGaze();
    }
  }

  /** pathfinder only sprints on paths it has verified; when far behind, sprint along a checked straight run. */
  private attachCatchUpSprint(distance: number): () => void {
    const b = this.bot;
    if (typeof b.on !== 'function' || typeof b.removeListener !== 'function') return () => {};
    const onTick = () => {
      const live = (b.pathfinder as unknown as { goal?: { entity?: { position: Vec } | null } | null })?.goal?.entity;
      const pos = b.entity?.position;
      const target = live?.position;
      if (!target || !pos || (b.entity as any).onGround === false) return;
      const hDist = Math.hypot(target.x - pos.x, target.z - pos.z);
      if (hDist > distance + 6 && Math.abs(target.y - pos.y) <= 1 && this.clearRunAhead(target, 5)) {
        b.setControlState?.('sprint', true);
      }
    };
    b.on('physicsTick', onTick);
    return () => {
      b.removeListener('physicsTick', onTick);
    };
  }

  async pillarUp(levels: number, ctx: Context) {
    return pillarUp(this.bot, levels, ctx);
  }
}
