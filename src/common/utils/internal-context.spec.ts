import { createHmac } from 'crypto';
import { buildSignedInternalHeaders } from './internal-context';

describe('buildSignedInternalHeaders', () => {
  it('builds a signed context accepted by internal service guards', () => {
    const secret = 'test-internal-service-key-32-bytes';
    const headers = buildSignedInternalHeaders(
      {
        userId: 'user_1',
        organizationId: 'org_1',
        role: 'member',
        permissions: ['task:view'],
      },
      secret,
      1_750_000_000_000,
    );

    const [payload, signature] = headers['x-collabute-internal-context'].split('.');
    expect(signature).toBe(createHmac('sha256', secret).update(payload).digest('base64url'));
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))).toEqual({
      userId: 'user_1',
      organizationId: 'org_1',
      userRole: 'member',
      userPermissions: 'task:view',
      iat: 1_750_000_000_000,
      exp: 1_750_000_060_000,
    });
  });
});
