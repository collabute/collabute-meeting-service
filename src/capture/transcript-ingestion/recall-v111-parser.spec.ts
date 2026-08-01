import { parseRecallV111FinalTranscript } from './recall-v111-parser';
import {
  toCaptureParticipantPublicDto,
  toCaptureSearchSummary,
  toCaptureSegmentPublicDto,
} from './transcript-ingestion.dto';
import {
  assertCanonicalRevisionPromotion,
  assertTranscriptRevisionReplay,
  buildCanonicalProjectionPromotion,
  buildTranscriptIngestionWritePlan,
} from './transcript-ingestion.repository';

const context = {
  organizationId: 'org_1',
  platform: 'GOOGLE_MEET' as const,
  emailHmacSecret: 'h'.repeat(32),
};

function fixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'transcript_1',
    recording_id: 'recording_1',
    revision: 1,
    language: 'en',
    participants: [
      { id: 'participant_1', name: 'Ada', is_host: true, email: 'ada@example.com' },
      { id: 'participant_2', name: 'Shared device', is_host: false, email: 'ada@example.com' },
    ],
    utterances: [
      {
        id: 'utterance_1',
        participant_id: 'participant_1',
        text: 'Hello everyone',
        start_timestamp: 0,
        end_timestamp: 1,
        source_ordinal: 0,
        is_final: true,
      },
      {
        id: 'utterance_2',
        participant_id: 'participant_2',
        text: 'Hi Ada',
        start_timestamp: 1,
        end_timestamp: 2,
        source_ordinal: 1,
        is_final: true,
      },
    ],
    ...overrides,
  };
}

