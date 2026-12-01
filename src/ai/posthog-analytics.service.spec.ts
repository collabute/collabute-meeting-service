import { ConfigService } from '@nestjs/config';
import { PostHog } from 'posthog-node';
import { PosthogAnalyticsService } from './posthog-analytics.service';

const mockCapture = jest.fn();

jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => 'trace_generated',
}));

jest.mock('posthog-node', () => ({
  PostHog: jest.fn().mockImplementation(() => ({
    capture: mockCapture,
    flush: jest.fn(),
    shutdown: jest.fn(),
  })),
}));

describe('PosthogAnalyticsService AI traces', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('emits a native PostHog trace with the shape of input and output, never their text', () => {
    const service = new PosthogAnalyticsService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'POSTHOG_PROJECT_API_KEY') return 'phc_test';
        return fallback;
      }),
    } as unknown as ConfigService);
    const trace = service.createTrace({
      name: 'homepage-chat',
      userId: 'user_1',
      sessionId: 'conv_1',
      input: { message: 'Prioritize the backlog' },
      metadata: { organizationId: 'org_1' },
    });

    trace?.update({ output: { response: 'Start with COL-419.' } });
    trace?.end();

    expect(PostHog).toHaveBeenCalled();
    expect(mockCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        event: '$ai_trace',
        distinctId: 'user_1',
        properties: expect.objectContaining({
          $ai_trace_id: 'conv_1',
          $ai_span_name: 'homepage-chat',
          $ai_input_state: { messageLength: 'Prioritize the backlog'.length },
          $ai_output_state: { responseLength: 'Start with COL-419.'.length },
          $ai_is_error: false,
        }),
      }),
    );
    const sent = JSON.stringify(mockCapture.mock.calls);
    expect(sent).not.toContain('Prioritize the backlog');
    expect(sent).not.toContain('Start with COL-419.');
  });

  it('keeps chat content out of span and update events', () => {
    const service = new PosthogAnalyticsService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'POSTHOG_PROJECT_API_KEY') return 'phc_test';
        return fallback;
      }),
    } as unknown as ConfigService);
    const trace = service.createTrace({ name: 'chat', userId: 'user_1', sessionId: 'conv_1' });

    const generation = trace?.generation({
      name: 'chat-completion',
      model: 'anthropic/claude-haiku-5.5',
      input: [{ role: 'user', content: 'Summarize the board meeting' }],
    });
    generation?.end({
      output: 'The board approved the merger.',
      metadata: {
        toolCalls: [
          { toolName: 'getMeetingTranscript', arguments: { query: 'board meeting' }, result: {} },
        ],
        retryCount: 0,
      },
    });
    const span = trace?.span({ name: 'tool:searchMeetings', input: { query: 'merger terms' } });
    span?.end({ output: { results: [{ title: 'Merger terms' }] } });
    trace?.update({ output: { response: 'The board approved the merger.', totalDurationMs: 10 } });
    trace?.end();

    const sent = JSON.stringify(mockCapture.mock.calls);
    for (const text of ['board meeting', 'merger', 'Merger', 'Summarize']) {
      expect(sent).not.toContain(text);
    }
    expect(mockCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'ai_span_completed',
        properties: expect.objectContaining({
          spanName: 'chat-completion',
          input: { model: 'anthropic/claude-haiku-5.5', inputCount: 1 },
          output: { length: 'The board approved the merger.'.length },
          toolCallsCount: 1,
          toolCallsToolNames: ['getMeetingTranscript'],
          retryCount: 0,
        }),
      }),
    );
  });

  function enabledService(): PosthogAnalyticsService {
    return new PosthogAnalyticsService({
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'POSTHOG_PROJECT_API_KEY') return 'phc_test';
        return fallback;
      }),
    } as unknown as ConfigService);
  }

  it('never sends free text from trace metadata, such as a channel context meeting title', () => {
    const meetingTitle = 'Acquisition talks with Globex';
    const trace = enabledService().createTrace({
      name: 'agent-chat',
      userId: 'user_1',
      sessionId: 'conv_1',
      input: { message: 'prep me', channelContext: { prepAnswer: { meetingTitle } } },
      metadata: {
        organizationId: 'org_1',
        userName: 'Dana Smith',
        source: 'slack',
        intent: 'event_prep',
        channelContext: { channelName: 'deals', prepAnswer: { meetingTitle } },
      },
    });
    trace?.span({ name: 'tool:prep', metadata: { note: meetingTitle } }).end({
      metadata: { meetingTitle },
    });
    trace?.update({ output: { response: 'done' }, metadata: { meetingTitle } });
    trace?.end();

    const sent = JSON.stringify(mockCapture.mock.calls);
    expect(sent).not.toContain('Globex');
    expect(sent).not.toContain('Dana');
    expect(sent).not.toContain('deals');
    expect(mockCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'ai_trace_started',
        groups: { organization: 'org_1' },
        properties: expect.objectContaining({
          organizationId: 'org_1',
          source: 'slack',
          intent: 'event_prep',
        }),
      }),
    );
  });

  it('sends only the error name and code, never an error message with content', () => {
    const leaked = 'Value: {"summary":"Globex acquisition at $40M"}';
    const trace = enabledService().createTrace({ name: 'chat', userId: 'user_1', sessionId: 'c' });
    trace?.span({ name: 'tool:x' }).end({ statusMessage: `MCP tool error: ${leaked}` });
    trace?.end(`AI_TypeValidationError: Type validation failed: ${leaked}`);

    const sent = JSON.stringify(mockCapture.mock.calls);
    expect(sent).not.toContain('Globex');
    expect(mockCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'ai_span_failed',
        properties: expect.objectContaining({ statusMessage: 'error' }),
      }),
    );
    expect(mockCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        event: '$ai_trace',
        properties: expect.objectContaining({
          $ai_is_error: true,
          $ai_error: 'AI_TypeValidationError',
        }),
      }),
    );
  });
});
