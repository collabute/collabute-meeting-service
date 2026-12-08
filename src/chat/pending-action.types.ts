/**
 * Pending action types for human-in-the-loop tool confirmation.
 * Actions are stored in Redis with 5-min TTL and executed only after user confirms.
 */
import type { MacToolName } from './client-tools/mac-control';

export interface PendingCreateCalendarEvent {
  action: 'create_calendar_event';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    provider: 'outlook' | 'caldav';
    title: string;
    startTime: string;
    endTime: string;
    attendees?: string[];
    description?: string;
    location?: string;
    /** CalDAV target: caldav_calendars.id and its display name. */
    calendarId?: string;
    calendarName?: string;
    /** IANA zone the event is written in (CalDAV); UTC when absent. */
    timeZone?: string;
  };
}

export interface PendingCreateSchedule {
  action: 'create_schedule';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    kind: 'ONE_SHOT' | 'RECURRING';
    name: string;
    prompt: string;
    timezone: string;
    scheduleSpec:
      | { type: 'once'; runAt: string }
      | { type: 'cron'; expression: string }
      | { type: 'rrule'; rrule: string };
    deadlineSpec?: { type: 'absolute' | 'offset_hours'; value: string | number } | null;
    trustMode: 'ask_first' | 'confirm_preview' | 'auto_execute';
    delivery?: { inbox?: boolean; email?: boolean };
    context?: Record<string, unknown> | null;
    source?: 'chat' | 'meeting' | 'manual';
    sourceMeetingId?: string | null;
  };
}

export interface PendingUpdateCalendarEvent {
  action: 'update_calendar_event';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    provider: 'google' | 'outlook' | 'caldav';
    externalEventId: string;
    currentValues: Record<string, unknown>;
    proposedChanges: Record<string, unknown>;
    /** calendar_events.id (CalDAV updates resolve the object from it). */
    calendarEventId?: string;
    calendarName?: string;
    /** CalDAV: apply to the whole recurring series (basic fields only). */
    applyToSeries?: boolean;
  };
}

export interface PendingDeleteCalendarEvent {
  action: 'delete_calendar_event';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    provider: 'caldav';
    calendarEventId: string;
    externalEventId: string;
    calendarName: string;
    title: string;
    startTime: string;
    endTime: string;
    applyToSeries: boolean;
  };
}

export type BookingActionKind = 'create_scheduling_link' | 'book_meeting' | 'cancel' | 'reschedule';

export interface PendingBookingAction {
  action: 'booking_action';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    provider: 'calendly' | 'calcom';
    kind: BookingActionKind;
    /** Calendly event type URI or Cal.com event type id. */
    eventTypeId?: string;
    eventTypeName?: string;
    singleUse?: boolean;
    startTime?: string;
    endTime?: string;
    timeZone?: string;
    invitee?: { name: string; email: string };
    guests?: string[];
    /** calendar_bookings.id for cancel / reschedule. */
    bookingId?: string;
    bookingTitle?: string;
    currentStartTime?: string;
    reason?: string;
  };
}

export interface PendingCreateEmail {
  action: 'create_email';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    to: string[];
    subject: string;
    body: string;
    cc?: string[];
    bcc?: string[];
  };
}

/** Cloud coding agents that can implement a task. Order matches the gateway. */
export const CODING_AGENT_PROVIDERS = ['cursor', 'tembo', 'devin'] as const;
export type CodingAgentProvider = (typeof CODING_AGENT_PROVIDERS)[number];

export function parseCodingAgentProvider(value: unknown): CodingAgentProvider | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return (CODING_AGENT_PROVIDERS as readonly string[]).includes(normalized)
    ? (normalized as CodingAgentProvider)
    : undefined;
}

export interface PendingImplementTask {
  action: 'implement';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    taskId: string;
    taskKey?: string;
    title?: string;
    suggestedRepo?: string;
    suggestedProvider?: CodingAgentProvider;
    suggestedBranch?: string;
  };
}

