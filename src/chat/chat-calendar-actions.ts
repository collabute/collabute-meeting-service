import { messageNeedsPosthog, isPosthogReconnectStatus } from './chat-disambiguation';
import type { UserContext } from './chat.types';
import {
  selectCalendarWriteTarget,
  caldavEditRefusal,
} from '../calendar/providers/caldav/caldav-write-target';
import { createNotConnectedResponse } from './chat-connections';
import { requestTimeZone, userTimeZoneOrUtc } from '../common/time-zone/request-time-zone';
import { createId } from '@paralleldrive/cuid2';
import {
  type PendingCreateCalendarEvent,
  PENDING_ACTION_KEY_PREFIX,
  PENDING_ACTION_TTL_SECONDS,
  type PendingCreateSchedule,
  type PendingUpdateCalendarEvent,
  type PendingDeleteCalendarEvent,
  type PendingBookingAction,
  type BookingActionKind,
} from './pending-action.types';
import type { ChatToolSessionContext } from './chat-service.types';
import {
  CALENDLY_PLAN_REQUIRED_MESSAGE,
  slotIsAvailable,
} from '../calendar/bookings/booking-actions.service';
import { z } from 'zod';
import type { ChatService } from './chat.service';

/**
 * Prepare steps for calendar, routine (schedule) and booking-link changes:
 * each validates the request and stores a pending action that confirmAction
 * runs. Split out of ChatService.
 */

export const RUNTIME_EMAIL_SCHEMA = z.string().trim().toLowerCase().max(254).email();

