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

export interface LiveTranscriptChunk {
  id: string;
  meetingId: string;
  text: string;
  speaker: 'me' | 'them' | 'unknown';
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

export interface AudioChunkInput {
  meetingId: string;
  sequenceNumber: number;
  data: string; // Base64 encoded audio
  mimeType: string;
  duration: number;
  source: 'system' | 'microphone';
}
