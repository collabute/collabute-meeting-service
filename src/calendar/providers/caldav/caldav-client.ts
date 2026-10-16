import {
  createCalendarObject,
  deleteCalendarObject,
  fetchCalendarObjects,
  getBasicAuthHeaders,
  propfind,
  syncCollection,
  updateCalendarObject,
  type DAVResponse,
} from 'tsdav';

const REQUEST_TIMEOUT_MS = 30_000;

/** The server rejected the account credentials (HTTP 401/403). */
export class CaldavAuthError extends Error {
  constructor(readonly status: number) {
    super(`caldav_auth_failed: server returned ${status}`);
    this.name = 'CaldavAuthError';
  }
}

/** RFC 6578 DAV:valid-sync-token precondition failed; the token must be discarded. */
export class CaldavSyncTokenInvalidError extends Error {
  constructor() {
    super('caldav_sync_token_invalid');
    this.name = 'CaldavSyncTokenInvalidError';
  }
}

/** A CalDAV PUT/DELETE was rejected (412 means the object changed or already exists). */
export class CaldavWriteError extends Error {
  constructor(readonly status: number) {
    super(`caldav_write_failed: server returned ${status}`);
    this.name = 'CaldavWriteError';
  }
}

export interface CaldavCredentials {
  username: string;
  password: string;
}

export interface CaldavCollectionState {
  ctag: string | null;
  syncToken: string | null;
}

export interface CaldavSyncChanges {
  changedUrls: string[];
  deletedUrls: string[];
  syncToken: string | null;
}

export interface CaldavObject {
  url: string;
  etag: string | null;
  data: string;
}

function davText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.trim() || null;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return davText(record._text ?? record._cdata ?? null);
  }
  return null;
}

function urlKey(href: string, base: string): string {
  try {
    return new URL(href, base).pathname.replace(/\/+$/, '');
  } catch {
    return href.replace(/\/+$/, '');
  }
}

/**
 * Thin tsdav wrapper for one CalDAV account. Every request carries Basic auth
 * and a timeout; 401/403 responses become CaldavAuthError so callers can
 * flag the account for re-authentication.
 */
export class CaldavClient {
  private readonly authHeaders: Record<string, string>;

  constructor(credentials: CaldavCredentials) {
    this.authHeaders = getBasicAuthHeaders({
      username: credentials.username,
      password: credentials.password,
    });
  }

  private readonly authedFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    for (const [key, value] of Object.entries(this.authHeaders)) {
      headers.set(key, value);
    }
    const response = await fetch(input, {
      ...init,
      headers,
      signal: init?.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 401) {
      throw new CaldavAuthError(response.status);
    }
    if (response.status === 403 || response.status === 409) {
      const body = await response.clone().text();
      if (/valid-sync-token/i.test(body)) {
        throw new CaldavSyncTokenInvalidError();
      }
      if (response.status === 403) {
        throw new CaldavAuthError(response.status);
      }
    }
    return response;
  };

  async getCollectionState(calendarUrl: string): Promise<CaldavCollectionState> {
    const responses = await propfind({
      url: calendarUrl,
      props: { 'cs:getctag': {}, 'd:sync-token': {} },
      depth: '0',
      fetch: this.authedFetch,
    });
    const self =
      responses.find(
        (response) => urlKey(response.href ?? '', calendarUrl) === urlKey(calendarUrl, calendarUrl),
      ) ?? responses[0];
    if (!self || (!self.ok && !self.propStats?.some((stat) => stat.ok))) {
      throw new Error(`CalDAV collection state request failed: ${self?.status ?? 'no response'}`);
    }
    return {
      ctag: davText(self.props?.getctag),
      syncToken: davText(self.props?.syncToken),
    };
  }

  async syncChanges(calendarUrl: string, syncToken: string): Promise<CaldavSyncChanges> {
    const responses: DAVResponse[] = await syncCollection({
      url: calendarUrl,
      props: { 'd:getetag': {} },
      syncLevel: 1,
      syncToken,
      fetch: this.authedFetch,
    });
    const collectionKey = urlKey(calendarUrl, calendarUrl);
    const changedUrls: string[] = [];
    const deletedUrls: string[] = [];

    for (const response of responses) {
      if (response.raw && !response.raw.multistatus) {
        throw new Error(`CalDAV sync-collection failed: ${response.status}`);
      }
      if (!response.href || urlKey(response.href, calendarUrl) === collectionKey) continue;
      if (response.status === 404) {
        deletedUrls.push(response.href);
      } else if (response.ok) {
        changedUrls.push(response.href);
      } else {
        throw new Error(`CalDAV sync-collection entry failed: ${response.status}`);
      }
    }

    return {
      changedUrls,
      deletedUrls,
      syncToken: davText(responses[0]?.raw?.multistatus?.syncToken),
    };
  }

