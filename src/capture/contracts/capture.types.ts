export type CapturePlatform = 'GOOGLE_MEET' | 'ZOOM';

export type CaptureProviderName = 'recall' | 'fake';

export type CaptureSessionStatus =
  | 'REQUESTED'
  | 'SCHEDULED'
  | 'DISPATCHING'
  | 'ACTIVE'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'PARTIAL'
  | 'CANCEL_REQUESTED'
  | 'CANCELLED'
  | 'FAILED';

export type CaptureAttemptStatus =
  | 'CREATED'
  | 'JOINING'
  | 'WAITING_ROOM'
  | 'IN_CALL_NOT_RECORDING'
  | 'RECORDING_PERMISSION_ALLOWED'
  | 'RECORDING'
  | 'CALL_ENDED'
  | 'DONE'
  | 'FAILED'
  | 'UNKNOWN';

export type CaptureArtifactType =
  | 'TRANSCRIPT'
  | 'AUDIO_MIXED'
  | 'VIDEO_MIXED'
  | 'PARTICIPANT_EVENTS'
  | 'UNKNOWN';

export type CaptureArtifactStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'AVAILABLE'
  | 'FAILED'
  | 'DELETED'
  | 'UNKNOWN';

export interface CaptureArtifactSnapshot {
  id: string;
  providerArtifactId: string;
  providerRecordingId?: string;
  type: CaptureArtifactType;
  status: CaptureArtifactStatus;
  occurredAt: string;
  downloadUrl?: string;
  expiresAt?: string;
  rawCode: string;
  rawSubCode?: string;
}

export interface CaptureAttemptSnapshot {
  provider: CaptureProviderName;
  providerAttemptId: string;
  status: CaptureAttemptStatus;
  rawCode: string;
  rawSubCode?: string;
  occurredAt: string;
  joinAt?: string;
  metadata: Readonly<Record<string, string>>;
  artifacts: readonly CaptureArtifactSnapshot[];
}

export interface CaptureAttemptStatusEvent {
  id: string;
  provider: CaptureProviderName;
  providerAttemptId: string;
  kind: 'ATTEMPT_STATUS';
  occurredAt: string;
  status: CaptureAttemptStatus;
  rawCode: string;
  rawSubCode?: string;
}

export interface CaptureArtifactStatusEvent {
  id: string;
  provider: CaptureProviderName;
  providerAttemptId: string;
  kind: 'ARTIFACT_STATUS';
  occurredAt: string;
  artifact: CaptureArtifactSnapshot;
}

export interface CaptureUnknownProviderEvent {
  id: string;
  provider: CaptureProviderName;
  providerAttemptId: string;
  kind: 'UNKNOWN';
  occurredAt: string;
  rawCode: string;
  rawSubCode?: string;
}

export type CaptureProviderEvent =
  | CaptureAttemptStatusEvent
  | CaptureArtifactStatusEvent
  | CaptureUnknownProviderEvent;

export interface CaptureAggregateState {
  sessionStatus: CaptureSessionStatus;
  attemptStatus: CaptureAttemptStatus;
  lastAttemptEventAt?: string;
  rawAttemptCode?: string;
  rawAttemptSubCode?: string;
  artifacts: Readonly<Record<string, CaptureArtifactSnapshot>>;
  requiredArtifactTypes: readonly CaptureArtifactType[];
  fatalObserved: boolean;
}

export function createCaptureAggregateState(
  requiredArtifactTypes: readonly CaptureArtifactType[] = ['TRANSCRIPT'],
): CaptureAggregateState {
  return {
    sessionStatus: 'REQUESTED',
    attemptStatus: 'CREATED',
    artifacts: {},
    requiredArtifactTypes,
    fatalObserved: false,
  };
}
