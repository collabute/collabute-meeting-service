import { AudioChunkUploadSchema } from './audio.types';

describe('AudioChunkUploadSchema', () => {
  const valid = {
    sequenceNumber: 3,
    data: Buffer.from('RIFF audio').toString('base64'),
    mimeType: 'audio/wav',
    duration: 0.5,
    startTime: 1.5,
    endTime: 2,
    source: 'microphone' as const,
    timestamp: 1_700_000_000_000,
    sampleRate: 16_000,
    channels: 1,
    samples: 10,
  };

  it('accepts a bounded audio chunk', () => {
    expect(AudioChunkUploadSchema.parse(valid)).toEqual(valid);
  });

  it.each([
    { ...valid, sequenceNumber: -1 },
    { ...valid, data: 'not base64!' },
    { ...valid, mimeType: 'text/plain' },
    { ...valid, endTime: valid.startTime },
    { ...valid, mimeType: 'audio/x-float32', sampleRate: undefined },
  ])('rejects malformed upload input', (input) => {
    expect(AudioChunkUploadSchema.safeParse(input).success).toBe(false);
  });
});
