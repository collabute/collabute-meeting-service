import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { DrizzleService, meetingInternalShares, users } from '../../database';
import type { RequestUser } from '../../common';
import type {
  CreateMeetingInternalShareResult,
  CreateMeetingInternalSharesInput,
  MeetingInternalShareEntry,
  MeetingUserSummary,
  RevokeMeetingInternalShareInput,
} from '../meetings.types';
import { MeetingAccessService, type MeetingViewerContext } from './meeting-access.service';

@Injectable()
export class MeetingInternalSharesService {
  constructor(
    private readonly drizzle: DrizzleService,
    private readonly accessService: MeetingAccessService,
  ) {}

  async listShares(meetingId: string, viewer: RequestUser): Promise<MeetingInternalShareEntry[]> {
    const recipients = alias(users, 'meeting_internal_share_recipients');

    await this.accessService.assertViewerCanAccessMeeting(meetingId, {
      userId: viewer.id,
      organizationId: viewer.organizationId,
      email: viewer.email,
      role: viewer.role,
    });

    const rows = await this.drizzle.db
      .select({
        id: meetingInternalShares.id,
        scope: meetingInternalShares.scope,
        createdAt: meetingInternalShares.createdAt,
        recipientUserId: meetingInternalShares.recipientUserId,
        recipientName: recipients.name,
        recipientEmail: recipients.email,
        recipientImage: recipients.image,
        sharedByUserId: meetingInternalShares.sharedByUserId,
        sharedByName: users.name,
        sharedByEmail: users.email,
        sharedByImage: users.image,
      })
      .from(meetingInternalShares)
      .innerJoin(users, eq(users.id, meetingInternalShares.sharedByUserId))
      .leftJoin(recipients, eq(recipients.id, meetingInternalShares.recipientUserId))
      .where(
        and(
          eq(meetingInternalShares.meetingId, meetingId),
          eq(meetingInternalShares.organizationId, viewer.organizationId),
          isNull(meetingInternalShares.revokedAt),
        ),
      )
      .orderBy(asc(meetingInternalShares.scope), asc(meetingInternalShares.createdAt));

    const canAdminRevoke = this.accessService.isAdminOrOwner(viewer.role);
    const entries: MeetingInternalShareEntry[] = [];
    const orgGroups = new Map<
      string,
      {
        id: string;
        createdAt: string;
        sharedBy: MeetingUserSummary;
        recipientCount: number;
        canRevoke: boolean;
      }
    >();

    for (const row of rows as Array<Record<string, unknown>>) {
      const sharedBy = this.toUserSummary({
        userId: String(row.sharedByUserId),
        name: this.toNullableString(row.sharedByName),
        email: this.toNullableString(row.sharedByEmail),
        image: this.toNullableString(row.sharedByImage),
      });
      const canRevoke = canAdminRevoke || String(row.sharedByUserId) === viewer.id;

      if (row.scope === 'organization') {
        const key = String(row.sharedByUserId);
        const existing = orgGroups.get(key);
        if (existing) {
          existing.recipientCount += 1;
          continue;
        }
        orgGroups.set(key, {
          id: `organization:${key}`,
          createdAt: (row.createdAt as Date).toISOString(),
          sharedBy,
          recipientCount: 1,
          canRevoke,
        });
        continue;
      }

      entries.push({
        id: String(row.id),
        scope: 'direct',
        recipient: this.toUserSummary({
          userId: String(row.recipientUserId),
          name: this.toNullableString(row.recipientName),
          email: this.toNullableString(row.recipientEmail),
          image: this.toNullableString(row.recipientImage),
        }),
        sharedBy,
        createdAt: (row.createdAt as Date).toISOString(),
        canRevoke,
      });
    }

    entries.push(
      ...Array.from(orgGroups.values()).map((group) => ({
        id: group.id,
        scope: 'organization' as const,
        sharedBy: group.sharedBy,
        createdAt: group.createdAt,
        recipientCount: group.recipientCount,
        canRevoke: group.canRevoke,
      })),
    );

    return entries;
  }

