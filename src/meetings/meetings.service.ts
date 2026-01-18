import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  forwardRef,
} from '@nestjs/common';
import { and, count, desc, eq, inArray } from 'drizzle-orm';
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
import type {
  AddParticipantInput,
  CreateMeetingInput,
  MeetingDetailResponse,
  MeetingQueryInput,
  MeetingResponse,
  PaginatedMeetingsResponse,
  ParticipantResponse,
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
  ) {}

  async create(
    organizationId: string,
    userId: string,
    input: CreateMeetingInput,
  ): Promise<MeetingResponse> {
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

    const [participants, [{ participantCount }], [transcription], [summary]] =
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
          .select({ summary: meetingSummaries.summary })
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
      brief: summary?.summary ?? null,
    };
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
          embeddingModel: result.embedding.length > 0 ? result.embeddingModel : null,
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
        embeddingModel: result.embedding.length > 0 ? result.embeddingModel : null,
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
