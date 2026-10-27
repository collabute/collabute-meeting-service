import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { ConfigModule } from './config';
import { DatabaseModule } from './database';
import { RedisModule } from './redis';
import { CommonModule } from './common';
import { MeetingsModule } from './meetings';
import { TranscriptionModule } from './transcription';
import { AudioModule } from './audio';
import { InngestModule } from './inngest';
import { AiModule } from './ai';
import { WebSocketModule } from './websocket';
import { QaModule } from './qa';
import { CalendarModule } from './calendar';
import { ChatModule } from './chat';
import { AgentJobsModule } from './agent-jobs/agent-jobs.module';
import { AgentSandboxModule } from './agent-sandbox/agent-sandbox.module';
import { ContextGraphModule } from './context-graph';
import { InternalModule } from './internal/internal.module';
import { ScheduledJobsModule } from './scheduled-jobs/scheduled-jobs.module';
import { AppController } from './app.controller';
import { CaptureModule } from './capture/capture.module';

@Module({
  imports: [
    ThrottlerModule.forRoot([
      {
        name: 'short',
        ttl: 1000,
        limit: 10,
      },
      {
        name: 'medium',
        ttl: 10000,
        limit: 50,
      },
      {
        name: 'long',
        ttl: 60000,
        limit: 200,
      },
    ]),
    ConfigModule,
    DatabaseModule,
    RedisModule,
    CommonModule,
    MeetingsModule,
    TranscriptionModule,
    AudioModule,
    InngestModule,
    AiModule,
    WebSocketModule,
    QaModule,
    CalendarModule,
    ChatModule,
    AgentJobsModule,
    AgentSandboxModule,
    ContextGraphModule,
    InternalModule,
    ScheduleModule.forRoot(),
    ScheduledJobsModule,
    CaptureModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
