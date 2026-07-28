import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { and, desc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import {
  DrizzleService,
  meetingCaptureBotAuthorities,
  meetingCaptureCommands,
  meetingCaptureConsentReceipts,
  meetingCaptureDisclosures,
  meetingCaptureOccurrences,
  meetingCaptureOwnerships,
  meetingCapturePolicies,
  meetingCaptureSessions,
  calendarEvents,
  meetings,
} from '../../database';
import {
  assertCaptureBotExecutionCommandFence,
  assertCaptureCommandPayloadHasNoSecrets,
  captureCommandFingerprint,
  reserveCaptureCommandActor,
  type CaptureCommandStatus,
} from '../../database/schema';
import { createId } from '../../database/schema/utils';
import { isCaptureConsentPolicyCurrent } from '../api/capture-consent-policy';
import { CaptureOwnershipRepository } from '../ownership/ownership.repository';
import type {
  CaptureOwnershipDecision,
  TrustedCaptureProvenance,
} from '../ownership/ownership.types';
import { CaptureBotAuthoritySealer } from './bot-authority-keyring';
import {
  deriveBotExecutionIdempotencyKey,
  normalizeBotExecutionIntent,
} from './bot-execution.intent';
import { BotExecutionConsentError, type BotExecutionIntent } from './bot-execution.types';

export interface BotExecutionReservation {
  commandId: string;
  authorityId: string;
  ownershipId: string;
  occurrenceId: string;
  generation: number;
  status: CaptureCommandStatus;
  replayed: boolean;
}

@Injectable()
export class BotExecutionRepository {
  constructor(
    private readonly drizzle: DrizzleService,
    private readonly ownership: CaptureOwnershipRepository,
    private readonly authorities: CaptureBotAuthoritySealer,
  ) {}

  async loadReservationContext(organizationId: string, sessionId: string) {
    const [row] = await this.drizzle.db
      .select({
        meetingUrl: meetingCaptureSessions.meetingUrl,
        scheduledJoinAt: meetingCaptureSessions.scheduledJoinAt,
        occurrenceId: meetingCaptureSessions.occurrenceId,
        policyMode: meetingCaptureSessions.policyModeSnapshot,
      })
      .from(meetingCaptureSessions)
      .where(
        and(
          eq(meetingCaptureSessions.id, sessionId),
          eq(meetingCaptureSessions.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (!row?.scheduledJoinAt) throw new Error('BOT execution session is stale');
    return {
      meetingUrl: row.meetingUrl,
      scheduledAnchor: row.scheduledJoinAt,
      occurrenceId: row.occurrenceId,
      policyMode: row.policyMode,
    };
  }

  async reserve(input: {
    provenance: TrustedCaptureProvenance;
    sessionId: string;
    occurrenceId: string;
    decision: CaptureOwnershipDecision;
    intent: BotExecutionIntent;
    calendarAutomation?: { calendarEventId: string };
    now: Date;
  }): Promise<BotExecutionReservation> {
    if (input.decision.mode !== 'BOT' || !input.decision.providerAllowed) {
      throw new Error('BOT execution is not enabled by trusted policy');
    }
    if (!this.authorities.isConfigured())
      throw new Error('BOT authority encryption is not configured');
    const intent = normalizeBotExecutionIntent(input.intent);
    return this.drizzle.db.transaction(async (tx) => {
      if (input.provenance.surface === 'BROWSER_EXTENSION') {
        await this.ownership.assertActiveBrowserCompanionInstallationInTransaction(tx, {
          id: input.provenance.clientSessionId,
          organizationId: input.provenance.organizationId,
          userId: input.provenance.userId,
          membershipId: input.provenance.membershipId,
          installationIdSha256: input.provenance.installationIdSha256!,
          version: input.provenance.provenanceVersion,
        });
      } else if (input.provenance.surface !== 'AUTOMATION') {
        await this.ownership.assertActiveClientSessionInTransaction(tx, {
          id: input.provenance.clientSessionId,
          organizationId: input.provenance.organizationId,
          userId: input.provenance.userId,
          membershipId: input.provenance.membershipId,
          surface: input.provenance.surface as 'WEB' | 'DESKTOP',
          installationIdSha256: input.provenance.installationIdSha256,
          version: input.provenance.provenanceVersion,
          now: input.now,
        });
      }
      const [session] = await tx
        .select({
          id: meetingCaptureSessions.id,
          occurrenceId: meetingCaptureSessions.occurrenceId,
          meetingId: meetingCaptureSessions.meetingId,
          calendarEventId: meetingCaptureSessions.calendarEventId,
          meetingUrl: meetingCaptureSessions.meetingUrl,
          platform: meetingCaptureSessions.platform,
          scheduledJoinAt: meetingCaptureSessions.scheduledJoinAt,
          createdBy: meetingCaptureSessions.createdBy,
        })
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.id, input.sessionId),
            eq(meetingCaptureSessions.organizationId, input.provenance.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (!session) throw new Error('BOT execution session is stale');
      if (session.occurrenceId && session.occurrenceId !== input.occurrenceId) {
        throw new Error('BOT execution session occurrence is stale');
      }
      const [occurrence] = await tx
        .select({ canonicalTargetSha256: meetingCaptureOccurrences.canonicalTargetSha256 })
        .from(meetingCaptureOccurrences)
        .where(
          and(
            eq(meetingCaptureOccurrences.id, input.occurrenceId),
            eq(meetingCaptureOccurrences.organizationId, input.provenance.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (!occurrence) throw new Error('BOT execution occurrence is stale');
      if (input.provenance.surface === 'AUTOMATION') {
        await this.assertCurrentCalendarAutomationConsentInTransaction(tx, {
          organizationId: input.provenance.organizationId,
          userId: input.provenance.userId,
          sessionId: input.sessionId,
          calendarEventId: input.calendarAutomation?.calendarEventId,
          now: input.now,
        });
      } else {
        await this.assertCurrentBotConsentAndPolicyInTransaction(tx, {
          organizationId: input.provenance.organizationId,
          userId: input.provenance.userId,
          surface: input.provenance.surface as 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION',
          clientSessionId: input.provenance.clientSessionId,
          now: input.now,
        });
      }
      const [currentOwnership] = await tx
        .select({ generation: meetingCaptureOwnerships.generation })
        .from(meetingCaptureOwnerships)
        .where(
          and(
            eq(meetingCaptureOwnerships.organizationId, input.provenance.organizationId),
            eq(meetingCaptureOwnerships.occurrenceId, input.occurrenceId),
          ),
        )
        .limit(1)
        .for('update');
      await this.ensureCanonicalMeetingInTransaction(tx, {
        session,
        organizationId: input.provenance.organizationId,
        occurrenceId: input.occurrenceId,
        now: input.now,
      });
      // A durable command is the exact replay target for one server-derived
      // action intent. A later RETRY/REJOIN with a distinct HTTP key may mint a
      // new generation only after the prior ownership reached a claimable
      // terminal state; claimInTransaction enforces that fence under this TX.
      const idempotencyKey = deriveBotExecutionIdempotencyKey({
        organizationId: input.provenance.organizationId,
        sessionId: input.sessionId,
        intent,
      });
      const payload = { reasonCode: intent.reasonCode };
      assertCaptureCommandPayloadHasNoSecrets(payload);
      const actor = reserveCaptureCommandActor(
        'BOT_EXECUTION',
        'REJOIN',
        'SESSION',
        null,
        null,
        input.provenance.organizationId,
      );
      const fingerprint = captureCommandFingerprint({
        type: 'REJOIN',
        target: { kind: 'SESSION', sessionId: input.sessionId },
        payloadVersion: 1,
        payload,
      });
      const [replay] = await tx
        .select({
          id: meetingCaptureCommands.id,
          botAuthorityId: meetingCaptureCommands.botAuthorityId,
          occurrenceId: meetingCaptureCommands.occurrenceId,
          generation: meetingCaptureCommands.expectedOwnershipGeneration,
          botExecutionKind: meetingCaptureCommands.botExecutionKind,
          requestFingerprint: meetingCaptureCommands.requestFingerprint,
          status: meetingCaptureCommands.status,
        })
        .from(meetingCaptureCommands)
        .where(
          and(
            eq(meetingCaptureCommands.organizationId, input.provenance.organizationId),
            eq(meetingCaptureCommands.idempotencyKey, idempotencyKey),
          ),
        )
        .limit(1)
        .for('update');
      if (replay) {
        if (
          replay.botExecutionKind !== 'BOT_EXECUTION' ||
          !replay.botAuthorityId ||
          replay.occurrenceId !== input.occurrenceId ||
          !replay.generation ||
          replay.generation <= 0 ||
          replay.requestFingerprint !== fingerprint
        ) {
          throw new Error('BOT execution idempotency conflict');
        }
        const [authority] = await tx
          .select({ ownershipId: meetingCaptureBotAuthorities.ownershipId })
          .from(meetingCaptureBotAuthorities)
          .where(
            and(
              eq(meetingCaptureBotAuthorities.id, replay.botAuthorityId),
              eq(meetingCaptureBotAuthorities.organizationId, input.provenance.organizationId),
              eq(meetingCaptureBotAuthorities.occurrenceId, input.occurrenceId),
              eq(meetingCaptureBotAuthorities.generation, replay.generation),
            ),
          )
          .limit(1)
          .for('update');
        if (!authority) throw new Error('BOT execution replay authority is stale');
        return {
          commandId: replay.id,
          authorityId: replay.botAuthorityId,
          ownershipId: authority.ownershipId,
          occurrenceId: input.occurrenceId,
          generation: replay.generation,
          status: replay.status,
          replayed: true,
        };
      }

      // A calendar reservation and an explicit desktop send are two user
      // surfaces for the same occurrence, not two attempts. Once any fenced
      // BOT execution exists, MANUAL_CREATE must converge onto it. Recovery is
      // deliberately available only through the explicit RETRY/REJOIN APIs.
      const [existingExecution] =
        intent.action === 'MANUAL_CREATE'
          ? await tx
              .select({
                id: meetingCaptureCommands.id,
                botAuthorityId: meetingCaptureCommands.botAuthorityId,
                generation: meetingCaptureCommands.expectedOwnershipGeneration,
                status: meetingCaptureCommands.status,
              })
              .from(meetingCaptureCommands)
              .where(
                and(
                  eq(meetingCaptureCommands.organizationId, input.provenance.organizationId),
                  eq(meetingCaptureCommands.sessionId, input.sessionId),
                  eq(meetingCaptureCommands.occurrenceId, input.occurrenceId),
                  eq(meetingCaptureCommands.botExecutionKind, 'BOT_EXECUTION'),
                ),
              )
              .orderBy(desc(meetingCaptureCommands.createdAt))
              .limit(1)
              .for('update')
          : [];
      if (
        existingExecution?.botAuthorityId &&
        existingExecution.generation &&
        existingExecution.generation > 0
      ) {
        const [authority] = await tx
          .select({ ownershipId: meetingCaptureBotAuthorities.ownershipId })
          .from(meetingCaptureBotAuthorities)
          .where(
            and(
              eq(meetingCaptureBotAuthorities.id, existingExecution.botAuthorityId),
              eq(meetingCaptureBotAuthorities.organizationId, input.provenance.organizationId),
              eq(meetingCaptureBotAuthorities.occurrenceId, input.occurrenceId),
              eq(meetingCaptureBotAuthorities.generation, existingExecution.generation),
            ),
          )
          .limit(1)
          .for('update');
        if (!authority) throw new Error('BOT execution replay authority is stale');
        return {
          commandId: existingExecution.id,
          authorityId: existingExecution.botAuthorityId,
          ownershipId: authority.ownershipId,
          occurrenceId: input.occurrenceId,
          generation: existingExecution.generation,
          status: existingExecution.status,
          replayed: true,
        };
      }

      const ownership = await this.ownership.claimInTransaction(tx, {
        organizationId: input.provenance.organizationId,
        occurrenceId: input.occurrenceId,
        canonicalTargetSha256: occurrence.canonicalTargetSha256,
        expectedGeneration: currentOwnership?.generation ?? 0,
        ownerMode: 'BOT',
        // Replaced immediately by the sealed authority's server-only lease.
        leaseToken: randomBytes(32).toString('base64url'),
        provenance: input.provenance,
        reason:
          input.decision.decisionSource === 'LEGACY'
            ? 'LEGACY_COMPATIBILITY'
            : input.decision.decisionSource,
        decisionSource: input.decision.decisionSource,
        now: input.now,
      });
      const sealed = this.authorities.seal({
        organizationId: ownership.organizationId,
        occurrenceId: ownership.occurrenceId,
        ownershipId: ownership.id,
        generation: ownership.generation,
      });
      const [linkedOwnership] = await tx
        .update(meetingCaptureOwnerships)
        .set({
          botSessionId: input.sessionId,
          leaseTokenSha256: sealed.capabilitySha256,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(meetingCaptureOwnerships.id, ownership.id),
            eq(meetingCaptureOwnerships.organizationId, ownership.organizationId),
            eq(meetingCaptureOwnerships.generation, ownership.generation),
          ),
        )
        .returning({ id: meetingCaptureOwnerships.id });
      if (!linkedOwnership) throw new Error('BOT ownership link CAS lost');

      const authorityId = createId();
      await tx.insert(meetingCaptureBotAuthorities).values({
        id: authorityId,
        organizationId: ownership.organizationId,
        occurrenceId: ownership.occurrenceId,
        ownershipId: ownership.id,
        generation: ownership.generation,
        encryptedCapability: sealed.encryptedCapability,
        encryptionKeyId: sealed.encryptionKeyId,
        capabilitySha256: sealed.capabilitySha256,
        expiresAt: ownership.leaseExpiresAt!,
        createdAt: input.now,
        updatedAt: input.now,
      });
      assertCaptureBotExecutionCommandFence({
        botAuthorityId: authorityId,
        occurrenceId: ownership.occurrenceId,
        expectedOwnershipGeneration: ownership.generation,
        actorKind: actor.actorKind,
        targetKind: 'SESSION',
        type: 'REJOIN',
        botExecutionKind: 'BOT_EXECUTION',
        sessionId: input.sessionId,
        calendarEventId: null,
      });
      const commandId = createId();
      await tx.insert(meetingCaptureCommands).values({
        id: commandId,
        organizationId: ownership.organizationId,
        sessionId: input.sessionId,
        occurrenceId: ownership.occurrenceId,
        expectedOwnershipGeneration: ownership.generation,
        botAuthorityId: authorityId,
        botExecutionKind: 'BOT_EXECUTION',
        ...actor,
        type: 'REJOIN',
        targetKind: 'SESSION',
        idempotencyKey,
        requestFingerprint: fingerprint,
        payloadVersion: 1,
        requestPayload: payload,
        createdAt: input.now,
        updatedAt: input.now,
      });
      return {
        commandId,
        authorityId,
        ownershipId: ownership.id,
        occurrenceId: ownership.occurrenceId,
        generation: ownership.generation,
        status: 'PENDING',
        replayed: false,
      };
    });
  }

  /**
   * A BOT capture has no desktop-created meeting to attach to.  Create that
   * canonical meeting under the same occurrence transaction that mints the
   * BOT authority, then link the capture session to it before any provider
   * work can begin.  Transcript promotion is deliberately fenced on this
   * link, so leaving it null makes a successful provider capture invisible.
   */
  private async ensureCanonicalMeetingInTransaction(
    tx: Parameters<Parameters<DrizzleService['db']['transaction']>[0]>[0],
    input: {
      session: {
        id: string;
        occurrenceId: string | null;
        meetingId: string | null;
        calendarEventId: string | null;
        meetingUrl: string;
        platform: 'GOOGLE_MEET' | 'ZOOM';
        scheduledJoinAt: Date | null;
        createdBy: string | null;
      };
      organizationId: string;
      occurrenceId: string;
      now: Date;
    },
  ): Promise<void> {
    if (input.session.occurrenceId && input.session.occurrenceId !== input.occurrenceId) {
      throw new Error('BOT execution session occurrence is stale');
    }
    if (input.session.meetingId) {
      const [meeting] = await tx
        .select({ id: meetings.id, captureOccurrenceId: meetings.captureOccurrenceId })
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.session.meetingId),
            eq(meetings.organizationId, input.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (
        !meeting ||
        (meeting.captureOccurrenceId && meeting.captureOccurrenceId !== input.occurrenceId)
      ) {
        throw new Error('BOT execution session meeting is stale');
      }
      await tx
        .update(meetings)
        .set({
          captureOccurrenceId: input.occurrenceId,
          meetingUrl: input.session.meetingUrl,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(meetings.id, meeting.id),
            eq(meetings.organizationId, input.organizationId),
            or(
              isNull(meetings.captureOccurrenceId),
              eq(meetings.captureOccurrenceId, input.occurrenceId),
            ),
          ),
        );
      await tx
        .update(meetingCaptureSessions)
        .set({ occurrenceId: input.occurrenceId, updatedAt: input.now })
        .where(
          and(
            eq(meetingCaptureSessions.id, input.session.id),
            eq(meetingCaptureSessions.organizationId, input.organizationId),
            eq(meetingCaptureSessions.meetingId, meeting.id),
            or(
              isNull(meetingCaptureSessions.occurrenceId),
              eq(meetingCaptureSessions.occurrenceId, input.occurrenceId),
            ),
          ),
        );
      return;
    }

    const [calendarEvent] = input.session.calendarEventId
      ? await tx
          .select({
            id: calendarEvents.id,
            title: calendarEvents.title,
            startTime: calendarEvents.startTime,
            endTime: calendarEvents.endTime,
          })
          .from(calendarEvents)
          .where(
            and(
              eq(calendarEvents.id, input.session.calendarEventId),
              eq(calendarEvents.organizationId, input.organizationId),
            ),
          )
          .limit(1)
          .for('update')
      : [];
    await tx
      .insert(meetings)
      .values({
        id: createId(),
        organizationId: input.organizationId,
        createdBy: input.session.createdBy,
        title:
          calendarEvent?.title.trim() ||
          (input.session.platform === 'GOOGLE_MEET' ? 'Google Meet' : 'Zoom Meeting'),
        source: input.session.platform,
        externalId: calendarEvent?.id,
        meetingUrl: input.session.meetingUrl,
        scheduledStart: calendarEvent?.startTime ?? input.session.scheduledJoinAt,
        scheduledEnd: calendarEvent?.endTime ?? null,
        captureOccurrenceId: input.occurrenceId,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .onConflictDoNothing();
    const [meeting] = await tx
      .select({ id: meetings.id, captureOccurrenceId: meetings.captureOccurrenceId })
      .from(meetings)
      .where(
        and(
          eq(meetings.organizationId, input.organizationId),
          calendarEvent
            ? or(
                eq(meetings.captureOccurrenceId, input.occurrenceId),
                eq(meetings.externalId, calendarEvent.id),
              )
            : eq(meetings.captureOccurrenceId, input.occurrenceId),
        ),
      )
      .limit(1)
      .for('update');
    if (
      !meeting ||
      (meeting.captureOccurrenceId && meeting.captureOccurrenceId !== input.occurrenceId)
    ) {
      throw new Error('BOT execution meeting link was not created');
    }
    await tx
      .update(meetings)
      .set({
        captureOccurrenceId: input.occurrenceId,
        meetingUrl: input.session.meetingUrl,
        scheduledStart: calendarEvent?.startTime ?? input.session.scheduledJoinAt,
        scheduledEnd: calendarEvent?.endTime ?? null,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(meetings.id, meeting.id),
          eq(meetings.organizationId, input.organizationId),
          or(
            isNull(meetings.captureOccurrenceId),
            eq(meetings.captureOccurrenceId, input.occurrenceId),
          ),
        ),
      );
    const [linked] = await tx
      .update(meetingCaptureSessions)
      .set({
        occurrenceId: input.occurrenceId,
        meetingId: meeting.id,
        updatedAt: input.now,
      })
      .where(
        and(
          eq(meetingCaptureSessions.id, input.session.id),
          eq(meetingCaptureSessions.organizationId, input.organizationId),
          sql`${meetingCaptureSessions.meetingId} is null`,
        ),
      )
      .returning({ id: meetingCaptureSessions.id });
    if (!linked) throw new Error('BOT execution session meeting CAS lost');
  }

  /**
   * This is deliberately inside the same transaction that claims BOT
   * ownership and persists its authority. A preflight API check improves UX,
   * but cannot prevent a disclosure revocation, receipt expiry, or policy
   * change that races between HTTP validation and authority issuance.
   */
  private async assertCurrentBotConsentAndPolicyInTransaction(
    tx: Parameters<Parameters<DrizzleService['db']['transaction']>[0]>[0],
    input: {
      organizationId: string;
      userId: string;
      surface: 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION';
      clientSessionId: string;
      now: Date;
    },
  ): Promise<void> {
    const policies = await tx
      .select()
      .from(meetingCapturePolicies)
      .where(
        and(
          eq(meetingCapturePolicies.organizationId, input.organizationId),
          or(
            and(
              eq(meetingCapturePolicies.scope, 'USER'),
              eq(meetingCapturePolicies.userId, input.userId),
            ),
            and(
              eq(meetingCapturePolicies.scope, 'ORGANIZATION'),
              sql`${meetingCapturePolicies.userId} is null`,
            ),
          ),
        ),
      )
      .for('share');
    const policy =
      policies.find((candidate) => candidate.scope === 'USER') ??
      policies.find((candidate) => candidate.scope === 'ORGANIZATION') ??
      null;
    if (!policy || policy.mode === 'DISABLED') {
      throw new BotExecutionConsentError('BOT execution policy is no longer enabled');
    }

    const [disclosure] = await tx
      .select()
      .from(meetingCaptureDisclosures)
      .where(
        and(
          eq(meetingCaptureDisclosures.surface, input.surface),
          lte(meetingCaptureDisclosures.publishedAt, input.now),
          isNull(meetingCaptureDisclosures.revokedAt),
          or(
            isNull(meetingCaptureDisclosures.expiresAt),
            gt(meetingCaptureDisclosures.expiresAt, input.now),
          ),
        ),
      )
      .orderBy(desc(meetingCaptureDisclosures.publishedAt))
      .limit(1)
      .for('share');
    if (
      !disclosure ||
      !isCaptureConsentPolicyCurrent({
        surface: input.surface,
        policyConsentVersion: policy.consentVersion,
        disclosureVersion: disclosure.version,
      })
    ) {
      throw new BotExecutionConsentError('BOT execution disclosure is no longer current');
    }

    const [receipt] = await tx
      .select()
      .from(meetingCaptureConsentReceipts)
      .where(
        and(
          eq(meetingCaptureConsentReceipts.organizationId, input.organizationId),
          eq(meetingCaptureConsentReceipts.userId, input.userId),
          eq(meetingCaptureConsentReceipts.surface, input.surface),
          eq(meetingCaptureConsentReceipts.acceptedClientSessionId, input.clientSessionId),
          eq(meetingCaptureConsentReceipts.disclosureId, disclosure.id),
          eq(meetingCaptureConsentReceipts.action, 'GRANTED'),
          isNull(meetingCaptureConsentReceipts.revokedAt),
          gt(meetingCaptureConsentReceipts.expiresAt, input.now),
        ),
      )
      .orderBy(desc(meetingCaptureConsentReceipts.acceptedAt))
      .limit(1)
      .for('share');
    if (
      !receipt ||
      !receipt.acceptedAt ||
      receipt.disclosureVersion !== disclosure.version ||
      receipt.disclosureSha256 !== disclosure.sha256
    ) {
      throw new BotExecutionConsentError('BOT execution consent is no longer current');
    }
  }

  private async assertCurrentCalendarAutomationConsentInTransaction(
    tx: Parameters<Parameters<DrizzleService['db']['transaction']>[0]>[0],
    input: {
      organizationId: string;
      userId: string;
      sessionId: string;
      calendarEventId: string | undefined;
      now: Date;
    },
  ): Promise<void> {
    if (!input.calendarEventId) {
      throw new BotExecutionConsentError('Calendar automation target is missing');
    }
    const [session] = await tx
      .select({
        createdBy: meetingCaptureSessions.createdBy,
        calendarEventId: meetingCaptureSessions.calendarEventId,
        consentReceiptId: meetingCaptureSessions.consentReceiptId,
        policyId: meetingCaptureSessions.policyId,
      })
      .from(meetingCaptureSessions)
      .where(
        and(
          eq(meetingCaptureSessions.id, input.sessionId),
          eq(meetingCaptureSessions.organizationId, input.organizationId),
        ),
      )
      .limit(1)
      .for('share');
    if (
      !session ||
      session.createdBy !== input.userId ||
      session.calendarEventId !== input.calendarEventId ||
      !session.consentReceiptId ||
      !session.policyId
    ) {
      throw new BotExecutionConsentError('Calendar automation session is stale');
    }

    const policies = await tx
      .select()
      .from(meetingCapturePolicies)
      .where(
        and(
          eq(meetingCapturePolicies.organizationId, input.organizationId),
          or(
            and(
              eq(meetingCapturePolicies.scope, 'USER'),
              eq(meetingCapturePolicies.userId, input.userId),
            ),
            and(
              eq(meetingCapturePolicies.scope, 'ORGANIZATION'),
              sql`${meetingCapturePolicies.userId} is null`,
            ),
          ),
        ),
      )
      .for('share');
    const policy =
      policies.find((candidate) => candidate.scope === 'USER') ??
      policies.find((candidate) => candidate.scope === 'ORGANIZATION') ??
      null;
    if (
      !policy ||
      policy.id !== session.policyId ||
      !['HOSTED_ONLY', 'ALL_ELIGIBLE'].includes(policy.mode) ||
      !policy.consentVersion
    ) {
      throw new BotExecutionConsentError('Calendar automation policy is no longer enabled');
    }

    const [receipt] = await tx
      .select()
      .from(meetingCaptureConsentReceipts)
      .where(
        and(
          eq(meetingCaptureConsentReceipts.id, session.consentReceiptId),
          eq(meetingCaptureConsentReceipts.organizationId, input.organizationId),
          eq(meetingCaptureConsentReceipts.userId, input.userId),
          eq(meetingCaptureConsentReceipts.action, 'GRANTED'),
          isNull(meetingCaptureConsentReceipts.revokedAt),
          gt(meetingCaptureConsentReceipts.expiresAt, input.now),
          eq(meetingCaptureConsentReceipts.disclosureVersion, policy.consentVersion),
        ),
      )
      .limit(1)
      .for('share');
    if (!receipt || !receipt.disclosureId || !receipt.surface) {
      throw new BotExecutionConsentError('Calendar automation consent is no longer current');
    }

    const [disclosure] = await tx
      .select()
      .from(meetingCaptureDisclosures)
      .where(
        and(
          eq(meetingCaptureDisclosures.id, receipt.disclosureId),
          eq(meetingCaptureDisclosures.surface, receipt.surface),
          eq(meetingCaptureDisclosures.version, policy.consentVersion),
          lte(meetingCaptureDisclosures.publishedAt, input.now),
          isNull(meetingCaptureDisclosures.revokedAt),
          or(
            isNull(meetingCaptureDisclosures.expiresAt),
            gt(meetingCaptureDisclosures.expiresAt, input.now),
          ),
        ),
      )
      .limit(1)
      .for('share');
    if (!disclosure || receipt.disclosureSha256 !== disclosure.sha256) {
      throw new BotExecutionConsentError('Calendar automation disclosure is no longer current');
    }
  }
}
