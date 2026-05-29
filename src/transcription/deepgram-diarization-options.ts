/**
 * @see https://developers.deepgram.com/docs/diarization
 *
 * `diarize_model` enables diarization and selects the model version.
 * Do not combine with legacy `diarize=true` (API rejects both).
 */
export type DeepgramDiarizeModel = 'latest' | 'v1' | 'v2';

export const DEEPGRAM_DIARIZE_MODEL: DeepgramDiarizeModel = 'latest';

export const DEEPGRAM_PRERECORDED_DIARIZATION = {
  diarize_model: DEEPGRAM_DIARIZE_MODEL,
} as const;

/** Live Nova streaming — passed via SDK queryParams on listen.v1.connect. */
export const DEEPGRAM_STREAMING_DIARIZATION_QUERY = {
  diarize_model: DEEPGRAM_DIARIZE_MODEL,
} as const;
