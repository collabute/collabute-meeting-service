import type { EventMessage } from 'posthog-node';
import {
  scrubLlmAnalyticsEvent,
  summarizeError,
  summarizeStatusMessage,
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

  it('keeps label fields dashboards need, but never free text under them', () => {
    const summary = summarizeTracePayload({
      organizationId: 'org_1',
      intent: 'meeting_qa',
      routeReason: 'rule:single_candidate:meeting_qa+provider_mentions:linear|slack',
      candidateIntents: ['meeting_qa', 'general'],
      eligibleToolNames: ['getMeetingTranscript', 'searchWeb'],
      source: 'slack',
      userName: 'Dana Smith',
      // A label key holding free text is sent as its length only.
      feature: SECRET,
      selectedToolNames: [SECRET],
      channelContext: { prepAnswer: { meetingTitle: SECRET } },
    });

    expect(JSON.stringify(summary)).not.toContain(SECRET);
    expect(JSON.stringify(summary)).not.toContain('Dana');
    expect(summary).toEqual({
      organizationId: 'org_1',
      intent: 'meeting_qa',
      routeReason: 'rule:single_candidate:meeting_qa+provider_mentions:linear|slack',
      candidateIntents: ['meeting_qa', 'general'],
      eligibleToolNames: ['getMeetingTranscript', 'searchWeb'],
      source: 'slack',
      userNameLength: 'Dana Smith'.length,
      featureLength: SECRET.length,
      selectedToolNamesCount: 1,
    });
  });
});

describe('error summaries', () => {
  it('reduces an error to its name, code and status, never its message', () => {
    const validation = Object.assign(new Error(`Type validation failed: Value: "${SECRET}"`), {
      name: 'AI_TypeValidationError',
    });
    const apiCall = Object.assign(new Error(SECRET), {
      name: 'AI_APICallError',
      statusCode: 429,
      requestBodyValues: { messages: [{ content: SECRET }] },
    });
    const network = Object.assign(new Error(SECRET), { code: 'ECONNRESET' });

    expect(summarizeError(validation)).toBe('AI_TypeValidationError');
    expect(summarizeError(apiCall)).toBe('AI_APICallError:429');
    expect(summarizeError(network)).toBe('Error:ECONNRESET');
    expect(summarizeError(SECRET)).toBe('Error');
  });

  it('keeps short status codes and reduces messages to the error name they start with', () => {
    expect(summarizeStatusMessage('rate_limited')).toBe('rate_limited');
    expect(summarizeStatusMessage('AI_APICallError:429')).toBe('AI_APICallError:429');
    expect(summarizeStatusMessage(`AI_JSONParseError: JSON parsing failed: ${SECRET}`)).toBe(
      'AI_JSONParseError',
    );
    expect(summarizeStatusMessage(`MCP tool failed: ${SECRET}`)).toBe('error');
    expect(summarizeStatusMessage(undefined)).toBeUndefined();
  });
});
