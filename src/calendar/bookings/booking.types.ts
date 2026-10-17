import type {
  BookingProvider,
  CalendarBookingAnswer,
  CalendarBookingInvitee,
} from '../../database';

export type BookingStatus = 'active' | 'cancelled' | 'pending' | 'rejected';

/** Provider-independent booking, ready to upsert into calendar_bookings. */
export interface NormalizedBooking {
  provider: BookingProvider;
  externalBookingId: string;
  externalEventTypeId: string | null;
  eventTypeName: string | null;
  title: string;
  status: BookingStatus;
  startTime: Date;
  endTime: Date;
  meetingUrl: string | null;
  location: string | null;
  invitees: CalendarBookingInvitee[];
  formAnswers: CalendarBookingAnswer[];
  cancelUrl: string | null;
  rescheduleUrl: string | null;
  cancelReason: string | null;
  /** externalBookingId of the booking this one replaced, when rescheduled. */
  rescheduledFromExternalId: string | null;
  /** Ids of the event the booking tool wrote to the host's calendar, best first. */
  externalCalendarEventIds: string[];
  /** Provider user ids of the hosts, used to keep only the connected user's bookings. */
  hostExternalUserIds: string[];
  providerUpdatedAt: Date | null;
}

export interface BookingWebhookRequest {
  provider: BookingProvider;
  connectionId: string;
  userId: string;
  organizationId: string | null;
  payload: unknown;
}

export class BookingTokenUnavailableError extends Error {
  constructor(
    readonly provider: BookingProvider,
    readonly reason: string,
    readonly retryable: boolean,
  ) {
    super(`${provider} access token unavailable: ${reason}`);
    this.name = 'BookingTokenUnavailableError';
  }
}
