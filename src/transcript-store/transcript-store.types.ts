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
  provider?: 'deepgram' | 'soniox' | 'xai';
  model?: string;
  providerModel?: string;
  language?: string;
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
  provider?: 'deepgram' | 'soniox' | 'xai';
  model?: string;
  providerModel?: string;
  language?: string;
}

export interface TranscriptMetadata {
  meetingId: string;
  startedAt: number;
  lastUpdatedAt: number;
  chunkCount: number;
  provider?: 'deepgram' | 'soniox' | 'xai';
  model?: string;
  providerModel?: string;
  detectedLanguage?: string;
}

export const TRANSCRIPT_TTL = 24 * 60 * 60; // 24 hours

export const TRANSCRIPT_KEYS = {
  text: (meetingId: string) => `transcript:${meetingId}:text`,
  meta: (meetingId: string) => `transcript:${meetingId}:meta`,
  chunks: (meetingId: string) => `transcript:${meetingId}:chunks`,
  /** Live meeting-room speaker names: hash of speaker label -> name. */
  speakerNames: (meetingId: string) => `transcript:${meetingId}:speaker-names`,
  /** Meeting-room voices seen so far, so labels stay unique across sockets and instances. */
  roomSpeakerCount: (meetingId: string) => `transcript:${meetingId}:room-speaker-count`,
} as const;
