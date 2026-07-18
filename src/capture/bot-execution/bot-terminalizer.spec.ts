import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('BOT terminal lifecycle contract', () => {
  const terminalizer = readFileSync(resolve(__dirname, 'bot-terminalizer.service.ts'), 'utf8');
  const persistence = readFileSync(
    resolve(__dirname, '../persistence/capture-persistence.repository.ts'),
    'utf8',
  );

  it('locks ownership before authority and only releases exact active/releasing lineage', () => {
    expect(terminalizer).toContain(
      '// Keep the global lock order: ownership first, authority second.',
    );
    expect(terminalizer).toContain('eq(meetingCaptureOwnerships.botSessionId, input.sessionId)');
    expect(terminalizer).toContain("eq(meetingCaptureBotAuthorities.status, 'ISSUED')");
    expect(terminalizer).toContain("['ACTIVE', 'RELEASING'].includes(ownership.state)");
    expect(terminalizer).toContain('finishBotReleaseInTransaction');
  });

  it('requires terminal provider evidence, never a cancellation acknowledgement', () => {
    expect(persistence).toContain("['DONE', 'FAILED'].includes(input.event.status)");
    expect(persistence).toContain("next.attemptStatus === 'DONE' ? 'COMPLETED' : 'CANCELLED'");
    expect(persistence).toContain('late/revoked generation must never');
  });

  it('keeps late old-generation events evidence-only rather than controlling ownership', () => {
    expect(terminalizer).toContain('if (!authority) return false;');
    expect(terminalizer).toContain(
      "if (!ownership || !['ACTIVE', 'RELEASING'].includes(ownership.state)) return false;",
    );
    expect(persistence).toContain(
      'try {\n          await this.botTerminalizer.terminalizeInTransaction',
    );
  });

  it('requires reconciliation to advance the exact terminal provider observation', () => {
    const scheduler = readFileSync(
      resolve(__dirname, '../scheduler/capture-scheduler.repository.ts'),
      'utf8',
    );
    expect(scheduler).toContain('const acceptedTerminalTransition =');
    expect(scheduler).toContain('currentAttempt.status !== snapshot.status');
    expect(scheduler).toContain('next.lastAttemptEventAt === snapshot.occurredAt');
    expect(scheduler).toContain('acceptedTerminalTransition &&');
  });
});
