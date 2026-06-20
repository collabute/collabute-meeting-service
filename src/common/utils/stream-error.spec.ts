import { formatStreamErrorMessage } from './stream-error';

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
