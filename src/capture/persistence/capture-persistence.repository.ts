import { Inject, Injectable, Optional } from '@nestjs/common';
import { and, desc, eq, like, lt } from 'drizzle-orm';
import { DrizzleService } from '../../database';
import {
  createId,
  meetingCaptureArtifacts,
  meetingCaptureAttempts,
  meetingCaptureSessions,
  meetingCaptureTranscriptIngestionJobs,
  meetingCaptureWebhookEvents,
} from '../../database/schema';
import { reduceCaptureProviderEvent } from '../state/capture-state.reducer';
import type {
  CaptureAggregateState,
  CaptureArtifactSnapshot,
  CaptureArtifactStatus,
  CaptureArtifactType,
  CaptureAttemptStatus,
  CaptureSessionStatus,
} from '../contracts/capture.types';
import type {
  CaptureWebhookIngestResult,
  CaptureWebhookStore,
  VerifiedCaptureWebhookInput,
} from './capture-persistence.types';
import { CaptureAttemptNotFoundError } from './capture-persistence.types';
import { BOT_TERMINALIZER, type BotTerminalizer } from '../bot-execution/bot-terminalizer.types';

@Injectable()
export class CapturePersistenceRepository implements CaptureWebhookStore {
  constructor(
    private readonly drizzle: DrizzleService,
    @Optional() @Inject(BOT_TERMINALIZER) private readonly botTerminalizer?: BotTerminalizer,
  ) {}

