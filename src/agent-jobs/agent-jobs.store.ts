import { Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { DrizzleService } from '../database';
import {
  agentJobs,
  type AgentJobApproval,
  type AgentJobExecutor,
  type AgentJobRecord,
  type AgentJobStep,
} from '../database/schema/agent-jobs';
import { inngest } from '../inngest/inngest.client';
import { agentJobRun } from '../inngest/inngest.events';
import type { UserContext } from '../chat/chat.types';
import { ACTIVE_JOB_STATUSES, jobConversationId } from './agent-jobs.types';
import { HomeChatHistoryService } from '../chat/home-chat-history.service';

type JobListener = (job: AgentJobRecord) => void;

/** Jobs a user can have running at once; more queue behind them. */
export const MAX_ACTIVE_JOBS_PER_USER = 5;

/**
 * Reads and writes `agent_jobs`. Every write tells the listeners, which push
 * the change to the desktop. Kept free of the websocket module so the chat
 * agent (which starts jobs) can depend on it without an import cycle.
 */
@Injectable()
export class AgentJobsStore {
  private readonly logger = new Logger(AgentJobsStore.name);
  private readonly listeners = new Set<JobListener>();

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly homeChat: HomeChatHistoryService,
  ) {}

  onChange(listener: JobListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Creates the job and starts its workflow. */
  async start(input: {
    userContext: UserContext;
    title: string;
    instructions: string;
    sourceConversationId?: string | null;
    /** `mac_app`: the desktop runs it with an agent on the user's Mac; no workflow is queued. */
    executor?: AgentJobExecutor;
  }): Promise<AgentJobRecord> {
    const active = await this.drizzle.db
      .select({ id: agentJobs.id })
      .from(agentJobs)
      .where(
        and(
          eq(agentJobs.userId, input.userContext.userId),
          inArray(agentJobs.status, [...ACTIVE_JOB_STATUSES]),
        ),
      );
    if (active.length >= MAX_ACTIVE_JOBS_PER_USER) {
      throw new Error(`You already have ${active.length} jobs running. Finish or stop one first.`);
    }

    const [job] = await this.drizzle.db
      .insert(agentJobs)
      .values({
        userId: input.userContext.userId,
        organizationId: input.userContext.organizationId,
        sourceConversationId: input.sourceConversationId ?? null,
        // Replaced right below with one derived from the id.
        conversationId: 'pending',
        title: input.title.trim().slice(0, 120),
        instructions: input.instructions.trim(),
        executor: input.executor ?? 'connector',
        detail: 'Starting…',
      })
      .returning();
    const created = await this.update(job.id, { conversationId: jobConversationId(job.id) });
    // The job's chat is its result; name it after the job so it's easy to
    // find in chat history.
    await this.homeChat
      .ensureSession({
        sessionId: created.conversationId,
        userId: created.userId,
        organizationId: created.organizationId,
        title: created.title,
      })
      .catch((error: unknown) => this.logger.warn(`Could not name the job chat: ${String(error)}`));
    if (created.executor === 'mac_app') return created;

    await inngest.send(
      agentJobRun.create({
        jobId: created.id,
        userId: input.userContext.userId,
        organizationId: input.userContext.organizationId,
        userName: input.userContext.userName ?? null,
        userEmail: input.userContext.userEmail,
        organizationName: input.userContext.organizationName ?? null,
      }),
    );
    return created;
  }

  async get(jobId: string): Promise<AgentJobRecord | null> {
    const [job] = await this.drizzle.db
      .select()
      .from(agentJobs)
      .where(eq(agentJobs.id, jobId))
      .limit(1);
    return job ?? null;
  }

  async getForUser(userId: string, jobId: string): Promise<AgentJobRecord | null> {
    const [job] = await this.drizzle.db
      .select()
      .from(agentJobs)
      .where(and(eq(agentJobs.id, jobId), eq(agentJobs.userId, userId)))
      .limit(1);
    return job ?? null;
  }

  /** Every active job plus the most recent finished ones, newest first. */
  async listForUser(userId: string, limit = 20): Promise<AgentJobRecord[]> {
    return this.drizzle.db
      .select()
      .from(agentJobs)
      .where(eq(agentJobs.userId, userId))
      .orderBy(desc(agentJobs.createdAt))
      .limit(limit);
  }

  async update(
    jobId: string,
    patch: Partial<
      Pick<
        AgentJobRecord,
        | 'conversationId'
        | 'status'
        | 'detail'
        | 'progress'
        | 'steps'
        | 'approval'
        | 'result'
        | 'spokenSummary'
        | 'error'
        | 'startedAt'
        | 'finishedAt'
        | 'sandboxId'
        | 'executor'
        | 'usage'
      >
    >,
  ): Promise<AgentJobRecord> {
    const [job] = await this.drizzle.db
      .update(agentJobs)
      .set(patch)
      .where(eq(agentJobs.id, jobId))
      .returning();
    if (!job) throw new Error(`Agent job ${jobId} not found`);
    this.notify(job);
    return job;
  }

  /** Records a step and makes it the job's current line. */
  async addStep(jobId: string, step: AgentJobStep, progress: number | null): Promise<void> {
    const job = await this.get(jobId);
    if (!job) return;
    const steps = [...(job.steps ?? []), step].slice(-50);
    await this.update(jobId, {
      steps,
      ...(step.status === 'started' ? { detail: step.label } : {}),
      progress,
    });
  }

  async markNeedsYou(jobId: string, approval: AgentJobApproval): Promise<AgentJobRecord> {
    return this.update(jobId, { status: 'needs_you', approval, detail: approval.question });
  }

  private notify(job: AgentJobRecord): void {
    for (const listener of this.listeners) {
      try {
        listener(job);
      } catch (error) {
        this.logger.warn(`Agent job listener failed: ${String(error)}`);
      }
    }
  }
}
