jest.mock('../../database', () => ({
  DrizzleService: class DrizzleService {},
  meetingCapturePolicies: {
    organizationId: 'policy.organizationId',
    scope: 'policy.scope',
    userId: 'policy.userId',
  },
  meetingCaptureConsentReceipts: {
    organizationId: 'receipt.organizationId',
    userId: 'receipt.userId',
    disclosureVersion: 'receipt.disclosureVersion',
    action: 'receipt.action',
    revokedAt: 'receipt.revokedAt',
    expiresAt: 'receipt.expiresAt',
    occurredAt: 'receipt.occurredAt',
  },
}));

import { CalendarCaptureAuthorizationResolver } from './calendar-capture-authorization.resolver';

class Query<T> implements PromiseLike<T[]> {
  constructor(private readonly rows: T[]) {}
  from(): this {
    return this;
  }
  where(): this {
    return this;
  }
  orderBy(): this {
    return this;
  }
  limit(): this {
    return this;
  }
  then<TResult1 = T[], TResult2 = never>(
    onfulfilled?: ((value: T[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(this.rows).then(onfulfilled, onrejected);
  }
}

const event = {
  id: 'event-1',
  organizationId: 'org-1',
  userId: 'user-1',
  externalEventId: 'external-1',
  startTime: new Date('2026-07-11T10:00:00.000Z'),
  endTime: new Date('2026-07-11T11:00:00.000Z'),
  meetingUrl: 'https://meet.google.com/abc-defg-hij',
  meetingPlatform: 'GOOGLE_MEET' as const,
  organizerIsSelf: true,
  selfResponseStatus: 'accepted',
  eventStatus: 'confirmed',
  isDismissed: false,
  materialChangeVersion: 1,
};

function policy(scope: 'USER' | 'ORGANIZATION', mode = 'ALL_ELIGIBLE') {
  return {
    id: `policy-${scope}`,
    organizationId: 'org-1',
    userId: scope === 'USER' ? 'user-1' : null,
    scope,
    version: 3,
    mode,
    provider: 'recall',
    botDisplayName: 'Collabute Notetaker',
    captureVideo: false,
    retentionHours: 168,
    joinLeadSeconds: 0,
    consentVersion: 'v1',
  };
}

const receipt = {
  id: 'receipt-1',
  action: 'GRANTED',
  disclosureVersion: 'v1',
  disclosureSha256: 'a'.repeat(64),
  occurredAt: new Date('2026-07-10T10:00:00.000Z'),
  revokedAt: null,
  expiresAt: new Date('2027-07-10T10:00:00.000Z'),
};

function resolver(policies: unknown[], receipts: unknown[]) {
  const results = [policies, receipts];
  const db = { select: jest.fn(() => new Query(results.shift() ?? [])) };
  return new CalendarCaptureAuthorizationResolver(
    { db } as never,
    new Map([['recall', {} as never]]),
  );
}

describe('CalendarCaptureAuthorizationResolver', () => {
  const previousGateway = process.env.API_GATEWAY_URL;
  const previousKey = process.env.INTERNAL_SERVICE_KEY;

  beforeEach(() => {
    process.env.API_GATEWAY_URL = 'https://gateway.example';
    process.env.INTERNAL_SERVICE_KEY = 'internal-key';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({ gates: { canUseMeetingCapture: true } }),
    }) as never;
  });

  afterEach(() => {
    process.env.API_GATEWAY_URL = previousGateway;
    process.env.INTERNAL_SERVICE_KEY = previousKey;
    jest.restoreAllMocks();
  });

  it('prefers a user policy and requires the latest matching grant plus entitlement', async () => {
    await expect(
      resolver([policy('ORGANIZATION'), policy('USER')], [receipt]).resolve(event),
    ).resolves.toMatchObject({
      policyId: 'policy-USER',
      consentReceiptId: 'receipt-1',
      coreEntitled: true,
    });
    expect(fetch).toHaveBeenCalledWith(
      'https://gateway.example/api/billing/entitlement',
      expect.objectContaining({
        headers: expect.objectContaining({
          'x-user-id': 'user-1',
          'x-organization-id': 'org-1',
        }),
      }),
    );
  });

  it('accepts the policy-bound disclosure grant even before the policy has a receipt foreign key', async () => {
    await expect(
      resolver([policy('USER')], [{ ...receipt, policyId: null }]).resolve(event),
    ).resolves.toMatchObject({
      policyId: 'policy-USER',
      consentReceiptId: 'receipt-1',
    });
  });

  it.each(['DISABLED', 'ASK_EACH', 'SELECTED'])(
    'denies automatic planning for %s user override',
    async (mode) => {
      await expect(
        resolver([policy('ORGANIZATION'), policy('USER', mode)], []).resolve(event),
      ).resolves.toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('fails closed for revocation, entitlement denial, or gateway failure', async () => {
    await expect(
      resolver([policy('USER')], [{ ...receipt, action: 'REVOKED' }]).resolve(event),
    ).resolves.toBeNull();

    (fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: jest.fn().mockResolvedValue({ gates: { canUseMeetingCapture: false } }),
    });
    await expect(resolver([policy('USER')], [receipt]).resolve(event)).resolves.toBeNull();

    (fetch as jest.Mock).mockRejectedValueOnce(new Error('gateway down'));
    await expect(resolver([policy('USER')], [receipt]).resolve(event)).resolves.toBeNull();
  });
});
