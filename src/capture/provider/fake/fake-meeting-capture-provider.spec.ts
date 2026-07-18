import { FakeMeetingCaptureProvider } from './fake-meeting-capture-provider';

const input = {
  meetingUrl: 'https://meet.google.com/abc-defg-hij',
  platform: 'GOOGLE_MEET' as const,
  botName: 'Fixture Bot',
  metadata: { sessionId: 'session-1' },
  retentionHours: 24,
  idempotencyKey: 'dedupe-1',
};

describe('FakeMeetingCaptureProvider', () => {
  it('provides a deterministic credential-free capture lifecycle', async () => {
    const provider = new FakeMeetingCaptureProvider();
    const attempt = await provider.createScheduled({
      ...input,
      joinAt: '2026-07-11T10:00:00.000Z',
    });

    expect(attempt).toMatchObject({
      providerAttemptId: 'fake-bot-1',
      status: 'CREATED',
      joinAt: '2026-07-11T10:00:00.000Z',
    });

    await provider.removeFromCall(attempt.providerAttemptId, 'leave-1');
    expect(await provider.getAttempt(attempt.providerAttemptId)).toMatchObject({
      status: 'CALL_ENDED',
    });
  });

  it('deletes seeded artifacts without a network dependency', async () => {
    const provider = new FakeMeetingCaptureProvider();
    provider.seedAttempt({
      provider: 'fake',
      providerAttemptId: 'fake-bot-seeded',
      status: 'DONE',
      rawCode: 'done',
      occurredAt: '2026-07-10T10:00:00.000Z',
      metadata: {},
      artifacts: [
        {
          id: 'TRANSCRIPT:t-1',
          providerArtifactId: 't-1',
          type: 'TRANSCRIPT',
          status: 'AVAILABLE',
          occurredAt: '2026-07-10T10:00:00.000Z',
          rawCode: 'done',
        },
      ],
    });

    await provider.deleteMedia('fake-bot-seeded', 'delete-1');
    expect(await provider.getArtifacts('fake-bot-seeded')).toEqual([
      expect.objectContaining({ status: 'DELETED' }),
    ]);
  });
});
