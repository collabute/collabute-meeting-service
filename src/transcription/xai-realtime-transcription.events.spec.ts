let mockIdSequence = 0;

export {};

jest.mock('@paralleldrive/cuid2', () => ({
  createId: () => `transcript-${++mockIdSequence}`,
}));

/* oxlint-disable typescript/no-require-imports -- load after the ESM dependency mock */
const { XaiRealtimeTranscriptionService } =
  require('./xai-realtime-transcription.service') as typeof import('./xai-realtime-transcription.service');
/* oxlint-enable typescript/no-require-imports */

describe('XaiRealtimeTranscriptionService event projection', () => {
  beforeEach(() => {
    mockIdSequence = 0;
  });

  it('updates one live segment and finalizes it once for a complete xAI utterance', () => {
    const service = new XaiRealtimeTranscriptionService(
      { get: jest.fn().mockReturnValue(undefined) } as never,
      { appendChunk: jest.fn().mockResolvedValue(undefined) } as never,
      { isEnabled: jest.fn().mockReturnValue(false) } as never,
      { isEnabled: jest.fn().mockReturnValue(false), info: jest.fn(), error: jest.fn() } as never,
    );
    const callback = jest.fn();
    service.registerCallback('meeting-1', callback);

    const session = {
      meetingId: 'meeting-1',
      generation: 0,
      source: 'microphone',
      startTime: 0,
      currentUtteranceId: null,
      lastStoredUtteranceFingerprint: '',
    };
    const emitTranscript = (
      service as unknown as {
        emitTranscript: (activeSession: typeof session, event: Record<string, unknown>) => void;
      }
    ).emitTranscript.bind(service);

    emitTranscript(session, {
      type: 'transcript.partial',
      text: 'سلام حال شما چطور است؟',
      is_final: true,
      speech_final: false,
      start: 1,
    });
    emitTranscript(session, {
      type: 'transcript.partial',
      text: 'سلام حال شما چطور است؟',
      is_final: true,
      speech_final: true,
      start: 1,
    });

    expect(callback).toHaveBeenCalledTimes(2);
    expect(callback.mock.calls.map(([payload]) => payload.id)).toEqual([
      'transcript-1',
      'transcript-1',
    ]);
    expect(callback.mock.calls.map(([payload]) => payload.isFinal)).toEqual([false, true]);
  });

  it('suppresses a retransmitted Persian final but preserves a later repeated phrase', () => {
    const appendChunk = jest.fn().mockResolvedValue(undefined);
    const service = new XaiRealtimeTranscriptionService(
      { get: jest.fn().mockReturnValue(undefined) } as never,
      { appendChunk } as never,
      { isEnabled: jest.fn().mockReturnValue(false) } as never,
      { isEnabled: jest.fn().mockReturnValue(false), info: jest.fn(), error: jest.fn() } as never,
    );
    const callback = jest.fn();
    service.registerCallback('meeting-1', callback);

    const session = {
      meetingId: 'meeting-1',
      generation: 0,
      source: 'microphone',
      startTime: 0,
      currentUtteranceId: null,
      lastStoredUtteranceFingerprint: '',
    };
    const emitTranscript = (
      service as unknown as {
        emitTranscript: (activeSession: typeof session, event: Record<string, unknown>) => void;
      }
    ).emitTranscript.bind(service);
    const finalEvent = {
      type: 'transcript.partial',
      text: 'سلام',
      words: [{ text: 'سلام', start: 1, end: 1.5 }],
      is_final: true,
      speech_final: true,
    };

    emitTranscript(session, finalEvent);
    emitTranscript(session, finalEvent);
    emitTranscript(session, {
      ...finalEvent,
      words: [{ text: 'سلام', start: 5, end: 5.5 }],
    });

    expect(callback).toHaveBeenCalledTimes(2);
    expect(callback.mock.calls.map(([payload]) => payload.id)).toEqual([
      'transcript-1',
      'transcript-2',
    ]);
  });
});
