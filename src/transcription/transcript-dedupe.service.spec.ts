import { TranscriptDedupeService } from './transcript-dedupe.service';
import type { RealtimeTranscriptPayload } from './transcription.types';

function makeSegment(
  source: 'system' | 'microphone',
  text: string,
  startTime: number,
): RealtimeTranscriptPayload {
  return {
    id: `${source}-${startTime}`,
    meetingId: 'm1',
    text,
    speaker: source === 'system' ? 'them-0' : 'unknown',
    startTime,
    endTime: startTime + 1,
    confidence: 0.9,
    isFinal: true,
    source,
  };
}

describe('TranscriptDedupeService', () => {
  it('flags near-duplicate microphone text as system echo in the same window', () => {
    const service = new TranscriptDedupeService();

    service.rememberSystemSegment(
      makeSegment(
        'system',
        'This is quite a different way of working and it changes as we speak',
        100,
      ),
    );

    const mic = makeSegment(
      'microphone',
      'this is quite a different way of working, it changes as we speak',
      100.8,
    );

    expect(service.isLikelySystemEcho(mic, 1.5, 0.85)).toBe(true);
  });

  it('flags system echo even when source timelines are skewed but arrivals are close', () => {
    const service = new TranscriptDedupeService();

    service.rememberSystemSegment(
      makeSegment(
        'system',
        'we should ship the migration in two phases and monitor it closely',
        200,
      ),
    );

    const mic = makeSegment(
      'microphone',
      'we should ship the migration in two phases and monitor it closely',
      206,
    );

    expect(service.isLikelySystemEcho(mic, 1.5, 0.85)).toBe(true);
  });

  it('does not flag unrelated microphone speech', () => {
    const service = new TranscriptDedupeService();

    service.rememberSystemSegment(
      makeSegment('system', 'the quarterly roadmap looks healthy', 120),
    );
    const mic = makeSegment(
      'microphone',
      'I will take this offline with design',
      121,
    );

    expect(service.isLikelySystemEcho(mic, 1.5, 0.85)).toBe(false);
  });

  it('flags repeated final segments on the same source', () => {
    const service = new TranscriptDedupeService();

    const first = makeSegment(
      'system',
      'the architecture uses plugin hooks so teams can add features quickly',
      300,
    );
    service.rememberFinalSegment(first);

    const repeated = makeSegment(
      'system',
      'the architecture uses plugin hooks, so teams can add features quickly',
      301,
    );

    expect(service.isLikelySameSourceRepeat(repeated, 3, 0.9)).toBe(true);
  });
});
