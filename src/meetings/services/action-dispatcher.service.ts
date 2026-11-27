import { Injectable, NotFoundException, Logger } from '@nestjs/common';
import { and, eq, inArray, lt, notInArray, or, sql } from 'drizzle-orm';
import { DrizzleService } from '../../database/drizzle.service';
import {
  meetingDetectedActions,
  type DetectedActionResultJson,
} from '../../database/schema/meeting-detected-actions';
import {
  CommunicationServiceClient,
  type ServiceCallContext,
} from '../../common/clients/communication-service.client';
import { InboxClient } from '../../common/clients/inbox.client';
import { GatewayScheduleClient } from '../../common/clients/gateway-schedule.client';
import { CalendarSyncService } from '../../calendar/calendar-sync.service';
import { RedisService } from '../../redis';
import { MeetingAccessService, type MeetingViewerContext } from './meeting-access.service';
import { toWireDetectedAction } from '../lib/detected-action.mapper';
import { filedIssueFromConnectorResult } from '../lib/filed-issue';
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

/** Slack lists up to 500 people per call; enough to find a teammate by name. */
const DIRECTORY_LOOKUP_LIMIT = 500;

/** The response for the caller, and what to keep on the row for the meeting trail. */
interface DispatchOutcome {
  response: DetectedActionDispatchResponse;
  stored: DetectedActionResultJson | null;
  /** A handoff to Flow: the action stays a suggestion until Flow acts on it. */
  keepPending?: boolean;
}

/**
 * Kinds that only hand the moment to Flow (the meeting chat) and change
 * nothing themselves, so a repeat dispatch can run again.
 */
const HANDOFF_KINDS = new Set(['ASK_AI', 'CREATE_TASK']);

/**
 * How long Flow may file an action item it was handed. The handoff is what
 * lets a connector create mark the item done, so the model can't name one it
 * was never handed.
 */
const FLOW_HANDOFF_TTL_SECONDS = 24 * 60 * 60;
const FLOW_HANDOFF_KEY_PREFIX = 'flow:handoff:';

/** Action items Flow may still mark filed: never a dismissed or filed one. */
const FILEABLE_STATUSES = ['PENDING', 'DISPATCHING'];

/** An action item handed to Flow, recorded server-side when the user hands it off. */
export interface FlowTaskHandoff {
  actionId: string;
  meetingId: string;
  organizationId: string;
  userId: string;
  title: string;
  /** The chat the action went to, when the handoff knows it. */
  conversationId: string | null;
  handedOffAt: string;
}

function flowHandoffKey(userId: string, actionId: string): string {
  return `${FLOW_HANDOFF_KEY_PREFIX}${userId}:${actionId}`;
}

/** True when a stored result names the issue that was filed. */
function hasFiledIssue(stored: DetectedActionResultJson | null | undefined): boolean {
  return Boolean(stored?.externalTaskKey || stored?.externalTaskUrl);
}

function pending(error: string): DispatchOutcome {
  return {
    response: { success: false, status: 'PENDING', error },
    stored: null,
  };
}