export async function executePrepareCreateCalendarEvent(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const [connectionStatus, caldavCalendars] = await Promise.all([
    svc.checkOutlookCalendarConnection(userContext.userId),
    svc.caldavWrites.listWritableCalendars(userContext.userId).catch((error: unknown) => {
      svc.logger.warn(`[Chat] CalDAV calendars unavailable: ${error}`);
      return [];
    }),
  ]);
  const selection = selectCalendarWriteTarget({
    requestedProvider: typeof args.provider === 'string' ? args.provider : null,
    calendarName: typeof args.calendarName === 'string' ? args.calendarName : null,
    outlookConnected: connectionStatus.isConnected,
    caldavCalendars,
  });
  if (!selection.ok) {
    if (selection.reason === 'not_connected') {
      return createNotConnectedResponse('calendar_event_preview', 'OUTLOOK');
    }
    return {
      type: 'calendar_event_preview',
      error: selection.message,
      ...(selection.calendars ? { calendars: selection.calendars } : {}),
    };
  }

  const title = String(args.title ?? '').trim();
  if (!title) {
    return {
      type: 'calendar_event_preview',
      error: 'Event title is required',
    };
  }

  const startTime = String(args.startTime ?? '').trim();
  const endTime = String(args.endTime ?? '').trim();
  if (!startTime || !endTime) {
    return {
      type: 'calendar_event_preview',
      error: 'Start time and end time are required',
    };
  }

  const startDate = new Date(startTime);
  const endDate = new Date(endTime);
  if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
    return {
      type: 'calendar_event_preview',
      error: 'Invalid start or end time format (use ISO 8601)',
    };
  }
  if (endDate <= startDate) {
    return {
      type: 'calendar_event_preview',
      error: 'End time must be after start time',
    };
  }

  const rawAttendees = args.attendees;
  const attendees = Array.isArray(rawAttendees)
    ? (rawAttendees as string[])
        .map((email) => RUNTIME_EMAIL_SCHEMA.safeParse(email))
        .filter((result): result is { success: true; data: string } => result.success)
        .map((result) => result.data)
    : undefined;

  const timeZone =
    typeof args.timeZone === 'string' && args.timeZone.trim()
      ? args.timeZone.trim()
      : requestTimeZone();
  const pendingId = createId();
  const payload: PendingCreateCalendarEvent['payload'] = {
    provider: selection.provider,
    title,
    startTime,
    endTime,
    attendees,
    description: (args.description as string) || undefined,
    location: (args.location as string) || undefined,
    ...(selection.provider === 'caldav'
      ? {
          calendarId: selection.calendar.id,
          calendarName: selection.calendar.name,
          timeZone: timeZone ?? selection.calendar.timezone ?? undefined,
        }
      : {}),
  };

  const pending: PendingCreateCalendarEvent = {
    action: 'create_calendar_event',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload,
  };

  if (svc.redis.isAvailable()) {
    await svc.redis.setJSON(
      `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
      pending,
      PENDING_ACTION_TTL_SECONDS,
    );
  }

  return {
    type: 'calendar_event_preview',
    action: 'create',
    provider: payload.provider,
    ...(payload.calendarName ? { calendarName: payload.calendarName } : {}),
    pendingId,
    event: {
      title: payload.title,
      startTime: payload.startTime,
      endTime: payload.endTime,
      attendees: payload.attendees,
      description: payload.description,
      location: payload.location,
      ...(payload.timeZone ? { timeZone: payload.timeZone } : {}),
    },
    requiresConfirmation: true,
  };
}

export async function executePrepareCreateSchedule(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
  sessionContext?: ChatToolSessionContext,
): Promise<Record<string, unknown>> {
  if (!svc.scheduleClient.isAvailable()) {
    return {
      type: 'schedule_preview',
      error: 'Schedule service is unavailable',
    };
  }

  const kind = args.kind === 'ONE_SHOT' || args.kind === 'RECURRING' ? args.kind : null;
  const name = String(args.name ?? '').trim();
  const prompt = String(args.prompt ?? '').trim();
  if (!kind || !name || !prompt) {
    return {
      type: 'schedule_preview',
      error: 'kind, name, and prompt are required',
    };
  }

  // Block schedule preview when the automation clearly needs PostHog but
  // the integration is missing / needs reconnect / has no project.
  if (messageNeedsPosthog(prompt) || messageNeedsPosthog(name)) {
    const status = await svc.mcpToolBridge
      .getPosthogStatus(userContext.organizationId)
      .catch(() => ({
        isConnected: false,
        status: 'disconnected',
        error: undefined as string | undefined,
        projectId: null as string | null,
      }));
    const needsReconnect = isPosthogReconnectStatus(status);
    if (!status.isConnected || needsReconnect) {
      return {
        type: 'connect_prompt',
        notConnected: true,
        integrationType: 'posthog',
        integrationName: 'PostHog',
        reason: needsReconnect ? 'reconnect_required' : 'not_connected',
        requiredAction: needsReconnect ? 'reconnect' : 'connect',
        scope: 'posthog:read',
        toolName: 'prepareCreateSchedule',
        message: needsReconnect
          ? "I can help with that, but PostHog needs to be reconnected before I can create this automation. Reconnect it and I'll continue."
          : "I can help with that, but PostHog isn't connected yet. Connect it and I'll continue.",
        resume: { message: `Create schedule: ${name}` },
      };
    }
    if (!status.projectId) {
      return {
        type: 'connect_prompt',
        notConnected: true,
        integrationType: 'posthog',
        integrationName: 'PostHog',
        reason: 'setup_required',
        requiredAction: 'select_project',
        scope: 'posthog:read',
        toolName: 'prepareCreateSchedule',
        message:
          "I can help with that, but I need a PostHog project selected before creating this automation. Pick one and I'll continue.",
        resume: { message: `Create schedule: ${name}` },
      };
    }
  }

  const scheduleSpec = args.scheduleSpec as
    | PendingCreateSchedule['payload']['scheduleSpec']
    | undefined;
  if (!scheduleSpec || typeof scheduleSpec !== 'object' || !('type' in scheduleSpec)) {
    return {
      type: 'schedule_preview',
      error: 'scheduleSpec is required',
    };
  }

  const timezone = String(args.timezone ?? '').trim() || userTimeZoneOrUtc();
  const trustMode =
    args.trustMode === 'ask_first' ||
    args.trustMode === 'confirm_preview' ||
    args.trustMode === 'auto_execute'
      ? args.trustMode
      : 'auto_execute';

  const existingScheduleId =
    (typeof args.scheduleId === 'string' ? args.scheduleId.trim() : '') ||
    sessionContext?.scheduleId?.trim() ||
    undefined;
  const incomingContext =
    args.context && typeof args.context === 'object' && !Array.isArray(args.context)
      ? (args.context as Record<string, unknown>)
      : null;
  const context =
    existingScheduleId || incomingContext
      ? {
          ...(incomingContext ?? {}),
          ...(existingScheduleId ? { existingScheduleId } : {}),
        }
      : null;

  const pendingId = createId();
  const payload: PendingCreateSchedule['payload'] = {
    kind,
    name,
    prompt,
    timezone,
    scheduleSpec,
    deadlineSpec: (args.deadlineSpec as PendingCreateSchedule['payload']['deadlineSpec']) ?? null,
    trustMode,
    delivery: (args.delivery as PendingCreateSchedule['payload']['delivery']) ?? { inbox: true },
    context,
    source: 'chat',
    sourceMeetingId: sessionContext?.meetingId?.trim() || null,
  };

  const pending: PendingCreateSchedule = {
    action: 'create_schedule',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload,
  };

  if (svc.redis.isAvailable()) {
    await svc.redis.setJSON(
      `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
      pending,
      PENDING_ACTION_TTL_SECONDS,
    );
  }

  return {
    type: 'schedule_preview',
    action: 'create',
    pendingId,
    schedule: payload,
    requiresConfirmation: true,
  };
}

