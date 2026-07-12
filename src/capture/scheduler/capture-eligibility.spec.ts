import { canonicalizeMeetingUrl, evaluateCalendarCapture } from './capture-eligibility';
import type {
  CaptureAuthorization,
  CaptureCalendarEvent,
  CaptureSchedulerConfig,
} from './capture-scheduler.types';

const now = new Date('2026-07-10T10:00:00.000Z');
const config: CaptureSchedulerConfig = {
  enabled: true,
  scheduledMinimumLeadSeconds: 600,
  dispatchWindowSeconds: 900,
};
const authorization: CaptureAuthorization = {
  policyId: 'policy-1',
  policyScope: 'USER',
  policyVersion: 1,
  consentReceiptId: 'consent-1',
  policyMode: 'HOSTED_ONLY',
  provider: 'recall',
  botDisplayName: 'Collabute Notetaker',
  captureVideo: false,
  retentionHours: 24,
  joinLeadSeconds: 0,
  consentVersion: 'v1',
  consentDisclosureSha256: 'a'.repeat(64),
  consentOccurredAt: '2026-07-09T10:00:00.000Z',
  coreEntitled: true,
};
const event: CaptureCalendarEvent = {
  id: 'event-1',
  organizationId: 'org-1',
  userId: 'user-1',
  externalEventId: 'external-1',
  startTime: new Date('2026-07-10T11:00:00.000Z'),
  endTime: new Date('2026-07-10T12:00:00.000Z'),
  meetingUrl: 'https://meet.google.com/ABC-defg-HIJ?authuser=1#fragment',
  meetingPlatform: 'GOOGLE_MEET',
  organizerIsSelf: true,
  selfResponseStatus: 'accepted',
  eventStatus: 'confirmed',
  isDismissed: false,
  materialChangeVersion: 1,
};

describe('capture calendar eligibility', () => {
  it('canonicalizes direct Google Meet and Zoom links', () => {
    expect(canonicalizeMeetingUrl(event.meetingUrl!, 'GOOGLE_MEET')).toBe(
      'https://meet.google.com/abc-defg-hij',
    );
    expect(
      canonicalizeMeetingUrl('https://acme.zoom.us/j/123456789?utm=x&pwd=secret#x', 'ZOOM'),
    ).toBe('https://acme.zoom.us/j/123456789?pwd=secret');
  });

  it.each([
    [{ organizerIsSelf: false }, 'organizer_is_not_self'],
    [{ selfResponseStatus: 'declined' }, 'attendance_declined'],
    [{ isDismissed: true }, 'event_dismissed'],
    [{ eventStatus: 'deleted' }, 'event_cancelled'],
    [{ meetingUrl: null }, 'meeting_url_missing'],
    [
      {
        startTime: new Date('2026-07-10T08:00:00.000Z'),
        endTime: new Date('2026-07-10T09:00:00.000Z'),
      },
      'event_in_past',
    ],
  ])('rejects an ineligible calendar event: %s', (change, reason) => {
    expect(evaluateCalendarCapture({ ...event, ...change }, authorization, config, now)).toEqual({
      reason,
    });
  });

  it('requires an active policy, consent, and core entitlement', () => {
    expect(evaluateCalendarCapture(event, null, config, now).reason).toBe('authorization_missing');
    expect(
      evaluateCalendarCapture(event, { ...authorization, coreEntitled: false }, config, now).reason,
    ).toBe('authorization_missing');
    expect(
      evaluateCalendarCapture(event, { ...authorization, consentReceiptId: '' }, config, now)
        .reason,
    ).toBe('active_consent_missing');
  });

  it('allows accepted non-host meetings only for ALL_ELIGIBLE policies', () => {
    const invitedEvent = { ...event, organizerIsSelf: false };

    expect(
      evaluateCalendarCapture(
        invitedEvent,
        { ...authorization, policyMode: 'ALL_ELIGIBLE' },
        config,
        now,
      ),
    ).toEqual({
      eligible: {
        canonicalMeetingUrl: 'https://meet.google.com/abc-defg-hij',
        platform: 'GOOGLE_MEET',
        scheduledJoinAt: event.startTime,
      },
    });
  });
});
