import type { SpeakerLabel } from '../transcription/transcription.types';

export interface TranscriptChunk {
  meetingId: string;
  text: string;
  speaker: SpeakerLabel;
  speakerDisplayName?: string;
  startTime?: number;
  endTime?: number;
  confidence?: number;
  source?: 'system' | 'microphone';
  timestamp: number;
  isFinal: boolean;
}

export interface StoredTranscriptChunk {
  text: string;
  speaker: SpeakerLabel;
  speakerDisplayName?: string;
  startTime: number;
  endTime: number;
  confidence?: number;
  source?: 'system' | 'microphone';
  timestamp: number;
}

export interface TranscriptMetadata {
  meetingId: string;
  startedAt: number;
  lastUpdatedAt: number;
  chunkCount: number;
}

export const TRANSCRIPT_TTL = 24 * 60 * 60; // 24 hours

export const TRANSCRIPT_KEYS = {
  text: (meetingId: string) => `transcript:${meetingId}:text`,
  meta: (meetingId: string) => `transcript:${meetingId}:meta`,
  chunks: (meetingId: string) => `transcript:${meetingId}:chunks`,
} as const;
