import { ConfigService } from '@nestjs/config';
import { streamText } from 'ai';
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

const mockedStreamText = jest.mocked(streamText);

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const createService = () =>
  new VercelAiService({
    get: jest.fn((key: string, fallback?: unknown) => {
      if (key === 'OPENROUTER_API_KEY') return 'test-ai-gateway-key';
      if (key === 'POSTHOG_PROJECT_API_KEY') return '';
      return fallback;
    }),
  } as unknown as ConfigService);

const collect = async (stream: AsyncGenerator<StreamEvent>): Promise<StreamEvent[]> => {
  const events: StreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
};

/** A model stream that ends the way the SDK does once its signal aborts. */
const streamUntilAborted = (
  options: { abortSignal?: AbortSignal },
  before: unknown[],
): AsyncGenerator<unknown> =>
  (async function* () {
    for (const part of before) yield part;
    await new Promise<void>((resolve) => {
      if (options.abortSignal?.aborted) resolve();
      options.abortSignal?.addEventListener('abort', () => resolve());
    });
    yield { type: 'abort' };
  })();

describe('VercelAiService idle timeout', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('ends a run whose model goes quiet, with the timeout message', async () => {
    mockedStreamText.mockImplementation(((options: { abortSignal?: AbortSignal }) => ({
      stream: streamUntilAborted(options, [{ type: 'text-delta', id: 't1', text: 'Working' }]),
    })) as never);

    const events = await collect(
      createService().streamChatWithTools({
        model: 'gateway/test-model',
        messages: [{ role: 'user', content: 'Hello' }],
        tools: {},
        idleTimeout: { idleMs: 40, exemptTools: ['createArtifact'] },
      }),
    );

    expect(events).toEqual([
      { type: 'chunk', content: 'Working' },
      { type: 'error', error: 'The AI response timed out before it finished.' },
    ]);
  });

  it('waits for an exempt tool that runs longer than the idle time', async () => {
    mockedStreamText.mockReturnValue({
      stream: (async function* () {
        yield { type: 'tool-call', toolCallId: 'call_1', toolName: 'createArtifact', input: {} };
        await wait(160);
        yield {
          type: 'tool-result',
          toolCallId: 'call_1',
          toolName: 'createArtifact',
          output: { status: 'ready' },
        };
        yield { type: 'text-delta', id: 't1', text: 'Here is your file.' };
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    } as never);

    const events = await collect(
      createService().streamChatWithTools({
        model: 'gateway/test-model',
        messages: [{ role: 'user', content: 'Make me a PDF' }],
        tools: {},
        idleTimeout: { idleMs: 40, exemptTools: ['createArtifact'] },
      }),
    );

    expect(events.map((event) => event.type)).toEqual([
      'tool_call',
      'tool_result',
      'chunk',
      'done',
    ]);
  });

  it('does not wait for a tool that is not exempt', async () => {
    mockedStreamText.mockImplementation(((options: { abortSignal?: AbortSignal }) => ({
      stream: streamUntilAborted(options, [
        { type: 'tool-call', toolCallId: 'call_1', toolName: 'getRecentMeetings', input: {} },
      ]),
    })) as never);

    const events = await collect(
      createService().streamChatWithTools({
        model: 'gateway/test-model',
        messages: [{ role: 'user', content: 'Catch me up' }],
        tools: {},
        idleTimeout: { idleMs: 40, exemptTools: ['createArtifact'] },
      }),
    );

    expect(events.at(-1)).toEqual({
      type: 'error',
      error: 'The AI response timed out before it finished.',
    });
  });

  it('leaves runs without an idle timeout to the SDK timeouts', async () => {
    mockedStreamText.mockReturnValue({
      stream: (async function* () {
        await wait(120);
        yield { type: 'text-delta', id: 't1', text: 'Slow but fine.' };
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    } as never);

    const events = await collect(
      createService().streamChatWithTools({
        model: 'gateway/test-model',
        messages: [{ role: 'user', content: 'Hello' }],
        tools: {},
      }),
    );

    expect(events).toEqual([{ type: 'chunk', content: 'Slow but fine.' }, { type: 'done' }]);
    expect(mockedStreamText.mock.calls[0][0].abortSignal).toBeUndefined();
  });
});
