import { createHmac, timingSafeEqual } from 'crypto';
import { Injectable, CanActivate, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import type { RequestUser } from '../decorators/current-user.decorator';

const INTERNAL_CONTEXT_HEADER = 'x-collabute-internal-context';
const MAX_CLOCK_SKEW_MS = 5_000;

interface SignedInternalContext {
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

    const signedContext = this.verifySignedContext(
      request.headers[INTERNAL_CONTEXT_HEADER] as string | undefined,
    );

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
    };

    return true;
  }

  private verifySignedContext(header: string | undefined): SignedInternalContext {
    const secret = process.env.INTERNAL_SERVICE_KEY;
    if (!secret) {
      throw new UnauthorizedException('Internal service authentication is not configured');
    }
    if (!header) {
      throw new UnauthorizedException('Missing signed internal context');
    }

    const [encodedPayload, signature] = header.split('.');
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
