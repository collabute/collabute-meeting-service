import { ConfigService } from '@nestjs/config';
import { generateText, streamText } from 'ai';
import { VercelAiService, type StreamEvent } from './vercel-ai.service';

jest.mock('ai', () => ({
  generateText: jest.fn(),
  streamText: jest.fn(),
  isStepCount: jest.fn(() => ({ type: 'step-count' })),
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

describe('VercelAiService tool completion contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('streams the model reasoning as reasoning events, separated between steps', async () => {
    mockedStreamText.mockReturnValue({
      stream: streamParts([
        { type: 'reasoning-start', id: 'r1' },
        { type: 'reasoning-delta', id: 'r1', text: 'Need the backlog first.' },
        { type: 'reasoning-delta', id: 'r1', text: '' },
        { type: 'reasoning-end', id: 'r1' },
        { type: 'reasoning-start', id: 'r2' },
        { type: 'reasoning-delta', id: 'r2', text: 'COL-419 is riskiest.' },
        { type: 'reasoning-end', id: 'r2' },
        { type: 'text-delta', id: 't1', text: 'Start with COL-419.' },
        { type: 'finish', finishReason: 'stop' },
      ]),
    } as never);

    const service = new VercelAiService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'OPENROUTER_API_KEY') return 'test-ai-gateway-key';
        if (key === 'POSTHOG_PROJECT_API_KEY') return '';
        return fallback;
      }),
    } as unknown as ConfigService);

    const events: StreamEvent[] = [];
    for await (const event of service.streamChatWithTools({
      model: 'gateway/test-model',
      messages: [{ role: 'user', content: 'What should I start with?' }],
      tools: {},
      maxSteps: 3,
    })) {
      events.push(event);
    }

    expect(events.filter((event) => event.type === 'reasoning')).toEqual([
      { type: 'reasoning', content: 'Need the backlog first.' },
      { type: 'reasoning', content: '\n\n' },
      { type: 'reasoning', content: 'COL-419 is riskiest.' },
    ]);
    expect(events).toContainEqual({ type: 'chunk', content: 'Start with COL-419.' });
  });

  it('synthesizes a final answer when tools succeed but the model emits no text', async () => {
    mockedStreamText.mockReturnValue({
      stream: streamParts([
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

    const service = new VercelAiService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'OPENROUTER_API_KEY') return 'test-ai-gateway-key';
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
      stream: streamParts([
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

    const service = new VercelAiService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'OPENROUTER_API_KEY') return 'test-ai-gateway-key';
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
      stream: streamParts([{ type: 'abort' }]),
    } as never);
    const abortController = new AbortController();
    const service = new VercelAiService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'OPENROUTER_API_KEY') return 'test-ai-gateway-key';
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
      stream: streamParts([{ type: 'abort' }]),
    } as never);
    const abortController = new AbortController();
    abortController.abort();
    const service = new VercelAiService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'OPENROUTER_API_KEY') return 'test-ai-gateway-key';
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

  it('keeps a call the tool schema rejected out of the client stream', async () => {
    mockedStreamText.mockReturnValue({
      stream: streamParts([
        {
          type: 'tool-call',
          toolCallId: 'rejected',
          toolName: 'createArtifact',
          input: { brief: 'Persian PDF' },
          dynamic: true,
          invalid: true,
          error: new Error('Invalid input for tool createArtifact'),
        },
        {
          type: 'tool-error',
          toolCallId: 'rejected',
          toolName: 'createArtifact',
          input: { brief: 'Persian PDF' },
          dynamic: true,
          error: new Error('Invalid input for tool createArtifact'),
        },
        {
          type: 'tool-call',
          toolCallId: 'retried',
          toolName: 'createArtifact',
          input: { kind: 'pdf', title: 'Plan', brief: 'Persian PDF' },
        },
        {
          type: 'tool-result',
          toolCallId: 'retried',
          toolName: 'createArtifact',
          output: { artifactId: 'art_1', status: 'ready' },
        },
        { type: 'text-delta', id: 't1', text: 'Ready.' },
        { type: 'finish', finishReason: 'stop' },
      ]),
    } as never);

    const service = new VercelAiService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'OPENROUTER_API_KEY') return 'test-ai-gateway-key';
        if (key === 'POSTHOG_PROJECT_API_KEY') return '';
        return fallback;
      }),
    } as unknown as ConfigService);

    const events: StreamEvent[] = [];
    for await (const event of service.streamChatWithTools({
      model: 'gateway/test-model',
      messages: [{ role: 'user', content: 'Give it in Persian as well' }],
      tools: {},
      maxSteps: 3,
    })) {
      events.push(event);
    }

    const toolEvents = events.filter(
      (event) => event.type === 'tool_call' || event.type === 'tool_result',
    );
    expect(toolEvents).toEqual([
      expect.objectContaining({
        type: 'tool_call',
        toolCall: expect.objectContaining({ id: 'retried' }),
      }),
      expect.objectContaining({
        type: 'tool_result',
        toolResult: expect.objectContaining({ id: 'retried' }),
      }),
    ]);
  });
});
