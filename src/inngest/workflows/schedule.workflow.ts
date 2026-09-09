import { inngest } from '../inngest.client';
import { scheduleTrigger } from '../inngest.events';
import type { GatewayScheduleClient } from '../../common/clients/gateway-schedule.client';
import type { InboxClient } from '../../common/clients/inbox.client';
import type { CommunicationServiceClient } from '../../common/clients/communication-service.client';
import type { ScheduleAgentRunner } from '../../chat/schedule-agent-runner.service';
import type { WebSocketService } from '../../websocket/websocket.service';
import type { UserContext } from '../../chat/chat.types';

export interface ScheduleWorkflowDeps {
  scheduleClient: GatewayScheduleClient;
  agentRunner: ScheduleAgentRunner;
  inboxClient?: InboxClient;
  websocket?: WebSocketService;
  commsClient?: CommunicationServiceClient;
}

type ScheduleDeliveryFlags = {
  inbox?: boolean;
  email?: boolean;
  slack?: boolean;
  imessage?: boolean;
};

export function formatScheduleRunImessage(name: string, report: string): string {
  const truncated = report.trim().slice(0, 1500);
  return `📋 ${name}\n\n${truncated}`;
}

async function deliverImessage(input: {
  commsClient: CommunicationServiceClient;
  organizationId: string;
  userId: string;
  name: string;
  text: string;
  reason: 'schedule_run' | 'schedule_run_failed';
}): Promise<void> {
  const status = await input.commsClient.getImessageConnectionStatus({
    organizationId: input.organizationId,
    userId: input.userId,
  });

  if (!status.isConnected || !status.isEnabled) {
    return;
  }

  await input.commsClient.sendDirectMessageToUser(
    { organizationId: input.organizationId, userId: input.userId },
    {
      userId: input.userId,
      text: input.text,
      reason: input.reason,
    },
    'imessage',
  );
}

