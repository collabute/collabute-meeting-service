import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  SetMetadata,
  applyDecorators,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InternalAuthGuard } from './internal-auth.guard';
import type { RequestUser } from '../decorators/current-user.decorator';

// Permission constants (mirrored from gateway)
export const Permission = {
  // Organization profile management
  ORG_VIEW: 'org:view',
  ORG_UPDATE: 'org:update',

  // Member management
  MEMBER_VIEW: 'member:view',
  MEMBER_INVITE: 'member:invite',
  MEMBER_REMOVE: 'member:remove',

  // Integration management
  INTEGRATION_VIEW: 'integration:view',
  INTEGRATION_CONNECT: 'integration:connect',
  INTEGRATION_DISCONNECT: 'integration:disconnect',
  INTEGRATION_CONFIGURE: 'integration:configure',

  // Meeting management
  MEETING_VIEW: 'meeting:view',
  MEETING_CREATE: 'meeting:create',
  MEETING_DELETE: 'meeting:delete',
  MEETING_EXPORT: 'meeting:export',
  MEETING_SHARE: 'meeting:share',

  // Web meeting capture / notetaker
  MEETING_CAPTURE_VIEW: 'meeting_capture:view',
  MEETING_CAPTURE_USE: 'meeting_capture:use',
  MEETING_CAPTURE_MANAGE: 'meeting_capture:manage',

  // Task management
  TASK_VIEW: 'task:view',
  TASK_CREATE: 'task:create',
  TASK_DELETE: 'task:delete',
  TASK_SYNC: 'task:sync',

  // Activity/audit log
  ACTIVITY_VIEW: 'activity:view',
} as const;

export type PermissionValue = (typeof Permission)[keyof typeof Permission];

// Metadata keys
export const PERMISSIONS_KEY = 'required_permissions';
export const ROLES_KEY = 'required_roles';

/**
 * Guard that checks if user has required permissions.
 * Permissions are passed from gateway via x-user-permissions header.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredPermissions = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const requiredRoles = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredPermissions?.length && !requiredRoles?.length) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const user = request.user as RequestUser | undefined;

    if (!user) {
      throw new ForbiddenException('User not authenticated');
    }

    // Check role requirements
    if (requiredRoles?.length) {
      const roleOrder = ['member', 'admin', 'owner'];
      const userRoleIndex = roleOrder.indexOf(user.role);
      const hasRequiredRole = requiredRoles.some(
        (role) => userRoleIndex >= roleOrder.indexOf(role),
      );
      if (!hasRequiredRole) {
        throw new ForbiddenException(`Requires one of these roles: ${requiredRoles.join(', ')}`);
      }
    }

    // Check permission requirements
    if (requiredPermissions?.length) {
      const hasAllPermissions = requiredPermissions.every((permission) =>
        user.permissions.includes(permission),
      );
      if (!hasAllPermissions) {
        throw new ForbiddenException(
          `Missing required permissions: ${requiredPermissions.join(', ')}`,
        );
      }
    }

    return true;
  }
}

/**
 * Decorator to require specific permissions.
 */
export function RequirePermissions(...permissions: PermissionValue[]) {
  return applyDecorators(
    SetMetadata(PERMISSIONS_KEY, permissions),
    UseGuards(InternalAuthGuard, PermissionsGuard),
  );
}

/**
 * Decorator to require specific roles.
 */
export function RequireRoles(...roles: string[]) {
  return applyDecorators(
    SetMetadata(ROLES_KEY, roles),
    UseGuards(InternalAuthGuard, PermissionsGuard),
  );
}

/**
 * Decorator to require admin or owner role.
 */
export function RequireAdminOrOwner() {
  return RequireRoles('admin', 'owner');
}
