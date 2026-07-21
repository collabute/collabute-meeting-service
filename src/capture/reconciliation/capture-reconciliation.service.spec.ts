import type { CaptureAttemptSnapshot } from '../contracts/capture.types';
import { FakeMeetingCaptureProvider } from '../provider/fake/fake-meeting-capture-provider';
import { CaptureReconciliationService } from './capture-reconciliation.service';
import type {
  CaptureAttemptLookup,
  CaptureReconcileAttempt,
  CaptureSchedulerConfig,
  CaptureSchedulerStore,
} from '../scheduler/capture-scheduler.types';

const now = new Date('2026-07-10T10:00:00.000Z');
const config: CaptureSchedulerConfig = {
  enabled: true,
  scheduledMinimumLeadSeconds: 600,
  dispatchWindowSeconds: 900,
};
const attempt: CaptureReconcileAttempt = {
  sessionId: 'session',
  organizationId: 'org',
  attemptId: 'local-attempt',
  attemptStatus: 'RECORDING',
  providerAttemptId: 'provider-attempt',
  localCaptureId: 'local-attempt',
  status: 'ACTIVE',
  sessionVersion: 1,
  materialChangeVersion: 1,
  reservationMaterialChangeVersion: 1,
  fatalObserved: false,
  lastAttemptEventAt: null,
  compensationPending: null,
  retentionHours: 24,
  endedAt: null,
};
const snapshot = (providerAttemptId = 'provider-attempt'): CaptureAttemptSnapshot => ({
  provider: 'fake',
  providerAttemptId,
  status: 'RECORDING',
  rawCode: 'in_call_recording',
  rawSubCode: 'vendor_new_subcode',
  occurredAt: now.toISOString(),
  metadata: { local_capture_id: 'local-attempt' },
  artifacts: [],
});

function storeMock(): jest.Mocked<CaptureSchedulerStore> {
  return {
    planSession: jest.fn(),
    cancelForCalendarEvent: jest.fn(),
    cancelForSession: jest.fn(),
    confirmProviderCancellation: jest.fn(),
    claimDueSession: jest.fn(),
    prepareRetry: jest.fn(),
    completeDispatch: jest.fn(),
    releaseStaleDispatch: jest.fn(),
    markDispatchAmbiguous: jest.fn(),
    markDispatchFailed: jest.fn(),
    listDueSessions: jest.fn(),
    listActiveAttempts: jest.fn().mockResolvedValue([attempt]),
    listRecentUnresolved: jest.fn().mockResolvedValue([]),
    listStuckArtifacts: jest.fn().mockResolvedValue([]),
    applyProviderSnapshot: jest.fn().mockResolvedValue({ accepted: true, compensation: null }),
    resolveUnknownCreate: jest.fn().mockResolvedValue('stale'),
    recordProviderMediaDeleted: jest.fn().mockResolvedValue(undefined),
  };
}

