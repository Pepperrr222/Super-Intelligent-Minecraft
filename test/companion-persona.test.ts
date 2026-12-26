import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { packAgentContext } from '../src/agent-context.js';
import { MineflayerChatTransport } from '../src/chat.js';
import { AgentLoop } from '../src/agent-loop.js';
import { ActionController } from '../src/controller.js';
import { SkillRegistry } from '../src/skill-runtime.js';
import { TaskScheduler } from '../src/scheduler.js';
import { fixture } from './fixtures.js';
import { applyPersonaCommand, buildPersonaContext, formatCompanionNotice, loadCompanionPersona,
  sanitizePlayerSpeech, saveCompanionPersona, type CompanionPersona, type NoticeKind } from '../src/companion-persona.js';

const persona = loadCompanionPersona({ cwd: 'test', env: {} });
const debug = /NAV_NO_PROGRESS|EXECUTION_FAILED|ASCENT_BLOCKED|GOAL_NOT_REACHED|STALE_TARGET_REF|client_observed|blueprint_completed|evidenceIds|【进度|【安全警告】|原生操作|执行额度|开始执行：|程序自动验收|已暂时挂起|对账中/;

test('five presets, example JSON, explicit environment overrides and validation', () => {
  const voices = new Set();
  for (const preset of ['default', 'chill', 'energetic', 'tsundere', 'knight', 'jarvis'] as const) {
    const p = loadCompanionPersona({ cwd: 'test', preset, env: {}, botName: 'Bot' });
    assert.equal(p.preset, preset);
    assert.equal(p.name, preset === 'jarvis' ? '贾维斯' : 'Bot');
    assert.equal(p.dialogueMode, 'natural');
    voices.add(formatCompanionNotice('control_resume', '', p));
  }
  assert.equal(voices.size, 6);
  const jarvisSwitch = applyPersonaCommand(persona, '贾维斯', { botName: 'Bot' });
  assert.equal(jarvisSwitch.changed, true);
  assert.equal(jarvisSwitch.persona.preset, 'jarvis');
  assert.equal(jarvisSwitch.persona.playerAddress, '先生');
  assert.match(jarvisSwitch.reply, /先生|贾维斯/);
  const env = { SIM_PERSONA_FILE: resolve('config/persona.example.json'), SIM_PERSONA_PRESET: 'knight',
    SIM_PERSONA_NAME: '松鼠', SIM_PERSONA_ROLE: '村民', SIM_PERSONA_STYLE: '温柔', SIM_PERSONA_ADDRESS: '', SIM_DIALOGUE_MODE: 'technical' };
  const p = loadCompanionPersona({ env });
  assert.deepEqual([p.name, p.role, p.speakingStyle, p.playerAddress, p.dialogueMode, p.preset],
    ['松鼠', '村民', '温柔', '', 'technical', 'knight']);
  assert.equal(p.behaviorStyle.greetChance, 0.5);
  assert.throws(() => loadCompanionPersona({ env: { ...env, SIM_DIALOGUE_MODE: 'typo' } }));
});

test('style and shared memories are scoped to owner and ordered by recency', () => {
  const owner = 'Alice';
  const memory = {
    preferences: ['称呼', 'tone', '禁语', '食物'].map((key, i) => ({
      key, value: ['老大', '高冷', '别说好嘞', '面包'][i], updatedAt: i, owner,
    })).concat({ key: 'nickname', value: '邻居', owner: 'Bob', updatedAt: 99 }),
    episodes: ['小屋', '矿洞', '遇险', '回家', '钓鱼'].map((summary, at) => ({
      id: String(at), at, summary, outcome: 'note' as const, tags: [], owner,
    })),
    landmarks: [{ owner, updatedAt: 1, position: { x: 1, y: 2, z: 3 }, dimension: 'overworld', name: '湖边' }],
  };
  const view = buildPersonaContext(persona, memory, [], 'alice');
  assert.equal(view.playerAddress, '老大');
  assert.equal(view.speakingStyle, '高冷');
  assert.equal(formatCompanionNotice('control_stop', '', persona, memory, owner), '老大，停下了');
  assert.equal(view.memoryStyleAdaptations.length, 3);
  assert.equal(view.familiarity, 'close');
  assert.deepEqual(view.recentEpisodes, ['钓鱼', '回家', '遇险']);
  assert.deepEqual(view.landmarks, ['湖边']);
  assert.equal(buildPersonaContext(persona, memory, [], 'Bob').familiarity, 'new');
  assert.equal(buildPersonaContext(persona, { landmarks: memory.landmarks }, [{ player: owner, text: '嗨' }]).familiarity, 'familiar');
});

