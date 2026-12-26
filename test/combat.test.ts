import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Vec3 } from 'vec3';
import { fixture, makeItem, tick } from './fixtures.js';
import {
  decideCombatTactic,
  getWeaponCooldownMs,
  isEntityProtected,
  selectBestMeleeWeapon,
} from '../src/combat/index.js';
import { ActionController } from '../src/controller.js';
import { createCompanionSkills, companionSkillSchema, companionSkillBudget } from '../src/companion-skills.js';
import { availableOperations } from '../src/basic-operations.js';
import { collectionFromTask } from '../src/collection-ledger.js';
import { Observations } from '../src/observation.js';
import { SurvivalReflex } from '../src/survival.js';
import type { ActionError } from '../src/executor.js';

function makeFlatGround(bot: any, hazardCells = new Map<string, string>()) {
  bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    const haz = hazardCells.get(`${x},${y},${z}`);
    if (haz) {
      return { name: haz, position: new Vec3(x, y, z), boundingBox: haz === 'lava' ? 'empty' : 'block', stateId: 2 };
    }
    if (y === 63) {
      return { name: 'stone', position: new Vec3(x, y, z), boundingBox: 'block', stateId: 1 };
    }
    return { name: 'air', position: new Vec3(x, y, z), boundingBox: 'empty', stateId: 0 };
  };
}

test('weapon stats, DPS weapon selection, and flexible target protection work cleanly', () => {
  assert.equal(getWeaponCooldownMs('iron_sword'), 625);
  assert.equal(getWeaponCooldownMs('iron_axe'), 1110);
  assert.equal(getWeaponCooldownMs(null), 500);

  assert.equal(
    selectBestMeleeWeapon([
      { name: 'wooden_sword', count: 1 },
      { name: 'iron_sword', count: 1 },
      { name: 'stone_axe', count: 1 },
    ]),
    'iron_sword',
  );
  assert.equal(
    selectBestMeleeWeapon([
      { name: 'stone_axe', count: 1 },
      { name: 'wooden_sword', count: 1 },
    ]),
    'stone_axe',
  );

  const playerAlice = { type: 'player', name: 'player', username: 'Doctor_Pepper' };
  const playerBob = { type: 'player', name: 'player', username: 'Bob' };
  const villager = { type: 'passive', name: 'villager' };
  const zombie = { type: 'hostile', name: 'zombie' };

  // Default policy protects neutral villagers/golems, allows player targeting, and still supports opt-in protection
  assert.equal(isEntityProtected(playerAlice, {}), false);
  assert.equal(isEntityProtected(villager, {}), true);
  assert.equal(isEntityProtected(zombie, {}), false);

  // Explicit target or allowFriendlyTargets overrides neutral protection; opt-in protectPlayers/protectOwners still applies when configured
  assert.equal(isEntityProtected(villager, {}, true), false);
  assert.equal(isEntityProtected(villager, { protectNeutralAndPets: false }, false), false);
  assert.equal(
    isEntityProtected(playerAlice, { protectPlayers: true }, true),
    true,
  );
  assert.equal(
    isEntityProtected(playerAlice, { protectPlayers: false, protectOwners: true, owners: ['Doctor_Pepper'] }, false),
    true,
  );
  assert.equal(
    isEntityProtected(playerBob, { protectPlayers: false, protectOwners: true, owners: ['Doctor_Pepper'] }, false),
    false,
  );
});

