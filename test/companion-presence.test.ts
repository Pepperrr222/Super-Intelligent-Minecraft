import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { fixture, makeItem } from './fixtures.js';
import {
  CompanionPresence,
  resetArrivalGreetingCooldowns,
  smoothLook,
} from '../src/companion-presence.js';
import { Navigator } from '../src/navigation/index.js';
import { ActionError, type Context } from '../src/executor.js';
import { ActionController } from '../src/controller.js';
import {
  companionSkillBudget,
  companionSkillSchema,
  createCompanionSkills,
} from '../src/companion-skills.js';
import { availableOperations } from '../src/basic-operations.js';

function makeFlatWorld(bot: any, floorY = 63) {
  bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x);
    const y = Math.floor(p.y);
    const z = Math.floor(p.z);
    if (y <= floorY) {
      return {
        name: 'grass_block',
        position: new Vec3(x, y, z),
        boundingBox: 'block',
        diggable: true,
        shapes: [[0, 0, 0, 1, 1, 1]],
        getProperties: () => ({}),
      };
    }
    return {
      name: 'air',
      position: new Vec3(x, y, z),
      boundingBox: 'empty',
      diggable: false,
      shapes: [],
      getProperties: () => ({}),
    };
  };
}

function makeCtx(): { ctx: Context; abort: (reason?: string) => void } {
  const ac = new AbortController();
  const cleanups: Array<() => void> = [];
  return {
    ctx: {
      signal: ac.signal,
      check() {
        if (ac.signal.aborted) throw ac.signal.reason ?? new ActionError('CANCELLED', 'cancelled');
      },
      cleanup(fn) {
        cleanups.push(fn);
      },
      sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
      },
    },
    abort(reason = 'cancelled') {
      ac.abort(new ActionError('CANCELLED', reason));
      while (cleanups.length) cleanups.pop()!();
    },
  };
}

function attachLookRecorder(bot: any): Array<{ yaw: number; pitch: number; force?: boolean }> {
  const calls: Array<{ yaw: number; pitch: number; force?: boolean }> = [];
  bot.entity.yaw = bot.entity.yaw ?? 0;
  bot.entity.pitch = bot.entity.pitch ?? 0;
  bot.look = async (yaw: number, pitch: number, force?: boolean) => {
    calls.push({ yaw, pitch, force });
    bot.entity.yaw = yaw;
    bot.entity.pitch = pitch;
  };
  bot.lookAt = async (point: Vec3) => {
    const eyeY = bot.entity.position.y + (bot.entity.height ?? 1.62);
    const dx = point.x - bot.entity.position.x;
    const dy = point.y - eyeY;
    const dz = point.z - bot.entity.position.z;
    const yaw = Math.atan2(-dx, -dz);
    const pitch = Math.atan2(dy, Math.max(1e-6, Math.hypot(dx, dz)));
    calls.push({ yaw, pitch, force: true });
    bot.entity.yaw = yaw;
    bot.entity.pitch = pitch;
  };
  return calls;
}

function executeSkill(actions: ReturnType<typeof fixture>['actions'], input: unknown) {
  const skill = companionSkillSchema.parse(input);
  const controller = new ActionController(actions, createCompanionSkills());
  return controller.execute({
    taskId: 'presence-test',
    planRevision: 1,
    deadline: Date.now() + 10_000,
    step: {
      id: 'skill',
      actions: [],
      skill,
      operationPolicy: {
        allowed: availableOperations('1.21.1'),
        maxActions: companionSkillBudget(skill),
      },
    },
  });
}

// ---------------------------------------------------------------------------
// 1. Navigator natural gaze during walking & strict yield while digging
// ---------------------------------------------------------------------------

