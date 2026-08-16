import { Injectable, NotFoundException, Logger } from '@nestjs/common';
import { eq, and } from 'drizzle-orm';
import { DrizzleService } from '../../database/drizzle.service';
import { meetingDetectedActions } from '../../database/schema/meeting-detected-actions';
import { TaskServiceClient } from '../../common/clients/task-service.client';
import { CommunicationServiceClient } from '../../common/clients/communication-service.client';
import { InboxClient } from '../../common/clients/inbox.client';
import { GatewayScheduleClient } from '../../common/clients/gateway-schedule.client';
import { CalendarSyncService } from '../../calendar/calendar-sync.service';
import { toWireDetectedAction } from '../lib/detected-action.mapper';
import type { RequestUser } from '../../common';
import type { DetectedActionDispatchResponse } from '../lib/detected-action.types';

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

    try {
      let result: DetectedActionDispatchResponse;

      switch (action.proposal.kind) {
        case 'CREATE_TASK': {
          const created = await this.taskClient.createTaskFromAction({
            organizationId: user.organizationId,
            userId: user.id,
            meetingId,
            title: action.proposal.title,
            assigneeName: action.proposal.assigneeName ?? undefined,
            dueDate: action.proposal.dueDate ?? undefined,
            sourceQuote: action.span.quote,
          });
          if (!created?.externalTaskId) {
            result = { success: false, status: 'PENDING', error: 'Task creation returned no task id' };
          } else {
            result = {
              success: true,
              status: 'EXECUTED',
              externalTaskId: created.externalTaskId,
              externalTaskKey: created.externalTaskKey,
              externalTaskUrl: created.externalTaskUrl,
            };
          }
          break;
        }

        case 'SEND_MESSAGE': {
          const sent = await this.commClient.sendMessageFromAction({
            organizationId: user.organizationId,
            userId: user.id,
            channel: action.proposal.channel ?? undefined,
            recipientName: action.proposal.recipientName ?? undefined,
            text: action.proposal.title,
          });
          if (!sent?.messageUrl) {
            result = { success: false, status: 'PENDING', error: 'Message send returned no message url' };
          } else {
            result = { success: true, status: 'EXECUTED', messageUrl: sent.messageUrl };
          }
          break;
        }

        case 'LOG_DECISION':
        case 'SAVE_NOTE': {
          const note = await this.inboxClient.createNoteFromAction({
            organizationId: user.organizationId,
            userId: user.id,
            meetingId,
            title: action.proposal.title,
            body: action.span.quote,
            kind: action.proposal.kind,
          });
          result = { success: true, status: 'EXECUTED', noteId: note.id };
          break;
        }

        case 'ASK_AI': {
          result = {
            success: true,
            status: 'EXECUTED',
            chatPrompt: `About this meeting moment — "${action.span.quote}". ${action.proposal.title}`,
          };
          break;
        }

        case 'CREATE_CALENDAR_EVENT': {
          const startTime = action.proposal.runAt;
          if (!startTime) {
            result = {
              success: false,
              status: 'PENDING',
              error: 'Calendar event needs a start time (runAt)',
            };
            break;
          }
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
          if (!created) {
            result = {
              success: false,
              status: 'PENDING',
              error: 'Failed to create calendar event',
            };
          } else {
            result = {
              success: true,
              status: 'EXECUTED',
              calendarEventId:
                typeof created === 'object' && created && 'id' in created
                  ? String((created as { id: string }).id)
                  : undefined,
            };
          }
          break;
        }

        case 'CREATE_SCHEDULE': {
          if (!this.scheduleClient.isAvailable()) {
            result = {
              success: false,
              status: 'PENDING',
              error: 'Schedule service unavailable',
            };
            break;
          }

          const scheduleKind = action.proposal.scheduleKind ?? 'ONE_SHOT';
          const scheduleSpec = action.proposal.rrule
            ? ({ type: 'rrule' as const, rrule: action.proposal.rrule })
            : action.proposal.runAt
              ? ({ type: 'once' as const, runAt: action.proposal.runAt })
              : null;

          if (!scheduleSpec) {
            result = {
              success: false,
              status: 'PENDING',
              error: 'Schedule needs runAt or rrule',
            };
            break;
          }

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

          if (!created) {
            result = {
              success: false,
              status: 'PENDING',
              error: 'Failed to create schedule',
            };
          } else {
            result = {
              success: true,
              status: 'EXECUTED',
              scheduleId: created.id,
            };
          }
          break;
        }

        default: {
          result = { success: false, status: 'PENDING', error: 'Unknown action kind' };
        }
      }

      if (result.success) {
        await this.drizzle.db
          .update(meetingDetectedActions)
          .set({ status: 'EXECUTED' })
          .where(eq(meetingDetectedActions.id, actionId));
      }

      return result;
    } catch (error) {
      this.logger.error(`Dispatch failed for ${actionId}`, error as Error);
      return {
        success: false,
        status: 'PENDING',
        error: error instanceof Error ? error.message : 'Dispatch failed',
      };
    }
  }
}