test('decideCombatTactic handles cooldowns, shields, creeper kiting, safe strafing, and heal-retreat', () => {
  const base = {
    now: 2000,
    elapsedMs: 1000,
    health: 20,
    food: 20,
    retreatHealth: 6,
    reengageHealth: 12,
    retreating: false,
    targetName: 'zombie',
    targetDist: 2.5,
    eyeDist: 2.3,
    awayYaw: 0,
    cooldownMs: 625,
    lastHitAt: 1000,
    allowShield: true,
    hasShield: true,
    allowEat: true,
    bestFood: 'cooked_beef',
    playerTooClose: false,
    rangedNearby: false,
    safeLeft: true,
    safeRight: true,
    safeBack: true,
  };

  // Cooldown ready -> melee_strike
  assert.deepEqual(decideCombatTactic(base), { kind: 'melee_strike', sprintTap: true });

  // Cooldown remaining > 220ms with shield -> shield_block
  assert.deepEqual(
    decideCombatTactic({ ...base, now: 1200 }),
    { kind: 'shield_block', faceTarget: true },
  );

  // Ranged skeleton closing in during periodic block window -> shield_block
  assert.deepEqual(
    decideCombatTactic({ ...base, targetName: 'skeleton', targetDist: 8, eyeDist: 8, elapsedMs: 200 }),
    { kind: 'shield_block', faceTarget: true },
  );

  // Creeper just struck -> kite backwards with shield
  const kite = decideCombatTactic({ ...base, targetName: 'creeper', now: 1300, lastHitAt: 1000, targetDist: 2.8 });
  assert.equal(kite.kind, 'creeper_kite');

  // Low health close -> retreat; once spaced >= 3.6 with food -> eat
  assert.equal(
    decideCombatTactic({ ...base, health: 5, targetDist: 2.2, food: 14 }).kind,
    'retreat',
  );
  assert.deepEqual(
    decideCombatTactic({ ...base, health: 5, targetDist: 4.5, food: 14, retreating: true }),
    { kind: 'eat', item: 'cooked_beef' },
  );

  // Too close (< 2.1) with lava on right -> strafes left + backstep
  const strafe = decideCombatTactic({
    ...base,
    elapsedMs: 1500, // normally wants right
    allowShield: false,
    lastHitAt: 1900,
    targetDist: 1.8,
    eyeDist: 1.8,
    safeRight: false,
    safeLeft: true,
  });
  assert.deepEqual(strafe, { kind: 'strafe_and_space', strafe: 'left', back: true });
});

test('engage_entity equips loadout, paces hits by weapon cooldown, lowers shield on cancel, and ends on target death', async () => {
  const f = fixture('1.21.1');
  makeFlatGround(f.bot);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.slots[9] = makeItem('iron_chestplate', 1, 9);
  f.slots[10] = makeItem('shield', 1, 10);
  f.slots[11] = makeItem('iron_sword', 1, 11);

  let swings = 0;
  let shieldActive = false;
  let shieldDeactivatedCount = 0;
  const equipped: string[] = [];

  f.bot.equip = async (item: any, dest: string) => {
    equipped.push(`${item.name}->${dest}`);
    if (dest === 'hand') f.bot.heldItem = item;
    if (dest === 'torso') f.slots[6] = item;
    if (dest === 'off-hand') f.slots[45] = item;
  };
  f.bot.lookAt = async () => {};
  f.bot.activateItem = (offHand?: boolean) => {
    if (offHand) shieldActive = true;
  };
  f.bot.deactivateItem = () => {
    if (shieldActive) shieldDeactivatedCount++;
    shieldActive = false;
  };
  f.bot.entities[50] = {
    id: 50,
    name: 'zombie',
    type: 'hostile',
    isValid: true,
    height: 1.95,
    position: new Vec3(2.2, 64, 0.5),
  };
  f.bot.attack = (target: any) => {
    assert.equal(shieldActive, false, 'shield MUST be lowered before attacking');
    swings++;
    if (swings >= 2) {
      target.isValid = false;
      delete f.bot.entities[50];
    }
  };

  try {
    const res = await f.actions.execute({
      type: 'engage_entity',
      entityId: 50,
      durationMs: 4000,
    });
    assert.equal(res.status, 'succeeded');
    const data = res.data as any;
    assert.equal(data.outcome, 'target_gone');
    assert.equal(data.targetGone, true);
    assert.equal(swings, 2);
    assert.equal(shieldActive, false);
    assert.ok(data.shieldBlocks >= 1, 'should have raised shield during 625ms weapon cooldown');
    assert.ok(shieldDeactivatedCount >= 1);
    assert.ok(equipped.includes('iron_chestplate->torso'));
    assert.ok(equipped.includes('shield->off-hand'));
    assert.ok(equipped.includes('iron_sword->hand'));

    // Cancellation mid-combat immediately lowers shield and releases controls
    f.bot.entities[51] = {
      id: 51,
      name: 'skeleton',
      type: 'hostile',
      isValid: true,
      height: 1.95,
      position: new Vec3(5.5, 64, 0.5),
    };
    const ac = new AbortController();
    const pending = f.actions.execute(
      { type: 'engage_entity', entityId: 51, durationMs: 5000 },
      { signal: ac.signal },
    );
    setTimeout(() => ac.abort(), 140);
    const cancelled = await pending;
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(shieldActive, false, 'shield must be lowered on cancellation');
  } finally {
    f.actions.dispose();
  }
});

