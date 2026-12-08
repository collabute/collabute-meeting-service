import { createToolAuthorizationErrorResult, createToolRateLimitErrorResult } from './chat-tools';
import {
  type PendingAction,
  PENDING_ACTION_RESULT_KEY_PREFIX,
  PENDING_ACTION_LOCK_KEY_PREFIX,
  PENDING_ACTION_LOCK_TTL_SECONDS,
  PENDING_ACTION_EXECUTION_KEY_PREFIX,
  PENDING_ACTION_EXECUTION_TTL_SECONDS,
  RETIRED_PENDING_ACTION_MESSAGE,
  PENDING_ACTION_RESULT_TTL_SECONDS,
  PENDING_ACTION_KEY_PREFIX,
  RETIRED_PENDING_ACTIONS,
  type PendingIngestCompanyBrain,
  type PendingCorrectCompanyBrain,
  type PendingConnectorToolCall,
  type PendingCreateNotionPage,
  type PendingUpdateNotionPage,
  type PendingBookingAction,
} from './pending-action.types';
import type { UserContext } from './chat.types';
import { createId } from '@paralleldrive/cuid2';
import { toUserFacingStreamError } from '../common/utils/stream-error';
import type { AutonomyDecision } from '../common';
import {
  withOptionalAutonomyMetadata,
  recordTrustOutcomeForPendingBestEffort,
  getTrustOutcomeForPending,
} from './chat-trust-outcome';
import { type ToolAuthorizationResult, authorizeToolAccess } from './tool-authorization';
import { checkToolRateLimit } from './tool-ratelimit';
import { chromeClickSendLeftToUser, executeChromeClick } from './chat-browser-clicks';
import { executeMacAction } from './chat-mac-actions';
import type { UpdateCalendarEventPayload } from '../calendar/calendar.types';
import { markMeetingActionFiled, executeNotionWrite } from './chat-prepare-actions';
import { CaldavWriteService } from '../calendar/providers/caldav/caldav-write.service';
import type { ChatService } from './chat.service';

/**
 * Running a confirmed pending action exactly once: authorization and rate
 * limits, the execution journal and retained outcomes, the per-action
 * executors, and the continuation message the chat shows afterwards. Split
 * out of ChatService.
 */

export interface ConfirmationExecutionJournal {
  userId: string;
  organizationId: string;
  state: 'started' | 'completed' | 'outcome_unknown';
  startedAt: string;
  result?: Record<string, unknown>;
}

export interface RetainedConfirmationOutcome {
  userId: string;
  organizationId: string;
  result: Record<string, unknown>;
}

export function getPendingActionAuthorizationToolName(action: PendingAction['action']): string {
  switch (action) {
    case 'create_calendar_event':
      return 'prepareCreateCalendarEvent';
    case 'create_schedule':
      return 'prepareCreateSchedule';
    case 'update_calendar_event':
      return 'prepareUpdateCalendarEvent';
    case 'delete_calendar_event':
      return 'prepareDeleteCalendarEvent';
    case 'booking_action':
      return 'prepareBookingAction';
    case 'create_email':
      return 'prepareCreateEmail';
    case 'create_notion_page':
      return 'prepareCreateNotionPage';
    case 'update_notion_page':
      return 'prepareUpdateNotionPage';
    case 'ingest_company_brain':
      return 'prepareCompanyBrainIngestion';
    case 'correct_company_brain':
      return 'prepareCompanyBrainCorrection';
    case 'remove_company_brain':
      return 'prepareCompanyBrainRemoval';
    case 'implement':
      return 'prepareImplementTask';
    case 'cloud_browser_click':
      return 'cloudBrowserClick';
    case 'chrome_click':
      return 'browserClick';
    case 'mac_action':
      return 'macAction';
    default:
      return 'confirmAction';
  }
}

export function getPendingActionRateLimitToolName(action: PendingAction['action']): string {
  switch (action) {
    case 'connector_tool_call':
      return 'connectorToolCall';
    case 'create_calendar_event':
      return 'createCalendarEvent';
    case 'create_schedule':
      return 'createSchedule';
    case 'update_calendar_event':
      return 'updateCalendarEvent';
    case 'delete_calendar_event':
      return 'deleteCalendarEvent';
    case 'booking_action':
      return 'bookingAction';
    case 'create_email':
      return 'createEmail';
    case 'create_notion_page':
      return 'createNotionPage';
    case 'update_notion_page':
      return 'updateNotionPage';
    case 'ingest_company_brain':
      return 'ingestCompanyBrain';
    case 'correct_company_brain':
      return 'correctCompanyBrain';
    case 'remove_company_brain':
      return 'removeCompanyBrain';
    case 'implement':
      return 'prepareImplementTask';
    case 'cloud_browser_click':
      return 'cloudBrowserClick';
    case 'chrome_click':
      return 'browserClick';
    case 'mac_action':
      return 'macAction';
    default:
      return 'confirmAction';
  }
}