function executed(
  response: Omit<DetectedActionDispatchResponse, 'success' | 'status'>,
  stored: DetectedActionResultJson | null,
): DispatchOutcome {
  return {
    response: { success: true, status: 'EXECUTED', ...response },
    stored,
  };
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
    private readonly commClient: CommunicationServiceClient,
    private readonly inboxClient: InboxClient,
    private readonly scheduleClient: GatewayScheduleClient,
    private readonly calendarService: CalendarSyncService,
    private readonly redis: RedisService,
    private readonly accessService: MeetingAccessService,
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

    // A double click must not send a second message or save a second note.
    // Handoffs to Flow have no side effects, so they can run again. A task
    // that was already filed (through Flow, or by the old task-service path)
    // is done too: show what was filed instead of offering to file it again.
    // A task left DISPATCHING by the old path counts as filed only when it
    // kept the issue it filed; otherwise it was cut off before filing, so it
    // is handed off again.
    const hasSideEffects = !HANDOFF_KINDS.has(action.proposal.kind);
    const taskFiled =
      action.proposal.kind === 'CREATE_TASK' &&
      (row.status === 'EXECUTED' || (row.status === 'DISPATCHING' && hasFiledIssue(row.result)));
    if (taskFiled || (row.status === 'EXECUTED' && hasSideEffects)) {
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

      if (outcome.response.success && !outcome.keepPending) {
        await this.drizzle.db
          .update(meetingDetectedActions)
          .set({
            status: 'EXECUTED',
            result: outcome.stored,
            executedAt: new Date(),
          })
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

  /**
   * The action item this user handed to Flow, or null when they never did,
   * the handoff expired, or the item is no longer open (PENDING or
   * DISPATCHING), since only an open one is marked once filed. Flow links a
   * connector create to an action item only through this record, never on
   * the model's word alone.
   */
  async findFlowTaskHandoff(
    viewer: MeetingViewerContext,
    actionId: string,
  ): Promise<FlowTaskHandoff | null> {
    if (!this.redis.isAvailable()) return null;
    try {
      const handoff = await this.redis.getJSON<FlowTaskHandoff>(
        flowHandoffKey(viewer.userId, actionId),
      );
      if (
        !handoff ||
        handoff.actionId !== actionId ||
        handoff.userId !== viewer.userId ||
        handoff.organizationId !== viewer.organizationId
      ) {
        return null;
      }
      const [row] = await this.drizzle.db
        .select({ status: meetingDetectedActions.status })
        .from(meetingDetectedActions)
        .where(
          and(
            eq(meetingDetectedActions.id, actionId),
            eq(meetingDetectedActions.organizationId, viewer.organizationId),
            eq(meetingDetectedActions.kind, 'CREATE_TASK'),
          ),
        );
      if (!row || !FILEABLE_STATUSES.includes(row.status)) {
        this.logger.warn(
          `Action item ${actionId} is ${row ? row.status : 'gone'}; not linking it to a new issue`,
        );
        return null;
      }
      return handoff;
    } catch (error) {
      this.logger.warn(
        `Could not read the Flow handoff for ${actionId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * Marks an action item EXECUTED once Flow filed it: the user confirmed the
   * connector's create-issue write, and it succeeded. Keeps the issue key and
   * link from the connector's result. The user must still see the meeting,
   * and only an open (PENDING or DISPATCHING) action item is marked. False,
   * with a warning, when any of that doesn't hold.
   */
  async markTaskFiledThroughFlow(
    viewer: MeetingViewerContext,
    actionId: string,
    connectorResult: unknown,
  ): Promise<boolean> {
    const [row] = await this.drizzle.db
      .select({ meetingId: meetingDetectedActions.meetingId })
      .from(meetingDetectedActions)
      .where(
        and(
          eq(meetingDetectedActions.id, actionId),
          eq(meetingDetectedActions.organizationId, viewer.organizationId),
          eq(meetingDetectedActions.kind, 'CREATE_TASK'),
        ),
      );
    if (!row) {
      this.logger.warn(`No action item ${actionId} to mark as filed`);
      return false;
    }

    try {
      await this.accessService.assertViewerCanAccessMeeting(row.meetingId, viewer);
    } catch {
      this.logger.warn(
        `User ${viewer.userId} can't access the meeting of action item ${actionId}; not marking it filed`,
      );
      return false;
    }

    const updated = await this.drizzle.db
      .update(meetingDetectedActions)
      .set({
        status: 'EXECUTED',
        result: filedIssueFromConnectorResult(connectorResult),
        executedAt: new Date(),
      })
      .where(
        and(
          eq(meetingDetectedActions.id, actionId),
          eq(meetingDetectedActions.organizationId, viewer.organizationId),
          eq(meetingDetectedActions.kind, 'CREATE_TASK'),
          inArray(meetingDetectedActions.status, FILEABLE_STATUSES),
        ),
      )
      .returning({ id: meetingDetectedActions.id });
    if (updated.length === 0) {
      this.logger.warn(`Action item ${actionId} is no longer open; not marking it filed`);
      return false;
    }
    await this.redis.del(flowHandoffKey(viewer.userId, actionId)).catch(() => undefined);
    return true;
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
    return {
      success: false,
      status: 'DISPATCHING',
      error: 'This action is already running',
    };
  }

  private async run(
    action: DetectedAction,
    meetingId: string,
    user: RequestUser,
  ): Promise<DispatchOutcome> {
    switch (action.proposal.kind) {
      case 'CREATE_TASK':
        return this.handOffTask(action, meetingId, user);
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

  /**
   * Action items stay suggestions on the meeting. Creating one in Linear is
   * Flow's job: it prepares the issue with the user's Linear connector and the
   * user confirms it there. Nothing is filed from here. The prompt names the
   * action, so Flow can pass it along with the issue it prepares, and the
   * confirmed create marks this action as done (markTaskFiledThroughFlow).
   * The handoff is recorded for this user, so Flow links only an action item
   * it was actually handed.
   */
  private async handOffTask(
    action: DetectedAction,
    meetingId: string,
    user: RequestUser,
  ): Promise<DispatchOutcome> {
    const { proposal, span } = action;
    const details = [
      proposal.body?.trim() || null,
      span.quote ? `From the meeting: "${span.quote}"` : null,
      proposal.assigneeName ? `Owner: ${proposal.assigneeName}` : null,
      proposal.dueDate ? `Due: ${proposal.dueDate}` : null,
    ].filter((line): line is string => Boolean(line));
    const chatPrompt = [
      `Create a Linear issue for this action item: "${proposal.title}".`,
      ...details,
      `Meeting action item id: ${action.id}`,
    ].join('\n');
    // Touch the row first. The meeting's final detection pass replaces only
    // rows nobody touched (updatedAt = createdAt), and Flow marks this one
    // filed by its id, so it must survive. If the pass already replaced it,
    // hand nothing off: filing it would leave the new copy open to be filed
    // a second time.
    const touched = await this.drizzle.db
      .update(meetingDetectedActions)
      .set({ updatedAt: sql`now()` })
      .where(
        and(
          eq(meetingDetectedActions.id, action.id),
          eq(meetingDetectedActions.meetingId, meetingId),
          eq(meetingDetectedActions.organizationId, user.organizationId),
        ),
      )
      .returning({ id: meetingDetectedActions.id });
    if (touched.length === 0) {
      return pending('This action item was updated. Refresh the meeting and try again.');
    }
    await this.recordFlowHandoff(action, meetingId, user);
    // A row a cut-off dispatch of the old task-service path left DISPATCHING
    // is open again, not running. Store that too, or it can't be dismissed.
    const status = action.status === 'DISPATCHING' ? 'PENDING' : action.status;
    if (action.status === 'DISPATCHING') {
      await this.release(action.id, 'PENDING').catch((error: unknown) =>
        this.logger.warn(`Could not reopen stuck action item ${action.id}: ${String(error)}`),
      );
    }
    return {
      response: { success: true, status, chatPrompt },
      stored: null,
      keepPending: true,
    };
  }

  /**
   * Remembers that this user handed the action item to Flow. Without it the
   * issue can still be filed, it just won't mark the action item done.
   */
  private async recordFlowHandoff(
    action: DetectedAction,
    meetingId: string,
    user: RequestUser,
  ): Promise<void> {
    const handoff: FlowTaskHandoff = {
      actionId: action.id,
      meetingId,
      organizationId: user.organizationId,
      userId: user.id,
      title: action.proposal.title,
      // The dispatch comes from the meeting view, before any chat exists.
      conversationId: null,
      handedOffAt: new Date().toISOString(),
    };
    if (!this.redis.isAvailable()) {
      this.logger.warn(`Redis is unavailable; Flow can't mark action item ${action.id} filed`);
      return;
    }
    try {
      await this.redis.setJSON(
        flowHandoffKey(user.id, action.id),
        handoff,
        FLOW_HANDOFF_TTL_SECONDS,
      );
    } catch (error) {
      this.logger.warn(
        `Could not record the Flow handoff for ${action.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async sendMessage(action: DetectedAction, user: RequestUser): Promise<DispatchOutcome> {
    const ctx: ServiceCallContext = {
      organizationId: user.organizationId,
      userId: user.id,
    };
    const request = {
      channel: action.proposal.channel,
      recipientName: action.proposal.recipientName,
    };
    const resolution = resolveMessageTarget(request, await this.loadDirectory(ctx, request));
    if ('error' in resolution) return pending(resolution.error);

    const { target } = resolution;
    const text = action.proposal.body?.trim() || action.proposal.title;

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
    const [slackChannels, slackUsers] = await Promise.all([
      wantsChannel ? this.commClient.listChannels(ctx, true) : null,
      wantsChannel ? null : this.commClient.listUsers(ctx, DIRECTORY_LOOKUP_LIMIT),
    ]);
    return {
      slackChannels: slackChannels?.channels ?? [],
      slackUsers: slackUsers?.users ?? [],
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