  async createShares(
    meetingId: string,
    viewer: RequestUser,
    input: CreateMeetingInternalSharesInput,
  ): Promise<CreateMeetingInternalShareResult> {
    const viewerContext: MeetingViewerContext = {
      userId: viewer.id,
      organizationId: viewer.organizationId,
      email: viewer.email,
      role: viewer.role,
    };
    await this.accessService.assertViewerIsParticipant(meetingId, viewerContext);

    const eligibleMembers = await this.accessService.listEligibleOrganizationRecipients(
      meetingId,
      viewerContext,
    );
    const explicitEmailRecipients =
      input.scope === 'direct'
        ? await this.accessService.findExplicitRecipientsByEmail(
            meetingId,
            viewerContext,
            input.recipientEmails,
          )
        : [];
    const eligibleByUserId = new Map(
      [...eligibleMembers, ...explicitEmailRecipients].map((member) => [member.userId, member]),
    );

    let targetRecipientIds: string[];
    let requestedRecipientCount: number;
    if (input.scope === 'organization') {
      targetRecipientIds = eligibleMembers.map((member) => member.userId);
      requestedRecipientCount = targetRecipientIds.length;
    } else {
      targetRecipientIds = Array.from(
        new Set([
          ...input.recipientUserIds,
          ...explicitEmailRecipients.map((recipient) => recipient.userId),
        ]),
      );
      requestedRecipientCount = input.recipientUserIds.length + input.recipientEmails.length;
    }

    if (targetRecipientIds.length === 0) {
      throw new BadRequestException('No eligible team members to share with');
    }

    const existingRows = await this.drizzle.db
      .select({
        recipientUserId: meetingInternalShares.recipientUserId,
      })
      .from(meetingInternalShares)
      .where(
        and(
          eq(meetingInternalShares.meetingId, meetingId),
          eq(meetingInternalShares.organizationId, viewer.organizationId),
          eq(meetingInternalShares.sharedByUserId, viewer.id),
          eq(meetingInternalShares.scope, input.scope),
          inArray(meetingInternalShares.recipientUserId, targetRecipientIds),
          isNull(meetingInternalShares.revokedAt),
        ),
      );

    const existingRecipientIds = new Set(existingRows.map((row) => row.recipientUserId));

    const recipientsToInsert = targetRecipientIds.filter((recipientUserId) => {
      if (!eligibleByUserId.has(recipientUserId)) return false;
      return !existingRecipientIds.has(recipientUserId);
    });

    if (recipientsToInsert.length > 0) {
      await this.drizzle.db.insert(meetingInternalShares).values(
        recipientsToInsert.map((recipientUserId) => ({
          meetingId,
          organizationId: viewer.organizationId,
          recipientUserId,
          sharedByUserId: viewer.id,
          scope: input.scope,
        })),
      );
    }

    return {
      created: recipientsToInsert.length,
      skipped: Math.max(0, requestedRecipientCount - recipientsToInsert.length),
      shares: await this.listShares(meetingId, viewer),
    };
  }

  async revokeShare(
    meetingId: string,
    viewer: RequestUser,
    input: RevokeMeetingInternalShareInput,
  ): Promise<{ success: boolean }> {
    await this.accessService.assertViewerCanAccessMeeting(meetingId, {
      userId: viewer.id,
      organizationId: viewer.organizationId,
      email: viewer.email,
      role: viewer.role,
    });

    const canAdminRevoke = this.accessService.isAdminOrOwner(viewer.role);

    if (input.kind === 'direct') {
      const [share] = await this.drizzle.db
        .select({
          id: meetingInternalShares.id,
          sharedByUserId: meetingInternalShares.sharedByUserId,
        })
        .from(meetingInternalShares)
        .where(
          and(
            eq(meetingInternalShares.id, input.shareId),
            eq(meetingInternalShares.meetingId, meetingId),
            eq(meetingInternalShares.organizationId, viewer.organizationId),
            eq(meetingInternalShares.scope, 'direct'),
            isNull(meetingInternalShares.revokedAt),
          ),
        )
        .limit(1);

      if (!share) {
        throw new BadRequestException('Share not found');
      }
      if (!canAdminRevoke && share.sharedByUserId !== viewer.id) {
        throw new ForbiddenException('You cannot revoke this share');
      }

      await this.drizzle.db
        .update(meetingInternalShares)
        .set({
          revokedAt: new Date(),
          revokedByUserId: viewer.id,
        })
        .where(eq(meetingInternalShares.id, input.shareId));

      return { success: true };
    }

    if (!canAdminRevoke && input.sharedByUserId !== viewer.id) {
      throw new ForbiddenException('You cannot revoke this share');
    }

    await this.drizzle.db
      .update(meetingInternalShares)
      .set({
        revokedAt: new Date(),
        revokedByUserId: viewer.id,
      })
      .where(
        and(
          eq(meetingInternalShares.meetingId, meetingId),
          eq(meetingInternalShares.organizationId, viewer.organizationId),
          eq(meetingInternalShares.scope, 'organization'),
          eq(meetingInternalShares.sharedByUserId, input.sharedByUserId),
          isNull(meetingInternalShares.revokedAt),
        ),
      );

    return { success: true };
  }

  private toNullableString(value: unknown): string | null {
    return typeof value === 'string' ? value : null;
  }

  private toUserSummary(user: {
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