export async function executePrepareUpdateCalendarEvent(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const eventId = String(args.eventId ?? '').trim();
  if (!eventId) {
    return {
      type: 'calendar_event_preview',
      error: 'Event ID is required',
    };
  }

  const event = await svc.calendarService.getEventById(userContext.userId, eventId);
  if (!event) {
    return {
      type: 'calendar_event_preview',
      error: `Event "${eventId}" not found`,
    };
  }

  if (event.provider === 'outlook') {
    const connectionStatus = await svc.checkOutlookCalendarConnection(userContext.userId);
    if (!connectionStatus.isConnected) {
      return createNotConnectedResponse('calendar_event_preview', 'OUTLOOK');
    }
  } else if (event.provider !== 'caldav') {
    return {
      type: 'calendar_event_preview',
      provider: event.provider,
      error:
        event.provider === 'calendly' || event.provider === 'calcom'
          ? 'This meeting comes from a booking tool. Use the booking reschedule or cancel actions instead.'
          : 'Calendar write actions are only enabled for Outlook and CalDAV events.',
    };
  }

  const applyToSeries = args.applyToSeries === true;
  const caldavCalendar =
    event.provider === 'caldav'
      ? (await svc.caldavWrites.listWritableCalendars(userContext.userId)).find(
          (calendar) => calendar.id === event.externalCalendarId,
        )
      : undefined;
  if (event.provider === 'caldav') {
    if (!caldavCalendar) {
      return {
        type: 'calendar_event_preview',
        provider: 'caldav',
        error: 'That calendar is read-only or no longer connected.',
      };
    }
    const refusal = caldavEditRefusal(event, {
      changesTime: args.startTime !== undefined || args.endTime !== undefined,
      applyToSeries,
    });
    if (refusal) {
      return { type: 'calendar_event_preview', provider: 'caldav', error: refusal };
    }
  }

  const proposedChanges: Record<string, unknown> = {};
  if (args.title !== undefined) proposedChanges.title = args.title;
  if (args.startTime !== undefined) proposedChanges.startTime = args.startTime;
  if (args.endTime !== undefined) proposedChanges.endTime = args.endTime;
  if (args.description !== undefined) proposedChanges.description = args.description;
  if (args.location !== undefined) proposedChanges.location = args.location;
  if (args.attendees !== undefined) proposedChanges.attendees = args.attendees;

  if (Object.keys(proposedChanges).length === 0) {
    return {
      type: 'calendar_event_preview',
      error: 'No changes specified',
    };
  }

  const currentValues: Record<string, unknown> = {
    title: event.title,
    startTime: event.startTime?.toISOString?.() ?? event.startTime,
    endTime: event.endTime?.toISOString?.() ?? event.endTime,
    description: event.description ?? undefined,
    location: event.location ?? undefined,
    attendees: event.attendees ?? undefined,
  };

  const pendingId = createId();
  const pending: PendingUpdateCalendarEvent = {
    action: 'update_calendar_event',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload: {
      provider: event.provider,
      externalEventId: event.externalEventId,
      currentValues,
      proposedChanges,
      calendarEventId: event.id,
      ...(caldavCalendar ? { calendarName: caldavCalendar.name, applyToSeries } : {}),
    },
  };

  if (svc.redis.isAvailable()) {
    await svc.redis.setJSON(
      `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
      pending,
      PENDING_ACTION_TTL_SECONDS,
    );
  }

  const merged = { ...currentValues, ...proposedChanges };
  const startTime =
    (merged.startTime as string) ??
    (event.startTime instanceof Date ? event.startTime.toISOString() : String(event.startTime));
  const endTime =
    (merged.endTime as string) ??
    (event.endTime instanceof Date ? event.endTime.toISOString() : String(event.endTime));

  return {
    type: 'calendar_event_preview',
    action: 'update',
    provider: event.provider,
    ...(caldavCalendar ? { calendarName: caldavCalendar.name, applyToSeries } : {}),
    pendingId,
    event: {
      title: (merged.title as string) ?? event.title,
      startTime,
      endTime,
      description: (merged.description as string) ?? event.description ?? undefined,
      location: (merged.location as string) ?? event.location ?? undefined,
      attendees: (merged.attendees as string[]) ?? event.attendees ?? undefined,
    },
    currentValues,
    proposedChanges,
    requiresConfirmation: true,
  };
}

export async function executePrepareDeleteCalendarEvent(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const eventId = String(args.eventId ?? '').trim();
  if (!eventId) {
    return { type: 'calendar_event_preview', error: 'Event ID is required' };
  }
  const event = await svc.calendarService.getEventById(userContext.userId, eventId);
  if (!event) {
    return { type: 'calendar_event_preview', error: `Event "${eventId}" not found` };
  }
  if (event.provider !== 'caldav') {
    return {
      type: 'calendar_event_preview',
      provider: event.provider,
      error:
        event.provider === 'calendly' || event.provider === 'calcom'
          ? 'This meeting comes from a booking tool. Use the booking cancel action instead.'
          : 'Deleting events is only enabled for CalDAV calendars.',
    };
  }
  const calendar = (await svc.caldavWrites.listWritableCalendars(userContext.userId)).find(
    (candidate) => candidate.id === event.externalCalendarId,
  );
  if (!calendar) {
    return {
      type: 'calendar_event_preview',
      provider: 'caldav',
      error: 'That calendar is read-only or no longer connected.',
    };
  }
  const applyToSeries = args.applyToSeries === true;
  const refusal = caldavEditRefusal(event, {
    changesTime: false,
    applyToSeries,
    deleting: true,
  });
  if (refusal) {
    return { type: 'calendar_event_preview', provider: 'caldav', error: refusal };
  }

  const pendingId = createId();
  const pending: PendingDeleteCalendarEvent = {
    action: 'delete_calendar_event',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload: {
      provider: 'caldav',
      calendarEventId: event.id,
      externalEventId: event.externalEventId,
      calendarName: calendar.name,
      title: event.title,
      startTime: event.startTime.toISOString(),
      endTime: event.endTime.toISOString(),
      applyToSeries,
    },
  };
  if (svc.redis.isAvailable()) {
    await svc.redis.setJSON(
      `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
      pending,
      PENDING_ACTION_TTL_SECONDS,
    );
  }
  return {
    type: 'calendar_event_preview',
    action: 'delete',
    provider: 'caldav',
    calendarName: calendar.name,
    applyToSeries,
    pendingId,
    destructive: true,
    event: {
      title: event.title,
      startTime: pending.payload.startTime,
      endTime: pending.payload.endTime,
      location: event.location ?? undefined,
      attendees: event.attendees ?? undefined,
    },
    requiresConfirmation: true,
  };
}

