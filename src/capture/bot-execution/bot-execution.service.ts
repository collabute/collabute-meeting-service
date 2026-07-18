import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { CaptureOwnershipService } from '../ownership/ownership.service';
import type { TrustedCaptureProvenance } from '../ownership/ownership.types';
import type { BotExecutionIntent } from './bot-execution.types';
import { BotExecutionRepository, type BotExecutionReservation } from './bot-execution.repository';

export const CAPTURE_BOT_EXECUTION_CONFIG = Symbol('CAPTURE_BOT_EXECUTION_CONFIG');

export interface CaptureBotExecutionConfig {
  enabled: boolean;
}

/**
 * Internal reservation seam for an already-created capture session. Neither
 * the HTTP payload nor desktop IPC selects a mode; signed provenance plus
 * persisted preference/control policy make that decision.
 */
@Injectable()
export class BotExecutionReservationService {
  constructor(
    private readonly repository: BotExecutionRepository,
    private readonly ownership: CaptureOwnershipService,
    @Inject(CAPTURE_BOT_EXECUTION_CONFIG) private readonly config: CaptureBotExecutionConfig,
  ) {}

  async reserve(input: {
    provenance: TrustedCaptureProvenance;
    sessionId: string;
    intent: BotExecutionIntent;
    now?: Date;
  }): Promise<BotExecutionReservation> {
    if (!this.config.enabled) throw new Error('BOT execution rollout is disabled');
    const now = input.now ?? new Date();
    const provenance = await this.ownership.assertTrustedProvenance(input.provenance, now);
    const context = await this.repository.loadReservationContext(
      provenance.organizationId,
      input.sessionId,
    );
    const decision = await this.ownership.resolveDecision({
      provenance,
      cohortKey: provenance.clientSessionId,
      allowOptedInDesktopBot:
        input.intent.action === 'MANUAL_CREATE' && context.policyMode === 'ALL_ELIGIBLE',
      occurrence: {
        organizationId: provenance.organizationId,
        meetingUrl: context.meetingUrl,
        scheduledAnchor: context.scheduledAnchor,
        desiredMode: 'BOT',
        decisionSource: 'SURFACE_DEFAULT',
        createdByUserId: provenance.userId,
      },
    });
    if (
      decision.mode !== 'BOT' ||
      !decision.occurrenceId ||
      (context.occurrenceId !== null && decision.occurrenceId !== context.occurrenceId)
    ) {
      throw new Error('BOT execution is not selected by trusted policy');
    }
    return this.repository.reserve({
      provenance,
      sessionId: input.sessionId,
      occurrenceId: decision.occurrenceId,
      decision,
      intent: input.intent,
      now,
    });
  }

  async reserveCalendar(input: {
    organizationId: string;
    userId: string;
    sessionId: string;
    calendarEventId: string;
    materialChangeVersion: number;
    now?: Date;
  }): Promise<BotExecutionReservation> {
    if (!this.config.enabled) throw new Error('BOT execution rollout is disabled');
    const now = input.now ?? new Date();
    const provenance: TrustedCaptureProvenance = {
      trusted: true,
      organizationId: input.organizationId,
      userId: input.userId,
      membershipId: `automation:${input.userId}`,
      clientSessionId: `calendar:${input.sessionId}`,
      provenanceVersion: 1,
      provenanceExpiresAt: new Date(now.getTime() + 60_000),
      surface: 'AUTOMATION',
      installationIdSha256: null,
      requestId: null,
    };
    const context = await this.repository.loadReservationContext(
      input.organizationId,
      input.sessionId,
    );
    const decision = await this.ownership.resolveDecision({
      provenance,
      cohortKey: `calendar:${input.organizationId}:${input.userId}:${input.calendarEventId}`,
      occurrence: {
        organizationId: input.organizationId,
        meetingUrl: context.meetingUrl,
        scheduledAnchor: context.scheduledAnchor,
        calendarEventId: input.calendarEventId,
        desiredMode: 'BOT',
        decisionSource: 'ORGANIZATION_POLICY',
        createdByUserId: input.userId,
      },
    });
    if (decision.mode !== 'BOT' || !decision.occurrenceId || !decision.providerAllowed) {
      throw new Error('Calendar automation is not selected by trusted policy');
    }
    const idempotencyKey = createHash('sha256')
      .update(
        [
          input.organizationId,
          input.userId,
          input.sessionId,
          input.calendarEventId,
          String(input.materialChangeVersion),
        ].join(':'),
      )
      .digest('hex');
    return this.repository.reserve({
      provenance,
      sessionId: input.sessionId,
      occurrenceId: decision.occurrenceId,
      decision,
      intent: { action: 'CALENDAR_AUTOMATION', idempotencyKey },
      calendarAutomation: { calendarEventId: input.calendarEventId },
      now,
    });
  }
}
