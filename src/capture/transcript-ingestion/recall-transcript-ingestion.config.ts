import { RECALL_REGIONAL_ORIGINS, type RecallRegionalOrigin } from '../contracts/capture.config';

export interface RecallTranscriptIngestionRuntimeConfig {
  enabled: boolean;
  apiOrigin?: RecallRegionalOrigin;
  apiKey?: string;
  downloadHosts: readonly string[];
  requestTimeoutMs: number;
  maxArtifactBytes: number;
  emailHmacSecret?: string;
  emailKeyVersion?: number;
  emailKey?: Buffer;
  piiRetentionMs: number;
}

function integer(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function hosts(value: string | undefined): string[] {
  const result = (value ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (
    !result.length ||
    result.some((host) => !/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(host))
  ) {
    throw new Error('Recall transcript download hosts must be an explicit hostname allowlist');
  }
  return [...new Set(result)];
}

export function recallTranscriptIngestionRuntimeConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): RecallTranscriptIngestionRuntimeConfig {
  const enabled =
    env.MEETING_CAPTURE_ENABLED === 'true' && env.RECALL_TRANSCRIPT_INGESTION_ENABLED === 'true';
  const piiRetentionMs =
    integer(env.MEETING_CAPTURE_PARTICIPANT_PII_RETENTION_HOURS, 24 * 30, 1, 24 * 365) * 3_600_000;
  if (!enabled) {
    return {
      enabled: false,
      downloadHosts: [],
      requestTimeoutMs: 15_000,
      maxArtifactBytes: 1_048_576,
      piiRetentionMs,
    };
  }
  const apiOrigin = env.RECALL_REGION_BASE_URL?.replace(/\/$/, '') as
    | RecallRegionalOrigin
    | undefined;
  const apiKey = env.RECALL_API_KEY?.trim();
  const hmacSecret = env.MEETING_CAPTURE_PARTICIPANT_EMAIL_HMAC_SECRET;
  const keyVersion = Number.parseInt(env.MEETING_CAPTURE_PARTICIPANT_EMAIL_KEY_VERSION ?? '', 10);
  let key: Buffer | undefined;
  try {
    key = Buffer.from(env.MEETING_CAPTURE_PARTICIPANT_EMAIL_KEY_BASE64 ?? '', 'base64');
  } catch {
    // Deliberately report only a stable configuration error below.
  }
  if (
    !apiKey ||
    !apiOrigin ||
    !(RECALL_REGIONAL_ORIGINS as readonly string[]).includes(apiOrigin)
  ) {
    throw new Error('Recall transcript ingestion requires API key and a supported regional origin');
  }
  if (
    !hmacSecret ||
    hmacSecret.length < 32 ||
    !Number.isSafeInteger(keyVersion) ||
    keyVersion < 1 ||
    key?.length !== 32
  ) {
    throw new Error(
      'Recall transcript ingestion participant email encryption configuration is invalid',
    );
  }
  return {
    enabled: true,
    apiOrigin,
    apiKey,
    downloadHosts: hosts(env.RECALL_TRANSCRIPT_DOWNLOAD_HOSTS),
    requestTimeoutMs: integer(env.RECALL_TRANSCRIPT_DOWNLOAD_TIMEOUT_MS, 15_000, 1_000, 120_000),
    maxArtifactBytes: integer(env.RECALL_TRANSCRIPT_MAX_BYTES, 1_048_576, 1_024, 1_048_576),
    emailHmacSecret: hmacSecret,
    emailKeyVersion: keyVersion,
    emailKey: key,
    piiRetentionMs,
  };
}
