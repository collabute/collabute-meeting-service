import type { UserContext } from './chat.types';
import { createNotConnectedResponse, checkGmailConnection } from './chat-connections';
import { mapSearchMeetingToArtifact } from './map-search-meeting-artifact';
import type { ChatService } from './chat.service';
import {
  LIVE_MEETING_STATUSES,
  SUMMARY_LIVE_TRANSCRIPT_MAX_CHARS,
  loadMeetingTranscriptForAi,
  sanitizeTranscriptLines,
  tailTranscript,
  toMeetingViewerContext,
} from './chat-meeting-context';

/**
 * Executors behind the read-only calendar, meeting, transcript and Gmail chat
 * tools. Split out of ChatService.
 */

export { toMeetingViewerContext };

/**
 * Execute calendar tool - fetches upcoming events
 */
export async function executeCalendarTool(
  svc: ChatService,
  userContext: UserContext,
  hoursAhead: unknown,
) {
  const validHours =
    typeof hoursAhead === 'number' && !isNaN(hoursAhead) && hoursAhead > 0
      ? Math.min(hoursAhead, 168)
      : 48;

  try {
    let syncError: string | null = null;
    try {
      const syncResult = await svc.calendarService.syncUserCalendar(
        userContext.userId,
        userContext.organizationId,
      );

      if (syncResult.errors.length > 0) {
        syncError = syncResult.errors.join('; ');
        svc.logger.warn(`Calendar sync had errors: ${syncError}`);
      }
    } catch (err) {
      syncError = err instanceof Error ? err.message : 'Sync failed';
      svc.logger.warn(`Calendar sync failed: ${syncError}`);
    }

    if (syncError) {
      const notConnectedErrors = ['No valid access token', 'not_installed', 'not_connected'];
      const isNotConnected = notConnectedErrors.some((e) => syncError!.includes(e));

      if (isNotConnected) {
        svc.logger.debug('Calendar not connected, returning early');
        return createNotConnectedResponse('getUpcomingCalendarEvents', 'CALENDAR');
      }
    }

    let events = await svc.calendarService.getUpcomingEvents(userContext.userId, validHours * 60);

    if (events.length === 0 && isCalendarAccessUnavailableError(syncError ?? '')) {
      return createCalendarAccessUnavailableResponse();
    }

    if (events.length === 0) {
      svc.logger.debug('No events found, forcing full sync');
      await svc.calendarService.forceFullSync(userContext.userId);
      const syncResult = await svc.calendarService.syncUserCalendar(
        userContext.userId,
        userContext.organizationId,
      );
      const retrySyncError = syncResult.errors.join('; ');
      if (isCalendarAccessUnavailableError(retrySyncError)) {
        return createCalendarAccessUnavailableResponse();
      }
      events = await svc.calendarService.getUpcomingEvents(userContext.userId, validHours * 60);
    }

    const toValidDate = svc.toValidDate;
    const serializedEvents = events
      .map((e) => {
        const startTime = toValidDate(e.startTime);
        const endTime = toValidDate(e.endTime);
        if (!startTime || !endTime) {
          svc.logger.warn(`Skipping event ${e.id} with invalid date`);
          return null;
        }
        return {
          id: e.id,
          provider: e.provider,
          title: e.title,
          startTime: startTime.toISOString(),
          endTime: endTime.toISOString(),
          meetingUrl: e.meetingUrl || null,
          sourceUrl: e.sourceUrl || null,
          attendeeCount: e.attendees?.length || 0,
        };
      })
      .filter((e): e is NonNullable<typeof e> => e !== null);

    return {
      type: 'calendar_events',
      events: serializedEvents,
    };
  } catch (error) {
    svc.logger.error(`Calendar tool error: ${error}`);
    const message = error instanceof Error ? error.message : String(error);
    if (isCalendarNotConnectedError(message)) {
      return createNotConnectedResponse('getUpcomingCalendarEvents', 'CALENDAR');
    }
    if (isCalendarAccessUnavailableError(message)) {
      return createCalendarAccessUnavailableResponse();
    }
    return {
      type: 'calendar_events',
      events: [],
      error: 'Failed to fetch calendar events. Please try again.',
    };
  }
}

/**
 * Parse relative date strings (today, tomorrow, yesterday) or ISO dates
 */
export function parseRelativeDate(dateStr?: string): Date | undefined {
  if (!dateStr) return undefined;

  const normalized = dateStr.toLowerCase().trim();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  switch (normalized) {
    case 'today':
      return today;
    case 'tomorrow':
      return new Date(today.getTime() + 24 * 60 * 60 * 1000);
    case 'yesterday':
      return new Date(today.getTime() - 24 * 60 * 60 * 1000);
    default: {
      const parsed = new Date(dateStr);
      return isNaN(parsed.getTime()) ? undefined : parsed;
    }
  }
}

