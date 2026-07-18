import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import {
  meetingCaptureAttempts,
  meetingCaptureBotAuthorities,
  meetingCaptureOwnerships,
} from '../../database';
import type { CaptureOwnershipTransaction } from '../ownership/ownership.repository';
import { CaptureOwnershipRepository } from '../ownership/ownership.repository';
import { CaptureBotAuthoritySealer } from './bot-authority-keyring';
import type { BotTerminalizer } from './bot-terminalizer.types';

/** Provider terminal evidence may release only the exact BOT generation that created the attempt. */
@Injectable()
export class BotTerminalizerService implements BotTerminalizer {
  constructor(
    private readonly ownership: CaptureOwnershipRepository,
    private readonly authorities: CaptureBotAuthoritySealer,
  ) {}

  async terminalizeInTransaction(
    tx: CaptureOwnershipTransaction,
    input: Parameters<BotTerminalizer['terminalizeInTransaction']>[1],
  ): Promise<boolean> {
    if (!input.botAuthorityId || !input.botOccurrenceId || !input.botOwnershipGeneration)
      return false;
    const [attempt] = await tx
      .select({
        id: meetingCaptureAttempts.id,
        botAuthorityId: meetingCaptureAttempts.botAuthorityId,
        botOccurrenceId: meetingCaptureAttempts.botOccurrenceId,
        botOwnershipGeneration: meetingCaptureAttempts.botOwnershipGeneration,
      })
      .from(meetingCaptureAttempts)
      .where(
        and(
          eq(meetingCaptureAttempts.id, input.attemptId),
          eq(meetingCaptureAttempts.organizationId, input.organizationId),
          eq(meetingCaptureAttempts.sessionId, input.sessionId),
          eq(meetingCaptureAttempts.botAuthorityId, input.botAuthorityId),
          eq(meetingCaptureAttempts.botOccurrenceId, input.botOccurrenceId),
          eq(meetingCaptureAttempts.botOwnershipGeneration, input.botOwnershipGeneration),
        ),
      )
      .limit(1)
      .for('update');
    if (!attempt) return false;
    // Keep the global lock order: ownership first, authority second.
    const [ownership] = await tx
      .select()
      .from(meetingCaptureOwnerships)
      .where(
        and(
          eq(meetingCaptureOwnerships.organizationId, input.organizationId),
          eq(meetingCaptureOwnerships.occurrenceId, input.botOccurrenceId),
          eq(meetingCaptureOwnerships.generation, input.botOwnershipGeneration),
          eq(meetingCaptureOwnerships.ownerMode, 'BOT'),
          eq(meetingCaptureOwnerships.botSessionId, input.sessionId),
        ),
      )
      .limit(1)
      .for('update');
    if (!ownership || !['ACTIVE', 'RELEASING'].includes(ownership.state)) return false;
    const [authority] = await tx
      .select()
      .from(meetingCaptureBotAuthorities)
      .where(
        and(
          eq(meetingCaptureBotAuthorities.id, input.botAuthorityId),
          eq(meetingCaptureBotAuthorities.organizationId, input.organizationId),
          eq(meetingCaptureBotAuthorities.occurrenceId, input.botOccurrenceId),
          eq(meetingCaptureBotAuthorities.ownershipId, ownership.id),
          eq(meetingCaptureBotAuthorities.generation, input.botOwnershipGeneration),
          eq(meetingCaptureBotAuthorities.status, 'ISSUED'),
        ),
      )
      .limit(1)
      .for('update');
    if (!authority) return false;
    const leaseToken = this.authorities.unseal({
      organizationId: input.organizationId,
      occurrenceId: input.botOccurrenceId,
      ownershipId: ownership.id,
      generation: input.botOwnershipGeneration,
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
      now: input.now,
    });
    return this.ownership.finishBotReleaseInTransaction(tx, {
      organizationId: input.organizationId,
      occurrenceId: input.botOccurrenceId,
      ownershipId: ownership.id,
      generation: input.botOwnershipGeneration,
      sessionId: input.sessionId,
      leaseToken,
      terminalState: input.terminalState,
      now: input.now,
    });
  }
}
