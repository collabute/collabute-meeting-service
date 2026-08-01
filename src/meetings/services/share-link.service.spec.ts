import { ShareLinkService } from './share-link.service';

jest.mock('nanoid', () => ({ nanoid: () => 'share-test-token' }));

function createService() {
  const drizzle = {} as never;
  const transcriptionService = {} as never;
  return new ShareLinkService(drizzle, transcriptionService);
}

describe('ShareLinkService', () => {
  describe('buildShareUrl', () => {
    const service = createService();
    const originalEnv = process.env.SHARE_BASE_URL;

    afterEach(() => {
      process.env.SHARE_BASE_URL = originalEnv;
    });

    it('builds a URL from the default base when SHARE_BASE_URL is unset', () => {
      delete process.env.SHARE_BASE_URL;
      expect(service.buildShareUrl('abc123')).toBe('https://collabute.com/share/abc123');
    });

    it('builds a URL from SHARE_BASE_URL when set', () => {
      process.env.SHARE_BASE_URL = 'https://staging.collabute.com/share';
      expect(service.buildShareUrl('abc123')).toBe('https://staging.collabute.com/share/abc123');
    });
  });

  it('returns overview-only content for a public share without loading the transcript', async () => {
    const share = {
      token: 'public-token',
      meetingId: 'meeting-1',
      organizationId: 'org-owner',
      accessMode: 'public',
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      sharedTitle: 'Cross-org planning',
      sharedSummary: 'We agreed on the launch plan.',
      sharedParticipants: JSON.stringify([
        { displayName: 'External Partner', email: 'partner@outside.example' },
      ]),
      sharedTopics: JSON.stringify([{ id: 'topic-1', name: 'Launch', description: 'Plan' }]),
      sharedMeetingDate: new Date('2026-08-01T08:00:00.000Z'),
      sharedDuration: '30m',
      sharedQualityScore: '0.95',
    };
    const query = {
      from: jest.fn(),
      where: jest.fn(),
      limit: jest.fn().mockResolvedValue([share]),
    };
    query.from.mockReturnValue(query);
    query.where.mockReturnValue(query);
    const transcriptionService = { getTranscription: jest.fn() };
    const service = new ShareLinkService(
      { db: { select: jest.fn().mockReturnValue(query) } } as never,
      transcriptionService as never,
    );

    const result = await service.getSharedContent('public-token');

    expect(result).toMatchObject({
      title: 'Cross-org planning',
      summary: 'We agreed on the launch plan.',
      participants: [{ displayName: 'External Partner', email: null }],
      transcript: null,
    });
    expect(result).not.toHaveProperty('organizationId');
    expect(transcriptionService.getTranscription).not.toHaveBeenCalled();
  });
});