export type PendingAction =
  | PendingImplementTask
  | PendingIngestCompanyBrain
  | PendingCorrectCompanyBrain
  | PendingRemoveCompanyBrain
  | PendingCreateCalendarEvent
  | PendingCreateSchedule
  | PendingUpdateCalendarEvent
  | PendingDeleteCalendarEvent
  | PendingBookingAction
  | PendingCreateEmail
  | PendingConnectorToolCall
  | PendingCreateNotionPage
  | PendingUpdateNotionPage
  | PendingCloudBrowserClick
  | PendingChromeClick
  | PendingMacAction;

/**
 * A Mac action the desktop held for the user's OK (sending to people,
 * paying, deleting). On yes the same call (callId, tool, args) goes again
 * with `approved: true` to the socket that held it, and to no other; on no
 * nothing is sent. Only the user's own answer (POST /chat/confirm-action)
 * approves it, never the model.
 */
export interface PendingMacAction {
  action: 'mac_action';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    /** The held call's id, re-sent so the desktop can match it. */
    callId: string;
    /** The desktop socket that holds the call. */
    socketId: string;
    tool: MacToolName;
    args: Record<string, unknown>;
    /** What it will do, as the desktop put it ("Send the message to Ana"). */
    title: string;
    /** The text to be pasted or typed, or the script (≤300 chars); untrusted. */
    preview?: string;
  };
}

/**
 * The message a Send click in the user's Chrome would send, as the extension
 * read it from the page (Gmail only for now). It is page content: it goes to
 * the notch as a surface, never to the model. `hash` lets the extension
 * refuse the click if the draft changed after the user saw it.
 */
export interface ChromeClickDraft {
  site: 'gmail';
  /** The send-as alias in the From field; "" when the compose has none. */
  from: string;
  /** "Name <addr@x.co>" or "addr@x.co". */
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  /** The whole body, plain text. */
  body: string;
  hash: string;
}

/**
 * A click in the user's own Chrome (Flow in Chrome) that sends, submits or
 * buys: the extension refused it until the user OKs it.
 */
export interface PendingChromeClick {
  action: 'chrome_click';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    tabId: string;
    ref: string;
    label: string;
    url: string;
    /**
     * The draft as the extension read it, when it validated on a Gmail page.
     * Set by extensions that read the draft; older ones send none.
     */
    draft?: ChromeClickDraft;
    /**
     * The draft's hash, set only with `draft` (never for one that was dropped
     * as too big, the wrong shape or not on Gmail). Keeping it doesn't make it
     * approvable: confirm sends it as `approvedDraftHash`, which tells the
     * extension the user saw this exact email, only when the draft was shown,
     * that is when `letterBuilt` is set and the desktop's confirm says
     * `letterShown`. Any other confirm of a click with draft info leaves
     * Send to the user.
     */
    draftHash?: string;
    /**
     * Set by the voice turn once it built a Letter from `draft` and sent it
     * to the desktop. Half of "shown": the desktop's `letterShown` is the
     * other half.
     */
    letterBuilt?: boolean;
    /**
     * Why there's no draft (e.g. "too-large"), from the extension or from
     * the server dropping the one it sent: a code matching
     * [a-z-]{1,40}, logged by the voice turn and never shown to the model.
     * On its own it doesn't make the click a Gmail Send: the extension
     * skips the draft by itself only for clicks that aren't one ("not-send").
     */
    draftSkipped?: string;
    /**
     * The extension sent a draft and the server dropped it (too large, the
     * wrong shape, not on Gmail): a Send nobody can be shown, so confirm
     * leaves it to the user like a kept draft that wasn't shown.
     */
    draftDropped?: boolean;
  };
}

/** A background job's click in the cloud browser that commits something. */
export interface PendingCloudBrowserClick {
  action: 'cloud_browser_click';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    jobId: string;
    url: string;
    ref: number;
    label: string;
  };
}

export interface PendingIngestCompanyBrain {
  action: 'ingest_company_brain';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    title: string;
    content: string;
    sourceType: 'meeting_transcript' | 'document' | 'notes' | 'pasted_text';
    sourceRef?: string;
    meetingId?: string;
    tags?: string[];
    idempotencyKey?: string;
  };
}

