import {
  buildReconciledTranscript,
  isBrowserReconciliationCandidate,
  segmentEpochRange,
} from './browser-speaker-reconciliation.util';

describe('saved browser speaker reconciliation', () => {
  it('updates only unlabelled remote local segments', () => {
    expect(
      isBrowserReconciliationCandidate({ speakerLabel: 'them-0', speakerDisplayName: null }),
    ).toBe(true);
    expect(isBrowserReconciliationCandidate({ speakerLabel: 'me', speakerDisplayName: null })).toBe(
      false,
    );
    expect(
      isBrowserReconciliationCandidate({ speakerLabel: 'them-0', speakerDisplayName: 'Alice' }),
    ).toBe(false);
  });

  it('prefers persisted provider wall-clock timestamps', () => {
    expect(
      segmentEpochRange({
        startTime: 1,
        endTime: 2,
        providerStartAt: new Date('2026-07-18T07:00:01.000Z'),
        providerEndAt: new Date('2026-07-18T07:00:02.000Z'),
      }),
    ).toEqual({
      startMs: Date.parse('2026-07-18T07:00:01.000Z'),
      endMs: Date.parse('2026-07-18T07:00:02.000Z'),
    });
  });

  it('treats local segment times as epoch seconds or milliseconds', () => {
    const startMs = Date.parse('2026-07-18T07:00:01.000Z');
    expect(
      segmentEpochRange({
        startTime: startMs / 1000,
        endTime: startMs / 1000 + 1,
        providerStartAt: null,
        providerEndAt: null,
      }),
    ).toEqual({ startMs, endMs: startMs + 1000 });
    expect(
      segmentEpochRange({
        startTime: startMs,
        endTime: startMs + 1000,
        providerStartAt: null,
        providerEndAt: null,
      }),
    ).toEqual({ startMs, endMs: startMs + 1000 });
  });

  it('rebuilds transcript text deterministically after a label changes', () => {
    expect(
      buildReconciledTranscript([
        {
          text: 'Hello',
          startTime: Date.parse('2026-07-18T07:00:01.000Z') / 1000,
          speakerLabel: 'them-0',
          speakerDisplayName: 'Alice',
        },
        {
          text: 'Hi',
          startTime: Date.parse('2026-07-18T07:00:02.000Z') / 1000,
          speakerLabel: 'them-1',
          speakerDisplayName: null,
        },
      ]),
    ).toBe('[07:00:01] Alice: Hello\n[07:00:02] Speaker 2: Hi');
  });
});
