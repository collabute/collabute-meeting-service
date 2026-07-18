import type {
  CaptureArtifactSnapshot,
  CaptureArtifactStatus,
  CaptureArtifactType,
  CaptureAttemptSnapshot,
  CaptureAttemptStatus,
} from '../../contracts/capture.types';
import type {
  RecallBotResponse,
  RecallMediaShortcut,
  RecallRecording,
  RecallStatusChangePayload,
} from './recall.types';

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function timestampValue(value: unknown, fallback: string): string {
  const candidate = stringValue(value);
  return candidate && Number.isFinite(Date.parse(candidate)) ? candidate : fallback;
}

export function mapRecallAttemptStatus(code: string): CaptureAttemptStatus {
  switch (code) {
    case 'created':
    case 'ready':
      return 'CREATED';
    case 'joining_call':
      return 'JOINING';
    case 'in_waiting_room':
      return 'WAITING_ROOM';
    case 'in_call_not_recording':
      return 'IN_CALL_NOT_RECORDING';
    case 'recording_permission_allowed':
      return 'RECORDING_PERMISSION_ALLOWED';
    case 'in_call_recording':
      return 'RECORDING';
    case 'call_ended':
      return 'CALL_ENDED';
    case 'done':
      return 'DONE';
    case 'fatal':
    case 'recording_permission_denied':
      return 'FAILED';
    default:
      return 'UNKNOWN';
  }
}

export function mapRecallArtifactStatus(code: string): CaptureArtifactStatus {
  switch (code) {
    case 'pending':
      return 'PENDING';
    case 'processing':
      return 'PROCESSING';
    case 'done':
      return 'AVAILABLE';
    case 'failed':
      return 'FAILED';
    case 'deleted':
      return 'DELETED';
    default:
      return 'UNKNOWN';
  }
}

export function mapRecallArtifactType(key: string): CaptureArtifactType {
  switch (key) {
    case 'transcript':
      return 'TRANSCRIPT';
    case 'audio_mixed':
    case 'audio_mixed_mp3':
      return 'AUDIO_MIXED';
    case 'video_mixed':
    case 'video_mixed_mp4':
      return 'VIDEO_MIXED';
    case 'participant_events':
      return 'PARTICIPANT_EVENTS';
    default:
      return 'UNKNOWN';
  }
}

export function mapRecallArtifact(
  key: string,
  shortcut: RecallMediaShortcut,
  recording: RecallRecording,
  fallbackAt: string,
): CaptureArtifactSnapshot | null {
  const artifactId = stringValue(shortcut.id);
  if (!artifactId) return null;

  const rawCode = stringValue(shortcut.status?.code) ?? 'unknown';
  const occurredAt = timestampValue(shortcut.status?.updated_at, fallbackAt);
  const downloadUrl = stringValue(shortcut.data?.download_url);

  return {
    id: `${key}:${artifactId}`,
    providerArtifactId: artifactId,
    providerRecordingId: stringValue(shortcut.recording_id) ?? stringValue(recording.id),
    type: mapRecallArtifactType(key),
    status: mapRecallArtifactStatus(rawCode),
    occurredAt,
    ...(downloadUrl ? { downloadUrl } : {}),
    ...((stringValue(shortcut.expires_at) ?? stringValue(recording.expires_at))
      ? { expiresAt: stringValue(shortcut.expires_at) ?? stringValue(recording.expires_at) }
      : {}),
    rawCode,
    ...(stringValue(shortcut.status?.sub_code)
      ? { rawSubCode: stringValue(shortcut.status?.sub_code) }
      : {}),
  };
}

export function mapRecallArtifacts(
  recordingsValue: unknown,
  fallbackAt: string,
): CaptureArtifactSnapshot[] {
  if (!Array.isArray(recordingsValue)) return [];

  const artifacts: CaptureArtifactSnapshot[] = [];
  for (const value of recordingsValue) {
    if (!value || typeof value !== 'object') continue;
    const recording = value as RecallRecording;
    const shortcuts = recording.media_shortcuts;
    if (!shortcuts || typeof shortcuts !== 'object') continue;
    for (const [key, shortcut] of Object.entries(shortcuts)) {
      if (!shortcut || typeof shortcut !== 'object') continue;
      const artifact = mapRecallArtifact(key, shortcut, recording, fallbackAt);
      if (artifact) artifacts.push(artifact);
    }
  }
  return artifacts;
}

function stringMetadata(value: unknown): Readonly<Record<string, string>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

export function mapRecallAttempt(
  body: RecallBotResponse,
  fallbackAt = new Date().toISOString(),
): CaptureAttemptSnapshot {
  const id = stringValue(body.id);
  if (!id) throw new Error('Recall response did not include a bot id');

  const statusChanges = Array.isArray(body.status_changes)
    ? body.status_changes
        .filter((value): value is RecallStatusChangePayload =>
          Boolean(value && typeof value === 'object'),
        )
        .map((value) => ({
          code: stringValue(value.code),
          subCode: stringValue(value.sub_code),
          createdAt: stringValue(value.created_at),
        }))
        .filter(
          (value): value is { code: string; subCode: string | undefined; createdAt: string } =>
            Boolean(value.code && value.createdAt && Number.isFinite(Date.parse(value.createdAt))),
        )
        .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt))
    : [];
  const latestStatus = statusChanges.at(-1);
  // Never invent a provider status. `unknown` is the local absence sentinel;
  // a real Recall code is retained byte-for-byte whenever one is present.
  const rawCode = latestStatus?.code ?? 'unknown';
  const occurredAt = latestStatus?.createdAt ?? fallbackAt;

  return {
    provider: 'recall',
    providerAttemptId: id,
    status: mapRecallAttemptStatus(rawCode),
    rawCode,
    ...(latestStatus?.subCode ? { rawSubCode: latestStatus.subCode } : {}),
    occurredAt,
    ...(stringValue(body.join_at) ? { joinAt: stringValue(body.join_at) } : {}),
    metadata: stringMetadata(body.metadata),
    artifacts: mapRecallArtifacts(body.recordings, occurredAt),
  };
}
