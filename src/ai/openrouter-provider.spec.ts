import type { ConfigService } from '@nestjs/config';
import {
  createOpenRouterFetch,
  createOpenRouterProvider,
  OPENROUTER_CHAT_MODEL,
  OPENROUTER_EMBEDDING_MODEL,
} from './openrouter-provider';
import { VercelAiService } from './vercel-ai.service';

describe('OpenRouter provider', () => {
  it('uses the required provider identity and text model', () => {
    const provider = createOpenRouterProvider('test-openrouter-key');
    const model = provider.chat(OPENROUTER_CHAT_MODEL);

    expect(model.provider).toBe('openrouter.chat');
    expect(model.modelId).toBe('openai/gpt-6-luna');
  });

  it('keeps embeddings on their modality-specific model', () => {
    const provider = createOpenRouterProvider('test-openrouter-key');
    const model = provider.embeddingModel(OPENROUTER_EMBEDDING_MODEL);

    expect(model.provider).toBe('openrouter.embedding');
    expect(model.modelId).toBe('openai/text-embedding-3-large');
  });

  it('enforces Luna when a caller requests a stale model', () => {
    const config = {
      get: jest.fn((key: string, fallback?: string) =>
        key === 'OPENROUTER_API_KEY' ? 'test-openrouter-key' : fallback,
      ),
    } as unknown as ConfigService;
    const service = new VercelAiService(config);

    const model = service.getLanguageModel('anthropic/legacy-model');

    expect(model.modelId).toBe('openai/gpt-6-luna');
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
      models: [OPENROUTER_CHAT_MODEL, 'openai/gpt-5.6-luna'],
    });
    expect(JSON.parse(calls[1]).service_tier).toBeUndefined();
  });
});
