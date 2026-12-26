import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type LlmRequest = {
  system: string;
  user: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
};

export interface LlmClient {
  complete(request: LlmRequest): Promise<string>;
}

export type OpenAiCompatibleOptions = {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs?: number;
  fetcher?: typeof fetch;
};

/** Minimal OpenAI-compatible chat client. It never logs the API key. */
export class OpenAiCompatibleClient implements LlmClient {
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;

  constructor(private readonly options: OpenAiCompatibleOptions) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetcher = options.fetcher ?? fetch;
  }

  async complete(request: LlmRequest): Promise<string> {
    const maxAttempts = 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const abort = () => controller.abort(request.signal?.reason);
      if (request.signal?.aborted) abort();
      else request.signal?.addEventListener('abort', abort, { once: true });
      try {
        const response = await this.fetcher(
          `${this.options.baseUrl.replace(/\/+$/u, '')}/chat/completions`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${this.options.apiKey}`,
            },
            body: JSON.stringify({
              model: this.options.model,
              messages: [
                { role: 'system', content: request.system },
                { role: 'user', content: request.user },
              ],
              temperature: request.temperature ?? 0.2,
              max_tokens: request.maxTokens ?? 800,
              stream: false,
            }),
            signal: controller.signal,
          },
        );
        if (!response.ok) {
          const transientHttp = response.status === 502 || response.status === 503 || response.status === 504;
          if (transientHttp && attempt < maxAttempts && !request.signal?.aborted) {
            await new Promise(resolve => setTimeout(resolve, 400));
            continue;
          }
          throw new Error(`LLM_HTTP_${response.status}`);
        }
        const data = await response.json() as {
          choices?: Array<{ message?: { content?: unknown } }>;
        };
        const content = data.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content.trim()) throw new Error('LLM_EMPTY_RESPONSE');
        return content;
      } catch (error) {
        const isAbort = request.signal?.aborted || controller.signal.aborted
          || (error instanceof Error && error.name === 'AbortError');
        const isTransientTransport = !isAbort && error instanceof TypeError;
        if (isTransientTransport && attempt < maxAttempts) {
          await new Promise(resolve => setTimeout(resolve, 400));
          continue;
        }
        throw error;
      } finally {
        clearTimeout(timer);
        request.signal?.removeEventListener('abort', abort);
      }
    }
    throw new Error('LLM_EMPTY_RESPONSE');
  }
}

export type LlmProvider = 'deepseek' | 'siliconflow' | 'intern';

type ProviderDefaults = {
  baseUrl: string;
  model: string;
  secret: string;
  envKeys: readonly string[];
};

const PROVIDERS: Record<LlmProvider, ProviderDefaults> = {
  deepseek: {
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    secret: 'deepseek.key',
    envKeys: ['DEEPSEEK_API_KEY'],
  },
  siliconflow: {
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'deepseek-ai/DeepSeek-V3',
    secret: 'siliconflow.key',
    envKeys: ['SILICONFLOW_API_KEY'],
  },
  intern: {
    baseUrl: 'https://discovery-api.intern-ai.org.cn/v1',
    model: 'intern-latest',
    secret: 'intern.key',
    envKeys: ['INTERN_API_KEY', 'INTERN_AI_API_KEY', 'DISCOVERY_API_KEY', 'INTERN_DISCOVERY_API_KEY', 'INTERNLM_API_KEY'],
  },
};

export type LlmSetup = {
  client: LlmClient;
  provider: LlmProvider | 'simple';
  model: string;
  baseUrl: string;
};

function readSecretFromFile(filename: string): string | undefined {
  try {
    return readFileSync(resolve(process.cwd(), '.secrets', filename), 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

function readSecret(provider: LlmProvider, includeShared = true): string | undefined {
  for (const key of PROVIDERS[provider].envKeys) {
    const value = process.env[key]?.trim();
    if (value) return value;
  }
  if (includeShared) {
    const shared = process.env.LLM_API_KEY?.trim();
    if (shared) return shared;
  }
  return readSecretFromFile(PROVIDERS[provider].secret);
}

/**
 * Load an OpenAI-compatible provider from environment or .secrets/.
 * Provider order: LLM_PROVIDER, then deepseek, then siliconflow, then intern.
 * The key is read but never returned or printed.
 */
export function loadLlmFromSecrets(modelVariable = 'LLM_MODEL'): LlmSetup | undefined {
  const requested = process.env.LLM_PROVIDER?.toLowerCase();
  const candidates: LlmProvider[] = requested
    ? (requested === 'deepseek' || requested === 'siliconflow' || requested === 'intern' ? [requested] : [])
    : ['deepseek', 'siliconflow', 'intern'];

  for (const provider of candidates) {
    const apiKey = readSecret(provider);
    if (!apiKey) continue;
    const defaults = PROVIDERS[provider];
    const baseUrl = process.env.LLM_BASE_URL?.trim()
      || (provider === 'intern' ? process.env.INTERN_BASE_URL?.trim() : undefined)
      || defaults.baseUrl;
    const model = process.env[modelVariable]?.trim()
      || process.env.LLM_MODEL?.trim()
      || (provider === 'intern' ? process.env.INTERN_MODEL?.trim() : undefined)
      || defaults.model;
    const timeoutMs = Number(process.env.LLM_TIMEOUT_MS ?? 15_000);
    return {
      client: new OpenAiCompatibleClient({
        apiKey,
        baseUrl,
        model,
        timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 15_000,
      }),
      provider,
      model,
      baseUrl,
    };
  }
  return undefined;
}

/**
 * Load an optional secondary OpenAI-compatible endpoint for simple/routine V2 turns.
 * Prefers explicit LLM_SIMPLE_* variables, then Intern-AI Discovery env keys
 * (https://discovery-api.intern-ai.org.cn/v1). Never prints or returns the key.
 */
export function loadSimpleLlmFromSecrets(): LlmSetup | undefined {
  const explicitKey = process.env.LLM_SIMPLE_API_KEY?.trim() || readSecretFromFile('simple.key');
  const internKey = explicitKey ? undefined : readSecret('intern', false);
  const apiKey = explicitKey ?? internKey;
  if (!apiKey) return undefined;

  const provider: LlmSetup['provider'] = explicitKey && process.env.LLM_SIMPLE_BASE_URL?.trim() ? 'simple' : 'intern';
  const baseUrl = process.env.LLM_SIMPLE_BASE_URL?.trim()
    || process.env.INTERN_BASE_URL?.trim()
    || PROVIDERS.intern.baseUrl;
  const model = process.env.LLM_SIMPLE_MODEL?.trim()
    || process.env.INTERN_MODEL?.trim()
    || PROVIDERS.intern.model;
  const timeoutMs = Number(process.env.LLM_SIMPLE_TIMEOUT_MS ?? 12_000);
  return {
    client: new OpenAiCompatibleClient({
      apiKey,
      baseUrl,
      model,
      timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : 12_000,
    }),
    provider,
    model,
    baseUrl,
  };
}

function extractBalancedObjects(text: string): string[] {
  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        candidates.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return candidates;
}

/** Parse a single JSON object from an LLM reply (tolerating fenced wrappers and trailing commentary). */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const cleaned = text.trim().replace(/^```(?:json)?/iu, '').replace(/```$/u, '').trim();
  try {
    const obj: unknown = JSON.parse(cleaned);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj as Record<string, unknown> : undefined;
  } catch {
    const parsed: Record<string, unknown>[] = [];
    for (const candidate of extractBalancedObjects(cleaned)) {
      try {
        const obj: unknown = JSON.parse(candidate);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsed.push(obj as Record<string, unknown>);
        }
      } catch {
        // Ignore malformed brace fragments in surrounding prose.
      }
    }
    return parsed.length === 1 ? parsed[0] : undefined;
  }
}

/** Bound any LlmClient call by both external cancellation signal and a wall-clock timeout. */
export async function boundedComplete(client: LlmClient, request: LlmRequest, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const abort = () => controller.abort(request.signal?.reason);
  if (request.signal?.aborted) abort();
  else request.signal?.addEventListener('abort', abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      client.complete({ ...request, signal: controller.signal }),
      new Promise<never>((_, reject) => {
        const fail = () => reject(new Error('LLM_CANCELLED'));
        if (controller.signal.aborted) fail();
        else controller.signal.addEventListener('abort', fail, { once: true });
        timer = setTimeout(() => controller.abort(), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    request.signal?.removeEventListener('abort', abort);
  }
}
