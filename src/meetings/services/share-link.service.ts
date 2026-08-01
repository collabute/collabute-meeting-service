import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, isNull, gt } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import {
  DrizzleService,
  meetings,
  meetingParticipants,
  meetingSummaries,
  meetingShares,
  transcriptions,
  type MeetingStatus,
} from '../../database';
import { TranscriptionService } from '../../transcription';
import type {
  CreateShareLinkInput,
  ShareLinkResponse,
  SharedMeetingContent,
  SharedMeetingTranscript,
} from '../share-link.types';

/**
 * A meeting becomes shareable as soon as its transcript + summary exist
 * (TRANSCRIPT_READY) — it does not need to wait for background enrichment
 * (topics, embeddings, context graph) to advance the meeting to COMPLETED.
 * The summary-existence check in createShareLink is the real guard for "there
 * is something to share"; this set only ensures the meeting has actually ended.
 */
const SHAREABLE_MEETING_STATUSES = new Set<MeetingStatus>(['TRANSCRIPT_READY', 'COMPLETED']);

@Injectable()
export class ShareLinkService {
  private readonly logger = new Logger(ShareLinkService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly transcriptionService: TranscriptionService,
  ) {}

  async createShareLink(
    meetingId: string,
    organizationId: string,
    userId: string,
    input: CreateShareLinkInput,
  ): Promise<ShareLinkResponse> {
    // Validate meeting exists and belongs to org
    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (meeting.organizationId !== organizationId) {
      throw new ForbiddenException('Cannot access this meeting');
    }

    if (!SHAREABLE_MEETING_STATUSES.has(meeting.status)) {
      throw new BadRequestException('Meeting is not ready to share yet');
    }

    // Fetch summary
    const [summaryRecord] = await this.drizzle.db
      .select({
        summary: meetingSummaries.summary,
        topics: meetingSummaries.topics,
      })
      .from(meetingSummaries)
      .innerJoin(transcriptions, eq(meetingSummaries.transcriptionId, transcriptions.id))
      .where(eq(transcriptions.meetingId, meetingId))
      .limit(1);

    if (!summaryRecord?.summary) {
      throw new BadRequestException('Meeting has no summary to share');
    }

    // Revoke any existing active link
    await this.revokeActiveLinks(meetingId);

    // Fetch participants for snapshot
    const participants = await this.drizzle.db
      .select({
        displayName: meetingParticipants.displayName,
        email: meetingParticipants.email,
      })
      .from(meetingParticipants)
      .where(eq(meetingParticipants.meetingId, meetingId));

    // Calculate duration
    const duration = this.calculateDuration(meeting.actualStart, meeting.actualEnd);

    // Generate token and insert
    const token = nanoid(21);
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + input.expiresInDays);

    await this.drizzle.db.insert(meetingShares).values({
      token,
      accessMode: input.accessMode,
      expiresAt,
      sharedTitle: meeting.title,
      sharedSummary: summaryRecord.summary,
      sharedParticipants: JSON.stringify(participants),
      sharedTopics: summaryRecord.topics ? JSON.stringify(summaryRecord.topics) : null,
      sharedMeetingDate: meeting.actualStart ?? meeting.scheduledStart,
      sharedDuration: duration,
      sharedQualityScore: meeting.qualityScore,
      meetingId,
      organizationId,
      createdBy: userId,
    });

    const shareUrl = this.buildShareUrl(token);