test('combat_engage skill clears hostiles, hunts food with verified collection ledger, defends player, and allows explicit target', async () => {
  const f = fixture('1.21.1');
  makeFlatGround(f.bot);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.slots[9] = makeItem('iron_sword', 1, 9);

  f.bot.equip = async (item: any, dest: string) => {
    if (dest === 'hand') f.bot.heldItem = item;
  };
  f.bot.lookAt = async () => {};
  f.bot.pathfinder.goto = async (goal: any) => {
    f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
    for (const [id, ent] of Object.entries(f.bot.entities) as Array<[string, any]>) {
      if (ent.name === 'item' && ent.position.distanceTo(f.bot.entity.position) < 1.5) {
        const drop = ent.getDroppedItem?.();
        if (drop?.name === 'cooked_beef') {
          f.slots[10] = makeItem('cooked_beef', (f.slots[10]?.count ?? 0) + drop.count, 10);
        }
        delete f.bot.entities[id];
      }
    }
  };
  f.bot.entities = {
    1: { id: 1, type: 'hostile', name: 'zombie', isValid: true, height: 1.95, position: new Vec3(2.0, 64, 0.5) },
    2: { id: 2, type: 'passive', name: 'cow', isValid: true, height: 1.4, position: new Vec3(2.3, 64, 0.5) },
    3: { id: 3, type: 'passive', name: 'iron_golem', isValid: true, height: 2.7, position: new Vec3(2.1, 64, 0.5) },
  };
  f.bot.attack = (target: any) => {
    target.isValid = false;
    delete f.bot.entities[target.id];
    if (target.name === 'cow') {
      f.bot.entities[99] = {
        id: 99,
        name: 'item',
        type: 'object',
        isValid: true,
        position: new Vec3(2.0, 64, 0.5),
        getDroppedItem: () => ({ name: 'cooked_beef', count: 2 }),
      };
    }
  };

  const controller = new ActionController(f.actions, createCompanionSkills());
  const runSkill = (input: unknown) => {
    const skill = companionSkillSchema.parse(input);
    return controller.execute({
      taskId: randomUUID(),
      planRevision: 1,
      deadline: Date.now() + 10_000,
      step: {
        id: 'combat-step',
        actions: [],
        skill,
        operationPolicy: { allowed: availableOperations('1.21.1'), maxActions: companionSkillBudget(skill) },
      },
    });
  };

  try {
    // 1. clear_hostiles defeats zombie and leaves cow & iron_golem alone
    const clearRes = await runSkill({
      id: 'combat_engage',
      params: { mode: 'clear_hostiles', count: 1, collectDrops: false, durationMs: 4000 },
    });
    assert.equal(clearRes.status, 'ok');
    assert.equal((clearRes.data as any).output.defeated, 1);
    assert.ok(f.bot.entities[2], 'cow must stay alive during clear_hostiles');
    assert.ok(f.bot.entities[3], 'iron_golem must stay alive by default');

    // 2. hunt cow collects cooked_beef and reports verified collection_ledger credit
    const huntRes = await runSkill({
      id: 'combat_engage',
      params: { mode: 'hunt', entityNames: ['cow'], count: 1, collectDrops: true, durationMs: 4000 },
    });
    assert.equal(huntRes.status, 'ok');
    assert.deepEqual(collectionFromTask({ stepResults: [huntRes] }), { cooked_beef: 2 });

    // 3. target mode with explicit entityNames overrides default neutral protection when asked by player
    const explicitRes = await runSkill({
      id: 'combat_engage',
      params: { mode: 'target', entityNames: ['iron_golem'], collectDrops: false, durationMs: 4000 },
    });
    assert.equal(explicitRes.status, 'ok');
    assert.equal((explicitRes.data as any).output.defeated, 1);
    assert.equal(f.bot.entities[3], undefined);
  } finally {
    f.actions.dispose();
  }
});

