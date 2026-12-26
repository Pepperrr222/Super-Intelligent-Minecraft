import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vec3 } from 'vec3';
import { fixture } from './fixtures.js';
import {
  extractSkillDependencies,
  FileLearnedSkillStore,
  MAX_LEARNED_SKILLS,
  MemoryLearnedSkillStore,
  skillReliability,
  toLearnedSkillSummary,
} from '../src/learned-skills.js';
import { companionSkillSchema, createCompanionSkills } from '../src/companion-skills.js';
import { ActionController } from '../src/controller.js';
import { availableOperations } from '../src/basic-operations.js';
import { buildDecisionContext, packAgentContext } from '../src/agent-context.js';
import { emptyAgentState } from '../src/agent-contract.js';
import { CompanionRuntime } from '../src/runtime.js';
import { brainPromptManifest } from '../src/agent-brain.js';
import { AgentLoop } from '../src/agent-loop.js';
import { MemoryAgentStore } from '../src/agent-store.js';

function addItem(bot: any, slots: Array<any>, name: string, delta: number) {
  const existing = slots.filter(i => i?.name === name).reduce((n, i) => n + i.count, 0);
  const total = existing + delta;
  let slot = slots.findIndex(item => item?.name === name);
  if (slot < 0) slot = slots.findIndex((item, i) => i >= 9 && i < 45 && !item);
  if (total <= 0) {
    if (slot >= 0) slots[slot] = null;
    return;
  }
  const type = bot.registry.itemsByName[name].id;
  slots[slot] = { name, count: total, slot, type, metadata: 0 };
}

