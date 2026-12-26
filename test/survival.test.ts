import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { SurvivalReflex } from '../src/survival.js';
import { Observations, computeCombatThreat, computeNearestSafeWater, computeSafeEscape, computeSafeRetreatDirections, isEntityOnFire } from '../src/observation.js';
import { TargetRegistry } from '../src/targets.js';
import { fixture } from './fixtures.js';

const safe = { health: 20, food: 20, oxygen: 20, inventory: [] };
const bread = { name: 'bread', count: 3, food: true, foodPoints: 5 };
const apple = { name: 'apple', count: 2, food: true, foodPoints: 4 };
const steak = { name: 'cooked_beef', count: 1, food: true, foodPoints: 8 };

test('a safe snapshot produces no reflex', () => {
  assert.equal(new SurvivalReflex().detect(safe, 1000), undefined);
});

test('missing or non-positive health is treated as not ready / dead', () => {
  const r = new SurvivalReflex();
  assert.equal(r.detect({ ...safe, health: undefined }, 1000), undefined);
  assert.equal(r.detect({ ...safe, health: null }, 1000), undefined);
  assert.equal(r.detect({ ...safe, health: 0, oxygen: 0 }, 1000), undefined);
  assert.equal(r.detect(undefined, 1000), undefined);
});

test('low oxygen triggers a surface reflex', () => {
  const plan = new SurvivalReflex().detect({ ...safe, oxygen: 4 }, 1000);
  assert.equal(plan?.stimulus, 'drowning');
  assert.deepEqual(plan?.operations, [{ type: 'move', controls: ['jump'], durationMs: 1500 }]);
});

test('low health interrupts and retreats', () => {
  const plan = new SurvivalReflex().detect({ ...safe, health: 5 }, 1000);
  assert.equal(plan?.stimulus, 'low_health');
  assert.deepEqual(plan?.operations, [{ type: 'move', controls: ['back'], durationMs: 800 }]);
});

test('hunger equips the best food then consumes', () => {
  const plan = new SurvivalReflex().detect({ ...safe, food: 10, inventory: [apple, bread, steak] }, 1000);
  assert.equal(plan?.stimulus, 'hunger');
  assert.deepEqual(plan?.operations, [
    { type: 'equip', item: 'cooked_beef', destination: 'hand' }, { type: 'consume' }]);
});

test('hunger without food does nothing', () => {
  assert.equal(new SurvivalReflex().detect({ ...safe, food: 8, inventory: [{ name: 'stone', count: 4 }] }, 1000), undefined);
  assert.equal(new SurvivalReflex().detect({ ...safe, food: 8, inventory: [] }, 1000), undefined);
});

test('drowning dominates low health and hunger', () => {
  const plan = new SurvivalReflex().detect({ health: 4, food: 6, oxygen: 2, inventory: [steak] }, 1000);
  assert.equal(plan?.stimulus, 'drowning');
});

test('a drowning stimulus in cooldown never falls through to retreat or eat', () => {
  const r = new SurvivalReflex({ cooldownMs: 2000 });
  assert.equal(r.detect({ health: 4, food: 6, oxygen: 2, inventory: [steak] }, 1000)?.stimulus, 'drowning');
  // Still drowning but debounced: must not retreat/eat underwater.
  assert.equal(r.detect({ health: 4, food: 6, oxygen: 2, inventory: [steak] }, 1500), undefined);
});

test('the same stimulus is debounced within its cooldown and fires again after', () => {
  const r = new SurvivalReflex({ cooldownMs: 2000 });
  assert.equal(r.detect({ ...safe, health: 5 }, 1000)?.stimulus, 'low_health');
  assert.equal(r.detect({ ...safe, health: 5 }, 2500), undefined);
  assert.equal(r.detect({ ...safe, health: 5 }, 3000)?.stimulus, 'low_health');
});

test('different stimuli have independent cooldowns', () => {
  const r = new SurvivalReflex({ cooldownMs: 2000 });
  assert.equal(r.detect({ ...safe, health: 5 }, 1000)?.stimulus, 'low_health');
  // Oxygen recovered, now hungry: a different stimulus may fire immediately.
  assert.equal(r.detect({ ...safe, food: 8, inventory: [bread] }, 1100)?.stimulus, 'hunger');
});

test('recentCount counts reflexes inside the sliding window only', () => {
  const r = new SurvivalReflex({ cooldownMs: 0, escalationWindowMs: 5000 });
  r.detect({ ...safe, health: 5 }, 1000);
  r.detect({ ...safe, health: 5 }, 2000);
  r.detect({ ...safe, health: 5 }, 3000);
  assert.equal(r.recentCount(3000), 3);
  assert.equal(r.recentCount(7000), 1); // only the 3000 sample remains within 5000ms
});

test('thresholds are configurable', () => {
  const r = new SurvivalReflex({ drowningOxygen: 10, lowHealth: 10, hungerFood: 18 });
  assert.equal(r.detect({ ...safe, oxygen: 9 }, 1000)?.stimulus, 'drowning');
  assert.equal(r.detect({ ...safe, health: 9 }, 1000)?.stimulus, 'low_health');
  assert.equal(r.detect({ ...safe, food: 17, inventory: [bread] }, 1000)?.stimulus, 'hunger');
});

test('confirmed dry land suppresses false low-oxygen drowning reflex without blocking real survival stimuli', () => {
  const r = new SurvivalReflex();
  const dryLowOxygen = { ...safe, oxygen: 2, inWater: false, headBlock: 'air', feetBlock: 'air' };
  assert.equal(r.detect(dryLowOxygen, 1000), undefined);
  assert.equal(r.detect({ ...dryLowOxygen, health: 4 }, 1000)?.stimulus, 'low_health');
  assert.equal(r.detect({ ...dryLowOxygen, food: 10, inventory: [bread] }, 1000)?.stimulus, 'hunger');
});

test('actual water or unknown water observation keeps fail-safe drowning protection', () => {
  assert.equal(new SurvivalReflex().detect({ ...safe, oxygen: 2, inWater: true, headBlock: 'water', feetBlock: 'water' }, 1000)?.stimulus, 'drowning');
  assert.equal(new SurvivalReflex().detect({ ...safe, oxygen: 2, inWater: false, headBlock: 'water', feetBlock: 'air' }, 1000)?.stimulus, 'drowning');
  assert.equal(new SurvivalReflex().detect({ ...safe, oxygen: 2, inWater: false, headBlock: 'kelp_plant', feetBlock: 'water' }, 1000)?.stimulus, 'drowning');
  assert.equal(new SurvivalReflex().detect({ ...safe, oxygen: 2, inWater: false, headBlock: null, feetBlock: 'air' }, 1000)?.stimulus, 'drowning');
  assert.equal(new SurvivalReflex().detect({ ...safe, oxygen: 2, inWater: null, headBlock: 'air', feetBlock: 'air' }, 1000)?.stimulus, 'drowning');
});

