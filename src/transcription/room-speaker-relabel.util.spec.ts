import type { StoredTranscriptChunk } from '../transcript-store/transcript-store.types';
import { audioTimeToEpoch, relabelRoomChunks } from './room-speaker-relabel.util';

function chunk(
  speaker: StoredTranscriptChunk['speaker'],
  startTime: number,
  endTime: number,
  source: 'microphone' | 'system' = 'microphone',
): StoredTranscriptChunk {
  return { text: `${speaker}@${startTime}`, speaker, startTime, endTime, source, timestamp: 0 };
}

describe('relabelRoomChunks', () => {
  it('gives each chunk the speaker it overlaps most, numbered by first appearance', () => {
    const chunks = [
      chunk('them-3', 100, 104),
      chunk('them-3', 104, 110),
      chunk('them-0', 110, 115),
    ];
    const spans = [
      { start: 100, end: 103.5, speaker: 'Speaker 7' },
      { start: 103.5, end: 109, speaker: 'Speaker 2' },
      { start: 109, end: 116, speaker: 'Speaker 7' },
    ];

    const result = relabelRoomChunks(chunks, spans)!;

    expect(result.map((c) => c.speaker)).toEqual(['them-0', 'them-1', 'them-0']);
    expect(result.map((c) => c.text)).toEqual(chunks.map((c) => c.text));
    expect(result.map((c) => c.startTime)).toEqual([100, 104, 110]);
  });

  it('uses the nearest span within 5 s and leaves a chunk unlabeled past that', () => {
    const chunks = [chunk('them-0', 120, 121), chunk('them-0', 200, 201)];
    const spans = [{ start: 100, end: 118, speaker: 'Speaker 1' }];

    expect(relabelRoomChunks(chunks, spans)!.map((c) => c.speaker)).toEqual(['them-0', 'room']);
  });

  it('leaves non-room chunks alone and keeps the same object when nothing changed', () => {
    const system = chunk('them-4', 100, 101, 'system');
    const me = chunk('me', 100, 101);
    const same = chunk('them-0', 100, 101);
    const result = relabelRoomChunks(
      [system, me, same],
      [{ start: 100, end: 101, speaker: 'Speaker 0' }],
    )!;

    expect(result[0]).toBe(system);
    expect(result[1]).toBe(me);
    expect(result[2]).toBe(same);
  });

  it('labels chunks that were unlabeled live', () => {
    const result = relabelRoomChunks(
      [chunk('room', 10, 12)],
      [{ start: 9, end: 13, speaker: 'Speaker 0' }],
    )!;
    expect(result[0]!.speaker).toBe('them-0');
  });

  it('returns null without usable spans', () => {
    expect(relabelRoomChunks([chunk('them-0', 1, 2)], [])).toBeNull();
    expect(
      relabelRoomChunks([chunk('them-0', 1, 2)], [{ start: 3, end: 3, speaker: 'x' }]),
    ).toBeNull();
  });
});

describe('audioTimeToEpoch', () => {
  const pieces = [
    { audioStart: 0, epochStart: 1000, duration: 60 },
    { audioStart: 61, epochStart: 2000, duration: 30 },
  ];

  it('maps stitched-audio times back onto the transcript timeline', () => {
    expect(audioTimeToEpoch(pieces, 10)).toBe(1010);
    expect(audioTimeToEpoch(pieces, 61)).toBe(2000);
    expect(audioTimeToEpoch(pieces, 70.5)).toBe(2009.5);
  });

  it('returns null inside the padding between pieces', () => {
    expect(audioTimeToEpoch(pieces, 60.5)).toBeNull();
  });
});
