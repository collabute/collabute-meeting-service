import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import type { UserContext } from '../chat/chat.types';
import {
  MAC_AGENT_DECISION_EVENT,
  MAC_AGENT_IDS,
  MAC_AGENT_LABELS,
  MAC_AGENT_START_EVENT,
  MAC_AGENT_STEER_EVENT,
  MAC_AGENT_STOP_EVENT,
  MacAgentsService,
  macAgentOfJob,
  type MacAgentId,
  type MacAgentStartPayload,
} from '../chat/client-tools/mac-agents.service';
import type { AgentJobRecord, AgentJobStep } from '../database/schema/agent-jobs';
import { AgentJobsStore } from './agent-jobs.store';
import { isActiveJob } from './agent-jobs.types';

/** What the desktop reports about a run, in order (POST /api/agent-jobs/:id/events). */
export const MacAgentEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('started'), agent: z.enum(MAC_AGENT_IDS) }),
  z.object({
    type: z.literal('step'),
    label: z.string().trim().min(1).max(200),
    status: z.enum(['started', 'complete', 'error']),
    key: z.string().max(40).optional(),
  }),
  z.object({
    type: z.literal('needs_you'),
    /** The desktop's approval id; a decision from another screen names it. */
    approvalId: z.string().min(1).max(100),
    kind: z.string().min(1).max(20),
    question: z.string().trim().min(1).max(400),
  }),
  z.object({ type: z.literal('resumed'), approved: z.boolean() }),
  z.object({
    type: z.literal('usage'),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    costUsd: z.number().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('done'),
    status: z.enum(['completed', 'failed', 'interrupted']),
    summary: z.string().max(20_000).optional(),
    error: z.string().max(2_000).optional(),
  }),
]);

export const MacAgentEventsBodySchema = z.object({
  events: z.array(MacAgentEventSchema).min(1).max(50),
});

export type MacAgentEvent = z.infer<typeof MacAgentEventSchema>;
export type MacAgentDone = Extract<MacAgentEvent, { type: 'done' }>;

/** A job this new may not be in the Mac's report yet. */
const START_GRACE_MS = 60_000;
/** With no Mac connected, a job that reported this recently may still be running. */
const OFFLINE_GRACE_MS = 3 * 60_000;

/** The run has steps but no known total; progress creeps toward done. */
const progressFor = (steps: number) => Math.min(0.9, 0.1 + 0.05 * steps);

/**
 * Agent jobs that run on the user's Mac (executor `mac_app`): the desktop
 * drives Codex, Claude or Grok and reports back. This side creates the job,
 * sends start/steer/stop/decision to the desktop, and turns its reports into
 * job updates, which reach every screen as `agent-job:updated`.
 */
