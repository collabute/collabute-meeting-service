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

  it('evaluates the WorkOS feature flag with organization context', async () => {
    runtime.isEnabled.mockReturnValue(true);
    const values: Record<string, unknown> = {
      TRANSCRIPTION_PROVIDER: 'deepgram',
      WORKOS_API_KEY: 'sk_test',
      XAI_TRANSCRIPTION_FEATURE_FLAG_SLUG: 'xai-meeting-transcription',
      WORKOS_FEATURE_FLAGS_READY_TIMEOUT_MS: 5000,
      XAI_TRANSCRIPTION_DEFAULT_LANGUAGE: 'en',
      XAI_TRANSCRIPTION_ORGANIZATION_LANGUAGES: '{"org-ar":"ar"}',
    };
    const service = new OrganizationTranscriptionPolicyService({
      get: jest.fn((key: string) => values[key]),
    } as never);

    await service.onModuleInit();
    await expect(service.resolve('org-ar')).resolves.toEqual({
      provider: 'xai',
      language: 'ar',
      source: 'workos-feature-flag',
    });
    expect(runtime.isEnabled).toHaveBeenCalledWith(
      'xai-meeting-transcription',
      { organizationId: 'org-ar' },
      false,
    );
  });

  it('routes a WorkOS-enabled Persian organization to static Deepgram Farsi', async () => {
    runtime.isEnabled.mockReturnValue(true);
    const values: Record<string, unknown> = {
      TRANSCRIPTION_PROVIDER: 'deepgram',
      WORKOS_API_KEY: 'sk_test',
      XAI_TRANSCRIPTION_FEATURE_FLAG_SLUG: 'xai-meeting-transcription',
      WORKOS_FEATURE_FLAGS_READY_TIMEOUT_MS: 5000,
      XAI_TRANSCRIPTION_ORGANIZATION_LANGUAGES: '{"org-fa":"fa"}',
    };
    const service = new OrganizationTranscriptionPolicyService({
      get: jest.fn((key: string) => values[key]),
    } as never);

    await expect(service.resolve('org-fa')).resolves.toEqual({
      provider: 'deepgram',
      language: 'fa',
      source: 'workos-feature-flag',
    });
  });

  it('fails closed to Deepgram when WorkOS is unavailable', async () => {
    runtime.waitUntilReady.mockRejectedValue(new Error('timeout'));
    const values: Record<string, unknown> = {
      TRANSCRIPTION_PROVIDER: 'deepgram',
      WORKOS_API_KEY: 'sk_test',
      XAI_TRANSCRIPTION_FEATURE_FLAG_SLUG: 'xai-meeting-transcription',
      WORKOS_FEATURE_FLAGS_READY_TIMEOUT_MS: 100,
      XAI_TRANSCRIPTION_ORGANIZATION_LANGUAGES: '{}',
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

  it('preserves the legacy service-wide xAI switch', async () => {
    const values: Record<string, unknown> = {
      TRANSCRIPTION_PROVIDER: 'xai',
      XAI_TRANSCRIPTION_DEFAULT_LANGUAGE: 'fr',
      XAI_TRANSCRIPTION_ORGANIZATION_LANGUAGES: '{}',
    };
    const service = new OrganizationTranscriptionPolicyService({
      get: jest.fn((key: string) => values[key]),
    } as never);

    await expect(service.resolve('org-1')).resolves.toEqual({
      provider: 'xai',
      language: 'fr',
      source: 'service-wide',
    });
  });
});
