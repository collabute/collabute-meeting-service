import { CalendarAvatarService } from './calendar-avatar.service';

describe('CalendarAvatarService', () => {
  const service = new CalendarAvatarService();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('falls back to searchOtherContacts when searchContacts has no avatar', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ results: [] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          results: [
            {
              person: {
                emailAddresses: [{ value: 'guest@example.com' }],
                photos: [{ url: 'https://example.com/other-contact.png' }],
              },
            },
          ],
        }),
      });

    global.fetch = fetchMock as typeof fetch;

    const profiles = await service.enrichProfiles('user-1', 'token', [
      { email: 'guest@example.com', displayName: 'Guest' },
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toContain('people:searchContacts');
    expect(fetchMock.mock.calls[1]?.[0]).toContain('people:searchOtherContacts');
    expect(profiles[0]?.avatarUrl).toBe('https://example.com/other-contact.png');
  });
});