export function bookingProviderArg(value: unknown): 'calendly' | 'calcom' | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase().replace(/[\s.]/g, '');
  if (normalized === 'calendly') return 'calendly';
  if (normalized === 'calcom' || normalized === 'cal') return 'calcom';
  return undefined;
}

/** The requested booking provider, or the only connected one. */
export async function resolveBookingProvider(
  svc: ChatService,
  userContext: UserContext,
  requested: unknown,
): Promise<{ provider: 'calendly' | 'calcom'; canBookDirectly: boolean } | { error: string }> {
  const connections = await svc.bookingActions.listConnections(userContext.userId);
  const wanted = bookingProviderArg(requested);
  if (wanted) {
    const match = connections.find((connection) => connection.provider === wanted);
    return match ?? { error: `${wanted === 'calendly' ? 'Calendly' : 'Cal.com'} isn’t connected.` };
  }
  if (connections.length === 1) return connections[0];
  if (connections.length === 0) {
    return { error: 'No booking tool (Calendly or Cal.com) is connected.' };
  }
  return { error: 'Both Calendly and Cal.com are connected. Which one should I use?' };
}

export async function executeListBookingEventTypes(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await svc.bookingActions.listEventTypes(
    userContext.userId,
    bookingProviderArg(args.provider),
  );
  if (!result.ok) return { type: 'booking_event_types', eventTypes: [], error: result.error };
  return { type: 'booking_event_types', eventTypes: result.eventTypes };
}

