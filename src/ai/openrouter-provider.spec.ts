import type { ConfigService } from '@nestjs/config';
import { embed, generateText } from 'ai';
import {
  chatReasoning,
  createOpenRouterChatProvider,
  createOpenRouterFetch,
  createOpenRouterProvider,
  OPENROUTER_DEFAULT_ARTIFACT_MODEL,
  OPENROUTER_CHAT_MODEL,
  OPENROUTER_EMBEDDING_MODEL,
  chatTurnReasoningEffort,
} from './openrouter-provider';
import { VercelAiService } from './vercel-ai.service';

describe('OpenRouter provider', () => {
  it('uses the required provider identity and text model', () => {
    const provider = createOpenRouterProvider('test-openrouter-key');
    const model = provider.chat(OPENROUTER_CHAT_MODEL);

    expect(model.provider).toBe('openrouter.chat');
    expect(model.modelId).toBe('anthropic/claude-haiku-5.5');
  });

  it('keeps embeddings on their modality-specific model', () => {
    const provider = createOpenRouterProvider('test-openrouter-key');
    const model = provider.embeddingModel(OPENROUTER_EMBEDDING_MODEL);

    expect(model.provider).toBe('openrouter.embedding');
    expect(model.modelId).toBe('openai/text-embedding-3-large');
  });

  it('enforces the pinned chat model when a caller requests a stale model', () => {
    const config = {
      get: jest.fn((key: string, fallback?: string) =>
        key === 'OPENROUTER_API_KEY' ? 'test-openrouter-key' : fallback,
      ),
    } as unknown as ConfigService;
    const service = new VercelAiService(config);

    const model = service.getLanguageModel('anthropic/legacy-model') as { modelId: string };

    expect(model.modelId).toBe('anthropic/claude-haiku-5.5');
  });

  it('tries the priority tier first and keeps provider fallbacks', async () => {
    const calls: string[] = [];
    const baseFetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(typeof init?.body === 'string' ? init.body : '');
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const routedFetch = createOpenRouterFetch(baseFetch);

    await routedFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: OPENROUTER_CHAT_MODEL, messages: [] }),
    });
    await routedFetch('https://openrouter.ai/api/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ model: OPENROUTER_EMBEDDING_MODEL, input: 'hi' }),
    });

    expect(JSON.parse(calls[0])).toMatchObject({
      service_tier: 'priority',
      provider: { allow_fallbacks: true },
      models: [OPENROUTER_CHAT_MODEL, 'openai/gpt-6-luna'],
    });
    expect(JSON.parse(calls[1]).service_tier).toBeUndefined();
  });

  it('strips sampling parameters Claude Haiku 5.5 rejects', async () => {
    const calls: string[] = [];
    const baseFetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(typeof init?.body === 'string' ? init.body : '');
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    await createOpenRouterFetch(baseFetch)('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: OPENROUTER_CHAT_MODEL,
        messages: [],
        temperature: 0.2,
        top_p: 0.9,
        top_k: 40,
        max_tokens: 500,
      }),
    });

    const body = JSON.parse(calls[0]);
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
    expect(body.max_tokens).toBe(500);
  });

  it('asks the chat model for high-effort reasoning unless the caller overrides it', async () => {
    const calls: string[] = [];
    const baseFetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(typeof init?.body === 'string' ? init.body : '');
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const routedFetch = createOpenRouterFetch(baseFetch);

    await routedFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: OPENROUTER_CHAT_MODEL, messages: [] }),
    });
    await routedFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: OPENROUTER_CHAT_MODEL,
        messages: [],
        reasoning: { effort: 'low' },
      }),
    });

    expect(JSON.parse(calls[0]).reasoning).toEqual({ effort: 'high' });
    expect(JSON.parse(calls[1]).reasoning).toEqual({ effort: 'low' });
  });

  it('turns thinking off for effort none, since minimal and low still think', async () => {
    const calls: string[] = [];
    const baseFetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(typeof init?.body === 'string' ? init.body : '');
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const routedFetch = createOpenRouterFetch(baseFetch);

    for (const reasoning of [{ effort: 'none' }, { enabled: false }]) {
      await routedFetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: OPENROUTER_CHAT_MODEL, messages: [], reasoning }),
      });
    }

    expect(JSON.parse(calls[0]).reasoning).toEqual({ enabled: false });
    expect(JSON.parse(calls[1]).reasoning).toEqual({ enabled: false });
  });

  it('takes the chat reasoning effort from CHAT_REASONING_EFFORT', async () => {
    const calls: string[] = [];
    const baseFetch = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(typeof init?.body === 'string' ? init.body : '');
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const previous = process.env.CHAT_REASONING_EFFORT;

    try {
      process.env.CHAT_REASONING_EFFORT = 'medium';
      await createOpenRouterFetch(baseFetch)('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model: OPENROUTER_CHAT_MODEL, messages: [] }),
      });
    } finally {
      if (previous === undefined) delete process.env.CHAT_REASONING_EFFORT;
      else process.env.CHAT_REASONING_EFFORT = previous;
    }

    expect(JSON.parse(calls[0]).reasoning).toEqual({ effort: 'medium' });
    expect(chatReasoning({ CHAT_REASONING_EFFORT: 'LOW' })).toEqual({ effort: 'low' });
    expect(chatReasoning({ CHAT_REASONING_EFFORT: 'extreme' })).toEqual({ effort: 'high' });
    expect(chatReasoning({})).toEqual({ effort: 'high' });
  });
});

