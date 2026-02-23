import { TranscriptMergeService } from './transcript-merge.service';
import type { RealtimeTranscriptPayload } from './transcription.types';

function segment(
  source: 'microphone' | 'system',
  start: number,
  text: string,
): RealtimeTranscriptPayload {
  return {
    id: `${source}-${start}`,
    meetingId: 'm1',
    text,
    speaker: source === 'microphone' ? 'me' : 'them-0',
    startTime: start,
    endTime: start + 0.5,
    confidence: 0.9,
    isFinal: true,
    source,
  };
}

describe('TranscriptMergeService', () => {
  it('flushes deterministically by startTime then source', () => {
    const service = new TranscriptMergeService();

    const none = service.enqueue(segment('system', 10, 'remote early'), 1200);
    expect(none).toEqual([]);

    const ready = service.enqueue(segment('microphone', 12, 'local late'), 1200);
    expect(ready).toHaveLength(1);
    expect(ready[0].text).toBe('remote early');
    expect(ready[0].source).toBe('system');
  });

  it('flushMeeting emits all pending in deterministic order', () => {
    const service = new TranscriptMergeService();
    service.enqueue(segment('system', 9, 'b'), 1200);
    service.enqueue(segment('microphone', 9, 'a'), 1200);

    const flushed = service.flushMeeting('m1');
    expect(flushed).toHaveLength(2);
    expect(flushed[0].source).toBe('system');
    expect(flushed[1].source).toBe('microphone');
  });
});
