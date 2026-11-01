import { createHash, createHmac } from 'crypto';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InternalAuthGuard } from './internal-auth.guard';

const SECRET = 'test-internal-service-key-32-bytes-minimum';

function signContext(payload: Record<string, unknown>): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', SECRET).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${signature}`;
}

function createContext(
  headers: Record<string, string | undefined>,
  requestOverrides: Record<string, unknown> = {},
) {
  const request = { headers, ...requestOverrides };
  const context = {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as ExecutionContext;

  return { context, request };
}

describe('InternalAuthGuard', () => {
  let previousSecret: string | undefined;
  let guard: InternalAuthGuard;

  beforeEach(() => {
    previousSecret = process.env.INTERNAL_SERVICE_KEY;
    process.env.INTERNAL_SERVICE_KEY = SECRET;
    guard = new InternalAuthGuard({
      getAllAndOverride: jest.fn().mockReturnValue(false),
    } as unknown as Reflector);
  });

  afterEach(() => {
    process.env.INTERNAL_SERVICE_KEY = previousSecret;
  });

  it('rejects raw spoofed identity headers without a signed context', () => {
    const { context } = createContext({
      'x-user-id': 'attacker',
      'x-organization-id': 'victim-org',
    });

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(context)).toThrow('Missing signed internal context');
  });

  it('accepts a valid signed internal context and attaches full viewer context', () => {
    const now = Date.now();
    const { context, request } = createContext({
      'x-collabute-internal-context': signContext({
        userId: 'user-1',
        organizationId: 'org-1',
        userEmail: 'user@example.com',
        userName: 'User One',
        organizationName: 'Org One',
        userRole: 'admin',
        userPermissions: 'meeting:view,meeting:share',
        iat: now,
        exp: now + 60_000,
      }),
    });

    expect(guard.canActivate(context)).toBe(true);
    expect((request as typeof request & { user?: unknown }).user).toEqual({
      id: 'user-1',
      organizationId: 'org-1',
      email: 'user@example.com',
      name: 'User One',
      organizationName: 'Org One',
      role: 'admin',
      permissions: ['meeting:view', 'meeting:share'],
    });
  });

  it('rejects tampered signed contexts', () => {
    const now = Date.now();
    const signed = signContext({
      userId: 'user-1',
      organizationId: 'org-1',
      iat: now,
      exp: now + 60_000,
    });
    const { context } = createContext({
      'x-collabute-internal-context': `${signed.slice(0, -1)}x`,
    });

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(context)).toThrow('Invalid signed internal context signature');
  });

  it('rejects replaying a gateway v2 context against another meeting endpoint', () => {
    const now = Date.now();
    const { context } = createContext(
      {
        'x-collabute-internal-context': signContext({
          version: 2,
          audience: 'meeting',
          method: 'GET',
          path: '/meetings/original',
          jti: 'request-1',
          userId: 'user-1',
          organizationId: 'org-1',
          iat: now,
          exp: now + 60_000,
        }),
      },
      { method: 'GET', originalUrl: '/meetings/different' },
    );

    expect(() => guard.canActivate(context)).toThrow('Invalid signed internal context binding');
  });

  it('rejects legacy unbound signed contexts in production', () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    const now = Date.now();
    const { context } = createContext({
      'x-collabute-internal-context': signContext({
        userId: 'user-1',
        organizationId: 'org-1',
        iat: now,
        exp: now + 60_000,
      }),
    });

    try {
      expect(() => guard.canActivate(context)).toThrow('Request-bound internal context required');
    } finally {
      process.env.NODE_ENV = previousNodeEnv;
    }
  });

  it('rejects expired signed contexts', () => {
    const now = Date.now();
    const { context } = createContext({
      'x-collabute-internal-context': signContext({
        userId: 'user-1',
        organizationId: 'org-1',
        iat: now - 120_000,
        exp: now - 60_000,
      }),
    });

    expect(() => guard.canActivate(context)).toThrow(UnauthorizedException);
    expect(() => guard.canActivate(context)).toThrow('Expired signed internal context');
  });

  it('accepts only a request-bound v2 desktop capture provenance claim', () => {
    const now = Date.now();
    const userId = 'user-1';
    const organizationId = 'org-1';
    const membershipId = 'member-1';
    const clientSessionId = 'capture-session-1';
    const provenanceVersion = 3;
    const { context, request } = createContext(
      {
        'x-collabute-internal-context': signContext({
          version: 2,
          audience: 'meeting',
          method: 'POST',
          path: '/meetings/quick-start',
          jti: 'request-1',
          userId,
          organizationId,
          iat: now,
          exp: now + 60_000,
          captureSurface: 'DESKTOP',
          captureClientSessionId: clientSessionId,
          captureInstallationIdSha256: 'a'.repeat(64),
          captureMembershipId: membershipId,
          captureProvenanceVersion: provenanceVersion,
          captureProvenanceExpiresAt: now + 30_000,
          captureBinding: createHash('sha256')
            .update(
              [
                userId,
                organizationId,
                membershipId,
                clientSessionId,
                String(provenanceVersion),
              ].join('\u0000'),
            )
            .digest('hex'),
        }),
      },
      { method: 'POST', originalUrl: '/api/meetings/quick-start' },
    );

    expect(guard.canActivate(context)).toBe(true);
    expect(
      (request as typeof request & { user?: { captureProvenance?: unknown } }).user,
    ).toMatchObject({
      captureProvenance: {
        trusted: true,
        surface: 'DESKTOP',
        clientSessionId,
        membershipId,
        installationIdSha256: 'a'.repeat(64),
        provenanceVersion,
      },
    });
  });

  it('accepts a request-bound browser companion claim only with its installation hash', () => {
    const now = Date.now();
    const userId = 'user-1';
    const organizationId = 'org-1';
    const membershipId = 'member-1';
    const clientSessionId = 'browser-installation-1';
    const provenanceVersion = 1;
    const { context, request } = createContext(
      {
        'x-collabute-internal-context': signContext({
          version: 2,
          audience: 'meeting',
          method: 'POST',
          path: '/meeting-capture/browser/speaker-observations',
          jti: 'request-browser-1',
          userId,
          organizationId,
          iat: now,
          exp: now + 60_000,
          captureSurface: 'BROWSER_EXTENSION',
          captureClientSessionId: clientSessionId,
          captureInstallationIdSha256: 'b'.repeat(64),
          captureMembershipId: membershipId,
          captureProvenanceVersion: provenanceVersion,
          captureProvenanceExpiresAt: now + 30_000,
          captureBinding: createHash('sha256')
            .update([userId, organizationId, membershipId, clientSessionId, '1'].join('\u0000'))
            .digest('hex'),
        }),
      },
      { method: 'POST', originalUrl: '/meeting-capture/browser/speaker-observations' },
    );
    expect(guard.canActivate(context)).toBe(true);
    expect(
      (request as typeof request & { user?: { captureProvenance?: unknown } }).user,
    ).toMatchObject({
      captureProvenance: { surface: 'BROWSER_EXTENSION', installationIdSha256: 'b'.repeat(64) },
    });
  });

  it('fails closed for legacy-labelled or malformed modern provenance claims', () => {
    const now = Date.now();
    const legacyWithModernField = signContext({
      userId: 'user-1',
      organizationId: 'org-1',
      iat: now,
      exp: now + 60_000,
      captureSurface: 'LEGACY',
      captureClientSessionId: 'capture-session-1',
    });
    const { context } = createContext({
      'x-collabute-internal-context': legacyWithModernField,
    });

    expect(() => guard.canActivate(context)).toThrow('Invalid gateway capture provenance');
  });

  it('rejects signed context values with additional segments', () => {
    const now = Date.now();
    const { context } = createContext({
      'x-collabute-internal-context': `${signContext({
        userId: 'user-1',
        organizationId: 'org-1',
        iat: now,
        exp: now + 60_000,
      })}.ignored`,
    });

    expect(() => guard.canActivate(context)).toThrow('Invalid signed internal context');
  });
});