test('natural notices never repeat technical details and technical notices retain them', () => {
  const kinds: NoticeKind[] = ['start_goal','preempt_suspend','resume_suspended','queue_enqueued','queue_started',
    'paused_budget','paused_deadline','paused_no_progress','paused_stalled_move','paused_reconcile','paused_readonly',
    'control_stop','control_pause','control_resume','control_no_goal','control_status','milestone_progress','survival_warning',
    'assessment_unverifiable','error_retry','busy','backlog_full','storage_error','review_pending','rate_limit','unauthorized'];
  for (const kind of kinds) {
    const detail = kind === 'control_status' || kind === 'assessment_unverifiable' ? '在挖矿（NAV_NO_PROGRESS）'
      : '开始执行：【进度 1/3】【安全警告】原生操作 执行额度 NAV_NO_PROGRESS EXECUTION_FAILED ASCENT_BLOCKED';
    const line = formatCompanionNotice(kind, detail, persona);
    assert.doesNotMatch(line ?? '', debug);
    assert.equal(line === null, ['start_goal', 'queue_started'].includes(kind));
    assert.equal(formatCompanionNotice(kind, detail, { ...persona, dialogueMode: 'technical' }), detail);
  }
});

test('natural speech preserves ordinary chat and coordinates, removes leaked codes and falls back safely', () => {
  const sentence = '老大，坐标（12, 64, -5），还差 2 个 oak_log！';
  assert.equal(sanitizePlayerSpeech(sentence, persona), sentence);
  const result = sanitizePlayerSpeech(sentence + '【进度 1/3】（NAV_NO_PROGRESS） EXECUTION_FAILED ASCENT_BLOCKED GOAL_NOT_REACHED STALE_TARGET_REF client_observed blueprint_completed evidenceIds: ["abc"]', persona);
  assert.equal(result, sentence);
  assert.doesNotMatch(sanitizePlayerSpeech('开始执行：原生操作会保持占用直到释放。', persona), debug);
  assert.ok(sanitizePlayerSpeech('EXECUTION_FAILED', persona).length > 0);
});

test('natural AgentLoop remembers style, silently submits, handles preemption, controls and unverifiable finish', async t => {
  const { actions } = fixture();
  const registry = new SkillRegistry();
  const controller = new ActionController(actions, registry);
  const scheduler = new TaskScheduler(controller, undefined, registry);
  const sent: string[] = [];
  const inputs: any[] = [];
  let step = 0;
  const loop = new AgentLoop({ onMessage: () => () => {}, send: (_, text) => sent.push(text) },
    actions, controller, scheduler, { botName: '小松', persona, survival: false, skills: registry,
      model: { async complete(req) {
        const parsed = JSON.parse(req.user);
        const input = parsed.input ?? parsed;
        inputs.push(input);
        if (input.trigger === 'player_message') {
          if (input.message.text === '叫我老大') return JSON.stringify({ kind: 'remember',
            operations: [{ op: 'set_preference', key: '称呼', value: '老大' }], reply: '好，老大' });
          return JSON.stringify({ kind: 'goal', mode: input.goal ? 'preempt' : 'new', objective: input.message.text,
            criteria: [{ id: 'x', text: '看看周围', unverifiable: true }], assumptions: [] });
        }
        if (step++ === 0) return JSON.stringify({ kind: 'propose', purpose: '看看', operations: [{ type: 'look', yaw: 0, pitch: 0 }] });
        if (input.goal.objective === '先看看这边') return JSON.stringify({ kind: 'finish', assessment: {
          verdicts: [{ criterionId: 'x', verdict: 'met', evidenceIds: [input.freshEvidenceId], explanation: '看过了' }],
          omittedRequirements: [], summary: '这边看过啦' } });
        return JSON.stringify({ kind: 'blocked', reason: 'NAV_NO_PROGRESS' });
      } } });
  t.after(() => loop.stop());
  const message = async (text: string) => {
    await loop.handle({ id: text, player: 'alice', text, receivedAt: Date.now() });
    await loop.whenIdle();
  };
  await message('叫我老大');
  await message('!人设');
  await message('!persona');
  assert.equal(inputs.length, 1);
  assert.equal(sent.filter(line => line.includes('小松') && line.includes('老大')).length, 2);
  await message('看看四周');
  assert.equal(inputs[1].persona.playerAddress, '老大');
  assert.ok(loop.snapshot.events.some(e => e.kind === 'submitted'));
  assert.equal(loop.snapshot.goal?.status, 'paused');
  await message('先看看这边');
  assert.ok(sent.some(line => line.includes('放放')), sent.join('|'));
  assert.ok(sent.includes('这边看过啦'), sent.join('|'));
  assert.equal(loop.snapshot.goal?.status, 'waiting_player');
  await message('!状态');
  await message('!暂停');
  await message('!停');
  assert.doesNotMatch(sent.join('|'), debug);
});

