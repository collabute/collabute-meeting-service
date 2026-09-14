import { captureCommandFingerprint } from '../../database/schema/meeting-capture.contracts';
import {
  deriveBotExecutionIdempotencyKey,
  normalizeBotExecutionIntent,
} from './bot-execution.intent';

describe('BOT execution action intent', () => {
  const key = 'retry-request-123';

  it('replays only an exact action and HTTP idempotency intent', () => {
    const exact = normalizeBotExecutionIntent({ action: 'RETRY', idempotencyKey: key });
    expect(
      deriveBotExecutionIdempotencyKey({
        organizationId: 'org-1',
        sessionId: 'session-1',
        intent: exact,
      }),
    ).toBe(
      deriveBotExecutionIdempotencyKey({
        organizationId: 'org-1',
        sessionId: 'session-1',
        intent: exact,
      }),
    );
  });

  it('separates a terminal retry/rejoin from the prior action and tenant/session scope', () => {
    const retry = normalizeBotExecutionIntent({ action: 'RETRY', idempotencyKey: key });
    const rejoin = normalizeBotExecutionIntent({ action: 'REJOIN', idempotencyKey: key });
    const base = deriveBotExecutionIdempotencyKey({
      organizationId: 'org-1',
      sessionId: 'session-1',
      intent: retry,
    });
    expect(
      deriveBotExecutionIdempotencyKey({
        organizationId: 'org-1',
        sessionId: 'session-1',
        intent: rejoin,
      }),
    ).not.toBe(base);
    expect(
      deriveBotExecutionIdempotencyKey({
        organizationId: 'org-2',
        sessionId: 'session-1',
        intent: retry,
      }),
    ).not.toBe(base);
    expect(
      deriveBotExecutionIdempotencyKey({
        organizationId: 'org-1',
        sessionId: 'session-2',
        intent: retry,
      }),
    ).not.toBe(base);
  });

  it('derives a distinct server-only intent for calendar automation', () => {
    const automated = normalizeBotExecutionIntent({
      action: 'CALENDAR_AUTOMATION',
      idempotencyKey: key,
    });
    expect(automated.reasonCode).toBe('AUTOMATIC_POLICY');
    expect(() =>
      captureCommandFingerprint({
        type: 'REJOIN',
        target: { kind: 'SESSION', sessionId: 'session-1' },
        payloadVersion: 1,
        payload: { reasonCode: automated.reasonCode },
      }),
    ).not.toThrow();
    expect(
      deriveBotExecutionIdempotencyKey({
        organizationId: 'org-1',
        sessionId: 'session-1',
        intent: automated,
      }),
    ).not.toBe(
      deriveBotExecutionIdempotencyKey({
        organizationId: 'org-1',
        sessionId: 'session-1',
        intent: normalizeBotExecutionIntent({ action: 'MANUAL_CREATE', idempotencyKey: key }),
      }),
    );
  });

  it('allows only server-known actions and bounded header keys', () => {
    expect(() =>
      normalizeBotExecutionIntent({ action: 'BOT' as never, idempotencyKey: key }),
    ).toThrow('BOT execution intent action is invalid');
    expect(() =>
      normalizeBotExecutionIntent({ action: 'RETRY', idempotencyKey: ' short ' }),
    ).toThrow('BOT execution intent idempotency key is invalid');
  });
});
