import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import {
  DrizzleService,
  meetingCaptureBotAuthorities,
  meetingCaptureOwnerships,
} from '../../database';
import { CaptureOwnershipRepository } from '../ownership/ownership.repository';
import type { ClaimedCaptureCommand } from '../persistence/capture-command.repository';
import { CaptureBotAuthoritySealer } from './bot-authority-keyring';
import type { BotAuthorityLifecycle } from './bot-authority-lifecycle.types';

/**
 * The opaque authority is unsealed only while a fenced command is about to
 * invoke the provider path. It never becomes command payload, Recall metadata,
 * provider idempotency, or an exception/log string.
 */
@Injectable()
export class BotAuthorityLifecycleService implements BotAuthorityLifecycle {
  constructor(
    private readonly drizzle: DrizzleService,
    private readonly ownership: CaptureOwnershipRepository,
    private readonly authorities: CaptureBotAuthoritySealer,
  ) {}

  async run<T>(
    command: ClaimedCaptureCommand,
    now: Date,
    invokeProvider: () => Promise<T>,
  ): Promise<T> {
    if (
      command.botExecutionKind !== 'BOT_EXECUTION' ||
      !command.botAuthorityId ||
      !command.occurrenceId ||
      !command.expectedOwnershipGeneration ||
      !command.sessionId
    ) {
      throw new Error('BOT execution command fence is missing');
    }
    const [authority] = await this.drizzle.db
      .select()
      .from(meetingCaptureBotAuthorities)
      .where(
        and(
          eq(meetingCaptureBotAuthorities.id, command.botAuthorityId),
          eq(meetingCaptureBotAuthorities.organizationId, command.organizationId),
          eq(meetingCaptureBotAuthorities.occurrenceId, command.occurrenceId),
          eq(meetingCaptureBotAuthorities.generation, command.expectedOwnershipGeneration),
        ),
      )
      .limit(1);
    const [ownership] = await this.drizzle.db
      .select()
      .from(meetingCaptureOwnerships)
      .where(
        and(
          eq(meetingCaptureOwnerships.id, authority?.ownershipId ?? ''),
          eq(meetingCaptureOwnerships.organizationId, command.organizationId),
          eq(meetingCaptureOwnerships.occurrenceId, command.occurrenceId),
          eq(meetingCaptureOwnerships.generation, command.expectedOwnershipGeneration),
          eq(meetingCaptureOwnerships.botSessionId, command.sessionId),
        ),
      )
      .limit(1);
    if (!authority || !ownership || ownership.state === 'RELEASING') {
      throw new Error('BOT execution authority is stale');
    }
    const leaseToken = this.authorities.unseal({
      organizationId: command.organizationId,
      occurrenceId: command.occurrenceId,
      ownershipId: ownership.id,
      generation: command.expectedOwnershipGeneration,
      ownershipLeaseTokenSha256: ownership.leaseTokenSha256,
      ownershipOwnerMode: ownership.ownerMode,
      ownershipState: ownership.state,
      ownershipLeaseExpiresAt: ownership.leaseExpiresAt,
      authority: {
        organizationId: authority.organizationId,
        occurrenceId: authority.occurrenceId,
        ownershipId: authority.ownershipId,
        generation: authority.generation,
        status: authority.status,
        encryptedCapability: authority.encryptedCapability,
        encryptionKeyId: authority.encryptionKeyId,
        capabilitySha256: authority.capabilitySha256,
        expiresAt: authority.expiresAt,
        revokedAt: authority.revokedAt,
      },
      now,
    });
    // The raw token remains local to these ownership mutations and the callback.
    if (ownership.state === 'CLAIMED') {
      await this.ownership.activate({
        organizationId: command.organizationId,
        occurrenceId: command.occurrenceId,
        ownerMode: 'BOT',
        botSessionId: command.sessionId,
        generation: command.expectedOwnershipGeneration,
        leaseToken,
        provenance: {
          trusted: true,
          organizationId: command.organizationId,
          userId: ownership.ownerUserIdSnapshot ?? 'system',
          membershipId: 'system',
          clientSessionId: 'system',
          provenanceVersion: 1,
          provenanceExpiresAt: new Date(now.getTime() + 60_000),
          surface: 'AUTOMATION',
          installationIdSha256: null,
          requestId: null,
        },
        now,
      });
    } else {
      await this.ownership.heartbeat({
        organizationId: command.organizationId,
        occurrenceId: command.occurrenceId,
        ownerMode: 'BOT',
        botSessionId: command.sessionId,
        generation: command.expectedOwnershipGeneration,
        leaseToken,
        now,
      });
    }
    return invokeProvider();
  }
}
