import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { serve } from 'inngest/express';
import { json, urlencoded, type Request, type Response, type NextFunction } from 'express';
import { pino } from 'pino';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AppModule } from './app.module';
import {
  CAPTURE_WEBHOOK_CONFIG,
  type CaptureWebhookRuntimeConfig,
} from './capture/webhooks/recall-webhook.service';
import { registerRecallWebhookRawBody } from './capture/webhooks/recall-webhook.raw-body';
import { inngest } from './inngest/inngest.client';
import { createInngestFunctions } from './inngest/inngest.functions';
import { syncInngestApp } from './inngest/inngest-sync';
import { inngestServePathFromEnv } from './inngest/inngest-config';
import { inngestStreamingEnabledFromEnv } from './inngest/meeting-processing-config';
import { TranscriptionService } from './transcription';
import { DrizzleService } from './database';
import { MeetingAiService, PosthogAnalyticsService } from './ai';
import { CalendarSyncService } from './calendar/calendar-sync.service';
import { CalendarNotificationService } from './calendar/calendar-notification.service';
import { WebSocketService } from './websocket/websocket.service';
import { AppWebSocketGateway } from './websocket/websocket.gateway';
import { RedisIoAdapter } from './websocket/redis-io.adapter';
import { RedisService } from './redis/redis.service';
import { ContextGraphPublisherService, DecisionExtractorService } from './context-graph';
import { ActionDetectorService } from './context-graph/action-detector.service';
import { QualityAnalyzerService } from './meetings/services/quality-analyzer.service';
import { ShareGeneratorService } from './meetings/services/share-generator.service';
import { MeetingSearchService } from './meetings/services/meeting-search.service';
import { InboxClient } from './common/clients/inbox.client';
import { GatewayScheduleClient } from './common/clients/gateway-schedule.client';
import { CommunicationServiceClient } from './common/clients/communication-service.client';
import { ScheduleAgentRunner } from './chat/schedule-agent-runner.service';
import { ChatService } from './chat/chat.service';
import { VoiceTurnService } from './chat/voice-turn.service';
import { AgentJobsStore } from './agent-jobs/agent-jobs.store';
import { AgentJobRunner } from './agent-jobs/agent-job-runner.service';
import { AgentSandboxService } from './agent-sandbox/agent-sandbox.service';
import { PinoLoggerService } from './common/services/pino-logger.service';

const WS_DRAIN_TIMEOUT_MS = 15_000;
const SHUTDOWN_DEADLINE_MS = 25_000;

function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

async function bootstrap() {
  const logger = pino({
    transport:
      process.env.NODE_ENV === 'production'
        ? undefined
        : {
            target: 'pino-pretty',
            options: {
              colorize: true,
              singleLine: true,
              translateTime: 'HH:MM:ss Z',
              ignore: 'pid,hostname',
            },
          },
    level: process.env.LOG_LEVEL || 'info',
  });

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
  });

  app.useLogger(new PinoLoggerService(logger));

  const redis = app.get(RedisService);
  const wsPubClient = redis.createDedicatedConnection('meeting-ws-adapter-pub');
  const wsSubClient = redis.createDedicatedConnection('meeting-ws-adapter-sub', {
    maxRetriesPerRequest: null,
  });
  if (wsPubClient && wsSubClient) {
    app.useWebSocketAdapter(new RedisIoAdapter(app, wsPubClient, wsSubClient));
  } else if (process.env.NODE_ENV === 'production') {
    throw new Error('REDIS_URL is required in production so WebSocket events reach every replica');
  } else {
    logger.warn('REDIS_URL not configured; WebSocket events only reach clients on this instance');
  }

  app.use(helmet());
  app.use(cookieParser());
  registerRecallWebhookRawBody(app, app.get<CaptureWebhookRuntimeConfig>(CAPTURE_WEBHOOK_CONFIG));
  app.use((req: Request, res: Response, next: NextFunction) => {
    const isAudioChunkUpload = /^\/meetings\/[^/]+\/audio\/chunks(?:[/?#]|$)/.test(req.url);
    json({ limit: isAudioChunkUpload ? '25mb' : '1mb' })(req, res, next);
  });
  app.use(urlencoded({ extended: false, limit: '100kb' }));

  // Enable CORS for API Gateway
  const gatewayOrigin = process.env.API_GATEWAY_URL;
  if (process.env.NODE_ENV === 'production' && !gatewayOrigin) {
    throw new Error('API_GATEWAY_URL is required in production');
  }
  app.enableCors({
    origin: gatewayOrigin ?? 'http://localhost:3000',
    credentials: true,
  });

  // Setup Inngest with all dependencies
  const inngestFunctions = createInngestFunctions({
    transcription: app.get(TranscriptionService),
    drizzle: app.get(DrizzleService),
    meetingAi: app.get(MeetingAiService),
    analytics: app.get(PosthogAnalyticsService),
    calendarSync: app.get(CalendarSyncService),
    calendarNotification: app.get(CalendarNotificationService),
    websocket: app.get(WebSocketService),
    contextGraphPublisher: app.get(ContextGraphPublisherService),
    decisionExtractor: app.get(DecisionExtractorService),
    qualityAnalyzer: app.get(QualityAnalyzerService),
    shareGenerator: app.get(ShareGeneratorService),
    meetingSearch: app.get(MeetingSearchService),
    inboxClient: app.get(InboxClient),
    actionDetector: app.get(ActionDetectorService),
    scheduleClient: app.get(GatewayScheduleClient),
    scheduleAgentRunner: app.get(ScheduleAgentRunner),
    commsClient: app.get(CommunicationServiceClient),
    agentJobs: {
      store: app.get(AgentJobsStore),
      runner: app.get(AgentJobRunner),
      chat: app.get(ChatService),
      voice: app.get(VoiceTurnService),
      sandbox: app.get(AgentSandboxService),
    },
  });

  // Only the methods Inngest's serve API actually handles (GET/POST/PUT) may
  // reach the handler; other verbs get a 405 (CVE-2026-42047 defense-in-depth
  // — see https://www.inngest.com/blog/cve-2026-42047).
  const inngestHandler = serve({
    client: inngest,
    functions: inngestFunctions,
    streaming: inngestStreamingEnabledFromEnv(),
  });
  const inngestServePath = inngestServePathFromEnv();
  app.use(inngestServePath, (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'PUT') {
      res.status(405).set('Allow', 'GET, POST, PUT').send('Method Not Allowed');
      return;
    }
    inngestHandler(req, res, next);
  });

  const port = process.env.PORT ?? 3001;
  await app.listen(port);
  logger.info(`Meeting Service listening on port ${port}`);
  logger.info(`Health check available at /health and /healthz`);

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} received; draining WebSocket clients before exit`);
    setTimeout(() => {
      logger.error(`Shutdown exceeded ${SHUTDOWN_DEADLINE_MS}ms; exiting`);
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS).unref();
    void (async () => {
      try {
        await withDeadline(
          app.get(AppWebSocketGateway).drain(),
          WS_DRAIN_TIMEOUT_MS,
          'WebSocket drain',
        );
      } catch (error) {
        logger.warn({ err: error }, 'WebSocket drain did not finish cleanly');
      }
      try {
        await app.close();
      } catch (error) {
        logger.error({ err: error }, 'Application shutdown failed');
      }
      process.exit(0);
    })();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  // Fire-and-forget: a failed sync must never take the service down.
  void syncInngestApp({
    port,
    env: process.env,
    logger: {
      info: (message) => logger.info(message),
      warn: (message) => logger.warn(message),
    },
  });
}

void bootstrap();
