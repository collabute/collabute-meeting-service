import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  DrizzleService,
  meetingInternalShares,
  meetingParticipants,
  meetings,
  members,
  organizationSettings,
  users,
} from '../../database';
import type { MeetingUserSummary, MeetingViewerAccess } from '../meetings.types';

export interface MeetingViewerContext {
  userId: string;
  organizationId: string;
  email?: string | null;
  role?: string | null;
}

interface ShareRow {
  meetingId: string;
  scope: 'direct' | 'organization';
  sharedByUserId: string;
  sharedByName: string | null;
  sharedByEmail: string | null;
  sharedByImage: string | null;
  createdAt: Date;
}

export interface MeetingOwnership {
  id: string;
  organizationId: string;
  createdBy: string | null;
}

@Injectable()
export class MeetingAccessService {
  constructor(private readonly drizzle: DrizzleService) {}

  normalizeEmail(email?: string | null): string | null {
    const normalized = email?.trim().toLowerCase();
    return normalized ? normalized : null;
  }

  buildAccessibleMeetingWhere(viewer: MeetingViewerContext) {
    const normalizedEmail = this.normalizeEmail(viewer.email);
    const participantByUser = sql<boolean>`exists (
      select 1
      from meeting_participants mp
      where mp.meeting_id = ${meetings.id}
        and mp.matched_user_id = ${viewer.userId}
    )`;
    const participantByEmail = normalizedEmail
      ? sql<boolean>`exists (
          select 1
          from meeting_participants mp
          where mp.meeting_id = ${meetings.id}
            and lower(mp.email) = ${normalizedEmail}
        )`
      : sql<boolean>`false`;
    const sharedAccess = sql<boolean>`exists (
      select 1
      from meeting_internal_shares mis
      where mis.meeting_id = ${meetings.id}
        and mis.recipient_user_id = ${viewer.userId}
        and mis.organization_id = ${meetings.organizationId}
        and mis.revoked_at is null
    )`;
    const policyAccess = sql<boolean>`exists (
      select 1
      from organization_settings os
      where os.organization_id = ${viewer.organizationId}
        and (
          os.meeting_auto_share_mode = 'organization'
          or (
            os.meeting_auto_share_mode = 'selected'
            and os.meeting_auto_share_user_ids @> jsonb_build_array(${viewer.userId}::text)
          )
        )
    )`;

    return sql<boolean>`(
      (
        ${meetings.organizationId} = ${viewer.organizationId}
        and (
          ${meetings.createdBy} = ${viewer.userId}
          or ${policyAccess}
          or ${participantByUser}
          or ${participantByEmail}
        )
      )
      or ${sharedAccess}
    )`;
  }

  async getViewerAccessForMeetings(
    meetingIds: string[],
    viewer: MeetingViewerContext,
  ): Promise<Map<string, MeetingViewerAccess>> {
    const accessMap = new Map<string, MeetingViewerAccess>();
    if (meetingIds.length === 0) return accessMap;
    const canDelete = this.isAdminOrOwner(viewer.role);

    const participantMeetings = await this.getParticipantMeetings(meetingIds, viewer);
    for (const meeting of participantMeetings.values()) {
      accessMap.set(meeting.id, {
        kind: 'participant',
        sharedBy: null,
        canShare: meeting.createdBy === viewer.userId || this.isAdminOrOwner(viewer.role),
        canRegenerateSummary: true,
        canDelete,
      });
    }

    const sharedAccessRows = await this.getEarliestShareRows(meetingIds, viewer);
    for (const row of sharedAccessRows) {
      if (accessMap.has(row.meetingId)) continue;
      accessMap.set(row.meetingId, {
        kind: row.scope === 'organization' ? 'shared_org' : 'shared_direct',
        sharedBy: this.mapUserSummary({
          userId: row.sharedByUserId,
          name: row.sharedByName,
          email: row.sharedByEmail,
          image: row.sharedByImage,
        }),
        canShare: false,
        canRegenerateSummary: false,
        canDelete: false,
      });
    }

    const [policy] = await this.drizzle.db
      .select({
        mode: organizationSettings.meetingAutoShareMode,
        userIds: organizationSettings.meetingAutoShareUserIds,
      })
      .from(organizationSettings)
      .where(eq(organizationSettings.organizationId, viewer.organizationId))
      .limit(1);
    const policyCoversViewer =
      policy?.mode === 'organization' ||
      (policy?.mode === 'selected' && policy.userIds.includes(viewer.userId));
    if (policyCoversViewer) {
      const organizationMeetingIds = await this.getOrganizationMeetingIds(
        meetingIds,
        viewer.organizationId,
      );
      for (const meetingId of organizationMeetingIds) {
        if (accessMap.has(meetingId)) continue;
        accessMap.set(meetingId, {
          kind: policy.mode === 'organization' ? 'shared_org' : 'shared_direct',
          sharedBy: null,
          canShare: false,
          canRegenerateSummary: false,
          canDelete: false,
        });
      }
    }

    return accessMap;
  }

