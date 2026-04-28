import { Logger } from '@nestjs/common';
import type { LiveTranscriptionProvider } from './transcription.types';

export function selectRealtimeTranscriptionProvider(
  requestedProvider: 'xai' | 'deepgram' | undefined,
  deepgram: LiveTranscriptionProvider,
  xai: LiveTranscriptionProvider,
  logger: Pick<Logger, 'log' | 'warn' | 'error'> = new Logger('TranscriptionModule'),
): LiveTranscriptionProvider {
  const provider = requestedProvider ?? 'deepgram';
  const selected = provider === 'xai' ? xai : deepgram;
  const fallback = provider === 'xai' ? deepgram : xai;

  if (selected.isAvailable()) {
    logger.log(`Realtime transcription provider: ${selected.providerName}`);
    return selected;
  }

  if (fallback.isAvailable()) {
    logger.warn(
      `Requested realtime transcription provider ${provider} is unavailable; falling back to ${fallback.providerName}`,
    );
    return fallback;
  }

  logger.error(
    `No realtime transcription provider available (requested=${provider}, deepgramAvailable=${deepgram.isAvailable()}, xaiAvailable=${xai.isAvailable()})`,
  );
  return selected;
}