export function isCalendarNotConnectedError(message: string): boolean {
  return ['No valid access token', 'not_installed', 'not_connected'].some((needle) =>
    message.includes(needle),
  );
}

export function isCalendarAccessUnavailableError(message: string): boolean {
  return message.includes('calendar_unavailable');
}

export function createCalendarAccessUnavailableResponse() {
  return {
    type: 'calendar_events',
    events: [],
    error: 'OUTLOOK_CALENDAR_ACCESS_UNAVAILABLE',
    message:
      'Outlook is connected, but Microsoft denied calendar access. Reconnect with the Microsoft account that owns the calendar.',
  };
}

/**
 * Execute calendar date tool - fetches events for a specific date (past + future)
 */
export async function executeCalendarDateTool(
  svc: ChatService,
  userContext: UserContext,
  dateStr?: string,
) {
  try {
    const date = parseRelativeDate(dateStr);

    if (dateStr && !date) {
      return {
        type: 'calendar_events',
        events: [],
        error:
          'Invalid date format. Use YYYY-MM-DD or relative terms (today, tomorrow, yesterday).',
      };
    }

    let syncError: string | null = null;
    try {
      const syncResult = await svc.calendarService.syncUserCalendar(
        userContext.userId,
        userContext.organizationId,
      );
      if (syncResult.errors.length > 0) {
        syncError = syncResult.errors.join('; ');
        svc.logger.warn(`Calendar date sync had errors: ${syncError}`);
      }
    } catch (err) {
      syncError = err instanceof Error ? err.message : 'Sync failed';
      svc.logger.warn(`Calendar date sync failed: ${syncError}`);
    }

    if (syncError && isCalendarNotConnectedError(syncError)) {
      return createNotConnectedResponse('getCalendarEventsForDate', 'CALENDAR');
    }

    let events = await svc.calendarService.getEventsForDate(userContext.userId, date);
    if (events.length === 0 && isCalendarAccessUnavailableError(syncError ?? '')) {
      return createCalendarAccessUnavailableResponse();
    }

    if (events.length === 0) {
      await svc.calendarService.forceFullSync(userContext.userId);
      const syncResult = await svc.calendarService.syncUserCalendar(
        userContext.userId,
        userContext.organizationId,
      );
      const retrySyncError = syncResult.errors.join('; ');
      if (isCalendarAccessUnavailableError(retrySyncError)) {
        return createCalendarAccessUnavailableResponse();
      }
      events = await svc.calendarService.getEventsForDate(userContext.userId, date);
    }

    const toValidDate = (value: unknown): Date | null => {
      if (!value) return null;
      const d = value instanceof Date ? value : new Date(value as string);
      return isNaN(d.getTime()) ? null : d;
    };

    const targetDate = date ?? new Date();
    const serializedEvents = events
      .map((e) => {
        const startTime = toValidDate(e.startTime);
        const endTime = toValidDate(e.endTime);
        if (!startTime || !endTime) {
          svc.logger.warn(`Skipping event ${e.id} with invalid date`);
          return null;
        }
        return {
          id: e.id,
          provider: e.provider,
          title: e.title,
          startTime: startTime.toISOString(),
          endTime: endTime.toISOString(),
          meetingUrl: e.meetingUrl || null,
          sourceUrl: e.sourceUrl || null,
          attendeeCount: e.attendees?.length || 0,
        };
      })
      .filter((e): e is NonNullable<typeof e> => e !== null);

    return {
      type: 'calendar_events',
      date: targetDate.toISOString().split('T')[0],
      events: serializedEvents,
    };
  } catch (error) {
    svc.logger.error(`Calendar date tool error: ${error}`);
    const message = error instanceof Error ? error.message : String(error);
    if (isCalendarNotConnectedError(message)) {
      return createNotConnectedResponse('getCalendarEventsForDate', 'CALENDAR');
    }
    if (isCalendarAccessUnavailableError(message)) {
      return createCalendarAccessUnavailableResponse();
    }
    return {
      type: 'calendar_events',
      events: [],
      error: 'Failed to fetch calendar events. Please try again.',
    };
  }
}

/**
 * Execute meetings tool - fetches recent meetings
 */
