import type { AgentJobDto } from '../agent-jobs/agent-jobs.types';
import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import {
  ServerEvents,
  type MeetingStartedPayload,
  type MeetingEndedPayload,
  type MeetingStatusChangedPayload,
  type AudioChunkReceivedPayload,
  type TranscriptionProgressPayload,
  type TranscriptionCompletePayload,
  type RealtimeTranscriptPayload,
  type SpeakerNamesPayload,
  type SpeechInputStartedPayload,
  type SpeechInputErrorPayload,
  type SpeechInputStoppedPayload,
  type SpeechInputTranscriptPayload,
  type TaskExtractedPayload,
  type TaskUpdatedPayload,
  type NotificationSentPayload,
  type CalendarEventReminderPayload,
  type CalendarWatchSyncStartedPayload,
  type CalendarWatchSyncCompletedPayload,
  type MeetingOverviewStartedPayload,
  type MeetingOverviewDeltaPayload,
  type MeetingOverviewCompletedPayload,
  type MeetingOverviewFailedPayload,
  type MeetingShareReadyPayload,
  type MeetingPrepReadyPayload,
  type InboxNotificationPayload,
  type MeetingModeChangedPayload,
} from './websocket.types';
import type { Server } from 'socket.io';
import { AppWebSocketGateway } from './websocket.gateway';

interface IGateway {
  server: Server;
  closeLiveSessionsEverywhere(meetingId: string, generation?: number): Promise<void>;
}

@Injectable()
export class WebSocketService {
  private readonly logger = new Logger(WebSocketService.name);

  constructor(
    @Inject(forwardRef(() => AppWebSocketGateway))
    private readonly gateway: IGateway,
  ) {}

  closeLiveSessionsEverywhere(meetingId: string, generation?: number): Promise<void> {
    return this.gateway.closeLiveSessionsEverywhere(meetingId, generation);
  }

  // Meeting events
  emitMeetingStarted(meetingId: string, payload: MeetingStartedPayload): void {
    this.emitToMeeting(meetingId, ServerEvents.MEETING_STARTED, payload);
  }

  emitMeetingEnded(meetingId: string, payload: MeetingEndedPayload): void {
    this.emitToMeeting(meetingId, ServerEvents.MEETING_ENDED, payload);
  }

  emitMeetingStatusChanged(userId: string, payload: MeetingStatusChangedPayload): void {
    this.emitToUser(userId, ServerEvents.MEETING_STATUS_CHANGED, payload);
  }

  emitMeetingModeChanged(meetingId: string, payload: MeetingModeChangedPayload): void {
    this.emitToMeeting(meetingId, ServerEvents.MEETING_MODE_CHANGED, payload);
  }

  // Audio events
  emitAudioChunkReceived(meetingId: string, payload: AudioChunkReceivedPayload): void {
    this.emitToMeeting(meetingId, ServerEvents.AUDIO_CHUNK_RECEIVED, payload);
  }

  // Transcription events
  emitTranscriptionProgress(meetingId: string, payload: TranscriptionProgressPayload): void {
    this.emitToMeeting(meetingId, ServerEvents.TRANSCRIPTION_PROGRESS, payload);
  }

  emitTranscriptionComplete(meetingId: string, payload: TranscriptionCompletePayload): void {
    this.emitToMeeting(meetingId, ServerEvents.TRANSCRIPTION_COMPLETE, payload);
  }

  // Real-time transcription events
  emitRealtimeTranscript(meetingId: string, payload: RealtimeTranscriptPayload): void {
    this.emitToMeeting(meetingId, ServerEvents.REALTIME_TRANSCRIPT, payload);
  }

  /**
   * Interim lines and empty "clear" finals go only to clients that joined with
   * the transcript-interim capability; older clients can't render them.
   */
  emitInterimTranscript(meetingId: string, payload: RealtimeTranscriptPayload): void {
    this.emitToRoom(`meeting:${meetingId}:interim`, ServerEvents.REALTIME_TRANSCRIPT, payload);
  }

  emitSpeakerNames(meetingId: string, payload: SpeakerNamesPayload): void {
    this.emitToMeeting(meetingId, ServerEvents.SPEAKER_NAMES, payload);
  }

  emitSpeechInputStarted(sessionId: string, payload: SpeechInputStartedPayload): void {
    this.emitToRoom(`speech-input:${sessionId}`, ServerEvents.SPEECH_INPUT_STARTED, payload);
  }

  emitSpeechInputTranscript(sessionId: string, payload: SpeechInputTranscriptPayload): void {
    this.emitToRoom(`speech-input:${sessionId}`, ServerEvents.SPEECH_INPUT_TRANSCRIPT, payload);
  }

  emitSpeechInputStopped(sessionId: string, payload: SpeechInputStoppedPayload): void {
    this.emitToRoom(`speech-input:${sessionId}`, ServerEvents.SPEECH_INPUT_STOPPED, payload);
  }

