import { ConfigService } from '@nestjs/config';
import { generateText, streamText } from 'ai';
import { OpenRouterService, type StreamEvent } from './openrouter.service';

jest.mock('ai', () => ({
  generateText: jest.fn(),
  streamText: jest.fn(),
  stepCountIs: jest.fn(() => ({ type: 'step-count' })),
}));

jest.mock('@posthog/ai', () => ({
  withTracing: (model: unknown) => model,
}));

jest.mock('posthog-node', () => ({
  PostHog: jest.fn(),
}));

const mockedGenerateText = jest.mocked(generateText);
const mockedStreamText = jest.mocked(streamText);

async function* streamParts(parts: unknown[]): AsyncGenerator<unknown> {
  for (const part of parts) {
    yield part;
  }
}

describe('OpenRouterService tool completion contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('synthesizes a final answer when tools succeed but the model emits no text', async () => {
    mockedStreamText.mockReturnValue({
      fullStream: streamParts([
        {
          type: 'tool-call',
          toolCallId: 'tool-1',
          toolName: 'searchTasks',
          input: { status: 'BACKLOG' },
        },
        {
          type: 'tool-result',
          toolCallId: 'tool-1',
          toolName: 'searchTasks',
          output: {
            type: 'task_search',
            tasks: [
              {
                externalKey: 'COL-419',
                title: 'Plan HIPAA compliance implementation',
                priority: 'MEDIUM',
                status: 'BACKLOG',
              },
            ],
          },
        },
        { type: 'finish', finishReason: 'tool-calls' },
      ]),
    } as never);
    mockedGenerateText.mockResolvedValue({
      text: 'Start with COL-419 because it carries compliance risk.',
    } as never);

    const service = new OpenRouterService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'OPENROUTER_API_KEY') return 'test-openrouter-key';
        if (key === 'POSTHOG_PROJECT_API_KEY') return '';
        return fallback;
      }),
    } as unknown as ConfigService);

    const events: StreamEvent[] = [];
    for await (const event of service.streamChatWithTools({
      model: 'gateway/test-model',
      messages: [{ role: 'user', content: 'Prioritize the ownerless backlog.' }],
      tools: {
        searchTasks: {
          description: 'Search tasks',
          inputSchema: {} as never,
          execute: jest.fn(),
        },
      },
      maxSteps: 3,
    })) {
      events.push(event);
    }

    expect(events).toEqual(
      expect.arrayContaining([
        {
          type: 'chunk',
          content: 'Start with COL-419 because it carries compliance risk.',
        },
      ]),
    );
    expect(events.at(-1)).toEqual({ type: 'done' });
    expect(mockedGenerateText).toHaveBeenCalledTimes(1);
  });

  it('returns a deterministic task answer when completion synthesis also returns no text', async () => {
    mockedStreamText.mockReturnValue({
      fullStream: streamParts([
        {
          type: 'tool-result',
          toolCallId: 'tool-1',
          toolName: 'getBacklogRiskTasks',
          output: {
            type: 'backlog_risk_tasks',
            tasks: [
              {
                externalKey: 'COL-419',
                title: 'Plan HIPAA compliance implementation',
                priority: 'HIGH',
                status: 'BACKLOG',
              },
            ],
          },
        },
        { type: 'finish', finishReason: 'tool-calls' },
      ]),
    } as never);
    mockedGenerateText.mockResolvedValue({ text: '' } as never);

    const service = new OpenRouterService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'OPENROUTER_API_KEY') return 'test-openrouter-key';
        if (key === 'POSTHOG_PROJECT_API_KEY') return '';
        return fallback;
      }),
    } as unknown as ConfigService);

    const events: StreamEvent[] = [];
    for await (const event of service.streamChatWithTools({
      model: 'gateway/test-model',
      messages: [{ role: 'user', content: 'Prioritize the ownerless backlog.' }],
      tools: {
        getBacklogRiskTasks: {
          description: 'Get backlog-risk tasks',
          inputSchema: {} as never,
          execute: jest.fn(),
        },
      },
      maxSteps: 3,
    })) {
      events.push(event);
    }

    expect(events).toContainEqual({
      type: 'chunk',
      content:
        'I found 1 relevant task:\n' +
        '- COL-419: Plan HIPAA compliance implementation (HIGH, BACKLOG)',
    });
    expect(events.at(-1)).toEqual({ type: 'done' });
  });

  it('bounds every tool stream and emits exactly one terminal timeout error', async () => {
    mockedStreamText.mockReturnValue({
      fullStream: streamParts([{ type: 'abort' }]),
    } as never);
    const abortController = new AbortController();
    const service = new OpenRouterService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'OPENROUTER_API_KEY') return 'test-openrouter-key';
        if (key === 'POSTHOG_PROJECT_API_KEY') return '';
        return fallback;
      }),
    } as unknown as ConfigService);

    const events: StreamEvent[] = [];
    for await (const event of service.streamChatWithTools({
      model: 'gateway/test-model',
      messages: [{ role: 'user', content: 'Attach this to my memory.' }],
      tools: {},
      abortSignal: abortController.signal,
    })) {
      events.push(event);
    }

    expect(mockedStreamText).toHaveBeenCalledWith(
      expect.objectContaining({
        abortSignal: abortController.signal,
        timeout: {
          totalMs: 4 * 60 * 1000,
          stepMs: 2 * 60 * 1000,
          chunkMs: 45 * 1000,
        },
      }),
    );
    expect(events).toEqual([
      { type: 'error', error: 'The AI response timed out before it finished.' },
    ]);
  });

  it('ends silently when the downstream caller cancels the stream', async () => {
    mockedStreamText.mockReturnValue({
      fullStream: streamParts([{ type: 'abort' }]),
    } as never);
    const abortController = new AbortController();
    abortController.abort();
    const service = new OpenRouterService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'OPENROUTER_API_KEY') return 'test-openrouter-key';
        if (key === 'POSTHOG_PROJECT_API_KEY') return '';
        return fallback;
      }),
    } as unknown as ConfigService);

    const events: StreamEvent[] = [];
    for await (const event of service.streamChatWithTools({
      model: 'gateway/test-model',
      messages: [{ role: 'user', content: 'Cancel this response.' }],
      tools: {},
      abortSignal: abortController.signal,
    })) {
      events.push(event);
    }

    expect(events).toEqual([]);
  });
});
