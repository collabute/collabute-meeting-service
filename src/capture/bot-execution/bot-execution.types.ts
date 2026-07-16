import type { TrustedCaptureProvenance } from '../ownership/ownership.types';
import type { CaptureCommandStatus } from '../../database/schema/meeting-capture.contracts';

/** Narrow public seam: HTTP code can request a reservation, never authority material. */
export const BOT_EXECUTION_RESERVATION = Symbol('BOT_EXECUTION_RESERVATION');
export const CALENDAR_BOT_EXECUTION_RESERVATION = Symbol('CALENDAR_BOT_EXECUTION_RESERVATION');

/** A safe, non-provider-specific reason for refusing a fresh BOT authority. */
export class BotExecutionConsentError extends Error {}

/**
 * HTTP handlers select this from their route, never from client JSON.  The
 * header key is used only to derive a server-side hash; it is never persisted
 * as bot command payload or authority material.
 */
export type BotExecutionActionIntent = 'MANUAL_CREATE' | 'RETRY' | 'REJOIN' | 'CALENDAR_AUTOMATION';

export interface BotExecutionIntent {
  action: BotExecutionActionIntent;
  idempotencyKey: string;
}

export interface BotExecutionReserver {
  reserve(input: {
    provenance: TrustedCaptureProvenance;
    sessionId: string;
    intent: BotExecutionIntent;
    now?: Date;
  }): Promise<{
    commandId: string;
    authorityId: string;
    ownershipId: string;
    occurrenceId: string;
    generation: number;
    status: CaptureCommandStatus;
    replayed: boolean;
  }>;
}

/** Server-side calendar automation can mint BOT authority without a live client request. */
export interface CalendarBotExecutionReserver {
  reserveCalendar(input: {
    organizationId: string;
    userId: string;
    sessionId: string;
    calendarEventId: string;
    materialChangeVersion: number;
    now?: Date;
  }): Promise<{
    commandId: string;
    authorityId: string;
    ownershipId: string;
    occurrenceId: string;
    generation: number;
    status: CaptureCommandStatus;
    replayed: boolean;
  }>;
}
