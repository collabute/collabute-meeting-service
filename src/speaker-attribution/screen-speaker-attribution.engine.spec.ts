import { AudioClock } from '../transcription/audio-clock';
import type { SpeakerObservationEvent } from './screen-speaker-attribution.schemas';
import {
  attributeScreenSpeakers,
  buildActiveSpeakerIntervals,
  resolveSegmentSpeaker,
  type VoiceSegment,
} from './screen-speaker-attribution.engine';

const T0 = 1_764_000_000_000;
const HEARTBEAT_MS = 2_000;

interface Turn {
  voice: string;
  names: string[];
  startMs: number;
  endMs: number;
}

function turnsOf(
  sequence: Array<[voice: string, name: string, durationMs?: number]>,
  gapMs = 300,
): Turn[] {
  let at = T0;
  return sequence.map(([voice, name, durationMs = 4_000]) => {
    const turn = { voice, names: [name], startMs: at, endMs: at + durationMs };
    at += durationMs + gapMs;
    return turn;
  });
}

function screen(
  turns: Turn[],
  options: { lagMs?: number; hidden?: [number, number]; selfName?: string } = {},
): SpeakerObservationEvent[] {
  const lagMs = options.lagMs ?? 0;
  const events: SpeakerObservationEvent[] = [];
  for (const turn of turns) {
    for (let at = turn.startMs; at < turn.endMs; at += HEARTBEAT_MS) {
      events.push({
        type: 'ACTIVE_SPEAKERS',
        observedAt: at + lagMs,
        names: turn.names,
        confidence: 1,
      });
    }
    events.push({
      type: 'ACTIVE_SPEAKERS',
      observedAt: turn.endMs + lagMs,
      names: [],
      confidence: 1,
    });
  }
  if (options.selfName) {
    events.push({ type: 'PARTICIPANTS', observedAt: T0, names: [], selfName: options.selfName });
  }
  const [hideFrom, hideTo] = options.hidden ?? [0, 0];
  return events
    .filter((event) => event.observedAt < hideFrom || event.observedAt >= hideTo)
    .sort((left, right) => left.observedAt - right.observedAt);
}

function segmentsOf(turns: Turn[], maxMs = 3_000): VoiceSegment[] {
  const segments: VoiceSegment[] = [];
  for (const turn of turns) {
    for (let at = turn.startMs; at < turn.endMs; at += maxMs) {
      segments.push({ speaker: turn.voice, startMs: at, endMs: Math.min(turn.endMs, at + maxMs) });
    }
  }
  return segments;
}

function attribute(
  observations: SpeakerObservationEvent[],
  segments: VoiceSegment[],
  options: { excludedNames?: string[]; previousBindings?: Record<string, string> } = {},
) {
  const result = attributeScreenSpeakers({
    observations,
    segments,
    excludedNames: options.excludedNames ?? [],
    previousBindings: options.previousBindings ?? {},
  });
  const resolved = segments.map((segment) =>
    resolveSegmentSpeaker(result.intervals, segment, result.lagMs, result.bindingKeys),
  );
  return {
    ...result,
    names: resolved.map((speaker) =>
      speaker ? (result.spellings.get(speaker.key) ?? speaker.key) : null,
    ),
    overrides: resolved.map((speaker) => speaker?.override ?? false),
  };
}

function alternating(count: number): Array<[string, string]> {
  return Array.from({ length: count }, (_, index) =>
    index % 2 === 0 ? (['them-0', 'Alice'] as [string, string]) : ['them-1', 'Bob'],
  );
}

