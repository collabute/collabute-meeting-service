import { ShareLinkService } from './share-link.service';
import { CreateShareLinkSchema } from '../share-link.types';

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
      expect(service.buildShareUrl('abc123')).toBe('https://collabute.ai/share/abc123');
    });

    it('builds a URL from SHARE_BASE_URL when set', () => {
      process.env.SHARE_BASE_URL = 'https://staging.collabute.com/share';
      expect(service.buildShareUrl('abc123')).toBe('https://staging.collabute.com/share/abc123');
    });
  });

  it('returns overview-only content for a public share without loading the transcript', async () => {
    const share = {
      token: 'abcdefghijklmnopqrstu',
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

    const result = await service.getPublicSharedContent('abcdefghijklmnopqrstu');

    expect(result).toMatchObject({
      title: 'Cross-org planning',
      summary: 'We agreed on the launch plan.',
      participants: [{ displayName: 'External Partner', email: null }],
      transcript: null,
    });
    expect(result).not.toHaveProperty('organizationId');
    expect(transcriptionService.getTranscription).not.toHaveBeenCalled();
  });

  it('fills speaker names on a private share transcript', async () => {
    const share = {
      token: 'abcdefghijklmnopqrstu',
      meetingId: 'meeting-1',
      organizationId: 'org-1',
      accessMode: 'private',
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      sharedTitle: 'Intro call',
      sharedSummary: 'We met.',
      sharedParticipants: null,
      sharedTopics: null,
      sharedMeetingDate: null,
      sharedDuration: null,
      sharedQualityScore: null,
    };
    const chain = (result: unknown, terminal: 'limit' | 'where') => {
      const query: Record<string, jest.Mock> = {
        from: jest.fn(),
        innerJoin: jest.fn(),
        where: jest.fn(),
        limit: jest.fn(),
      };
      for (const key of Object.keys(query)) {
        query[key].mockReturnValue(key === terminal ? Promise.resolve(result) : query);
      }
      return query;
    };
    const select = jest
      .fn()
      .mockReturnValueOnce(chain([share], 'limit'))
      .mockReturnValueOnce(chain([{ name: 'Sam Rivera' }], 'limit'))
      .mockReturnValueOnce(
        chain(
          [
            { displayName: 'Sam Rivera', matchedUserId: 'user-owner' },
            { displayName: 'Ava Johnson', matchedUserId: null },
          ],
          'where',
        ),
      );
    const transcriptionService = {
      getTranscription: jest.fn().mockResolvedValue({
        meetingId: 'meeting-1',
        fullText: 'Hi. Hello.',
        language: 'en',
        wordCount: 2,
        durationSeconds: 4,
        segments: [
          { text: 'Hi.', startTime: 0, endTime: 1, speakerLabel: 'me' },
          { text: 'Hello.', startTime: 1, endTime: 2, speakerLabel: 'them-0' },
        ],
      }),
    };
    const service = new ShareLinkService(
      { db: { select } } as never,
      transcriptionService as never,
    );

    const result = await service.getAuthenticatedSharedContent('abcdefghijklmnopqrstu', 'org-1');

    expect(transcriptionService.getTranscription).toHaveBeenCalledWith('meeting-1', 'org-1');
    expect(result.transcript?.segments).toEqual([
      expect.objectContaining({ speakerLabel: 'me', speakerDisplayName: 'Sam' }),
      expect.objectContaining({ speakerLabel: 'them-0', speakerDisplayName: 'Ava Johnson' }),
    ]);
  });

  it('rejects malformed tokens before querying storage', async () => {
    const select = jest.fn();
    const service = new ShareLinkService(
      { db: { select } } as never,
      { getTranscription: jest.fn() } as never,
    );

    await expect(service.getPublicSharedContent('../private')).rejects.toThrow(
      'Share link not found',
    );
    expect(select).not.toHaveBeenCalled();
  });

  it('defaults private links to 30 days and caps public links at 7 days', () => {
    expect(CreateShareLinkSchema.parse({})).toEqual({
      accessMode: 'private',
      expiresInDays: 30,
    });
    expect(CreateShareLinkSchema.parse({ accessMode: 'public' })).toEqual({
      accessMode: 'public',
      expiresInDays: 7,
    });
    expect(() => CreateShareLinkSchema.parse({ accessMode: 'public', expiresInDays: 8 })).toThrow();
  });
});
