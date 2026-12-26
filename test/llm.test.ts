import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAiCompatibleClient, parseJsonObject } from '../src/llm.js';

test('OpenAI-compatible client sends a chat request and returns content', async () => {
  let seenUrl = '';
  let seenInit: RequestInit | undefined;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    seenUrl = String(url);
    seenInit = init;
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"kind":"reply","text":"ok"}' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const client = new OpenAiCompatibleClient({
    apiKey: 'test-key',
    baseUrl: 'https://api.example.test/v1/',
    model: 'test-model',
    fetcher,
  });

  const content = await client.complete({ system: 'system', user: 'hello' });

  assert.equal(content, '{"kind":"reply","text":"ok"}');
  assert.equal(seenUrl, 'https://api.example.test/v1/chat/completions');
  assert.equal((seenInit?.headers as Record<string, string>).authorization, 'Bearer test-key');
  const body = JSON.parse(String(seenInit?.body));
  assert.equal(body.model, 'test-model');
  assert.equal(body.messages[0].content, 'system');
  assert.equal(body.messages[1].content, 'hello');
});

test('OpenAI-compatible client reports HTTP failures without leaking the key', async () => {
  const fetcher = (async () => new Response('nope', { status: 401 })) as typeof fetch;
  const client = new OpenAiCompatibleClient({
    apiKey: 'test-secret-key',
    baseUrl: 'https://api.example.test',
    model: 'test-model',
    fetcher,
  });

  await assert.rejects(() => client.complete({ system: 's', user: 'u' }), (error: unknown) => {
    assert.match(String(error), /LLM_HTTP_401/);
    assert.doesNotMatch(String(error), /test-secret-key/);
    return true;
  });
});

test('parseJsonObject extracts a single balanced JSON object when trailing text or system tags follow', () => {
  assert.deepEqual(parseJsonObject('{"kind":"respond","text":"hi"}'), { kind: 'respond', text: 'hi' });
  assert.deepEqual(parseJsonObject('```json\n{"kind":"respond","text":"hi"}\n```'), { kind: 'respond', text: 'hi' });
  assert.deepEqual(
    parseJsonObject('{"kind":"respond","text":"包含 {花括号} 和 \\"引号\\" 的总结"}\n\n<system>你的回复已发送。</system>'),
    { kind: 'respond', text: '包含 {花括号} 和 "引号" 的总结' },
  );
  assert.deepEqual(
    parseJsonObject('说明：以下是回复\n{"kind":"respond","text":"ok"}\n\n（说明：未执行操作。）'),
    { kind: 'respond', text: 'ok' },
  );
  assert.equal(parseJsonObject('{"a":1} {"b":2}'), undefined);
  assert.equal(parseJsonObject('plain text without json'), undefined);
});

test('OpenAI-compatible client retries once on transient fetch TypeError without retrying 402', async () => {
  let attempts = 0;
  const flakyFetcher = (async () => {
    attempts++;
    if (attempts === 1) throw new TypeError('fetch failed');
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"kind":"respond","text":"recovered"}' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const client = new OpenAiCompatibleClient({
    apiKey: 'k',
    baseUrl: 'https://api.example.test',
    model: 'm',
    fetcher: flakyFetcher,
  });
  const out = await client.complete({ system: 's', user: 'u' });
  assert.equal(attempts, 2);
  assert.equal(out, '{"kind":"respond","text":"recovered"}');

  let billingAttempts = 0;
  const billingClient = new OpenAiCompatibleClient({
    apiKey: 'k',
    baseUrl: 'https://api.example.test',
    model: 'm',
    fetcher: (async () => {
      billingAttempts++;
      return new Response('insufficient balance', { status: 402 });
    }) as typeof fetch,
  });
  await assert.rejects(() => billingClient.complete({ system: 's', user: 'u' }), /LLM_HTTP_402/);
  assert.equal(billingAttempts, 1, 'must not retry 402 billing errors');
});
