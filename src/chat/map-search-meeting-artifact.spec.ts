import { mapSearchMeetingToArtifact } from './map-search-meeting-artifact';
import type { MeetingSearchResult } from '../meetings/meetings.types';

const baseMeeting = {
  id: 'meeting-1',
  title: 'Product sync',
  source: 'MANUAL',
  status: 'COMPLETED',
  externalId: null,
  meetingUrl: null,
  scheduledStart: null,
  scheduledEnd: null,
  actualStart: new Date('2026-06-01T10:00:00.000Z'),
  actualEnd: null,
  createdAt: new Date('2026-06-01T10:30:00.000Z'),
  participantCount: 4,
  taskCount: 0,
  hasTranscription: true,
  mode: 'STANDARD',
  participantsPreview: [],
  viewerAccess: {
    kind: 'participant',
    sharedBy: null,
    canShare: true,
    canRegenerateSummary: true,
    canDelete: false,
  },
} satisfies Omit<MeetingSearchResult, 'search'>;

describe('mapSearchMeetingToArtifact', () => {
  it('preserves transcript citation metadata for searchMeetings artifacts', () => {
    const meeting: MeetingSearchResult = {
      ...baseMeeting,
      search: {
        snippet: 'We agreed to ship the release by Friday.',
        matchType: 'transcript',
        score: 0.91,
        startTime: 120,
        endTime: 128,
        speakerLabel: 'Alex',
        primarySegmentId: 'segment-1',
        segmentIds: ['segment-1', 'segment-2'],
        extractedItemType: 'action',
        extractedItemId: 'suggestion-1',
        highlightText: 'ship the release by Friday',
      },
    };

    expect(mapSearchMeetingToArtifact(meeting)).toEqual({
      id: 'meeting-1',
      title: 'Product sync',
      status: 'COMPLETED',
      actualStart: '2026-06-01T10:00:00.000Z',
      createdAt: '2026-06-01T10:30:00.000Z',
      participantCount: 4,
      hasTranscription: true,
      snippet: 'We agreed to ship the release by Friday.',
      matchType: 'transcript',
      score: 0.91,
      startTime: 120,
      endTime: 128,
      speakerLabel: 'Alex',
      primarySegmentId: 'segment-1',
      segmentIds: ['segment-1', 'segment-2'],
      extractedItemType: 'action',
      extractedItemId: 'suggestion-1',
      highlightText: 'ship the release by Friday',
    });
  });

  it('omits citation fields when search metadata has no transcript match', () => {
    const meeting: MeetingSearchResult = {
      ...baseMeeting,
      search: {
        snippet: 'Product sync',
        matchType: 'title',
        score: 0.75,
      },
    };

    expect(mapSearchMeetingToArtifact(meeting)).toMatchObject({
      id: 'meeting-1',
      snippet: 'Product sync',
      matchType: 'title',
      score: 0.75,
      startTime: undefined,
      primarySegmentId: undefined,
      highlightText: undefined,
    });
  });
});
