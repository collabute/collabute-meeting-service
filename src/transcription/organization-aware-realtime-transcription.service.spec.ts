import type { AudioChunkPayload, LiveTranscriptionProvider } from './transcription.types';

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-cuid' }));

/* oxlint-disable typescript/no-require-imports -- load after the ESM dependency mock */
const organizationAwareModule =
  require('./organization-aware-realtime-transcription.service') as typeof import('./organization-aware-realtime-transcription.service');
/* oxlint-enable typescript/no-require-imports */
const { OrganizationAwareRealtimeTranscriptionService } = organizationAwareModule;

function provider(available = true, providerName: 'deepgram' | 'soniox' = 'deepgram') {
  return {
    providerName,
    isAvailable: jest.fn().mockReturnValue(available),
    registerCallback: jest.fn(),
    unregisterCallback: jest.fn(),
    hasCallback: jest.fn(),
    setMeetingMode: jest.fn(),
    getMeetingMode: jest.fn().mockReturnValue('STANDARD'),
    processAudioChunk: jest.fn().mockResolvedValue(undefined),
    closeSession: jest.fn(),
    closeAllSessions: jest.fn().mockResolvedValue(undefined),
  } satisfies LiveTranscriptionProvider;
}

function chunk(overrides: Partial<AudioChunkPayload> = {}): AudioChunkPayload {
  return {
    meetingId: 'meeting-1',
    organizationId: 'org-1',
    sequenceNumber: 1,
    source: 'microphone',
    timestamp: 1,
    duration: 0.1,
    sampleRate: 16000,
    channels: 1,
    samples: 1600,
    data: 'AAAA',
    ...overrides,
  };
}

