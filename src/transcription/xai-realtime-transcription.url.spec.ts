jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-cuid' }));

/* oxlint-disable typescript/no-require-imports -- load after the ESM dependency mock */
const xaiModule =
  require('./xai-realtime-transcription.service') as typeof import('./xai-realtime-transcription.service');
/* oxlint-enable typescript/no-require-imports */
const { buildXaiStreamingUrl } = xaiModule;

describe('buildXaiStreamingUrl', () => {
  it('matches the documented xAI streaming parameters with an organization language', () => {
    const url = new URL(buildXaiStreamingUrl('ar'));
    expect(url.origin + url.pathname).toBe('wss://api.x.ai/v1/stt');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      sample_rate: '16000',
      encoding: 'pcm',
      interim_results: 'true',
      diarize: 'true',
      language: 'ar',
    });
  });

  it('omits language when xAI should auto-detect without formatting', () => {
    const url = new URL(buildXaiStreamingUrl());
    expect(url.searchParams.has('language')).toBe(false);
  });
});
