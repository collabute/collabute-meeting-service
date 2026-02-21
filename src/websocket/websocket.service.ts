import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import {
  ServerEvents,
  type MeetingStartedPayload,
  type MeetingEndedPayload,
  type MeetingStatusChangedPayload,
  type AudioChunkReceivedPayload,
  type AudioEchoRiskPayload,
  type TranscriptionProgressPayload,
  type TranscriptionCompletePayload,
  type RealtimeTranscriptPayload,
  type TaskExtractedPayload,
  type TaskUpdatedPayload,
  type NotificationSentPayload,
  type CalendarEventReminderPayload,
  type SuggestionReadyPayload,
  type MeetingShareReadyPayload,
  type InboxNotificationPayload,
} from './websocket.types';
import type { Server } from 'socket.io';
import { AppWebSocketGateway } from './websocket.gateway';

interface IGateway {
  server: Server;
}

@Injectable()
export class WebSocketService {
  private readonly logger = new Logger(WebSocketService.name);

  constructor(
    @Inject(forwardRef(() => AppWebSocketGateway))
    private readonly gateway: IGateway,
  ) {}

  // Meeting events
  emitMeetingStarted(meetingId: string, payload: MeetingStartedPayload): void {
    this.emitToMeeting(meetingId, ServerEvents.MEETING_STARTED, payload);
  }

  emitMeetingEnded(meetingId: string, payload: MeetingEndedPayload): void {
    this.emitToMeeting(meetingId, ServerEvents.MEETING_ENDED, payload);
  }

  emitMeetingStatusChanged(
    userId: string,
    payload: MeetingStatusChangedPayload,
  ): void {
    this.emitToUser(userId, ServerEvents.MEETING_STATUS_CHANGED, payload);
  }

  // Audio events
  emitAudioChunkReceived(
    meetingId: string,
    payload: AudioChunkReceivedPayload,
  ): void {
    this.emitToMeeting(meetingId, ServerEvents.AUDIO_CHUNK_RECEIVED, payload);
  }

  emitAudioEchoRisk(meetingId: string, payload: AudioEchoRiskPayload): void {
    this.emitToMeeting(meetingId, ServerEvents.AUDIO_ECHO_RISK, payload);
  }

  // Transcription events
  emitTranscriptionProgress(
    meetingId: string,
    payload: TranscriptionProgressPayload,
  ): void {
    this.emitToMeeting(meetingId, ServerEvents.TRANSCRIPTION_PROGRESS, payload);
  }

  emitTranscriptionComplete(
    meetingId: string,
    payload: TranscriptionCompletePayload,
  ): void {
    this.emitToMeeting(meetingId, ServerEvents.TRANSCRIPTION_COMPLETE, payload);
  }

  // Real-time transcription events
  emitRealtimeTranscript(
    meetingId: string,
    payload: RealtimeTranscriptPayload,
  ): void {
    this.emitToMeeting(meetingId, ServerEvents.REALTIME_TRANSCRIPT, payload);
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
  emitCalendarEventReminder(
    userId: string,
    payload: CalendarEventReminderPayload,
  ): void {
    this.emitToUser(userId, ServerEvents.CALENDAR_EVENT_REMINDER, payload);
  }

  // Slack suggestion events (from communication-service via Inngest)
  emitSuggestionReady(userId: string, payload: SuggestionReadyPayload): void {
    this.emitToUser(userId, ServerEvents.SUGGESTION_READY, payload);
  }

  // Post-meeting share content ready
  emitMeetingShareReady(
    userId: string,
    payload: MeetingShareReadyPayload,
  ): void {
    this.emitToUser(userId, ServerEvents.MEETING_SHARE_READY, payload);
  }

  // Inbox notification (desktop app inbox UI)
  emitInboxNotification(
    userId: string,
    notification: InboxNotificationPayload,
  ): void {
    this.emitToUser(userId, ServerEvents.INBOX_NOTIFICATION, notification);
  }

  // Low-level emit methods
  private emitToMeeting<T>(meetingId: string, event: string, payload: T): void {
    try {
      this.gateway.server.to(`meeting:${meetingId}`).emit(event, payload);
      this.logger.debug(`Emitted ${event} to meeting:${meetingId}`);
    } catch (error) {
      this.logger.error(
        `Failed to emit ${event} to meeting:${meetingId}`,
        error,
      );
    }
  }

  private emitToOrganization<T>(
    organizationId: string,
    event: string,
    payload: T,
  ): void {
    try {
      this.gateway.server.to(`org:${organizationId}`).emit(event, payload);
      this.logger.debug(`Emitted ${event} to org:${organizationId}`);
    } catch (error) {
      this.logger.error(
        `Failed to emit ${event} to org:${organizationId}`,
        error,
      );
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