describe('Recall v1.11 final transcript parser', () => {
  it('keeps shared-device participant identities distinct and never derives email from a name', () => {
    const parsed = parseRecallV111FinalTranscript(fixture(), context);
    expect(parsed.participants).toHaveLength(2);
    expect(parsed.participants.map((participant) => participant.providerParticipantId)).toEqual([
      'participant_1',
      'participant_2',
    ]);
    expect(parsed.participants.map((participant) => participant.normalizedEmail)).toEqual([
      'ada@example.com',
      'ada@example.com',
    ]);

    const nameOnly = parseRecallV111FinalTranscript(
      fixture({
        participants: [{ id: 'p', name: 'person@example.com', is_host: false }],
        utterances: [
          {
            id: 'u',
            participant_id: 'p',
            text: 'safe',
            start_timestamp: 0,
            end_timestamp: 1,
            source_ordinal: 0,
            is_final: true,
          },
        ],
      }),
      context,
    );
    expect(nameOnly.participants[0]).toMatchObject({ displayName: null, normalizedEmail: null });
  });

  it('normalizes Recall completed-artifact word tracks with server-owned lineage', () => {
    const parsed = parseRecallV111FinalTranscript(
      [
        {
          participant: {
            id: 42,
            name: 'Ada',
            is_host: true,
            extra_data: {},
            platform: 'google_meet',
            email: 'ada@example.com',
          },
          language_code: 'en',
          words: [
            {
              text: 'Hello',
              start_timestamp: { relative: 1, absolute: '2026-07-18T07:00:01.000Z' },
              end_timestamp: { relative: 1.4, absolute: '2026-07-18T07:00:01.400Z' },
            },
            {
              text: 'there',
              start_timestamp: { relative: 1.5, absolute: '2026-07-18T07:00:01.500Z' },
              end_timestamp: { relative: 2, absolute: '2026-07-18T07:00:02.000Z' },
            },
          ],
        },
      ],
      context,
      { providerTranscriptId: 'artifact_1', providerRecordingId: 'recording_1' },
    );
    expect(parsed).toMatchObject({
      providerTranscriptId: 'artifact_1',
      providerRecordingId: 'recording_1',
      providerRevision: 1,
      language: 'en',
      fullText: 'Hello\nthere',
    });
    expect(parsed.participants[0]?.providerParticipantId).toBe('42');
    expect(parsed.segments).toMatchObject([
      {
        providerParticipantId: '42',
        startSeconds: 1,
        endSeconds: 1.4,
        startEpochMs: Date.parse('2026-07-18T07:00:01.000Z'),
        endEpochMs: Date.parse('2026-07-18T07:00:01.400Z'),
        sourceOrdinal: 0,
      },
      {
        providerParticipantId: '42',
        startSeconds: 1.5,
        endSeconds: 2,
        startEpochMs: Date.parse('2026-07-18T07:00:01.500Z'),
        endEpochMs: Date.parse('2026-07-18T07:00:02.000Z'),
        sourceOrdinal: 1,
      },
    ]);
  });

  it('accepts presentation-audio tracks whose provider participant platform is null', () => {
    const parsed = parseRecallV111FinalTranscript(
      [
        {
          participant: {
            id: 0,
            name: null,
            is_host: null,
            extra_data: null,
            platform: null,
          },
          language_code: 'en',
          words: [
            {
              text: 'Controlled presentation audio',
              start_timestamp: { relative: 1, absolute: '2026-08-01T15:12:01.000Z' },
              end_timestamp: { relative: 2, absolute: '2026-08-01T15:12:02.000Z' },
            },
          ],
        },
      ],
      context,
      { providerTranscriptId: 'artifact_presentation', providerRecordingId: 'recording_1' },
    );

    expect(parsed).toMatchObject({
      fullText: 'Controlled presentation audio',
      providerRecordingId: 'recording_1',
    });
    expect(parsed.segments).toHaveLength(1);
    expect(parsed.participants[0]).toMatchObject({
      providerParticipantId: '0',
      normalizedEmail: null,
    });
  });

  it('normalizes multilingual completed-artifact tracks as one multi-language transcript', () => {
    const parsed = parseRecallV111FinalTranscript(
      [
        {
          participant: {
            id: 42,
            name: 'Ada',
            is_host: true,
            extra_data: {},
            platform: 'google_meet',
            email: null,
          },
          language_code: 'en',
          words: [
            {
              text: 'Hello',
              start_timestamp: { relative: 1, absolute: '2026-07-18T07:00:01.000Z' },
              end_timestamp: { relative: 1.4, absolute: '2026-07-18T07:00:01.400Z' },
            },
          ],
        },
        {
          participant: {
            id: 7,
            name: 'Grace',
            is_host: false,
            extra_data: {},
            platform: 'google_meet',
            email: null,
          },
          language_code: 'es',
          words: [
            {
              text: 'Hola',
              start_timestamp: { relative: 2, absolute: '2026-07-18T07:00:02.000Z' },
              end_timestamp: { relative: 2.4, absolute: '2026-07-18T07:00:02.400Z' },
            },
          ],
        },
      ],
      context,
      { providerTranscriptId: 'artifact_1', providerRecordingId: 'recording_1' },
    );

    expect(parsed).toMatchObject({
      language: 'multi',
      fullText: 'Hello\nHola',
    });
    expect(parsed.participants).toHaveLength(2);
    expect(parsed.segments).toHaveLength(2);
  });

  it('uses an exact unique calendar match with evidence, but leaves ambiguous matches provider-only', () => {
    // Parser uses an HMAC, so obtain its exact value from a first parse.
    const baseline = parseRecallV111FinalTranscript(fixture(), context);
    const emailHmac = baseline.participants[0].normalizedEmailHmacSha256 as string;
    const exact = parseRecallV111FinalTranscript(fixture(), {
      ...context,
      calendarCandidates: [
        {
          organizationId: 'org_1',
          userId: 'user_1',
          membershipId: 'member_1',
          normalizedEmailHmacSha256: emailHmac,
        },
      ],
    });
    expect(exact.participants[0]).toMatchObject({
      emailSource: 'CALENDAR_EXACT',
      matchedUserId: 'user_1',
      matchedMembershipId: 'member_1',
    });
    const ambiguous = parseRecallV111FinalTranscript(fixture(), {
      ...context,
      calendarCandidates: [
        {
          organizationId: 'org_1',
          userId: 'user_1',
          membershipId: 'member_1',
          normalizedEmailHmacSha256: emailHmac,
        },
        {
          organizationId: 'org_1',
          userId: 'user_2',
          membershipId: 'member_2',
          normalizedEmailHmacSha256: emailHmac,
        },
      ],
    });
    expect(ambiguous.participants[0]).toMatchObject({
      emailSource: 'RECALL_IDENTIFICATION',
      matchedUserId: null,
      emailMatchEvidenceSha256: null,
    });
  });

  it('uses a deterministic recording-scoped UNKNOWN identity for missing provider participant ids', () => {
    const parsed = parseRecallV111FinalTranscript(
      fixture({
        participants: [],
        utterances: [
          {
            id: 'u',
            speaker_cluster: 'speaker-A',
            text: 'unknown words',
            start_timestamp: 0,
            end_timestamp: 1,
            source_ordinal: 0,
            is_final: true,
          },
        ],
      }),
      context,
    );
    expect(parsed.participants[0]).toMatchObject({
      isUnknown: true,
      emailSource: 'NONE',
      normalizedEmail: null,
    });
    expect(parsed.participants[0]?.providerParticipantId).toMatch(/^unknown_[0-9a-f]{64}$/);
    expect(parsed.segments[0]).toMatchObject({
      providerAttributionSource: 'UNKNOWN',
      effectiveAttributionSource: 'UNKNOWN',
    });
    const otherRecording = parseRecallV111FinalTranscript(
      fixture({
        recording_id: 'recording_2',
        participants: [],
        utterances: [
          {
            id: 'u',
            speaker_cluster: 'speaker-A',
            text: 'unknown words',
            start_timestamp: 0,
            end_timestamp: 1,
            source_ordinal: 0,
            is_final: true,
          },
        ],
      }),
      context,
    );
    expect(otherRecording.participants[0]?.providerParticipantId).not.toBe(
      parsed.participants[0]?.providerParticipantId,
    );
  });

  it('drops invalid optional provider email rather than turning it into identity', () => {
    const parsed = parseRecallV111FinalTranscript(
      fixture({
        participants: [{ id: 'p', name: 'Ada', is_host: false, email: 'not an email' }],
        utterances: [
          {
            id: 'u',
            participant_id: 'p',
            text: 'safe',
            start_timestamp: 0,
            end_timestamp: 1,
            source_ordinal: 0,
            is_final: true,
          },
        ],
      }),
      context,
    );
    expect(parsed.participants[0]).toMatchObject({ normalizedEmail: null, emailSource: 'NONE' });
  });

  it('rejects malformed, replayed, unbounded, and non-final payloads', () => {
    expect(() => parseRecallV111FinalTranscript(fixture({ unexpected: true }), context)).toThrow(
      /unsupported/,
    );
    expect(() =>
      parseRecallV111FinalTranscript(
        fixture({ utterances: Array(4).fill(fixture().utterances[0]) }),
        { ...context, maxUtterances: 3 },
      ),
    ).toThrow(/limits/);
    expect(() =>
      parseRecallV111FinalTranscript(fixture(), { ...context, maxTranscriptBytes: 3 }),
    ).toThrow(/limits/);
    expect(() =>
      parseRecallV111FinalTranscript(fixture(), {
        ...context,
        calendarCandidates: [
          {
            organizationId: 'other_org',
            userId: 'user_1',
            membershipId: 'member_1',
            normalizedEmailHmacSha256: 'a'.repeat(64),
          },
        ],
      }),
    ).toThrow(/capture organization/);
    expect(() =>
      parseRecallV111FinalTranscript(
        fixture({
          utterances: [fixture().utterances[0], { ...fixture().utterances[0], id: 'different' }],
        }),
        context,
      ),
    ).toThrow(/replayed/);
    expect(() =>
      parseRecallV111FinalTranscript(
        fixture({ utterances: [{ ...fixture().utterances[0], is_final: false }] }),
        context,
      ),
    ).toThrow(/non-final/);
  });

  it('handles thousands of bounded utterances and emits PII-free public projections', () => {
    const utterances = Array.from({ length: 2_000 }, (_, index) => ({
      id: `u_${index}`,
      participant_id: 'p',
      text: `word ${index}`,
      start_timestamp: index,
      end_timestamp: index + 0.5,
      source_ordinal: index,
      is_final: true,
    }));
    const parsed = parseRecallV111FinalTranscript(
      fixture({
        participants: [{ id: 'p', name: 'Ada', is_host: false, email: 'ada@example.com' }],
        utterances,
      }),
      { ...context, maxUtterances: 2_000 },
    );
    expect(parsed.segments).toHaveLength(2_000);
    const participant = toCaptureParticipantPublicDto(parsed.participants[0]!);
    const segment = toCaptureSegmentPublicDto(parsed.segments[0]!);
    const search = toCaptureSearchSummary({
      participant: parsed.participants[0]!,
      text: parsed.segments[0]!.text,
    });
    expect(JSON.stringify({ participant, segment, search })).not.toContain('ada@example.com');
    expect(participant).not.toHaveProperty('normalizedEmailHmacSha256');
  });

  it('builds a current-only canonical promotion with a content-bound hash', () => {
    const promotion = buildCanonicalProjectionPromotion({
      organizationId: 'org_1',
      sessionId: 'session_1',
      candidateRevisionId: 'revision_1',
      projectionId: 'projection_1',
      meetingId: 'meeting_1',
      canonicalAt: new Date('2026-01-01T00:00:02.000Z'),
      fullText: 'canonical text',
      language: 'en',
      confidence: 1,
      wordCount: 2,
      durationSeconds: 1,
      modelUsed: 'recall',
      provenance: { provider: 'recall' },
      ingestedAt: new Date('2026-01-01T00:00:01.000Z'),
      processedAt: new Date('2026-01-01T00:00:02.000Z'),
    });
    expect(promotion.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(promotion.fullText).toBe('canonical text');
    expect(() =>
      assertCanonicalRevisionPromotion({
        candidateProviderRevision: 2,
        currentCanonicalProviderRevision: 1,
        candidateParsedAt: new Date('2026-01-01T00:00:01.000Z'),
        currentCanonicalAt: new Date('2026-01-01T00:00:01.000Z'),
        promotedAt: new Date('2026-01-01T00:00:02.000Z'),
        candidateContentSha256: promotion.contentSha256,
        fullText: promotion.fullText,
      }),
    ).not.toThrow();
    expect(() =>
      assertCanonicalRevisionPromotion({
        candidateProviderRevision: 1,
        currentCanonicalProviderRevision: 1,
        candidateParsedAt: new Date('2026-01-01T00:00:01.000Z'),
        currentCanonicalAt: new Date('2026-01-01T00:00:01.000Z'),
        promotedAt: new Date('2026-01-01T00:00:02.000Z'),
        candidateContentSha256: promotion.contentSha256,
        fullText: promotion.fullText,
      }),
    ).toThrow(/stale/);
    expect(() =>
      assertCanonicalRevisionPromotion({
        candidateProviderRevision: 2,
        currentCanonicalProviderRevision: 1,
        candidateParsedAt: new Date('2026-01-01T00:00:03.000Z'),
        currentCanonicalAt: new Date('2026-01-01T00:00:02.000Z'),
        promotedAt: new Date('2026-01-01T00:00:01.000Z'),
        candidateContentSha256: promotion.contentSha256,
        fullText: promotion.fullText,
      }),
    ).toThrow(/stale/);
  });

  it('uses the durable revision id for all mutable projection writes and rejects conflicting replays', () => {
    const transcript = parseRecallV111FinalTranscript(fixture(), context);
    const plan = buildTranscriptIngestionWritePlan({
      organizationId: 'org_1',
      meetingId: 'meeting_1',
      sessionId: 'session_1',
      attemptId: 'attempt_1',
      artifactId: 'artifact_1',
      revisionId: 'revision_db_1',
      projectionId: 'projection_1',
      transcript,
      requestedAt: new Date('2026-01-01T00:00:00.000Z'),
      downloadedAt: new Date('2026-01-01T00:00:01.000Z'),
      parsedAt: new Date('2026-01-01T00:00:02.000Z'),
      canonicalAt: new Date('2026-01-01T00:00:03.000Z'),
      provenance: { provider: 'recall' },
    });
    expect(plan.promotion.candidateRevisionId).toBe('revision_db_1');
    expect(plan.segmentsAndSearch.revisionId).toBe('revision_db_1');
    expect(plan.revision.id).toBe('revision_db_1');
    expect(plan.revision.providerTranscriptId).toBe('transcript_1');
    expect(
      assertTranscriptRevisionReplay({
        existing: {
          id: 'revision_db_1',
          providerRevision: 1,
          contentSha256: transcript.contentSha256,
          providerTranscriptId: transcript.providerTranscriptId,
        },
        incoming: plan.revision,
      }),
    ).toEqual({ kind: 'replay', revisionId: 'revision_db_1' });
    expect(() =>
      assertTranscriptRevisionReplay({
        existing: {
          id: 'revision_db_1',
          providerRevision: 1,
          contentSha256: 'a'.repeat(64),
          providerTranscriptId: transcript.providerTranscriptId,
        },
        incoming: plan.revision,
      }),
    ).toThrow(/conflicts/);
  });
});
