import type { MeetingCaptureProvider } from '../provider/meeting-capture-provider';
import { RecallProviderError } from '../provider/recall/recall-http-adapter';
import { FakeMeetingCaptureProvider } from '../provider/fake/fake-meeting-capture-provider';
import { CaptureSchedulerService } from './capture-scheduler.service';
import type {
  CaptureAuthorization,
  CaptureAuthorizationResolver,
  CaptureCalendarEvent,
  CaptureDispatchClaim,
  CaptureSchedulerConfig,
  CaptureSchedulerStore,
} from './capture-scheduler.types';

const now = new Date('2026-07-10T10:00:00.000Z');
const config: CaptureSchedulerConfig = {
  enabled: true,
  scheduledMinimumLeadSeconds: 600,
  dispatchWindowSeconds: 900,
};
const botFence = { authorityId: 'authority-1', occurrenceId: 'occurrence-1', generation: 1 };
const auth: CaptureAuthorization = {
  policyId: 'policy',
  policyScope: 'USER',
  policyVersion: 1,
  consentReceiptId: 'consent',
  policyMode: 'HOSTED_ONLY',
  provider: 'fake',
  botDisplayName: 'Collabute Notetaker',
  captureVideo: false,
  retentionHours: 24,
  joinLeadSeconds: 0,
  consentVersion: 'v1',
  consentDisclosureSha256: 'a'.repeat(64),
  consentOccurredAt: '2026-07-09T10:00:00.000Z',
  coreEntitled: true,
};
const event = (id = 'event-1', start = '2026-07-10T11:00:00.000Z'): CaptureCalendarEvent => ({
  id,
  organizationId: 'org',
  userId: 'user',
  externalEventId: id,
  startTime: new Date(start),
  endTime: new Date(new Date(start).getTime() + 60 * 60 * 1000),
  meetingUrl: 'https://meet.google.com/abc-defg-hij',
  meetingPlatform: 'GOOGLE_MEET',
  organizerIsSelf: true,
  selfResponseStatus: 'accepted',
  eventStatus: 'confirmed',
  isDismissed: false,
  materialChangeVersion: 1,
});

function claim(overrides: Partial<CaptureDispatchClaim> = {}): CaptureDispatchClaim {
  return {
    sessionId: 'session',
    attemptId: 'attempt',
    attemptNumber: 1,
    attemptIdempotencyKey: 'attempt-key',
    organizationId: 'org',
    calendarEventId: 'event',
    userId: 'user',
    meetingUrl: 'https://meet.google.com/abc-defg-hij',
    platform: 'GOOGLE_MEET',
    scheduledJoinAt: new Date('2026-07-10T11:00:00.000Z'),
    eventStartTime: new Date('2026-07-10T11:00:00.000Z'),
    eventEndTime: new Date('2026-07-10T12:00:00.000Z'),
    materialChangeVersion: 1,
    sessionVersion: 1,
    provider: 'fake',
    botDisplayName: 'Collabute Notetaker',
    captureVideo: false,
    retentionHours: 24,
    policyId: 'policy',
    policyScope: 'USER',
    policyVersion: 1,
    consentReceiptId: 'consent',
    policyMode: 'HOSTED_ONLY',
    consentVersion: 'v1',
    consentDisclosureSha256: 'a'.repeat(64),
    consentOccurredAt: '2026-07-09T10:00:00.000Z',
    ...overrides,
  };
}

function storeMock(): jest.Mocked<CaptureSchedulerStore> {
  return {
    planSession: jest.fn().mockResolvedValue({ sessionId: 'session', action: 'created' }),
    cancelForCalendarEvent: jest.fn().mockResolvedValue({ active: false }),
    cancelForSession: jest.fn().mockResolvedValue({ active: false }),
    confirmProviderCancellation: jest.fn().mockResolvedValue(undefined),
    claimDueSession: jest.fn().mockResolvedValue(claim()),
    prepareRetry: jest.fn().mockResolvedValue(null),
    completeDispatch: jest.fn().mockResolvedValue(true),
    releaseStaleDispatch: jest.fn().mockResolvedValue(undefined),
    markDispatchAmbiguous: jest.fn().mockResolvedValue(undefined),
    markDispatchFailed: jest.fn().mockResolvedValue(undefined),
    listDueSessions: jest.fn().mockResolvedValue([]),
    listActiveAttempts: jest.fn().mockResolvedValue([]),
    listRecentUnresolved: jest.fn().mockResolvedValue([]),
    listStuckArtifacts: jest.fn().mockResolvedValue([]),
    applyProviderSnapshot: jest.fn().mockResolvedValue({ accepted: true, compensation: null }),
    resolveUnknownCreate: jest.fn().mockResolvedValue('stale'),
    recordProviderMediaDeleted: jest.fn().mockResolvedValue(undefined),
  };
}

