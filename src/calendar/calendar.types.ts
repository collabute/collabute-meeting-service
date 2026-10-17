import { z } from 'zod';
import type { CalendarProvider } from '../database';

/**
 * Calendar module types
 */

// API Query/Input schemas
export const CalendarEventsQuerySchema = z.object({
  hoursAhead: z.coerce.number().min(1).max(168).default(24), // 1 hour to 7 days
});

export type CalendarEventsQueryInput = z.infer<typeof CalendarEventsQuerySchema>;

export const PreparePrepReportSchema = z.object({
  regenerate: z.boolean().default(false),
});

export type PreparePrepReportInput = z.infer<typeof PreparePrepReportSchema>;

export const AnswerPrepQuestionSchema = z.object({
  answer: z.string().trim().min(1).max(2_000),
});

export type AnswerPrepQuestionInput = z.infer<typeof AnswerPrepQuestionSchema>;

export interface CalendarAttendeeProfile {
  email: string;
  displayName: string | null;
  avatarUrl: string | null;
}

export interface CalendarEventBookingDto {
  provider: 'calendly' | 'calcom';
  bookingId: string;
  eventTypeName: string | null;
  status: string;
  invitees: Array<{ name: string | null; email: string; timezone: string | null }>;
  formAnswers: Array<{ question: string; answer: string }>;
  rescheduleUrl: string | null;
  cancelUrl: string | null;
}

// API Response types
export interface CalendarEventResponse {
  id: string;
  provider: CalendarProvider;
  title: string;
  description: string | null;
  startTime: string;
  endTime: string;
  meetingUrl: string | null;
  sourceUrl?: string | null;
  location: string | null;
  attendees: string[] | null;
  attendeeProfiles?: CalendarAttendeeProfile[] | null;
  isDismissed: boolean;
  prep: { mode: 'question' | 'report' } | null;
  booking?: CalendarEventBookingDto;
}

export interface CalendarEventsResponse {
  events: CalendarEventResponse[];
  freshness?: CalendarFreshnessStatus;
}

export interface DismissEventResponse {
  success: boolean;
}

export interface SyncCalendarResponse {
  success: boolean;
  synced: number;
  created: number;
  updated: number;
  deleted: number;
  errors: string[];
  freshness?: CalendarFreshnessStatus;
}

export interface CalendarFreshnessStatus {
  lastSyncAt: string | null;
  lastWebhookAt: string | null;
  watchExpiresAt: string | null;
  watchStatus: string | null;
  ensuredFreshAt: string | null;
}

export interface CalendarWatchSyncStartedPayload {
  userId: string;
  reason: 'webhook' | 'manual' | 'freshness' | 'connect' | 'renewal';
  startedAt: string;
}

export interface CalendarWatchSyncCompletedPayload {
  userId: string;
  reason: 'webhook' | 'manual' | 'freshness' | 'connect' | 'renewal';
  startedAt: string;
  completedAt: string;
  created: number;
  updated: number;
  deleted: number;
  skipped?: number;
}

// Google Calendar API types
export interface GoogleCalendarEvent {
  id: string;
  summary: string;
  description?: string;
  start: {
    dateTime?: string;
    date?: string;
    timeZone?: string;
  };
  end: {
    dateTime?: string;
    date?: string;
    timeZone?: string;
  };
  attendees?: Array<{
    email: string;
    displayName?: string;
    responseStatus?: string;
    self?: boolean;
  }>;
  hangoutLink?: string;
  conferenceData?: {
    entryPoints?: Array<{
      entryPointType: string;
      uri: string;
    }>;
  };
  location?: string;
  status: string;
  htmlLink?: string;
}

export interface MicrosoftGraphEvent {
  id: string;
  subject?: string | null;
  bodyPreview?: string | null;
  body?: {
    contentType?: string;
    content?: string;
  };
  start?: {
    dateTime?: string;
    timeZone?: string;
  };
  end?: {
    dateTime?: string;
    timeZone?: string;
  };
  attendees?: Array<{
    emailAddress?: {
      address?: string;
      name?: string;
    };
  }>;
  isCancelled?: boolean;
  location?: {
    displayName?: string | null;
  };
  onlineMeeting?: {
    joinUrl?: string | null;
  } | null;
  webLink?: string | null;
}

export interface MicrosoftGraphDeltaResponse {
  value: MicrosoftGraphEvent[];
  '@odata.nextLink'?: string;
  '@odata.deltaLink'?: string;
}

export interface GoogleCalendarListResponse {
  kind: string;
  etag: string;
  summary: string;
  updated: string;
  timeZone: string;
  accessRole: string;
  nextSyncToken?: string;
  nextPageToken?: string;
  items: GoogleCalendarEvent[];
}

export interface CalendarEventReminder {
  eventId: string;
  title: string;
  startTime: string;
  endTime: string;
  meetingUrl: string | null;
  minutesUntil: number;
  reminderType: '10min' | '1min';
}

export interface SyncResult {
  synced: number;
  created: number;
  updated: number;
  deleted: number;
  errors: string[];
  freshness?: CalendarFreshnessStatus;
}

export interface EnsureCalendarFreshOptions {
  maxStalenessMs: number;
  reason: string;
  renewWatch?: boolean;
}

export interface GoogleCalendarWebhookHeaders {
  channelId?: string;
  resourceId?: string;
  resourceUri?: string;
  channelToken?: string;
  resourceState?: string;
  messageNumber?: string;
}

export interface MicrosoftCalendarWebhookPayload {
  validationToken?: string;
  value?: Array<{
    subscriptionId?: string;
    clientState?: string;
    changeType?: string;
    resource?: string;
  }>;
}

export interface CreateCalendarEventPayload {
  provider?: CalendarProvider;
  title: string;
  startTime: string;
  endTime: string;
  attendees?: string[];
  description?: string;
  location?: string;
}

export interface UpdateCalendarEventPayload {
  provider?: CalendarProvider;
  title?: string;
  startTime?: string;
  endTime?: string;
  attendees?: string[];
  description?: string;
  location?: string;
}
