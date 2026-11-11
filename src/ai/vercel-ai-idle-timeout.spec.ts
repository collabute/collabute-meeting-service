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

  // The SDK runs a tool by calling the execute it was given; these streams do the same.
  type GivenTools = Record<
    string,
    { execute: (args: unknown, options: unknown) => Promise<unknown> }
  >;

  const slowTool = (ms: number) => ({
    description: 'Slow tool',
    inputSchema: {} as never,
    execute: async () => {
      await wait(ms);
      return { status: 'ready' };
    },
  });

  it('waits for an exempt tool that runs longer than the idle time', async () => {
    mockedStreamText.mockImplementation(((options: { tools: GivenTools }) => ({
      stream: (async function* () {
        yield { type: 'tool-call', toolCallId: 'call_1', toolName: 'createArtifact', input: {} };
        const output = await options.tools.createArtifact.execute({}, { toolCallId: 'call_1' });
        yield { type: 'tool-result', toolCallId: 'call_1', toolName: 'createArtifact', output };
        yield { type: 'text-delta', id: 't1', text: 'Here is your file.' };
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    })) as never);

    const events = await collect(
      createService().streamChatWithTools({
        model: 'gateway/test-model',
        messages: [{ role: 'user', content: 'Make me a PDF' }],
        tools: { createArtifact: slowTool(160) },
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

  it('waits while the model writes the arguments of an exempt tool', async () => {
    // The provider sends the start of the call, then nothing until the long argument is complete.
    mockedStreamText.mockImplementation(((options: {
      abortSignal?: AbortSignal;
      tools: GivenTools;
    }) => ({
      stream: (async function* () {
        yield { type: 'start' };
        yield { type: 'start-step' };
        yield { type: 'tool-input-start', id: 'call_1', toolName: 'createArtifact' };
        yield { type: 'tool-input-delta', id: 'call_1', delta: '{"kind":"pdf","brief":"' };
        await wait(160);
        if (options.abortSignal?.aborted) {
          yield { type: 'abort' };
          return;
        }
        yield { type: 'tool-input-end', id: 'call_1' };
        yield { type: 'tool-call', toolCallId: 'call_1', toolName: 'createArtifact', input: {} };
        const output = await options.tools.createArtifact.execute({}, { toolCallId: 'call_1' });
        yield { type: 'tool-result', toolCallId: 'call_1', toolName: 'createArtifact', output };
        yield { type: 'finish-step', finishReason: 'tool-calls' };
        yield { type: 'start-step' };
        yield { type: 'text-delta', id: 't1', text: 'Here is your file.' };
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    })) as never);

    const events = await collect(
      createService().streamChatWithTools({
        model: 'gateway/test-model',
        messages: [{ role: 'user', content: 'Make me a PDF' }],
        tools: { createArtifact: slowTool(5) },
        idleTimeout: { idleMs: 40, firstEventMs: 80, exemptTools: ['createArtifact'] },
      }),
    );

    expect(events.map((event) => event.type)).toEqual([
      'tool_call',
      'tool_result',
      'chunk',
      'done',
    ]);
  });

  it('does not wait for a model that names an exempt tool and then stalls', async () => {
    // The call has been named but its execute hasn't started: still the model's silence.
    mockedStreamText.mockImplementation(((options: { abortSignal?: AbortSignal }) => ({
      stream: streamUntilAborted(options, [
        { type: 'tool-call', toolCallId: 'call_1', toolName: 'createArtifact', input: {} },
      ]),
    })) as never);

    const events = await collect(
      createService().streamChatWithTools({
        model: 'gateway/test-model',
        messages: [{ role: 'user', content: 'Make me a PDF' }],
        tools: { createArtifact: slowTool(10) },
        idleTimeout: { idleMs: 40, exemptTools: ['createArtifact'] },
      }),
    );

    expect(events.at(-1)).toEqual({
      type: 'error',
      error: 'The AI response timed out before it finished.',
    });
  });

  it('does not wait for a tool that is not exempt', async () => {
    // The real SDK reports the abort once the tool settles; this stream reports it at once.
    mockedStreamText.mockImplementation(((options: {
      abortSignal?: AbortSignal;
      tools: GivenTools;
    }) => ({
      stream: (async function* () {
        yield { type: 'tool-call', toolCallId: 'call_1', toolName: 'getRecentMeetings', input: {} };
        void options.tools.getRecentMeetings.execute({}, { toolCallId: 'call_1' });
        yield* streamUntilAborted(options, []);
      })(),
    })) as never);

    const events = await collect(
      createService().streamChatWithTools({
        model: 'gateway/test-model',
        messages: [{ role: 'user', content: 'Catch me up' }],
        tools: { getRecentMeetings: slowTool(400) },
        idleTimeout: { idleMs: 40, exemptTools: ['createArtifact'] },
      }),
    );

    expect(events.at(-1)).toEqual({
      type: 'error',
      error: 'The AI response timed out before it finished.',
    });
  });

  it('gives the provider longer to start the round that follows a tool', async () => {
    mockedStreamText.mockImplementation(((options: {
      abortSignal?: AbortSignal;
      tools: GivenTools;
    }) => ({
      stream: (async function* () {
        yield { type: 'start' };
        yield { type: 'start-step' };
        yield { type: 'tool-call', toolCallId: 'call_1', toolName: 'getRecentMeetings', input: {} };
        const output = await options.tools.getRecentMeetings.execute({}, { toolCallId: 'call_1' });
        yield { type: 'tool-result', toolCallId: 'call_1', toolName: 'getRecentMeetings', output };
        yield { type: 'finish-step', finishReason: 'tool-calls' };
        // The next round has been requested; the provider is slow to answer.
        // Like the SDK, the stream ends with an abort part if the run is stopped.
        await wait(160);
        if (options.abortSignal?.aborted) {
          yield { type: 'abort' };
          return;
        }
        yield { type: 'start-step' };
        yield { type: 'text-delta', id: 't1', text: 'Two meetings this week.' };
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    })) as never);

    const events = await collect(
      createService().streamChatWithTools({
        model: 'gateway/test-model',
        messages: [{ role: 'user', content: 'Catch me up' }],
        tools: { getRecentMeetings: slowTool(5) },
        idleTimeout: { idleMs: 40, firstEventMs: 2_000, exemptTools: [] },
      }),
    );

    expect(events.map((event) => event.type)).toEqual([
      'tool_call',
      'tool_result',
      'chunk',
      'done',
    ]);
  });

  it('still ends a round that sends only non-output parts after it has started', async () => {
    mockedStreamText.mockImplementation(((options: { abortSignal?: AbortSignal }) => ({
      stream: (async function* () {
        yield { type: 'start' };
        yield { type: 'start-step' };
        yield { type: 'text-delta', id: 't1', text: 'Working' };
        // The provider keeps the connection busy without producing a word.
        for (let tick = 0; tick < 40 && !options.abortSignal?.aborted; tick += 1) {
          yield { type: 'raw', rawValue: { keepAlive: true } };
          yield { type: 'text-delta', id: 't1', text: '' };
          await wait(10);
        }
        if (options.abortSignal?.aborted) {
          yield { type: 'abort' };
          return;
        }
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    })) as never);

    const events = await collect(
      createService().streamChatWithTools({
        model: 'gateway/test-model',
        messages: [{ role: 'user', content: 'Hello' }],
        tools: {},
        idleTimeout: { idleMs: 40, firstEventMs: 2_000, exemptTools: [] },
      }),
    );

    expect(events).toEqual([
      { type: 'chunk', content: 'Working' },
      { type: 'error', error: 'The AI response timed out before it finished.' },
    ]);
  });

  it('does not count a block opening as the round having started', async () => {
    // The provider has answered and opened a text block, but no word has come yet.
    mockedStreamText.mockImplementation(((options: { abortSignal?: AbortSignal }) => ({
      stream: (async function* () {
        yield { type: 'start' };
        yield { type: 'start-step' };
        yield { type: 'text-start', id: 't1' };
        yield { type: 'text-delta', id: 't1', text: '' };
        await wait(160);
        if (options.abortSignal?.aborted) {
          yield { type: 'abort' };
          return;
        }
        yield { type: 'text-delta', id: 't1', text: 'Slow first word.' };
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    })) as never);

    const events = await collect(
      createService().streamChatWithTools({
        model: 'gateway/test-model',
        messages: [{ role: 'user', content: 'Hello' }],
        tools: {},
        idleTimeout: { idleMs: 40, firstEventMs: 2_000, exemptTools: [] },
      }),
    );

    expect(events).toEqual([{ type: 'chunk', content: 'Slow first word.' }, { type: 'done' }]);
  });

  it('gives a round longer to produce its first event', async () => {
    mockedStreamText.mockImplementation(((options: { abortSignal?: AbortSignal }) => ({
      stream: (async function* () {
        yield { type: 'start' };
        await wait(120);
        if (options.abortSignal?.aborted) {
          yield { type: 'abort' };
          return;
        }
        yield { type: 'start-step' };
        yield { type: 'text-delta', id: 't1', text: 'Queued, then fine.' };
        yield { type: 'finish', finishReason: 'stop' };
      })(),
    })) as never);

    const events = await collect(
      createService().streamChatWithTools({
        model: 'gateway/test-model',
        messages: [{ role: 'user', content: 'Hello' }],
        tools: {},
        idleTimeout: { idleMs: 40, firstEventMs: 2_000, exemptTools: [] },
      }),
    );

    expect(events).toEqual([{ type: 'chunk', content: 'Queued, then fine.' }, { type: 'done' }]);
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