export async function executeMeetingsTool(
  svc: ChatService,
  userContext: UserContext,
  limit: number,
) {
  try {
    const result = await svc.meetingsService.findAll(toMeetingViewerContext(userContext), {
      page: 1,
      limit,
    });

    const safeISOString = (date: Date | null | undefined): string | null => {
      if (!date || !(date instanceof Date) || isNaN(date.getTime())) {
        return null;
      }
      return date.toISOString();
    };

    return {
      type: 'meetings',
      meetings: result.meetings.map((m) => ({
        id: m.id,
        title: m.title || 'Untitled Meeting',
        status: m.status,
        actualStart: safeISOString(m.actualStart),
        scheduledStart: safeISOString(m.scheduledStart),
        createdAt: safeISOString(m.createdAt) || new Date().toISOString(),
        participantCount: m.participantCount || 0,
        hasTranscription: m.hasTranscription || false,
      })),
    };
  } catch (error) {
    svc.logger.error(`Meetings tool error: ${error}`);
    return {
      type: 'meetings',
      meetings: [],
      error: 'Failed to fetch meetings',
    };
  }
}

/**
 * Execute meeting summary tool - fetches meeting details with summary
 */
export async function executeMeetingSummaryTool(
  svc: ChatService,
  userContext: UserContext,
  meetingId?: string,
) {
  const safeISOString = (date: Date | null | undefined): string | null => {
    if (!date || !(date instanceof Date) || isNaN(date.getTime())) {
      return null;
    }
    return date.toISOString();
  };

  try {
    let targetMeetingId = meetingId;

    if (!targetMeetingId) {
      const result = await svc.meetingsService.findAll(toMeetingViewerContext(userContext), {
        page: 1,
        limit: 1,
      });

      if (result.meetings.length === 0) {
        return {
          type: 'meeting_summary',
          meeting: null,
          error: 'No meetings found',
        };
      }

      targetMeetingId = result.meetings[0].id;
    }

    const meeting = await svc.meetingsService.findById(
      targetMeetingId,
      toMeetingViewerContext(userContext),
    );

    const base = {
      id: meeting.id,
      title: meeting.title || 'Untitled Meeting',
      status: meeting.status,
      actualStart: safeISOString(meeting.actualStart),
      scheduledStart: safeISOString(meeting.scheduledStart),
      createdAt: safeISOString(meeting.createdAt) || new Date().toISOString(),
      participantCount: meeting.participants.length,
      hasTranscription: meeting.hasTranscription,
      brief: meeting.brief,
    };
    if (meeting.brief?.trim()) {
      return { type: 'meeting_summary', meeting: base };
    }

    // No summary yet (a live meeting, or one still processing): hand over what
    // was said so far instead of a dead end.
    const transcript = await loadMeetingTranscriptForAi(svc, meeting.id);
    const live = meeting.status === 'IN_PROGRESS';
    const why = live
      ? 'This meeting is still in progress, so it has no summary yet.'
      : 'This meeting has no summary yet.';
    const tail =
      transcript.state === 'available'
        ? tailTranscript(transcript.text, SUMMARY_LIVE_TRANSCRIPT_MAX_CHARS)
        : null;
    // Line by line, so one flagged line doesn't withhold the whole transcript.
    const sanitized = tail
      ? sanitizeTranscriptLines(tail.text, (line) =>
          svc.sanitizeUntrustedText(line, {
            source: 'meeting_summary_live_transcript',
            userContext,
          }),
        )
      : null;

    if (tail && sanitized && !sanitized.fullyRedacted) {
      return {
        type: 'meeting_summary',
        meeting: {
          ...base,
          summaryStatus: 'not_ready',
          transcriptStatus: 'available',
          note: `${why} Answer from the transcript below (${live ? 'what has been said so far' : 'what was said'}). ${
            tail.truncated
              ? `It is the latest part only; call getMeetingTranscript with meetingId "${meeting.id}" for the rest.`
              : 'It is the whole transcript.'
          } Do not say you have no access to the meeting.`,
          // One item per line: the tool-result sanitizer checks each on its own,
          // so a phrase split across two lines can't withhold the whole transcript.
          liveTranscript: {
            lines: sanitized.lines,
            truncated: tail.truncated,
            totalLength: tail.totalLength,
          },
        },
      };
    }
    if (transcript.state === 'none') {
      return {
        type: 'meeting_summary',
        meeting: {
          ...base,
          summaryStatus: 'not_ready',
          transcriptStatus: 'none',
          note: `${why} Nothing has been transcribed ${live ? 'yet' : 'for it'}, so there is nothing said to go on. Say that plainly.`,
          liveTranscript: null,
        },
      };
    }
    // The store failed, or the injection guard withheld every line.
    return {
      type: 'meeting_summary',
      meeting: {
        ...base,
        summaryStatus: 'not_ready',
        transcriptStatus: 'unavailable',
        note: `${why} Its transcript couldn't be loaded right now. Say that plainly and suggest asking again in a moment; don't say nothing has been said.`,
        liveTranscript: null,
      },
    };
  } catch (error) {
    svc.logger.error(`Meeting summary tool error: ${error}`);
    return {
      type: 'meeting_summary',
      meeting: null,
      error: 'Failed to fetch meeting details',
    };
  }
}