describe('screen speaker attribution engine', () => {
  it('binds alternating voices and names every line, the first of each turn included', () => {
    const turns = turnsOf(alternating(8));
    const segments = segmentsOf(turns);
    const result = attribute(screen(turns), segments);

    expect(result.bindings).toEqual({ 'them-0': 'Alice', 'them-1': 'Bob' });
    expect(result.names).toEqual(
      segments.map((segment) => (segment.speaker === 'them-0' ? 'Alice' : 'Bob')),
    );
  });

  it('finds a constant 800 ms screen lag and names lines as if there were none', () => {
    const turns = turnsOf(alternating(16), 300);
    const segments = segmentsOf(turns);
    const result = attribute(screen(turns, { lagMs: 800 }), segments);

    expect(segments.length).toBeGreaterThanOrEqual(20);
    expect(result.lagMs).toBe(800);
    expect(result.bindings).toEqual({ 'them-0': 'Alice', 'them-1': 'Bob' });
    expect(result.names).toEqual(
      segments.map((segment) => (segment.speaker === 'them-0' ? 'Alice' : 'Bob')),
    );
  });

  it('keeps the lag at 0 until there are enough segments', () => {
    const turns = turnsOf(alternating(4));
    const result = attribute(screen(turns, { lagMs: 800 }), segmentsOf(turns));

    expect(result.lagMs).toBe(0);
    expect(result.bindings).toEqual({ 'them-0': 'Alice', 'them-1': 'Bob' });
  });

  it('maps two voices the diarizer split from one person to the same name', () => {
    const turns = turnsOf([
      ['them-0', 'Alice'],
      ['them-1', 'Bob'],
      ['them-2', 'Alice'],
      ['them-1', 'Bob'],
      ['them-0', 'Alice'],
      ['them-2', 'Alice'],
      ['them-1', 'Bob'],
    ]);
    const result = attribute(screen(turns), segmentsOf(turns));

    expect(result.bindings).toEqual({ 'them-0': 'Alice', 'them-1': 'Bob', 'them-2': 'Alice' });
  });

  it('names the other person in lines of a voice the diarizer merged', () => {
    const turns = turnsOf([
      ['them-0', 'Alice'],
      ['them-1', 'Bob'],
      ['them-0', 'Alice'],
      ['them-0', 'Carol', 2_500],
      ['them-1', 'Bob'],
      ['them-0', 'Alice'],
      ['them-0', 'Alice'],
      ['them-0', 'Carol', 2_500],
      ['them-0', 'Alice'],
      ['them-0', 'Alice'],
      ['them-1', 'Bob'],
    ]);
    const segments = segmentsOf(turns);
    const result = attribute(screen(turns), segments);

    expect(result.bindings).toEqual({ 'them-0': 'Alice', 'them-1': 'Bob' });
    const carolLines = turns
      .filter((turn) => turn.names[0] === 'Carol')
      .map((turn) => segments.findIndex((segment) => segment.startMs === turn.startMs));
    expect(carolLines.map((index) => result.names[index])).toEqual(['Carol', 'Carol']);
    expect(result.names.filter((name) => name === 'Carol')).toHaveLength(2);
    expect(result.overrides.flatMap((override, index) => (override ? [index] : [])).sort()).toEqual(
      [...carolLines].sort(),
    );
  });

  it('splits evidence between names highlighted together without breaking bindings', () => {
    const turns = turnsOf(alternating(6));
    const overlapStart = turns.at(-1)!.endMs + 300;
    const overlap: Turn = {
      voice: 'them-0',
      names: ['Alice', 'Bob'],
      startMs: overlapStart,
      endMs: overlapStart + 6_000,
    };
    const segments = [
      ...segmentsOf(turns),
      { speaker: 'them-0', startMs: overlapStart, endMs: overlapStart + 6_000 },
      { speaker: 'them-1', startMs: overlapStart + 1_000, endMs: overlapStart + 5_000 },
    ];
    const result = attribute(screen([...turns, overlap]), segments);

    expect(result.bindings).toEqual({ 'them-0': 'Alice', 'them-1': 'Bob' });
    expect(result.names.slice(-2)).toEqual(['Alice', 'Bob']);

    const onlyOverlap = attribute(screen([overlap]), [
      { speaker: 'them-0', startMs: overlapStart, endMs: overlapStart + 6_000 },
    ]);
    expect(onlyOverlap.bindings).toEqual({});
    expect(onlyOverlap.names).toEqual([null]);
  });

  it('names lines from the voice binding while observations are missing', () => {
    const turns = turnsOf([...alternating(14), ['them-2', 'Dana']]);
    const hiddenFrom = turns[6]!.startMs;
    const hiddenTo = turns.at(-1)!.endMs + 1;
    const segments = segmentsOf(turns);
    const result = attribute(screen(turns, { hidden: [hiddenFrom, hiddenTo] }), segments);

    expect(result.bindings).toEqual({ 'them-0': 'Alice', 'them-1': 'Bob' });
    const hiddenNames = segments
      .map((segment, index) => ({ segment, name: result.names[index] }))
      .filter(({ segment }) => segment.startMs >= hiddenFrom);
    expect(hiddenNames.length).toBeGreaterThan(10);
    for (const { segment, name } of hiddenNames) {
      const expected = { 'them-0': 'Alice', 'them-1': 'Bob', 'them-2': null }[segment.speaker];
      expect(name).toBe(expected);
    }
  });

  it('never gives a remote voice the local user or meeting owner name', () => {
    const turns = turnsOf([
      ['them-0', 'Behrooz Evans'],
      ['them-0', 'Alice'],
      ['them-0', 'Behrooz Evans'],
      ['them-1', 'sam owner'],
      ['them-0', 'Behrooz Evans'],
      ['them-1', 'Sam  Owner'],
      ['them-0', 'Alice'],
    ]);
    const segments = segmentsOf(turns);
    const result = attribute(screen(turns, { selfName: 'Behrooz Evans' }), segments, {
      excludedNames: ['Sam Owner'],
      previousBindings: { 'them-1': 'Sam Owner' },
    });

    expect(result.bindings).toEqual({ 'them-0': 'Alice' });
    expect(new Set(result.names)).toEqual(new Set(['Alice', null]));
  });

  it('pools OCR spelling variants of one name and reports the most frequent spelling', () => {
    const turns = turnsOf([
      ['them-0', 'Sara K.'],
      ['them-1', 'Bob'],
      ['them-0', 'Sara K'],
      ['them-0', 'sara k,'],
      ['them-1', 'Bob'],
      ['them-0', 'Sara K.'],
    ]);
    const segments = segmentsOf(turns);
    const result = attribute(screen(turns), segments);

    expect(result.bindings).toEqual({ 'them-0': 'Sara K.', 'them-1': 'Bob' });
    expect(
      new Set(result.names.filter((_, index) => segments[index]!.speaker === 'them-0')),
    ).toEqual(new Set(['Sara K.']));
    expect(result.overrides.every((override) => !override)).toBe(true);
  });

  it('keeps a binding until another name clearly wins', () => {
    const contested = turnsOf([
      ['them-0', 'Alice'],
      ['them-0', 'Erin'],
      ['them-0', 'Alice'],
      ['them-0', 'Erin'],
    ]);
    expect(
      attribute(screen(contested), segmentsOf(contested), {
        previousBindings: { 'them-0': 'Erin' },
      }).bindings,
    ).toEqual({ 'them-0': 'Erin' });

    const shifted = turnsOf([
      ['them-0', 'Alice'],
      ['them-0', 'Alice'],
      ['them-0', 'Alice'],
      ['them-0', 'Erin'],
    ]);
    expect(
      attribute(screen(shifted), segmentsOf(shifted), {
        previousBindings: { 'them-0': 'Erin' },
      }).bindings,
    ).toEqual({ 'them-0': 'Alice' });
  });

  it('holds a highlight for at most 5 s without a newer event', () => {
    const intervals = buildActiveSpeakerIntervals(
      [
        { type: 'ACTIVE_SPEAKERS', observedAt: T0, names: ['Alice'], confidence: 1 },
        { type: 'ACTIVE_SPEAKERS', observedAt: T0 + 20_000, names: ['Bob'], confidence: 1 },
      ],
      [],
    );
    expect(intervals.map((interval) => interval.endMs - interval.startMs)).toEqual([5_000, 5_000]);
  });

  it('times lines through the audio clock so dropped audio does not shift later turns', () => {
    const turns = turnsOf(
      [
        ['them-0', 'Alice', 10_000],
        ['them-1', 'Bob', 10_000],
        ['them-0', 'Alice', 10_000],
      ],
      0,
    );
    const clock = new AudioClock();
    clock.append(0, 10_000, T0);
    clock.append(10_000, 30_000, T0 + 15_000);
    const audioSegments = [
      { speaker: 'them-0', startAudioMs: 0, endAudioMs: 10_000 },
      { speaker: 'them-1', startAudioMs: 10_000, endAudioMs: 15_000 },
      { speaker: 'them-1', startAudioMs: 15_000, endAudioMs: 20_000 },
      { speaker: 'them-0', startAudioMs: 20_000, endAudioMs: 25_000 },
      { speaker: 'them-0', startAudioMs: 25_000, endAudioMs: 30_000 },
    ];
    const observations = screen(
      turns.map((turn, index) =>
        index === 0 ? turn : { ...turn, startMs: turn.startMs + 5_000, endMs: turn.endMs + 5_000 },
      ),
    );
    const timedBy = (toEpoch: (audioMs: number) => number) =>
      audioSegments.map((segment) => ({
        speaker: segment.speaker,
        startMs: toEpoch(segment.startAudioMs),
        endMs: toEpoch(segment.endAudioMs),
      }));

    const clocked = attribute(
      observations,
      timedBy((audioMs) => clock.toEpochMs(audioMs)!),
    );
    expect(clocked.names).toEqual(['Alice', 'Bob', 'Bob', 'Alice', 'Alice']);

    const continuous = attribute(
      observations,
      timedBy((audioMs) => T0 + audioMs),
    );
    expect(continuous.names).not.toEqual(['Alice', 'Bob', 'Bob', 'Alice', 'Alice']);
  });
});
