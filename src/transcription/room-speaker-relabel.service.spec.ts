import type { RoomAudioRecorderService } from '../audio/room-audio-recorder.service';
import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';
import type { DeepgramService } from './deepgram.service';
import { RoomSpeakerRelabelService } from './room-speaker-relabel.service';

const SECOND = 16_000 * 2;

function chunk(speaker: StoredTranscriptChunk['speaker'], startTime: number, endTime: number) {
  return { text: 'x', speaker, startTime, endTime, source: 'microphone' as const, timestamp: 0 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const RESULT = {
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
};

function setup(
  options: {
    segments?: Array<{ key: string; startMs: number; seconds: number; storedSeconds?: number }>;
  } = {},
) {
  const segments = options.segments ?? [
    { key: 'a', startMs: 1_000_000, seconds: 10 },
    { key: 'b', startMs: 1_100_000, seconds: 10 },
  ];
  /** Reads and stored chunks in the order they happened. */
  const events: string[] = [];
  const stored: Buffer[] = [];
  const recorder = {
    isEnabled: () => true,
    listSegments: jest.fn(async () =>
      segments.map(({ key, startMs, seconds }) => ({ key, startMs, bytes: seconds * SECOND })),
    ),
    readSegment: jest.fn(async (key: string) => {
      events.push(`read ${key}`);
      const segment = segments.find((candidate) => candidate.key === key)!;
      // Each piece is filled with its key's first byte, so its place in the WAV shows.
      return Buffer.alloc((segment.storedSeconds ?? segment.seconds) * SECOND, key.charCodeAt(0));
    }),
    storeRecording: jest.fn(async (_meetingId: string, wav: AsyncIterable<Buffer>) => {
      for await (const piece of wav) {
        events.push(`stored ${piece.length}`);
        stored.push(piece);
      }
      return 'https://s3.example/room-audio/m1/recording.wav?signed';
    }),
    deleteAll: jest.fn(async () => undefined),
  } as unknown as RoomAudioRecorderService;
  const deepgram = {
    isAvailable: () => true,
    transcribeUrl: jest.fn(async () => RESULT),
  } as unknown as DeepgramService;
  return {
    service: new RoomSpeakerRelabelService(recorder, deepgram),
    recorder,
    deepgram,
    events,
    wav: () => Buffer.concat(stored),
  };
}

describe('RoomSpeakerRelabelService', () => {
  afterEach(() => jest.useRealTimers());

  it('stores one stitched WAV, has Deepgram read it by URL and relabels chunks on the transcript timeline', async () => {
    const { service, deepgram, recorder, wav } = setup();
    const chunks = [chunk('them-0', 1001, 1005), chunk('them-0', 1101, 1105)];

    const result = await service.relabel('m1', chunks);

    expect(recorder.storeRecording).toHaveBeenCalledWith(
      'm1',
      expect.anything(),
      expect.any(AbortSignal),
    );
    const [url, options] = (deepgram.transcribeUrl as jest.Mock).mock.calls[0] as [
      string,
      { timeoutSeconds: number; abortSignal: AbortSignal },
    ];
    expect(url).toBe('https://s3.example/room-audio/m1/recording.wav?signed');
    expect(options.timeoutSeconds).toBeGreaterThan(60);
    expect(options.abortSignal).toBeInstanceOf(AbortSignal);
    const stitched = wav();
    expect(stitched.toString('ascii', 0, 4)).toBe('RIFF');
    expect(stitched.readUInt32LE(40)).toBe(21 * SECOND);
    expect(stitched.length).toBe(44 + 21 * SECOND); // two 10 s pieces + 1 s padding
    expect(stitched[44]).toBe(0x61);
    expect(stitched[44 + 10 * SECOND - 1]).toBe(0x61);
    expect(stitched.subarray(44 + 10 * SECOND, 44 + 11 * SECOND).every((byte) => byte === 0)).toBe(
      true,
    );
    expect(stitched[44 + 11 * SECOND]).toBe(0x62);
    expect(result.map((c) => c.speaker)).toEqual(['them-0', 'them-1']);
  });

  it('reads each stored piece only once the one before it has been handed on', async () => {
    const { service, events } = setup();

    await service.relabel('m1', [chunk('them-0', 1001, 1005), chunk('them-0', 1101, 1105)]);

    expect(events).toEqual([
      'stored 44',
      'read a',
      `stored ${10 * SECOND}`,
      `stored ${SECOND}`,
      'read b',
      `stored ${10 * SECOND}`,
    ]);
  });

  it('keeps every piece at its stored size when S3 returns more or less audio', async () => {
    const { service, wav } = setup({
      segments: [
        { key: 'a', startMs: 1_000_000, seconds: 10, storedSeconds: 9 },
        { key: 'b', startMs: 1_010_000, seconds: 10, storedSeconds: 11 },
      ],
    });

    await service.relabel('m1', [chunk('them-0', 1001, 1005)]);

    const stitched = wav();
    expect(stitched.length).toBe(44 + 20 * SECOND);
    expect(stitched[44 + 9 * SECOND - 1]).toBe(0x61);
    expect(stitched[44 + 9 * SECOND]).toBe(0);
    expect(stitched[44 + 10 * SECOND]).toBe(0x62);
  });

  it('keeps live labels when no audio was stored', async () => {
    const { service, deepgram, recorder } = setup({ segments: [] });
    const chunks = [chunk('them-0', 1001, 1005)];
    expect(await service.relabel('m1', chunks)).toBe(chunks);
    expect(recorder.storeRecording).not.toHaveBeenCalled();
    expect(deepgram.transcribeUrl).not.toHaveBeenCalled();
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

  it('keeps live labels when the whole recording has no more voices than live', async () => {
    const { service } = setup();
    const chunks = [chunk('them-1', 1001, 1005), chunk('them-0', 1101, 1105)];
    expect(await service.relabel('m1', chunks)).toBe(chunks);
  });

  it('keeps live labels when Deepgram fails', async () => {
    const { service, deepgram } = setup();
    (deepgram.transcribeUrl as jest.Mock).mockRejectedValueOnce(new Error('503'));
    const chunks = [chunk('them-0', 1001, 1005)];
    expect(await service.relabel('m1', chunks)).toBe(chunks);
  });

  it('keeps live labels when storing the recording fails', async () => {
    const { service, deepgram, recorder } = setup();
    (recorder.storeRecording as jest.Mock).mockRejectedValueOnce(new Error('S3 down'));
    const chunks = [chunk('them-0', 1001, 1005)];
    expect(await service.relabel('m1', chunks)).toBe(chunks);
    expect(deepgram.transcribeUrl).not.toHaveBeenCalled();
  });

  it('runs one pass at a time; the next waits for the one before', async () => {
    const { service, deepgram, recorder } = setup();
    const first = deferred<typeof RESULT>();
    (deepgram.transcribeUrl as jest.Mock).mockImplementationOnce(() => first.promise);
    const chunks = [chunk('them-0', 1001, 1005), chunk('them-0', 1101, 1105)];

    const firstPass = service.relabel('m1', chunks);
    const secondPass = service.relabel('m2', chunks);
    await new Promise((resolve) => setImmediate(resolve));
    expect(recorder.listSegments).toHaveBeenCalledTimes(1);

    first.resolve(RESULT);
    await firstPass;
    const second = await secondPass;
    expect(recorder.listSegments).toHaveBeenCalledTimes(2);
    expect(recorder.listSegments).toHaveBeenLastCalledWith('m2');
    expect(second.map((c) => c.speaker)).toEqual(['them-0', 'them-1']);
  });

  it('lets the next pass run once a stuck one runs out of time', async () => {
    jest.useFakeTimers();
    const { service, deepgram, recorder } = setup();
    (deepgram.transcribeUrl as jest.Mock).mockImplementationOnce(
      () => deferred<typeof RESULT>().promise,
    );
    const chunks = [chunk('them-0', 1001, 1005), chunk('them-0', 1101, 1105)];

    const firstPass = service.relabel('m1', chunks);
    await jest.advanceTimersByTimeAsync(100_000);
    const secondPass = service.relabel('m2', chunks);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(recorder.listSegments).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(70_000);
    expect(await firstPass).toBe(chunks);
    expect((await secondPass).map((c) => c.speaker)).toEqual(['them-0', 'them-1']);
    expect(recorder.listSegments).toHaveBeenLastCalledWith('m2');
  });

  it('keeps live labels on time even when storage never answers', async () => {
    jest.useFakeTimers();
    const { service, recorder } = setup();
    (recorder.listSegments as jest.Mock).mockImplementationOnce(() => new Promise(() => undefined));
    const chunks = [chunk('them-0', 1001, 1005)];

    const pass = service.relabel('m1', chunks);
    await jest.advanceTimersByTimeAsync(180_000);

    expect(await pass).toBe(chunks);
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
