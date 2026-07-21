import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Inject,
  Param,
  Post,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AudioService } from './audio.service';
import { CurrentUser, type RequestUser, ZodValidationPipe } from '../common';
import {
  AudioChunkUploadSchema,
  LocalCaptureFenceSchema,
  LocalCaptureReleaseSchema,
  BotToLocalHandoffSchema,
  type AudioChunkUpload,
  type LocalCaptureFence,
  type LocalCaptureRelease,
  type BotToLocalHandoff,
} from './audio.types';
import {
  REALTIME_TRANSCRIPTION_ACTIVE,
  type LiveTranscriptionProvider,
} from '../transcription/transcription.types';
import { Permission, RequirePermissions } from '../common/guards/permissions.guard';
import { MeetingAccessService } from '../meetings/services/meeting-access.service';
import { CaptureOwnershipService } from '../capture/ownership/ownership.service';

@Controller('meetings/:meetingId/audio')
export class AudioController {
  constructor(
    private readonly audioService: AudioService,
    @Inject(REALTIME_TRANSCRIPTION_ACTIVE)
    private readonly realtimeTranscription: LiveTranscriptionProvider,
    private readonly accessService: MeetingAccessService,
    private readonly ownership: CaptureOwnershipService,
  ) {}

  @Post('chunks')
  @RequirePermissions(Permission.MEETING_CREATE)
  async uploadChunk(
    @CurrentUser() user: RequestUser,
    @Param('meetingId') meetingId: string,
    @Body(new ZodValidationPipe(AudioChunkUploadSchema)) data: AudioChunkUpload,
  ) {
    await this.assertMeetingWriteAccess(user, meetingId, 'upload audio to');
    await this.assertLocalOwnership(user, meetingId, data.ownership);
    const result = await this.audioService.uploadChunk(meetingId, user.organizationId, data, () =>
      this.assertLocalOwnership(user, meetingId, data.ownership),
    );
    const hasRealtimePayload =
      data.mimeType.toLowerCase() === 'audio/x-float32' &&
      data.source &&
      data.timestamp !== undefined &&
      data.sampleRate &&
      data.channels &&
      data.samples;
    if (
      result.meetingStatus === 'IN_PROGRESS' &&
      result.status !== 'TRANSCRIBED' &&
      hasRealtimePayload
    ) {
      if (!this.realtimeTranscription.isAvailable()) {
        // The chunk is already durable in S3/DB, but a retry must retain its
        // original metadata until a live provider can atomically claim it.
        throw new ServiceUnavailableException('Real-time transcription not available');
      }
      const claimed = await this.audioService.claimForRealtime(meetingId, data.sequenceNumber);
      if (!claimed) {
        throw new ServiceUnavailableException('Audio chunk is awaiting retry');
      }
      try {
        await this.realtimeTranscription.processAudioChunk({
          meetingId,
          sequenceNumber: data.sequenceNumber,
          source: data.source!,
          timestamp: data.timestamp!,
          duration: data.duration,
          sampleRate: data.sampleRate!,
          channels: data.channels!,
          samples: data.samples!,
          data: data.data,
          captureGeneration: data.ownership?.generation ?? 0,
          organizationId: user.organizationId,
        });
        await this.audioService.markRealtimeTranscribed(meetingId, data.sequenceNumber);
        return { ...result, status: 'TRANSCRIBED' as const };
      } catch (error) {
        await this.audioService.releaseRealtimeClaim(meetingId, data.sequenceNumber);
        throw new ServiceUnavailableException(
          error instanceof Error ? error.message : 'Real-time transcription failed',
        );
      }
    }
    return result;
  }

  @Get('chunks')
  @RequirePermissions(Permission.MEETING_VIEW)
  async getChunks(@CurrentUser() user: RequestUser, @Param('meetingId') meetingId: string) {
    await this.assertMeetingReadAccess(user, meetingId);
    return this.audioService.getChunks(meetingId, user.organizationId);
  }

  @Post('ownership/heartbeat')
  @RequirePermissions(Permission.MEETING_CREATE)
  async heartbeatOwnership(
    @CurrentUser() user: RequestUser,
    @Param('meetingId') meetingId: string,
    @Body(new ZodValidationPipe(LocalCaptureFenceSchema)) fence: LocalCaptureFence,
  ) {
    await this.assertMeetingWriteAccess(user, meetingId, 'heartbeat capture ownership for');
    const context = await this.requireOwnedDesktopMeeting(user, meetingId, fence);
    const ownership = await this.ownership.heartbeatLocal({
      provenance: user.captureProvenance!,
      occurrenceId: context.captureOccurrenceId,
      meetingId,
      fence,
    });
    return {
      ownershipId: ownership.id,
      generation: ownership.generation,
      leaseExpiresAt: ownership.leaseExpiresAt,
    };
  }

