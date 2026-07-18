import type {
  CaptureAggregateState,
  CaptureArtifactSnapshot,
  CaptureAttemptStatus,
  CaptureProviderEvent,
  CaptureSessionStatus,
} from '../contracts/capture.types';

const CANCELLATION_DOMINANT_SESSION_STATUSES = new Set<CaptureSessionStatus>([
  'CANCEL_REQUESTED',
  'CANCELLED',
]);

function cancellationDominates(status: CaptureSessionStatus): boolean {
  return CANCELLATION_DOMINANT_SESSION_STATUSES.has(status);
}

function compareIso(left: string, right: string): number {
  return Date.parse(left) - Date.parse(right);
}

function sessionForAttempt(
  attempt: CaptureAttemptStatus,
  current: CaptureSessionStatus,
): CaptureSessionStatus {
  if (cancellationDominates(current)) return current;
  switch (attempt) {
    case 'CREATED':
      return current === 'REQUESTED' ? 'SCHEDULED' : current;
    case 'JOINING':
    case 'WAITING_ROOM':
      return 'DISPATCHING';
    case 'IN_CALL_NOT_RECORDING':
    case 'RECORDING_PERMISSION_ALLOWED':
    case 'RECORDING':
      return 'ACTIVE';
    case 'CALL_ENDED':
    case 'DONE':
      return 'PROCESSING';
    case 'FAILED':
      return 'FAILED';
    case 'UNKNOWN':
      return current;
  }
}

const ATTEMPT_RANK: Readonly<Record<Exclude<CaptureAttemptStatus, 'UNKNOWN'>, number>> = {
  CREATED: 0,
  JOINING: 1,
  WAITING_ROOM: 2,
  IN_CALL_NOT_RECORDING: 3,
  RECORDING_PERMISSION_ALLOWED: 4,
  RECORDING: 5,
  CALL_ENDED: 6,
  DONE: 7,
  FAILED: 7,
};

function canTransitionAttempt(current: CaptureAttemptStatus, next: CaptureAttemptStatus): boolean {
  if (next === 'UNKNOWN') return false;
  if (current === 'UNKNOWN') return true;
  if (current === 'DONE') return next === 'DONE';
  if (current === 'FAILED') return next === 'FAILED' || next === 'DONE';
  return ATTEMPT_RANK[next] >= ATTEMPT_RANK[current];
}

function reduceArtifact(
  state: CaptureAggregateState,
  artifact: CaptureArtifactSnapshot,
): CaptureAggregateState {
  const current = state.artifacts[artifact.id];
  if (current && compareIso(artifact.occurredAt, current.occurredAt) <= 0) return state;
  if (current && !canTransitionArtifact(current.status, artifact.status)) return state;

  return deriveSessionStatus({
    ...state,
    artifacts: { ...state.artifacts, [artifact.id]: artifact },
  });
}

function canTransitionArtifact(
  current: CaptureArtifactSnapshot['status'],
  next: CaptureArtifactSnapshot['status'],
): boolean {
  if (next === 'UNKNOWN') return false;
  if (current === 'UNKNOWN') return true;
  if (current === 'DELETED') return next === 'DELETED';
  if (current === 'AVAILABLE') return next === 'AVAILABLE' || next === 'DELETED';
  if (current === 'FAILED') return next === 'FAILED' || next === 'AVAILABLE' || next === 'DELETED';
  if (current === 'PROCESSING') return next !== 'PENDING';
  return true;
}

function deriveSessionStatus(state: CaptureAggregateState): CaptureAggregateState {
  if (cancellationDominates(state.sessionStatus)) return state;
  const artifacts = Object.values(state.artifacts);
  const hasRecoveredMedia = artifacts.some((artifact) => artifact.status === 'AVAILABLE');
  const requiredAvailable = state.requiredArtifactTypes.every((requiredType) =>
    artifacts.some((artifact) => artifact.type === requiredType && artifact.status === 'AVAILABLE'),
  );

  const sessionStatus =
    state.fatalObserved && hasRecoveredMedia
      ? 'PARTIAL'
      : requiredAvailable
        ? 'COMPLETED'
        : state.sessionStatus;
  return sessionStatus === state.sessionStatus ? state : { ...state, sessionStatus };
}

export function reduceCaptureProviderEvent(
  state: CaptureAggregateState,
  event: CaptureProviderEvent,
): CaptureAggregateState {
  if (event.kind === 'ARTIFACT_STATUS') {
    return reduceArtifact(state, event.artifact);
  }
  if (event.kind === 'UNKNOWN') return state;

  if (state.lastAttemptEventAt && compareIso(event.occurredAt, state.lastAttemptEventAt) <= 0) {
    return state;
  }

  if (!canTransitionAttempt(state.attemptStatus, event.status)) {
    return deriveSessionStatus({
      ...state,
      lastAttemptEventAt: event.occurredAt,
      rawAttemptCode: event.rawCode,
      rawAttemptSubCode: event.rawSubCode,
      fatalObserved: state.fatalObserved || event.status === 'FAILED',
    });
  }

  return deriveSessionStatus({
    ...state,
    attemptStatus: event.status,
    sessionStatus: sessionForAttempt(event.status, state.sessionStatus),
    lastAttemptEventAt: event.occurredAt,
    rawAttemptCode: event.rawCode,
    rawAttemptSubCode: event.rawSubCode,
    fatalObserved: state.fatalObserved || event.status === 'FAILED',
  });
}
