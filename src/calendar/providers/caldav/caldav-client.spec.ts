import { CaldavAuthError, CaldavClient, CaldavSyncTokenInvalidError } from './caldav-client';

const CALENDAR_URL = 'https://caldav.example.com/calendars/me/work/';

function xmlResponse(body: string, status = 207): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'application/xml; charset=utf-8' },
  });
}

describe('CaldavClient', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reads changed and deleted hrefs plus the new sync token from sync-collection', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/calendars/me/work/changed.ics</d:href>
    <d:propstat>
      <d:prop><d:getetag>"etag-2"</d:getetag></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/calendars/me/work/deleted.ics</d:href>
    <d:status>HTTP/1.1 404 Not Found</d:status>
  </d:response>
  <d:sync-token>https://caldav.example.com/sync/42</d:sync-token>
</d:multistatus>`),
    );

    const client = new CaldavClient({ username: 'me@example.com', password: 'app-password' });
    const changes = await client.syncChanges(CALENDAR_URL, 'https://caldav.example.com/sync/41');

    expect(changes).toEqual({
      changedUrls: ['/calendars/me/work/changed.ics'],
      deletedUrls: ['/calendars/me/work/deleted.ics'],
      syncToken: 'https://caldav.example.com/sync/42',
    });
    const [, init] = fetchSpy.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(
      `Basic ${Buffer.from('me@example.com:app-password').toString('base64')}`,
    );
    expect(String(init?.body)).toContain('https://caldav.example.com/sync/41');
  });

  it('raises CaldavSyncTokenInvalidError for the valid-sync-token precondition', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        xmlResponse(
          '<?xml version="1.0"?><d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>',
          403,
        ),
      );
    const client = new CaldavClient({ username: 'u', password: 'p' });
    await expect(client.syncChanges(CALENDAR_URL, 'stale')).rejects.toBeInstanceOf(
      CaldavSyncTokenInvalidError,
    );
  });

  it('raises CaldavAuthError on 401 without leaking credentials', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    const client = new CaldavClient({ username: 'u', password: 'secret-pass' });
    const error = await client.getCollectionState(CALENDAR_URL).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CaldavAuthError);
    expect(String((error as Error).message)).not.toContain('secret-pass');
  });

  it('reads ctag and sync token from a collection PROPFIND', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      xmlResponse(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:cs="http://calendarserver.org/ns/">
  <d:response>
    <d:href>/calendars/me/work/</d:href>
    <d:propstat>
      <d:prop>
        <cs:getctag>ctag-7</cs:getctag>
        <d:sync-token>https://caldav.example.com/sync/7</d:sync-token>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`),
    );
    const client = new CaldavClient({ username: 'u', password: 'p' });
    await expect(client.getCollectionState(CALENDAR_URL)).resolves.toEqual({
      ctag: 'ctag-7',
      syncToken: 'https://caldav.example.com/sync/7',
    });
  });

  it('fetches calendar objects in a time range', async () => {
    const ics = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR';
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        xmlResponse(`<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/calendars/me/work/event-1</d:href>
    <d:propstat><d:prop><d:getetag>"1"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response>
</d:multistatus>`),
      )
      .mockResolvedValueOnce(
        xmlResponse(`<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:response>
    <d:href>/calendars/me/work/event-1</d:href>
    <d:propstat>
      <d:prop><d:getetag>"1"</d:getetag><c:calendar-data>${ics}</c:calendar-data></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`),
      );

    const client = new CaldavClient({ username: 'u', password: 'p' });
    const objects = await client.fetchObjects(CALENDAR_URL, {
      timeRange: {
        start: new Date('2026-10-09T00:00:00Z'),
        end: new Date('2026-12-15T00:00:00Z'),
      },
    });

    expect(objects).toHaveLength(1);
    expect(objects[0].url).toBe('https://caldav.example.com/calendars/me/work/event-1');
    expect(objects[0].data).toContain('BEGIN:VCALENDAR');
    expect(String(fetchSpy.mock.calls[0][1]?.body)).toContain('20261009T000000Z');
  });
});
