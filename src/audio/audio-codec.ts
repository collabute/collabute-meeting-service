import type { AudioChunkUpload } from './audio.types';

export const FLOAT32_MIME_TYPE = 'audio/x-float32';
export const MULAW_MIME_TYPE = 'audio/x-mulaw';
export const LIVE_SAMPLE_RATE = 16_000;

export function isMuLawMimeType(mimeType: string): boolean {
  const normalized = mimeType.toLowerCase().split(';')[0]!.trim();
  return normalized === MULAW_MIME_TYPE || normalized === 'audio/basic';
}

/** G.711 μ-law byte to a linear 16-bit sample. */
export function decodeMuLawSample(byte: number): number {
  const value = ~byte & 0xff;
  const sign = value & 0x80;
  const exponent = (value >> 4) & 0x07;
  const mantissa = value & 0x0f;
  const magnitude = (((mantissa << 3) + 0x84) << exponent) - 0x84;
  return sign ? 0 - magnitude : magnitude; // never -0
}

/**
 * Turns a raw μ-law chunk (8 kHz or 16 kHz mono, the low-bandwidth format the
 * Watch sends over Bluetooth) into the 16 kHz Float32 chunk the rest of the
 * pipeline already stores and streams to the live provider. Doing it at the
 * edge keeps storage, retries and realtime transcription on one format.
 */
export function normalizeMuLawChunk(chunk: AudioChunkUpload): AudioChunkUpload {
  const encoded = Buffer.from(chunk.data, 'base64');
  const sourceRate = chunk.sampleRate ?? 8_000;
  if (sourceRate !== 8_000 && sourceRate !== LIVE_SAMPLE_RATE) {
    throw new Error('μ-law audio must be 8 kHz or 16 kHz');
  }
  if ((chunk.channels ?? 1) !== 1) {
    throw new Error('μ-law audio must be mono');
  }
  if (chunk.samples !== undefined && chunk.samples !== encoded.length) {
    throw new Error('μ-law audio byte length does not match its metadata');
  }

  const factor = LIVE_SAMPLE_RATE / sourceRate;
  const output = Buffer.alloc(encoded.length * factor * 4);
  for (let i = 0; i < encoded.length; i += 1) {
    const current = decodeMuLawSample(encoded[i]!) / 32768;
    output.writeFloatLE(current, i * factor * 4);
    if (factor === 2) {
      // Linear interpolation between neighbours; the last sample repeats.
      const next = i + 1 < encoded.length ? decodeMuLawSample(encoded[i + 1]!) / 32768 : current;
      output.writeFloatLE((current + next) / 2, (i * 2 + 1) * 4);
    }
  }

  return {
    ...chunk,
    data: output.toString('base64'),
    mimeType: FLOAT32_MIME_TYPE,
    sampleRate: LIVE_SAMPLE_RATE,
    channels: 1,
    samples: encoded.length * factor,
  };
}
