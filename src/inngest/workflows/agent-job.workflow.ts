import { inngest } from '../inngest.client';
import { agentJobCancel, agentJobDecision, agentJobRun } from '../inngest.events';
import type { AgentJobRunner, JobRoundOutcome } from '../../agent-jobs/agent-job-runner.service';
import type { AgentJobsStore } from '../../agent-jobs/agent-jobs.store';
import {
  buildJobPrompt,
  buildResumePrompt,
  summarizeConfirmation,
} from '../../agent-jobs/agent-jobs.types';
import type { ChatService } from '../../chat/chat.service';
import type { UserContext } from '../../chat/chat.types';
import type { VoiceTurnService } from '../../chat/voice-turn.service';
import type { InboxClient } from '../../common/clients/inbox.client';
import type { AgentSandboxService } from '../../agent-sandbox/agent-sandbox.service';
import type { WebSocketService } from '../../websocket/websocket.service';

export interface AgentJobWorkflowDeps {
  store: AgentJobsStore;
  runner: AgentJobRunner;
  chat: ChatService;
  voice: VoiceTurnService;
  inboxClient?: InboxClient;
  websocket?: WebSocketService;
  /** Deletes the job's cloud browser when it ends. */
  sandbox?: AgentSandboxService;
}

/** Rounds of agent work; each approval the user gives starts the next one. */
const MAX_ROUNDS = 4;
/** How long a job waits for the user's OK before giving up on that step. */
const APPROVAL_TIMEOUT = '24h';
const APPROVAL_TTL_SECONDS = 25 * 60 * 60;

/**
 * Runs a background agent job: rounds of the normal chat agent in the job's
 * own chat session. When a round prepares something that needs the user's
 * OK, the job waits (needs_you) for an approve or deny from the desktop,
 * runs the confirmed action, and carries on. Every change is pushed to the
 * desktop through the store; the end also lands in the inbox.
 */
