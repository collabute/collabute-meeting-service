import { createHash } from 'node:crypto';
import type { CapturePlatform } from '../contracts/capture.types';
import { assertSupportedMeetingUrl } from '../contracts/meeting-url';
import type {
  CaptureAuthorization,
  CaptureCalendarEvent,
  CaptureSchedulerConfig,
} from './capture-scheduler.types';

const DECLINED_RESPONSES = new Set(['declined', 'cancelled', 'canceled']);
const CANCELLED_STATUSES = new Set(['cancelled', 'canceled', 'deleted']);

export interface EligibleCapture {
  canonicalMeetingUrl: string;
  platform: CapturePlatform;
  scheduledJoinAt: Date;
}

export function canonicalizeMeetingUrl(value: string, platform: CapturePlatform): string {
  const url = assertSupportedMeetingUrl(value.trim(), platform);
  url.hash = '';
  url.hostname = url.hostname.toLowerCase();

  if (platform === 'GOOGLE_MEET') {
    if (!/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(url.pathname)) {
      throw new Error('Google Meet URL must contain a canonical meeting code');
    }
    url.pathname = `/${url.pathname.split('/').filter(Boolean)[0].toLowerCase()}`;
    url.search = '';
  } else {
    const path = url.pathname.replace(/\/$/, '');
    if (!/^\/(?:j\/\d{6,15}|wc\/join\/\d{6,15}|my\/[a-z0-9._-]+)$/i.test(path)) {
      throw new Error('Zoom URL must be a direct join URL');
    }
    url.pathname = path;
    const password = url.searchParams.get('pwd');
    url.search = '';
    if (password) url.searchParams.set('pwd', password);
  }
  return url.toString();
}

export function evaluateCalendarCapture(
  event: CaptureCalendarEvent,
  authorization: CaptureAuthorization | null,
  config: CaptureSchedulerConfig,
  now: Date,
): { eligible?: EligibleCapture; reason?: string } {
  if (!config.enabled) return { reason: 'feature_disabled' };
  if (!authorization || !authorization.coreEntitled) return { reason: 'authorization_missing' };
  if (!authorization.consentReceiptId || !authorization.consentVersion) {
    return { reason: 'active_consent_missing' };
  }
  if (!['HOSTED_ONLY', 'ALL_ELIGIBLE'].includes(authorization.policyMode)) {
    return { reason: 'automatic_policy_disabled' };
  }
  if (authorization.policyMode === 'HOSTED_ONLY' && !event.organizerIsSelf) {
    return { reason: 'organizer_is_not_self' };
  }
  if (event.isDismissed) return { reason: 'event_dismissed' };
  if (CANCELLED_STATUSES.has(event.eventStatus?.toLowerCase() ?? '')) {
    return { reason: 'event_cancelled' };
  }
  if (DECLINED_RESPONSES.has(event.selfResponseStatus?.toLowerCase() ?? '')) {
    return { reason: 'attendance_declined' };
  }
  if (event.endTime.getTime() <= now.getTime()) return { reason: 'event_in_past' };
  if (!event.meetingUrl || !event.meetingPlatform) return { reason: 'meeting_url_missing' };

  try {
    return {
      eligible: {
        canonicalMeetingUrl: canonicalizeMeetingUrl(event.meetingUrl, event.meetingPlatform),
        platform: event.meetingPlatform,
        scheduledJoinAt: new Date(event.startTime.getTime() - authorization.joinLeadSeconds * 1000),
      },
    };
  } catch {
    return { reason: 'meeting_url_invalid' };
  }
}

export function calendarCaptureIdempotencyKey(event: CaptureCalendarEvent): string {
  return createHash('sha256')
    .update(
      [event.organizationId, event.userId, event.id, String(event.materialChangeVersion)].join(':'),
    )
    .digest('hex');
}