export async function executeGetBookingAvailableTimes(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const resolved = await resolveBookingProvider(svc, userContext, args.provider);
  if ('error' in resolved)
    return { type: 'booking_available_times', slots: [], error: resolved.error };
  const eventType = await svc.bookingActions
    .findEventType(userContext.userId, resolved.provider, String(args.eventType ?? ''))
    .catch(() => null);
  if (!eventType) {
    return {
      type: 'booking_available_times',
      slots: [],
      error: 'I couldn’t find that event type. Call listBookingEventTypes to see the options.',
    };
  }
  const result = await svc.bookingActions.getAvailableTimes(userContext.userId, {
    provider: resolved.provider,
    eventTypeId: eventType.eventTypeId,
    startTime: String(args.startTime ?? new Date().toISOString()),
    endTime: String(args.endTime ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()),
    timeZone: typeof args.timeZone === 'string' ? args.timeZone : null,
  });
  if (!result.ok) return { type: 'booking_available_times', slots: [], error: result.error };
  return {
    type: 'booking_available_times',
    provider: resolved.provider,
    eventTypeName: eventType.name,
    eventTypeId: eventType.eventTypeId,
    slots: result.slots,
    truncated: result.truncated,
  };
}

export async function storeBookingPending(
  svc: ChatService,
  userContext: UserContext,
  payload: PendingBookingAction['payload'],
): Promise<Record<string, unknown>> {
  const pendingId = createId();
  const pending: PendingBookingAction = {
    action: 'booking_action',
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    createdAt: new Date().toISOString(),
    payload,
  };
  if (svc.redis.isAvailable()) {
    await svc.redis.setJSON(
      `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
      pending,
      PENDING_ACTION_TTL_SECONDS,
    );
  }
  return {
    type: 'booking_action_preview',
    pendingId,
    action: payload.kind,
    provider: payload.provider,
    ...(payload.eventTypeName ? { eventTypeName: payload.eventTypeName } : {}),
    ...(payload.singleUse !== undefined ? { singleUse: payload.singleUse } : {}),
    ...(payload.startTime ? { startTime: payload.startTime } : {}),
    ...(payload.endTime ? { endTime: payload.endTime } : {}),
    ...(payload.timeZone ? { timeZone: payload.timeZone } : {}),
    ...(payload.invitee ? { invitee: payload.invitee } : {}),
    ...(payload.guests?.length ? { guests: payload.guests } : {}),
    ...(payload.bookingId ? { bookingId: payload.bookingId } : {}),
    ...(payload.bookingTitle ? { bookingTitle: payload.bookingTitle } : {}),
    ...(payload.currentStartTime ? { currentStartTime: payload.currentStartTime } : {}),
    ...(payload.reason ? { reason: payload.reason } : {}),
    destructive: payload.kind === 'cancel',
    requiresConfirmation: true,
  };
}

export async function executePrepareCreateSchedulingLink(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const resolved = await resolveBookingProvider(svc, userContext, args.provider);
  if ('error' in resolved) return { type: 'booking_action_preview', error: resolved.error };
  const eventType = await svc.bookingActions
    .findEventType(userContext.userId, resolved.provider, String(args.eventType ?? ''))
    .catch(() => null);
  if (!eventType) {
    return {
      type: 'booking_action_preview',
      error: 'I couldn’t find that event type. Call listBookingEventTypes to see the options.',
    };
  }
  return storeBookingPending(svc, userContext, {
    provider: resolved.provider,
    kind: 'create_scheduling_link',
    eventTypeId: eventType.eventTypeId,
    eventTypeName: eventType.name,
    // Calendly links are always single-use.
    singleUse: resolved.provider === 'calendly' ? true : args.singleUse === true,
  });
}

export async function executePrepareBookMeeting(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const resolved = await resolveBookingProvider(svc, userContext, args.provider);
  if ('error' in resolved) return { type: 'booking_action_preview', error: resolved.error };
  if (!resolved.canBookDirectly) {
    return {
      type: 'booking_action_preview',
      provider: resolved.provider,
      error: CALENDLY_PLAN_REQUIRED_MESSAGE,
      fallback: 'create_scheduling_link',
    };
  }
  const eventType = await svc.bookingActions
    .findEventType(userContext.userId, resolved.provider, String(args.eventType ?? ''))
    .catch(() => null);
  if (!eventType) {
    return {
      type: 'booking_action_preview',
      error: 'I couldn’t find that event type. Call listBookingEventTypes to see the options.',
    };
  }
  const inviteeEmail = RUNTIME_EMAIL_SCHEMA.safeParse(args.inviteeEmail);
  const inviteeName = String(args.inviteeName ?? '').trim();
  if (!inviteeEmail.success || !inviteeName) {
    return {
      type: 'booking_action_preview',
      error: 'The invitee’s name and email are required.',
    };
  }
  const startTime = String(args.startTime ?? '').trim();
  const start = new Date(startTime);
  if (!startTime || Number.isNaN(start.getTime())) {
    return { type: 'booking_action_preview', error: 'A start time in ISO 8601 is required.' };
  }
  const timeZone = String(args.timeZone ?? '').trim() || userTimeZoneOrUtc();
  const availability = await svc.bookingActions.getAvailableTimes(userContext.userId, {
    provider: resolved.provider,
    eventTypeId: eventType.eventTypeId,
    startTime: new Date(start.getTime() - 60 * 60 * 1000).toISOString(),
    endTime: new Date(start.getTime() + 60 * 60 * 1000).toISOString(),
    timeZone,
  });
  if (!availability.ok) return { type: 'booking_action_preview', error: availability.error };
  if (!slotIsAvailable(startTime, availability.slots)) {
    return {
      type: 'booking_action_preview',
      error:
        'That time isn’t available for this event type. Call getBookingAvailableTimes and pick an offered slot.',
    };
  }
  const guests = Array.isArray(args.guests)
    ? (args.guests as unknown[])
        .map((email) => RUNTIME_EMAIL_SCHEMA.safeParse(email))
        .filter((result): result is { success: true; data: string } => result.success)
        .map((result) => result.data)
    : undefined;
  return storeBookingPending(svc, userContext, {
    provider: resolved.provider,
    kind: 'book_meeting',
    eventTypeId: eventType.eventTypeId,
    eventTypeName: eventType.name,
    startTime: start.toISOString(),
    ...(eventType.durationMinutes
      ? { endTime: new Date(start.getTime() + eventType.durationMinutes * 60_000).toISOString() }
      : {}),
    timeZone,
    invitee: { name: inviteeName, email: inviteeEmail.data },
    ...(guests?.length ? { guests } : {}),
  });
}

export async function executePrepareBookingChange(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
  kind: Extract<BookingActionKind, 'cancel' | 'reschedule'>,
): Promise<Record<string, unknown>> {
  const reference = String(args.bookingId ?? args.eventId ?? '').trim();
  const booking = reference
    ? await svc.bookingActions.resolveBooking(userContext.userId, reference)
    : null;
  if (!booking) {
    return {
      type: 'booking_action_preview',
      error:
        'I couldn’t find a Calendly or Cal.com booking for that meeting. Pass the calendar event id or booking id.',
    };
  }
  if (booking.status === 'cancelled' || booking.status === 'rejected') {
    return { type: 'booking_action_preview', error: 'That booking is already cancelled.' };
  }
  const reason =
    typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : undefined;

  if (kind === 'reschedule' && booking.provider === 'calendly') {
    // Calendly has no reschedule API: share the invitee's reschedule link, no write needed.
    return {
      type: 'booking_reschedule_link',
      provider: 'calendly',
      bookingId: booking.id,
      bookingTitle: booking.title,
      currentStartTime: booking.startTime.toISOString(),
      rescheduleUrl: booking.rescheduleUrl,
      ...(booking.rescheduleUrl
        ? {}
        : { error: 'Calendly didn’t provide a reschedule link for this booking.' }),
    };
  }

  let startTime: string | undefined;
  let endTime: string | undefined;
  if (kind === 'reschedule') {
    const requested = String(args.startTime ?? '').trim();
    const start = new Date(requested);
    if (!requested || Number.isNaN(start.getTime())) {
      return {
        type: 'booking_action_preview',
        error: 'A new start time in ISO 8601 is required.',
      };
    }
    startTime = start.toISOString();
    endTime = new Date(
      start.getTime() + (booking.endTime.getTime() - booking.startTime.getTime()),
    ).toISOString();
  }

  return storeBookingPending(svc, userContext, {
    provider: booking.provider,
    kind,
    bookingId: booking.id,
    bookingTitle: booking.title,
    eventTypeName: booking.eventTypeName ?? undefined,
    currentStartTime: booking.startTime.toISOString(),
    ...(startTime ? { startTime, endTime } : {}),
    ...(reason ? { reason } : {}),
  });
}
