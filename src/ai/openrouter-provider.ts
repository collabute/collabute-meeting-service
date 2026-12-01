import { createOpenAI } from '@ai-sdk/openai';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export const OPENROUTER_CHAT_MODEL = 'anthropic/claude-haiku-5.5';
export const OPENROUTER_EMBEDDING_MODEL = 'openai/text-embedding-3-large';
/**
 * Files the chat agent creates (createArtifact) are written by a stronger
 * model than the chat loop. Override with ARTIFACT_MODEL.
 */
export const OPENROUTER_DEFAULT_ARTIFACT_MODEL = 'anthropic/claude-sonnet-5.5';

/**
 * Priority tier is tried first and sorted by throughput, then other providers
 * are used if it fails. That is OpenRouter's fast, higher-reliability pool.
 */
export const OPENROUTER_SERVICE_TIER = 'priority';

/** Tried in order when the chat model is rate-limited or unavailable upstream. */
export const OPENROUTER_CHAT_FALLBACK_MODELS = ['openai/gpt-6-luna'] as const;

/**
 * Claude Haiku 5.5 rejects non-default sampling parameters with a 400, so they
 * are stripped from chat model requests. Steer output from the prompt instead.
 */
const CHAT_MODEL_UNSUPPORTED_PARAMS = ['temperature', 'top_p', 'top_k'] as const;

/** Let the chat model think as much as it needs. Callers can still override per request. */
export const OPENROUTER_CHAT_REASONING = { effort: 'high' } as const;

export const CHAT_REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high'] as const;
export type ChatReasoningEffort = (typeof CHAT_REASONING_EFFORTS)[number];

/**
 * Chat reasoning effort, read per request so CHAT_REASONING_EFFORT can trade
 * thinking depth for streaming speed without a code change. Unset or unknown
 * values keep OPENROUTER_CHAT_REASONING.
 */
export function chatReasoning(env: NodeJS.ProcessEnv = process.env): {
  effort: ChatReasoningEffort;
} {
  const effort = env.CHAT_REASONING_EFFORT?.trim().toLowerCase();
  return CHAT_REASONING_EFFORTS.includes(effort as ChatReasoningEffort)
    ? { effort: effort as ChatReasoningEffort }
    : OPENROUTER_CHAT_REASONING;
}

/**
 * Thinking for a chat turn (Home chat and meeting chat): none by default, so
 * each model round of the tool loop starts answering in ~0.8 s instead of
 * 2–5 s. CHAT_TURN_REASONING_EFFORT raises it without a code change. Other
 * uses of the chat model (summaries, detection, artifacts) keep chatReasoning().
 */
export function chatTurnReasoningEffort(env: NodeJS.ProcessEnv = process.env): ChatReasoningEffort {
  const effort = env.CHAT_TURN_REASONING_EFFORT?.trim().toLowerCase();
  return CHAT_REASONING_EFFORTS.includes(effort as ChatReasoningEffort)
    ? (effort as ChatReasoningEffort)
    : 'none';
}

/**
 * For small, latency-bound calls (intent routing, follow-up chips, the spoken
 * summary) and voice turns: thinking off. Only `effort: 'none'` (sent as
 * `enabled: false`) turns it off. Measured on Haiku 5.5 via OpenRouter with
 * tools and a 9k-token prompt: first output ~0.8s, against ~1.9–2.9s at
 * "minimal" or "low", which still think when max_tokens is large.
 */
export const FAST_REASONING_OPTIONS = {
  openrouter: { reasoning: { effort: 'none' } },
} as const;

/**
 * Marks a message as a prompt-cache breakpoint. On the agent's system prompt
 * (with the tools before it), later steps of the same turn read it from
 * cache: measured with a 30k-token prompt, first output 0.90s → 0.65s, and
 * cached tokens are billed at a fraction of the price.
 */
export const PROMPT_CACHE_BREAKPOINT = {
  openrouter: { cacheControl: { type: 'ephemeral' } },
} as const;

/**
 * Moves the second cache breakpoint to the newest message, so each step of a
 * tool loop reads everything before it (page snapshots included) from the
 * cache the previous step wrote. The system prompt keeps its own breakpoint;
 * Anthropic allows four, and the SDK carries message overrides into later
 * steps, so earlier ones are cleared here.
 */
export function withRollingCacheBreakpoint<
  M extends { role: string; providerOptions?: Record<string, unknown> },