/**
 * Execute meeting transcript tool — returns the meeting's full transcript
 * (timestamps stripped). Capped to keep tool-result size bounded; the LLM
 * is informed when truncation occurs and can re-request a different scope.
 */
export async function executeMeetingTranscriptTool(
  svc: ChatService,
  userContext: UserContext,
  meetingId?: string,
) {
  const MAX_TRANSCRIPT_CHARS = 60_000;

  if (!meetingId) {
    return {
      type: 'meeting_transcript',
      meeting: null,
      error:
        'No meetingId provided and no current-meeting scope is set. Ask the user which meeting they mean, or call searchMeetings/getRecentMeetings first.',
    };
  }

  try {
    // Authorize the user can read this meeting before pulling the transcript.
    const meeting = await svc.meetingsService.findById(
      meetingId,
      toMeetingViewerContext(userContext),
    );

    // While the meeting runs this is the live copy: everything said so far.
    const transcript = await svc.transcriptStore.getTranscriptForAi(meetingId);
    const live = LIVE_MEETING_STATUSES.has(meeting.status);
    const meetingInfo = {
      id: meeting.id,
      title: meeting.title || 'Untitled Meeting',
      status: meeting.status,
    };

    if (!transcript?.trim()) {
      return {
        type: 'meeting_transcript',
        meeting: meetingInfo,
        transcriptLines: null,
        truncated: false,
        live,
        error: live
          ? 'Nothing has been transcribed in this meeting yet.'
          : 'No transcript is available for this meeting yet.',
      };
    }

    // When truncating prefer the tail (closing remarks usually carry decisions
    // and action items; in a live meeting it is what is being said now). Caller
    // is told it was truncated.
    const tail = tailTranscript(transcript, MAX_TRANSCRIPT_CHARS);
    // Line by line, so one flagged line doesn't withhold the whole transcript.
    const sanitized = sanitizeTranscriptLines(tail.text, (line) =>
      svc.sanitizeUntrustedText(line, { source: 'meeting_transcript', userContext }),
    );
    if (sanitized.fullyRedacted) {
      return {
        type: 'meeting_transcript',
        meeting: meetingInfo,
        transcriptLines: null,
        truncated: false,
        live,
        error: "The transcript couldn't be loaded right now. Try again in a moment.",
      };
    }

    return {
      type: 'meeting_transcript',
      meeting: meetingInfo,
      // One item per line: the tool-result sanitizer checks each on its own,
      // so a phrase split across two lines can't withhold the whole transcript.
      transcriptLines: sanitized.lines,
      truncated: tail.truncated,
      totalLength: tail.totalLength,
      live,
      ...(live
        ? { note: 'The meeting is still in progress: this is the transcript so far.' }
        : {}),
    };
  } catch (error) {
    svc.logger.error(`Meeting transcript tool error: ${error}`);
    return {
      type: 'meeting_transcript',
      meeting: null,
      error: 'Failed to fetch meeting transcript',
    };
  }
}

/**
 * Execute search meetings tool - searches meetings by title keyword
 */
export async function executeSearchMeetingsTool(
  svc: ChatService,
  userContext: UserContext,
  query: string,
  limit: number,
) {
  try {
    const result = await svc.meetingsService.search(
      toMeetingViewerContext(userContext),
      query,
      limit,
    );

    return {
      type: 'meeting_search',
      query,
      meetings: result.map((meeting) => mapSearchMeetingToArtifact(meeting)),
      total: result.length,
    };
  } catch (error) {
    svc.logger.error(`Search meetings tool error: ${error}`);
    return {
      type: 'meeting_search',
      query,
      meetings: [],
      total: 0,
      error: 'Failed to search meetings',
    };
  }
}

/**
 * Execute Gmail tool - searches emails
 */
export async function executeGmailTool(
  svc: ChatService,
  userContext: UserContext,
  query: string,
  maxResults: number,
) {
  const connectionStatus = await checkGmailConnection(svc, userContext.userId);
  if (!connectionStatus.isConnected) {
    return createNotConnectedResponse('emails', 'GMAIL');
  }

  try {
    const result = await svc.gmailService.searchEmails(userContext.userId, query, maxResults);

    if (result.messages.length === 0) {
      return {
        type: 'emails',
        emails: [],
        query,
        message: 'No emails found matching your search.',
      };
    }

    return {
      type: 'emails',
      emails: result.messages.map((m) => ({
        subject: m.subject,
        from: m.from,
        date: m.date.toISOString(),
        snippet: m.snippet,
      })),
      resultCount: result.resultSizeEstimate,
    };
  } catch (error) {
    svc.logger.error(`Gmail tool error: ${error}`);
    return {
      type: 'emails',
      emails: [],
      error: 'Failed to search emails. Please try again.',
    };
  }
}
