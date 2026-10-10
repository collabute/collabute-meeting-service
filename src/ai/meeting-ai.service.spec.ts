const mockEmbed = jest.fn<Promise<{ embedding: number[] }>, [unknown]>();
const mockGenerateText = jest.fn<
  Promise<{ output: { topics: Array<{ name: string; description: string }> } }>,
  [unknown]
>();

jest.mock('ai', () => ({
  embed: mockEmbed,
  generateText: mockGenerateText,
  Output: {
    object: jest.fn((value: unknown) => value),
  },
}));

import type { GatewayMemoryClient, MemoryInjectionResponse } from '../common';
import { MeetingAiService } from './meeting-ai.service';
import type { PosthogAnalyticsService, PosthogTraceHandle } from './posthog-analytics.service';
import type { VercelAiService } from './vercel-ai.service';

const EMPTY_MEMORY: MemoryInjectionResponse = {
  systemPromptAddendum: '',
  structuredContext: {},
  confidence: 0,
  sources: [],
  memories: [],
  userContext: null,
};

type TraceUpdate = Parameters<PosthogTraceHandle['update']>[0];
type SpanEnd = NonNullable<ReturnType<PosthogTraceHandle['span']>>['end'];

function createAnalyticsFake() {
  const endSpan = jest.fn((..._args: Parameters<SpanEnd>): ReturnType<SpanEnd> => undefined);
  const updateTrace = jest.fn((..._args: [TraceUpdate]): void => undefined);
  const trace = {
    span: jest.fn(() => ({ end: endSpan })),
    update: updateTrace,
  } as unknown as PosthogTraceHandle;
  const createTrace = jest.fn<
    ReturnType<PosthogAnalyticsService['createTrace']>,
    Parameters<PosthogAnalyticsService['createTrace']>
  >(() => trace) as jest.MockedFunction<PosthogAnalyticsService['createTrace']>;
  const flush = jest.fn(async (): Promise<void> => undefined);
  const analytics = { createTrace, flush } as Pick<
    PosthogAnalyticsService,
    'createTrace' | 'flush'
  >;

  return { analytics, createTrace, endSpan, updateTrace };
}

function createMemoryFake(
  getMemory: GatewayMemoryClient['getMemory'] = async () => EMPTY_MEMORY,
): Pick<GatewayMemoryClient, 'getMemory'> {
  return { getMemory };
}