test('Navigator.navigateTo lifts pathfinder floor-staring pitch without altering yaw and yields during digging', async () => {
  const f = fixture('1.21.1');
  makeFlatWorld(f.bot, 63);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.entity.yaw = 1.25;
  f.bot.entity.pitch = -0.9;
  const lookCalls = attachLookRecorder(f.bot);

  let digPhaseLookCount = 0;
  f.bot.pathfinder.goto = async (goal: any) => {
    // Simulate pathfinder repeatedly forcing pitch = -0.9 on each physicsTick while walking.
    for (let i = 0; i < 6; i++) {
      f.bot.entity.yaw = 1.25;
      f.bot.entity.pitch = -0.9;
      f.bot.emit('physicsTick');
    }

    // Now simulate active digging: natural gaze MUST NOT call bot.look at all!
    const beforeDigCalls = lookCalls.length;
    f.bot.targetDigBlock = { name: 'dirt', position: new Vec3(1, 64, 0) };
    for (let i = 0; i < 4; i++) {
      f.bot.entity.pitch = -0.9;
      f.bot.emit('physicsTick');
    }
    digPhaseLookCount = lookCalls.length - beforeDigCalls;
    f.bot.targetDigBlock = null;

    // Arrive at destination
    f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
  };

  try {
    const nav = new Navigator(f.bot, 'terrain');
    const res = await nav.navigateTo({ position: { x: 6, y: 64, z: 0 }, range: 1 }, makeCtx().ctx);
    assert.equal(res.evidence, 'position_observed');
    assert.equal(digPhaseLookCount, 0, 'attachNaturalGaze must strictly yield while targetDigBlock is active');
    assert.ok(lookCalls.length >= 4, `expected smooth pitch lift calls, got ${lookCalls.length}`);
    for (const call of lookCalls) {
      assert.equal(call.yaw, 1.25, 'natural gaze during pathfinder walk must never disturb yaw');
    }
    const lastWalkLook = lookCalls[lookCalls.length - 1]!;
    assert.ok(
      lastWalkLook.pitch >= -0.08 && lastWalkLook.pitch <= 0.1,
      `expected final pitch lifted near level horizon, got ${lastWalkLook.pitch}`,
    );
  } finally {
    f.actions.dispose();
  }
});

