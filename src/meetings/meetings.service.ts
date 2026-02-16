import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  forwardRef,
} from '@nestjs/common';
import { and, count, desc, eq, ilike, inArray } from 'drizzle-orm';
import {
  DrizzleService,
  meetingParticipants,
  meetings,
  meetingSummaries,
  transcriptions,
  type MeetingSource,
  type MeetingStatus,
} from '../database';
import { InngestService } from '../inngest';
import { MeetingAiService } from '../ai';
import { WebSocketService } from '../websocket/websocket.service';
import type {
  AddParticipantInput,
  CreateMeetingInput,
  MeetingDetailResponse,
  MeetingQueryInput,
  MeetingResponse,
  PaginatedMeetingsResponse,
  ParticipantResponse,
  QuickStartMeetingInput,
  UpdateMeetingInput,
} from './meetings.types';

@Injectable()
export class MeetingsService {
  private readonly logger = new Logger(MeetingsService.name);

  constructor(
    private readonly drizzle: DrizzleService,
    @Inject(forwardRef(() => InngestService))
    private readonly inngest: InngestService,
    private readonly meetingAi: MeetingAiService,
    private readonly wsService: WebSocketService,
  ) {}

  async create(
    organizationId: string,
    userId: string,
    input: CreateMeetingInput,
  ): Promise<MeetingResponse> {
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
      });
    } catch (error) {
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
      this.logger.error(
        `Failed to create meeting: ${JSON.stringify(errorDetails, null, 2)}`,
      );
      this.logger.error(
        `Raw error object: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
      );
      this.logger.error(
        `Error stack: ${error instanceof Error ? error.stack : 'No stack trace'}`,
      );

      // Check for foreign key constraint violations
      const errorMessage =
        error instanceof Error
          ? error.message.toLowerCase()
          : String(error).toLowerCase();
      const errorString = JSON.stringify(errorDetails).toLowerCase();
      const pgCode = errorDetails.pgCode || errorDetails.code;
      const pgDetail = String(
        errorDetails.pgDetail || errorDetails.detail || '',
      );
      const pgMessage = String(
        errorDetails.pgMessage || errorDetails.message || '',
      ).toLowerCase();

      // Check for PostgreSQL error code 23503 (foreign key violation)
      if (pgCode === '23503' || pgCode === 23503) {
        const detailStr = String(pgDetail).toLowerCase();
        if (
          detailStr.includes('organization_id') ||
          pgMessage.includes('organization')
        ) {
          throw new BadRequestException(
            `Organization ${organizationId} does not exist`,
          );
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
          throw new BadRequestException(
            `Organization ${organizationId} does not exist`,
          );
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

  /** Create + start a meeting in a single DB operation (for manual recordings) */
  async quickStart(
    organizationId: string,
    userId: string,
    input: QuickStartMeetingInput,
  ): Promise<MeetingResponse> {
    const now = new Date();

    try {
      const [meeting] = await this.drizzle.db
        .insert(meetings)
        .values({
          title: input.title,
          source: input.source,
          organizationId,
          createdBy: userId,
          status: 'IN_PROGRESS',
          actualStart: now,
        })
        .returning();

      this.wsService.emitMeetingStarted(meeting.id, {
        meetingId: meeting.id,
        title: meeting.title,
        startedAt: (meeting.actualStart ?? now).toISOString(),
      });

      return this.mapToMeetingResponse({
        ...meeting,
        participantCount: 0,
        taskCount: 0,
        hasTranscription: false,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);

      // Check for foreign key constraint violations
      const errorStr = message.toLowerCase();
      if (
        errorStr.includes('foreign key') ||
        errorStr.includes('violates') ||
        (error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === '23503')
      ) {
        if (errorStr.includes('organization')) {
          throw new BadRequestException(
            `Organization ${organizationId} does not exist`,
          );
        }
        if (errorStr.includes('created_by') || errorStr.includes('user')) {
          throw new BadRequestException(`User ${userId} does not exist`);
        }
        throw new BadRequestException('Referenced record does not exist');
      }

      throw error;
    }
  }

  async findAll(
    organizationId: string,
    query: MeetingQueryInput,
  ): Promise<PaginatedMeetingsResponse> {
    const { page, limit, status } = query;
    const offset = (page - 1) * limit;

    const baseCondition = eq(meetings.organizationId, organizationId);
    const whereCondition = status
      ? and(baseCondition, eq(meetings.status, status))
      : baseCondition;

    const [meetingsList, [{ total }]] = await Promise.all([
      this.drizzle.db
        .select()
        .from(meetings)
        .where(whereCondition)
        .offset(offset)
        .limit(limit)
        .orderBy(desc(meetings.createdAt)),
      this.drizzle.db
        .select({ total: count() })
        .from(meetings)
        .where(whereCondition),
    ]);

    const meetingIds = meetingsList.map((m) => m.id);

    const [participantCounts, meetingsWithTranscription] =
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
          ])
        : [[], []];

    const participantCountMap = new Map(
      participantCounts.map((p) => [p.meetingId, p.count]),
    );
    const transcriptionSet = new Set(
      meetingsWithTranscription.map((t) => t.meetingId),
    );

    const meetingsWithCounts = meetingsList.map((meeting) =>
      this.mapToMeetingResponse({
        ...meeting,
        participantCount: participantCountMap.get(meeting.id) ?? 0,
        taskCount: 0, // Task count comes from Task Service now
        hasTranscription: transcriptionSet.has(meeting.id),
      }),
    );

    return {
      meetings: meetingsWithCounts,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async findById(
    meetingId: string,
    organizationId: string,
  ): Promise<MeetingDetailResponse> {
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

    const [
      participants,
      [{ participantCount }],
      [transcription],
      [summaryRecord],
    ] = await Promise.all([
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
        .innerJoin(
          transcriptions,
          eq(meetingSummaries.transcriptionId, transcriptions.id),
        )
        .where(eq(transcriptions.meetingId, meetingId))
        .limit(1),
    ]);

    return {
      ...this.mapToMeetingResponse({
        ...meeting,
        participantCount,
        taskCount: 0,
        hasTranscription: Boolean(transcription),
      }),
      participants: participants.map((p) => this.mapToParticipantResponse(p)),
      brief: summaryRecord?.summary ?? null,
      topics: summaryRecord?.topics ?? [],
    };
  }

  /**
   * Search meetings by title
   */
  async search(
    organizationId: string,
    query: string,
    limit = 10,
  ): Promise<
    Array<{
      id: string;
      title: string | null;
      startTime: Date | null;
      createdAt: Date;
      participants: { id: string; name: string | null; email: string | null }[];
    }>
  > {
    const searchPattern = `%${query}%`;

    const results = await this.drizzle.db
      .select({
        id: meetings.id,
        title: meetings.title,
        startTime: meetings.scheduledStart,
        createdAt: meetings.createdAt,
      })
      .from(meetings)
      .where(
        and(
          eq(meetings.organizationId, organizationId),
          ilike(meetings.title, searchPattern),
        ),
      )
      .orderBy(desc(meetings.createdAt))
      .limit(limit);

    if (results.length === 0) {
      return [];
    }

    const meetingIds = results.map((m) => m.id);
    const participantsList = await this.drizzle.db
      .select({
        meetingId: meetingParticipants.meetingId,
        id: meetingParticipants.id,
        name: meetingParticipants.displayName,
        email: meetingParticipants.email,
      })
      .from(meetingParticipants)
      .where(inArray(meetingParticipants.meetingId, meetingIds));

    const participantsByMeeting = new Map<
      string,
      { id: string; name: string | null; email: string | null }[]
    >();
    for (const p of participantsList) {
      const list = participantsByMeeting.get(p.meetingId) ?? [];
      list.push({ id: p.id, name: p.name, email: p.email });
      participantsByMeeting.set(p.meetingId, list);
    }

    return results.map((m) => ({
      ...m,
      participants: participantsByMeeting.get(m.id) ?? [],
    }));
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
        ...(input.status !== undefined && { status: input.status }),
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

    await this.drizzle.db.delete(meetings).where(eq(meetings.id, meetingId));
  }

  async startMeeting(
    meetingId: string,
    organizationId: string,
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
      throw new ForbiddenException('Cannot start this meeting');
    }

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
    });
  }

  async endMeeting(
    meetingId: string,
    organizationId: string,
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
      throw new ForbiddenException('Cannot end this meeting');
    }

    if (meeting.status !== 'IN_PROGRESS') {
      throw new BadRequestException('Meeting is not in progress');
    }

    this.logger.log(`Ending meeting ${meetingId}, triggering processing`);
    const [updated] = await this.drizzle.db
      .update(meetings)
      .set({
        status: 'PROCESSING',
        actualEnd: new Date(),
      })
      .where(eq(meetings.id, meetingId))
      .returning();

    await this.inngest.triggerMeetingProcessing({
      meetingId,
      organizationId,
    });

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

    // Generate new summary and title (pass current title as fallback)
    const result = await this.meetingAi.processTranscript(
      transcription.fullText,
      meeting.title || undefined,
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
          embedding: result.embedding.length > 0 ? result.embedding : null,
          aiModel: result.aiModel,
          embeddingModel:
            result.embedding.length > 0 ? result.embeddingModel : null,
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
        embedding: result.embedding.length > 0 ? result.embedding : null,
        aiModel: result.aiModel,
        embeddingModel:
          result.embedding.length > 0 ? result.embeddingModel : null,
        topics: topicsForSummary,
        processedAt: new Date(),
      });
    }

    // Update meeting title with AI-generated title
    await this.drizzle.db
      .update(meetings)
      .set({ title: result.title })
      .where(eq(meetings.id, meetingId));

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
    participantCount?: number;
    taskCount?: number;
    hasTranscription?: boolean;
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
    };
  }

  private mapToParticipantResponse(participant: {
    id: string;
    displayName: string;
    email: string | null;
    matchedUserId: string | null;
    matchConfidence: number | null;
    joinedAt: Date | null;
    leftAt: Date | null;
  }): ParticipantResponse {
    return {
      id: participant.id,
      displayName: participant.displayName,
      email: participant.email,
      matchedUserId: participant.matchedUserId,
      matchConfidence: participant.matchConfidence,
      joinedAt: participant.joinedAt,
      leftAt: participant.leftAt,
    };
  }
}
