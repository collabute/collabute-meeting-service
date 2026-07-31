import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, gt, gte, isNull, lte, notInArray, or, sql } from 'drizzle-orm';
import { DrizzleService } from '../../database';
import {
  calendarEvents,
  createId,
  meetingCaptureAttempts,
  meetingCaptureCommands,
  meetingCaptureConsentReceipts,
  meetingCaptureDisclosures,
  meetingCapturePolicies,
  meetingCaptureSessions,
  meetingNotes,
  members,
} from '../../database/schema';
import {
  captureCommandFingerprint,
  reserveCaptureCommandActor,
  resolveCaptureCommandReplay,
} from '../../database/schema/meeting-capture.contracts';
import {
  CaptureRepositoryConflictError,
  CaptureRepositoryConsentError,
  CaptureRepositoryNotFoundError,
  type CaptureApiRepository,
  type CaptureCommandAck,
  type CapturePolicyView,
  type EffectiveCapturePolicy,
  type PublicCaptureDisclosure,
} from './capture-api.types';
import { isCaptureConsentPolicyCurrent } from './capture-consent-policy';
import { canonicalizeMeetingUrl } from '../scheduler/capture-eligibility';

type Transaction = Parameters<Parameters<DrizzleService['db']['transaction']>[0]>[0];

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class DrizzleCaptureApiRepository implements CaptureApiRepository {
  constructor(private readonly drizzle: DrizzleService) {}

  async getEffectivePolicy(
    organizationId: string,
    userId: string,
  ): Promise<EffectiveCapturePolicy> {
    const rows = await this.drizzle.db
      .select()
      .from(meetingCapturePolicies)
      .where(
        and(
          eq(meetingCapturePolicies.organizationId, organizationId),
          or(
            and(
              eq(meetingCapturePolicies.scope, 'USER'),
              eq(meetingCapturePolicies.userId, userId),
            ),
            and(
              eq(meetingCapturePolicies.scope, 'ORGANIZATION'),
              sql`${meetingCapturePolicies.userId} is null`,
            ),
          ),
        ),
      );
    const user = rows.find((row) => row.scope === 'USER') ?? null;
    const organization = rows.find((row) => row.scope === 'ORGANIZATION') ?? null;
    const effective = user ?? organization;
    return {
      source: user ? 'USER_OVERRIDE' : organization ? 'ORGANIZATION_DEFAULT' : 'SYSTEM_DEFAULT',
      effective: effective ? this.mapPolicy(effective) : this.systemPolicy(),
      organizationDefault: organization ? this.mapPolicy(organization) : null,
      userOverride: user ? this.mapPolicy(user) : null,
    };
  }

  async updatePolicy(input: Parameters<CaptureApiRepository['updatePolicy']>[0]) {
    await this.drizzle.db.transaction(async (tx) => {
      await this.requireMembership(tx, input.organizationId, input.actorUserId);
      const targetUserId = input.scope === 'USER' ? input.actorUserId : null;
      const [current] = await tx
        .select()
        .from(meetingCapturePolicies)
        .where(
          and(
            eq(meetingCapturePolicies.organizationId, input.organizationId),
            eq(meetingCapturePolicies.scope, input.scope),
            targetUserId
              ? eq(meetingCapturePolicies.userId, targetUserId)
              : sql`${meetingCapturePolicies.userId} is null`,
          ),
        )
        .limit(1)
        .for('update');

      if (current && current.version !== input.expectedVersion) {
        throw new CaptureRepositoryConflictError();
      }
      if (!current && input.expectedVersion !== 1) throw new CaptureRepositoryConflictError();
      const policyId = current?.id ?? createId();
      const now = new Date();
      const nextPolicyVersion = current ? current.version + 1 : 1;
      const values = {
        mode: input.mode,
        botDisplayName: input.botDisplayName,
        captureVideo: input.captureVideo,
        retentionHours: input.retentionHours,
        joinLeadSeconds: input.joinLeadSeconds,
        consentVersion: input.consentVersion,
        updatedAt: now,
      };
      // The receipt has a tenant-scoped FK to the policy, so create a new
      // policy first while keeping both writes in this transaction.
      if (!current) {
        await tx.insert(meetingCapturePolicies).values({
          id: policyId,
          organizationId: input.organizationId,
          userId: targetUserId,
          scope: input.scope,
          version: 1,
          provider: 'recall',
          ...values,
        });
      }

      if (current) {
        const changed = await tx
          .update(meetingCapturePolicies)
          .set({ ...values, version: sql`${meetingCapturePolicies.version} + 1` })
          .where(
            and(
              eq(meetingCapturePolicies.id, current.id),
              eq(meetingCapturePolicies.organizationId, input.organizationId),
              eq(meetingCapturePolicies.version, input.expectedVersion),
            ),
          )
          .returning({ id: meetingCapturePolicies.id });
        if (changed.length !== 1) throw new CaptureRepositoryConflictError();
      }

      if (input.mode === 'HOSTED_ONLY' || input.mode === 'ALL_ELIGIBLE') {
        await this.reserveAutomaticCalendarPlans(tx, {
          organizationId: input.organizationId,
          userId: input.actorUserId,
          scope: input.scope,
          policyVersion: nextPolicyVersion,
          now,
        });
      }
    });
    return this.getEffectivePolicy(input.organizationId, input.actorUserId);
  }

  private async reserveAutomaticCalendarPlans(
    tx: Transaction,
    input: {
      organizationId: string;
      userId: string;
      scope: 'ORGANIZATION' | 'USER';
      policyVersion: number;
      now: Date;
    },
  ): Promise<void> {
    const pageSize = 200;
    let offset = 0;
    for (;;) {
      const filters = [
        eq(calendarEvents.organizationId, input.organizationId),
        gt(calendarEvents.endTime, input.now),
        gt(calendarEvents.materialChangeVersion, 0),
      ];
      if (input.scope === 'USER') filters.push(eq(calendarEvents.userId, input.userId));
      const events = await tx
        .select({
          id: calendarEvents.id,
          organizationId: calendarEvents.organizationId,
          userId: calendarEvents.userId,
          materialChangeVersion: calendarEvents.materialChangeVersion,
        })
        .from(calendarEvents)
        .where(and(...filters))
        .orderBy(asc(calendarEvents.id))
        .limit(pageSize)
        .offset(offset);

      for (const event of events) {
        const payload = { materialChangeVersion: event.materialChangeVersion } as const;
        const target = { kind: 'CALENDAR' as const, calendarEventId: event.id };
        const requestFingerprint = captureCommandFingerprint({
          type: 'PLAN',
          target,
          payloadVersion: 1,
          payload,
        });
        const idempotencyKey = `calendar-policy-plan:${sha256(
          [
            input.organizationId,
            event.userId,
            event.id,
            event.materialChangeVersion,
            input.policyVersion,
          ].join(':'),
        )}`;
        const [existing] = await tx
          .select()
          .from(meetingCaptureCommands)
          .where(
            and(
              eq(meetingCaptureCommands.organizationId, input.organizationId),
              eq(meetingCaptureCommands.idempotencyKey, idempotencyKey),
            ),
          )
          .limit(1);
        if (
          resolveCaptureCommandReplay(existing, {
            organizationId: input.organizationId,
            idempotencyKey,
            requestFingerprint,
          })
        ) {
          continue;
        }

        const actor = reserveCaptureCommandActor(
          'CALENDAR_AUTOMATION',
          'PLAN',
          'CALENDAR',
          null,
          null,
          input.organizationId,
        );
        await tx.insert(meetingCaptureCommands).values({
          id: createId(),
          organizationId: input.organizationId,
          calendarEventId: event.id,
          actorKind: actor.actorKind,
          actorMembershipIdSnapshot: actor.actorMembershipIdSnapshot,
          actorUserIdSnapshot: actor.actorUserIdSnapshot,
          type: 'PLAN',
          targetKind: 'CALENDAR',
          status: 'PENDING',
          idempotencyKey,
          requestFingerprint,
          payloadVersion: 1,
          requestPayload: payload,
          nextRunAt: input.now,
        });
      }

      if (events.length < pageSize) return;
      offset += events.length;
    }
  }

  async reserveManual(input: Parameters<CaptureApiRepository['reserveManual']>[0]) {
    const payload = {
      meetingUrl: input.meetingUrl,
      platform: input.platform,
      ...(input.scheduledJoinAt ? { scheduledJoinAt: input.scheduledJoinAt } : {}),
      ...(input.calendarEventId ? { calendarEventId: input.calendarEventId } : {}),
    };
    const fingerprint = captureCommandFingerprint({
      type: 'PLAN',
      target: { kind: 'MANUAL' },
      payloadVersion: 1,
      payload,
    });
    try {
      return await this.drizzle.db.transaction(async (tx) => {
        const now = new Date();
        const membership = await this.requireMembership(tx, input.organizationId, input.userId);
        const policy = await this.requireEffectivePolicy(
          tx,
          input.organizationId,
          input.userId,
          input.policy,
        );
        const existing = await this.findCommand(tx, input.organizationId, input.idempotencyKey);
        if (existing) {
          const replay = this.replay(
            existing,
            input.organizationId,
            input.idempotencyKey,
            fingerprint,
          );
          if (replay.captureId) return replay;

          // PLAN/MANUAL commands intentionally have no session_id so they
          // cannot be dispatched by the worker. Their session uses the same
          // tenant-scoped idempotency key. Resolve it on replay so a previous
          // reservation can continue into the server-owned BOT command.
          let [session] = await tx
            .select({ id: meetingCaptureSessions.id })
            .from(meetingCaptureSessions)
            .where(
              and(
                eq(meetingCaptureSessions.organizationId, input.organizationId),
                eq(meetingCaptureSessions.idempotencyKey, input.idempotencyKey),
              ),
            )
            .limit(1)
            .for('update');
          if (!session && input.calendarEventId) {
            [session] = await tx
              .select({ id: meetingCaptureSessions.id })
              .from(meetingCaptureSessions)
              .where(
                and(
                  eq(meetingCaptureSessions.organizationId, input.organizationId),
                  eq(meetingCaptureSessions.calendarEventId, input.calendarEventId),
                  eq(meetingCaptureSessions.createdBy, input.userId),
                  eq(meetingCaptureSessions.meetingUrlSha256, sha256(input.meetingUrl)),
                ),
              )
              .limit(1)
              .for('update');
          }
          return { ...replay, captureId: session?.id ?? null };
        }

        if (input.source === 'BROWSER') {
          // A row lock cannot protect the empty-result case. Serialize browser
          // reports by tenant + canonical URL before querying so concurrent
          // extension event IDs converge on one capture session.
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`${input.organizationId}|browser|${sha256(input.meetingUrl)}`}, 0))`,
          );
          const [alreadyReserved] = await tx
            .select({ id: meetingCaptureSessions.id })
            .from(meetingCaptureSessions)
            .where(
              and(
                eq(meetingCaptureSessions.organizationId, input.organizationId),
                eq(meetingCaptureSessions.meetingUrlSha256, sha256(input.meetingUrl)),
                notInArray(meetingCaptureSessions.status, ['COMPLETED', 'CANCELLED', 'FAILED']),
                gte(
                  meetingCaptureSessions.scheduledJoinAt,
                  new Date(now.getTime() - 4 * 60 * 60 * 1000),
                ),
                lte(
                  meetingCaptureSessions.scheduledJoinAt,
                  new Date(now.getTime() + 4 * 60 * 60 * 1000),
                ),
              ),
            )
            .limit(1)
            .for('update');
          if (alreadyReserved) {
            return {
              commandId: alreadyReserved.id,
              status: 'PENDING' as const,
              replayed: true,
              captureId: alreadyReserved.id,
            };
          }
        }

        let calendarSessionId: string | null = null;
        if (input.calendarEventId) {
          const [calendarEvent] = await tx
            .select({
              id: calendarEvents.id,
              meetingUrl: calendarEvents.meetingUrl,
              meetingPlatform: calendarEvents.meetingPlatform,
            })
            .from(calendarEvents)
            .where(
              and(
                eq(calendarEvents.id, input.calendarEventId),
                eq(calendarEvents.organizationId, input.organizationId),
                eq(calendarEvents.userId, input.userId),
              ),
            )
            .limit(1)
            .for('update');
          if (!calendarEvent?.meetingUrl || !calendarEvent.meetingPlatform) {
            throw new CaptureRepositoryNotFoundError();
          }
          let canonicalCalendarUrl: string;
          try {
            canonicalCalendarUrl = canonicalizeMeetingUrl(
              calendarEvent.meetingUrl,
              calendarEvent.meetingPlatform,
            );
          } catch {
            throw new CaptureRepositoryConflictError();
          }
          if (
            calendarEvent.meetingPlatform !== input.platform ||
            canonicalCalendarUrl !== input.meetingUrl
          ) {
            throw new CaptureRepositoryConflictError();
          }

          const [calendarSession] = await tx
            .select({
              id: meetingCaptureSessions.id,
              createdBy: meetingCaptureSessions.createdBy,
              meetingUrlSha256: meetingCaptureSessions.meetingUrlSha256,
            })
            .from(meetingCaptureSessions)
            .where(
              and(
                eq(meetingCaptureSessions.organizationId, input.organizationId),
                eq(meetingCaptureSessions.calendarEventId, input.calendarEventId),
              ),
            )
            .limit(1)
            .for('update');
          if (calendarSession) {
            if (
              calendarSession.createdBy !== input.userId ||
              calendarSession.meetingUrlSha256 !== sha256(input.meetingUrl)
            ) {
              throw new CaptureRepositoryConflictError();
            }
            calendarSessionId = calendarSession.id;
          }
        }

        // The API service proved a current, server-owned receipt before entering
        // this transaction. Re-read it under the membership lock so a concurrent
        // revocation/expiry can never be snapshotted into a new session.
        const receipt = await this.requireCurrentConsentReceipt(
          tx,
          input.organizationId,
          input.userId,
          input.surface,
          input.clientSessionId,
          now,
        );
        if (
          !isCaptureConsentPolicyCurrent({
            surface: input.surface,
            policyConsentVersion: policy.consentVersion,
            disclosureVersion: receipt.disclosureVersion,
          })
        ) {
          throw new CaptureRepositoryConsentError();
        }

        const actor = reserveCaptureCommandActor(
          'WEB_USER',
          'PLAN',
          'MANUAL',
          input.userId,
          {
            membershipId: membership.id,
            organizationId: membership.organizationId,
            userId: membership.userId,
          },
          input.organizationId,
        );
        const commandId = createId();
        const sessionId = calendarSessionId ?? createId();
        if (!calendarSessionId) {
          await tx.insert(meetingCaptureSessions).values({
            id: sessionId,
            organizationId: input.organizationId,
            createdBy: input.userId,
            policyId: policy.id,
            consentReceiptId: receipt.id,
            calendarEventId: input.calendarEventId,
            policyModeSnapshot: policy.mode,
            policySnapshot: {
              scope: policy.scope,
              version: policy.version,
              mode: policy.mode,
              provider: policy.provider,
              botDisplayName: policy.botDisplayName,
              captureVideo: policy.captureVideo,
              retentionHours: policy.retentionHours,
              joinLeadSeconds: policy.joinLeadSeconds,
              ...(policy.consentVersion ? { consentVersion: policy.consentVersion } : {}),
            },
            consentSnapshot: {
              action: 'GRANTED' as const,
              disclosureVersion: receipt.disclosureVersion,
              disclosureSha256: receipt.disclosureSha256,
              occurredAt: receipt.acceptedAt!.toISOString(),
            },
            consentActionSnapshot: 'GRANTED' as const,
            consentDisclosureVersion: receipt.disclosureVersion,
            consentDisclosureSha256: receipt.disclosureSha256,
            platform: input.platform,
            provider: policy.provider,
            source: input.source ?? 'MANUAL',
            status: 'REQUESTED',
            meetingUrl: input.meetingUrl,
            meetingUrlSha256: sha256(input.meetingUrl),
            idempotencyKey: input.idempotencyKey,
            scheduledJoinAt: input.scheduledJoinAt ? new Date(input.scheduledJoinAt) : now,
          });
        }
        await tx.insert(meetingCaptureCommands).values({
          id: commandId,
          organizationId: input.organizationId,
          ...actor,
          type: 'PLAN',
          targetKind: 'MANUAL',
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: fingerprint,
          payloadVersion: 1,
          requestPayload: payload,
          // This is an idempotency/audit intent only. A public manual request
          // must never reach a provider through PLAN; the server-owned BOT
          // reservation emits the sole executable BOT_EXECUTION command.
          status: 'CANCELLED',
          nextRunAt: null,
          processedAt: now,
        });
        return { commandId, status: 'CANCELLED' as const, replayed: false, captureId: sessionId };
      });
    } catch (error) {
      return this.recoverConcurrentReplay(
        error,
        input.organizationId,
        input.idempotencyKey,
        fingerprint,
      );
    }
  }

  async getActiveDisclosure(
    surface: 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION',
    now: Date,
  ): Promise<PublicCaptureDisclosure | null> {
    const [disclosure] = await this.drizzle.db
      .select()
      .from(meetingCaptureDisclosures)
      .where(
        and(
          eq(meetingCaptureDisclosures.surface, surface),
          lte(meetingCaptureDisclosures.publishedAt, now),
          isNull(meetingCaptureDisclosures.revokedAt),
          or(
            isNull(meetingCaptureDisclosures.expiresAt),
            gt(meetingCaptureDisclosures.expiresAt, now),
          ),
        ),
      )
      .orderBy(desc(meetingCaptureDisclosures.publishedAt))
      .limit(1);
    return disclosure ? this.mapDisclosure(disclosure) : null;
  }

  async hasCurrentConsent(input: {
    organizationId: string;
    userId: string;
    surface: 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION';
    clientSessionId: string;
    now: Date;
  }): Promise<boolean> {
    const disclosure = await this.getActiveDisclosure(input.surface, input.now);
    if (!disclosure) return false;
    const [receipt] = await this.drizzle.db
      .select({ id: meetingCaptureConsentReceipts.id })
      .from(meetingCaptureConsentReceipts)
      .innerJoin(
        meetingCaptureDisclosures,
        eq(meetingCaptureConsentReceipts.disclosureId, meetingCaptureDisclosures.id),
      )
      .where(
        and(
          eq(meetingCaptureConsentReceipts.organizationId, input.organizationId),
          eq(meetingCaptureConsentReceipts.userId, input.userId),
          eq(meetingCaptureConsentReceipts.surface, input.surface),
          eq(meetingCaptureConsentReceipts.acceptedClientSessionId, input.clientSessionId),
          eq(meetingCaptureConsentReceipts.action, 'GRANTED'),
          isNull(meetingCaptureConsentReceipts.revokedAt),
          gt(meetingCaptureConsentReceipts.expiresAt, input.now),
          eq(meetingCaptureDisclosures.version, disclosure.version),
          isNull(meetingCaptureDisclosures.revokedAt),
          lte(meetingCaptureDisclosures.publishedAt, input.now),
          or(
            isNull(meetingCaptureDisclosures.expiresAt),
            gt(meetingCaptureDisclosures.expiresAt, input.now),
          ),
        ),
      )
      .limit(1);
    return Boolean(receipt);
  }

  async acceptActiveDisclosure(input: {
    organizationId: string;
    userId: string;
    surface: 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION';
    clientSessionId: string;
    idempotencyKey: string;
    now: Date;
  }): Promise<PublicCaptureDisclosure> {
    return this.drizzle.db.transaction(async (tx) => {
      await this.requireMembership(tx, input.organizationId, input.userId);
      const [existing] = await tx
        .select()
        .from(meetingCaptureConsentReceipts)
        .where(
          and(
            eq(meetingCaptureConsentReceipts.organizationId, input.organizationId),
            eq(meetingCaptureConsentReceipts.idempotencyKey, input.idempotencyKey),
          ),
        )
        .limit(1)
        .for('update');
      const disclosure = await this.requireActiveDisclosure(tx, input.surface, input.now);
      if (existing) {
        if (
          existing.userId !== input.userId ||
          existing.surface !== input.surface ||
          existing.acceptedClientSessionId !== input.clientSessionId ||
          existing.disclosureId !== disclosure.id ||
          existing.action !== 'GRANTED' ||
          existing.revokedAt !== null ||
          !existing.expiresAt ||
          existing.expiresAt.getTime() <= input.now.getTime()
        ) {
          throw new CaptureRepositoryConflictError();
        }
        return this.mapDisclosure(disclosure);
      }
      const expiresAt =
        disclosure.expiresAt ?? new Date(input.now.getTime() + 365 * 24 * 60 * 60 * 1000);
      await tx.insert(meetingCaptureConsentReceipts).values({
        id: createId(),
        organizationId: input.organizationId,
        userId: input.userId,
        disclosureId: disclosure.id,
        surface: input.surface,
        acceptedClientSessionId: input.clientSessionId,
        action: 'GRANTED',
        disclosureVersion: disclosure.version,
        disclosureSha256: disclosure.sha256,
        idempotencyKey: input.idempotencyKey,
        source: input.surface.toLowerCase(),
        occurredAt: input.now,
        acceptedAt: input.now,
        expiresAt,
      });
      return this.mapDisclosure(disclosure);
    });
  }

  async reserveSessionCommand(input: Parameters<CaptureApiRepository['reserveSessionCommand']>[0]) {
    const payload = { reasonCode: input.reasonCode };
    const fingerprint = captureCommandFingerprint({
      type: input.type,
      target: { kind: 'SESSION', sessionId: input.sessionId },
      payloadVersion: 1,
      payload,
    });
    try {
      return await this.drizzle.db.transaction(async (tx) => {
        const membership = await this.requireMembership(tx, input.organizationId, input.userId);
        const existing = await this.findCommand(tx, input.organizationId, input.idempotencyKey);
        if (existing)
          return this.replay(existing, input.organizationId, input.idempotencyKey, fingerprint);
        const [session] = await tx
          .select()
          .from(meetingCaptureSessions)
          .where(
            and(
              eq(meetingCaptureSessions.id, input.sessionId),
              eq(meetingCaptureSessions.organizationId, input.organizationId),
            ),
          )
          .limit(1)
          .for('update');
        if (!session || (!input.canManage && session.createdBy !== input.userId)) {
          throw new CaptureRepositoryNotFoundError();
        }
        const allowed =
          (input.type === 'CANCEL' &&
            !['CANCELLED', 'COMPLETED', 'FAILED'].includes(session.status)) ||
          (input.type === 'RETRY' && ['FAILED', 'PARTIAL'].includes(session.status)) ||
          (input.type === 'REJOIN' && ['ACTIVE', 'FAILED', 'PARTIAL'].includes(session.status));
        if (!allowed) throw new CaptureRepositoryConflictError();
        const actor = reserveCaptureCommandActor(
          'WEB_USER',
          input.type,
          'SESSION',
          input.userId,
          {
            membershipId: membership.id,
            organizationId: membership.organizationId,
            userId: membership.userId,
          },
          input.organizationId,
        );
        const commandId = createId();
        await tx.insert(meetingCaptureCommands).values({
          id: commandId,
          organizationId: input.organizationId,
          sessionId: input.sessionId,
          ...actor,
          type: input.type,
          targetKind: 'SESSION',
          idempotencyKey: input.idempotencyKey,
          requestFingerprint: fingerprint,
          payloadVersion: 1,
          requestPayload: payload,
        });
        return { commandId, status: 'PENDING' as const, replayed: false, captureId: session.id };
      });
    } catch (error) {
      return this.recoverConcurrentReplay(
        error,
        input.organizationId,
        input.idempotencyKey,
        fingerprint,
      );
    }
  }

  async failUnstartedReservation(
    input: Parameters<CaptureApiRepository['failUnstartedReservation']>[0],
  ): Promise<boolean> {
    const now = new Date();
    const failed = await this.drizzle.db
      .update(meetingCaptureSessions)
      .set({
        status: 'FAILED',
        lastProviderCode: 'reservation_failed',
        lastProviderSubCode: input.failureCode,
        lastError: null,
        endedAt: now,
        updatedAt: now,
        version: sql`${meetingCaptureSessions.version} + 1`,
      })
      .where(
        and(
          eq(meetingCaptureSessions.id, input.sessionId),
          eq(meetingCaptureSessions.organizationId, input.organizationId),
          eq(meetingCaptureSessions.status, 'REQUESTED'),
          sql`not exists (
            select 1
            from ${meetingCaptureAttempts}
            where ${meetingCaptureAttempts.organizationId} = ${input.organizationId}
              and ${meetingCaptureAttempts.sessionId} = ${input.sessionId}
          )`,
          sql`not exists (
            select 1
            from ${meetingCaptureCommands}
            where ${meetingCaptureCommands.organizationId} = ${input.organizationId}
              and ${meetingCaptureCommands.sessionId} = ${input.sessionId}
              and ${meetingCaptureCommands.targetKind} = 'BOT_EXECUTION'
          )`,
        ),
      )
      .returning({ id: meetingCaptureSessions.id });
    return failed.length === 1;
  }

  async assertBotSessionAction(input: {
    organizationId: string;
    userId: string;
    canManage: boolean;
    sessionId: string;
    type: 'RETRY' | 'REJOIN';
  }): Promise<void> {
    const [session] = await this.drizzle.db
      .select({
        createdBy: meetingCaptureSessions.createdBy,
        status: meetingCaptureSessions.status,
      })
      .from(meetingCaptureSessions)
      .where(
        and(
          eq(meetingCaptureSessions.id, input.sessionId),
          eq(meetingCaptureSessions.organizationId, input.organizationId),
        ),
      )
      .limit(1);
    if (!session || (!input.canManage && session.createdBy !== input.userId)) {
      throw new CaptureRepositoryNotFoundError();
    }
    const allowed =
      (input.type === 'RETRY' && ['FAILED', 'PARTIAL'].includes(session.status)) ||
      (input.type === 'REJOIN' &&
        ['ACTIVE', 'FAILED', 'PARTIAL', 'REQUESTED'].includes(session.status));
    if (!allowed) throw new CaptureRepositoryConflictError();
  }

  async getCommand(organizationId: string, commandId: string) {
    const [row] = await this.drizzle.db
      .select()
      .from(meetingCaptureCommands)
      .where(
        and(
          eq(meetingCaptureCommands.id, commandId),
          eq(meetingCaptureCommands.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (!row) return null;
    const retryGuidance: 'WAIT' | 'RETRY_LATER' | 'NONE' =
      row.status === 'RETRY_PENDING' ? 'RETRY_LATER' : row.status === 'PENDING' ? 'WAIT' : 'NONE';
    return {
      commandId: row.id,
      type: row.type,
      status: row.status,
      retryable: row.status === 'PENDING' || row.status === 'RETRY_PENDING',
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      captureId: row.sessionId,
      retryGuidance,
    };
  }

  async listUpcoming(organizationId: string, userId: string, limit: number) {
    const rows = await this.drizzle.db
      .select()
      .from(meetingCaptureSessions)
      .where(
        and(
          eq(meetingCaptureSessions.organizationId, organizationId),
          eq(meetingCaptureSessions.createdBy, userId),
        ),
      )
      .orderBy(
        desc(meetingCaptureSessions.scheduledJoinAt),
        desc(meetingCaptureSessions.requestedAt),
      )
      .limit(limit);
    return rows.map((row) => this.mapSession(row));
  }

  async getCapture(organizationId: string, captureId: string) {
    const [row] = await this.drizzle.db
      .select()
      .from(meetingCaptureSessions)
      .where(
        and(
          eq(meetingCaptureSessions.id, captureId),
          eq(meetingCaptureSessions.organizationId, organizationId),
        ),
      )
      .limit(1);
    return row ? this.mapSession(row) : null;
  }

  async getNotes(organizationId: string, captureId: string) {
    const [row] = await this.drizzle.db
      .select()
      .from(meetingNotes)
      .where(
        and(
          eq(meetingNotes.organizationId, organizationId),
          eq(meetingNotes.captureSessionId, captureId),
        ),
      )
      .orderBy(desc(meetingNotes.version))
      .limit(1);
    return row
      ? {
          captureId,
          meetingId: row.meetingId,
          status: row.status,
          title: row.title,
          content: row.content,
          document: row.document,
          version: row.version,
          updatedAt: row.updatedAt.toISOString(),
        }
      : null;
  }

  private async requireMembership(tx: Transaction, organizationId: string, userId: string) {
    const [membership] = await tx
      .select()
      .from(members)
      .where(and(eq(members.organizationId, organizationId), eq(members.userId, userId)))
      .limit(1)
      // This is the per-user serialization boundary shared by policy override
      // creation and capture reservation. A concurrently-created USER override
      // therefore wins before an organization-default snapshot can commit.
      .for('update');
    if (!membership) throw new CaptureRepositoryNotFoundError();
    return membership;
  }

  private async requireEffectivePolicy(
    tx: Transaction,
    organizationId: string,
    userId: string,
    expected: CapturePolicyView,
  ) {
    const policies = await tx
      .select()
      .from(meetingCapturePolicies)
      .where(
        and(
          eq(meetingCapturePolicies.organizationId, organizationId),
          or(
            and(
              eq(meetingCapturePolicies.scope, 'USER'),
              eq(meetingCapturePolicies.userId, userId),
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
      !expected.id ||
      policy.id !== expected.id ||
      policy.version !== expected.version ||
      policy.mode === 'DISABLED' ||
      (policy.scope === 'USER' && policy.userId !== userId) ||
      (policy.scope === 'ORGANIZATION' && policy.userId !== null)
    ) {
      throw new CaptureRepositoryConsentError();
    }
    return policy;
  }

  private async requireActiveDisclosure(
    tx: Transaction,
    surface: 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION',
    now: Date,
  ) {
    const [disclosure] = await tx
      .select()
      .from(meetingCaptureDisclosures)
      .where(
        and(
          eq(meetingCaptureDisclosures.surface, surface),
          lte(meetingCaptureDisclosures.publishedAt, now),
          isNull(meetingCaptureDisclosures.revokedAt),
          or(
            isNull(meetingCaptureDisclosures.expiresAt),
            gt(meetingCaptureDisclosures.expiresAt, now),
          ),
        ),
      )
      .orderBy(desc(meetingCaptureDisclosures.publishedAt))
      .limit(1)
      .for('update');
    if (!disclosure) throw new CaptureRepositoryConsentError();
    return disclosure;
  }

  private async requireCurrentConsentReceipt(
    tx: Transaction,
    organizationId: string,
    userId: string,
    surface: 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION',
    clientSessionId: string,
    now: Date,
  ) {
    const disclosure = await this.requireActiveDisclosure(tx, surface, now);
    const [receipt] = await tx
      .select()
      .from(meetingCaptureConsentReceipts)
      .where(
        and(
          eq(meetingCaptureConsentReceipts.organizationId, organizationId),
          eq(meetingCaptureConsentReceipts.userId, userId),
          eq(meetingCaptureConsentReceipts.surface, surface),
          eq(meetingCaptureConsentReceipts.acceptedClientSessionId, clientSessionId),
          eq(meetingCaptureConsentReceipts.disclosureId, disclosure.id),
          eq(meetingCaptureConsentReceipts.action, 'GRANTED'),
          isNull(meetingCaptureConsentReceipts.revokedAt),
          gt(meetingCaptureConsentReceipts.expiresAt, now),
        ),
      )
      .orderBy(desc(meetingCaptureConsentReceipts.acceptedAt))
      .limit(1)
      .for('update');
    if (
      !receipt ||
      receipt.disclosureVersion !== disclosure.version ||
      receipt.disclosureSha256 !== disclosure.sha256 ||
      !receipt.acceptedAt
    ) {
      throw new CaptureRepositoryConsentError();
    }
    return receipt;
  }

  private findCommand(tx: Transaction, organizationId: string, idempotencyKey: string) {
    return tx
      .select()
      .from(meetingCaptureCommands)
      .where(
        and(
          eq(meetingCaptureCommands.organizationId, organizationId),
          eq(meetingCaptureCommands.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1)
      .for('update')
      .then(([row]) => row ?? null);
  }

  private replay(
    existing: typeof meetingCaptureCommands.$inferSelect,
    organizationId: string,
    idempotencyKey: string,
    requestFingerprint: string,
  ): CaptureCommandAck {
    try {
      resolveCaptureCommandReplay(existing, { organizationId, idempotencyKey, requestFingerprint });
    } catch {
      throw new CaptureRepositoryConflictError();
    }
    return {
      commandId: existing.id,
      status: existing.status,
      replayed: true,
      captureId: existing.sessionId,
    };
  }

  private async recoverConcurrentReplay(
    error: unknown,
    organizationId: string,
    idempotencyKey: string,
    requestFingerprint: string,
  ): Promise<CaptureCommandAck> {
    if (!this.hasDatabaseCode(error, '23505')) throw error;
    const [existing] = await this.drizzle.db
      .select()
      .from(meetingCaptureCommands)
      .where(
        and(
          eq(meetingCaptureCommands.organizationId, organizationId),
          eq(meetingCaptureCommands.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    if (!existing) throw new CaptureRepositoryConflictError();
    return this.replay(existing, organizationId, idempotencyKey, requestFingerprint);
  }

  private hasDatabaseCode(error: unknown, code: string): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
      if ('code' in current && current.code === code) return true;
      current = 'cause' in current ? current.cause : null;
    }
    return false;
  }

  private mapPolicy(row: typeof meetingCapturePolicies.$inferSelect): CapturePolicyView {
    return {
      id: row.id,
      scope: row.scope,
      mode: row.mode,
      botDisplayName: row.botDisplayName,
      captureVideo: row.captureVideo,
      retentionHours: row.retentionHours,
      joinLeadSeconds: row.joinLeadSeconds,
      consentVersion: row.consentVersion,
      version: row.version,
      updatedAt: row.updatedAt,
    };
  }

  private mapDisclosure(
    row: typeof meetingCaptureDisclosures.$inferSelect,
  ): PublicCaptureDisclosure {
    return {
      version: row.version,
      documentUrl: row.documentUrl,
      expiresAt: row.expiresAt?.toISOString() ?? null,
    };
  }

  private systemPolicy(): CapturePolicyView {
    return {
      id: null,
      scope: 'ORGANIZATION',
      mode: 'DISABLED',
      botDisplayName: 'Collabute Notetaker',
      captureVideo: false,
      retentionHours: 168,
      joinLeadSeconds: 0,
      consentVersion: null,
      version: 0,
      updatedAt: null,
    };
  }

  private mapSession(row: typeof meetingCaptureSessions.$inferSelect) {
    const host = (() => {
      try {
        return new URL(row.meetingUrl).hostname;
      } catch {
        return '';
      }
    })();
    const failureCodeCandidate = row.lastProviderSubCode ?? row.lastProviderCode ?? row.lastError;
    const failureCode =
      ['FAILED', 'PARTIAL'].includes(row.status) &&
      failureCodeCandidate &&
      /^[A-Za-z0-9_.:-]{1,128}$/.test(failureCodeCandidate)
        ? failureCodeCandidate
        : ['FAILED', 'PARTIAL'].includes(row.status)
          ? 'CAPTURE_FAILED'
          : null;
    const failureMessage = (() => {
      if (!failureCode) return null;
      if (failureCode === 'recording_permission_denied') {
        return 'Allow Collabute Notetaker to record in the meeting, then retry.';
      }
      if (failureCode.startsWith('provider_lookup_')) {
        return 'Collabute could not confirm the meeting bot state. Retry while the meeting is still open.';
      }
      if (failureCode === 'bot_reservation_failed') {
        return 'The notetaker was not sent to this meeting. Retry while the meeting is still open.';
      }
      if (row.status === 'PARTIAL') {
        return 'Some meeting content is available. Retry while the meeting is still open to capture the rest.';
      }
      return 'The notetaker could not complete this meeting. Retry while the meeting link is active.';
    })();
    return {
      id: row.id,
      meetingId: row.meetingId,
      meetingUrl: row.meetingUrl,
      calendarEventId: row.calendarEventId,
      platform: row.platform,
      source: row.source,
      status: row.status,
      meetingHost: host,
      failureCode,
      failureMessage,
      scheduledJoinAt: row.scheduledJoinAt?.toISOString() ?? null,
      requestedAt: row.requestedAt.toISOString(),
      startedAt: row.startedAt?.toISOString() ?? null,
      endedAt: row.endedAt?.toISOString() ?? null,
      version: row.version,
      allowedActions: this.publicActions(row.status),
      retryGuidance: ['FAILED', 'PARTIAL'].includes(row.status) ? 'RETRY_LATER' : 'NONE',
    };
  }

  private publicActions(status: string): readonly ('CANCEL' | 'RETRY' | 'REJOIN')[] {
    if (['CANCELLED', 'COMPLETED', 'FAILED', 'PARTIAL'].includes(status)) {
      return ['FAILED', 'PARTIAL'].includes(status) ? ['RETRY'] : [];
    }
    if (status === 'ACTIVE') return ['CANCEL', 'REJOIN'];
    return ['CANCEL'];
  }
}
