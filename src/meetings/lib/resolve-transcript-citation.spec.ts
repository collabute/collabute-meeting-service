import {
  buildTranscriptContextWindow,
  resolveTranscriptCitation,
} from './resolve-transcript-citation';

describe('meeting transcript citation helpers', () => {
  const segments = [
    {
      id: 'segment-1',
      text: 'We decided to use PostgreSQL.',
      startTime: 60,
      endTime: 65,
    },
    {
      id: 'segment-2',
      text: "I'll follow up with the vendor tomorrow.",
      startTime: 240,
      endTime: 246,
    },
  ];

  it('resolves decision quotes to transcript segments', () => {
    expect(
      resolveTranscriptCitation({
        quote: 'use PostgreSQL',
        segments,
      }),
    ).toEqual({
      sourceSegmentId: 'segment-1',
      sourceStartTime: 60,
      sourceEndTime: 65,
      highlightText: 'use PostgreSQL',
    });
  });

  it('builds a padded transcript context window', () => {
    expect(
      buildTranscriptContextWindow({
        segments,
        matchStartTime: 240,
        matchEndTime: 246,
      }).map((segment) => segment.id),
    ).toEqual(['segment-2']);
  });
});
