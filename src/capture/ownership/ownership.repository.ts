import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import {
  browserCompanionInstallations,
  DrizzleService,
  meetingCaptureClientSessions,
  meetingCaptureModeControls,
  meetingCaptureOccurrenceCalendarEvents,
  meetingCaptureOccurrences,
  meetingCaptureOwnershipEvents,
  meetingCaptureOwnerships,
  meetingCapturePreferences,
  meetings,
} from '../../database';
import {
  activateCaptureOwnership,
  assertCaptureOwnershipAuditReason,
  assertCaptureOwnershipTransition,
  canonicalCaptureOccurrenceIdentity,
  claimCaptureOwnership,
  hashCaptureOwnershipLeaseToken,
  heartbeatCaptureOwnership,
  recoverCaptureOwnership,
  releaseCaptureOwnership,
  type CaptureOwnershipLeaseContract,
} from '../../database/schema/meeting-capture.contracts';
import { createId } from '../../database/schema/utils';
import { enqueueMeetingProcessingInTransaction } from '../../inngest/meeting-processing-enqueue';
import type {
  CaptureOccurrenceRequest,
  CaptureOwnershipFence,
  OwnershipAuditAction,
  OwnershipAuditReason,
  TrustedCaptureProvenance,
} from './ownership.types';

type OwnershipRow = typeof meetingCaptureOwnerships.$inferSelect;
export type CaptureOwnershipTransaction = Parameters<
  Parameters<DrizzleService['db']['transaction']>[0]
>[0];

function lease(row: OwnershipRow): CaptureOwnershipLeaseContract {
  return {
    state: row.state,
    ownerMode: row.ownerMode,
    ownerSurface: row.ownerSurface,
    generation: row.generation,
    leaseTokenSha256: row.leaseTokenSha256,
    leaseExpiresAt: row.leaseExpiresAt,
    heartbeatAt: row.heartbeatAt,
    claimedAt: row.claimedAt,
    activatedAt: row.activatedAt,
    releasedAt: row.releasedAt,
    botSessionId: row.botSessionId,
    localMeetingId: row.localMeetingId,
  };
}

function auditValues(input: {
  organizationId: string;
  occurrenceId: string;
  ownershipId: string | null;
  generation: number;
  action: OwnershipAuditAction;
  reason: OwnershipAuditReason;
  provenance: TrustedCaptureProvenance;
  ownerMode: 'BOT' | 'LOCAL_SYSTEM_AUDIO' | null;
  decisionSource?: 'SURFACE_DEFAULT' | 'USER_PREFERENCE' | 'ORGANIZATION_POLICY' | 'LEGACY';
  now: Date;
}) {
  assertCaptureOwnershipAuditReason(input.reason);
  return {
    id: createId(),
    organizationId: input.organizationId,
    occurrenceId: input.occurrenceId,
    ownershipId: input.ownershipId,
    generation: input.generation,
    action: input.action,
    reasonCode: input.reason,
    surfaceSnapshot: input.provenance.surface,
    ownerModeSnapshot: input.ownerMode,
    decisionSourceSnapshot: input.decisionSource ?? null,
    actorUserIdSnapshot: input.provenance.userId,
    actorInstallationIdSha256: input.provenance.installationIdSha256,
    requestIdSnapshot: input.provenance.requestId,
    occurredAt: input.now,
    createdAt: input.now,
  } as const;
}

@Injectable()
export class CaptureOwnershipRepository {
  constructor(private readonly drizzle: DrizzleService) {}

