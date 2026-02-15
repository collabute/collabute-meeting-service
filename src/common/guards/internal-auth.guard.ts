import {
  Injectable,
  CanActivate,
  ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import type { RequestUser } from '../decorators/current-user.decorator';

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

    const userId = request.headers['x-user-id'] as string | undefined;
    const organizationId = request.headers['x-organization-id'] as
      | string
      | undefined;
    const userEmail = request.headers['x-user-email'] as string | undefined;
    const userName = request.headers['x-user-name'] as string | undefined;
    const organizationName = request.headers['x-organization-name'] as
      | string
      | undefined;
    const userRole =
      (request.headers['x-user-role'] as string | undefined) ?? 'member';
    const permissionsHeader = request.headers['x-user-permissions'] as
      | string
      | undefined;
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
}