/**
 * `letterShown` is the desktop's word that its Letter for this pendingId
 * was on screen for the yes; it never comes from the model's arguments.
 */
export async function executeConfirmAction(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
  letterShown = false,
): Promise<Record<string, unknown>> {
  const pendingId = String(args.pendingId ?? '').trim();
  const confirmed = args.confirmed === true;

  if (!pendingId) {
    return buildConfirmationContinuation(
      pendingId,
      { type: 'task_executed', error: 'Missing pendingId' },
      'failed',
      false,
    );
  }

  if (!svc.redis.isAvailable()) {
    return buildConfirmationContinuation(
      pendingId,
      {
        type: 'task_executed',
        error: 'Confirmation service unavailable',
      },
      'failed',
      true,
    );
  }

  const resultKey = `${PENDING_ACTION_RESULT_KEY_PREFIX}${pendingId}`;
  const retainedResult = await svc.redis.getJSON<RetainedConfirmationOutcome>(resultKey);
  if (retainedResult) {
    return readAuthorizedRetainedConfirmation(retainedResult, userContext, pendingId);
  }

  const lockKey = `${PENDING_ACTION_LOCK_KEY_PREFIX}${pendingId}`;
  const lockOwner = createId();
  const acquired = await svc.redis.setIfNotExists(
    lockKey,
    lockOwner,
    PENDING_ACTION_LOCK_TTL_SECONDS,
  );
  if (!acquired) {
    return buildConfirmationContinuation(
      pendingId,
      { type: 'confirmation_in_progress' },
      'in_progress',
      true,
    );
  }

  const executionKey = `${PENDING_ACTION_EXECUTION_KEY_PREFIX}${pendingId}`;
  let executionAttemptStarted = false;
  let executionStartedAt: string | undefined;
  try {
    // The previous executor may have completed between our first retained-result
    // read and this lock acquisition.
    const resultAfterLock = await svc.redis.getJSON<RetainedConfirmationOutcome>(resultKey);
    if (resultAfterLock) {
      return readAuthorizedRetainedConfirmation(resultAfterLock, userContext, pendingId);
    }

    const existingExecution = await svc.redis.getJSON<ConfirmationExecutionJournal>(executionKey);
    if (existingExecution) {
      if (
        existingExecution.userId !== userContext.userId ||
        existingExecution.organizationId !== userContext.organizationId
      ) {
        return buildConfirmationContinuation(
          pendingId,
          { type: 'task_cancelled', message: 'Unauthorized' },
          'failed',
          false,
        );
      }
      if (existingExecution.state !== 'started' && existingExecution.result) {
        return existingExecution.result;
      }

      const unknown = buildUnknownConfirmationOutcome(pendingId);
      await persistUnknownConfirmationOutcomeBestEffort(
        svc,
        executionKey,
        resultKey,
        pendingId,
        userContext,
        existingExecution.startedAt,
        unknown,
      );
      return unknown;
    }

    const startExecutionAttempt = async (): Promise<void> => {
      executionStartedAt = new Date().toISOString();
      await svc.redis.setJSON(
        executionKey,
        {
          userId: userContext.userId,
          organizationId: userContext.organizationId,
          state: 'started',
          startedAt: executionStartedAt,
        } satisfies ConfirmationExecutionJournal,
        PENDING_ACTION_EXECUTION_TTL_SECONDS,
      );
      executionAttemptStarted = true;
    };

    const result = await executePendingActionOnce(
      svc,
      userContext,
      args,
      startExecutionAttempt,
      letterShown,
    );
    const outcome = classifyConfirmationOutcome(result, confirmed);
    let continuation = buildConfirmationContinuation(
      pendingId,
      result,
      outcome.state,
      outcome.retryable,
    );

    if (executionAttemptStarted && outcome.retryable) {
      continuation = buildUnknownConfirmationOutcome(pendingId);
      await persistUnknownConfirmationOutcomeBestEffort(
        svc,
        executionKey,
        resultKey,
        pendingId,
        userContext,
        executionStartedAt ?? new Date().toISOString(),
        continuation,
      );
      return continuation;
    }

    if (executionAttemptStarted) {
      // The execution journal is the at-most-once boundary. Persist the known
      // result there before consuming the pending action. If this write fails,
      // the prior `started` marker prevents a second side effect.
      await svc.redis.setJSON(
        executionKey,
        {
          userId: userContext.userId,
          organizationId: userContext.organizationId,
          state: 'completed',
          startedAt: executionStartedAt ?? new Date().toISOString(),
          result: continuation,
        } satisfies ConfirmationExecutionJournal,
        PENDING_ACTION_EXECUTION_TTL_SECONDS,
      );
      await retainConfirmationResultBestEffort(svc, resultKey, userContext, continuation);
      await consumePendingConfirmationBestEffort(svc, pendingId);
    } else if (outcome.state === 'cancelled' || result.message === RETIRED_PENDING_ACTION_MESSAGE) {
      // Retain the exact terminal response before consuming the pending action.
      // A repeated approval can then return the same outcome without executing
      // the mutation twice, even if the first HTTP response was lost. A retired
      // task action keeps its "no longer supported" message the same way.
      await svc.redis.setJSON(
        resultKey,
        {
          userId: userContext.userId,
          organizationId: userContext.organizationId,
          result: continuation,
        } satisfies RetainedConfirmationOutcome,
        PENDING_ACTION_RESULT_TTL_SECONDS,
      );
      await svc.redis.del(`${PENDING_ACTION_KEY_PREFIX}${pendingId}`);
    }

    return continuation;
  } catch (error) {
    svc.logger.error(`Confirm action lifecycle error: ${error}`);
    if (executionAttemptStarted) {
      const unknown = buildUnknownConfirmationOutcome(pendingId);
      await persistUnknownConfirmationOutcomeBestEffort(
        svc,
        executionKey,
        resultKey,
        pendingId,
        userContext,
        executionStartedAt ?? new Date().toISOString(),
        unknown,
      );
      return unknown;
    }
    return buildConfirmationContinuation(
      pendingId,
      {
        type: 'task_executed',
        error: toUserFacingStreamError(error),
      },
      'failed',
      true,
    );
  } finally {
    await svc.redis
      .deleteIfValue(lockKey, lockOwner)
      .catch((error) =>
        svc.logger.warn(`Failed to release confirmation lock ${pendingId}: ${error}`),
      );
  }
}

