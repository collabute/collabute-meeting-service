import { isAllowedExtensionOrigin } from './extension-origin';
import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Logger, Inject, Optional, forwardRef } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import type { Namespace } from 'socket.io';
import { eq } from 'drizzle-orm';
import { createId } from '@paralleldrive/cuid2';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { DrizzleService, meetings } from '../database';
import { ConfigService } from '@nestjs/config';
import {
  ClientEvents,
  MeetingJoinSchema,
  MeetingLeaveSchema,
  AuthenticateSchema,
  AudioChunkSchema,
  AudioEndSchema,
  MeetingModeDetectedSchema,
  SpeechInputStartSchema,
  SpeechInputChunkSchema,
  SpeechInputStopSchema,
  ServerEvents,
  TRANSCRIPT_INTERIM_CAPABILITY,
} from './websocket.types';
import { SpeechInputTranscriptionService } from '../transcription/speech-input-transcription.service';
import { LiveSpeakerNamingService } from '../transcription/live-speaker-naming.service';
import { ScreenSpeakerAttributionService } from '../speaker-attribution/screen-speaker-attribution.service';
import { SpeakerObservationsSchema } from '../speaker-attribution/screen-speaker-attribution.schemas';
import {
  REALTIME_TRANSCRIPTION_ACTIVE,
  type LiveTranscriptionProvider,
  type RealtimeTranscriptPayload,
} from '../transcription/transcription.types';
import { WebSocketService } from './websocket.service';
import { MeetingsService } from '../meetings/meetings.service';
import { AudioService } from '../audio/audio.service';
import { CaptureOwnershipService } from '../capture/ownership/ownership.service';
import { ClientToolBridge } from '../chat/client-tools/client-tool-bridge.service';
import {
  BROWSER_EXTENSION_RESULT_EVENT,
  BrowserExtensionService,
  PRESENCE_REFRESH_MS,
} from '../chat/client-tools/browser-extension.service';
import { ClientToolResultBodySchema } from '../chat/client-tools/client-tool.types';
import {
  MAC_AGENTS_PRESENCE_EVENT,
  MAC_AGENTS_REFRESH_MS,
  MacAgentsPresenceSchema,
  MacAgentsService,
  type MacAgentsPresence,
} from '../chat/client-tools/mac-agents.service';

const INTERNAL_CONTEXT_HEADER = 'x-collabute-internal-context';
const MAX_INTERNAL_CONTEXT_CLOCK_SKEW_MS = 5_000;
export const CLOSE_LIVE_SESSIONS_EVENT = 'meeting-service:close-live-sessions';
const REMOTE_CLOSE_TIMEOUT_MS = 12_000;
const INTERIM_FENCE_REUSE_MS = 1_000;
const FENCE_CHECK_TIMEOUT_MS = 5_000;
const RECENT_FINAL_LINES = 64;

interface CloseLiveSessionsRequest {
  meetingId: string;
  generation: number;
}

function parseCloseLiveSessionsRequest(value: unknown): CloseLiveSessionsRequest | null {
  if (typeof value !== 'object' || value === null) return null;
  const { meetingId, generation } = value as Partial<CloseLiveSessionsRequest>;
  if (typeof meetingId !== 'string' || !meetingId || !Number.isSafeInteger(generation)) {
    return null;
  }
  return { meetingId, generation: generation! };
}

interface AuthenticatedSocket extends Socket {
  data: {
    userId?: string;
    organizationId?: string;
    authenticated?: boolean;
    /** Set on meeting join: the client renders interim lines and empty "clear" finals. */
    transcriptInterim?: boolean;
    /** The version the client reported on meeting join; for logs only. */
    appVersion?: string;
    /**
     * Flow in Chrome: this socket is the user's browser extension. It only
     * runs browser tools; it isn't `authenticated` for anything else.
     */
    browserExtension?: { installationId: string };
    /** The desktop app's report of the coding agents on this Mac, while it has sent one. */
    macAgents?: { presence: MacAgentsPresence; connectedAt: number };
    captureProvenance?: {
      trusted: true;
      organizationId: string;
      userId: string;
      surface: 'WEB' | 'DESKTOP';
      clientSessionId: string;
      installationIdSha256: string | null;
      membershipId: string;
      provenanceVersion: number;
      provenanceExpiresAt: Date;
      requestId: string | null;
    };
  };
}

interface SignedInternalContext {
  version?: number;
  audience?: string;
  method?: string;
  path?: string;
  jti?: string;
  userId?: string;
  organizationId?: string;
  iat?: number;
  exp?: number;
  captureSurface?: 'WEB' | 'DESKTOP' | 'LEGACY';
  captureClientSessionId?: string;
  captureInstallationIdSha256?: string;
  captureMembershipId?: string;
  captureProvenanceVersion?: number;
  captureProvenanceExpiresAt?: number;
  captureBinding?: string;
  clientSurface?: 'browser-extension';
  browserInstallationId?: string;
  requestId?: string;
}

function getAllowedOrigins(): string[] {
  const origins: string[] = [];

  if (process.env.FRONTEND_URL) {
    origins.push(process.env.FRONTEND_URL);
  }
  if (process.env.APP_URL) {
    origins.push(process.env.APP_URL);
  }

  if (process.env.NODE_ENV === 'development') {
    origins.push('http://localhost:3000');
    origins.push('http://localhost:3001');
    origins.push('http://127.0.0.1:3000');
    origins.push('http://127.0.0.1:3001');
    // Electron apps may have file:// or no origin
    origins.push('file://');
  }

  return origins;
}

