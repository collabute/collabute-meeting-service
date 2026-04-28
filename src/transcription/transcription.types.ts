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
}

// Real-time transcript payload (WebSocket event)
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
}

export type MeetingMode = 'STANDARD' | 'MEETING_ROOM';

export type RealtimeTranscriptCallback = (payload: RealtimeTranscriptPayload) => void;

/**
 * Shared contract implemented by every live-transcription provider
 * (currently Deepgram via {@link RealtimeTranscriptionService} and xAI via
 * {@link XaiRealtimeTranscriptionService}). The WebSocket gateway injects the
 * active provider through the `REALTIME_TRANSCRIPTION_ACTIVE` token.
 */
export interface LiveTranscriptionProvider {
  readonly providerName: 'deepgram' | 'xai';
  isAvailable(): boolean;
  registerCallback(meetingId: string, callback: RealtimeTranscriptCallback): void;
  unregisterCallback(meetingId: string): void;
  hasCallback(meetingId: string): boolean;
  setMeetingMode(meetingId: string, mode: MeetingMode): void;
  getMeetingMode(meetingId: string): MeetingMode;
  processAudioChunk(chunk: AudioChunkPayload): void;
  closeSession(meetingId: string, source: 'system' | 'microphone'): void;
  closeAllSessions(meetingId: string): void;
}

export const REALTIME_TRANSCRIPTION_ACTIVE = 'REALTIME_TRANSCRIPTION_ACTIVE';
