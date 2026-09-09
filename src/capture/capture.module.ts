import { forwardRef, Module } from '@nestjs/common';
import { CalendarModule } from '../calendar/calendar.module';
import { ScheduledJobsModule } from '../scheduled-jobs/scheduled-jobs.module';
import { InngestModule } from '../inngest/inngest.module';
import { InngestService } from '../inngest/inngest.service';
import { CaptureApiModule } from './api/capture-api.module';
import {
  CAPTURE_PROVIDER_ACTIVATION,
  activateCaptureProviders,
  type CaptureProviderActivation,
} from './provider/capture-provider.activation';
import { CalendarCaptureCommandConsumer } from './persistence/calendar-capture-command.consumer';
import { CaptureCommandRepository } from './persistence/capture-command.repository';
import { CaptureReconciliationService } from './reconciliation/capture-reconciliation.service';
import { CapturePersistenceRepository } from './persistence/capture-persistence.repository';
import { CAPTURE_WEBHOOK_STORE } from './persistence/capture-persistence.types';
import { RecallWebhookController } from './webhooks/recall-webhook.controller';
import {
  CAPTURE_WEBHOOK_CONFIG,
  RecallWebhookService,
  captureWebhookConfigFromEnv,
} from './webhooks/recall-webhook.service';
import { captureSchedulerConfigFromEnv } from './scheduler/capture-scheduler.config';
import { CaptureSchedulerRepository } from './scheduler/capture-scheduler.repository';
import { CaptureDispatchWorker } from './scheduler/capture-dispatch.worker';
import { CalendarCaptureAuthorizationResolver } from './scheduler/calendar-capture-authorization.resolver';
import { CaptureSchedulerService } from './scheduler/capture-scheduler.service';
import {
  CAPTURE_AUTHORIZATION_RESOLVER,
  CAPTURE_ATTEMPT_LOOKUP,
  CAPTURE_CLOCK,
  CAPTURE_PROVIDER,
  CAPTURE_SCHEDULER_CONFIG,
  CAPTURE_SCHEDULER_STORE,
} from './scheduler/capture-scheduler.types';
import { CaptureOwnershipRepository } from './ownership/ownership.repository';
import {
  CAPTURE_OWNERSHIP_REPOSITORY,
  CaptureOwnershipService,
} from './ownership/ownership.service';
import {
  CAPTURE_BOT_AUTHORITY_KEYRING,
  CaptureBotAuthoritySealer,
  captureBotAuthorityKeyringFromEnv,
} from './bot-execution/bot-authority-keyring';
import { BotExecutionRepository } from './bot-execution/bot-execution.repository';
import { BotAuthorityLifecycleService } from './bot-execution/bot-authority-lifecycle.service';
import { BOT_AUTHORITY_LIFECYCLE } from './bot-execution/bot-authority-lifecycle.types';
import { BotTerminalizerService } from './bot-execution/bot-terminalizer.service';
import { BOT_TERMINALIZER } from './bot-execution/bot-terminalizer.types';
import {
  CAPTURE_BOT_EXECUTION_CONFIG,
  BotExecutionReservationService,
} from './bot-execution/bot-execution.service';
import {
  BOT_EXECUTION_RESERVATION,
  CALENDAR_BOT_EXECUTION_RESERVATION,
} from './bot-execution/bot-execution.types';
import { TranscriptIngestionJobRepository } from './transcript-ingestion/transcript-ingestion-job.repository';
import {
  TRANSCRIPT_INGESTION_EXECUTOR,
  TRANSCRIPT_INGESTION_EXECUTOR_READY,
  TRANSCRIPT_INGESTION_JOB_STORE,
  TRANSCRIPT_INGESTION_WORKER_CONFIG,
  TranscriptIngestionWorker,
  transcriptIngestionWorkerConfigFromEnv,
  type TranscriptIngestionExecutor,
} from './transcript-ingestion/transcript-ingestion.worker';
import { RecallArtifactClient } from './transcript-ingestion/recall-artifact-client';
import {
  NodePinnedRecallArtifactTransport,
  NodeRecallArtifactDnsResolver,
} from './transcript-ingestion/recall-node-transport';
import {
  recallTranscriptIngestionRuntimeConfigFromEnv,
  type RecallTranscriptIngestionRuntimeConfig,
} from './transcript-ingestion/recall-transcript-ingestion.config';
import { DrizzleRecallTranscriptCanonicalWriter } from './transcript-ingestion/drizzle-recall-transcript-canonical.writer';
import { RecallTranscriptIngestionExecutor } from './transcript-ingestion/recall-transcript-ingestion.executor';
import {
  TRANSCRIPT_REINDEX_OUTBOX,
  TRANSCRIPT_REINDEX_WORKER_CONFIG,
  TranscriptReindexOutboxRepository,
  TranscriptReindexOutboxWorker,
  transcriptReindexWorkerConfigFromEnv,
} from './transcript-ingestion/transcript-reindex-outbox';
import { DrizzleService } from '../database';
import { OrganizationTranscriptionPolicyModule } from '../transcription/organization-transcription-policy.module';
import { OrganizationTranscriptionPolicyService } from '../transcription/organization-transcription-policy.service';
import { BrowserSpeakerAttributionModule } from '../speaker-attribution/browser-speaker-attribution.module';
import {
  BROWSER_SPEAKER_ATTRIBUTION,
  type BrowserSpeakerAttribution,
} from '../speaker-attribution/browser-speaker-attribution.types';

