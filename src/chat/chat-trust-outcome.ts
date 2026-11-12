import type { UserContext } from './chat.types';
import type {
  PendingAction,
  PendingBookingAction,
  PendingUpdateNotionPage,
} from './pending-action.types';
import type { TrustOutcome, AutonomyDecision } from '../common';
import type { ChatService } from './chat.service';

/**
 * Trust outcomes for confirmed actions (what kind of action, which provider,
 * how much the user changed it) and the autonomy metadata attached to their
 * results. Split out of ChatService.
 */

export async function recordTrustOutcomeForPendingBestEffort(
  svc: ChatService,
  userContext: UserContext,
  pending: PendingAction,
  outcome: TrustOutcome,
  modifications: Record<string, unknown>,
  autoExecuted: boolean,
): Promise<void> {
  try {
    await svc.recordTrustOutcomeForPending(
      userContext,
      pending,
      outcome,
      modifications,
      autoExecuted,
    );
  } catch (error) {
    svc.logger.warn(
      `Trust outcome bookkeeping failed after confirmation ${pending.action}: ${error}`,
    );
  }
}

export function getTrustOutcomeForPending(
  pending: PendingAction,
  modifications: Record<string, unknown>,
): TrustOutcome {
  return countMeaningfulModificationFields(pending, modifications) > 0 ? 'edited' : 'accepted';
}

export async function recordTrustOutcomeForPending(
  svc: ChatService,
  userContext: UserContext,
  pending: PendingAction,
  outcome: TrustOutcome,
  modifications: Record<string, unknown>,
  autoExecuted: boolean,
): Promise<void> {
  await svc.gatewayMemory.recordTrustOutcome({
    userId: userContext.userId,
    organizationId: userContext.organizationId,
    outcome,
    actionKind: getTrustActionKind(pending),
    surface: 'meeting_chat',
    toolRisk: getTrustToolRisk(pending),
    provider: getTrustProvider(pending),
    targetType: getTrustTargetType(pending),
    autoExecuted,
    metadata: {
      modificationCount: countMeaningfulModificationFields(pending, modifications),
      isBulkAction: false,
      itemCount: 1,
    },
  });
}

export function withAutonomyMetadata(
  result: Record<string, unknown>,
  decision: AutonomyDecision,
  requiresConfirmation: boolean,
): Record<string, unknown> {
  return {
    ...result,
    autonomyDecision: decision,
    trustLevel: decision.trust.level,
    requiresConfirmation,
  };
}

export function withOptionalAutonomyMetadata(
  result: Record<string, unknown>,
  decision: AutonomyDecision | undefined,
  requiresConfirmation: boolean,
): Record<string, unknown> {
  return decision ? withAutonomyMetadata(result, decision, requiresConfirmation) : result;
}

export function getTrustActionKind(pending: PendingAction): string {
  switch (pending.action) {
    case 'implement':
      return 'task.implement';
    case 'create_calendar_event':
      return 'calendar.create_event';
    case 'create_schedule':
      return 'schedule.create';
    case 'update_calendar_event':
      return 'calendar.update_event';
    case 'delete_calendar_event':
      return 'calendar.delete_event';
    case 'booking_action':
      return `booking.${(pending as PendingBookingAction).payload.kind}`;
    case 'create_email':
      return 'email.create_draft';
    case 'send_slack_message':
      return 'slack.send_message';
    case 'connector_tool_call':
      return pending.payload.mcpName;
    case 'create_notion_page':
      return 'notion.create_page';
    case 'update_notion_page':
      // Distinguish content appends from property/archive changes so trust
      // learning tracks the real underlying operations.
      return (pending as PendingUpdateNotionPage).payload.mode === 'append'
        ? 'notion.append_to_page'
        : 'notion.update_page_properties';
    case 'ingest_company_brain':
      return 'company_brain.ingest';
    case 'correct_company_brain':
      return 'company_brain.correct';
    case 'remove_company_brain':
      return 'company_brain.remove';
    case 'cloud_browser_click':
      return 'cloud_browser.click';
    case 'chrome_click':
      return 'chrome.click';
  }
}

export function getTrustProvider(pending: PendingAction): string {
  switch (pending.action) {
    case 'implement':
      return pending.payload.suggestedProvider ?? 'coding_agent';
    case 'create_calendar_event':
      return pending.payload.provider === 'caldav' ? 'caldav_calendar' : 'outlook_calendar';
    case 'create_schedule':
      return 'collabute';
    case 'update_calendar_event':
      return pending.payload.provider === 'outlook'
        ? 'outlook_calendar'
        : pending.payload.provider === 'caldav'
          ? 'caldav_calendar'
          : 'google_calendar';
    case 'delete_calendar_event':
      return 'caldav_calendar';
    case 'booking_action':
      return pending.payload.provider;
    case 'create_email':
      return 'gmail';
    case 'send_slack_message':
      return 'slack';
    case 'connector_tool_call':
      return pending.payload.providerId;
    case 'create_notion_page':
    case 'update_notion_page':
      return 'notion';
    case 'ingest_company_brain':
    case 'correct_company_brain':
    case 'remove_company_brain':
      return 'collabute';
    case 'cloud_browser_click':
      return 'cloud_browser';
    case 'chrome_click':
      return 'chrome';
  }
}

export function getTrustToolRisk(
  pending: PendingAction,
): 'read' | 'mutate_internal' | 'mutate_external' | 'destructive' {
  switch (pending.action) {
    case 'create_schedule':
    case 'ingest_company_brain':
    case 'correct_company_brain':
      return 'mutate_internal';
    case 'remove_company_brain':
    case 'delete_calendar_event':
      return 'destructive';
    case 'booking_action':
      return pending.payload.kind === 'cancel' ? 'destructive' : 'mutate_external';
    default:
      return 'mutate_external';
  }
}

export function getTrustTargetType(pending: PendingAction): string {
  switch (pending.action) {
    case 'implement':
      return 'task';
    case 'create_schedule':
      return 'schedule';
    case 'create_calendar_event':
    case 'update_calendar_event':
    case 'delete_calendar_event':
      return 'calendar_event';
    case 'booking_action':
      return pending.payload.kind === 'create_scheduling_link' ? 'scheduling_link' : 'booking';
    case 'create_email':
      return 'email';
    case 'send_slack_message':
      return 'slack_message';
    case 'connector_tool_call':
      return 'connector_action';
    case 'create_notion_page':
    case 'update_notion_page':
      return 'notion_page';
    case 'ingest_company_brain':
    case 'correct_company_brain':
    case 'remove_company_brain':
      return 'company_brain_source';
    case 'cloud_browser_click':
    case 'chrome_click':
      return 'web_page';
  }
}

export function countMeaningfulModificationFields(
  _pending: PendingAction,
  modifications: Record<string, unknown>,
): number {
  return Object.values(modifications).filter((value) => value !== undefined).length;
}
