import type { XaiTranscriptionLanguage } from '../config/xai-transcription.config';

export interface TranscriptionResult {
  id: string;
  meetingId: string;
  fullText: string;
  language: string;
  confidence: number | null;
  wordCount: number;
  durationSeconds: number | null;
  segments: TranscriptionSegment[];
}

export interface TranscriptionSegment {
  text: string;
  startTime: number;
  endTime: number;
  speakerLabel?: string;
  speakerId?: string;
  speakerDisplayName?: string;
  confidence?: number;
}

// Deepgram diarization types
export interface DiarizedWord {
  word: string;
  start: number;
  end: number;
  confidence: number;
  speaker: string;
}

export interface DiarizedSegment {
  text: string;
  startTime: number;
  endTime: number;
  speaker: string;
  confidence: number;
  words?: DiarizedWord[];
}

export interface DeepgramTranscriptionResult {
  text: string;
  segments: DiarizedSegment[];
  language: string;
  duration: number;
  speakerCount: number;
}

// Speaker label type matching frontend - supports diarization
export type SpeakerLabel = 'me' | 'unknown' | 'room' | `them-${number}`;

// Live transcript types (real-time transcription)
export interface LiveTranscriptChunk {
  id: string;
  meetingId: string;
  text: string;
  speaker: SpeakerLabel;
  speakerDisplayName?: string;
  startTime: number;
  endTime: number;
  confidence: number;
  isFinal: boolean;
  source: 'system' | 'microphone';
  timestamp: number;
}

export interface LiveTranscriptMetadata {
  meetingId: string;
  startTime: number;
  lastUpdated: number;
  totalChunks: number;
  totalDuration: number;
}

// Audio chunk payload for WebSocket
export interface AudioChunkPayload {
  meetingId: string;
  sequenceNumber: number;
  source: 'system' | 'microphone';
  timestamp: number;
  duration: number;
  sampleRate: number;
  channels: number;
  samples: number;
  data: string; // Base64 encoded Float32Array
  /** Ownership generation; 0 is the legacy/non-owned capture namespace. */
  captureGeneration?: number;
  /** Trusted server-side organization context. Never accepted from the client payload. */
  organizationId?: string;
  /** Trusted xAI streaming language formatting selected by the organization router. */
  transcriptionLanguage?: XaiTranscriptionLanguage;
  /** Trusted, non-strict language hints selected by the organization router. */
  transcriptionLanguageHints?: string[];
}

// Real-time transcript payload (WebSocket event)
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

export type MeetingMode = 'STANDARD' | 'MEETING_ROOM';

export type RealtimeTranscriptCallback = (payload: RealtimeTranscriptPayload) => void;
/** Returns true only while the capture generation remains allowed to persist. */
export type RealtimeTranscriptPersistenceFence = () => Promise<boolean>;

/**
 * Shared contract implemented by every live-transcription provider
 * (Deepgram, Soniox, and the existing xAI implementation). The WebSocket
 * gateway injects the active organization-aware provider through the
 * `REALTIME_TRANSCRIPTION_ACTIVE` token.
 */
export interface LiveTranscriptionProvider {
  readonly providerName: 'deepgram' | 'xai' | 'soniox' | 'organization-router';
  isAvailable(): boolean;
  registerCallback(
    meetingId: string,
    callback: RealtimeTranscriptCallback,
    generation?: number,
    persistenceFence?: RealtimeTranscriptPersistenceFence,
  ): void;
  unregisterCallback(meetingId: string, generation?: number): void;
  hasCallback(meetingId: string, generation?: number): boolean;
  setMeetingMode(meetingId: string, mode: MeetingMode, generation?: number): void;
  getMeetingMode(meetingId: string, generation?: number): MeetingMode;
  processAudioChunk(chunk: AudioChunkPayload): Promise<void>;
  closeSession(meetingId: string, source: 'system' | 'microphone', generation?: number): void;
  closeAllSessions(meetingId: string, generation?: number): Promise<void>;
  closeAllActiveSessions?(): Promise<void>;
  getProviderName?(
    meetingId: string,
    generation?: number,
  ): 'deepgram' | 'xai' | 'soniox' | 'pending';
}

export const REALTIME_TRANSCRIPTION_ACTIVE = 'REALTIME_TRANSCRIPTION_ACTIVE';
