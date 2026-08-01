import type { MeetingParticipantPreview } from '../meetings.types';

export interface ParticipantPreviewParticipant {
  displayName: string | null;
  email: string | null;
  matchedUserId?: string | null;
}

export interface OrgUserAvatarLookup {
  byEmail: Map<string, string | null>;
  byUserId: Map<string, string | null>;
}

export interface BuildParticipantsPreviewInput {
  participants: ParticipantPreviewParticipant[];
  attendeeProfiles: MeetingParticipantPreview[];
  orgUserAvatars?: OrgUserAvatarLookup;
  max: number;
}

export interface BuildParticipantSummaryInput extends Omit<BuildParticipantsPreviewInput, 'max'> {
  participantRowCount: number;
  previewLimit: number;
}

export interface CalendarAttendeeProfileRow {
  id: string;
  externalEventId: string;
  userId: string;
  attendeeProfiles: unknown;
}

export type AttendeeProfilesByMeetingReference = Map<string, MeetingParticipantPreview[]>;

export function normalizeParticipantEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const normalized = email.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

export function parseAttendeeProfiles(raw: unknown): MeetingParticipantPreview[] {
  if (!Array.isArray(raw)) return [];

  const parsed: MeetingParticipantPreview[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;

    const record = entry as {
      email?: unknown;
      displayName?: unknown;
      avatarUrl?: unknown;
    };

    const email = typeof record.email === 'string' ? record.email : null;
    const displayName = typeof record.displayName === 'string' ? record.displayName : null;
    const avatarUrl = typeof record.avatarUrl === 'string' ? record.avatarUrl : null;

    parsed.push({
      email,
      displayName,
      avatarUrl,
      avatarSource: avatarUrl ? 'google' : 'fallback',
    });
  }

  return parsed;
}

function attendeeProfileLookupKey(userId: string, eventId: string): string {
  return `${userId}\u0000${eventId}`;
}

export function buildAttendeeProfilesByMeetingReference(
  rows: CalendarAttendeeProfileRow[],
): AttendeeProfilesByMeetingReference {
  const lookup: AttendeeProfilesByMeetingReference = new Map();

  for (const row of rows) {
    const profiles = parseAttendeeProfiles(row.attendeeProfiles);
    lookup.set(attendeeProfileLookupKey(row.userId, row.id), profiles);
    lookup.set(attendeeProfileLookupKey(row.userId, row.externalEventId), profiles);
  }

  return lookup;
}

export function getAttendeeProfilesForMeeting(
  lookup: AttendeeProfilesByMeetingReference,
  userId: string | null,
  eventId: string | null,
): MeetingParticipantPreview[] {
  if (!userId || !eventId) return [];
  return lookup.get(attendeeProfileLookupKey(userId, eventId)) ?? [];
}

export function findProfileByEmail(
  profiles: MeetingParticipantPreview[],
  email: string | null,
): MeetingParticipantPreview | undefined {
  const normalized = normalizeParticipantEmail(email);
  if (!normalized) return undefined;

  return profiles.find((profile) => normalizeParticipantEmail(profile.email) === normalized);
}

export function resolveParticipantAvatar(
  calendarAvatarUrl: string | null | undefined,
  email: string | null,
  matchedUserId: string | null | undefined,
  orgUserAvatars?: OrgUserAvatarLookup,
): Pick<MeetingParticipantPreview, 'avatarUrl' | 'avatarSource'> {
  if (calendarAvatarUrl) {
    return { avatarUrl: calendarAvatarUrl, avatarSource: 'google' };
  }

  const normalizedEmail = normalizeParticipantEmail(email);
  if (normalizedEmail && orgUserAvatars?.byEmail.has(normalizedEmail)) {
    const avatarUrl = orgUserAvatars.byEmail.get(normalizedEmail) ?? null;
    return {
      avatarUrl,
      avatarSource: avatarUrl ? 'profile' : 'fallback',
    };
  }

  if (matchedUserId && orgUserAvatars?.byUserId.has(matchedUserId)) {
    const avatarUrl = orgUserAvatars.byUserId.get(matchedUserId) ?? null;
    return {
      avatarUrl,
      avatarSource: avatarUrl ? 'profile' : 'fallback',
    };
  }

  return { avatarUrl: null, avatarSource: 'fallback' };
}

export function buildParticipantsPreview(
  input: BuildParticipantsPreviewInput,
): MeetingParticipantPreview[] {
  const merged = new Map<string, MeetingParticipantPreview>();
  const orgUserAvatars = input.orgUserAvatars;

  const addProfile = (profile: MeetingParticipantPreview) => {
    const normalizedEmail = normalizeParticipantEmail(profile.email);
    const normalizedName = profile.displayName?.trim().toLowerCase() ?? '';
    const dedupeKey = normalizedEmail ?? (normalizedName ? `name:${normalizedName}` : null);
    if (!dedupeKey) return;

    const existing = merged.get(dedupeKey);
    if (!existing) {
      merged.set(dedupeKey, profile);
      return;
    }

    if (!existing.avatarUrl && profile.avatarUrl) {
      merged.set(dedupeKey, {
        ...existing,
        avatarUrl: profile.avatarUrl,
        avatarSource: 'google',
      });
    }

    if (!existing.displayName && profile.displayName) {
      merged.set(dedupeKey, {
        ...merged.get(dedupeKey)!,
        displayName: profile.displayName,
      });
    }
  };

  for (const participant of input.participants) {
    const matched = findProfileByEmail(input.attendeeProfiles, participant.email);
    const avatar = resolveParticipantAvatar(
      matched?.avatarUrl,
      participant.email,
      participant.matchedUserId,
      orgUserAvatars,
    );

    addProfile({
      email: participant.email,
      displayName: participant.displayName ?? matched?.displayName ?? null,
      avatarUrl: avatar.avatarUrl,
      avatarSource: avatar.avatarSource,
    });
  }

  for (const profile of input.attendeeProfiles) {
    const avatar = resolveParticipantAvatar(profile.avatarUrl, profile.email, null, orgUserAvatars);

    addProfile({
      ...profile,
      avatarUrl: avatar.avatarUrl,
      avatarSource: avatar.avatarSource,
    });
  }

  return Array.from(merged.values()).slice(0, input.max);
}

export function buildParticipantSummary(input: BuildParticipantSummaryInput): {
  participantCount: number;
  participantsPreview: MeetingParticipantPreview[];
} {
  const mergedParticipants = buildParticipantsPreview({
    participants: input.participants,
    attendeeProfiles: input.attendeeProfiles,
    orgUserAvatars: input.orgUserAvatars,
    max: Number.MAX_SAFE_INTEGER,
  });

  return {
    participantCount: Math.max(input.participantRowCount, mergedParticipants.length),
    participantsPreview: mergedParticipants.slice(0, input.previewLimit),
  };
}