export function buildUnknownConfirmationOutcome(pendingId: string): Record<string, unknown> {
  return buildConfirmationContinuation(
    pendingId,
    {
      type: 'confirmation_outcome_unknown',
      outcomeUncertain: true,
      message:
        'The action may have completed, but its outcome could not be verified. It will not be retried automatically.',
    },
    'failed',
    false,
  );
}

export async function persistUnknownConfirmationOutcomeBestEffort(
  svc: ChatService,
  executionKey: string,
  resultKey: string,
  pendingId: string,
  userContext: UserContext,
  startedAt: string,
  result: Record<string, unknown>,
): Promise<void> {
  await svc.redis
    .setJSON(
      executionKey,
      {
        userId: userContext.userId,
        organizationId: userContext.organizationId,
        state: 'outcome_unknown',
        startedAt,
        result,
      } satisfies ConfirmationExecutionJournal,
      PENDING_ACTION_EXECUTION_TTL_SECONDS,
    )
    .catch((error) =>
      svc.logger.warn(`Failed to retain unknown confirmation outcome ${pendingId}: ${error}`),
    );
  await retainConfirmationResultBestEffort(svc, resultKey, userContext, result);
  await consumePendingConfirmationBestEffort(svc, pendingId);
}

export async function retainConfirmationResultBestEffort(
  svc: ChatService,
  resultKey: string,
  userContext: UserContext,
  result: Record<string, unknown>,
): Promise<void> {
  await svc.redis
    .setJSON(
      resultKey,
      {
        userId: userContext.userId,
        organizationId: userContext.organizationId,
        result,
      } satisfies RetainedConfirmationOutcome,
      PENDING_ACTION_RESULT_TTL_SECONDS,
    )
    .catch((error) => svc.logger.warn(`Failed to retain confirmation result: ${error}`));
}

export async function consumePendingConfirmationBestEffort(
  svc: ChatService,
  pendingId: string,
): Promise<void> {
  await svc.redis
    .del(`${PENDING_ACTION_KEY_PREFIX}${pendingId}`)
    .catch((error) =>
      svc.logger.warn(`Failed to consume terminal confirmation ${pendingId}: ${error}`),
    );
}

export function readAuthorizedRetainedConfirmation(
  retained: RetainedConfirmationOutcome,
  userContext: UserContext,
  pendingId: string,
): Record<string, unknown> {
  if (
    retained.userId === userContext.userId &&
    retained.organizationId === userContext.organizationId
  ) {
    return retained.result;
  }
  return buildConfirmationContinuation(
    pendingId,
    { type: 'task_cancelled', message: 'Unauthorized' },
    'failed',
    false,
  );
}

export function classifyConfirmationOutcome(
  result: Record<string, unknown>,
  confirmed: boolean,
): {
  state: 'succeeded' | 'failed' | 'cancelled';
  retryable: boolean;
} {
  if (!confirmed && result.type === 'task_cancelled' && !result.error) {
    return { state: 'cancelled', retryable: false };
  }

  if (
    result.type === 'task_cancelled' ||
    result.type === 'tool_authorization_error' ||
    // A connector refused before anything ran (not connected, no access).
    result.type === 'connect_prompt' ||
    result.type === 'access_prompt' ||
    result.disabled === true ||
    // A Send left to the user: nothing was pressed, and asking again won't press it.
    result.sendLeftToUser === true ||
    // The Mac said it didn't do it (or never got it): known, not a maybe.
    (result.type === 'mac_action_executed' && result.notDone === true) ||
    (result.type === 'company_brain_executed' &&
      result.action === 'remove' &&
      result.status !== 'removed')
  ) {
    return { state: 'failed', retryable: false };
  }

  if (result.error) {
    return { state: 'failed', retryable: true };
  }

  return { state: 'succeeded', retryable: false };
}

