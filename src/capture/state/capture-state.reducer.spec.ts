import { createCaptureAggregateState } from '../contracts/capture.types';
import type { CaptureAggregateState, CaptureProviderEvent } from '../contracts/capture.types';
import { reduceCaptureProviderEvent } from './capture-state.reducer';

function attemptEvent(
  status: Extract<CaptureProviderEvent, { kind: 'ATTEMPT_STATUS' }>['status'],
  occurredAt: string,
): Extract<CaptureProviderEvent, { kind: 'ATTEMPT_STATUS' }> {
  return {
    id: `event-${status}-${occurredAt}`,
    provider: 'recall',
    providerAttemptId: 'bot-1',
    kind: 'ATTEMPT_STATUS',
    occurredAt,
    status,
    rawCode: status.toLowerCase(),
  };
}

function transcriptEvent(
  status: 'PROCESSING' | 'AVAILABLE' | 'FAILED' | 'DELETED',
  occurredAt: string,
): Extract<CaptureProviderEvent, { kind: 'ARTIFACT_STATUS' }> {
  return {
    id: `artifact-${status}-${occurredAt}`,
    provider: 'recall',
    providerAttemptId: 'bot-1',
    kind: 'ARTIFACT_STATUS',
    occurredAt,
    artifact: {
      id: 'TRANSCRIPT:transcript-1',
      providerArtifactId: 'transcript-1',
      type: 'TRANSCRIPT',
      status,
      occurredAt,
      rawCode: status.toLowerCase(),
    },
  };
}

function recordingEvent(
  status: 'PROCESSING' | 'AVAILABLE' | 'FAILED' | 'DELETED',
  occurredAt: string,
): Extract<CaptureProviderEvent, { kind: 'ARTIFACT_STATUS' }> {
  return {
    ...transcriptEvent(status, occurredAt),
    id: `recording-${status}-${occurredAt}`,
    artifact: {
      id: 'VIDEO_MIXED:recording-1',
      providerArtifactId: 'recording-1',
      type: 'VIDEO_MIXED',
      status,
      occurredAt,
      rawCode: status.toLowerCase(),
    },
  };
}

