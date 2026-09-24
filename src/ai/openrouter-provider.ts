import { createOpenAI } from '@ai-sdk/openai';

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const OPENROUTER_CHAT_MODEL = 'openai/gpt-6-luna';
export const OPENROUTER_EMBEDDING_MODEL = 'openai/text-embedding-3-large';

/**
 * Priority tier is tried first and sorted by throughput, then other providers
 * are used if it fails. That is OpenRouter's fast, higher-reliability pool.
 */
export const OPENROUTER_SERVICE_TIER = 'priority';

/** Tried in order when the chat model is rate-limited or unavailable upstream. */
export const OPENROUTER_CHAT_FALLBACK_MODELS = ['openai/gpt-5.6-luna'] as const;

const openRouterHeaders = {
  'HTTP-Referer': 'https://collabute.ai',
  'X-Title': 'Collabute',
} as const;

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

export function createOpenRouterFetch(baseFetch: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const url = requestUrl(input);
    const body = init?.body;
    if (!url.includes('/chat/completions') || typeof body !== 'string') {
      return baseFetch(input, init);
    }

    try {
      const parsed: unknown = JSON.parse(body);
      if (!isJsonObject(parsed)) {
        return baseFetch(input, init);
      }

      const provider = isJsonObject(parsed.provider) ? parsed.provider : {};
      return baseFetch(input, {
        ...init,
        body: JSON.stringify({
          ...parsed,
          ...(parsed.model === OPENROUTER_CHAT_MODEL && parsed.models === undefined
            ? { models: [OPENROUTER_CHAT_MODEL, ...OPENROUTER_CHAT_FALLBACK_MODELS] }
            : {}),
          service_tier: parsed.service_tier ?? OPENROUTER_SERVICE_TIER,
          provider: {
            ...provider,
            allow_fallbacks: provider.allow_fallbacks ?? true,
          },
        }),
      });
    } catch {
      return baseFetch(input, init);
    }
  };
}

export function createOpenRouterProvider(apiKey: string): ReturnType<typeof createOpenAI> {
  return createOpenAI({
    apiKey,
    baseURL: OPENROUTER_BASE_URL,
    name: 'openrouter',
    headers: openRouterHeaders,
    fetch: createOpenRouterFetch(),
  });
}
