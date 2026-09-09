import {
  DEFAULT_INNGEST_SERVE_PATH,
  inngestServePathFromEnv,
  isSafeInngestServePath,
} from './inngest-config';

describe('Inngest serve path', () => {
  it('uses one safe default path', () => {
    expect(inngestServePathFromEnv({})).toBe(DEFAULT_INNGEST_SERVE_PATH);
  });

  it('accepts safe absolute path segments', () => {
    expect(
      inngestServePathFromEnv({ INNGEST_SERVE_PATH: ' /internal/inngest_v4 ' }),
    ).toBe('/internal/inngest_v4');
    expect(isSafeInngestServePath('/api/inngest')).toBe(true);
  });

  it.each([
    '',
    'api/inngest',
    '//api/inngest',
    '/api//inngest',
    '/api/../inngest',
    '/api/inngest?key=value',
    '/api/inngest#fragment',
    '/api/%2e%2e/inngest',
    '/api\\inngest',
  ])('rejects unsafe path %s', (path) => {
    expect(() => inngestServePathFromEnv({ INNGEST_SERVE_PATH: path })).toThrow(
      'INNGEST_SERVE_PATH must be a safe absolute path',
    );
  });
});