test('MemoryLearnedSkillStore & FileLearnedSkillStore support persistence, bilingual Top-K retrieval, reliability demotion, and eviction', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-learned-skills-'));
  try {
    // Seed one corrupt file to confirm resilient startup
    writeFileSync(join(dir, 'corrupt_skill.json'), '{bad json', 'utf8');

    const store = new FileLearnedSkillStore(dir);
    store.upsert({
      name: 'clear_snow_mine',
      description: '清理积雪并挖掘石头收集圆石',
      tags: ['snow', 'stone', '雪', '石头'],
      argsHint: '{count: number}',
      code: 'return await sim.findBlocks(["stone"]);',
      defaultMaxOps: 16,
    }, { initialSuccess: true });
    store.upsert({
      name: 'chop_spruce_tree',
      description: '砍伐云杉原木并清理附近树叶',
      tags: ['wood', 'spruce_log', '砍树'],
      code: 'return await sim.findBlocks(["spruce_log"]);',
    }, { initialSuccess: true });

    // Demote clear_snow_mine? No — demote a competing stone skill to verify reliability weighting
    store.upsert({
      name: 'broken_mine',
      description: '清理积雪并挖掘石头收集圆石（旧版本）',
      tags: ['snow', 'stone', '雪', '石头'],
      code: 'throw new Error("old");',
    }, { initialSuccess: true });
    store.recordOutcome('broken_mine', false);
    store.recordOutcome('broken_mine', false);
    store.recordOutcome('broken_mine', false);

    // Reload from disk in a fresh FileLearnedSkillStore instance
    const reloaded = new FileLearnedSkillStore(dir);
    assert.equal(reloaded.list().length, 3);

    const hits = reloaded.retrieve('帮我清理雪地挖石头', 2);
    assert.equal(hits.length, 2);
    assert.equal(hits[0]!.name, 'clear_snow_mine');
    assert.ok(hits[0]!.reliability > hits[1]!.reliability);

    const woodHits = reloaded.retrieve('chop wood spruce_log', 1);
    assert.equal(woodHits[0]!.name, 'chop_spruce_tree');

    // MemoryLearnedSkillStore eviction keeps capacity bounded at MAX_LEARNED_SKILLS and evicts lowest reliability
    const mem = new MemoryLearnedSkillStore();
    for (let i = 0; i < MAX_LEARNED_SKILLS; i++) {
      mem.upsert({
        name: `skill_${i}`,
        description: `skill ${i}`,
        code: 'return true;',
      }, { initialSuccess: true });
    }
    mem.recordOutcome('skill_7', false);
    mem.recordOutcome('skill_7', false);
    assert.equal(mem.list().length, MAX_LEARNED_SKILLS);
    assert.ok(skillReliability(mem.get('skill_7')!) < skillReliability(mem.get('skill_0')!));

    mem.upsert({ name: 'skill_overflow', description: 'new skill', code: 'return 1;' }, { initialSuccess: true });
    assert.equal(mem.list().length, MAX_LEARNED_SKILLS);
    assert.equal(mem.get('skill_7'), undefined);
    assert.ok(mem.get('skill_overflow'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run_script saveAs is verification-gated, and run_learned_skill supports error inspection and upgrade', async () => {
  const f = fixture('1.21.1');
  const learned = new MemoryLearnedSkillStore();
  const controller = new ActionController(f.actions, createCompanionSkills(learned));

  const exec = (id: 'run_script' | 'run_learned_skill', params: Record<string, unknown>) =>
    controller.execute({
      taskId: `ls-${randomUUID()}`,
      planRevision: 1,
      deadline: Date.now() + 20_000,
      step: {
        id: 'skill-0',
        actions: [],
        skill: companionSkillSchema.parse({ id, params }),
        operationPolicy: { maxActions: 12, allowed: availableOperations('1.21.1').filter(t => t !== 'say') },
      },
    });

  try {
    // 1) Failing run_script with saveAs MUST NOT save
    const failedSave = await exec('run_script', {
      code: 'throw new Error("boom");',
      saveAs: { name: 'never_save_broken', description: 'should not persist' },
    });
    assert.equal(failedSave.status, 'error');
    assert.equal(learned.get('never_save_broken'), undefined);

    // 2) Succeeding run_script with saveAs saves verified script
    const okSave = await exec('run_script', {
      code: 'await sim.wait(args.ms ?? 20); return { ok: true, got: args.tag };',
      args: { ms: 20, tag: 'v1' },
      maxOps: 6,
      saveAs: { name: 'timed_wait_probe', description: '等待指定毫秒并回传标签', tags: ['wait'], argsHint: '{ms, tag}' },
    });
    assert.equal(okSave.status, 'ok');
    assert.equal((okSave.data as any).output.savedSkill.name, 'timed_wait_probe');
    assert.equal(learned.get('timed_wait_probe')?.successCount, 1);

    // 3) Run learned skill with args -> increments successCount
    const reused = await exec('run_learned_skill', {
      name: 'timed_wait_probe',
      args: { ms: 20, tag: 'v2' },
    });
    assert.equal(reused.status, 'ok');
    assert.equal((reused.data as any).output.result.got, 'v2');
    assert.equal(learned.get('timed_wait_probe')?.successCount, 2);

    // 4) Seed a buggy learned skill -> failure records failCount, exposes sourceCode + errorLine + localGrid -> overwrite upgrade resets failCount
    learned.upsert({
      name: 'flaky_skill',
      description: '可能会触发参数检查的技能',
      code: 'if (args.fail) {\n  throw new Error("bad step");\n}\nreturn "fixed";',
      defaultMaxOps: 4,
    }, { initialSuccess: true });
    const badRun = await exec('run_learned_skill', { name: 'flaky_skill', args: { fail: true } });
    assert.equal(badRun.status, 'error');
    const badOut = (badRun.data as any).output;
    assert.equal(badOut.errorLine, 2);
    assert.ok(badOut.localGrid);
    assert.ok(badOut.sourceCode.includes('throw new Error("bad step")'));
    assert.equal(learned.get('flaky_skill')?.failCount, 1);

    const upgraded = await exec('run_script', {
      code: 'return "fixed";',
      maxOps: 4,
      saveAs: { name: 'flaky_skill', description: '已修复版技能' },
    });
    assert.equal(upgraded.status, 'ok');
    assert.equal(learned.get('flaky_skill')?.failCount, 0);
    assert.equal(learned.get('flaky_skill')?.successCount, 2);

    // 5) Missing learned skill returns LEARNED_SKILL_NOT_FOUND
    const missing = await exec('run_learned_skill', { name: 'nonexistent_skill' });
    assert.equal(missing.status, 'error');
    assert.equal(missing.error?.code, 'LEARNED_SKILL_NOT_FOUND');
  } finally {
    f.actions.dispose();
  }
});

test('buildDecisionContext injects Top-5 learnedSkills and packAgentContext compacts them under tight budget', () => {
  const f = fixture('1.21.1');
  const learned = new MemoryLearnedSkillStore();
  for (let i = 0; i < 8; i++) {
    learned.upsert({
      name: `mining_helper_${i}`,
      description: `挖石头并清理积雪的通用方法 ${i}`,
      tags: ['stone', 'snow'],
      code: 'return 1;',
    }, { initialSuccess: true });
  }

  try {
    const state = emptyAgentState();
    state.recent.push({ player: 'Doctor_Pepper', text: '在雪地帮我挖点石头', at: Date.now() });
    const ctx = buildDecisionContext({ state, actions: f.actions, learnedSkills: learned });
    assert.equal((ctx.learnedSkills as any[]).length, 5);

    const payload = {
      goal: { objective: '在雪地挖石头', criteria: [{ id: 'c1', text: '挖石头' }] },
      learnedSkills: ctx.learnedSkills,
      evidence: [],
    };
    const normal = packAgentContext(payload, 10_000);
    assert.equal(normal.learnedSkills.length, 5);

    const tight = packAgentContext(payload, 450);
    assert.equal(tight.learnedSkills, undefined);
    assert.equal(tight.contextCompaction.learnedSkills, 'omitted');
  } finally {
    f.actions.dispose();
  }
});

test('CompanionRuntime / AgentLoop learns a verified script via saveAs in goal 1 and reuses it via run_learned_skill in goal 2', async () => {
  const f = fixture('1.21.1');
  const world = new Map<string, string>([
    ['1,64,0', 'stone'],
    ['-1,64,0', 'stone'],
  ]);
  f.bot.entity.position = new Vec3(0.5, 64, 0.5);
  addItem(f.bot, f.slots, 'wooden_pickaxe', 1);

  f.bot.blockAt = (p: Vec3) => {
    const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
    const name = world.get(`${x},${y},${z}`) ?? (y < 64 ? 'grass_block' : 'air');
    return {
      name,
      position: new Vec3(x, y, z),
      stateId: f.bot.registry.blocksByName[name].minStateId,
      boundingBox: name === 'air' ? 'empty' : 'block',
      diggable: name !== 'air',
      getProperties: () => ({}),
    };
  };
  f.bot.canDigBlock = () => true;
  f.bot.equip = async (item: any) => { f.bot.heldItem = item; };
  f.bot.lookAt = async () => {};
  f.bot.stopDigging = () => {};
  f.bot.dig = async (block: any) => {
    world.set(`${block.position.x},${block.position.y},${block.position.z}`, 'air');
    addItem(f.bot, f.slots, 'cobblestone', 1);
  };

  f.actions.dispose();
  const learned = new MemoryLearnedSkillStore();
  const store = new MemoryAgentStore();
  let phase = 0;
  let goal2SawLearnedSkill = false;
  let goal2OpsAfterRefund: number | undefined;

  const runtime = new CompanionRuntime(f.bot, {
    owners: ['Doctor_Pepper'],
    learnedSkills: learned,
    agent: {
      store,
      approvedPromptHash: brainPromptManifest().hash,
      subscribeWorld: () => () => {},
    },
    llm: {
      async complete(input) {
        const packed = JSON.parse(input.user);
        const p = packed.input ?? packed;
        if (p.trigger === 'player_message') {
          phase++;
          if (phase === 1) {
            return JSON.stringify({
              kind: 'goal',
              mode: 'new',
              objective: '用脚本挖东边石头并记住技能',
              criteria: [{
                id: 'c1',
                text: '收集至少 1 个圆石',
                checks: [{ kind: 'collected_at_least', item: 'cobblestone', count: 1 }],
              }],
              assumptions: [],
            });
          }
          return JSON.stringify({
            kind: 'goal',
            mode: 'new',
            objective: '复用已学技能挖西边石头',
            criteria: [{
              id: 'c2',
              text: '再收集至少 1 个圆石',
              checks: [{ kind: 'collected_at_least', item: 'cobblestone', count: 1 }],
            }],
            assumptions: [],
          });
        }

        if (phase === 1) {
          if ((p.goal.collectionTotals?.cobblestone ?? 0) < 1) {
            return JSON.stringify({
              kind: 'skill',
              purpose: '执行并沉淀挖坐标点方块技能',
              invocation: {
                id: 'run_script',
                params: {
                  maxOps: 8,
                  args: { x: 1, y: 64, z: 0 },
                  code: 'return await sim.dig(args.x, args.y, args.z);',
                  saveAs: { name: 'dig_at_coord', description: '挖掘指定坐标处的方块', tags: ['stone', 'dig'], argsHint: '{x, y, z}' },
                },
              },
            });
          }
          return JSON.stringify({
            kind: 'finish',
            assessment: {
              verdicts: [{
                criterionId: 'c1',
                verdict: 'met',
                evidenceIds: [p.freshEvidenceId ?? p.evidence.at(-1).id],
                explanation: '已收集 1 个圆石',
              }],
              omittedRequirements: [],
              summary: '已完成并学习技能。',
            },
          });
        }

        if ((p.goal.collectionTotals?.cobblestone ?? 0) < 1) {
          goal2SawLearnedSkill = (p.learnedSkills ?? []).some((s: any) => s.name === 'dig_at_coord');
          return JSON.stringify({
            kind: 'skill',
            purpose: '复用 dig_at_coord 技能挖 (-1,64,0)',
            invocation: {
              id: 'run_learned_skill',
              params: { name: 'dig_at_coord', args: { x: -1, y: 64, z: 0 }, maxOps: 10 },
            },
          });
        }
        goal2OpsAfterRefund = p.goal.budget.operations;
        return JSON.stringify({
          kind: 'finish',
          assessment: {
            verdicts: [{
              criterionId: 'c2',
              verdict: 'met',
              evidenceIds: [p.freshEvidenceId ?? p.evidence.at(-1).id],
              explanation: '已复用技能再挖出 1 个圆石',
            }],
            omittedRequirements: [],
            summary: '已复用技能完成。',
          },
        });
      },
    },
  });

  try {
    const loop = runtime.interaction as AgentLoop;
    await loop.handle({ id: randomUUID(), player: 'Doctor_Pepper', text: '挖东边石头并学会这个动作', receivedAt: Date.now() });
    await loop.whenIdle();
    assert.equal(loop.snapshot.goal?.status, 'completed');
    assert.ok(learned.get('dig_at_coord'));

    await loop.handle({ id: randomUUID(), player: 'Doctor_Pepper', text: '用刚学的 dig_at_coord 再挖西边石头', receivedAt: Date.now() });
    await loop.whenIdle();
    assert.equal(loop.snapshot.goal?.status, 'completed');
    assert.equal(goal2SawLearnedSkill, true);
    assert.equal(learned.get('dig_at_coord')?.successCount, 2);
    // Goal 2 reserved 10 ops, dig_at_coord ran 1 op (wooden_pickaxe already held -> dig only), refunded 9 -> 127
    assert.equal(goal2OpsAfterRefund, 127);
  } finally {
    runtime.stop();
  }
});

test('learned-skills supports legacy JSON backward compatibility, versioning, rollback, dependencies, and lastError', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-learned-skills-v2-'));
  try {
    // 1) Legacy JSON file without version/previousCode/dependencies/lastError loads cleanly
    const legacy = {
      name: 'legacy_probe',
      description: '旧版技能文件',
      tags: ['legacy'],
      code: 'return 42;',
      defaultMaxOps: 8,
      successCount: 3,
      failCount: 0,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    };
    writeFileSync(join(dir, 'legacy_probe.json'), JSON.stringify(legacy), 'utf8');

    const store = new FileLearnedSkillStore(dir);
    const loadedLegacy = store.get('legacy_probe');
    assert.ok(loadedLegacy);
    assert.equal(loadedLegacy.version, 1);
    assert.deepEqual(loadedLegacy.dependencies, []);
    assert.equal(loadedLegacy.previousCode, undefined);
    assert.equal(loadedLegacy.lastError, undefined);
    assert.equal(store.rollback('legacy_probe'), undefined);

    // 2) extractSkillDependencies parses static sim.callSkill calls and ignores comments/duplicates
    const deps = extractSkillDependencies(`
      // await sim.callSkill('commented_out');
      /* await sim.callSkill("block_commented"); */
      await sim.callSkill('step_one', { a: 1 });
      await sim.callSkill("step_two");
      await sim.callSkill(\`step_one\`);
      await sim['callSkill']('step_three');
      await sim.callSkill(dynamicName);
    `);
    assert.deepEqual(deps, ['step_one', 'step_two', 'step_three']);

    // 3) Version increments only when code changes, storing previousCode & previousVersion
    const v1 = store.upsert({
      name: 'evolving_skill',
      description: '初始版本',
      code: "return await sim.callSkill('step_one');",
    }, { initialSuccess: true });
    assert.equal(v1.version, 1);
    assert.deepEqual(v1.dependencies, ['step_one']);
    assert.equal(v1.previousCode, undefined);

    // Metadata-only update keeps version at 1
    const v1Meta = store.upsert({
      name: 'evolving_skill',
      description: '补充描述',
      code: "return await sim.callSkill('step_one');",
    });
    assert.equal(v1Meta.version, 1);
    assert.equal(v1Meta.previousCode, undefined);

    // Code change bumps version to 2 and saves previousCode
    const v2 = store.upsert({
      name: 'evolving_skill',
      description: '第二版',
      code: "await sim.callSkill('step_one'); return await sim.callSkill('step_two');",
    }, { initialSuccess: true });
    assert.equal(v2.version, 2);
    assert.equal(v2.previousVersion, 1);
    assert.equal(v2.previousCode, "return await sim.callSkill('step_one');");
    assert.deepEqual(v2.dependencies, ['step_one', 'step_two']);

    // 4) recordOutcome records lastError on failure, clears it on success, and reflects in summary
    const failed1 = store.recordOutcome('evolving_skill', false, '第 1 行: BLOCK_NOT_OBSERVED');
    assert.equal(failed1?.failCount, 1);
    assert.equal(failed1?.lastError, '第 1 行: BLOCK_NOT_OBSERVED');
    const summaryWithErr = toLearnedSkillSummary(failed1!);
    assert.equal(summaryWithErr.version, 2);
    assert.deepEqual(summaryWithErr.dependencies, ['step_one', 'step_two']);
    assert.equal(summaryWithErr.lastError, '第 1 行: BLOCK_NOT_OBSERVED');

    // Backwards-compatible 2-arg recordOutcome(name, true) clears lastError
    const recovered = store.recordOutcome('evolving_skill', true);
    assert.equal(recovered?.lastError, undefined);
    assert.equal(toLearnedSkillSummary(recovered!).lastError, undefined);

    // Fail again then rollback -> restores v1 code, clears failCount & lastError, persists to disk
    store.recordOutcome('evolving_skill', false, 'v2 regression');
    store.recordOutcome('evolving_skill', false, 'v2 regression 2');
    const rolled = store.rollback('evolving_skill');
    assert.ok(rolled);
    assert.equal(rolled.code, "return await sim.callSkill('step_one');");
    assert.equal(rolled.version, 1);
    assert.equal(rolled.failCount, 0);
    assert.equal(rolled.lastError, undefined);
    assert.equal(rolled.previousCode, undefined);
    assert.deepEqual(rolled.dependencies, ['step_one']);
    assert.equal(store.rollback('evolving_skill'), undefined);

    const reloaded = new FileLearnedSkillStore(dir);
    const persisted = reloaded.get('evolving_skill');
    assert.ok(persisted);
    assert.equal(persisted.code, "return await sim.callSkill('step_one');");
    assert.equal(persisted.version, 1);
    assert.equal(persisted.failCount, 0);
    assert.equal(persisted.lastError, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run_script saveAs records extracted dependencies and run_learned_skill updates/clears lastError', async () => {
  const f = fixture('1.21.1');
  const learned = new MemoryLearnedSkillStore();
  const controller = new ActionController(f.actions, createCompanionSkills(learned));

  const exec = (id: 'run_script' | 'run_learned_skill', params: Record<string, unknown>) =>
    controller.execute({
      taskId: `ls-evo-${randomUUID()}`,
      planRevision: 1,
      deadline: Date.now() + 20_000,
      step: {
        id: 'skill-0',
        actions: [],
        skill: companionSkillSchema.parse({ id, params }),
        operationPolicy: { maxActions: 12, allowed: availableOperations('1.21.1').filter(t => t !== 'say') },
      },
    });

  try {
    learned.upsert({
      name: 'base_waiter',
      description: '基础等待子技能',
      code: 'if (args.boom) throw new Error("CHILD_BOOM"); await sim.wait(args.ms ?? 50); return { ok: true };',
      defaultMaxOps: 4,
    }, { initialSuccess: true });

    const savedParent = await exec('run_script', {
      code: "const r = await sim.callSkill('base_waiter', { ms: 50, boom: args.boom }); return { fromChild: r };",
      args: { boom: false },
      maxOps: 6,
      saveAs: { name: 'composed_waiter', description: '组合调用 base_waiter' },
    });
    assert.equal(savedParent.status, 'ok', JSON.stringify(savedParent));
    assert.deepEqual(learned.get('composed_waiter')?.dependencies, ['base_waiter']);
    assert.equal((savedParent.data as any).output.savedSkill.version, 1);
    assert.deepEqual((savedParent.data as any).output.savedSkill.dependencies, ['base_waiter']);

    // Failing run_learned_skill stores error.message in lastError
    const failRun = await exec('run_learned_skill', { name: 'composed_waiter', args: { boom: true } });
    assert.equal(failRun.status, 'error');
    assert.ok(learned.get('composed_waiter')?.lastError?.includes('CHILD_BOOM'));

    // Succeeding run_learned_skill clears lastError
    const okRun = await exec('run_learned_skill', { name: 'composed_waiter', args: { boom: false } });
    assert.equal(okRun.status, 'ok');
    assert.equal(learned.get('composed_waiter')?.lastError, undefined);
  } finally {
    f.actions.dispose();
  }
});
