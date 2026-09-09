import { DrizzleRecallTranscriptCanonicalWriter } from './drizzle-recall-transcript-canonical.writer';

describe('DrizzleRecallTranscriptCanonicalWriter replay', () => {
  it('returns before mutation for an exact committed canonical replay', async () => {
    const revision = {
      id: 'revision-1',
      organizationId: 'org-1',
      sessionId: 'session-1',
      attemptId: 'attempt-1',
      status: 'CANONICAL',
      contentSha256: 'provider-content-hash',
      providerRevision: 1,
    };
    const rows = [
      [{ id: 'session-1', occurrenceId: 'occurrence-1' }],
      [
        {
          id: 'attempt-1',
          botAuthorityId: 'authority-1',
          botOccurrenceId: 'occurrence-1',
          botOwnershipGeneration: 1,
        },
      ],
      [{ ownerMode: 'BOT', state: 'COMPLETED', generation: 1 }],
      [{ id: 'meeting-1', actualStart: null }],
      [revision],
      [revision],
      [
        {
          id: 'transcription-1',
          captureTranscriptRevisionId: 'revision-1',
          captureContentSha256: 'already-committed-projection-hash',
          source: 'RECALL_CANONICAL',
          captureRevisionLinkState: 'CURRENT_CANONICAL',
          isCanonical: true,
        },
      ],
    ];
    let selectIndex = 0;
    const tx = {
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn(() => {
            const result = rows[selectIndex++] ?? [];
            const lock = {
              limit: jest.fn(() => ({ for: jest.fn().mockResolvedValue(result) })),
            };
            return {
              ...lock,
              orderBy: jest.fn(() => lock),
            };
          }),
        })),
      })),
      insert: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    };
    const drizzle = {
      db: {
        transaction: jest.fn(
          async (operation: (transaction: typeof tx) => Promise<void>) => operation(tx),
        ),
      },
    };
    const browserSpeakerAttribution = {
      resolveDisplayName: jest.fn(),
    };
    const writer = new DrizzleRecallTranscriptCanonicalWriter(
      drizzle as never,
      {
        hmacSecret: 'hmac-secret',
        keyVersion: 1,
        key: Buffer.alloc(32),
        piiRetentionMs: 60_000,
      },
      browserSpeakerAttribution as never,
    );

    await expect(
      writer.persistCanonical({
        claim: {
          organizationId: 'org-1',
          sessionId: 'session-1',
          meetingId: 'meeting-1',
          attemptId: 'attempt-1',
          providerAttemptId: 'bot-1',
          ownershipGeneration: 1,
        } as never,
        transcript: {
          providerRecordingId: 'recording-1',
          providerTranscriptId: 'transcript-1',
          providerRevision: 1,
          contentSha256: 'provider-content-hash',
          fullText: 'hello',
          language: 'en',
          participants: [],
          segments: [],
        } as never,
        downloadedAt: new Date('2026-09-09T12:00:00.000Z'),
      }),
    ).resolves.toBeUndefined();
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.delete).not.toHaveBeenCalled();
    expect(browserSpeakerAttribution.resolveDisplayName).not.toHaveBeenCalled();
  });
});
