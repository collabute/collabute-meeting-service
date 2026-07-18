import { Injectable } from '@nestjs/common';
import { CaptureOwnershipRepository } from './ownership.repository';
import type {
  BotOwnershipMetadata,
  CaptureOwnershipClaim,
  TrustedCaptureProvenance,
} from './ownership.types';

export interface FencedBotProviderAttempt {
  providerAttemptId: string;
  botSessionId: string;
}

@Injectable()
export class BotOwnershipFence {
  constructor(private readonly ownership: CaptureOwnershipRepository) {}

  metadata(claim: CaptureOwnershipClaim): BotOwnershipMetadata {
    return {
      ownershipOccurrenceId: claim.occurrenceId,
      ownershipGeneration: String(claim.generation),
      ownershipMode: 'BOT',
    };
  }

  async createProviderAttempt(input: {
    claim: CaptureOwnershipClaim;
    create: (metadata: BotOwnershipMetadata) => Promise<FencedBotProviderAttempt>;
    compensateCancel: (attempt: FencedBotProviderAttempt) => Promise<void>;
    provenance: TrustedCaptureProvenance;
    now: Date;
  }): Promise<FencedBotProviderAttempt> {
    const attempt = await input.create(this.metadata(input.claim));
    try {
      await this.ownership.activate({
        organizationId: input.claim.organizationId,
        occurrenceId: input.claim.occurrenceId,
        ownerMode: 'BOT',
        generation: input.claim.generation,
        botSessionId: attempt.botSessionId,
        leaseToken: input.claim.leaseToken,
        provenance: input.provenance,
        now: input.now,
      });
      return attempt;
    } catch (error) {
      await input.compensateCancel(attempt);
      throw error;
    }
  }

  async assertActive(input: {
    claim: Pick<CaptureOwnershipClaim, 'organizationId' | 'occurrenceId' | 'generation'>;
    botSessionId: string;
    now: Date;
  }): Promise<void> {
    await this.ownership.assertFence(
      {
        organizationId: input.claim.organizationId,
        occurrenceId: input.claim.occurrenceId,
        ownerMode: 'BOT',
        generation: input.claim.generation,
        botSessionId: input.botSessionId,
      },
      input.now,
    );
  }

  async handoffToLocal(input: {
    claim: CaptureOwnershipClaim;
    botSessionId: string;
    provenance: TrustedCaptureProvenance;
    cancelAndConfirm: () => Promise<void>;
    now: Date;
  }): Promise<void> {
    await this.ownership.beginBotToLocalRelease({
      organizationId: input.claim.organizationId,
      occurrenceId: input.claim.occurrenceId,
      ownerMode: 'BOT',
      generation: input.claim.generation,
      botSessionId: input.botSessionId,
      leaseToken: input.claim.leaseToken,
      provenance: input.provenance,
      now: input.now,
    });
    await input.cancelAndConfirm();
    await this.ownership.finishRelease({
      organizationId: input.claim.organizationId,
      occurrenceId: input.claim.occurrenceId,
      ownerMode: 'BOT',
      generation: input.claim.generation,
      botSessionId: input.botSessionId,
      leaseToken: input.claim.leaseToken,
      terminalState: 'CANCELLED',
      provenance: input.provenance,
      reason: 'USER_REQUESTED',
      now: input.now,
    });
  }
}