test('Observations snapshot exposes inWater, inLava, headBlock and feetBlock safely', () => {
  const { bot } = fixture();
  (bot.entity as any).isInWater = true;
  (bot.entity as any).isInLava = false;
  (bot as any).blockAt = (pos: Vec3) => {
    if (Math.floor(pos.y) === Math.floor(bot.entity.position.y + 1.6)) return { name: 'water' };
    if (Math.floor(pos.y) === Math.floor(bot.entity.position.y + 0.1)) return { name: 'seagrass' };
    return null;
  };
  const observations = new Observations(bot);
  try {
    const snap = observations.snapshot();
    assert.equal(snap.inWater, true);
    assert.equal(snap.inLava, false);
    assert.equal(snap.headBlock, 'water');
    assert.equal(snap.feetBlock, 'seagrass');
  } finally {
    observations.dispose();
  }
});

test('evaluateEscalation escalates after repeated reflexes in window and respects cooldown', () => {
  const r = new SurvivalReflex({
    cooldownMs: 1000,
    escalationWindowMs: 30_000,
    escalationCount: 3,
    escalationCooldownMs: 15_000,
    criticalHealth: 4,
  });
  const low = { ...safe, health: 5, position: { x: 10.24, y: 64, z: -5.67 } };
  assert.ok(r.detect(low, 1000));
  assert.equal(r.evaluateEscalation(low, 1000), undefined);
  assert.ok(r.detect(low, 3000));
  assert.equal(r.evaluateEscalation(low, 3000), undefined);
  assert.ok(r.detect(low, 5000));
  const alert = r.evaluateEscalation(low, 5000);
  assert.ok(alert);
  assert.equal(alert.dominantStimulus, 'low_health');
  assert.equal(alert.countInWindow, 3);
  assert.deepEqual(alert.stimuli, { drowning: 0, low_health: 3, hunger: 0 });
  assert.equal(alert.health, 5);
  assert.deepEqual(alert.position, { x: 10.2, y: 64, z: -5.7 });
  assert.match(alert.summary, /连续触发 3 次生存反射/);

  // Within escalation cooldown -> suppressed
  assert.ok(r.detect(low, 7000));
  assert.equal(r.evaluateEscalation(low, 7000), undefined);

  // After cooldown -> escalates again if still repeated in window
  assert.ok(r.detect(low, 21_000));
  const second = r.evaluateEscalation(low, 21_000);
  assert.ok(second);
  assert.notEqual(second.id, alert.id);
});

test('evaluateEscalation escalates on 2 repeated stimuli at critical health and expires outside window', () => {
  const r = new SurvivalReflex({
    cooldownMs: 1000,
    escalationWindowMs: 10_000,
    escalationCount: 3,
    escalationCooldownMs: 10_000,
    criticalHealth: 4,
  });
  const crit = { ...safe, health: 3, oxygen: 2, inWater: true, headBlock: 'water', feetBlock: 'water' };
  assert.ok(r.detect(crit, 1000));
  assert.equal(r.evaluateEscalation(crit, 1000), undefined);
  assert.ok(r.detect(crit, 3000));
  const alert = r.evaluateEscalation(crit, 3000);
  assert.ok(alert);
  assert.equal(alert.dominantStimulus, 'drowning');
  assert.equal(alert.countInWindow, 2);

  // After sliding window expires and only 1 new hit occurs -> no escalation
  assert.ok(r.detect(crit, 20_000));
  assert.equal(r.evaluateEscalation(crit, 20_000), undefined);
});

test('computeSafeRetreatDirections detects cliff edges, lava hazards, 1x1 pillars, and unknown chunks', () => {
  // Platform x=240..280, y=80 stone; bot at (242.5, 81, 250.5) facing East (+X => yaw = -PI/2, back = -X cliff at x=239)
  const { bot } = fixture();
  bot.entity.position = new Vec3(242.5, 81, 250.5);
  bot.entity.yaw = -Math.PI / 2;
  (bot as any).blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    if (y === 80 && x >= 240 && x <= 280 && z >= 240 && z <= 280) {
      if (z === 249 && x === 242) return { name: 'lava', boundingBox: 'empty' };
      return { name: 'stone', boundingBox: 'block' };
    }
    return { name: 'air', boundingBox: 'empty' };
  };
  const dirs = computeSafeRetreatDirections(bot);
  assert.ok(dirs);
  assert.equal(dirs.back, false, 'back leads to x=239 cliff drop');
  assert.equal(dirs.left, false, 'left (-Z, z=249) has lava floor');
  assert.equal(dirs.right, true, 'right (+Z) stays on stone platform');
  assert.equal(dirs.forward, true, 'forward (+X) stays on stone platform');

  // 1x1 pillar surrounded by void -> all 4 unsafe
  (bot as any).blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    if (x === 242 && y === 80 && z === 250) return { name: 'stone', boundingBox: 'block' };
    return { name: 'air', boundingBox: 'empty' };
  };
  assert.deepEqual(computeSafeRetreatDirections(bot), { back: false, left: false, right: false, forward: false });

  // Unloaded chunks -> returns null (unknown terrain)
  (bot as any).blockAt = () => null;
  assert.equal(computeSafeRetreatDirections(bot), null);
});

test('low_health reflex sidesteps cliffs/lava and sneaks in place when all directions are cliffs', () => {
  const r1 = new SurvivalReflex();
  const sideStep = r1.detect({
    ...safe,
    health: 5,
    safeRetreatDirections: { back: false, left: false, right: true, forward: true },
  }, 1000);
  assert.equal(sideStep?.stimulus, 'low_health');
  assert.deepEqual(sideStep?.operations, [{ type: 'move', controls: ['right'], durationMs: 650 }]);

  const r2 = new SurvivalReflex();
  const holdEdge = r2.detect({
    ...safe,
    health: 5,
    safeRetreatDirections: { back: false, left: false, right: false, forward: false },
  }, 1000);
  assert.equal(holdEdge?.stimulus, 'low_health');
  assert.deepEqual(holdEdge?.operations, [{ type: 'move', controls: ['sneak'], durationMs: 400 }]);

  const r3 = new SurvivalReflex();
  const lavaHop = r3.detect({
    ...safe,
    health: 5,
    inLava: true,
    safeRetreatDirections: { back: false, left: true, right: false, forward: false },
  }, 1000);
  assert.equal(lavaHop?.stimulus, 'low_health');
  assert.deepEqual(lavaHop?.operations, [{ type: 'move', controls: ['left', 'jump'], durationMs: 650 }]);
});

