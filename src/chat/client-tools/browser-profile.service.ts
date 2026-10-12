import { Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { DrizzleService, organizations, users } from '../../database';
import type { BrowserKnownProfile } from './browser-tools';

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

  constructor(private readonly drizzle: DrizzleService) {}

  async load(subject: BrowserProfileSubject): Promise<BrowserKnownProfile> {
    const fallback: BrowserKnownProfile = {
      userName: subject.userName,
      userEmail: subject.userEmail,
      jobTitle: null,
      organizationName: subject.organizationName,
      primaryDomain: null,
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
      return {
        userName: userRow?.name ?? fallback.userName,
        userEmail: userRow?.email ?? fallback.userEmail,
        jobTitle: userRow?.jobTitle ?? null,
        organizationName: orgRow?.name ?? fallback.organizationName,
        primaryDomain: orgRow?.primaryDomain ?? null,
      };
    } catch (error) {
      this.logger.warn(
        `[Browser] Known profile lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return fallback;
    }
  }
}
