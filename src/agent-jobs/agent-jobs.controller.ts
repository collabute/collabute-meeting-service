import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { CurrentUser, type RequestUser } from '../common';
import { inngest } from '../inngest/inngest.client';
import { agentJobCancel, agentJobDecision } from '../inngest/inngest.events';
import { AgentJobsStore } from './agent-jobs.store';
import { AgentSandboxService } from '../agent-sandbox/agent-sandbox.service';
import { isActiveJob, toAgentJobDto, type AgentJobDto } from './agent-jobs.types';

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

  private async decide(user: RequestUser, id: string, approved: boolean): Promise<AgentJobDto> {
    const job = await this.ownJob(user, id);
    if (job.status !== 'needs_you' || !job.approval) {
      throw new ConflictException('This job is not waiting for an answer.');
    }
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
