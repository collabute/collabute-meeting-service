import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  forwardRef,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { and, count, desc, eq, gt, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { DrizzleService } from '../database/drizzle.service';
import {
  meetingConversations,
  meetingDetectedActions,
  meetingNotes,
  meetingParticipants,
  meetingSearchChunks,
  meetingShares,
  meetings,
  meetingSummaries,
  members,
  transcriptions,
  transcriptionSegments,
  users,
  type MeetingSource,
  type MeetingStatus,
} from '../database/schema';
import { InngestService } from '../inngest/inngest.service';
import { MeetingAiService } from '../ai';
import { WebSocketService } from '../websocket/websocket.service';
import type {
  AddParticipantInput,
  CreateMeetingInput,
  DashboardMeetingDetailResponse,
  MeetingDetailResponse,
  MeetingParticipantPreview,
  MeetingQueryInput,
  MeetingResponse,
  MeetingSearchResult,
  PaginatedMeetingsResponse,
  ParticipantResponse,
  MeetingViewerAccess,
  PaginatedDashboardMeetingsResponse,
  QuickStartMeetingInput,
  UpdateMeetingInput,
} from './meetings.types';
import { type MeetingViewerContext, MeetingAccessService } from './services/meeting-access.service';
import { MeetingSearchService } from './services/meeting-search.service';
import { ParticipantPreviewService } from './services/participant-preview.service';
import {
  buildParticipantSummary,
  findProfileByEmail,
  type AttendeeProfilesByMeetingReference,
} from './utils/participant-preview.util';
import type { RequestUser } from '../common';
import { AudioService } from '../audio/audio.service';
import { CaptureOwnershipService } from '../capture/ownership/ownership.service';
import { CAPTURE_HEARTBEAT_INTERVAL_MS } from '../database/schema/meeting-capture.contracts';
import { enqueueMeetingProcessingInTransaction } from '../inngest/meeting-processing-enqueue';

const ENDED_MEETING_STATUSES = new Set<MeetingStatus>(['TRANSCRIPT_READY', 'COMPLETED', 'FAILED']);
export const STUCK_PROCESSING_RECOVERY_AFTER_MS = 15_000;
const STUCK_PROCESSING_RECOVERY_BATCH = 25;

@Injectable()
export class MeetingsService {
  private readonly logger = new Logger(MeetingsService.name);

  constructor(
    // Capture now returns to Meetings through Calendar/WebSocket while this
    // service is being evaluated. Keep the global database token lazy too so
    // emitted constructor metadata cannot freeze it as undefined at bootstrap.
    @Inject(forwardRef(() => DrizzleService))
    private readonly drizzle: DrizzleService,
    @Inject(forwardRef(() => InngestService))
    private readonly inngest: InngestService,
    private readonly meetingAi: MeetingAiService,
    private readonly wsService: WebSocketService,
    private readonly accessService: MeetingAccessService,
    private readonly searchService: MeetingSearchService,
    private readonly participantPreviewService: ParticipantPreviewService,
    private readonly audioService: AudioService,
    private readonly captureOwnership: CaptureOwnershipService,
  ) {}

  async create(
    user: RequestUser,
    input: CreateMeetingInput,
    idempotencyKey?: string,
  ): Promise<MeetingResponse> {
    await this.assertNoUnmappedEnforcedDesktopStart(user, idempotencyKey);
    const { organizationId, id: userId } = user;
    if (input.externalId) {
      const existing = await this.findMeetingByExternalId(organizationId, input.externalId);
      if (existing) return this.mapCanonicalCreateResponse(user, existing);
    }
    try {
      const [meeting] = await this.drizzle.db
        .insert(meetings)
        .values({
          title: input.title,
          source: input.source,
          externalId: input.externalId,
          meetingUrl: input.meetingUrl,
          scheduledStart: input.scheduledStart,
          scheduledEnd: input.scheduledEnd,
          organizationId,
          createdBy: userId,
        })
        .returning();

      return this.mapToMeetingResponse({
        ...meeting,
        participantCount: 0,
        taskCount: 0,
        hasTranscription: false,
        viewerAccess: {
          kind: 'participant',
          sharedBy: null,
          canShare: true,
          canRegenerateSummary: true,
          canDelete: this.accessService.isAdminOrOwner(user.role),
        },
      });
    } catch (error) {
      if (input.externalId && this.isExternalMeetingIdConflict(error)) {
        const existing = await this.findMeetingByExternalId(organizationId, input.externalId);
        if (existing) return this.mapCanonicalCreateResponse(user, existing);
      }
      // Extract full error details - Drizzle wraps PostgreSQL errors
      const errorDetails: Record<string, unknown> = {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      };

      // Try to extract underlying PostgreSQL error from Drizzle wrapper
      let pgError: unknown = error;

      // Drizzle wraps errors - check for cause chain
      if (error && typeof error === 'object') {
        // Check for common error properties
        if ('cause' in error && error.cause) {
          pgError = error.cause;
          errorDetails.cause = error.cause;
        }
        if ('code' in error) {
          errorDetails.code = error.code;
        }
        if ('detail' in error) {
          errorDetails.detail = error.detail;
        }
        if ('constraint' in error) {
          errorDetails.constraint = error.constraint;
        }
        if ('table' in error) {
          errorDetails.table = error.table;
        }
        if ('column' in error) {
          errorDetails.column = error.column;
        }

        // Check nested error objects
        if ('error' in error && error.error) {
          pgError = error.error;
          errorDetails.nestedError = error.error;
        }
      }

      // Extract from nested error if found
      if (pgError && typeof pgError === 'object') {
        if ('code' in pgError) {
          errorDetails.pgCode = pgError.code;
        }
        if ('detail' in pgError) {
          errorDetails.pgDetail = pgError.detail;
        }
        if ('constraint' in pgError) {
          errorDetails.pgConstraint = pgError.constraint;
        }
        if ('message' in pgError && typeof pgError.message === 'string') {
          errorDetails.pgMessage = pgError.message;
        }
      }

      // Log full error details - including the raw error object
      this.logger.error(`Failed to create meeting: ${JSON.stringify(errorDetails, null, 2)}`);
      this.logger.error(
        `Raw error object: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
      );
      this.logger.error(`Error stack: ${error instanceof Error ? error.stack : 'No stack trace'}`);

      // Check for foreign key constraint violations
      const errorMessage =
        error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
      const errorString = JSON.stringify(errorDetails).toLowerCase();
      const pgCode = errorDetails.pgCode || errorDetails.code;
      const pgDetail = String(errorDetails.pgDetail || errorDetails.detail || '');
      const pgMessage = String(errorDetails.pgMessage || errorDetails.message || '').toLowerCase();

      // Check for PostgreSQL error code 23503 (foreign key violation)
      if (pgCode === '23503' || pgCode === 23503) {
        const detailStr = String(pgDetail).toLowerCase();
        if (detailStr.includes('organization_id') || pgMessage.includes('organization')) {
          throw new BadRequestException(`Organization ${organizationId} does not exist`);
        }
        if (
          detailStr.includes('created_by') ||
          detailStr.includes('user_id') ||
          pgMessage.includes('user')
        ) {
          throw new BadRequestException(`User ${userId} does not exist`);
        }
        // Generic foreign key violation
        throw new BadRequestException(
          `Foreign key constraint violation: ${pgDetail || 'Referenced record does not exist'}`,
        );
      }

      // Check error message strings for foreign key violations
      if (
        errorMessage.includes('foreign key') ||
        errorMessage.includes('violates foreign key constraint') ||
        errorString.includes('foreign key') ||
        errorString.includes('violates foreign key constraint') ||
        pgMessage.includes('foreign key')
      ) {
        if (
          errorMessage.includes('organization_id') ||
          errorString.includes('organization_id') ||
          pgMessage.includes('organization')
        ) {
          throw new BadRequestException(`Organization ${organizationId} does not exist`);
        }
        if (
          errorMessage.includes('created_by') ||
          errorMessage.includes('user_id') ||
          errorString.includes('created_by') ||
          errorString.includes('user_id') ||
          pgMessage.includes('user')
        ) {
          throw new BadRequestException(`User ${userId} does not exist`);
        }
      }

      throw error;
    }
  }

  private async findMeetingByExternalId(organizationId: string, externalId: string) {
    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(and(eq(meetings.organizationId, organizationId), eq(meetings.externalId, externalId)))
      .limit(1);
    return meeting ?? null;
  }

  private isExternalMeetingIdConflict(error: unknown): boolean {
    const candidates = [
      error,
      error && typeof error === 'object' && 'cause' in error ? error.cause : null,
      error && typeof error === 'object' && 'error' in error ? error.error : null,
    ];
    return candidates.some((candidate) => {
      if (!candidate || typeof candidate !== 'object') return false;
      const code = 'code' in candidate ? String(candidate.code) : '';
      const constraint = 'constraint' in candidate ? String(candidate.constraint) : '';
      return code === '23505' && constraint === 'meetings_organization_external_id_unique';
    });
  }

  private mapCanonicalCreateResponse(
    user: RequestUser,
    meeting: typeof meetings.$inferSelect,
  ): MeetingResponse {
    return this.mapToMeetingResponse({
      ...meeting,
      participantCount: 0,
      taskCount: 0,
      hasTranscription: false,
      viewerAccess: {
        kind: 'participant',
        sharedBy: null,
        canShare: true,
        canRegenerateSummary: true,
        canDelete: this.accessService.isAdminOrOwner(user.role),
      },
    });
  }

  /** Create + start a meeting in a single DB operation (for manual recordings) */
  async quickStart(
    user: RequestUser,
    input: QuickStartMeetingInput,
    idempotencyKey?: string,
  ): Promise<MeetingResponse> {
    const now = new Date();

    if (!input.ownership && user.captureProvenance?.surface === 'DESKTOP') {
      if (input.meetingUrl) {
        const requiresOwnership = await this.captureOwnership.requiresLocalOwnership({
          provenance: user.captureProvenance,
          occurrence: {
            organizationId: user.organizationId,
            meetingUrl: input.meetingUrl,
            scheduledAnchor: now,
            desiredMode: 'LOCAL_SYSTEM_AUDIO',
            decisionSource: 'SURFACE_DEFAULT',
            createdByUserId: user.id,
          },
          cohortKey: idempotencyKey?.trim() || user.captureProvenance.clientSessionId,
        });
        if (requiresOwnership) {
          throw new ForbiddenException('A current desktop capture ownership lease is required');
        }
      } else {
        await this.assertNoUnmappedEnforcedDesktopStart(user, idempotencyKey);
      }
    }

    if (input.ownership) {
      if (!user.captureProvenance || user.captureProvenance.surface !== 'DESKTOP') {
        throw new ForbiddenException(
          'Ownership-enforced local capture requires trusted DESKTOP provenance',
        );
      }
      if (!input.meetingUrl) {
        // The request schema rejects this; keep the service boundary fail-closed
        // for callers that bypass HTTP validation.
        throw new BadRequestException(
          'A direct meeting URL is required for ownership-enforced capture',
        );
      }
      const normalizedIdempotencyKey = idempotencyKey?.trim();
      if (!normalizedIdempotencyKey || normalizedIdempotencyKey.length > 200) {
        throw new BadRequestException(
          'Ownership-enforced local capture requires an Idempotency-Key up to 200 characters',
        );
      }
      const participants = this.prepareQuickStartParticipants(user, input);
      const matchedUsersByEmail = await this.findOrganizationUsersByEmail(
        user.organizationId,
        participants
          .map((participant) => participant.email)
          .filter((email): email is string => Boolean(email)),
      );
      const claimed = await this.captureOwnership.claimAndActivateLocal({
        provenance: user.captureProvenance,
        occurrence: {
          organizationId: user.organizationId,
          meetingUrl: input.meetingUrl,
          scheduledAnchor: input.ownership.scheduledAnchor,
          desiredMode: 'LOCAL_SYSTEM_AUDIO',
          decisionSource: 'SURFACE_DEFAULT',
          createdByUserId: user.id,
        },
        cohortKey: normalizedIdempotencyKey,
        expectedGeneration: input.ownership.expectedGeneration,
        leaseToken: input.ownership.leaseToken,
        localMeetingId: this.localQuickStartId({
          organizationId: user.organizationId,
          clientSessionId: user.captureProvenance.clientSessionId,
          meetingUrl: input.meetingUrl,
          scheduledAnchor: input.ownership.scheduledAnchor,
          idempotencyKey: normalizedIdempotencyKey,
        }),
        now,
        readReplay: async (tx) => {
          const localMeetingId = this.localQuickStartId({
            organizationId: user.organizationId,
            clientSessionId: user.captureProvenance!.clientSessionId,
            meetingUrl: input.meetingUrl!,
            scheduledAnchor: input.ownership!.scheduledAnchor,
            idempotencyKey: normalizedIdempotencyKey,
          });
          const [meeting] = await tx
            .select()
            .from(meetings)
            .where(
              and(
                eq(meetings.id, localMeetingId),
                eq(meetings.organizationId, user.organizationId),
              ),
            )
            .limit(1);
          if (!meeting) return null;
          if (
            meeting.title !== input.title ||
            meeting.source !== input.source ||
            meeting.externalId !== (input.externalId ?? input.calendarEventId) ||
            meeting.meetingUrl !== input.meetingUrl ||
            meeting.createdBy !== user.id
          ) {
            throw new Error('Local quick-start idempotency payload conflict');
          }
          const [{ participantCount }] = await tx
            .select({ participantCount: count() })
            .from(meetingParticipants)
            .where(eq(meetingParticipants.meetingId, meeting.id));
          if (participantCount !== participants.length) {
            throw new Error('Local quick-start idempotency payload conflict');
          }
          return { meeting, participantCount };
        },
        createLocalMeeting: async (tx, occurrenceId) => {
          const [meeting] = await tx
            .insert(meetings)
            .values({
              id: this.localQuickStartId({
                organizationId: user.organizationId,
                clientSessionId: user.captureProvenance!.clientSessionId,
                meetingUrl: input.meetingUrl!,
                scheduledAnchor: input.ownership!.scheduledAnchor,
                idempotencyKey: normalizedIdempotencyKey,
              }),
              title: input.title,
              source: input.source,
              externalId: input.externalId ?? input.calendarEventId,
              meetingUrl: input.meetingUrl,
              organizationId: user.organizationId,
              createdBy: user.id,
              status: 'IN_PROGRESS',
              actualStart: now,
              captureOccurrenceId: occurrenceId,
            })
            .returning();
          if (participants.length > 0) {
            await tx.insert(meetingParticipants).values(
              participants.map((participant) => {
                const normalizedEmail = participant.email?.trim().toLowerCase() ?? null;
                const matchedUserId = participant.isSelf
                  ? user.id
                  : normalizedEmail
                    ? (matchedUsersByEmail.get(normalizedEmail) ?? null)
                    : null;
                return {
                  meetingId: meeting.id,
                  displayName:
                    participant.displayName ??
                    (participant.isSelf
                      ? user.name?.trim() || user.email?.trim() || 'You'
                      : normalizedEmail || 'Participant'),
                  email: normalizedEmail,
                  matchedUserId,
                  matchConfidence: matchedUserId ? 1 : null,
                  joinedAt: now,
                };
              }),
            );
          }
          return {
            meetingId: meeting.id,
            value: { meeting, participantCount: participants.length },
          };
        },
      });
      if (claimed) {
        const meeting = claimed.value.meeting;
        this.wsService.emitMeetingStarted(meeting.id, {
          meetingId: meeting.id,
          title: meeting.title,
          startedAt: (meeting.actualStart ?? now).toISOString(),
        });
        return {
          ...this.mapToMeetingResponse({
            ...meeting,
            participantCount: claimed.value.participantCount,
            taskCount: 0,
            hasTranscription: false,
            viewerAccess: {
              kind: 'participant',
              sharedBy: null,
              canShare: true,
              canRegenerateSummary: true,
              canDelete: this.accessService.isAdminOrOwner(user.role),
            },
          }),
          ownership: {
            ownershipId: claimed.ownershipId,
            generation: claimed.generation,
            leaseExpiresAt: claimed.leaseExpiresAt,
            heartbeatIntervalMs: CAPTURE_HEARTBEAT_INTERVAL_MS,
          },
        };
      }
    }

    try {
      const [meeting] = await this.drizzle.db
        .insert(meetings)
        .values({
          title: input.title,
          source: input.source,
          externalId: input.externalId ?? input.calendarEventId,
          meetingUrl: input.meetingUrl,
          organizationId: user.organizationId,
          createdBy: user.id,
          status: 'IN_PROGRESS',
          actualStart: now,
        })
        .returning();

      const participants = this.prepareQuickStartParticipants(user, input);
      if (participants.length > 0) {
        const matchedUsersByEmail = await this.findOrganizationUsersByEmail(
          user.organizationId,
          participants
            .map((participant) => participant.email)
            .filter((email): email is string => Boolean(email)),
        );

        await this.drizzle.db.insert(meetingParticipants).values(
          participants.map((participant) => {
            const normalizedEmail = participant.email?.trim().toLowerCase() ?? null;
            const matchedUserId = participant.isSelf
              ? user.id
              : normalizedEmail
                ? (matchedUsersByEmail.get(normalizedEmail) ?? null)
                : null;

            return {
              meetingId: meeting.id,
              displayName:
                participant.displayName ??
                (participant.isSelf
                  ? user.name?.trim() || user.email?.trim() || 'You'
                  : normalizedEmail || 'Participant'),
              email: normalizedEmail,
              matchedUserId,
              matchConfidence: matchedUserId ? 1 : null,
              joinedAt: now,
            };
          }),
        );
      }

      this.wsService.emitMeetingStarted(meeting.id, {
        meetingId: meeting.id,
        title: meeting.title,
        startedAt: (meeting.actualStart ?? now).toISOString(),
      });

      return this.mapToMeetingResponse({
        ...meeting,
        participantCount: participants.length,
        taskCount: 0,
        hasTranscription: false,
        viewerAccess: {
          kind: 'participant',
          sharedBy: null,
          canShare: true,
          canRegenerateSummary: true,
          canDelete: this.accessService.isAdminOrOwner(user.role),
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      // Check for foreign key constraint violations
      const errorStr = message.toLowerCase();
      if (
        errorStr.includes('foreign key') ||
        errorStr.includes('violates') ||
        (error && typeof error === 'object' && 'code' in error && error.code === '23503')
      ) {
        if (errorStr.includes('organization')) {
          throw new BadRequestException(`Organization ${user.organizationId} does not exist`);
        }
        if (errorStr.includes('created_by') || errorStr.includes('user')) {
          throw new BadRequestException(`User ${user.id} does not exist`);
        }
        throw new BadRequestException('Referenced record does not exist');
      }

      throw error;
    }
  }

  private localQuickStartId(input: {
    organizationId: string;
    clientSessionId: string;
    meetingUrl: string;
    scheduledAnchor: Date;
    idempotencyKey: string;
  }): string {
    return createHash('sha256')
      .update(
        [
          'local-quick-start-v1',
          input.organizationId,
          input.clientSessionId,
          input.meetingUrl.trim(),
          input.scheduledAnchor.toISOString(),
          input.idempotencyKey,
        ].join('\u0000'),
      )
      .digest('hex');
  }

  async findAll(
    viewer: MeetingViewerContext,
    query: MeetingQueryInput,
  ): Promise<PaginatedMeetingsResponse> {
    const { page, limit, status } = query;
    const offset = (page - 1) * limit;

    const baseCondition = this.accessService.buildAccessibleMeetingWhere(viewer);
    const whereCondition = status ? and(baseCondition, eq(meetings.status, status)) : baseCondition;

    const [meetingsList, [{ total }]] = await Promise.all([
      this.drizzle.db
        .select()
        .from(meetings)
        .where(whereCondition)
        .offset(offset)
        .limit(limit)
        .orderBy(desc(meetings.createdAt)),
      this.drizzle.db.select({ total: count() }).from(meetings).where(whereCondition),
    ]);

    const meetingIds = meetingsList.map((m) => m.id);

    const [participantCounts, meetingsWithTranscription, listParticipants] =
      meetingIds.length > 0
        ? await Promise.all([
            this.drizzle.db
              .select({
                meetingId: meetingParticipants.meetingId,
                count: count(),
              })
              .from(meetingParticipants)
              .where(inArray(meetingParticipants.meetingId, meetingIds))
              .groupBy(meetingParticipants.meetingId),
            this.drizzle.db
              .selectDistinct({ meetingId: transcriptions.meetingId })
              .from(transcriptions)
              .where(inArray(transcriptions.meetingId, meetingIds)),
            this.drizzle.db
              .select({
                meetingId: meetingParticipants.meetingId,
                displayName: meetingParticipants.displayName,
                email: meetingParticipants.email,
                matchedUserId: meetingParticipants.matchedUserId,
                joinedAt: meetingParticipants.joinedAt,
                id: meetingParticipants.id,
              })
              .from(meetingParticipants)
              .where(inArray(meetingParticipants.meetingId, meetingIds)),
          ])
        : [[], [], []];

    const externalIds = Array.from(
      new Set(
        meetingsList.map((meeting) => meeting.externalId).filter((id): id is string => Boolean(id)),
      ),
    );

    const createdByUserIds = Array.from(
      new Set(
        meetingsList.map((meeting) => meeting.createdBy).filter((id): id is string => Boolean(id)),
      ),
    );

    let attendeeProfilesByEventId: AttendeeProfilesByMeetingReference = new Map();

    if (externalIds.length > 0 && createdByUserIds.length > 0) {
      attendeeProfilesByEventId = await this.participantPreviewService.loadAttendeeProfilesByEvent(
        externalIds,
        createdByUserIds,
      );
    }

    const participantCountMap = new Map(
      participantCounts.map((participant) => [participant.meetingId, participant.count]),
    );
    const transcriptionSet = new Set(
      meetingsWithTranscription.map((transcription) => transcription.meetingId),
    );

    const participantsByMeeting = new Map<
      string,
      Array<{
        displayName: string | null;
        email: string | null;
        matchedUserId: string | null;
        joinedAt: Date | null;
        id: string;
      }>
    >();
    for (const participant of listParticipants) {
      const current = participantsByMeeting.get(participant.meetingId) ?? [];
      current.push(participant);
      participantsByMeeting.set(participant.meetingId, current);
    }

    for (const [meetingId, participants] of participantsByMeeting.entries()) {
      participants.sort((a, b) => {
        const aTime = a.joinedAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
        const bTime = b.joinedAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
        if (aTime !== bTime) return aTime - bTime;
        return a.id.localeCompare(b.id);
      });
      participantsByMeeting.set(meetingId, participants);
    }

    const allListParticipants = listParticipants.map((participant) => ({
      displayName: participant.displayName,
      email: participant.email,
      matchedUserId: participant.matchedUserId,
    }));
    const participantIdentity =
      this.participantPreviewService.collectParticipantIdentity(allListParticipants);
    const orgUserAvatars = await this.participantPreviewService.findOrgUserAvatars(
      viewer.organizationId,
      participantIdentity.emails,
      participantIdentity.userIds,
    );

    const viewerAccessByMeeting = await this.accessService.getViewerAccessForMeetings(
      meetingIds,
      viewer,
    );

    const meetingsWithCounts = meetingsList.map((meeting) => {
      const participants = participantsByMeeting.get(meeting.id) ?? [];
      const attendeeProfiles = this.participantPreviewService.getAttendeeProfilesForMeeting(
        attendeeProfilesByEventId,
        meeting.createdBy,
        meeting.externalId,
      );
      const participantSummary = buildParticipantSummary({
        participants,
        attendeeProfiles,
        orgUserAvatars,
        participantRowCount: participantCountMap.get(meeting.id) ?? 0,
        previewLimit: 5,
      });

      return this.mapToMeetingResponse({
        ...meeting,
        participantCount: participantSummary.participantCount,
        taskCount: 0, // Task count comes from Task Service now
        hasTranscription: transcriptionSet.has(meeting.id),
        participantsPreview: participantSummary.participantsPreview,
        viewerAccess: viewerAccessByMeeting.get(meeting.id) ?? this.defaultViewerAccess(),
      });
    });

    return {
      meetings: meetingsWithCounts,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async findAllForDashboard(
    viewer: MeetingViewerContext,
    query: Pick<MeetingQueryInput, 'page' | 'limit' | 'status'>,
  ): Promise<PaginatedDashboardMeetingsResponse> {
    const { page, limit, status } = query;
    const offset = (page - 1) * limit;
    const baseCondition = this.accessService.buildAccessibleMeetingWhere(viewer);
    const whereCondition = status ? and(baseCondition, eq(meetings.status, status)) : baseCondition;

    const rows = await this.drizzle.db
      .select({
        id: meetings.id,
        title: meetings.title,
        status: meetings.status,
        mode: meetings.mode,
        scheduledStart: meetings.scheduledStart,
        actualStart: meetings.actualStart,
        actualEnd: meetings.actualEnd,
        participantCount: sql<number>`(
          select count(*)::integer
          from meeting_participants dashboard_participant
          where dashboard_participant.meeting_id = "meetings"."id"
        )`.mapWith(Number),
        taskCount: sql<number>`0::integer`.mapWith(Number),
        hasTranscription: sql<boolean>`exists (
          select 1
          from transcriptions dashboard_transcription
          where dashboard_transcription.meeting_id = "meetings"."id"
        )`,
        total: sql<number>`count(*) over ()`.mapWith(Number),
      })
      .from(meetings)
      .where(whereCondition)
      .offset(offset)
      .limit(limit)
      .orderBy(desc(meetings.createdAt));

    const total = rows[0]?.total ?? 0;

    return {
      meetings: rows.map(({ total: _total, ...meeting }) => meeting),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async findDashboardById(
    meetingId: string,
    viewer: MeetingViewerContext,
  ): Promise<DashboardMeetingDetailResponse> {
    const [meeting] = await this.drizzle.db
      .select({
        id: meetings.id,
        title: meetings.title,
        status: meetings.status,
        mode: meetings.mode,
        scheduledStart: meetings.scheduledStart,
        actualStart: meetings.actualStart,
        actualEnd: meetings.actualEnd,
        taskCount: sql<number>`0::integer`.mapWith(Number),
        hasTranscription: sql<boolean>`exists (
          select 1
          from transcriptions dashboard_transcription
          where dashboard_transcription.meeting_id = "meetings"."id"
        )`,
        participants: sql<string[]>`coalesce(
          array(
            select dashboard_participant.display_name
            from meeting_participants dashboard_participant
            where dashboard_participant.meeting_id = "meetings"."id"
            order by
              dashboard_participant.joined_at nulls last,
              dashboard_participant.id
          ),
          array[]::text[]
        )`,
        summaryRecord: sql<{
          brief: string | null;
          topics: DashboardMeetingDetailResponse['topics'];
        } | null>`(
          select jsonb_build_object(
            'brief', dashboard_summary.summary,
            'topics', coalesce(dashboard_summary.topics, '[]'::jsonb)
          )
          from meeting_summaries dashboard_summary
          inner join transcriptions dashboard_summary_transcription
            on dashboard_summary.transcription_id = dashboard_summary_transcription.id
          where dashboard_summary_transcription.meeting_id = "meetings"."id"
          order by dashboard_summary.created_at desc
          limit 1
        )`,
      })
      .from(meetings)
      .where(
        and(eq(meetings.id, meetingId), this.accessService.buildAccessibleMeetingWhere(viewer)),
      )
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    const { summaryRecord, ...meetingData } = meeting;

    return {
      ...meetingData,
      participantCount: meeting.participants.length,
      brief: summaryRecord?.brief ?? null,
      topics: summaryRecord?.topics ?? [],
    };
  }

  async findById(meetingId: string, viewer: MeetingViewerContext): Promise<MeetingDetailResponse> {
    const viewerAccess = await this.accessService.assertViewerCanAccessMeeting(meetingId, viewer);

    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (meeting.organizationId !== viewer.organizationId) {
      throw new ForbiddenException('Cannot access this meeting');
    }

    const [participants, [{ participantCount }], [transcription], [summaryRecord], [activeShare]] =
      await Promise.all([
        this.drizzle.db
          .select()
          .from(meetingParticipants)
          .where(eq(meetingParticipants.meetingId, meetingId)),
        this.drizzle.db
          .select({ participantCount: count() })
          .from(meetingParticipants)
          .where(eq(meetingParticipants.meetingId, meetingId)),
        this.drizzle.db
          .select({ id: transcriptions.id })
          .from(transcriptions)
          .where(eq(transcriptions.meetingId, meetingId))
          .limit(1),
        this.drizzle.db
          .select({
            summary: meetingSummaries.summary,
            topics: meetingSummaries.topics,
          })
          .from(meetingSummaries)
          .innerJoin(transcriptions, eq(meetingSummaries.transcriptionId, transcriptions.id))
          .where(eq(transcriptions.meetingId, meetingId))
          .limit(1),
        viewerAccess.canShare
          ? this.drizzle.db
              .select({ token: meetingShares.token })
              .from(meetingShares)
              .where(
                and(
                  eq(meetingShares.meetingId, meetingId),
                  eq(meetingShares.organizationId, meeting.organizationId),
                  isNull(meetingShares.revokedAt),
                  gt(meetingShares.expiresAt, new Date()),
                ),
              )
              .limit(1)
          : Promise.resolve([]),
      ]);

    let attendeeProfiles: MeetingParticipantPreview[] = [];
    if (meeting.externalId && meeting.createdBy) {
      this.logger.log(
        `[attendeeProfiles] meetingId=${meetingId} externalId=${meeting.externalId} createdBy=${meeting.createdBy}`,
      );
      const attendeeProfilesByEventId =
        await this.participantPreviewService.loadAttendeeProfilesByEvent(
          [meeting.externalId],
          [meeting.createdBy],
        );
      attendeeProfiles = this.participantPreviewService.getAttendeeProfilesForMeeting(
        attendeeProfilesByEventId,
        meeting.createdBy,
        meeting.externalId,
      );
      this.logger.log(`[attendeeProfiles] profiles loaded: ${attendeeProfiles.length}`);
    } else {
      this.logger.log(
        `[attendeeProfiles] meetingId=${meetingId} skipping — externalId=${meeting.externalId ?? 'NULL'} createdBy=${meeting.createdBy ?? 'NULL'}`,
      );
    }

    const participantIdentity = this.participantPreviewService.collectParticipantIdentity(
      participants.map((participant) => ({
        displayName: participant.displayName,
        email: participant.email,
        matchedUserId: participant.matchedUserId,
      })),
    );
    const orgUserAvatars = await this.participantPreviewService.findOrgUserAvatars(
      viewer.organizationId,
      participantIdentity.emails,
      participantIdentity.userIds,
    );

    const participantsWithAvatars = participants.map((participant) => {
      const matchedProfile = findProfileByEmail(attendeeProfiles, participant.email);
      const preview = this.participantPreviewService.buildParticipantsPreview({
        participants: [
          {
            displayName: participant.displayName,
            email: participant.email,
            matchedUserId: participant.matchedUserId,
          },
        ],
        attendeeProfiles: matchedProfile ? [matchedProfile] : [],
        orgUserAvatars,
        max: 1,
      })[0];

      return this.mapToParticipantResponse(participant, preview);
    });

    const participantSummary = buildParticipantSummary({
      participants: participants.map((participant) => ({
        displayName: participant.displayName,
        email: participant.email,
        matchedUserId: participant.matchedUserId,
      })),
      attendeeProfiles,
      orgUserAvatars,
      participantRowCount: participantCount,
      previewLimit: 5,
    });

    return {
      ...this.mapToMeetingResponse({
        ...meeting,
        participantCount: participantSummary.participantCount,
        taskCount: 0,
        hasTranscription: Boolean(transcription),
        participantsPreview: participantSummary.participantsPreview,
        viewerAccess,
      }),
      participants: participantsWithAvatars,
      brief: summaryRecord?.summary ?? null,
      topics: summaryRecord?.topics ?? [],
      // Surface only an active, manually created share. Legacy automatic
      // tokens stay off meeting reads.
      shareUrl:
        viewerAccess.canShare && activeShare?.token
          ? `${process.env.SHARE_BASE_URL ?? 'https://collabute.ai/share'}/${activeShare.token}`
          : null,
    };
  }

  async search(
    viewer: MeetingViewerContext,
    query: string,
    limit = 10,
  ): Promise<MeetingSearchResult[]> {
    const result = await this.searchService.search(viewer, query, limit);
    return result.meetings;
  }

  async update(
    meetingId: string,
    organizationId: string,
    input: UpdateMeetingInput,
  ): Promise<MeetingResponse> {
    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (meeting.organizationId !== organizationId) {
      throw new ForbiddenException('Cannot update this meeting');
    }
    const [updated] = await this.drizzle.db
      .update(meetings)
      .set({
        ...(input.title !== undefined && { title: input.title }),
      })
      .where(eq(meetings.id, meetingId))
      .returning();

    const [[{ participantCount }], [transcription]] = await Promise.all([
      this.drizzle.db
        .select({ participantCount: count() })
        .from(meetingParticipants)
        .where(eq(meetingParticipants.meetingId, meetingId)),
      this.drizzle.db
        .select({ id: transcriptions.id })
        .from(transcriptions)
        .where(eq(transcriptions.meetingId, meetingId))
        .limit(1),
    ]);

    return this.mapToMeetingResponse({
      ...updated,
      participantCount,
      taskCount: 0,
      hasTranscription: Boolean(transcription),
      viewerAccess: this.defaultViewerAccess(),
    });
  }

  async delete(meetingId: string, organizationId: string): Promise<void> {
    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (meeting.organizationId !== organizationId) {
      throw new ForbiddenException('Cannot delete this meeting');
    }
    if (meeting.captureOccurrenceId) {
      throw new ConflictException(
        'Ownership-backed meetings cannot be deleted through the generic lifecycle',
      );
    }

    await this.audioService.deleteChunks(meetingId, organizationId);
    await this.drizzle.db.transaction(async (tx) => {
      const transcriptionRows = await tx
        .select({ id: transcriptions.id })
        .from(transcriptions)
        .where(eq(transcriptions.meetingId, meetingId));
      const transcriptionIds = transcriptionRows.map(({ id }) => id);

      await tx.delete(meetingNotes).where(eq(meetingNotes.meetingId, meetingId));
      await tx
        .delete(meetingDetectedActions)
        .where(eq(meetingDetectedActions.meetingId, meetingId));
      await tx.delete(meetingSearchChunks).where(eq(meetingSearchChunks.meetingId, meetingId));
      await tx.delete(meetingConversations).where(eq(meetingConversations.meetingId, meetingId));
      await tx.delete(meetingParticipants).where(eq(meetingParticipants.meetingId, meetingId));

      if (transcriptionIds.length > 0) {
        await tx
          .delete(meetingSummaries)
          .where(inArray(meetingSummaries.transcriptionId, transcriptionIds));
        await tx
          .delete(transcriptionSegments)
          .where(inArray(transcriptionSegments.transcriptionId, transcriptionIds));
      }

      await tx.delete(transcriptions).where(eq(transcriptions.meetingId, meetingId));
      await tx.delete(meetings).where(eq(meetings.id, meetingId));
    });
  }

  async startMeeting(
    user: RequestUser,
    meetingId: string,
    idempotencyKey?: string,
  ): Promise<MeetingResponse> {
    const organizationId = user.organizationId;
    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (meeting.organizationId !== organizationId) {
      throw new ForbiddenException('Cannot start this meeting');
    }
    if (meeting.captureOccurrenceId) {
      throw new ConflictException(
        'Ownership-backed meetings must be started by the capture lifecycle',
      );
    }
    await this.assertNoUnmappedEnforcedDesktopStart(user, idempotencyKey);

    if (meeting.status !== 'SCHEDULED') {
      throw new BadRequestException('Meeting cannot be started');
    }

    const [updated] = await this.drizzle.db
      .update(meetings)
      .set({
        status: 'IN_PROGRESS',
        actualStart: new Date(),
      })
      .where(eq(meetings.id, meetingId))
      .returning();

    const [[{ participantCount }], [transcription]] = await Promise.all([
      this.drizzle.db
        .select({ participantCount: count() })
        .from(meetingParticipants)
        .where(eq(meetingParticipants.meetingId, meetingId)),
      this.drizzle.db
        .select({ id: transcriptions.id })
        .from(transcriptions)
        .where(eq(transcriptions.meetingId, meetingId))
        .limit(1),
    ]);

    // Emit meeting:started WebSocket event for real-time clients
    this.wsService.emitMeetingStarted(meetingId, {
      meetingId: updated.id,
      title: updated.title,
      startedAt: updated.actualStart!.toISOString(),
    });

    return this.mapToMeetingResponse({
      ...updated,
      participantCount,
      taskCount: 0,
      hasTranscription: Boolean(transcription),
      viewerAccess: this.defaultViewerAccess(),
    });
  }

  async endMeeting(
    meetingId: string,
    organizationId: string,
    options: { source?: 'api' | 'audio_end' } = {},
  ): Promise<MeetingResponse> {
    const meeting = await this.loadEndableMeeting(meetingId, organizationId, options);

    if (meeting.status !== 'IN_PROGRESS') {
      if (meeting.status === 'PROCESSING') {
        return this.buildMeetingResponse(meeting);
      }
      if (ENDED_MEETING_STATUSES.has(meeting.status)) {
        this.logger.log(
          `Meeting ${meetingId} is already ended with status ${meeting.status}; returning current state`,
        );
        return this.buildMeetingResponse(meeting);
      }

      throw new BadRequestException('Meeting is not in progress');
    }

    const source = options.source ?? 'api';
    this.logger.log(`Ending meeting ${meetingId} from ${source}, triggering processing`);
    const now = new Date();
    const updated = await this.drizzle.db.transaction(async (tx) => {
      const [transitioned] = await tx
        .update(meetings)
        .set({
          status: 'PROCESSING',
          actualEnd: now,
          activeProcessingGeneration: sql`${meetings.activeProcessingGeneration} + 1`,
        })
        .where(
          and(
            eq(meetings.id, meetingId),
            eq(meetings.organizationId, organizationId),
            eq(meetings.status, 'IN_PROGRESS'),
          ),
        )
        .returning();
      if (!transitioned) return null;
      await enqueueMeetingProcessingInTransaction(tx, {
        organizationId,
        meetingId,
        processingGeneration: transitioned.activeProcessingGeneration,
        reason: 'MEETING_ENDED',
        now,
      });
      return transitioned;
    });

    if (!updated) {
      const [current] = await this.drizzle.db
        .select()
        .from(meetings)
        .where(
          and(eq(meetings.id, meetingId), eq(meetings.organizationId, organizationId)),
        )
        .limit(1);

      if (current && ENDED_MEETING_STATUSES.has(current.status)) {
        this.logger.log(
          `Meeting ${meetingId} was ended concurrently with status ${current.status}; returning current state`,
        );
        return this.buildMeetingResponse(current);
      }

      if (current?.status === 'PROCESSING') {
        return this.buildMeetingResponse(current);
      }

      throw new BadRequestException('Meeting is not in progress');
    }

    await this.inngest.dispatchMeetingProcessing({
      meetingId,
      organizationId,
      processingGeneration: updated.activeProcessingGeneration,
    });

    return this.buildMeetingResponse(updated);
  }

  @Cron('* * * * *')
  async recoverStuckProcessingTick(): Promise<void> {
    try {
      const { recovered } = await this.recoverStuckProcessing();
      if (recovered > 0) {
        this.logger.log(`Recovered ${recovered} stuck PROCESSING meeting(s)`);
      }
    } catch (error) {
      this.logger.error('Stuck meeting processing recovery failed', error);
    }
  }

  async recoverStuckProcessing(now = new Date()): Promise<{ recovered: number }> {
    const cutoff = new Date(now.getTime() - STUCK_PROCESSING_RECOVERY_AFTER_MS);
    const stuck = await this.drizzle.db
      .select({
        id: meetings.id,
        organizationId: meetings.organizationId,
        activeProcessingGeneration: meetings.activeProcessingGeneration,
      })
      .from(meetings)
      .where(
        and(
          eq(meetings.status, 'PROCESSING'),
          isNotNull(meetings.actualEnd),
          lte(meetings.actualEnd, cutoff),
        ),
      )
      .limit(STUCK_PROCESSING_RECOVERY_BATCH);

    let recovered = 0;
    for (const meeting of stuck) {
      const updated = await this.drizzle.db.transaction(async (tx) => {
        const [transitioned] = await tx
          .update(meetings)
          .set({
            activeProcessingGeneration: sql`${meetings.activeProcessingGeneration} + 1`,
          })
          .where(
            and(
              eq(meetings.id, meeting.id),
              eq(meetings.organizationId, meeting.organizationId),
              eq(meetings.status, 'PROCESSING'),
              eq(meetings.activeProcessingGeneration, meeting.activeProcessingGeneration),
            ),
          )
          .returning();
        if (!transitioned) return null;
        await enqueueMeetingProcessingInTransaction(tx, {
          organizationId: transitioned.organizationId,
          meetingId: transitioned.id,
          processingGeneration: transitioned.activeProcessingGeneration,
          reason: 'RECOVERY',
          now,
        });
        return transitioned;
      });
      if (!updated) continue;
      await this.inngest.dispatchMeetingProcessing({
        meetingId: updated.id,
        organizationId: updated.organizationId,
        processingGeneration: updated.activeProcessingGeneration,
      });
      recovered += 1;
    }
    return { recovered };
  }

  async preflightEndMeeting(
    meetingId: string,
    organizationId: string,
    options: { source?: 'api' | 'audio_end' } = {},
  ): Promise<void> {
    await this.loadEndableMeeting(meetingId, organizationId, options);
  }

  private async loadEndableMeeting(
    meetingId: string,
    organizationId: string,
    options: { source?: 'api' | 'audio_end' },
  ): Promise<typeof meetings.$inferSelect> {
    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (meeting.organizationId !== organizationId) {
      throw new ForbiddenException('Cannot end this meeting');
    }
    if (meeting.captureOccurrenceId && options.source !== 'audio_end') {
      throw new ConflictException(
        'Ownership-backed meetings must end through the fenced audio-end lifecycle',
      );
    }
    if (
      meeting.status !== 'IN_PROGRESS' &&
      meeting.status !== 'PROCESSING' &&
      !ENDED_MEETING_STATUSES.has(meeting.status)
    ) {
      throw new BadRequestException('Meeting is not in progress');
    }
    return meeting;
  }

  private async assertNoUnmappedEnforcedDesktopStart(
    user: RequestUser,
    idempotencyKey?: string,
  ): Promise<void> {
    if (user.captureProvenance?.surface !== 'DESKTOP') return;
    const requiresOwnership =
      await this.captureOwnership.requiresLocalOwnershipForUnmappedDesktopStart({
        provenance: user.captureProvenance,
        cohortKey: idempotencyKey?.trim() || user.captureProvenance.clientSessionId,
      });
    if (requiresOwnership) {
      throw new ForbiddenException(
        'A normalized capture occurrence and current desktop ownership lease are required',
      );
    }
  }

  private async buildMeetingResponse(
    meeting: typeof meetings.$inferSelect,
  ): Promise<MeetingResponse> {
    const [[{ participantCount }], [transcription]] = await Promise.all([
      this.drizzle.db
        .select({ participantCount: count() })
        .from(meetingParticipants)
        .where(eq(meetingParticipants.meetingId, meeting.id)),
      this.drizzle.db
        .select({ id: transcriptions.id })
        .from(transcriptions)
        .where(eq(transcriptions.meetingId, meeting.id))
        .limit(1),
    ]);

    return this.mapToMeetingResponse({
      ...meeting,
      participantCount,
      taskCount: 0,
      hasTranscription: Boolean(transcription),
      viewerAccess: this.defaultViewerAccess(),
    });
  }

  async addParticipant(
    meetingId: string,
    organizationId: string,
    input: AddParticipantInput,
  ): Promise<ParticipantResponse> {
    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(eq(meetings.id, meetingId))
      .limit(1);

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (meeting.organizationId !== organizationId) {
      throw new ForbiddenException('Cannot add participant to this meeting');
    }

    const [participant] = await this.drizzle.db
      .insert(meetingParticipants)
      .values({
        displayName: input.displayName,
        email: input.email,
        meetingId,
        joinedAt: new Date(),
      })
      .returning();

    return this.mapToParticipantResponse(participant);
  }

  async regenerateSummary(
    meetingId: string,
    organizationId: string,
  ): Promise<{ success: boolean; summary: string }> {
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

    // Get transcription
    const [transcription] = await this.drizzle.db
      .select()
      .from(transcriptions)
      .where(eq(transcriptions.meetingId, meetingId))
      .limit(1);

    if (!transcription || !transcription.fullText) {
      throw new BadRequestException('No transcript available for this meeting');
    }

    if (!this.meetingAi.isAvailable()) {
      throw new BadRequestException('AI service not available');
    }

    this.logger.log(`Regenerating summary for meeting ${meetingId}`);

    // Generate new summary and title (pass current title as fallback), in the
    // language of the user who recorded the meeting
    const result = await this.meetingAi.processTranscript(
      transcription.fullText,
      meeting.title || undefined,
      meetingId,
      meeting.createdBy ?? undefined,
      organizationId,
    );

    const topicsForSummary = result.topics.map((topic) => ({
      id: topic.id,
      name: topic.name,
      description: topic.description,
    }));

    // Check if summary already exists
    const [existingSummary] = await this.drizzle.db
      .select()
      .from(meetingSummaries)
      .where(eq(meetingSummaries.transcriptionId, transcription.id))
      .limit(1);

    if (existingSummary) {
      // Update existing
      await this.drizzle.db
        .update(meetingSummaries)
        .set({
          summary: result.summary,
          cleanedText: result.cleanedText,
          aiModel: result.aiModel,
          topics: topicsForSummary,
          processedAt: new Date(),
        })
        .where(eq(meetingSummaries.id, existingSummary.id));
    } else {
      // Insert new
      await this.drizzle.db.insert(meetingSummaries).values({
        transcriptionId: transcription.id,
        summary: result.summary,
        cleanedText: result.cleanedText,
        aiModel: result.aiModel,
        topics: topicsForSummary,
        processedAt: new Date(),
      });
    }

    // Update meeting title with AI-generated title
    await this.drizzle.db
      .update(meetings)
      .set({ title: result.title })
      .where(eq(meetings.id, meetingId));

    try {
      await this.searchService.rebuildMeetingIndex({
        organizationId,
        meetingId,
        processingGeneration: meeting.activeProcessingGeneration,
        transcriptionId: transcription.id,
      });
    } catch (error) {
      this.logger.warn(`Failed to rebuild search index after summary regeneration: ${error}`);
    }

    this.logger.log(`Summary and title regenerated for meeting ${meetingId}`);

    return { success: true, summary: result.summary };
  }

  private mapToMeetingResponse(meeting: {
    id: string;
    title: string | null;
    source: MeetingSource;
    status: MeetingStatus;
    externalId: string | null;
    meetingUrl: string | null;
    scheduledStart: Date | null;
    scheduledEnd: Date | null;
    actualStart: Date | null;
    actualEnd: Date | null;
    createdAt: Date;
    mode?: 'STANDARD' | 'MEETING_ROOM' | null;
    participantCount?: number;
    taskCount?: number;
    hasTranscription?: boolean;
    participantsPreview?: MeetingParticipantPreview[];
    viewerAccess?: MeetingViewerAccess;
  }): MeetingResponse {
    return {
      id: meeting.id,
      title: meeting.title,
      source: meeting.source,
      status: meeting.status,
      externalId: meeting.externalId,
      meetingUrl: meeting.meetingUrl,
      scheduledStart: meeting.scheduledStart,
      scheduledEnd: meeting.scheduledEnd,
      actualStart: meeting.actualStart,
      actualEnd: meeting.actualEnd,
      createdAt: meeting.createdAt,
      participantCount: meeting.participantCount ?? 0,
      taskCount: meeting.taskCount ?? 0,
      hasTranscription: meeting.hasTranscription ?? false,
      mode: meeting.mode ?? 'STANDARD',
      participantsPreview: meeting.participantsPreview ?? [],
      viewerAccess: meeting.viewerAccess ?? this.defaultViewerAccess(),
    };
  }

  private defaultViewerAccess(): MeetingViewerAccess {
    return {
      kind: 'participant',
      sharedBy: null,
      canShare: true,
      canRegenerateSummary: true,
      canDelete: false,
    };
  }

  private prepareQuickStartParticipants(
    user: RequestUser,
    input: QuickStartMeetingInput,
  ): Array<{ displayName: string | null; email: string | null; isSelf: boolean }> {
    const normalized = new Map<
      string,
      { displayName: string | null; email: string | null; isSelf: boolean }
    >();

    const selfEmail = user.email?.trim().toLowerCase() ?? null;
    const selfName = user.name?.trim() || user.email?.trim() || 'You';

    if (selfEmail) {
      normalized.set(`email:${selfEmail}`, {
        displayName: selfName,
        email: selfEmail,
        isSelf: true,
      });
    } else {
      normalized.set('self', {
        displayName: selfName,
        email: null,
        isSelf: true,
      });
    }

    const explicitParticipants = input.participants ?? [];
    const calendarAttendeeDetails = input.calendarAttendeeDetails ?? [];
    const calendarAttendeeDetailsByEmail = new Map(
      calendarAttendeeDetails.map((attendee) => [attendee.email.trim().toLowerCase(), attendee]),
    );
    const calendarParticipants = (input.calendarAttendees ?? []).map((email) => ({
      email,
      displayName: calendarAttendeeDetailsByEmail.get(email.trim().toLowerCase())?.displayName,
      isSelf:
        calendarAttendeeDetailsByEmail.get(email.trim().toLowerCase())?.isSelf ??
        email.trim().toLowerCase() === selfEmail,
    }));

    for (const participant of [...explicitParticipants, ...calendarParticipants]) {
      const email = participant.email?.trim().toLowerCase() ?? null;
      const displayName = participant.displayName?.trim() || null;
      const isSelf = participant.isSelf || (Boolean(email) && email === selfEmail);
      const key = email
        ? `email:${email}`
        : `${isSelf ? 'self' : 'name'}:${displayName ?? 'participant'}`;

      const next = {
        displayName: displayName ?? (isSelf ? selfName : email),
        email,
        isSelf,
      };

      if (isSelf) {
        normalized.set(key, { ...next, displayName: next.displayName ?? selfName });
        continue;
      }

      if (!normalized.has(key)) {
        normalized.set(key, next);
      }
    }

    return Array.from(normalized.values()).slice(0, 10);
  }

  private async findOrganizationUsersByEmail(
    organizationId: string,
    emails: string[],
  ): Promise<Map<string, string>> {
    const normalizedEmails = Array.from(
      new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean)),
    );

    if (normalizedEmails.length === 0) {
      return new Map();
    }

    const rows = await this.drizzle.db
      .select({
        email: users.email,
        userId: users.id,
      })
      .from(members)
      .innerJoin(users, eq(members.userId, users.id))
      .where(
        and(eq(members.organizationId, organizationId), inArray(users.email, normalizedEmails)),
      );

    return new Map(rows.map((row) => [row.email.trim().toLowerCase(), row.userId]));
  }

  private mapToParticipantResponse(
    participant: {
      id: string;
      displayName: string;
      email: string | null;
      matchedUserId: string | null;
      matchConfidence: number | null;
      joinedAt: Date | null;
      leftAt: Date | null;
    },
    preview?: MeetingParticipantPreview,
  ): ParticipantResponse {
    return {
      id: participant.id,
      displayName: participant.displayName,
      email: participant.email,
      matchedUserId: participant.matchedUserId,
      matchConfidence: participant.matchConfidence,
      joinedAt: participant.joinedAt,
      leftAt: participant.leftAt,
      avatarUrl: preview?.avatarUrl ?? null,
      avatarSource: preview?.avatarSource ?? (preview?.avatarUrl ? 'google' : 'fallback'),
    };
  }
}
