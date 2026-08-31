import { CaptureApiService } from './capture-api.service';
import type {
  CaptureApiRepository,
  CaptureEntitlementResolver,
  CapturePolicyView,
} from './capture-api.types';

const actor = {
  id: 'user-1',
  organizationId: 'org-1',
  email: 'user@example.com',
  role: 'member',
  permissions: ['meeting_capture:view', 'meeting_capture:use'],
  captureProvenance: {
    trusted: true as const,
    organizationId: 'org-1',
    userId: 'user-1',
    surface: 'WEB' as const,
    clientSessionId: 'client-session-1',
    installationIdSha256: null,
    membershipId: 'membership-1',
    provenanceVersion: 2,
    provenanceExpiresAt: new Date('2099-01-01T00:00:00.000Z'),
    requestId: null,
  },
};
const policy: CapturePolicyView = {
  id: 'policy-1',
  scope: 'USER',
  mode: 'ALL_ELIGIBLE',
  botDisplayName: 'Collabute Notetaker',
  captureVideo: false,
  retentionHours: 168,
  joinLeadSeconds: 0,
  consentVersion: 'v1',
  version: 1,
  updatedAt: new Date('2026-07-11T00:00:00.000Z'),
};

function setup(enabled = true) {
  const repository: jest.Mocked<CaptureApiRepository> = {
    getEffectivePolicy: jest.fn().mockResolvedValue({
      source: 'USER_OVERRIDE',
      effective: policy,
      organizationDefault: null,
      userOverride: policy,
    }),
    updatePolicy: jest.fn(),
    reserveManual: jest.fn().mockResolvedValue({
      commandId: 'command-1',
      status: 'PENDING',
      replayed: false,
      captureId: 'capture-1',
    }),
    failUnstartedReservation: jest.fn().mockResolvedValue(true),
    reserveSessionCommand: jest.fn().mockResolvedValue({
      commandId: 'command-2',
      status: 'PENDING',
      replayed: false,
    }),
    assertBotSessionAction: jest.fn().mockResolvedValue(undefined),
    getActiveDisclosure: jest.fn().mockResolvedValue({
      version: 'v1',
      documentUrl: 'https://collabute.ai/legal/meeting-capture-v1',
      expiresAt: null,
    }),
    acceptActiveDisclosure: jest.fn().mockResolvedValue({
      version: 'v1',
      documentUrl: 'https://collabute.ai/legal/meeting-capture-v1',
      expiresAt: null,
    }),
    hasCurrentConsent: jest.fn().mockResolvedValue(true),
    getCommand: jest.fn().mockResolvedValue(null),
    listUpcoming: jest.fn().mockResolvedValue([]),
    getCapture: jest.fn().mockResolvedValue(null),
    getNotes: jest.fn().mockResolvedValue(null),
  };
  const entitlements: jest.Mocked<CaptureEntitlementResolver> = {
    resolve: jest.fn().mockResolvedValue({ allowed: true }),
  };
  const botReservations = {
    reserve: jest.fn().mockResolvedValue({
      commandId: 'bot-command-1',
      authorityId: 'authority-1',
      ownershipId: 'ownership-1',
      occurrenceId: 'occurrence-1',
      generation: 1,
      status: 'PENDING',
      replayed: false,
    }),
  };
  return {
    repository,
    entitlements,
    botReservations,
    service: new CaptureApiService(repository, entitlements, { enabled }, botReservations),
  };
}

