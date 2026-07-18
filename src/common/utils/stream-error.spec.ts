import { formatStreamErrorMessage, toUserFacingStreamError } from './stream-error';

describe('formatStreamErrorMessage', () => {
  it('unwraps nested OpenAI server_error envelopes', () => {
    const formatted = formatStreamErrorMessage({
      type: 'error',
      sequence_number: 2,
      error: {
        type: 'server_error',
        code: 'server_error',
        message:
          'An error occurred while processing your request. Please include the request ID req_36a33fe76a454ca8991e97eff03b95f0 in your message.',
        param: null,
      },
    });

    expect(formatted).toContain('An error occurred while processing your request');
    expect(formatted).toContain('req_36a33fe76a454ca8991e97eff03b95f0');
    expect(formatted).not.toContain('sequence_number');
  });
});

describe('toUserFacingStreamError', () => {
  it('maps rate-limit errors to a friendly retry message', () => {
    expect(
      toUserFacingStreamError(new Error('429 rate_limit_exceeded: Requests too fast')),
    ).toBe('The AI service is a bit overloaded right now. Please try again in a moment.');
  });

  it('maps quota/billing errors without leaking provider details', () => {
    const message = toUserFacingStreamError({
      error: { message: 'You exceeded your current quota, please check your plan and billing details.' },
    });
    expect(message).toBe('The AI service is temporarily unavailable. Please try again shortly.');
    expect(message).not.toContain('quota');
  });

  it('maps network failures to a connection message', () => {
    expect(toUserFacingStreamError(new Error('fetch failed: ECONNRESET'))).toBe(
      'The connection to the AI service was interrupted. Please try again.',
    );
  });

  it('preserves the interrupted-response meaning for aborts', () => {
    expect(
      toUserFacingStreamError('The AI response was interrupted before it finished.'),
    ).toBe('The response was interrupted before it finished. Please try again.');
  });

  it('never echoes unknown internal errors (stack traces, file paths)', () => {
    const message = toUserFacingStreamError(
      new Error(
        "TypeError: Cannot read properties of undefined (reading 'foo') at ChatService.streamChat (/app/dist/chat/chat.service.js:1234)",
      ),
    );
    expect(message).toBe('Something went wrong while generating a response. Please try again.');
    expect(message).not.toContain('chat.service');
  });
});