  emitSpeechInputError(sessionId: string, payload: SpeechInputErrorPayload): void {
    this.emitToRoom(`speech-input:${sessionId}`, ServerEvents.SPEECH_INPUT_ERROR, payload);
  }

  // Task events
  emitTaskExtracted(meetingId: string, payload: TaskExtractedPayload): void {
    this.emitToMeeting(meetingId, ServerEvents.TASK_EXTRACTED, payload);
  }

  emitTaskUpdated(organizationId: string, payload: TaskUpdatedPayload): void {
    this.emitToOrganization(organizationId, ServerEvents.TASK_UPDATED, payload);
  }

  // Notification events
  emitNotificationSent(userId: string, payload: NotificationSentPayload): void {
    this.emitToUser(userId, ServerEvents.NOTIFICATION_SENT, payload);
  }

  // Calendar events
  emitCalendarEventReminder(userId: string, payload: CalendarEventReminderPayload): void {
    this.emitToUser(userId, ServerEvents.CALENDAR_EVENT_REMINDER, payload);
  }

  emitCalendarWatchSyncStarted(userId: string, payload: CalendarWatchSyncStartedPayload): void {
    this.emitToUser(userId, ServerEvents.CALENDAR_WATCH_SYNC_STARTED, payload);
  }

  emitCalendarWatchSyncCompleted(userId: string, payload: CalendarWatchSyncCompletedPayload): void {
    this.emitToUser(userId, ServerEvents.CALENDAR_WATCH_SYNC_COMPLETED, payload);
  }

  emitMeetingOverviewStarted(userId: string, payload: MeetingOverviewStartedPayload): void {
    this.emitToUser(userId, ServerEvents.MEETING_OVERVIEW_STARTED, payload);
  }

  emitMeetingOverviewDelta(userId: string, payload: MeetingOverviewDeltaPayload): void {
    this.emitToUser(userId, ServerEvents.MEETING_OVERVIEW_DELTA, payload);
  }

  emitMeetingOverviewCompleted(userId: string, payload: MeetingOverviewCompletedPayload): void {
    this.emitToUser(userId, ServerEvents.MEETING_OVERVIEW_COMPLETED, payload);
  }

  emitMeetingOverviewFailed(userId: string, payload: MeetingOverviewFailedPayload): void {
    this.emitToUser(userId, ServerEvents.MEETING_OVERVIEW_FAILED, payload);
  }

  // Post-meeting share content ready
  emitMeetingShareReady(userId: string, payload: MeetingShareReadyPayload): void {
    this.emitToUser(userId, ServerEvents.MEETING_SHARE_READY, payload);
  }

  emitMeetingPrepReady(userId: string, payload: MeetingPrepReadyPayload): void {
    this.emitToUser(userId, ServerEvents.MEETING_PREP_READY, payload);
  }

  // Inbox notification (desktop app inbox UI)
  emitInboxNotification(userId: string, notification: InboxNotificationPayload): void {
    this.emitToUser(userId, ServerEvents.INBOX_NOTIFICATION, notification);
  }

  /** A background agent job changed (status, step, approval, result). */
  emitAgentJobUpdated(userId: string, job: AgentJobDto): void {
    this.emitToUser(userId, ServerEvents.AGENT_JOB_UPDATED, job);
  }

  // Low-level emit methods
  private emitToMeeting<T>(meetingId: string, event: string, payload: T): void {
    this.emitToRoom(`meeting:${meetingId}`, event, payload);
  }

  private emitToRoom<T>(room: string, event: string, payload: T): void {
    try {
      this.gateway.server.to(room).emit(event, payload);
      this.logger.debug(`Emitted ${event} to ${room}`);
    } catch (error) {
      this.logger.error(`Failed to emit ${event} to ${room}`, error);
    }
  }

  private emitToOrganization<T>(organizationId: string, event: string, payload: T): void {
    try {
      this.gateway.server.to(`org:${organizationId}`).emit(event, payload);
      this.logger.debug(`Emitted ${event} to org:${organizationId}`);
    } catch (error) {
      this.logger.error(`Failed to emit ${event} to org:${organizationId}`, error);
    }
  }

  private emitToUser<T>(userId: string, event: string, payload: T): void {
    try {
      this.gateway.server.to(`user:${userId}`).emit(event, payload);
      this.logger.debug(`Emitted ${event} to user:${userId}`);
    } catch (error) {
      this.logger.error(`Failed to emit ${event} to user:${userId}`, error);
    }
  }

  // Broadcast to all connected clients
  broadcast<T>(event: string, payload: T): void {
    try {
      this.gateway.server.emit(event, payload);
      this.logger.debug(`Broadcast ${event}`);
    } catch (error) {
      this.logger.error(`Failed to broadcast ${event}`, error);
    }
  }
}
