import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import {
  DrizzleService,
  meetingParticipants,
  meetingSearchChunks,
  meetingSummaries,
  meetings,
  transcriptionSegments,
  transcriptions,
  type MeetingSearchChunkSource,
} from '../../database';
import { MeetingAiService } from '../../ai';
import type {
  MeetingResponse,
  MeetingSearchMetadata,
  MeetingSearchResponse,
  MeetingSearchResult,
  MeetingViewerAccess,
} from '../meetings.types';
import { type MeetingViewerContext, MeetingAccessService } from './meeting-access.service';
import { ParticipantPreviewService } from './participant-preview.service';
import { buildParticipantSummary } from '../utils/participant-preview.util';

interface SearchChunkInput {
  source: MeetingSearchChunkSource;
  text: string;
  transcriptionId?: string | null;
  startTime?: number | null;
  endTime?: number | null;
  speakerLabel?: string | null;
  primarySegmentId?: string | null;
  segmentIds?: string[] | null;
}

export interface MeetingSearchGenerationFence {
  organizationId: string;
  meetingId: string;
  processingGeneration: number;
  transcriptionId: string;
}

export type MeetingSearchRebuildResult = 'REBUILT' | 'SUPERSEDED' | 'INPUT_CHANGED';

interface SearchRow extends Record<string, unknown> {
  id: string;
  title: string | null;
  source: MeetingResponse['source'];
  status: MeetingResponse['status'];
  external_id: string | null;
  meeting_url: string | null;
  scheduled_start: Date | string | null;
  scheduled_end: Date | string | null;
  actual_start: Date | string | null;
  actual_end: Date | string | null;
  created_at: Date | string;
  mode: 'STANDARD' | 'MEETING_ROOM';
  participant_count: number | string;
  has_transcription: boolean;
  chunk_text: string;
  chunk_source: MeetingSearchMetadata['matchType'];
  start_time: number | null;
  end_time: number | null;
  speaker_label: string | null;
  primary_segment_id: string | null;
  segment_ids: string[] | null;
  final_score: number | string;
}

