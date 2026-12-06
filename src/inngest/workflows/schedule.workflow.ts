import { inngest } from '../inngest.client';
import { scheduleTrigger } from '../inngest.events';
import type { GatewayScheduleClient } from '../../common/clients/gateway-schedule.client';
import type { InboxClient } from '../../common/clients/inbox.client';
import type { ScheduleAgentRunner } from '../../chat/schedule-agent-runner.service';
import type { WebSocketService } from '../../websocket/websocket.service';
import type { UserContext } from '../../chat/chat.types';

export interface ScheduleWorkflowDeps {
  scheduleClient: GatewayScheduleClient;
  agentRunner: ScheduleAgentRunner;
  inboxClient?: InboxClient;
  websocket?: WebSocketService;
}

type ScheduleDeliveryFlags = {
  inbox?: boolean;
  email?: boolean;
};

/**
 * The channels a run delivers to. Inbox is on unless turned off. When no
 * channel is left on (a schedule saved as { inbox: false, imessage: true }
 * before iMessage was removed), the run falls back to the inbox instead of
 * delivering nothing.
 */
export function resolveScheduleDelivery(raw: unknown): { inbox: boolean; email: boolean } {
  const flags =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as ScheduleDeliveryFlags) : {};
  const inbox = flags.inbox !== false;
  const email = flags.email === true;
  return { inbox: inbox || !email, email };
}

/** Gateway rejects longer email descriptions; the full report stays in the app. */
const EMAIL_DESCRIPTION_LIMIT = 4000;

function formatLocalNow(now: Date, timezone: string): string {
  const options: Intl.DateTimeFormatOptions = {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  };
  try {
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone: timezone }).format(now);
  } catch {
    return `${new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' }).format(now)} UTC`;
  }
}

export function buildScheduledRunPrompt(input: {
  scheduleName: string;
  schedulePrompt: string;
  trustMode: string;
  timezone: string;
  readerName: string | null;
  now?: Date;
}): string {
  const firstName = input.readerName?.trim().split(/\s+/)[0] || null;
  const when = formatLocalNow(input.now ?? new Date(), input.timezone);

  return [
    `You're writing "${input.scheduleName}" for ${firstName ?? 'the person who set it up'}. They asked for it to arrive on a schedule, and it's ${when} where they are.`,
    `They'll read it on their phone between other things. Write like a sharp, warm teammate who already did the digging, not like a system reporting on itself.`,
    '',
    'How to write it:',
    '- The first line is "# " plus a specific headline about what matters right now, like "# Two things need you before Monday" or "# Quiet day, nothing is slipping". Never use the routine name, a date, or words like brief, report, update, or summary in it.',
    `- Open with one or two plain sentences${firstName ? ` that greet ${firstName} by first name` : ''} and lead with the most important thing.`,
    '- Then cover only what deserves their attention, most important first. Name the people, tasks, and meetings involved, say why each matters, and say what you would do next. Use short paragraphs, and bullets only for three or more parallel items.',
    "- If nothing needs them, say so in two or three warm sentences and stop. Don't pad a quiet day.",
    // Worded so the injection guard leaves it alone: "run … tool" in one
    // sentence reads to it as a request to call a tool, and this line was
    // being rewritten on every run. The spec checks the whole prompt.
    '- Don\'t describe your process: no "I checked", "the query returned", "this run", "no tasks were changed", names of tools or integrations, or lists of what you couldn\'t verify. If a missing connection actually blocks what they asked for, say so once, in one sentence at the end, with what to connect.',
    '- No section labels like "Summary" or "Coverage gap", no sign-off, and no offers like "Let me know if you want...".',
    '- Aim for under 200 words unless more genuinely needs them.',
    '- If their request below asks for a specific format or tone, follow theirs.',
    '',
    `Trust mode: ${input.trustMode}. Prefer read-only tools unless trust mode is auto_execute and they explicitly authorized writes. If you change anything, say exactly what you changed.`,
    '',
    'Their request:',
    input.schedulePrompt,
  ].join('\n');
}

/**
 * Split the agent's leading "# headline" off the report so it can be the email
 * subject and inbox title. Falls back to the schedule name.
 */
export function splitScheduleReport(
  report: string,
  fallbackTitle: string,
): { title: string; body: string } {
  const trimmed = report.trim();
  const match = /^#{1,3}\s+(.+?)\s*(?:\n|$)/.exec(trimmed);
  if (!match) return { title: fallbackTitle, body: trimmed };

  const title = match[1].replace(/\*\*/g, '').replace(/\s*#+$/, '').trim().slice(0, 200);
  return {
    title: title || fallbackTitle,
    body: trimmed.slice(match[0].length).trim(),
  };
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

      const { schedule, run, user } = loaded;
      const trustMode = schedule.trustMode || data.trustMode || 'auto_execute';
      const delivery = resolveScheduleDelivery(schedule.delivery);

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
            userName: user?.name ?? null,
            organizationName: null,
            role: undefined,
            permissions: [],
          };

          const prompt = buildScheduledRunPrompt({
            scheduleName: schedule.name,
            schedulePrompt: schedule.prompt,
            trustMode,
            timezone: schedule.timezone,
            readerName: user?.name ?? null,
          });

          return deps.agentRunner.run({
            userContext,
            message: prompt,
            conversationId: `schedule_run_${run.id}`,
            inboxDelivery: delivery.inbox,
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

          if (delivery.email) {
            await deps.scheduleClient.deliverRunEmail({
              userId: schedule.userId,
              organizationId: schedule.organizationId,
              scheduleId: schedule.id,
              runId: run.id,
              status: 'failed',
              title: `Schedule failed: ${schedule.name}`,
              description: message.slice(0, EMAIL_DESCRIPTION_LIMIT),
              scheduleName: schedule.name,
              timezone: schedule.timezone,
              recurring: schedule.kind === 'RECURRING',
            });
          }
        });

        return { ok: false, reason: 'agent_failed', error: message };
      }

      await step.run('persist-and-deliver', async () => {
        const { title, body } = splitScheduleReport(agentResult.message, schedule.name);

        await deps.scheduleClient.completeRun(data.runId, {
          status: 'completed',
          output: {
            report: agentResult.message,
            conversationId: agentResult.conversationId,
          },
          steps: agentResult.toolLog,
        });

        if (delivery.inbox && deps.inboxClient?.isAvailable()) {
          const notification = await deps.inboxClient.createNotification({
            userId: schedule.userId,
            organizationId: schedule.organizationId,
            type: 'SYNC_COMPLETED',
            category: 'TICKET_UPDATE',
            title,
            description: body.slice(0, 2000),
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

        if (delivery.email) {
          await deps.scheduleClient.deliverRunEmail({
            userId: schedule.userId,
            organizationId: schedule.organizationId,
            scheduleId: schedule.id,
            runId: run.id,
            status: 'completed',
            title,
            description: body.slice(0, EMAIL_DESCRIPTION_LIMIT),
            scheduleName: schedule.name,
            timezone: schedule.timezone,
            recurring: schedule.kind === 'RECURRING',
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
