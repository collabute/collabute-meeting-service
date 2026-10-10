import { Injectable, NotFoundException, Logger } from '@nestjs/common';
import { and, eq, lt, notInArray, or } from 'drizzle-orm';
import { DrizzleService } from '../../database/drizzle.service';
import {
  meetingDetectedActions,
  type DetectedActionResultJson,
} from '../../database/schema/meeting-detected-actions';
import { TaskServiceClient } from '../../common/clients/task-service.client';
import {
  CommunicationServiceClient,
  type ServiceCallContext,
} from '../../common/clients/communication-service.client';
import { InboxClient } from '../../common/clients/inbox.client';
import { GatewayScheduleClient } from '../../common/clients/gateway-schedule.client';
import { CalendarSyncService } from '../../calendar/calendar-sync.service';
import { toWireDetectedAction } from '../lib/detected-action.mapper';
import {
  resolveMessageTarget,
  slackChannelMessageUrl,
  type MessageDirectory,
} from '../lib/message-target';
import type { RequestUser } from '../../common';
import type { DetectedAction, DetectedActionDispatchResponse } from '../lib/detected-action.types';

/**
 * A dispatch claim older than this is treated as abandoned (the process died
 * mid-call) and can be taken over. Comfortably above every client timeout.
 */
const CLAIM_TTL_MS = 2 * 60 * 1000;

/** Slack and Teams list up to 500 people per call; enough to find a teammate by name. */
const DIRECTORY_LOOKUP_LIMIT = 500;

/** The response for the caller, and what to keep on the row for the meeting trail. */
interface DispatchOutcome {
  response: DetectedActionDispatchResponse;
  stored: DetectedActionResultJson | null;
}

function pending(error: string): DispatchOutcome {
  return { response: { success: false, status: 'PENDING', error }, stored: null };
}

function executed(
  response: Omit<DetectedActionDispatchResponse, 'success' | 'status'>,
  stored: DetectedActionResultJson | null,
): DispatchOutcome {
  return { response: { success: true, status: 'EXECUTED', ...response }, stored };
}

/** The response a repeat dispatch gets: what the first one produced. */
function responseFromStored(
  stored: DetectedActionResultJson | null,
): DetectedActionDispatchResponse {
  return {
    success: true,
    status: 'EXECUTED',
    externalTaskId: stored?.externalTaskId ?? undefined,
    externalTaskKey: stored?.externalTaskKey ?? undefined,
    externalTaskUrl: stored?.externalTaskUrl ?? undefined,
    messageUrl: stored?.messageUrl ?? undefined,
    messageTarget: stored?.messageTarget ?? undefined,
    noteId: stored?.noteId ?? undefined,
    scheduleId: stored?.scheduleId ?? undefined,
    calendarEventId: stored?.calendarEventId ?? undefined,
  };
}

@Injectable()
export class ActionDispatcherService {
  private readonly logger = new Logger(ActionDispatcherService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly taskClient: TaskServiceClient,
    private readonly commClient: CommunicationServiceClient,
    private readonly inboxClient: InboxClient,
    private readonly scheduleClient: GatewayScheduleClient,
    private readonly calendarService: CalendarSyncService,
  ) {}

  async dispatch(
    meetingId: string,
    actionId: string,
    user: RequestUser,
  ): Promise<DetectedActionDispatchResponse> {
    const [row] = await this.drizzle.db
      .select()
      .from(meetingDetectedActions)
      .where(
        and(
          eq(meetingDetectedActions.id, actionId),
          eq(meetingDetectedActions.meetingId, meetingId),
          eq(meetingDetectedActions.organizationId, user.organizationId),
        ),
      );

    if (!row) throw new NotFoundException('Action not found');

    const action = toWireDetectedAction(row);

    // A double click must not file a second ticket or send a second message.
    // Asking AI has no side effects, so it can run again.
    const hasSideEffects = action.proposal.kind !== 'ASK_AI';
    if (row.status === 'EXECUTED' && hasSideEffects) {
      return responseFromStored(row.result ?? null);
    }

    // Claim the action before any side effect, so two dispatches racing each
    // other can't both run it.
    const releaseTo = row.status === 'DISPATCHING' ? 'PENDING' : row.status;
    if (hasSideEffects && !(await this.claim(row.id, user.organizationId))) {
      return this.inFlightOrDone(row.id, user.organizationId);
    }

    try {
      const outcome = await this.run(action, meetingId, user);

      if (outcome.response.success) {
        await this.drizzle.db
          .update(meetingDetectedActions)
          .set({ status: 'EXECUTED', result: outcome.stored, executedAt: new Date() })
          .where(eq(meetingDetectedActions.id, actionId));
      } else if (hasSideEffects) {
        await this.release(actionId, releaseTo);
      }

      return outcome.response;
    } catch (error) {
      this.logger.error(`Dispatch failed for ${actionId}`, error as Error);
      if (hasSideEffects) {
        await this.release(actionId, releaseTo).catch((releaseError: unknown) =>
          this.logger.warn(`Could not release ${actionId}: ${String(releaseError)}`),
        );
      }
      return pending(error instanceof Error ? error.message : 'Dispatch failed').response;
    }
  }

