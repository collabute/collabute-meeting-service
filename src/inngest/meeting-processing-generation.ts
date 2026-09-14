import { and, eq } from 'drizzle-orm';
import { DrizzleService, meetings } from '../database';

export interface MeetingProcessingGenerationFence {
  organizationId: string;
  meetingId: string;
  processingGeneration: number;
}

export class SupersededMeetingProcessingError extends Error {
  constructor() {
    super('Meeting processing generation was superseded');
    this.name = 'SupersededMeetingProcessingError';
  }
}

export function isSupersededMeetingProcessingError(error: unknown): boolean {
  return (
    error instanceof SupersededMeetingProcessingError ||
    (typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      error.name === 'SupersededMeetingProcessingError')
  );
}

export function normalizeProcessingGeneration(processingGeneration: number | undefined): number {
  if (processingGeneration === undefined) return 0;
  if (!Number.isSafeInteger(processingGeneration) || processingGeneration < 0) {
    throw new Error('Meeting processing generation is invalid');
  }
  return processingGeneration;
}

export async function isActiveMeetingProcessingGeneration(
  drizzle: DrizzleService,
  input: Omit<MeetingProcessingGenerationFence, 'processingGeneration'> & {
    processingGeneration?: number;
    expectedStatus?: 'PROCESSING' | 'TRANSCRIPT_READY' | 'COMPLETED';
  },
): Promise<boolean> {
  const generation = normalizeProcessingGeneration(input.processingGeneration);
  const [meeting] = await drizzle.db
    .select({ id: meetings.id })
    .from(meetings)
    .where(
      and(
        eq(meetings.id, input.meetingId),
        eq(meetings.organizationId, input.organizationId),
        eq(meetings.activeProcessingGeneration, generation),
        ...(input.expectedStatus ? [eq(meetings.status, input.expectedStatus)] : []),
      ),
    )
    .limit(1);
  return Boolean(meeting);
}

export async function assertActiveMeetingProcessingGeneration(
  drizzle: DrizzleService,
  input: Omit<MeetingProcessingGenerationFence, 'processingGeneration'> & {
    processingGeneration?: number;
    expectedStatus?: 'PROCESSING' | 'TRANSCRIPT_READY' | 'COMPLETED';
  },
): Promise<void> {
  if (!(await isActiveMeetingProcessingGeneration(drizzle, input))) {
    throw new SupersededMeetingProcessingError();
  }
}

export async function shouldRetrySupersededMeetingProcessing(
  drizzle: DrizzleService,
  input: MeetingProcessingGenerationFence,
): Promise<boolean> {
  return isActiveMeetingProcessingGeneration(drizzle, input);
}