export function buildConfirmationContinuation(
  pendingId: string,
  result: Record<string, unknown>,
  state: 'succeeded' | 'failed' | 'cancelled' | 'in_progress',
  retryable: boolean,
): Record<string, unknown> {
  const message = getConfirmationContinuationMessage(result, state);
  return {
    ...result,
    message,
    continuation: {
      pendingId,
      state,
      message,
      retryable,
      ...(result.outcomeUncertain === true ? { outcomeUncertain: true } : {}),
      ...(state === 'succeeded' || state === 'cancelled' || result.outcomeUncertain === true
        ? { completedAt: new Date().toISOString() }
        : {}),
    },
  };
}

export function getConfirmationContinuationMessage(
  result: Record<string, unknown>,
  state: 'succeeded' | 'failed' | 'cancelled' | 'in_progress',
): string {
  if (typeof result.message === 'string' && result.message.trim()) {
    return result.message.trim();
  }

  if (state === 'in_progress') {
    return 'This action is already in progress. Please wait a moment, then try again.';
  }
  if (state === 'cancelled') {
    return 'Action cancelled.';
  }
  if (state === 'failed') {
    if (typeof result.error === 'string' && result.error.trim()) {
      return result.error.trim();
    }
    return 'The action could not be completed. Please try again.';
  }

  if (result.type === 'company_brain_executed') {
    if (result.action === 'remove') {
      return result.status === 'removed'
        ? 'Removed from the company brain.'
        : 'The company-brain source was not found.';
    }
    const source =
      result.source && typeof result.source === 'object'
        ? (result.source as Record<string, unknown>)
        : {};
    const title =
      typeof source.title === 'string' && source.title.trim() ? `: ${source.title.trim()}` : '';
    return result.action === 'correct'
      ? `Updated in the company brain${title}.`
      : `Saved to the company brain${title}.`;
  }

  if (result.type === 'connector_action_executed') {
    const providerName =
      typeof result.providerName === 'string' && result.providerName.trim()
        ? result.providerName.trim()
        : 'the connected app';
    return `Done in ${providerName}.`;
  }

  const messagesByType: Record<string, string> = {
    calendar_executed: 'Calendar action completed.',
    booking_executed: 'Booking action completed.',
    task_executed: 'Task action completed.',
    notion_page_written: 'Notion action completed.',
    implementation_preview: 'Implementation started.',
  };
  return typeof result.type === 'string' && messagesByType[result.type]
    ? messagesByType[result.type]
    : 'Action completed.';
}