  async getViewerAccessForMeeting(
    meetingId: string,
    viewer: MeetingViewerContext,
  ): Promise<MeetingViewerAccess | null> {
    const accessMap = await this.getViewerAccessForMeetings([meetingId], viewer);
    return accessMap.get(meetingId) ?? null;
  }

  async assertViewerCanAccessMeeting(
    meetingId: string,
    viewer: MeetingViewerContext,
  ): Promise<MeetingViewerAccess> {
    const access = await this.getViewerAccessForMeeting(meetingId, viewer);
    if (!access) {
      throw new NotFoundException('Meeting not found');
    }
    return access;
  }

  async assertViewerIsParticipant(meetingId: string, viewer: MeetingViewerContext): Promise<void> {
    const participantMeetings = await this.getParticipantMeetings([meetingId], viewer);
    if (!participantMeetings.has(meetingId)) {
      throw new ForbiddenException('Only meeting participants can share this meeting');
    }
  }

  async assertMeetingBelongsToViewerOrganization(
    meetingId: string,
    viewer: MeetingViewerContext,
  ): Promise<MeetingOwnership> {
    const [meeting] = await this.drizzle.db
      .select({
        id: meetings.id,
        organizationId: meetings.organizationId,
        createdBy: meetings.createdBy,
      })
      .from(meetings)
      .where(and(eq(meetings.id, meetingId), eq(meetings.organizationId, viewer.organizationId)))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    return meeting;
  }

  async assertViewerCanManageMeetingSharing(
    meetingId: string,
    viewer: MeetingViewerContext,
  ): Promise<MeetingOwnership> {
    const meeting = await this.assertMeetingBelongsToViewerOrganization(meetingId, viewer);
    if (meeting.createdBy !== viewer.userId && !this.isAdminOrOwner(viewer.role)) {
      throw new ForbiddenException(
        'Only the meeting creator or an organization admin can manage sharing',
      );
    }
    return meeting;
  }

  isAdminOrOwner(role?: string | null): boolean {
    return role === 'admin' || role === 'owner';
  }

  async listEligibleOrganizationRecipients(
    meetingId: string,
    viewer: MeetingViewerContext,
  ): Promise<
    Array<{
      userId: string;
      name: string | null;
      email: string | null;
      image: string | null;
    }>
  > {
    const participantRows = await this.drizzle.db
      .select({
        matchedUserId: meetingParticipants.matchedUserId,
        email: meetingParticipants.email,
      })
      .from(meetingParticipants)
      .where(eq(meetingParticipants.meetingId, meetingId));

    const participantUserIds = new Set<string>();
    const participantEmails = new Set<string>();
    for (const row of participantRows) {
      if (row.matchedUserId) participantUserIds.add(row.matchedUserId);
      const normalizedEmail = this.normalizeEmail(row.email);
      if (normalizedEmail) participantEmails.add(normalizedEmail);
    }

    const organizationMembers = await this.drizzle.db
      .select({
        userId: users.id,
        name: users.name,
        email: users.email,
        image: users.image,
      })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(eq(members.organizationId, viewer.organizationId));

    return organizationMembers.filter((member) => {
      if (member.userId === viewer.userId) return false;
      if (participantUserIds.has(member.userId)) return false;
      const normalizedEmail = this.normalizeEmail(member.email);
      if (normalizedEmail && participantEmails.has(normalizedEmail)) return false;
      return true;
    });
  }

