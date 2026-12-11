import { decodeMuLawSample, isMuLawMimeType, normalizeMuLawChunk } from './audio-codec';

/** Reference G.711 encoder (same algorithm the Watch uses). */
function encodeMuLaw(sample: number): number {
  const BIAS = 0x84;
  const CLIP = 32635;
  const sign = sample < 0 ? 0x80 : 0;
  const magnitude = Math.min(Math.abs(sample), CLIP) + BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) exponent -= 1;
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

describe('audio codec', () => {
  const chunk = {
    sequenceNumber: 0,
    mimeType: 'audio/x-mulaw',
    duration: 0.001,
    startTime: 0,
    endTime: 0.001,
    source: 'microphone' as const,
    timestamp: 1_700_000_000_000,
    channels: 1,
  };

  it('recognises μ-law mime types', () => {
    expect(isMuLawMimeType('audio/x-mulaw')).toBe(true);
    expect(isMuLawMimeType('audio/X-MULAW; rate=8000')).toBe(true);
    expect(isMuLawMimeType('audio/basic')).toBe(true);
    expect(isMuLawMimeType('audio/x-float32')).toBe(false);
  });

  it('decodes the G.711 reference points', () => {
    expect(decodeMuLawSample(0xff)).toBe(0);
    expect(decodeMuLawSample(0x7f)).toBe(0);
    expect(decodeMuLawSample(0x80)).toBe(32124);
    expect(decodeMuLawSample(0x00)).toBe(-32124);
  });

  it('round-trips samples within μ-law quantisation error', () => {
    for (const sample of [-30000, -12000, -1000, -50, 0, 50, 1000, 12000, 30000]) {
      const decoded = decodeMuLawSample(encodeMuLaw(sample));
      expect(Math.abs(decoded - sample)).toBeLessThanOrEqual(Math.max(8, Math.abs(sample) * 0.04));
    }
  });

  it('upsamples 8 kHz μ-law to 16 kHz Float32 with interpolation', () => {
    const bytes = Buffer.from([encodeMuLaw(0), encodeMuLaw(16000), encodeMuLaw(-16000)]);
    const result = normalizeMuLawChunk({
      ...chunk,
      data: bytes.toString('base64'),
      sampleRate: 8_000,
      samples: 3,
    });

    expect(result).toMatchObject({ mimeType: 'audio/x-float32', sampleRate: 16_000, samples: 6 });
    const pcm = Buffer.from(result.data, 'base64');
    expect(pcm.length).toBe(6 * 4);
    const values = Array.from({ length: 6 }, (_, i) => pcm.readFloatLE(i * 4));
    expect(values[0]).toBe(0);
    expect(values[2]).toBeCloseTo(16000 / 32768, 1);
    expect(values[1]).toBeCloseTo(values[2]! / 2, 5);
    expect(values[4]).toBeCloseTo(-16000 / 32768, 1);
    expect(values[3]).toBeCloseTo((values[2]! + values[4]!) / 2, 5);
    expect(values[5]).toBe(values[4]);
  });

  it('keeps 16 kHz μ-law at its rate', () => {
    const result = normalizeMuLawChunk({
      ...chunk,
      data: Buffer.from([encodeMuLaw(1000), encodeMuLaw(-1000)]).toString('base64'),
      sampleRate: 16_000,
      samples: 2,
    });
    expect(result.samples).toBe(2);
    expect(Buffer.from(result.data, 'base64').length).toBe(8);
  });

  it('rejects metadata that does not match the bytes', () => {
    expect(() =>
      normalizeMuLawChunk({
        ...chunk,
        data: Buffer.from([1, 2, 3]).toString('base64'),
        sampleRate: 8_000,
        samples: 4,
      }),
    ).toThrow('byte length');
    expect(() =>
      normalizeMuLawChunk({
        ...chunk,
        data: Buffer.from([1]).toString('base64'),
        sampleRate: 11_025,
        samples: 1,
      }),
    ).toThrow('8 kHz or 16 kHz');
  });
});