describe('OrganizationAwareRealtimeTranscriptionService', () => {
  it('keeps unflagged organizations on Deepgram', async () => {
    const policy = {
      resolve: jest.fn().mockResolvedValue({ provider: 'deepgram', source: 'default' }),
    };
    const deepgram = provider();
    const service = new OrganizationAwareRealtimeTranscriptionService(
      policy as never,
      deepgram as never,
      provider(false, 'soniox') as never,
    );

    await service.processAudioChunk(chunk());

    expect(policy.resolve).toHaveBeenCalledWith('org-1');
    expect(deepgram.processAudioChunk).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1', transcriptionLanguage: undefined }),
    );
    expect(service.getProviderName('meeting-1')).toBe('deepgram');
  });

  it('flushes every live route on this instance when draining', async () => {
    const policy = {
      resolve: jest.fn().mockResolvedValue({ provider: 'deepgram', source: 'default' }),
    };
    const deepgram = provider();
    const service = new OrganizationAwareRealtimeTranscriptionService(
      policy as never,
      deepgram as never,
      provider(false, 'soniox') as never,
    );
    await service.processAudioChunk(chunk());
    await service.processAudioChunk(chunk({ meetingId: 'meeting-2', captureGeneration: 3 }));

    await service.closeAllActiveSessions();

    expect(deepgram.closeAllSessions).toHaveBeenCalledWith('meeting-1', 0);
    expect(deepgram.closeAllSessions).toHaveBeenCalledWith('meeting-2', 3);
    expect(service.getProviderName('meeting-1')).toBe('pending');
    expect(service.getProviderName('meeting-2', 3)).toBe('pending');
  });

  it('passes static Persian to Deepgram for a WorkOS-enabled organization', async () => {
    const policy = {
      resolve: jest.fn().mockResolvedValue({
        provider: 'deepgram',
        language: 'fa',
        source: 'workos-feature-flag',
      }),
    };
    const deepgram = provider();
    const service = new OrganizationAwareRealtimeTranscriptionService(
      policy as never,
      deepgram as never,
      provider(false, 'soniox') as never,
    );

    await service.processAudioChunk(chunk());

    expect(deepgram.processAudioChunk).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1', transcriptionLanguage: 'fa' }),
    );
    expect(service.getLanguage('meeting-1')).toBe('fa');
  });

  it('forwards callbacks and meeting mode to Deepgram for a capture generation', async () => {
    const policy = {
      resolve: jest.fn().mockResolvedValue({
        provider: 'deepgram',
        language: 'fa',
        source: 'workos-feature-flag',
      }),
    };
    const deepgram = provider();
    const service = new OrganizationAwareRealtimeTranscriptionService(
      policy as never,
      deepgram as never,
      provider(false, 'soniox') as never,
    );
    const callback = jest.fn();
    const fence = jest.fn().mockResolvedValue(true);
    service.registerCallback('meeting-1', callback, 2, fence);
    service.setMeetingMode('meeting-1', 'MEETING_ROOM', 2);

    await service.processAudioChunk(chunk({ captureGeneration: 2 }));

    expect(deepgram.registerCallback).toHaveBeenCalledWith('meeting-1', callback, 2, fence);
    expect(deepgram.setMeetingMode).toHaveBeenCalledWith('meeting-1', 'MEETING_ROOM', 2);
    expect(deepgram.processAudioChunk).toHaveBeenCalledWith(
      expect.objectContaining({ transcriptionLanguage: 'fa', captureGeneration: 2 }),
    );
    expect(service.getProviderName('meeting-1', 2)).toBe('deepgram');
    expect(service.getLanguage('meeting-1', 2)).toBe('fa');
  });

  it('pins the first language decision for the full meeting capture generation', async () => {
    const policy = {
      resolve: jest.fn().mockResolvedValue({
        provider: 'deepgram',
        language: 'fa',
        source: 'workos-feature-flag',
      }),
    };
    const deepgram = provider();
    const service = new OrganizationAwareRealtimeTranscriptionService(
      policy as never,
      deepgram as never,
      provider(false, 'soniox') as never,
    );

    await service.processAudioChunk(chunk({ sequenceNumber: 1 }));
    policy.resolve.mockResolvedValue({ provider: 'deepgram', source: 'default' });
    await service.processAudioChunk(chunk({ sequenceNumber: 2 }));

    expect(policy.resolve).toHaveBeenCalledTimes(1);
    expect(deepgram.processAudioChunk).toHaveBeenCalledTimes(2);
    expect(deepgram.processAudioChunk).toHaveBeenLastCalledWith(
      expect.objectContaining({ transcriptionLanguage: 'fa', sequenceNumber: 2 }),
    );
  });

  it('fails when Deepgram is unavailable without falling back to xAI', async () => {
    const policy = {
      resolve: jest.fn().mockResolvedValue({
        provider: 'deepgram',
        language: 'fa',
        source: 'workos-feature-flag',
      }),
    };
    const deepgram = provider(false);
    const service = new OrganizationAwareRealtimeTranscriptionService(
      policy as never,
      deepgram as never,
      provider(false, 'soniox') as never,
    );

    await expect(service.processAudioChunk(chunk())).rejects.toThrow(
      'Deepgram is unavailable for real-time transcription',
    );
    expect(deepgram.processAudioChunk).not.toHaveBeenCalled();
  });

  it('rejects audio without trusted organization context', async () => {
    const service = new OrganizationAwareRealtimeTranscriptionService(
      { resolve: jest.fn() } as never,
      provider() as never,
      provider(false, 'soniox') as never,
    );

    await expect(service.processAudioChunk(chunk({ organizationId: undefined }))).rejects.toThrow(
      'Trusted organization ID is required',
    );
  });

  it('routes an enrolled organization to Soniox and pins it for the generation', async () => {
    const policy = {
      resolve: jest.fn().mockResolvedValue({
        provider: 'soniox',
        languageHints: ['fa', 'en'],
        source: 'workos-feature-flag',
      }),
    };
    const deepgram = provider();
    const soniox = provider(true, 'soniox');
    const service = new OrganizationAwareRealtimeTranscriptionService(
      policy as never,
      deepgram as never,
      soniox as never,
    );

    await service.processAudioChunk(chunk({ captureGeneration: 3, sequenceNumber: 1 }));
    policy.resolve.mockResolvedValue({ provider: 'deepgram', source: 'default' });
    await service.processAudioChunk(chunk({ captureGeneration: 3, sequenceNumber: 2 }));

    expect(policy.resolve).toHaveBeenCalledTimes(1);
    expect(soniox.processAudioChunk).toHaveBeenCalledTimes(2);
    expect(soniox.processAudioChunk).toHaveBeenLastCalledWith(
      expect.objectContaining({
        transcriptionLanguageHints: ['fa', 'en'],
        sequenceNumber: 2,
      }),
    );
    expect(deepgram.processAudioChunk).not.toHaveBeenCalled();
    expect(service.getProviderName('meeting-1', 3)).toBe('soniox');
  });

  it('falls back to Deepgram only when the first Soniox chunk fails', async () => {
    const policy = {
      resolve: jest.fn().mockResolvedValue({
        provider: 'soniox',
        languageHints: ['fa', 'en'],
        source: 'workos-feature-flag',
      }),
    };
    const deepgram = provider();
    const soniox = provider(true, 'soniox');
    soniox.processAudioChunk.mockRejectedValueOnce(new Error('connection failed'));
    const service = new OrganizationAwareRealtimeTranscriptionService(
      policy as never,
      deepgram as never,
      soniox as never,
    );

    await service.processAudioChunk(chunk());

    expect(soniox.processAudioChunk).toHaveBeenCalledTimes(1);
    expect(deepgram.processAudioChunk).toHaveBeenCalledTimes(1);
    expect(service.getProviderName('meeting-1')).toBe('deepgram');
  });

  it('uses Deepgram before capture when Soniox configuration is missing', async () => {
    const policy = {
      resolve: jest.fn().mockResolvedValue({
        provider: 'soniox',
        languageHints: ['fa', 'en'],
        source: 'workos-feature-flag',
      }),
    };
    const deepgram = provider();
    const soniox = provider(false, 'soniox');
    const service = new OrganizationAwareRealtimeTranscriptionService(
      policy as never,
      deepgram as never,
      soniox as never,
    );

    await service.processAudioChunk(chunk());

    expect(soniox.processAudioChunk).not.toHaveBeenCalled();
    expect(deepgram.processAudioChunk).toHaveBeenCalledTimes(1);
    expect(service.getProviderName('meeting-1')).toBe('deepgram');
  });

  it('never switches providers after Soniox accepted audio', async () => {
    const policy = {
      resolve: jest.fn().mockResolvedValue({
        provider: 'soniox',
        languageHints: ['fa', 'en'],
        source: 'workos-feature-flag',
      }),
    };
    const deepgram = provider();
    const soniox = provider(true, 'soniox');
    const service = new OrganizationAwareRealtimeTranscriptionService(
      policy as never,
      deepgram as never,
      soniox as never,
    );

    await service.processAudioChunk(chunk({ sequenceNumber: 1 }));
    soniox.processAudioChunk.mockRejectedValueOnce(new Error('terminal provider error'));

    await expect(service.processAudioChunk(chunk({ sequenceNumber: 2 }))).rejects.toThrow(
      'terminal provider error',
    );
    expect(deepgram.processAudioChunk).not.toHaveBeenCalled();
    expect(service.getProviderName('meeting-1')).toBe('soniox');
  });
});
