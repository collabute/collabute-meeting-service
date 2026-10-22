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
import { cleanGeneratedTitle, MeetingAiService } from './meeting-ai.service';
import type { PosthogAnalyticsService, PosthogTraceHandle } from './posthog-analytics.service';
import type { VercelAiService } from './vercel-ai.service';
import type { OrganizationTranscriptionPolicyService } from '../transcription/organization-transcription-policy.service';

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
  getUserLanguage: GatewayMemoryClient['getUserLanguage'] = async () => null,
): Pick<GatewayMemoryClient, 'getMemory' | 'getUserLanguage'> {
  return { getMemory, getUserLanguage };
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

describe('MeetingAiService overview language', () => {
  function createService(language: 'fa' | null, savedLanguage: string | null = null) {
    const generateChatText = jest.fn(
      async (_request: Parameters<VercelAiService['generateChatText']>[0]): Promise<string> =>
        'Generated',
    );
    const aiService = {
      isAvailable: jest.fn(() => true),
      generateChatText,
    } as Pick<VercelAiService, 'isAvailable' | 'generateChatText'>;
    const overviewLanguage = jest.fn(async (_organizationId: string) => language);
    const getUserLanguage = jest.fn(async (_userId: string) => savedLanguage);
    const service = new MeetingAiService(
      aiService as VercelAiService,
      createAnalyticsFake().analytics as PosthogAnalyticsService,
      createMemoryFake(undefined, getUserLanguage) as GatewayMemoryClient,
      { overviewLanguage } as Pick<
        OrganizationTranscriptionPolicyService,
        'overviewLanguage'
      > as OrganizationTranscriptionPolicyService,
    );
    const promptStartingWith = (prefix: string) =>
      generateChatText.mock.calls
        .map(([request]) => request.messages[0]?.content)
        .find(
          (content): content is string =>
            typeof content === 'string' && content.startsWith(prefix),
        );
    const summaryPrompt = () => promptStartingWith('Summarize this meeting');
    const titlePrompt = () => promptStartingWith('Generate a concise');
    return { service, overviewLanguage, getUserLanguage, summaryPrompt, titlePrompt };
  }

  it('asks for a Persian overview and title when the organization transcribes in Persian', async () => {
    const { service, overviewLanguage, getUserLanguage, summaryPrompt, titlePrompt } =
      createService('fa');

    await service.generateBrief('Transcript', undefined, 'meeting-1', 'user-1', 'organization-1');

    expect(getUserLanguage).toHaveBeenCalledWith('user-1');
    expect(overviewLanguage).toHaveBeenCalledWith('organization-1');
    expect(summaryPrompt()).toContain('Write the entire brief in Persian (Farsi)');
    expect(titlePrompt()).toContain('Write the title in Persian (Farsi)');
  });

  it('keeps the overview and title in English for other organizations', async () => {
    const { service, summaryPrompt, titlePrompt } = createService(null);

    await service.generateBrief('Transcript', undefined, 'meeting-1', 'user-1', 'organization-1');

    expect(summaryPrompt()).not.toContain('Persian');
    expect(summaryPrompt()).not.toContain('Write the entire brief in');
    expect(titlePrompt()).toContain('Title Case capitalization');
    expect(titlePrompt()).not.toContain('Write the title in');
  });

  it('keeps English when the owner chose it, even in a Persian organization', async () => {
    const { service, overviewLanguage, summaryPrompt, titlePrompt } = createService('fa', 'en');

    await service.generateBrief('Transcript', undefined, 'meeting-1', 'user-1', 'organization-1');

    expect(overviewLanguage).not.toHaveBeenCalled();
    expect(summaryPrompt()).toContain('Write the entire brief in English');
    expect(titlePrompt()).toContain('Write the title in English');
    expect(summaryPrompt()).not.toContain('Persian');
    expect(titlePrompt()).toContain('Title Case capitalization');
    expect(titlePrompt()).not.toContain('Persian');
  });

  it("writes in the owner's language when the organization has no default", async () => {
    const { service, summaryPrompt, titlePrompt } = createService(null, 'ar');

    await service.generateBrief('Transcript', undefined, 'meeting-1', 'user-1', 'organization-1');

    expect(summaryPrompt()).toContain('Write the entire brief in Arabic');
    expect(titlePrompt()).toContain('Write the title in Arabic');
  });

  it('falls back to the organization when the saved language is not one the app offers', async () => {
    const { service, overviewLanguage, summaryPrompt } = createService('fa', 'de');

    await service.generateBrief('Transcript', undefined, 'meeting-1', 'user-1', 'organization-1');

    expect(overviewLanguage).toHaveBeenCalledWith('organization-1');
    expect(summaryPrompt()).toContain('Write the entire brief in Persian (Farsi)');
  });
});

describe('MeetingAiService title generation', () => {
  function createService(summary: string | Error, titleMemory = '') {
    const generateChatText = jest.fn(
      async (request: Parameters<VercelAiService['generateChatText']>[0]): Promise<string> => {
        const prompt = request.messages[0]?.content;
        if (typeof prompt === 'string' && prompt.startsWith('Generate a concise')) {
          return 'HR Platform Review';
        }
        if (summary instanceof Error) throw summary;
        return summary;
      },
    );
    const aiService = {
      isAvailable: jest.fn(() => true),
      generateChatText,
    } as Pick<VercelAiService, 'isAvailable' | 'generateChatText'>;
    const service = new MeetingAiService(
      aiService as VercelAiService,
      createAnalyticsFake().analytics as PosthogAnalyticsService,
      createMemoryFake(async ({ intentType }) => ({
        ...EMPTY_MEMORY,
        systemPromptAddendum: intentType === 'title' ? titleMemory : '',
      })) as GatewayMemoryClient,
    );
    const titlePrompt = () =>
      generateChatText.mock.calls
        .map(([request]) => request.messages[0]?.content)
        .find(
          (content): content is string =>
            typeof content === 'string' && content.startsWith('Generate a concise'),
        );
    return { service, titlePrompt };
  }

  const opening = 'Quick note: we moved PFM out of the business lines. ';
  const transcript = opening + 'Attendance and leave rules for the HR platform. '.repeat(400);

  it('titles the meeting from its summary instead of the transcript opening', async () => {
    const { service, titlePrompt } = createService('## Overview\nReview of the HR platform.');

    await service.generateBrief(transcript, undefined, 'meeting-1', 'user-1', 'organization-1');

    expect(titlePrompt()).toContain('Meeting summary:\n## Overview\nReview of the HR platform.');
    expect(titlePrompt()).not.toContain(opening);
  });

  it('falls back to the whole transcript when the summary failed', async () => {
    const { service, titlePrompt } = createService(new Error('provider down'));

    await service.generateBrief(transcript, undefined, 'meeting-1', 'user-1', 'organization-1');

    expect(titlePrompt()).toContain(`Transcript:\n${transcript}`);
  });

  it('titles the streamed brief from the summary it is given', async () => {
    const { service, titlePrompt } = createService('unused');

    const stream = await service.streamBrief(
      transcript,
      undefined,
      'meeting-1',
      'user-1',
      'organization-1',
    );
    await expect(stream.generateTitle('Streamed HR platform summary')).resolves.toBe(
      'HR Platform Review',
    );

    expect(titlePrompt()).toContain('Meeting summary:\nStreamed HR platform summary');
  });

  it('treats recent titles as a style reference, not topics to reuse', async () => {
    const { service, titlePrompt } = createService(
      'Summary',
      'Titles of other recent meetings (style reference only):\n- Business Line 2 Checkpoint Review',
    );

    await service.generateBrief(transcript, undefined, 'meeting-1', 'user-1', 'organization-1');

    expect(titlePrompt()).toContain('NAMING STYLE REFERENCE:');
    expect(titlePrompt()).toContain('do not reuse their topics, words, or framing');
    expect(titlePrompt()).not.toContain('maintain naming consistency');
  });
});

describe('cleanGeneratedTitle', () => {
  it('strips quotes, labels, and trailing punctuation', () => {
    expect(cleanGeneratedTitle('"Q4 Revenue Forecast Review."')).toBe('Q4 Revenue Forecast Review');
    expect(cleanGeneratedTitle('**Title:** API Auth Decision')).toBe('API Auth Decision');
    expect(cleanGeneratedTitle('«مرور پلتفرم منابع انسانی دفتر»')).toBe(
      'مرور پلتفرم منابع انسانی دفتر',
    );
  });

  it('keeps the title line when the model reasons first', () => {
    const raw = [
      'Here the transcript is messy, but the main topics are the PFM handover, HR culture content, and the journal tool.',
      '',
      'Title in Persian:',
      '',
      'ارزیابی روزانه عملکرد و مدیریت ژورنال',
    ].join('\n');

    expect(cleanGeneratedTitle(raw)).toBe('ارزیابی روزانه عملکرد و مدیریت ژورنال');
  });

  it('returns empty when the output is only prose', () => {
    expect(
      cleanGeneratedTitle(
        'The meeting covered many different subjects and it is hard to pick one clear primary topic for it.',
      ),
    ).toBe('');
  });
});
