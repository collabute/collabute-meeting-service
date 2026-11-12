import { Injectable, Logger, Optional } from '@nestjs/common';
import type { XaiTranscriptionLanguage } from '../config/xai-transcription.config';
import { PosthogLogsService } from '../ai';
import { OrganizationTranscriptionPolicyService } from './organization-transcription-policy.service';
import { RealtimeTranscriptionService } from './realtime-transcription.service';
import type {
  AudioChunkPayload,
  LiveTranscriptionProvider,
  MeetingMode,
  RealtimeTranscriptCallback,
  RealtimeTranscriptPersistenceFence,
} from './transcription.types';
import { SonioxRealtimeTranscriptionService } from './soniox-realtime-transcription.service';
import { RoomAudioRecorderService } from '../audio/room-audio-recorder.service';

interface ProviderRoute {
  provider: LiveTranscriptionProvider;
  meetingId: string;
  generation: number;
  organizationId: string;
  language?: XaiTranscriptionLanguage;
  languageHints?: string[];
  audioAccepted: boolean;
}

interface CallbackRegistration {
  callback: RealtimeTranscriptCallback;
  persistenceFence?: RealtimeTranscriptPersistenceFence;
}

/**
 * Keeps one stable provider route for each meeting capture generation.
 * Organization targeting is evaluated once, before the first audio frame, so
 * a WorkOS flag change cannot split one meeting across two providers.
 */
@Injectable()
export class OrganizationAwareRealtimeTranscriptionService implements LiveTranscriptionProvider {
  readonly providerName = 'organization-router' as const;
  private readonly logger = new Logger(OrganizationAwareRealtimeTranscriptionService.name);
  private readonly routes = new Map<string, ProviderRoute>();
  private readonly routeStarts = new Map<string, Promise<ProviderRoute>>();
  private readonly callbacks = new Map<string, CallbackRegistration>();
  private readonly meetingModes = new Map<string, MeetingMode>();

  constructor(
    private readonly policy: OrganizationTranscriptionPolicyService,
    private readonly deepgram: RealtimeTranscriptionService,
    private readonly soniox: SonioxRealtimeTranscriptionService,
    @Optional()
    private readonly posthogLogs?: PosthogLogsService,
    @Optional()
    private readonly roomAudio?: RoomAudioRecorderService,
  ) {}

  isAvailable(): boolean {
    return this.deepgram.isAvailable() || this.soniox.isAvailable();
  }

  registerCallback(
    meetingId: string,
    callback: RealtimeTranscriptCallback,
    generation = 0,
    persistenceFence?: RealtimeTranscriptPersistenceFence,
  ): void {
    const captureKey = this.getCaptureKey(meetingId, generation);
    this.callbacks.set(captureKey, { callback, persistenceFence });
    this.routes
      .get(captureKey)
      ?.provider.registerCallback(meetingId, callback, generation, persistenceFence);
  }

  unregisterCallback(meetingId: string, generation = 0): void {
    const captureKey = this.getCaptureKey(meetingId, generation);
    this.routes.get(captureKey)?.provider.unregisterCallback(meetingId, generation);
    this.callbacks.delete(captureKey);
  }

  hasCallback(meetingId: string, generation = 0): boolean {
    return this.callbacks.has(this.getCaptureKey(meetingId, generation));
  }

  setMeetingMode(meetingId: string, mode: MeetingMode, generation = 0): void {
    const captureKey = this.getCaptureKey(meetingId, generation);
    this.meetingModes.set(captureKey, mode);
    this.routes.get(captureKey)?.provider.setMeetingMode(meetingId, mode, generation);
  }

  getMeetingMode(meetingId: string, generation = 0): MeetingMode {
    const captureKey = this.getCaptureKey(meetingId, generation);
    return (
      this.routes.get(captureKey)?.provider.getMeetingMode(meetingId, generation) ??
      this.meetingModes.get(captureKey) ??
      'STANDARD'
    );
  }

  async processAudioChunk(chunk: AudioChunkPayload): Promise<void> {
    const organizationId = chunk.organizationId?.trim();
    if (!organizationId) {
      throw new Error('Trusted organization ID is required for real-time transcription routing');
    }

    const generation = chunk.captureGeneration ?? 0;
    const route = await this.getOrCreateRoute(chunk.meetingId, organizationId, generation);
    try {
      await route.provider.processAudioChunk({
        ...chunk,
        transcriptionLanguage: route.language,
        transcriptionLanguageHints: route.languageHints,
      });
      route.audioAccepted = true;
      this.keepRoomAudio(route, chunk);
    } catch (error) {
      if (
        route.provider.providerName === 'soniox' &&
        !route.audioAccepted &&
        this.deepgram.isAvailable()
      ) {
        this.logger.warn(
          `Initial Soniox session failed for meeting ${chunk.meetingId}; falling back to Deepgram before audio was accepted`,
        );
        this.posthogLogs?.info('[transcription] provider_route_fallback', {
          meetingId: chunk.meetingId,
          organizationId,
          generation,
          selectedProvider: 'soniox',
          provider: 'deepgram',
          reason: 'initial_connection_failed',
        });
        route.provider.unregisterCallback(chunk.meetingId, generation);
        route.provider = this.deepgram;
        route.language = undefined;
        route.languageHints = undefined;
        this.registerRouteState(route, chunk.meetingId, generation);
        await route.provider.processAudioChunk({
          ...chunk,
          transcriptionLanguage: undefined,
          transcriptionLanguageHints: undefined,
        });
        route.audioAccepted = true;
        this.keepRoomAudio(route, chunk);
        return;
      }
      throw error;
    }
  }

