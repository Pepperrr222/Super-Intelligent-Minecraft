import { z } from 'zod';
import { SkillRunError, type SkillContext, type SkillDefinition, type SkillRunResult } from './skill-runtime.js';
import { HOSTILE_MOB_NAMES } from './observation.js';
import {
  DEFAULT_COMBAT_SAFETY,
  PASSIVE_HUNT_ANIMALS,
  isEntityProtected,
  isPlayerEntity,
} from './combat/profiles.js';
import { scoreThreat } from './combat/tactics.js';

type Point = { x: number; y: number; z: number };

type SnapshotEntity = {
  ref: string;
  id?: number;
  name?: string;
  type?: string;
  entityKind?: string;
  username?: string;
  position: Point;
  droppedItem?: { known?: boolean; name?: string; count?: number };
};

type Snapshot = {
  version: string;
  sessionId: string;
  dimension: string;
  health?: number;
  position: Point;
  inventory: Array<{ name: string; count: number }>;
  entities: SnapshotEntity[];
};

const targetRef = z.string().uuid();
const itemName = z.string().min(1).max(100);

export const combatEngageParams = z.object({
  mode: z.enum(['clear_hostiles', 'target', 'hunt', 'defend_player']).default('clear_hostiles'),
  targetRef: targetRef.optional(),
  entityNames: z.array(itemName).min(1).max(8).optional(),
  protectPlayer: z.string().trim().min(1).max(32).optional(),
  count: z.number().int().min(1).max(8).default(3),
  radius: z.number().int().min(4).max(24).default(14),
  durationMs: z.number().int().min(1000).max(30_000).default(15_000),
  collectDrops: z.boolean().default(true),
  retreatHealth: z.number().min(0).max(19).default(6),
  allowFriendlyTargets: z.boolean().default(false),
  allowPlayerTarget: z.boolean().default(false),
  playerSweepGuardDistance: z.number().min(0).max(6).default(2),
}).strict();

export type CombatEngageParams = z.infer<typeof combatEngageParams>;

const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function inventoryCounts(snapshot: Snapshot): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of snapshot.inventory ?? []) {
    if (!item?.name || !Number.isFinite(item.count) || item.count <= 0) continue;
    counts[item.name] = (counts[item.name] ?? 0) + item.count;
  }
  return counts;
}

function gainDelta(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
  const gained: Record<string, number> = {};
  for (const [item, count] of Object.entries(after)) {
    const diff = count - (before[item] ?? 0);
    if (diff > 0) gained[item] = diff;
  }
  return gained;
}

function observe(ctx: SkillContext, original?: Snapshot, radius = 16): Snapshot {
  const snap = ctx.query<Snapshot>({ type: 'snapshot', radius });
  if (snap.version !== '1.21.1') throw new SkillRunError('UNSUPPORTED_VERSION', '伙伴技能目前仅适配 1.21.1');
  if (!snap.sessionId || !snap.dimension || !snap.position || !Array.isArray(snap.inventory)) {
    throw new SkillRunError('OBSERVATION_INCOMPLETE', '战斗所需世界状态不完整');
  }
  if (original && (snap.sessionId !== original.sessionId || snap.dimension !== original.dimension)) {
    throw new SkillRunError('WORLD_CHANGED', '连接或维度已改变，战斗停止并保留已有结果');
  }
  return snap;
}

const isHostileCandidate = (entity: SnapshotEntity) =>
  entity.type === 'hostile' || (typeof entity.name === 'string' && HOSTILE_MOB_NAMES.has(entity.name));

async function pickupCombatDrops(
  ctx: SkillContext,
  before: Snapshot,
  origin: Point,
  maxTargets = 4,
): Promise<number> {
  const observed = ctx.query<{
    targets?: Array<{ ref?: string; entityKind?: string; position?: Point; droppedItem?: { known?: boolean; name?: string } }>;
  }>({
    type: 'observe_targets',
    entityKinds: ['item'],
    entities: true,
    radius: 10,
    limit: 16,
  });
  const drops = (observed.targets ?? [])
    .filter(t => t.entityKind === 'item' && t.ref && t.position && dist(origin, t.position) <= 10)
    .sort((a, b) => dist(origin, a.position!) - dist(origin, b.position!))
    .slice(0, maxTargets);

  let picked = 0;
  for (const drop of drops) {
    ctx.check();
    try {
      await ctx.execute({ type: 'operate', operation: { type: 'navigate', targetRef: drop.ref!, range: 1 } }, { timeoutMs: 8000 });
      await ctx.execute({ type: 'operate', operation: { type: 'wait', durationMs: 300 } });
      picked++;
    } catch (err) {
      if (err instanceof SkillRunError && ['CANCELLED', 'DEADLINE_EXCEEDED', 'SKILL_ACTION_LIMIT', 'SKILL_ACTION_BUDGET'].includes(err.code)) {
        throw err;
      }
      break;
    }
    observe(ctx, before);
  }
  return picked;
}