test('SurvivalReflex raises off-hand shield against ranged skeleton without firing distress escalation', () => {
  const { bot } = fixture('1.21.1');
  bot.entity.position = new Vec3(0, 64, 0);
  (bot.entity as any).height = 1.62;
  bot.inventory.slots[45] = makeItem('shield', 1, 45);
  bot.entities = {
    8: { id: 8, type: 'hostile', name: 'skeleton', isValid: true, position: new Vec3(7, 64, 0) },
  };
  const observations = new Observations(bot);
  try {
    const snap = observations.snapshot(8);
    assert.ok(snap.combatThreat?.rangedThreat);
    assert.equal(snap.combatThreat?.rangedThreat?.name, 'skeleton');

    const reflex = new SurvivalReflex();
    const plan = reflex.detect(snap as any, 1000);
    assert.equal(plan?.stimulus, 'shield_block');
    assert.equal(reflex.recentCount(1000), 0, 'shield block is non-distress');
    assert.equal(plan?.operations[1]?.type, 'use_item');
    assert.equal((plan?.operations[1] as any).offHand, true);
  } finally {
    observations.dispose();
  }
});

test('SurvivalReflex stops low_health retreat when confirmed threat-free and resumes on new damage', () => {
  const reflex = new SurvivalReflex();
  const calmReading = {
    health: 4.33,
    food: 16,
    oxygen: 20,
    inWater: false,
    inLava: false,
    onFire: false,
    headBlock: 'air',
    feetBlock: 'air',
    combatThreat: null,
    safeEscape: null,
    safeRetreatDirections: { back: false, left: true, right: true, forward: false },
    inventory: [{ name: 'netherite_axe', count: 1 }],
  };
  assert.equal(reflex.detect(calmReading, 1000), undefined, 'must not loop random retreat when confirmed threat-free and food unavailable');

  const hitReading = { ...calmReading, health: 3.33 };
  const afterHit = reflex.detect(hitReading, 1500);
  assert.equal(afterHit?.stimulus, 'low_health', 'must immediately resume low_health retreat when damage occurs');

  const activeThreat = {
    ...hitReading,
    combatThreat: { nearbyHostileCount: 1, hasExplosiveOrBoss: false, creeperClose: false, loneTarget: null },
  };
  const nextRetreat = reflex.detect(activeThreat, 1850);
  assert.equal(nextRetreat?.stimulus, 'low_health', 'must allow continuous 300ms retreat pacing against active threat');
});

