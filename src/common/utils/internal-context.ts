import { createHmac } from 'crypto';

export interface InternalRequestContext {
  organizationId: string;
  permissions?: string[];
  role?: string;
  userId: string;
}

export function buildSignedInternalHeaders(
  context: InternalRequestContext,
  secret: string | undefined,
  now = Date.now(),
): Record<string, string> {
  if (!secret) {
    throw new Error('INTERNAL_SERVICE_KEY is required for internal service requests');
  }

  const payload = Buffer.from(
    JSON.stringify({
      userId: context.userId,
      organizationId: context.organizationId,
      userRole: context.role ?? 'member',
      userPermissions: context.permissions?.join(',') ?? '',
      iat: now,
      exp: now + 60_000,
    }),
  ).toString('base64url');
  const signature = createHmac('sha256', secret).update(payload).digest('base64url');

  return {
    'x-collabute-internal-context': `${payload}.${signature}`,
    'x-internal-service-key': secret,
    'x-user-id': context.userId,
    'x-organization-id': context.organizationId,
  };
}
