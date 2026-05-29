import { Injectable, Logger } from '@nestjs/common';
import type { CalendarAttendeeProfile } from './calendar.types';

interface CacheEntry {
  avatarUrl: string | null;
  expiresAt: number;
}

interface GooglePersonSearchResponse {
  results?: Array<{
    person?: {
      emailAddresses?: Array<{ value?: string }>;
      photos?: Array<{ url?: string; metadata?: { primary?: boolean } }>;
    };
  }>;
}

type PeopleSearchEndpoint = 'searchContacts' | 'searchOtherContacts';

@Injectable()
export class CalendarAvatarService {
  private readonly logger = new Logger(CalendarAvatarService.name);
  private readonly cache = new Map<string, CacheEntry>();
  private readonly positiveTtlMs = 24 * 60 * 60 * 1000;
  private readonly negativeTtlMs = 6 * 60 * 60 * 1000;

  async enrichProfiles(
    userId: string,
    accessToken: string,
    attendees: Array<{ email: string; displayName?: string }> | undefined,
  ): Promise<CalendarAttendeeProfile[]> {
    if (!attendees || attendees.length === 0) return [];

    const unique = new Map<string, { email: string; displayName: string | null }>();

    for (const attendee of attendees) {
      const email = attendee.email?.trim().toLowerCase();
      if (!email) continue;
      if (!unique.has(email)) {
        unique.set(email, {
          email,
          displayName: attendee.displayName?.trim() || null,
        });
      }
    }

    const profiles = await Promise.all(
      Array.from(unique.values()).map(async ({ email, displayName }) => {
        const avatarUrl = await this.resolveAvatarUrl(userId, accessToken, email);
        return {
          email,
          displayName,
          avatarUrl,
        } satisfies CalendarAttendeeProfile;
      }),
    );

    return profiles;
  }

  private async resolveAvatarUrl(
    userId: string,
    accessToken: string,
    email: string,
  ): Promise<string | null> {
    const cacheKey = `${userId}:${email}`;
    const now = Date.now();
    const cached = this.cache.get(cacheKey);

    if (cached && cached.expiresAt > now) {
      return cached.avatarUrl;
    }

    try {
      const contactAvatar = await this.searchPeopleByEmail(
        accessToken,
        email,
        'searchContacts',
      );
      const avatarUrl =
        contactAvatar ??
        (await this.searchPeopleByEmail(accessToken, email, 'searchOtherContacts'));

      this.cache.set(cacheKey, {
        avatarUrl,
        expiresAt: now + (avatarUrl ? this.positiveTtlMs : this.negativeTtlMs),
      });

      return avatarUrl;
    } catch (error) {
      this.logger.debug(`Avatar lookup failed for ${email}: ${String(error)}`);
      this.cache.set(cacheKey, {
        avatarUrl: null,
        expiresAt: now + this.negativeTtlMs,
      });
      return null;
    }
  }

  private async searchPeopleByEmail(
    accessToken: string,
    email: string,
    endpoint: PeopleSearchEndpoint,
  ): Promise<string | null> {
    const url = new URL(`https://people.googleapis.com/v1/people:${endpoint}`);
    url.searchParams.set('query', email);
    url.searchParams.set('readMask', 'emailAddresses,photos');
    url.searchParams.set('pageSize', '10');

    const response = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    });

    if (!response.ok) {
      if (response.status === 403) {
        this.logger.debug(
          `People API scope missing for ${endpoint} while resolving avatar for ${email}.`,
        );
      }
      return null;
    }

    const data = (await response.json()) as GooglePersonSearchResponse;
    return this.findAvatarUrl(data, email);
  }

  private findAvatarUrl(data: GooglePersonSearchResponse, email: string): string | null {
    for (const result of data.results ?? []) {
      const person = result.person;
      if (!person) continue;

      const matchedEmail = (person.emailAddresses ?? []).some(
        (entry) => entry.value?.trim().toLowerCase() === email,
      );
      if (!matchedEmail) continue;

      const photos = person.photos ?? [];
      const primary = photos.find((photo) => photo.metadata?.primary && photo.url);
      if (primary?.url) return primary.url;

      const fallback = photos.find((photo) => photo.url);
      if (fallback?.url) return fallback.url;
    }

    return null;
  }
}
