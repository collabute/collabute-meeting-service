import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, type RequestUser, ZodValidationPipe } from '../common';
import { InboxClient } from '../common/clients/inbox.client';
import { VoiceTurnService } from '../chat/voice-turn.service';
import { HomeChatHistoryService } from '../chat/home-chat-history.service';
import { finish } from '../inngest/workflows/agent-job.workflow';
import { WebSocketService } from '../websocket/websocket.service';
import { inngest } from '../inngest/inngest.client';
import { agentJobCancel, agentJobDecision } from '../inngest/inngest.events';
import { AgentJobsStore } from './agent-jobs.store';
import { AgentSandboxService } from '../agent-sandbox/agent-sandbox.service';
import { isActiveJob, toAgentJobDto, type AgentJobDto } from './agent-jobs.types';
import {
  MacAgentEventsBodySchema,
  MacAgentJobsService,
  type MacAgentDone,
} from './mac-agent-jobs.service';
import type { AgentJobRecord } from '../database/schema/agent-jobs';

const SteerBodySchema = z.object({ message: z.string().trim().min(1).max(2_000) });

/**
 * Background agent jobs for the signed-in user (GET/POST /api/agent-jobs,
 * proxied from the gateway). Approve, deny and cancel send Inngest events to
 * the job's workflow; cancel also marks the job at once.
 */
@Controller('agent-jobs')
export class AgentJobsController {
  constructor(
    private readonly store: AgentJobsStore,
    private readonly sandbox: AgentSandboxService,
    private readonly macJobs: MacAgentJobsService,
    private readonly voice: VoiceTurnService,
    private readonly homeChat: HomeChatHistoryService,
    private readonly inboxClient: InboxClient,
    private readonly websocket: WebSocketService,
  ) {}

  @Get()
  async list(@CurrentUser() user: RequestUser): Promise<{ jobs: AgentJobDto[] }> {
    const jobs = await this.store.listForUser(user.id);
    return { jobs: jobs.map(toAgentJobDto) };
  }

  @Get(':id')
  async get(@CurrentUser() user: RequestUser, @Param('id') id: string): Promise<AgentJobDto> {
    return toAgentJobDto(await this.ownJob(user, id));
  }

  /** The live view of the job's cloud browser, while it has one. */
  @Get(':id/watch')
  async watch(@CurrentUser() user: RequestUser, @Param('id') id: string): Promise<{ url: string }> {
    const job = await this.ownJob(user, id);
    const url = isActiveJob(job.status) ? await this.sandbox.watchUrl(job.id) : null;
    if (!url) throw new NotFoundException('This job is not using the cloud browser');
    return { url };
  }

  @Post(':id/approve')
  async approve(@CurrentUser() user: RequestUser, @Param('id') id: string): Promise<AgentJobDto> {
    return this.decide(user, id, true);
  }

  @Post(':id/deny')
  async deny(@CurrentUser() user: RequestUser, @Param('id') id: string): Promise<AgentJobDto> {
    return this.decide(user, id, false);
  }

  @Post(':id/cancel')
  async cancel(@CurrentUser() user: RequestUser, @Param('id') id: string): Promise<AgentJobDto> {
    const job = await this.ownJob(user, id);
    if (!isActiveJob(job.status)) return toAgentJobDto(job);
    if (job.executor === 'mac_app') return toAgentJobDto(await this.macJobs.stop(job));
    await inngest.send(agentJobCancel.create({ jobId: job.id }));
    const cancelled = await this.store.update(job.id, {
      status: 'cancelled',
      detail: 'Stopped',
      approval: null,
      finishedAt: new Date(),
    });
    void this.sandbox.closeForJob(job.id).catch(() => undefined);
    return toAgentJobDto(cancelled);
  }

  /** Tells the agent running a job on the user's Mac something new ("add a test too"). */
  @Post(':id/steer')
  async steer(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(SteerBodySchema)) body: z.infer<typeof SteerBodySchema>,
  ): Promise<{ sent: boolean }> {
    const job = await this.ownJob(user, id);
    if (job.executor !== 'mac_app') {
      throw new ConflictException('Only agents on your Mac can take new instructions mid-run.');
    }
    return { sent: await this.macJobs.steer(job, body.message) };
  }

  /**
   * The desktop's reports for a job it runs on the user's Mac: started, steps,
   * questions, usage, and the end. The end gets the line Flow speaks.
   */
  @Post(':id/events')
  async events(
    @CurrentUser() user: RequestUser,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(MacAgentEventsBodySchema))
    body: z.infer<typeof MacAgentEventsBodySchema>,
  ): Promise<AgentJobDto> {
    const job = await this.ownJob(user, id);
    if (job.executor !== 'mac_app') {
      throw new ConflictException('This job does not run on your Mac.');
    }
    const applied = await this.macJobs.applyEvents(job, body.events);
    if (!applied.done) return toAgentJobDto(applied.job);
    return toAgentJobDto(await this.finishMacJob(applied.job, applied.done));
  }

  private async finishMacJob(job: AgentJobRecord, done: MacAgentDone): Promise<AgentJobRecord> {
    if (done.status === 'interrupted') {
      return this.store.update(job.id, {
        status: 'cancelled',
        detail: 'Stopped',
        approval: null,
        finishedAt: new Date(),
      });
    }
    const failed = done.status === 'failed';
    const summary = done.summary?.trim() ?? '';
    const line = await this.voice.jobDoneLine(
      job.instructions,
      failed ? `${summary}\n\nError: ${done.error ?? 'unknown'}` : summary,
      failed,
      job.title,
    );
    // The job's chat is its receipt: the request and what the agent said at the end.
    await this.homeChat
      .appendTurn({
        sessionId: job.conversationId,
        userId: job.userId,
        organizationId: job.organizationId,
        userContent: job.instructions,
        assistantContent:
          summary || (failed ? `It didn't finish: ${done.error ?? 'unknown error'}` : 'Done.'),
      })
      .catch(() => undefined);
    await finish(
      { store: this.store, inboxClient: this.inboxClient, websocket: this.websocket },
      job.id,
      {
        status: failed ? 'failed' : 'done',
        text: summary,
        spoken: line.spoken,
        detail: line.detail || line.title || (failed ? "Couldn't finish" : 'Done'),
        ...(failed
          ? { error: (done.error ?? 'The agent stopped with an error').slice(0, 1000) }
          : {}),
      },
    );
    return (await this.store.get(job.id)) ?? job;
  }

  private async decide(user: RequestUser, id: string, approved: boolean): Promise<AgentJobDto> {
    const job = await this.ownJob(user, id);
    if (job.status !== 'needs_you' || !job.approval) {
      throw new ConflictException('This job is not waiting for an answer.');
    }
    if (job.executor === 'mac_app') return toAgentJobDto(await this.macJobs.decide(job, approved));
    await inngest.send(agentJobDecision.create({ jobId: job.id, approved }));
    // The workflow takes it from here; show the answer straight away.
    const updated = await this.store.update(job.id, {
      status: 'running',
      approval: null,
      detail: approved ? 'Doing it…' : 'Skipping that step…',
    });
    return toAgentJobDto(updated);
  }

  private async ownJob(user: RequestUser, id: string) {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }
    const job = await this.store.getForUser(user.id, id);
    if (!job) throw new NotFoundException('Job not found');
    return job;
  }
}