  closeSession(meetingId: string, source: 'system' | 'microphone', generation = 0): void {
    this.routes
      .get(this.getCaptureKey(meetingId, generation))
      ?.provider.closeSession(meetingId, source, generation);
  }

  async closeAllSessions(meetingId: string, generation = 0): Promise<void> {
    const captureKey = this.getCaptureKey(meetingId, generation);
    const route =
      this.routes.get(captureKey) ??
      (await this.routeStarts.get(captureKey)?.catch(() => undefined));
    try {
      await route?.provider.closeAllSessions(meetingId, generation);
    } finally {
      await this.roomAudio?.flush(meetingId);
      this.routes.delete(captureKey);
      this.routeStarts.delete(captureKey);
      this.callbacks.delete(captureKey);
      this.meetingModes.delete(captureKey);
    }
  }

  async closeAllActiveSessions(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.routes.values()].map((route) =>
        this.closeAllSessions(route.meetingId, route.generation),
      ),
    );
    const failed = results.filter((result) => result.status === 'rejected').length;
    if (failed > 0) {
      this.logger.warn(`Failed to flush ${failed} live transcription route(s) during drain`);
    }
  }

  /** Keeps a temporary copy of room microphone audio for the end-of-meeting speaker pass. */
  private keepRoomAudio(route: ProviderRoute, chunk: AudioChunkPayload): void {
    if (!this.roomAudio?.isEnabled() || chunk.source !== 'microphone') return;
    if (route.language === 'fa') return;
    if (this.getMeetingMode(chunk.meetingId, route.generation) !== 'MEETING_ROOM') return;
    this.roomAudio.append(chunk);
  }

  getProviderName(meetingId: string, generation = 0): 'deepgram' | 'xai' | 'soniox' | 'pending' {
    const providerName = this.routes.get(this.getCaptureKey(meetingId, generation))?.provider
      .providerName;
    return providerName === 'deepgram' || providerName === 'xai' || providerName === 'soniox'
      ? providerName
      : 'pending';
  }

  getLanguage(meetingId: string, generation = 0): XaiTranscriptionLanguage | undefined {
    return this.routes.get(this.getCaptureKey(meetingId, generation))?.language;
  }

  private getOrCreateRoute(
    meetingId: string,
    organizationId: string,
    generation: number,
  ): Promise<ProviderRoute> {
    const captureKey = this.getCaptureKey(meetingId, generation);
    const existing = this.routes.get(captureKey);
    if (existing) {
      if (existing.organizationId !== organizationId) {
        return Promise.reject(new Error('Meeting transcription organization changed mid-capture'));
      }
      return Promise.resolve(existing);
    }

    const pending = this.routeStarts.get(captureKey);
    if (pending) return pending;

    const started = this.createRoute(meetingId, organizationId, generation).finally(() => {
      this.routeStarts.delete(captureKey);
    });
    this.routeStarts.set(captureKey, started);
    return started;
  }

  private async createRoute(
    meetingId: string,
    organizationId: string,
    generation: number,
  ): Promise<ProviderRoute> {
    const captureKey = this.getCaptureKey(meetingId, generation);
    const resolved = await this.policy.resolve(organizationId);

    let provider: LiveTranscriptionProvider;
    if (resolved.provider === 'soniox') {
      provider = this.soniox.isAvailable() ? this.soniox : this.deepgram;
      if (provider === this.deepgram) {
        this.logger.warn(
          `Soniox is selected for organization ${organizationId} but unavailable; using Deepgram before capture starts`,
        );
      }
    } else {
      provider = this.deepgram;
    }
    if (!provider.isAvailable()) {
      const providerLabel = resolved.provider === 'soniox' ? 'Soniox' : 'Deepgram';
      throw new Error(`${providerLabel} is unavailable for real-time transcription`);
    }
    const language = resolved.language;

    const route: ProviderRoute = {
      provider,
      meetingId,
      generation,
      organizationId,
      language,
      languageHints: provider.providerName === 'soniox' ? resolved.languageHints : undefined,
      audioAccepted: false,
    };
    this.routes.set(captureKey, route);

    this.registerRouteState(route, meetingId, generation);

    this.logger.log(
      `Meeting ${meetingId} routed to ${provider.providerName} for organization ${organizationId}` +
        (language ? ` with language=${language}` : '') +
        (route.languageHints?.length ? ` with hints=${route.languageHints.join(',')}` : '') +
        ` (${resolved.source})`,
    );
    this.posthogLogs?.info('[transcription] provider_route_decided', {
      meetingId,
      organizationId,
      generation,
      selectedProvider: resolved.provider,
      provider: provider.providerName,
      decisionSource: resolved.source,
      sonioxAvailable: this.soniox.isAvailable(),
      deepgramAvailable: this.deepgram.isAvailable(),
    });
    return route;
  }

  private registerRouteState(route: ProviderRoute, meetingId: string, generation: number): void {
    const captureKey = this.getCaptureKey(meetingId, generation);
    const registration = this.callbacks.get(captureKey);
    if (registration) {
      route.provider.registerCallback(
        meetingId,
        registration.callback,
        generation,
        registration.persistenceFence,
      );
    }
    const mode = this.meetingModes.get(captureKey);
    if (mode) route.provider.setMeetingMode(meetingId, mode, generation);
  }

  private getCaptureKey(meetingId: string, generation: number): string {
    return `${meetingId}:g${generation}`;
  }
}
