export {};

jest.mock('@paralleldrive/cuid2', () => ({ createId: () => 'test-id' }));

/* oxlint-disable typescript/no-require-imports -- load after dependency mock */
const { BrowserSpeakerAttributionService } =
  require('./browser-speaker-attribution.service') as typeof import('./browser-speaker-attribution.service');
/* oxlint-enable typescript/no-require-imports */

describe('BrowserSpeakerAttributionService boundaries', () => {
  const service = new BrowserSpeakerAttributionService({} as never, {} as never, {} as never);

  it('never replaces a known provider speaker name', async () => {
    await expect(
      service.resolveDisplayName({
        meetingId: 'meeting-1',
        startTime: 1,
        endTime: 2,
        source: 'system',
        providerDisplayName: 'Provider Participant',
      }),
    ).resolves.toBe('Provider Participant');
  });

  it('never labels the local microphone from browser evidence', async () => {
    await expect(
      service.resolveDisplayName({
        meetingId: 'meeting-1',
        startTime: 1,
        endTime: 2,
        source: 'microphone',
      }),
    ).resolves.toBeNull();
  });

  it('rejects observations without trusted browser-extension provenance', async () => {
    await expect(
      service.ingest(
        {
          id: 'user-1',
          organizationId: 'org-1',
          role: 'member',
          permissions: ['meeting_capture:use'],
        },
        {
          meetingUrl: 'https://meet.google.com/abc-defg-hij',
          observationSessionId: '748c9a9e-b6c7-4e0c-b50d-a1565420f601',
          detectorVersion: 'meet-v2',
          batchId: '5533f4a5-1a8f-4f4a-a4f1-b643ec701269',
          events: [
            {
              eventId: '58f381b4-f0f3-4e14-aa1b-d00a7e2bba89',
              sequence: 1,
              type: 'MEETING_ENDED',
              observedAt: Date.now(),
            },
          ],
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('rejects a paired installation that has not accepted the current speaker disclosure', async () => {
    const results = [[{ id: 'installation-1' }], [{ id: 'disclosure-1' }], []];
    let index = 0;
    const select = jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => {
          const take = async () => results[index++]!;
          return {
            limit: take,
            orderBy: jest.fn(() => ({ limit: take })),
          };
        }),
      })),
    }));
    const guarded = new BrowserSpeakerAttributionService(
      { db: { select } } as never,
      {} as never,
      {} as never,
    );

    await expect(
      guarded.ingest(
        {
          id: 'user-1',
          organizationId: 'org-1',
          role: 'member',
          permissions: ['meeting_capture:use'],
          captureProvenance: {
            trusted: true,
            surface: 'BROWSER_EXTENSION',
            clientSessionId: 'installation-1',
            organizationId: 'org-1',
            userId: 'user-1',
            membershipId: 'member-1',
            installationIdSha256: null,
            provenanceVersion: 1,
            provenanceExpiresAt: new Date(Date.now() + 60_000),
            requestId: 'request-1',
          },
        },
        {
          meetingUrl: 'https://meet.google.com/abc-defg-hij',
          observationSessionId: '748c9a9e-b6c7-4e0c-b50d-a1565420f601',
          detectorVersion: 'meet-v2',
          batchId: '5533f4a5-1a8f-4f4a-a4f1-b643ec701269',
          events: [
            {
              eventId: '58f381b4-f0f3-4e14-aa1b-d00a7e2bba89',
              sequence: 1,
              type: 'MEETING_ENDED',
              observedAt: Date.now(),
            },
          ],
        },
      ),
    ).rejects.toMatchObject({
      status: 403,
      message: 'Reconnect Browser Companion to enable participant speaker labels.',
    });
  });

  it('allows only the trusted desktop owner to resolve a claimable browser session', async () => {
    await expect(
      service.resolveActiveSession(
        {
          id: 'user-1',
          organizationId: 'org-1',
          role: 'member',
          permissions: ['meeting_capture:use'],
        },
        {},
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});