@WebSocketGateway({
  namespace: '/ws',
  transports: ['websocket'],
  pingInterval: 20_000,
  pingTimeout: 45_000,
  cors: {
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      const allowedOrigins = getAllowedOrigins();

      // Allow requests with no origin (Electron, mobile apps, curl, etc.)
      if (!origin) {
        callback(null, true);
        return;
      }

      if (allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }

      // Allow Electron file:// origins
      if (origin.startsWith('file://')) {
        callback(null, true);
        return;
      }

      // Allow custom app schemes
      if (origin.startsWith('collabute://')) {
        callback(null, true);
        return;
      }

      // Flow in Chrome connects from its extension origin. The gateway already
      // authenticated it with a one-time ticket and signed who it is, so the
      // origin is only allowed to reach that check.
      if (isAllowedExtensionOrigin(origin)) {
        callback(null, true);
        return;
      }

      // In development, be more permissive
      if (process.env.NODE_ENV === 'development') {
        console.log(`[WebSocket] Allowing origin in dev mode: ${origin}`);
        callback(null, true);
        return;
      }

      callback(new Error('CORS origin not allowed'));
    },
    credentials: true,
  },
})
export class AppWebSocketGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(AppWebSocketGateway.name);
  private readonly clientSpeechSessions = new Map<string, Set<string>>();
  private readonly firstAcceptedAudioChunkLoggedMeetings = new Set<string>();

  @WebSocketServer()
  private _server?: Server;

  get server(): Server {
    if (!this._server) {
      throw new Error('WebSocket server not initialized');
    }
    return this._server;
  }

  private get namespace(): Namespace {
    return this.server as unknown as Namespace;
  }

  constructor(
    private readonly drizzle: DrizzleService,
    @Inject(forwardRef(() => WebSocketService))
    private readonly wsService: WebSocketService,
    @Inject(REALTIME_TRANSCRIPTION_ACTIVE)
    private readonly realtimeTranscription: LiveTranscriptionProvider,
    private readonly speechInputTranscription: SpeechInputTranscriptionService,
    private readonly configService: ConfigService,
    @Inject(forwardRef(() => MeetingsService))
    private readonly meetingsService: MeetingsService,
    private readonly audioService: AudioService,
    private readonly ownership: CaptureOwnershipService,
    private readonly clientToolBridge: ClientToolBridge,
    private readonly browserExtension: BrowserExtensionService,
    private readonly macAgents: MacAgentsService,
    @Optional()
    private readonly liveSpeakerNaming?: LiveSpeakerNamingService,
    @Optional()
    private readonly screenSpeakers?: ScreenSpeakerAttributionService,
  ) {}

  afterInit(server: Namespace): void {
    this.browserExtension.attach(server);
    this.macAgents.attach(server);
    this.screenSpeakers?.onNamesChanged((meetingId) => void this.emitSpeakerNames(meetingId));
    server.on(CLOSE_LIVE_SESSIONS_EVENT, (request: unknown, ack?: unknown) => {
      const reply = typeof ack === 'function' ? (ack as (closed: boolean) => void) : () => {};
      const parsed = parseCloseLiveSessionsRequest(request);
      if (!parsed) {
        reply(false);
        return;
      }
      this.realtimeTranscription.closeAllSessions(parsed.meetingId, parsed.generation).then(
        () => reply(true),
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          this.logger.warn(
            `Failed to close live sessions for meeting ${parsed.meetingId} on request from another replica: ${message}`,
          );
          reply(false);
        },
      );
    });
  }

  async closeLiveSessionsEverywhere(meetingId: string, generation = 0): Promise<void> {
    await Promise.all([
      this.realtimeTranscription.closeAllSessions(meetingId, generation),
      this.closeRemoteLiveSessions(meetingId, generation),
    ]);
  }

  async drain(): Promise<void> {
    const namespace = this.namespace;
    namespace.server.engine.opts.allowRequest = (_request, callback) =>
      callback('Server is shutting down', false);
    for (const socket of namespace.sockets.values()) {
      socket.conn.close();
    }
    await this.realtimeTranscription.closeAllActiveSessions?.();
  }

  private async closeRemoteLiveSessions(meetingId: string, generation: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out after ${REMOTE_CLOSE_TIMEOUT_MS}ms`)),
        REMOTE_CLOSE_TIMEOUT_MS,
      );
    });
    try {
      await Promise.race([
        (async () => {
          const namespace = this.namespace;
          if ((await namespace.adapter.serverCount()) <= 1) return;
          const replies: unknown[] = await namespace.serverSideEmitWithAck(
            CLOSE_LIVE_SESSIONS_EVENT,
            { meetingId, generation } satisfies CloseLiveSessionsRequest,
          );
          if (replies.some((closed) => closed !== true)) {
            this.logger.warn(
              `A replica could not close live sessions for meeting ${meetingId}; its idle cleanup will close them`,
            );
          }
        })(),
        deadline,
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Could not close live sessions for meeting ${meetingId} on other replicas: ${message}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async handleConnection(client: AuthenticatedSocket): Promise<void> {
    if (await this.authenticateClientFromInternalContext(client)) {
      return;
    }

    const token = client.handshake.auth.token as string | undefined;
    if (token) {
      await this.authenticateClient(client, token);
    }
  }

  handleDisconnect(client: AuthenticatedSocket): void {
    for (const room of client.rooms) {
      if (room.startsWith('meeting:')) {
        void client.leave(room);
      }
    }

    const speechSessions = this.clientSpeechSessions.get(client.id);
    if (speechSessions) {
      for (const sessionId of speechSessions) {
        void this.speechInputTranscription.stopSession(sessionId);
      }
      this.clientSpeechSessions.delete(client.id);
    }
  }

  @SubscribeMessage(ClientEvents.AUTHENTICATE)
  async handleAuthenticate(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: unknown,
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const { token } = AuthenticateSchema.parse(data);
      const success = await this.authenticateClient(client, token);
      return { success };
    } catch {
      return { success: false, error: 'Invalid authentication data' };
    }
  }

  @SubscribeMessage(ClientEvents.MEETING_JOIN)
  async handleMeetingJoin(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: unknown,
  ): Promise<{ success: boolean; error?: string }> {
    if (!client.data.authenticated) {
      return { success: false, error: 'Not authenticated' };
    }

    try {
      const { meetingId, capabilities, appVersion } = MeetingJoinSchema.parse(data);

      const [meeting] = await this.drizzle.db
        .select()
        .from(meetings)
        .where(eq(meetings.id, meetingId))
        .limit(1);

      if (!meeting || meeting.organizationId !== client.data.organizationId) {
        return { success: false, error: 'Meeting not found' };
      }

      client.data.transcriptInterim =
        capabilities?.includes(TRANSCRIPT_INTERIM_CAPABILITY) ?? false;
      client.data.appVersion = appVersion;
      await this.joinMeetingRooms(client, meetingId);
      this.ensureCallbackRegistered(meetingId, meeting.organizationId);
      this.logger.log(
        `Client ${client.id} joined meeting ${meetingId} (app ${appVersion ?? 'unknown'}, interim ${client.data.transcriptInterim ? 'on' : 'off'})`,
      );
      if (meeting.status === 'IN_PROGRESS') {
        await this.replaySpeakerNames(client, meetingId);
      }

      return { success: true };
    } catch {
      return { success: false, error: 'Invalid meeting data' };
    }
  }

  @SubscribeMessage(ClientEvents.MEETING_LEAVE)
  async handleMeetingLeave(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: unknown,
  ): Promise<{ success: boolean }> {
    try {
      const { meetingId } = MeetingLeaveSchema.parse(data);
      await client.leave(`meeting:${meetingId}`);
      await client.leave(`meeting:${meetingId}:interim`);
      this.logger.log(`Client ${client.id} left meeting ${meetingId}`);
      return { success: true };
    } catch {
      return { success: false };
    }
  }

  @SubscribeMessage(ClientEvents.AUDIO_CHUNK)
  async handleAudioChunk(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: unknown,
  ): Promise<{ success: boolean; error?: string }> {
    if (!client.data.authenticated) {
      this.logger.warn(`Audio chunk rejected: unauthenticated client ${client.id}`);
      return { success: false, error: 'Not authenticated' };
    }

    if (!this.realtimeTranscription.isAvailable()) {
      this.logger.error(
        `Audio chunk rejected: realtime transcription provider ${this.realtimeTranscription.providerName} is unavailable`,
      );
      return { success: false, error: 'Real-time transcription not available' };
    }

    try {
      const chunk = AudioChunkSchema.parse(data);

      const [meeting] = await this.drizzle.db
        .select()
        .from(meetings)
        .where(eq(meetings.id, chunk.meetingId))
        .limit(1);

      if (!meeting || meeting.organizationId !== client.data.organizationId) {
        this.logger.warn(
          `Audio chunk rejected for meeting ${chunk.meetingId}: meeting not found or organization mismatch`,
        );
        return { success: false, error: 'Meeting not found' };
      }

      if (meeting.status !== 'IN_PROGRESS') {
        this.logger.warn(
          `Audio chunk rejected for meeting ${chunk.meetingId}: status is ${meeting.status}`,
        );
        return { success: false, error: 'Meeting is not in progress' };
      }

      await this.assertSocketLocalOwnership(client, meeting, chunk.ownership);

      const meetingRoom = `meeting:${chunk.meetingId}`;
      if (!client.rooms.has(meetingRoom)) {
        await this.joinMeetingRooms(client, chunk.meetingId);
        this.logger.log(`Client ${client.id} auto-joined meeting ${chunk.meetingId}`);
      }

      this.ensureCallbackRegistered(
        chunk.meetingId,
        meeting.organizationId,
        chunk.ownership?.generation ?? 0,
        meeting.captureOccurrenceId && client.data.captureProvenance && chunk.ownership
          ? {
              provenance: client.data.captureProvenance,
              occurrenceId: meeting.captureOccurrenceId,
              meetingId: meeting.id,
              fence: chunk.ownership,
            }
          : undefined,
      );
      let durableClaimed = false;
      if (chunk.durable) {
        const startTime = chunk.sequenceNumber * chunk.duration;
        const uploaded = await this.audioService.uploadChunk(
          chunk.meetingId,
          client.data.organizationId!,
          {
            sequenceNumber: chunk.sequenceNumber,
            data: chunk.data,
            mimeType: 'audio/x-float32',
            duration: chunk.duration,
            startTime,
            endTime: startTime + chunk.duration,
            source: chunk.source,
            timestamp: chunk.timestamp,
            sampleRate: chunk.sampleRate,
            channels: chunk.channels,
            samples: chunk.samples,
          },
          () => this.assertSocketLocalOwnership(client, meeting, chunk.ownership),
        );
        if (uploaded.status === 'TRANSCRIBED') {
          return { success: true };
        }
        durableClaimed = await this.audioService.claimForRealtime(
          chunk.meetingId,
          chunk.sequenceNumber,
        );
        if (!durableClaimed) {
          return { success: false, error: 'Audio chunk is awaiting retry' };
        }
      }
      try {
        await this.realtimeTranscription.processAudioChunk({
          ...chunk,
          captureGeneration: chunk.ownership?.generation ?? 0,
          organizationId: meeting.organizationId,
        });
        if (durableClaimed) {
          await this.audioService.markRealtimeTranscribed(chunk.meetingId, chunk.sequenceNumber);
        }
      } catch (error) {
        if (durableClaimed) {
          await this.audioService.releaseRealtimeClaim(chunk.meetingId, chunk.sequenceNumber);
        }
        throw error;
      }

      if (!this.firstAcceptedAudioChunkLoggedMeetings.has(chunk.meetingId)) {
        this.firstAcceptedAudioChunkLoggedMeetings.add(chunk.meetingId);
        const generation = chunk.ownership?.generation ?? 0;
        const providerName =
          this.realtimeTranscription.getProviderName?.(chunk.meetingId, generation) ??
          this.realtimeTranscription.providerName;
        this.logger.log(
          `Accepted first audio chunk for meeting ${chunk.meetingId} via ${providerName} (source=${chunk.source}, sequence=${chunk.sequenceNumber})`,
        );
      }

      // Calculate elapsed seconds from meeting actualStart
      const totalDuration = meeting.actualStart
        ? Math.floor((Date.now() - new Date(meeting.actualStart).getTime()) / 1000)
        : 0;

      this.wsService.emitAudioChunkReceived(chunk.meetingId, {
        meetingId: chunk.meetingId,
        sequenceNumber: chunk.sequenceNumber,
        duration: chunk.duration,
        totalDuration,
      });

      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid data';
      this.logger.error(`Failed to process audio chunk: ${message}`);
      return { success: false, error: 'Invalid audio chunk data' };
    }
  }

  /** Desktop: who the meeting window shows as speaking, batched about once a second. */
  @SubscribeMessage(ClientEvents.SPEAKER_OBSERVATIONS)
  async handleSpeakerObservations(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: unknown,
  ): Promise<{ success: boolean; accepted?: number; error?: string }> {
    if (!client.data.authenticated) {
      return { success: false, error: 'Not authenticated' };
    }

    if (!this.screenSpeakers) {
      return { success: false, error: 'Speaker observations not available' };
    }

    try {
      const payload = SpeakerObservationsSchema.parse(data);

      const [meeting] = await this.drizzle.db
        .select()
        .from(meetings)
        .where(eq(meetings.id, payload.meetingId))
        .limit(1);

      if (!meeting || meeting.organizationId !== client.data.organizationId) {
        return { success: false, error: 'Meeting not found' };
      }

      if (meeting.status !== 'IN_PROGRESS') {
        return { success: false, error: 'Meeting is not in progress' };
      }

      await this.assertSocketLocalOwnership(client, meeting, payload.ownership);

      const accepted = await this.screenSpeakers.ingest(payload.meetingId, payload.events);
      return { success: true, accepted };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid data';
      this.logger.warn(`Speaker observations rejected: ${message}`);
      return { success: false, error: 'Invalid speaker observations' };
    }
  }

  @SubscribeMessage(ClientEvents.AUDIO_END)
  async handleAudioEnd(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: unknown,
  ): Promise<{ success: boolean; error?: string }> {
    if (!client.data.authenticated) {
      return { success: false, error: 'Not authenticated' };
    }

    try {
      const payload = AudioEndSchema.parse(data);
      const { meetingId } = payload;

      const [meeting] = await this.drizzle.db
        .select()
        .from(meetings)
        .where(eq(meetings.id, meetingId))
        .limit(1);

      if (!meeting || meeting.organizationId !== client.data.organizationId) {
        return { success: false, error: 'Meeting not found' };
      }

      await this.assertSocketLocalOwnership(client, meeting, payload.ownership);

      if (meeting.captureOccurrenceId && client.data.captureProvenance && payload.ownership) {
        await this.closeLiveSessionsEverywhere(meetingId, payload.ownership.generation);
        await this.ownership.finishLocalAudioEnd({
          provenance: client.data.captureProvenance,
          occurrenceId: meeting.captureOccurrenceId,
          meetingId,
          fence: payload.ownership,
        });
      } else {
        await this.closeLiveSessionsEverywhere(meetingId);
        await this.meetingsService.endMeeting(meetingId, meeting.organizationId, {
          source: 'audio_end',
        });
      }

      this.liveSpeakerNaming?.forget(meetingId);
      this.logger.log(`Audio stream ended for meeting ${meetingId}`);
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid data';
      this.logger.error(`Failed to handle audio end: ${message}`);
      return { success: false, error: 'Invalid data' };
    }
  }

  @SubscribeMessage(ClientEvents.MEETING_MODE_DETECTED)
  async handleMeetingModeDetected(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: unknown,
  ): Promise<{ success: boolean; error?: string }> {
    if (!client.data.authenticated) {
      return { success: false, error: 'Not authenticated' };
    }

    try {
      const payload = MeetingModeDetectedSchema.parse(data);

      const [meeting] = await this.drizzle.db
        .select()
        .from(meetings)
        .where(eq(meetings.id, payload.meetingId))
        .limit(1);

      if (!meeting || meeting.organizationId !== client.data.organizationId) {
        return { success: false, error: 'Meeting not found' };
      }

      if (meeting.mode === payload.mode) {
        // Idempotent — the desktop client can send this on reconnect.
        return { success: true };
      }

      await this.drizzle.db
        .update(meetings)
        .set({ mode: payload.mode })
        .where(eq(meetings.id, payload.meetingId));

      this.logger.log(
        `Meeting ${payload.meetingId} mode -> ${payload.mode} (confidence=${payload.confidence})`,
      );

      // Close any in-flight system Deepgram session the moment we flip to MEETING_ROOM.
      if (payload.mode === 'MEETING_ROOM') {
        this.realtimeTranscription.closeSession(payload.meetingId, 'system');
        this.realtimeTranscription.setMeetingMode(payload.meetingId, payload.mode);
      }

      this.wsService.emitMeetingModeChanged(payload.meetingId, payload);
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid data';
      this.logger.error(`Failed to handle mode-detected: ${message}`);
      return { success: false, error: 'Invalid mode-detected payload' };
    }
  }

  @SubscribeMessage(ClientEvents.SPEECH_INPUT_START)
  async handleSpeechInputStart(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: unknown,
  ): Promise<{ success: boolean; sessionId?: string; error?: string }> {
    if (!client.data.authenticated) {
      return { success: false, error: 'Not authenticated' };
    }

    if (!this.speechInputTranscription.isAvailable()) {
      return { success: false, error: 'Speech input transcription not available' };
    }

    try {
      SpeechInputStartSchema.parse(data);

      const sessionId = createId();
      const room = `speech-input:${sessionId}`;
      await client.join(room);

      this.speechInputTranscription.registerCallback(sessionId, (payload) => {
        this.wsService.emitSpeechInputTranscript(sessionId, payload);
      });
      this.speechInputTranscription.registerErrorCallback(sessionId, (payload) => {
        this.wsService.emitSpeechInputError(sessionId, payload);
      });

      const started = this.speechInputTranscription.startSession(sessionId);
      if (!started) {
        this.speechInputTranscription.unregisterCallback(sessionId);
        await client.leave(room);
        return {
          success: false,
          error: 'Speech input transcription not available',
        };
      }

      const sessions = this.clientSpeechSessions.get(client.id) ?? new Set<string>();
      sessions.add(sessionId);
      this.clientSpeechSessions.set(client.id, sessions);

      this.wsService.emitSpeechInputStarted(sessionId, { sessionId });
      return { success: true, sessionId };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid data';
      this.logger.error(`Failed to start speech input: ${message}`);
      return { success: false, error: 'Invalid speech input start payload' };
    }
  }

  @SubscribeMessage(ClientEvents.SPEECH_INPUT_CHUNK)
  async handleSpeechInputChunk(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: unknown,
  ): Promise<{ success: boolean; error?: string }> {
    if (!client.data.authenticated) {
      return { success: false, error: 'Not authenticated' };
    }

    try {
      const chunk = SpeechInputChunkSchema.parse(data);
      const sessions = this.clientSpeechSessions.get(client.id);

      if (!sessions?.has(chunk.sessionId)) {
        this.logger.warn(
          `Speech input chunk rejected for client ${client.id}: unknown session ${chunk.sessionId}`,
        );
        return { success: false, error: 'Speech input session not found' };
      }

      if (!this.speechInputTranscription.hasSession(chunk.sessionId)) {
        this.logger.warn(
          `Speech input chunk rejected for client ${client.id}: inactive session ${chunk.sessionId}`,
        );
        return { success: false, error: 'Speech input session inactive' };
      }

      this.speechInputTranscription.processAudioChunk(chunk);
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid data';
      this.logger.error(`Failed to process speech input chunk: ${message}`);
      return { success: false, error: 'Invalid speech input chunk data' };
    }
  }

  @SubscribeMessage(ClientEvents.SPEECH_INPUT_STOP)
  async handleSpeechInputStop(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: unknown,
  ): Promise<{ success: boolean; error?: string }> {
    if (!client.data.authenticated) {
      return { success: false, error: 'Not authenticated' };
    }

    try {
      const { sessionId } = SpeechInputStopSchema.parse(data);
      const sessions = this.clientSpeechSessions.get(client.id);

      if (!sessions?.has(sessionId)) {
        return { success: false, error: 'Speech input session not found' };
      }

      await this.speechInputTranscription.stopSession(sessionId);
      sessions.delete(sessionId);
      if (sessions.size === 0) {
        this.clientSpeechSessions.delete(client.id);
      }

      this.wsService.emitSpeechInputStopped(sessionId, { sessionId });
      await client.leave(`speech-input:${sessionId}`);
      return { success: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid data';
      this.logger.error(`Failed to stop speech input: ${message}`);
      return { success: false, error: 'Invalid speech input stop payload' };
    }
  }

  /** Joins the meeting room, and its interim room when the client renders interim lines. */
  private async joinMeetingRooms(client: AuthenticatedSocket, meetingId: string): Promise<void> {
    await client.join(`meeting:${meetingId}`);
    if (client.data.transcriptInterim) {
      await client.join(`meeting:${meetingId}:interim`);
    }
  }

  /** Sends a client joining mid-meeting the voices named so far. */
  private async replaySpeakerNames(client: AuthenticatedSocket, meetingId: string): Promise<void> {
    try {
      const names = await this.speakerNames(meetingId);
      if (Object.keys(names).length > 0) {
        client.emit(ServerEvents.SPEAKER_NAMES, { meetingId, names });
      }
    } catch {
      // Names are a live nicety; the transcript itself doesn't depend on them.
    }
  }

  private async emitSpeakerNames(meetingId: string): Promise<void> {
    try {
      const names = await this.speakerNames(meetingId);
      this.wsService.emitSpeakerNames(meetingId, { meetingId, names });
    } catch (error) {
      this.logger.warn(
        `Speaker names update failed for meeting ${meetingId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Every voice named live: screen bindings win, transcript-guessed names fill the rest. */
  private async speakerNames(meetingId: string): Promise<Record<string, string>> {
    const [guessed, screen] = await Promise.all([
      this.liveSpeakerNaming?.getNames(meetingId) ?? {},
      this.screenSpeakers?.getNames(meetingId) ?? {},
    ]);
    return { ...guessed, ...screen };
  }

  private ensureCallbackRegistered(
    meetingId: string,
    organizationId: string,
    generation = 0,
    fence?: {
      provenance: NonNullable<AuthenticatedSocket['data']['captureProvenance']>;
      occurrenceId: string;
      meetingId: string;
      fence: NonNullable<ReturnType<typeof AudioChunkSchema.parse>['ownership']>;
    },
  ): void {
    if (this.realtimeTranscription.hasCallback(meetingId, generation)) {
      return;
    }

    const deliver = (payload: RealtimeTranscriptPayload): void => {
      // Each payload goes to exactly one room, so a client in both gets it once.
      if (payload.isFinal && payload.text.trim()) {
        this.wsService.emitRealtimeTranscript(meetingId, payload);
      } else {
        this.wsService.emitInterimTranscript(meetingId, payload);
      }
      if (
        payload.isFinal &&
        payload.source === 'microphone' &&
        payload.speaker.startsWith('them-')
      ) {
        this.liveSpeakerNaming?.noteRoomVoice(
          meetingId,
          organizationId,
          () => void this.emitSpeakerNames(meetingId),
        );
      }
    };
    // Interim and final results for one line share an id, so they must reach
    // clients in the order they were produced: fenced deliveries run one at a
    // time, in arrival order. Finals always re-check the fence; an interim
    // trusts a check that passed in the last second, so interim updates don't
    // each cost a database round trip. While checks are slow the queue stays
    // bounded: a newer interim replaces a queued one for the same line, and
    // the line's final drops it, so only finals and one interim per line wait.
    const queue: Array<{ payload: RealtimeTranscriptPayload }> = [];
    const queuedInterims = new Map<string, { payload: RealtimeTranscriptPayload }>();
    const recentFinals = new Set<string>();
    let draining = false;
    let fencePassedAt = 0;
    const drain = async (): Promise<void> => {
      draining = true;
      for (let entry = queue.shift(); entry; entry = queue.shift()) {
        if (queuedInterims.get(entry.payload.id) === entry) {
          queuedInterims.delete(entry.payload.id);
        }
        try {
          if (entry.payload.isFinal || Date.now() - fencePassedAt >= INTERIM_FENCE_REUSE_MS) {
            // Deliveries wait on each other, so a hung check must not stall
            // the meeting's transcript: give up on this payload instead.
            let timer: NodeJS.Timeout | undefined;
            await Promise.race([
              this.ownership.assertLocalFence(fence!),
              new Promise<never>((_, reject) => {
                timer = setTimeout(
                  () => reject(new Error('fence check timed out')),
                  FENCE_CHECK_TIMEOUT_MS,
                );
              }),
            ]).finally(() => clearTimeout(timer));
            fencePassedAt = Date.now();
          }
          deliver(entry.payload);
        } catch {
          fencePassedAt = 0;
        }
      }
      draining = false;
    };
    this.realtimeTranscription.registerCallback(
      meetingId,
      (payload) => {
        if (!fence) {
          deliver(payload);
          return;
        }
        // A provider may deliver a final result after its old socket was
        // flushed. Verify the captured generation/token again before exposing
        // it to clients; replacement ownership cannot receive stale output.
        const queued = queuedInterims.get(payload.id);
        if (payload.isFinal) {
          if (queued) {
            queue.splice(queue.indexOf(queued), 1);
            queuedInterims.delete(payload.id);
          }
          recentFinals.add(payload.id);
          if (recentFinals.size > RECENT_FINAL_LINES) {
            recentFinals.delete(recentFinals.values().next().value!);
          }
          queue.push({ payload });
        } else if (recentFinals.has(payload.id)) {
          return;
        } else if (queued) {
          queued.payload = payload;
        } else {
          const entry = { payload };
          queuedInterims.set(payload.id, entry);
          queue.push(entry);
        }
        if (!draining) void drain();
      },
      generation,
      fence
        ? async () => {
            try {
              await this.ownership.assertLocalFence(fence);
              return true;
            } catch {
              return false;
            }
          }
        : undefined,
    );
  }

  /**
   * Authenticate client using API Gateway session validation
   * In microservice architecture, we validate via API Gateway internal endpoint
   */
  private async authenticateClient(client: AuthenticatedSocket, token: string): Promise<boolean> {
    try {
      const apiGatewayUrl = this.configService.get<string>('API_GATEWAY_URL');
      const internalKey = this.configService.get<string>('INTERNAL_SERVICE_KEY');

      if (!apiGatewayUrl) {
        // This deliberately requires an explicit, non-production opt-in. A
        // missing gateway URL must never turn arbitrary base64 JSON into a
        // production identity.
        const insecureDirectAuthEnabled =
          process.env.NODE_ENV !== 'production' &&
          process.env.ALLOW_INSECURE_WS_DIRECT_AUTH === 'true';
        if (!insecureDirectAuthEnabled) {
          this.logger.error('API_GATEWAY_URL is required for WebSocket authentication');
          return false;
        }
        this.logger.warn('Using explicitly enabled insecure direct WebSocket auth');
        // Test/development-only fallback.
        try {
          const userInfo = JSON.parse(Buffer.from(token, 'base64').toString());
          if (userInfo.userId && userInfo.organizationId) {
            client.data.userId = userInfo.userId;
            client.data.organizationId = userInfo.organizationId;
            client.data.authenticated = true;

            await client.join(`user:${userInfo.userId}`);
            await client.join(`org:${userInfo.organizationId}`);

            this.logger.log(`Client ${client.id} authenticated as user ${userInfo.userId}`);
            return true;
          }
        } catch {
          // Token is not base64 JSON, continue to fail
        }
        return false;
      }

      // Validate session via API Gateway
      const response = await fetch(`${apiGatewayUrl}/internal/auth/validate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-key': internalKey || '',
        },
        body: JSON.stringify({ token }),
      });

      if (!response.ok) {
        return false;
      }

      const { userId, organizationId } = (await response.json()) as {
        userId: string;
        organizationId: string;
      };

      client.data.userId = userId;
      client.data.organizationId = organizationId;
      client.data.authenticated = true;

      await client.join(`user:${userId}`);
      if (organizationId) {
        await client.join(`org:${organizationId}`);
      }

      this.logger.log(`Client ${client.id} authenticated as user ${userId}`);
      return true;
    } catch {
      this.logger.warn(`Authentication failed for client ${client.id}`);
      return false;
    }
  }

  private async authenticateClientFromInternalContext(
    client: AuthenticatedSocket,
  ): Promise<boolean> {
    const signedContext = this.getInternalContextHeader(client);
    if (!signedContext) {
      return false;
    }

    const secret = this.configService.get<string>('INTERNAL_SERVICE_KEY');
    if (!secret) {
      this.logger.warn('INTERNAL_SERVICE_KEY not configured for proxied WebSocket auth');
      return false;
    }

    const context = this.verifySignedInternalContext(signedContext, secret);
    if (!context?.userId || !context.organizationId) {
      return false;
    }
    if (context.clientSurface === 'browser-extension') {
      return this.authenticateBrowserExtension(client, context);
    }

    client.data.userId = context.userId;
    client.data.organizationId = context.organizationId;
    const capture = this.captureProvenanceFromContext(context);
    if (context.captureSurface && context.captureSurface !== 'LEGACY' && !capture) {
      return false;
    }
    if (capture) client.data.captureProvenance = capture;
    client.data.authenticated = true;

    await client.join(`user:${context.userId}`);
    await client.join(`org:${context.organizationId}`);

    if (capture) {
      const delay = capture.provenanceExpiresAt.getTime() - Date.now();
      const expiryTimer = setTimeout(() => client.disconnect(true), Math.max(0, delay));
      expiryTimer.unref?.();
      client.once('disconnect', () => clearTimeout(expiryTimer));
    }

    this.logger.log(`Client ${client.id} authenticated from gateway context`);
    return true;
  }

  /**
   * Flow in Chrome. The gateway redeemed the extension's one-time ticket and
   * signed who it is. The socket gets browser calls and nothing else: no
   * user or org rooms, and `authenticated` stays false.
   */
  private async authenticateBrowserExtension(
    client: AuthenticatedSocket,
    context: SignedInternalContext,
  ): Promise<boolean> {
    const installationId = context.browserInstallationId;
    if (!installationId || !context.userId || !context.organizationId) return false;
    // The gateway signs the upgrade's URL path (/socket.io/); the /ws
    // namespace travels inside the socket.io protocol.
    if (context.audience !== 'meeting' || !context.path?.startsWith('/socket.io')) return false;
    const userId = context.userId;
    client.data.userId = userId;
    client.data.organizationId = context.organizationId;
    client.data.browserExtension = { installationId };

    const connectedAt = Date.now();
    const refresh = () =>
      this.browserExtension
        .markOnline(userId, client.id, installationId, connectedAt)
        .catch((error: unknown) =>
          this.logger.warn(
            `Flow in Chrome presence update failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
    await refresh();
    const interval = setInterval(() => void refresh(), PRESENCE_REFRESH_MS);
    interval.unref?.();
    client.once('disconnect', () => {
      clearInterval(interval);
      void this.browserExtension.markOffline(userId, client.id).catch(() => undefined);
    });

    this.logger.log(`Client ${client.id} connected as Flow in Chrome`);
    return true;
  }

  /** Flow in Chrome: the result of a browser call it ran. */
  @SubscribeMessage(BROWSER_EXTENSION_RESULT_EVENT)
  async handleBrowserExtensionResult(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: unknown,
  ): Promise<{ outcome: string }> {
    const userId = client.data.userId;
    if (!client.data.browserExtension || !userId) return { outcome: 'not_found' };
    const parsed = ClientToolResultBodySchema.safeParse(data);
    if (!parsed.success) return { outcome: 'invalid' };
    // What the page showed, never its content: why a read came back empty.
    const page = parsed.data.ok
      ? (parsed.data.result as { page?: Record<string, unknown> } | null)?.page
      : undefined;
    this.logger.log(
      `Flow in Chrome result ${parsed.data.ok ? 'ok' : `error ${parsed.data.error.code}`}` +
        (page
          ? ` page visibility=${String(page.visibility)} text=${String(page.textLength)} window=${String(page.shownInWindow ?? false)}` +
            (page.readLength === undefined
              ? ''
              : ` read=${String(page.readLength)} mode=${String(page.readMode)}`)
          : ''),
    );
    const outcome = await this.clientToolBridge.acceptResult(userId, parsed.data);
    return { outcome };
  }

  /**
   * The desktop app: the coding agents (Codex, Claude, Grok) and projects on
   * this Mac. Sent on connect and whenever it changes; kept fresh while the
   * socket is open so Flow knows it can hand work to them.
   */
  @SubscribeMessage(MAC_AGENTS_PRESENCE_EVENT)
  async handleMacAgentsPresence(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: unknown,
  ): Promise<{ ok: boolean }> {
    const userId = client.data.userId;
    if (!client.data.authenticated || !userId || client.data.browserExtension) return { ok: false };
    const parsed = MacAgentsPresenceSchema.safeParse(data);
    if (!parsed.success) return { ok: false };
    const first = !client.data.macAgents;
    const connectedAt = client.data.macAgents?.connectedAt ?? Date.now();
    client.data.macAgents = { presence: parsed.data, connectedAt };
    const refresh = async () => {
      const current = client.data.macAgents;
      if (!current) return;
      await this.macAgents
        .report(userId, client.id, current.presence, current.connectedAt)
        .catch((error: unknown) =>
          this.logger.warn(
            `Mac agents presence update failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
    };
    await refresh();
    this.macAgents.reported(userId);
    if (first) {
      const interval = setInterval(() => void refresh(), MAC_AGENTS_REFRESH_MS);
      interval.unref?.();
      client.once('disconnect', () => {
        clearInterval(interval);
        void this.macAgents.markOffline(userId, client.id).catch(() => undefined);
      });
    }
    return { ok: true };
  }

  private getInternalContextHeader(client: AuthenticatedSocket): string | undefined {
    const header = client.handshake.headers[INTERNAL_CONTEXT_HEADER];
    return Array.isArray(header) ? header[0] : header;
  }

  private verifySignedInternalContext(
    header: string,
    secret: string,
  ): SignedInternalContext | null {
    const [encodedPayload, signature] = header.split('.');
    if (!encodedPayload || !signature) {
      return null;
    }

    const expected = createHmac('sha256', secret).update(encodedPayload).digest('base64url');
    const providedBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);
    if (
      providedBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(providedBuffer, expectedBuffer)
    ) {
      return null;
    }

    try {
      const payload = JSON.parse(
        Buffer.from(encodedPayload, 'base64url').toString('utf8'),
      ) as SignedInternalContext;
      const now = Date.now();
      if (
        typeof payload.iat !== 'number' ||
        typeof payload.exp !== 'number' ||
        payload.iat > now + MAX_INTERNAL_CONTEXT_CLOCK_SKEW_MS ||
        payload.exp < now - MAX_INTERNAL_CONTEXT_CLOCK_SKEW_MS
      ) {
        return null;
      }
      return payload;
    } catch {
      return null;
    }
  }

  private captureProvenanceFromContext(
    context: SignedInternalContext,
  ): AuthenticatedSocket['data']['captureProvenance'] | undefined {
    if (!context.captureSurface || context.captureSurface === 'LEGACY') return undefined;
    const expiresAt = context.captureProvenanceExpiresAt;
    if (
      context.version !== 2 ||
      context.audience !== 'meeting' ||
      context.method !== 'GET' ||
      !context.path?.startsWith('/ws') ||
      !context.jti ||
      !context.userId ||
      !context.organizationId ||
      !context.captureClientSessionId ||
      !context.captureMembershipId ||
      !Number.isSafeInteger(context.captureProvenanceVersion) ||
      (context.captureProvenanceVersion ?? 0) < 1 ||
      !Number.isFinite(expiresAt) ||
      expiresAt! <= Date.now() ||
      (context.captureSurface !== 'WEB' && context.captureSurface !== 'DESKTOP') ||
      (context.captureSurface === 'DESKTOP' &&
        !/^[0-9a-f]{64}$/.test(context.captureInstallationIdSha256 ?? '')) ||
      (context.captureSurface === 'WEB' && context.captureInstallationIdSha256 !== undefined)
    )
      return undefined;
    const provenanceVersion = context.captureProvenanceVersion!;
    const binding = createHash('sha256')
      .update(
        [
          context.userId,
          context.organizationId,
          context.captureMembershipId,
          context.captureClientSessionId,
          String(provenanceVersion),
        ].join('\u0000'),
      )
      .digest('hex');
    if (context.captureBinding !== binding) return undefined;
    return {
      trusted: true,
      organizationId: context.organizationId,
      userId: context.userId,
      surface: context.captureSurface,
      clientSessionId: context.captureClientSessionId,
      installationIdSha256: context.captureInstallationIdSha256 ?? null,
      membershipId: context.captureMembershipId,
      provenanceVersion,
      provenanceExpiresAt: new Date(expiresAt!),
      requestId: context.requestId ?? null,
    };
  }

  private async assertSocketLocalOwnership(
    client: AuthenticatedSocket,
    meeting: { id: string; captureOccurrenceId?: string | null },
    fence: { ownershipId: string; generation: number; leaseToken: string } | undefined,
  ): Promise<void> {
    if (!meeting.captureOccurrenceId) {
      if (
        client.data.captureProvenance?.surface === 'DESKTOP' &&
        (await this.ownership.requiresLocalOwnershipForUnmappedDesktopStart({
          provenance: client.data.captureProvenance,
          cohortKey: client.data.captureProvenance.clientSessionId,
        }))
      ) {
        throw new Error(
          'A normalized capture occurrence and current desktop ownership lease are required',
        );
      }
      return;
    }
    if (
      !client.data.captureProvenance ||
      client.data.captureProvenance.surface !== 'DESKTOP' ||
      !fence
    ) {
      throw new Error('A current desktop capture ownership lease is required');
    }
    await this.ownership.assertLocalFence({
      provenance: client.data.captureProvenance,
      occurrenceId: meeting.captureOccurrenceId,
      meetingId: meeting.id,
      fence,
    });
  }
}
