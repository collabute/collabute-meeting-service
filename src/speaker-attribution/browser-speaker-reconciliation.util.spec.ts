import {
  buildReconciledTranscript,
  isBrowserReconciliationCandidate,
  segmentEpochRange,
} from './browser-speaker-reconciliation.util';

describe('saved browser speaker reconciliation', () => {
  it('updates only remote local segments and provider-unknown Recall segments', () => {
    expect(
      isBrowserReconciliationCandidate({
        transcriptionSource: 'LEGACY',
        speakerLabel: 'them-0',
        speakerDisplayName: null,
        providerAttributionSource: null,
      }),
    ).toBe(true);
    expect(
      isBrowserReconciliationCandidate({
        transcriptionSource: 'LEGACY',
        speakerLabel: 'me',
        speakerDisplayName: null,
        providerAttributionSource: null,
      }),
    ).toBe(false);
    expect(
      isBrowserReconciliationCandidate({
        transcriptionSource: 'RECALL_CANONICAL',
        speakerLabel: 'Unknown speaker',
        speakerDisplayName: 'Unknown speaker',
        providerAttributionSource: 'UNKNOWN',
      }),
    ).toBe(true);
    expect(
      isBrowserReconciliationCandidate({
        transcriptionSource: 'RECALL_CANONICAL',
        speakerLabel: 'Provider Name',
        speakerDisplayName: 'Provider Name',
        providerAttributionSource: 'PROVIDER_PARTICIPANT_ID',
      }),
    ).toBe(false);
  });

  it('uses persisted provider wall-clock timestamps for Recall reconciliation', () => {
    expect(
      segmentEpochRange(
        {
          startTime: 1,
          endTime: 2,
          providerStartAt: new Date('2026-07-18T07:00:01.000Z'),
          providerEndAt: new Date('2026-07-18T07:00:02.000Z'),
        },
        'RECALL_CANONICAL',
        new Date('2026-07-18T06:59:50.000Z'),
      ),
    ).toEqual({
      startMs: Date.parse('2026-07-18T07:00:01.000Z'),
      endMs: Date.parse('2026-07-18T07:00:02.000Z'),
    });
  });

  it('rebuilds transcript text deterministically after a label changes', () => {
    expect(
      buildReconciledTranscript('RECALL_CANONICAL', [
        {
          text: 'Hello',
          startTime: 1,
          speakerLabel: 'Unknown speaker',
          speakerDisplayName: 'Alice',
        },
      ]),
    ).toBe('[00:00:01] Alice: Hello');
  });
});