test('computeSafeEscape chooses yaw away from hostile mob, avoids cliffs, climbs 1-block slopes, and ignores passive mobs', () => {
  const { bot } = fixture();
  bot.health = 20;
  bot.food = 20;
  bot.entity.position = new Vec3(10.5, 64, 10.5);
  (bot as any).blockAt = (p: Vec3) => {
    const y = Math.floor(p.y);
    if (y === 63) return { name: 'grass_block', boundingBox: 'block' };
    return { name: 'air', boundingBox: 'empty' };
  };

  // Peaceful healthy state with only a passive cow -> returns null (no overhead/noise)
  bot.entities = {
    1: { id: 1, type: 'passive', name: 'cow', isValid: true, position: new Vec3(12.5, 64, 10.5) } as any,
  };
  assert.equal(computeSafeEscape(bot), null);

  // Zombie directly East (+X) -> must face West (-X => forward vector dx=-sin(yaw)<0 => yaw ~ +PI/2)
  bot.entities = {
    2: { id: 2, type: 'hostile', name: 'zombie', isValid: true, position: new Vec3(12.5, 64, 10.5) } as any,
  };
  const flatEscape = computeSafeEscape(bot);
  assert.ok(flatEscape);
  assert.equal(flatEscape.threatName, 'zombie');
  assert.equal(flatEscape.clearSteps, 6);
  assert.equal(flatEscape.canSprint, true);
  assert.equal(flatEscape.needsJump, false);
  const fdx = -Math.sin(flatEscape.yaw);
  const fdz = -Math.cos(flatEscape.yaw);
  assert.ok(fdx < -0.9, `expected escape toward -X away from +X zombie, got dx=${fdx}`);
  assert.ok(Math.abs(fdz) < 0.25);

  // Cliff to the West (x <= 8 is void), zombie to the East (+X) -> must curve North or South, never off the cliff
  (bot as any).blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y);
    if (x <= 8) return { name: 'air', boundingBox: 'empty' };
    if (y === 63) return { name: 'grass_block', boundingBox: 'block' };
    return { name: 'air', boundingBox: 'empty' };
  };
  const cliffEscape = computeSafeEscape(bot);
  assert.ok(cliffEscape);
  assert.ok(cliffEscape.clearSteps >= 4);
  const cdx = -Math.sin(cliffEscape.yaw);
  const cdz = -Math.cos(cliffEscape.yaw);
  assert.ok(Math.abs(cdz) > 0.7, `expected perpendicular safe corridor away from west cliff, got dx=${cdx}, dz=${cdz}`);

  // 1-block natural uphill slope to the West (x <= 9 has solid grass at y=64), walls North/South/East
  (bot as any).blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    if (x >= 11 || z <= 9 || z >= 11) {
      if (y === 64 || y === 65) return { name: 'stone', boundingBox: 'block' };
    }
    if (x <= 9 && y === 64) return { name: 'grass_block', boundingBox: 'block' };
    if (y === 63) return { name: 'grass_block', boundingBox: 'block' };
    return { name: 'air', boundingBox: 'empty' };
  };
  const uphillEscape = computeSafeEscape(bot);
  assert.ok(uphillEscape);
  assert.equal(uphillEscape.needsJump, true, 'uphill slope requires jump');
  assert.ok(-Math.sin(uphillEscape.yaw) < -0.8, 'should climb west uphill away from zombie');

  // 1x1 pillar surrounded by void -> returns null so reflex falls back to sneak in place
  (bot as any).blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    if (x === 10 && y === 63 && z === 10) return { name: 'stone', boundingBox: 'block' };
    return { name: 'air', boundingBox: 'empty' };
  };
  assert.equal(computeSafeEscape(bot), null);
});

test('SurvivalReflex sprints away from hostile mob using safeEscape and immediately escapes lava even at full health', () => {
  const r1 = new SurvivalReflex();
  const sprintAway = r1.detect({
    ...safe,
    health: 4.5,
    safeEscape: { yaw: 1.571, needsJump: false, clearSteps: 6, canSprint: true, threatName: 'zombie', threatDistance: 2.1 },
  }, 1000);
  assert.equal(sprintAway?.stimulus, 'low_health');
  assert.deepEqual(sprintAway?.operations, [
    { type: 'look', yaw: 1.571, pitch: 0 },
    { type: 'move', controls: ['forward', 'sprint'], durationMs: 850 },
  ]);

  // Uphill slope adds jump and conservatively trims duration
  const r2 = new SurvivalReflex();
  const uphillSprint = r2.detect({
    ...safe,
    health: 4.5,
    safeEscape: { yaw: 1.571, needsJump: true, clearSteps: 4, canSprint: true, threatName: 'zombie', threatDistance: 2.0 },
  }, 1000);
  assert.deepEqual(uphillSprint?.operations, [
    { type: 'look', yaw: 1.571, pitch: 0 },
    { type: 'move', controls: ['forward', 'sprint', 'jump'], durationMs: 550 },
  ]);

  // Short corridor (clearSteps=2, canSprint=false) walks briefly so it never overshoots into a cliff
  const r3 = new SurvivalReflex();
  const shortWalk = r3.detect({
    ...safe,
    health: 4.5,
    safeEscape: { yaw: 0, needsJump: false, clearSteps: 2, canSprint: false, threatName: 'skeleton', threatDistance: 5.0 },
  }, 1000);
  assert.deepEqual(shortWalk?.operations, [
    { type: 'look', yaw: 0, pitch: 0 },
    { type: 'move', controls: ['forward'], durationMs: 350 },
  ]);

  // Full health standing in lava triggers immediate escape without waiting for lowHealth
  const r4 = new SurvivalReflex();
  const lavaImmediate = r4.detect({
    ...safe,
    health: 20,
    inLava: true,
    safeEscape: { yaw: -1.571, needsJump: true, clearSteps: 5, canSprint: true, threatName: null, threatDistance: null },
  }, 1000);
  assert.equal(lavaImmediate?.stimulus, 'low_health');
  assert.deepEqual(lavaImmediate?.operations, [
    { type: 'look', yaw: -1.571, pitch: 0 },
    { type: 'move', controls: ['forward', 'sprint', 'jump'], durationMs: 750 },
  ]);
});

