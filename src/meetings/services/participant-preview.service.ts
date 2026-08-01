import { Injectable, Logger } from '@nestjs/common';
import { and, eq, inArray, or } from 'drizzle-orm';
import { DrizzleService, calendarEvents, members, users } from '../../database';
import type { MeetingParticipantPreview } from '../meetings.types';
import {
  buildParticipantsPreview,
  buildAttendeeProfilesByMeetingReference,
  getAttendeeProfilesForMeeting,
  parseAttendeeProfiles,
  type AttendeeProfilesByMeetingReference,
  type BuildParticipantsPreviewInput,
  type OrgUserAvatarLookup,
  type ParticipantPreviewParticipant,
} from '../utils/participant-preview.util';

@Injectable()
export class ParticipantPreviewService {
  private readonly logger = new Logger(ParticipantPreviewService.name);
  private readonly orgAvatarCache = new Map<
    string,
    { expiresAt: number; value: OrgUserAvatarLookup }
  >();
  private static readonly ORG_AVATAR_CACHE_TTL_MS = 30_000;

  constructor(private readonly drizzle: DrizzleService) {}

  buildParticipantsPreview(input: BuildParticipantsPreviewInput): MeetingParticipantPreview[] {
    return buildParticipantsPreview(input);
  }

  parseAttendeeProfiles(raw: unknown): MeetingParticipantPreview[] {
    return parseAttendeeProfiles(raw);
  }

  async findOrgUserAvatars(
    organizationId: string,
    emails: string[],
    userIds: string[],
  ): Promise<OrgUserAvatarLookup> {
    const normalizedEmails = Array.from(
      new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean)),
    );
    const normalizedUserIds = Array.from(new Set(userIds.filter(Boolean)));

    if (normalizedEmails.length === 0 && normalizedUserIds.length === 0) {
      return { byEmail: new Map(), byUserId: new Map() };
    }

    const cacheKey = `${organizationId}:${normalizedEmails.join(',')}:${normalizedUserIds.join(',')}`;
    const cached = this.orgAvatarCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const lookup = await this.loadOrgUserAvatars(
      organizationId,
      normalizedEmails,
      normalizedUserIds,
    );
    this.orgAvatarCache.set(cacheKey, {
      expiresAt: Date.now() + ParticipantPreviewService.ORG_AVATAR_CACHE_TTL_MS,
      value: lookup,
    });
    return lookup;
  }

  private async loadOrgUserAvatars(
    organizationId: string,
    normalizedEmails: string[],
    normalizedUserIds: string[],
  ): Promise<OrgUserAvatarLookup> {
    const emailFilter =
      normalizedEmails.length > 0 ? inArray(users.email, normalizedEmails) : undefined;
    const userIdFilter =
      normalizedUserIds.length > 0 ? inArray(users.id, normalizedUserIds) : undefined;

    const identityFilter =
      emailFilter && userIdFilter ? or(emailFilter, userIdFilter) : (emailFilter ?? userIdFilter);

    if (!identityFilter) {
      return { byEmail: new Map(), byUserId: new Map() };
    }

    const rows = await this.drizzle.db
      .select({
        email: users.email,
        userId: users.id,
        image: users.image,
      })
      .from(members)
      .innerJoin(users, eq(members.userId, users.id))
      .where(and(eq(members.organizationId, organizationId), identityFilter));

    const byEmail = new Map<string, string | null>();
    const byUserId = new Map<string, string | null>();

    for (const row of rows) {
      byEmail.set(row.email.trim().toLowerCase(), row.image ?? null);
      byUserId.set(row.userId, row.image ?? null);
    }

    return { byEmail, byUserId };
  }

  async loadAttendeeProfilesByEvent(
    externalIds: string[],
    createdByUserIds: string[],
  ): Promise<AttendeeProfilesByMeetingReference> {
    const attendeeProfilesByEventId: AttendeeProfilesByMeetingReference = new Map();

    if (externalIds.length === 0 || createdByUserIds.length === 0) {
      return attendeeProfilesByEventId;
    }

    try {
      const calendarProfileRows = await this.drizzle.db
        .select({
          id: calendarEvents.id,
          externalEventId: calendarEvents.externalEventId,
          userId: calendarEvents.userId,
          attendeeProfiles: calendarEvents.attendeeProfiles,
        })
        .from(calendarEvents)
        .where(
          and(
            inArray(calendarEvents.userId, createdByUserIds),
            or(
              inArray(calendarEvents.id, externalIds),
              inArray(calendarEvents.externalEventId, externalIds),
            ),
          ),
        );

      return buildAttendeeProfilesByMeetingReference(calendarProfileRows);
    } catch (error) {
      if (!this.isMissingAttendeeProfilesColumn(error)) {
        throw error;
      }

      this.logger.warn(
        'calendar_events.attendee_profiles is missing; returning meetings without participant avatars.',
      );
    }

    return attendeeProfilesByEventId;
  }

  getAttendeeProfilesForMeeting(
    lookup: AttendeeProfilesByMeetingReference,
    userId: string | null,
    eventId: string | null,
  ): MeetingParticipantPreview[] {
    return getAttendeeProfilesForMeeting(lookup, userId, eventId);
  }

  collectParticipantIdentity(participants: ParticipantPreviewParticipant[]): {
    emails: string[];
    userIds: string[];
  } {
    const emails: string[] = [];
    const userIds: string[] = [];

    for (const participant of participants) {
      if (participant.email) emails.push(participant.email);
      if (participant.matchedUserId) userIds.push(participant.matchedUserId);
    }

    return { emails, userIds };
  }

  private isMissingAttendeeProfilesColumn(error: unknown): boolean {
    const message =
      error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();

    return message.includes('attendee_profiles') && message.includes('column');
  }
}