test('Navigator.navigateTo with lookAtEntityId tracks player eye pitch and smoothly faces player on arrival', async () => {
  const f = fixture('1.21.1');
  makeFlatWorld(f.bot, 63);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.entity.yaw = 0;
  f.bot.entity.pitch = -0.9;
  f.bot.entities[7] = {
    id: 7,
    type: 'player',
    name: 'player',
    username: 'alice',
    position: new Vec3(5.5, 66, 0.5), // 2 blocks higher -> positive eye pitch!
    height: 1.8,
  };
  const lookCalls = attachLookRecorder(f.bot);

  f.bot.pathfinder.goto = async () => {
    // Emit a few walking ticks while approaching
    for (let i = 0; i < 4; i++) {
      f.bot.entity.pitch = -0.9;
      f.bot.emit('physicsTick');
    }
    f.bot.entity.position = new Vec3(4.5, 64, 0.5);
  };

  try {
    const nav = new Navigator(f.bot, 'terrain');
    await nav.navigateTo({ position: { x: 5, y: 64, z: 0 }, range: 2, lookAtEntityId: 7 }, makeCtx().ctx);
    assert.ok(lookCalls.length >= 5, 'should emit walking pitch adjustments plus arrival smoothLook');
    // Final orientation should face +X (yaw ~= -PI/2) and look upward toward elevated player's eyes (pitch > 0.3)
    const finalLook = lookCalls[lookCalls.length - 1]!;
    assert.ok(Math.abs(finalLook.yaw - (-Math.PI / 2)) < 0.15, `expected yaw facing +X (~-1.57), got ${finalLook.yaw}`);
    assert.ok(finalLook.pitch > 0.3, `expected upward eye pitch toward elevated player, got ${finalLook.pitch}`);
  } finally {
    f.actions.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. Navigator.followEntity eye-level gaze & arrival crouch greeting + cooldown
// ---------------------------------------------------------------------------

test('Navigator.followEntity gazes at player eyes during follow/wait and performs arrival crouches with cooldown', async () => {
  const f = fixture('1.21.1');
  makeFlatWorld(f.bot, 63);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.entity.onGround = true;
  f.bot.entity.yaw = 0;
  f.bot.entity.pitch = -0.8;
  const alice: any = {
    id: 11,
    type: 'player',
    name: 'player',
    username: 'alice',
    position: new Vec3(2.0, 65.0, 0.5), // within stopEdge (hDist=1.5 <= 1.7) & 1 block higher
    height: 1.8,
  };
  f.bot.entities[11] = alice;
  const lookCalls = attachLookRecorder(f.bot);

  const sneakTransitions: boolean[] = [];
  f.bot.setControlState = (control: string, state: boolean) => {
    if (control === 'sneak') sneakTransitions.push(state);
  };

  try {
    const nav = new Navigator(f.bot, 'terrain');
    // First follow: player is already in stopEdge -> transitions engaged true->false -> looks at eyes + 2 crouches
    await nav.followEntity(alice, 2, 650, makeCtx().ctx, () => alice);

    const firstSneakPresses = sneakTransitions.filter(s => s === true).length;
    assert.equal(firstSneakPresses, 2, `expected 2 arrival crouches on first catch-up, got ${firstSneakPresses}`);
    assert.equal(sneakTransitions[sneakTransitions.length - 1], false, 'sneak must be released after greeting');
    assert.ok(lookCalls.length >= 1, 'must look toward player eyes while waiting');
    assert.ok(
      lookCalls.some(c => c.pitch > 0.25),
      `expected positive eye pitch toward higher player, got pitches ${lookCalls.map(c => c.pitch.toFixed(2)).join(',')}`,
    );

    // Second follow immediately after: within 15s cooldown -> must NOT spam crouches
    const beforeSecond = sneakTransitions.filter(s => s === true).length;
    await nav.followEntity(alice, 2, 550, makeCtx().ctx, () => alice);
    const secondSneakPresses = sneakTransitions.filter(s => s === true).length - beforeSecond;
    assert.equal(secondSneakPresses, 0, 'follow arrival crouch greeting must obey 15s anti-spam cooldown');
  } finally {
    f.actions.dispose();
  }
});

test('Navigator.followEntity directSteering aims pitch at player eye height instead of 0', async () => {
  const f = fixture('1.21.1');
  makeFlatWorld(f.bot, 63);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.entity.onGround = true;
  const alice: any = {
    id: 12,
    type: 'player',
    name: 'player',
    username: 'alice',
    position: new Vec3(4.5, 64.8, 0.5), // |dy| <= 1.0, clear flat run -> directSteering
    height: 1.8,
  };
  f.bot.entities[12] = alice;
  const lookCalls = attachLookRecorder(f.bot);

  try {
    const nav = new Navigator(f.bot, 'terrain');
    await nav.followEntity(alice, 2, 160, makeCtx().ctx, () => alice);
    assert.ok(lookCalls.length >= 1, 'directSteering must call bot.look');
    const directLook = lookCalls[0]!;
    // alice eye y = 64.8 + 1.62 = 66.42, bot eye y = 64 + 1.62 = 65.62, dy = +0.8 over 4 blocks -> pitch ~= +0.197
    assert.ok(directLook.pitch > 0.12 && directLook.pitch < 0.3, `expected directSteering eye pitch ~0.20, got ${directLook.pitch}`);
  } finally {
    f.actions.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. CompanionPresence: chat look, crouch-back etiquette, isBusy & yield()
// ---------------------------------------------------------------------------

test('CompanionPresence.onPlayerChat smoothly turns to look at speaking player eyes and skips when busy', async () => {
  const f = fixture('1.21.1');
  makeFlatWorld(f.bot, 63);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.entity.onGround = true;
  f.bot.entity.yaw = 0;
  f.bot.entity.pitch = 0;
  f.bot.entities[21] = {
    id: 21,
    type: 'player',
    name: 'player',
    username: 'Alice',
    position: new Vec3(4.5, 65, 0.5),
    height: 1.8,
  };
  const lookCalls = attachLookRecorder(f.bot);

  let busy = false;
  const presence = new CompanionPresence(f.bot, { isBusy: () => busy });
  try {
    const ok = await presence.onPlayerChat('alice');
    assert.equal(ok, true);
    assert.ok(lookCalls.length >= 4, `smoothLook should use 4-6 steps, got ${lookCalls.length}`);
    const last = lookCalls[lookCalls.length - 1]!;
    assert.ok(Math.abs(last.yaw - (-Math.PI / 2)) < 0.08, `expected yaw facing alice (~-1.57), got ${last.yaw}`);
    assert.ok(last.pitch > 0.15, `expected positive pitch toward elevated alice eyes, got ${last.pitch}`);

    // When busy=true, onPlayerChat must immediately skip without touching look
    busy = true;
    const beforeBusy = lookCalls.length;
    const skipped = await presence.onPlayerChat('alice');
    assert.equal(skipped, false);
    assert.equal(lookCalls.length, beforeBusy);
  } finally {
    presence.stop();
    f.actions.dispose();
  }
});

test('CompanionPresence detects nearby player double-crouch (metadata pose=5 and crouching flag) and crouches back', async () => {
  const f = fixture('1.21.1');
  makeFlatWorld(f.bot, 63);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.entity.onGround = true;
  const playerData = f.bot.registry.entitiesByName.player as { metadataKeys?: string[] } | undefined;
  const poseIndex = playerData?.metadataKeys?.indexOf('pose') ?? 6;
  const bob: any = {
    id: 22,
    type: 'player',
    name: 'player',
    username: 'bob',
    position: new Vec3(3.5, 64, 0.5),
    height: 1.8,
    metadata: { [poseIndex]: 0 },
  };
  f.bot.entities[22] = bob;
  attachLookRecorder(f.bot);

  const sneakLog: boolean[] = [];
  f.bot.setControlState = (control: string, state: boolean) => {
    if (control === 'sneak') sneakLog.push(state);
  };

  const presence = new CompanionPresence(f.bot, {
    isBusy: () => false,
    behaviorStyle: { crouchGreet: true, idlePresence: false, expressiveEmotes: false },
    tickMs: 50,
  });
  presence.start();
  try {
    // 1st crouch via metadata pose=5
    bob.metadata[poseIndex] = 5;
    f.bot.emit('entityUpdate', bob);
    bob.metadata[poseIndex] = 0;
    f.bot.emit('entityUpdate', bob);

    // 2nd crouch within 2.5s -> should trigger look + 2-3 crouches back!
    bob.metadata[poseIndex] = 5;
    f.bot.emit('entityUpdate', bob);
    bob.metadata[poseIndex] = 0;
    f.bot.emit('entityUpdate', bob);

    // Wait for smoothLook (~150ms) + 2-3 crouches (~600-850ms)
    await new Promise(r => setTimeout(r, 950));
    const presses = sneakLog.filter(v => v === true).length;
    assert.ok(presses >= 2 && presses <= 3, `expected 2-3 crouch-back presses, got ${presses}`);
    assert.equal(sneakLog[sneakLog.length - 1], false, 'sneak must end released');

    // Immediate second double-crouch within 8s cooldown should NOT re-trigger
    const beforeCooldown = sneakLog.length;
    bob.metadata[poseIndex] = 5;
    f.bot.emit('entityUpdate', bob);
    bob.metadata[poseIndex] = 0;
    f.bot.emit('entityUpdate', bob);
    bob.metadata[poseIndex] = 5;
    f.bot.emit('entityUpdate', bob);
    await new Promise(r => setTimeout(r, 250));
    assert.equal(sneakLog.length, beforeCooldown, '8s cooldown must prevent crouch-back spam');
  } finally {
    presence.stop();
    f.actions.dispose();
  }
});

test('CompanionPresence.yield() immediately aborts in-flight crouch-back and clears sneak & jump', async () => {
  const f = fixture('1.21.1');
  makeFlatWorld(f.bot, 63);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.entity.onGround = true;
  const charlie: any = {
    id: 23,
    type: 'player',
    name: 'player',
    username: 'charlie',
    position: new Vec3(3.5, 64, 0.5),
    height: 1.8,
    crouching: false,
  };
  f.bot.entities[23] = charlie;
  attachLookRecorder(f.bot);

  const controls: Record<string, boolean> = { sneak: false, jump: false };
  let sneakPressesAfterYield = 0;
  let yielded = false;
  f.bot.setControlState = (control: string, state: boolean) => {
    controls[control] = state;
    if (yielded && control === 'sneak' && state === true) sneakPressesAfterYield++;
  };

  const presence = new CompanionPresence(f.bot, {
    isBusy: () => false,
    behaviorStyle: { crouchGreet: true, idlePresence: false },
  });
  presence.start();
  try {
    // Trigger crouch-back via entity.crouching flag
    charlie.crouching = true;
    f.bot.emit('entityUpdate', charlie);
    charlie.crouching = false;
    f.bot.emit('entityUpdate', charlie);
    charlie.crouching = true;
    f.bot.emit('entityUpdate', charlie);

    // Wait just until the first sneak press begins
    await new Promise(r => setTimeout(r, 200));
    controls.jump = true; // also verify yield clears jump
    const t0 = performance.now();
    yielded = true;
    presence.yield();
    const yieldElapsedMs = performance.now() - t0;

    assert.ok(yieldElapsedMs < 15, `yield() must be synchronous and instantaneous, took ${yieldElapsedMs}ms`);
    assert.equal(controls.sneak, false, 'yield() must immediately reset sneak=false');
    assert.equal(controls.jump, false, 'yield() must immediately reset jump=false');

    // Wait long enough for any leaked coroutine to attempt another crouch
    await new Promise(r => setTimeout(r, 400));
    assert.equal(sneakPressesAfterYield, 0, 'cancelled gesture must never press sneak again after yield()');
  } finally {
    presence.stop();
    f.actions.dispose();
  }
});

test('CompanionPresence idle look stays in level/sky pitch range and skips when hostile mob is nearby', async () => {
  const f = fixture('1.21.1');
  makeFlatWorld(f.bot, 63);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.entity.onGround = true;
  const lookCalls = attachLookRecorder(f.bot);

  const presence = new CompanionPresence(f.bot, {
    isBusy: () => false,
    behaviorStyle: { idlePresence: true, expressiveEmotes: false },
  });
  try {
    const ok = await presence.performIdleMicroAction();
    assert.equal(ok, true);
    assert.ok(lookCalls.length >= 4);
    const finalPitch = lookCalls[lookCalls.length - 1]!.pitch;
    assert.ok(finalPitch >= -0.19 && finalPitch <= 0.26, `idle scenery pitch must be in [-0.18, +0.25], got ${finalPitch}`);

    // Spawn a zombie 5 blocks away -> idle action must be blocked
    f.bot.entities[99] = { id: 99, type: 'hostile', name: 'zombie', position: new Vec3(5.5, 64, 0.5) };
    const beforeHostile = lookCalls.length;
    const blocked = await presence.performIdleMicroAction();
    assert.equal(blocked, false, 'must not perform idle gestures with a hostile mob within 8 blocks');
    assert.equal(lookCalls.length, beforeHostile);
  } finally {
    presence.stop();
    f.actions.dispose();
  }
});

test('smoothLook cancels immediately mid-interpolation when isCancelled flips true', async () => {
  const f = fixture('1.21.1');
  const lookCalls = attachLookRecorder(f.bot);
  let cancelled = false;
  f.bot.look = async (yaw: number, pitch: number) => {
    lookCalls.push({ yaw, pitch });
    if (lookCalls.length === 2) cancelled = true;
  };
  try {
    const completed = await smoothLook(f.bot, 1.5, 0.2, () => cancelled, 6, 10);
    assert.equal(completed, false);
    assert.equal(lookCalls.length, 2, 'must stop immediately once cancelled');
  } finally {
    f.actions.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. approach_player & deliver_to_player arrival greeting integration
// ---------------------------------------------------------------------------

test('approach_player executes look_at_entity(head) + friendly crouches on arrival without altering main output', async () => {
  resetArrivalGreetingCooldowns();
  const f = fixture('1.21.1');
  makeFlatWorld(f.bot, 63);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  f.bot.entity.onGround = true;
  f.bot.entities[1] = {
    id: 1,
    type: 'player',
    name: 'player',
    username: 'alice',
    position: new Vec3(5.5, 64, 0.5),
    height: 1.8,
  };
  const lookCalls = attachLookRecorder(f.bot);
  const sneakPresses: boolean[] = [];
  f.bot.setControlState = (control: string, state: boolean) => {
    if (control === 'sneak' && state) sneakPresses.push(true);
  };
  f.bot.pathfinder.goto = async () => {
    f.bot.entity.position = new Vec3(4.2, 64, 0.5);
  };

  try {
    assert.equal(
      companionSkillBudget(companionSkillSchema.parse({ id: 'approach_player', params: { player: 'alice', distance: 2 } })),
      8,
    );
    assert.equal(
      companionSkillBudget(companionSkillSchema.parse({ id: 'deliver_to_player', params: { player: 'alice', item: 'oak_log', count: 1 } })),
      8,
    );

    const res = await executeSkill(f.actions, { id: 'approach_player', params: { player: 'alice', distance: 2 } });
    assert.equal(res.status, 'ok');
    const output = (res.data as any).output;
    assert.equal(output.player, 'alice');
    assert.equal(output.requestedDistance, 2);
    assert.ok(output.distance <= 2, `expected distance <= 2, got ${output.distance}`);

    assert.ok(lookCalls.length >= 1, 'approach_player must look at player head on arrival');
    assert.equal(sneakPresses.length, 2, `approach_player must execute 2 friendly crouches, got ${sneakPresses.length}`);

    // Verify action evidence contains look_at_entity(head) and sneak move
    const ops = res.partialEffects.map(e => (e.data as any)?.operation).filter(Boolean);
    assert.ok(ops.includes('look_at_entity'), `expected look_at_entity in action evidence, got ${JSON.stringify(ops)}`);
    assert.ok(ops.includes('move'), `expected move(sneak) in action evidence, got ${JSON.stringify(ops)}`);

    // Immediate repeat within 12s cooldown: still looks, does not spam crouches
    const beforeRepeatSneaks = sneakPresses.length;
    const res2 = await executeSkill(f.actions, { id: 'approach_player', params: { player: 'alice', distance: 2 } });
    assert.equal(res2.status, 'ok');
    assert.equal(sneakPresses.length - beforeRepeatSneaks, 0, '12s cooldown must suppress repeat crouches');
  } finally {
    f.actions.dispose();
  }
});

test('approach_player silently skips arrival greeting when hostile mob is nearby or health is low', async () => {
  resetArrivalGreetingCooldowns();
  const f = fixture('1.21.1');
  makeFlatWorld(f.bot, 63);
  f.bot.entity.position = new Vec3(4.2, 64, 0.5);
  f.bot.entity.onGround = true;
  f.bot.health = 6; // low health
  f.bot.entities[1] = {
    id: 1,
    type: 'player',
    name: 'player',
    username: 'alice',
    position: new Vec3(5.5, 64, 0.5),
    height: 1.8,
  };
  const lookCalls = attachLookRecorder(f.bot);
  let sneakCount = 0;
  f.bot.setControlState = (control: string, state: boolean) => {
    if (control === 'sneak' && state) sneakCount++;
  };

  try {
    const res = await executeSkill(f.actions, { id: 'approach_player', params: { player: 'alice', distance: 2 } });
    assert.equal(res.status, 'ok', 'unsafe greeting skip must never fail approach_player');
    assert.equal(sneakCount, 0);
    assert.equal(lookCalls.length, 0);
  } finally {
    f.actions.dispose();
  }
});

test('deliver_to_player performs lightweight eye-contact + single crouch nod after toss without altering delivery output', async () => {
  resetArrivalGreetingCooldowns();
  const f = fixture('1.21.1');
  makeFlatWorld(f.bot, 63);
  f.bot.entity.position = new Vec3(3.5, 64, 0.5);
  f.bot.entity.onGround = true;
  f.bot.entities[7] = {
    id: 7,
    type: 'player',
    name: 'player',
    username: 'alice',
    position: new Vec3(5.5, 64, 0.5),
    height: 1.8,
  };
  const oakLog = makeItem('oak_log', 4, 9);
  (oakLog as any).type = f.bot.registry.itemsByName.oak_log.id;
  f.slots[9] = oakLog;
  attachLookRecorder(f.bot);
  f.bot.pathfinder.goto = async (goal: any) => {
    f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5);
  };
  f.bot.toss = async (itemType: number, _meta: unknown, count: number) => {
    const slot = f.slots.find(item => item?.type === itemType);
    if (!slot || slot.count < count) throw new Error('not enough');
    slot.count -= count;
    if (slot.count <= 0) f.slots[slot.slot] = null;
  };

  let sneakCount = 0;
  f.bot.setControlState = (control: string, state: boolean) => {
    if (control === 'sneak' && state) sneakCount++;
  };

  try {
    const res = await executeSkill(f.actions, {
      id: 'deliver_to_player',
      params: { player: 'alice', item: 'oak_log', count: 2 },
    });
    assert.equal(res.status, 'ok', JSON.stringify(res));
    const output = (res.data as any).output;
    assert.equal(output.tossed, 2);
    assert.equal(output.recipientConfirmed, false);
    assert.equal(output.delivery.count, 2);
    assert.equal(sneakCount, 1, `expected 1 lightweight crouch nod after delivery, got ${sneakCount}`);
  } finally {
    f.actions.dispose();
  }
});