test('computeCombatThreat identifies lone melee target, flags player splash risk, swarms, and close creepers', () => {
  const { bot } = fixture();
  bot.entity.position = new Vec3(0, 64, 0);
  (bot.entity as any).height = 1.62;
  const targets = new TargetRegistry(bot);

  // Peaceful -> null
  bot.entities = { 1: { id: 1, type: 'passive', name: 'sheep', isValid: true, position: new Vec3(2, 64, 0) } as any };
  assert.equal(computeCombatThreat(bot, targets), null);

  // Lone zombie within melee reach -> loneTarget populated with live ref
  bot.entities = { 2: { id: 2, type: 'hostile', name: 'zombie', isValid: true, position: new Vec3(2, 64, 0) } as any };
  const lone = computeCombatThreat(bot, targets);
  assert.ok(lone?.loneTarget);
  assert.equal(lone.nearbyHostileCount, 1);
  assert.equal(lone.loneTarget.name, 'zombie');
  assert.equal(lone.loneTarget.playerTooClose, false);
  assert.ok(lone.loneTarget.ref.length > 0);

  // Nearby player within 4.2 blocks of zombie -> playerTooClose=true
  bot.entities = {
    2: { id: 2, type: 'hostile', name: 'zombie', isValid: true, position: new Vec3(2, 64, 0) } as any,
    3: { id: 3, type: 'player', name: 'player', username: 'alice', isValid: true, position: new Vec3(4, 64, 0) } as any,
  };
  assert.equal(computeCombatThreat(bot, targets)?.loneTarget?.playerTooClose, true);

  // Two zombies -> swarm, no loneTarget
  bot.entities = {
    2: { id: 2, type: 'hostile', name: 'zombie', isValid: true, position: new Vec3(2, 64, 0) } as any,
    4: { id: 4, type: 'hostile', name: 'zombie', isValid: true, position: new Vec3(3, 64, 1) } as any,
  };
  const swarm = computeCombatThreat(bot, targets);
  assert.equal(swarm?.nearbyHostileCount, 2);
  assert.equal(swarm?.loneTarget, null);

  // Close creeper -> hasExplosiveOrBoss=true, creeperClose=true, never melee loneTarget
  bot.entities = { 5: { id: 5, type: 'hostile', name: 'creeper', isValid: true, position: new Vec3(2.5, 64, 0) } as any };
  const creeper = computeCombatThreat(bot, targets);
  assert.equal(creeper?.hasExplosiveOrBoss, true);
  assert.equal(creeper?.creeperClose, true);
  assert.equal(creeper?.loneTarget, null);
});

test('SurvivalReflex auto-equips better armor and shield safely without interrupting peaceful tasks or firing distress alerts', () => {
  const r = new SurvivalReflex();
  const inv = [
    { name: 'leather_chestplate', count: 1, slot: 10 },
    { name: 'iron_chestplate', count: 1, slot: 11 },
    { name: 'iron_helmet', count: 1, slot: 12 },
    { name: 'shield', count: 1, slot: 13 },
  ];
  const equipped = [
    { slot: 5, item: { name: 'diamond_helmet' } }, // already better than iron_helmet -> keep diamond
    { slot: 6, item: { name: 'leather_chestplate' } }, // upgrade to iron_chestplate
    { slot: 7, item: null },
    { slot: 8, item: null },
    { slot: 45, item: null }, // empty off-hand -> equip shield
  ];

  // Active peaceful goal -> does NOT interrupt task to equip armor
  assert.equal(r.detect({ ...safe, inventory: inv, equipment: equipped, hasActiveGoal: true }, 1000), undefined);
  // Open container window -> does NOT equip armor
  assert.equal(r.detect({ ...safe, inventory: inv, equipment: equipped, hasActiveGoal: false, window: { open: true } }, 1000), undefined);

  // Idle -> equips strictly better chestplate + shield in one batch, keeping diamond_helmet untouched
  const plan = r.detect({ ...safe, inventory: inv, equipment: equipped, hasActiveGoal: false }, 1000);
  assert.equal(plan?.stimulus, 'equip_armor');
  assert.deepEqual(plan?.operations, [
    { type: 'equip', item: 'iron_chestplate', destination: 'torso' },
    { type: 'equip', item: 'shield', destination: 'off-hand' },
  ]);
  assert.equal(r.recentCount(1000), 0, 'armor equip must not count toward distress escalation');

  // Occupied off-hand (e.g. totem) -> never overwritten by shield
  const r2 = new SurvivalReflex();
  assert.equal(r2.detect({
    ...safe,
    inventory: [{ name: 'shield', count: 1, slot: 13 }],
    equipment: [{ slot: 45, item: { name: 'totem_of_undying' } }],
    hasActiveGoal: false,
  }, 1000), undefined);
});

test('SurvivalReflex counterattacks lone hostile mob when healthy and armed, refuses unsafe fights, and flees close creepers', () => {
  const loneThreat = {
    nearbyHostileCount: 1,
    hasExplosiveOrBoss: false,
    creeperClose: false,
    loneTarget: { ref: '11111111-1111-4111-8111-111111111111', name: 'zombie', distance: 2.2, horizontalDistance: 1.5, playerTooClose: false },
  };

  // Armed & healthy -> equips best sword, aims, strikes (non-distress)
  const r1 = new SurvivalReflex({ selfDefenseCooldownMs: 750 });
  const strike1 = r1.detect({
    ...safe, health: 18, combatThreat: loneThreat,
    inventory: [{ name: 'wooden_sword', count: 1, slot: 9 }, { name: 'iron_sword', count: 1, slot: 10 }],
    heldItem: null,
  }, 1000);
  assert.equal(strike1?.stimulus, 'self_defense');
  assert.deepEqual(strike1?.operations, [
    { type: 'equip', item: 'iron_sword', destination: 'hand' },
    { type: 'look_at_entity', targetRef: '11111111-1111-4111-8111-111111111111', part: 'body' },
    { type: 'attack_once', targetRef: '11111111-1111-4111-8111-111111111111' },
  ]);
  assert.equal(r1.recentCount(1000), 0);

  // Already holding iron_sword after cooldown -> skips redundant equip
  const strike2 = r1.detect({
    ...safe, health: 18, combatThreat: loneThreat,
    inventory: [{ name: 'iron_sword', count: 1, slot: 10 }],
    heldItem: { name: 'iron_sword' },
  }, 1800);
  assert.deepEqual(strike2?.operations, [
    { type: 'look_at_entity', targetRef: '11111111-1111-4111-8111-111111111111', part: 'body' },
    { type: 'attack_once', targetRef: '11111111-1111-4111-8111-111111111111' },
  ]);

  // Unarmed -> never bare-hand brawls
  assert.equal(new SurvivalReflex().detect({ ...safe, health: 18, combatThreat: loneThreat, inventory: [] }, 1000), undefined);

  // Player within splash radius -> refuses self-defense swing
  assert.equal(new SurvivalReflex().detect({
    ...safe, health: 18,
    combatThreat: { ...loneThreat, loneTarget: { ...loneThreat.loneTarget, playerTooClose: true } },
    inventory: [{ name: 'iron_sword', count: 1, slot: 10 }],
  }, 1000), undefined);

  // Mid health (9 HP > 6) with iron sword -> fights back instead of staying passive!
  const midHealthStrike = new SurvivalReflex().detect({
    ...safe, health: 9, combatThreat: loneThreat,
    inventory: [{ name: 'iron_sword', count: 1, slot: 10 }],
  }, 1000);
  assert.equal(midHealthStrike?.stimulus, 'self_defense');

  // Critical low health (<= 6) with safeEscape -> switches to hostile sprint escape instead of fighting
  const lowHealthFlee = new SurvivalReflex().detect({
    ...safe, health: 5, combatThreat: loneThreat,
    safeEscape: { yaw: 1.0, needsJump: false, clearSteps: 6, canSprint: true, threatName: 'zombie', threatDistance: 2.2 },
    inventory: [{ name: 'iron_sword', count: 1, slot: 10 }],
  }, 1000);
  assert.equal(lowHealthFlee?.stimulus, 'low_health');

  // Cornered at low health (<= 6) with NO safeEscape and armed -> defensive knockback strike instead of cowering
  const corneredStrike = new SurvivalReflex().detect({
    ...safe, health: 4, combatThreat: loneThreat,
    safeEscape: null,
    inventory: [{ name: 'iron_sword', count: 1, slot: 10 }],
  }, 1000);
  assert.equal(corneredStrike?.stimulus, 'self_defense');
  assert.match(corneredStrike?.reason ?? '', /击退/);

  // Close creeper even at full health -> immediately triggers sprint escape
  const creeperFlee = new SurvivalReflex().detect({
    ...safe, health: 20,
    combatThreat: { nearbyHostileCount: 1, hasExplosiveOrBoss: true, creeperClose: true, loneTarget: null },
    safeEscape: { yaw: 1.571, needsJump: false, clearSteps: 6, canSprint: true, threatName: 'creeper', threatDistance: 3.0 },
    inventory: [{ name: 'iron_sword', count: 1, slot: 10 }],
  }, 1000);
  assert.equal(creeperFlee?.stimulus, 'low_health');
  assert.deepEqual(creeperFlee?.operations, [
    { type: 'look', yaw: 1.571, pitch: 0 },
    { type: 'move', controls: ['forward', 'sprint'], durationMs: 850 },
  ]);
});

