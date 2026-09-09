jest.mock('../../database', () => ({}));
jest.mock('../../database/schema/utils', () => ({ createId: () => 'test-id' }));

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CAPTURE_HEARTBEAT_INTERVAL_MS,
  CAPTURE_OWNERSHIP_LEASE_MS,
  CAPTURE_OWNERSHIP_RECOVERY_GRACE_MS,
  claimCaptureOwnership,
  heartbeatCaptureOwnership,
  recoverCaptureOwnership,
  recoverCaptureOwnershipAtomically,
  resolvePreferredCaptureMode,
} from '../../database/schema/meeting-capture.contracts';
import { BotOwnershipFence } from './bot-ownership-fence';
import { BotCommandOwnershipGuard } from './bot-command-fence';
import { assertTrustedBotProvenance } from './trusted-provenance';
import { CaptureOwnershipService, SAFE_OFF_OWNERSHIP_ROLLOUT } from './ownership.service';

const token = 't'.repeat(32);
const replacement = 'r'.repeat(32);

describe('ownership-backed meeting processing', () => {
  it('advances and enqueues processing inside audio finalization without websocket redispatch', () => {
    const repositorySource = readFileSync(resolve(__dirname, 'ownership.repository.ts'), 'utf8');
    const websocketSource = readFileSync(
      resolve(__dirname, '..', '..', 'websocket', 'websocket.gateway.ts'),
      'utf8',
    );
    const ownershipBranchStart = websocketSource.indexOf(
      'if (meeting.captureOccurrenceId && client.data.captureProvenance && payload.ownership)',
    );
    const ownershipBranch = websocketSource.slice(
      ownershipBranchStart,
      websocketSource.indexOf('} else {', ownershipBranchStart),
    );

    expect(repositorySource).toContain(
      'activeProcessingGeneration: sql`${meetings.activeProcessingGeneration} + 1`',
    );
    expect(repositorySource).toContain('await enqueueMeetingProcessingInTransaction(tx, {');
    expect(ownershipBranch).toContain('finishLocalAudioEnd');
    expect(ownershipBranch).not.toContain('endMeeting');
  });
});
const now = new Date('2026-07-11T00:00:00.000Z');