const RECALL_TRANSCRIPT_INGESTION_RUNTIME_CONFIG = Symbol(
  'RECALL_TRANSCRIPT_INGESTION_RUNTIME_CONFIG',
);

const disabledTranscriptIngestionExecutor: TranscriptIngestionExecutor = {
  async execute(): Promise<void> {
    // This binding is deliberately unreachable while the feature is disabled.
    // Replacing it requires the secure artifact transport and canonical writer
    // to be registered together; never silently fall back to provider URLs.
    throw new Error('Recall transcript ingestion executor is not configured');
  },
};

@Module({
  // Calendar reaches WebSocket, which consumes CaptureOwnershipService. Keep
  // this deliberate dependency cycle lazy so Nest can resolve the safe-local
  // fence without constructing either side partially.
  imports: [
    forwardRef(() => CalendarModule),
    forwardRef(() => ScheduledJobsModule),
    forwardRef(() => CaptureApiModule),
    forwardRef(() => InngestModule),
    OrganizationTranscriptionPolicyModule,
    BrowserSpeakerAttributionModule,
  ],
  controllers: [RecallWebhookController],
  providers: [
    CapturePersistenceRepository,
    CaptureSchedulerRepository,
    CaptureSchedulerService,
    CaptureDispatchWorker,
    CaptureReconciliationService,
    CalendarCaptureCommandConsumer,
    CaptureCommandRepository,
    CalendarCaptureAuthorizationResolver,
    CaptureOwnershipRepository,
    BotExecutionRepository,
    BotAuthorityLifecycleService,
    { provide: BOT_AUTHORITY_LIFECYCLE, useExisting: BotAuthorityLifecycleService },
    BotTerminalizerService,
    { provide: BOT_TERMINALIZER, useExisting: BotTerminalizerService },
    BotExecutionReservationService,
    { provide: BOT_EXECUTION_RESERVATION, useExisting: BotExecutionReservationService },
    {
      provide: CALENDAR_BOT_EXECUTION_RESERVATION,
      useExisting: BotExecutionReservationService,
    },
    TranscriptIngestionJobRepository,
    TranscriptIngestionWorker,
    TranscriptReindexOutboxRepository,
    TranscriptReindexOutboxWorker,
    { provide: TRANSCRIPT_REINDEX_OUTBOX, useExisting: TranscriptReindexOutboxRepository },
    {
      provide: TRANSCRIPT_REINDEX_WORKER_CONFIG,
      useFactory: () => transcriptReindexWorkerConfigFromEnv(),
    },
    {
      provide: RECALL_TRANSCRIPT_INGESTION_RUNTIME_CONFIG,
      useFactory: (): RecallTranscriptIngestionRuntimeConfig =>
        recallTranscriptIngestionRuntimeConfigFromEnv(),
    },
    { provide: CAPTURE_OWNERSHIP_REPOSITORY, useExisting: CaptureOwnershipRepository },
    {
      provide: CAPTURE_BOT_AUTHORITY_KEYRING,
      useFactory: () => captureBotAuthorityKeyringFromEnv(),
    },
    {
      provide: CaptureBotAuthoritySealer,
      inject: [CAPTURE_BOT_AUTHORITY_KEYRING],
      useFactory: (keyring: ReturnType<typeof captureBotAuthorityKeyringFromEnv>) =>
        new CaptureBotAuthoritySealer(keyring),
    },
    {
      provide: CAPTURE_BOT_EXECUTION_CONFIG,
      useFactory: () => ({ enabled: process.env.CAPTURE_BOT_EXECUTION_ENABLED === 'true' }),
    },
    {
      provide: CaptureOwnershipService,
      inject: [CAPTURE_OWNERSHIP_REPOSITORY, InngestService],
      useFactory: (repository: CaptureOwnershipRepository, inngest: InngestService) =>
        new CaptureOwnershipService(
          repository,
          {
            masterEnabled: process.env.CAPTURE_OWNERSHIP_ENABLED === 'true',
            shadowMode: process.env.CAPTURE_OWNERSHIP_SHADOW !== 'false',
            providerEnabled: process.env.MEETING_CAPTURE_ENABLED === 'true',
            webBotEnabled: process.env.CAPTURE_OWNERSHIP_WEB_BOT_ENABLED === 'true',
            desktopBotEnabled: process.env.CAPTURE_OWNERSHIP_DESKTOP_BOT_ENABLED === 'true',
          },
          inngest,
        ),
    },
    { provide: CAPTURE_WEBHOOK_STORE, useExisting: CapturePersistenceRepository },
    { provide: TRANSCRIPT_INGESTION_JOB_STORE, useExisting: TranscriptIngestionJobRepository },
    {
      provide: TRANSCRIPT_INGESTION_EXECUTOR,
      inject: [
        RECALL_TRANSCRIPT_INGESTION_RUNTIME_CONFIG,
        DrizzleService,
        BROWSER_SPEAKER_ATTRIBUTION,
      ],
      useFactory: (
        runtime: RecallTranscriptIngestionRuntimeConfig,
        drizzle: DrizzleService,
        browserSpeakerAttribution: BrowserSpeakerAttribution,
      ): TranscriptIngestionExecutor => {
        if (
          !runtime.enabled ||
          !runtime.apiOrigin ||
          !runtime.apiKey ||
          !runtime.emailHmacSecret ||
          !runtime.emailKey ||
          !runtime.emailKeyVersion
        ) {
          return disabledTranscriptIngestionExecutor;
        }
        const client = new RecallArtifactClient(
          {
            apiOrigin: runtime.apiOrigin,
            apiKey: runtime.apiKey,
            allowedDownloadHosts: runtime.downloadHosts,
            requestTimeoutMs: runtime.requestTimeoutMs,
            maxDownloadBytes: runtime.maxArtifactBytes,
            // Recall's signed S3 transcript artifacts are JSON bytes but are
            // served as application/octet-stream. The payload is still
            // bounded and immediately JSON-parsed by the strict executor.
            allowedContentTypes: ['application/json', 'application/octet-stream'],
          },
          new NodePinnedRecallArtifactTransport(),
          new NodeRecallArtifactDnsResolver(),
        );
        const writer = new DrizzleRecallTranscriptCanonicalWriter(
          drizzle,
          {
            hmacSecret: runtime.emailHmacSecret,
            keyVersion: runtime.emailKeyVersion,
            key: runtime.emailKey,
            piiRetentionMs: runtime.piiRetentionMs,
          },
          browserSpeakerAttribution,
        );
        return new RecallTranscriptIngestionExecutor(
          client,
          writer,
          runtime.emailHmacSecret,
          runtime.maxArtifactBytes,
        );
      },
    },
    {
      provide: TRANSCRIPT_INGESTION_EXECUTOR_READY,
      inject: [RECALL_TRANSCRIPT_INGESTION_RUNTIME_CONFIG],
      useFactory: (runtime: RecallTranscriptIngestionRuntimeConfig) => runtime.enabled,
    },
    {
      provide: TRANSCRIPT_INGESTION_WORKER_CONFIG,
      inject: [TRANSCRIPT_INGESTION_EXECUTOR_READY],
      useFactory: (executorReady: boolean) => {
        const config = transcriptIngestionWorkerConfigFromEnv();
        return { ...config, enabled: config.enabled && executorReady };
      },
    },
    { provide: CAPTURE_SCHEDULER_STORE, useExisting: CaptureSchedulerRepository },
    {
      provide: CAPTURE_AUTHORIZATION_RESOLVER,
      useExisting: CalendarCaptureAuthorizationResolver,
    },
    {
      provide: CAPTURE_PROVIDER_ACTIVATION,
      inject: [OrganizationTranscriptionPolicyService],
      useFactory: (transcriptionPolicy: OrganizationTranscriptionPolicyService) =>
        activateCaptureProviders(process.env, undefined, async (organizationId) => {
          const policy = await transcriptionPolicy.resolve(organizationId);
          return policy.language;
        }),
    },
    {
      provide: CAPTURE_PROVIDER,
      inject: [CAPTURE_PROVIDER_ACTIVATION],
      useFactory: (activation: CaptureProviderActivation) => activation.providers,
    },
    {
      provide: CAPTURE_ATTEMPT_LOOKUP,
      inject: [CAPTURE_PROVIDER_ACTIVATION],
      useFactory: (activation: CaptureProviderActivation) => activation.lookup,
    },
    {
      provide: CAPTURE_SCHEDULER_CONFIG,
      useFactory: () => {
        const config = captureSchedulerConfigFromEnv();
        if (config.enabled && (!process.env.API_GATEWAY_URL || !process.env.INTERNAL_SERVICE_KEY)) {
          throw new Error(
            'MEETING_CAPTURE_ENABLED requires API_GATEWAY_URL and INTERNAL_SERVICE_KEY',
          );
        }
        return config;
      },
    },
    { provide: CAPTURE_CLOCK, useFactory: () => () => new Date() },
    RecallWebhookService,
    { provide: CAPTURE_WEBHOOK_CONFIG, useFactory: () => captureWebhookConfigFromEnv() },
  ],
  exports: [
    CaptureSchedulerService,
    CaptureOwnershipService,
    BotExecutionReservationService,
    BOT_EXECUTION_RESERVATION,
  ],
})
export class CaptureModule {}
