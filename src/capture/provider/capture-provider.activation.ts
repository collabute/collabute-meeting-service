import { createMeetingCaptureFoundationConfig } from '../contracts/capture.config';
import type {
  MeetingCaptureAttemptLookup,
  MeetingCaptureProvider,
} from './meeting-capture-provider';
import { RecallFetchTransport } from './recall/recall-fetch-transport';
import { RecallHttpAdapter } from './recall/recall-http-adapter';
import type { CaptureHttpTransport } from './recall/recall.types';
import type { XaiTranscriptionLanguage } from '../../config/xai-transcription.config';

export const CAPTURE_PROVIDER_ACTIVATION = Symbol('CAPTURE_PROVIDER_ACTIVATION');

export interface CaptureProviderActivation {
  enabled: boolean;
  providers: ReadonlyMap<string, MeetingCaptureProvider>;
  lookup: MeetingCaptureAttemptLookup | null;
}

export function activateCaptureProviders(
  env: Readonly<Record<string, string | undefined>> = process.env,
  createTransport: () => CaptureHttpTransport = () => new RecallFetchTransport(),
  resolveTranscriptionLanguage: (
    organizationId: string,
  ) => Promise<XaiTranscriptionLanguage | undefined> = async () => undefined,
): CaptureProviderActivation {
  const foundation = createMeetingCaptureFoundationConfig(env);
  if (!foundation.enabled) return { enabled: false, providers: new Map(), lookup: null };

  const apiKey = env.RECALL_API_KEY?.trim();
  const webhookSecret = env.RECALL_WEBHOOK_SECRET?.trim();
  if (!apiKey) throw new Error('MEETING_CAPTURE_ENABLED requires RECALL_API_KEY');
  if (!foundation.recallOrigin) {
    throw new Error(
      'MEETING_CAPTURE_ENABLED requires an explicit supported RECALL_REGION_BASE_URL',
    );
  }
  if (!webhookSecret?.startsWith('whsec_')) {
    throw new Error('MEETING_CAPTURE_ENABLED requires a valid RECALL_WEBHOOK_SECRET');
  }

  const provider = new RecallHttpAdapter(
    {
      origin: foundation.recallOrigin,
      apiKey,
      webhookSecret,
      requestTimeoutMs: foundation.requestTimeoutMs,
      webhookToleranceSeconds: foundation.webhookToleranceSeconds,
      maxRetryAttempts: foundation.maxRetryAttempts,
      retryBaseDelayMs: foundation.retryBaseDelayMs,
      adHocCapacityRetryDelayMs: foundation.adHocCapacityRetryDelayMs,
    },
    createTransport(),
    undefined,
    resolveTranscriptionLanguage,
  );
  return {
    enabled: true,
    providers: new Map([[provider.name, provider]]),
    lookup: provider,
  };
}