@Injectable()
export class MeetingSearchService {
  private readonly logger = new Logger(MeetingSearchService.name);
  private readonly embeddingModel = 'text-embedding-3-large';

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly meetingAi: MeetingAiService,
    private readonly accessService: MeetingAccessService,
    private readonly participantPreviewService: ParticipantPreviewService,
  ) {}

  async search(
    viewer: MeetingViewerContext,
    query: string,
    limit = 20,
  ): Promise<MeetingSearchResponse> {
    const normalizedQuery = query.trim();
    const safeLimit = Math.min(Math.max(limit, 1), 50);
    if (!normalizedQuery) {
      return { query: normalizedQuery, meetings: [], total: 0 };
    }

    let queryEmbedding: number[] = [];
    if (this.meetingAi.isAvailable()) {
      queryEmbedding = await this.meetingAi.generateSearchEmbedding(normalizedQuery);
    }

    try {
      const rows = await this.runHybridSearch({
        viewer,
        query: normalizedQuery,
        embedding: queryEmbedding,
        limit: safeLimit,
      });

      if (rows.length === 0) {
        return { query: normalizedQuery, meetings: [], total: 0 };
      }

      const meetings = await this.mapRowsToSearchResults(rows, viewer);
      const enrichedMeetings = await this.enrichSearchResultsWithExtractedItems(meetings);
      return { query: normalizedQuery, meetings: enrichedMeetings, total: enrichedMeetings.length };
    } catch (error) {
      this.logger.warn(`Hybrid meeting search failed, falling back to title search: ${error}`);
      const meetings = await this.fallbackTitleSearch(viewer, normalizedQuery, safeLimit);
      return { query: normalizedQuery, meetings, total: meetings.length };
    }
  }

  async rebuildMeetingIndex(
    fence: MeetingSearchGenerationFence,
  ): Promise<MeetingSearchRebuildResult> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await this.rebuildMeetingIndexOnce(fence);
      if (result !== 'INPUT_CHANGED') return result;
    }
    return 'INPUT_CHANGED';
  }

  private async rebuildMeetingIndexOnce(
    fence: MeetingSearchGenerationFence,
  ): Promise<MeetingSearchRebuildResult> {
    const [meeting] = await this.drizzle.db
      .select()
      .from(meetings)
      .where(
        and(
          eq(meetings.id, fence.meetingId),
          eq(meetings.organizationId, fence.organizationId),
        ),
      )
      .limit(1);

    if (!meeting) return 'SUPERSEDED';

    const [transcription] = await this.drizzle.db
      .select()
      .from(transcriptions)
      .where(
        and(
          eq(transcriptions.id, fence.transcriptionId),
          eq(transcriptions.meetingId, fence.meetingId),
          eq(transcriptions.organizationId, fence.organizationId),
        ),
      )
      .limit(1);
    if (!transcription) return 'SUPERSEDED';

    const [summary] = await this.drizzle.db
      .select()
      .from(meetingSummaries)
      .where(eq(meetingSummaries.transcriptionId, transcription.id))
      .limit(1);

    const segments = await this.drizzle.db
      .select({
        id: transcriptionSegments.id,
        text: transcriptionSegments.text,
        startTime: transcriptionSegments.startTime,
        endTime: transcriptionSegments.endTime,
        speakerLabel: transcriptionSegments.speakerLabel,
      })
      .from(transcriptionSegments)
      .where(eq(transcriptionSegments.transcriptionId, transcription.id))
      .orderBy(transcriptionSegments.startTime, transcriptionSegments.id);

    const chunks = this.buildChunks({
      title: meeting.title,
      transcriptionId: transcription?.id ?? null,
      summary: summary?.summary ?? null,
      topics: summary?.topics ?? null,
      segments,
      fullText: transcription?.fullText ?? null,
    });
    const inputFingerprint = this.searchInputFingerprint({
      title: meeting.title,
      fullText: transcription.fullText,
      summary: summary?.summary ?? null,
      topics: summary?.topics ?? null,
      segments,
    });

    const indexedChunks: Array<typeof meetingSearchChunks.$inferInsert> = [];
    for (const chunk of chunks) {
      const embedding = this.meetingAi.isAvailable()
        ? await this.meetingAi.generateSearchEmbedding(chunk.text)
        : [];
      indexedChunks.push({
        meetingId: fence.meetingId,
        organizationId: fence.organizationId,
        transcriptionId: chunk.transcriptionId ?? null,
        source: chunk.source,
        text: chunk.text,
        embedding: embedding.length > 0 ? embedding : null,
        embeddingModel: embedding.length > 0 ? this.embeddingModel : null,
        startTime: chunk.startTime ?? null,
        endTime: chunk.endTime ?? null,
        speakerLabel: chunk.speakerLabel ?? null,
        primarySegmentId: chunk.primarySegmentId ?? null,
        segmentIds: chunk.segmentIds ?? null,
      });
    }

    return this.drizzle.db.transaction(async (tx) => {
      const [activeMeeting] = await tx
        .select({ id: meetings.id, title: meetings.title })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, fence.meetingId),
            eq(meetings.organizationId, fence.organizationId),
            eq(meetings.activeProcessingGeneration, fence.processingGeneration),
            or(eq(meetings.status, 'TRANSCRIPT_READY'), eq(meetings.status, 'COMPLETED')),
          ),
        )
        .limit(1)
        .for('update');
      if (!activeMeeting) return 'SUPERSEDED';
      const [currentTranscription] = await tx
        .select({ id: transcriptions.id, fullText: transcriptions.fullText })
        .from(transcriptions)
        .where(
          and(
            eq(transcriptions.id, fence.transcriptionId),
            eq(transcriptions.meetingId, fence.meetingId),
            eq(transcriptions.organizationId, fence.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (!currentTranscription) return 'SUPERSEDED';
      const [currentSummary] = await tx
        .select({
          summary: meetingSummaries.summary,
          topics: meetingSummaries.topics,
        })
        .from(meetingSummaries)
        .where(eq(meetingSummaries.transcriptionId, currentTranscription.id))
        .limit(1)
        .for('update');
      const currentSegments = await tx
        .select({
          id: transcriptionSegments.id,
          text: transcriptionSegments.text,
          startTime: transcriptionSegments.startTime,
          endTime: transcriptionSegments.endTime,
          speakerLabel: transcriptionSegments.speakerLabel,
        })
        .from(transcriptionSegments)
        .where(eq(transcriptionSegments.transcriptionId, currentTranscription.id))
        .orderBy(transcriptionSegments.startTime, transcriptionSegments.id)
        .for('update');
      const currentFingerprint = this.searchInputFingerprint({
        title: activeMeeting.title,
        fullText: currentTranscription.fullText,
        summary: currentSummary?.summary ?? null,
        topics: currentSummary?.topics ?? null,
        segments: currentSegments,
      });
      if (currentFingerprint !== inputFingerprint) return 'INPUT_CHANGED';

      await tx
        .delete(meetingSearchChunks)
        .where(
          and(
            eq(meetingSearchChunks.organizationId, fence.organizationId),
            eq(meetingSearchChunks.meetingId, fence.meetingId),
          ),
        );
      if (indexedChunks.length > 0) {
        await tx.insert(meetingSearchChunks).values(indexedChunks);
      }
      return 'REBUILT';
    });
  }

  private async runHybridSearch(input: {
    viewer: MeetingViewerContext;
    query: string;
    embedding: number[];
    limit: number;
  }): Promise<SearchRow[]> {
    const { viewer, query, embedding, limit } = input;
    const queryPattern = `%${query}%`;
    const hasEmbedding = embedding.length === 1536;
    const embeddingLiteral = hasEmbedding ? `[${embedding.join(',')}]` : null;
    const semanticScore = hasEmbedding
      ? sql<number>`(1 - (msc.embedding <=> ${embeddingLiteral}::vector))`
      : sql<number>`0::double precision`;
    const semanticFilter = hasEmbedding
      ? sql<boolean>`(msc.embedding is not null and (1 - (msc.embedding <=> ${embeddingLiteral}::vector)) >= 0.65)`
      : sql<boolean>`false`;

    const result = await this.drizzle.db.execute<SearchRow>(sql`
      with candidates as (
        select
          meetings.id,
          meetings.title,
          meetings.source,
          meetings.status,
          meetings.external_id,
          meetings.meeting_url,
          meetings.scheduled_start,
          meetings.scheduled_end,
          meetings.actual_start,
          meetings.actual_end,
          meetings.created_at,
          meetings.mode,
          (
            select count(*)
            from meeting_participants mp_count
            where mp_count.meeting_id = meetings.id
          ) as participant_count,
          exists (
            select 1
            from transcriptions t_exists
            where t_exists.meeting_id = meetings.id
          ) as has_transcription,
          msc.text as chunk_text,
          case
            when meetings.title ilike ${queryPattern} then 'title'
            when ${semanticScore} >= 0.65
              and ${semanticScore} > ts_rank_cd(msc.search_vector, plainto_tsquery('english', ${query}))
              then 'semantic'
            when msc.source = 'transcript' then 'transcript'
            when msc.source in ('summary', 'topic') then 'summary'
            else msc.source
          end as chunk_source,
          msc.start_time,
          msc.end_time,
          msc.speaker_label,
          msc.primary_segment_id,
          msc.segment_ids,
          ts_rank_cd(msc.search_vector, plainto_tsquery('english', ${query})) as lexical_score,
          ${semanticScore} as semantic_score,
          case
            when meetings.title ilike ${queryPattern} then 0.28
            when msc.source = 'title' then 0.24
            when msc.source = 'summary' then 0.16
            when msc.source = 'topic' then 0.12
            else 0
          end as source_boost
        from meeting_search_chunks msc
        inner join meetings on meetings.id = msc.meeting_id
        where ${this.accessService.buildAccessibleMeetingWhere(viewer)}
          and (
            meetings.title ilike ${queryPattern}
            or msc.search_vector @@ plainto_tsquery('english', ${query})
            or ${semanticFilter}
          )
      ),
      ranked as (
        select
          *,
          ((lexical_score * 0.55) + (semantic_score * 0.45) + source_boost) as final_score,
          row_number() over (
            partition by id
            order by ((lexical_score * 0.55) + (semantic_score * 0.45) + source_boost) desc
          ) as row_number
        from candidates
      )
      select *
      from ranked
      where row_number = 1
      order by final_score desc, created_at desc
      limit ${limit}
    `);

    return this.extractRows<SearchRow>(result);
  }

  private async fallbackTitleSearch(
    viewer: MeetingViewerContext,
    query: string,
    limit: number,
  ): Promise<MeetingSearchResult[]> {
    const queryPattern = `%${query}%`;
    const rows = await this.drizzle.db
      .select({
        id: meetings.id,
        title: meetings.title,
        source: meetings.source,
        status: meetings.status,
        externalId: meetings.externalId,
        meetingUrl: meetings.meetingUrl,
        scheduledStart: meetings.scheduledStart,
        scheduledEnd: meetings.scheduledEnd,
        actualStart: meetings.actualStart,
        actualEnd: meetings.actualEnd,
        createdAt: meetings.createdAt,
        mode: meetings.mode,
      })
      .from(meetings)
      .where(
        and(
          this.accessService.buildAccessibleMeetingWhere(viewer),
          sql`${meetings.title} ilike ${queryPattern}`,
        ),
      )
      .orderBy(desc(meetings.createdAt))
      .limit(limit);

    const mappedRows: SearchRow[] = rows.map((row) => ({
      id: row.id,
      title: row.title,
      source: row.source,
      status: row.status,
      external_id: row.externalId,
      meeting_url: row.meetingUrl,
      scheduled_start: row.scheduledStart,
      scheduled_end: row.scheduledEnd,
      actual_start: row.actualStart,
      actual_end: row.actualEnd,
      created_at: row.createdAt,
      mode: row.mode,
      participant_count: 0,
      has_transcription: false,
      chunk_text: row.title ?? 'Untitled Meeting',
      chunk_source: 'title',
      start_time: null,
      end_time: null,
      speaker_label: null,
      primary_segment_id: null,
      segment_ids: null,
      final_score: 1,
    }));

    const searchResults = await this.mapRowsToSearchResults(mappedRows, viewer);
    return this.enrichSearchResultsWithExtractedItems(searchResults);
  }

  private async mapRowsToSearchResults(
    rows: SearchRow[],
    viewer: MeetingViewerContext,
  ): Promise<MeetingSearchResult[]> {
    const meetingIds = rows.map((row) => row.id);
    const viewerAccessByMeeting = await this.accessService.getViewerAccessForMeetings(
      meetingIds,
      viewer,
    );

    const [participantRows, transcriptionRows, meetingMetadataRows] =
      meetingIds.length > 0
        ? await Promise.all([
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
            this.drizzle.db
              .selectDistinct({ meetingId: transcriptions.meetingId })
              .from(transcriptions)
              .where(inArray(transcriptions.meetingId, meetingIds)),
            this.drizzle.db
              .select({
                id: meetings.id,
                externalId: meetings.externalId,
                createdBy: meetings.createdBy,
              })
              .from(meetings)
              .where(inArray(meetings.id, meetingIds)),
          ])
        : [[], [], []];

    const participantCountMap = new Map<string, number>();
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
    for (const participant of participantRows) {
      participantCountMap.set(
        participant.meetingId,
        (participantCountMap.get(participant.meetingId) ?? 0) + 1,
      );
      const current = participantsByMeeting.get(participant.meetingId) ?? [];
      current.push(participant);
      participantsByMeeting.set(participant.meetingId, current);
    }

    const transcriptionSet = new Set(transcriptionRows.map((row) => row.meetingId));

    const externalIds = Array.from(
      new Set(
        meetingMetadataRows.map((row) => row.externalId).filter((id): id is string => Boolean(id)),
      ),
    );
    const createdByUserIds = Array.from(
      new Set(
        meetingMetadataRows.map((row) => row.createdBy).filter((id): id is string => Boolean(id)),
      ),
    );
    const attendeeProfilesByEventId =
      await this.participantPreviewService.loadAttendeeProfilesByEvent(
        externalIds,
        createdByUserIds,
      );

    const meetingMetadataById = new Map(meetingMetadataRows.map((row) => [row.id, row]));

    const allSearchParticipants = participantRows.map((participant) => ({
      displayName: participant.displayName,
      email: participant.email,
      matchedUserId: participant.matchedUserId,
    }));
    const participantIdentity =
      this.participantPreviewService.collectParticipantIdentity(allSearchParticipants);
    const orgUserAvatars = await this.participantPreviewService.findOrgUserAvatars(
      viewer.organizationId,
      participantIdentity.emails,
      participantIdentity.userIds,
    );

    return rows.map((row) => {
      const participants = participantsByMeeting.get(row.id) ?? [];
      const meetingMetadata = meetingMetadataById.get(row.id);
      const attendeeProfiles = this.participantPreviewService.getAttendeeProfilesForMeeting(
        attendeeProfilesByEventId,
        meetingMetadata?.createdBy ?? null,
        meetingMetadata?.externalId ?? null,
      );
      const participantSummary = buildParticipantSummary({
        participants,
        attendeeProfiles,
        orgUserAvatars,
        participantRowCount: participantCountMap.get(row.id) ?? Number(row.participant_count ?? 0),
        previewLimit: 5,
      });

      return {
        id: row.id,
        title: row.title,
        source: row.source,
        status: row.status,
        externalId: row.external_id,
        meetingUrl: row.meeting_url,
        scheduledStart: this.asDate(row.scheduled_start),
        scheduledEnd: this.asDate(row.scheduled_end),
        actualStart: this.asDate(row.actual_start),
        actualEnd: this.asDate(row.actual_end),
        createdAt: this.asDate(row.created_at) ?? new Date(),
        participantCount: participantSummary.participantCount,
        taskCount: 0,
        hasTranscription: transcriptionSet.has(row.id) || Boolean(row.has_transcription),
        mode: row.mode ?? 'STANDARD',
        participantsPreview: participantSummary.participantsPreview,
        viewerAccess: viewerAccessByMeeting.get(row.id) ?? this.defaultViewerAccess(),
        search: {
          snippet: this.buildSnippet(row.chunk_text),
          matchType: row.chunk_source,
          score: Number(row.final_score ?? 0),
          startTime: row.start_time,
          endTime: row.end_time,
          speakerLabel: row.speaker_label,
          primarySegmentId: row.primary_segment_id,
          segmentIds: row.segment_ids,
        },
      };
    });
  }

  private buildChunks(input: {
    title: string | null;
    transcriptionId: string | null;
    summary: string | null;
    topics: unknown;
    segments: Array<{
      id: string;
      text: string;
      startTime: number;
      endTime: number;
      speakerLabel: string | null;
    }>;
    fullText: string | null;
  }): SearchChunkInput[] {
    const chunks: SearchChunkInput[] = [];
    this.addChunk(chunks, { source: 'title', text: input.title ?? '' });
    this.addChunk(chunks, {
      source: 'summary',
      text: input.summary ?? '',
      transcriptionId: input.transcriptionId,
    });

    if (Array.isArray(input.topics)) {
      for (const topic of input.topics) {
        if (!topic || typeof topic !== 'object') continue;
        const maybeTopic = topic as { name?: unknown; description?: unknown };
        this.addChunk(chunks, {
          source: 'topic',
          text: [maybeTopic.name, maybeTopic.description]
            .filter((value): value is string => typeof value === 'string')
            .join('. '),
          transcriptionId: input.transcriptionId,
        });
      }
    }

    if (input.segments.length > 0) {
      for (const chunk of this.chunkSegments(input.segments)) {
        this.addChunk(chunks, { ...chunk, transcriptionId: input.transcriptionId });
      }
    } else {
      for (const text of this.chunkText(input.fullText ?? '')) {
        this.addChunk(chunks, {
          source: 'transcript',
          text,
          transcriptionId: input.transcriptionId,
        });
      }
    }

    return chunks;
  }

  private chunkSegments(
    segments: Array<{
      id: string;
      text: string;
      startTime: number;
      endTime: number;
      speakerLabel: string | null;
    }>,
  ): SearchChunkInput[] {
    const chunks: SearchChunkInput[] = [];
    let current: typeof segments = [];
    let wordCount = 0;

    const flush = () => {
      if (current.length === 0) return;
      chunks.push({
        source: 'transcript',
        text: current.map((segment) => segment.text).join(' '),
        startTime: current[0]?.startTime ?? null,
        endTime: current.at(-1)?.endTime ?? null,
        speakerLabel: current[0]?.speakerLabel ?? null,
        primarySegmentId: current[0]?.id ?? null,
        segmentIds: current.map((segment) => segment.id),
      });
      current = [];
      wordCount = 0;
    };

    for (const segment of segments) {
      const segmentWordCount = this.countWords(segment.text);
      if (current.length > 0 && wordCount + segmentWordCount > 420) flush();
      current.push(segment);
      wordCount += segmentWordCount;
      if (wordCount >= 320) flush();
    }
    flush();

    return chunks;
  }

  private chunkText(text: string): string[] {
    const words = text.split(/\s+/).filter(Boolean);
    const chunks: string[] = [];
    for (let index = 0; index < words.length; index += 380) {
      chunks.push(words.slice(index, index + 420).join(' '));
    }
    return chunks;
  }

  private addChunk(chunks: SearchChunkInput[], chunk: SearchChunkInput): void {
    const normalizedText = chunk.text.replace(/\s+/g, ' ').trim();
    if (!normalizedText) return;
    chunks.push({ ...chunk, text: normalizedText.slice(0, 6000) });
  }

  private countWords(text: string): number {
    return text.split(/\s+/).filter(Boolean).length;
  }

  private searchInputFingerprint(input: {
    title: string | null;
    fullText: string;
    summary: string | null;
    topics: unknown;
    segments: Array<{
      id: string;
      text: string;
      startTime: number;
      endTime: number;
      speakerLabel: string | null;
    }>;
  }): string {
    return createHash('sha256').update(JSON.stringify(input)).digest('hex');
  }

  private buildSnippet(text: string): string {
    const normalized = text.replace(/\s+/g, ' ').trim();
    if (normalized.length <= 220) return normalized;
    return `${normalized.slice(0, 217).trim()}...`;
  }

  private async enrichSearchResultsWithExtractedItems(
    meetings: MeetingSearchResult[],
  ): Promise<MeetingSearchResult[]> {
    return Promise.all(
      meetings.map(async (meeting) => {
        const { search } = meeting;
        if (
          search.startTime == null ||
          search.matchType === 'title' ||
          search.matchType === 'summary'
        ) {
          return meeting;
        }

        const matchStart = search.startTime;
        const matchEnd = search.endTime ?? search.startTime;
        const actionMatch = await this.findNearestActionCitation(meeting.id, matchStart, matchEnd);

        if (!actionMatch) {
          return meeting;
        }

        return {
          ...meeting,
          search: {
            ...search,
            extractedItemType: 'action',
            extractedItemId: actionMatch.id,
            highlightText: actionMatch.highlightText,
          },
        };
      }),
    );
  }

  private async findNearestActionCitation(
    meetingId: string,
    matchStart: number,
    matchEnd: number,
  ): Promise<{ id: string; highlightText: string } | null> {
    interface ActionCitationRow extends Record<string, unknown> {
      id: string;
      title: string;
      source_context: string | null;
    }

    const result = await this.drizzle.db.execute<ActionCitationRow>(sql`
      select id, title, source_context
      from task_suggestions
      where source_meeting_id = ${meetingId}
        and source_start_time is not null
        and source_start_time >= ${matchStart - 30}
        and source_start_time <= ${matchEnd + 30}
      order by abs(source_start_time - ${matchStart}) asc
      limit 1
    `);

    const row = this.extractRows<ActionCitationRow>(result)[0];
    if (!row) return null;

    return {
      id: row.id,
      highlightText: row.source_context?.trim() || row.title,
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

  private asDate(value: Date | string | null): Date | null {
    if (!value) return null;
    return value instanceof Date ? value : new Date(value);
  }

  private extractRows<T>(result: unknown): T[] {
    if (Array.isArray(result)) return result as T[];
    if (result && typeof result === 'object' && 'rows' in result) {
      return (result as { rows: T[] }).rows;
    }
    return [];
  }
}
