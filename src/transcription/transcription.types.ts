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
export type SpeakerLabel = 'me' | 'unknown' | `them-${number}`;
export type AttributionMode =
  | 'source_forced'
  | 'diarized'
  | 'overlap'
  | 'suppressed';
export type SuppressedReason = 'loopback_echo' | 'low_snr';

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
  attributionMode?: AttributionMode;
  attributionConfidence?: number;
  isOverlap?: boolean;
  suppressedReason?: SuppressedReason;
}

export interface EchoRiskPayload {
  meetingId: string;
  riskLevel: 'low' | 'medium' | 'high';
  correlation: number;
  recommendedAction: 'switch_to_headset';
}
