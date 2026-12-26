import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MineflayerChatTransport, type PlayerMessage } from '../src/chat.js';

function fakeBot() {
  const sent: string[] = [];
  const bot = Object.assign(new EventEmitter(), {
    username: 'SIM',
    chat: (text: string) => sent.push(text),
  });
  return { bot, sent };
}

test('chat transport filters self messages and sends directly without the action lease', () => {
  const { bot, sent } = fakeBot();
  const transport = new MineflayerChatTransport(bot as never);
  const messages: PlayerMessage[] = [];
  const off = transport.onMessage(message => messages.push(message));

  bot.emit('chat', 'alice', 'hello');
  bot.emit('chat', 'SIM', 'self message');
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.player, 'alice');
  assert.equal(messages[0]?.text, 'hello');

  transport.send('alice', 'hi');
  assert.deepEqual(sent, ['@alice hi']);

  off();
  bot.emit('chat', 'alice', 'after unsubscribe');
  assert.equal(messages.length, 1);

  transport.dispose();
  bot.emit('chat', 'alice', 'after dispose');
  assert.equal(messages.length, 1);
});

test('chat transport splits long replies along sentence boundaries instead of truncating mid-sentence', () => {
  const { bot, sent } = fakeBot();
  const transport = new MineflayerChatTransport(bot as never, { maxLength: 60 });
  const longText = '第一条教训：箱子别乱存，存箱前先实际查看箱子内容。第二条教训：别把生物当方块搜，找动物用狩猎或实体观测。';
  transport.send('Doctor_Pepper', longText);
  assert.ok(sent.length >= 2 && sent.length <= 3, `expected 2-3 chunks, got ${sent.length}`);
  assert.ok(sent.every(line => line.length <= 60), 'every chunk must respect maxLength');
  assert.ok(sent[0]!.startsWith('@Doctor_Pepper '));
  assert.ok(sent.join('').includes('找动物用狩猎或实体观测'));
  transport.dispose();
});
