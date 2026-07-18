import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  assertCaptureBotAttemptLineage,
  assertCaptureBotExecutionCommandFence,
} from './meeting-capture-bot-authority.contracts';
import { deriveCaptureCommandActorKind } from './meeting-capture.contracts';

describe('gateway BOT_EXECUTION schema parity', () => {
  it('keeps the server-only BOT execution marker and attempt lineage fences', () => {
    const schema = readFileSync(resolve(__dirname, 'meeting-capture.ts'), 'utf8');

    for (const contract of [
      "botExecutionKind: text('bot_execution_kind')",
      'capture_commands_bot_execution_shape_check',
      "botAuthorityId: text('bot_authority_id')",
      "botOccurrenceId: text('bot_occurrence_id')",
      "botOwnershipGeneration: integer('bot_ownership_generation')",
      'capture_attempts_session_bot_occurrence_tenant_fk',
      'capture_attempts_bot_authority_fence_tenant_fk',
      'capture_attempts_bot_authority_binding_check',
    ]) {
      expect(schema).toContain(contract);
    }
  });

  it('accepts only a system session BOT_EXECUTION dispatch and matching attempt lineage', () => {
    expect(deriveCaptureCommandActorKind('BOT_EXECUTION', 'REJOIN', 'SESSION')).toBe('SYSTEM');
    expect(() =>
      assertCaptureBotExecutionCommandFence({
        botAuthorityId: 'authority_1',
        occurrenceId: 'occurrence_1',
        expectedOwnershipGeneration: 1,
        actorKind: 'SYSTEM',
        targetKind: 'SESSION',
        type: 'REJOIN',
        botExecutionKind: 'BOT_EXECUTION',
        sessionId: 'session_1',
        calendarEventId: null,
      }),
    ).not.toThrow();
    expect(() =>
      assertCaptureBotExecutionCommandFence({
        botAuthorityId: 'authority_1',
        occurrenceId: 'occurrence_1',
        expectedOwnershipGeneration: 1,
        actorKind: 'USER',
        targetKind: 'SESSION',
        type: 'REJOIN',
        botExecutionKind: 'BOT_EXECUTION',
        sessionId: 'session_1',
        calendarEventId: null,
      }),
    ).toThrow('Capture bot authority command fence is invalid');
    expect(() =>
      assertCaptureBotAttemptLineage({
        organizationId: 'org_1',
        sessionId: 'session_1',
        sessionOccurrenceId: 'occurrence_1',
        botAuthorityId: 'authority_1',
        botOccurrenceId: 'occurrence_1',
        botOwnershipGeneration: 1,
      }),
    ).not.toThrow();
    expect(() =>
      assertCaptureBotAttemptLineage({
        organizationId: 'org_1',
        sessionId: 'session_1',
        sessionOccurrenceId: 'occurrence_1',
        botAuthorityId: 'authority_1',
        botOccurrenceId: 'other_occurrence',
        botOwnershipGeneration: 1,
      }),
    ).toThrow('Capture bot attempt lineage is invalid');
  });
});
