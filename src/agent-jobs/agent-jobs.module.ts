import { Module, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ChatModule } from '../chat/chat.module';
import { WebSocketModule } from '../websocket/websocket.module';
import { WebSocketService } from '../websocket/websocket.service';
import { AgentJobRunner } from './agent-job-runner.service';
import { AgentJobsController } from './agent-jobs.controller';
import { AgentJobsStore } from './agent-jobs.store';
import { toAgentJobDto } from './agent-jobs.types';
import { InboxClient } from '../common/clients/inbox.client';

/**
 * Background agent jobs: the API, the runner the Inngest workflow uses, and
 * the push of every job change to the user's desktop.
 */
@Module({
  imports: [ChatModule, WebSocketModule],
  controllers: [AgentJobsController],
  providers: [AgentJobRunner, InboxClient],
  exports: [AgentJobRunner],
})
export class AgentJobsModule implements OnModuleInit, OnModuleDestroy {
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly store: AgentJobsStore,
    private readonly websocket: WebSocketService,
  ) {}

  onModuleInit(): void {
    this.unsubscribe = this.store.onChange((job) => {
      this.websocket.emitAgentJobUpdated(job.userId, toAgentJobDto(job));
    });
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }
}