export async function executePendingActionOnce(
  svc: ChatService,
  userContext: UserContext,
  args: Record<string, unknown>,
  onBeforeMutation?: () => Promise<void>,
  letterShown = false,
): Promise<Record<string, unknown>> {
  const pendingId = String(args.pendingId ?? '').trim();
  const confirmed = args.confirmed === true;
  const requestedModifications = (args.modifications as Record<string, unknown>) ?? {};
  const autoExecuted = args.autoExecuted === true;
  const autonomyDecision = args.autonomyDecision as AutonomyDecision | undefined;

  if (!pendingId) {
    return { type: 'task_executed', error: 'Missing pendingId' };
  }

  if (!svc.redis.isAvailable()) {
    return {
      type: 'task_executed',
      error: 'Confirmation service unavailable',
    };
  }

  const pending = await svc.redis.getJSON<PendingAction>(
    `${PENDING_ACTION_KEY_PREFIX}${pendingId}`,
  );

  if (!pending) {
    return {
      type: 'task_cancelled',
      message: 'This action has expired. Please try again.',
    };
  }

  if (pending.userId !== userContext.userId) {
    return { type: 'task_cancelled', message: 'Unauthorized' };
  }

  if (pending.organizationId !== userContext.organizationId) {
    return { type: 'task_cancelled', message: 'Unauthorized' };
  }

  if (RETIRED_PENDING_ACTIONS.has(pending.action)) {
    await svc.redis.del(`${PENDING_ACTION_KEY_PREFIX}${pendingId}`).catch(() => undefined);
    return withOptionalAutonomyMetadata(
      { type: 'task_cancelled', message: RETIRED_PENDING_ACTION_MESSAGE },
      autonomyDecision,
      false,
    );
  }

  // A connector write runs exactly what the user saw in the preview. Edits
  // from the model or the confirm UI are ignored; changing anything needs a
  // fresh prepare_* call and a new preview.
  const modifications = pending.action === 'connector_tool_call' ? {} : requestedModifications;

  // Only the user answers a Mac action, yes or no: the model (and anything
  // on screen steering it) can neither approve nor dismiss one, in any turn.
  if (pending.action === 'mac_action' && args.source === 'model') {
    return {
      type: 'mac_action_executed',
      success: false,
      notConfirmed: true,
      error: confirmed
        ? 'Only the user can approve this, with the button on the card in chat, in the notch or by voice. Ask them the yes/no question and stop; nothing was done.'
        : 'Only the user can turn this down. It stays waiting for their answer; nothing was done.',
    };
  }

  if (!confirmed) {
    await recordTrustOutcomeForPendingBestEffort(
      svc,
      userContext,
      pending,
      'dismissed',
      modifications,
      autoExecuted,
    );
    return withOptionalAutonomyMetadata(
      { type: 'task_cancelled', message: 'Action cancelled by user' },
      autonomyDecision,
      false,
    );
  }

  const requiredToolName = getPendingActionAuthorizationToolName(pending.action);
  const rateLimitedToolName = getPendingActionRateLimitToolName(pending.action);
  // A connector write is checked by the gateway against the user's own
  // connection and write scope when it runs; a stale or empty tool list here
  // must not block it (the gateway answers "not connected" itself).
  const authorization: ToolAuthorizationResult =
    pending.action === 'connector_tool_call'
      ? { allowed: true }
      : authorizeToolAccess(
          requiredToolName,
          userContext,
          await svc.resolveOrganizationToolSettings(userContext),
        );
  if (!authorization.allowed) {
    return withOptionalAutonomyMetadata(
      createToolAuthorizationErrorResult(requiredToolName, authorization.reason),
      autonomyDecision,
      false,
    );
  }
  const rateLimit = await checkToolRateLimit(rateLimitedToolName, userContext.userId, svc.redis);
  if (!rateLimit.allowed) {
    return withOptionalAutonomyMetadata(
      createToolRateLimitErrorResult(rateLimitedToolName, rateLimit.retryAfterMs),
      autonomyDecision,
      false,
    );
  }

  if (pending.action === 'chrome_click') {
    // Refused before anything runs: no execution attempt is recorded and
    // the action isn't used up, so a stray confirm (the model's, in the
    // same voice turn) doesn't spoil the user's yes on the Letter.
    const leftToUser = chromeClickSendLeftToUser(pending.payload, letterShown);
    if (leftToUser) return withOptionalAutonomyMetadata(leftToUser, autonomyDecision, false);
    await onBeforeMutation?.();
    const result = await executeChromeClick(svc, userContext, pending.payload, letterShown);
    return withOptionalAutonomyMetadata(result, autonomyDecision, result.success === true);
  }
  if (pending.action === 'mac_action') {
    // Checked before the attempt is recorded: the held call lives on the
    // socket that held it, and is never sent to another Mac.
    const live = await svc.macAgents
      ?.macControlSocketLive(userContext.userId, pending.payload.socketId)
      .catch(() => false);
    if (!live) {
      return withOptionalAutonomyMetadata(
        {
          type: 'mac_action_executed',
          success: false,
          notDone: true,
          error: 'Your Mac disconnected, so nothing was done. Ask again once it’s back.',
        },
        autonomyDecision,
        false,
      );
    }
    await onBeforeMutation?.();
    const result = await executeMacAction(svc, userContext, pending.payload);
    return withOptionalAutonomyMetadata(result, autonomyDecision, result.success === true);
  }
  if (pending.action === 'cloud_browser_click') {
    if (!svc.cloudBrowser) {
      return { type: 'cloud_browser_executed', success: false, error: 'Cloud browser is off' };
    }
    await onBeforeMutation?.();
    const result = await svc.cloudBrowser.confirmClick({
      ...pending.payload,
      userId: userContext.userId,
    });
    return withOptionalAutonomyMetadata(result, autonomyDecision, result.success === true);
  }
  if (pending.action === 'create_calendar_event' && pending.payload.provider === 'caldav') {
    const payload = pending.payload;
    if (!payload.calendarId) {
      return {
        type: 'calendar_executed',
        action: 'create',
        provider: 'caldav',
        error: 'No calendar selected.',
      };
    }
    await onBeforeMutation?.();
    const written = await svc.caldavWrites.createEvent(
      userContext.userId,
      userContext.organizationId,
      {
        calendarId: payload.calendarId,
        title: payload.title,
        startTime: payload.startTime,
        endTime: payload.endTime,
        timeZone: payload.timeZone,
        description: payload.description,
        location: payload.location,
        attendees: payload.attendees,
      },
    );
    return withOptionalAutonomyMetadata(
      caldavExecutedResult('create', written, payload.calendarName),
      autonomyDecision,
      written.ok,
    );
  }
  if (pending.action === 'create_calendar_event') {
    await onBeforeMutation?.();
    const created = await svc.calendarService.createEvent(userContext.userId, {
      ...pending.payload,
      provider: 'outlook',
    });
    return withOptionalAutonomyMetadata(
      {
        type: 'calendar_executed',
        action: 'create',
        provider: 'outlook',
        event: created,
        error: created ? undefined : 'Failed to create Outlook calendar event.',
      },
      autonomyDecision,
      Boolean(created),
    );
  }
  if (pending.action === 'create_schedule') {
    await onBeforeMutation?.();
    const created = await svc.scheduleClient.createSchedule({
      userId: userContext.userId,
      organizationId: userContext.organizationId,
      ...pending.payload,
    });
    return withOptionalAutonomyMetadata(
      {
        type: 'schedule_executed',
        action: 'create',
        schedule: created,
        error: created ? undefined : 'Failed to create schedule.',
      },
      autonomyDecision,
      Boolean(created),
    );
  }
  if (pending.action === 'update_calendar_event' && pending.payload.provider === 'caldav') {
    const payload = pending.payload;
    const event = payload.calendarEventId
      ? await svc.calendarService.getEventById(userContext.userId, payload.calendarEventId)
      : null;
    if (!event || event.provider !== 'caldav') {
      return {
        type: 'calendar_executed',
        action: 'update',
        provider: 'caldav',
        disabled: true,
        error: 'That event no longer exists.',
      };
    }
    const changes = payload.proposedChanges;
    await onBeforeMutation?.();
    const written = await svc.caldavWrites.updateEvent(
      userContext.userId,
      userContext.organizationId,
      {
        event,
        applyToSeries: payload.applyToSeries === true,
        changes: {
          title: typeof changes.title === 'string' ? changes.title : undefined,
          startTime: typeof changes.startTime === 'string' ? changes.startTime : undefined,
          endTime: typeof changes.endTime === 'string' ? changes.endTime : undefined,
          description: typeof changes.description === 'string' ? changes.description : undefined,
          location: typeof changes.location === 'string' ? changes.location : undefined,
          attendees: Array.isArray(changes.attendees)
            ? (changes.attendees as unknown[]).filter(
                (email): email is string => typeof email === 'string',
              )
            : undefined,
        },
      },
    );
    return withOptionalAutonomyMetadata(
      caldavExecutedResult('update', written, payload.calendarName),
      autonomyDecision,
      written.ok,
    );
  }
  if (pending.action === 'delete_calendar_event') {
    const payload = pending.payload;
    const event = await svc.calendarService.getEventById(
      userContext.userId,
      payload.calendarEventId,
    );
    if (!event || event.provider !== 'caldav') {
      return {
        type: 'calendar_executed',
        action: 'delete',
        provider: 'caldav',
        disabled: true,
        error: 'That event no longer exists.',
      };
    }
    await onBeforeMutation?.();
    const written = await svc.caldavWrites.deleteEvent(
      userContext.userId,
      userContext.organizationId,
      { event, applyToSeries: payload.applyToSeries },
    );
    return withOptionalAutonomyMetadata(
      caldavExecutedResult('delete', written, payload.calendarName),
      autonomyDecision,
      written.ok,
    );
  }
  if (pending.action === 'booking_action') {
    await onBeforeMutation?.();
    const result = await executeBookingAction(svc, userContext, pending.payload);
    if (result.error) return withOptionalAutonomyMetadata(result, autonomyDecision, false);
    return svc.finalizeConfirmedPendingAction(
      userContext,
      pending,
      modifications,
      autoExecuted,
      autonomyDecision,
      result,
    );
  }
  if (pending.action === 'update_calendar_event') {
    if (pending.payload.provider !== 'outlook') {
      return {
        type: 'calendar_executed',
        action: 'update',
        provider: pending.payload.provider,
        disabled: true,
        error: 'Calendar write actions are only enabled for Outlook events.',
      };
    }

    await onBeforeMutation?.();
    const updated = await svc.calendarService.updateEvent(
      userContext.userId,
      pending.payload.externalEventId,
      {
        provider: 'outlook',
        ...pending.payload.proposedChanges,
      } as UpdateCalendarEventPayload,
    );

    return withOptionalAutonomyMetadata(
      {
        type: 'calendar_executed',
        action: 'update',
        provider: 'outlook',
        event: updated,
        error: updated ? undefined : 'Failed to update Outlook calendar event.',
      },
      autonomyDecision,
      Boolean(updated),
    );
  }
  // Email creation is intentionally disabled (read-only Google integration).
  if (pending.action === 'create_email') {
    return {
      type: 'email_executed',
      action: 'send',
      disabled: true,
      error:
        'Gmail actions are disabled. Google integration supports calendar read-only access only.',
    };
  }

  if (pending.action === 'ingest_company_brain' || pending.action === 'correct_company_brain') {
    const payload = pending.payload;
    await onBeforeMutation?.();
    const source = await svc.gatewayMemory.ingestCompanyBrainSource({
      organizationId: userContext.organizationId,
      createdBy: userContext.userId,
      title: payload.title,
      content: payload.content,
      sourceType: payload.sourceType,
      sourceRef: payload.sourceRef,
      meetingId: payload.meetingId,
      tags: payload.tags,
      ...(pending.action === 'ingest_company_brain'
        ? {
            idempotencyKey: (pending as PendingIngestCompanyBrain).payload.idempotencyKey,
          }
        : {
            sourceId: (pending as PendingCorrectCompanyBrain).payload.sourceId,
          }),
    });
    return svc.finalizeConfirmedPendingAction(
      userContext,
      pending,
      modifications,
      autoExecuted,
      autonomyDecision,
      {
        type: 'company_brain_executed',
        action: pending.action === 'ingest_company_brain' ? 'ingest' : 'correct',
        status: source.status,
        source: {
          id: source.id,
          title: source.title,
          sourceType: source.sourceType,
          characterCount: source.characterCount,
          chunkCount: source.chunkCount,
          version: source.version,
        },
      },
    );
  }

  if (pending.action === 'remove_company_brain') {
    await onBeforeMutation?.();
    const result = await svc.gatewayMemory.removeCompanyBrainSource({
      organizationId: userContext.organizationId,
      sourceId: pending.payload.sourceId,
      removedBy: userContext.userId,
    });
    const removalResult = {
      type: 'company_brain_executed',
      action: 'remove',
      status: result.removed ? 'removed' : 'not_found',
      sourceId: result.sourceId,
      message: result.removed ? undefined : 'The company-brain source was not found.',
    };
    if (!result.removed) {
      return removalResult;
    }
    return svc.finalizeConfirmedPendingAction(
      userContext,
      pending,
      modifications,
      autoExecuted,
      autonomyDecision,
      removalResult,
    );
  }

  if (pending.action === 'implement') {
    await onBeforeMutation?.();
    return svc.finalizeConfirmedPendingAction(
      userContext,
      pending,
      modifications,
      autoExecuted,
      autonomyDecision,
      {
        type: 'implementation_preview',
        pendingId,
        confirmationState: 'succeeded',
        taskId: pending.payload.taskId,
        taskKey: pending.payload.taskKey,
        title: pending.payload.title,
        suggestedRepo: pending.payload.suggestedRepo,
        suggestedProvider: pending.payload.suggestedProvider,
        suggestedBranch: pending.payload.suggestedBranch,
        requiresConfirmation: false,
      },
    );
  }

  // --- Remote MCP connector write (e.g. linear.create_issue) ---
  if (pending.action === 'connector_tool_call') {
    const p = (pending as PendingConnectorToolCall).payload;
    await onBeforeMutation?.();
    const result = await svc.mcpToolBridge.callConnectorTool(userContext, p.mcpName, p.arguments, {
      write: true,
    });
    const record =
      result && typeof result === 'object' && !Array.isArray(result)
        ? (result as Record<string, unknown>)
        : { result };
    const prompt = record.type === 'connect_prompt' || record.type === 'access_prompt';
    const failed = prompt || record.type === 'tool_error' || record.isError === true;
    if (!failed && p.meetingActionId) {
      await markMeetingActionFiled(svc, userContext, p.meetingActionId, result);
    }
    return svc.finalizeConfirmedPendingAction(
      userContext,
      pending,
      modifications,
      autoExecuted,
      autonomyDecision,
      {
        ...record,
        type: prompt ? record.type : 'connector_action_executed',
        provider: p.providerId,
        providerName: p.providerName,
        toolName: p.mcpName,
        success: !failed,
        ...(failed && !record.error
          ? {
              error:
                typeof record.message === 'string'
                  ? record.message
                  : `${p.providerName} could not run ${p.mcpName}.`,
            }
          : {}),
      },
    );
  }

  try {
    // --- Notion page create ---
    if (pending.action === 'create_notion_page') {
      const p = (pending as PendingCreateNotionPage).payload;
      await onBeforeMutation?.();
      const result = await executeNotionWrite(svc, userContext, 'notion.create_page', {
        ...(p.parent.kind === 'page'
          ? { parentPageId: p.parent.id }
          : { parentDataSourceId: p.parent.id }),
        title: p.title,
        ...(p.markdown ? { markdown: p.markdown } : {}),
        ...(p.properties ? { properties: p.properties } : {}),
      });
      return svc.finalizeConfirmedPendingAction(
        userContext,
        pending,
        modifications,
        autoExecuted,
        autonomyDecision,
        {
          ...result,
          type: 'notion_page_written',
          action: 'create',
        },
      );
    }

    // --- Notion page update (append or properties) ---
    if (pending.action === 'update_notion_page') {
      const p = (pending as PendingUpdateNotionPage).payload;
      await onBeforeMutation?.();
      const result =
        p.mode === 'append'
          ? await executeNotionWrite(svc, userContext, 'notion.append_to_page', {
              pageId: p.pageId,
              markdown: p.markdown ?? '',
            })
          : await executeNotionWrite(svc, userContext, 'notion.update_page_properties', {
              pageId: p.pageId,
              ...(p.properties ? { properties: p.properties } : {}),
              ...(p.archived !== undefined ? { archived: p.archived } : {}),
            });
      return svc.finalizeConfirmedPendingAction(
        userContext,
        pending,
        modifications,
        autoExecuted,
        autonomyDecision,
        {
          ...result,
          type: 'notion_page_written',
          action: p.mode === 'append' ? 'append' : 'update_properties',
        },
      );
    }

    return withOptionalAutonomyMetadata(
      { type: 'task_cancelled', message: 'Unknown action' },
      autonomyDecision,
      false,
    );
  } catch (error) {
    svc.logger.error(`Confirm action error: ${error}`);
    return withOptionalAutonomyMetadata(
      {
        type: 'task_executed',
        error: toUserFacingStreamError(error),
      },
      autonomyDecision,
      false,
    );
  }
}