describe('capture state reducer', () => {
  it('advances through normalized attempt and session states', () => {
    const states = [
      attemptEvent('JOINING', '2026-07-10T10:00:00.000Z'),
      attemptEvent('WAITING_ROOM', '2026-07-10T10:01:00.000Z'),
      attemptEvent('RECORDING', '2026-07-10T10:02:00.000Z'),
      attemptEvent('CALL_ENDED', '2026-07-10T11:00:00.000Z'),
      attemptEvent('DONE', '2026-07-10T11:01:00.000Z'),
    ].reduce(reduceCaptureProviderEvent, createCaptureAggregateState());

    expect(states).toMatchObject({ attemptStatus: 'DONE', sessionStatus: 'PROCESSING' });
  });

  it('ignores duplicate, stale, and regressive attempt events', () => {
    const recorded = reduceCaptureProviderEvent(
      createCaptureAggregateState(),
      attemptEvent('RECORDING', '2026-07-10T10:05:00.000Z'),
    );
    const stale = reduceCaptureProviderEvent(
      recorded,
      attemptEvent('JOINING', '2026-07-10T10:04:00.000Z'),
    );
    const laterRegression = reduceCaptureProviderEvent(
      stale,
      attemptEvent('WAITING_ROOM', '2026-07-10T10:06:00.000Z'),
    );

    expect(stale).toBe(recorded);
    expect(laterRegression.attemptStatus).toBe('RECORDING');
    expect(laterRegression.lastAttemptEventAt).toBe('2026-07-10T10:06:00.000Z');
  });

  it('allows a later done event to recover a fatal attempt with media', () => {
    const failed = reduceCaptureProviderEvent(
      createCaptureAggregateState(),
      attemptEvent('FAILED', '2026-07-10T10:00:00.000Z'),
    );
    const done = reduceCaptureProviderEvent(
      failed,
      attemptEvent('DONE', '2026-07-10T10:01:00.000Z'),
    );

    expect(done).toMatchObject({ attemptStatus: 'DONE', sessionStatus: 'PROCESSING' });
  });

  it('tracks artifacts independently after terminal attempt failure', () => {
    const failed = reduceCaptureProviderEvent(
      createCaptureAggregateState(),
      attemptEvent('FAILED', '2026-07-10T10:00:00.000Z'),
    );
    const artifactEvent: CaptureProviderEvent = {
      id: 'artifact-event',
      provider: 'recall',
      providerAttemptId: 'bot-1',
      kind: 'ARTIFACT_STATUS',
      occurredAt: '2026-07-10T10:02:00.000Z',
      artifact: {
        id: 'TRANSCRIPT:transcript-1',
        providerArtifactId: 'transcript-1',
        type: 'TRANSCRIPT',
        status: 'AVAILABLE',
        occurredAt: '2026-07-10T10:02:00.000Z',
        rawCode: 'done',
      },
    };

    const recovered = reduceCaptureProviderEvent(failed, artifactEvent);
    expect(recovered.sessionStatus).toBe('PARTIAL');
    expect(recovered.artifacts['TRANSCRIPT:transcript-1']).toMatchObject({
      status: 'AVAILABLE',
    });
  });

  it('derives completed as soon as all required artifacts are available', () => {
    const completed = reduceCaptureProviderEvent(
      createCaptureAggregateState(['TRANSCRIPT']),
      transcriptEvent('AVAILABLE', '2026-07-10T10:02:00.000Z'),
    );
    expect(completed.sessionStatus).toBe('COMPLETED');
  });

  it.each([
    [
      attemptEvent('FAILED', '2026-07-10T10:00:00.000Z'),
      transcriptEvent('AVAILABLE', '2026-07-10T10:01:00.000Z'),
      attemptEvent('DONE', '2026-07-10T10:02:00.000Z'),
    ],
    [
      transcriptEvent('AVAILABLE', '2026-07-10T10:00:00.000Z'),
      attemptEvent('FAILED', '2026-07-10T10:01:00.000Z'),
      attemptEvent('DONE', '2026-07-10T10:02:00.000Z'),
    ],
    [
      attemptEvent('FAILED', '2026-07-10T10:00:00.000Z'),
      attemptEvent('DONE', '2026-07-10T10:01:00.000Z'),
      transcriptEvent('AVAILABLE', '2026-07-10T10:02:00.000Z'),
    ],
  ])('keeps fatal captures with recovered media partial regardless of ordering', (...events) => {
    const result = events.reduce(reduceCaptureProviderEvent, createCaptureAggregateState());
    expect(result).toMatchObject({ fatalObserved: true, sessionStatus: 'PARTIAL' });
  });

  it.each(['AVAILABLE', 'FAILED', 'DELETED'] as const)(
    'does not regress terminal artifact state %s to processing',
    (terminalStatus) => {
      const terminal = reduceCaptureProviderEvent(
        createCaptureAggregateState(),
        transcriptEvent(terminalStatus, '2026-07-10T10:00:00.000Z'),
      );
      const regressed = reduceCaptureProviderEvent(
        terminal,
        transcriptEvent('PROCESSING', '2026-07-10T10:01:00.000Z'),
      );
      expect(regressed).toBe(terminal);
      expect(regressed.artifacts['TRANSCRIPT:transcript-1']?.status).toBe(terminalStatus);
    },
  );

  it('does not let unknown events mutate state', () => {
    const initial = createCaptureAggregateState();
    const next = reduceCaptureProviderEvent(initial, {
      id: 'future-event',
      provider: 'recall',
      providerAttemptId: 'bot-1',
      kind: 'UNKNOWN',
      occurredAt: '2026-07-10T10:00:00.000Z',
      rawCode: 'future.event',
    });
    expect(next).toBe(initial);
  });

  it.each(['CANCEL_REQUESTED', 'CANCELLED'] as const)(
    'keeps %s dominant across every late attempt state while retaining audit progression',
    (sessionStatus) => {
      const events = (['JOINING', 'RECORDING', 'DONE', 'FAILED'] as const).map((status, index) =>
        attemptEvent(status, `2026-07-10T10:0${index}:00.000Z`),
      );
      let state: CaptureAggregateState = {
        ...createCaptureAggregateState(),
        sessionStatus,
      };
      for (const event of events) {
        state = reduceCaptureProviderEvent(state, event);
        expect(state.sessionStatus).toBe(sessionStatus);
        expect(state.lastAttemptEventAt).toBe(event.occurredAt);
        expect(state.rawAttemptCode).toBe(event.rawCode);
      }
      expect(state).toMatchObject({
        attemptStatus: 'DONE',
        rawAttemptCode: 'failed',
        fatalObserved: true,
      });
    },
  );

  it.each(['CANCEL_REQUESTED', 'CANCELLED'] as const)(
    'keeps %s dominant across late transcript and recording artifacts without false completeness',
    (sessionStatus) => {
      const events = [
        transcriptEvent('PROCESSING', '2026-07-10T10:00:00.000Z'),
        transcriptEvent('AVAILABLE', '2026-07-10T10:01:00.000Z'),
        recordingEvent('AVAILABLE', '2026-07-10T10:02:00.000Z'),
        recordingEvent('FAILED', '2026-07-10T10:03:00.000Z'),
      ];
      const state = events.reduce(reduceCaptureProviderEvent, {
        ...createCaptureAggregateState(['TRANSCRIPT']),
        sessionStatus,
        fatalObserved: true,
      });

      expect(state.sessionStatus).toBe(sessionStatus);
      expect(state.fatalObserved).toBe(true);
      expect(state.artifacts['TRANSCRIPT:transcript-1']?.status).toBe('AVAILABLE');
      expect(state.artifacts['VIDEO_MIXED:recording-1']?.status).toBe('AVAILABLE');
    },
  );
});