test('context keeps persona before compacting it under extreme pressure', () => {
  const full = { ...persona, customInstructions: '慢点说'.repeat(300) };
  const payload = { persona: full, recent: ['闲聊'.repeat(2000)], goal: { objective: '找矿' } };
  assert.deepEqual(packAgentContext(payload, 4500).persona, full);
  const packed = packAgentContext(payload, 1000);
  assert.equal(packed.persona.dialogueMode, 'natural');
  assert.equal(packed.persona.speakingStyle, persona.speakingStyle);
  assert.equal(packed.goal.objective, '找矿');
  assert.equal(packed.contextCompaction.persona, 'compact');
});

test('natural transport omits automatic mentions and never sends a slash command', () => {
  const { bot } = fixture();
  const lines: string[] = [];
  bot.chat = (text: string) => { lines.push(text); };
  const chat = new MineflayerChatTransport(bot, { dialogueMode: 'natural', maxLength: 24 });
  chat.send('alice', '老大，走吧');
  chat.send('alice', '/help');
  chat.send('alice', '第一段文字足够长所以会单独分开。/help 这段话应该正常显示');
  chat.dispose();
  assert.equal(lines[0], '老大，走吧');
  assert.ok(lines.length >= 4);
  assert.ok(lines.every(line => !line.startsWith('/')));
});

test('in-game !人设 / !persona commands adjust persona live, persist to runtime/persona.json, and propagate to AgentLoop', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sim-persona-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let current = loadCompanionPersona({ cwd: dir, env: {}, botName: 'SIM' });
  const listRes = applyPersonaCommand(current, '列表', { botName: 'SIM' });
  assert.equal(listRes.changed, false);
  assert.match(listRes.reply, /tsundere.*傲娇/);

  const presetRes = applyPersonaCommand(current, '傲娇', { botName: 'SIM' });
  assert.equal(presetRes.changed, true);
  assert.equal(presetRes.persona.preset, 'tsundere');
  current = presetRes.persona;

  const nameRes = applyPersonaCommand(current, '名字 小橘', { botName: 'SIM' });
  assert.equal(nameRes.changed, true);
  assert.equal(nameRes.persona.name, '小橘');
  current = nameRes.persona;

  const addrRes = applyPersonaCommand(current, '称呼 老板', { botName: 'SIM' });
  assert.equal(addrRes.persona.playerAddress, '老板');
  current = addrRes.persona;

  const emotesOff = applyPersonaCommand(current, '动作 关', { botName: 'SIM' });
  assert.equal(emotesOff.persona.behaviorStyle.crouchGreet, false);
  assert.equal(emotesOff.persona.behaviorStyle.idlePresence, false);
  current = emotesOff.persona;

  const freeform = applyPersonaCommand(current, '你是个爱讲冷笑话的矿工老哥', { botName: 'SIM' });
  assert.equal(freeform.changed, true);
  assert.equal(freeform.persona.preset, 'custom');
  assert.equal(freeform.persona.customInstructions, '你是个爱讲冷笑话的矿工老哥');
  current = freeform.persona;

  // Persist to runtime/persona.json and reload cleanly
  saveCompanionPersona(current, { cwd: dir, env: {} });
  const reloaded = loadCompanionPersona({ cwd: dir, env: {}, botName: 'SIM' });
  assert.equal(reloaded.name, '小橘');
  assert.equal(reloaded.playerAddress, '老板');
  assert.equal(reloaded.customInstructions, '你是个爱讲冷笑话的矿工老哥');
  assert.equal(reloaded.behaviorStyle.crouchGreet, false);

  // Live AgentLoop handles !人设 changes without LLM calls, triggers onPersonaChange, and passes updated persona to next LLM call
  const { actions } = fixture();
  const skills = new SkillRegistry();
  const controller = new ActionController(actions, skills);
  const scheduler = new TaskScheduler(controller, undefined, skills);
  const sent: string[] = [];
  const changedSnapshots: CompanionPersona[] = [];
  const seenContexts: any[] = [];
  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: (_player, text) => sent.push(text) },
    actions, controller, scheduler,
    {
      botName: 'SIM',
      owners: ['alice'],
      survival: false,
      persona: loadCompanionPersona({ cwd: dir, env: {}, botName: 'SIM' }),
      onPersonaChange: next => changedSnapshots.push(next),
      model: {
        async complete(req) {
          seenContexts.push(JSON.parse(req.user));
          return JSON.stringify({ kind: 'respond', text: '收到啦' });
        },
      },
    },
  );
  t.after(() => loop.stop());

  await loop.handle({ id: 'p1', player: 'alice', text: '!人设 骑士', receivedAt: Date.now() });
  await loop.handle({ id: 'p2', player: 'alice', text: '!人设 名字 阿银', receivedAt: Date.now() + 1 });
  await loop.handle({ id: 'p3', player: 'alice', text: '!人设 风格 温柔简短', receivedAt: Date.now() + 2 });
  assert.equal(seenContexts.length, 0);
  assert.equal(changedSnapshots.length, 3);
  assert.equal(changedSnapshots[0].preset, 'knight');
  assert.equal(changedSnapshots[1].name, '阿银');
  assert.equal(changedSnapshots[2].speakingStyle, '温柔简短');

  await loop.handle({ id: 'p4', player: 'alice', text: '在干嘛呢', receivedAt: Date.now() + 3 });
  await loop.whenIdle();
  assert.equal(seenContexts.length, 1);
  assert.equal(seenContexts[0].persona.name, '阿银');
  assert.equal(seenContexts[0].persona.speakingStyle, '温柔简短');
  assert.doesNotMatch(sent.join('|'), debug);
});