test('isEntityOnFire, computeNearestSafeWater, and Observations.snapshot detect burning and extinguish paths safely', () => {
  assert.equal(isEntityOnFire(null), null);
  assert.equal(isEntityOnFire({ isOnFire: true }), true);
  assert.equal(isEntityOnFire({ isOnFire: false, metadata: [0x01] }), false);
  assert.equal(isEntityOnFire({ metadata: [0x01] }), true);
  assert.equal(isEntityOnFire({ metadata: [0x00] }), false);
  assert.equal(isEntityOnFire({ metadata: [] }), null);

  const { bot } = fixture();
  bot.entity.position = new Vec3(0.5, 64, 0.5);
  (bot.entity as any).metadata = [0x01]; // burning bit set
  bot.health = 15;
  bot.food = 20;
  // Lava-blocked close water at x=2, clean water at z=-3 (North => yaw = 0, dz < 0), plus 1-block uphill water at x=-2 (ignored since z=-3 is unobstructed/safe or let's compare)
  (bot as any).blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    if (x === 1 && y === 64 && z === 0) return { name: 'lava', boundingBox: 'empty' };
    if (x === 2 && y === 64 && z === 0) return { name: 'water', boundingBox: 'empty' }; // blocked by lava on path
    if (x === 0 && y === 64 && z === -3) return { name: 'water', boundingBox: 'empty' }; // reachable safe water North
    if (y === 63) return { name: 'stone', boundingBox: 'block' };
    return { name: 'air', boundingBox: 'empty' };
  };

  const water = computeNearestSafeWater(bot, 6);
  assert.ok(water);
  assert.deepEqual({ x: water.x, y: water.y, z: water.z }, { x: 0, y: 64, z: -3 });
  assert.equal(water.needsJump, false);
  assert.ok(Math.abs(water.yaw) < 0.25, `expected North yaw near 0, got ${water.yaw}`);

  const observations = new Observations(bot);
  try {
    const burningSnap = observations.snapshot();
    assert.equal(burningSnap.onFire, true);
    assert.deepEqual(burningSnap.nearestWater && { x: burningSnap.nearestWater.x, y: burningSnap.nearestWater.y, z: burningSnap.nearestWater.z }, { x: 0, y: 64, z: -3 });

    // Non-burning healthy snapshot skips water scan and returns nearestWater=null
    (bot.entity as any).metadata = [0x00];
    const coolSnap = observations.snapshot();
    assert.equal(coolSnap.onFire, false);
    assert.equal(coolSnap.nearestWater, null);
  } finally {
    observations.dispose();
  }
});

test('SurvivalReflex extinguishes fire in water, heals via food when low-HP safe, and jumps out of powder snow / suffocation', () => {
  // 1. Burning outside water at 15 HP rushes toward nearestWater to extinguish
  const rBurn = new SurvivalReflex();
  const extinguish = rBurn.detect({
    ...safe,
    health: 15,
    onFire: true,
    inWater: false,
    nearestWater: { x: 0, y: 64, z: -3, distance: 3.5, yaw: 0, needsJump: false },
  }, 1000);
  assert.equal(extinguish?.stimulus, 'low_health');
  assert.match(extinguish?.reason ?? '', /灭火/);
  assert.deepEqual(extinguish?.operations, [
    { type: 'look', yaw: 0, pitch: 0 },
    { type: 'move', controls: ['forward', 'sprint'], durationMs: 630 },
  ]);

  // 2. Low health (5 HP) WITHOUT nearby hostile/lava and food < 20 carrying steak -> eats to heal instead of stepping back
  const rHeal = new SurvivalReflex();
  const eatToHeal = rHeal.detect({
    ...safe,
    health: 5,
    food: 16,
    inventory: [apple, steak],
  }, 1000);
  assert.equal(eatToHeal?.stimulus, 'hunger');
  assert.match(eatToHeal?.reason ?? '', /回血/);
  assert.deepEqual(eatToHeal?.operations, [
    { type: 'equip', item: 'cooked_beef', destination: 'hand' },
    { type: 'consume' },
  ]);

  // 3. Low health WITH nearby hostile still prioritizes escaping over eating
  const rThreat = new SurvivalReflex();
  const fleeThreat = rThreat.detect({
    ...safe,
    health: 5,
    food: 16,
    inventory: [steak],
    combatThreat: { nearbyHostileCount: 1, hasExplosiveOrBoss: false, creeperClose: false, loneTarget: null },
    safeEscape: { yaw: 1.571, needsJump: false, clearSteps: 6, canSprint: true, threatName: 'zombie', threatDistance: 2.5 },
  }, 1000);
  assert.equal(fleeThreat?.stimulus, 'low_health');
  assert.deepEqual(fleeThreat?.operations, [
    { type: 'look', yaw: 1.571, pitch: 0 },
    { type: 'move', controls: ['forward', 'sprint'], durationMs: 850 },
  ]);

  // 4. Powder snow / suffocating head block even at full health -> jump-escape
  const rSnow = new SurvivalReflex();
  const snowEscape = rSnow.detect({
    ...safe,
    health: 20,
    feetBlock: 'powder_snow',
  }, 1000);
  assert.equal(snowEscape?.stimulus, 'low_health');
  assert.match(snowEscape?.reason ?? '', /细雪\/窒息/);
  assert.deepEqual(snowEscape?.operations, [{ type: 'move', controls: ['back', 'jump'], durationMs: 800 }]);

  const rGravel = new SurvivalReflex();
  const gravelEscape = rGravel.detect({
    ...safe,
    health: 20,
    headBlock: 'gravel',
  }, 1000);
  assert.equal(gravelEscape?.stimulus, 'low_health');
  assert.match(gravelEscape?.reason ?? '', /细雪\/窒息/);
});