describe('CaptureReconciliationService', () => {
  it('heals a missed webhook from provider truth and preserves raw status codes', async () => {
    const store = storeMock();
    const provider = new FakeMeetingCaptureProvider();
    provider.getAttempt = jest.fn().mockResolvedValue(snapshot());
    provider.getArtifacts = jest.fn().mockResolvedValue([]);
    const service = new CaptureReconciliationService(
      store,
      new Map([
        ['recall', provider],
        ['fake', provider],
      ]),
      config,
      undefined,
      () => now,
    );
    await expect(service.reconcileActive()).resolves.toBe(1);
    expect(store.applyProviderSnapshot).toHaveBeenCalledWith(
      attempt,
      expect.objectContaining({ rawCode: 'in_call_recording', rawSubCode: 'vendor_new_subcode' }),
      [],
      now,
    );
  });

  it('resolves an ambiguous create only by local capture metadata', async () => {
    const unresolved = {
      ...attempt,
      providerAttemptId: null,
      attemptStatus: 'UNKNOWN' as const,
      status: 'DISPATCHING' as const,
    };
    const store = storeMock();
    store.listRecentUnresolved.mockResolvedValue([unresolved]);
    const provider = new FakeMeetingCaptureProvider();
    provider.getArtifacts = jest.fn().mockResolvedValue([]);
    const lookup: CaptureAttemptLookup = {
      findByLocalCaptureId: jest.fn().mockResolvedValue({
        kind: 'found',
        localCaptureId: 'local-attempt',
        attempt: snapshot('found-provider-attempt'),
      }),
    };
    const service = new CaptureReconciliationService(
      store,
      new Map([['fake', provider]]),
      config,
      lookup,
      () => now,
    );
    await expect(service.reconcileSevenDayWindow()).resolves.toBe(1);
    expect(lookup.findByLocalCaptureId).toHaveBeenCalledWith('local-attempt');
    expect(store.applyProviderSnapshot).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['not_found', { kind: 'not_found' as const, localCaptureId: 'local-attempt' }],
    [
      'ambiguous',
      {
        kind: 'ambiguous' as const,
        localCaptureId: 'local-attempt',
        providerAttemptIds: ['bot-1', 'bot-2'],
      },
    ],
    [
      'provider_failure',
      {
        kind: 'provider_failure' as const,
        localCaptureId: 'local-attempt',
        operation: 'lookup-by-local-capture-id',
        status: 503,
        retryable: true,
      },
    ],
  ])('persists the typed %s lookup outcome without provider create', async (_kind, outcome) => {
    const unresolved = {
      ...attempt,
      providerAttemptId: null,
      attemptStatus: 'UNKNOWN' as const,
      status: 'DISPATCHING' as const,
    };
    const store = storeMock();
    store.listRecentUnresolved.mockResolvedValue([unresolved]);
    const lookup: CaptureAttemptLookup = {
      findByLocalCaptureId: jest.fn().mockResolvedValue(outcome),
    };
    const service = new CaptureReconciliationService(store, new Map(), config, lookup, () => now);

    await expect(service.reconcileSevenDayWindow()).resolves.toBe(0);
    expect(store.resolveUnknownCreate).toHaveBeenCalledWith(unresolved, outcome, now);
    expect(store.applyProviderSnapshot).not.toHaveBeenCalled();
  });

  it('cancels a lookup-resolved bot before releasing a changed calendar reservation', async () => {
    const unresolved = {
      ...attempt,
      providerAttemptId: null,
      attemptStatus: 'UNKNOWN' as const,
      status: 'DISPATCHING' as const,
      materialChangeVersion: 2,
      reservationMaterialChangeVersion: 1,
    };
    const store = storeMock();
    store.listRecentUnresolved.mockResolvedValue([unresolved]);
    store.applyProviderSnapshot.mockResolvedValue({
      accepted: true,
      compensation: 'replacement',
    });
    const provider = new FakeMeetingCaptureProvider();
    provider.getArtifacts = jest.fn().mockResolvedValue([]);
    provider.removeFromCall = jest.fn().mockResolvedValue(undefined);
    const found = snapshot('stale-provider-attempt');
    const lookup: CaptureAttemptLookup = {
      findByLocalCaptureId: jest.fn().mockResolvedValue({
        kind: 'found',
        localCaptureId: 'local-attempt',
        attempt: found,
      }),
    };
    const service = new CaptureReconciliationService(
      store,
      new Map([['fake', provider]]),
      config,
      lookup,
      () => now,
    );

    await expect(service.reconcileSevenDayWindow()).resolves.toBe(1);
    expect(store.applyProviderSnapshot).toHaveBeenCalledWith(unresolved, found, [], now, true);
    expect(provider.removeFromCall).toHaveBeenCalledWith(
      'stale-provider-attempt',
      'stale-lookup:local-attempt',
    );
    expect(store.confirmProviderCancellation).toHaveBeenCalledWith('session', true, now, {
      attemptId: 'local-attempt',
      providerAttemptId: 'stale-provider-attempt',
    });
  });

  it('retries failed compensation for a persisted stale bot without applying an active snapshot', async () => {
    const replacement = {
      ...attempt,
      status: 'CANCEL_REQUESTED' as const,
      materialChangeVersion: 2,
      reservationMaterialChangeVersion: 1,
      compensationPending: 'replacement' as const,
    };
    const store = storeMock();
    store.listActiveAttempts.mockResolvedValue([replacement]);
    const provider = new FakeMeetingCaptureProvider();
    provider.getAttempt = jest.fn().mockResolvedValue(snapshot());
    provider.removeFromCall = jest
      .fn()
      .mockRejectedValueOnce(new Error('provider unavailable'))
      .mockResolvedValueOnce(undefined);
    const service = new CaptureReconciliationService(
      store,
      new Map([
        ['recall', provider],
        ['fake', provider],
      ]),
      config,
      undefined,
      () => now,
    );

    await expect(service.reconcileActive()).resolves.toBe(0);
    expect(store.confirmProviderCancellation).not.toHaveBeenCalled();
    await expect(service.reconcileActive()).resolves.toBe(1);
    expect(provider.removeFromCall).toHaveBeenCalledTimes(2);
    expect(store.confirmProviderCancellation).toHaveBeenCalledWith('session', true, now, {
      attemptId: 'local-attempt',
      providerAttemptId: 'provider-attempt',
    });
    expect(store.applyProviderSnapshot).not.toHaveBeenCalled();
  });

  it('compensates a bot found after cancellation without reviving the session', async () => {
    const cancelled = {
      ...attempt,
      providerAttemptId: null,
      attemptStatus: 'UNKNOWN' as const,
      status: 'CANCELLED' as const,
    };
    const store = storeMock();
    store.listRecentUnresolved.mockResolvedValue([cancelled]);
    store.applyProviderSnapshot.mockResolvedValue({ accepted: true, compensation: 'cancel' });
    const provider = new FakeMeetingCaptureProvider();
    provider.getArtifacts = jest.fn().mockResolvedValue([]);
    provider.removeFromCall = jest.fn().mockResolvedValue(undefined);
    const found = snapshot('cancelled-race-bot');
    const lookup: CaptureAttemptLookup = {
      findByLocalCaptureId: jest.fn().mockResolvedValue({
        kind: 'found',
        localCaptureId: 'local-attempt',
        attempt: found,
      }),
    };
    const service = new CaptureReconciliationService(
      store,
      new Map([['fake', provider]]),
      config,
      lookup,
      () => now,
    );

    await expect(service.reconcileSevenDayWindow()).resolves.toBe(1);
    expect(provider.removeFromCall).toHaveBeenCalledWith(
      'cancelled-race-bot',
      'stale-lookup:local-attempt',
    );
    expect(store.confirmProviderCancellation).toHaveBeenCalledWith('session', false, now, {
      attemptId: 'local-attempt',
      providerAttemptId: 'cancelled-race-bot',
    });
  });

  it('does not count a known snapshot when the repository cancellation fence rejects it', async () => {
    const cancelling = { ...attempt, status: 'CANCEL_REQUESTED' as const };
    const store = storeMock();
    store.listActiveAttempts.mockResolvedValue([cancelling]);
    store.applyProviderSnapshot.mockResolvedValue({
      accepted: false,
      compensation: null,
    });
    const provider = new FakeMeetingCaptureProvider();
    provider.getAttempt = jest.fn().mockResolvedValue(snapshot());
    provider.getArtifacts = jest.fn().mockResolvedValue([]);
    const service = new CaptureReconciliationService(
      store,
      new Map([
        ['recall', provider],
        ['fake', provider],
      ]),
      config,
      undefined,
      () => now,
    );

    await expect(service.reconcileActive()).resolves.toBe(0);
    expect(store.applyProviderSnapshot).toHaveBeenCalledWith(cancelling, snapshot(), [], now);
  });

  it('recovers completed artifacts after a calendar cancellation race marked the attempt failed', async () => {
    const cancelling = {
      ...attempt,
      status: 'CANCEL_REQUESTED' as const,
      attemptStatus: 'FAILED' as const,
    };
    const recoveredSnapshot = { ...snapshot(), status: 'DONE' as const };
    const recoveredArtifacts = [
      {
        providerArtifactId: 'transcript-1',
        providerRecordingId: 'recording-1',
        type: 'TRANSCRIPT' as const,
        status: 'AVAILABLE' as const,
        rawCode: 'done',
        occurredAt: now.toISOString(),
      },
    ];
    const store = storeMock();
    store.listActiveAttempts.mockResolvedValue([cancelling]);
    store.applyProviderSnapshot.mockResolvedValue({ accepted: true, compensation: 'cancel' });
    const provider = new FakeMeetingCaptureProvider();
    provider.getAttempt = jest.fn().mockResolvedValue(recoveredSnapshot);
    provider.getArtifacts = jest.fn().mockResolvedValue(recoveredArtifacts);
    provider.cancelScheduled = jest.fn().mockResolvedValue(undefined);
    const service = new CaptureReconciliationService(
      store,
      new Map([
        ['recall', provider],
        ['fake', provider],
      ]),
      config,
      undefined,
      () => now,
    );

    await expect(service.reconcileActive()).resolves.toBe(1);
    expect(store.applyProviderSnapshot).toHaveBeenCalledWith(
      cancelling,
      recoveredSnapshot,
      recoveredArtifacts,
      now,
    );
    expect(store.confirmProviderCancellation).toHaveBeenCalledWith('session', false, now, {
      attemptId: 'local-attempt',
      providerAttemptId: 'provider-attempt',
    });
  });

  it.each(['DONE', 'FAILED'] as const)(
    'finishes %s compensation once so a cleared marker is not reselected',
    async (status) => {
      const pending = {
        ...attempt,
        attemptStatus: status,
        status: 'CANCELLED' as const,
        compensationPending: 'cancel' as const,
      };
      const store = storeMock();
      store.listActiveAttempts.mockResolvedValueOnce([pending]).mockResolvedValueOnce([]);
      const provider = new FakeMeetingCaptureProvider();
      provider.getAttempt = jest.fn().mockResolvedValue({ ...snapshot(), status });
      provider.cancelScheduled = jest.fn().mockResolvedValue(undefined);
      const service = new CaptureReconciliationService(
        store,
        new Map([
          ['recall', provider],
          ['fake', provider],
        ]),
        config,
        undefined,
        () => now,
      );

      await expect(service.reconcileActive()).resolves.toBe(1);
      await expect(service.reconcileActive()).resolves.toBe(0);
      expect(provider.cancelScheduled).toHaveBeenCalledTimes(1);
      expect(store.confirmProviderCancellation).toHaveBeenCalledWith('session', false, now, {
        attemptId: 'local-attempt',
        providerAttemptId: 'provider-attempt',
      });
    },
  );

  it('reconciles retention deletion idempotently after the retention window', async () => {
    const expired = {
      ...attempt,
      endedAt: new Date(now.getTime() - 25 * 60 * 60 * 1000),
    };
    const store = storeMock();
    store.listStuckArtifacts.mockResolvedValue([expired]);
    const provider = new FakeMeetingCaptureProvider();
    provider.getAttempt = jest.fn().mockResolvedValue(snapshot());
    provider.getArtifacts = jest.fn().mockResolvedValue([]);
    provider.deleteMedia = jest.fn().mockResolvedValue(undefined);
    const service = new CaptureReconciliationService(
      store,
      new Map([
        ['recall', provider],
        ['fake', provider],
      ]),
      config,
      undefined,
      () => now,
    );
    await expect(service.reconcileArtifactsAndDeletion()).resolves.toBe(1);
    expect(provider.deleteMedia).toHaveBeenCalledWith(
      'provider-attempt',
      'retention-delete:local-attempt',
    );
    expect(store.recordProviderMediaDeleted).toHaveBeenCalledWith(expired, now);
  });

  it('does no reconciliation work while capture is disabled', async () => {
    const store = storeMock();
    const service = new CaptureReconciliationService(
      store,
      new Map(),
      { ...config, enabled: false },
      undefined,
      () => now,
    );
    await expect(service.reconcileActive()).resolves.toBe(0);
    expect(store.listActiveAttempts).not.toHaveBeenCalled();
  });
});
