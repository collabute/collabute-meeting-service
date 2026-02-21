import { z } from 'zod';
import type { SpeakerLabel } from '../transcription/transcription.types';

// Server -> Client events
export const ServerEvents = {
  MEETING_STARTED: 'meeting:started',
  MEETING_ENDED: 'meeting:ended',
  MEETING_STATUS_CHANGED: 'meeting:status-changed',
  AUDIO_CHUNK_RECEIVED: 'audio:chunk_received',
  TRANSCRIPTION_PROGRESS: 'transcription:progress',
  TRANSCRIPTION_COMPLETE: 'transcription:complete',
  REALTIME_TRANSCRIPT: 'transcript:realtime',
  AUDIO_ECHO_RISK: 'audio:echo-risk',
  TASK_EXTRACTED: 'task:extracted',
  TASK_UPDATED: 'task:updated',
  NOTIFICATION_SENT: 'notification:sent',
  CALENDAR_EVENT_REMINDER: 'calendar:event-reminder',
  SUGGESTION_READY: 'suggestion:ready',
  MEETING_SHARE_READY: 'meeting:share-ready',
  INBOX_NOTIFICATION: 'inbox:notification',
  ERROR: 'error',
} as const;

// Client -> Server events
export const ClientEvents = {
  MEETING_JOIN: 'meeting:join',
  MEETING_LEAVE: 'meeting:leave',
  TASK_SUBSCRIBE: 'task:subscribe',
  AUTHENTICATE: 'authenticate',
  AUDIO_CHUNK: 'audio:chunk',
  AUDIO_END: 'audio:end',
} as const;

// Event payload schemas
export const MeetingJoinSchema = z.object({
  meetingId: z.string(),
});

export const MeetingLeaveSchema = z.object({
  meetingId: z.string(),
});

export const AuthenticateSchema = z.object({
  token: z.string(),
});

// Audio chunk payload from desktop app
export const AudioChunkSchema = z.object({
  meetingId: z.string(),
  sequenceNumber: z.number().int().nonnegative(),
  source: z.enum(['system', 'microphone']),
  timestamp: z.number(),
  duration: z.number(),
  sampleRate: z.number().default(16000),
  channels: z.number().default(1),
  samples: z.number(),
  data: z.string(), // base64 encoded Float32Array
  mimeType: z.string().default('audio/wav'),
});

export type AudioChunkPayload = z.infer<typeof AudioChunkSchema>;

// Audio end payload
export const AudioEndSchema = z.object({
  meetingId: z.string(),
});

export type AudioEndPayload = z.infer<typeof AudioEndSchema>;

// Payload types
export interface MeetingStartedPayload {
  meetingId: string;
  title: string | null;
  startedAt: string;
}

export interface MeetingEndedPayload {
  meetingId: string;
  endedAt: string;
}

export interface AudioChunkReceivedPayload {
  meetingId: string;
  sequenceNumber: number;
  duration: number;
  totalDuration: number;
}

export interface TranscriptionProgressPayload {
  meetingId: string;
  progress: number;
  chunksProcessed: number;
  totalChunks: number;
}

// Real-time transcription segment (sent during live transcription)
export interface RealtimeTranscriptPayload {
  id: string;
  meetingId: string;
  text: string;
  speaker: SpeakerLabel;
  startTime: number;
  endTime: number;
  confidence: number;
  isFinal: boolean;
  source: 'system' | 'microphone';
  attributionMode?: 'source_forced' | 'diarized' | 'overlap' | 'suppressed';
  attributionConfidence?: number;
  isOverlap?: boolean;
  suppressedReason?: 'loopback_echo' | 'low_snr';
}

export interface AudioEchoRiskPayload {
  meetingId: string;
  riskLevel: 'low' | 'medium' | 'high';
  correlation: number;
  recommendedAction: 'switch_to_headset';
}

export interface TranscriptionCompletePayload {
  meetingId: string;
  wordCount: number;
  durationSeconds: number;
}

export interface TaskExtractedPayload {
  meetingId: string;
  task: {
    id: string;
    title: string;
    assigneeId: string | null;
    assigneeName: string | null;
    priority: string;
    confidence: number;
  };
}

export interface TaskUpdatedPayload {
  taskId: string;
  status: string;
  updatedAt: string;
}

export interface NotificationSentPayload {
  taskId: string;
  channel: string;
  status: string;
}

export interface ErrorPayload {
  code: string;
  message: string;
}

export interface CalendarEventReminderPayload {
  eventId: string;
  title: string;
  startTime: string;
  endTime: string;
  meetingUrl: string | null;
  minutesUntil: number;
  reminderType: '10min' | '1min';
  /** Memory-enriched context notes (e.g. attendee tasks, recent decisions) */
  contextNotes?: string;
}

export interface MeetingStatusChangedPayload {
  meetingId: string;
  title: string;
  previousStatus: string;
  newStatus: string;
}

// Slack suggestion ready notification (from communication-service)
export interface SuggestionReadyPayload {
  id: string;
  contextType: string;
  contextId: string;
  preview: string;
}

// Inbox notification (from gateway user_notifications)
export interface InboxNotificationPayload {
  id: string;
  title: string;
  description: string | null;
  type: string;
  sourceType: string | null;
  sourceId: string | null;
  actionUrl: string | null;
  read: boolean;
  createdAt: string;
  metadata: Record<string, unknown> | null;
}

// Post-meeting share content ready
export interface MeetingShareReadyPayload {
  meetingId: string;
  title: string;
  formattedMessage: string;
  decisions: string[];
  actionItems: string[];
  qualityScore: 'productive' | 'moderate' | 'needs-attention' | null;
  qualitySignals: { type: string; message: string; severity: string }[];
}