    return {
      token,
      shareUrl,
      accessMode: input.accessMode,
      expiresAt: expiresAt.toISOString(),
    };
  }

  buildShareUrl(token: string): string {
    const baseUrl = process.env.SHARE_BASE_URL ?? 'https://collabute.com/share';
    return `${baseUrl}/${token}`;
  }

  /**
   * Idempotently ensure the meeting has a cached public share token (meetings.share_token),
   * so the shareable link travels with meeting data and copy is instant. Called from the
   * processing pipeline as soon as the meeting is summarized (TRANSCRIPT_READY), without
   * waiting for background enrichment to reach COMPLETED. Never throws — on any
   * failure it logs and returns null so the pipeline is unaffected.
   */
  async ensureShareTokenForMeeting(meetingId: string): Promise<string | null> {
    try {
      const [meeting] = await this.drizzle.db
        .select({
          id: meetings.id,
          organizationId: meetings.organizationId,
          status: meetings.status,
          createdBy: meetings.createdBy,
          shareToken: meetings.shareToken,
        })
        .from(meetings)
        .where(eq(meetings.id, meetingId))
        .limit(1);

      if (!meeting) return null;

      // Already cached and still live — reuse it.
      if (meeting.shareToken) {
        const [active] = await this.drizzle.db
          .select({ token: meetingShares.token })
          .from(meetingShares)
          .where(
            and(
              eq(meetingShares.token, meeting.shareToken),
              isNull(meetingShares.revokedAt),
              gt(meetingShares.expiresAt, new Date()),
            ),
          )
          .limit(1);
        if (active) return meeting.shareToken;
      }

      // Can only snapshot once the meeting has ended (transcript + summary ready)
      // and has a creator (created_by is NOT NULL).
      if (!SHAREABLE_MEETING_STATUSES.has(meeting.status) || !meeting.createdBy) {
        return null;
      }

      const result = await this.createShareLink(
        meetingId,
        meeting.organizationId,
        meeting.createdBy,
        { accessMode: 'public', expiresInDays: 365 },
      );

      await this.drizzle.db
        .update(meetings)
        .set({ shareToken: result.token })
        .where(eq(meetings.id, meetingId));

      return result.token;
    } catch (error) {
      this.logger.warn(
        `ensureShareTokenForMeeting failed for ${meetingId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  async getShareLink(meetingId: string, organizationId: string): Promise<ShareLinkResponse | null> {
    const [share] = await this.drizzle.db
      .select()
      .from(meetingShares)
      .where(
        and(
          eq(meetingShares.meetingId, meetingId),
          eq(meetingShares.organizationId, organizationId),
          isNull(meetingShares.revokedAt),
          gt(meetingShares.expiresAt, new Date()),
        ),
      )
      .limit(1);

    if (!share) return null;

    return {
      token: share.token,
      shareUrl: this.buildShareUrl(share.token),
      accessMode: share.accessMode as 'public' | 'private',
      expiresAt: share.expiresAt.toISOString(),
    };
  }

  async revokeShareLink(meetingId: string, organizationId: string): Promise<void> {
    await this.drizzle.db
      .update(meetingShares)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(meetingShares.meetingId, meetingId),
          eq(meetingShares.organizationId, organizationId),
          isNull(meetingShares.revokedAt),
        ),
      );

    this.logger.log(`Revoked share link for meeting ${meetingId}`);
  }

  async getSharedContent(token: string, organizationId?: string): Promise<SharedMeetingContent> {
    const [share] = await this.drizzle.db
      .select()
      .from(meetingShares)
      .where(eq(meetingShares.token, token))
      .limit(1);

    if (!share) {
      throw new NotFoundException('Share link not found');
    }

    if (share.revokedAt) {
      throw new NotFoundException('Share link has been revoked');
    }

    if (share.expiresAt < new Date()) {
      throw new NotFoundException('Share link has expired');
    }

    if (share.accessMode === 'private') {
      if (!organizationId) {
        throw new ForbiddenException('AUTH_REQUIRED');
      }
      if (organizationId !== share.organizationId) {
        throw new ForbiddenException('ORG_MISMATCH');
      }
    }

    const isPublic = share.accessMode === 'public';
    const participants = share.sharedParticipants
      ? (
          JSON.parse(share.sharedParticipants) as Array<{
            displayName: string;
            email: string | null;
          }>
        ).map((participant) => ({
          displayName: participant.displayName,
          // Public links are deliberately overview-only. Email addresses and
          // transcript content remain available only to authenticated private shares.
          email: isPublic ? null : participant.email,
        }))
      : null;
    const transcript = isPublic
      ? null
      : await this.loadSharedTranscript(share.meetingId, share.organizationId);

    return {
      title: share.sharedTitle,
      summary: share.sharedSummary,
      participants,
      topics: share.sharedTopics
        ? (JSON.parse(share.sharedTopics) as Array<{
            id: string;
            name: string;
            description: string;
          }>)
        : null,
      meetingDate: share.sharedMeetingDate?.toISOString() ?? null,
      duration: share.sharedDuration,
      qualityScore: share.sharedQualityScore,
      accessMode: share.accessMode as 'public' | 'private',
      ...(isPublic ? {} : { organizationId: share.organizationId }),
      transcript,
    };
  }

  private async loadSharedTranscript(
    meetingId: string,
    organizationId: string,
  ): Promise<SharedMeetingTranscript | null> {
    const result = await this.transcriptionService.getTranscription(meetingId, organizationId);

    if (!result) {
      return null;
    }

    if (!result.fullText?.trim() && result.segments.length === 0) {
      return null;
    }

    return {
      meetingId: result.meetingId,
      fullText: result.fullText,
      language: result.language,
      wordCount: result.wordCount,
      durationSeconds: result.durationSeconds,
      segments: result.segments.map((segment) => ({
        text: segment.text,
        startTime: segment.startTime,
        endTime: segment.endTime,
        speakerLabel: segment.speakerLabel,
        speakerId: segment.speakerId,
        speakerDisplayName: segment.speakerDisplayName,
      })),
    };
  }

  private async revokeActiveLinks(meetingId: string): Promise<void> {
    await this.drizzle.db
      .update(meetingShares)
      .set({ revokedAt: new Date() })
      .where(and(eq(meetingShares.meetingId, meetingId), isNull(meetingShares.revokedAt)));
  }

  private calculateDuration(start: Date | null, end: Date | null): string | null {
    if (!start || !end) return null;
    const diffMs = end.getTime() - start.getTime();
    const minutes = Math.round(diffMs / 60_000);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;
    return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
  }
}
