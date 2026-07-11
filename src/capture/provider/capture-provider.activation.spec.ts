import type { CaptureHttpTransport } from './recall/recall.types';
import { activateCaptureProviders } from './capture-provider.activation';

const enabledEnv = {
  MEETING_CAPTURE_ENABLED: 'true',
  RECALL_API_KEY: 'fixture-api-key',
  RECALL_REGION_BASE_URL: 'https://us-east-1.recall.ai',
  RECALL_WEBHOOK_SECRET: 'whsec_Zml4dHVyZQ==',
};

describe('capture provider activation', () => {
  it('is inert and constructs no transport while capture is disabled', () => {
    const createTransport = jest.fn();
    expect(activateCaptureProviders({}, createTransport)).toEqual({
      enabled: false,
      providers: new Map(),
      lookup: null,
    });
    expect(createTransport).not.toHaveBeenCalled();
  });

  it('registers one shared Recall provider and lookup without startup network', () => {
    const request = jest.fn();
    const transport: CaptureHttpTransport = { request };
    const createTransport = jest.fn(() => transport);

    const activation = activateCaptureProviders(enabledEnv, createTransport);

    expect(activation.enabled).toBe(true);
    expect(activation.providers.get('recall')).toBe(activation.lookup);
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...enabledEnv, RECALL_API_KEY: '' }, 'RECALL_API_KEY'],
    [{ ...enabledEnv, RECALL_REGION_BASE_URL: '' }, 'RECALL_REGION_BASE_URL'],
    [
      { ...enabledEnv, RECALL_REGION_BASE_URL: 'https://recall.ai.evil.invalid' },
      'RECALL_REGION_BASE_URL',
    ],
    [{ ...enabledEnv, RECALL_WEBHOOK_SECRET: 'invalid' }, 'RECALL_WEBHOOK_SECRET'],
  ])('fails enabled startup closed for invalid dependencies', (env, expected) => {
    const createTransport = jest.fn();
    expect(() => activateCaptureProviders(env, createTransport)).toThrow(expected);
    expect(createTransport).not.toHaveBeenCalled();
  });
});
