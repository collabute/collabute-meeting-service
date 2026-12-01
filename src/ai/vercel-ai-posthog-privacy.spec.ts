import type { ConfigService } from '@nestjs/config';
import { withTracing } from '@posthog/ai';
import { PostHog } from 'posthog-node';
import { scrubLlmAnalyticsEvent } from './posthog-privacy';
import { VercelAiService, type LlmAnalyticsContext } from './vercel-ai.service';

jest.mock('@posthog/ai', () => ({
  withTracing: jest.fn((model: unknown) => model),
}));

jest.mock('posthog-node', () => ({
  PostHog: jest.fn().mockImplementation(() => ({
    capture: jest.fn(),
    flush: jest.fn(),
    shutdown: jest.fn(),
  })),
}));

function service(): VercelAiService {
  const config = {
    get: jest.fn((key: string, fallback?: string) => {
      if (key === 'OPENROUTER_API_KEY') return 'test-openrouter-key';
      if (key === 'POSTHOG_PROJECT_API_KEY') return 'phc_test';
      return fallback;
    }),
  } as unknown as ConfigService;
  return new VercelAiService(config);
}

describe('VercelAiService PostHog LLM analytics privacy', () => {
  beforeEach(() => jest.clearAllMocks());

  it('scrubs every event the LLM analytics client sends', () => {
    service();

    expect(PostHog).toHaveBeenCalledWith(
      'phc_test',
      expect.objectContaining({ before_send: scrubLlmAnalyticsEvent }),
    );
  });

  it('always traces in privacy mode, even when a caller asks for it off', () => {
    const ai = service();
    // An old caller (or a cast) cannot switch privacy mode off.
    const optOut = {
      traceId: 'trace_1',
      privacyMode: false,
    } as unknown as LlmAnalyticsContext;

    ai.getLanguageModel('anthropic/claude-haiku-5.5', optOut);
    ai.getArtifactModel(optOut);
    ai.getEmbeddingModel('openai/text-embedding-3-large', optOut);
    ai.getLanguageModel('anthropic/claude-haiku-5.5');

    const calls = (withTracing as jest.Mock).mock.calls;
    expect(calls).toHaveLength(4);
    for (const [, , options] of calls) {
      expect(options.posthogPrivacyMode).toBe(true);
    }
  });
});
