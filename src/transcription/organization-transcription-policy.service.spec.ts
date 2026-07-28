import { WorkOS } from '@workos-inc/node';
import { OrganizationTranscriptionPolicyService } from './organization-transcription-policy.service';

jest.mock('@workos-inc/node', () => ({ WorkOS: jest.fn() }));

describe('OrganizationTranscriptionPolicyService', () => {
  const runtime = {
    on: jest.fn(),
    waitUntilReady: jest.fn().mockResolvedValue(undefined),
    isEnabled: jest.fn(),
    close: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    runtime.waitUntilReady.mockResolvedValue(undefined);
    (WorkOS as unknown as jest.Mock).mockImplementation(() => ({
      featureFlags: { createRuntimeClient: () => runtime },
    }));
  });

  it('routes a WorkOS-enabled organization to static Deepgram Farsi', async () => {
    runtime.isEnabled.mockReturnValue(true);
    const values: Record<string, unknown> = {
      WORKOS_API_KEY: 'sk_test',
      XAI_TRANSCRIPTION_FEATURE_FLAG_SLUG: 'xai-meeting-transcription',
      WORKOS_FEATURE_FLAGS_READY_TIMEOUT_MS: 5000,
    };
    const service = new OrganizationTranscriptionPolicyService({
      get: jest.fn((key: string) => values[key]),
    } as never);

    await service.onModuleInit();
    await expect(service.resolve('org-fa')).resolves.toEqual({
      provider: 'deepgram',
      language: 'fa',
      source: 'workos-feature-flag',
    });
    expect(runtime.isEnabled).toHaveBeenCalledWith(
      'xai-meeting-transcription',
      { organizationId: 'org-fa' },
      false,
    );
  });

  it('routes an organization without the WorkOS flag to multilingual Deepgram', async () => {
    runtime.isEnabled.mockReturnValue(false);
    const values: Record<string, unknown> = {
      WORKOS_API_KEY: 'sk_test',
      XAI_TRANSCRIPTION_FEATURE_FLAG_SLUG: 'xai-meeting-transcription',
      WORKOS_FEATURE_FLAGS_READY_TIMEOUT_MS: 5000,
    };
    const service = new OrganizationTranscriptionPolicyService({
      get: jest.fn((key: string) => values[key]),
    } as never);

    await expect(service.resolve('org-en')).resolves.toEqual({
      provider: 'deepgram',
      source: 'default',
    });
  });

  it('routes a Soniox-flagged organization to Soniox with non-strict language hints', async () => {
    runtime.isEnabled.mockImplementation((slug: string) => slug === 'soniox-transcription');
    const values: Record<string, unknown> = {
      WORKOS_API_KEY: 'sk_test',
      SONIOX_TRANSCRIPTION_FEATURE_FLAG_SLUG: 'soniox-transcription',
      XAI_TRANSCRIPTION_FEATURE_FLAG_SLUG: 'persian-transcription',
      WORKOS_FEATURE_FLAGS_READY_TIMEOUT_MS: 5000,
    };
    const service = new OrganizationTranscriptionPolicyService({
      get: jest.fn((key: string) => values[key]),
    } as never);

    await expect(service.resolve('org-soniox')).resolves.toEqual({
      provider: 'soniox',
      languageHints: ['fa', 'en'],
      source: 'workos-feature-flag',
    });
    expect(runtime.isEnabled).toHaveBeenCalledWith(
      'soniox-transcription',
      { organizationId: 'org-soniox' },
      false,
    );
    expect(runtime.isEnabled).not.toHaveBeenCalledWith(
      'persian-transcription',
      expect.anything(),
      expect.anything(),
    );
  });

  it('evaluates a legacy Collabute organization through its WorkOS organization alias', async () => {
    runtime.isEnabled.mockReturnValue(true);
    const values: Record<string, unknown> = {
      WORKOS_API_KEY: 'sk_test',
      SONIOX_TRANSCRIPTION_FEATURE_FLAG_SLUG: 'soniox-transcription',
      WORKOS_ORGANIZATION_ID_ALIASES_JSON: JSON.stringify({
        'org-legacy': 'org-workos',
      }),
      WORKOS_FEATURE_FLAGS_READY_TIMEOUT_MS: 5000,
    };
    const service = new OrganizationTranscriptionPolicyService({
      get: jest.fn((key: string) => values[key]),
    } as never);

    await expect(service.resolve('org-legacy')).resolves.toEqual({
      provider: 'soniox',
      languageHints: ['fa', 'en'],
      source: 'workos-feature-flag',
    });
    expect(runtime.isEnabled).toHaveBeenCalledWith(
      'soniox-transcription',
      { organizationId: 'org-workos' },
      false,
    );
  });

  it('fails closed to Deepgram when WorkOS is unavailable', async () => {
    runtime.waitUntilReady.mockRejectedValue(new Error('timeout'));
    const values: Record<string, unknown> = {
      WORKOS_API_KEY: 'sk_test',
      XAI_TRANSCRIPTION_FEATURE_FLAG_SLUG: 'xai-meeting-transcription',
      WORKOS_FEATURE_FLAGS_READY_TIMEOUT_MS: 100,
    };
    const service = new OrganizationTranscriptionPolicyService({
      get: jest.fn((key: string) => values[key]),
    } as never);

    await expect(service.resolve('org-1')).resolves.toEqual({
      provider: 'deepgram',
      source: 'default',
    });
    expect(runtime.isEnabled).not.toHaveBeenCalled();
  });

  it('fails closed to Deepgram when WorkOS targeting evaluation throws', async () => {
    runtime.isEnabled.mockImplementation(() => {
      throw new Error('evaluation unavailable');
    });
    const values: Record<string, unknown> = {
      WORKOS_API_KEY: 'sk_test',
      SONIOX_TRANSCRIPTION_FEATURE_FLAG_SLUG: 'soniox-transcription',
      WORKOS_FEATURE_FLAGS_READY_TIMEOUT_MS: 5000,
    };
    const service = new OrganizationTranscriptionPolicyService({
      get: jest.fn((key: string) => values[key]),
    } as never);

    await expect(service.resolve('org-1')).resolves.toEqual({
      provider: 'deepgram',
      source: 'default',
    });
  });

  it('ignores the legacy service-wide xAI selector and remains on Deepgram', async () => {
    const values: Record<string, unknown> = {
      TRANSCRIPTION_PROVIDER: 'xai',
    };
    const service = new OrganizationTranscriptionPolicyService({
      get: jest.fn((key: string) => values[key]),
    } as never);

    await expect(service.resolve('org-1')).resolves.toEqual({
      provider: 'deepgram',
      source: 'default',
    });
  });
});
