import { createHash } from 'node:crypto';
import type { BotExecutionIntent } from './bot-execution.types';

export interface NormalizedBotExecutionIntent {
  action: BotExecutionIntent['action'];
  idempotencyKey: string;
  reasonCode: 'USER_REQUESTED' | 'PROVIDER_RETRY' | 'RECOVERY' | 'AUTOMATIC_POLICY';
}

/**
 * The public header is never stored. This produces the durable command key
 * from the tenant, session, server-selected route action, and exact header.
 */
export function normalizeBotExecutionIntent(
  input: BotExecutionIntent,
): NormalizedBotExecutionIntent {
  if (
    typeof input?.idempotencyKey !== 'string' ||
    input.idempotencyKey !== input.idempotencyKey.trim() ||
    input.idempotencyKey.length < 8 ||
    input.idempotencyKey.length > 128
  ) {
    throw new Error('BOT execution intent idempotency key is invalid');
  }
  switch (input.action) {
    case 'MANUAL_CREATE':
      return { ...input, reasonCode: 'USER_REQUESTED' };
    case 'RETRY':
      return { ...input, reasonCode: 'PROVIDER_RETRY' };
    case 'REJOIN':
      return { ...input, reasonCode: 'RECOVERY' };
    case 'CALENDAR_AUTOMATION':
      return { ...input, reasonCode: 'AUTOMATIC_POLICY' };
    default:
      throw new Error('BOT execution intent action is invalid');
  }
}

export function deriveBotExecutionIdempotencyKey(input: {
  organizationId: string;
  sessionId: string;
  intent: NormalizedBotExecutionIntent;
}): string {
  return createHash('sha256')
    .update(
      `bot-execution:v2:${input.organizationId}:${input.sessionId}:${input.intent.action}:${input.intent.idempotencyKey}`,
    )
    .digest('hex');
}
