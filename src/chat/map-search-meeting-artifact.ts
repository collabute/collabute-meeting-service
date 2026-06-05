import type { MeetingSearchResult } from '../meetings/meetings.types';

export interface SearchMeetingArtifact {
  id: string;
  title: string;
  status: MeetingSearchResult['status'];
  actualStart: string | null;
  createdAt: string;
  participantCount: number;
  hasTranscription: boolean;
  snippet?: string;
  matchType?: MeetingSearchResult['search']['matchType'];
  score?: number;
  startTime?: number | null;
  endTime?: number | null;
  speakerLabel?: string | null;
  primarySegmentId?: string | null;
  segmentIds?: string[] | null;
  extractedItemType?: 'decision' | 'action' | null;
  extractedItemId?: string | null;
  highlightText?: string | null;
}

function safeISOString(date: Date | null | undefined): string | null {
  if (!date || !(date instanceof Date) || Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toISOString();
}

export function mapSearchMeetingToArtifact(
  meeting: MeetingSearchResult,
): SearchMeetingArtifact {
  return {
    id: meeting.id,
    title: meeting.title || 'Untitled Meeting',
    status: meeting.status,
    actualStart: safeISOString(meeting.actualStart),
    createdAt: safeISOString(meeting.createdAt) || new Date().toISOString(),
    participantCount: meeting.participantCount || 0,
    hasTranscription: meeting.hasTranscription || false,
    snippet: meeting.search?.snippet,
    matchType: meeting.search?.matchType,
    score: meeting.search?.score,
    startTime: meeting.search?.startTime,
    endTime: meeting.search?.endTime,
    speakerLabel: meeting.search?.speakerLabel,
    primarySegmentId: meeting.search?.primarySegmentId,
    segmentIds: meeting.search?.segmentIds,
    extractedItemType: meeting.search?.extractedItemType,
    extractedItemId: meeting.search?.extractedItemId,
    highlightText: meeting.search?.highlightText,
  };
}
