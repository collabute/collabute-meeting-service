import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { eq, and, desc, notInArray } from 'drizzle-orm';
import { DrizzleService } from '../../database/drizzle.service';
import { meetingDetectedActions } from '../../database/schema/meeting-detected-actions';
import { toWireDetectedAction } from '../lib/detected-action.mapper';
import type { DetectedAction, MeetingActionsResponse } from '../lib/detected-action.types';

@Injectable()
export class MeetingActionsService {
  constructor(private readonly drizzle: DrizzleService) {}

  async list(meetingId: string, organizationId: string): Promise<MeetingActionsResponse> {
    const rows = await this.drizzle.db
      .select()
      .from(meetingDetectedActions)
      .where(
        and(
          eq(meetingDetectedActions.meetingId, meetingId),
          eq(meetingDetectedActions.organizationId, organizationId),
        ),
      )
      .orderBy(desc(meetingDetectedActions.createdAt));
    return {
      meetingId,
      actions: rows.map(toWireDetectedAction),
      detectedAt: rows[0]?.createdAt.toISOString() ?? null,
      model: rows[0]?.aiModel ?? null,
    };
  }

  async setStatus(
    meetingId: string,
    actionId: string,
    organizationId: string,
    status: 'DISMISSED' | 'PENDING',
  ): Promise<DetectedAction> {
    const [row] = await this.drizzle.db
      .update(meetingDetectedActions)
      .set({ status })
      .where(
        and(
          eq(meetingDetectedActions.id, actionId),
          eq(meetingDetectedActions.meetingId, meetingId),
          eq(meetingDetectedActions.organizationId, organizationId),
          // Review states only: an action that ran (or is running) stays put.
          notInArray(meetingDetectedActions.status, ['EXECUTED', 'DISPATCHING']),
        ),
      )
      .returning();
    if (row) return toWireDetectedAction(row);

    const [existing] = await this.drizzle.db
      .select({ status: meetingDetectedActions.status })
      .from(meetingDetectedActions)
      .where(
        and(
          eq(meetingDetectedActions.id, actionId),
          eq(meetingDetectedActions.meetingId, meetingId),
          eq(meetingDetectedActions.organizationId, organizationId),
        ),
      );
    if (!existing) throw new NotFoundException('Action not found');
    throw new ConflictException(
      existing.status === 'EXECUTED' ? 'This action has already run' : 'This action is running',
    );
  }
}
