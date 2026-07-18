import { Injectable } from '@nestjs/common';
import { assertCaptureCommandOwnershipFence } from '../../database/schema/meeting-capture.contracts';
import type { ClaimedCaptureCommand } from '../persistence/capture-command.repository';
import { CaptureOwnershipRepository } from './ownership.repository';

@Injectable()
export class BotCommandOwnershipGuard {
  constructor(private readonly ownership: CaptureOwnershipRepository) {}

  async assertClaim(
    command: ClaimedCaptureCommand,
    options: { enforced: boolean; shadow: boolean; now: Date },
  ): Promise<boolean> {
    assertCaptureCommandOwnershipFence({
      type: command.type,
      targetKind: command.targetKind,
      occurrenceId: command.occurrenceId,
      expectedOwnershipGeneration: command.expectedOwnershipGeneration,
    });
    if (command.occurrenceId === null || command.expectedOwnershipGeneration === null) {
      if (options.shadow || !options.enforced) return false;
      throw new Error('Legacy capture command is denied by ownership enforcement');
    }
    if (command.type === 'PLAN' && command.expectedOwnershipGeneration === 0) return true;
    await this.ownership.assertFence(
      {
        organizationId: command.organizationId,
        occurrenceId: command.occurrenceId,
        ownerMode: 'BOT',
        generation: command.expectedOwnershipGeneration,
        ...(command.sessionId ? { botSessionId: command.sessionId } : {}),
      },
      options.now,
    );
    return true;
  }
}