export async function finalizeConfirmedPendingAction(
  svc: ChatService,
  userContext: UserContext,
  pending: PendingAction,
  modifications: Record<string, unknown>,
  autoExecuted: boolean,
  autonomyDecision: AutonomyDecision | undefined,
  result: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!result.error) {
    await recordTrustOutcomeForPendingBestEffort(
      svc,
      userContext,
      pending,
      getTrustOutcomeForPending(pending, modifications),
      modifications,
      autoExecuted,
    );
  }

  return withOptionalAutonomyMetadata(result, autonomyDecision, false);
}

export function caldavExecutedResult(
  action: 'create' | 'update' | 'delete',
  written: Awaited<ReturnType<CaldavWriteService['createEvent']>>,
  calendarName: string | undefined,
): Record<string, unknown> {
  if (!written.ok) {
    return {
      type: 'calendar_executed',
      action,
      provider: 'caldav',
      ...(calendarName ? { calendarName } : {}),
      // Refusals and auth/read-only problems will not succeed on retry.
      ...(written.code === 'failed' ? {} : { disabled: true }),
      code: written.code,
      error: written.error,
    };
  }
  const verb = action === 'create' ? 'Added' : action === 'update' ? 'Updated' : 'Deleted';
  return {
    type: 'calendar_executed',
    action,
    provider: 'caldav',
    calendarName: written.event.calendar.name,
    event: written.event,
    message: `${verb} "${written.event.title}" ${action === 'delete' ? 'from' : 'in'} ${written.event.calendar.name}.`,
  };
}

