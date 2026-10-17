import { and, asc, eq, isNotNull } from 'drizzle-orm';
import { calendarSyncState, members } from '../../database';
import type { Database } from '../../database/drizzle.service';

/**
 * Resolves the organization a user's calendar data belongs to: the explicit
 * value when given, else an organization already bound to one of the user's
 * calendar connections, else their earliest membership.
 */
export async function resolveUserOrganizationId(
  db: Database,
  userId: string,
  preferred?: string | null,
): Promise<string | null> {
  if (preferred) return preferred;

  const [syncState] = await db
    .select({ organizationId: calendarSyncState.organizationId })
    .from(calendarSyncState)
    .where(and(eq(calendarSyncState.userId, userId), isNotNull(calendarSyncState.organizationId)))
    .limit(1);
  if (syncState?.organizationId) return syncState.organizationId;

  const [membership] = await db
    .select({ organizationId: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId))
    .orderBy(asc(members.createdAt))
    .limit(1);
  return membership?.organizationId ?? null;
}