  async resolveOccurrence(input: CaptureOccurrenceRequest) {
    const identity = canonicalCaptureOccurrenceIdentity(input.meetingUrl, input.scheduledAnchor);
    return this.drizzle.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${input.organizationId}|${identity.occurrenceKeySha256}`}, 0))`,
      );
      const [occurrence] = await tx
        .insert(meetingCaptureOccurrences)
        .values({
          id: createId(),
          organizationId: input.organizationId,
          ...identity,
          desiredMode: input.desiredMode,
          decisionSource: input.decisionSource,
          preferenceVersionSnapshot: input.preferenceVersion ?? null,
          policyVersionSnapshot: input.policyVersion ?? null,
          createdByUserIdSnapshot: input.createdByUserId ?? null,
        })
        .onConflictDoUpdate({
          target: [
            meetingCaptureOccurrences.organizationId,
            meetingCaptureOccurrences.occurrenceKeySha256,
          ],
          set: {
            desiredMode: input.desiredMode,
            decisionSource: input.decisionSource,
            preferenceVersionSnapshot: input.preferenceVersion ?? null,
            policyVersionSnapshot: input.policyVersion ?? null,
            updatedAt: new Date(),
          },
        })
        .returning();
      if (input.calendarEventId) {
        await tx
          .insert(meetingCaptureOccurrenceCalendarEvents)
          .values({
            id: createId(),
            organizationId: input.organizationId,
            occurrenceId: occurrence.id,
            calendarEventId: input.calendarEventId,
          })
          .onConflictDoNothing({
            target: [
              meetingCaptureOccurrenceCalendarEvents.organizationId,
              meetingCaptureOccurrenceCalendarEvents.calendarEventId,
            ],
          });
      }
      return occurrence;
    });
  }

  async loadPreferenceAndControls(organizationId: string, userId: string) {
    const [preference] = await this.drizzle.db
      .select()
      .from(meetingCapturePreferences)
      .where(
        and(
          eq(meetingCapturePreferences.organizationId, organizationId),
          eq(meetingCapturePreferences.userId, userId),
        ),
      )
      .limit(1);
    const [controls] = await this.drizzle.db
      .select()
      .from(meetingCaptureModeControls)
      .where(eq(meetingCaptureModeControls.organizationId, organizationId))
      .limit(1);
    return { preference: preference ?? null, controls: controls ?? null };
  }

  async claim(input: {
    organizationId: string;
    occurrenceId: string;
    canonicalTargetSha256: string;
    expectedGeneration: number;
    ownerMode: 'BOT' | 'LOCAL_SYSTEM_AUDIO';
    leaseToken: string;
    provenance: TrustedCaptureProvenance;
    reason: OwnershipAuditReason;
    decisionSource: 'SURFACE_DEFAULT' | 'USER_PREFERENCE' | 'ORGANIZATION_POLICY' | 'LEGACY';
    now: Date;
  }): Promise<OwnershipRow> {
    return this.drizzle.db.transaction((tx) => this.claimInTransaction(tx, input));
  }

  /** Keeps local meeting creation inside the same ownership transaction. */
  async claimAndActivateLocal<T>(input: {
    organizationId: string;
    occurrenceId: string;
    canonicalTargetSha256: string;
    expectedGeneration: number;
    leaseToken: string;
    provenance: TrustedCaptureProvenance;
    reason: OwnershipAuditReason;
    decisionSource: 'SURFACE_DEFAULT' | 'USER_PREFERENCE' | 'ORGANIZATION_POLICY' | 'LEGACY';
    now: Date;
    /**
     * Deterministic, provenance-bound local meeting identifier.  Keeping this
     * on the existing meetings primary key gives a lost HTTP response a
     * durable replay target without introducing a second ownership claim.
     */
    localMeetingId: string;
    readReplay: (tx: CaptureOwnershipTransaction) => Promise<T | null>;
    createLocalMeeting: (
      tx: CaptureOwnershipTransaction,
      occurrenceId: string,
    ) => Promise<{ meetingId: string; value: T }>;
  }): Promise<{ ownership: OwnershipRow; value: T }> {
    return this.drizzle.db.transaction(async (tx) => {
      // The HTTP guard establishes the signed claim, but this is the final
      // ownership-changing transaction. Re-read and lock the gateway-owned
      // client-session row here so a revoked or rotated claim cannot create an
      // active local meeting between request authentication and commit.
      await this.assertActiveClientSessionInTransaction(tx, {
        id: input.provenance.clientSessionId,
        organizationId: input.provenance.organizationId,
        userId: input.provenance.userId,
        membershipId: input.provenance.membershipId,
        surface: input.provenance.surface as 'WEB' | 'DESKTOP',
        installationIdSha256: input.provenance.installationIdSha256,
        version: input.provenance.provenanceVersion,
        now: input.now,
      });
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${input.organizationId}|${input.occurrenceId}`}, 0))`,
      );
      const [current] = await tx
        .select()
        .from(meetingCaptureOwnerships)
        .where(
          and(
            eq(meetingCaptureOwnerships.organizationId, input.organizationId),
            eq(meetingCaptureOwnerships.occurrenceId, input.occurrenceId),
          ),
        )
        .limit(1)
        .for('update');

      // An exact retry reaches this branch before claimCaptureOwnership(), so
      // its ACTIVE lease is returned rather than treated as a competing claim.
      if (current?.localMeetingId === input.localMeetingId) {
        const exactReplay =
          current.state === 'ACTIVE' &&
          current.ownerMode === 'LOCAL_SYSTEM_AUDIO' &&
          // A successful claim advances the supplied observed generation.
          current.generation === input.expectedGeneration + 1 &&
          current.leaseTokenSha256 === hashCaptureOwnershipLeaseToken(input.leaseToken) &&
          current.ownerUserIdSnapshot === input.provenance.userId &&
          current.ownerInstallationIdSha256 === input.provenance.installationIdSha256;
        if (!exactReplay) {
          throw new Error('Local quick-start idempotency conflict');
        }
        const value = await input.readReplay(tx);
        if (value === null) {
          throw new Error('Local quick-start replay is missing its meeting');
        }
        return { ownership: current, value };
      }
      const claimed = await this.claimInTransaction(tx, {
        ...input,
        ownerMode: 'LOCAL_SYSTEM_AUDIO' as const,
      });
      const created = await input.createLocalMeeting(tx, input.occurrenceId);
      const next = activateCaptureOwnership(lease(claimed), {
        expectedGeneration: claimed.generation,
        leaseToken: input.leaseToken,
        now: input.now,
        localMeetingId: created.meetingId,
      });
      const [ownership] = await tx
        .update(meetingCaptureOwnerships)
        .set({ ...next, updatedAt: input.now })
        .where(
          and(
            eq(meetingCaptureOwnerships.id, claimed.id),
            eq(meetingCaptureOwnerships.generation, claimed.generation),
            eq(meetingCaptureOwnerships.state, 'CLAIMED'),
            eq(meetingCaptureOwnerships.leaseTokenSha256, claimed.leaseTokenSha256!),
          ),
        )
        .returning();
      if (!ownership) throw new Error('Capture ownership activation CAS lost');
      await tx.insert(meetingCaptureOwnershipEvents).values(
        auditValues({
          ...input,
          ownershipId: ownership.id,
          generation: ownership.generation,
          action: 'ACTIVATED',
          ownerMode: ownership.ownerMode,
        }),
      );
      return { ownership, value: created.value };
    });
  }

  /** Shared only by the server-side BOT reservation transaction. */
  async claimInTransaction(
    tx: CaptureOwnershipTransaction,
    input: {
      organizationId: string;
      occurrenceId: string;
      canonicalTargetSha256: string;
      expectedGeneration: number;
      ownerMode: 'BOT' | 'LOCAL_SYSTEM_AUDIO';
      leaseToken: string;
      provenance: TrustedCaptureProvenance;
      reason: OwnershipAuditReason;
      decisionSource: 'SURFACE_DEFAULT' | 'USER_PREFERENCE' | 'ORGANIZATION_POLICY' | 'LEGACY';
      now: Date;
    },
  ): Promise<OwnershipRow> {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${input.organizationId}|${input.occurrenceId}`}, 0))`,
    );
    const [current] = await tx
      .select()
      .from(meetingCaptureOwnerships)
      .where(
        and(
          eq(meetingCaptureOwnerships.organizationId, input.organizationId),
          eq(meetingCaptureOwnerships.occurrenceId, input.occurrenceId),
        ),
      )
      .limit(1)
      .for('update');
    const next = claimCaptureOwnership(current ? lease(current) : null, {
      expectedGeneration: input.expectedGeneration,
      ownerMode: input.ownerMode,
      ownerSurface: input.provenance.surface,
      leaseToken: input.leaseToken,
      now: input.now,
    });
    let row: OwnershipRow;
    if (!current) {
      [row] = await tx
        .insert(meetingCaptureOwnerships)
        .values({
          id: createId(),
          organizationId: input.organizationId,
          occurrenceId: input.occurrenceId,
          canonicalTargetSha256: input.canonicalTargetSha256,
          ...next,
          ownerUserIdSnapshot: input.provenance.userId,
          ownerInstallationIdSha256: input.provenance.installationIdSha256,
          createdAt: input.now,
          updatedAt: input.now,
        })
        .returning();
    } else {
      const updated = await tx
        .update(meetingCaptureOwnerships)
        .set({
          ...next,
          ownerUserIdSnapshot: input.provenance.userId,
          ownerInstallationIdSha256: input.provenance.installationIdSha256,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(meetingCaptureOwnerships.id, current.id),
            eq(meetingCaptureOwnerships.generation, input.expectedGeneration),
            eq(meetingCaptureOwnerships.state, current.state),
          ),
        )
        .returning();
      if (updated.length !== 1) throw new Error('Capture ownership claim CAS lost');
      [row] = updated;
    }
    await tx.insert(meetingCaptureOwnershipEvents).values(
      auditValues({
        ...input,
        ownershipId: row.id,
        generation: row.generation,
        action: current ? 'TAKEOVER' : 'CLAIMED',
        ownerMode: row.ownerMode,
      }),
    );
    return row;
  }

  async heartbeat(
    input: CaptureOwnershipFence & {
      leaseToken: string;
      now: Date;
    },
  ): Promise<OwnershipRow> {
    return this.mutateWithToken(input, (current) =>
      heartbeatCaptureOwnership(lease(current), {
        expectedGeneration: input.generation,
        leaseToken: input.leaseToken,
        now: input.now,
      }),
    );
  }

  async activate(
    input: CaptureOwnershipFence & {
      leaseToken: string;
      provenance: TrustedCaptureProvenance;
      now: Date;
    },
  ): Promise<OwnershipRow> {
    return this.drizzle.db.transaction(async (tx) => {
      const current = await this.lockOwnership(tx, input);
      const next = activateCaptureOwnership(lease(current), {
        expectedGeneration: input.generation,
        leaseToken: input.leaseToken,
        now: input.now,
        botSessionId: input.botSessionId,
        localMeetingId: input.localMeetingId,
      });
      const [row] = await tx
        .update(meetingCaptureOwnerships)
        .set({ ...next, updatedAt: input.now })
        .where(this.exactFence(current, input))
        .returning();
      if (!row) throw new Error('Capture ownership activation CAS lost');
      await tx.insert(meetingCaptureOwnershipEvents).values(
        auditValues({
          ...input,
          ownershipId: row.id,
          generation: row.generation,
          action: 'ACTIVATED',
          reason: 'SURFACE_DEFAULT',
          ownerMode: row.ownerMode,
        }),
      );
      return row;
    });
  }

  async beginBotToLocalRelease(
    input: CaptureOwnershipFence & {
      leaseToken: string;
      provenance: TrustedCaptureProvenance;
      now: Date;
    },
  ): Promise<OwnershipRow> {
    if (input.ownerMode !== 'BOT') throw new Error('Only BOT ownership can begin bot release');
    return this.drizzle.db.transaction(async (tx) => {
      const current = await this.lockOwnership(tx, input);
      if (current.state !== 'ACTIVE' || current.botSessionId !== input.botSessionId) {
        throw new Error('BOT ownership must be active before handoff release');
      }
      if (current.leaseTokenSha256 !== hashCaptureOwnershipLeaseToken(input.leaseToken)) {
        throw new Error('Capture ownership release is stale');
      }
      assertCaptureOwnershipTransition(current.state, 'RELEASING');
      const [row] = await tx
        .update(meetingCaptureOwnerships)
        .set({ state: 'RELEASING', updatedAt: input.now })
        .where(this.exactFence(current, input))
        .returning();
      if (!row) throw new Error('Capture ownership release CAS lost');
      await tx.insert(meetingCaptureOwnershipEvents).values(
        auditValues({
          ...input,
          ownershipId: row.id,
          generation: row.generation,
          action: 'RELEASE_REQUESTED',
          reason: 'USER_REQUESTED',
          ownerMode: 'BOT',
        }),
      );
      return row;
    });
  }

  /**
   * Called only from the provider-evidence transaction after a BOT authority
   * has been unsealed. A cancellation 2xx never calls this path: only a
   * terminal provider observation may move ACTIVE/RELEASING ownership onward.
   */
  async finishBotReleaseInTransaction(
    tx: CaptureOwnershipTransaction,
    input: {
      organizationId: string;
      occurrenceId: string;
      ownershipId: string;
      generation: number;
      sessionId: string;
      leaseToken: string;
      terminalState: 'COMPLETED' | 'CANCELLED';
      now: Date;
    },
  ): Promise<boolean> {
    const [current] = await tx
      .select()
      .from(meetingCaptureOwnerships)
      .where(
        and(
          eq(meetingCaptureOwnerships.id, input.ownershipId),
          eq(meetingCaptureOwnerships.organizationId, input.organizationId),
          eq(meetingCaptureOwnerships.occurrenceId, input.occurrenceId),
          eq(meetingCaptureOwnerships.generation, input.generation),
          eq(meetingCaptureOwnerships.ownerMode, 'BOT'),
          eq(meetingCaptureOwnerships.botSessionId, input.sessionId),
        ),
      )
      .limit(1)
      .for('update');
    if (!current || !['ACTIVE', 'RELEASING'].includes(current.state)) return false;
    const next = releaseCaptureOwnership(lease(current), {
      expectedGeneration: input.generation,
      leaseToken: input.leaseToken,
      terminalState: input.terminalState,
      now: input.now,
    });
    const [released] = await tx
      .update(meetingCaptureOwnerships)
      .set({ ...next, updatedAt: input.now })
      .where(
        this.exactFence(current, {
          organizationId: input.organizationId,
          occurrenceId: input.occurrenceId,
          ownerMode: 'BOT',
          botSessionId: input.sessionId,
          generation: input.generation,
        }),
      )
      .returning({ id: meetingCaptureOwnerships.id });
    return Boolean(released);
  }

  /**
   * A trusted desktop user may request a BOT -> LOCAL handoff, but cannot
   * complete it. Completion remains fenced by the bot's lease token after the
   * provider confirms it has reached a terminal state.
   */
  async requestBotToLocalHandoff(input: {
    organizationId: string;
    occurrenceId: string;
    expectedGeneration: number;
    provenance: TrustedCaptureProvenance;
    now: Date;
  }): Promise<OwnershipRow> {
    return this.drizzle.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${input.organizationId}|${input.occurrenceId}`}, 0))`,
      );
      const [current] = await tx
        .select()
        .from(meetingCaptureOwnerships)
        .where(
          and(
            eq(meetingCaptureOwnerships.organizationId, input.organizationId),
            eq(meetingCaptureOwnerships.occurrenceId, input.occurrenceId),
          ),
        )
        .limit(1)
        .for('update');
      if (!current) throw new Error('Capture ownership was not found');
      if (current.ownerMode !== 'BOT' || current.generation !== input.expectedGeneration) {
        throw new Error('BOT capture ownership is stale');
      }
      if (current.state === 'RELEASING') return current;
      if (current.state !== 'ACTIVE') throw new Error('BOT capture ownership is not active');
      assertCaptureOwnershipTransition(current.state, 'RELEASING');
      const [row] = await tx
        .update(meetingCaptureOwnerships)
        .set({ state: 'RELEASING', updatedAt: input.now })
        .where(
          and(
            eq(meetingCaptureOwnerships.id, current.id),
            eq(meetingCaptureOwnerships.generation, input.expectedGeneration),
            eq(meetingCaptureOwnerships.state, 'ACTIVE'),
          ),
        )
        .returning();
      if (!row) throw new Error('Capture ownership handoff CAS lost');
      await tx.insert(meetingCaptureOwnershipEvents).values(
        auditValues({
          ...input,
          ownershipId: row.id,
          generation: row.generation,
          action: 'RELEASE_REQUESTED',
          reason: 'USER_REQUESTED',
          ownerMode: 'BOT',
        }),
      );
      return row;
    });
  }

  async finishRelease(
    input: CaptureOwnershipFence & {
      leaseToken: string;
      terminalState: 'COMPLETED' | 'CANCELLED';
      provenance: TrustedCaptureProvenance;
      reason: OwnershipAuditReason;
      now: Date;
    },
  ): Promise<OwnershipRow> {
    return this.drizzle.db.transaction(async (tx) => {
      const current = await this.lockOwnership(tx, input);
      const next = releaseCaptureOwnership(lease(current), {
        expectedGeneration: input.generation,
        leaseToken: input.leaseToken,
        terminalState: input.terminalState,
        now: input.now,
      });
      const [row] = await tx
        .update(meetingCaptureOwnerships)
        .set({ ...next, updatedAt: input.now })
        .where(this.exactFence(current, input))
        .returning();
      if (!row) throw new Error('Capture ownership release CAS lost');
      await tx.insert(meetingCaptureOwnershipEvents).values(
        auditValues({
          ...input,
          ownershipId: row.id,
          generation: row.generation,
          action: input.terminalState === 'COMPLETED' ? 'COMPLETED' : 'CANCELLED',
          ownerMode: row.ownerMode,
        }),
      );
      return row;
    });
  }

  /**
   * The local audio terminal transition is one database transaction: a stale
   * generation cannot end a replacement meeting, and a release failure cannot
   * leave the meeting terminal while ownership remains active.  A later retry
   * observes PROCESSING + terminal ownership and is intentionally idempotent.
   */
  async finishLocalAudioEnd(
    input: CaptureOwnershipFence & {
      leaseToken: string;
      provenance: TrustedCaptureProvenance;
      now: Date;
    },
  ): Promise<{
    ownership: OwnershipRow;
    alreadyFinished: boolean;
    processingGeneration: number;
    dispatchRequired: boolean;
  }> {
    return this.drizzle.db.transaction(async (tx) => {
      const current = await this.lockOwnership(tx, input);
      const [meeting] = await tx
        .select()
        .from(meetings)
        .where(
          and(
            eq(meetings.id, input.localMeetingId!),
            eq(meetings.organizationId, input.organizationId),
            eq(meetings.captureOccurrenceId, input.occurrenceId),
          ),
        )
        .limit(1)
        .for('update');
      if (!meeting) throw new Error('Local capture meeting was not found');
      if (current.state === 'COMPLETED' && meeting.status === 'PROCESSING') {
        if (meeting.activeProcessingGeneration > 0) {
          return {
            ownership: current,
            alreadyFinished: true,
            processingGeneration: meeting.activeProcessingGeneration,
            dispatchRequired: false,
          };
        }
        const [recoveredMeeting] = await tx
          .update(meetings)
          .set({
            activeProcessingGeneration: sql`${meetings.activeProcessingGeneration} + 1`,
            updatedAt: input.now,
          })
          .where(
            and(
              eq(meetings.id, meeting.id),
              eq(meetings.organizationId, input.organizationId),
              eq(meetings.status, 'PROCESSING'),
              eq(meetings.activeProcessingGeneration, 0),
            ),
          )
          .returning();
        if (!recoveredMeeting) throw new Error('Meeting processing recovery CAS lost');
        await enqueueMeetingProcessingInTransaction(tx, {
          organizationId: input.organizationId,
          meetingId: meeting.id,
          processingGeneration: recoveredMeeting.activeProcessingGeneration,
          reason: 'RECOVERY',
          now: input.now,
        });
        return {
          ownership: current,
          alreadyFinished: true,
          processingGeneration: recoveredMeeting.activeProcessingGeneration,
          dispatchRequired: true,
        };
      }
      if (
        current.state === 'COMPLETED' &&
        (meeting.status === 'TRANSCRIPT_READY' ||
          meeting.status === 'COMPLETED' ||
          meeting.status === 'FAILED')
      ) {
        return {
          ownership: current,
          alreadyFinished: true,
          processingGeneration: meeting.activeProcessingGeneration,
          dispatchRequired: false,
        };
      }
      const next = releaseCaptureOwnership(lease(current), {
        expectedGeneration: input.generation,
        leaseToken: input.leaseToken,
        terminalState: 'COMPLETED',
        now: input.now,
      });
      const [ownership] = await tx
        .update(meetingCaptureOwnerships)
        .set({ ...next, updatedAt: input.now })
        .where(this.exactFence(current, input))
        .returning();
      if (!ownership) throw new Error('Capture ownership audio-end CAS lost');
      const [updatedMeeting] = await tx
        .update(meetings)
        .set({
          status: 'PROCESSING',
          actualEnd: input.now,
          activeProcessingGeneration: sql`${meetings.activeProcessingGeneration} + 1`,
        })
        .where(
          and(
            eq(meetings.id, meeting.id),
            eq(meetings.organizationId, input.organizationId),
            eq(meetings.captureOccurrenceId, input.occurrenceId),
            eq(meetings.status, 'IN_PROGRESS'),
          ),
        )
        .returning();
      if (!updatedMeeting) throw new Error('Meeting terminal transition CAS lost');
      await enqueueMeetingProcessingInTransaction(tx, {
        organizationId: input.organizationId,
        meetingId: meeting.id,
        processingGeneration: updatedMeeting.activeProcessingGeneration,
        reason: 'MEETING_ENDED',
        now: input.now,
      });
      await tx.insert(meetingCaptureOwnershipEvents).values(
        auditValues({
          ...input,
          ownershipId: ownership.id,
          generation: ownership.generation,
          action: 'COMPLETED',
          reason: 'MEETING_ENDED',
          ownerMode: 'LOCAL_SYSTEM_AUDIO',
        }),
      );
      return {
        ownership,
        alreadyFinished: false,
        processingGeneration: updatedMeeting.activeProcessingGeneration,
        dispatchRequired: true,
      };
    });
  }

  async recoverSameMode(input: {
    organizationId: string;
    occurrenceId: string;
    ownershipId: string;
    observedGeneration: number;
    ownerMode: 'BOT' | 'LOCAL_SYSTEM_AUDIO';
    ownerSurface: 'WEB' | 'DESKTOP' | 'AUTOMATION';
    allowSurfaceChange?: boolean;
    replacementLeaseToken: string;
    provenance: TrustedCaptureProvenance;
    now: Date;
  }): Promise<OwnershipRow> {
    return this.drizzle.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(meetingCaptureOwnerships)
        .where(
          and(
            eq(meetingCaptureOwnerships.id, input.ownershipId),
            eq(meetingCaptureOwnerships.organizationId, input.organizationId),
            eq(meetingCaptureOwnerships.occurrenceId, input.occurrenceId),
          ),
        )
        .limit(1)
        .for('update');
      if (!current) throw new Error('Capture ownership recovery observation is stale');
      const next = recoverCaptureOwnership(
        {
          ...lease(current),
          ownershipId: current.id,
          organizationId: current.organizationId,
          occurrenceId: current.occurrenceId,
        },
        { ...input, ownershipId: input.ownershipId },
      );
      const {
        ownershipId: _ownershipId,
        organizationId: _organizationId,
        occurrenceId: _occurrenceId,
        ...leaseNext
      } = next;
      const [row] = await tx
        .update(meetingCaptureOwnerships)
        .set({ ...leaseNext, updatedAt: input.now })
        .where(
          and(
            eq(meetingCaptureOwnerships.id, current.id),
            eq(meetingCaptureOwnerships.generation, current.generation),
            eq(meetingCaptureOwnerships.state, current.state),
            eq(meetingCaptureOwnerships.leaseExpiresAt, current.leaseExpiresAt!),
          ),
        )
        .returning();
      if (!row) throw new Error('Capture ownership recovery CAS lost');
      await tx.insert(meetingCaptureOwnershipEvents).values(
        auditValues({
          ...input,
          ownershipId: row.id,
          generation: row.generation,
          action: 'TAKEOVER',
          reason: 'LEASE_EXPIRED',
          ownerMode: row.ownerMode,
        }),
      );
      return row;
    });
  }

  async assertFence(fence: CaptureOwnershipFence, now: Date): Promise<OwnershipRow> {
    const [row] = await this.drizzle.db
      .select()
      .from(meetingCaptureOwnerships)
      .where(
        and(
          eq(meetingCaptureOwnerships.organizationId, fence.organizationId),
          eq(meetingCaptureOwnerships.occurrenceId, fence.occurrenceId),
          eq(meetingCaptureOwnerships.ownerMode, fence.ownerMode),
          eq(meetingCaptureOwnerships.generation, fence.generation),
          eq(meetingCaptureOwnerships.state, 'ACTIVE'),
          sql`${meetingCaptureOwnerships.leaseExpiresAt} > ${now}`,
          ...(fence.botSessionId
            ? [eq(meetingCaptureOwnerships.botSessionId, fence.botSessionId)]
            : []),
          ...(fence.localMeetingId
            ? [eq(meetingCaptureOwnerships.localMeetingId, fence.localMeetingId)]
            : []),
        ),
      )
      .limit(1);
    if (!row) throw new Error('Capture ownership fence is stale');
    return row;
  }

  async assertFenceWithToken(
    fence: CaptureOwnershipFence & { ownershipId: string; leaseToken: string },
    now: Date,
  ): Promise<OwnershipRow> {
    const row = await this.assertFence(fence, now);
    if (
      row.id !== fence.ownershipId ||
      !row.leaseTokenSha256 ||
      row.leaseTokenSha256 !== hashCaptureOwnershipLeaseToken(fence.leaseToken)
    ) {
      throw new Error('Capture ownership fence is stale');
    }
    return row;
  }

  async assertActiveClientSession(input: {
    id: string;
    organizationId: string;
    userId: string;
    membershipId: string;
    surface: 'WEB' | 'DESKTOP';
    installationIdSha256: string | null;
    version: number;
    now: Date;
  }) {
    const [row] = await this.drizzle.db
      .select()
      .from(meetingCaptureClientSessions)
      .where(
        and(
          eq(meetingCaptureClientSessions.id, input.id),
          eq(meetingCaptureClientSessions.organizationId, input.organizationId),
          eq(meetingCaptureClientSessions.userId, input.userId),
          eq(meetingCaptureClientSessions.membershipId, input.membershipId),
          eq(meetingCaptureClientSessions.surface, input.surface),
          eq(meetingCaptureClientSessions.version, input.version),
          sql`${meetingCaptureClientSessions.expiresAt} > ${input.now}`,
          sql`${meetingCaptureClientSessions.revokedAt} is null`,
          input.installationIdSha256
            ? eq(meetingCaptureClientSessions.installationIdSha256, input.installationIdSha256)
            : sql`${meetingCaptureClientSessions.installationIdSha256} is null`,
        ),
      )
      .limit(1);
    if (!row) throw new Error('Trusted capture provenance is stale');
    return row;
  }

  /**
   * Browser devices are paired independently of WorkOS browser sessions. The
   * signed envelope binds the raw installation ID to its SHA-256 so a valid
   * gateway signature cannot be replayed against a different installation.
   */
  async assertActiveBrowserCompanionInstallation(input: {
    id: string;
    organizationId: string;
    userId: string;
    membershipId: string;
    installationIdSha256: string;
    version: number;
  }) {
    const [row] = await this.drizzle.db
      .select({ id: browserCompanionInstallations.id })
      .from(browserCompanionInstallations)
      .where(this.activeBrowserCompanionInstallationWhere(input))
      .limit(1);
    if (!row) throw new Error('Trusted browser companion provenance is stale');
    return row;
  }

  /** Locks the gateway-attested client session inside ownership-changing work. */
  async assertActiveClientSessionInTransaction(
    tx: CaptureOwnershipTransaction,
    input: {
      id: string;
      organizationId: string;
      userId: string;
      membershipId: string;
      surface: 'WEB' | 'DESKTOP';
      installationIdSha256: string | null;
      version: number;
      now: Date;
    },
  ) {
    const [row] = await tx
      .select()
      .from(meetingCaptureClientSessions)
      .where(
        and(
          eq(meetingCaptureClientSessions.id, input.id),
          eq(meetingCaptureClientSessions.organizationId, input.organizationId),
          eq(meetingCaptureClientSessions.userId, input.userId),
          eq(meetingCaptureClientSessions.membershipId, input.membershipId),
          eq(meetingCaptureClientSessions.surface, input.surface),
          eq(meetingCaptureClientSessions.version, input.version),
          sql`${meetingCaptureClientSessions.expiresAt} > ${input.now}`,
          sql`${meetingCaptureClientSessions.revokedAt} is null`,
          input.installationIdSha256
            ? eq(meetingCaptureClientSessions.installationIdSha256, input.installationIdSha256)
            : sql`${meetingCaptureClientSessions.installationIdSha256} is null`,
        ),
      )
      .limit(1)
      .for('update');
    if (!row) throw new Error('Trusted capture provenance is stale');
    return row;
  }

  /** Locks the paired device identity inside the authority-issuing transaction. */
  async assertActiveBrowserCompanionInstallationInTransaction(
    tx: CaptureOwnershipTransaction,
    input: {
      id: string;
      organizationId: string;
      userId: string;
      membershipId: string;
      installationIdSha256: string;
      version: number;
    },
  ) {
    const [row] = await tx
      .select({ id: browserCompanionInstallations.id })
      .from(browserCompanionInstallations)
      .where(this.activeBrowserCompanionInstallationWhere(input))
      .limit(1)
      .for('update');
    if (!row) throw new Error('Trusted browser companion provenance is stale');
    return row;
  }

  private activeBrowserCompanionInstallationWhere(input: {
    id: string;
    organizationId: string;
    userId: string;
    membershipId: string;
    installationIdSha256: string;
    version: number;
  }) {
    if (
      !/^[0-9a-f]{64}$/.test(input.installationIdSha256) ||
      createHash('sha256').update(input.id).digest('hex') !== input.installationIdSha256
    ) {
      throw new Error('Trusted browser companion provenance is stale');
    }
    return and(
      eq(browserCompanionInstallations.id, input.id),
      eq(browserCompanionInstallations.organizationId, input.organizationId),
      eq(browserCompanionInstallations.userId, input.userId),
      eq(browserCompanionInstallations.membershipId, input.membershipId),
      eq(browserCompanionInstallations.version, input.version),
      isNotNull(browserCompanionInstallations.credentialSha256),
      isNotNull(browserCompanionInstallations.pairedAt),
      isNull(browserCompanionInstallations.revokedAt),
    );
  }

  private async mutateWithToken(
    input: CaptureOwnershipFence & { leaseToken: string; now: Date },
    transition: (current: OwnershipRow) => CaptureOwnershipLeaseContract,
  ): Promise<OwnershipRow> {
    return this.drizzle.db.transaction(async (tx) => {
      const current = await this.lockOwnership(tx, input);
      const next = transition(current);
      const [row] = await tx
        .update(meetingCaptureOwnerships)
        .set({ ...next, updatedAt: input.now })
        .where(this.exactFence(current, input))
        .returning();
      if (!row) throw new Error('Capture ownership heartbeat CAS lost');
      return row;
    });
  }

  private async lockOwnership(
    tx: Parameters<Parameters<typeof this.drizzle.db.transaction>[0]>[0],
    input: CaptureOwnershipFence,
  ): Promise<OwnershipRow> {
    const [row] = await tx
      .select()
      .from(meetingCaptureOwnerships)
      .where(
        and(
          eq(meetingCaptureOwnerships.organizationId, input.organizationId),
          eq(meetingCaptureOwnerships.occurrenceId, input.occurrenceId),
        ),
      )
      .limit(1)
      .for('update');
    if (!row) throw new Error('Capture ownership fence is stale');
    return row;
  }

  private exactFence(current: OwnershipRow, input: CaptureOwnershipFence) {
    return and(
      eq(meetingCaptureOwnerships.id, current.id),
      eq(meetingCaptureOwnerships.organizationId, input.organizationId),
      eq(meetingCaptureOwnerships.occurrenceId, input.occurrenceId),
      eq(meetingCaptureOwnerships.ownerMode, input.ownerMode),
      eq(meetingCaptureOwnerships.generation, input.generation),
      eq(meetingCaptureOwnerships.state, current.state),
      ...(current.leaseTokenSha256
        ? [eq(meetingCaptureOwnerships.leaseTokenSha256, current.leaseTokenSha256)]
        : []),
    );
  }
}