  async ingestVerifiedWebhook(
    input: VerifiedCaptureWebhookInput,
  ): Promise<CaptureWebhookIngestResult> {
    const [identity] = await this.drizzle.db
      .select({
        attemptId: meetingCaptureAttempts.id,
        sessionId: meetingCaptureAttempts.sessionId,
        organizationId: meetingCaptureAttempts.organizationId,
      })
      .from(meetingCaptureAttempts)
      .where(
        and(
          eq(meetingCaptureAttempts.provider, input.provider),
          eq(meetingCaptureAttempts.providerAttemptId, input.providerAttemptId),
        ),
      )
      .limit(1);

    if (!identity) throw new CaptureAttemptNotFoundError();

    return this.drizzle.db.transaction(async (tx) => {
      const webhookEventId = createId();
      const [claimed] = await tx
        .insert(meetingCaptureWebhookEvents)
        .values({
          id: webhookEventId,
          organizationId: identity.organizationId,
          sessionId: identity.sessionId,
          attemptId: identity.attemptId,
          provider: input.provider,
          providerEventId: input.providerEventId,
          eventType: input.eventType,
          rawStatusCode: input.event.kind === 'UNKNOWN' ? input.event.rawCode : undefined,
          rawStatusSubCode: input.event.kind === 'UNKNOWN' ? input.event.rawSubCode : undefined,
          payload: input.payload,
          payloadSha256: input.payloadSha256,
          signatureTimestamp: input.signatureTimestamp,
          occurredAt: new Date(input.event.occurredAt),
        })
        .onConflictDoNothing({
          target: [
            meetingCaptureWebhookEvents.provider,
            meetingCaptureWebhookEvents.providerEventId,
          ],
        })
        .returning({ id: meetingCaptureWebhookEvents.id });

      if (!claimed) return { status: 'duplicate' };

      const [attempt] = await tx
        .select({
          id: meetingCaptureAttempts.id,
          organizationId: meetingCaptureAttempts.organizationId,
          sessionId: meetingCaptureAttempts.sessionId,
          status: meetingCaptureAttempts.status,
          rawStatusCode: meetingCaptureAttempts.rawStatusCode,
          rawStatusSubCode: meetingCaptureAttempts.rawStatusSubCode,
          botAuthorityId: meetingCaptureAttempts.botAuthorityId,
          botOccurrenceId: meetingCaptureAttempts.botOccurrenceId,
          botOwnershipGeneration: meetingCaptureAttempts.botOwnershipGeneration,
        })
        .from(meetingCaptureAttempts)
        .where(
          and(
            eq(meetingCaptureAttempts.id, identity.attemptId),
            eq(meetingCaptureAttempts.organizationId, identity.organizationId),
            eq(meetingCaptureAttempts.sessionId, identity.sessionId),
          ),
        )
        .limit(1)
        .for('update');
      const [session] = await tx
        .select({
          id: meetingCaptureSessions.id,
          organizationId: meetingCaptureSessions.organizationId,
          status: meetingCaptureSessions.status,
          requiredArtifactTypes: meetingCaptureSessions.requiredArtifactTypes,
          fatalObserved: meetingCaptureSessions.fatalObserved,
        })
        .from(meetingCaptureSessions)
        .where(
          and(
            eq(meetingCaptureSessions.id, identity.sessionId),
            eq(meetingCaptureSessions.organizationId, identity.organizationId),
          ),
        )
        .limit(1)
        .for('update');
      if (!attempt || !session) throw new CaptureAttemptNotFoundError();

      if (input.event.kind === 'UNKNOWN') {
        await tx
          .update(meetingCaptureWebhookEvents)
          .set({ processingStatus: 'IGNORED', processedAt: new Date() })
          .where(
            and(
              eq(meetingCaptureWebhookEvents.id, webhookEventId),
              eq(meetingCaptureWebhookEvents.organizationId, identity.organizationId),
            ),
          );
        return { status: 'ignored', webhookEventId };
      }

      const priorArtifacts = await tx
        .select()
        .from(meetingCaptureArtifacts)
        .where(
          and(
            eq(meetingCaptureArtifacts.sessionId, identity.sessionId),
            eq(meetingCaptureArtifacts.organizationId, identity.organizationId),
          ),
        );
      const [lastAttemptEvent] = await tx
        .select({ occurredAt: meetingCaptureWebhookEvents.occurredAt })
        .from(meetingCaptureWebhookEvents)
        .where(
          and(
            eq(meetingCaptureWebhookEvents.attemptId, identity.attemptId),
            eq(meetingCaptureWebhookEvents.organizationId, identity.organizationId),
            eq(meetingCaptureWebhookEvents.processingStatus, 'PROCESSED'),
            like(meetingCaptureWebhookEvents.eventType, 'bot.%'),
          ),
        )
        .orderBy(desc(meetingCaptureWebhookEvents.occurredAt))
        .limit(1);

      const state: CaptureAggregateState = {
        sessionStatus: session.status as CaptureSessionStatus,
        attemptStatus: attempt.status as CaptureAttemptStatus,
        ...(lastAttemptEvent
          ? { lastAttemptEventAt: lastAttemptEvent.occurredAt.toISOString() }
          : {}),
        rawAttemptCode: attempt.rawStatusCode,
        ...(attempt.rawStatusSubCode ? { rawAttemptSubCode: attempt.rawStatusSubCode } : {}),
        artifacts: Object.fromEntries(
          priorArtifacts.map((artifact) => [
            `${artifact.type}:${artifact.providerArtifactId}`,
            {
              id: `${artifact.type}:${artifact.providerArtifactId}`,
              providerArtifactId: artifact.providerArtifactId,
              ...(artifact.providerRecordingId
                ? { providerRecordingId: artifact.providerRecordingId }
                : {}),
              type: artifact.type as CaptureArtifactType,
              status: artifact.status as CaptureArtifactStatus,
              occurredAt: artifact.occurredAt.toISOString(),
              rawCode: artifact.rawStatusCode,
              ...(artifact.rawStatusSubCode ? { rawSubCode: artifact.rawStatusSubCode } : {}),
            } satisfies CaptureArtifactSnapshot,
          ]),
        ),
        requiredArtifactTypes: session.requiredArtifactTypes as CaptureArtifactType[],
        fatalObserved: session.fatalObserved,
      };
      const next = reduceCaptureProviderEvent(state, input.event);
      const cancellationDominant =
        session.status === 'CANCEL_REQUESTED' || session.status === 'CANCELLED';
      const attemptEventAccepted =
        input.event.kind === 'ATTEMPT_STATUS' &&
        next !== state &&
        next.lastAttemptEventAt === input.event.occurredAt;

      if (attemptEventAccepted && input.event.kind === 'ATTEMPT_STATUS') {
        await tx
          .update(meetingCaptureAttempts)
          .set({
            status: next.attemptStatus,
            rawStatusCode: input.event.rawCode,
            rawStatusSubCode: input.event.rawSubCode ?? null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(meetingCaptureAttempts.id, identity.attemptId),
              eq(meetingCaptureAttempts.organizationId, identity.organizationId),
              eq(meetingCaptureAttempts.sessionId, identity.sessionId),
            ),
          );
      }

      if (
        input.event.kind === 'ARTIFACT_STATUS' &&
        next.artifacts[input.event.artifact.id] === input.event.artifact
      ) {
        await this.upsertArtifact(tx as never, identity, webhookEventId, input.event.artifact);
      }

      await tx
        .update(meetingCaptureSessions)
        .set({
          status: cancellationDominant ? session.status : next.sessionStatus,
          lastProviderCode:
            attemptEventAccepted && input.event.kind === 'ATTEMPT_STATUS'
              ? input.event.rawCode
              : undefined,
          lastProviderSubCode:
            attemptEventAccepted && input.event.kind === 'ATTEMPT_STATUS'
              ? (input.event.rawSubCode ?? null)
              : undefined,
          fatalObserved: session.fatalObserved || next.fatalObserved,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(meetingCaptureSessions.id, identity.sessionId),
            eq(meetingCaptureSessions.organizationId, identity.organizationId),
            eq(meetingCaptureSessions.status, session.status),
          ),
        );
      await tx
        .update(meetingCaptureWebhookEvents)
        .set({ processingStatus: 'PROCESSED', processedAt: new Date() })
        .where(
          and(
            eq(meetingCaptureWebhookEvents.id, webhookEventId),
            eq(meetingCaptureWebhookEvents.organizationId, identity.organizationId),
          ),
        );
      if (
        this.botTerminalizer &&
        attemptEventAccepted &&
        input.event.kind === 'ATTEMPT_STATUS' &&
        ['DONE', 'FAILED'].includes(input.event.status) &&
        attempt.botAuthorityId &&
        attempt.botOccurrenceId &&
        attempt.botOwnershipGeneration
      ) {
        try {
          await this.botTerminalizer.terminalizeInTransaction(tx as never, {
            organizationId: identity.organizationId,
            sessionId: identity.sessionId,
            attemptId: attempt.id,
            botAuthorityId: attempt.botAuthorityId,
            botOccurrenceId: attempt.botOccurrenceId,
            botOwnershipGeneration: attempt.botOwnershipGeneration,
            terminalState: next.attemptStatus === 'DONE' ? 'COMPLETED' : 'CANCELLED',
            now: new Date(),
          });
        } catch {
          // Evidence is still durable; a late/revoked generation must never
          // take control of the current ownership row.
        }
      }
      return { status: 'accepted', webhookEventId };
    });
  }