describe('CaptureSchedulerService', () => {
  const resolver: CaptureAuthorizationResolver = { resolve: jest.fn().mockResolvedValue(auth) };
  const calendarAutomation = () => ({
    reserveCalendar: jest.fn().mockResolvedValue({ commandId: 'command-1' }),
  });

  it('reserves a fenced BOT command after planning an automatic calendar capture', async () => {
    const store = storeMock();
    const automation = {
      reserveCalendar: jest.fn().mockResolvedValue({ commandId: 'command-1' }),
    };
    const service = new CaptureSchedulerService(
      store,
      resolver,
      new Map(),
      config,
      () => now,
      automation,
    );

    await expect(service.onCalendarEventChanged(event())).resolves.toEqual({
      status: 'planned',
      sessionId: 'session',
      action: 'created',
    });

    expect(automation.reserveCalendar).toHaveBeenCalledWith({
      organizationId: 'org',
      userId: 'user',
      sessionId: 'session',
      calendarEventId: 'event-1',
      materialChangeVersion: 1,
    });
  });

  it('is inert when the feature flag is off', async () => {
    const store = storeMock();
    const service = new CaptureSchedulerService(
      store,
      resolver,
      new Map(),
      { ...config, enabled: false },
      () => now,
    );
    await expect(service.onCalendarEventChanged(event())).resolves.toEqual({ status: 'disabled' });
    await expect(service.dispatchSession('session')).resolves.toBe(false);
    expect(store.planSession).not.toHaveBeenCalled();
  });

  it('passes duplicate notifications and recurring instances through durable event identity', async () => {
    const store = storeMock();
    store.planSession
      .mockResolvedValueOnce({ sessionId: 'one', action: 'created' })
      .mockResolvedValueOnce({ sessionId: 'one', action: 'unchanged' })
      .mockResolvedValueOnce({ sessionId: 'two', action: 'created' });
    const service = new CaptureSchedulerService(
      store,
      resolver,
      new Map(),
      config,
      () => now,
      calendarAutomation(),
    );
    await service.onCalendarEventChanged(event('occurrence-1'));
    await service.onCalendarEventChanged(event('occurrence-1'));
    await service.onCalendarEventChanged(event('occurrence-2'));
    expect(store.planSession.mock.calls.map(([input]) => input.calendarEventId)).toEqual([
      'occurrence-1',
      'occurrence-1',
      'occurrence-2',
    ]);
  });

  it('creates only once when concurrent workers share a durable claim', async () => {
    const store = storeMock();
    store.claimDueSession.mockResolvedValueOnce(claim()).mockResolvedValueOnce(null);
    const provider = new FakeMeetingCaptureProvider();
    const create = jest.spyOn(provider, 'createScheduled');
    const service = new CaptureSchedulerService(
      store,
      resolver,
      new Map([['fake', provider]]),
      config,
      () => now,
    );
    await Promise.all([
      service.dispatchSession('session', botFence),
      service.dispatchSession('session', botFence),
    ]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(store.completeDispatch).toHaveBeenCalledTimes(1);
  });

  it('compensates a stale late create instead of resurrecting the session', async () => {
    const store = storeMock();
    store.completeDispatch.mockResolvedValue(false);
    const provider = new FakeMeetingCaptureProvider();
    const cancel = jest.spyOn(provider, 'cancelScheduled');
    const create = jest.spyOn(provider, 'createScheduled');
    const service = new CaptureSchedulerService(
      store,
      resolver,
      new Map([['fake', provider]]),
      config,
      () => now,
    );

    await expect(service.dispatchSession('session', botFence)).resolves.toBe(false);
    expect(create).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(expect.any(String), 'stale-create:attempt');
    expect(store.releaseStaleDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId: 'attempt', organizationId: 'org' }),
      now,
    );
  });

  it('does not let manual retry or rejoin bypass a lookup-only reservation', async () => {
    const store = storeMock();
    store.prepareRetry.mockResolvedValue(null);
    const provider = new FakeMeetingCaptureProvider();
    const create = jest.spyOn(provider, 'createAdHoc');
    const service = new CaptureSchedulerService(
      store,
      resolver,
      new Map([['fake', provider]]),
      config,
      () => now,
    );

    await expect(service.retrySession('org', 'session')).resolves.toBe(false);
    await expect(service.retrySession('org', 'session', true)).resolves.toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(store.claimDueSession).not.toHaveBeenCalled();
  });

  it('delegates ad-hoc 507 handling to the provider without starting another retry series', async () => {
    const store = storeMock();
    store.claimDueSession.mockResolvedValue(
      claim({ scheduledJoinAt: new Date('2026-07-10T10:09:59.000Z') }),
    );
    const provider = new FakeMeetingCaptureProvider();
    const adHoc = jest
      .spyOn(provider, 'createAdHoc')
      .mockRejectedValue(new RecallProviderError('capacity', 'create-ad-hoc', 507, false));
    const service = new CaptureSchedulerService(
      store,
      resolver,
      new Map([['fake', provider]]),
      config,
      () => now,
    );
    await expect(service.dispatchSession('session', botFence)).resolves.toBe(false);
    expect(adHoc).toHaveBeenCalledTimes(1);
    expect(store.markDispatchFailed).toHaveBeenCalledWith(
      expect.objectContaining({ attemptId: 'attempt' }),
      'provider_507',
      now,
    );
    expect(store.markDispatchAmbiguous).not.toHaveBeenCalled();
  });

  it('uses provider scheduling exactly at the ten minute boundary', async () => {
    const store = storeMock();
    store.claimDueSession.mockResolvedValue(
      claim({ scheduledJoinAt: new Date('2026-07-10T10:10:00.000Z') }),
    );
    const provider = new FakeMeetingCaptureProvider();
    const scheduled = jest.spyOn(provider, 'createScheduled');
    const adHoc = jest.spyOn(provider, 'createAdHoc');
    const service = new CaptureSchedulerService(
      store,
      resolver,
      new Map([['fake', provider]]),
      config,
      () => now,
    );
    await service.dispatchSession('session', botFence);
    expect(scheduled).toHaveBeenCalledTimes(1);
    expect(adHoc).not.toHaveBeenCalled();
  });

  it('does not blindly retry an ambiguous create outcome', async () => {
    const store = storeMock();
    const provider = new FakeMeetingCaptureProvider();
    jest
      .spyOn(provider, 'createScheduled')
      .mockRejectedValue(new RecallProviderError('timeout', 'create-scheduled', undefined, true));
    const service = new CaptureSchedulerService(
      store,
      resolver,
      new Map([['fake', provider]]),
      config,
      () => now,
    );
    await expect(service.dispatchSession('session', botFence)).resolves.toBe(false);
    expect(store.markDispatchAmbiguous).toHaveBeenCalledTimes(1);
    expect(store.markDispatchFailed).not.toHaveBeenCalled();
  });

  it.each([502, 503, 504])(
    'records an ad-hoc %s create as ambiguous after one provider call',
    async (status) => {
      const store = storeMock();
      store.claimDueSession.mockResolvedValue(
        claim({ scheduledJoinAt: new Date('2026-07-10T10:09:59.000Z') }),
      );
      const provider = new FakeMeetingCaptureProvider();
      const adHoc = jest
        .spyOn(provider, 'createAdHoc')
        .mockRejectedValue(new RecallProviderError('unknown', 'create-ad-hoc', status, true));
      const service = new CaptureSchedulerService(
        store,
        resolver,
        new Map([['fake', provider]]),
        config,
        () => now,
      );

      await expect(service.dispatchSession('session', botFence)).resolves.toBe(false);
      expect(adHoc).toHaveBeenCalledTimes(1);
      expect(store.markDispatchAmbiguous).toHaveBeenCalledTimes(1);
      expect(store.markDispatchFailed).not.toHaveBeenCalled();
    },
  );

  it('replaces a rescheduled provider bot and removes an active bot on a cancellation race', async () => {
    const store = storeMock();
    store.planSession.mockResolvedValue({
      sessionId: 'session',
      action: 'rescheduled',
      replacedProviderAttemptId: 'old-bot',
      replacedAttemptWasActive: false,
      replacementPending: true,
    });
    store.cancelForCalendarEvent.mockResolvedValue({
      sessionId: 'session',
      providerAttemptId: 'joining-bot',
      active: true,
    });
    const provider = new FakeMeetingCaptureProvider() as MeetingCaptureProvider;
    provider.cancelScheduled = jest.fn().mockResolvedValue(undefined);
    provider.removeFromCall = jest.fn().mockResolvedValue(undefined);
    const service = new CaptureSchedulerService(
      store,
      resolver,
      new Map([['recall', provider]]),
      config,
      () => now,
      calendarAutomation(),
    );
    await service.onCalendarEventChanged(event());
    await service.cancelCalendarEvent('org', 'event-1', 1);
    expect(provider.cancelScheduled).toHaveBeenCalledWith('old-bot', 'cancel:old-bot');
    expect(provider.removeFromCall).toHaveBeenCalledWith('joining-bot', 'cancel:joining-bot');
    expect(store.confirmProviderCancellation).toHaveBeenCalledWith('session', false, now);
  });

  it('never lets a periodic or direct unfenced scheduler call create a BOT', async () => {
    const store = storeMock();
    store.listDueSessions.mockResolvedValue(['session']);
    const provider = new FakeMeetingCaptureProvider();
    const create = jest.spyOn(provider, 'createScheduled');
    const service = new CaptureSchedulerService(
      store,
      resolver,
      new Map([['fake', provider]]),
      config,
      () => now,
    );

    await expect(service.dispatchSession('session')).resolves.toBe(false);
    await expect(service.dispatchDue()).resolves.toBe(0);

    expect(store.claimDueSession).not.toHaveBeenCalled();
    expect(store.listDueSessions).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});
