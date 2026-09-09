import { and, eq } from 'drizzle-orm';
import { DrizzleService, meetings, meetingSummaries, transcriptions } from '../database';

async function lockActiveTranscriptReadyMeeting(
  tx: Parameters<Parameters<DrizzleService['db']['transaction']>[0]>[0],
  input: {
    organizationId: string;
    meetingId: string;
    processingGeneration: number;
    transcriptionId: string;
  },
): Promise<boolean> {
  const [meeting] = await tx
    .select({ id: meetings.id })
    .from(meetings)
    .where(
      and(
        eq(meetings.id, input.meetingId),
        eq(meetings.organizationId, input.organizationId),
        eq(meetings.activeProcessingGeneration, input.processingGeneration),
        eq(meetings.status, 'TRANSCRIPT_READY'),
      ),
    )
    .limit(1)
    .for('update');
  if (!meeting) return false;
  const [transcription] = await tx
    .select({ id: transcriptions.id })
    .from(transcriptions)
    .where(
      and(
        eq(transcriptions.id, input.transcriptionId),
        eq(transcriptions.organizationId, input.organizationId),
        eq(transcriptions.meetingId, input.meetingId),
      ),
    )
    .limit(1);
  return Boolean(transcription);
}

export async function persistMeetingBriefForGeneration(
  drizzle: DrizzleService,
  input: {
    organizationId: string;
    meetingId: string;
    processingGeneration: number;
    transcriptionId: string;
    title: string;
    summary: string;
    aiModel: string;
    now: Date;
  },
): Promise<boolean> {
  return drizzle.db.transaction(async (tx) => {
    if (!(await lockActiveTranscriptReadyMeeting(tx, input))) return false;
    await tx
      .insert(meetingSummaries)
      .values({
        transcriptionId: input.transcriptionId,
        summary: input.summary,
        cleanedText: '',
        aiModel: input.aiModel,
        topics: [],
        processedAt: input.now,
      })
      .onConflictDoUpdate({
        target: meetingSummaries.transcriptionId,
        set: {
          summary: input.summary,
          aiModel: input.aiModel,
          processedAt: input.now,
          updatedAt: input.now,
        },
      });
    const updated = await tx
      .update(meetings)
      .set({ title: input.title })
      .where(
        and(
          eq(meetings.id, input.meetingId),
          eq(meetings.organizationId, input.organizationId),
          eq(meetings.activeProcessingGeneration, input.processingGeneration),
          eq(meetings.status, 'TRANSCRIPT_READY'),
        ),
      )
      .returning({ id: meetings.id });
    return updated.length === 1;
  });
}

export async function persistMeetingEnrichmentForGeneration(
  drizzle: DrizzleService,
  input: {
    organizationId: string;
    meetingId: string;
    processingGeneration: number;
    transcriptionId: string;
    cleanedText: string;
    topics: Array<{ id: string; name: string; description: string }>;
  },
): Promise<boolean> {
  return drizzle.db.transaction(async (tx) => {
    if (!(await lockActiveTranscriptReadyMeeting(tx, input))) return false;
    await tx
      .update(meetingSummaries)
      .set({
        cleanedText: input.cleanedText,
        topics: input.topics,
      })
      .where(eq(meetingSummaries.transcriptionId, input.transcriptionId));
    return true;
  });
}
