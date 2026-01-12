import type { SpeakerLabel } from '../transcription/transcription.types';

export interface TranscriptChunk {
  meetingId: string;
  text: string;
  speaker: SpeakerLabel;
  timestamp: number;
  isFinal: boolean;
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
} as const;