export const v2CombatEngageSkill: SkillDefinition<CombatEngageParams> = {
  id: 'combat_engage',
  description: '通用实战战斗技能：支持清怪(clear_hostiles)、打击指定目标(target)、狩猎食物动物(hunt)和贴身护卫玩家(defend_player)；自动换装护甲盾牌与武器、按1.9+冷却挥刀、举盾挡箭/拉扯苦力怕、残血撤退吃食并按需拾取战利品',
  supportedVersions: ['1.21.1'],
  risk: 'low',
  idempotent: false,
  inputSchema: combatEngageParams,
  requiredCapabilities: ['observe', 'navigate', 'attack_once'],
  async run(params, ctx): Promise<SkillRunResult> {
    const before = observe(ctx, undefined, Math.min(24, Math.max(16, params.radius)));
    const beforeCounts = inventoryCounts(before);
    const safetyPolicy = {
      ...DEFAULT_COMBAT_SAFETY,
      protectPlayers: !params.allowPlayerTarget,
      protectOwners: false,
      protectNeutralAndPets: !params.allowFriendlyTargets,
      playerSweepGuardDistance: params.playerSweepGuardDistance,
      retreatHealth: params.retreatHealth,
      owners: params.protectPlayer ? [params.protectPlayer] : [],
    };
    const explicitNames = params.entityNames?.length ? new Set(params.entityNames) : undefined;
    const huntNames = explicitNames ?? PASSIVE_HUNT_ANIMALS;
    const startedAt = Date.now();
    const deadline = startedAt + params.durationMs;

    let defeated = 0;
    let totalSwings = 0;
    let totalShieldBlocks = 0;
    let totalFoodsEaten = 0;
    let retreatedLowHealth = false;
    const engagedNames: string[] = [];
    const seenLostIds = new Set<string>();

    const buildOutput = (currentSnap: Snapshot, lastOutcome?: string) => {
      const gained = gainDelta(beforeCounts, inventoryCounts(currentSnap));
      return {
        skillId: 'combat_engage',
        mode: params.mode,
        defeated,
        requestedCount: params.count,
        swings: totalSwings,
        shieldBlocks: totalShieldBlocks,
        foodsEaten: totalFoodsEaten,
        retreatedLowHealth,
        engagedTargets: engagedNames,
        ...(lastOutcome ? { lastOutcome } : {}),
        collection: { source: 'combat_engage' as const, items: gained },
      };
    };

    const runEngagement = async (target: SnapshotEntity, originForDrops: Point) => {
      const remainingMs = Math.max(1500, Math.min(12_000, deadline - Date.now()));
      const curHealth = typeof before.health === 'number' && Number.isFinite(before.health) ? before.health : undefined;
      // When the player explicitly orders a fight while already at low HP (> 2), avoid insta-quitting in 1ms with 0 swings.
      const effectiveRetreatHealth = (params.mode !== 'hunt' && curHealth !== undefined && curHealth <= params.retreatHealth && curHealth > 2)
        ? Math.min(params.retreatHealth, Math.max(1.5, Math.floor(curHealth - 1)))
        : params.retreatHealth;
      ctx.report('接敌交战', { mode: params.mode, target: target.name ?? target.username ?? 'entity' });
      const res = await ctx.execute({
        type: 'operate',
        operation: {
          type: 'engage_entity',
          targetRef: target.ref,
          durationMs: remainingMs,
          retreatHealth: effectiveRetreatHealth,
          allowShield: true,
          allowEat: true,
          allowPlayerTarget: params.mode === 'target' ? true : params.allowPlayerTarget,
          playerSweepGuardDistance: params.playerSweepGuardDistance,
        },
      }, { timeoutMs: remainingMs + 5000 });
      const data = (res.data ?? {}) as Record<string, any>;
      totalSwings += typeof data.swings === 'number' ? data.swings : 0;
      totalShieldBlocks += typeof data.shieldBlocks === 'number' ? data.shieldBlocks : 0;
      totalFoodsEaten += typeof data.foodsEaten === 'number' ? data.foodsEaten : 0;
      engagedNames.push(String(data.targetName ?? target.name ?? 'entity'));
      if (data.outcome === 'retreated_low_health') {
        retreatedLowHealth = true;
      }
      if (data.targetGone === true || data.outcome === 'target_gone') {
        defeated++;
        if (params.collectDrops && Date.now() < deadline) {
          await pickupCombatDrops(ctx, before, originForDrops, 3);
        }
      }
      return data;
    };

    if (params.mode === 'target') {
      let target = params.targetRef
        ? before.entities.find(e => e.ref === params.targetRef)
        : undefined;
      if (!target && explicitNames) {
        target = before.entities
          .filter(e => e.position && typeof e.name === 'string' && explicitNames.has(e.name))
          .filter(e => !isEntityProtected(e, safetyPolicy, true))
          .sort((a, b) => dist(before.position, a.position) - dist(before.position, b.position))[0];
      }
      if (!target) {
        return {
          status: 'blocked',
          output: buildOutput(before),
          error: { code: 'TARGET_NOT_FOUND', message: '未在感知范围内找到指定战斗目标' },
        };
      }
      const data = await runEngagement(target, target.position);
      const after = observe(ctx, before);
      return {
        status: retreatedLowHealth ? 'partial' : 'succeeded',
        output: buildOutput(after, String(data.outcome ?? '')),
        ...(retreatedLowHealth ? { error: { code: 'RETREATED_LOW_HEALTH', message: '血量过低，已撤离并暂停继续接战' } } : {}),
      };
    }

    if (params.mode === 'defend_player') {
      if (!params.protectPlayer) {
        return {
          status: 'failed',
          output: buildOutput(before),
          error: { code: 'INVALID_ARGUMENT', message: 'defend_player 模式必须提供 protectPlayer 玩家名' },
        };
      }
      while (Date.now() < deadline && !retreatedLowHealth) {
        ctx.check();
        const snap = observe(ctx, before, Math.min(24, Math.max(16, params.radius)));
        const playerEntity = snap.entities.find(
          e => isPlayerEntity(e) && e.username?.toLowerCase() === params.protectPlayer!.toLowerCase(),
        );
        if (!playerEntity) {
          return {
            status: defeated > 0 ? 'partial' : 'blocked',
            output: buildOutput(snap),
            error: { code: 'PLAYER_NOT_OBSERVED', message: `护卫范围内未找到玩家 ${params.protectPlayer}` },
          };
        }
        const threats = snap.entities
          .filter(e => e.position && dist(playerEntity.position, e.position) <= params.radius)
          .filter(e => (explicitNames ? typeof e.name === 'string' && explicitNames.has(e.name) : isHostileCandidate(e)))
          .filter(e => !isEntityProtected(e, safetyPolicy, Boolean(explicitNames)))
          .sort((a, b) => scoreThreat(snap.position, b, playerEntity.position) - scoreThreat(snap.position, a, playerEntity.position));

        if (threats.length > 0) {
          await runEngagement(threats[0]!, threats[0]!.position);
          continue;
        }
        if (dist(snap.position, playerEntity.position) > 4.0) {
          await ctx.execute({ type: 'operate', operation: { type: 'navigate', targetRef: playerEntity.ref, range: 2 } }, { timeoutMs: 6000 });
        } else {
          await ctx.execute({ type: 'operate', operation: { type: 'wait', durationMs: Math.min(400, Math.max(50, deadline - Date.now())) } });
        }
      }
      const after = observe(ctx, before);
      return {
        status: retreatedLowHealth ? 'partial' : 'succeeded',
        output: buildOutput(after),
        ...(retreatedLowHealth ? { error: { code: 'RETREATED_LOW_HEALTH', message: '血量过低，已暂停护卫撤退保命' } } : {}),
      };
    }

    // clear_hostiles or hunt
    const isHunt = params.mode === 'hunt';
    while (defeated < params.count && Date.now() < deadline && !retreatedLowHealth) {
      ctx.check();
      const snap = observe(ctx, before, Math.min(24, Math.max(16, params.radius)));
      const candidates = snap.entities
        .filter(e => e.position && !seenLostIds.has(e.ref) && dist(snap.position, e.position) <= params.radius)
        .filter(e => isHunt
          ? (typeof e.name === 'string' && huntNames.has(e.name))
          : (explicitNames ? typeof e.name === 'string' && explicitNames.has(e.name) : isHostileCandidate(e)))
        .filter(e => !isEntityProtected(e, safetyPolicy, isHunt || Boolean(explicitNames)));

      if (!candidates.length) break;

      const sorted = isHunt
        ? candidates.sort((a, b) => dist(snap.position, a.position) - dist(snap.position, b.position))
        : candidates.sort((a, b) => scoreThreat(snap.position, b) - scoreThreat(snap.position, a));

      const chosen = sorted[0]!;
      const data = await runEngagement(chosen, chosen.position);
      if (data.outcome === 'target_out_of_range' || data.outcome === 'timeout') {
        seenLostIds.add(chosen.ref);
      }
    }

    const after = observe(ctx, before);
    if (retreatedLowHealth) {
      return {
        status: defeated > 0 ? 'partial' : 'blocked',
        output: buildOutput(after, 'retreated_low_health'),
        error: { code: 'RETREATED_LOW_HEALTH', message: '战斗中生命值过低，已撤退保命并暂停接战' },
      };
    }
    if (defeated === 0 && totalSwings === 0) {
      return {
        status: 'blocked',
        output: buildOutput(after),
        error: {
          code: isHunt ? 'NO_HUNT_TARGET' : 'NO_HOSTILES_FOUND',
          message: isHunt ? '附近范围内没有可狩猎的目标生物' : '附近范围内没有可清理的敌对生物',
        },
      };
    }
    return {
      status: defeated >= params.count ? 'succeeded' : 'partial',
      output: buildOutput(after),
    };
  },
};
