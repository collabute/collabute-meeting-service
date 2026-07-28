import { EnvSchema } from './config.types';

describe('Soniox environment configuration', () => {
  const base = {
    DATABASE_URL: 'postgresql://user:password@localhost:5432/collabute',
    NODE_ENV: 'test',
  };

  it('uses the v5 model and US WebSocket endpoint by default', () => {
    const result = EnvSchema.parse(base);

    expect(result.SONIOX_STT_MODEL).toBe('stt-rt-v5');
    expect(result.SONIOX_STT_WEBSOCKET_URL).toBe('wss://stt-rt.soniox.com/transcribe-websocket');
  });

  it('accepts regional secure endpoints and rejects insecure endpoints', () => {
    expect(
      EnvSchema.safeParse({
        ...base,
        SONIOX_STT_WEBSOCKET_URL: 'wss://stt-rt.eu.soniox.com/transcribe-websocket',
      }).success,
    ).toBe(true);
    expect(
      EnvSchema.safeParse({
        ...base,
        SONIOX_STT_WEBSOCKET_URL: 'ws://localhost:8080',
      }).success,
    ).toBe(false);
  });

  it('accepts a legacy-to-WorkOS organization alias map and rejects malformed maps', () => {
    expect(
      EnvSchema.safeParse({
        ...base,
        WORKOS_ORGANIZATION_ID_ALIASES_JSON: JSON.stringify({
          'org-legacy': 'org-workos',
        }),
      }).success,
    ).toBe(true);
    expect(
      EnvSchema.safeParse({
        ...base,
        WORKOS_ORGANIZATION_ID_ALIASES_JSON: '["org-workos"]',
      }).success,
    ).toBe(false);
    expect(
      EnvSchema.safeParse({
        ...base,
        WORKOS_ORGANIZATION_ID_ALIASES_JSON: '{"org-legacy":""}',
      }).success,
    ).toBe(false);
  });
});
