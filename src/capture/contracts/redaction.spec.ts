import { REDACTED, redactSensitiveValue, safeProviderErrorMessage } from './redaction';

describe('capture redaction', () => {
  it('redacts secrets, meeting URLs, passcodes, and signed download URLs recursively', () => {
    expect(
      redactSensitiveValue({
        authorization: 'Token secret',
        nested: {
          meetingUrl: 'https://zoom.us/j/123?pwd=secret',
          download_url: 'https://example.invalid/file?signature=secret',
          safe: 'kept',
        },
      }),
    ).toEqual({
      authorization: REDACTED,
      nested: { meetingUrl: REDACTED, download_url: REDACTED, safe: 'kept' },
    });
  });

  it('builds a response-body-free provider error', () => {
    expect(safeProviderErrorMessage(400, 'create-scheduled')).toBe(
      'Meeting capture provider request failed (create-scheduled, HTTP 400)',
    );
  });
});
