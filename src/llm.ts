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
    this.timeoutMs = options.timeoutMs ?? 45_000;
    this.fetcher = options.fetcher ?? fetch;
  }

  async complete(request: LlmRequest): Promise<string> {
    const flash = this.options.model === 'deepseek-flash';
    const maxAttempts = flash ? 3 : 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (request.signal?.aborted) throw new Error('LLM_CANCELLED');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const abort = () => controller.abort(request.signal?.reason);
      request.signal?.addEventListener('abort', abort, { once: true });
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
              ...(flash ? { thinking: { type: 'disabled' } } : {}),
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
        if (typeof content !== 'string' || !content.trim()) {
          if (flash && attempt < maxAttempts && !request.signal?.aborted) {
            await new Promise(resolve => setTimeout(resolve, 400));
            continue;
          }
          throw new Error('LLM_EMPTY_RESPONSE');
        }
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

export type LlmProvider = 'deepseek' | 'siliconflow' | 'intern' | 'tokensanywhere';
export type LlmProviderName = LlmProvider | 'simple' | 'proactive' | 'custom';

type ProviderDefaults = {
  baseUrl: string;
  model: string;
  secret: string;
  envKeys: readonly string[];
  baseEnvKeys?: readonly string[];
  modelEnvKeys?: readonly string[];
};

const PROVIDERS: Record<LlmProvider, ProviderDefaults> = {
  deepseek: {
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    secret: 'deepseek.key',
    envKeys: ['DEEPSEEK_API_KEY'],
    baseEnvKeys: ['DEEPSEEK_BASE_URL'],
    modelEnvKeys: ['DEEPSEEK_MODEL'],
  },
  siliconflow: {
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'deepseek-ai/DeepSeek-V3',
    secret: 'siliconflow.key',
    envKeys: ['SILICONFLOW_API_KEY'],
    baseEnvKeys: ['SILICONFLOW_BASE_URL'],
    modelEnvKeys: ['SILICONFLOW_MODEL'],
  },
  intern: {
    baseUrl: 'https://discovery-api.intern-ai.org.cn/v1',
    model: 'intern-latest',
    secret: 'intern.key',
    envKeys: ['INTERN_API_KEY', 'INTERN_AI_API_KEY', 'DISCOVERY_API_KEY', 'INTERN_DISCOVERY_API_KEY', 'INTERNLM_API_KEY'],
    baseEnvKeys: ['INTERN_BASE_URL'],
    modelEnvKeys: ['INTERN_MODEL'],
  },
  tokensanywhere: {
    baseUrl: 'https://tokens-anywhere.com/v1',
    model: 'deepseek-flash',
    secret: 'tokensanywhere.key',
    envKeys: ['TOKENSANYWHERE_API_KEY', 'TOKENS_ANYWHERE_API_KEY'],
    baseEnvKeys: ['TOKENSANYWHERE_BASE_URL', 'TOKENS_ANYWHERE_BASE_URL'],
    modelEnvKeys: ['TOKENSANYWHERE_MODEL', 'TOKENS_ANYWHERE_MODEL'],
  },
};

export type LlmSetup = {
  client: LlmClient;
  provider: LlmProviderName;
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

function isBuiltInProvider(value: string | undefined): value is LlmProvider {
  return value === 'deepseek' || value === 'siliconflow' || value === 'intern' || value === 'tokensanywhere';
}

function isCustomProviderName(value: string | undefined): boolean {
  return value === 'custom' || value === 'openai' || value === 'openai-compatible' || value === 'openai_compatible';
}

function resolveCustomConfig(modelVariable: string, explicitKey?: string, explicitBase?: string): {
  apiKey: string; baseUrl: string; model: string;
} | undefined {
  const apiKey = explicitKey?.trim()
    || process.env.LLM_CUSTOM_API_KEY?.trim()
    || process.env.OPENAI_API_KEY?.trim()
    || process.env.LLM_API_KEY?.trim()
    || readSecretFromFile('custom.key');
  if (!apiKey) return undefined;
  const baseUrl = explicitBase?.trim()
    || process.env.LLM_CUSTOM_BASE_URL?.trim()
    || process.env.OPENAI_BASE_URL?.trim()
    || process.env.LLM_BASE_URL?.trim();
  if (!baseUrl) return undefined;
  const model = process.env[modelVariable]?.trim()
    || process.env.LLM_CUSTOM_MODEL?.trim()
    || process.env.OPENAI_MODEL?.trim()
    || process.env.LLM_MODEL?.trim()
    || 'custom-model';
  return { apiKey, baseUrl, model };
}

function resolveProviderConfig(provider: LlmProvider, options: {
  modelVariable: string;
  apiKeyOverride?: string;
  baseOverride?: string;
  modelOverride?: string;
  preferProviderModelEnv?: boolean;
}): { apiKey: string; baseUrl: string; model: string } | undefined {
  const apiKey = options.apiKeyOverride?.trim() || readSecret(provider);
  if (!apiKey) return undefined;
  const defaults = PROVIDERS[provider];
  const baseUrl = options.baseOverride?.trim()
    || defaults.baseEnvKeys?.map(key => process.env[key]?.trim()).find(Boolean)
    || process.env.LLM_BASE_URL?.trim()
    || defaults.baseUrl;
  const providerModel = defaults.modelEnvKeys?.map(key => process.env[key]?.trim()).find(Boolean);
  const model = options.modelOverride?.trim()
    || (options.preferProviderModelEnv ? providerModel : undefined)
    || process.env[options.modelVariable]?.trim()
    || process.env.LLM_MODEL?.trim()
    || providerModel
    || defaults.model;
  return { apiKey, baseUrl, model };
}

function toSetup(provider: LlmProviderName, config: { apiKey: string; baseUrl: string; model: string }, timeoutMs: number): LlmSetup {
  return {
    client: new OpenAiCompatibleClient({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      model: config.model,
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 45_000,
    }),
    provider,
    model: config.model,
    baseUrl: config.baseUrl,
  };
}

/**
 * Load an OpenAI-compatible provider from environment or .secrets/.
 * Provider order: LLM_PROVIDER, then deepseek, siliconflow, intern, tokensanywhere.
 * Supports SiliconFlow model ids (Kimi K2, GLM, DeepSeek, Qwen, ...) via LLM_MODEL
 * and custom OpenAI-compatible endpoints via LLM_PROVIDER=custom/openai.
 * The key is read but never returned or printed.
 */
export function loadLlmFromSecrets(modelVariable = 'LLM_MODEL'): LlmSetup | undefined {
  const requested = process.env.LLM_PROVIDER?.trim().toLowerCase();
  const timeoutMs = Number(process.env.LLM_TIMEOUT_MS ?? 45_000);
  if (isCustomProviderName(requested)) {
    const custom = resolveCustomConfig(modelVariable);
    return custom ? toSetup('custom', custom, timeoutMs) : undefined;
  }
  const candidates: LlmProvider[] = requested
    ? (isBuiltInProvider(requested) ? [requested] : [])
    : ['deepseek', 'siliconflow', 'intern', 'tokensanywhere'];

  for (const provider of candidates) {
    const config = resolveProviderConfig(provider, { modelVariable });
    if (!config) continue;
    return toSetup(provider, config, timeoutMs);
  }
  return undefined;
}

/**
 * Load an optional secondary OpenAI-compatible endpoint for simple/routine V2 turns
 * and concurrent social replies. Prefers explicit LLM_SIMPLE_* variables, then
 * Intern-AI Discovery env keys, and also supports provider selection via
 * LLM_SIMPLE_PROVIDER plus SiliconFlow model ids via LLM_SIMPLE_MODEL.
 * Never prints or returns the key.
 */
export function loadSimpleLlmFromSecrets(): LlmSetup | undefined {
  const timeoutMs = Number(process.env.LLM_SIMPLE_TIMEOUT_MS ?? 12_000);
  const explicitKey = process.env.LLM_SIMPLE_API_KEY?.trim() || readSecretFromFile('simple.key');
  const explicitBase = process.env.LLM_SIMPLE_BASE_URL?.trim();
  const requestedProvider = process.env.LLM_SIMPLE_PROVIDER?.trim().toLowerCase();

  if (isCustomProviderName(requestedProvider)) {
    const custom = resolveCustomConfig('LLM_SIMPLE_MODEL', explicitKey, explicitBase);
    return custom ? toSetup(explicitKey && explicitBase ? 'simple' : 'custom', custom, timeoutMs) : undefined;
  }
  if (isBuiltInProvider(requestedProvider)) {
    const config = resolveProviderConfig(requestedProvider, {
      modelVariable: 'LLM_SIMPLE_MODEL',
      apiKeyOverride: explicitKey || (requestedProvider === 'intern' ? readSecret('intern', false) : undefined),
      baseOverride: explicitBase,
      preferProviderModelEnv: !process.env.LLM_SIMPLE_MODEL?.trim(),
    });
    return config ? toSetup(requestedProvider, config, timeoutMs) : undefined;
  }

  // SiliconFlow smooth route when explicitly opted via a simple model id.
  if (!explicitKey && process.env.LLM_SIMPLE_MODEL?.trim() && process.env.SILICONFLOW_API_KEY?.trim()) {
    const config = resolveProviderConfig('siliconflow', {
      modelVariable: 'LLM_SIMPLE_MODEL',
      baseOverride: explicitBase,
    });
    if (config) return toSetup('siliconflow', config, timeoutMs);
  }

  const internKey = explicitKey ? undefined : readSecret('intern', false);
  const apiKey = explicitKey ?? internKey;
  if (!apiKey) return undefined;

  const provider: LlmProviderName = explicitKey && explicitBase ? 'simple' : 'intern';
  const baseUrl = explicitBase
    || process.env.INTERN_BASE_URL?.trim()
    || PROVIDERS.intern.baseUrl;
  const model = process.env.LLM_SIMPLE_MODEL?.trim()
    || process.env.INTERN_MODEL?.trim()
    || PROVIDERS.intern.model;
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

/**
 * Load an optional fast model for proactive companion speech.
 * - Explicit LLM_PROACTIVE_PROVIDER (deepseek/siliconflow/intern/custom/openai) and/or
 *   LLM_PROACTIVE_API_KEY/.secrets/proactive.key take priority.
 * - When unconfigured, smoothly uses SiliconFlow if its key is present (default model
 *   zai-org/GLM-5.3-Flash, overridable with LLM_PROACTIVE_MODEL).
 * - Returns undefined when no usable key exists, so callers fall back to persona lines.
 * The key is read but never returned or printed.
 */
export function loadProactiveLlmFromSecrets(): LlmSetup | undefined {
  const timeoutMs = Number(process.env.LLM_PROACTIVE_TIMEOUT_MS ?? 5_000);
  const requestedProvider = process.env.LLM_PROACTIVE_PROVIDER?.trim().toLowerCase();
  const explicitKey = process.env.LLM_PROACTIVE_API_KEY?.trim() || readSecretFromFile('proactive.key');
  const explicitBase = process.env.LLM_PROACTIVE_BASE_URL?.trim();
  const explicitModel = process.env.LLM_PROACTIVE_MODEL?.trim();

  if (requestedProvider) {
    if (isCustomProviderName(requestedProvider)) {
      const custom = resolveCustomConfig('LLM_PROACTIVE_MODEL', explicitKey, explicitBase);
      if (!custom) return undefined;
      if (explicitModel) custom.model = explicitModel;
      return toSetup('custom', custom, timeoutMs);
    }
    if (!isBuiltInProvider(requestedProvider)) return undefined;
    const config = resolveProviderConfig(requestedProvider, {
      modelVariable: 'LLM_PROACTIVE_MODEL',
      apiKeyOverride: explicitKey || undefined,
      baseOverride: explicitBase,
      modelOverride: explicitModel,
      preferProviderModelEnv: !explicitModel,
    });
    return config ? toSetup(requestedProvider, config, timeoutMs) : undefined;
  }

  if (explicitKey) {
    if (!explicitBase) return undefined;
    return toSetup('proactive', {
      apiKey: explicitKey,
      baseUrl: explicitBase,
      model: explicitModel || process.env.LLM_MODEL?.trim() || 'glm-4-flash',
    }, timeoutMs);
  }

  if (explicitModel) {
    const providerOrder: LlmProvider[] = ['siliconflow', 'deepseek', 'intern'];
    for (const provider of providerOrder) {
      if (!readSecret(provider, provider !== 'siliconflow')) continue;
      const config = resolveProviderConfig(provider, {
        modelVariable: 'LLM_PROACTIVE_MODEL',
        baseOverride: explicitBase,
        modelOverride: explicitModel,
      });
      if (config) return toSetup(provider, config, timeoutMs);
    }
    const custom = resolveCustomConfig('LLM_PROACTIVE_MODEL', explicitKey, explicitBase);
    if (custom) {
      custom.model = explicitModel;
      return toSetup('custom', custom, timeoutMs);
    }
    return undefined;
  }

  const siliconflowKey = readSecret('siliconflow', false);
  if (siliconflowKey) {
    const config = resolveProviderConfig('siliconflow', {
      modelVariable: 'LLM_PROACTIVE_MODEL',
      apiKeyOverride: siliconflowKey,
      baseOverride: explicitBase,
      modelOverride: explicitModel || 'zai-org/GLM-5.3-Flash',
    });
    if (config) return toSetup('siliconflow', config, timeoutMs);
  }
  return undefined;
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