  /** Atomically marks the action as dispatching; false if someone else holds it. */
  private async claim(actionId: string, organizationId: string): Promise<boolean> {
    const staleBefore = new Date(Date.now() - CLAIM_TTL_MS);
    const claimed = await this.drizzle.db
      .update(meetingDetectedActions)
      .set({ status: 'DISPATCHING' })
      .where(
        and(
          eq(meetingDetectedActions.id, actionId),
          eq(meetingDetectedActions.organizationId, organizationId),
          or(
            notInArray(meetingDetectedActions.status, ['EXECUTED', 'DISPATCHING']),
            and(
              eq(meetingDetectedActions.status, 'DISPATCHING'),
              lt(meetingDetectedActions.updatedAt, staleBefore),
            ),
          ),
        ),
      )
      .returning({ id: meetingDetectedActions.id });
    return claimed.length > 0;
  }

  private async release(actionId: string, status: string): Promise<void> {
    await this.drizzle.db
      .update(meetingDetectedActions)
      .set({ status })
      .where(
        and(
          eq(meetingDetectedActions.id, actionId),
          eq(meetingDetectedActions.status, 'DISPATCHING'),
        ),
      );
  }

  /** What a dispatch that lost the claim reports: the result, or that it's running. */
  private async inFlightOrDone(
    actionId: string,
    organizationId: string,
  ): Promise<DetectedActionDispatchResponse> {
    const [current] = await this.drizzle.db
      .select()
      .from(meetingDetectedActions)
      .where(
        and(
          eq(meetingDetectedActions.id, actionId),
          eq(meetingDetectedActions.organizationId, organizationId),
        ),
      );
    if (current?.status === 'EXECUTED') return responseFromStored(current.result ?? null);
    return { success: false, status: 'DISPATCHING', error: 'This action is already running' };
  }

  private async run(
    action: DetectedAction,
    meetingId: string,
    user: RequestUser,
  ): Promise<DispatchOutcome> {
    switch (action.proposal.kind) {
      case 'CREATE_TASK':
        return this.createTask(action, meetingId, user);
      case 'SEND_MESSAGE':
        return this.sendMessage(action, user);
      case 'LOG_DECISION':
      case 'SAVE_NOTE':
        return this.saveNote(action, meetingId, user);
      case 'ASK_AI':
        return executed(
          {
            chatPrompt: `About this meeting moment — "${action.span.quote}". ${action.proposal.title}`,
          },
          null,
        );
      case 'CREATE_CALENDAR_EVENT':
        return this.createCalendarEvent(action, user);
      case 'CREATE_SCHEDULE':
        return this.createSchedule(action, meetingId, user);
      default:
        return pending('Unknown action kind');
    }
  }

  private async createTask(
    action: DetectedAction,
    meetingId: string,
    user: RequestUser,
  ): Promise<DispatchOutcome> {
    const created = await this.taskClient.createTaskFromAction({
      organizationId: user.organizationId,
      userId: user.id,
      actionId: action.id,
      meetingId,
      title: action.proposal.title,
      description: action.proposal.body?.trim() || action.span.quote || undefined,
      providerType: action.proposal.providerType ?? undefined,
      assigneeExternalId: action.proposal.assigneeExternalId ?? undefined,
      assigneeName: action.proposal.assigneeName ?? undefined,
      dueDate: action.proposal.dueDate ?? undefined,
      sourceSegmentId: action.span.segmentId ?? undefined,
      sourceStartTime: action.span.startTime ?? undefined,
    });
    if (!created.internalTaskId && !created.externalTaskId) {
      return pending(created.error ?? 'Task creation returned no ticket');
    }

    const ticket = {
      externalTaskId: created.externalTaskId,
      externalTaskKey: created.externalTaskKey,
      externalTaskUrl: created.externalTaskUrl,
    };
    return executed(ticket, ticket);
  }