test('SurvivalReflex dispatches engage_entity for mid-range armed counterattack (spider / wither_skeleton at 3-8 blocks)', () => {
  const { bot, slots } = fixture('1.21.1');
  bot.entity.position = new Vec3(0, 64, 0);
  (bot.entity as any).height = 1.62;
  bot.health = 16;
  bot.food = 18;
  slots[36] = makeItem('netherite_axe', 1, 36);
  bot.entities = {
    12: { id: 12, type: 'hostile', name: 'wither_skeleton', isValid: true, position: new Vec3(6.5, 64, 0) },
  };
  const observations = new Observations(bot);
  try {
    const snap = observations.snapshot(8);
    assert.equal(snap.combatThreat?.loneTarget, null, '6.5 blocks is beyond close-range loneTarget (<=2.95)');
    assert.equal(snap.combatThreat?.nearestEngageTarget?.name, 'wither_skeleton');

    const reflex = new SurvivalReflex();
    // Active goal + hurt recently triggers immediate mid-range counterattack via CombatEngine
    reflex.detect({ ...snap, hasActiveGoal: true, health: 16 } as any, 1000);
    const plan = reflex.detect({ ...snap, hasActiveGoal: true, health: 14 } as any, 1200);
    assert.equal(plan?.stimulus, 'self_defense');
    assert.equal(plan?.operations[0]?.type, 'engage_entity');
    assert.equal((plan?.operations[0] as any).targetRef, snap.combatThreat?.nearestEngageTarget?.ref);
  } finally {
    observations.dispose();
  }
});

test('SurvivalReflex uses fast 150ms retreat cooldown when creeper is close', () => {
  const reflex = new SurvivalReflex();
  const reading = {
    health: 18,
    food: 18,
    oxygen: 20,
    inWater: false,
    inLava: false,
    onFire: false,
    combatThreat: { nearbyHostileCount: 1, hasExplosiveOrBoss: true, creeperClose: true, loneTarget: null },
    safeRetreatDirections: { back: true, left: true, right: true, forward: false },
  };
  assert.equal(reflex.detect(reading, 1000)?.stimulus, 'low_health');
  assert.equal(reflex.detect(reading, 1100), undefined, 'still within 150ms creeper burst cooldown');
  assert.equal(reflex.detect(reading, 1200)?.stimulus, 'low_health', 'creeper retreat must re-fire after 150ms instead of 2000ms');
});

