import type { RecallRegionalOrigin } from '../../contracts/capture.config';

export interface RecallAdapterConfig {
  origin: RecallRegionalOrigin;
  apiKey: string;
  webhookSecret: string;
  requestTimeoutMs: number;
  webhookToleranceSeconds: number;
  maxRetryAttempts?: number;
  retryBaseDelayMs?: number;
  adHocCapacityRetryDelayMs?: number;
}

export interface CaptureHttpRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  url: string;
  headers: Readonly<Record<string, string>>;
  body?: unknown;
  signal: AbortSignal;
}

export interface CaptureHttpResponse<T = unknown> {
  status: number;
  headers?: Readonly<Record<string, string>>;
  body?: T;
}

export interface CaptureHttpTransport {
  request<T = unknown>(request: CaptureHttpRequest): Promise<CaptureHttpResponse<T>>;
}

export interface RecallStatusPayload {
  code?: unknown;
  sub_code?: unknown;
  updated_at?: unknown;
}

export interface RecallStatusChangePayload {
  code?: unknown;
  sub_code?: unknown;
  created_at?: unknown;
}

export interface RecallMediaShortcut {
  id?: unknown;
  recording_id?: unknown;
  expires_at?: unknown;
  status?: RecallStatusPayload;
  data?: { download_url?: unknown } | null;
}

export interface RecallRecording {
  id?: unknown;
  expires_at?: unknown;
  status?: RecallStatusPayload;
  media_shortcuts?: Readonly<Record<string, RecallMediaShortcut | null | undefined>>;
}

export interface RecallBotResponse {
  id?: unknown;
  join_at?: unknown;
  status_changes?: unknown;
  metadata?: unknown;
  recordings?: unknown;
}

export interface RecallBotListResponse {
  count?: unknown;
  next?: unknown;
  results?: unknown;
}

export interface RecallWebhookEnvelope {
  event?: unknown;
  data?: {
    data?: RecallStatusPayload;
    status?: RecallStatusPayload;
    bot?: { id?: unknown; metadata?: unknown };
    recording?: { id?: unknown; metadata?: unknown };
    transcript?: { id?: unknown; metadata?: unknown };
    participant_events?: { id?: unknown; metadata?: unknown };
    video_mixed?: { id?: unknown; metadata?: unknown };
    audio_mixed?: { id?: unknown; metadata?: unknown };
  };
}

/** Narrow final-artifact surface passed to the transcript parser. */
export interface RecallV111FinalTranscriptPayload {
  id: unknown;
  recording_id: unknown;
  revision: unknown;
  participants: unknown;
  utterances: unknown;
  language?: unknown;
}