test('SurvivalReflex.evaluateEscalation suppresses post-death alerts and reset() clears escalation window', () => {
  const r = new SurvivalReflex({ cooldownMs: 0, escalationCount: 2, escalationWindowMs: 30_000, criticalHealth: 4 });
  const low = { ...safe, health: 4, onFire: true, nearestWater: { x: 4, y: 64, z: -2, distance: 4.5, yaw: -1.1 } };
  assert.ok(r.detect(low, 1000));
  assert.ok(r.detect(low, 1200));

  // Dead -> must not escalate
  assert.equal(r.evaluateEscalation({ ...low, health: 0 }, 1200), undefined);

  // Alive -> includes burning + nearest water + self-rescue prompt
  const alert = r.evaluateEscalation(low, 1200);
  assert.ok(alert);
  assert.match(alert.summary, /着火中/);
  assert.match(alert.summary, /附近有水\(4,64,-2/);
  assert.match(alert.summary, /优先自主脱险与自救/);

  r.reset();
  assert.equal(r.recentCount(1200), 0);
});

test('SurvivalReflex flees close bosses, overwhelming swarms, magma blocks, and contact hazards immediately', () => {
  // 1. Close Warden / Boss at full 20 HP -> immediate sprint escape
  const rBoss = new SurvivalReflex();
  const bossFlee = rBoss.detect({
    ...safe,
    health: 20,
    combatThreat: { nearbyHostileCount: 1, hasExplosiveOrBoss: true, creeperClose: false, bossClose: true, loneTarget: null },
    safeEscape: { yaw: 0.5, needsJump: false, clearSteps: 6, canSprint: true, threatName: 'warden', threatDistance: 5.5 },
    inventory: [{ name: 'netherite_sword', count: 1, slot: 9 }],
  }, 1000);
  assert.equal(bossFlee?.stimulus, 'low_health');
  assert.match(bossFlee?.reason ?? '', /Boss|强敌/);
  assert.deepEqual(bossFlee?.operations, [
    { type: 'look', yaw: 0.5, pitch: 0 },
    { type: 'move', controls: ['forward', 'sprint'], durationMs: 850 },
  ]);

  // 2. Swarm of 3+ hostiles when unarmed or <= 14 HP -> tactical sprint escape
  const rSwarm = new SurvivalReflex();
  const swarmFlee = rSwarm.detect({
    ...safe,
    health: 13,
    combatThreat: { nearbyHostileCount: 3, hasExplosiveOrBoss: false, creeperClose: false, swarmClose: true, loneTarget: null },
    safeEscape: { yaw: -1.0, needsJump: false, clearSteps: 5, canSprint: true, threatName: 'zombie', threatDistance: 3.2 },
    inventory: [{ name: 'iron_sword', count: 1, slot: 9 }],
  }, 1000);
  assert.equal(swarmFlee?.stimulus, 'low_health');
  assert.match(swarmFlee?.reason ?? '', /围攻/);

  // 3. Standing on magma_block (belowBlock) -> immediate escape even at 20 HP
  const rMagma = new SurvivalReflex();
  const magmaEscape = rMagma.detect({
    ...safe,
    health: 20,
    belowBlock: 'magma_block',
  }, 1000);
  assert.equal(magmaEscape?.stimulus, 'low_health');
  assert.match(magmaEscape?.reason ?? '', /岩浆块/);

  // 4. Inside sweet_berry_bush / wither_rose / cactus -> immediate jump escape
  const rBerry = new SurvivalReflex();
  const berryEscape = rBerry.detect({
    ...safe,
    health: 20,
    feetBlock: 'sweet_berry_bush',
  }, 1000);
  assert.equal(berryEscape?.stimulus, 'low_health');
  assert.match(berryEscape?.reason ?? '', /浆果丛|接触伤害/);
});

test('SurvivalReflex blocks incoming projectiles, evades shieldless ranged fire, protects owner, and flees when unarmed under attack', () => {
  const projRef = '22222222-2222-4222-8222-222222222222';
  const mobRef = '33333333-3333-4333-8333-333333333333';

  // 1. Off-hand shield + incoming arrow -> raises shield toward projectile
  const rProj = new SurvivalReflex();
  const blockProj = rProj.detect({
    ...safe,
    health: 18,
    equipment: [{ slot: 45, item: { name: 'shield' } }],
    combatThreat: {
      nearbyHostileCount: 0, hasExplosiveOrBoss: false, creeperClose: false, loneTarget: null,
      incomingProjectile: { ref: projRef, name: 'arrow', distance: 5.2 },
    },
  }, 1000);
  assert.equal(blockProj?.stimulus, 'shield_block');
  assert.match(blockProj?.reason ?? '', /投射物/);
  assert.deepEqual(blockProj?.operations, [
    { type: 'look_at_entity', targetRef: projRef, part: 'head' },
    { type: 'use_item', durationMs: 650, offHand: true },
  ]);

  // 2. Shieldless + just took damage from ranged threat -> evades using safeEscape
  const rRangedEvade = new SurvivalReflex();
  rRangedEvade.detect({ ...safe, health: 18 }, 1000);
  const evade = rRangedEvade.detect({
    ...safe,
    health: 15, // took damage
    combatThreat: {
      nearbyHostileCount: 0, hasExplosiveOrBoss: false, creeperClose: false, loneTarget: null,
      rangedThreat: { ref: mobRef, name: 'skeleton', distance: 14.0 },
    },
    safeEscape: { yaw: 2.1, needsJump: false, clearSteps: 5, canSprint: true, threatName: 'skeleton', threatDistance: 14.0 },
  }, 1500);
  assert.equal(evade?.stimulus, 'low_health');
  assert.match(evade?.reason ?? '', /远程火力/);

  // 3. Armed & healthy -> intervenes to protect owner from hostile mob (when not in sweep range of player)
  const rOwner = new SurvivalReflex();
  const protect = rOwner.detect({
    ...safe,
    health: 18,
    inventory: [{ name: 'diamond_sword', count: 1, slot: 9 }],
    combatThreat: {
      nearbyHostileCount: 1, hasExplosiveOrBoss: false, creeperClose: false, loneTarget: null,
      ownerThreat: { ref: mobRef, name: 'zombie', distance: 5.5, playerName: 'Doctor_Pepper', playerTooClose: false },
    },
  }, 1000);
  assert.equal(protect?.stimulus, 'self_defense');
  assert.match(protect?.reason ?? '', /护主反击/);
  assert.equal(protect?.operations[0]?.type, 'engage_entity');

  // 4. Unarmed + actively taking damage + safeEscape -> flees instead of standing still
  const rUnarmed = new SurvivalReflex();
  rUnarmed.detect({ ...safe, health: 18 }, 1000);
  const unarmedFlee = rUnarmed.detect({
    ...safe,
    health: 15,
    inventory: [],
    combatThreat: { nearbyHostileCount: 1, hasExplosiveOrBoss: false, creeperClose: false, loneTarget: null },
    safeEscape: { yaw: -0.8, needsJump: false, clearSteps: 6, canSprint: true, threatName: 'zombie', threatDistance: 2.4 },
  }, 1500);
  assert.equal(unarmedFlee?.stimulus, 'low_health');
  assert.match(unarmedFlee?.reason ?? '', /空手遇袭/);
});

test('SurvivalReflex equips emergency totem, eats golden apple at full hunger, and eats to trigger natural regen when injured and safe', () => {
  // 1. Critical health <= 8 carrying totem_of_undying -> swaps totem into off-hand even over shield
  const rTotem = new SurvivalReflex();
  const swapTotem = rTotem.detect({
    ...safe,
    health: 7,
    equipment: [{ slot: 45, item: { name: 'shield' } }],
    inventory: [{ name: 'totem_of_undying', count: 1, slot: 12 }],
  }, 1000);
  assert.equal(swapTotem?.stimulus, 'equip_armor');
  assert.deepEqual(swapTotem?.operations, [{ type: 'equip', item: 'totem_of_undying', destination: 'off-hand' }]);

  // 2. Low health <= 8 with food === 20 carrying golden_apple -> eats golden_apple immediately
  const rGapple = new SurvivalReflex();
  const eatGapple = rGapple.detect({
    ...safe,
    health: 7.5,
    food: 20,
    inventory: [{ name: 'golden_apple', count: 2, slot: 10, food: true, foodPoints: 4 }],
  }, 1000);
  assert.equal(eatGapple?.stimulus, 'hunger');
  assert.deepEqual(eatGapple?.operations, [
    { type: 'equip', item: 'golden_apple', destination: 'hand' },
    { type: 'consume' },
  ]);

  // 3. Moderately injured (health 9) + safe + food 16 (below 18 regen threshold) -> eats steak to regenerate HP
  const rRegen = new SurvivalReflex();
  const eatRegen = rRegen.detect({
    ...safe,
    health: 9,
    food: 16,
    inventory: [steak],
  }, 1000);
  assert.equal(eatRegen?.stimulus, 'hunger');
  assert.match(eatRegen?.reason ?? '', /自然回血/);
  assert.deepEqual(eatRegen?.operations, [
    { type: 'equip', item: 'cooked_beef', destination: 'hand' },
    { type: 'consume' },
  ]);
});

test('computeCombatThreat detects bosses, swarms, incoming projectiles, 16-block ranged threats, ownerThreat, and snapshot belowBlock', () => {
  const { bot } = fixture();
  bot.entity.position = new Vec3(0.5, 64, 0.5);
  (bot.entity as any).height = 1.62;
  const targets = new TargetRegistry(bot);

  // 1. Close Warden -> bossClose=true
  bot.entities = { 10: { id: 10, type: 'hostile', name: 'warden', isValid: true, position: new Vec3(5, 64, 0.5) } as any };
  const boss = computeCombatThreat(bot, targets);
  assert.equal(boss?.bossClose, true);
  assert.equal(boss?.hasExplosiveOrBoss, true);

  // 2. Swarm of 3 zombies -> swarmClose=true
  bot.entities = {
    11: { id: 11, type: 'hostile', name: 'zombie', isValid: true, position: new Vec3(3, 64, 0.5) } as any,
    12: { id: 12, type: 'hostile', name: 'zombie', isValid: true, position: new Vec3(5, 64, 1.5) } as any,
    13: { id: 13, type: 'hostile', name: 'zombie', isValid: true, position: new Vec3(4, 64, -1.5) } as any,
  };
  assert.equal(computeCombatThreat(bot, targets)?.swarmClose, true);

  // 3. Incoming arrow heading toward bot -> incomingProjectile populated even with 0 hostiles
  bot.entities = {
    14: { id: 14, type: 'object', name: 'arrow', isValid: true, position: new Vec3(6.5, 65, 0.5), velocity: new Vec3(-1.2, 0, 0) } as any,
  };
  const proj = computeCombatThreat(bot, targets);
  assert.equal(proj?.incomingProjectile?.name, 'arrow');

  // 4. 15-block skeleton -> rangedThreat populated
  bot.entities = {
    15: { id: 15, type: 'hostile', name: 'skeleton', isValid: true, position: new Vec3(15, 64, 0.5) } as any,
  };
  assert.equal(computeCombatThreat(bot, targets)?.rangedThreat?.name, 'skeleton');

  // 5. Zombie threatening owner player (3 blocks from player, 6 blocks from bot) -> ownerThreat populated, playerTooClose=false
  bot.entities = {
    16: { id: 16, type: 'player', name: 'player', username: 'Doctor_Pepper', isValid: true, position: new Vec3(9, 64, 0.5) } as any,
    17: { id: 17, type: 'hostile', name: 'zombie', isValid: true, position: new Vec3(6, 64, 0.5) } as any,
  };
  const owner = computeCombatThreat(bot, targets);
  assert.equal(owner?.ownerThreat?.name, 'zombie');
  assert.equal(owner?.ownerThreat?.playerName, 'Doctor_Pepper');
  assert.equal(owner?.ownerThreat?.playerTooClose, false);

  // 6. Snapshot belowBlock detects magma_block beneath feet
  (bot as any).blockAt = (p: Vec3) => {
    const y = Math.floor(p.y);
    if (y === 63) return { name: 'magma_block', boundingBox: 'block' };
    return { name: 'air', boundingBox: 'empty' };
  };
  const observations = new Observations(bot);
  try {
    assert.equal(observations.snapshot().belowBlock, 'magma_block');
  } finally {
    observations.dispose();
  }
});

test('Observations.snapshot exposes headBlockRef for solid suffocating blocks and SurvivalReflex digs out immediately', () => {
  const { bot } = fixture();
  bot.entity.position = new Vec3(10.5, 55, 20.5);
  (bot.entity as any).eyeHeight = 1.62;
  (bot as any).canDigBlock = (block: any) => block?.diggable !== false;
  (bot as any).blockAt = (p: Vec3) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    const z = Math.floor(p.z);
    if (x === 10 && y === 56 && z === 20) {
      return { name: 'sand', boundingBox: 'block', diggable: true, position: new Vec3(10, 56, 20), stateId: 77 };
    }
    return { name: 'air', boundingBox: 'empty', diggable: false, position: new Vec3(x, y, z), stateId: 0 };
  };
  const observations = new Observations(bot);
  try {
    const snap = observations.snapshot();
    assert.equal(snap.headBlock, 'sand');
    assert.equal(snap.headBlockDiggable, true);
    assert.equal(typeof snap.headBlockRef, 'string');
    assert.ok(snap.headBlockRef);

    // 1. Carrying iron_shovel while holding iron_sword -> equips shovel and digs headBlockRef immediately
    const rShovel = new SurvivalReflex();
    const digSand = rShovel.detect({
      ...safe,
      health: 12,
      headBlock: snap.headBlock,
      headBlockRef: snap.headBlockRef,
      headBlockDiggable: snap.headBlockDiggable,
      heldItem: { name: 'iron_sword' },
      inventory: [{ name: 'iron_sword', count: 1, slot: 9 }, { name: 'iron_shovel', count: 1, slot: 10 }],
    }, 1000);
    assert.equal(digSand?.stimulus, 'low_health');
    assert.match(digSand?.reason ?? '', /窒息掩埋|挖掘脱困/);
    assert.deepEqual(digSand?.operations, [
      { type: 'equip', item: 'iron_shovel', destination: 'hand' },
      { type: 'dig', targetRef: snap.headBlockRef },
    ]);

    // 2. Stacked falling sand triggers rapid re-dig after 250ms cooldown (instead of waiting 2000ms)
    const digSecondSand = rShovel.detect({
      ...safe,
      health: 11,
      headBlock: 'sand',
      headBlockRef: snap.headBlockRef,
      headBlockDiggable: true,
      heldItem: { name: 'iron_shovel' },
      inventory: [{ name: 'iron_shovel', count: 1, slot: 10 }],
    }, 1260);
    assert.equal(digSecondSand?.stimulus, 'low_health');
    assert.deepEqual(digSecondSand?.operations, [{ type: 'dig', targetRef: snap.headBlockRef }]);

    // 3. Bare-handed in sand still digs headBlockRef rather than jumping uselessly
    const rBare = new SurvivalReflex();
    const bareDig = rBare.detect({
      ...safe,
      health: 14,
      headBlock: 'sand',
      headBlockRef: snap.headBlockRef,
      headBlockDiggable: true,
      inventory: [],
    }, 2000);
    assert.deepEqual(bareDig?.operations, [{ type: 'dig', targetRef: snap.headBlockRef }]);

    // 4. Buried in stone carrying iron_pickaxe -> equips pickaxe and digs headBlockRef
    const rStone = new SurvivalReflex();
    const digStone = rStone.detect({
      ...safe,
      health: 15,
      headBlock: 'stone',
      headBlockRef: snap.headBlockRef,
      headBlockDiggable: true,
      heldItem: { name: 'torch' },
      inventory: [{ name: 'iron_pickaxe', count: 1, slot: 9 }],
    }, 3000);
    assert.deepEqual(digStone?.operations, [
      { type: 'equip', item: 'iron_pickaxe', destination: 'hand' },
      { type: 'dig', targetRef: snap.headBlockRef },
    ]);

    // 5. Air at head -> headBlockRef is null
    (bot as any).blockAt = (p: Vec3) => ({ name: 'air', boundingBox: 'empty', diggable: false, position: p.floored(), stateId: 0 });
    const clearSnap = observations.snapshot();
    assert.equal(clearSnap.headBlock, 'air');
    assert.equal(clearSnap.headBlockRef, null);
    assert.equal(clearSnap.headBlockDiggable, false);
  } finally {
    observations.dispose();
  }
});

