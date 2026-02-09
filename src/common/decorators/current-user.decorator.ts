import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

export interface RequestUser {
  id: string;
  organizationId: string;
  email?: string;
  name?: string;
  organizationName?: string;
  /** User role in the organization */
  role: string;
  /** Effective permissions for the user */
  permissions: string[];
}

export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): RequestUser | undefined => {
    const request = ctx.switchToHttp().getRequest<Request>();
    return (request as Request & { user?: RequestUser }).user;
  },
);
