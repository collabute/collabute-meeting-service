import { sanitizeAnalyticsError } from './collabute-analytics';

describe('sanitizeAnalyticsError', () => {
  it('strips Drizzle bound parameters that can carry raw row data', () => {
    // Mirrors a real DrizzleQueryError whose params include a full transcript.
    const drizzleError = new Error(
      'Failed query: insert into "transcriptions" ("id", "full_text", "meeting_id") ' +
        'values ($1, $2, $3) returning "id"\n' +
        'params: abc123,[09:02:43] You: private meeting content that must not leak,mtg_1',
    );

    const sanitized = sanitizeAnalyticsError(drizzleError);

    expect(sanitized.error).toBe(
      'Failed query: insert into "transcriptions" ("id", "full_text", "meeting_id") ' +
        'values ($1, $2, $3) returning "id"',
    );
    expect(sanitized.error).not.toContain('private meeting content');
    expect(sanitized.error).not.toContain('params:');
  });

  it('surfaces a Postgres SQLSTATE code from the cause chain', () => {
    const driverError = Object.assign(new Error('duplicate key value'), { code: '23505' });
    const wrapped = new Error('Failed query: insert ...\nparams: secret');
    (wrapped as Error & { cause?: unknown }).cause = driverError;

    const sanitized = sanitizeAnalyticsError(wrapped);

    expect(sanitized.errorCode).toBe('23505');
    expect(sanitized.error).not.toContain('secret');
  });

  it('truncates unbounded messages as a backstop', () => {
    const sanitized = sanitizeAnalyticsError(new Error('x'.repeat(2000)));

    expect(sanitized.error.length).toBeLessThanOrEqual(501);
    expect(sanitized.error.endsWith('…')).toBe(true);
  });

  it('passes short messages through and reports the error name', () => {
    const sanitized = sanitizeAnalyticsError(new TypeError('boom'));

    expect(sanitized).toEqual({ errorName: 'TypeError', error: 'boom' });
  });

  it('handles non-Error values', () => {
    expect(sanitizeAnalyticsError('nope')).toEqual({
      errorName: 'UnknownError',
      error: 'Unknown error',
    });
  });
});
