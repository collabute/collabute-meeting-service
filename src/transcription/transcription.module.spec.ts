import { selectRealtimeTranscriptionProvider } from './live-provider-selector';
import type { LiveTranscriptionProvider } from './transcription.types';

function provider(name: 'deepgram' | 'xai', available: boolean): LiveTranscriptionProvider {
  return {
    providerName: name,
    isAvailable: jest.fn().mockReturnValue(available),
    registerCallback: jest.fn(),
    unregisterCallback: jest.fn(),
    hasCallback: jest.fn(),
    setMeetingMode: jest.fn(),
    getMeetingMode: jest.fn().mockReturnValue('STANDARD'),
    processAudioChunk: jest.fn(),
    closeSession: jest.fn(),
    closeAllSessions: jest.fn(),
  };
}

describe('selectRealtimeTranscriptionProvider', () => {
  it('defaults to Deepgram when no provider is requested', () => {
    const deepgram = provider('deepgram', true);
    const xai = provider('xai', true);
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

    expect(selectRealtimeTranscriptionProvider(undefined, deepgram, xai, logger)).toBe(deepgram);
    expect(logger.log).toHaveBeenCalledWith('Realtime transcription provider: deepgram');
  });

  it('uses Deepgram when explicitly requested and available', () => {
    const deepgram = provider('deepgram', true);
    const xai = provider('xai', true);
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

    expect(selectRealtimeTranscriptionProvider('deepgram', deepgram, xai, logger)).toBe(deepgram);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('falls back when the requested provider is unavailable', () => {
    const deepgram = provider('deepgram', true);
    const xai = provider('xai', false);
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

    expect(selectRealtimeTranscriptionProvider('xai', deepgram, xai, logger)).toBe(deepgram);
    expect(logger.warn).toHaveBeenCalledWith(
      'Requested realtime transcription provider xai is unavailable; falling back to deepgram',
    );
  });
});
