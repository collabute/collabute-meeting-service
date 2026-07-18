import { recallTranscriptIngestionRuntimeConfigFromEnv } from './recall-transcript-ingestion.config';

const enabled = {
  MEETING_CAPTURE_ENABLED: 'true',
  RECALL_TRANSCRIPT_INGESTION_ENABLED: 'true',
  RECALL_API_KEY: 'recall-test-key',
  RECALL_REGION_BASE_URL: 'https://us-east-1.recall.ai',
  RECALL_TRANSCRIPT_DOWNLOAD_HOSTS: 'downloads.recall.example',
  MEETING_CAPTURE_PARTICIPANT_EMAIL_HMAC_SECRET: 'h'.repeat(32),
  MEETING_CAPTURE_PARTICIPANT_EMAIL_KEY_VERSION: '2',
  MEETING_CAPTURE_PARTICIPANT_EMAIL_KEY_BASE64: Buffer.alloc(32, 7).toString('base64'),
};

describe('recallTranscriptIngestionRuntimeConfigFromEnv', () => {
  it('keeps the executor inert until both rollout gates are enabled', () => {
    expect(recallTranscriptIngestionRuntimeConfigFromEnv({})).toMatchObject({ enabled: false });
  });

  it.each([
    ['missing signed-download host allowlist', { RECALL_TRANSCRIPT_DOWNLOAD_HOSTS: '' }],
    [
      'bad participant encryption key',
      { MEETING_CAPTURE_PARTICIPANT_EMAIL_KEY_BASE64: 'not-a-key' },
    ],
    ['unapproved Recall origin', { RECALL_REGION_BASE_URL: 'https://evil.example' }],
  ])('rejects enabled configuration with %s', (_label, override) => {
    expect(() =>
      recallTranscriptIngestionRuntimeConfigFromEnv({ ...enabled, ...override }),
    ).toThrow();
  });

  it('accepts only server-side key material and exact hostnames', () => {
    const config = recallTranscriptIngestionRuntimeConfigFromEnv(enabled);
    expect(config).toMatchObject({
      enabled: true,
      apiOrigin: 'https://us-east-1.recall.ai',
      downloadHosts: ['downloads.recall.example'],
      emailKeyVersion: 2,
    });
    expect(config.emailKey).toHaveLength(32);
    expect(config.maxArtifactBytes).toBeLessThanOrEqual(1_048_576);
  });
});
