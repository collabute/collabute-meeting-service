import { z } from 'zod';
import type { SpeakerLabel } from '../transcription/transcription.types';

// Server -> Client events
export const ServerEvents = {
  MEETING_STARTED: 'meeting:started',
  MEETING_ENDED: 'meeting:ended',
  MEETING_STATUS_CHANGED: 'meeting:status-changed',
  MEETING_MODE_CHANGED: 'meeting:mode-changed',
  AUDIO_CHUNK_RECEIVED: 'audio:chunk_received',
  TRANSCRIPTION_PROGRESS: 'transcription:progress',
  TRANSCRIPTION_COMPLETE: 'transcription:complete',
  REALTIME_TRANSCRIPT: 'transcript:realtime',
  /** Live speaker names for remote and meeting-room voices. Payload: SpeakerNamesPayload (always the full map). */
  SPEAKER_NAMES: 'transcript:speaker-names',
  SPEECH_INPUT_STARTED: 'speech-input:started',
  SPEECH_INPUT_TRANSCRIPT: 'speech-input:transcript',
  SPEECH_INPUT_ERROR: 'speech-input:error',
  SPEECH_INPUT_STOPPED: 'speech-input:stopped',
  TASK_EXTRACTED: 'task:extracted',
  TASK_UPDATED: 'task:updated',
  NOTIFICATION_SENT: 'notification:sent',
  CALENDAR_EVENT_REMINDER: 'calendar:event-reminder',
  CALENDAR_WATCH_SYNC_STARTED: 'calendar:watch-sync-started',
  CALENDAR_WATCH_SYNC_COMPLETED: 'calendar:watch-sync-completed',
  MEETING_OVERVIEW_STARTED: 'meeting:overview-started',
  MEETING_OVERVIEW_DELTA: 'meeting:overview-delta',
  MEETING_OVERVIEW_COMPLETED: 'meeting:overview-completed',
  MEETING_OVERVIEW_FAILED: 'meeting:overview-failed',
  MEETING_SHARE_READY: 'meeting:share-ready',
  MEETING_PREP_READY: 'meeting:prep-ready',
  INBOX_NOTIFICATION: 'inbox:notification',
  AGENT_JOB_UPDATED: 'agent-job:updated',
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
  MEETING_MODE_DETECTED: 'meeting:mode-detected',
  SPEECH_INPUT_START: 'speech-input:start',
  SPEECH_INPUT_CHUNK: 'speech-input:chunk',
  SPEECH_INPUT_STOP: 'speech-input:stop',
  /** Who the meeting window shows as speaking. Payload: SpeakerObservationsPayload. */
  SPEAKER_OBSERVATIONS: 'speaker:observations',
} as const;

/** Join capability: the client renders interim lines and empty "clear" finals. */
export const TRANSCRIPT_INTERIM_CAPABILITY = 'transcript-interim';

// Event payload schemas
export const MeetingJoinSchema = z.object({
  meetingId: z.string(),
  /** Optional client metadata; a malformed value is ignored rather than failing the join. */
  capabilities: z.array(z.string().max(64)).max(16).optional().catch(undefined),
  appVersion: z.string().max(64).optional().catch(undefined),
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
  sampleRate: z.number().int().min(8000).max(96000).default(16000),
  channels: z.number().int().min(1).max(2).default(1),
  samples: z.number().int().positive().max(96000),
  data: z.string(), // base64 encoded Float32Array
  mimeType: z.string().default('audio/wav'),
  durable: z.boolean().default(false),
  ownership: z
    .object({
      ownershipId: z.string().min(1).max(200),
      generation: z.number().int().positive(),
      leaseToken: z.string().trim().min(32).max(512),
    })
    .optional(),
});

export type AudioChunkPayload = z.infer<typeof AudioChunkSchema>;

// Audio end payload
export const AudioEndSchema = z.object({
  meetingId: z.string(),
  ownership: z
    .object({
      ownershipId: z.string().min(1).max(200),
      generation: z.number().int().positive(),
      leaseToken: z.string().trim().min(32).max(512),
    })
    .optional(),
});

export type AudioEndPayload = z.infer<typeof AudioEndSchema>;