export async function executeBookingAction(
  svc: ChatService,
  userContext: UserContext,
  payload: PendingBookingAction['payload'],
): Promise<Record<string, unknown>> {
  const base = { type: 'booking_executed', action: payload.kind, provider: payload.provider };
  const failure = (result: { code: string; error: string; retryable: boolean }) => ({
    ...base,
    code: result.code,
    error: result.error,
    ...(result.retryable ? {} : { disabled: true }),
    ...(result.code === 'plan_required' ? { fallback: 'create_scheduling_link' } : {}),
  });

  switch (payload.kind) {
    case 'create_scheduling_link': {
      const result = await svc.bookingActions.createSchedulingLink(userContext.userId, {
        provider: payload.provider,
        eventTypeId: payload.eventTypeId ?? '',
        singleUse: payload.singleUse === true,
      });
      if (!result.ok) return failure(result);
      return {
        ...base,
        schedulingUrl: result.schedulingUrl,
        singleUse: result.singleUse,
        eventTypeName: payload.eventTypeName,
        message: `Here is your ${result.singleUse ? 'one-time ' : ''}scheduling link: ${result.schedulingUrl}`,
      };
    }
    case 'book_meeting': {
      if (!payload.invitee || !payload.startTime || !payload.eventTypeId) {
        return { ...base, disabled: true, error: 'The booking details are incomplete.' };
      }
      const result = await svc.bookingActions.bookMeeting(userContext.userId, {
        provider: payload.provider,
        eventTypeId: payload.eventTypeId,
        startTime: payload.startTime,
        invitee: payload.invitee,
        timeZone: payload.timeZone ?? 'UTC',
        guests: payload.guests,
      });
      if (!result.ok) return failure(result);
      return {
        ...base,
        booking: result.booking,
        externalBookingId: result.externalBookingId,
        message: `Booked ${payload.eventTypeName ?? 'the meeting'} with ${payload.invitee.name}.`,
      };
    }
    case 'cancel': {
      const result = await svc.bookingActions.cancelBooking(userContext.userId, {
        bookingId: payload.bookingId ?? '',
        reason: payload.reason,
      });
      if (!result.ok) return failure(result);
      return {
        ...base,
        cancelled: true,
        booking: result.booking,
        message: `Cancelled "${payload.bookingTitle ?? 'the booking'}".`,
      };
    }
    case 'reschedule': {
      const result = await svc.bookingActions.rescheduleBooking(userContext.userId, {
        bookingId: payload.bookingId ?? '',
        startTime: payload.startTime,
        reason: payload.reason,
      });
      if (!result.ok) return failure(result);
      return {
        ...base,
        mode: result.mode,
        booking: result.booking,
        rescheduleUrl: result.rescheduleUrl,
        message:
          result.mode === 'link'
            ? `Share this reschedule link: ${result.rescheduleUrl}`
            : `Rescheduled "${payload.bookingTitle ?? 'the booking'}".`,
      };
    }
  }
}