describe('CaptureApiService', () => {
  it('fails closed for a legacy or expired capture surface before any repository read', async () => {
    const { service, repository } = setup();
    await expect(
      service.getEffectivePolicy({ ...actor, captureProvenance: undefined }),
    ).rejects.toMatchObject({
      code: 'CAPTURE_FORBIDDEN',
    });
    expect(repository.getEffectivePolicy).not.toHaveBeenCalled();
  });

  it('returns a narrow readiness contract without provider or ownership internals', async () => {
    const { service } = setup();
    await expect(service.getPublicReadiness(actor)).resolves.toEqual({
      trustedSurface: 'WEB',
      rolloutEnabled: true,
      permissionGranted: true,
      entitlement: 'ALLOWED',
      calendar: 'NOT_REQUIRED_FOR_MANUAL',
      policyMode: 'ALL_ELIGIBLE',
      consentRequired: false,
      disclosure: {
        version: 'v1',
        documentUrl: 'https://collabute.ai/legal/meeting-capture-v1',
        expiresAt: null,
      },
      supportedPlatforms: ['GOOGLE_MEET', 'ZOOM'],
      actions: ['CREATE_MANUAL', 'VIEW', 'CANCEL', 'RETRY', 'REJOIN'],
    });
  });

  it('accepts only the server-selected disclosure using trusted surface and client session', async () => {
    const { service, repository } = setup();
    await expect(service.acceptCurrentDisclosure(actor, 'consent-request-123')).resolves.toEqual({
      version: 'v1',
      documentUrl: 'https://collabute.ai/legal/meeting-capture-v1',
      expiresAt: null,
    });
    expect(repository.acceptActiveDisclosure).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        userId: 'user-1',
        surface: 'WEB',
        clientSessionId: 'client-session-1',
        idempotencyKey: 'consent-request-123',
      }),
    );
  });

  it('does not reuse a consent receipt accepted by another trusted client session', async () => {
    const { service, repository } = setup();
    repository.hasCurrentConsent.mockImplementation(
      async (input) => input.clientSessionId === 'client-session-1',
    );
    const otherClientSession = {
      ...actor,
      captureProvenance: { ...actor.captureProvenance, clientSessionId: 'client-session-2' },
    };

    await expect(
      service.createManual(otherClientSession, 'manual-request-456', {
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
      }),
    ).rejects.toMatchObject({ code: 'CAPTURE_CONSENT_REQUIRED' });

    expect(repository.hasCurrentConsent).toHaveBeenCalledWith(
      expect.objectContaining({ clientSessionId: 'client-session-2' }),
    );
    expect(repository.reserveManual).not.toHaveBeenCalled();
  });

  it('is inert and fails closed while disabled', async () => {
    const { service, repository } = setup(false);
    await expect(service.getEffectivePolicy(actor)).rejects.toMatchObject({
      code: 'CAPTURE_DISABLED',
    });
    expect(repository.getEffectivePolicy).not.toHaveBeenCalled();
  });

  it('reserves canonical manual capture as a durable command', async () => {
    const { service, repository, botReservations } = setup();
    await expect(
      service.createManual(actor, 'manual-request-123', {
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        calendarEventId: 'calendar-event-1',
      }),
    ).resolves.toEqual({
      commandId: 'bot-command-1',
      status: 'PENDING',
      replayed: false,
      captureId: 'capture-1',
    });
    expect(repository.reserveManual).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        userId: 'user-1',
        surface: 'WEB',
        clientSessionId: 'client-session-1',
        platform: 'GOOGLE_MEET',
        calendarEventId: 'calendar-event-1',
      }),
    );
    expect(botReservations.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'capture-1',
        intent: { action: 'MANUAL_CREATE', idempotencyKey: 'manual-request-123' },
      }),
    );
  });

  it('reserves a joined browser Meet through the same bot authority and marks its source', async () => {
    const { service, repository, botReservations } = setup();
    const browserActor = {
      ...actor,
      captureProvenance: {
        ...actor.captureProvenance,
        surface: 'BROWSER_EXTENSION' as const,
        clientSessionId: 'browser-installation-1',
        installationIdSha256: 'a'.repeat(64),
      },
    };
    await expect(
      service.createBrowser(browserActor, 'browser-request-123', {
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        signedInEmail: 'user@example.com',
      }),
    ).resolves.toMatchObject({ captureId: 'capture-1' });
    expect(repository.reserveManual).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'BROWSER',
        surface: 'BROWSER_EXTENSION',
        clientSessionId: 'browser-installation-1',
        platform: 'GOOGLE_MEET',
      }),
    );
    expect(botReservations.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        intent: { action: 'MANUAL_CREATE', idempotencyKey: 'browser-request-123' },
      }),
    );
  });

  it('terminalizes an unstarted browser reservation when BOT authority creation fails', async () => {
    const { service, repository, botReservations } = setup();
    botReservations.reserve.mockRejectedValueOnce(
      Object.assign(new Error('ownership constraint rejected the browser surface'), {
        code: '23514',
        constraint: 'capture_ownerships_surface_mode_check',
      }),
    );
    const browserActor = {
      ...actor,
      captureProvenance: {
        ...actor.captureProvenance,
        surface: 'BROWSER_EXTENSION' as const,
        clientSessionId: 'browser-installation-1',
        installationIdSha256: 'a'.repeat(64),
      },
    };

    await expect(
      service.createBrowser(browserActor, 'browser-request-failed', {
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        signedInEmail: 'user@example.com',
      }),
    ).rejects.toMatchObject({ code: 'CAPTURE_CONFLICT' });
    expect(repository.failUnstartedReservation).toHaveBeenCalledWith({
      organizationId: 'org-1',
      sessionId: 'capture-1',
      failureCode: 'bot_reservation_failed',
    });
  });

  it('accepts a current installation-bound browser disclosure independently of the web policy disclosure version', async () => {
    const { service, repository } = setup();
    repository.getActiveDisclosure.mockResolvedValue({
      version: 'privacy-2026-07-browser-speakers',
      documentUrl: 'https://collabute.ai/privacy-policy',
      expiresAt: null,
    });
    repository.hasCurrentConsent.mockResolvedValue(true);
    const browserActor = {
      ...actor,
      captureProvenance: {
        ...actor.captureProvenance,
        surface: 'BROWSER_EXTENSION' as const,
        clientSessionId: 'browser-installation-1',
        installationIdSha256: 'a'.repeat(64),
      },
    };

    await expect(
      service.createBrowser(browserActor, 'browser-request-cross-surface-consent', {
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        signedInEmail: 'user@example.com',
      }),
    ).resolves.toMatchObject({ captureId: 'capture-1' });
    expect(repository.hasCurrentConsent).toHaveBeenCalledWith(
      expect.objectContaining({
        surface: 'BROWSER_EXTENSION',
        clientSessionId: 'browser-installation-1',
      }),
    );
  });

  it('does not auto-capture browser meetings when the policy is not automatic', async () => {
    const { service, repository } = setup();
    repository.getEffectivePolicy.mockResolvedValue({
      source: 'USER_OVERRIDE',
      effective: { ...policy, mode: 'HOSTED_ONLY' },
      organizationDefault: null,
      userOverride: { ...policy, mode: 'HOSTED_ONLY' },
    });
    const browserActor = {
      ...actor,
      captureProvenance: {
        ...actor.captureProvenance,
        surface: 'BROWSER_EXTENSION' as const,
        clientSessionId: 'browser-installation-1',
        installationIdSha256: 'a'.repeat(64),
      },
    };
    await expect(
      service.createBrowser(browserActor, 'browser-request-123', {
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        signedInEmail: 'user@example.com',
      }),
    ).rejects.toMatchObject({ code: 'CAPTURE_CONFLICT' });
    expect(repository.reserveManual).not.toHaveBeenCalled();
  });

  it('does not auto-capture when the signed-in Google account is not the paired Collabute account', async () => {
    const { service, repository } = setup();
    const browserActor = {
      ...actor,
      email: 'work@collabute.ai',
      captureProvenance: {
        ...actor.captureProvenance,
        surface: 'BROWSER_EXTENSION' as const,
        clientSessionId: 'browser-installation-1',
        installationIdSha256: 'a'.repeat(64),
      },
    };
    await expect(
      service.createBrowser(browserActor, 'browser-request-identity', {
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        signedInEmail: 'muperdev@gmail.com',
      }),
    ).rejects.toMatchObject({ code: 'CAPTURE_FORBIDDEN' });
    expect(repository.reserveManual).not.toHaveBeenCalled();
  });

  it('returns the durable bot command when a concurrent browser event reuses a capture session', async () => {
    const { service, repository, botReservations } = setup();
    repository.reserveManual.mockResolvedValue({
      commandId: 'legacy-placeholder',
      status: 'PENDING',
      replayed: true,
      captureId: 'capture-1',
    });
    botReservations.reserve.mockResolvedValue({
      commandId: 'bot-command-existing',
      authorityId: 'authority-1',
      ownershipId: 'ownership-1',
      occurrenceId: 'occurrence-1',
      generation: 1,
      status: 'PENDING',
      replayed: true,
    });
    const browserActor = {
      ...actor,
      captureProvenance: {
        ...actor.captureProvenance,
        surface: 'BROWSER_EXTENSION' as const,
        clientSessionId: 'browser-installation-1',
        installationIdSha256: 'a'.repeat(64),
      },
    };

    await expect(
      service.createBrowser(browserActor, 'browser-request-456', {
        meetingUrl: 'https://meet.google.com/abc-defg-hij',
        signedInEmail: 'user@example.com',
      }),
    ).resolves.toMatchObject({
      commandId: 'bot-command-existing',
      captureId: 'capture-1',
      replayed: true,
    });
    expect(botReservations.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'capture-1' }),
    );
  });

  it('rejects non-direct and non-canonical URLs before persistence', async () => {
    const { service, repository } = setup();
    await expect(
      service.createManual(actor, 'manual-request-123', {
        meetingUrl: 'https://meet.google.com/not-a-meeting',
      }),
    ).rejects.toMatchObject({ code: 'CAPTURE_INVALID_MEETING_URL' });
    expect(repository.reserveManual).not.toHaveBeenCalled();
  });

  it('allows only cancel as a user command and routes retry/rejoin through BOT authority reservation', async () => {
    const { service, repository, botReservations } = setup();
    await service.cancel(actor, 'session-1', 'cancel-request-123');
    await service.retry(actor, 'session-1', 'retry-request-123');
    await service.rejoin(actor, 'session-1', 'rejoin-request-123');
    expect(repository.reserveSessionCommand.mock.calls.map(([input]) => input.type)).toEqual([
      'CANCEL',
    ]);
    expect(repository.assertBotSessionAction).toHaveBeenCalledTimes(2);
    expect(botReservations.reserve).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        sessionId: 'session-1',
        intent: { action: 'RETRY', idempotencyKey: 'retry-request-123' },
      }),
    );
    expect(botReservations.reserve).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sessionId: 'session-1',
        intent: { action: 'REJOIN', idempotencyKey: 'rejoin-request-123' },
      }),
    );
    expect(repository.getEffectivePolicy).toHaveBeenCalledTimes(2);
    expect(repository.hasCurrentConsent).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['revoked receipt', () => ({ consent: false, policy: undefined })],
    ['expired receipt', () => ({ consent: false, policy: undefined })],
    [
      'disabled policy',
      () => ({ consent: undefined, policy: { ...policy, mode: 'DISABLED' as const } }),
    ],
    [
      'policy/disclosure version mismatch',
      () => ({ consent: undefined, policy: { ...policy, consentVersion: 'v2' } }),
    ],
  ])(
    'denies BOT retry before authority reservation when the %s is not current',
    async (_case, change) => {
      const { service, repository, botReservations } = setup();
      const state = change();
      if (state.consent === false) repository.hasCurrentConsent.mockResolvedValue(false);
      if (state.policy) {
        repository.getEffectivePolicy.mockResolvedValue({
          source: 'USER_OVERRIDE',
          effective: state.policy,
          organizationDefault: null,
          userOverride: state.policy,
        });
      }

      await expect(service.retry(actor, 'session-1', `retry-${_case}`)).rejects.toMatchObject({
        code: 'CAPTURE_CONSENT_REQUIRED',
      });
      expect(botReservations.reserve).not.toHaveBeenCalled();
    },
  );

  it('returns the durable BOT command status and replay acknowledgement exactly', async () => {
    const { service, botReservations } = setup();
    botReservations.reserve.mockResolvedValueOnce({
      commandId: 'bot-command-replayed',
      authorityId: 'authority-1',
      ownershipId: 'ownership-1',
      occurrenceId: 'occurrence-1',
      generation: 1,
      status: 'PROCESSING',
      replayed: true,
    });

    await expect(service.retry(actor, 'session-1', 'retry-request-123')).resolves.toEqual({
      commandId: 'bot-command-replayed',
      status: 'PROCESSING',
      replayed: true,
      captureId: 'session-1',
    });
  });

  it('fails entitlement closed before retry/rejoin reservation', async () => {
    const { service, entitlements } = setup();
    entitlements.resolve.mockRejectedValueOnce(new Error('gateway down'));
    await expect(service.retry(actor, 'session-1', 'retry-request-123')).rejects.toMatchObject({
      code: 'CAPTURE_TRANSIENT_FAILURE',
    });
  });
});