describe('capture ownership core', () => {
  it('treats a browser companion as a web bot surface', () => {
    expect(
      resolvePreferredCaptureMode({
        surface: 'BROWSER_EXTENSION',
        cohortKey: 'browser-installation-1',
      }),
    ).toMatchObject({ mode: 'BOT', decisionSource: 'SURFACE_DEFAULT' });
  });

  it('revalidates a browser companion against its paired installation, not a web client session', async () => {
    const repository = {
      assertActiveBrowserCompanionInstallation: jest.fn().mockResolvedValue({ id: 'browser-1' }),
      assertActiveClientSession: jest.fn(),
    };
    const service = new CaptureOwnershipService(repository as never);
    const provenance = {
      trusted: true as const,
      organizationId: 'org-1',
      userId: 'user-1',
      membershipId: 'member-1',
      clientSessionId: 'browser-1',
      provenanceVersion: 2,
      provenanceExpiresAt: new Date('2099-01-01T00:00:00.000Z'),
      surface: 'BROWSER_EXTENSION' as const,
      installationIdSha256: 'b'.repeat(64),
      requestId: 'request-1',
    };

    await expect(service.assertTrustedProvenance(provenance)).resolves.toEqual(provenance);
    expect(repository.assertActiveBrowserCompanionInstallation).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'browser-1',
        organizationId: 'org-1',
        userId: 'user-1',
        membershipId: 'member-1',
        installationIdSha256: 'b'.repeat(64),
        version: 2,
      }),
    );
    expect(repository.assertActiveClientSession).not.toHaveBeenCalled();
  });

  it('pins the 15/45/90 timing boundaries', () => {
    expect(CAPTURE_HEARTBEAT_INTERVAL_MS).toBe(15_000);
    expect(CAPTURE_OWNERSHIP_LEASE_MS).toBe(45_000);
    expect(CAPTURE_OWNERSHIP_RECOVERY_GRACE_MS).toBe(90_000);
    const claimed = claimCaptureOwnership(null, {
      expectedGeneration: 0,
      ownerMode: 'BOT',
      ownerSurface: 'WEB',
      leaseToken: token,
      now,
    });
    expect(() =>
      heartbeatCaptureOwnership(claimed, {
        expectedGeneration: 1,
        leaseToken: token,
        now: new Date(now.getTime() + 45_000),
      }),
    ).toThrow('stale');
    const identified = {
      ...claimed,
      ownershipId: 'own-1',
      organizationId: 'org-1',
      occurrenceId: 'occ-1',
    };
    expect(() =>
      recoverCaptureOwnership(identified, {
        ownershipId: 'own-1',
        organizationId: 'org-1',
        occurrenceId: 'occ-1',
        observedGeneration: 1,
        ownerMode: 'BOT',
        ownerSurface: 'WEB',
        replacementLeaseToken: replacement,
        now: new Date(now.getTime() + 45_000 + 90_000 - 1),
      }),
    ).toThrow('grace');
    expect(
      recoverCaptureOwnership(identified, {
        ownershipId: 'own-1',
        organizationId: 'org-1',
        occurrenceId: 'occ-1',
        observedGeneration: 1,
        ownerMode: 'BOT',
        ownerSurface: 'WEB',
        replacementLeaseToken: replacement,
        now: new Date(now.getTime() + 45_000 + 90_000),
      }).generation,
    ).toBe(2);
  });

  it('allows only one of 100 tokenless recovery CAS racers', async () => {
    const current = {
      ...claimCaptureOwnership(null, {
        expectedGeneration: 0,
        ownerMode: 'BOT',
        ownerSurface: 'WEB',
        leaseToken: token,
        now,
      }),
      ownershipId: 'own-1',
      organizationId: 'org-1',
      occurrenceId: 'occ-1',
    };
    let won = false;
    const settled = await Promise.allSettled(
      Array.from({ length: 100 }, (_, index) =>
        recoverCaptureOwnershipAtomically({
          current,
          proposal: {
            ownershipId: 'own-1',
            organizationId: 'org-1',
            occurrenceId: 'occ-1',
            observedGeneration: 1,
            ownerMode: 'BOT',
            ownerSurface: 'WEB',
            replacementLeaseToken: `${String(index).padStart(3, '0')}${'r'.repeat(29)}`,
            now: new Date(now.getTime() + 135_000),
          },
          compareAndSwap: async () => {
            if (won) return false;
            won = true;
            return true;
          },
        }),
      ),
    );
    expect(settled.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  });

  it('rejects cross-mode recovery and LEGACY bot provenance', () => {
    const current = {
      ...claimCaptureOwnership(null, {
        expectedGeneration: 0,
        ownerMode: 'BOT',
        ownerSurface: 'WEB',
        leaseToken: token,
        now,
      }),
      ownershipId: 'own-1',
      organizationId: 'org-1',
      occurrenceId: 'occ-1',
    };
    expect(() =>
      recoverCaptureOwnership(current, {
        ownershipId: 'own-1',
        organizationId: 'org-1',
        occurrenceId: 'occ-1',
        observedGeneration: 1,
        ownerMode: 'LOCAL_SYSTEM_AUDIO',
        ownerSurface: 'DESKTOP',
        replacementLeaseToken: replacement,
        now: new Date(now.getTime() + 135_000),
      }),
    ).toThrow('cross-mode handoff');
    expect(() =>
      assertTrustedBotProvenance({
        trusted: true,
        organizationId: 'org-1',
        userId: 'user-1',
        membershipId: 'member-1',
        clientSessionId: 'capture-session-1',
        provenanceVersion: 1,
        provenanceExpiresAt: new Date('2099-01-01T00:00:00.000Z'),
        surface: 'LEGACY',
        installationIdSha256: null,
        requestId: null,
      } as never),
    ).toThrow('Trusted bot capture provenance');
  });

  it('compensates a provider create when activation loses ownership', async () => {
    const ownership = {
      activate: jest.fn().mockRejectedValue(new Error('CAS lost')),
    };
    const fence = new BotOwnershipFence(ownership as never);
    const attempt = { providerAttemptId: 'provider-1', botSessionId: 'session-1' };
    const compensate = jest.fn().mockResolvedValue(undefined);
    await expect(
      fence.createProviderAttempt({
        claim: {
          ownershipId: 'own-1',
          organizationId: 'org-1',
          occurrenceId: 'occ-1',
          canonicalTargetSha256: 'a'.repeat(64),
          state: 'CLAIMED',
          ownerMode: 'BOT',
          ownerSurface: 'WEB',
          generation: 1,
          leaseExpiresAt: new Date(now.getTime() + 45_000),
          leaseToken: token,
        },
        create: async () => attempt,
        compensateCancel: compensate,
        provenance: {
          trusted: true,
          organizationId: 'org-1',
          userId: 'user-1',
          membershipId: 'member-1',
          clientSessionId: 'capture-session-1',
          provenanceVersion: 1,
          provenanceExpiresAt: new Date('2099-01-01T00:00:00.000Z'),
          surface: 'WEB',
          installationIdSha256: null,
          requestId: 'request-1',
        },
        now,
      }),
    ).rejects.toThrow('CAS lost');
    expect(compensate).toHaveBeenCalledWith(attempt);
  });

  it('allows legacy commands only in shadow and denies them when enforced', async () => {
    const guard = new BotCommandOwnershipGuard({ assertFence: jest.fn() } as never);
    const legacy = {
      commandId: 'command-1',
      organizationId: 'org-1',
      sessionId: null,
      calendarEventId: null,
      occurrenceId: null,
      expectedOwnershipGeneration: null,
      actorUserId: null,
      type: 'PLAN',
      targetKind: 'MANUAL',
      idempotencyKey: 'key',
      requestPayload: { meetingUrl: 'https://meet.google.com/abc-defg-hij' },
      leaseGeneration: 1,
    } as const;
    await expect(guard.assertClaim(legacy, { enforced: false, shadow: true, now })).resolves.toBe(
      false,
    );
    await expect(guard.assertClaim(legacy, { enforced: true, shadow: false, now })).rejects.toThrow(
      'Legacy capture command',
    );
  });

  it('keeps shadow mode provider-safe while duplicate calendar copies converge', async () => {
    const repository = {
      loadPreferenceAndControls: jest.fn().mockResolvedValue({ preference: null, controls: null }),
      resolveOccurrence: jest.fn().mockResolvedValue({ id: 'occurrence-1' }),
    };
    const service = new CaptureOwnershipService(repository as never, SAFE_OFF_OWNERSHIP_ROLLOUT);
    const provenance = {
      trusted: true,
      organizationId: 'org-1',
      userId: 'user-1',
      membershipId: 'member-1',
      clientSessionId: 'capture-session-1',
      provenanceVersion: 1,
      provenanceExpiresAt: new Date('2099-01-01T00:00:00.000Z'),
      surface: 'WEB',
      installationIdSha256: null,
      requestId: 'request-1',
    } as const;
    const occurrence = {
      organizationId: 'ignored',
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
      scheduledAnchor: now,
      desiredMode: 'BOT',
      decisionSource: 'SURFACE_DEFAULT',
    } as const;
    const first = await service.resolveDecision({
      provenance,
      occurrence,
      cohortKey: 'stable-key',
    });
    const second = await service.resolveDecision({
      provenance,
      occurrence,
      cohortKey: 'stable-key',
    });
    expect(first.occurrenceId).toBe(second.occurrenceId);
    expect(first.providerAllowed).toBe(false);
    await expect(
      service.claimBot({
        provenance,
        occurrenceId: first.occurrenceId,
        canonicalTargetSha256: 'a'.repeat(64),
        expectedGeneration: 0,
        decision: first,
        now,
      }),
    ).resolves.toBeNull();
  });

  it('honors the persisted all-eligible policy for an explicit desktop bot action', async () => {
    const repository = {
      loadPreferenceAndControls: jest.fn().mockResolvedValue({ preference: null, controls: null }),
      resolveOccurrence: jest.fn().mockResolvedValue({ id: 'occurrence-1' }),
    };
    const service = new CaptureOwnershipService(repository as never, {
      masterEnabled: true,
      shadowMode: false,
      providerEnabled: true,
      webBotEnabled: true,
      desktopBotEnabled: true,
    });
    const provenance = {
      trusted: true,
      organizationId: 'org-1',
      userId: 'user-1',
      membershipId: 'member-1',
      clientSessionId: 'desktop-session-1',
      provenanceVersion: 1,
      provenanceExpiresAt: new Date('2099-01-01T00:00:00.000Z'),
      surface: 'DESKTOP',
      installationIdSha256: null,
      requestId: 'request-1',
    } as const;
    const decision = await service.resolveDecision({
      provenance,
      cohortKey: provenance.clientSessionId,
      allowOptedInDesktopBot: true,
      occurrence: {
        organizationId: provenance.organizationId,
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        scheduledAnchor: now,
        desiredMode: 'BOT',
        decisionSource: 'USER_PREFERENCE',
      },
    });

    expect(decision).toMatchObject({
      mode: 'BOT',
      decisionSource: 'USER_PREFERENCE',
      providerAllowed: true,
    });
  });

  it('uses explicit two-phase bot release and never recovers cross-mode', async () => {
    const order: string[] = [];
    const ownership = {
      beginBotToLocalRelease: jest.fn(async () => {
        order.push('RELEASING');
      }),
      finishRelease: jest.fn(async () => {
        order.push('RELEASED');
      }),
    };
    const fence = new BotOwnershipFence(ownership as never);
    await fence.handoffToLocal({
      claim: {
        ownershipId: 'own-1',
        organizationId: 'org-1',
        occurrenceId: 'occ-1',
        canonicalTargetSha256: 'a'.repeat(64),
        state: 'ACTIVE',
        ownerMode: 'BOT',
        ownerSurface: 'WEB',
        generation: 1,
        leaseExpiresAt: new Date(now.getTime() + 45_000),
        leaseToken: token,
      },
      botSessionId: 'session-1',
      provenance: {
        trusted: true,
        organizationId: 'org-1',
        userId: 'user-1',
        membershipId: 'member-1',
        clientSessionId: 'capture-session-1',
        provenanceVersion: 1,
        provenanceExpiresAt: new Date('2099-01-01T00:00:00.000Z'),
        surface: 'WEB',
        installationIdSha256: null,
        requestId: 'request-1',
      },
      cancelAndConfirm: async () => {
        order.push('PROVIDER_CANCELLED');
      },
      now,
    });
    expect(order).toEqual(['RELEASING', 'PROVIDER_CANCELLED', 'RELEASED']);
  });
});
