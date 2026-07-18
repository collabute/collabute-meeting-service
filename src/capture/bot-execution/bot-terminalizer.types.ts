import type { CaptureOwnershipTransaction } from '../ownership/ownership.repository';

export const BOT_TERMINALIZER = Symbol('BOT_TERMINALIZER');

export interface BotTerminalizer {
  terminalizeInTransaction(
    tx: CaptureOwnershipTransaction,
    input: {
      organizationId: string;
      sessionId: string;
      attemptId: string;
      botAuthorityId: string | null;
      botOccurrenceId: string | null;
      botOwnershipGeneration: number | null;
      terminalState: 'COMPLETED' | 'CANCELLED';
      now: Date;
    },
  ): Promise<boolean>;
}