  private async upsertArtifact(
    tx: Pick<DrizzleService['db'], 'update' | 'insert'>,
    identity: { organizationId: string; sessionId: string; attemptId: string },
    webhookEventId: string,
    artifact: CaptureArtifactSnapshot,
  ): Promise<void> {
    const occurredAt = new Date(artifact.occurredAt);
    const now = new Date();
    await tx
      .update(meetingCaptureArtifacts)
      .set({
        webhookEventId,
        status: artifact.status,
        rawStatusCode: artifact.rawCode,
        rawStatusSubCode: artifact.rawSubCode ?? null,
        providerRecordingId: artifact.providerRecordingId,
        occurredAt,
        availableAt: artifact.status === 'AVAILABLE' ? now : undefined,
        updatedAt: now,
      })
      .where(
        and(
          eq(meetingCaptureArtifacts.provider, 'recall'),
          eq(meetingCaptureArtifacts.providerArtifactId, artifact.providerArtifactId),
          eq(meetingCaptureArtifacts.organizationId, identity.organizationId),
          lt(meetingCaptureArtifacts.occurredAt, occurredAt),
        ),
      );
    await tx
      .insert(meetingCaptureArtifacts)
      .values({
        id: createId(),
        organizationId: identity.organizationId,
        sessionId: identity.sessionId,
        attemptId: identity.attemptId,
        webhookEventId,
        provider: 'recall',
        providerArtifactId: artifact.providerArtifactId,
        providerRecordingId: artifact.providerRecordingId,
        type: artifact.type,
        status: artifact.status,
        rawStatusCode: artifact.rawCode,
        rawStatusSubCode: artifact.rawSubCode,
        occurredAt,
        availableAt: artifact.status === 'AVAILABLE' ? now : undefined,
      })
      .onConflictDoNothing({
        target: [meetingCaptureArtifacts.provider, meetingCaptureArtifacts.providerArtifactId],
      });

    // The queue record is created in this same webhook transaction. Replay is
    // guarded by its tenant/artifact unique key, so an AVAILABLE retry cannot
    // create a second ingestion worker or race a later artifact status update.
    if (
      artifact.status !== 'AVAILABLE' ||
      artifact.type !== 'TRANSCRIPT' ||
      !artifact.providerRecordingId
    ) {
      return;
    }
    const [persisted] = await (tx as any)
      .select({
        id: meetingCaptureArtifacts.id,
        providerRecordingId: meetingCaptureArtifacts.providerRecordingId,
        status: meetingCaptureArtifacts.status,
      })
      .from(meetingCaptureArtifacts)
      .where(
        and(
          eq(meetingCaptureArtifacts.provider, 'recall'),
          eq(meetingCaptureArtifacts.providerArtifactId, artifact.providerArtifactId),
          eq(meetingCaptureArtifacts.organizationId, identity.organizationId),
          eq(meetingCaptureArtifacts.sessionId, identity.sessionId),
          eq(meetingCaptureArtifacts.attemptId, identity.attemptId),
        ),
      )
      .limit(1)
      .for('update');
    if (!persisted || persisted.status !== 'AVAILABLE' || !persisted.providerRecordingId) return;
    await tx
      .insert(meetingCaptureTranscriptIngestionJobs)
      .values({
        id: createId(),
        organizationId: identity.organizationId,
        sessionId: identity.sessionId,
        attemptId: identity.attemptId,
        artifactId: persisted.id,
        providerRecordingId: persisted.providerRecordingId,
        status: 'PENDING',
        nextRunAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [
          meetingCaptureTranscriptIngestionJobs.organizationId,
          meetingCaptureTranscriptIngestionJobs.artifactId,
        ],
      });
  }
}