export function createAgentJobWorkflow(deps: AgentJobWorkflowDeps) {
  return inngest.createFunction(
    {
      id: 'agent-job-run',
      retries: 1,
      concurrency: { key: 'event.data.userId', limit: 2 },
      checkpointing: false,
      cancelOn: [{ event: agentJobCancel, if: 'async.data.jobId == event.data.jobId' }],
      triggers: [agentJobRun],
    },
    async ({ event, step }) => {
      const data = event.data;
      const userContext: UserContext = {
        userId: data.userId,
        organizationId: data.organizationId,
        userName: data.userName,
        userEmail: data.userEmail,
        organizationName: data.organizationName,
        role: undefined,
        permissions: [],
      };

      const job = await step.run('start', async () => {
        const current = await deps.store.get(data.jobId);
        // Stopped before it began.
        if (!current || current.status === 'cancelled') return null;
        const started = await deps.store.update(data.jobId, {
          status: 'running',
          startedAt: new Date(),
          detail: 'Working on it…',
          progress: 0.1,
        });
        return {
          conversationId: started.conversationId,
          title: started.title,
          instructions: started.instructions,
        };
      });
      if (!job) return { ok: false, reason: 'cancelled' };

      let message = buildJobPrompt(job.instructions);
      const answers: string[] = [];

      try {
        for (let round = 0; round < MAX_ROUNDS; round += 1) {
          const outcome: JobRoundOutcome = await step.run(`agent-${round}`, () =>
            deps.runner.runRound({
              jobId: data.jobId,
              conversationId: job.conversationId,
              userContext,
              message,
            }),
          );
          // A round that stops for an OK ends with the question; the job's
          // result is what got done, so only answers that finish a round count.
          if (outcome.answer && !outcome.confirmation) answers.push(outcome.answer);

          // A missing integration only sinks the job when nothing got done;
          // after an approved step the work is in, so finish normally.
          if (outcome.connect && round === 0) {
            await step.run('needs-connection', () =>
              finish(deps, data.jobId, {
                status: 'failed',
                text: outcome.answer,
                spoken: `${job.title} needs ${outcome.connect?.name ?? 'an integration'} connected first.`,
                detail: `Connect ${outcome.connect?.name ?? 'the integration'} first`,
              }),
            );
            return { ok: false, reason: 'needs_connection' };
          }

          const confirmation = outcome.confirmation;
          if (!confirmation) break;

          const question = await step.run(`ask-${round}`, async () => {
            // Prepared actions expire after minutes; this one waits on the user.
            await deps.chat.extendPendingAction(confirmation.pendingId, APPROVAL_TTL_SECONDS);
            const spoken = await deps.voice.spokenReply(job.instructions, outcome.answer, true);
            await deps.store.markNeedsYou(data.jobId, {
              pendingId: confirmation.pendingId,
              kind: confirmation.kind,
              question: spoken.spoken,
            });
            return spoken.spoken;
          });

          const decision = await step.waitForEvent(`decision-${round}`, {
            event: agentJobDecision,
            match: 'data.jobId',
            timeout: APPROVAL_TIMEOUT,
          });
          if (!decision) {
            await step.run('approval-timed-out', () =>
              finish(deps, data.jobId, {
                status: 'done',
                text: answers.join('\n\n'),
                spoken: `${job.title}: I waited a day for your OK on "${question}", so I stopped.`,
                detail: 'Stopped: no answer for a day',
              }),
            );
            return { ok: true, reason: 'approval_timeout' };
          }

          const approved = decision.data.approved === true;
          const result = await step.run(`confirm-${round}`, async () => {
            const response = await deps.chat.confirmAction(
              userContext,
              confirmation.pendingId,
              approved,
            );
            return summarizeConfirmation(response);
          });
          message = buildResumePrompt(approved, result);
        }

        await step.run('finish', async () => {
          const text = answers.join('\n\n');
          const line = await deps.voice.jobDoneLine(
            job.instructions,
            answers.at(-1) ?? '',
            false,
            job.title,
          );
          await finish(deps, data.jobId, {
            status: 'done',
            text,
            spoken: line.spoken,
            detail: line.detail || line.title || 'Done',
          });
        });
        return { ok: true };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await step.run('fail', () =>
          finish(deps, data.jobId, {
            status: 'failed',
            text: answers.join('\n\n'),
            spoken: `${job.title} didn't work out. It's in the app.`,
            detail: "Couldn't finish",
            error: reason.slice(0, 1000),
          }),
        );
        return { ok: false, reason: 'failed' };
      }
    },
  );
}

/** Marks the job finished and puts it in the inbox, unless it was stopped. */
export async function finish(
  deps: Pick<AgentJobWorkflowDeps, 'store' | 'inboxClient' | 'websocket' | 'sandbox'>,
  jobId: string,
  outcome: {
    status: 'done' | 'failed';
    text: string;
    spoken: string;
    detail: string;
    error?: string;
  },
): Promise<void> {
  await deps.sandbox?.closeForJob(jobId).catch(() => undefined);
  const current = await deps.store.get(jobId);
  if (!current || current.status === 'cancelled') return;
  const job = await deps.store.update(jobId, {
    status: outcome.status,
    result: { text: outcome.text },
    spokenSummary: outcome.spoken,
    detail: outcome.detail.slice(0, 160),
    progress: 1,
    approval: null,
    error: outcome.error ?? null,
    finishedAt: new Date(),
  });

  if (!deps.inboxClient?.isAvailable()) return;
  const notification = await deps.inboxClient.createNotification({
    userId: job.userId,
    organizationId: job.organizationId,
    type: 'SYNC_COMPLETED',
    category: 'TICKET_UPDATE',
    title: outcome.status === 'done' ? job.title : `Didn't finish: ${job.title}`,
    description: (outcome.text || outcome.spoken).slice(0, 2000),
    sourceType: 'SYSTEM',
    sourceId: job.id,
    actionUrl: `/chat/${job.conversationId}`,
    metadata: { kind: 'agent_job', jobId: job.id, conversationId: job.conversationId },
  });
  if (notification && deps.websocket) {
    deps.websocket.emitInboxNotification(job.userId, {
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