test('markdown PERSONA.md loads, saves round-trip, and hot-reloads via !人设 重载', async t => {
  const { writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'sim-persona-md-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mdPath = join(dir, 'PERSONA.md');
  writeFileSync(mdPath, [
    '# 我的自定义人设',
    '> 注释行忽略',
    '- **预设**：傲娇',
    '- **名字**：小橘',
    '- **身份**：爱建木屋的红石工程师',
    '- **称呼**：哥们',
    '- **性格**：护短、毒舌、靠谱',
    '- **说话风格**：短句吐槽，干活利索',
    '- **口头禅**：顺手而已、少啰嗦',
    '- **对话模式**：自然',
    '- **连蹲打招呼**：开',
    '- **空闲动作**：关',
    '- **互动概率**：0.4',
    '',
    '## 补充设定',
    '<!-- 注释会被自动忽略 -->',
    '喜欢聊红石机关和木屋设计，绝对不要说“收到指令”。',
  ].join('\n'), 'utf8');

  const loaded = loadCompanionPersona({ cwd: dir, env: {}, botName: 'SIM' });
  assert.equal(loaded.preset, 'tsundere');
  assert.equal(loaded.name, '小橘');
  assert.equal(loaded.role, '爱建木屋的红石工程师');
  assert.equal(loaded.playerAddress, '哥们');
  assert.deepEqual(loaded.personality, ['护短', '毒舌', '靠谱']);
  assert.deepEqual(loaded.catchphrases, ['顺手而已', '少啰嗦']);
  assert.equal(loaded.behaviorStyle.crouchGreet, true);
  assert.equal(loaded.behaviorStyle.idlePresence, false);
  assert.equal(loaded.behaviorStyle.greetChance, 0.4);
  assert.equal(loaded.customInstructions, '喜欢聊红石机关和木屋设计，绝对不要说“收到指令”。');

  // Saving back updates PERSONA.md in Markdown format and round-trips cleanly
  const savedTo = saveCompanionPersona({ ...loaded, name: '阿橘' }, { cwd: dir, env: {} });
  assert.equal(savedTo, mdPath);
  const reloaded = loadCompanionPersona({ cwd: dir, env: {}, botName: 'SIM' });
  assert.equal(reloaded.name, '阿橘');
  assert.equal(reloaded.customInstructions, loaded.customInstructions);

  // Hot-reload via !人设 重载 in AgentLoop
  const { actions } = fixture();
  const skills = new SkillRegistry();
  const controller = new ActionController(actions, skills);
  const scheduler = new TaskScheduler(controller, undefined, skills);
  const sent: string[] = [];
  const loop = new AgentLoop(
    { onMessage: () => () => {}, send: (_p, text) => sent.push(text) },
    actions, controller, scheduler,
    {
      botName: 'SIM',
      owners: ['alice'],
      survival: false,
      persona: reloaded,
      onPersonaReload: () => loadCompanionPersona({ cwd: dir, env: {}, botName: 'SIM' }),
      model: { async complete() { return JSON.stringify({ kind: 'respond', text: 'ok' }); } },
    },
  );
  t.after(() => loop.stop());

  writeFileSync(mdPath, '# 更新\n- 名字：新名字\n- 身份：旅行向导\n', 'utf8');
  await loop.handle({ id: 'r1', player: 'alice', text: '!人设 重载', receivedAt: Date.now() });
  assert.ok(sent.some(line => line.includes('新名字') && line.includes('旅行向导')), sent.join('|'));
});