  async findExplicitRecipientsByEmail(
    meetingId: string,
    viewer: MeetingViewerContext,
    emails: string[],
  ): Promise<
    Array<{
      userId: string;
      name: string | null;
      email: string | null;
      image: string | null;
    }>
  > {
    const normalizedEmails = Array.from(
      new Set(
        emails
          .map((email) => this.normalizeEmail(email))
          .filter((email): email is string => !!email),
      ),
    );
    if (normalizedEmails.length === 0) return [];

    const participantRows = await this.drizzle.db
      .select({
        matchedUserId: meetingParticipants.matchedUserId,
        email: meetingParticipants.email,
      })
      .from(meetingParticipants)
      .where(eq(meetingParticipants.meetingId, meetingId));
    const participantUserIds = new Set(
      participantRows.map((row) => row.matchedUserId).filter((id): id is string => !!id),
    );
    const participantEmails = new Set(
      participantRows
        .map((row) => this.normalizeEmail(row.email))
        .filter((email): email is string => !!email),
    );

    const rows = await this.drizzle.db
      .select({ userId: users.id, name: users.name, email: users.email, image: users.image })
      .from(users)
      .where(inArray(sql<string>`lower(${users.email})`, normalizedEmails));

    return rows.filter((recipient) => {
      if (recipient.userId === viewer.userId || participantUserIds.has(recipient.userId)) {
        return false;
      }
      const email = this.normalizeEmail(recipient.email);
      return Boolean(email && !participantEmails.has(email));
    });
  }

  private async getParticipantMeetings(
    meetingIds: string[],
    viewer: MeetingViewerContext,
  ): Promise<Map<string, { id: string; createdBy: string | null }>> {
    const normalizedEmail = this.normalizeEmail(viewer.email);
    const participantRows = await this.drizzle.db
      .select({ id: meetings.id, createdBy: meetings.createdBy })
      .from(meetings)
      .where(
        and(
          inArray(meetings.id, meetingIds),
          eq(meetings.organizationId, viewer.organizationId),
          sql<boolean>`(
            ${meetings.createdBy} = ${viewer.userId}
            or exists (
              select 1
              from meeting_participants mp
              where mp.meeting_id = ${meetings.id}
                and (
                  mp.matched_user_id = ${viewer.userId}
                  ${normalizedEmail ? sql`or lower(mp.email) = ${normalizedEmail}` : sql``}
                )
            )
          )`,
        ),
      );

    return new Map(participantRows.map((row) => [row.id, row]));
  }

  private async getOrganizationMeetingIds(
    meetingIds: string[],
    organizationId: string,
  ): Promise<Set<string>> {
    const rows = await this.drizzle.db
      .select({ id: meetings.id })
      .from(meetings)
      .where(and(inArray(meetings.id, meetingIds), eq(meetings.organizationId, organizationId)));

    return new Set(rows.map((row) => row.id));
  }

  private async getEarliestShareRows(
    meetingIds: string[],
    viewer: MeetingViewerContext,
  ): Promise<ShareRow[]> {
    const rows = await this.drizzle.db
      .select({
        meetingId: meetingInternalShares.meetingId,
        scope: meetingInternalShares.scope,
        sharedByUserId: meetingInternalShares.sharedByUserId,
        sharedByName: users.name,
        sharedByEmail: users.email,
        sharedByImage: users.image,
        createdAt: meetingInternalShares.createdAt,
      })
      .from(meetingInternalShares)
      .innerJoin(meetings, eq(meetings.id, meetingInternalShares.meetingId))
      .innerJoin(users, eq(users.id, meetingInternalShares.sharedByUserId))
      .where(
        and(
          inArray(meetingInternalShares.meetingId, meetingIds),
          eq(meetingInternalShares.recipientUserId, viewer.userId),
          eq(meetingInternalShares.organizationId, meetings.organizationId),
          isNull(meetingInternalShares.revokedAt),
        ),
      )
      .orderBy(asc(meetingInternalShares.meetingId), asc(meetingInternalShares.createdAt));

    const byMeetingId = new Map<string, ShareRow>();
    for (const row of rows) {
      if (!byMeetingId.has(row.meetingId)) {
        byMeetingId.set(row.meetingId, row);
      }
    }
    return Array.from(byMeetingId.values());
  }

  private mapUserSummary(user: {
    userId: string;
    name: string | null;
    email: string | null;
    image?: string | null;
  }): MeetingUserSummary {
    return {
      userId: user.userId,
      name: user.name,
      email: user.email,
      image: user.image ?? null,
    };
  }
}
