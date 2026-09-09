import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import {
  DrizzleService,
  meetingProcessingOutbox,
  type MeetingProcessingOutbox,
  type MeetingProcessingReason,
} from '../database';
import { createId } from '../database/schema/utils';

export async function enqueueMeetingProcessingInTransaction(
  tx: Pick<DrizzleService['db'], 'insert'>,
  input: {
    organizationId: string;
    meetingId: string;
    processingGeneration: number;
    reason: MeetingProcessingReason;
    captureSessionId?: string;
    transcriptRevisionId?: string;
    now: Date;
  },
): Promise<void> {
  await tx
    .insert(meetingProcessingOutbox)
    .values({
      id: createId(),
      organizationId: input.organizationId,
      meetingId: input.meetingId,
      processingGeneration: input.processingGeneration,
      reason: input.reason,
      captureSessionId: input.captureSessionId,
      transcriptRevisionId: input.transcriptRevisionId,
      status: 'PENDING',
      nextRunAt: input.now,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .onConflictDoNothing({
      target: [
        meetingProcessingOutbox.organizationId,
        meetingProcessingOutbox.meetingId,
        meetingProcessingOutbox.processingGeneration,
      ],
    });
}

export function isMeetingProcessingDeliveryHandedOff(
  status: MeetingProcessingOutbox['status'] | undefined,
): boolean {
  return status === 'LEASED' || status === 'COMPLETED';
}

@Injectable()
export class MeetingProcessingOutboxAcknowledger {
  constructor(private readonly drizzle: DrizzleService) {}

  async acknowledgeDeliveredGeneration(
    input: {
      organizationId: string;
      meetingId: string;
      processingGeneration: number;
    },
    now: Date,
  ): Promise<boolean> {
    const updated = await this.drizzle.db
      .update(meetingProcessingOutbox)
      .set({
        status: 'COMPLETED',
        nextRunAt: null,
        completedAt: now,
        lastErrorCode: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(meetingProcessingOutbox.organizationId, input.organizationId),
          eq(meetingProcessingOutbox.meetingId, input.meetingId),
          eq(meetingProcessingOutbox.processingGeneration, input.processingGeneration),
          eq(meetingProcessingOutbox.status, 'PENDING'),
        ),
      )
      .returning({ id: meetingProcessingOutbox.id });
    if (updated.length === 1) return true;

    const [existing] = await this.drizzle.db
      .select({ status: meetingProcessingOutbox.status })
      .from(meetingProcessingOutbox)
      .where(
        and(
          eq(meetingProcessingOutbox.organizationId, input.organizationId),
          eq(meetingProcessingOutbox.meetingId, input.meetingId),
          eq(meetingProcessingOutbox.processingGeneration, input.processingGeneration),
        ),
      )
      .limit(1);
    return isMeetingProcessingDeliveryHandedOff(existing?.status);
  }
}
