import type { RoomAudioRecorderService } from '../audio/room-audio-recorder.service';
import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';
import type { DeepgramService } from './deepgram.service';
import { RoomSpeakerRelabelService } from './room-speaker-relabel.service';

const SECOND = 16_000 * 2;

function chunk(speaker: StoredTranscriptChunk['speaker'], startTime: number, endTime: number) {
  return { text: 'x', speaker, startTime, endTime, source: 'microphone' as const, timestamp: 0 };
}

function setup(
  options: { segments?: Array<{ key: string; startMs: number; seconds: number }> } = {},
) {
  const segments = options.segments ?? [
    { key: 'a', startMs: 1_000_000, seconds: 10 },
    { key: 'b', startMs: 1_100_000, seconds: 10 },
  ];
  const recorder = {
    isEnabled: () => true,
    listSegments: jest.fn(async () =>
      segments.map(({ key, startMs, seconds }) => ({ key, startMs, bytes: seconds * SECOND })),
    ),
    readSegment: jest.fn(async (key: string) =>
      Buffer.alloc(segments.find((segment) => segment.key === key)!.seconds * SECOND),
    ),
    deleteAll: jest.fn(async () => undefined),
  } as unknown as RoomAudioRecorderService;
  const deepgram = {
    isAvailable: () => true,
    transcribe: jest.fn(async () => ({
      text: '',
      language: 'en',
      duration: 21,
      speakerCount: 2,
      segments: [
        // first piece: audio 0-10 s -> epoch 1000-1010
        { text: 'a', startTime: 0, endTime: 9, speaker: 'Speaker 1', confidence: 1 },
        // second piece starts after 1 s of padding: audio 11-21 s -> epoch 1100-1110
        { text: 'b', startTime: 11, endTime: 20, speaker: 'Speaker 0', confidence: 1 },
      ],
    })),
  } as unknown as DeepgramService;
  return { service: new RoomSpeakerRelabelService(recorder, deepgram), recorder, deepgram };
}

describe('RoomSpeakerRelabelService', () => {
  it('stitches stored audio, sends one WAV and relabels chunks on the transcript timeline', async () => {
    const { service, deepgram } = setup();
    const chunks = [chunk('them-0', 1001, 1005), chunk('them-0', 1101, 1105)];

    const result = await service.relabel('m1', chunks);

    const [wav, options] = (deepgram.transcribe as jest.Mock).mock.calls[0] as [
      Buffer,
      { timeoutSeconds: number; abortSignal: AbortSignal },
    ];
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(options.timeoutSeconds).toBeGreaterThan(60);
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
    expect(wav.length).toBe(44 + 21 * SECOND); // two 10 s pieces + 1 s padding
    expect(result.map((c) => c.speaker)).toEqual(['them-0', 'them-1']);
  });

  it('keeps live labels when no audio was stored', async () => {
    const { service, deepgram } = setup({ segments: [] });
    const chunks = [chunk('them-0', 1001, 1005)];
    expect(await service.relabel('m1', chunks)).toBe(chunks);
    expect(deepgram.transcribe).not.toHaveBeenCalled();
  });

  it('keeps live labels when too little of the transcript lines up with stored audio', async () => {
    const { service } = setup();
    // Two of three lines are far from any stored audio.
    const chunks = [
      chunk('them-0', 1001, 1005),
      chunk('them-0', 5000, 5002),
      chunk('them-1', 6000, 6002),
    ];
    expect(await service.relabel('m1', chunks)).toBe(chunks);
  });

  it('keeps live labels when Deepgram fails', async () => {
    const { service, deepgram } = setup();
    (deepgram.transcribe as jest.Mock).mockRejectedValueOnce(new Error('503'));
    const chunks = [chunk('them-0', 1001, 1005)];
    expect(await service.relabel('m1', chunks)).toBe(chunks);
  });

  it('skips transcripts without room voices', async () => {
    const { service, recorder } = setup();
    const chunks = [{ ...chunk('me', 1, 2) }];
    expect(await service.relabel('m1', chunks)).toBe(chunks);
    expect(recorder.listSegments).not.toHaveBeenCalled();
  });

  it('cleanup never throws', async () => {
    const { service, recorder } = setup();
    (recorder.deleteAll as jest.Mock).mockRejectedValueOnce(new Error('S3 down'));
    await expect(service.cleanup('m1')).resolves.toBeUndefined();
  });
});