>(messages: M[]): M[] {
  const last = messages.length - 1;
  return messages.map((message, index) => {
    if (message.role === 'system') return message;
    const { openrouter, ...others } = message.providerOptions ?? {};
    const {
      cacheControl: _cacheControl,
      cache_control: _cache_control,
      ...openrouterRest
    } = (openrouter ?? {}) as Record<string, unknown>;
    const kept: Record<string, unknown> = {
      ...others,
      ...(Object.keys(openrouterRest).length ? { openrouter: openrouterRest } : {}),
    };
    if (index === last) {
      return {
        ...message,
        providerOptions: {
          ...kept,
          openrouter: { ...openrouterRest, ...PROMPT_CACHE_BREAKPOINT.openrouter },
        },
      };
    }
    if (!message.providerOptions) return message;
    const { providerOptions: _old, ...rest } = message;
    return (Object.keys(kept).length ? { ...rest, providerOptions: kept } : rest) as M;
  });
}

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

/**
 * Data-handling rules forced onto every OpenRouter request (chat, embeddings,
 * artifacts): only zero-data-retention endpoints, and only providers that do
 * not collect or train on request data. Applied last, so a caller's
 * providerOptions cannot turn them off.
 */
export const OPENROUTER_PRIVACY_PROVIDER = {
  zdr: true,
  data_collection: 'deny',
} as const;

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  const method = init?.method ?? (input instanceof Request ? input.method : undefined) ?? 'GET';
  return method.toUpperCase();
}

/**
 * Rewrites one OpenRouter JSON body. Returns null when the body cannot carry
 * the privacy rules (not a JSON object), so the caller refuses to send it.
 */
function routeOpenRouterBody(url: string, body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isJsonObject(parsed)) return null;

  const provider = isJsonObject(parsed.provider) ? parsed.provider : {};
  if (!url.includes('/chat/completions')) {
    return JSON.stringify({
      ...parsed,
      provider: { ...provider, ...OPENROUTER_PRIVACY_PROVIDER },
    });
  }

  const isChatModel = parsed.model === OPENROUTER_CHAT_MODEL;
  const request = { ...parsed };
  if (isChatModel) {
    for (const param of CHAT_MODEL_UNSUPPORTED_PARAMS) delete request[param];
    const reasoning: Record<string, unknown> = {
      ...chatReasoning(),
      ...(isJsonObject(parsed.reasoning) ? parsed.reasoning : {}),
    };
    request.reasoning =
      reasoning.effort === 'none' || reasoning.enabled === false ? { enabled: false } : reasoning;
  }
  return JSON.stringify({
    ...request,
    ...(isChatModel && parsed.models === undefined
      ? { models: [OPENROUTER_CHAT_MODEL, ...OPENROUTER_CHAT_FALLBACK_MODELS] }
      : {}),
    service_tier: parsed.service_tier ?? OPENROUTER_SERVICE_TIER,
    provider: {
      ...provider,
      allow_fallbacks: provider.allow_fallbacks ?? true,
      ...OPENROUTER_PRIVACY_PROVIDER,
    },
  });
}

/**
 * Fetch for the OpenRouter providers. Every request that sends a body gets
 * OPENROUTER_PRIVACY_PROVIDER; chat completions also get the service tier,
 * model fallbacks and reasoning defaults. A body that cannot carry the
 * privacy rules is refused rather than sent without them.
 */
export function createOpenRouterFetch(baseFetch: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const method = requestMethod(input, init);
    if (method === 'GET' || method === 'HEAD') {
      return baseFetch(input, init);
    }

    const url = requestUrl(input);
    const body = init?.body;
    const routed = typeof body === 'string' ? routeOpenRouterBody(url, body) : null;
    if (routed === null) {
      throw new Error(
        `Refusing to send OpenRouter ${method} ${url}: the body cannot carry the zero-data-retention rules`,
      );
    }
    return baseFetch(input, { ...init, body: routed });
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

/**
 * Chat goes through OpenRouter's own provider because it streams the model's
 * reasoning as `reasoning-delta` parts and passes reasoning back across tool
 * steps. The OpenAI-compatible provider drops both.
 */
export function createOpenRouterChatProvider(apiKey: string): ReturnType<typeof createOpenRouter> {
  return createOpenRouter({
    apiKey,
    baseURL: OPENROUTER_BASE_URL,
    compatibility: 'strict',
    headers: openRouterHeaders,
    fetch: createOpenRouterFetch(),
  });
}