test('CombatEngine keeps chase pathfinder goal and retreat sprint active without clearing control states every 50ms tick', async () => {
  const f = fixture('1.21.1');
  makeFlatGround(f.bot);
  f.bot.entity.position = new Vec3(0, 64, 0);
  (f.bot.entity as any).height = 1.62;
  f.bot.health = 20;
  f.bot.food = 20;
  f.slots[36] = makeItem('iron_sword', 1, 36);
  f.bot.heldItem = f.slots[36];
  f.bot.equip = async () => {};
  f.bot.look = async () => {};
  f.bot.lookAt = async () => {};

  let clearCount = 0;
  const setGoals: Array<unknown> = [];
  const controlStateCalls: Array<{ key: string; val: boolean }> = [];
  const origClear = f.bot.clearControlStates.bind(f.bot);
  const origSetControl = f.bot.setControlState.bind(f.bot);
  f.bot.clearControlStates = () => { clearCount++; origClear(); };
  f.bot.setControlState = (key: string, val: boolean) => {
    controlStateCalls.push({ key, val });
    origSetControl(key, val);
  };
  (f.bot.pathfinder as any).setGoal = (goal: unknown) => { setGoals.push(goal); };
  f.bot.entities = {
    21: { id: 21, type: 'hostile', name: 'zombie', isValid: true, height: 1.95, position: new Vec3(7, 64, 0) },
  };

  try {
    // 1. Multi-tick chase: ~220ms (~4-5 ticks at 50ms) -> must only clear on entry (1), never on subsequent ticks
    let clearCountDuringRun = -1;
    const timer1 = setTimeout(() => {
      clearCountDuringRun = clearCount;
      f.bot.entities[21].isValid = false;
    }, 220);
    const resChase = await f.actions.execute({
      type: 'engage_entity',
      entityId: 21,
      durationMs: 2000,
    });
    clearTimeout(timer1);
    assert.equal(resChase.status, 'succeeded');
    assert.equal((resChase.data as any).outcome, 'target_gone');
    assert.equal(clearCountDuringRun, 1, `chase should only clear control states once on entry during multi-tick run, got ${clearCountDuringRun}`);
    assert.ok(clearCount <= 3, `chase total entry+exit clears should be <= 3, got ${clearCount}`);
    assert.equal(setGoals.length, 2, 'chase should set GoalFollow once on entry and null once on exit');
    assert.ok(setGoals[0] !== null && setGoals[1] === null);

    // 2. Multi-tick retreat: ~220ms -> keeps forward + sprint active without clearing control states on every tick
    clearCount = 0;
    clearCountDuringRun = -1;
    controlStateCalls.length = 0;
    f.bot.health = 4;
    f.bot.food = 18;
    f.bot.entities[22] = { id: 22, type: 'hostile', name: 'zombie', isValid: true, height: 1.95, position: new Vec3(3.0, 64, 0) };
    const timer2 = setTimeout(() => {
      clearCountDuringRun = clearCount;
      f.bot.entities[22].isValid = false;
    }, 220);
    const resRetreat = await f.actions.execute({
      type: 'engage_entity',
      entityId: 22,
      durationMs: 2000,
      retreatHealth: 6,
      allowShield: false,
    });
    clearTimeout(timer2);
    assert.equal(resRetreat.status, 'succeeded');
    assert.equal(clearCountDuringRun, 1, `retreat should only clear control states once on entry during multi-tick run, got ${clearCountDuringRun}`);
    assert.ok(clearCount <= 3, `retreat total entry+exit clears should be <= 3, got ${clearCount}`);
    const forwardCalls = controlStateCalls.filter(c => c.key === 'forward');
    const sprintCalls = controlStateCalls.filter(c => c.key === 'sprint');
    assert.ok(forwardCalls.length >= 2 && forwardCalls.every(c => c.val === true));
    assert.ok(sprintCalls.length >= 2 && sprintCalls.every(c => c.val === true));
  } finally {
    f.actions.dispose();
  }
});

test('combat_engage target mode strikes an authorized player target without PLAYER_DAMAGE_RISK', async () => {
  const f = fixture('1.21.1');
  makeFlatGround(f.bot);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  (f.bot.entity as any).height = 1.62;
  f.slots[36] = makeItem('iron_sword', 1, 36);
  f.bot.heldItem = f.slots[36];
  f.bot.equip = async () => {};
  f.bot.lookAt = async () => {};
  let hits = 0;
  f.bot.entities = {
    77: { id: 77, type: 'player', name: 'player', username: 'Doctor_Pepper', isValid: true, height: 1.8, position: new Vec3(2.0, 64, 0.5) },
  };
  f.bot.attack = (target: any) => {
    if (target.id === 77) {
      hits++;
      target.isValid = false;
      delete f.bot.entities[77];
    }
  };
  const snap = f.actions.query({ type: 'snapshot', radius: 16 }) as any;
  const playerRef = snap.data.entities.find((e: any) => e.username === 'Doctor_Pepper')?.ref;
  assert.ok(playerRef);

  const controller = new ActionController(f.actions, createCompanionSkills());
  const skill = companionSkillSchema.parse({
    id: 'combat_engage',
    params: { mode: 'target', targetRef: playerRef, count: 1, collectDrops: false, durationMs: 3000 },
  });
  try {
    const res = await controller.execute({
      taskId: randomUUID(),
      planRevision: 1,
      deadline: Date.now() + 10_000,
      step: {
        id: 'combat-player-step',
        actions: [],
        skill,
        operationPolicy: { allowed: availableOperations('1.21.1'), maxActions: companionSkillBudget(skill) },
      },
    });
    assert.equal(res.status, 'ok');
    assert.equal(hits, 1);
    assert.equal((res.data as any).output.defeated, 1);
  } finally {
    f.actions.dispose();
  }
});