export interface PendingCorrectCompanyBrain {
  action: 'correct_company_brain';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    sourceId: string;
    currentTitle: string;
    title: string;
    content: string;
    sourceType: 'meeting_transcript' | 'document' | 'notes' | 'pasted_text';
    sourceRef?: string;
    meetingId?: string;
    tags?: string[];
  };
}

export interface PendingRemoveCompanyBrain {
  action: 'remove_company_brain';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    sourceId: string;
    title: string;
    characterCount: number;
    chunkCount: number;
  };
}

// --- Notion pending actions ---

export interface PendingCreateNotionPage {
  action: 'create_notion_page';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    parent: {
      kind: 'page' | 'data_source';
      id: string;
      name?: string;
    };
    title: string;
    markdown?: string;
    properties?: Record<string, unknown>;
  };
}

export interface PendingUpdateNotionPage {
  action: 'update_notion_page';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    pageId: string;
    pageTitle?: string;
    pageUrl?: string;
    mode: 'append' | 'properties';
    markdown?: string;
    properties?: Record<string, unknown>;
    archived?: boolean;
  };
}

// --- Remote MCP connector pending action ---

/**
 * A write tool on one of the user's remote MCP connectors (e.g.
 * `linear.create_issue`). It runs through the gateway only after the user
 * confirms, with a token that carries the provider's write scope.
 */
export interface PendingConnectorToolCall {
  action: 'connector_tool_call';
  userId: string;
  organizationId: string;
  createdAt: string;
  payload: {
    /** Gateway MCP tool name, e.g. `linear.create_issue`. */
    mcpName: string;
    /** Flow tool name the model called, e.g. `prepare_linear_create_issue`. */
    toolName: string;
    providerId: string;
    providerName: string;
    arguments: Record<string, unknown>;
    /** The meeting action item this create files; marked EXECUTED once it succeeds. */
    meetingActionId?: string;
  };
}

/**
 * Collabute task actions removed with the task service. Pending actions saved
 * before the deploy (agent jobs can extend them for days) are cancelled with
 * this message instead of running.
 */
export const RETIRED_PENDING_ACTIONS: ReadonlySet<string> = new Set([
  'create',
  'bulk_create',
  'update',
  'bulk_update',
  'assign',
]);
export const RETIRED_PENDING_ACTION_MESSAGE =
  "Collabute tasks are no longer supported, so this wasn't done. Ask Flow again to do it in Linear.";

/**
 * A confirmed Flow in Chrome Send whose email the user wasn't shown in a
 * Letter: the server doesn't ask the extension to press it.
 */
export const CHROME_SEND_LEFT_TO_USER_MESSAGE =
  "I can't show you that email here, so I won't press Send. Press Send in Gmail yourself.";

/**
 * For the model, when a paused Gmail Send can never be shown in a Letter on
 * this path (text chat, a background job, a dropped draft): nothing is
 * offered for an OK.
 */
export const CHROME_SEND_LEFT_TO_USER_FOR_MODEL =
  "This Send is for an email in Gmail, and the user can't be shown that email here, so Flow in Chrome won't press it. Do not retry or ask for an OK. Tell the user the email is ready in Gmail and they need to press Send themselves.";

export const PENDING_ACTION_TTL_SECONDS = 300; // 5 minutes
export const PENDING_ACTION_KEY_PREFIX = 'pending:action:';
export const PENDING_ACTION_RESULT_TTL_SECONDS = 86_400; // 24 hours
export const PENDING_ACTION_RESULT_KEY_PREFIX = 'pending:action-result:';
export const PENDING_ACTION_EXECUTION_TTL_SECONDS = 86_400; // 24 hours
export const PENDING_ACTION_EXECUTION_KEY_PREFIX = 'pending:action-execution:';
// Longer than the service's longest bounded AI/provider request deadline.
export const PENDING_ACTION_LOCK_TTL_SECONDS = 360;
export const PENDING_ACTION_LOCK_KEY_PREFIX = 'pending:action-lock:';
