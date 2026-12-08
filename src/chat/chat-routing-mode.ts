import type { StreamIdleTimeout } from '../ai/stream-idle-watchdog';

/**
 * How an ordinary chat turn gets its first tools.
 *
 * - `intent`: keywords in the message (and a classifier call when they don't
 *   settle it) pick a domain, and the turn starts with that domain's tools.
 * - `core`: every turn starts with the same small set, and the model reaches
 *   the rest through search_tools. Nothing reads the message to guess a
 *   domain, so a word like "summary" or "today" can't steer the turn.
 *
 * Set with CHAT_ROUTING_MODE. Browser page work, event prep and routine
 * previews keep their own routes in both modes.
 */
export type ChatRoutingMode = 'intent' | 'core';

export function chatRoutingMode(env: NodeJS.ProcessEnv = process.env): ChatRoutingMode {
  return env.CHAT_ROUTING_MODE?.trim().toLowerCase() === 'core' ? 'core' : 'intent';
}

/** Marks a plan made in `core` mode (RoutedMessagePlan.routeReason). */
export const CORE_ROUTE_REASON = 'core';

export function isCoreRoute(routeReason: string): boolean {
  return routeReason === CORE_ROUTE_REASON || routeReason.startsWith(`${CORE_ROUTE_REASON}+`);
}

/**
 * What every `core` turn starts with: the things people ask an assistant for
 * without naming a product. Anything connected but not listed (Linear, Vercel,
 * PostHog, GitHub, Notion, Slack, bookings, product insights, schedules) is
 * one search_tools call away. Names that aren't registered for this user are
 * skipped.
 */
export const CORE_WARM_START_TOOLS = [
  // Meetings
  'searchMeetings',
  'getRecentMeetings',
  'getMeetingSummary',
  'getMeetingTranscript',
  'addMeetingNote',
  // Calendar
  'getUpcomingCalendarEvents',
  'getCalendarEventsForDate',
  'prepareCreateCalendarEvent',
  // What the company knows
  'searchCompanyBrain',
  // Files
  'createArtifact',
  // The web, and the user's browser
  'webSearch',
  'fetchWebPage',
  'connectChrome',
  'browserListTabs',
  'browserOpen',
  'browserRead',
  // Carrying out what a prepare tool previewed
  'confirmAction',
] as const;

/**
 * Model rounds for a `core` turn, before the headroom every dynamic-tooling
 * run gets. One number for every turn: the model stops when it has answered.
 */
export const CORE_MAX_STEPS = 6;

/**
 * `core` chat turns can create a file, so they run with the long stream
 * timeouts file creation needs. This keeps a stalled model from costing the
 * user those minutes: 45 seconds of silence ends the run unless a file is
 * being made. Background jobs don't use it: nobody is waiting on them, and
 * their tools (a cloud browser starting up) are slow in ways a chat's aren't.
 */
export const CORE_IDLE_TIMEOUT: StreamIdleTimeout = {
  idleMs: 45_000,
  // Waiting for a round to begin, the provider gets as long as it had before:
  // the SDK's own chunk timer only starts at a round's first chunk.
  firstEventMs: 120_000,
  // AppleScript and Shortcuts on the user's Mac can take up to a minute;
  // the Mac call's own timeout bounds them.
  exemptTools: ['createArtifact', 'mac_applescript', 'mac_shortcut'],
};
