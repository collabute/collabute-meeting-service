import type { ConfigService } from '@nestjs/config';
import type { AudioStorageService } from './audio-storage.service';
import {
  RoomAudioRecorderService,
  float32Base64ToPcm16,
  pcm16ToWav,
} from './room-audio-recorder.service';

/** Base64 float32 audio of the given length at 16 kHz. */
function audio(ms: number, value = 0.5): string {
  const samples = (ms * 16_000) / 1000;
  const buffer = Buffer.alloc(samples * 4);
  for (let i = 0; i < samples; i++) buffer.writeFloatLE(value, i * 4);
  return buffer.toString('base64');
}

function setup(flag: string | undefined = 'true', storageEnabled = true) {
  const puts: Array<{ key: string; bytes: number }> = [];
  const storage = {
    isEnabled: () => storageEnabled,
    putObject: jest.fn(async (key: string, body: Buffer) => {
      puts.push({ key, bytes: body.length });
      return key;
    }),
    listKeys: jest.fn(),
    getObject: jest.fn(),
    deletePrefix: jest.fn(async () => 2),
  } as unknown as AudioStorageService;
  const config = { get: () => flag } as unknown as ConfigService;
  return { recorder: new RoomAudioRecorderService(config, storage), puts, storage };
}

function chunk(timestamp: number, ms: number, extra: Partial<{ sampleRate: number }> = {}) {
  return { meetingId: 'm1', timestamp, sampleRate: 16_000, channels: 1, data: audio(ms), ...extra };
}

const startOf = (key: string) => RoomAudioRecorderService.parseKey(key)!.startMs;

describe('RoomAudioRecorderService', () => {
  it('is off unless the flag is on and S3 is configured', () => {
    expect(setup('false').recorder.isEnabled()).toBe(false);
    expect(setup('true', false).recorder.isEnabled()).toBe(false);
    expect(setup('true').recorder.isEnabled()).toBe(true);
  });

  it('joins continuous chunks into one segment and uploads it on flush', async () => {
    const { recorder, puts } = setup();
    recorder.append(chunk(1_000_000, 500));
    recorder.append(chunk(1_000_520, 500)); // 20 ms jitter still counts as continuous
    await recorder.flush('m1');

    expect(puts).toHaveLength(1);
    expect(puts[0]!.bytes).toBe(2 * 16_000); // 1 s of 16-bit mono
    expect(startOf(puts[0]!.key)).toBe(1_000_000);
    expect(puts[0]!.key.startsWith('meetings/m1/room-audio/')).toBe(true);
  });

  it('keeps a short pause on the live session timeline and a long one on the wall clock', async () => {
    const { recorder, puts } = setup();
    recorder.append(chunk(1_000_000, 1000));
    recorder.append(chunk(1_004_000, 1000)); // 3 s pause: same Deepgram session
    recorder.append(chunk(1_100_000, 1000)); // long pause: Deepgram reconnects
    await recorder.flush('m1');

    expect(puts.map((put) => startOf(put.key))).toEqual([1_000_000, 1_001_000, 1_100_000]);
  });

  it('starts a new segment every 60 s of audio', async () => {
    const { recorder, puts } = setup();
    for (let i = 0; i < 61; i++) recorder.append(chunk(1_000_000 + i * 1000, 1000));
    await recorder.flush('m1');

    expect(puts.map((put) => startOf(put.key))).toEqual([1_000_000, 1_060_000]);
  });

  it('ignores audio it cannot line up with the transcript', async () => {
    const { recorder, puts } = setup();
    recorder.append(chunk(1_000_000, 500, { sampleRate: 48_000 }));
    await recorder.flush('m1');
    expect(puts).toHaveLength(0);
  });

  it('deletes everything under the meeting prefix', async () => {
    const { recorder, storage } = setup();
    await recorder.deleteAll('m1');
    expect(storage.deletePrefix).toHaveBeenCalledWith('meetings/m1/room-audio/');
  });
});

describe('audio helpers', () => {
  it('converts float32 to clamped 16-bit PCM', () => {
    const raw = Buffer.alloc(12);
    raw.writeFloatLE(1.5, 0);
    raw.writeFloatLE(-1, 4);
    raw.writeFloatLE(0, 8);
    const pcm = float32Base64ToPcm16(raw.toString('base64'));
    expect([pcm.readInt16LE(0), pcm.readInt16LE(2), pcm.readInt16LE(4)]).toEqual([
      32767, -32767, 0,
    ]);
  });

  it('wraps PCM as a 16 kHz mono WAV', () => {
    const wav = pcm16ToWav(Buffer.alloc(320));
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt32LE(40)).toBe(320);
    expect(wav.length).toBe(364);
  });
});