  async fetchObjects(
    calendarUrl: string,
    options: { objectUrls?: string[]; timeRange?: { start: Date; end: Date } },
  ): Promise<CaldavObject[]> {
    const collectionKey = urlKey(calendarUrl, calendarUrl);
    const objects = await fetchCalendarObjects({
      calendar: { url: calendarUrl },
      objectUrls: options.objectUrls,
      timeRange: options.timeRange
        ? {
            start: options.timeRange.start.toISOString(),
            end: options.timeRange.end.toISOString(),
          }
        : undefined,
      urlFilter: (url) => Boolean(url) && urlKey(url, calendarUrl) !== collectionKey,
      fetch: this.authedFetch,
    });
    return objects
      .map((object) => ({
        url: object.url,
        etag: object.etag ?? null,
        data: typeof object.data === 'string' ? object.data : (davText(object.data) ?? ''),
      }))
      .filter((object) => object.data.includes('BEGIN:VCALENDAR'));
  }

  /** Finds the calendar object holding an event UID (RFC 4791 prop-filter, then the conventional href). */
  async findObjectByUid(calendarUrl: string, uid: string): Promise<CaldavObject | null> {
    const collectionKey = urlKey(calendarUrl, calendarUrl);
    const byQuery = await fetchCalendarObjects({
      calendar: { url: calendarUrl },
      filters: {
        'comp-filter': {
          _attributes: { name: 'VCALENDAR' },
          'comp-filter': {
            _attributes: { name: 'VEVENT' },
            'prop-filter': {
              _attributes: { name: 'UID' },
              'text-match': { _attributes: { collation: 'i;octet' }, _text: uid },
            },
          },
        },
      },
      urlFilter: (url) => Boolean(url) && urlKey(url, calendarUrl) !== collectionKey,
      fetch: this.authedFetch,
    }).catch((error: unknown): Array<{ url: string; etag?: string; data?: unknown }> => {
      if (error instanceof CaldavAuthError) throw error;
      return [];
    });
    const match = byQuery.find(
      (object) => typeof object.data === 'string' && object.data.includes(uid),
    );
    if (match) {
      return { url: match.url, etag: match.etag ?? null, data: String(match.data) };
    }
    const guessed = new URL(
      `${encodeURIComponent(uid)}.ics`,
      calendarUrl.endsWith('/') ? calendarUrl : `${calendarUrl}/`,
    ).href;
    const fallback = await this.fetchObjects(calendarUrl, { objectUrls: [guessed] }).catch(
      (error: unknown): CaldavObject[] => {
        if (error instanceof CaldavAuthError) throw error;
        return [];
      },
    );
    return fallback.find((object) => object.data.includes(uid)) ?? null;
  }

  /** PUT a new object; fails with 412 when the href already exists (If-None-Match: *). */
  async createObject(calendarUrl: string, filename: string, ics: string): Promise<void> {
    const response = await createCalendarObject({
      calendar: { url: calendarUrl },
      iCalString: ics,
      filename,
      fetch: this.authedFetch,
    });
    if (!response.ok) throw new CaldavWriteError(response.status);
  }

  /** PUT over an existing object guarded by its ETag (If-Match). */
  async updateObject(object: { url: string; etag: string | null; data: string }): Promise<void> {
    const response = await updateCalendarObject({
      calendarObject: { url: object.url, etag: object.etag ?? undefined, data: object.data },
      fetch: this.authedFetch,
    });
    if (!response.ok) throw new CaldavWriteError(response.status);
  }

  /** DELETE an object guarded by its ETag. A 404 counts as already deleted. */
  async deleteObject(object: { url: string; etag: string | null }): Promise<void> {
    const response = await deleteCalendarObject({
      calendarObject: { url: object.url, etag: object.etag ?? undefined },
      fetch: this.authedFetch,
    });
    if (!response.ok && response.status !== 404) throw new CaldavWriteError(response.status);
  }
}