  @Post('ownership/release')
  @RequirePermissions(Permission.MEETING_CREATE)
  async releaseOwnership(
    @CurrentUser() user: RequestUser,
    @Param('meetingId') meetingId: string,
    @Body(new ZodValidationPipe(LocalCaptureReleaseSchema)) input: LocalCaptureRelease,
  ) {
    await this.assertMeetingWriteAccess(user, meetingId, 'release capture ownership for');
    const context = await this.requireOwnedDesktopMeeting(user, meetingId, input);
    const ownership = await this.ownership.releaseLocal({
      provenance: user.captureProvenance!,
      occurrenceId: context.captureOccurrenceId,
      meetingId,
      fence: input,
      terminalState: input.terminalState,
    });
    return { ownershipId: ownership.id, generation: ownership.generation, state: ownership.state };
  }

  @Post('ownership/handoff-to-local')
  @RequirePermissions(Permission.MEETING_CREATE)
  async requestBotToLocalHandoff(
    @CurrentUser() user: RequestUser,
    @Param('meetingId') meetingId: string,
    @Body(new ZodValidationPipe(BotToLocalHandoffSchema)) input: BotToLocalHandoff,
  ) {
    await this.assertMeetingWriteAccess(user, meetingId, 'request a capture handoff for');
    const context = await this.audioService.getCaptureContext(meetingId, user.organizationId);
    if (
      !context.captureOccurrenceId ||
      !user.captureProvenance ||
      user.captureProvenance.surface !== 'DESKTOP'
    ) {
      throw new ForbiddenException('BOT to local handoff requires trusted DESKTOP provenance');
    }
    return this.ownership.requestBotToLocalHandoff({
      provenance: user.captureProvenance,
      occurrenceId: context.captureOccurrenceId,
      expectedGeneration: input.expectedGeneration,
    });
  }

  @Delete('chunks')
  @RequirePermissions(Permission.MEETING_DELETE)
  async deleteChunks(@CurrentUser() user: RequestUser, @Param('meetingId') meetingId: string) {
    await this.assertMeetingWriteAccess(user, meetingId, 'delete audio from');
    return this.audioService.deleteChunks(meetingId, user.organizationId);
  }

  private async assertMeetingReadAccess(user: RequestUser, meetingId: string): Promise<void> {
    if (this.accessService.isAdminOrOwner(user.role)) return;
    await this.accessService.assertViewerCanAccessMeeting(meetingId, this.viewerContext(user));
  }

  private async assertMeetingWriteAccess(
    user: RequestUser,
    meetingId: string,
    action: string,
  ): Promise<void> {
    if (this.accessService.isAdminOrOwner(user.role)) return;
    const access = await this.accessService.assertViewerCanAccessMeeting(
      meetingId,
      this.viewerContext(user),
    );
    if (!access.canShare && !access.canRegenerateSummary) {
      throw new ForbiddenException(`Cannot ${action} this meeting`);
    }
  }

  private viewerContext(user: RequestUser) {
    return {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      role: user.role,
    };
  }

  private async assertLocalOwnership(
    user: RequestUser,
    meetingId: string,
    fence: AudioChunkUpload['ownership'],
  ): Promise<void> {
    if (!user.captureProvenance && !fence) return;
    const context = await this.audioService.getCaptureContext(meetingId, user.organizationId);
    if (!context.captureOccurrenceId) {
      if (
        user.captureProvenance?.surface === 'DESKTOP' &&
        (await this.ownership.requiresLocalOwnershipForUnmappedDesktopStart({
          provenance: user.captureProvenance,
          cohortKey: user.captureProvenance.clientSessionId,
        }))
      ) {
        throw new ForbiddenException(
          'A normalized capture occurrence and current desktop ownership lease are required',
        );
      }
      return;
    }
    if (!user.captureProvenance || user.captureProvenance.surface !== 'DESKTOP' || !fence) {
      throw new ForbiddenException('A current desktop capture ownership lease is required');
    }
    await this.ownership.assertLocalFence({
      provenance: user.captureProvenance,
      occurrenceId: context.captureOccurrenceId,
      meetingId,
      fence,
    });
  }

  private async requireOwnedDesktopMeeting(
    user: RequestUser,
    meetingId: string,
    fence: LocalCaptureFence,
  ) {
    const context = await this.audioService.getCaptureContext(meetingId, user.organizationId);
    if (
      !context.captureOccurrenceId ||
      !user.captureProvenance ||
      user.captureProvenance.surface !== 'DESKTOP'
    ) {
      throw new ForbiddenException('A current desktop capture ownership lease is required');
    }
    await this.ownership.assertLocalFence({
      provenance: user.captureProvenance,
      occurrenceId: context.captureOccurrenceId,
      meetingId,
      fence,
    });
    return context as typeof context & { captureOccurrenceId: string };
  }
}