// Desktop-detected meeting mode change
export const MeetingModeDetectedSchema = z.object({
  meetingId: z.string(),
  mode: z.enum(['STANDARD', 'MEETING_ROOM']),
  confidence: z.number().min(0).max(1),
  detectedAt: z.string(),
});

export type MeetingModeDetectedPayload = z.infer<typeof MeetingModeDetectedSchema>;

export interface MeetingModeChangedPayload {
  meetingId: string;
  mode: 'STANDARD' | 'MEETING_ROOM';
  confidence: number;
  detectedAt: string;
}

export const SpeechInputStartSchema = z.object({}).passthrough();

export const SpeechInputChunkSchema = z.object({
  sessionId: z.string(),
  timestamp: z.number(),
  duration: z.number(),
  sampleRate: z.number().int().min(8000).max(96000).default(16000),
  channels: z.number().int().min(1).max(2).default(1),
  samples: z.number().int().positive().max(96000),
  data: z.string(),
});

export type SpeechInputChunkPayload = z.infer<typeof SpeechInputChunkSchema>;

export const SpeechInputStopSchema = z.object({
  sessionId: z.string(),
});

export type SpeechInputStopPayload = z.infer<typeof SpeechInputStopSchema>;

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
  speakerDisplayName?: string;
  /**
   * Set on a final line whose name comes from its own screen evidence rather
   * than its voice's binding; clients keep that name instead of the speaker-names map.
   */
  speakerNameOverride?: boolean;
  startTime: number;
  endTime: number;
  confidence: number;
  isFinal: boolean;
  source: 'system' | 'microphone';
}

export interface TranscriptionCompletePayload {
  meetingId: string;
  wordCount: number;
  durationSeconds: number;
}

export interface SpeechInputStartedPayload {
  sessionId: string;
}

export interface SpeechInputTranscriptPayload {
  id: string;
  sessionId: string;
  text: string;
  isFinal: boolean;
  createdAt: number;
}

export interface SpeechInputStoppedPayload {
  sessionId: string;
}

export interface SpeechInputErrorPayload {
  sessionId: string;
  utteranceIndex: number;
  code: string;
  message: string;
  status?: number;
  providerCode?: string;
  requestId?: string;
  retryable: boolean;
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
  /** All attendee emails from the calendar event */
  attendees?: string[];
  /** Memory-enriched context notes (e.g. attendee tasks, recent decisions) */
  contextNotes?: string;
  /** Set on the 10-minute reminder when a prep report is already stored. */
  prepReady?: boolean;
}

export interface CalendarWatchSyncStartedPayload {
  userId: string;
  reason: 'webhook' | 'manual' | 'freshness' | 'connect' | 'renewal';
  startedAt: string;
}

export interface CalendarWatchSyncCompletedPayload {
  userId: string;
  reason: 'webhook' | 'manual' | 'freshness' | 'connect' | 'renewal';
  startedAt: string;
  completedAt: string;
  created: number;
  updated: number;
  deleted: number;
  skipped?: number;
}

export interface MeetingStatusChangedPayload {
  meetingId: string;
  title: string;
  previousStatus: string;
  newStatus: string;
}

export interface MeetingOverviewStartedPayload {
  meetingId: string;
}

export interface MeetingOverviewDeltaPayload {
  meetingId: string;
  sequence: number;
  text: string;
}

export interface MeetingOverviewCompletedPayload {
  meetingId: string;
  title: string;
  brief: string;
  aiModel: string;
}

export interface MeetingOverviewFailedPayload {
  meetingId: string;
  message: string;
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
/** A prep report was created, regenerated or answered. The desktop refetches it. */
export interface MeetingPrepReadyPayload {
  calendarEventId: string;
  meetingId: string | null;
}

export interface MeetingShareReadyPayload {
  meetingId: string;
  title: string;
  formattedMessage: string;
  decisions: string[];
  actionItems: string[];
  qualityScore: 'productive' | 'moderate' | 'needs-attention' | null;
  qualitySignals: { type: string; message: string; severity: string }[];
}

/**
 * Names found live, keyed by speaker label (e.g. "them-1"): remote voices bound
 * from the meeting window, then meeting-room voices named from the transcript.
 */
export interface SpeakerNamesPayload {
  meetingId: string;
  names: Record<string, string>;
}
