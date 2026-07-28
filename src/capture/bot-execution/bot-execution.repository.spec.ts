import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('BOT execution persistence contract', () => {
  const source = readFileSync(resolve(__dirname, 'bot-execution.repository.ts'), 'utf8');

  it('locks trusted tenant/session state before ownership, authority, and command writes', () => {
    expect(source).toContain('assertActiveClientSessionInTransaction');
    expect(source).toContain('assertActiveBrowserCompanionInstallationInTransaction');
    expect(source).toContain("input.provenance.surface === 'BROWSER_EXTENSION'");
    expect(source).toContain(
      'eq(meetingCaptureSessions.organizationId, input.provenance.organizationId)',
    );
    expect(source).toContain(
      'eq(meetingCaptureBotAuthorities.organizationId, input.provenance.organizationId)',
    );
    expect(source).toContain(
      'eq(meetingCaptureCommands.organizationId, input.provenance.organizationId)',
    );
    expect(source).toContain("ownerMode: 'BOT'");
  });

  it('persists only encrypted authority material and opaque command provenance', () => {
    expect(source).toContain('encryptedCapability: sealed.encryptedCapability');
    expect(source).toContain('capabilitySha256: sealed.capabilitySha256');
    expect(source).toContain("botExecutionKind: 'BOT_EXECUTION'");
    expect(source).toContain('assertCaptureCommandPayloadHasNoSecrets(payload)');
    expect(source).not.toContain('leaseToken: sealed.leaseToken');
    expect(source).not.toContain('authorization:');
  });

  it('uses an action-scoped server-derived intent key so terminal retries mint a fresh fenced generation', () => {
    expect(source).toContain('deriveBotExecutionIdempotencyKey');
    expect(source).toContain('normalizeBotExecutionIntent');
    expect(source).toContain('claimInTransaction enforces that fence under this TX');
    expect(source).toContain('BOT execution idempotency conflict');
  });

  it('rechecks live server consent and effective policy inside the authority transaction', () => {
    expect(source).toContain('assertCurrentBotConsentAndPolicyInTransaction');
    expect(source).toContain("policy.mode === 'DISABLED'");
    expect(source).toContain('isCaptureConsentPolicyCurrent({');
    expect(source).toContain('policyConsentVersion: policy.consentVersion');
    expect(source).toContain('disclosureVersion: disclosure.version');
    expect(source).toContain(
      'eq(meetingCaptureConsentReceipts.acceptedClientSessionId, input.clientSessionId)',
    );
    expect(source).toContain('isNull(meetingCaptureConsentReceipts.revokedAt)');
    expect(source).toContain('gt(meetingCaptureConsentReceipts.expiresAt, input.now)');
  });

  it('rechecks the persisted calendar session, policy, receipt, and disclosure for automation', () => {
    expect(source).toContain('assertCurrentCalendarAutomationConsentInTransaction');
    expect(source).toContain('session.calendarEventId !== input.calendarEventId');
    expect(source).toContain("!['HOSTED_ONLY', 'ALL_ELIGIBLE'].includes(policy.mode)");
    expect(source).toContain('eq(meetingCaptureConsentReceipts.id, session.consentReceiptId)');
    expect(source).toContain('eq(meetingCaptureDisclosures.id, receipt.disclosureId)');
  });

  it('reports replayed command metadata instead of manufacturing a new acknowledgement', () => {
    expect(source).toContain('status: replay.status');
    expect(source).toContain('replayed: true');
    expect(source).toContain('replayed: false');
  });

  it('converges a manual send onto an existing calendar bot execution for the occurrence', () => {
    expect(source).toContain("intent.action === 'MANUAL_CREATE'");
    expect(source).toContain('eq(meetingCaptureCommands.sessionId, input.sessionId)');
    expect(source).toContain("eq(meetingCaptureCommands.botExecutionKind, 'BOT_EXECUTION')");
    expect(source).toContain('existingExecution');
  });

  it('converges a calendar bot onto the meeting opened by desktop', () => {
    expect(source).toContain('externalId: calendarEvent?.id');
    expect(source).toContain('eq(meetings.externalId, calendarEvent.id)');
    expect(source).toContain('captureOccurrenceId: input.occurrenceId');
  });

  it('does not accept a client-selected mode or an unbounded intent key', () => {
    expect(source).not.toContain('input.intent.mode');
  });
});
