import type { EventMessage } from 'posthog-node';
import {
  limitStatusMessage,
  scrubLlmAnalyticsEvent,
  summarizeTracePayload,
} from './posthog-privacy';

const SECRET = 'Q3 layoffs are planned for Friday';

describe('scrubLlmAnalyticsEvent', () => {
  function generationEvent(): EventMessage {
    // The shape @posthog/ai's withTracing captures, with privacy mode off.
    return {
      distinctId: 'user_1',
      event: '$ai_generation',
      properties: {
        $ai_model: 'anthropic/claude-haiku-5.5',
        $ai_input: [{ role: 'user', content: SECRET }],
        $ai_output_choices: [{ role: 'assistant', content: SECRET }],
        $ai_input_tokens: 120,
        $ai_output_tokens: 40,
        $ai_latency: 1.2,
        $ai_trace_id: 'conv_1',
        $ai_total_cost_usd: 0.001,
        $ai_usage: {
          usage: { inputTokens: 120, outputTokens: 40 },
          providerMetadata: {
            openrouter: {
              reasoning_details: [{ type: 'reasoning.text', text: SECRET }],
              annotations: [{ type: 'file', file: { content: SECRET } }],
            },
          },
        },
        $ai_provider_metadata: { openrouter: { reasoning_details: [{ text: SECRET }] } },
        $ai_is_error: true,
        $ai_error: JSON.stringify({
          name: 'AI_APICallError',
          message: 'Bad request',
          statusCode: 400,
          requestBodyValues: { messages: [{ role: 'user', content: SECRET }] },
          responseBody: SECRET,
        }),
      },
    };
  }

  it('keeps metrics and drops every piece of prompt, output, reasoning and request content', () => {
    const scrubbed = scrubLlmAnalyticsEvent(generationEvent());

    expect(JSON.stringify(scrubbed)).not.toContain(SECRET);
    expect(scrubbed?.properties).toMatchObject({
      $ai_model: 'anthropic/claude-haiku-5.5',
      $ai_input: null,
      $ai_output_choices: null,
      $ai_input_tokens: 120,
      $ai_output_tokens: 40,
      $ai_latency: 1.2,
      $ai_trace_id: 'conv_1',
      $ai_total_cost_usd: 0.001,
      $ai_usage: { usage: { inputTokens: 120, outputTokens: 40 } },
      $ai_is_error: true,
    });
    expect(scrubbed?.properties).not.toHaveProperty('$ai_provider_metadata');
    expect(JSON.parse(String(scrubbed?.properties?.$ai_error))).toEqual({
      name: 'AI_APICallError',
      statusCode: 400,
    });
  });

  it('drops an error it cannot parse down to a generic name', () => {
    const event = generationEvent();
    event.properties = { $ai_error: SECRET };

    expect(scrubLlmAnalyticsEvent(event)?.properties?.$ai_error).toBe('{"name":"Error"}');
  });

  it('passes events without properties through', () => {
    expect(scrubLlmAnalyticsEvent(null)).toBeNull();
    const bare = { distinctId: 'u', event: 'x' } as EventMessage;
    expect(scrubLlmAnalyticsEvent(bare)).toBe(bare);
  });
});

describe('summarizeTracePayload', () => {
  it('keeps sizes, counts, flags and tool names, never text', () => {
    const summary = summarizeTracePayload({
      response: SECRET,
      toolCalls: [
        {
          toolName: 'getMeetingTranscript',
          arguments: { query: SECRET },
          result: { text: SECRET },
        },
      ],
      retryCount: 1,
      totalDurationMs: 900,
      success: true,
      unavailableToolName: 'searchWeb',
      nested: { message: SECRET },
    });

    expect(JSON.stringify(summary)).not.toContain(SECRET);
    expect(summary).toEqual({
      responseLength: SECRET.length,
      toolCallsCount: 1,
      toolCallsToolNames: ['getMeetingTranscript'],
      retryCount: 1,
      totalDurationMs: 900,
      success: true,
      unavailableToolName: 'searchWeb',
    });
  });

  it('summarizes strings and message arrays by size', () => {
    expect(summarizeTracePayload(SECRET)).toEqual({ length: SECRET.length });
    expect(summarizeTracePayload([{ role: 'user', content: SECRET }])).toEqual({ count: 1 });
    expect(summarizeTracePayload(undefined)).toBeUndefined();
    expect(summarizeTracePayload(null)).toBeUndefined();
  });

  it('cuts long status messages', () => {
    expect(limitStatusMessage('rate_limited')).toBe('rate_limited');
    expect(limitStatusMessage('x'.repeat(500))?.length).toBe(201);
    expect(limitStatusMessage(undefined)).toBeUndefined();
  });
});
