import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { Injectable, CanActivate, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import type { RequestUser } from '../decorators/current-user.decorator';

const INTERNAL_CONTEXT_HEADER = 'x-collabute-internal-context';
const MAX_CLOCK_SKEW_MS = 5_000;

interface SignedInternalContext {
  version?: number;
  audience?: string;
  method?: string;
  path?: string;
  jti?: string;
  userId?: string;
  organizationId?: string;
  userEmail?: string;
  userName?: string;
  organizationName?: string;
  userRole?: string;
  userPermissions?: string;
  requestId?: string;
  iat?: number;
  exp?: number;
  captureSurface?: 'WEB' | 'DESKTOP' | 'BROWSER_EXTENSION' | 'LEGACY';
  captureClientSessionId?: string;
  captureInstallationIdSha256?: string;
  captureMembershipId?: string;
  captureProvenanceVersion?: number;
  captureProvenanceExpiresAt?: number;
  captureBinding?: string;
}

/**
 * Guard for internal service-to-service authentication.
 * Expects API Gateway to pass user context in headers:
 * - x-user-id: User ID (required)
 * - x-organization-id: Organization ID (required)
 * - x-user-email: User email (optional)
 * - x-user-name: User name (optional)
 * - x-organization-name: Organization name (optional)
 * - x-user-role: User role in organization (optional, defaults to 'member')
 * - x-user-permissions: Comma-separated list of permissions (optional)
 */
@Injectable()
export class InternalAuthGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();

    const rawSignedContext = request.headers[INTERNAL_CONTEXT_HEADER];
    const signedContext = this.verifySignedContext(
      typeof rawSignedContext === 'string' ? rawSignedContext : undefined,
    );
    this.validateRequestBinding(signedContext, request);

    const userId = signedContext.userId;
    const organizationId = signedContext.organizationId;
    const userEmail = signedContext.userEmail;
    const userName = signedContext.userName;
    const organizationName = signedContext.organizationName;
    const userRole = signedContext.userRole ?? 'member';
    const permissionsHeader = signedContext.userPermissions;
    const permissions = permissionsHeader ? permissionsHeader.split(',') : [];

    if (!userId) {
      throw new UnauthorizedException(
        'Missing user context headers. Request must come through API Gateway.',
      );
    }

    // Validate organizationId - it's required for most operations
    if (!organizationId) {
      throw new UnauthorizedException(
        'Missing organization ID. User must be part of an organization.',
      );
    }

    // Attach user to request
    (request as Request & { user: RequestUser }).user = {
      id: userId,
      organizationId,
      email: userEmail,
      name: userName,
      organizationName,
      role: userRole,
      permissions,
      ...this.captureProvenanceForRequest(signedContext, request, userId, organizationId),
    };

    return true;
  }

  private captureProvenanceForRequest(
    payload: SignedInternalContext,
    request: Request,
    userId: string,
    organizationId: string,
  ): Pick<RequestUser, 'captureProvenance'> {
    // Legacy contexts intentionally remain unfenced during rollout. Any attempt
    // to supply a modern capture claim must be a complete gateway v2 envelope;
    // never silently downgrade a malformed modern claim to legacy behavior.
    const hasModernCaptureFields = [
      payload.captureClientSessionId,
      payload.captureInstallationIdSha256,
      payload.captureMembershipId,
      payload.captureProvenanceVersion,
      payload.captureProvenanceExpiresAt,
      payload.captureBinding,
    ].some((value) => value !== undefined);
    if (!payload.captureSurface || payload.captureSurface === 'LEGACY') {
      if (hasModernCaptureFields) {
        throw new UnauthorizedException('Invalid gateway capture provenance');
      }
      return {};
    }
    const expiry = payload.captureProvenanceExpiresAt;
    if (
      payload.version !== 2 ||
      !payload.captureClientSessionId ||
      !payload.captureMembershipId ||
      !Number.isSafeInteger(payload.captureProvenanceVersion) ||
      (payload.captureProvenanceVersion ?? 0) < 1 ||
      !Number.isFinite(expiry) ||
      expiry! <= Date.now() ||
      (payload.captureSurface !== 'WEB' &&
        payload.captureSurface !== 'DESKTOP' &&
        payload.captureSurface !== 'BROWSER_EXTENSION') ||
      ((payload.captureSurface === 'DESKTOP' || payload.captureSurface === 'BROWSER_EXTENSION') &&
        !/^[0-9a-f]{64}$/.test(payload.captureInstallationIdSha256 ?? '')) ||
      (payload.captureSurface === 'WEB' && payload.captureInstallationIdSha256 !== undefined)
    ) {
      throw new UnauthorizedException('Invalid gateway capture provenance');
    }
    const provenanceVersion = payload.captureProvenanceVersion!;
    const binding = createHash('sha256')
      .update(
        [
          userId,
          organizationId,
          payload.captureMembershipId,
          payload.captureClientSessionId,
          String(provenanceVersion),
        ].join('\u0000'),
      )
      .digest('hex');
    if (payload.captureBinding !== binding) {
      throw new UnauthorizedException('Invalid gateway capture provenance binding');
    }
    return {
      captureProvenance: {
        trusted: true,
        organizationId,
        userId,
        surface: payload.captureSurface,
        clientSessionId: payload.captureClientSessionId,
        installationIdSha256: payload.captureInstallationIdSha256 ?? null,
        membershipId: payload.captureMembershipId,
        provenanceVersion,
        provenanceExpiresAt: new Date(expiry!),
        requestId: payload.requestId ?? null,
      },
    };
  }

  private validateRequestBinding(payload: SignedInternalContext, request: Request): void {
    // Gateway v2 contexts are bound to one service endpoint so a valid signed
    // header cannot be replayed against a different method, path, or service.
    // Production rejects legacy unbound envelopes. Development retains them only
    // so local services can be upgraded without weakening the deployed boundary.
    if (payload.version === undefined) {
      if (process.env.NODE_ENV === 'production') {
        throw new UnauthorizedException('Request-bound internal context required');
      }
      return;
    }

    const normalizedPath = ((request.originalUrl || request.url || '/').split('?')[0] || '/')
      .replace(/^\/api/, '')
      .replace(/\/{2,}/g, '/');
    if (
      payload.version !== 2 ||
      payload.audience !== 'meeting' ||
      payload.method !== request.method?.toUpperCase() ||
      payload.path !== normalizedPath ||
      !payload.jti
    ) {
      throw new UnauthorizedException('Invalid signed internal context binding');
    }
  }

  private verifySignedContext(header: string | undefined): SignedInternalContext {
    const secret = process.env.INTERNAL_SERVICE_KEY;
    if (!secret) {
      throw new UnauthorizedException('Internal service authentication is not configured');
    }
    if (!header) {
      throw new UnauthorizedException('Missing signed internal context');
    }

    const parts = header.split('.');
    if (parts.length !== 2) {
      throw new UnauthorizedException('Invalid signed internal context');
    }
    const [encodedPayload, signature] = parts;
    if (!encodedPayload || !signature) {
      throw new UnauthorizedException('Invalid signed internal context');
    }

    const expected = createHmac('sha256', secret).update(encodedPayload).digest('base64url');
    const providedBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);
    if (
      providedBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(providedBuffer, expectedBuffer)
    ) {
      throw new UnauthorizedException('Invalid signed internal context signature');
    }

    let payload: SignedInternalContext;
    try {
      payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    } catch {
      throw new UnauthorizedException('Invalid signed internal context payload');
    }

    const now = Date.now();
    if (
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number' ||
      payload.iat > now + MAX_CLOCK_SKEW_MS ||
      payload.exp < now - MAX_CLOCK_SKEW_MS
    ) {
      throw new UnauthorizedException('Expired signed internal context');
    }

    return payload;
  }
}