export function createScheduleRunWorkflow(deps: ScheduleWorkflowDeps) {
  return inngest.createFunction(
    {
      id: 'schedule-run',
      retries: 3,
      concurrency: {
        key: 'event.data.organizationId',
        limit: 5,
      },
      checkpointing: false,
      triggers: [scheduleTrigger],
    },
    async ({ event, step }) => {
      const data = event.data;

      // Both calls throw on gateway/auth failures so Inngest retries and the
      // failure is visible, instead of leaving the DB row `pending` forever.
      await step.run('mark-running', async () => {
        await deps.scheduleClient.startRun(data.runId);
      });

      const loaded = await step.run('load-schedule', async () => {
        return deps.scheduleClient.getRun(data.runId);
      });

      // Only a genuine 404: the run (or its schedule) was deleted after dispatch.
      if (!loaded) {
        return { ok: false, reason: 'missing_run' };
      }

      const { schedule, run } = loaded;
      const trustMode = schedule.trustMode || data.trustMode || 'auto_execute';
      const delivery =
        (schedule.delivery as ScheduleDeliveryFlags | null) ?? { inbox: true };

      let agentResult: {
        message: string;
        conversationId: string;
        toolLog: Array<{ type: string; content?: string; error?: string }>;
      };

      try {
        agentResult = await step.run('headless-agent', async () => {
          const userContext: UserContext = {
            userId: schedule.userId,
            organizationId: schedule.organizationId,
            userEmail: '',
            userName: null,
            organizationName: null,
            role: undefined,
            permissions: [],
          };

          const prompt = [
            `You are running a scheduled automation named "${schedule.name}".`,
            `Trust mode: ${trustMode}. Prefer read-only tools unless trust mode is auto_execute and the user explicitly authorized writes.`,
            `Produce a clear status report the user can read in their inbox.`,
            '',
            schedule.prompt,
          ].join('\n');

          return deps.agentRunner.run({
            userContext,
            message: prompt,
            conversationId: `schedule_run_${run.id}`,
            meetingId:
              typeof schedule.context === 'object' &&
              schedule.context &&
              'meetingId' in schedule.context
                ? ((schedule.context as { meetingId?: string | null }).meetingId ?? null)
                : null,
          });
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        // If a deadline exists and is still in the future, wait then notify escalation.
        if (run.deadlineAt && new Date(run.deadlineAt).getTime() > Date.now()) {
          await step.sleepUntil('wait-deadline-escalate', new Date(run.deadlineAt));
        }

        await step.run('persist-failure', async () => {
          await deps.scheduleClient.completeRun(data.runId, {
            status: 'failed',
            error: message,
          });

          if (deps.inboxClient?.isAvailable()) {
            await deps.inboxClient.createNotification({
              userId: schedule.userId,
              organizationId: schedule.organizationId,
              type: 'SYNC_COMPLETED',
              category: 'TICKET_UPDATE',
              title: `Schedule failed: ${schedule.name}`,
              description: message.slice(0, 2000),
              sourceType: 'SYSTEM',
              sourceId: schedule.id,
              actionUrl: `/schedules/${schedule.id}`,
              metadata: {
                kind: 'schedule_run_failed',
                scheduleId: schedule.id,
                runId: run.id,
              },
            });
          }

          if (delivery.imessage === true && deps.commsClient) {
            await deliverImessage({
              commsClient: deps.commsClient,
              organizationId: schedule.organizationId,
              userId: schedule.userId,
              name: schedule.name,
              text: formatScheduleRunImessage(
                `Schedule failed: ${schedule.name}`,
                message,
              ),
              reason: 'schedule_run_failed',
            });
          }

          if (delivery.email === true) {
            await deps.scheduleClient.deliverRunEmail({
              userId: schedule.userId,
              organizationId: schedule.organizationId,
              scheduleId: schedule.id,
              runId: run.id,
              status: 'failed',
              title: `Schedule failed: ${schedule.name}`,
              description: message,
            });
          }
        });

        return { ok: false, reason: 'agent_failed', error: message };
      }

      await step.run('persist-and-deliver', async () => {
        await deps.scheduleClient.completeRun(data.runId, {
          status: 'completed',
          output: {
            report: agentResult.message,
            conversationId: agentResult.conversationId,
          },
          steps: agentResult.toolLog,
        });

        if (delivery.inbox !== false && deps.inboxClient?.isAvailable()) {
          const notification = await deps.inboxClient.createNotification({
            userId: schedule.userId,
            organizationId: schedule.organizationId,
            type: 'SYNC_COMPLETED',
            category: 'TICKET_UPDATE',
            title: `Schedule: ${schedule.name}`,
            description: agentResult.message.slice(0, 2000),
            sourceType: 'SYSTEM',
            sourceId: schedule.id,
            actionUrl: `/schedules/${schedule.id}`,
            metadata: {
              kind: 'schedule_run',
              scheduleId: schedule.id,
              runId: run.id,
              report: agentResult.message,
            },
          });

          if (notification && deps.websocket) {
            deps.websocket.emitInboxNotification(schedule.userId, {
              id: notification.id,
              title: notification.title,
              description: notification.description,
              type: notification.type,
              sourceType: notification.sourceType,
              sourceId: notification.sourceId,
              actionUrl: notification.actionUrl,
              read: notification.read,
              createdAt: notification.createdAt,
              metadata: notification.metadata,
            });
          }
        }

        if (delivery.imessage === true && deps.commsClient) {
          await deliverImessage({
            commsClient: deps.commsClient,
            organizationId: schedule.organizationId,
            userId: schedule.userId,
            name: schedule.name,
            text: formatScheduleRunImessage(schedule.name, agentResult.message),
            reason: 'schedule_run',
          });
        }

        if (delivery.email === true) {
          await deps.scheduleClient.deliverRunEmail({
            userId: schedule.userId,
            organizationId: schedule.organizationId,
            scheduleId: schedule.id,
            runId: run.id,
            status: 'completed',
            title: `Schedule: ${schedule.name}`,
            description: agentResult.message,
          });
        }
      });

      return {
        ok: true,
        scheduleId: schedule.id,
        runId: run.id,
      };
    },
  );
}