describe('MeetingAiService analytics privacy', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('traces brief input and output lengths without title content', async () => {
    const rawTranscript = 'Private roadmap transcript';
    const calendarTitle = 'Confidential Calendar Title';
    const generatedTitle = 'Generated Private Title';
    const generatedSummary = 'Generated private summary';
    const generateChatText = jest.fn(
      async (request: Parameters<VercelAiService['generateChatText']>[0]): Promise<string> => {
        const prompt = request.messages[0]?.content;
        return typeof prompt === 'string' && prompt.startsWith('Generate a concise')
          ? generatedTitle
          : generatedSummary;
      },
    );
    const aiService = {
      isAvailable: jest.fn(() => true),
      generateChatText,
    } as Pick<VercelAiService, 'isAvailable' | 'generateChatText'>;
    const { analytics, createTrace, endSpan, updateTrace } = createAnalyticsFake();
    const service = new MeetingAiService(
      aiService as VercelAiService,
      analytics as PosthogAnalyticsService,
      createMemoryFake() as GatewayMemoryClient,
    );

    await expect(
      service.generateBrief(
        rawTranscript,
        calendarTitle,
        'meeting-1',
        'user-1',
        'organization-1',
      ),
    ).resolves.toEqual({
      title: generatedTitle,
      summary: generatedSummary,
      aiModel: expect.any(String),
    });

    expect(createTrace).toHaveBeenCalledWith({
      name: 'meeting-brief',
      input: {
        transcriptLength: rawTranscript.length,
        calendarTitleLength: calendarTitle.length,
      },
      metadata: { meetingId: 'meeting-1' },
    });
    expect(endSpan).toHaveBeenCalledWith({ output: { length: generatedTitle.length } });
    expect(endSpan).toHaveBeenCalledWith({ output: { length: generatedSummary.length } });
    expect(updateTrace).toHaveBeenCalledWith({
      output: {
        titleLength: generatedTitle.length,
        summaryLength: generatedSummary.length,
      },
    });

    const analyticsPayloads = JSON.stringify([
      createTrace.mock.calls,
      endSpan.mock.calls,
      updateTrace.mock.calls,
    ]);
    expect(analyticsPayloads).not.toContain(rawTranscript);
    expect(analyticsPayloads).not.toContain(calendarTitle);
    expect(analyticsPayloads).not.toContain(generatedTitle);
  });

  it('traces enrichment lengths and counts without generated content', async () => {
    const rawTranscript = 'Private transcript for enrichment';
    const cleanedTranscript = 'Private cleaned transcript';
    mockGenerateText.mockResolvedValue({
      output: {
        topics: [
          { name: 'Private Topic One', description: 'First private description' },
          { name: 'Private Topic Two', description: 'Second private description' },
        ],
      },
    });
    mockEmbed.mockResolvedValue({ embedding: [0.1, 0.2, 0.3] });

    const aiService = {
      isAvailable: jest.fn(() => true),
      generateChatText: jest.fn(async (): Promise<string> => cleanedTranscript),
      getGateway: jest.fn(
        () => ({}) as NonNullable<ReturnType<VercelAiService['getGateway']>>,
      ),
      getLanguageModel: jest.fn(
        () => ({}) as ReturnType<VercelAiService['getLanguageModel']>,
      ),
      getEmbeddingModel: jest.fn(
        () => ({}) as ReturnType<VercelAiService['getEmbeddingModel']>,
      ),
    } as Pick<
      VercelAiService,
      | 'isAvailable'
      | 'generateChatText'
      | 'getGateway'
      | 'getLanguageModel'
      | 'getEmbeddingModel'
    >;
    const { analytics, createTrace, endSpan, updateTrace } = createAnalyticsFake();
    const service = new MeetingAiService(
      aiService as VercelAiService,
      analytics as PosthogAnalyticsService,
      createMemoryFake() as GatewayMemoryClient,
    );

    const result = await service.processEnrichment(
      rawTranscript,
      'meeting-1',
      'user-1',
      'organization-1',
    );

    expect(result.topics).toHaveLength(2);
    expect(updateTrace).toHaveBeenCalledWith({
      output: {
        cleanedLength: cleanedTranscript.length,
        embeddingDims: 3,
        topicsCount: 2,
      },
    });
    expect(endSpan).toHaveBeenCalledWith({ output: { length: cleanedTranscript.length } });
    expect(endSpan).toHaveBeenCalledWith({ output: { topicsCount: 2 } });
    expect(endSpan).toHaveBeenCalledWith({ output: { dimensions: 3 } });

    const analyticsPayloads = JSON.stringify([
      createTrace.mock.calls,
      endSpan.mock.calls,
      updateTrace.mock.calls,
    ]);
    expect(analyticsPayloads).not.toContain(rawTranscript);
    expect(analyticsPayloads).not.toContain(cleanedTranscript);
    expect(analyticsPayloads).not.toContain('Private Topic One');
  });

  it('traces categorical failures without the raw error message', async () => {
    const rawErrorMessage = 'calendar title and provider response must remain private';
    const upstreamError = Object.assign(new Error(rawErrorMessage), {
      name: 'Upstream Provider/Timeout',
      code: 'auth-token/leak',
    });
    const getMemory = jest.fn(async (): Promise<MemoryInjectionResponse> => {
      throw upstreamError;
    });
    const aiService = {
      isAvailable: jest.fn(() => true),
    } as Pick<VercelAiService, 'isAvailable'>;
    const { analytics, createTrace, updateTrace } = createAnalyticsFake();
    const service = new MeetingAiService(
      aiService as VercelAiService,
      analytics as PosthogAnalyticsService,
      createMemoryFake(getMemory) as GatewayMemoryClient,
    );

    await expect(
      service.processEnrichment(
        'Private transcript',
        'meeting-1',
        'user-1',
        'organization-1',
      ),
    ).rejects.toBe(upstreamError);

    expect(updateTrace).toHaveBeenCalledWith({
      output: {
        errorName: 'UPSTREAM_PROVIDER_TIMEOUT',
        errorCode: 'AUTH_TOKEN_LEAK',
      },
    });
    expect(JSON.stringify([createTrace.mock.calls, updateTrace.mock.calls])).not.toContain(
      rawErrorMessage,
    );
  });
});
