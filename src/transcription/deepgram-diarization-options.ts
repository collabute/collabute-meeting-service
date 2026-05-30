/**
 * @see https://developers.deepgram.com/docs/diarization
 *
 * Batch requests use `diarize_model` to enable diarization and select the
 * model version. Streaming requests reject `diarize_model`; use `diarize=true`.
 */
export type DeepgramDiarizeModel = 'latest' | 'v1' | 'v2';

export const DEEPGRAM_DIARIZE_MODEL: DeepgramDiarizeModel = 'latest';

export const DEEPGRAM_PRERECORDED_DIARIZATION = {
  diarize_model: DEEPGRAM_DIARIZE_MODEL,
} as const;

/** Live Nova streaming — passed via SDK queryParams on listen.v1.connect. */
export const DEEPGRAM_STREAMING_DIARIZATION_QUERY = {
  diarize: 'true',
} as const;
