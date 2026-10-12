import { Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DrizzleService, organizations, users } from '../../database';
import { RedisService } from '../../redis';
import { isPrivateBrowserHost, type BrowserKnownProfile } from './browser-tools';

const SITE_SUMMARY_TTL_SECONDS = 24 * 60 * 60;
const SITE_SUMMARY_MISS_TTL_SECONDS = 60 * 60;
const SITE_FETCH_TIMEOUT_MS = 4000;
const DOMAIN_PATTERN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}

function metaContent(html: string, name: string): string | null {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const key = /\b(?:name|property)\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (key?.toLowerCase() !== name) continue;
    const content = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1];
    if (content?.trim()) return decodeEntities(content.trim());
  }
  return null;
}

/** Title + description from a homepage's HTML, or null when it has neither. */
export function summarizeHomepage(html: string): string | null {
  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim();
  const description = metaContent(html, 'description') ?? metaContent(html, 'og:description');
  const parts = [title ? decodeEntities(title) : null, description].filter(
    (part): part is string => !!part,
  );
  if (parts.length === 0) return null;
  return parts.join(' — ').replace(/\s+/g, ' ').slice(0, 400);
}

export interface BrowserProfileSubject {
  userId: string;
  userName: string | null;
  userEmail: string;
  organizationId: string;
  organizationName: string | null;
}

/**
 * Loads the account and org facts forms ask for most (name, email, title,
 * company, website), so the browser agent fills them without tool calls.
 * Falls back to the request's user context when the lookup fails.
 */
@Injectable()
export class BrowserProfileService {
  private readonly logger = new Logger(BrowserProfileService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly redis: RedisService,
  ) {}

  async load(subject: BrowserProfileSubject): Promise<BrowserKnownProfile> {
    const fallback: BrowserKnownProfile = {
      userName: subject.userName,
      userEmail: subject.userEmail,
      jobTitle: null,
      organizationName: subject.organizationName,
      primaryDomain: null,
      websiteSummary: null,
    };

    try {
      const [[userRow], [orgRow]] = await Promise.all([
        this.drizzle.db
          .select({ name: users.name, email: users.email, jobTitle: users.jobTitle })
          .from(users)
          .where(eq(users.id, subject.userId))
          .limit(1),
        this.drizzle.db
          .select({ name: organizations.name, primaryDomain: organizations.primaryDomain })
          .from(organizations)
          .where(eq(organizations.id, subject.organizationId))
          .limit(1),
      ]);
      const primaryDomain = orgRow?.primaryDomain ?? null;
      return {
        userName: userRow?.name ?? fallback.userName,
        userEmail: userRow?.email ?? fallback.userEmail,
        jobTitle: userRow?.jobTitle ?? null,
        organizationName: orgRow?.name ?? fallback.organizationName,
        primaryDomain,
        websiteSummary: primaryDomain ? await this.websiteSummary(primaryDomain) : null,
      };
    } catch (error) {
      this.logger.warn(
        `[Browser] Known profile lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return fallback;
    }
  }

  /**
   * What the company says about itself on its homepage. Meetings and
   * documents can be about clients, so this anchors "what does your company
   * do". Cached for a day; failures are cached for an hour.
   */
  private async websiteSummary(primaryDomain: string): Promise<string | null> {
    const domain = primaryDomain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!DOMAIN_PATTERN.test(domain) || isPrivateBrowserHost(domain)) return null;

    const cacheKey = `browser:site-summary:${domain}`;
    try {
      const cached = await this.redis.get(cacheKey);
      if (cached !== null) return cached || null;
    } catch {
      // Cache is best effort.
    }

    let summary: string | null = null;
    try {
      const response = await fetch(`https://${domain}/`, {
        redirect: 'follow',
        signal: AbortSignal.timeout(SITE_FETCH_TIMEOUT_MS),
        headers: { Accept: 'text/html', 'User-Agent': 'CollabuteBot/1.0 (+https://collabute.com)' },
      });
      const type = response.headers.get('content-type') ?? '';
      if (response.ok && type.includes('html')) {
        summary = summarizeHomepage((await response.text()).slice(0, 200_000));
      }
    } catch (error) {
      this.logger.debug(
        `[Browser] Website summary fetch failed for ${domain}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    try {
      await this.redis.set(
        cacheKey,
        summary ?? '',
        summary ? SITE_SUMMARY_TTL_SECONDS : SITE_SUMMARY_MISS_TTL_SECONDS,
      );
    } catch {
      // Cache is best effort.
    }
    return summary;
  }
}
