import type { ConfigService } from '@nestjs/config';
import type { RoomAudioStorageService } from './room-audio-storage.service';
import { RoomAudioRecorderService, writeWavHeader } from './room-audio-recorder.service';

/** 16-bit mono PCM of the given length at 16 kHz. */
function pcm(ms: number): Buffer {
  return Buffer.alloc((ms * 16_000 * 2) / 1000);
}

function setup(flag = 'true', storageEnabled = true) {
  const puts: Array<{ key: string; bytes: number }> = [];
  const storage = {
    isEnabled: () => storageEnabled,
    putObject: jest.fn(async (key: string, body: Buffer) => {
      puts.push({ key, bytes: body.length });
      return key;
    }),
    listObjects: jest.fn(async () => [
      { key: 'room-audio/m1/2000-b.pcm', size: 64 },
      { key: 'room-audio/m1/1000-a.pcm', size: 32 },
      { key: 'room-audio/m1/notes.txt', size: 1 },
      { key: 'room-audio/m1/nested/3000-c.pcm', size: 1 },
    ]),
    getObject: jest.fn(),
    deletePrefix: jest.fn(async () => 2),
    putObjectInParts: jest.fn(async () => undefined),
    presignGetUrl: jest.fn(async (key: string) => `https://s3.example/${key}?signed`),
  } as unknown as RoomAudioStorageService;
  const config = { get: () => flag } as unknown as ConfigService;
  return { recorder: new RoomAudioRecorderService(config, storage), puts, storage };
}

const startOf = (key: string) => RoomAudioRecorderService.parseKey(key)!.startMs;

describe('RoomAudioRecorderService', () => {
  it('is off unless the flag is on and S3 is configured', () => {
    expect(setup('false').recorder.isEnabled()).toBe(false);
    expect(setup('true', false).recorder.isEnabled()).toBe(false);
    expect(setup('true').recorder.isEnabled()).toBe(true);
  });

  it('joins audio that follows on into one segment and uploads it on flush', async () => {
    const { recorder, puts } = setup();
    recorder.append('m1', 1_000_000, pcm(500));
    recorder.append('m1', 1_000_500, pcm(500));
    await recorder.flush('m1');

    expect(puts).toHaveLength(1);
    expect(puts[0]!.bytes).toBe(32_000);
    expect(startOf(puts[0]!.key)).toBe(1_000_000);
    expect(puts[0]!.key.startsWith('room-audio/m1/')).toBe(true);
  });

  it('starts a new segment when the timeline jumps (a new live session)', async () => {
    const { recorder, puts } = setup();
    recorder.append('m1', 1_000_000, pcm(1000));
    recorder.append('m1', 1_007_000, pcm(1000));
    await recorder.flush('m1');

    expect(puts.map((put) => startOf(put.key))).toEqual([1_000_000, 1_007_000]);
  });

  it('starts a new segment every 60 s of audio', async () => {
    const { recorder, puts } = setup();
    for (let i = 0; i < 61; i++) recorder.append('m1', 1_000_000 + i * 1000, pcm(1000));
    await recorder.flush('m1');

    expect(puts.map((put) => startOf(put.key))).toEqual([1_000_000, 1_060_000]);
  });

  it('does nothing when off', async () => {
    const { recorder, puts } = setup('false');
    recorder.append('m1', 1_000_000, pcm(500));
    await recorder.flush('m1');
    expect(puts).toHaveLength(0);
  });

  it('lists stored segments in time order with their sizes', async () => {
    const { recorder } = setup();
    await expect(recorder.listSegments('m1')).resolves.toEqual([
      { key: 'room-audio/m1/1000-a.pcm', startMs: 1000, bytes: 32 },
      { key: 'room-audio/m1/2000-b.pcm', startMs: 2000, bytes: 64 },
    ]);
  });

  it('deletes everything under the meeting prefix', async () => {
    const { recorder, storage } = setup();
    await recorder.deleteAll('m1');
    expect(storage.deletePrefix).toHaveBeenCalledWith('room-audio/m1/');
  });

  it('stores the whole-meeting WAV under the meeting prefix, out of the segment list', async () => {
    const { recorder, storage } = setup();
    const wav = (async function* () {
      yield Buffer.alloc(44);
    })();
    const signal = new AbortController().signal;

    const url = await recorder.storeRecording('m1', wav, signal);

    expect(storage.putObjectInParts).toHaveBeenCalledWith(
      'room-audio/m1/recording.wav',
      wav,
      'audio/wav',
      signal,
    );
    expect(storage.presignGetUrl).toHaveBeenCalledWith('room-audio/m1/recording.wav', 300);
    expect(url).toBe('https://s3.example/room-audio/m1/recording.wav?signed');
    expect(RoomAudioRecorderService.parseKey('room-audio/m1/recording.wav')).toBeNull();
  });
});

describe('RoomAudioRecorderService open segments', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('uploads the open segment once audio stops for 10 s, then forgets it', async () => {
    const { recorder, puts } = setup();
    recorder.append('m1', 1_000_000, pcm(1000));
    await jest.advanceTimersByTimeAsync(9_000);
    recorder.append('m1', 1_001_000, pcm(1000));
    await jest.advanceTimersByTimeAsync(9_000);
    expect(puts).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(1_000);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.bytes).toBe(64_000);

    await recorder.flush('m1');
    await jest.advanceTimersByTimeAsync(20_000);
    expect(puts).toHaveLength(1);
  });

  it('never uploads a flushed segment again when its idle time passes', async () => {
    const { recorder, puts } = setup();
    recorder.append('m1', 1_000_000, pcm(1000));
    await recorder.flush('m1');
    await jest.advanceTimersByTimeAsync(20_000);
    expect(puts).toHaveLength(1);
  });

  it('drops the open segment without uploading it when the meeting is deleted', async () => {
    const { recorder, puts } = setup();
    recorder.append('m1', 1_000_000, pcm(1000));
    await recorder.deleteAll('m1');
    await jest.advanceTimersByTimeAsync(20_000);
    expect(puts).toHaveLength(0);
  });

  it('uploads every open segment on shutdown and waits for the uploads', async () => {
    const { recorder, puts } = setup();
    recorder.append('m1', 1_000_000, pcm(500));
    recorder.append('m2', 2_000_000, pcm(500));

    await recorder.onModuleDestroy();

    expect(puts.map((put) => put.key.split('/')[1])).toEqual(['m1', 'm2']);
    await jest.advanceTimersByTimeAsync(20_000);
    expect(puts).toHaveLength(2);
  });

  it('stops waiting for uploads on shutdown after 5 s', async () => {
    const { recorder, storage } = setup();
    (storage.putObject as jest.Mock).mockImplementation(() => new Promise(() => undefined));
    recorder.append('m1', 1_000_000, pcm(500));

    let done = false;
    const shutdown = recorder.onModuleDestroy().then(() => {
      done = true;
    });
    await jest.advanceTimersByTimeAsync(4_900);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(100);
    await shutdown;
    expect(done).toBe(true);
  });
});

describe('writeWavHeader', () => {
  it('describes 16 kHz mono 16-bit PCM', () => {
    const wav = Buffer.alloc(44 + 320);
    writeWavHeader(wav, 320);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(320);
  });
});