  private async sendMessage(action: DetectedAction, user: RequestUser): Promise<DispatchOutcome> {
    const ctx: ServiceCallContext = { organizationId: user.organizationId, userId: user.id };
    const request = {
      channel: action.proposal.channel,
      recipientName: action.proposal.recipientName,
    };
    const resolution = resolveMessageTarget(request, await this.loadDirectory(ctx, request));
    if ('error' in resolution) return pending(resolution.error);

    const { target } = resolution;
    const text = action.proposal.body?.trim() || action.proposal.title;

    if (target.platform === 'teams' && target.kind === 'user') {
      const sent = await this.commClient.sendTeamsDirectMessage(ctx, target.id, text);
      if (!sent.delivered) {
        return pending(sent.error ?? `Couldn't message ${target.label} in Teams`);
      }
      return executed(
        { messageTarget: target.label },
        {
          channel: 'teams',
          channelId: sent.conversationId ?? null,
          messageTarget: target.label,
        },
      );
    }

    if (target.platform === 'teams') {
      const sent = await this.commClient.sendTeamsMessage(ctx, target.id, text);
      if (!sent.messageId) return pending(sent.error ?? 'Teams did not accept the message');
      return executed(
        { messageTarget: target.label },
        { channel: 'teams', channelId: target.id, messageTarget: target.label },
      );
    }

    const sent = await this.commClient.sendMessage(ctx, target.id, text);
    if (!sent.success || !sent.messageTs) {
      return pending(sent.error ?? 'Slack did not accept the message');
    }
    // A message to a person lands in a DM, whose id Slack reports back.
    const channelId = sent.channelId || target.id;
    const messageUrl = sent.permalink ?? slackChannelMessageUrl(channelId, sent.messageTs);
    return executed(
      { messageUrl: messageUrl ?? undefined, messageTarget: target.label },
      {
        channel: 'slack',
        channelId,
        messageTs: sent.messageTs,
        messageUrl,
        messageTarget: target.label,
      },
    );
  }

  /** Only fetches the lists the request needs. A disconnected platform lists nothing. */
  private async loadDirectory(
    ctx: ServiceCallContext,
    request: { channel?: string | null; recipientName?: string | null },
  ): Promise<MessageDirectory> {
    const wantsChannel = Boolean(request.channel?.trim());
    const [slackChannels, teamsChannels, slackUsers, teamsUsers] = await Promise.all([
      wantsChannel ? this.commClient.listChannels(ctx, true) : null,
      wantsChannel ? this.commClient.listTeamsChannels(ctx) : null,
      wantsChannel ? null : this.commClient.listUsers(ctx, DIRECTORY_LOOKUP_LIMIT),
      wantsChannel ? null : this.commClient.listTeamsUsers(ctx, DIRECTORY_LOOKUP_LIMIT),
    ]);
    return {
      slackChannels: slackChannels?.channels ?? [],
      teamsChannels: teamsChannels?.channels ?? [],
      slackUsers: slackUsers?.users ?? [],
      teamsUsers: teamsUsers?.users ?? [],
    };
  }

  private async saveNote(
    action: DetectedAction,
    meetingId: string,
    user: RequestUser,
  ): Promise<DispatchOutcome> {
    const note = await this.inboxClient.createNoteFromAction({
      organizationId: user.organizationId,
      userId: user.id,
      meetingId,
      title: action.proposal.title,
      body: action.span.quote,
      kind: action.proposal.kind === 'LOG_DECISION' ? 'LOG_DECISION' : 'SAVE_NOTE',
    });
    return executed({ noteId: note.id }, { noteId: note.id });
  }

  private async createCalendarEvent(
    action: DetectedAction,
    user: RequestUser,
  ): Promise<DispatchOutcome> {
    const startTime = action.proposal.runAt;
    if (!startTime) return pending('Calendar event needs a start time (runAt)');

    const endTime =
      action.proposal.endTime ??
      new Date(new Date(startTime).getTime() + 30 * 60 * 1000).toISOString();
    const created = await this.calendarService.createEvent(user.id, {
      provider: 'outlook',
      title: action.proposal.title,
      startTime,
      endTime,
      attendees: action.proposal.attendees ?? undefined,
      description: action.span.quote,
    });
    if (!created) return pending('Failed to create calendar event');

    const calendarEventId =
      typeof created === 'object' && 'id' in created
        ? String((created as { id: string }).id)
        : undefined;
    return executed({ calendarEventId }, { calendarEventId: calendarEventId ?? null });
  }

  private async createSchedule(
    action: DetectedAction,
    meetingId: string,
    user: RequestUser,
  ): Promise<DispatchOutcome> {
    if (!this.scheduleClient.isAvailable()) return pending('Schedule service unavailable');

    const scheduleKind = action.proposal.scheduleKind ?? 'ONE_SHOT';
    const scheduleSpec = action.proposal.rrule
      ? { type: 'rrule' as const, rrule: action.proposal.rrule }
      : action.proposal.runAt
        ? { type: 'once' as const, runAt: action.proposal.runAt }
        : null;
    if (!scheduleSpec) return pending('Schedule needs runAt or rrule');

    const created = await this.scheduleClient.createSchedule({
      userId: user.id,
      organizationId: user.organizationId,
      kind: scheduleKind,
      name: action.proposal.title,
      prompt:
        action.proposal.body ||
        `Follow up on: ${action.proposal.title}\n\nContext from meeting: "${action.span.quote}"`,
      timezone: 'UTC',
      scheduleSpec,
      trustMode: 'auto_execute',
      delivery: { inbox: true },
      source: 'meeting',
      sourceMeetingId: meetingId,
      context: { meetingId },
    });
    if (!created) return pending('Failed to create schedule');

    return executed({ scheduleId: created.id }, { scheduleId: created.id });
  }
}