@Injectable()
export class MacAgentJobsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MacAgentJobsService.name);
  private unsubscribe: (() => void) | null = null;
  private readonly offlineTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly store: AgentJobsStore,
    private readonly macAgents: MacAgentsService,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.macAgents.onChange(({ userId, kind }) => {
      if (kind === 'report') {
        void this.reconcile(userId);
        return;
      }
      // The socket may come back; HTTP reports may still arrive. Look again later.
      clearTimeout(this.offlineTimers.get(userId));
      const timer = setTimeout(() => {
        this.offlineTimers.delete(userId);
        void this.reconcile(userId);
      }, OFFLINE_GRACE_MS + 5_000);
      timer.unref?.();
      this.offlineTimers.set(userId, timer);
    });
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
    for (const timer of this.offlineTimers.values()) clearTimeout(timer);
  }

  /**
   * Fails Mac jobs whose run is gone: no connected Mac is running them (the
   * app quit or restarted), or no Mac has been connected for a few minutes
   * (it went to sleep or offline). Flow says why.
   */
  async reconcile(userId: string, now = Date.now()): Promise<number> {
    try {
      const live = await this.macAgents.live(userId);
      // An older desktop doesn't say what it runs; leave its jobs alone.
      if (live.some((presence) => presence.activeJobs === undefined)) return 0;
      const running = new Set(live.flatMap((presence) => presence.activeJobs ?? []));
      const jobs = (await this.store.listForUser(userId, 20)).filter(
        (job) => job.executor === 'mac_app' && isActiveJob(job.status) && !running.has(job.id),
      );
      let failed = 0;
      for (const job of jobs) {
        if (now - job.createdAt.getTime() < START_GRACE_MS) continue;
        if (live.length === 0 && now - job.updatedAt.getTime() < OFFLINE_GRACE_MS) continue;
        const agent = job.title.split(' · ')[0] || 'The agent';
        const reason =
          live.length === 0
            ? `Your Mac went offline while ${agent} was working, so it stopped.`
            : `The Collabute app closed while ${agent} was working, so it stopped.`;
        await this.store.update(job.id, {
          status: 'failed',
          detail: live.length === 0 ? 'Your Mac went offline' : 'The app closed mid-run',
          error: reason,
          spokenSummary: reason,
          approval: null,
          progress: 1,
          finishedAt: new Date(now),
        });
        failed += 1;
      }
      if (failed) this.logger.log(`[MacAgents] ${failed} job(s) lost their run`);
      return failed;
    } catch (error) {
      this.logger.warn(`[MacAgents] reconcile failed: ${String(error)}`);
      return 0;
    }
  }

  async start(input: {
    userContext: UserContext;
    agent: MacAgentId;
    /** Optional in computer mode. */
    project?: string;
    mode?: 'code' | 'computer';
    title: string;
    task: string;
    sourceConversationId?: string | null;
    /** An earlier Mac job this follows up on. */
    continues?: AgentJobRecord;
  }): Promise<AgentJobRecord> {
    const label = MAC_AGENT_LABELS[input.agent];
    const job = await this.store.start({
      userContext: input.userContext,
      title: `${label} · ${input.title.trim()}`,
      instructions: input.task,
      sourceConversationId: input.sourceConversationId,
      executor: 'mac_app',
    });
    const payload: MacAgentStartPayload = {
      jobId: job.id,
      agent: input.agent,
      title: input.title.trim(),
      task: input.task.trim(),
      ...(input.project ? { project: input.project } : {}),
      ...(input.mode === 'computer' ? { mode: 'computer' as const } : {}),
      ...(input.continues
        ? {
            continues: input.continues.id,
            previous: {
              task: input.continues.instructions.slice(0, 10_000),
              ...(input.continues.result?.text
                ? { summary: input.continues.result.text.slice(0, 20_000) }
                : {}),
            },
          }
        : {}),
    };
    const sent = await this.macAgents
      .send(input.userContext.userId, MAC_AGENT_START_EVENT, payload)
      .catch(() => false);
    if (!sent) {
      return this.store.update(job.id, {
        status: 'failed',
        detail: 'Your Mac went offline',
        error: 'The desktop app was not connected',
        progress: 1,
        finishedAt: new Date(),
      });
    }
    return this.store.update(job.id, {
      detail: input.continues
        ? macAgentOfJob(input.continues) === input.agent
          ? `${label} is picking up where it left off…`
          : `${label} is taking over the earlier work…`
        : input.project
          ? `Starting ${label} in ${input.project}…`
          : `Starting ${label}…`,
    });
  }

  /** Passes the user's words to the running agent. */
  async steer(job: AgentJobRecord, message: string): Promise<boolean> {
    if (job.executor !== 'mac_app' || !isActiveJob(job.status)) return false;
    const sent = await this.macAgents.send(job.userId, MAC_AGENT_STEER_EVENT, {
      jobId: job.id,
      message: message.trim(),
    });
    if (sent) {
      await this.store.addStep(
        job.id,
        {
          label: `You: ${message.trim().slice(0, 150)}`,
          status: 'complete',
          key: 'steer',
          at: new Date().toISOString(),
        },
        job.progress,
      );
    }
    return sent;
  }

  async stop(job: AgentJobRecord): Promise<AgentJobRecord> {
    if (!isActiveJob(job.status)) return job;
    await this.macAgents
      .send(job.userId, MAC_AGENT_STOP_EVENT, { jobId: job.id })
      .catch(() => false);
    return this.store.update(job.id, {
      status: 'cancelled',
      detail: 'Stopped',
      approval: null,
      finishedAt: new Date(),
    });
  }

  /** The user answered the run's question here (notch, phone, chat): tell the Mac. */
  async decide(job: AgentJobRecord, approved: boolean): Promise<AgentJobRecord> {
    const approvalId = job.approval?.pendingId;
    await this.macAgents
      .send(job.userId, MAC_AGENT_DECISION_EVENT, { jobId: job.id, approvalId, approved })
      .catch(() => false);
    return this.store.update(job.id, {
      status: 'running',
      approval: null,
      detail: approved ? 'Doing it…' : 'Skipping that step…',
    });
  }

  /**
   * Applies the desktop's reports to the job. A `done` report is returned for
   * the caller to finish the job with (spoken line, inbox); everything else is
   * written here. Reports for a job that already ended are ignored.
   */
  async applyEvents(
    job: AgentJobRecord,
    events: MacAgentEvent[],
  ): Promise<{ job: AgentJobRecord; done: MacAgentDone | null }> {
    if (!isActiveJob(job.status)) return { job, done: null };
    let steps: AgentJobStep[] = [...(job.steps ?? [])];
    const patch: Parameters<AgentJobsStore['update']>[1] = {};
    let done: MacAgentDone | null = null;
    const now = new Date().toISOString();

    for (const event of events) {
      switch (event.type) {
        case 'started':
          patch.status = 'running';
          patch.startedAt = job.startedAt ?? new Date();
          patch.detail = `${MAC_AGENT_LABELS[event.agent]} is on it`;
          patch.progress = 0.1;
          break;
        case 'step':
          steps = [...steps, { label: event.label, status: event.status, key: event.key, at: now }];
          if (event.status === 'started') patch.detail = event.label;
          patch.progress = progressFor(steps.length);
          break;
        case 'needs_you':
          patch.status = 'needs_you';
          patch.approval = {
            pendingId: event.approvalId,
            kind: event.kind,
            question: event.question,
          };
          patch.detail = event.question;
          break;
        case 'resumed':
          patch.status = 'running';
          patch.approval = null;
          patch.detail = event.approved ? 'Doing it…' : 'Skipping that step…';
          break;
        case 'usage':
          patch.usage = {
            ...(job.usage ?? {}),
            ...(event.inputTokens === undefined ? {} : { inputTokens: event.inputTokens }),
            ...(event.outputTokens === undefined ? {} : { outputTokens: event.outputTokens }),
            ...(event.costUsd === undefined ? {} : { costUsd: event.costUsd }),
          };
          break;
        case 'done':
          done = event;
          break;
      }
    }
    if (steps.length !== (job.steps ?? []).length) patch.steps = steps.slice(-50);
    const updated = Object.keys(patch).length > 0 ? await this.store.update(job.id, patch) : job;
    if (done) this.logger.log(`[MacAgents] job ${job.id} ended: ${done.status}`);
    return { job: updated, done };
  }
}