describe('chatTurnReasoningEffort', () => {
  it('turns thinking off for chat turns unless CHAT_TURN_REASONING_EFFORT says otherwise', () => {
    expect(chatTurnReasoningEffort({})).toBe('none');
    expect(chatTurnReasoningEffort({ CHAT_TURN_REASONING_EFFORT: 'LOW' })).toBe('low');
    expect(chatTurnReasoningEffort({ CHAT_TURN_REASONING_EFFORT: 'extreme' })).toBe('none');
  });
});

describe('OpenRouter zero data retention', () => {
  const PRIVACY = { zdr: true, data_collection: 'deny' };

  function recordingFetch() {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const baseFetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : {},
      });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    return { calls, routedFetch: createOpenRouterFetch(baseFetch), baseFetch };
  }

  it('restricts chat, artifact and embedding requests to ZDR endpoints with no data collection', async () => {
    const { calls, routedFetch } = recordingFetch();

    await routedFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: OPENROUTER_CHAT_MODEL, messages: [] }),
    });
    await routedFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: OPENROUTER_DEFAULT_ARTIFACT_MODEL, messages: [] }),
    });
    await routedFetch('https://openrouter.ai/api/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({ model: OPENROUTER_EMBEDDING_MODEL, input: ['hi'] }),
    });

    expect(calls[0].body.provider).toEqual({ allow_fallbacks: true, ...PRIVACY });
    expect(calls[1].body.provider).toEqual({ allow_fallbacks: true, ...PRIVACY });
    expect(calls[2].body.provider).toEqual(PRIVACY);
  });

  it('cannot be turned off by a caller, and keeps the caller’s other routing choices', async () => {
    const { calls, routedFetch } = recordingFetch();
    const callerProvider = {
      zdr: false,
      data_collection: 'allow',
      allow_fallbacks: false,
      order: ['amazon-bedrock'],
    };

    await routedFetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({
        model: OPENROUTER_CHAT_MODEL,
        messages: [],
        provider: callerProvider,
      }),
    });
    await routedFetch('https://openrouter.ai/api/v1/embeddings', {
      method: 'POST',
      body: JSON.stringify({
        model: OPENROUTER_EMBEDDING_MODEL,
        input: ['hi'],
        provider: callerProvider,
      }),
    });

    for (const call of calls) {
      expect(call.body.provider).toEqual({
        ...PRIVACY,
        allow_fallbacks: false,
        order: ['amazon-bedrock'],
      });
    }
  });

  it('refuses to send a body that cannot carry the ZDR rules, and passes GETs through', async () => {
    const { routedFetch, baseFetch } = recordingFetch();

    await expect(
      routedFetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        body: 'not json',
      }),
    ).rejects.toThrow(/zero-data-retention/);
    await expect(
      routedFetch('https://openrouter.ai/api/v1/embeddings', {
        method: 'POST',
        body: JSON.stringify(['not', 'an', 'object']),
      }),
    ).rejects.toThrow(/zero-data-retention/);
    expect(baseFetch).not.toHaveBeenCalled();

    await routedFetch('https://openrouter.ai/api/v1/models');
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });

  describe('through the AI SDK providers', () => {
    let fetchSpy: jest.SpyInstance;
    const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];

    beforeEach(() => {
      bodies.length = 0;
      fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        bodies.push({ url, body: JSON.parse(String(init?.body)) });
        const payload = url.endsWith('/embeddings')
          ? {
              object: 'list',
              model: OPENROUTER_EMBEDDING_MODEL,
              data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
              usage: { prompt_tokens: 1, total_tokens: 1 },
            }
          : {
              id: 'gen_1',
              model: OPENROUTER_CHAT_MODEL,
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'ok' },
                  finish_reason: 'stop',
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            };
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });
    });

    afterEach(() => fetchSpy.mockRestore());

    it('sends ZDR rules on embeddings made with embed()', async () => {
      // test/jest-setup.ts mocks @ai-sdk/openai; build the real provider from
      // the exact settings createOpenRouterProvider passes it.
      createOpenRouterProvider('test-openrouter-key');
      const mockedCreateOpenAI = jest.requireMock('@ai-sdk/openai').createOpenAI as jest.Mock;
      const settings = mockedCreateOpenAI.mock.calls.at(-1)[0];
      const { createOpenAI } =
        jest.requireActual<typeof import('@ai-sdk/openai')>('@ai-sdk/openai');
      const provider = createOpenAI(settings);

      await embed({ model: provider.embeddingModel(OPENROUTER_EMBEDDING_MODEL), value: 'hi' });

      expect(bodies).toHaveLength(1);
      expect(bodies[0].url).toBe('https://openrouter.ai/api/v1/embeddings');
      expect(bodies[0].body.provider).toEqual(PRIVACY);
    });

    it('sends ZDR rules on chat even when providerOptions asks to allow retention', async () => {
      const provider = createOpenRouterChatProvider('test-openrouter-key');

      await generateText({
        model: provider.chat(OPENROUTER_CHAT_MODEL),
        prompt: 'hi',
        providerOptions: {
          openrouter: { provider: { zdr: false, data_collection: 'allow' } },
        },
      });

      expect(bodies).toHaveLength(1);
      expect(bodies[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(bodies[0].body.provider).toMatchObject(PRIVACY);
    });
  });
});
