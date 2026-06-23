import { Injectable } from '@nestjs/common';
import { eq, and, desc } from 'drizzle-orm';
import { DrizzleService } from '../../database/drizzle.service';
import { meetingDetectedActions } from '../../database/schema/meeting-detected-actions';
import { toWireDetectedAction } from '../lib/detected-action.mapper';
import type { MeetingActionsResponse } from '../lib/detected-action.types';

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
      detectedAt: rows.at(-1)?.createdAt.toISOString() ?? null,
      model: rows[0]?.aiModel ?? null,
    };
  }
}