test('Observations and SurvivalReflex never treat doors, ladders, trapdoors, fence gates, or non-full blocks as suffocation', () => {
  const { bot } = fixture();
  bot.entity.position = new Vec3(10.5, 65, 20.5);
  (bot.entity as any).eyeHeight = 1.62;
  (bot as any).canDigBlock = (block: any) => block?.diggable !== false;
  const nonSuffocatingBlocks = [
    { name: 'oak_door', boundingBox: 'block', transparent: true, shapes: [[0, 0, 0.8125, 1, 1, 1]], diggable: true },
    { name: 'iron_door', boundingBox: 'block', transparent: true, shapes: [[0, 0, 0.8125, 1, 1, 1]], diggable: true },
    { name: 'ladder', boundingBox: 'block', transparent: true, shapes: [[0, 0, 0.8125, 1, 1, 1]], diggable: true },
    { name: 'oak_trapdoor', boundingBox: 'block', transparent: true, shapes: [[0, 0, 0, 1, 0.1875, 1]], diggable: true },
    { name: 'oak_fence_gate', boundingBox: 'block', transparent: false, shapes: [[0, 0, 0.375, 1, 1.5, 0.625]], diggable: true },
    { name: 'oak_slab', boundingBox: 'block', transparent: false, shapes: [[0, 0, 0, 1, 0.5, 1]], diggable: true },
    { name: 'oak_stairs', boundingBox: 'block', transparent: false, shapes: [[0, 0, 0, 1, 0.5, 1], [0, 0.5, 0, 1, 1, 0.5]], diggable: true },
    { name: 'glass', boundingBox: 'block', transparent: true, shapes: [[0, 0, 0, 1, 1, 1]], diggable: true },
    { name: 'oak_leaves', boundingBox: 'block', transparent: true, shapes: [[0, 0, 0, 1, 1, 1]], diggable: true },
    { name: 'chest', boundingBox: 'block', transparent: false, shapes: [[0.0625, 0, 0.0625, 0.9375, 0.875, 0.9375]], diggable: true },
    { name: 'scaffolding', boundingBox: 'block', transparent: true, shapes: [[0, 0, 0, 0.125, 1, 0.125]], diggable: true },
  ];
  const observations = new Observations(bot);
  try {
    for (const block of nonSuffocatingBlocks) {
      (bot as any).blockAt = (p: Vec3) => {
        const x = Math.floor(p.x);
        const y = Math.floor(p.y);
        const z = Math.floor(p.z);
        if (x === 10 && y === 66 && z === 20) {
          return { ...block, position: new Vec3(10, 66, 20), stateId: 99 };
        }
        return { name: 'air', boundingBox: 'empty', transparent: true, shapes: [], diggable: false, position: new Vec3(x, y, z), stateId: 0 };
      };
      const snap = observations.snapshot();
      assert.equal(snap.headBlock, block.name);
      assert.equal(snap.headBlockRef, null, `${block.name} must not expose headBlockRef`);
      assert.equal(snap.headBlockDiggable, false, `${block.name} must not mark headBlockDiggable`);

      // Defense-in-depth: even if a stale/mock headBlockRef is supplied, SurvivalReflex refuses to dig it.
      const reflex = new SurvivalReflex();
      const plan = reflex.detect({
        ...safe,
        health: 13,
        headBlock: block.name,
        headBlockRef: 'fake-ref-' + block.name,
        headBlockDiggable: true,
        inventory: [{ name: 'iron_pickaxe', count: 1, slot: 9 }],
      }, 5000);
      assert.equal(plan, undefined, `SurvivalReflex must not fire on ${block.name}`);
    }
  } finally {
    observations.dispose();
  }
});